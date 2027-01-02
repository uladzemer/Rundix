// Session state and operations shared by the editor adapter and future Node hosts.
// Host callbacks return plain data; UI handles stay in the adapter. The mutable
// state surface is transitional while the remaining editor commands are extracted.
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { AppServer } = require('./transport.cjs');
const { requestRead } = require('./read-retry.cjs');
const { PendingLogin } = require('./pending-login.cjs');
const { SessionStore } = require('./store.cjs');
const { SessionLibrary } = require('./library.cjs');
const { Connections } = require('./connections.cjs');
const { identity } = require('./account.cjs');
const { readCatalog } = require('./model-catalog.cjs');
const locale = require('../ui/i18n.js');
const preflight = require('./task-preflight.cjs');

function createSessionCore(host, scope) {
  const clock = host.clock || { now: () => Date.now(), setTimeout, clearTimeout };
  const state = {
    loginId: undefined, server: undefined, connecting: undefined,
    catalog: [], account: undefined,
    limits: { buckets: [], loading: false, updatedAt: null, error: false },
    limitsEpoch: 0, limitsRequest: null, defaultModel: undefined, defaultEffort: undefined,
    authBusy: false, authOwner: null, activeConnection: null, connectionStarting: false,
    connectionRecoveryPending: null,
    accountStatusRequest: null, cliPrepared: null, disposed: false,
    catalogRequest: null, catalogUpdatedAt: 0, accountReadRevision: 0, accountRequestEpoch: 0,
  };
  const sessions = scope?.sessions || new Map(), pendingRequests = new Map(), threadReleases = scope?.threadReleases || new Map(), turnLeases = new Map();
  const store = scope?.store || new SessionStore(path.join(host.paths.storage, 'sessions-v1'));
  const library = scope?.library || new SessionLibrary(host.workspaceState, store);
  const connections = scope?.connections || new Connections({ store, activateOwner: host.activateConnectionOwner });
  const chats = scope?.chats || require('./chat-connections.cjs').createChatConnections({
    sessions, store, library, connections, create: options => createSessionCore(host, options),
    root: () => api,
  });
  const owned = chats.view(scope);
  const providerClients = new WeakMap();
  const retiringServers = new Set();
  const broadcast = () => host.events.changed();
  const publish = s => host.events.sessionChanged(s);
  const cwd = () => host.defaultDirectory();
  // The dependency bridge is internal: modules see live state without receiving
  // the host's editor API, context, resource identifiers or presentation handles.
  const deps = {
    AppServer: host.createTransport || AppServer, PendingLogin, serviceMode:host.serviceMode===true,
    sessions:owned, allSessions:sessions, pendingRequests, threadReleases, turnLeases, store, library, connections,
    storagePath: host.paths.storage, workspaceState: host.workspaceState,
    settings: host.settings, trusted: host.trusted, editorSelection: host.editorSelection,
    hasChat: host.hasChat, isActive: host.isActive, target: () => {
      const s=host.activeSession();
      return s && owned.get(s.key)===s ? s : undefined;
    },
    select: host.openChat, loadSelected: host.loadSelected,
    broadcast, publish, cwd, locale, preflight, fs, path, randomUUID,
    output: { appendLine: message => host.logger(message) },
    treeEvents: { fire: () => host.events.treeChanged() },
    notify: message => host.events.notify(message),
    offerComputerUse: host.events.offerComputerUse,
    browserPreview: host.browserPreview ?? null,
    completionNotifications: { dispatch: completion => host.events.completed(completion) },
    projectFiles: { clear: () => host.clearProjectFiles() },
    resolveCli: host.resolveCli, checkCliUpdates: host.checkCliUpdates,
    cliUpdates: { accept: (_channel, prepared) => host.acceptCli(prepared) },
    get cliCheckRequest() { return host.cliCheckPending(); },
    get mcpTasks() { return host.taskSessions(); },
    applyPendingMode: host.applyPendingMode, taskDirectory: require('./task-directory.cjs'),
    Date: { now: () => clock.now() }, setTimeout: (...args) => clock.setTimeout(...args),
    clearTimeout: (...args) => clock.clearTimeout(...args),
    providerClient, refreshAccount, refreshLimits, refreshCatalog, resetConnection, stopAccountServer, updateDraftModel, preparationConfig,
    retireAccountServer: client => retiringServers.add(client),
    async waitForAccountServerExit() {
      for (const client of retiringServers) {
        await client.waitForExit?.();
        retiringServers.delete(client);
      }
    },
    onDeferredProviderRefresh:()=>host.onDeferredProviderRefresh?.(),
    deferProviderNotifications:host.deferProviderNotifications===true,
    asyncQuestions: require('./async-questions.cjs'), questionRecords: require('./question-records.cjs'),
    forms: require('../ui/forms.js'), modes: require('../ui/modes.js'), speed: require('../ui/speed.js'),
    buildInput: require('./input.cjs').buildInput,
    captureCompletion: require('./completion-notifications.cjs').capture,
    notification:(session,message)=>require('./session.cjs').notification(session,message,{serviceMode:host.serviceMode===true}), readItem: require('./session.cjs').readItem,
    acquireQueuedSession: require('./queued-session-transfer.cjs').acquireQueuedSession,
    assertQueueCurrent: require('./queued-edits.cjs').assertQueueCurrent,
  };
  for (const key of Object.keys(state)) Object.defineProperty(deps, key, {
    get: () => state[key], set: value => { state[key] = value; }, enumerable: true,
  });
  const operations = {};
  const modules = ['server-connection', 'connection-recovery', 'session-persistence', 'session-resume', 'send-queue', 'question-policy', 'question-answer', 'session-actions', 'mcp-access'];
  for (const name of modules) for (const [key, operation] of Object.entries(require('./' + name + '.cjs')))
    operations[key] = deps[key] = (...args) => operation(deps, ...args);
  const sendHere = operations.send;
  deps.send = operations.send = (s,...args) => chats.send(s,...args);
  const browserSignInMessage = (...args) => require('./account-lifecycle.cjs').browserSignInMessage(deps, ...args);
  const pendingLogin = require('./account-lifecycle.cjs').createPendingLogin(deps);
  Object.assign(deps, { pendingLogin, browserSignInMessage });
  const { connect, save } = operations;
  deps.capacityRecovery=require('./model-capacity.cjs').createCapacityRecovery(deps);
  deps.limitRecovery=require('./limit-recovery.cjs').createLimitRecovery(deps);
  deps.turnDiagnostics=require('./turn-diagnostics.cjs').createTurnDiagnostics({now:()=>clock.now(),...host.turnAliases,
    write:value=>host.turnDiagnostic?host.turnDiagnostic(value):host.logger('[turn diagnostic] '+JSON.stringify(value))});
  let nextDraft = 1;
  function createSession({ key = randomUUID(), saved = store.session(key) || host.workspaceState.get('session:' + key) || {}, inherited = {} } = {}) {
    // Project defaults win, then the chat this one was opened from, then the user's settings.
    const mode = library.defaults.mode || (inherited.prefs ? undefined : host.newChatDefaults?.().mode);
    const defaultMode = !Object.keys(saved).length && deps.modes.modes.find(item => item.id === mode);
    const defaultPrefs = defaultMode ? {mode: defaultMode.id, access: defaultMode.access, plan: !!defaultMode.plan} : {};
    const s = sessions.get(key) || {
      key, id: null, name: locale.t('Новая сессия {0}', nextDraft++),
      items: [], attachments: [], followUps: [], busy: false, cwd: cwd(),
      model: library.defaults.model, effort: library.defaults.effort,
      ...inherited, ...saved,
      prefs: { focus: false, showThinking: true, ide: false, plan: false, access: 'workspace', ...inherited.prefs, ...defaultPrefs, ...saved.prefs },
    };
    s.persistedRecord = saved;
    updateDraftModel(s);
    sessions.set(key, s);
    return s;
  }
  function providerClient(client, connection) {
    if (!providerClients.has(client)) {
      const assertOwner = () => {
        connections.assertCurrent(connection);
        if (state.server !== client) throw Error('The connection client has closed.');
      };
      providerClients.set(client, {
        async request(...args) { assertOwner(); const result = await client.request(...args); assertOwner(); return result; },
        respond(...args) {
          assertOwner();
          // A refused renewal can end the running turns with an untyped error.
          deps.limitRecovery?.renewalAnswered(client, args[0], !!args[2]);
          return client.respond(...args);
        },
      });
    }
    return providerClients.get(client);
  }
  let newestRead = null;
  function refreshAccount() { return newestRead = readAccount(); }
  async function readAccount() {
    const client = state.server, requestEpoch = ++state.accountRequestEpoch;
    const previous = identity(state.account);
    const connection = state.activeConnection, refusedBefore = deps.limitRecovery.refusal(client);
    let result;
    try {
      result = await requestRead((...args) => client.request(...args), "account/read", { refreshToken: false },
        {current:() => client === state.server && requestEpoch === state.accountRequestEpoch});
    } catch (error) {
      // A newer read of the same connection owns the answer now.
      if (client === state.server && requestEpoch !== state.accountRequestEpoch) {
        // Only this caller's own error knows that its task may safely be queued again.
        return newestRead.catch(newer => { throw error?.retryable ? error : newer; });
      }
      // The account itself was rejected and its renewal refused: before anything is
      // sent, a provider that can choose another account is asked to do so.
      const refusal = deps.limitRecovery.refusal(client);
      if (!deps.serviceMode && client === state.server && refusal && refusal !== refusedBefore && Number.isFinite(error?.rpcCode)) {
        try { if (connection?.provider?.recoversAuthorization?.() === true) error.accountUnavailable = true; } catch {}
      }
      throw error;
    }
    if (client !== state.server || requestEpoch !== state.accountRequestEpoch) return false;
    state.account = result.account
      ? {
          type: result.account.type,
          email: result.account.email,
          planType: result.account.planType,
        }
      : null;
    const changed = previous !== identity(state.account);
    if (changed) {
      state.catalog=[];state.catalogUpdatedAt=0;
      state.limitsEpoch++;
      state.limitsRequest = null;
      state.limits = { buckets: [], loading: false, updatedAt: null, error: false };
      for (const s of owned.values()) if (!s.busy) s.loaded = false;
      void refreshLimits();
    }
    broadcast();
    state.accountReadRevision++;
    return changed;
  }
  // exclusive: the operation changes state shared by every window (the selected
  // connection, imported history), so tasks in other windows must be idle too.
  async function withLocalSignIn(operation, {exclusive = false} = {}) {
    if (pendingLogin.current) throw Error(browserSignInMessage());
    if (state.authBusy || state.connectionStarting || state.accountStatusRequest || [...(scope ? owned : sessions).values()].some(session => session.busy || session.compacting || session.sendingTask))
      throw Error(locale.t('Дождитесь завершения задач перед сменой аккаунта.'));
    const release = store.acquire('account-credentials');
    try {
      if (exclusive || !connections.windowScoped()) store.assertNoActiveTurns();
      state.authOwner = release; state.authBusy = true; broadcast();
      return await operation(release);
    } finally {
      if (pendingLogin.current?.release !== release) {
        if (state.authOwner === release) { state.authOwner = null; state.authBusy = false; }
        release();
      }
      broadcast();
    }
  }
  // For work that needs a connection before send() and its own recovery run.
  async function recoverAccount(requiredConnection) {
    let started = false;
    try {
      await withLocalSignIn(() => { started = true; return deps.recoverConnection(requiredConnection, { authorizationFailed: true }); });
    } catch (error) {
      // Another chat or window is still busy; nothing was tried yet.
      if (!started && !error?.syscall) error.retryable = true;
      throw error;
    }
  }
  function refreshAccountStatus() {
    if (state.authBusy) return Promise.reject(Error('Wait for the connection change to finish.'));
    if (state.accountStatusRequest) return state.accountStatusRequest;
    const read = async () => {
      await connect();
      await refreshAccount();
      await Promise.all([refreshLimits(), refreshCatalog()]);
    };
    const idle = !state.connectionStarting && ![...owned.values()].some(session => session.busy || session.compacting || session.sendingTask);
    const recover = connections.selection().id !== 'local' && idle;
    state.accountStatusRequest = (recover ? withLocalSignIn(async () => {
      await deps.recoverConnection();
      await read();
    }) : read()).finally(() => { state.accountStatusRequest = null; broadcast(); });
    return state.accountStatusRequest;
  }
  function stopAccountServer() {
    deps.turnDiagnostics.disconnect(state.server);
    deps.capacityRecovery.clear();
    pendingLogin.finish();
    if(state.server)retiringServers.add(state.server);
    state.server?.removeAllListeners(); state.server?.dispose(); state.server = null; state.connecting = null; state.connectionStarting = false;
  }
  async function resetConnection() {
    for (const session of owned.values()) { await save(session); session.loaded = false; }
    stopAccountServer(); state.activeConnection = null;
    state.account = null; state.catalog = []; state.catalogUpdatedAt = 0;
    state.accountRequestEpoch++; state.limitsEpoch++; state.limitsRequest = null;
    state.limits = {buckets:[],loading:false,updatedAt:null,error:false};
    broadcast();
    const client = await connect();
    await refreshLimits();
    return client;
  }
  async function refreshLimits() {
    if (state.limitsRequest) return state.limitsRequest;
    if (!state.account || !["chatgpt", "chatgptAuthTokens"].includes(state.account.type)) {
      state.limits = { buckets: [], loading: false, updatedAt: null, error: false };
      broadcast();
      return;
    }
    const epoch = state.limitsEpoch,
      client = state.server;
    state.limits = { ...state.limits, loading: true };
    broadcast();
    state.limitsRequest = (async () => {
      try {
        const result = await requestRead((...args) => client.request(...args), "account/rateLimits/read", {},
          {current:() => epoch === state.limitsEpoch && client === state.server});
        if (epoch === state.limitsEpoch && client === state.server)
          state.limits = {
            buckets: require("../ui/limits.js").normalize(result),
            loading: false,
            updatedAt: clock.now(),
            error: false,
          };
      } catch {
        if (epoch === state.limitsEpoch && client === state.server)
          state.limits = { ...state.limits, loading: false, error: true };
      } finally {
        if (epoch === state.limitsEpoch && client === state.server) {
          state.limitsRequest = null;
          broadcast();
        }
      }
    })();
    return state.limitsRequest;
  }
  function updateDraftModel(s) {
    if(s.id || !state.catalog.length)return;
    const preferred=(!s.mcpTask && host.newChatDefaults?.()) || {};
    if(!state.catalog.some(m=>m.model===s.model))
      s.model=[library.defaults.model,preferred.model,state.defaultModel,state.catalog[0]?.model].find(id=>state.catalog.some(m=>m.model===id));
    const model=state.catalog.find(m=>m.model===s.model);
    if(model && !model.supportedReasoningEfforts?.some(e=>e.reasoningEffort===s.effort))
      s.effort=[library.defaults.effort,preferred.effort,state.defaultEffort,model.defaultReasoningEffort].find(e=>model.supportedReasoningEfforts?.some(v=>v.reasoningEffort===e));
  }
  async function refreshCatalog() {
    const client=state.server, accountId=identity(state.account), epoch=state.limitsEpoch;
    if(state.catalogRequest?.client===client && state.catalogRequest.epoch===epoch)return state.catalogRequest.promise;
    const request=(async()=>{
      const [available,config]=await Promise.all([
        readCatalog(client).catch(error=>{if(state.account)throw error;return [];}),
        client.request('config/read',{includeLayers:false}),
      ]);
      if(client!==state.server||identity(state.account)!==accountId||state.limitsEpoch!==epoch)return;
      state.catalog=available;state.catalogUpdatedAt=clock.now();
      state.defaultModel=config.config?.model || state.catalog.find(m=>m.isDefault)?.model;
      state.defaultEffort=config.config?.model_reasoning_effort;
      for(const s of owned.values()){
        updateDraftModel(s);
        publish(s);
      }
    })();
    state.catalogRequest={client,epoch,promise:request};
    try{return await request;}finally{if(state.catalogRequest?.promise===request)state.catalogRequest=null;}
  }
  async function preparationConfig(s){
    const client=state.server;
    const result=await client.request('config/read',{includeLayers:false,cwd:s.cwd||cwd()});
    if(client!==state.server)throw Error(locale.t('Соединение изменилось. Повторите подготовку задачи.'));
    return preflight.restrictedConfig(result.config);
  }
  const api = {
    chats, sendHere, state, sessions, pendingRequests, threadReleases, turnLeases, store, library, connections, pendingLogin,
    ...operations, capacityRecovery:deps.capacityRecovery, createSession, browserSignInMessage, providerClient, refreshAccount, recoverAccount, withLocalSignIn,
    refreshAccountStatus, stopAccountServer, resetConnection, refreshLimits, updateDraftModel, refreshCatalog, preparationConfig,
  };
  return api;
}
module.exports = { createSessionCore };
