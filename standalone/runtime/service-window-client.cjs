// Host-independent window client. The extension owns its lifetime and projection.
const {EventEmitter} = require('node:events');
const {randomUUID} = require('node:crypto');
const {windowBinding} = require('./service-window-rpc.cjs');
const {createServiceConnection} = require('./service-connection.cjs');
const {PING_TIMEOUT_MS} = require('./service-ipc.cjs');
const failure = code => Object.assign(Error(code), {code});
const unwrap = response => {
  if (response?.error) throw Object.assign(Error(response.error.message), response.error);
  return response?.result;
};
class ServiceWindowClient extends EventEmitter {
  constructor(options = {}) {
    super();
    const binding = {workspaceFolders:options.workspaceFolders, trusted:options.trusted, windowId:options.windowId || randomUUID()};
    this.windowId = binding.windowId;
    this.spaces = [...windowBinding(binding).spaces.values()];
    this.snapshots = new Map(); this.reads = new Map(); this.wanted = new Map();
    this.archiveViews = new Set();
    this.options = options; this.closed = false; this.delay = 250;
    this.localSpaces=this.spaces.slice();
    this.connection = createServiceConnection(options, {clientKind:'window', binding:{...binding,...(options.legacyRoot?{legacyRoot:options.legacyRoot}:{})}});
  }
  start() {
    if (this.closed) return Promise.reject(failure('service_unavailable'));
    if (this.connecting) return this.connecting;
    if (this.peer && !this.peer.closed) return Promise.resolve();
    clearTimeout(this.retry); this.retry = null;
    this.connecting = this.connect().finally(() => {this.connecting = null;});
    return this.connecting;
  }
  async connect() {
    let peer;
    try {
      peer = await this.connection.connect();
      if (this.closed) {peer.close(); throw failure('service_unavailable');}
      const received = peer.binding.spaces;
      const local=Array.isArray(received)?received.filter(space=>space.kind!=='legacy'):[];
      if (!peer.binding.capabilities?.includes('spaceSnapshot.v1') || !Array.isArray(received) ||
          local.length !== this.localSpaces.length || local.some(space => !this.localSpaces.some(own => own.spaceId === space.spaceId)) ||
          received.some(space=>space.kind==='legacy' && !/^legacy:[a-f0-9]{64}$/.test(space.spaceId)))
        throw failure('protocol_incompatible');
      this.spaces=received;this.legacyStatus=peer.binding.legacyStatus;
      this.peer = peer;
      let activityRevision = -1;
      const observeActivity = value => {
        if (this.peer !== peer || typeof value.active !== 'boolean' ||
            !Number.isSafeInteger(value.activityRevision) || value.activityRevision <= activityRevision) return;
        activityRevision = value.activityRevision;
        this.emit('activity',peer.generation,value.active);
      };
      peer.on('event', (method, params) => {
        if (this.peer === peer && method === 'activity.changed') {
          observeActivity(params);
          return;
        }
        if(this.peer===peer && method==='legacy.changed'){
          this.legacyStatus=params.status;this.emit('changed');
          if(params.status?.state==='ready')peer.close();return;
        }
        if(this.peer===peer && method==='chat.changed'){
          if(params?.schemaVersion!==1 || !this.spaces.some(space=>space.spaceId===params.spaceId))return peer.close();
          this.emit('chatChanged',params);return;
        }
        if (this.peer !== peer || method !== 'space.changed') return;
        if (params?.schemaVersion !== 1 || !this.spaces.some(space => space.spaceId === params.spaceId) ||
            !Number.isSafeInteger(params.viewRevision) || params.viewRevision < 0) {peer.close(); return;}
        if (params.viewRevision <= (this.snapshots.get(params.spaceId)?.viewRevision ?? -1)) return;
        this.wanted.set(params.spaceId, Math.max(this.wanted.get(params.spaceId) || 0, params.viewRevision));
        // Every newer event triggers a full snapshot, so gaps need no replay log.
        void this.refresh(params.spaceId, peer).catch(() => peer.close());
      });
      peer.once('closed', () => {
        if (this.peer !== peer) return;
        this.peer = null; clearInterval(this.heartbeat);
        this.snapshots.clear(); this.reads.clear(); this.wanted.clear();
        this.emit('changed'); this.emit('status', 'disconnected'); this.reconnect();
      });
      this.emit('hello', peer);
      const heartbeat = async () => {
        const value = await peer.request('service.ping', {}, PING_TIMEOUT_MS);
        if (value.generation !== peer.generation || value.status !== 'ready') throw failure('service_unavailable');
        if (this.peer !== peer) return;
        observeActivity(value);
        this.emit('responsive',peer.generation);
      };
      await Promise.all([heartbeat(),...this.spaces.map(space => this.refresh(space.spaceId, peer))]);
      if (this.peer !== peer || peer.closed || this.closed) throw failure('service_unavailable');
      this.delay = 250;
      this.heartbeat = setInterval(() => {void heartbeat().catch(()=>peer.close());}, this.options.heartbeatIntervalMs ?? 15000);
      this.heartbeat.unref?.();
      this.emit('status', 'connected');
    } catch (error) {
      peer?.close(); this.reconnect(); throw error;
    }
  }
  reconnect() {
    if (this.closed || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null; void this.start().catch(() => {});
    }, this.delay);
    this.retry.unref?.(); this.delay = Math.min(5000, this.delay * 2);
  }
  refresh(spaceId, peer = this.peer) {
    if (!peer || peer !== this.peer || peer.closed || this.closed) return Promise.reject(failure('service_unavailable'));
    if (!this.spaces.some(space => space.spaceId === spaceId)) return Promise.reject(failure('space_not_bound'));
    if (this.reads.has(spaceId)) return this.reads.get(spaceId);
    const read = (async () => {
      const archiveView=()=>peer.binding.capabilities.includes('space.clearFinished') && this.archiveViews.has(spaceId);
      let requested;
      do {
        requested=archiveView();
        const snapshot = unwrap(await peer.call('space.subscribe', {bindingId:peer.binding.bindingId, spaceId,
          ...(requested ? {archiveView:true} : {})}, 12000));
        if (this.peer !== peer || this.closed || peer.closed) return;
        if (snapshot?.generation !== peer.generation || snapshot.schemaVersion !== 1 || snapshot.spaceId !== spaceId ||
            !Number.isSafeInteger(snapshot.viewRevision) || snapshot.viewRevision < 0 || !Array.isArray(snapshot.tasks))
          throw failure('protocol_incompatible');
        const previous = this.snapshots.get(spaceId);
        if (requested===archiveView() && (!previous || snapshot.viewRevision >= previous.viewRevision)) {
          this.snapshots.set(spaceId, snapshot); this.emit('changed', spaceId);
        }
      } while (requested!==archiveView() || (this.wanted.get(spaceId) || 0) > this.snapshots.get(spaceId).viewRevision);
    })().finally(() => {if (this.reads.get(spaceId) === read) this.reads.delete(spaceId);});
    this.reads.set(spaceId, read); return read;
  }
  async call(spaceId, name, args = {}) {
    const peer = this.peer;
    if (!peer || peer.closed || this.closed) throw failure('service_unavailable');
    if (!this.spaces.some(space => space.spaceId === spaceId)) throw failure('space_not_bound');
    // Exactly one dispatch. Failure leaves requestId/arguments with the caller.
    return unwrap(await peer.call('task.call', {bindingId:peer.binding.bindingId, spaceId, name, arguments:args}, 12000));
  }
  async retire(peer, force, timeoutMs=12000) {
    if (this.closed || this.peer !== peer || peer?.closed) throw failure('service_unavailable');
    if (!peer.binding.capabilities.includes('service.retire')) throw failure('method_not_supported');
    const result = unwrap(await peer.call('service.retire', {bindingId:peer.binding.bindingId, force}, timeoutMs));
    if (result?.retiring === true) return {retiring:true};
    if (result?.retiring === false && Number.isSafeInteger(result.activeTasks) && result.activeTasks >= 0) {
      const reason=result.activeTasks ? 'tasks' : 'transient';
      if (result.reason === undefined || result.reason === reason) return {retiring:false,activeTasks:result.activeTasks,reason};
    }
    throw failure('protocol_incompatible');
  }
  async clearFinished(peer, spaceId, {dryRun,expected} = {}) {
    if (this.closed || this.peer !== peer || !peer || peer.closed) throw failure('service_unavailable');
    if (!peer.binding.capabilities.includes('space.clearFinished')) throw failure('method_not_supported');
    if (!this.spaces.some(space=>space.spaceId===spaceId && space.kind!=='legacy')) throw failure('space_not_bound');
    const result = unwrap(await peer.call('space.clearFinished',{bindingId:peer.binding.bindingId,spaceId,dryRun,expected},12000));
    if(this.peer!==peer || peer.closed || this.closed)throw failure('stale_instance');
    if(!['archived','skipped','withUnsent'].every(key=>Number.isSafeInteger(result?.[key]) && result[key]>=0) || result.withUnsent>result.archived)
      throw failure('protocol_incompatible');
    return result;
  }
  async setArchiveView(spaceId,show) {
    if(!this.peer?.binding.capabilities.includes('space.clearFinished'))throw failure('method_not_supported');
    const previous=this.archiveViews.has(spaceId);
    if(show)this.archiveViews.add(spaceId);else this.archiveViews.delete(spaceId);
    try {await this.refresh(spaceId);}
    catch(error){if(previous)this.archiveViews.add(spaceId);else this.archiveViews.delete(spaceId);throw error;}
  }
  waitForGeneration(previous, timeoutMs = 30000) {
    const current = peer => peer && !peer.closed && peer.generation !== previous;
    if (this.closed) return Promise.reject(failure('service_unavailable'));
    if (current(this.peer)) return Promise.resolve();
    return new Promise((resolve,reject)=>{
      const finish = error => {
        clearTimeout(timer);this.off('hello',hello);this.off('closed',closed);
        if (error) reject(error); else resolve();
      };
      const hello = peer => {if (current(peer)) finish();};
      const closed = () => finish(failure('service_unavailable'));
      const timer = setTimeout(()=>finish(failure('service_start_timeout')),timeoutMs);
      this.on('hello',hello);this.once('closed',closed);
    });
  }
  async chat(spaceId,method,args={}) {
    const peer=this.peer;
    if(!peer || peer.closed || this.closed)throw failure('service_unavailable');
    if(!this.spaces.some(space=>space.spaceId===spaceId))throw failure('space_not_bound');
    return unwrap(await peer.call(method,{...args,bindingId:peer.binding.bindingId,spaceId},12000));
  }
  close() {
    this.closed = true; clearTimeout(this.retry); clearInterval(this.heartbeat);
    this.connection.close(); this.peer = null;
    this.snapshots.clear(); this.reads.clear(); this.wanted.clear(); this.emit('changed');this.emit('closed');
  }
}
module.exports = {ServiceWindowClient};
