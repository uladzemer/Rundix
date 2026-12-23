// Synthetic app-server only. No CLI discovery, network, credential records or
// persistent sign-in operations. Delays exercise stale authentication callbacks.
const readline = require('node:readline');
const methods = [];
// Codex answers account reads with a retryable internal error while a sign-in settles.
const readFailures = {count:0, code:-32603, message:'configuration changed during workspace routing discovery; retry account/read SYNTHETIC_PRIVATE'};
const refreshReplies = [];
// A descendant that inherits stdio and outlives this process, like a dev server.
if (process.env.RUNDIX_SYNTHETIC_DESCENDANT) {
  const held = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{},20000)'], {stdio:'inherit', detached:true, windowsHide:true});
  held.unref(); require('node:fs').appendFileSync(process.env.RUNDIX_SYNTHETIC_DESCENDANT, held.pid + ' ');
}
const output = value => process.stdout.write(JSON.stringify(value) + '\n');
readline.createInterface({input:process.stdin}).on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (!message.method && message.id === 'synthetic-refresh-request') { methods.push('synthetic-refresh-answered');refreshReplies.push(message); return; }
  methods.push(message.method);
  if (message.method === 'thread/read' && message.params.threadId === 'synthetic-refresh')
    output({id:'synthetic-refresh-request', method:'account/chatgptAuthTokens/refresh', params:{reason:'synthetic-refresh'}});
  let result = {};
  if (message.method === 'account/login/start') {
    if (message.params.chatgptAccountId === 'synthetic-reject') {
      output({id:message.id, error:{code:-32000, message:'Synthetic private diagnostic must not escape'}}); return;
    }
    result = {type:message.params.chatgptAccountId === 'synthetic-wrong-type' ? 'chatgpt' : 'chatgptAuthTokens'};
  }
  if (message.method === 'thread/name/set') Object.assign(readFailures, JSON.parse(message.params.name));
  if (['account/read', 'account/rateLimits/read'].includes(message.method) && readFailures.count-- > 0) {
    output({id:message.id, error:{code:readFailures.code, message:readFailures.message}}); return;
  }
  if (message.method === 'account/read') result = {account:{type:'chatgpt'}};
  if (message.method === 'config/read') result = {methods:[...methods], refreshReplies, codexHome:process.env.CODEX_HOME};
  if (message.method === 'turn/start') result = {turn:{id:'synthetic-turn'}};
  const reply = () => output({id:message.id, result});
  if (message.params?.chatgptAccountId === 'synthetic-delay' || message.params?.threadId === 'synthetic-delay') setTimeout(reply, 80);
  else reply();
});
