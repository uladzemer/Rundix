// Right after a sign-in Codex still reloads its configuration and looks up the
// workspace. Reads made meanwhile can fail with an internal error that only asks
// to repeat them; treating that as final closed a healthy connection.
const DELAYS = {'account/read':[300, 1500], 'account/rateLimits/read':[500]};
const INTERNAL_ERROR = -32603;
// CLI text stays private: only this fixed category may reach diagnostics.
function reason(error) {
  const text = error?.message || '';
  if (/configuration changed/i.test(text)) return 'configuration_changed';
  if (/account changed/i.test(text)) return 'account_changed';
  if (/timed? ?out/i.test(text)) return 'timeout';
  if (/discovery/i.test(text)) return 'discovery_failed';
  return 'other';
}
function repeatable(error) {
  return error?.rpcCode === INTERNAL_ERROR && !/\b40[13]\b|unauthori[sz]ed|forbidden|authentication/i.test(error.message || '');
}
// The whole sequence stays within the caller's timeout. current() ends it as
// soon as the connection or account that owns the read was replaced.
async function requestRead(request, method, params, {timeoutMs = 30000, current = () => true, onRetry = () => {}, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now} = {}) {
  const deadline = now() + timeoutMs;
  for (const delay of DELAYS[method] || []) {
    try { return await request(method, params, deadline - now()); }
    catch (error) {
      if (!repeatable(error) || !current() || deadline - now() <= delay) throw error;
      onRetry({method, reason:reason(error)});
      await wait(delay);
      if (!current() || deadline - now() <= 0) throw error;
    }
  }
  return request(method, params, deadline - now());
}
module.exports = {requestRead, repeatable};
