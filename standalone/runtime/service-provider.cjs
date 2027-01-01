const {EventEmitter} = require('node:events');
const {spawn} = require('node:child_process');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {ProviderPeer, rpcError} = require('./service-provider-rpc.cjs');
const {readProviderConfigAsync, configLocation, boundedRead, digest, actionRequired} = require('./service-provider-config.cjs');
const {DEADLINES, CAPABILITIES, SEPARATE_SIGN_INS, helloParams, callbackOwner, UNAVAILABLE_CODES, equal, knownOutcome} = require('./service-provider-contract.cjs');
const {ServiceAppServer} = require('./service-cli.cjs');

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const revision = value => Number.isSafeInteger(value) && value >= 0;
const identity = binding => binding && ({appServerId:binding.appServerId, appServerGeneration:binding.appServerGeneration, accountRevision:binding.accountRevision});
function unavailable(code, retryable = false, retryAfterMs = 0) {
  return {kind:'unavailable', code, retryable, retryAfterMs, messageKey:'provider.unavailable'};
}
function validUnavailable(result) {
  return result.kind === 'unavailable' && UNAVAILABLE_CODES.includes(result.code) && typeof result.retryable === 'boolean' &&
    Number.isFinite(result.retryAfterMs) && result.retryAfterMs >= 0 && typeof result.messageKey === 'string';
}
function validWait(result, waitId) {
  return result.kind === 'waitUntil' && result.waitId === waitId &&
    (result.resetAt === null || typeof result.resetAt === 'number' && Number.isFinite(result.resetAt)) &&
    ['low_remaining', 'exhausted'].includes(result.reason);
}
const quotaCodes = new Set(['LIMITS_UNKNOWN', 'RESET_UNKNOWN', 'BUSY_ACTIVE']);
const {serviceEnvironment:providerEnvironment} = require('./service-environment.cjs');

// The public service, never the provider child, owns all grants and turn state.
// Callback authorization is tied to the exact live parent RPC and its deadline.
class ServiceProvider extends EventEmitter {
  #options; #config = null; #peer = null; #child = null; #start = null; #lost = true;
  #parents = new Map(); #idle = null; #account = null; #grants = new Map(); #turns = new Map(); #waits = new Map();
  #retiredWaits = new Map();
  #preparing = false; #authenticating = null; #selectionRevision = 1; #disposed = false; #disposing=false;
  #configurationPending = null;
  #providerGeneration = randomUUID(); #cli = null;
  #reconnectingGeneration = null;
  #dispatchAuthorization = null;
  #limitBinding = null;
  #separate = null; #signInKey = null;
  #launching = false;
  #handoverActivity = 0;
  #recovery=null; #retryTimer=null; #attempts=0; #healthySince=null; #childExit=null; #exited=new Set(); #cliRestarting=null;
  constructor({serviceGeneration, ...options} = {}) {
    super();
    if (typeof serviceGeneration !== 'string' || !serviceGeneration) throw actionRequired();
    this.serviceGeneration = serviceGeneration; this.#options = options;
  }
  get authority() {
    if (!this.#config) throw actionRequired('PROVIDER_NOT_CONFIGURED');
    return {serviceGeneration:this.serviceGeneration, configRevision:this.#config.configRevision, providerGeneration:this.#providerGeneration};
  }
  get cli() { return this.#cli; }
  get activeTurns() { return this.#turns.size; }
  get turnTasks() { return [...this.#turns.values()].map(grant => grant.taskId); }
  ownsWait(waitId) { return this.#waits.has(waitId); }
  // null until the first process has answered.
  get separateSignIns() { return this.#separate; }
  // Opaque: equal keys mean the same account, nothing else is known about it here.
  // The sign-in of the latest authentication or admission, also after a very short turn.
  get signInKey() { return this.#signInKey; }
  get usedSignIn() { return this.#turns.size || this.#preparing ? this.#signInKey : null; }
  get busy() { return !!this.#recovery || this.#launching || this.#parents.size > 0 || this.#turns.size > 0 || !!this.#idle || !!this.#configurationPending; }
  // Busy with work that ends by itself. A turn whose start was never confirmed may not.
  get occupied() {
    return !!this.#idle || this.#preparing || !!this.#authenticating || !!this.#cliRestarting ||
      [...this.#turns.values()].some(grant => grant.state !== 'uncertain' || grant.turnId || grant.observedTurnId);
  }
  get handoverBusy() {
    return this.busy || !!(this.#retryTimer || this.#cliRestarting || this.#authenticating || this.#preparing ||
      this.#cli?.busy);
  }
  get handoverActivity() { return this.#handoverActivity; }
  get accountGrant() { return this.#account ? structuredClone(this.#account) : null; }
  async start() {
    if (this.#disposed || this.#disposing) throw actionRequired('PROVIDER_PROCESS_UNCERTAIN');
    if (this.#start) {
      if(this.#lost && !this.#launching){
        let timer;try{return await Promise.race([this.#recover(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(actionRequired('PROVIDER_UNAVAILABLE')),7000);})]);}finally{clearTimeout(timer);}
      }
      return this.#start;
    }
    this.#launching = true;
    this.#handoverActivity++;
    this.#start = (async () => {
      this.#config = await readProviderConfigAsync(this.#options);
      if(this.#disposed || this.#disposing)throw actionRequired('PROVIDER_PROCESS_UNCERTAIN');
      const authority = this.authority;
      const child = (this.#options.spawnProcess || spawn)(this.#options.nodePath || process.execPath, [this.#config.entryPath],
        {cwd:path.dirname(this.#config.entryPath), env:providerEnvironment(this.#options.env || process.env),
          shell:false, windowsHide:true, stdio:['pipe', 'pipe', 'pipe']});
      this.#child = child; this.#lost = false;
      this.#childExit=new Promise(resolve=>child.once('close',resolve));
      // Provider stderr is never a diagnostics channel for the public service.
      child.stderr.resume(); child.on('error', () => {if(this.#child===child)this.#lose();}); child.on('close', () => {if(this.#child===child)this.#lose();});
      const peer = new ProviderPeer({readable:child.stdout, writable:child.stdin,
        call:(method, params, context) => this.#callback(peer, method, params, context)});
      this.#peer = peer; peer.on('closed', () => {if(this.#peer===peer)this.#lose();});
      peer.on('event', (method, params, fence) => {
        if (method !== 'connectionChanged' || !this.#globalCurrent(fence)) { this.#lose(); return; }
        this.#lose('connection_changed');
      });
      const result = await this.#call('hello', helloParams(this.#config.provider), {fence:authority});
      if (!isObject(result) || result.version?.major !== 2 || result.version?.minor !== 0 ||
          result.providerId !== this.#config.provider.id || result.providerVersion !== this.#config.provider.version ||
          !Array.isArray(result.capabilities) || !CAPABILITIES.every(name => result.capabilities.includes(name))) throw actionRequired('PROVIDER_INCOMPATIBLE');
      this.#separate = result.capabilities.includes(SEPARATE_SIGN_INS);
      this.#healthySince=(this.#options.now || Date.now)();clearTimeout(this.#retryTimer);this.#retryTimer=null;
      return this;
    })().catch(error => { this.#lose(); throw error?.reason === 'action_required' ? error : actionRequired('PROVIDER_UNAVAILABLE'); })
      .finally(()=>{this.#launching=false;});
    return this.#start;
  }
  createCli(options = {}) {
    if (this.#lost || this.#cli) throw actionRequired('PROVIDER_UNAVAILABLE');
    const cli = (this.#options.createCli || (opts => new ServiceAppServer(opts)))({...options, authority:this.authority});
    this.#cli = cli;
    cli.installTurnAuthorizer(({method, params}) => {
      const authorization = this.#dispatchAuthorization;
      if (!authorization || authorization.method !== method || authorization.params !== params ||
          this.#turns.get(authorization.grant.leaseId) !== authorization.grant) throw rpcError('STALE_FENCE');
    });
    cli.on('request', request => {
      if (request.method === 'account/chatgptAuthTokens/refresh') {
        const fence = cli.fence;
        void this.handleRequest(request).catch(() => {
          if (this.#cli === cli) {try {this.#refuseRefresh(cli, request, 'PROVIDER_PROCESS_UNCERTAIN', fence);} catch {}}
          try {if (cli.declineProviderRequest(request)) this.#log('cli_refresh_declined');} catch {}
        });
      }
    });
    cli.on('notification', message => {
      const turnId = message.params?.turn?.id;
      if (typeof turnId !== 'string') return;
      for (const grant of this.#turns.values()) {
        if (grant.threadId !== message.params?.threadId) continue;
        if (message.method === 'turn/started' && (!grant.observedTurnId || grant.observedTurnId === turnId)) grant.observedTurnId = turnId;
        if (message.method === 'turn/completed' && grant.observedTurnId === turnId) grant.observedCompleted = turnId;
      }
    });
    cli.on('disconnected', () => {
      // CLI exit is not inferred from a disconnect. Active/uncertain grants stay
      // reserved until terminal() or the verified restart barrier completes.
      this.#account = null; this.emit('connectionChanged', {reason:'connection_changed'});
      void cli.stop().catch(()=>{});
    });
    cli.on('readRetried', retry => this.#log('cli_read_retried', retry));
    cli.on('loginQuarantineEntered', () => this.#log('cli_login_quarantine_entered'));
    cli.on('loginQuarantineCleared', () => this.#log('cli_login_quarantine_cleared'));
    cli.on('exited', ({binding, exitCode, signal}) => {
      if(!binding)return;
      const turns = [...this.#turns.values()].filter(grant=>grant.binding.appServerGeneration===binding.appServerGeneration);
      this.#log('cli_child_exited', {exitCode, signal});
      this.#log(turns.length ? 'cli_exit_active_turn' : 'cli_exit_idle');
      this.#exited.add(binding.appServerGeneration);if(this.#exited.size>32)this.#exited.delete(this.#exited.values().next().value);
      for(const grant of turns) {
        const turnId=grant.turnId || grant.observedTurnId || null;
        try{this.terminal({turnLeaseId:grant.leaseId,taskId:grant.taskId,runId:grant.runId,turnId,trigger:'confirmedCliExit'});}catch{this.#logFailure();}
        try{this.emit('turnExited',{taskId:grant.taskId,turnLeaseId:grant.leaseId});}catch{this.#logFailure();}
      }
      for(const grant of [...this.#grants.values()].filter(grant=>grant.binding.appServerGeneration===binding.appServerGeneration)){try{this.#revoke(grant);}catch{this.#logFailure();}}
      queueMicrotask(()=>{
        if(this.#disposed || this.#disposing || this.#lost || this.#cli!==cli || cli.ready ||
          cli.binding?.appServerGeneration!==binding.appServerGeneration)return;
        if (this.#configurationPending || this.#idle || this.#preparing || this.#turns.size) {
          if (this.#reconnectingGeneration !== binding.appServerGeneration)
            this.#log('cli_restart_refused', {reason:this.#configurationPending ? 'config_pending' : 'busy_active'});
          return;
        }
        if (this.#authenticating || this.#cliRestarting) return;
        // Eager recovery is best effort. Later authentication uses the same
        // startup path even if the exit arrived during an idle transaction.
        void this.authenticate('reconnect').catch(error => this.#log('provider_auth_failed', {providerCode:error?.code}));
      });
    });
    return cli;
  }
  // The process holds chats until it exits; a new one starts without them.
  async replaceCli() {
    const cli = this.#cli;
    if (cli?.binding) await this.startCli(cli, {replace:true});
  }
  async startCli(cli, {replace = false} = {}) {
    if (!cli || this.#cli !== cli || this.#lost || this.#disposed || this.#disposing) throw actionRequired('PROVIDER_UNAVAILABLE');
    if (this.#cliRestarting?.cli === cli) return this.#cliRestarting.promise;
    if (!replace && !cli.needsRestart) return cli.start();
    const restarting = !!cli.binding;
    if (this.#configurationPending) {
      if (restarting) this.#log('cli_restart_refused', {reason:'config_pending'});
      throw actionRequired('CLIENT_REQUIRED');
    }
    // A healthy process is replaced only between its requests.
    if (this.#idle || this.#preparing || this.#turns.size || replace && cli.busy) {
      if (restarting) this.#log('cli_restart_refused', {reason:'busy_active'});
      throw actionRequired('BUSY_ACTIVE');
    }
    try { this.#checkConfig(); }
    catch (error) {
      if (restarting) this.#log('cli_restart_failed', {reason:'config_changed', providerCode:error?.code});
      throw error;
    }
    const startup = {cli};
    this.#handoverActivity++;
    if (restarting) this.#log('cli_restart_started', {reason:!cli.ready ? 'recovery_required' : cli.needsRestart ? 'login_quarantined' : 'chat_released'});
    // A running CLI with an ambiguous login cannot issue a new proof. Retire
    // it without detaching the facade. start() waits for confirmed child close.
    if (cli.ready) cli.dispose();
    startup.promise = cli.start().catch(error => {
      if (restarting) this.#logRestartFailure(error);
      throw actionRequired('PROVIDER_UNAVAILABLE');
    }).then(result => {
      if (this.#cli !== cli || this.#lost || this.#disposed || this.#disposing || cli.needsRestart) {
        if (restarting) this.#log('cli_restart_failed', {reason:'connection_changed'});
        throw actionRequired('PROVIDER_UNAVAILABLE');
      }
      if (restarting) this.#log('cli_restart_ready');
      if (cli.replacedGeneration) this.emit('cliGenerationChanged');
      return result;
    }).finally(() => {
      if (this.#cliRestarting === startup) this.#cliRestarting = null;
    });
    this.#cliRestarting = startup;
    return startup.promise;
  }
  #log(code, fields) { try { this.#options.logger?.({code, ...fields}); } catch {} }
  #logFailure() { this.#log('provider_unavailable'); }
  #logRestartFailure(error) {
    this.#log('cli_restart_failed', {reason:error?.code === 'recovery_required' ? 'recovery_required' : 'startup_failed'});
  }
  #globalCurrent(fence) {
    return !!fence && !this.#lost && ['serviceGeneration', 'providerGeneration', 'configRevision'].every(key => fence[key] === this.authority[key]);
  }
  #checkConfig() {
    let bytes;
    try { bytes = boundedRead(this.#options.configPath || configLocation(), 16384); }
    catch { this.#lose('connection_changed'); throw actionRequired(); }
    if (digest(bytes) === this.#config.configSha256) return;
    // The companion was updated. Recovery reads and verifies the new settings before any use.
    this.#lose('connection_changed'); throw actionRequired('PROVIDER_UNAVAILABLE');
  }
  #lose(reason = 'action_required') {
    if (this.#lost) return;
    this.#handoverActivity++;
    if(this.#healthySince!==null && (this.#options.now || Date.now)()-this.#healthySince>=60000)this.#attempts=0;
    this.#healthySince=null;
    this.#lost = true; this.#cli?.invalidateProvider();
    for (const parent of this.#parents.values()) { parent.active = false; parent.transaction?.close(); }
    this.#peer?.close(); this.#child?.kill();
    // Do not release turns on provider timeout/disconnect. CLI may still work.
    this.emit('connectionChanged', {reason});
    void this.#cli?.stop().catch(()=>{});
    this.#scheduleRecovery();
  }
  #scheduleRecovery(){
    if(this.#disposed || this.#disposing || this.#attempts>=5)return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer=setTimeout(()=>{this.#retryTimer=null;void this.#recover().catch(()=>{});},Math.min(10000,(this.#options.recoveryBackoffMs ?? 500)*2**this.#attempts));
    this.#retryTimer.unref?.();
  }
  #recover() {
    if(this.#recovery)return this.#recovery;
    this.#handoverActivity++;
    const oldStart=this.#start;
    this.#recovery=(async()=>{
      clearTimeout(this.#retryTimer);this.#retryTimer=null;this.#attempts++;
      await oldStart?.catch(()=>{});
      if(this.#disposed)throw actionRequired('PROVIDER_UNAVAILABLE');
      await this.#cli?.stop();
      await this.#stopChild();
      if(this.#turns.size)throw actionRequired('PROVIDER_PROCESS_UNCERTAIN');
      this.#cli=null;this.#account=null;this.#idle=null;this.#grants.clear();this.#configurationPending=null;
      this.#providerGeneration=randomUUID();this.#selectionRevision=1;this.#start=null;
      return this.start();
    })().catch(error=>{
      this.#scheduleRecovery();
      throw error;
    }).finally(()=>{this.#recovery=null;});
    return this.#recovery;
  }
  #event(method, params, fence = this.#cli?.fence || this.authority) {
    if (this.#lost) return;
    try {this.#peer.event(method, params, fence);} catch {this.#lose();}
  }
  #grant(kind, binding, extra = {}) {
    const leaseId = randomUUID();
    const grant = {kind, leaseId, leaseRevision:1, ...extra, binding:structuredClone(kind === 'turn' ? binding : {...binding, leaseId, leaseRevision:1})};
    this.#grants.set(grant.leaseId, grant); this.#event('lease/grant', {grant}); return grant;
  }
  #revoke(grant) {
    if (!grant || this.#grants.get(grant.leaseId) !== grant) return;
    this.#grants.delete(grant.leaseId); this.#event('lease/revoke', {leaseId:grant.leaseId, leaseRevision:grant.leaseRevision});
  }
  #acquireIdle() {
    if (this.#turns.size || this.#idle) throw actionRequired('BUSY_ACTIVE');
    const grant = this.#grant('idle', this.#cli.binding); this.#idle = grant; return grant;
  }
  #restoreAccount() {
    if (this.#idle || !this.#account || !this.#cli?.authenticated || !equal(identity(this.#account.binding), identity(this.#cli.binding))) return;
    this.#cli.useAccountGrant({...this.#account, ...identity(this.#account.binding)});
  }
  #apart() { return this.#separate ? {avoidSignIns:[...new Set(this.#options.neighbours?.() || [])].slice(0, 16)} : {}; }
  async #call(method, params, {fence = this.#cli?.fence || this.authority, idle = null, transaction = null, timeoutMs, selection = false} = {}) {
    this.#handoverActivity++;
    const budget = Math.min(timeoutMs ?? DEADLINES[method], DEADLINES[method]);
    const callCli=this.#cli,callPeer=this.#peer,callAccount=this.#account,needsCli=method==='authenticate' || method==='prepareTurn';
    const parent = {active:true, deadline:Date.now() + budget, method, fence:structuredClone(fence), idle, transaction,
      selectionRevision:this.#selectionRevision, proposed:null, callbackBusy:false};
    try {
      if (this.#lost || !DEADLINES[method]) throw actionRequired('PROVIDER_UNAVAILABLE');
      this.#checkConfig();
      const envelope = await this.#peer.request(method, params, fence, budget, {onRequest:id => { parent.id = id; this.#parents.set(id, parent); }});
      if (!parent.active || !this.#globalCurrent(fence) || !equal(envelope.fence, parent.fence) ||
          (selection && parent.selectionRevision !== this.#selectionRevision)) throw rpcError('STALE_FENCE');
      if (needsCli && callCli.needsRestart) throw actionRequired('PROVIDER_UNAVAILABLE');
      const result = envelope.result;
      if (!isObject(result)) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
      if (!['hello', 'status'].includes(method) && !knownOutcome(result)) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
      const outcomes = {authenticate:['authenticated', 'unavailable'], prepareTurn:['ready', 'waitUntil', 'needsDecision', 'unavailable'],
        handleRequest:['cliResponse', 'unavailable'], cancelWait:['cancelled'], configureByClient:['configured', 'pending', 'unavailable'], dispose:['disposed']};
      if (outcomes[method] && !outcomes[method].includes(result.kind)) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
      // A sign-in without a name must not keep the name of the previous one.
      if (['authenticated', 'ready'].includes(result.kind)) this.#signInKey = null;
      if (result.signInKey !== undefined) {
        if (!this.#separate || typeof result.signInKey !== 'string' || !result.signInKey || result.signInKey.length > 128) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
        this.#signInKey = result.signInKey;
      }
      if (method === 'configureByClient') {
        if (result.kind === 'pending') {
          if (typeof result.operationId !== 'string' || !result.operationId || result.operationId.length > 128) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
          this.#configurationPending = {operationId:result.operationId}; this.#cli.invalidateProvider();
        }
        if (result.kind === 'configured' && result.selectionRevision !== this.#selectionRevision + 1) throw rpcError('INVALID_REVISION_STEP');
      }
      if (result.effectiveBinding && (!parent.transaction || !equal(result.effectiveBinding, parent.transaction.fence.binding))) throw rpcError('STALE_FENCE');
      if (method === 'authenticate' && result.kind === 'unavailable') {
        if (!UNAVAILABLE_CODES.includes(result.code)) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
        throw actionRequired(result.code);
      }
      if (parent.transaction?.loggedIn) {
        const scanned = method === 'prepareTurn' && (validWait(result, params.waitId) || validUnavailable(result));
        if (!['authenticated', 'ready'].includes(result.kind) && !scanned) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
        // Candidate scanning may finish with no admission after a confirmed
        // login. Preserve that outcome; never invent an accountRevision field
        // on the wire. Action-required outcomes keep the proof closed.
        if (scanned && result.kind === 'unavailable' && !quotaCodes.has(result.code)) return result;
        const accountRevision = scanned ? parent.transaction.confirmedAccountRevision : result.accountRevision;
        const initial = parent.transaction.fence.binding.accountRevision;
        if (!revision(accountRevision) || ![initial, initial + 1].includes(accountRevision) || !accountRevision) throw rpcError('INVALID_REVISION_STEP');
        parent.transaction.complete({kind:'authenticated', accountRevision, fence:parent.transaction.fence});
        parent.transaction.close(); parent.transaction = null;
        let account = this.#account && equal(identity(this.#account.binding), identity(this.#cli.binding)) ? this.#account : parent.proposed;
        if (account === this.#account) this.#revoke(parent.proposed);
        else this.#revoke(this.#account);
        if (!account || account.binding.accountRevision !== accountRevision) {
          this.#revoke(account); account = this.#grant('account', this.#cli.binding);
        }
        account.provisional = false; this.#event('lease/grant', {grant:account});
        this.#account = account; parent.proposed = null; this.#restoreAccount();
      } else if (method === 'authenticate') throw actionRequired('PROVIDER_PROTOCOL_INVALID');
      return result;
    } catch (error) {
      // A refresh that outlived its own sign-in says nothing about the next one.
      const retired=method==='handleRequest' && callAccount && this.#account!==callAccount;
      if(!retired && this.#cli===callCli && this.#peer===callPeer)this.#cli?.invalidateProvider();
      if(needsCli && this.#cli===callCli && !this.#lost && callCli.needsRestart)throw actionRequired('PROVIDER_UNAVAILABLE');
      if (method === 'handleRequest' && UNAVAILABLE_CODES.includes(error?.code)) throw actionRequired(error.code);
      if (['STALE_FENCE', 'INVALID_REVISION_STEP', 'METHOD_NOT_SUPPORTED'].includes(error?.code)) throw error;
      throw error?.reason === 'action_required' ? error : actionRequired('PROVIDER_UNAVAILABLE');
    } finally {
      parent.active = false; parent.transaction?.close(); this.#revoke(parent.proposed); this.#parents.delete(parent.id);
      if (parent.idle && this.#idle === parent.idle) { this.#revoke(parent.idle); this.#idle = null; }
      this.#restoreAccount();
    }
  }
  async #callback(peer, method, params, context) {
    if (peer !== this.#peer || !this.#globalCurrent(context.fence)) throw rpcError('STALE_FENCE');
    this.#checkConfig();
    const parent = this.#parents.get(params.parentRequestId);
    const currentFence = parent?.transaction ? {...parent.fence, binding:parent.transaction.fence.binding} : parent?.fence;
    const current = () => parent?.active && !context.signal.aborted && Date.now() < parent.deadline && !this.#lost &&
      this.#parents.get(params.parentRequestId) === parent && this.#globalCurrent(context.fence);
    if (!current() || !equal(context.fence, currentFence) || !equal(params.binding, currentFence.binding) ||
        !equal(params.owner, callbackOwner(currentFence.binding)) || context.deadline > parent.deadline + 25) throw rpcError('STALE_FENCE');
    if (!['cli/request', 'cli/reconnect'].includes(method)) throw rpcError('METHOD_NOT_SUPPORTED');
    if (parent.callbackBusy) throw rpcError('METHOD_NOT_SUPPORTED');
    parent.callbackBusy = true;
    try {
      if (method === 'cli/reconnect') {
        if (!parent.idle || params.idleGrantId !== parent.idle.leaseId || this.#idle !== parent.idle || this.#turns.size || !parent.transaction) throw rpcError('METHOD_NOT_SUPPORTED');
        const generation = this.#cli.binding.appServerGeneration;
        this.#reconnectingGeneration = generation;
        this.#log('cli_restart_started', {reason:'provider_reconnect'});
        try {
          parent.transaction.close(); this.#cli.dispose(); await this.#cli.start();
        } catch (error) {
          this.#logRestartFailure(error);
          throw error;
        } finally {
          if (this.#reconnectingGeneration === generation) this.#reconnectingGeneration = null;
        }
        this.#log('cli_restart_ready');
        this.emit('cliGenerationChanged');
        if (!current()) throw rpcError('STALE_FENCE');
        this.#revoke(this.#account); this.#account = null;
        this.#revoke(parent.idle); parent.idle = this.#grant('idle', this.#cli.binding); this.#idle = parent.idle;
        parent.transaction = this.#cli.beginProviderTransaction({...parent.idle, timeoutMs:Math.max(1, parent.deadline - Date.now())});
        return {confirmedExit:true, effectiveBinding:parent.transaction.fence.binding};
      }
      if (!['account/login/start', 'account/read', 'account/rateLimits/read'].includes(params.method) || !isObject(params.params)) throw rpcError('METHOD_NOT_SUPPORTED');
      const allowed = params.method === 'account/login/start' ? ['type', 'accessToken', 'chatgptAccountId', 'chatgptPlanType']
        : params.method === 'account/read' ? ['refreshToken'] : [];
      if (Object.keys(params.params).some(key => !allowed.includes(key))) throw rpcError('METHOD_NOT_SUPPORTED');
      const budget = Math.min(70000, context.deadline - Date.now(), parent.deadline - Date.now());
      if (budget < 1) throw rpcError('STALE_FENCE');
      if (params.method === 'account/login/start' && (!parent.idle || params.idleGrantId !== parent.idle.leaseId || this.#idle !== parent.idle || this.#turns.size || !parent.transaction || params.params.type !== 'chatgptAuthTokens')) throw rpcError('METHOD_NOT_SUPPORTED');
      const result = parent.transaction ? await parent.transaction.request(params.method, params.params, budget)
        : await this.#cli.request(params.method, params.params, budget);
      if (!current()) throw rpcError('STALE_FENCE');
      if (params.method === 'account/login/start') {
        this.#revoke(parent.proposed);
        parent.proposed = this.#grant('account', {...this.#cli.binding, accountRevision:this.#cli.binding.accountRevision + 1}, {provisional:true});
        return {response:result, authGrantId:parent.proposed.leaseId, nextAccountRevision:parent.proposed.binding.accountRevision};
      }
      return {response:result};
    } finally { parent.callbackBusy = false; }
  }
  async authenticate(trigger = 'initial') {
    const cli = this.#cli;
    if (this.#configurationPending) throw actionRequired('CLIENT_REQUIRED');
    if (!cli || this.#lost || this.#disposed || this.#disposing || !['initial', 'reconnect', 'catalog'].includes(trigger)) throw actionRequired('PROVIDER_UNAVAILABLE');
    if (this.#authenticating?.cli === cli) return this.#authenticating.promise;
    if (this.#account && cli.authenticated && equal(identity(this.#account.binding), identity(cli.binding))) return {kind:'authenticated', accountRevision:this.#account.binding.accountRevision};
    const authentication = {cli};
    authentication.promise = (async () => {
      if (cli.needsRestart) {
        await this.startCli(cli);
        if (this.#cli !== cli || this.#lost || this.#disposed || this.#disposing || cli.needsRestart) throw actionRequired('PROVIDER_UNAVAILABLE');
        if (this.#configurationPending) throw actionRequired('CLIENT_REQUIRED');
      }
      const idle = this.#acquireIdle();
      let transaction;
      // This service no longer accepts the earlier sign-in. Withdraw its grant,
      // or the companion may answer from that proof without signing in again.
      this.#revoke(this.#account); this.#account = null;
      try { transaction = cli.beginProviderTransaction({...idle, timeoutMs:70000}); }
      catch (error) { this.#revoke(idle); this.#idle = null; throw error; }
      // The transport may already have replaced the CLI before authentication.
      // Only the first login of a replacement generation is a reconnect.
      const authTrigger = cli.replacedGeneration && cli.binding.accountRevision === 0 ? 'reconnect' : trigger;
      return this.#call('authenticate', {appServerId:cli.binding.appServerId, trigger:authTrigger, ...this.#apart()}, {idle, transaction, fence:transaction.fence});
    })().finally(() => {
      if (this.#authenticating === authentication) this.#authenticating = null;
    });
    this.#authenticating = authentication;
    return authentication.promise;
  }
  async prepareTurn(task, {mode = 'admit', timeoutMs} = {}) {
    if (!['admit', 'probe'].includes(mode) || !task || !['taskId', 'spaceId', 'attemptId'].every(key => typeof task[key] === 'string' && task[key])) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
    if (this.#preparing || this.#idle || this.#configurationPending) return unavailable('BUSY_ACTIVE', true);
    if(this.#limitBinding && this.#turns.size && equal(this.#limitBinding,identity(this.#cli?.binding)))return unavailable('BUSY_ACTIVE',true);
    if(this.#lost || this.#recovery || this.#cliRestarting || this.#authenticating || !this.#cli || this.#cli.needsRestart)throw actionRequired('PROVIDER_UNAVAILABLE');
    if (!this.#account || !this.#cli?.authenticated) throw actionRequired('AUTH_REQUIRED');
    this.#preparing = true;
    let idle, transaction;
    const waitId = task.waitId || randomUUID();
    try {
      if (this.#retiredWaits.has(waitId)) throw rpcError('STALE_FENCE');
      if (this.#waits.has(waitId) && !equal(this.#waits.get(waitId), {taskId:task.taskId, spaceId:task.spaceId})) throw rpcError('STALE_FENCE');
      this.#waits.set(waitId, {taskId:task.taskId, spaceId:task.spaceId});
      if (!this.#turns.size && !this.#idle) {
        idle = this.#acquireIdle(); transaction = this.#cli.beginProviderTransaction({...idle, timeoutMs:90000});
      }
      const base = transaction?.fence || this.#cli.fence;
      const fence = {...base, admission:{selectionRevision:this.#selectionRevision}};
      // The transaction's binding is checked separately; admission belongs only
      // to the prepare envelope, never active-turn refresh.
      const result = await this.#call('prepareTurn', {...task, waitId, mode, interactiveClientAvailable:false, ...this.#apart()}, {fence, idle, transaction, selection:true,timeoutMs});
      if (!this.#waits.has(waitId)) return {kind:'cancelled', waitId};
      if (result.kind === 'ready') {
        if (result.accountRevision !== this.#account?.binding.accountRevision || result.authGrantId !== this.#account?.leaseId ||
            typeof result.limitsSnapshotId !== 'string' || !result.limitsSnapshotId || !Number.isFinite(result.validUntil) || result.validUntil <= Date.now()) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
        this.#limitBinding=null;
        if (mode === 'probe') {
          if (!revision(result.checkRevision)) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
          return {kind:'ready', limitsSnapshotId:result.limitsSnapshotId, checkRevision:result.checkRevision};
        }
        const grant = this.#grant('turn', this.#cli.binding, {taskId:task.taskId, spaceId:task.spaceId,
          runId:task.runId || randomUUID(), attemptId:task.attemptId, validUntil:result.validUntil, state:'reserved'});
        this.#turns.set(grant.leaseId, grant); this.#retiredWaits.set(waitId, this.#waits.get(waitId)); this.#waits.delete(waitId);
        return {...result, grant:structuredClone(grant)};
      }
      if (result.kind === 'waitUntil') {
        if (!validWait(result, waitId)) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
        return result;
      }
      if (validUnavailable(result)) {
        if (!quotaCodes.has(result.code)) this.#cli.invalidateProvider();
        return {...result, waitId};
      }
      // No interactive decision is legal in stage-1 MCP, even with an open UI.
      throw actionRequired('PROVIDER_PROTOCOL_INVALID');
    } catch (error) { this.#cli?.invalidateProvider(); throw error; }
    finally {
      transaction?.close();
      if (idle && this.#idle === idle) { this.#revoke(idle); this.#idle = null; }
      this.#restoreAccount(); this.#preparing = false;
    }
  }
  noteUsageLimit({turnLeaseId,turnId,limitReached=true}) {
    const grant=this.#turns.get(turnLeaseId);
    if(!grant || (grant.turnId || grant.observedTurnId)!==turnId)throw rpcError('STALE_FENCE');
    grant.limitReached=limitReached;
    if(limitReached)this.#limitBinding=identity(grant.binding);
  }
  async dispatchTurn(grant, params, onAckEvidence) {
    const owned = this.#turns.get(grant?.leaseId);
    try {
    this.#checkConfig();
    if (!owned || !equal(owned, grant) || owned.state !== 'reserved' || owned.validUntil <= Date.now() ||
        !equal(identity(owned.binding), identity(this.#cli?.binding)) || !this.#cli.authenticated || this.#lost) throw rpcError('STALE_FENCE');
    } catch(error) {
      if(owned && owned.state==='reserved' && equal(owned,grant)){this.#turns.delete(owned.leaseId);this.#revoke(owned);}
      throw Object.assign(error,{notSent:true,deliveryUncertain:false});
    }
    owned.state = 'dispatching'; owned.threadId = params.threadId;
    try {
      let pending;
      try {
        this.#dispatchAuthorization = {grant:owned, method:'turn/start', params};
        pending = this.#cli.request('turn/start', params, undefined, onAckEvidence?result=>{
          if(!this.#lost && typeof result?.turn?.id==='string' && result.turn.id)onAckEvidence();
        }:undefined);
      } finally { this.#dispatchAuthorization = null; }
      const result = await pending;
      if (!result?.turn?.id || typeof result.turn.id !== 'string') throw actionRequired('PROVIDER_PROTOCOL_INVALID');
      if (this.#turns.get(owned.leaseId) !== owned) return result; // Typed terminal arrived before ACK.
      if (this.#lost) { owned.turnId = result.turn.id; onAckEvidence?.(); throw Object.assign(actionRequired('PROVIDER_UNAVAILABLE'), {deliveryUncertain:true}); }
      owned.state = 'active'; owned.turnId = result.turn.id;
      this.#event('turnStarted', {taskId:owned.taskId, spaceId:owned.spaceId, runId:owned.runId,
        turnId:owned.turnId, turnLeaseId:owned.leaseId});
      return result;
    } catch (error) {
      if (error.deliveryUncertain === false) { this.#turns.delete(owned.leaseId); this.#revoke(owned); }
      else owned.state = 'uncertain';
      throw error;
    }
  }
  terminal({turnLeaseId, taskId, runId, turnId, trigger = 'terminal', limitReached = false, authorizationLost = false, reconciled = false}) {
    const grant = this.#turns.get(turnLeaseId);
    const observedTerminal=grant && (grant.observedCompleted===turnId || reconciled && equal(identity(grant.binding),identity(this.#cli?.binding)));
    const matchesTurn = grant && (trigger==='confirmedCliExit' ? this.#exited.has(grant.binding.appServerGeneration) && turnId===(grant.turnId || grant.observedTurnId || null) : grant.turnId === turnId || !grant.turnId && grant.observedTurnId === turnId && observedTerminal);
    if (!grant || grant.taskId !== taskId || grant.runId !== runId || !matchesTurn || !['terminal', 'confirmedCliExit'].includes(trigger)) throw rpcError('STALE_FENCE');
    this.#event('turnTerminal', {taskId, spaceId:grant.spaceId, runId, turnId, turnLeaseId, trigger, ...(limitReached || grant.limitReached ? {limitReached:true} : {}),
      ...(authorizationLost ? {authorizationLost:true} : {})}, {...this.authority,binding:grant.binding});
    this.#turns.delete(turnLeaseId); this.#revoke(grant);
    // The rejected sign-in must not admit another turn; the next one authenticates again.
    if (authorizationLost && this.#account && equal(identity(this.#account.binding), identity(grant.binding))) {
      const account = this.#account; this.#account = null;
      this.#cli?.invalidateProvider(); this.#revoke(account);
    } this.emit('idle');
  }
  releaseReserved(grant) {
    const owned = this.#turns.get(grant?.leaseId);
    if (!owned || owned.state !== 'reserved' || !equal(owned, grant)) throw rpcError('STALE_FENCE');
    this.#turns.delete(owned.leaseId); this.#revoke(owned); this.emit('idle');
  }
  async cancelWait({waitId, taskId, spaceId}) {
    const retired = this.#retiredWaits.get(waitId);
    if (retired) {
      if (!equal(retired, {taskId, spaceId})) throw rpcError('STALE_FENCE');
      return {kind:'cancelled', waitId};
    }
    const wait = this.#waits.get(waitId);
    if (wait && !equal(wait, {taskId, spaceId})) throw rpcError('STALE_FENCE');
    this.#retiredWaits.set(waitId, {taskId, spaceId}); this.#waits.delete(waitId);
    const result = await this.#call('cancelWait', {waitId});
    if (result.kind !== 'cancelled' || result.waitId !== waitId) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
    return result;
  }
  async handleRequest(request) {
    if (request?.method !== 'account/chatgptAuthTokens/refresh' || this.#lost || !this.#cli) throw rpcError('METHOD_NOT_SUPPORTED');
    const cli = this.#cli, fence = cli.fence;
    if (!cli.claimProviderRequest(request)) return false;
    // This does not acquire the prepare mutex or idle grant. A busy prepare can
    // require refresh itself; serializing them would deadlock authorization.
    let result;
    try { result = await this.#call('handleRequest', {request}, {fence}); }
    catch (error) {
      result = unavailable(UNAVAILABLE_CODES.includes(error?.code) ? error.code : 'PROVIDER_PROCESS_UNCERTAIN');
    }
    const refusal = result.kind === 'unavailable' && validUnavailable(result) ? result.code
      : result.kind === 'cliResponse' && result.requestId === request.id && isObject(result.response) &&
        ['AUTH_REQUIRED', 'AUTH_REVOKED'].includes(result.response.code) && typeof result.response.messageKey === 'string' &&
        Object.keys(result.response).every(key => ['code', 'messageKey'].includes(key)) ? result.response.code : null;
    if (refusal) {
      if (!equal(cli.fence, fence)) throw rpcError('STALE_FENCE');
      return this.#refuseRefresh(cli, request, refusal, fence);
    }
    if (result.kind !== 'cliResponse' || result.requestId !== request.id || !isObject(result.response) ||
        !['accessToken', 'chatgptAccountId'].every(key => typeof result.response[key] === 'string' && !!result.response[key]) ||
        (result.response.chatgptPlanType !== undefined && typeof result.response.chatgptPlanType !== 'string') ||
        Object.keys(result.response).some(key => !['accessToken', 'chatgptAccountId', 'chatgptPlanType'].includes(key)) || !equal(cli.fence, fence)) throw rpcError('STALE_FENCE');
    return cli.respondProvider(request.id, result.response, fence);
  }
  #refuseRefresh(cli, request, code, fence) {
    if (this.#cli !== cli || !cli.ownsProviderRequest(request, fence)) return false;
    try { return cli.refuseProvider(request.id, code, fence); }
    finally {
      const account = this.#account; this.#account = null;
      try {this.#revoke(account);}
      finally {this.emit('actionRequired', {code, turns:[...this.#turns.values()].map(grant => ({taskId:grant.taskId, turnLeaseId:grant.leaseId}))});}
    }
  }
  async configureByClient(params) {
    if (this.#turns.size || this.#idle || this.#preparing || this.#configurationPending || params.expectedSelectionRevision !== this.#selectionRevision) throw rpcError('STALE_FENCE');
    const idle = this.#acquireIdle();
    let transaction;
    try {
      transaction = this.#cli.beginProviderTransaction({...idle, timeoutMs:15000});
      const result = await this.#call('configureByClient', params, {idle, transaction, fence:transaction.fence});
      if (!['configured', 'pending', 'unavailable'].includes(result.kind)) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
      if (result.kind === 'configured') { this.#selectionRevision++; return {...result, selectionRevision:this.#selectionRevision}; }
      return result;
    } finally {
      transaction?.close(); if (this.#idle === idle) { this.#revoke(idle); this.#idle = null; this.#restoreAccount(); }
    }
  }
  async status(params = {}) {
    const result = await this.#call('status', params);
    if (result.kind !== undefined) {
      if (!knownOutcome(result) || !['pending', 'succeeded', 'failed', 'uncertain'].includes(result.kind) ||
          typeof result.operationId !== 'string' || !result.operationId ||
          (result.code !== undefined && !UNAVAILABLE_CODES.includes(result.code))) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
      if (this.#configurationPending?.operationId === result.operationId && params.operationId === result.operationId &&
          ['succeeded', 'failed'].includes(result.kind)) {
        this.#configurationPending = null;
        if (result.kind === 'succeeded') this.#selectionRevision++;
      }
      return {kind:result.kind, operationId:result.operationId, ...(result.code ? {code:result.code} : {})};
    }
    if (typeof result.authenticated !== 'boolean' || !revision(result.activeTurns) || typeof result.preparing !== 'boolean' ||
        Object.keys(result).some(key => !['authenticated', 'activeTurns', 'preparing', 'counts'].includes(key)) ||
        (result.counts !== undefined && (!isObject(result.counts) || Object.entries(result.counts).some(([key, count]) =>
          ![...Object.keys(DEADLINES), 'turnStarted', 'turnTerminal'].includes(key) || !revision(count))))) throw actionRequired('PROVIDER_PROTOCOL_INVALID');
    return {authenticated:result.authenticated, activeTurns:result.activeTurns, preparing:result.preparing,
      ...(result.counts ? {counts:{...result.counts}} : {})};
  }
  async #stopChild() {
    this.#child?.kill();
    if (!this.#childExit) return;
    let timer;
    try {
      await Promise.race([this.#childExit,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(actionRequired('PROVIDER_PROCESS_UNCERTAIN')),5000);
      })]);
    } finally {clearTimeout(timer);}
  }
  async dispose(trigger = 'serviceShutdown', {force=false, confirmProviderExit=false} = {}) {
    if (this.#disposed) return;
    if (!force && (this.#turns.size || this.#preparing || this.#idle)) throw actionRequired('BUSY_ACTIVE');
    this.#disposing=true;clearTimeout(this.#retryTimer);this.#retryTimer=null;
    try {
      try {if(!force && !this.#lost)await this.#call('dispose',{trigger,mode:'drain'});}catch{}
      try {await this.#cli?.stop();}
      finally {if (confirmProviderExit) await this.#stopChild();}
    }catch(error){
      if(!force){
        // The child may already have accepted dispose; restart a fresh generation
        // instead of resuming against that partially disposed peer.
        this.#disposing=false;this.#lose();this.#scheduleRecovery();throw error;
      }
      if(confirmProviderExit)this.#logFailure();
    }
    this.#disposed=true;this.#disposing=false;clearTimeout(this.#retryTimer);
    this.#cli?.dispose();this.#peer?.close();this.#child?.kill();
  }
}
module.exports = {ServiceProvider};
