'use strict';
const {probeOwner, recoverHung} = require('./service-endpoint.cjs');
const {recoveryProcess} = require('./service-recovery-process.cjs');
const {failure, PING_TIMEOUT_MS} = require('./service-ipc.cjs');
const {restartHistory} = require('./service-watchdog-history.cjs');

const IDLE_HUNG_MS = 2 * 60_000;
const ACTIVE_HUNG_MS = 10 * 60_000;
const PROBE_INTERVAL_MS = 5_000;
const RETRY_MS = 60_000;
const MAX_OBSERVATION_GAP_MS = 3 * PROBE_INTERVAL_MS;
const ownerChanged = error => ['owner_changed','owner_responding','discovery_unavailable','ipc_security_unavailable'].includes(error?.code) ||
  error?.reason === 'owner_responding';
const historyError = error => ['watchdog_history_unavailable','watchdog_history_corrupt'].includes(error?.code);

function createServiceWatchdog({
  root, now = () => performance.now(), wallNow = Date.now, probe, recover, restart, onRecovered = () => {},
  onStatus = () => {}, log = () => {}, canRecover = () => true,
  history = root && restartHistory(root,wallNow), scheduleTimer = setTimeout, cancelTimer = clearTimeout,
  recoverOwner = recoverHung, inspectInstallation = recoveryProcess
} = {}) {
  const lifetime = new AbortController(), {signal} = lifetime;
  let inspectionFailed = false, failedHelperGeneration;
  const options = {root, pingTimeoutMs:PING_TIMEOUT_MS, discoveryRetryMs:1000, signal,
    onInspectFailure() {
      if (!signal.aborted && !inspectionFailed) report('service_watchdog_helper_failed');
      inspectionFailed = true;
    }};
  probe ||= (_signal, options) => probeOwner(options);
  function report(code) {try {log(code);} catch {}}
  function allowed() {
    try {return canRecover();} catch {report('service_watchdog_callback_failed');return false;}
  }
  const checkBudget = generation => {
    const reason = history?.decision(generation);
    if (reason) throw Object.assign(failure(reason.code),reason);
  };
  recover ||= (generation, stillEligible) => {
    const process = inspectInstallation(root);
    return recoverOwner({...options,generation,aroundRecovery:async operation=>{
      checkBudget(generation);
      if (!stillEligible()) throw failure('watchdog_ineligible');
      try {return await operation();}
      catch (error) {
        if (!signal.aborted && !ownerChanged(error) && !historyError(error) &&
            !['watchdog_paused','watchdog_backoff','watchdog_ineligible'].includes(error?.code))
          history.failed(generation);
        throw error;
      }
    },onRecovered:generation=>{
      onRecovered(generation);
      report('service_watchdog_recovered');
    },
    verifyEntry:process.verifyRegistration,
    stopVerified:(identity,authorize)=>process.stopVerified(identity,async (stop = true)=>{
        await authorize();
        signal.throwIfAborted();
        if (!stillEligible()) throw failure('watchdog_ineligible');
        if (stop) history.reserve(generation);
      })});
  };
  let timer, pending, hung, activity, responseVersion = 0, state = null, resumeAt;

  function setState(value) {
    if (state === value) return;
    state = value;
    if (value === 'paused') report('service_watchdog_paused');
    try {onStatus();} catch {report('service_watchdog_callback_failed');}
  }
  function observeConnected(generation) {
    if (signal.aborted || !generation) return;
    responseVersion++;
    responding(generation);
  }
  function responding(generation) {
    if (activity?.provisional || activity?.generation !== generation) activity = null;
    inspectionFailed = false;
    failedHelperGeneration = undefined;
    hung = null;
    setState('running');
  }
  function finishObservation() {
    if (hung) {hung.last = now();hung.lastWall = wallNow();}
  }
  async function poll() {
    const version = responseVersion, probeStarted = now(), probeWallStarted = wallNow();
    let owner;
    try { owner = await probe(signal,options); } catch { owner = {state:'unknown'}; }
    if (signal.aborted || version !== responseVersion) return;
    if (owner.state === 'responding') {responding(owner.generation);return;}
    if (owner.generation && activity?.generation !== owner.generation) activity = null;
    if (owner.generation && failedHelperGeneration !== owner.generation) failedHelperGeneration = undefined;
    if (owner.state !== 'hung' || !owner.generation) {
      hung = null;
      setState(null);
      return;
    }
    inspectionFailed = false;
    const time = now(), wall = wallNow();
    if (hung?.generation !== owner.generation || probeStarted - hung.last > MAX_OBSERVATION_GAP_MS ||
        probeWallStarted - hung.lastWall > MAX_OBSERVATION_GAP_MS)
      hung = {generation:owner.generation,since:time,sinceWall:wall,retryAt:0,delay:RETRY_MS};
    hung.last = time;
    hung.lastWall = wall;
    const eligible = () => {
      const idle = activity?.generation === owner.generation && activity.active === false;
      const current = now();
      return hung?.generation === owner.generation && current - hung.since >= (idle ? IDLE_HUNG_MS : ACTIVE_HUNG_MS) &&
        current >= hung.retryAt && !signal.aborted && allowed();
    };
    if (!eligible()) {setState('hung');return;}
    try {
      checkBudget(owner.generation);
      setState('restarting');
      await recover(owner.generation,eligible);
      failedHelperGeneration = undefined;
      hung = null;
      if (signal.aborted) return;
      observeConnected(await restart(owner.generation,signal));
    } catch (error) {
      if (signal.aborted || version !== responseVersion) return;
      finishObservation();
      if (error?.code === 'watchdog_paused') {
        resumeAt = error.resumeAt;
        setState(hung ? 'paused' : null);return;
      }
      if (historyError(error)) {
        let unavailable = error.code === 'watchdog_history_unavailable';
        if (!unavailable) {
          try {if (history?.repair()) report('service_watchdog_history_repaired');}
          catch {unavailable = true;}
        }
        if (unavailable && hung && !hung.historyWarning) {
          hung.historyWarning = true;
          report('service_watchdog_history_unavailable');
        }
        setState(hung ? 'hung' : null);return;
      }
      if (['watchdog_backoff','watchdog_ineligible','service_busy'].includes(error?.code) && !ownerChanged(error)) {
        setState('hung');return;
      }
      const responded = error?.code === 'owner_responding' || error?.reason === 'owner_responding';
      if (ownerChanged(error)) {
        if (responded) responding(owner.generation);
        else {hung = null;setState(null);}
        return;
      }
      if (error?.code === 'watchdog_helper_failed') failedHelperGeneration = owner.generation;
      report(({watchdog_helper_failed:'service_watchdog_helper_failed',
        recovery_required:'service_watchdog_recovery_required'})[error?.code] || 'service_watchdog_failed');
      if (hung) {
        hung.retryAt = now() + hung.delay;
        hung.delay = Math.min(hung.delay * 2, 5 * RETRY_MS);
      }
      setState(hung ? 'hung' : null);
    }
  }
  function tick() {
    if (signal.aborted) return Promise.resolve();
    pending ||= poll().finally(finishObservation).catch(()=>report('service_watchdog_failed'))
      .finally(()=>{pending = null;});
    return pending;
  }
  function schedule(delay = PROBE_INTERVAL_MS) {
    if (signal.aborted) return;
    timer = scheduleTimer(async () => {
      const started = now();
      await tick();
      schedule(Math.max(0,PROBE_INTERVAL_MS-(now()-started)));
    }, delay);
    timer.unref?.();
  }
  return {
    observeActivity(generation, active) {
      if (typeof active === 'boolean') activity = {generation,active};
    },
    observeDisconnected() {if (activity) activity.provisional = true;},
    observeConnected,
    status() {
      const timed = hung && (state === 'hung' || state === 'paused');
      return {state:!timed && (state === 'hung' || state === 'paused') ? null : state,
        hungSince:timed ? hung.sinceWall : null,
        ...(timed ? {observedAt:hung.lastWall} : {}),
        ...(timed && state === 'paused' ? {resumeAt} : {}),
        ...(inspectionFailed || failedHelperGeneration ? {inspectionFailed:true} : {})};
    },
    tick,
    start() { if (!timer) schedule(); },
    dispose() { lifetime.abort(); cancelTimer(timer); }
  };
}

function observeWindow(client, watchdog) {
  client.on('activity',watchdog.observeActivity);
  client.on('responsive',watchdog.observeConnected);
  client.on('status',status=>{
    if (status === 'disconnected') watchdog.observeDisconnected();
    if (status === 'connected') watchdog.observeConnected(client.peer?.generation);
  });
}

module.exports = {createServiceWatchdog,restartHistory,observeWindow};
