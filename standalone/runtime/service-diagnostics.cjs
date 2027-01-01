'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {constants:{signals}} = require('node:os');
function boundedLogger(root) {
  const directory = path.join(root, 'diagnostics'); fs.mkdirSync(directory, {recursive:true, mode:0o700});
  const file = index => path.join(directory, 'service-' + index + '.log');
  const codes = new Set(['host_error', 'cli_stopped', 'service_started', 'service_stopped', 'idle_exit_failed', 'provider_unavailable','archive_record_corrupt','archive_record_unavailable','archive_index_corrupt','archive_index_unavailable',
    'provider_auth_started','provider_auth_ready','provider_auth_failed','cli_read_binding_changed','cli_read_failed','cli_read_retried','cli_refresh_declined','cli_sign_in_refused',
    'cli_child_exited','cli_exit_active_turn','cli_exit_idle','cli_restart_started','cli_restart_ready','cli_restart_failed',
    'cli_restart_refused','cli_login_quarantine_entered','cli_login_quarantine_cleared',
    'provider_admission_ready','provider_admission_failed','provider_admission_auth_required','provider_account_refresh_deferred',
      'lane_opened','lane_closed','service_start_failed','task_directory_busy','task_directory_reserved','task_directory_unavailable','task_start_refused','turn_outcome','service_root_cleanup',
      'service_watchdog_recovered','service_watchdog_failed','service_watchdog_paused',
      'service_watchdog_callback_failed','service_watchdog_helper_failed','service_watchdog_recovery_required',
      'service_watchdog_history_unavailable','service_watchdog_history_repaired']);
  const methods=new Set(['thread/read','thread/resume','thread/turns/list','thread/items/list','thread/unsubscribe',
    'account/read','account/rateLimits/read','model/list','config/read','thread/start','thread/name/set','turn/interrupt']);
  const providerCodes=new Set([...require('./service-provider-contract.cjs').UNAVAILABLE_CODES,
    'SERVICE_READINESS_EXHAUSTED','PROVIDER_UNAVAILABLE','PROVIDER_PROTOCOL_INVALID','rejected','connection_unavailable',
    'PROVIDER_CONFIG_INVALID','STALE_FENCE','INVALID_REVISION_STEP','METHOD_NOT_SUPPORTED']);
  const restartReasons = {
    cli_read_retried:new Set(['configuration_changed', 'account_changed', 'timeout', 'discovery_failed', 'other']),
    cli_restart_started:new Set(['recovery_required', 'login_quarantined', 'provider_reconnect', 'chat_released']),
    cli_restart_failed:new Set(['startup_failed', 'recovery_required', 'config_changed', 'connection_changed']),
    cli_restart_refused:new Set(['busy_active', 'config_pending']),
  };
  const signalNames = new Set(Object.keys(signals));
  return input => {
    const code = codes.has(input?.code) ? input.code : 'host_error';
    try {
      if (fs.existsSync(file(0)) && fs.statSync(file(0)).size >= 1024 * 1024) {
        try { fs.unlinkSync(file(2)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (fs.existsSync(file(1))) fs.renameSync(file(1), file(2));
        fs.renameSync(file(0), file(1));
      }
      fs.appendFileSync(file(0), JSON.stringify({at:Date.now(), code,
        ...(Number.isSafeInteger(input?.lane)&&input.lane>0&&input.lane<=32?{lane:input.lane}:{}),
        ...(code==='provider_admission_ready'&&input?.shared===true?{shared:true}:{}),
        ...(code==='turn_outcome'?{outcome:require('./turn-diagnostics.cjs').safeOutcome(input?.outcome)}:{}),
        ...(['service_start_failed','task_start_refused'].includes(code)&&typeof input?.errorCode==='string'&&/^[A-Za-z0-9_]{1,40}$/.test(input?.errorCode)?{errorCode:input.errorCode}:{}),
        ...(code==='task_start_refused'&&Number.isSafeInteger(input?.rpcCode)?{rpcCode:input.rpcCode}:{}),
        ...(code==='service_root_cleanup'&&Number.isSafeInteger(input?.removed)&&input.removed>0?{removed:input.removed}:{}),
        ...(code==='cli_child_exited' && Number.isSafeInteger(input?.exitCode)?{exitCode:input.exitCode}:{}),
        ...(code==='cli_child_exited' && signalNames.has(input?.signal)?{signal:input.signal}:{}),
        ...(restartReasons[code]?.has(input?.reason)?{reason:input.reason}:{}),
        ...(methods.has(input?.method)?{method:input.method}:{}),
        ...(providerCodes.has(input?.providerCode)?{providerCode:input.providerCode}:{})}) + '\n', {mode:0o600});
    } catch {} // Logging must never change send/recovery outcomes.
  };
}
module.exports = {boundedLogger};
