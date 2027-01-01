// Durable task orchestration shared by plain MCP hosts.
const fs = require('node:fs');
const {randomUUID, createHash} = require('node:crypto');
const directories = require('./task-directory.cjs');
const inputRecovery = require('./mcp-input-recovery.cjs');
const recovery = require('./task-recovery.cjs');
const active = new Set(['queued', 'running', 'waiting_approval', 'waiting_limit']);
const states = ['queued','running','waiting_approval','waiting_limit','completed','error','cancelled'];
const MAX_WAIT_SECONDS = 1500, MAX_PARALLEL = 5, MAX_OVERTAKEN_STARTS = 12;
const RETENTION_AGE = 14 * 86400000, RETENTION_INTERVAL = 3600000, RETENTION_START_GRACE = 300000;
// Errors with a code are expected outcomes whose message is safe to return to the MCP client.
function fail(code, message) { return Object.assign(Error(message), {code}); }
function string(value, name, limit = 100000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw fail('invalid_argument', 'Invalid ' + name);
  return value;
}
function stable(value) { return value && typeof value==='object' ? Array.isArray(value)?value.map(stable):Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])) : value; }
function fingerprint(value) { return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex'); }
// The stored flag also marks an in-flight turn for restart reconciliation; clients only see it once execution stopped.
function recoveryRequired(task) { return !!task.recoveryRequired && !['running','waiting_approval'].includes(task.state); }
// Queued and running tasks need no client action; every other state is worth waking a waiting client for.
function settled(task) { return !['queued','running','waiting_limit'].includes(task.state); }
function connected(adapter, task) {
  try { adapter.assertConnection(task); } catch (error) { if(error?.code==='SETTINGS_INVALID')throw error;throw fail('connection_unavailable', String(error?.message || 'The selected companion connection is unavailable.').slice(0,300)); }
}
async function available(adapter, task) {
  try {return await adapter.ensureConnection(task);}catch(error){if(error?.code==='SETTINGS_INVALID')throw error;throw fail('connection_unavailable','The selected companion is unavailable. Enable it and restore the selected connection before submitting.');}
}
function directoryFilter(value) {
  try { return directories.canonical(value); } catch { return process.platform==='win32' ? value.toLowerCase() : value; }
}
class McpTasks {
  constructor({store, adapter, directoryStore = store, maxParallel = () => 1, spaceOf = task => task.space, taskFilter = () => true, scope, signal, changed, maxStoredPerSpace=1000, keepClosed=100, archiveLog, archiveChanged, chatSubscribed=()=>false, now=Date.now}) {
    // Optional task.space is absent for legacy/current-window tasks. No routing yet.
    this.spaceOf = spaceOf; this.taskFilter = taskFilter; this.scope = scope; this.signal = signal;
    this.changed = changed;this.now=now;this.log=archiveLog || (()=>{});
    this.serviceRecovery=adapter.limitRecovery===true;this.observations=new Map();this.observedAt=new Map();
    this.paused=false;this.cleanup=new Set();this.handoverActivity=0;
    this.store = store; this.directoryStore=directoryStore; this.adapter = adapter; this.maxParallel = maxParallel; this.tasks = new Map(); this.waiters = new Set(); this.starting = new Set(); this.overtakenStarts = new Map(); this.launches = new Set(); this.operations = new Map(); this.executing = false; this.closed = false;
    if(scope){this.archive=new (require('./service-task-archive.cjs').TaskArchive)(store,{log:archiveLog});this.maxStoredPerSpace=maxStoredPerSpace;this.keepClosed=keepClosed;
      this.taskActivity=new Map();this.archiveChanged=archiveChanged;this.chatSubscribed=chatSubscribed;this.delayArchiveSweep();}
    for (const name of fs.readdirSync(store.directory).filter(n => /^mcp-task-[\w-]+\.json$/.test(n))) {
      const task = store.read('mcp-task', name.slice(9, -5));
      if (!task?.taskId || task.taskId!==name.slice(9,-5) || !Array.isArray(task.operations) || typeof task.projectDirectory!=='string' || !states.includes(task.state)) throw Error('MCP task storage is unreadable.');
      if(['running','waiting_approval'].includes(task.state) || task.recoveryRequired)task.needsReconcile=true;
      if(task.unknownAnswer) {task.state='error';task.recoveryRequired=true;task.needsReconcile=true;}
      for(const op of task.operations)if(op.outcome==='pending' && op.approvalId?.startsWith('async-question:'))op.outcome='unknown';
      inputRecovery.prune(task);
      this.tasks.set(task.taskId, task);
    }
    if(this.archive){
      try {for(const space of new Set([...this.tasks.values()].map(task=>task.space)))this.pruneClosed(space,{loading:true});}
      catch {this.archive.notice('archive_record_unavailable');}
    }
  }
  archiveEligible(task, allowUnsent=false) {
    return typeof task.space==='string' && !task.legacy && !task.readOnly && ['completed','cancelled','error'].includes(task.state) &&
      !this.starting.has(task.taskId) && !this.observations.has(task.taskId) && !this.taskActivity.has(task.taskId) &&
      !task.recoveryRequired && !task.unknownAnswer && !task.awaitingAsync && !task.pendingIds?.length && !task.operations.some(op=>op.outcome==='pending') &&
      !task.continuations?.length && task.limitContinuation?.state!=='pending' && (allowUnsent || (task.nextInput == null && !task.unsentInputs?.length)) &&
      !this.chatSubscribed(task.taskId) && !this.adapter.pending(task).length;
  }
  holdTask(task) {
    if(!this.archive)return ()=>{};
    const id=task.taskId;
    const previous=this.taskActivity.get(id) || 0;
    this.taskActivity.set(id,previous+1);
    if(!previous && this.tasks.has(id) && ['completed','cancelled','error'].includes(task.state))this.notifyArchive(task.space);
    return ()=>{
      const count=this.taskActivity.get(id);
      if(count>1)this.taskActivity.set(id,count-1);
      else {this.taskActivity.delete(id);if(this.tasks.has(id) && ['completed','cancelled','error'].includes(task.state))this.notifyArchive(task.space);}
    };
  }
  async duringTask(task, action) {
    const release=this.holdTask(task);
    try {return await action();} finally {release();}
  }
  notifyArchive(space) {try {this.archiveChanged?.(space);} catch {}}
  archiveTask(task) {
    try {this.archive.put(task);} catch {throw fail('storage_unavailable','Task archive is unavailable.');}
    this.tasks.delete(task.taskId);
    this.observedAt.delete(task.taskId);
    this.overtakenStarts.delete(task.taskId);
  }
  delayArchiveSweep() {this.nextArchiveSweep=this.now()+RETENTION_START_GRACE;}
  sweepArchive() {
    if(!this.archive || this.paused || this.closed)return;
    const now=this.now();
    if(!this.archiveSweep){
      if(now<this.nextArchiveSweep)return;
      this.nextArchiveSweep=now+RETENTION_INTERVAL;
      this.archiveSweep=this.tasks.values();this.archiveCutoff=now-RETENTION_AGE;
    }
    const spaces=new Set();let archived=0;
    try {
      for(let examined=0;examined<256 && archived<32;examined++){
        const {done,value:task}=this.archiveSweep.next();
        if(done){this.archiveSweep=null;break;}
        if(!(task.updatedAt<this.archiveCutoff) || !this.archiveEligible(task))continue;
        this.archiveTask(task);spaces.add(task.space);archived++;
      }
    } catch {this.archiveSweep=null;this.archive.notice('archive_record_unavailable');}
    finally {for(const space of spaces)this.notifyArchive(space);}
  }
  clearFinished(space,{dryRun=false,expected}={}) {
    const candidates=[];let skipped=0,withUnsent=0;
    for(const task of this.tasks.values()){
      if(task.space!==space)continue;
      if(!this.archiveEligible(task,true)){skipped++;continue;}
      candidates.push(task);if(task.unsentInputs?.length || task.nextInput != null)withUnsent++; // A terminal task never sends a leftover nextInput by itself.
    }
    const counts={archived:candidates.length,skipped,withUnsent};
    if(dryRun)return counts;
    if(expected && (expected.archived!==counts.archived || expected.withUnsent!==counts.withUnsent))throw fail('archive_changed','Finished task counts changed. Try again.');
    let archived=0;
    try {for(const task of candidates){this.archiveTask(task);archived++;}}
    finally {if(archived)this.notifyArchive(space);}
    return counts;
  }
  pruneClosed(space,{requiredSlots=0,loading=false}={}){
    if(!this.archive)return;
    const closed=[...this.tasks.values()].filter(task=>task.space===space && task.closedAt && (requiredSlots || loading
      ? ['completed','cancelled','error'].includes(task.state) && !task.recoveryRequired && !this.starting.has(task.taskId)
      : this.archiveEligible(task)))
      .sort((a,b)=>b.closedAt-a.closedAt || b.createdAt-a.createdAt || a.taskId.localeCompare(b.taskId));
    const retain=requiredSlots ? Math.max(0,closed.length-requiredSlots) : this.keepClosed;
    let archived=0;
    try {for(const task of closed.slice(retain)){this.archiveTask(task);archived++;}}
    finally {if(archived)this.notifyArchive(space);}
  }
  ensureStorage(space,persist=false){
    if(!this.archive){if(this.tasks.size>=1000)throw fail('limit',persist?'Task storage limit reached.':'Task storage limit reached. Archive tasks while the bridge is stopped.');return;}
    const count=()=>[...this.tasks.values()].filter(task=>task.space===space).length;
    const requiredSlots=count()-this.maxStoredPerSpace+1;
    if(requiredSlots>0)this.pruneClosed(space,{requiredSlots});
    if(count()>=this.maxStoredPerSpace)throw fail('limit','Task storage limit reached for this space. Close finished tasks first.');
  }
  save(task) {
    if(this.closed && this.serviceRecovery)return;
    if(this.serviceRecovery && ['completed','error','cancelled'].includes(task.state) && !task.recoveryRequired)this.preserveQueued(task);
    if(this.scope && task.state==='cancelled'){task.error=null;delete task.blockedReason;delete task.blockedUntil;}
    const restoring=this.archive && !this.tasks.has(task.taskId) && this.archive.get(task.taskId);
    const staysArchived=restoring && ['completed','cancelled','error'].includes(task.state) && !task.recoveryRequired;
    if(restoring && !staysArchived){this.ensureStorage(task.space);this.archive.restored(task);}
    task.updatedAt = this.archive ? this.now() : Date.now(); task.revision = (task.revision || 0) + 1;
    if(staysArchived)this.archive.put(task);
    else {this.store.write('mcp-task', task.taskId, task);if(restoring)this.tasks.set(task.taskId,task);}
    for (const waiter of this.waiters) waiter.check();
    // Projection failures never change the durable execution outcome.
    try { this.changed?.(task); } catch {}
  }
  preserveQueued(task) {
    if(task.nextInput && task.queuedRecoveryInput){inputRecovery.remember(task,task.nextInput);delete task.nextInput;delete task.queuedRecoveryInput;}
    for(const text of task.continuations || [])inputRecovery.remember(task,text);
    task.continuations=[];
  }
  release(task) {
    if(this.closed && this.serviceRecovery)return;
    directories.release(this.directoryStore,task.projectDirectory,task.taskId);
    // Best-effort cleanup must never change the durable task outcome, even on synchronous failure.
    this.trackCleanup(()=>this.adapter.release?.(task),task);
  }
  trackCleanup(action,task) {
    try {
      const result=action();
      if (!result?.then) return;
      this.handoverActivity++;
      const release=task && this.holdTask(task);
      const work=Promise.resolve(result).catch(()=>{}).finally(()=>{this.cleanup.delete(work);release?.();});
      this.cleanup.add(work);
    } catch {}
  }
  unfinishedCount() {
    return [...this.tasks.values()].filter(task=>active.has(task.state) || task.recoveryRequired).length;
  }
  get handoverBusy() {
    return this.executing || this.starting.size > 0 || this.launches.size > 0 || this.observations.size > 0 ||
      this.operations.size > 0 || this.cleanup.size > 0 || this.unfinishedCount() > 0 ||
      [...this.tasks.values()].some(task=>task.unknownAnswer || task.continuations?.length ||
        task.queuedRecoveryInput && task.nextInput);
  }
  pause() { this.paused=true; }
  resume() { this.paused=false;if(this.unfinishedCount())this.schedule(); }
  limit() { const value = Number(this.maxParallel()); return Number.isInteger(value) && value >= 1 ? Math.min(value, MAX_PARALLEL) : 1; }
  visible(task) { return (!this.scope || this.scope() === this.spaceOf(task)) && this.taskFilter(this.spaceOf(task), task); }
  get(id) { const task = this.tasks.get(id) || this.archive?.get(id); if (!task || !this.visible(task)) throw fail('unknown_task', 'Unknown taskId'); return task; }
  recordSelection(session) {
    const task=[...this.tasks.values()].find(task=>task.sessionKey===session.key);
    if(!task || !session.lastSelection || task.chatId && task.chatId!==session.id)return;
    task.lastSelection={...session.lastSelection};this.save(task);
  }
  view(task, brief = false, unsentAfter, fullRecovery=false) {
    const report = task.report;
    const reportFields = brief ? {reportSummary:report ? {
      source:report.source, resultPreview:report.result.slice(0,500) + (report.result.length > 500 ? '…' : ''),
      resultLength:report.result.length, changedFiles:report.changedFiles,
      checksCount:report.checks.length, remainingIssuesCount:report.remainingIssues.length,
    } : null} : {report:report || null};
    return JSON.parse(JSON.stringify({taskId:task.taskId, state:task.state, progress:task.progress,
      chatId:task.chatId || null, projectDirectory:task.projectDirectory, createdAt:task.createdAt,
      lastSelection:task.lastSelection || null, updatedAt:task.updatedAt, revision:task.revision || 0, accessMode:task.accessMode || null, ...reportFields, error:task.error || null,
      ...(this.scope || task.waitingLimit ? {waitingLimit:task.state === 'waiting_limit' ? task.waitingLimit : null} : {}),
      queuedContinuations:task.continuations?.length || 0,
      ...(fullRecovery?inputRecovery.page(task,unsentAfter):inputRecovery.counts(task)),
      recoveryRequired:recoveryRequired(task), pendingRequests:this.adapter.pending(task)}));
  }
  summary(task) {
    return JSON.parse(JSON.stringify({taskId:task.taskId, title:(task.description || '').slice(0,160), state:task.state,
      progress:task.progress, chatId:task.chatId || null, projectDirectory:task.projectDirectory, createdAt:task.createdAt,
      lastSelection:task.lastSelection || null, updatedAt:task.updatedAt, revision:task.revision || 0, hasReport:!!task.report, error:task.error || null,
      ...(this.scope || task.waitingLimit ? {waitingLimit:task.state === 'waiting_limit' ? task.waitingLimit : null} : {}),
      ...inputRecovery.counts(task),
      recoveryRequired:recoveryRequired(task), pendingRequests:this.adapter.pending(task).length}));
  }
  operation(requestId, method, args, action) {
    string(requestId, 'requestId', 128);
    const hash = fingerprint([method, args]);
    const operationKey = this.scope ? this.scope() + '\0' + requestId : requestId;
    const inFlight=this.operations.get(operationKey);
    if(inFlight){if(inFlight.hash!==hash)throw fail('request_conflict','requestId was already used for different arguments.');return inFlight.promise;}
    for (const task of this.tasks.values()) {
      if (!this.visible(task)) continue;
      const found = task.operations.find(op => op.requestId === requestId);
      if (found) {
        if (found.hash !== hash) throw fail('request_conflict', 'requestId was already used for different arguments.');
        if (found.outcome === 'rejected') throw fail('approval_rejected', 'This approval response failed earlier. Check pendingRequests with get_task and answer again with a new requestId if it is still pending.');
        return this.view(task);
      }
    }
    if(this.archive){
      const archived=this.archive.request(this.scope(),requestId);
      if(archived){
        if(archived.operation.hash!==hash)throw fail('request_conflict','requestId was already used for different arguments.');
        if(archived.operation.outcome==='rejected')throw fail('approval_rejected','This approval response failed earlier.');
        return this.view(archived.task);
      }
    }
    const result=action({requestId, hash});
    if(result?.then){
      const promise=Promise.resolve(result).finally(()=>this.operations.delete(operationKey));
      this.operations.set(operationKey,{hash,promise});return promise;
    }
    return result;
  }
  list(args) {
    const limit = args.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail('invalid_argument', 'Invalid limit');
    if (args.state !== undefined && !states.includes(args.state)) throw fail('invalid_argument', 'Invalid state');
    let after = null;
    if (args.cursor !== undefined) {
      const match = /^(\d{1,16}):([\w-]{1,64})$/.exec(Buffer.from(string(args.cursor, 'cursor', 200), 'base64url').toString());
      if (!match) throw fail('invalid_argument', 'Invalid cursor');
      after = {createdAt:Number(match[1]), taskId:match[2]};
    }
    const directory = args.projectDirectory === undefined ? null : directoryFilter(string(args.projectDirectory, 'projectDirectory', 4096));
    // Creation order keeps pages stable while active tasks keep updating.
    const order = (a,b) => (b.createdAt-a.createdAt) || (a.taskId<b.taskId?-1:a.taskId>b.taskId?1:0);
    const matches = [...this.tasks.values()].filter(t => this.visible(t) && (!args.state || t.state===args.state) && (!directory || t.projectDirectory===directory))
      .sort(order).filter(t => !after || order(t, after) > 0);
    const page = matches.slice(0, limit), last = page[page.length-1];
    return {tasks:page.map(t=>this.summary(t)), nextCursor:matches.length>limit ? Buffer.from(last.createdAt+':'+last.taskId).toString('base64url') : null};
  }
  checkpointDelay(tasks,deadline) {
    const now=Date.now();
    const future=tasks.filter(t=>t.state==='waiting_limit' && t.waitingLimit?.resetAt>now).map(t=>t.waitingLimit.resetAt);
    return Math.max(1,Math.min(deadline,...future)-now);
  }
  wait(args) {
    let task = this.get(args.taskId);
    const owner=this.spaceOf(task);
    const refresh=()=>{if(this.archive){const current=this.tasks.get(args.taskId)||this.archive.get(args.taskId);if(!current || this.spaceOf(current)!==owner)throw fail('unknown_task','Unknown taskId');task=current;}};
    if (args.brief !== undefined && typeof args.brief !== 'boolean') throw fail('invalid_argument', 'Invalid brief');
    const seconds = args.waitSeconds ?? 600, after = args.afterRevision;
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_WAIT_SECONDS) throw fail('invalid_argument', 'Invalid waitSeconds');
    if (after !== undefined && (!Number.isInteger(after) || after < 0)) throw fail('invalid_argument', 'Invalid afterRevision');
    const ready = () => {refresh();return settled(task) && (after === undefined || (task.revision || 0) > after);};
    if (ready() || this.closed) return {...this.view(task, args.brief), timedOut:false};
    return new Promise((resolve,reject) => {
      const signal=this.signal?.();
      const release=this.holdTask(task);
      const finish = (timedOut,error) => { clearTimeout(timer); signal?.removeEventListener('abort',abort); this.waiters.delete(waiter); try{if(error)throw error;refresh();resolve({...this.view(task, args.brief), timedOut});}catch(failure){reject(failure);}finally{release();} };
      const abort=()=>finish(true);
      const waiter = {check:()=>{try{if (ready()) finish(false);}catch(error){finish(false,error);}}, close:()=>finish(true)};
      let timer;
      const deadline=this.scope?Date.now()+seconds*1000:null;
      const arm=()=>{clearTimeout(timer);timer=setTimeout(()=>finish(true),this.scope?this.checkpointDelay([task],deadline):seconds*1000);};
      const check=waiter.check;waiter.check=()=>{check();if(this.scope && this.waiters.has(waiter))arm();};
      this.waiters.add(waiter);arm();signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    });
  }
  // Wakes on the first of several tasks that needs attention, so a client running tasks in parallel waits once.
  waitAny(args) {
    if (!Array.isArray(args.taskIds) || !args.taskIds.length || args.taskIds.length > 50 || new Set(args.taskIds).size !== args.taskIds.length) throw fail('invalid_argument', 'Invalid taskIds');
    if (args.brief !== undefined && typeof args.brief !== 'boolean') throw fail('invalid_argument', 'Invalid brief');
    const seconds = args.waitSeconds ?? 600;
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_WAIT_SECONDS) throw fail('invalid_argument', 'Invalid waitSeconds');
    const tasks = args.taskIds.map(id => this.get(id));
    const result = timedOut => {
      const value={settled:tasks.filter(settled).map(t=>this.view(t, args.brief)), waiting:tasks.filter(t=>!settled(t)).map(t=>t.taskId), timedOut,
        ...(this.scope ? {waitingLimits:tasks.filter(t=>t.state==='waiting_limit').map(t=>({taskId:t.taskId,...t.waitingLimit}))} : {})};
      if(Buffer.byteLength(JSON.stringify({result:value}))>1024*1024)throw fail('response_too_large','MCP response exceeds the 1 MiB transport limit. Retry with brief:true or fewer taskIds.');
      return value;
    };
    if (tasks.some(settled) || this.closed) return result(false);
    return new Promise((resolve,reject) => {
      const signal=this.signal?.();
      const releases=tasks.map(task=>this.holdTask(task));
      const finish = timedOut => { clearTimeout(timer); signal?.removeEventListener('abort',abort); this.waiters.delete(waiter); try{resolve(result(timedOut));}catch(error){reject(error);}finally{for(const release of releases)release();} };
      const abort=()=>finish(true);
      const waiter = {check:()=>{ if (tasks.some(settled)) finish(false); }, close:()=>finish(true)};
      let timer;
      const deadline=this.scope?Date.now()+seconds*1000:null;
      const arm=()=>{clearTimeout(timer);timer=setTimeout(()=>finish(true),this.scope?this.checkpointDelay(tasks,deadline):seconds*1000);};
      const check=waiter.check;waiter.check=()=>{check();if(this.scope && this.waiters.has(waiter))arm();};
      this.waiters.add(waiter);arm();signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    });
  }
  call(name, args = {}) {
    if (this.closed) throw fail('bridge_stopped', 'MCP executor is closed.');
    if (name === 'get_task') {
      if (args.brief !== undefined && typeof args.brief !== 'boolean') throw fail('invalid_argument', 'Invalid brief');
      const task=this.get(args.taskId);
      if(args.unsentAfter!==undefined && (typeof args.unsentAfter!=='string' || !inputRecovery.visible(task).some(row=>row.id===args.unsentAfter)))throw fail('invalid_argument','Invalid unsentAfter');
      return this.view(task, args.brief,args.unsentAfter,args.brief!==true);
    }
    if (name === 'wait_task') return this.wait(args);
    if (name === 'wait_tasks') return this.waitAny(args);
    if (name === 'reload_window') {
      if (args.force !== undefined && typeof args.force !== 'boolean') throw fail('invalid_argument', 'Invalid force');
      const running = [...this.tasks.values()].filter(t=>['running','waiting_approval'].includes(t.state)).length;
      if (running && !args.force) throw fail('task_active', running+' MCP task(s) are running; wait for them, or pass force:true (interrupted turns then need recovery).');
      return Promise.resolve(this.adapter.reloadWindow?.(args.force === true)).then(()=>({reloading:true}));
    }
    if (name === 'list_models') return Promise.resolve(this.adapter.models?.() ?? []).then(models=>({models}));
    if (name === 'close_task') {
      const task = this.get(args.taskId);
      if (!['completed','cancelled','error'].includes(task.state) || recoveryRequired(task)) throw fail('task_active', 'Only finished tasks can have their chat closed.');
      const wasArchived=this.archive && !this.tasks.has(task.taskId);
      const release=this.holdTask(task);
      let result;
      try {result=this.adapter.closeChat?.(task);}catch(error){release();throw error;}
      return Promise.resolve(result).then(closed=>{
        release();
        if(this.archive){
          const activeTask=this.tasks.get(task.taskId);
          const current=activeTask===task ? task : !activeTask && wasArchived ? this.archive.get(task.taskId) : null;
          if(current && ['completed','cancelled','error'].includes(current.state) && !current.recoveryRequired && (activeTask || !current.closedAt)){
            current.closedAt=this.now();this.save(current);
            if(activeTask)this.pruneClosed(current.space);
          }
        }
        return {taskId:task.taskId, state:task.state, chatClosed:!!closed};},
        error=>{release();throw fail('task_active', String(error?.message || 'The task chat could not be closed.').slice(0,200)); });
    }
    if (name === 'list_tasks') return this.list(args);
    if (name === 'submit_task') return this.operation(args.requestId, name, args, op => {
      connected(this.adapter);
      string(args.description, 'description'); string(args.acceptanceCriteria, 'acceptanceCriteria', 20000);
      if (args.model !== undefined) string(args.model, 'model', 200);
      if (args.effort !== undefined) string(args.effort, 'effort', 40);
      this.ensureStorage(this.scope?.());
      let projectDirectory;
      try { projectDirectory = this.scope ? require('./service-space.cjs').canonical(args.projectDirectory) : directories.canonical(args.projectDirectory); }
      catch { throw fail('invalid_directory', 'projectDirectory must be an existing absolute directory.'); }
      const persist=connection=>{
      if(this.closed)throw fail('bridge_stopped','MCP executor is closed.');
      this.ensureStorage(this.scope?.(),true);
      const task = {taskId:randomUUID(), sessionKey:randomUUID(), state:'queued', progress:'Queued',
        projectDirectory, description:args.description,
        acceptanceCriteria:args.acceptanceCriteria, model:args.model, effort:args.effort,
        modelDefaults:this.adapter.modelDefaults?.(),
        ...(this.scope ? {space:this.scope()} : {}), connection:connection || this.adapter.connection(), operations:[op], createdAt:Date.now()};
      this.save(task); this.tasks.set(task.taskId, task); this.schedule(); return this.view(task);
      };
      return this.adapter.ensureConnection?available(this.adapter).then(persist):persist();
    });
    if (this.scope && ['continue_task','cancel_task'].includes(name)) this.get(args.taskId);
    if (!['continue_task','cancel_task'].includes(name)) throw fail('invalid_argument', 'Unknown tool');
    return this.operation(args.requestId, name, args, op => {
      const task = this.get(args.taskId);
      if (task.operations.length >= 1000) throw fail('limit', 'Task operation limit reached.');
      if (name === 'continue_task') {
        if (args.approval) {
          if(task.unknownAnswer || recoveryRequired(task))throw fail('delivery_unknown','Previous delivery needs reconciliation. Inspect the chat and wait for recovery; do not resend the answer.');
          const pending = this.adapter.pending(task).find(p=>String(p.id)===String(args.approval.id));
          if (!pending || task.state !== 'waiting_approval') throw fail('approval_not_pending', 'Approval request is no longer pending.');
          // Durable intent first: a lost reply must never replay an approval.
          op.outcome='pending';op.approvalId=String(args.approval.id);
          if(op.approvalId.startsWith('async-question:'))task.unknownAnswer=op.approvalId;
          task.operations.push(op); this.save(task);
          const release=this.holdTask(task);
          const settleArchivedApproval=outcome=>{
            if(!this.archive || this.tasks.get(task.taskId)===task)return null;
            // Capacity pruning can archive the task while its approval is pending.
            // Apply only the answer's outcome to the current record, preserving any continuation.
            const current=this.get(task.taskId);
            const pendingOp=current.operations.find(value=>value.requestId===op.requestId && value.hash===op.hash && value.outcome==='pending');
            if(pendingOp){
              pendingOp.outcome=outcome;
              if(outcome!=='unknown' && current.unknownAnswer===op.approvalId)delete current.unknownAnswer;
              this.save(current);
            }
            return current;
          };
          return Promise.resolve().then(()=>this.adapter.answer(task, args.approval)).then(()=>{
            const current=settleArchivedApproval('applied');
            if(current)return this.view(current);
            delete task.unknownAnswer;
            op.outcome='applied'; task.state='running'; task.progress='Approval response sent'; this.save(task); return this.view(task);
          }, error=>{
            if(error?.deliveryOutcome==='unknown'){
              if(!settleArchivedApproval('unknown')){
                op.outcome='unknown';task.state='error';task.recoveryRequired=true;task.needsReconcile=true;
                task.progress='Waiting to reconcile answer delivery';task.error='Answer delivery is unknown; input was not retried.';
                this.save(task);this.schedule();
              }
              throw fail('delivery_unknown','Answer delivery could not be confirmed. Wait for reconciliation and inspect the chat; do not resend.');
            }
            if(!settleArchivedApproval('rejected')){delete task.unknownAnswer;op.outcome='rejected';this.save(task);}
            throw fail('approval_rejected', 'Approval response was rejected: ' + String(error?.message || 'unknown reason').slice(0,200));
          }).finally(release);
        }
        string(args.clarification, 'clarification');
        connected(this.adapter, task);
        if(this.serviceRecovery){recovery.retryRead(task);task.readRetryEpoch=(task.readRetryEpoch || 0)+1;}
        if(this.archive)delete task.closedAt;
        if(active.has(task.state)) {
          task.continuations ||= [];
          if(task.continuations.length>=20)throw fail('limit', 'Too many queued continuations.');
          task.continuations.push(args.clarification);
        } else {this.overtakenStarts.delete(task.taskId);if(this.serviceRecovery){
          if(task.inputAttempt?.refused)inputRecovery.settle(task,task.inputAttempt.id,true);
          if(task.nextInput && task.queuedRecoveryInput)inputRecovery.remember(task,task.nextInput);
          delete task.queuedInputRecoveryId;
          task.queuedRecoveryInput=true;recovery.manualInput(task);
        }task.nextInput=args.clarification; task.state='queued'; task.error=null; task.cancelRequested=false; delete task.waitId;task.waitingLimit=null;
          if(this.adapter.readinessBudget)delete task.serviceReadiness;}
        task.progress='Continuation queued';
      } else {
        if(this.serviceRecovery){recovery.retryRead(task);task.readRetryEpoch=(task.readRetryEpoch || 0)+1;}
        // The active attempt is handled by start()/reconciliation; only queued
        // inputs are safe recovery here, never an in-flight nextInput.
        if(task.state==='queued' && !task.recoveryRequired && !this.starting.has(task.taskId) && task.nextInput)
          inputRecovery.remember(task,task.nextInput);
        for(const text of task.continuations || [])inputRecovery.remember(task,text);
        // Record no-op cancellations too, so a replayed request can never cancel a later turn.
        if (!active.has(task.state) && !task.recoveryRequired) { task.operations.push(op); this.save(task); return this.view(task); }
        task.cancelRequested=true;
        if(task.limitContinuation?.state==='pending') {delete task.nextInput;delete task.limitContinuation;}
        if(this.scope){task.error=null;delete task.blockedReason;delete task.blockedUntil;}
        task.continuations=[];
        if (['queued','waiting_limit'].includes(task.state) && !task.recoveryRequired) {
          task.waitingLimit=null;
          task.state='cancelled'; task.progress='Cancelled before execution';
          this.overtakenStarts.delete(task.taskId);
          this.release(task);
        } else { task.state='running';task.progress='Cancellation requested'; }
      }
      task.operations.push(op); this.save(task);
      if (name === 'cancel_task' && task.state === 'cancelled' && task.waitId) this.trackCleanup(()=>this.adapter.cancelWait?.(task),task);
      if (name === 'cancel_task' && task.state !== 'cancelled') {
        const release=this.holdTask(task);
        let result;
        try {result=this.adapter.cancel(task);}catch(error){release();throw error;}
        void Promise.resolve(result).catch(()=>{
          if(this.archive && this.tasks.get(task.taskId)!==task)return;
          task.error='Cancellation could not be confirmed; query task again.';this.save(task);
        }).finally(release);
      }
      this.schedule(); return this.view(task);
    });
  }
  schedule(delay = 50) {
    if (this.closed || this.scheduled) return;
    this.scheduled = setTimeout(()=>{ this.scheduled=null; void this.tick().catch(()=>{}); }, delay);
    this.scheduled.unref?.();
  }
  // Polling saves only real changes, so revision and updatedAt mean "something happened".
  update(task, change) {
    // Pending request IDs count too: a new approval must wake waiters even when the state stays waiting_approval.
    const observed = () => JSON.stringify([task.state, task.progress, task.chatId, task.report, task.recoveryRequired, task.error, task.pendingIds]);
    const before = observed();
    const beforeRecovery=task.unsentInputs;
    change();
    if (observed() !== before || task.unsentInputs!==beforeRecovery) this.save(task);
  }
  // Blocked tasks are re-probed at most once a second, even while other tasks keep the scheduler busy.
  block(task, reason) { task.blockedUntil=Date.now()+1000; this.update(task, ()=>{ task.progress=reason; }); return 'blocked'; }
  async prepare(task) {
    // A throttled task whose recovered turn is still live keeps occupying its slot.
    if (task.blockedUntil > Date.now()) return task.liveRecovery ? 'stopped' : 'blocked';
    try { this.adapter.assertConnection(task); }
    catch { return this.block(task, 'Waiting for the selected companion connection; inspect the Rundix MCP panel'); }
    // Recovery only observes the old chat; it never resubmits its old input.
    if (task.recoveryRequired) {
      if(this.serviceRecovery)return task.liveRecovery && !recovery.slowRecovery(task)?'stopped':'blocked';
      let status;
      try { status = await this.adapter.status(task); }
      catch { return this.block(task,'Previous chat status unavailable; restore the connection'); }
      if (this.closed) return 'stopped';
      if (!status.done) {
        if(status.pending && !task.unknownAnswer){task.state='waiting_approval';task.progress=status.progress || 'Waiting for approval';this.save(task);return 'stopped';}
        if (task.cancelRequested) { task.state='running'; task.progress='Cancellation requested'; this.save(task); return 'stopped'; }
        // A live recovered turn still occupies a slot, even before it is observed again.
        task.liveRecovery=true; this.block(task, 'Waiting for the previous turn of this chat to finish'); return 'stopped';
      }
      task.recoveryRequired=false; task.liveRecovery=false;
    }
    if (task.cancelRequested) {
      task.state='cancelled'; task.progress='Cancellation confirmed';
      this.release(task); this.save(task); return 'handled';
    }
    try { directories.reserve(this.directoryStore,task.projectDirectory,task.taskId); }
    catch (error) {
      const code=error.code==='DIRECTORY_BUSY'?'directory_busy':/reserved/.test(error.message)?'directory_reserved':'directory_unavailable';
      const reason=code==='directory_busy' ? 'Waiting: a turn is still running in this project directory' : code==='directory_reserved' ? 'Waiting: project directory is used by another MCP task or chat' : 'Waiting: project directory is unavailable';
      if(task.progress!==reason)this.log({code:'task_'+code}); // once per change, not per 1-second retry
      return this.block(task, reason);
    }
    return 'ready';
  }
  statusFailed(task) {
    recovery.readFailed(task,this.now());
    this.update(task, () => {
      task.recoveryRequired=true;task.needsReconcile=true;
      // Queued user input remains queued; a healthy live turn remains running.
      if(!['queued','running','waiting_approval'].includes(task.state))
        task.error='Chat status temporarily unavailable; retrying automatically.';
    });
    // Retry bookkeeping alone must not churn visible revisions.
    this.store.write('mcp-task',task.taskId,task);
  }
  async observe(task) {
    let status;
    const observedRevision=task.revision;
    try { status = await this.adapter.status(task); }
    catch {
      if(this.closed || this.scope && task.revision!==observedRevision)return;
      if(this.serviceRecovery)this.statusFailed(task);
      else {
        task.state='error';task.recoveryRequired=true;task.needsReconcile=true;
        task.error='Chat status unavailable. Restore the connection and explicitly continue after inspecting the chat.';
        this.save(task);
      }
      return;
    }
    if (this.closed) return;
    if(this.scope && task.revision!==observedRevision)return;
    const hadReadFailure=this.serviceRecovery && !!task.statusRead;
    if(this.serviceRecovery)recovery.retryRead(task);
    this.update(task, ()=>{
      for(const id of status.inputDeliveredIds || [])inputRecovery.confirm(task,id);
      if(task.state==='error' && task.recoveryRequired && !status.answerUnknown)task.error=status.error || null;
      task.pendingIds=this.adapter.pending(task).map(r=>String(r.id));
      if (status.chatId) task.chatId=status.chatId;
      if(status.answerUnknown){task.state='error';task.recoveryRequired=true;task.progress=status.progress;}
      else if (status.done) {
        const refusedId=status.emptyThreadAttemptId || (task.inputAttempt?.refused?task.inputAttempt.id:null);
        // Preparing is a durable proof that this input never reached turn/start.
        // Terminal evidence belongs to the previous turn, including after restart.
        if(this.serviceRecovery && !status.notSent && task.deliveryPhase==='preparing' && task.nextInput && !task.cancelRequested){
          inputRecovery.requeue(task,refusedId);
          if(task.limitContinuation?.state==='pending'){task.waitId ||= randomUUID();recovery.enterLimitWait(task,this.now());}
          else {task.queuedRecoveryInput=true;task.state='queued';task.recoveryRequired=false;task.error=null;task.progress='Unsent input queued';}
          return;
        }
        inputRecovery.settle(task,refusedId,true);
        if(this.adapter.limitRecovery && status.exhaustedTurnId && !task.cancelRequested && task.queuedRecoveryInput && task.nextInput) {
          task.continuations=[task.nextInput,...(task.continuations || [])];delete task.nextInput;delete task.queuedRecoveryInput;
        }
        if (this.adapter.limitRecovery && status.exhaustedTurnId && !task.cancelRequested && recovery.continueAfterLimit(task,status.exhaustedTurnId)) {
          task.waitId=randomUUID();recovery.enterLimitWait(task,this.now());
          return;
        }
        if(this.serviceRecovery && !status.notSent && task.queuedRecoveryInput && task.nextInput && !task.cancelRequested){task.state='queued';task.recoveryRequired=false;task.error=null;task.progress='Continuation queued';return;}
        if(this.serviceRecovery && status.interruptedByRestart){
          // Not a cancel: queued continuations stay; Continue resumes the same chat.
          task.state='error';task.recoveryRequired=false;task.needsReconcile=false;task.report=status.report;
          task.progress='Interrupted by restart — Continue to resume';
          task.error='The turn was interrupted when Codex restarted. Continue to resume the same chat.';
          this.release(task);return;
        }
        if(this.serviceRecovery && !status.exhaustedTurnId && !status.failed && !status.cancelled)recovery.successfulTurn(task);
        task.state=status.cancelled?'cancelled':status.failed?'error':'completed';
        task.progress='Turn finished'; task.report=status.report; task.recoveryRequired=false;
        if(task.state==='completed' && task.continuations?.length){task.nextInput=task.continuations.shift();if(this.serviceRecovery)task.queuedRecoveryInput=true;task.state='queued';task.progress='Continuation queued';
          if(this.adapter.readinessBudget)delete task.serviceReadiness;}
        else this.release(task);
      } else { task.state=status.pending?'waiting_approval':'running'; task.progress=status.progress || task.progress; }
    });
    if(hadReadFailure)this.store.write('mcp-task',task.taskId,task);
  }
  async tick() {
    if (this.closed || this.paused || this.executing) return;
    this.executing=true;
    try {
      const observable=task=>(['running','waiting_approval'].includes(task.state) || task.state==='error' && task.recoveryRequired || this.serviceRecovery && task.state==='queued' && task.recoveryRequired) && !this.starting.has(task.taskId);
      const observed=[...this.tasks.values()].filter(observable);
      for(const task of observed.sort((a,b)=>(this.observedAt.get(a.taskId)||0)-(this.observedAt.get(b.taskId)||0))){
        // An earlier await may have changed this task (continue_task queues it): re-check like 0.4.1.
        if(!observable(task))continue;
        if(this.serviceRecovery){
          if(this.observations.has(task.taskId) || !recovery.canRead(task,this.now()) || this.observations.size>=3)continue;
          this.observedAt.set(task.taskId,Date.now());
          this.handoverActivity++;
          const work=this.observe(task).catch(()=>{}).finally(()=>{this.observations.delete(task.taskId);this.schedule();});
          this.observations.set(task.taskId,work);
        }else await this.observe(task);
      }
      if(this.serviceRecovery)await Promise.resolve();
      // Up to maxParallel turns run at once; directory leases keep one turn per project/worktree.
      // Ambiguous turns reserve capacity until observation proves they stopped, even if the last read failed.
      const counted = new Set([...this.tasks.values()].filter(t=>t.state==='queued' && t.recoveryRequired && !(this.serviceRecovery && recovery.slowRecovery(t))).map(t=>t.taskId));
      let capacity = this.limit() - [...this.tasks.values()].filter(t=>(['running','waiting_approval'].includes(t.state) || t.state==='error' && t.recoveryRequired) && !(this.serviceRecovery && recovery.slowRecovery(t))).length - counted.size;
      // A blocked task must not stall tasks for other directories; order within one directory is preserved.
      const blocked = new Set();
      for (const task of [...this.tasks.values()].filter(t=>t.state==='queued').sort((a,b)=>a.createdAt-b.createdAt)) {
        if (capacity <= 0 && !counted.has(task.taskId)) continue;
        if (blocked.has(task.projectDirectory)) continue;
        this.handoverActivity++;
        const release=this.holdTask(task);
        let outcome;
        try {outcome=await this.prepare(task);} finally {release();}
        if (this.paused) return;
        // start() releases the fresh reservation itself if the executor closed meanwhile.
        // Starting can wait for a quota reset; it runs alongside the scheduler so other tasks keep being observed.
        if (outcome === 'ready') { if (!counted.has(task.taskId)) capacity--; this.launch(task); continue; }
        if (this.closed) return;
        // A live recovered turn or a pending cancellation still occupies a slot.
        if (outcome === 'stopped') { if (!counted.has(task.taskId)) capacity--; blocked.add(task.projectDirectory); continue; }
        if (outcome === 'blocked') { blocked.add(task.projectDirectory); continue; }
        if(counted.has(task.taskId))capacity++;
      }
    } finally {
      this.executing=false;
      // Only blocked queued tasks remain: retry once a second instead of re-probing every 50 ms.
      const tasks=[...this.tasks.values()];
      if (tasks.some(t=>['running','waiting_approval'].includes(t.state) && !(this.serviceRecovery && recovery.slowRecovery(t)))) this.schedule();
      else if (tasks.some(t=>(active.has(t.state) || t.recoveryRequired))) this.schedule(1000);
    }
  }
  idle() { return Promise.all([...this.launches,...this.observations.values()]); }
  launch(task) {
    this.starting.add(task.taskId);
    const started = this.start(task).catch(()=>{}).finally(()=>{
      this.starting.delete(task.taskId);
      if(this.serviceRecovery)try {this.changed?.(task);} catch {}
      this.schedule();
    });
    this.launches.add(started); void started.finally(()=>this.launches.delete(started));
  }
  async start(task) {
    if (this.closed) { directories.release(this.directoryStore,task.projectDirectory,task.taskId); return; }
    const input=task.nextInput || task.description + '\n\nAcceptance criteria:\n' + task.acceptanceCriteria +
      '\n\nFinish with a report containing result, changed files, checks performed and remaining issues.';
    // Service preparation is durably proven unsent until the transport dispatches.
    // Window delivery bookkeeping retains its existing behavior.
    if(this.serviceRecovery){delete task.inputAttempt;task.deliveryPhase='preparing';task.nextInput=input;task.queuedRecoveryInput=true;}
    else inputRecovery.delivered(task,input);
    task.state='running'; task.progress='Starting existing Codex executor'; task.recoveryRequired=true; task.awaitingPreparation=false; this.save(task);
    try {
      await this.adapter.start(task,input,()=>this.save(task));
      this.overtakenStarts.delete(task.taskId);
      if(this.closed && this.serviceRecovery)return;
      if(!this.serviceRecovery)inputRecovery.delivered(task,input);
      delete task.nextInput;
      delete task.queuedInputRecoveryId;
      task.chatId=this.adapter.chatId(task); this.save(task);
    } catch (error) {
      if(this.closed && this.serviceRecovery)return;
      const overtaken=recovery.overtaken(error) ? (this.overtakenStarts.get(task.taskId) || 0)+1 : 0;
      const retryable=error?.retryable && overtaken<MAX_OVERTAKEN_STARTS;
      if(overtaken && retryable && !task.cancelRequested)this.overtakenStarts.set(task.taskId,overtaken);
      // Another temporary refusal in between must not restart the count, or the two could alternate forever.
      else if(!error?.retryable || !retryable || error.providerWait || task.cancelRequested)this.overtakenStarts.delete(task.taskId);
      // The service exit handler owns settlement, including any new queued input.
      if(this.serviceRecovery && error?.confirmedCliExit)return;
      const retainInput=()=>{
        if(error?.refusedInputAttemptId)inputRecovery.settle(task,error.refusedInputAttemptId,true);
        else inputRecovery.remember(task,input);
      };
      if(this.serviceRecovery)task.chatId=this.adapter.chatId(task) || task.chatId;
      if(error?.providerWait && !task.cancelRequested){
        const recoveryId=inputRecovery.remember(task,input);
        if(recoveryId)task.queuedInputRecoveryId=recoveryId;
        task.nextInput=input;
        task.state='waiting_limit';task.recoveryRequired=false;task.needsReconcile=false;
        task.waitId=error.providerWait.waitId || task.waitId || randomUUID();
        task.waitingLimit={resetAt:error.providerWait.resetAt,reason:error.providerWait.reason};
        task.chatId=this.adapter.chatId(task);
        task.nextCheckAt=Date.now() + (error.providerWait.retryAfterMs || 0);task.retryNotBefore=task.nextCheckAt;
        task.progress='Waiting for provider availability';task.error=null;this.save(task);return;
      }
      // The task keeps a general message; the log names the reason by its code only.
      if(!retryable && !task.cancelRequested)this.log({code:'task_start_refused',errorCode:error?.code || error?.name,rpcCode:error?.rpcCode});
      if(error?.reason==='action_required' && error?.notSent && !error.retryable && !task.cancelRequested){
        retainInput(); task.state='error';task.recoveryRequired=false;task.needsReconcile=false;
        task.error=error.activeWriter ? 'action_required: The chat is open in another Codex program. Close it there, then continue the task.' :
          'action_required: Open companion connection settings and reconnect.';
        task.progress=error.activeWriter ? 'Chat is open elsewhere' : 'Provider action required';
        this.release(task);this.save(task);return;
      }
      if(task.cancelRequested && (task.awaitingPreparation || error?.retryable || error?.notSent)){
        retainInput();
        task.state='cancelled';task.recoveryRequired=false;task.progress='Cancelled before model execution';
        this.release(task);this.save(task);return;
      }
      // Nothing was sent (another turn holds the connection or credentials): wait and start again.
      if(retryable && !task.cancelRequested){
        inputRecovery.requeue(task,error.refusedInputAttemptId);
        if(this.serviceRecovery)task.queuedRecoveryInput=true;
        task.state='queued';task.recoveryRequired=false;task.progress=error.serviceReadiness ? error.progress : 'Waiting to start: the connection is busy with another turn';
        // A sign-in by a neighbour takes seconds.
        task.blockedUntil=Date.now()+(error.connectionOccupied==='lease'?1000:5000);directories.release(this.directoryStore,task.projectDirectory,task.taskId);this.save(task);return;
      }
      if(error?.notSent || error?.retryable){
        retainInput();
        task.state='error';task.recoveryRequired=false;task.needsReconcile=false;
        task.progress='Execution refused before sending';task.error='Execution did not start. Check the connection and chat before continuing.';
        this.release(task);this.save(task);return;
      }
      task.state='error'; task.progress='Execution stopped'; task.error='Execution could not be confirmed. Inspect the chat before continuing; input was not retried.';
      task.needsReconcile=true;
      this.save(task);
    }
  }
  dispose() { this.closed=true; clearTimeout(this.scheduled); for (const waiter of [...this.waiters]) waiter.close(); }
}
module.exports={McpTasks, recoveryRequired, MAX_WAIT_SECONDS};
