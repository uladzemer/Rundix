// Service-only observation: metadata and one turn, never full rollout hydration.
const {usageLimit,authorizationFailure}=require('./task-recovery.cjs');
const {readItem}=require('./session.cjs');
const {lostEmptyThread}=require('./session-resume.cjs');
const inputRecovery=require('./mcp-input-recovery.cjs');
const STATUS_TIMEOUT_MS=30000, MISSING_EVENTS_MS=120000;
function createTaskStatus({core,provider,now=Date.now,status,finishRun,runs}) {
  return async task=>{
    const attempt=task.inputAttempt;
    let inputDeliveredIds;
    let session=core.sessions.get(task.sessionKey);
    const saved=session || core.store.session(task.sessionKey);
    if(!task.chatId && !saved?.id && task.deliveryPhase!=='dispatching')
      return {done:true,failed:true,notSent:true,cancelled:!!task.cancelRequested,progress:'Execution did not start'};
    if(!session && saved)session=core.createSession({key:task.sessionKey,saved});
    const generation=provider.cli?.binding?.appServerGeneration;
    const changed=session && session.cliGeneration!==generation;
    const missingEvents=session?.busy && now()-Math.max(task.lastActivityAt || 0,task.lastStatusReadAt || 0)>=MISSING_EVENTS_MS;
    if(session?.id && (task.needsReconcile || changed || !session.loaded || missingEvents)) {
      await core.connect();
      const server=core.state.server,binding=provider.cli?.binding,owner=binding?.appServerGeneration;
      const current=()=>{
        const active=provider.cli?.binding;
        return core.state.server===server && active?.appServerGeneration===owner && active?.accountRevision===binding?.accountRevision;
      };
      const {id:threadId,busy:wasBusy,turnId,lastStartedTurnId,lastTurnStatus}=session;
      if(attempt && attempt.threadId!==threadId)throw Object.assign(Error('Status thread changed.'),{code:'stale_instance'});
      let thread;
      if(changed || !session.loaded) {
        let result;
        try { result=await server.request('thread/resume',await core.resumeOptions(session,threadId),STATUS_TIMEOUT_MS); }
        catch(error) {
          // No turn ever reached this thread: the input is unsent and a send starts a fresh one.
          // Even an ambiguous 'dispatching' start is safe: an accepted turn would have written a rollout.
          if(!current() || !lostEmptyThread(session,error) || task.deliveryPhase==='confirmed')throw error;
          const emptyThreadAttemptId=attempt?.threadId===session.id?attempt.id:undefined;
          session.id=null;task.chatId=null;task.deliveryPhase='preparing';task.needsReconcile=false;await core.save(session);
          return {done:true,failed:true,cancelled:!!task.cancelRequested,chatId:null,progress:'Unsent input queued',emptyThreadAttemptId};
        }
        thread=result.thread;
      } else {
        const result=await server.request('thread/read',{threadId,includeTurns:false},STATUS_TIMEOUT_MS);
        thread=result.thread;
      }
      const turns=await server.request('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'summary'},STATUS_TIMEOUT_MS);
      if(!current())throw Object.assign(Error('Status binding changed.'),{code:'stale_instance'});
      const last=turns.data?.[0],busy=thread?.status?.type==='active';
      let page;
      if(!busy) {
        // Reports are needed once at terminal reconciliation, not while tools run.
        page=await server.request('thread/items/list',{threadId,limit:20,sortDirection:'desc'},STATUS_TIMEOUT_MS);
        if(!current())throw Object.assign(Error('Status binding changed.'),{code:'stale_instance'});
      }
      // A typed start or completion can change or evict this session while the
      // reads are in flight. Let the scheduler read again before applying a snapshot.
      if(core.sessions.get(task.sessionKey)!==session || session.id!==threadId || session.busy!==wasBusy ||
        session.turnId!==turnId || session.lastStartedTurnId!==lastStartedTurnId || session.lastTurnStatus!==lastTurnStatus){
        task.needsReconcile=true;
        return {done:false,pending:task.state==='waiting_approval',progress:task.progress};
      }
      if(!busy) {
        const items=new Map(session.items.map(item=>[item.id,item]));
        for(const entry of (page.data || []).slice().reverse())items.set(entry.id,readItem(entry));
        session.items=[...items.values()].slice(-200);
      }
      inputDeliveredIds=(task.unsentInputs || []).filter(row=>{
        if(!row.possiblyNotDelivered) return false;
        if(row.id===attempt?.id && last?.id!==attempt.previousTurnId && !row.attempt?.turnId)
          return inputRecovery.matchingMessage(task,row.id,session,last?.id);
        // A typed turn/started pins the attempt, even after another input takes its slot.
        return inputRecovery.matchingMessage(task,row.id,session,row.attempt?.turnId,row.id===attempt?.id?task.baselineItems:[]);
      }).map(row=>row.id);
      session.loaded=true;session.cliGeneration=owner;session.busy=busy;
      session.turnId=busy?last?.id:null;session.lastReadTurnId=last?.id;
      if(last?.id)session.lastStartedTurnId=last.id;
      // An idle thread whose last turn is still 'inProgress' lost that turn to a
      // CLI/service restart. That is not a cancel: keep it recoverable.
      session.lastTurnStatus=!busy && last?.status==='inProgress'?'restartInterrupted':last?.status;
      session.error=busy?null:last?.error?.message || null;
      // A limit the client already answered with its own input never re-arms a continuation.
      if(last && (usageLimit(last.error) || authorizationFailure(last.error)) && last.id!==task.handledExhaustedTurnId)task.exhaustedTurnId=last.id;
      else if(!busy && last?.status==='completed')delete task.exhaustedTurnId;
      task.lastStatusReadAt=now();task.needsReconcile=false;
      await core.save(session);
    }
    const value=await status(task),row=runs.get(value.chatId);
    if(inputDeliveredIds?.length)value.inputDeliveredIds=inputDeliveredIds;
    if(value.done && session?.lastTurnStatus==='restartInterrupted' && !task.cancelRequested)value.interruptedByRestart=true;
    if(value.done && row && value.finishedTurnId)finishRun(row,value.finishedTurnId,true);
    if(value.done && task.exhaustedTurnId && (!task.turnId || task.turnId===task.exhaustedTurnId))
      return {...value,exhaustedTurnId:task.exhaustedTurnId};
    return task.providerFailureCode?{...value,failed:true,answerUnknown:!value.done,
      error:'action_required: Open companion connection settings and reconnect.',progress:'Provider action required'}:value;
  };
}
module.exports={createTaskStatus,STATUS_TIMEOUT_MS,MISSING_EVENTS_MS};
