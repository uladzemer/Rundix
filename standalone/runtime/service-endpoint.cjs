'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const {randomBytes, randomUUID, createHash} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {SessionStore} = require('./store.cjs');
const ipc = require('./service-ipc.cjs');
const {processIdentityAsync, ownerState} = require('./service-process.cjs');
const {setTimeout:pause} = require('node:timers/promises');
const hash = text => createHash('sha256').update(text).digest('hex').slice(0,24);
const sidCache = new WeakMap();
function currentSid(run = execFileSync) {
  if (sidCache.has(run)) return sidCache.get(run);
  const sid = run('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
  {encoding:'utf8', windowsHide:true, timeout:10000, maxBuffer:4096}).trim();
  if (!/^S-1-[\d-]+$/.test(sid)) throw ipc.failure('ipc_security_unavailable');
  sidCache.set(run,sid); return sid;
}
function locations(options = {}) {
  const {platform = process.platform, sid, uid} = options;
  const userKey = platform === 'win32' ? hash(sid || currentSid()) : String(uid ?? process.getuid());
  const {directory, defaultDirectory, endpointNamespace} = require('./service-paths.cjs').servicePaths(options);
  const normalize = value => platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  const testRoot = !!endpointNamespace || normalize(directory) !== normalize(defaultDirectory);
  const testKey = testRoot ? '-' + hash(directory + endpointNamespace) : '';
  const socketDirectory = endpointNamespace ? `/tmp/rundix-${hash(directory + endpointNamespace)}` : testRoot ? directory : `/tmp/rundix-${userKey}`;
  const address = platform === 'win32' ? `\\\\.\\pipe\\rundix-service-v1-${userKey}${testKey}` : path.posix.join(socketDirectory,'service-v1.sock');
  if (platform !== 'win32' && Buffer.byteLength(address) > 103) throw ipc.failure('endpoint_too_long');
  return {platform, directory, socketDirectory, address, descriptor:path.join(directory,'bridge.json'), kind:platform === 'win32' ? 'named_pipe' : 'unix_socket'};
}
function protectDirectory(directory, {platform = process.platform, uid = process.getuid?.(), sid, run = execFileSync} = {}) {
  fs.mkdirSync(directory,{recursive:true, mode:0o700});
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (platform !== 'win32' && info.uid !== uid)) throw ipc.failure('ipc_security_unavailable');
  if (platform === 'win32') {
    sid ||= currentSid(run);
    run('icacls.exe',[directory,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F','*S-1-5-18:(OI)(CI)F'],
      {windowsHide:true, timeout:10000, stdio:'pipe'});
  } else fs.chmodSync(directory,0o700);
}
const transientFs = error => ['EPERM','EBUSY','EACCES'].includes(error?.code);
async function retryFs(operation, deadline = Date.now() + 2000, signal) {
  for (;;) {
    signal?.throwIfAborted();
    try { return await operation(); }
    catch (error) { if (!transientFs(error) || Date.now() >= deadline) throw error; await pause(Math.min(50,deadline-Date.now()),undefined,{signal}); }
  }
}
function readDiscovery(where, {io = fs, uid = process.getuid?.()} = {}) {
  try {
    const info = io.lstatSync(where.descriptor);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16384) throw Error();
    if (where.platform !== 'win32' && (info.uid !== uid || (info.mode & 0o077))) throw Error();
    const value = JSON.parse(io.readFileSync(where.descriptor,'utf8'));
    if (value.version !== 2 || value.endpoint?.address !== where.address || value.endpoint?.kind !== where.kind ||
      !/^[a-f0-9]{64}$/.test(value.secret) || !Number.isSafeInteger(value.pid) || value.pid <= 0 ||
      typeof value.processStart !== 'string' || !value.processStart || typeof value.generation !== 'string' ||
      !['starting','ready'].includes(value.status)) throw Error();
    return value;
  } catch (error) { if (error.code === 'ENOENT') return null; if (transientFs(error)) throw ipc.failure(error.code); throw ipc.failure('ipc_security_unavailable'); }
}
async function readDiscoveryWithRetry(where, options = {}, deadline = Infinity) {
  try {
    return await retryFs(() => readDiscovery(where), Math.min(deadline,Date.now() + (options.discoveryRetryMs ?? 2000)),options.signal);
  } catch (error) {
    if (transientFs(error)) throw ipc.failure('discovery_unavailable');
    throw error;
  }
}
function publish(where, descriptor) {
  const temp = where.descriptor + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp,JSON.stringify(descriptor),{flag:'wx', mode:0o600});
    fs.renameSync(temp,where.descriptor);
  } finally { try { fs.unlinkSync(temp); } catch {} }
}
async function guarded(store, operation, budget = 2000) {
  const until = Date.now() + budget;
  let release;
  while (!release) {
    try { release = store.acquire('service-startup'); }
    catch { if (Date.now() >= until) throw ipc.failure('service_busy'); await pause(20); }
  }
  try { return await operation(); } finally { release(); }
}
async function stateOf(descriptor, inspect = processIdentityAsync, onInspectFailure) {
  if (!descriptor) return 'unknown';
  const current = await inspect(descriptor.pid);
  if (current.reason === 'process_inspection_failed') onInspectFailure?.();
  return ownerState(descriptor,() => current);
}
function connectProbe(address, timeoutMs = 500) {
  return new Promise(resolve => {
    const socket = net.createConnection(address);
    const finish = state => { clearTimeout(timer); socket.destroy(); resolve(state); };
    const timer = setTimeout(() => finish('unknown'),timeoutMs);
    socket.once('connect',() => finish('listening'));
    socket.once('error',error => finish(error.code === 'ECONNREFUSED' ? 'refused' : 'unknown'));
  });
}
// Caller holds service-startup through this operation AND listen/publication.
// A missing descriptor is recoverable only when the OS proves no listener exists.
async function reclaimSocket(where, {io = fs, read = readDiscovery, probe = connectProbe, inspectProcess} = {}) {
  let info;
  try { info = io.lstatSync(where.address); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (!info.isSocket() || info.isSymbolicLink()) throw ipc.failure('ipc_security_unavailable');
  const previous = read(where);
  if (previous && await stateOf(previous,inspectProcess) !== 'dead') return false;
  if (await probe(where.address) !== 'refused') return false;
  io.unlinkSync(where.address); return true;
}
async function startService(options = {}) {
  const where = locations(options);
  await retryFs(() => protectDirectory(where.directory));
  if (where.platform !== 'win32' && where.socketDirectory !== where.directory) await retryFs(() => protectDirectory(where.socketDirectory));
  const store = new SessionStore(where.directory), peers = new Set();
  const identity = await (options.inspectProcess || processIdentityAsync)(process.pid);
  if (identity.state !== 'alive') throw ipc.failure('owner_unverified');
  const descriptor = {version:2, endpoint:{kind:where.kind,address:where.address}, status:'starting',
    serviceVersion:options.serviceVersion || '0.0.0', protocol:{min:1,max:1}, pid:process.pid,
    processStart:identity.processStart, generation:randomUUID(), secret:randomBytes(32).toString('hex'), entryPath:options.entryPath || ''};
  let stopping = false, probing = false, closed = false, disposal, activeCalls = 0, activeHellos = 0, activity = 0;
  const shutdownNow = options.shutdownNow || (()=>performance.now());
  let shutdownDeadline;
  function stopAccepting(allowProbe) {
    stopping = true;
    probing = allowProbe;
    shutdownDeadline ??= shutdownNow()+60_000;
  }
  const server = net.createServer(socket => {
    if (stopping && !probing || peers.size >= 64) { socket.destroy(); return; }
    const peer = ipc.accept(socket,{...options.ipc, secret:descriptor.secret, generation:descriptor.generation,
      status:() => stopping && shutdownNow() >= shutdownDeadline ? 'shutdown_timeout' :
        peer.probeOnly || (stopping && !peer.authenticated) ? 'stopping' : descriptor.status,
      hello:options.ipc?.hello ? async (...args) => {
        activeHellos++; activity++;
        try { return await options.ipc.hello(...args); } finally { activeHellos--; }
      } : undefined,
      call:options.call ? async (...args) => {
        if (activeCalls >= 64) throw ipc.failure('limit');
        activeCalls++; activity++;
        try { return await options.call(...args); } finally { activeCalls--; }
      } : undefined});
    peer.probeOnly = stopping;
    peers.add(peer); peer.once('closed', () => peers.delete(peer));
  });
  let owner = false;
  await guarded(store, async () => {
    if (where.platform !== 'win32') await retryFs(() => reclaimSocket(where,{inspectProcess:options.inspectProcess}));
    try {
      await new Promise((resolve,reject) => {
        const failed = error => { server.removeListener('listening', ready); reject(error); };
        const ready = () => { server.removeListener('error', failed); resolve(); };
        server.once('error',failed); server.once('listening',ready); server.listen(where.address);
      });
    } catch (error) { if (error.code === 'EADDRINUSE') return; throw error; }
    owner = true;
    try { await retryFs(() => publish(where,descriptor)); }
    catch (error) { await new Promise(resolve => server.close(resolve)); throw error; }
  });
  if (!owner) return {status:'already_running', connect:extra => connectService({...options, ...extra})};
  server.on('error', () => { for (const peer of peers) peer.close(); });
  return {status:'owner', generation:descriptor.generation,
    pause({allowProbe=true}={}) {stopAccepting(allowProbe);},
    resume() {if(!closed && !disposal){stopping=false;probing=false;shutdownDeadline=undefined;}},
    ready:() => guarded(store, async () => {
      if (stopping) throw ipc.failure('service_unavailable');
      descriptor.status = 'ready'; await retryFs(() => publish(where,descriptor));
    }),
    clients:() => [...peers].filter(peer=>!peer.probeOnly).length,
    busy:() => activeCalls > 0,
    activity:() => activity,
    handoverBusy:(retirePeer) => activeHellos > 0 || activeCalls > (retirePeer ? 1 : 0) ||
      [...peers].some(peer => peer.writes > 0 || peer.responding > (peer === retirePeer ? 1 : 0)),
    broadcast(method, params) { for (const peer of peers) if (peer.authenticated) { try { peer.send({method,params:{...params,generation:descriptor.generation}}); } catch { peer.close(); } } },
    dispose() {
      if (disposal) return disposal;
      const wasStopping = stopping;
      stopAccepting(true);
      // A failed guard acquisition leaves disposal retryable. Keep close under the guard:
      // Node unlinks Unix sockets on server.close, so a new listener must not race it.
      // The descriptor goes first so "descriptor present + pipe missing" (probeOwner: dead) never
      // describes a live, stopping owner. Both steps hold the startup guard, so no second service
      // can bind or publish between them; a client without a descriptor just waits or spawns.
      disposal = guarded(store, async () => {
        // A failed unpublish (corrupt descriptor, persistent EPERM) must not keep a stopping service bound to
        // its pipe forever. Close anyway: a stale descriptor without a pipe is ENOENT → dead and is replaced.
        try {
          await retryFs(() => {
            if (readDiscovery(where)?.generation === descriptor.generation) fs.unlinkSync(where.descriptor);
          });
        } catch {}
        if (!closed) {
          for (const peer of peers) peer.close();
          await new Promise(resolve => server.close(resolve)); closed = true;
        }
      }).catch(error => {
        if (!closed && !wasStopping) {stopping=false;probing=false;shutdownDeadline=undefined;}
        disposal = null; throw error;
      });
      return disposal;
    }};
}
async function connectService(options = {}) {
  const where = locations(options), deadline = Date.now() + (options.startupTimeoutMs || 20000);
  const {signal}=options;
  let delay = 100, firstAttempt=true;
  do {
    let peer;
    try {
      signal?.throwIfAborted();
      if(!firstAttempt)await options.onUnavailable?.();
      firstAttempt=false;
      const descriptor = await readDiscoveryWithRetry(where,options,deadline);
      if (descriptor) {
        peer = await ipc.dial(where.address,{...options.ipc, signal,connectTimeoutMs:Math.max(1,Math.min(2000,deadline-Date.now()))});
        await ipc.authenticate(peer, descriptor, options.pingTimeoutMs || 5000, deadline, options.hello);
        signal?.throwIfAborted();
        const {compareVersions} = require('./service-version.cjs');
        peer.serviceVersion = compareVersions(descriptor.serviceVersion, descriptor.serviceVersion) === 0 ? descriptor.serviceVersion : null;
        return peer;
      }
    } catch (error) {
      peer?.close();
      signal?.throwIfAborted();
      if (!transientFs(error) && !['auth_failed','service_initializing','service_unavailable','connect_timeout','rpc_timeout'].includes(error.code)) throw error;
    }
    await pause(Math.max(0,Math.min(delay,deadline-Date.now())),undefined,{signal}); delay = Math.min(1000,delay*2);
  } while (Date.now() < deadline);
  throw ipc.failure('service_start_timeout');
}
async function probeOwner(options = {}) {
  const where = locations(options), descriptor = await readDiscoveryWithRetry(where,options);
  if (!descriptor) return {state:'absent'};
  let peer;
  try {
    peer = await ipc.dial(where.address,{signal:options.signal,connectTimeoutMs:options.pingTimeoutMs || 2000});
    const ping = await peer.request('service.ping',{},options.pingTimeoutMs || ipc.PING_TIMEOUT_MS);
    if (ping.generation === descriptor.generation && ping.status === 'shutdown_timeout') throw ipc.failure('shutdown_timeout');
    return {state:ping.generation === descriptor.generation ? 'responding' : 'unverified',generation:descriptor.generation};
  } catch (error) {
    options.signal?.throwIfAborted();
    if (['EACCES','EPERM'].includes(error?.reason)) return {state:'unverified',generation:descriptor.generation};
    // A responsive endpoint can decline excess peers at the connection limit.
    if (error?.code === 'service_unavailable' && (peer || ['ECONNRESET','EBUSY','EAGAIN'].includes(error.reason)))
      return {state:'unverified',generation:descriptor.generation};
    let state = await stateOf(descriptor,options.inspectProcess,options.onInspectFailure);
    // A live service always holds its pipe/socket. A missing one proves the owner is gone even when the
    // PID is held by an unreadable process; access denied proves nothing and keeps the singleton.
    if (state === 'unverified' && error?.reason === 'ENOENT') state = 'dead';
    return {state:state === 'alive' ? 'hung' : state, generation:descriptor.generation};
  } finally { peer?.close(); }
}
// The caller supplies policy and verified process-tree shutdown.
async function recoverHung(options = {}) {
  if (!options.verifyEntry || !options.stopVerified) throw ipc.failure('owner_unverified');
  const where = locations(options), store = new SessionStore(where.directory);
  const descriptor = await readDiscoveryWithRetry(where,options);
  if (!descriptor || (options.generation !== undefined && descriptor.generation !== options.generation))
    throw ipc.failure('owner_unverified');
  const {pid,processStart,entryPath,generation} = descriptor;
  const identity = {pid,processStart,entryPath};
  return guarded(store, async () => {
    const matches = current => current?.generation === generation && current.pid === pid &&
      current.processStart === processStart && current.entryPath === entryPath;
    const authorize = async (initial = false) => {
      if (!matches(await readDiscoveryWithRetry(where,options))) throw ipc.failure('owner_changed');
      const current = await probeOwner(options);
      if (current.state === 'responding') {
        if (initial) throw Object.assign(ipc.failure('service_busy'),{reason:'owner_responding'});
        throw ipc.failure('owner_responding');
      }
      if (current.state !== 'hung' || current.generation !== generation ||
          !matches(await readDiscoveryWithRetry(where,options))) throw ipc.failure('owner_changed');
      options.signal?.throwIfAborted();
    };
    if (!matches(await readDiscoveryWithRetry(where,options))) throw ipc.failure('owner_changed');
    const recover = async () => {
      await authorize(true);
      if (!(await options.verifyEntry(descriptor))) throw ipc.failure('owner_unverified');
      await options.stopVerified(identity,authorize);
      // Finish cleanup even if the requesting window closes after shutdown begins.
      const deadline = Date.now() + (options.deathTimeoutMs || 2000);
      while (await stateOf(descriptor,options.inspectProcess) !== 'dead') {
        if (Date.now() >= deadline) throw ipc.failure('recovery_required');
        await pause(250);
      }
      if (!matches(await readDiscoveryWithRetry(where,{...options,signal:undefined}))) throw ipc.failure('owner_unverified');
      if (where.platform !== 'win32' && fs.existsSync(where.address)) {
        if (!(await reclaimSocket(where,{inspectProcess:options.inspectProcess}))) throw ipc.failure('owner_unverified');
      }
      fs.unlinkSync(where.descriptor);
      options.onRecovered?.(generation);
      return {state:'recovered'};
    };
    return options.aroundRecovery ? options.aroundRecovery(recover) : recover();
  });
}
module.exports = {locations, currentSid, protectDirectory, readDiscovery, publish, startService, connectService, probeOwner, recoverHung, reclaimSocket};
