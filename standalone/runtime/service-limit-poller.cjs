// One poller per service/provider, independent of task count and waiters.
const {randomUUID} = require('node:crypto');
const {providerWait} = require('./service-headless-host.cjs');
const recovery=require('./task-recovery.cjs');
// Accounts can join the pool or recover at any time, so no pause between checks,
// whatever the reason, is much longer than recheckMs unless the provider asks for more.
function createLimitPoller({host, pollMs = 15000, recheckMs = 120000, now = Date.now}) {
  let lastProbeAt = -Infinity, inFlight = false, closed = false, paused = false, backoff = 60000, nextConnectionCheckAt = 0, connectionBackoff = pollMs;
  const waiting = () => [...host.mcp.tasks.tasks.values()].filter(task => task.state === 'waiting_limit' && !task.cancelRequested);
  async function tick() {
    if (closed || paused) return;
    const tasks = waiting();
    if (closed || inFlight || !tasks.length || now()<nextConnectionCheckAt) return;
    const recheck = now() - lastProbeAt >= recheckMs;
    const due = tasks.find(task => now() >= (task.nextCheckAt || 0) && (recheck || now() >= (task.waitingLimit?.resetAt || 0)));
    if (!due) return;
    lastProbeAt = now();
    inFlight = true;
    const release=host.mcp.tasks.holdTask?.(due);
    let lane=null;
    try {
      lane=host.reserveLane ? await host.reserveLane(due) : {core:host.core,provider:host.provider,release(){}};
      const {core,provider}=lane;
      await core.connect();
      if (provider.cli?.needsAuthentication) await provider.authenticate();
      // Cancelled meanwhile: its wait must not start again in another process.
      if (due.state !== 'waiting_limit' || due.cancelRequested) return;
      const result = await provider.prepareTurn({taskId:due.taskId, spaceId:due.space,
        attemptId:randomUUID(), waitId:due.waitId}, {mode:'probe'});
      if (closed) return;
      connectionBackoff = pollMs;
      if (result.kind === 'ready') {
        backoff = 60000;
        for (const task of waiting()) {
          if(recovery.continuationBlocked(task)) {
            task.state='error';task.recoveryRequired=false;task.waitingLimit=null;
            task.error='action_required: Automatic continuation limit reached. Inspect the chat and continue explicitly.';
            task.progress='Automatic continuation stopped after repeated limits';
            host.mcp.tasks.release(task);host.mcp.tasks.save(task);continue;
          }
          if(recovery.continuationNotBefore(task)>now())continue;
          task.state = 'queued'; task.waitingLimit = null; task.progress = 'Provider availability confirmed; admission queued';
          host.mcp.tasks.save(task);
        }
        host.mcp.tasks.schedule();
      } else if (result.kind !== 'cancelled') {
        const wait = providerWait(result);
        if (!wait) throw Object.assign(Error('Provider action required.'),{code:result.code,providerOutcome:true});
        const unknown = !wait.resetAt;
        const delay = Math.max(wait.retryAfterMs || result.retryAfterMs || 0, unknown ? backoff : 0);
        const next = now() + delay;
        if (unknown) backoff = Math.min(backoff * 2, recheckMs); else backoff = 60000;
        for (const task of tasks.filter(task=>task.state==='waiting_limit' && !task.cancelRequested)) {
          task.retryNotBefore=now()+(wait.retryAfterMs || result.retryAfterMs || 0);
          const value = {resetAt:wait.resetAt, reason:wait.reason};
          task.nextCheckAt = Math.max(next,recovery.continuationBlocked(task)?0:recovery.continuationNotBefore(task));
          if (JSON.stringify(task.waitingLimit) !== JSON.stringify(value)) {task.waitingLimit = value; host.mcp.tasks.save(task);}
          else host.mcp.tasks.store.write('mcp-task', task.taskId, task); // Scheduling metadata is durable without a visible revision bump.
        }
      }
    } catch (error) {
      if (closed) return;
      // Every process is busy: nothing was learned about the connection.
      if(!lane && error.connectionOccupied){due.nextCheckAt=now()+pollMs;return;}
      const permanent=error.providerOutcome || ['AUTH_REQUIRED','AUTH_REVOKED','STORE_UNAVAILABLE','CLIENT_REQUIRED','PLATFORM_UNSUPPORTED','MIRROR_BUSY','PROVIDER_CONFIG_INVALID','PROVIDER_NOT_CONFIGURED','PROVIDER_INCOMPATIBLE','PROVIDER_PROTOCOL_INVALID'].includes(error.code);
      if(!permanent) {
        // A failed probe carries no new quota information. Keep each task's
        // quota schedule intact and back off only the connection retries.
        nextConnectionCheckAt=now()+connectionBackoff;
        connectionBackoff=Math.min(connectionBackoff*2,Math.max(pollMs,recheckMs));
        return;
      }
      const affected=error.providerOutcome?tasks:[due];
      for(const task of affected.filter(task=>task.state==='waiting_limit' && !task.cancelRequested)) {
        task.state='error';task.waitingLimit=null;task.error='action_required: Open companion connection settings and reconnect.';
        task.recoveryRequired=false;host.mcp.tasks.release(task);host.mcp.tasks.save(task);
        const releaseTask=host.mcp.tasks.holdTask?.(task);
        try {await (host.cancelWait ? host.cancelWait(task) : host.provider.cancelWait?.({waitId:task.waitId,taskId:task.taskId,spaceId:task.space}));} catch {}
        finally {releaseTask?.();}
      }
    } finally {lane?.release();inFlight = false;release?.();}
  }
  const timer = setInterval(() => {void tick();}, pollMs); timer.unref?.();
  const wake = () => {
    if(closed || paused)return;
    // An idle wake is useful for BUSY_ACTIVE; retryAfterMs remains a lower bound.
    const waits = waiting();
    for(const task of waits.filter(task=>task.waitingLimit?.reason==='active_turns'))task.nextCheckAt=Math.max(now(),task.retryNotBefore || 0);
    void tick();
  };
  host.provider.on('idle', wake);
  return {tick, pause:()=>{paused=true;}, resume:()=>{paused=false;}, get busy() {return inFlight;}, dispose() {closed = true; clearInterval(timer); host.provider.removeListener('idle', wake);}};
}
module.exports = {createLimitPoller};
