// Synthetic provider that keeps the sign-ins of several processes apart. The
// accounts, their limits and a log of sign-ins are synthetic files beside it.
const fs = require('node:fs'), path = require('node:path');
const {ProviderPeer, rpcError} = require('./service-provider-rpc.cjs');
const {CAPABILITIES, SEPARATE_SIGN_INS} = require('./service-provider-contract.cjs');
function pool() {
  for (let n = 0;; n++) try {return JSON.parse(fs.readFileSync(path.join(__dirname, 'synthetic-pool.json'), 'utf8'));}
  catch (error) {if (n > 100) throw error;} // The test is writing it.
}
const note = value => fs.appendFileSync(path.join(__dirname, 'synthetic-pool.log'), JSON.stringify({pid:process.pid, ...value}) + '\n');
const key = name => 'synthetic-key-' + name;
let used = null, grant = null, idle = null;
function pick(avoid = []) {
  const {accounts, exhausted = []} = pool(), free = accounts.filter(name => !exhausted.includes(name));
  const own = free.filter(name => !avoid.includes(key(name)));
  const from = own.length ? own : free;
  return from.includes(used) ? used : from[0] || null;
}
async function signIn(name, context) {
  if (used === name && grant) return {accountRevision:grant.binding.accountRevision, authGrantId:grant.leaseId};
  const {result} = await peer.request('cli/request', {parentRequestId:context.id, owner:{leaseId:context.fence.binding.leaseId},
    binding:context.fence.binding, idleGrantId:idle?.leaseId, method:'account/login/start',
    params:{type:'chatgptAuthTokens', accessToken:'SYNTHETIC_NOT_A_CREDENTIAL', chatgptAccountId:'synthetic-chatgpt-' + name, chatgptPlanType:'plus'}}, context.fence, 5000);
  used = name; note({login:name});
  return {accountRevision:result.nextAccountRevision, authGrantId:result.authGrantId};
}
const peer = new ProviderPeer({readable:process.stdin, writable:process.stdout, call:async (method, params, context) => {
  if (method === 'hello') {
    note({hello:true});
    return {version:{major:2, minor:0}, providerId:'synthetic-provider', providerVersion:'1.0.0',
      capabilities:pool().separate === false ? CAPABILITIES : [...CAPABILITIES, SEPARATE_SIGN_INS]};
  }
  const named = () => params.avoidSignIns ? {signInKey:key(used)} : {};
  if (method === 'authenticate') {
    const {accountRevision} = await signIn(pick(params.avoidSignIns) || pool().accounts[0], context);
    return {kind:'authenticated', accountRevision, ...named()};
  }
  if (method === 'prepareTurn') {
    const name = pick(params.avoidSignIns);
    note({prepare:name, avoid:params.avoidSignIns});
    if (!name) return {kind:'waitUntil', waitId:params.waitId, resetAt:Date.now() + 3600000, reason:'exhausted'};
    const account = await signIn(name, context);
    return {kind:'ready', ...account, limitsSnapshotId:'synthetic-limits', checkRevision:1, validUntil:Date.now() + 60000, ...named()};
  }
  if (method === 'cancelWait') return {kind:'cancelled', waitId:params.waitId};
  if (method === 'status') return {authenticated:!!grant, activeTurns:0, preparing:false};
  if (method === 'dispose') return {kind:'disposed'};
  throw rpcError('METHOD_NOT_SUPPORTED');
}});
peer.on('event', (method, params) => {
  if (method === 'lease/grant' && params.grant.kind === 'idle') idle = params.grant;
  if (method === 'lease/grant' && params.grant.kind === 'account') grant = params.grant;
  if (method === 'lease/revoke' && grant?.leaseId === params.leaseId) grant = null;
});
peer.on('closed', () => {process.exitCode = 0;});
