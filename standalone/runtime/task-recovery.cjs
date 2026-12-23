// Fixed service continuation and bounded observation. No account selection lives here.
const CONTINUE = 'Continue the task from where you stopped.';
const MAX_READ_FAILURES = 6;
const SLOW_RETRY_MS = 300000, MIN_CONTINUATION_MS = 60000, MAX_CONTINUATIONS = 2;
// Repeats on one CLI are bounded above; a pool may exhaust several accounts in a row.
const MAX_TOTAL_CONTINUATIONS = 20;
// Another sign-in overtook the reads made before sending. That normally passes in seconds,
// unlike a busy connection, so repeated starts are counted instead of waiting without end.
function overtaken(error) { return ['STALE_SESSION_RESUME','MODEL_CATALOG_EMPTY'].includes(error?.code); }
function usageLimit(error) { return error?.codexErrorInfo === 'usageLimitExceeded'; }
function authorizationFailure(error) { return error?.codexErrorInfo === 'unauthorized'; }
function readFailed(task, now = Date.now()) {
  const failures = Math.min(MAX_READ_FAILURES, (task.statusRead?.failures || 0) + 1);
  task.statusRead = {failures, nextAt:now + (failures>=MAX_READ_FAILURES ? SLOW_RETRY_MS : Math.min(30000, 1000 * 2 ** (failures - 1))), slow:failures>=MAX_READ_FAILURES};
}
function canRead(task, now = Date.now()) { return !(task.statusRead?.nextAt > now); }
function slowRecovery(task) { return !!(task.statusRead?.slow || task.statusRead?.paused); }
function retryRead(task) { delete task.statusRead; }
function continueAfterLimit(task, turnId) {
  if (!turnId) return false;
  if(task.limitContinuation?.exhaustedTurnId===turnId) {
    if(task.limitContinuation.state!=='pending' || task.deliveryPhase!=='preparing')return false;
  } else task.limitContinuation = {exhaustedTurnId:turnId, state:'pending'};
  task.nextInput = CONTINUE;
  return true;
}
function continuationNotBefore(task) { return task.autoLimit?.lastSentAt == null ? 0 : task.autoLimit.lastSentAt+MIN_CONTINUATION_MS; }
// The cap stops only the fixed automatic continuation; a client's own input always waits and is sent.
function continuationBlocked(task) { return task.nextInput===CONTINUE && task.limitContinuation?.state==='pending' &&
  ((task.autoLimit?.consecutive || 0)>=MAX_CONTINUATIONS || (task.autoLimit?.total || 0)>=MAX_TOTAL_CONTINUATIONS); }
// An account change replaces the CLI generation, so only repeats on the same one count as stalled.
function countContinuation(task, generation, now = Date.now()) {
  const last=task.autoLimit;
  const moved=!!last?.generation && !!generation && last.generation!==generation;
  return {consecutive:moved?1:(last?.consecutive || 0)+1, total:(last?.total ?? last?.consecutive ?? 0)+1, generation:generation || null, lastSentAt:now};
}
function refundContinuation(task) {
  for(const key of ['consecutive','total'])task.autoLimit[key]=Math.max(0,(task.autoLimit[key] || 0)-1);
}
// The exhausted turn is handled by the client's input; it must not re-arm a continuation.
function manualInput(task) {
  if (task.exhaustedTurnId) task.handledExhaustedTurnId = task.exhaustedTurnId;
  delete task.limitContinuation; delete task.autoLimit; delete task.exhaustedTurnId;
}
function successfulTurn(task) { delete task.autoLimit; }
function enterLimitWait(task,now=Date.now()) {
  task.state='waiting_limit';task.recoveryRequired=false;task.needsReconcile=false;
  task.waitingLimit={resetAt:null,reason:'exhausted'};
  task.nextCheckAt=continuationBlocked(task)?now:Math.max(now,continuationNotBefore(task));task.retryNotBefore=task.nextCheckAt;
  task.error=null;task.progress='Turn ended by a usage limit or lost sign-in; waiting for provider';
  delete task.serviceReadiness;task.readinessAfterWait=true;
}
module.exports = {overtaken, CONTINUE, MAX_READ_FAILURES, SLOW_RETRY_MS, MIN_CONTINUATION_MS, MAX_CONTINUATIONS, MAX_TOTAL_CONTINUATIONS,
  usageLimit, authorizationFailure, countContinuation, refundContinuation, readFailed, canRead, slowRecovery, retryRead, continueAfterLimit, continuationNotBefore, continuationBlocked, manualInput, successfulTurn, enterLimitWait};
