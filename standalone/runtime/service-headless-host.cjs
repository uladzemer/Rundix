// Node host for service-owned MCP sessions. UI/editor callbacks never escape
// this module; neither the provider child nor an IPC caller receives core state.
const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {randomUUID, createHash} = require('node:crypto');
const {SessionStore} = require('./store.cjs');
const {createSessionCore} = require('./session-core.cjs');
const {createMcpHost} = require('./mcp-host.cjs');
const {ServiceProvider} = require('./service-provider.cjs');
const {createLanes} = require('./service-lanes.cjs');
const {findCli} = require('./transport.cjs');
const {parseStrict} = require('./service-json.cjs');
const {boundedRead, actionRequired} = require('./service-provider-config.cjs');

const {plainSettings}=require('./service-settings.cjs');
const {startupFailure,attempt,ready,remaining,isTaskAttempt,isReadinessActive,dispatched}=require('./service-readiness.cjs');
const recovery = require('./task-recovery.cjs');
const inputRecovery = require('./mcp-input-recovery.cjs');
const retryableReads = new Set(['account/read', 'account/rateLimits/read', 'config/read', 'model/list',
  'thread/read', 'thread/resume', 'thread/turns/list', 'thread/items/list']);
const {boundedLogger} = require('./service-diagnostics.cjs');
// Several accounts in a row can be rejected; a pause ends one series of attempts.
const MAX_REFUSED_SIGN_INS = 5, REFUSED_SIGN_INS_MS = 60000;
function providerWait(outcome) {
  if (outcome.kind === 'waitUntil') return {waitId:outcome.waitId, resetAt:outcome.resetAt, reason:outcome.reason};
  const reason = {LIMITS_UNKNOWN:'limits_unknown', RESET_UNKNOWN:'reset_unknown', BUSY_ACTIVE:'active_turns'}[outcome.code];
  return reason ? {waitId:outcome.waitId, resetAt:null, reason, retryAfterMs:outcome.retryAfterMs || 0} : null;
}

const noop = () => {};
async function createHeadlessHost({root, generation, providerOptions = {}, resolveCli, clock = {now:Date.now, setTimeout, clearTimeout},
  taskOptions = {}, laneOptions = {}, decorateAdapter,onSessionChanged=()=>{}} = {}) {
  const settings = plainSettings(root), logger = boundedLogger(root);
  const kv = new SessionStore(path.join(root, 'state'));
  const workspaceState = {
    get(key, fallback) { return kv.read('value', createHash('sha256').update(key).digest('hex'))?.value ?? fallback; },
    async update(key, value) { kv.write('value', createHash('sha256').update(key).digest('hex'), {value}); },
  };
  let mcp, disposed = false;
  const sessions = new Map(), threadReleases = new Map(), turnAliases = {accounts:new Map(), models:new Map()};
  const log = logger;
  const lanes = createLanes({sessions, tasks:() => mcp?.tasks, createLane, clock, log, ...laneOptions});
  const first = {};
  Object.assign(first, lanes.add());
  const {core, provider} = first;
  core.allPendingRequests = {*values() {for (const lane of lanes.list) yield* lane.core.pendingRequests.values();}};
  function createLane(number) {
    const lane = {number, scope:{sessions, threadReleases, chats:lanes.chats}};
    const logger = number === 1 ? log : input => log(input && typeof input === 'object' ? {...input, lane:number} : input);
    const provider = lane.provider = new ServiceProvider({...providerOptions, serviceGeneration:generation, logger, neighbours:() => lanes.neighbours(lane)});
    let core, disposed = false, stopping = false;
    const coreLogger = input => logger(stopping && input === 'CLI stopped. Reconnect the provider.'
      ? {code:'cli_stopped'} : input);
    const runs = new Map();
    // thread/start parameters by thread, to replace a thread that never ran a turn.
    const threadStarts = new Map();
    const taskForThread = threadId => {
      const session = [...core.sessions.values()].find(session => session.id === threadId);
      return session && [...mcp.tasks.tasks.values()].find(task => task.sessionKey === session.key);
    };
    function finishRun(row, turnId, reconciled=false) {
      if (row.turnId && row.turnId !== turnId || runs.get(row.threadId) !== row) return false;
      try { provider.terminal({turnLeaseId:row.grant.leaseId, taskId:row.taskId, runId:row.grant.runId, turnId, limitReached:row.limitTurnId===turnId, authorizationLost:row.unauthorizedTurnId===turnId, reconciled}); }
      catch (error) { if (error.code !== 'STALE_FENCE') logger({code:'host_error'}); return false; }
      row.turnId = turnId; runs.delete(row.threadId); return true;
    }
    function confirmInput(task,id,acknowledged=true) {
      if(disposed || !id)return;
      try {
        const current=mcp.tasks.tasks.get(task.taskId) || mcp.tasks.archive?.get(task.taskId);
        if(current && current.space===task.space && (acknowledged?inputRecovery.confirm(current,id):inputRecovery.settle(current,id)))
          mcp.tasks.save(current);
      } catch {logger({code:'host_error'});}
    }
    async function authenticateProvider() {
      logger({code:'provider_auth_started'});
      try {const result=await ready(()=>provider.authenticate());logger({code:'provider_auth_ready'});return result;}
      catch(error) {logger({code:'provider_auth_failed',providerCode:error?.code});throw startupFailure(error,'authentication',provider.occupied);}
    }
    class HeadlessTransport extends EventEmitter {
      constructor(options) { super(); this.options = options; this.executable = options.executable; this.listeners = []; this.handlesTurnAdmission = true; }
      get namesSignIn() { return provider.separateSignIns === true; }
      get signInKey() { return provider.signInKey; }
      async start() {
        settings.assertValid();
        await lane.ready();
        const cli = provider.cli || provider.createCli(this.options); this.cli = cli;
        const on = (event, handler) => { cli.on(event, handler); this.listeners.push([event, handler]); };
        on('notification', message => {
          if (this.cli !== cli || disposed) return;
          const row = runs.get(message.params?.threadId);
          const task=row && mcp.tasks.tasks.get(row.taskId);
          if(task)task.lastActivityAt=clock.now();
          if(row?.dispatchedInput && message.method==='turn/started' && message.params.turn?.id!==row.dispatchedInput.previousTurnId){
            row.observedTurnId ||= message.params.turn?.id;
            if(task && row.dispatchedInput.id && inputRecovery.observedTurn(task,row.dispatchedInput.id,row.observedTurnId)){
              try{mcp.tasks.save(task);}catch{logger({code:'host_error'});}
            }
          }
          if (row && message.params?.willRetry!==true && recovery.usageLimit(message.params?.error || message.params?.turn?.error)) {
            const turnId=message.params?.turn?.id || message.params?.turnId || row.turnId;
            if (turnId && (!row.turnId || row.turnId===turnId)) {
              try{
                provider.noteUsageLimit({turnLeaseId:row.grant.leaseId,turnId});
                row.limitTurnId=turnId;
                if(task){task.exhaustedTurnId=turnId;mcp.tasks.save(task);}
              }catch{logger({code:'host_error'});}
            }
          }
          if (row && message.method === 'turn/completed') {
            const turnId = message.params?.turn?.id;
            if (typeof turnId === 'string') {
              // A lost sign-in says nothing about quota: the provider may choose another
              // account, then the same chat continues exactly as after a usage limit.
              if(message.params.turn.status==='failed' && row.limitTurnId!==turnId && task && (!row.turnId || row.turnId===turnId) &&
                (row.authRefused || recovery.authorizationFailure(message.params.turn.error))) {
                // A refused renewal was already judged by the provider itself.
                if(!row.authRefused)row.unauthorizedTurnId=turnId;
                task.exhaustedTurnId=turnId;
                try{mcp.tasks.save(task);}catch{logger({code:'host_error'});}
              }
              if(message.params.turn.status==='completed' && row.limitTurnId===turnId) {
                try{provider.noteUsageLimit({turnLeaseId:row.grant.leaseId,turnId,limitReached:false});}catch{logger({code:'host_error'});}
                delete row.limitTurnId;
                const task=mcp.tasks.tasks.get(row.taskId);
                if(task?.exhaustedTurnId===turnId){delete task.exhaustedTurnId;mcp.tasks.save(task);}
              }
              if (row.completed.size < 32) row.completed.add(turnId);
              // The driver already observed this typed event on this CLI before
              // the facade listener runs. Validate it immediately: a later stale
              // completion cannot overwrite confirmed evidence while ACK waits.
              finishRun(row, turnId);
            }
          }
          this.emit('notification', message);
          if(row?.dispatchedInput?.id && ['item/started','item/completed'].includes(message.method)) {
            const {id,baselineItems}=row.dispatchedInput;
            const turnId=row.turnId || row.observedTurnId;
            const session=core.sessions.get(task?.sessionKey);
            if(task && session?.id===row.threadId && message.params?.turnId===turnId &&
              inputRecovery.matchingMessage(task,id,session,turnId,baselineItems)){
              // Keep the send's phase until ACK. A saved user item also fences
              // missing-rollout recovery if the service stops before that ACK.
              void core.save(session).then(()=>confirmInput(task,id,false)).catch(()=>logger({code:'host_error'}));
            }
          }
        });
        on('request', message => {
          // Refresh belongs exclusively to the v2 driver, which claims it once.
          if (message.method !== 'account/chatgptAuthTokens/refresh') this.emit('request', message);
        });
        on('disconnected', message => {
          // The driver owns child restart. Retired facades must stop receiving
          // notifications from a later child on the same ServiceAppServer object.
          for(const [event,listener] of this.listeners)cli.removeListener(event,listener);
          this.listeners=[];this.cli=null;
          this.emit('disconnected', message);
        });
        on('protocolError', message => this.emit('protocolError', message));
        try {return await ready(()=>provider.startCli(cli));}catch(error){throw startupFailure(error,'cli',provider.occupied);}
      }
      // The count belongs to the connection: a new sign-in also triggers background
      // account reads, which must not start a series of their own.
      mayReplaceSignIn(refusal) {
        if (!this.refusals || Date.now()-this.refusals.at>REFUSED_SIGN_INS_MS) this.refusals={count:0,at:0,last:null};
        if (this.refusals.last===refusal) return true;
        if (this.refusals.count>=MAX_REFUSED_SIGN_INS) return false;
        this.refusals={count:this.refusals.count+1,at:Date.now(),last:refusal};
        return true;
      }
      async request(method, params = {}, timeoutMs = 30000, deadline = Date.now()+timeoutMs) {
        const cli=this.cli, refusedBefore=cli?.refusedSignIn;
        if (!cli || disposed) {
          const error=actionRequired('PROVIDER_UNAVAILABLE');
          throw !disposed && isReadinessActive() ? startupFailure(error,'cli') : error;
        }
        if (method !== 'turn/start') {
          const generation=cli.binding?.appServerGeneration;
          const current=()=>!disposed && this.cli===cli && generation===cli.binding?.appServerGeneration;
          const assertCurrent=()=>{
            if (current()) return;
            const error=actionRequired('PROVIDER_UNAVAILABLE');
            throw !disposed && isReadinessActive() ? startupFailure(error,'cli') : error;
          };
          try {
            if(method==='thread/resume')lanes.loaded(lane,params.threadId);
            const result=await ready(()=>{
              assertCurrent();
              return cli.request(method, params, timeoutMs);
            });
            if(method==='account/read')this.refusals=null;
            if(method==='thread/start' && result?.thread?.id)threadStarts.set(result.thread.id,params);
            if(method==='thread/start')lanes.loaded(lane,result?.thread?.id);
            return result;
          }
          catch(error) {
            logger({code:error?.reason==='connection_changed'?'cli_read_binding_changed':'cli_read_failed',method,providerCode:error?.code});
            if(method==='thread/resume' && error?.activeWriter && current()) {
              lanes.refused(lane,params.threadId);
              // Another Codex process still has the chat open. Nothing was sent, so try again shortly.
              if(!disposed && isReadinessActive())throw startupFailure(error,'cli');
            }
            // The account that just signed in can already be rejected by Codex. The provider
            // then refused its renewal and knows it; signing in again selects another account.
            const refusal=cli.refusedSignIn;
            if (method==='account/read' && error?.code==='rejected' && refusal?.appServerGeneration===generation &&
              (refusal!==refusedBefore || !cli.authenticated) && current() && cli.ready) {
              if (!provider.activeTurns && deadline>Date.now() && this.mayReplaceSignIn(refusal)) {
                logger({code:'cli_sign_in_refused'});
                // Signing in has its own limit: abandoning it midway would leave its outcome unknown.
                await authenticateProvider();
                if (deadline>Date.now()) return this.request(method,params,deadline-Date.now(),deadline);
              }
              // Another task still runs, or time is up: nothing was sent, so this one can wait.
              if (isReadinessActive()) throw startupFailure(error,'cli');
            }
            // A temporary account read failure that outlasts its own retries sent nothing either.
            if (!disposed && isReadinessActive() && method==='account/read' && error?.temporary)throw startupFailure(error,'cli');
            // A read can lose its CLI after successful authentication. Only task
            // bootstrap may requeue here, while no turn input has been sent.
            // A neighbour's sign-in on the same CLI also ends reads made under the previous one.
            if (!disposed && isReadinessActive() && error?.code==='connection_unavailable' &&
              (!current() || !cli.ready || error.reason==='connection_changed') &&
              (error.deliveryUncertain===false || retryableReads.has(method)))
              throw startupFailure(actionRequired('PROVIDER_UNAVAILABLE'),'cli');
            throw error;
          }
        }
        const task = taskForThread(params.threadId);
        if (!task || runs.has(params.threadId)) throw Object.assign(actionRequired('BUSY_ACTIVE'), {notSent:true, deliveryUncertain:false});
        // A reply or follow-up can have the same text without owning the task's input slot.
        const requestText=isTaskAttempt(task) && params.input?.length===1 && params.input[0]?.type==='text'?params.input[0].text:null;
        const automaticInput=()=>requestText===recovery.CONTINUE && task.nextInput===requestText && task.limitContinuation?.state==='pending';
        // Persist the thread before any admission/reconnect; task.chatId may lag
        // the already durable session after a crash before turn/start's ACK.
        task.chatId=params.threadId;task.deliveryPhase='preparing';mcp.tasks.save(task);
        if(automaticInput() && (recovery.continuationBlocked(task) || recovery.continuationNotBefore(task)>clock.now()))
          throw Object.assign(actionRequired('BUSY_ACTIVE'),{notSent:true,deliveryUncertain:false,providerWait:{resetAt:null,reason:'exhausted',retryAfterMs:Math.max(60000,recovery.continuationNotBefore(task)-clock.now())}});
        const generationBefore=this.cli.binding?.appServerGeneration;
        let outcome;
        try {outcome = await provider.prepareTurn({taskId:task.taskId, spaceId:task.space || 'unbound',
          attemptId:randomUUID(), runId:randomUUID(), ...(task.waitId ? {waitId:task.waitId} : {})},{timeoutMs:remaining()});}
        catch(error) {logger({code:error?.code==='AUTH_REQUIRED'?'provider_admission_auth_required':'provider_admission_failed',providerCode:error?.code});throw Object.assign(startupFailure(error,'admission'),{notSent:true,deliveryUncertain:false});}
        if (outcome.kind !== 'ready') {
          logger({code:outcome.code==='AUTH_REQUIRED'?'provider_admission_auth_required':'provider_admission_failed'});
          const wait = providerWait(outcome);
          throw Object.assign(actionRequired(outcome.code || 'PROVIDER_UNAVAILABLE'),
            {notSent:true, deliveryUncertain:false, providerWait:wait, retryable:outcome.code === 'BUSY_ACTIVE'});
        }
        logger({code:'provider_admission_ready',shared:lanes.neighbours(lane).includes(provider.usedSignIn)});
        // Admission consumes this wait even if its reserved child exits before
        // dispatch. A later retry must acquire a fresh wait, never a retired ID.
        delete task.waitId;
        try{remaining();}catch(error){provider.releaseReserved(outcome.grant);throw error;}
        if (task.cancelRequested || disposed) { provider.releaseReserved(outcome.grant); throw Object.assign(actionRequired(), {notSent:true, deliveryUncertain:false}); }
        const row = {threadId:params.threadId, taskId:task.taskId, grant:outcome.grant, completed:new Set()}; runs.set(params.threadId, row);
        delete task.providerFailureCode;
        try {
          if(generationBefore!==this.cli.binding?.appServerGeneration) {
            // Rollouts survive account changes; the new app-server must load the
            // thread before dispatch, even if it was created by the old child.
            const session=core.sessions.get(task.sessionKey),original=params.threadId;
            try {
              await this.cli.request('thread/read',{threadId:original,includeTurns:false},30000);
              lanes.loaded(lane,original);
              await this.cli.request('thread/resume',await core.resumeOptions(session,original),30000);
            } catch(error) {
              if(error?.activeWriter)lanes.refused(lane,original);
              // Codex writes a rollout only after the first turn, so a thread that
              // never ran cannot be loaded by the new app-server. Nothing was sent:
              // replace the empty thread on this generation and dispatch there.
              const startParams=threadStarts.get(original);
              if(!startParams || session?.id!==original || session.lastStartedTurnId || (session.items||[]).length)throw error;
              const started=await this.cli.request('thread/start',startParams,30000);
              const replacement=started?.thread?.id;
              if(!replacement)throw error;
              const cwd=session.cwd;
              session.id=replacement;session.cwd=started.thread.cwd || cwd;
              // A restart must reconcile the replacement thread, not the old
              // empty thread whose missing rollout would requeue this input.
              try{await core.save(session);}
              catch(error){session.id=original;session.cwd=cwd;throw error;}
              threadStarts.delete(original);threadStarts.set(replacement,startParams);
              lanes.refused(lane,original);lanes.loaded(lane,replacement);
              // The in-flight send's leases move with the id, atomically with it.
              const lease=core.turnLeases.get(original);
              if(lease){core.turnLeases.delete(original);core.turnLeases.set(replacement,lease);}
              runs.delete(original);row.threadId=replacement;runs.set(replacement,row);
              params.threadId=replacement;task.chatId=replacement;
            }
            for(const session of lanes.sessionsOf(lane))session.loaded=false;
          }
          if(row.exited || !this.cli)throw Object.assign(Error('CLI changed before dispatch.'),{notSent:true,deliveryUncertain:false});
          const ownsInput=typeof requestText==='string' && requestText===task.nextInput;
          const automatic=automaticInput();
          const dispatchState={deliveryPhase:'dispatching',lastActivityAt:clock.now()};
          if(ownsInput)dispatchState.queuedRecoveryInput=false;
          if(automatic){
            dispatchState.autoLimit=recovery.countContinuation(task,this.cli.binding?.appServerGeneration,clock.now());
            dispatchState.limitContinuation={...task.limitContinuation,state:'dispatching'};
          }
          const session=core.sessions.get(task.sessionKey);
          const previousTurnId=session?.turnId || session?.lastStartedTurnId || session?.lastReadTurnId || session?.items.findLast(item=>item.turnId)?.turnId;
          const inputAttemptId=ownsInput && !automatic?randomUUID():null;
          const beforeDispatch={...task};
          Object.assign(task,dispatchState);
          if(inputAttemptId)inputRecovery.begin(task,{id:inputAttemptId,text:requestText,threadId:row.threadId,previousTurnId});
          else delete task.inputAttempt;
          try{mcp.tasks.save(task);}catch(error){
            // No RPC was attempted and save() can also change the in-memory revision.
            inputRecovery.expose(task,inputAttemptId);
            for(const key of [...Object.keys(dispatchState),'inputAttempt','unsentInputs','queuedInputRecoveryId','updatedAt','revision']){
              if(Object.hasOwn(beforeDispatch,key))task[key]=beforeDispatch[key];
              else delete task[key];
            }
            throw error;
          }
          row.dispatched=true;
          if(ownsInput)row.dispatchedInput={id:inputAttemptId,text:requestText,baselineItems:task.baselineItems,previousTurnId,automatic,
            limitBefore:beforeDispatch.autoLimit};
          dispatched();
          const result = await provider.dispatchTurn(outcome.grant, params,inputAttemptId?()=>confirmInput(task,inputAttemptId):undefined); row.turnId = result.turn.id;
          if(session)session.cliGeneration=this.cli?.binding?.appServerGeneration;
          task.deliveryPhase='confirmed';task.needsReconcile=false;task.lastStatusReadAt=clock.now();
          if(automatic && task.limitContinuation===dispatchState.limitContinuation) {
            task.limitContinuation.state='delivered';task.limitContinuation.turnId=result.turn.id;
          }
          if(automatic)inputRecovery.delivered(task,requestText);
          delete task.waitId; task.waitingLimit = null;
          confirmInput(task,inputAttemptId);
          if (row.completed.has(row.turnId)) finishRun(row, row.turnId);
          return result;
        } catch (error) {
          if(!row.dispatched) {
            if(!row.exited)try{provider.releaseReserved(outcome.grant);}catch{}
            runs.delete(params.threadId);
            throw Object.assign(error,{notSent:true,deliveryUncertain:false,retryable:true});
          }
          if(row.exited)throw Object.assign(error,{confirmedCliExit:true,deliveryUncertain:false});
          const inputAttemptId=row.dispatchedInput?.id;
          const exposed=inputRecovery.expose(task,inputAttemptId);
          if (error.deliveryUncertain === false) {
            // A definite refusal sent nothing: the same continuation may be retried.
            task.deliveryPhase='preparing';
            if(inputAttemptId){
              error.refusedInputAttemptId=inputAttemptId;
              if(task.inputAttempt?.id===inputAttemptId)task.inputAttempt.refused=true;
            }
            if(row.dispatchedInput?.automatic && task.limitContinuation?.state==='dispatching'){task.limitContinuation.state='pending';recovery.refundContinuation(task);}
            runs.delete(params.threadId);
            // The provider stopped between admission and sending, for example for its own update.
            // Codex was never asked, so the pause between automatic continuations does not apply:
            // it would restart the limit on these repeats every time.
            if(error.notSent && error.code==='PROVIDER_UNAVAILABLE') {
              if(row.dispatchedInput?.automatic) {
                if(row.dispatchedInput.limitBefore)task.autoLimit=row.dispatchedInput.limitBefore;
                else delete task.autoLimit;
              }
              throw startupFailure(error,'admission');
            }
          }
          else {
            row.uncertain = true;
            // The checkpoint is already durable. Refresh the live projection
            // before the shared sender awaits its first status probe.
            if(exposed && !disposed)try{mcp.tasks.changed?.(task);}catch{}
            for (const candidate of row.completed) if (finishRun(row, candidate)) break;
          }
          throw error;
        }
      }
      respond(...args) { return this.cli?.respond(...args); }
      dispose() {
        for (const [event, listener] of this.listeners) this.cli?.removeListener(event, listener);
        // Provider owns the process. Discarding a failed facade cannot stop
        // recovery or a child shared with another connection attempt.
        this.listeners = []; this.cli = null;
      }
    }
    const connection = {id:'service-provider', label:'Service provider',
      authenticate:authenticateProvider, configure:async () => {throw actionRequired('CLIENT_REQUIRED');}};
    if (number > 1) Object.assign(lane.scope, {store:first.core.store, library:first.core.library,
      connections:laneConnections(first.core.connections, connection)});
    core = lane.core = createSessionCore({paths:{storage:root}, workspaceState, settings, logger:coreLogger, clock, turnAliases,
      turnDiagnostic:outcome=>logger({code:'turn_outcome',outcome}),
      deferProviderNotifications:true,serviceMode:true,
      onDeferredProviderRefresh:()=>logger({code:'provider_account_refresh_deferred'}),
      trusted:() => true, events:{changed:noop, sessionChanged:onSessionChanged, treeChanged:noop, notify:noop, completed:noop},
      hasChat:() => true, isActive:() => false, activeSession:() => null, openChat:noop, loadSelected:noop,
      defaultDirectory:() => root, editorSelection:() => null, activateConnectionOwner:noop,
      resolveCli:resolveCli || (async () => findCli(settings('cliPath', ''))),
      checkCliUpdates:noop, cliCheckPending:() => true, acceptCli:noop, clearProjectFiles:noop,
      applyPendingMode:async () => {}, taskSessions:() => mcp?.tasks, createTransport:HeadlessTransport}, lane.scope);
    if (number === 1) {
      core.connections.register('rundix.service', connection);
      if (core.connections.selection().id === 'local') core.connections.select('service-provider');
    } else provider.on('idle', () => first.provider.emit('idle')); // One poller watches every lane.
    provider.on('cliGenerationChanged',()=>{
      for(const session of lanes.sessionsOf(lane))session.loaded=false;
    });
    provider.on('actionRequired', ({code, turns}) => {
      if (disposed) return;
      for (const {taskId, turnLeaseId} of turns) {
        const row = [...runs.values()].find(value => value.taskId === taskId && value.grant.leaseId === turnLeaseId);
        const task = row && mcp.tasks.tasks.get(taskId);
        if (!task || lanes.laneOf(task) !== lane) continue;
        // A refused renewal ends this turn; its completion decides whether the task continues.
        if (code === 'AUTH_REQUIRED') {row.authRefused = true;continue;}
        task.providerFailureCode = code; task.state = 'error'; task.recoveryRequired = true;
        task.error = 'action_required: Open companion connection settings and reconnect.';
        task.progress = 'Provider action required'; mcp.tasks.save(task);
      }
    });
    provider.on('turnExited', ({taskId,turnLeaseId}) => {
      try {
      const row=[...runs.values()].find(value=>value.taskId===taskId && value.grant.leaseId===turnLeaseId);
      if(!row)return;
      row.exited=true;runs.delete(row.threadId);
      const task=mcp.tasks?.tasks.get(taskId);
      // The task can already be running on another lane.
      if(!task || lanes.laneOf(task)!==lane)return;
      if(!row.dispatched) {
        if(task.limitContinuation?.state==='pending'){task.waitId ||= randomUUID();recovery.enterLimitWait(task,clock.now());}
        else {task.state='queued';task.recoveryRequired=false;task.needsReconcile=false;task.progress='CLI changed before dispatch; retry queued';}
        mcp.tasks.save(task);mcp.tasks.schedule();return;
      }
      const session=core.sessions.get(task.sessionKey);
      if(row.dispatchedInput) {
        const {id,text,baselineItems,automatic}=row.dispatchedInput;
        // A user message from this attempt can reach the chat before the ACK.
        const turnId=row.turnId || row.observedTurnId;
        const inChat=turnId && session?.id===row.threadId && baselineItems && session.items.some(item=>
          item.type==='userMessage' && item.turnId===turnId && !baselineItems.includes(item.id) &&
          item.content?.length===1 && item.content[0]?.type==='text' && item.content[0].text===text);
        if(inChat)void core.save(session).catch(()=>logger({code:'host_error'}));
        const ownsInput=!task.queuedRecoveryInput && task.nextInput===text && (!id || task.inputAttempt?.id===id);
        if(id)inputRecovery.settle(task,id,!(row.turnId || inChat));
        else if(row.turnId || inChat)inputRecovery.delivered(task,text);
        // A later explicit continuation may already own the queue slot.
        if(ownsInput) {
          if(inChat)task.deliveryPhase='confirmed';
          delete task.nextInput;
          delete task.queuedRecoveryInput;
        }
      }
      task.state='error';task.error='Execution stopped after confirmed CLI exit. Continue explicitly after checking the chat.';
      task.recoveryRequired=false;task.needsReconcile=true;
      const queuedInput=task.queuedRecoveryInput && task.nextInput;
      const queuedAutomatic=queuedInput===recovery.CONTINUE && task.limitContinuation?.state==='pending';
      if(row.limitTurnId && !task.cancelRequested && recovery.continueAfterLimit(task,row.limitTurnId)) {
        if(queuedInput && !queuedAutomatic)inputRecovery.remember(task,queuedInput);
        delete task.queuedRecoveryInput;
        task.waitId=randomUUID();recovery.enterLimitWait(task,clock.now());
      }
      if(session){session.loaded=false;session.busy=false;session.turnId=null;}
      try{mcp.tasks.release(task);}catch{logger({code:'host_error'});}
      // The pending request can already have unwound, or the host can be shutting down.
      // Retry a transient store failure here, before teardown can close the store.
      try{mcp.tasks.save(task);}catch{mcp.tasks.save(task);}
      mcp.tasks.schedule();
      }catch{logger({code:'host_error'});}
    });
    lane.authenticate = authenticateProvider;
    lane.ready = async () => {try {await ready(()=>provider.start());}catch(error){throw startupFailure(error,'provider');}};
    // A provider that was lost recovers first; that replaces the CLI as well.
    lane.replaceCli = async () => {
      await lane.ready();
      try {await ready(()=>provider.replaceCli());}catch(error){throw startupFailure(error,'cli',provider.occupied || !!provider.cli?.busy);}
    };
    lane.status = executorStatus => require('./service-task-status.cjs').createTaskStatus({core,provider,now:()=>clock.now(),status:executorStatus,finishRun,runs});
    lane.dispose = async ({force=false, confirmProviderExit=false} = {}) => {
      stopping = true;
      try{await provider.dispose('serviceShutdown',{force,confirmProviderExit});}catch(error){if(!force)throw error;logger({code:'host_error'});}
      finally{stopping = false;}
      disposed = true; core.state.disposed = true; core.state.server?.dispose();
    };
    return lane;
  }
  const transport = {
    privateDirectory:directory => fs.mkdirSync(directory, {recursive:true, mode:0o700}),
    installLauncher:() => null, // Installed launcher is owned by the service installer, never the host.
    serve:async () => ({descriptor:null, dispose:noop}),
  };
  mcp = createMcpHost({core, storageRoot:root, trusted:() => true, settings:(key,fallback)=>{
      // The scheduler may idle without a snapshot; every task admission stays gated.
      if(key==='mcpMaxParallelTasks'){try{return settings(key,fallback);}catch{return 1;}}
      return settings(key,fallback);
    }, clock, transport, modelDefaults:settings.modelDefaults,
    ui:{hasChat:() => false}, taskOptions:{now:()=>clock.now(),...taskOptions,archiveLog:logger}, decorateAdapter:adapter => {
      const start=adapter.start;
      adapter.readinessBudget=true;
      adapter.limitRecovery=true;
      adapter.start=(task,input,checkpoint=()=>{})=>attempt(task,checkpoint,async()=>{
        // Nothing was sent yet, whatever refuses here.
        try {await ready(()=>lanes.assign(task));}catch(error){throw Object.assign(error,{notSent:true});}
        return start(task,input,checkpoint);
      });
      // An answer can begin a new turn, so its chat needs a lane of its own as well.
      const answer=adapter.answer;
      adapter.answer=async(task,approval)=>{await lanes.assign(task);return answer(task,approval);};
      const assertConnection=adapter.assertConnection;
      adapter.assertConnection=(...args)=>{settings.assertValid();return assertConnection(...args);};
      const ensureConnection=adapter.ensureConnection;
      adapter.ensureConnection=async task=>{
        const selected=await ensureConnection(task);
        // Existing chats can resume before the shared sender authenticates.
        const lane=lanes.laneOf(task);
        if (isReadinessActive() && lane.provider.cli?.needsAuthentication) {
          await lane.core.connect();
          if (lane.provider.cli?.needsAuthentication) await lane.authenticate();
        }
        return selected;
      };
      adapter.cancelWait = lanes.cancelWait;
      const executorStatus=adapter.status, statuses=new WeakMap();
      adapter.status=task=>{
        const lane=lanes.laneOf(task);
        if(!statuses.has(lane))statuses.set(lane,lane.status(executorStatus));
        return statuses.get(lane)(task);
      };
      return decorateAdapter ? decorateAdapter(adapter) : adapter;
    }});
  try { await mcp.start(); } catch (error) { core.state.disposed = true; throw error; }
  logger({code:'service_started'});
  const unfinished = () => [...mcp.tasks.tasks.values()].some(task => !['completed', 'error', 'cancelled'].includes(task.state) || task.recoveryRequired);
  const busy = () => lanes.list.some(lane => lane.provider.busy) || unfinished();
  return {core, mcp, provider, settings, logger, lanes,
    sessions, coreOf:task => lanes.laneOf(task).core, readerOf:task => lanes.reader(task),
    reserveLane:task => lanes.reserve(task), cancelWait:lanes.cancelWait,
    busy:() => !disposed && busy(),
    handoverBusy:() => !disposed && (mcp.tasks.handoverBusy || lanes.list.some(lane => lane.provider.handoverBusy || lane.core.state.connectionStarting)),
    handoverActivity:() => lanes.list.reduce((sum, lane) => sum+lane.provider.handoverActivity, mcp.tasks?.handoverActivity || 0),
    async dispose({force=false, confirmProviderExit=false} = {}) {
      if (disposed) return;
      if (!force && busy()) throw Object.assign(Error('Service has unfinished tasks.'), {code:'service_busy'});
      await lanes.dispose({force, confirmProviderExit});
      disposed = true; mcp.dispose(); logger({code:'service_stopped'});
    },
  };
}
// The selection is shared; each lane signs in through its own provider process.
function laneConnections(shared, provider) {
  const assertCurrent = connection => {
    shared.assertCurrent({...connection, provider:null});
    if (connection.provider && connection.provider !== provider) throw Error('This Codex process has closed.');
  };
  return Object.create(shared, {
    assertCurrent:{value:assertCurrent},
    resolve:{value:async () => {const connection = {...shared.selection(), provider}; assertCurrent(connection); return connection;}},
  });
}
module.exports = {createHeadlessHost, plainSettings, boundedLogger, providerWait};
