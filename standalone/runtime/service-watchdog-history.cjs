'use strict';
const {join} = require('node:path');
const {SessionStore} = require('./store.cjs');
const {failure} = require('./service-ipc.cjs');
const {boundedRead} = require('./service-provider-config.cjs');

const HOUR = 60 * 60_000;
const COOLDOWN = 15 * 60_000;
const RETRY = 60_000;
const validTime = at => Number.isSafeInteger(at) && at > 0 && at <= 8.64e15;

function restartHistory(root, now = Date.now) {
  const store = new SessionStore(join(root,'state'));
  function read(key) {
    try {return JSON.parse(boundedRead(store.file('watchdog',key),4096));}
    catch (error) {if (error.code === 'ENOENT') return null;throw failure('watchdog_history_unavailable');}
  }
  function ledger() {
    const value = read('budget');
    if (!value) {
      // Carry forward the timestamp saved by earlier releases.
      const at = Math.max(read('restart')?.at || 0,read('pending')?.at || 0);
      return {attempts:validTime(at) ? [at] : []};
    }
    if (!Array.isArray(value.attempts) || value.attempts.length > 3 || !value.attempts.every(validTime))
      throw failure('watchdog_history_unavailable');
    return value;
  }
  function decision(value, generation, time) {
    const attempts = value.attempts.filter(at=>time-at < HOUR);
    if (attempts.length >= 3 || attempts.some(at=>time-at < COOLDOWN)) return 'watchdog_paused';
    if (value.retry?.generation === generation && value.retry.until > time) return 'watchdog_backoff';
    return null;
  }
  return {
    read() {
      try {const at = read('restart')?.at;return validTime(at) ? at : null;} catch {return null;}
    },
    mark(generation) {store.write('watchdog','pending',{generation,at:now()});},
    confirm(generation) {
      const pending = read('pending');
      if (pending && validTime(pending.at) && generation && pending.generation !== generation &&
          pending.at > (read('restart')?.at || 0))
        store.write('watchdog','restart',{at:pending.at});
    },
    decision:generation=>decision(ledger(),generation,now()),
    // Writes are serialized by the service startup lease. Record permission to
    // stop before sending it to the helper, including when the window crashes.
    reserve(generation) {
      const value = ledger(), time = now(), reason = decision(value,generation,time);
      if (reason) throw failure(reason);
      store.write('watchdog','budget',{attempts:[...value.attempts.filter(at=>time-at < HOUR),time]});
    },
    failed(generation) {
      const value = ledger(), time = now();
      const previous = value.retry?.generation === generation ? value.retry.delay : 0;
      const delay = Math.min(Math.max(previous * 2,RETRY),5 * RETRY);
      store.write('watchdog','budget',{...value,retry:{generation,delay,until:time+delay}});
    }
  };
}
module.exports = {restartHistory};
