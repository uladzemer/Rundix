const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AppServer } = require('../runtime/transport.cjs');

exports.run = async () => {
  const report = { syntheticTransport: true, inferencePerformed: false };
  const original = { start: AppServer.prototype.start, request: AppServer.prototype.request, home: process.env.CODEX_HOME };
  let api;
  const starts = [], turns = [];
  try {
    process.env.CODEX_HOME = path.join(__dirname, '../.verification/new-session-empty-home');
    fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
    await vscode.workspace.getConfiguration('rundix').update('cliPath', process.execPath, vscode.ConfigurationTarget.Global);
    await vscode.workspace.getConfiguration('rundix').update('cliAutoUpdate', false, vscode.ConfigurationTarget.Global);
    AppServer.prototype.start = async function () { return this; };
    AppServer.prototype.request = async function (method, params) {
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'fixture@example.test', planType: 'plus' } };
      if (method === 'account/rateLimits/read') return { rateLimits: {} };
      if (method === 'model/list') return { data: [{ model: 'fixture', defaultReasoningEffort: 'high', serviceTiers: ['priority'],
        supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }], nextCursor: null };
      if (method === 'config/read') return { config: { model: 'fixture', model_reasoning_effort: 'high' } };
      if (method === 'thread/start') {
        starts.push(params);
        return { thread: { id: 'synthetic-new-thread-'+starts.length, cwd: params.cwd }, model: 'fixture', reasoningEffort: 'high' };
      }
      if (method === 'turn/start') { turns.push(params);return { turn: { id: 'synthetic-turn-'+turns.length } }; }
      return {};
    };
    api = await vscode.extensions.getExtension('local-rundix-tools.rundix').activate();
    const first = api.create();
    assert.equal(first.prefs.access, 'workspace');
    await api.handle(first, { action: 'mode', mode: 'full' });
    first.model = 'fixture'; first.effort = 'high'; first.prefs.fast = true;
    first.draft = 'Synthetic draft'; first.attachments = [{ path: 'synthetic.png' }];
    const next = await vscode.commands.executeCommand('rundix.new');
    assert.equal(next.prefs.mode, 'full');
    assert.equal(next.model, 'fixture'); assert.equal(next.effort, 'high'); assert.equal(next.prefs.fast, true);
    assert.equal(next.draft || '', ''); assert.deepEqual(next.attachments, []); assert.deepEqual(next.items, []);
    next.prefs.fast = false; assert.equal(first.prefs.fast, true);
    await api.handle(next, { action: 'send', text: 'Synthetic request' });
    assert.equal(starts[0].sandbox, 'danger-full-access'); assert.equal(starts[0].approvalPolicy, 'never');
    // A completed RPC is still an active turn until the server reports completion.
    api.server().emit('notification', { method: 'turn/completed', params: {
      threadId: next.id, turn: { id: next.turnId, status: 'completed' },
    } });
    assert.equal(next.busy, false);
    assert.equal(next.turnId, null);
    await api.handle(next, { action: 'mode', mode: 'manual' });
    const beside = await vscode.commands.executeCommand('rundix.beside');
    assert.equal(beside.prefs.mode, 'manual');
    const restored = api.create({ key: 'synthetic-restored', prefs: { mode: 'workspace', access: 'workspace' } });
    assert.equal(restored.prefs.mode, 'workspace');
    restored.cwd = path.join(restored.cwd, 'different-project');
    await api.handle(restored, { action: 'preferences', focus: false });
    api.select(restored);
    for (let attempt = 0; attempt < 100 && !api.view(restored).panel.active; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(api.view(restored).panel.active, true);
    const isolated = api.create();
    assert.equal(isolated.prefs.access, 'workspace');
    await api.handle(isolated, {action:'defaults', model:'fixture', effort:'high', mode:'full'});
    assert.equal(isolated.prefs.access, 'workspace', 'Saving defaults must not change the current chat');
    const projectDefault = api.create();
    assert.equal(projectDefault.prefs.mode, 'full');
    await api.handle(projectDefault, {action:'mode', mode:'manual'});
    const overrideInherited = api.create();
    assert.equal(overrideInherited.prefs.mode, 'full', 'Explicit project default overrides the active chat mode');
    const preserved = api.create({key:'synthetic-default-restored', prefs:{mode:'workspace',access:'workspace'}});
    assert.equal(preserved.prefs.mode, 'workspace', 'Project defaults must not override restored permissions');
    const legacy = api.create({key:'synthetic-legacy-restored', prefs:{access:'workspace',plan:false}});
    assert.equal(require('../ui/modes.js').current(legacy.prefs).id, 'workspace', 'Legacy saved permissions must not inherit full access');
    const historical = api.create({key:'synthetic-history-restored', id:'synthetic-history-thread'});
    assert.equal(require('../ui/modes.js').current(historical.prefs).id, 'workspace', 'History without preferences must not inherit full access');
    await api.handle(preserved, {action:'defaults', model:'fixture', effort:'high', mode:''});
    await api.handle(preserved, {action:'mode', mode:'manual'});
    api.select(preserved);
    for (let attempt = 0; attempt < 100 && !api.view(preserved).panel.active; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(api.create().prefs.mode, 'manual', 'Clearing the default restores inheritance');
    await api.handle(preserved, {action:'mode', mode:'workspace'});
    api.select(preserved);
    await require('./queued-session-transfer-host-checks.cjs')({api,starts,turns});
    report.queuedTaskMovesToIndependentSession=true;
    if ((await vscode.commands.getCommands(true)).includes('workbench.action.browser.open')) {
      const groups = vscode.window.tabGroups;
      const before = new Set(groups.all.flatMap(group => group.tabs));
      const chat = groups.activeTabGroup.activeTab;
      await vscode.commands.executeCommand('rundix.openBrowser');
      for (let i = 0; i < 100 && before.has(groups.activeTabGroup.activeTab); i++)
        await new Promise(resolve => setTimeout(resolve, 30));
      const browser = groups.activeTabGroup.activeTab;
      assert.ok(browser && !before.has(browser) && chat && chat.group !== browser.group);
      assert.ok(chat.group.tabs.includes(chat));
      report.browserBesideChat = true;
      if (vscode.lm.tools.some(t=>t.name==='open_browser_page')) {
        assert.equal(starts[0].dynamicTools[0].name,'rundix_browser_preview');
        const http = require('node:http').createServer((req,res)=>res.end('<h1>Synthetic</h1>'));
        await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
        try {
          const host = {invoke:(name,input)=>vscode.lm.invokeTool(name,{input})};
          const url='http://127.0.0.1:'+http.address().port+'/';
          const result=await require('../runtime/browser-actions.cjs').execute(host,{tabs:new Map()},{action:'open',url,screenshot:true},()=>true);
          assert.match(result.contentItems[0].text,/Synthetic/);
          assert.match(result.contentItems[1].imageUrl,/^data:image\/(jpeg|png);base64,/);
          report.previewWithScreenshot=true;
        } finally { http.close(); }
      }
      await groups.close(browser);
    }
    report.passed = true;
    report.inheritedAndAppliedToRpc = true;
    report.restoredAndOtherProjectsIsolated = true;
  } catch (error) {
    report.passed = false; report.error = error.message;
    report.testLine = error.stack?.match(/new-session-host\.cjs:(\d+)/)?.[1];
  } finally {
    for (const session of api?.sessions.values() || []) api.view(session).panel?.dispose();
    AppServer.prototype.start = original.start; AppServer.prototype.request = original.request;
    if (original.home === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = original.home;
    fs.writeFileSync(path.join(__dirname, '../.verification/new-session-host.json'), JSON.stringify(report, null, 2));
  }
  assert.ok(report.passed, report.error);
};
