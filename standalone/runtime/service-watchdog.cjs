'use strict';
const {probeOwner, recoverHung} = require('./service-endpoint.cjs');
const {recoveryProcess} = require('./service-recovery-process.cjs');
const {join} = require('node:path');
const {SessionStore} = require('./store.cjs');
const {boundedRead} = require('./service-provider-config.cjs');

const IDLE_HUNG_MS = 2 * 60_000;
const ACTIVE_HUNG_MS = 10 * 60_000;
const PROBE_INTERVAL_MS = 5_000;
const RETRY_MS = 60_000;

function restartHistory(root) {
  const store = new SessionStore(join(root,'state'));
  function read(key) {
    try {
      const record = JSON.parse(boundedRead(store.file('watchdog',key),512));
      return Number.isSafeInteger(record.at) && record.at > 0 && record.at <= 8.64e15 ? record : null;
    } catch {return null;}
  }
  return {
    read:()=>read('restart')?.at ?? null,
    mark(generation) {store.write('watchdog','pending',{generation,at:Date.now()});},
    confirm(generation) {
      const pending = read('pending');
      if (pending && generation && pending.generation !== generation && pending.at > (read('restart')?.at || 0))
        store.write('watchdog','restart',{at:pending.at});
    }
  };
}

function createServiceWatchdog({
  root, now = () => performance.now(), wallNow = Date.now, probe, recover, restart, onRecovered = () => {},
  onStatus = () => {}, log = () => {}, canRecover = () => true
} = {}) {
  const lifetime = new AbortController(), {signal} = lifetime;
  const options = {root, pingTimeoutMs:1500, discoveryRetryMs:1000, signal};
  probe ||= () => probeOwner(options);
  recover ||= (generation, stillEligible) => {
    const process = recoveryProcess(root);
    return recoverHung({...options,generation,onRecovered:generation=>{
      onRecovered(generation);
      log('service_watchdog_recovered');
    },
      verifyEntry:identity=>process.verifyEntry(identity,signal),
      stopVerified:(identity,authorize)=>process.stopVerified(identity,async()=>{
        await authorize();
        signal.throwIfAborted();
        if (!stillEligible()) throw Error('owner_unverified');
      })});
  };
  let timer, pending, hung, activity, responseVersion = 0, state = null;

  function setState(value) {
    if (state === value) return;
    state = value;
    onStatus();
  }
  function observeConnected(generation) {
    if (signal.aborted || !generation) return;
    responseVersion++;
    hung = null;
    setState('running');
  }
  async function poll() {
    const version = responseVersion;
    let owner;
    try { owner = await probe(signal); } catch { owner = {state:'unknown'}; }
    if (signal.aborted || version !== responseVersion) return;
    if (owner.state !== 'hung' || !owner.generation) {
      hung = null;
      setState(owner.state === 'responding' ? 'running' : null);
      return;
    }
    const time = now();
    if (hung?.generation !== owner.generation)
      hung = {generation:owner.generation,since:time,sinceWall:wallNow(),retryAt:0,delay:RETRY_MS};
    const eligible = () => {
      const idle = activity?.generation === owner.generation && activity.active === false;
      const current = now();
      return hung?.generation === owner.generation && current - hung.since >= (idle ? IDLE_HUNG_MS : ACTIVE_HUNG_MS) &&
        current >= hung.retryAt && canRecover() && !signal.aborted;
    };
    setState('hung');
    if (!eligible()) return;

    setState('restarting');
    try {
      await recover(owner.generation,eligible);
      hung = null;
      if (signal.aborted) return;
      observeConnected(await restart(owner.generation,signal));
    } catch (error) {
      if (signal.aborted || version !== responseVersion) return;
      const responded = error?.code === 'owner_responding' || error?.reason === 'owner_responding';
      if (responded || ['owner_changed','discovery_unavailable','ipc_security_unavailable'].includes(error?.code)) {
        hung = null;
        setState(responded ? 'running' : null);
        return;
      }
      log('service_watchdog_failed');
      if (hung) {
        hung.retryAt = now() + hung.delay;
        hung.delay = Math.min(hung.delay * 2, 5 * RETRY_MS);
      }
      setState(hung ? 'hung' : null);
    }
  }
  function tick() {
    if (signal.aborted) return Promise.resolve();
    pending ||= poll().finally(() => { pending = null; });
    return pending;
  }
  function schedule() {
    if (signal.aborted) return;
    timer = setTimeout(async () => {
      await tick();
      schedule();
    }, PROBE_INTERVAL_MS);
    timer.unref?.();
  }
  return {
    observeActivity(generation, active) {
      if (typeof active === 'boolean') activity = {generation,active};
    },
    observeConnected,
    status() { return {state, hungSince:state === 'hung' ? hung?.sinceWall : null}; },
    tick,
    start() { if (!timer) schedule(); },
    dispose() { lifetime.abort(); clearTimeout(timer); }
  };
}

module.exports = {createServiceWatchdog,restartHistory};
