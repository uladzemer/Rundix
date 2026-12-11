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
    catch (error) {
      if (error.code === 'ENOENT') return undefined;
      if (error instanceof SyntaxError || error.code === 'PROVIDER_CONFIG_INVALID') throw failure('watchdog_history_corrupt');
      throw failure('watchdog_history_unavailable');
    }
  }
  function timestamp(key, time) {
    const at = read(key)?.at;
    return validTime(at) && at <= time ? at : null;
  }
  function ledger(time) {
    const value = read('budget');
    if (value === undefined) {
      // Carry forward the timestamp saved by earlier releases.
      const at = Math.max(timestamp('restart',time),timestamp('pending',time));
      return {attempts:at && time-at < HOUR ? [at] : []};
    }
    if (!Array.isArray(value?.attempts) || value.attempts.length > 3 || !value.attempts.every(validTime))
      throw failure('watchdog_history_corrupt');
    const attempts = value.attempts.filter(at=>at <= time && time-at < HOUR);
    const retry = value.retry;
    if (retry === undefined) return {attempts};
    if (typeof retry?.generation !== 'string' || !Number.isSafeInteger(retry.delay) || retry.delay < RETRY || retry.delay > 5 * RETRY ||
        !(validTime(retry.at) || (retry.at === undefined && validTime(retry.until))))
      throw failure('watchdog_history_corrupt');
    // Legacy absolute deadlines cannot distinguish clock rollback from backoff.
    // Store the instant of failure, and derive legitimate future deadlines.
    return validTime(retry.at) && retry.at <= time && time-retry.at < HOUR ?
      {attempts,retry:{generation:retry.generation,at:retry.at,delay:retry.delay}} : {attempts};
  }
  function decision(value, generation, time) {
    const {attempts,retry} = value;
    const resumeAt = Math.max(attempts.length ? Math.max(...attempts)+COOLDOWN : 0,
      attempts.length >= 3 ? Math.min(...attempts)+HOUR : 0);
    if (resumeAt > time) return {code:'watchdog_paused',resumeAt};
    if (retry?.generation === generation && retry.at+retry.delay > time) return {code:'watchdog_backoff'};
    return null;
  }
  return {
    read() {
      try {return timestamp('restart',now());} catch {return null;}
    },
    mark(generation) {store.write('watchdog','pending',{generation,at:now()});},
    confirm(generation) {
      const pending = read('pending'), time = now();
      if (pending && validTime(pending.at) && pending.at <= time && generation && pending.generation !== generation &&
          pending.at > (timestamp('restart',time) || 0))
        store.write('watchdog','restart',{at:pending.at});
    },
    decision(generation) {
      const time = now();
      return decision(ledger(time),generation,time);
    },
    repair() {
      let release;
      try {release = new SessionStore(root).acquire('service-startup');} catch {return false;}
      try {
        // Another window may have repaired or replaced the record since our read.
        ledger(now());
        return false;
      } catch (error) {
        if (error.code !== 'watchdog_history_corrupt') return false;
        store.write('watchdog','budget',{attempts:[]});
        return true;
      } finally {release();}
    },
    // Writes are serialized by the service startup lease. Record permission to
    // stop before sending it to the helper, including when the window crashes.
    reserve(generation) {
      const time = now(), value = ledger(time), reason = decision(value,generation,time);
      if (reason) throw Object.assign(failure(reason.code),reason);
      store.write('watchdog','budget',{attempts:[...value.attempts,time]});
    },
    failed(generation) {
      const time = now(), value = ledger(time);
      const previous = value.retry?.generation === generation ? value.retry.delay : 0;
      const delay = Math.min(Math.max(previous * 2,RETRY),5 * RETRY);
      store.write('watchdog','budget',{...value,retry:{generation,at:time,delay}});
    }
  };
}
module.exports = {restartHistory};
