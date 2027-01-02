// All records, paths and protocol replies are synthetic. No editor module may load.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { spawn } = require('node:child_process');
const originalLoad = Module._load;
Module._load = function(name, ...args) {
  assert.notEqual(name, 'vscode', 'Session core must load without VS Code');
  return originalLoad.call(this, name, ...args);
};
const { createSessionCore } = require('../runtime/session-core.cjs');
const { AppServer } = require('../runtime/transport.cjs');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rundix-core-synthetic-'));
  const values = new Map(), visible = new Set(), events = [];
  const noop = () => {};
  let core, accountFailures = 0, refuse = false;
  class SyntheticTransport extends AppServer {
    constructor(options) {
      super({ ...options, spawnProcess: (_executable, _args, options) =>
        spawn(process.execPath, [path.join(__dirname, 'fake-server.cjs')], options) });
    }
    request(method, ...args) {
      if (accountFailures > 0 && method === 'account/read') {
        accountFailures--;
        if (refuse) {
          this.emit('request', { id: 'synthetic-refresh', method: refuse });
          return new Promise(resolve => setImmediate(resolve)).then(() => {
            throw Object.assign(Error('Synthetic unauthorized (401)'), { rpcCode: -32603 });
          });
        }
        return Promise.reject(Object.assign(Error('Synthetic: account changed'), { rpcCode: -32603 }));
      }
      if (method === 'account/read') return Promise.resolve({ account: null });
      if (method === 'model/list') return Promise.resolve({ data: [], nextCursor: null });
      if (method === 'config/read') return Promise.resolve({ config: {} });
      return super.request(method, ...args);
    }
  }
  const host = {
    paths: { storage: root },
    workspaceState: { get: (key, fallback) => values.get(key) ?? fallback,
      update: async (key, value) => { values.set(key, value); } },
    settings: (key, fallback, scope) => {
      assert.equal(scope, 'user');return { features: { synthetic: true } };
    },
    trusted: () => true, logger: noop,
    clock: { now: () => 1234567890, setTimeout, clearTimeout },
    events: { changed: () => events.push('changed'), sessionChanged: s => events.push(s.key),
      treeChanged: noop, notify: noop, completed: noop },
    hasChat: s => visible.has(s.key), isActive: () => true, activeSession: () => core.sessions.values().next().value,
    openChat: noop, loadSelected: noop, defaultDirectory: () => root, editorSelection: () => null,
    activateConnectionOwner: noop, resolveCli: async () => path.join(root, 'synthetic-cli.exe'),
    checkCliUpdates: noop, cliCheckPending: () => true, acceptCli: noop,
    clearProjectFiles: noop, applyPendingMode: async () => {}, taskSessions: () => null,
    createTransport: SyntheticTransport,
  };
  try {
    core = createSessionCore(host);
    const s = core.createSession({ key: 'synthetic-session' });
    assert.equal(s.id, null);assert.equal(s.busy, false);
    assert.equal(Object.hasOwn(s, 'panel'), false);assert.equal(Object.hasOwn(s, 'host'), false);
    s.draft = 'Synthetic draft';await core.save(s);
    assert.equal(core.store.session(s.key).draft, s.draft);
    assert.equal(values.get('session:' + s.key).draft, s.draft);
    const other = createSessionCore(host);
    const loaded = other.createSession({ key: s.key });
    assert.equal(loaded.draft, s.draft);assert.notEqual(other.sessions, core.sessions);
    {
      const levels = ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort }));
      let chosen = { model: 'synthetic-b', effort: 'medium', mode: 'full' };
      const fresh = createSessionCore({ ...host, newChatDefaults: () => chosen });
      fresh.state.catalog = ['a', 'b', 'c'].map(id => ({ model: 'synthetic-' + id, supportedReasoningEfforts: levels, defaultReasoningEffort: 'low' }));
      fresh.state.defaultModel = 'synthetic-c';fresh.state.defaultEffort = 'high';
      const pick = s => [s.model, s.effort, s.prefs.mode, s.prefs.access];
      assert.deepEqual(pick(fresh.createSession({ saved: {} })), ['synthetic-b', 'medium', 'full', 'full']);
      const inherited = { model: 'synthetic-a', effort: 'low', prefs: { mode: 'manual', access: 'read' } };
      assert.deepEqual(pick(fresh.createSession({ saved: {}, inherited })), ['synthetic-a', 'low', 'manual', 'read']);
      // Saved chats and MCP tasks never gain access from this setting.
      assert.equal(fresh.createSession({ saved: { id: 'synthetic-thread' } }).prefs.access, 'workspace');
      assert.deepEqual(pick(fresh.createSession({ saved: { mcpTask: true } })), ['synthetic-c', 'high', undefined, 'workspace']);
      chosen = { model: 'unavailable', effort: 'auto', mode: 'unknown' };
      assert.deepEqual(pick(fresh.createSession({ saved: {} })), ['synthetic-c', 'high', undefined, 'workspace']);
      await fresh.library.setDefaults({ model: 'synthetic-a', effort: 'low', mode: 'workspace' });
      chosen = { model: 'synthetic-b', effort: 'medium', mode: 'full' };
      assert.deepEqual(pick(fresh.createSession({ saved: {} })), ['synthetic-a', 'low', 'workspace', 'workspace']);
      await fresh.library.setDefaults({ model: undefined, effort: undefined, mode: undefined });
      const shipped = require('../package.json').contributes.configuration.properties;
      assert.deepEqual(['Model', 'Effort', 'AccessMode'].map(key => shipped['rundix.newChat' + key].default), ['gpt-6.3-astra', 'medium', 'workspace']);
      assert.equal(shipped['rundix.newChatAccessMode'].scope, 'application');
    }
    accountFailures = 1; // Codex may refuse the first read while its sign-in settles.
    const connection = core.connect();
    assert.equal(await core.connect(), await connection, 'Concurrent connects share the transport');
    const client = core.state.server;
    assert.equal(client.cwd, root);
    assert.equal((await client.request('test/cwd')).cwd, root);
    assert.deepEqual(await client.request('test/ping'), { ok: true });
    assert.equal(core.state.accountReadRevision, 1);
    assert.equal(core.state.catalogUpdatedAt, 1234567890);
    accountFailures = 1;
    const overtaken = core.refreshAccount(), newer = core.refreshAccount();
    await newer;assert.equal(await overtaken, false, 'A newer read replaces a failed one without an error');
    assert.equal(core.state.server, client);assert.equal(core.state.accountReadRevision, 2);
    // A refused renewal behind a failed read asks a capable provider for another account.
    const selected = core.state.activeConnection, renewal = 'account/chatgptAuthTokens/refresh';refuse = renewal;
    const provider = recovers => ({ recoversAuthorization: () => recovers, requestMethods: [renewal, 'synthetic/other'],
      handleRequest: async (scoped, request) => scoped.respond(request.id, null, { code: -32001, message: 'Synthetic refusal' }) });
    for (const recovers of [true, false]) {
      core.state.activeConnection = { ...selected, provider: provider(recovers) };
      core.connections.assertCurrent = () => {};accountFailures = 1;
      await assert.rejects(core.refreshAccount(), error => (error.accountUnavailable === true) === recovers);
    }
    // A refused read overtaken by another one reports the outcome of the newer read.
    core.state.activeConnection = { ...selected, provider: provider(true) };accountFailures = 2;
    const lost = await Promise.allSettled([core.refreshAccount(), core.refreshAccount()]);
    assert.deepEqual(lost.map(item => item.reason?.accountUnavailable), [true, true]);
    const { request } = client, queued = Object.assign(Error('Synthetic queued task'), { retryable: true });let reads = 0;
    client.request = () => Promise.reject(reads++ ? Error('Synthetic background read') : queued);
    const overlapped = await Promise.allSettled([core.refreshAccount(), core.refreshAccount()]);
    assert.equal(overlapped[0].reason, queued, 'A task keeps its own permission to be queued again');
    client.request = request;
    // Another refused provider request, or a refusal before this read, does not blame the account.
    refuse = 'synthetic/other';accountFailures = 1;
    await assert.rejects(core.refreshAccount(), error => error.accountUnavailable === undefined);
    refuse = false;
    delete core.connections.assertCurrent;core.state.activeConnection = selected;
    s.busy = true;
    await assert.rejects(core.recoverAccount({}), error => error.retryable === true, 'A busy chat only postpones the recovery');
    s.busy = false;
    const { acquire } = core.store;
    core.store.acquire = () => { throw Object.assign(Error('Synthetic disk failure'), { syscall: 'open' }); };
    await assert.rejects(core.recoverAccount({}), error => error.retryable === undefined);core.store.acquire = acquire;
    const { resolve } = core.connections, hints = [];
    core.connections.resolve = async () => ({ ...selected, provider: { recoverConnection: async hint => { hints.push(hint.authorizationFailed); throw Error('Synthetic empty pool'); } } });
    await assert.rejects(core.recoverAccount(), error => error.retryable === undefined && /empty pool/.test(error.message));
    assert.deepEqual(hints, [true]);core.connections.resolve = resolve;
    assert.equal(core.state.authBusy, false, 'The credential lease is released');
    assert.equal(core.mcpThreadConfig(s), null);
    s.mcpTask = true;assert.deepEqual(core.mcpThreadConfig(s), { features: { synthetic: true } });
    // Both hidden lifecycle branches still use the host's explicit visibility predicate.
    s.id = 'thread-a';s.busy = true;s.turnId = 'synthetic-turn';visible.add(s.key);
    core.notifySessions({ method: 'turn/completed', params: { threadId: s.id,
      turn: { id: 'synthetic-turn', status: 'completed' } } });
    assert.equal(core.sessions.has(s.key), true);
    visible.delete(s.key);s.busy = true;s.turnId = 'synthetic-next-turn';
    core.notifySessions({ method: 'turn/completed', params: { threadId: s.id,
      turn: { id: 'synthetic-next-turn', status: 'completed' } } });
    assert.equal(core.sessions.has(s.key), false);
    assert.ok(events.includes(s.key));
    await core.library.queue;
    console.log('Session core: Node-only record lifecycle, persistence, isolated state, synthetic JSONL connection and visibility passed.');
  } finally {
    const child = core?.state.server?.child;
    const closed = child ? new Promise(resolve => child.once('close', resolve)) : Promise.resolve();
    core?.stopAccountServer();await closed;
    Module._load = originalLoad;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error);process.exitCode = 1; });

