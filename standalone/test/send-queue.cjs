// All sessions, messages, paths and server replies in this file are synthetic.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AppServer } = require('../runtime/transport.cjs');
const { notification } = require('../runtime/session.cjs');
const { acquireQueuedSession } = require('../runtime/queued-session-transfer.cjs');
const { assertQueueCurrent } = require('../runtime/queued-edits.cjs');
const clone = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const uncertain = () => Object.assign(Error('Synthetic lost reply'), { deliveryUncertain: true });

function fixture() {
  const leases = new Set(), records = new Map(), calls = [], diagnostics = [];
  const timers = new Map();let timerId=0, now=0;
  const schedule=(fn, delay)=>{const id=++timerId;timers.set(id,{fn,at:now+delay});return id;};
  const advance=async milliseconds=>{
    const end=now+milliseconds;
    for(;;){
      const next=[...timers].filter(([,timer])=>timer.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];
      if(!next)break;
      now=next[1].at;timers.delete(next[0]);next[1].fn();await tick();
    }
    now=end;await tick();
  };
  let sequence = 0, diskFailure = false, cacheUpdate = async () => {};
  const s = { key: 'synthetic-session', id: 'synthetic-thread', cwd: 'synthetic-project',
    loaded: true, busy: false, model: 'synthetic-model', prefs: {}, items: [],
    draft: 'Synthetic input', attachments: [], followUps: [], panel: {} };
  const server = new EventEmitter();
  let start = async () => { throw uncertain(); };
  let list = async () => { throw Error('Synthetic unavailable reconciliation'); };
  server.request = async (method, params, timeout) => {
    calls.push({ method, params, timeout });
    if (method === 'turn/start') return start();
    if (method === 'thread/turns/list') return list();
    throw Error('Unexpected synthetic request');
  };
  const acquire = id => {
    assert(!leases.has(id), 'Synthetic conflicting lease: ' + id);
    leases.add(id);
    return () => leases.delete(id);
  };
  const noop = async () => {};
  const context = ({
    Date:class extends Date {static now(){return now;}},
    authBusy: false, accountReadRevision: 1, activeConnection: {}, account: {},
    limits: { updatedAt: Date.now(), buckets: [{ id: 'codex', windows: [{ remaining: 100 }] }] }, limitsRequest: null, catalogUpdatedAt: Date.now(),
    catalog: [{ model: s.model, supportedReasoningEfforts: [] }],
    store: { acquire, session: key => records.get(key), saveSession(record) {
      if (diskFailure) throw Error('Synthetic atomic write failure');
      const written = clone(record);records.set(s.key, written);return written;
    } },
    workspaceState: { update: (...args) => cacheUpdate(...args) },
    taskDirectory: { canonical: value => value, acquire: () => acquire('synthetic-directory') },
    cwd: () => s.cwd, locale: { t: text => text }, trusted: () => true, hasChat: s => !!s.panel,
    syncExternal: noop, applyPendingMode: noop, connect: noop, refreshAccount: async () => false,
    refreshLimits: noop, refreshCatalog: noop, connections: { assertCurrent() {} },
    updateDraftModel() {}, resume: noop, preflight: { preparing: () => false },
    modes: { current: () => ({ id: 'workspace' }), policy: () => ({}) },
    speed: { effectiveTier: () => 'default' }, buildInput: text => [{ type: 'text', text }],
    server, turnLeases: new Map(), publish() {}, randomUUID: () => 'synthetic-queued-' + ++sequence,
    acquireQueuedSession, assertQueueCurrent, output: { appendLine: text => diagnostics.push(text) },
    setTimeout:schedule, clearTimeout:id=>timers.delete(id), notification, sessions: new Map([[s.key, s]]),
    captureCompletion() {}, completionNotifications: { dispatch() {} },
    isActive: () => true, treeEvents: { fire() {} },
  });
  context.browserSignInMessage=(...args)=>require('../runtime/account-lifecycle.cjs').browserSignInMessage(context,...args);
  context.save=(...args)=>require('../runtime/session-persistence.cjs').save(context,...args);
  for (const name of ['send','queueFollowUp','drainFollowUps'])
    context[name]=(...args)=>require('../runtime/send-queue.cjs')[name](context,...args);
  server.on('notification', message=>require('../runtime/server-connection.cjs').notifySessions(context,message));
  Object.assign(context, { pendingLogin: { current: null, finish() {} }, connecting: null, limitsEpoch: 0, pendingRequests: new Map() });
  server.on('disconnected', message=>require('../runtime/server-connection.cjs').disconnect(context,server,message));
  const emit = (method, id = 'synthetic-turn', status = 'completed', threadId = s.id) =>
    server.emit('notification', { method, params: { threadId, turn: { id, status } } });
  return { s, server, context, leases, calls, records, diagnostics, emit, advance, timers,
    start: fn => { start = fn; }, list: fn => { list = fn; },
    failDisk: value => { diskFailure = value; }, cache: fn => { cacheUpdate = fn; },
    assertOwned() {
      assert.equal(s.busy, true);assert(leases.has(s.id));assert(leases.has('synthetic-directory'));
      assert(context.turnLeases.has(s.id));assert(!leases.has('account-credentials'));
    },
    assertReleased() {
      assert.equal(s.busy, false);assert(!leases.has(s.id));assert(!leases.has('synthetic-directory'));
      assert(!context.turnLeases.has(s.id));
    },
  };
}

async function transportChecks() {
  const server = new AppServer();let written;
  server.child = { stdin: { writable: true, write: text => { written = JSON.parse(text); } } };
  await assert.rejects(server.request('turn/start', {}, 5), error => error.deliveryUncertain === true);
  server.receive({ id: written.id, result: { turn: { id: 'synthetic-late-turn' } } });
  assert.equal(server.pending.size, 0, 'Late response cannot resolve or replay a timed-out request');
  const rejected = server.request('turn/start');
  server.receive({ id: written.id, error: { message: 'Synthetic refusal' } });
  await assert.rejects(rejected, error => error.deliveryUncertain === false);
  const lost = server.request('turn/start');server.fail(Error('Synthetic disconnect'));
  await assert.rejects(lost, error => error.deliveryUncertain === true);
  server.child = null;
  await assert.rejects(server.request('turn/start'), error => error.deliveryUncertain === false);
}

async function steerChecks() {
  const selections=require('../runtime/turn-selections.cjs'),{steer}=require('../runtime/send-queue.cjs');
  for(const outcome of ['success','refused','uncertain','thrown','recorder-throws','save-throws','ordinary']){
    const f=fixture(),turnId='synthetic-steered-turn';
    f.s.mcpTask=outcome!=='ordinary';f.s.turnId=turnId;f.s.busy=true;
    f.s.attachments=[{id:'synthetic-file'}];
    f.s.lastSelection={turnId,model:'synthetic-model',displayName:'Synthetic model',effort:'medium'};
    const lastSelection=clone(f.s.lastSelection),error=outcome==='refused'?Error('No active turn'):outcome==='uncertain'?uncertain():Error('Synthetic steer failure');
    const mark=selections.markSteered;
    if(outcome==='recorder-throws')selections.markSteered=()=>{throw Error('Synthetic recorder failure');};
    f.server.request=async(method,params)=>{
      assert.equal(method,'turn/steer');
      assert.deepEqual(params,{threadId:f.s.id,expectedTurnId:turnId,input:[{type:'text',text:'Synthetic steer'}]});
      if(!['ordinary','recorder-throws'].includes(outcome))assert.deepEqual(f.s.steeredTurns,[turnId],'Marked before RPC, independently of its outcome');
      if(['refused','uncertain','thrown'].includes(outcome))throw error;
      return {};
    };
    if(outcome==='save-throws')f.failDisk(true);
    try {
      if(['uncertain','thrown'].includes(outcome))await assert.rejects(steer(f.context,f.s,'Synthetic steer',f.s.attachments),value=>value===error);
      else if(outcome==='save-throws')await assert.rejects(steer(f.context,f.s,'Synthetic steer',f.s.attachments),/Synthetic atomic write failure/);
      else assert.equal(await steer(f.context,f.s,'Synthetic steer',f.s.attachments),outcome!=='refused');
      assert.deepEqual(f.s.lastSelection,lastSelection,'Task-level lastSelection is unchanged');
      if(['ordinary','recorder-throws'].includes(outcome)){
        assert.equal(f.s.steeredTurns,undefined);assert.equal(f.s.turnSelections,undefined);
      }else{
        assert.deepEqual(selections.history(f.s),[{...lastSelection,steered:true}]);
        if(outcome!=='save-throws'){
          const restored=clone(f.records.get(f.s.key));
          assert.deepEqual(restored.steeredTurns,[turnId]);assert.deepEqual(selections.history(restored),selections.history(f.s));
        }
      }
      if(outcome==='ordinary')assert.equal(Object.hasOwn(f.records.get(f.s.key),'steeredTurns'),false,'Ordinary chats persist no steering metadata');
      if(['refused','uncertain','thrown'].includes(outcome))assert.deepEqual(f.s.attachments,[{id:'synthetic-file'}],'Failed steering retains attachments');
    }finally{selections.markSteered=mark;}
  }
  // The turn notification can expose its ID before turn/start is acknowledged.
  {
    const f=fixture();f.s.mcpTask=true;
    f.start(async()=>{
      f.emit('turn/started');
      const request=f.server.request;
      f.server.request=async method=>{assert.equal(method,'turn/steer');return {};};
      try{assert.equal(await steer(f.context,f.s,'Synthetic early steer',[]),true);}finally{f.server.request=request;}
      assert.equal(f.s.lastSelection,undefined);assert.deepEqual(f.s.steeredTurns,['synthetic-turn']);
      f.emit('turn/completed');return {turn:{id:'synthetic-turn'}};
    });
    assert.equal((await f.context.send(f.s,'Synthetic input')).turnId,'synthetic-turn');
    assert.equal(selections.history(f.s)[0].steered,true,'An attempt before ACK applies to the later selection');
    assert.equal(Object.hasOwn(f.s.lastSelection,'steered'),false);
    await f.context.save(f.s);assert.equal(selections.history(clone(f.records.get(f.s.key)))[0].steered,true);
  }
  {
    const s={mcpTask:true,lastSelection:{turnId:'synthetic-old',model:'synthetic-model',effort:null}};
    selections.markSteered(s,'synthetic-old');
    for(let index=0;index<101;index++)selections.markSteered(s,'synthetic-steer-'+index);
    assert.equal(s.steeredTurns.length,100);assert.equal(s.steeredTurns[0],'synthetic-steer-1');
    assert.equal(selections.history(s)[0].steered,true,'A known caption never returns when its ID leaves the bounded list');
    selections.markSteered(s,'synthetic-steer-1');assert.equal(s.steeredTurns.length,100);assert.equal(s.steeredTurns.at(-1),'synthetic-steer-1');
    assert.equal(s.steeredTurns.filter(id=>id==='synthetic-steer-1').length,1);
    assert.equal(selections.append(s,s.lastSelection)[0].steered,true,'A repeated ACK cannot erase known ambiguity');
    assert.deepEqual(selections.steeredTurns({steeredTurns:[null,7,{},'synthetic-a','synthetic-b','synthetic-a']}),['synthetic-b','synthetic-a']);
    assert.deepEqual(selections.steeredTurns({steeredTurns:{}}),[]);
    assert.deepEqual(selections.history({turnSelections:[null,{turnId:7,model:'synthetic-model'},{turnId:'synthetic-a',model:'synthetic-model',steered:'true'}],steeredTurns:[7,{}]}),
      [{turnId:'synthetic-a',model:'synthetic-model',displayName:undefined,effort:undefined}],'Damaged steering flags and IDs are ignored');
  }
  // Even a failing best-effort save cannot replace a steering refusal/uncertain error.
  for(const refused of [true,false]){
    const f=fixture(),error=refused?Error('No active turn'):uncertain();f.s.mcpTask=true;f.s.turnId='synthetic-turn';f.failDisk(true);
    f.server.request=async()=>{throw error;};
    if(refused)assert.equal(await steer(f.context,f.s,'Synthetic steer',[]),false);
    else await assert.rejects(steer(f.context,f.s,'Synthetic steer',[]),value=>value===error);
  }
  for(const refused of [true,false]){
    const f=fixture(),error=refused?Error('No active turn'):uncertain(),mark=selections.markSteered;
    f.s.mcpTask=true;f.s.turnId='synthetic-turn';f.server.request=async()=>{throw error;};
    selections.markSteered=()=>{throw Error('Synthetic recorder failure');};
    try{
      if(refused)assert.equal(await steer(f.context,f.s,'Synthetic steer',[]),false);
      else await assert.rejects(steer(f.context,f.s,'Synthetic steer',[]),value=>value===error);
    }finally{selections.markSteered=mark;}
  }
}

async function sendChecks() {
  for(const outcome of ['ack','ordinary','unknown-effort','rejected','uncertain','stale','hook-throws','hook-rejects']){
    const f=fixture(),previous={model:'synthetic-previous',displayName:'Synthetic previous',effort:null,turnId:'synthetic-previous-turn'};
    f.s.mcpTask=outcome!=='ordinary';
    f.s.lastSelection=previous;f.s.effort='medium';
    if(outcome==='unknown-effort')f.s.effort=undefined;
    f.context.catalog[0].displayName='Synthetic display';f.context.catalog[0].supportedReasoningEfforts=[{reasoningEffort:'medium'}];
    let hooks=0;
    f.context.mcpTasks={recordSelection(){hooks++;if(outcome==='hook-throws')throw Error('Synthetic hook failure');if(outcome==='hook-rejects')return Promise.reject(Error('Synthetic async hook failure'));}};
    f.start(async()=>{
      if(outcome==='uncertain')throw uncertain();
      if(outcome==='rejected')throw Object.assign(Error('Synthetic rejected'),{deliveryUncertain:false});
      f.emit('turn/started');f.emit('turn/completed');
      if(outcome==='stale')f.context.server=new EventEmitter();
      return {turn:{id:'synthetic-selection-turn'}};
    });
    if(['rejected','uncertain'].includes(outcome)){
      await assert.rejects(f.context.send(f.s,'Synthetic input'));assert.deepEqual(f.s.lastSelection,previous);
      assert.equal(f.s.turnSelections,undefined,'Rejected and uncertain starts do not create history');
      f.emit('turn/completed');
    }else{
      const result=await f.context.send(f.s,'Synthetic input',[],{modelSelection:{effort:undefined}});assert.equal(result.turnId,'synthetic-selection-turn');
      assert.equal(f.calls.find(call=>call.method==='turn/start').params.effort,undefined,'Recording a thread-effort fallback does not change the RPC');
      if(outcome==='stale'){assert.deepEqual(f.s.lastSelection,previous);assert.equal(f.s.turnSelections,undefined);}
      else if(outcome==='ordinary'){
        assert.equal(f.s.turnSelections,undefined,'Ordinary chats record no turn history');
        await f.context.save(f.s);assert.equal(f.records.get(f.s.key).turnSelections,undefined,'Ordinary chats persist no turn history');
      }
      else {
        assert.deepEqual(f.s.lastSelection,{model:'synthetic-model',displayName:'Synthetic display',effort:outcome==='unknown-effort'?null:'medium',turnId:'synthetic-selection-turn'});
        assert.deepEqual(f.s.turnSelections,[previous,f.s.lastSelection],'A 0.4.21 session seeds only its previous lastSelection');
        await f.context.save(f.s);
        assert.deepEqual(f.records.get(f.s.key).turnSelections,f.s.turnSelections,'History is persisted with the session');
        const restored=clone(f.records.get(f.s.key));
        assert.deepEqual(require('../runtime/turn-selections.cjs').history(restored),f.s.turnSelections);
        assert.deepEqual(require('../runtime/turn-selections.cjs').history({turnSelections:[null,{turnId:7,model:'synthetic-model'},{turnId:'synthetic-ok',model:'synthetic-model',displayName:'Synthetic',effort:null,extra:1}]}),
          [{turnId:'synthetic-ok',model:'synthetic-model',displayName:'Synthetic',effort:null}],'Damaged stored entries are dropped');
      }
    }
    assert.equal(hooks,['rejected','uncertain','stale'].includes(outcome)?0:1);
  }

  for(const outcome of ['ack','rejected','uncertain','history-failure']){
    const f=fixture();f.s.mcpTask=true;
    const previous=Array.from({length:100},(_,index)=>({turnId:'synthetic-history-'+index,model:'synthetic-model',displayName:'Synthetic model',effort:null}));
    f.s.turnSelections=previous;
    const selections=require('../runtime/turn-selections.cjs'),append=selections.append;
    if(outcome==='history-failure')selections.append=()=>{throw Error('Synthetic history recording failure');};
    f.start(async()=>{
      if(outcome==='rejected')throw Object.assign(Error('Synthetic rejected'),{deliveryUncertain:false});
      if(outcome==='uncertain')throw uncertain();
      f.emit('turn/started');f.emit('turn/completed');return {turn:{id:'synthetic-history-100'}};
    });
    try {if(['rejected','uncertain'].includes(outcome)){
      await assert.rejects(f.context.send(f.s,'Synthetic input'));assert.deepEqual(f.s.turnSelections,previous);f.emit('turn/completed');
    }else{
      assert.equal((await f.context.send(f.s,'Synthetic input')).turnId,'synthetic-history-100');
      if(outcome==='ack'){
        assert.equal(f.s.turnSelections.length,100);assert.equal(f.s.turnSelections[0].turnId,'synthetic-history-1');
        assert.deepEqual(f.s.turnSelections.at(-1),f.s.lastSelection);
        f.s.busy=false;await f.context.send(f.s,'Synthetic input');
        assert.equal(f.s.turnSelections.length,100);assert.equal(f.s.turnSelections.filter(row=>row.turnId==='synthetic-history-100').length,1,'Repeated ACK IDs are deduplicated');
      }
      if(outcome==='history-failure')assert.deepEqual(f.s.turnSelections,previous,'History recording failure preserves delivery and prior history');
    }}finally{selections.append=append;}
  }

  // The move precedes every RPC; resumed threads cannot restore their old cwd.
  {
    const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'rundix-synthetic-send-worktree-'));
    try {
      const main=await require('./chat-worktrees.cjs').repo(root,'project');
      const directories=require('../runtime/task-directory.cjs');
      const {SessionStore}=require('../runtime/store.cjs');
      const diskStore=new SessionStore(path.join(root,'store'));
      for(const resume of [false,true,'new']) {
        const f=fixture();f.s.cwd=main;f.s.name='Synthetic parallel chat';
        f.context.taskDirectory=directories;f.context.store=diskStore;
        const held=directories.acquire(diskStore,main);
        if(resume===true){
          f.s.loaded=false;
          f.context.threadReleases=new Map();f.context.mcpThreadConfig=()=>null;
          f.context.readItem=item=>item;f.context.questionRecords={restore(){}};
          f.context.resume=(s,id)=>require('../runtime/session-resume.cjs').resumeThread(f.context,s,id);
          const original=f.server.request;
          f.server.request=async(method,params)=>{
            if(method==='thread/resume')assert.equal(f.s.worktree,undefined,'Moves only after account and model checks');
            if(method==='thread/resume')return {thread:{cwd:main,name:f.s.name,status:{type:'idle'}},model:'synthetic-model'};
            if(['thread/turns/list','thread/items/list'].includes(method))return {data:[]};
            return original(method,params);
          };
        }
        if(resume==='new'){
          f.s.id=null;f.s.customName=true;
          f.context.library={migrate:async()=>{}};f.context.mcpThreadConfig=()=>null;
          const original=f.server.request;
          f.server.request=async(method,params)=>{
            if(method==='thread/start'){
              assert.equal(params.cwd,f.s.cwd);assert.notEqual(params.cwd,main);
              return {thread:{id:'synthetic-new-thread',cwd:main},model:'synthetic-model'};
            }
            if(method==='thread/name/set')return {};
            return original(method,params);
          };
        }
        f.start(async()=>{f.emit('turn/started');f.emit('turn/completed');return {turn:{id:'synthetic-turn'}};});
        try {
          await f.context.send(f.s,'Synthetic input');
          const start=f.calls.find(call=>call.method==='turn/start');
          assert.ok(f.s.worktree);assert.equal(start.params.cwd,f.s.cwd);assert.notEqual(start.params.cwd,main);
          assert.deepEqual(diskStore.session(f.s.key).worktree,f.s.worktree);
          assert.equal(f.s.draft,'');
        }finally{held();}
      }
      // A send that fails on the model leaves no worktree behind.
      {
        const f=fixture();f.s.cwd=main;f.context.taskDirectory=directories;f.context.store=diskStore;f.context.catalog=[];
        const held=directories.acquire(diskStore,main);
        try {
          await assert.rejects(f.context.send(f.s,'Synthetic input'),error=>error.notSent);
          assert.equal(f.s.worktree,undefined);assert.equal(f.s.cwd,main);
          assert.equal(f.calls.length,0);
        }finally{held();}
      }
      const plain=path.join(root,'plain');await fs.mkdir(plain);
      // A read-only Plan chat shares a busy folder: no worktree, no lease, and a writer is not blocked by it.
      for(const cwd of [main,plain]) {
        const f=fixture();f.s.cwd=cwd;f.context.taskDirectory=directories;f.context.store=diskStore;
        f.context.modes={current:()=>({id:'plan',plan:true}),policy:()=>({})};
        const held=directories.acquire(diskStore,cwd);
        let writerBlocked=null;
        f.start(async()=>{
          held();
          try{directories.acquire(diskStore,cwd)();writerBlocked=false;}catch{writerBlocked=true;}
          f.emit('turn/started');f.emit('turn/completed');return {turn:{id:'synthetic-turn'}};
        });
        await f.context.send(f.s,'Synthetic research');
        assert.equal(f.s.worktree,undefined);assert.equal(f.s.cwd,cwd);assert.equal(writerBlocked,false);
      }
      // A window without a folder explains itself and keeps the draft.
      {
        const f=fixture();f.s.cwd=undefined;f.context.cwd=()=>undefined;f.context.taskDirectory=directories;f.context.store=diskStore;
        await assert.rejects(f.context.send(f.s,'Synthetic input'),error=>error.notSent && /не открыта папка проекта/.test(error.message));
        assert.equal(f.calls.length,0);assert.equal(f.s.draft,'Synthetic input');
      }
      const f=fixture();f.s.cwd=plain;f.context.taskDirectory=directories;f.context.store=diskStore;
      const held=directories.acquire(diskStore,plain);
      try {
        await assert.rejects(f.context.send(f.s,'Synthetic input'),error=>error.notSent && /занята другим чатом/.test(error.message));
        assert.equal(f.calls.length,0);assert.equal(f.s.draft,'Synthetic input');
      }finally{held();}
    }finally{
      assert.equal(await fs.realpath(path.dirname(root)),await fs.realpath(os.tmpdir()));
      assert.ok(path.basename(root).startsWith('rundix-synthetic-send-worktree-'));
      await fs.rm(root,{recursive:true,force:true});
    }
  }
  // Local and cross-window credential guards explain how to finish browser sign-in.
  for(const language of ['ru','en']){
    const guard=fixture();guard.context.locale.language=language;guard.context.authBusy=true;
    guard.context.pendingLogin.current={};
    await assert.rejects(guard.context.send(guard.s,'Synthetic input'),error=>error.retryable && (language==='en'?/account menu/:/меню аккаунта/).test(error.message));
    guard.context.authBusy=false;guard.context.pendingLogin.current=null;guard.leases.add('account-credentials');require('../runtime/send-queue.cjs').timing.accountWaitMs=0;
    await assert.rejects(guard.context.send(guard.s,'Synthetic input'),error=>error.retryable && (language==='en'?/another window.*account menu/:/другом окне.*меню аккаунта/).test(error.message));
    require('../runtime/send-queue.cjs').timing.accountWaitMs=20000;
    assert.equal(guard.calls.length,0);assert.equal(guard.s.draft,'Synthetic input');
  }
  // A chat waits for another window that is only starting its own turn; a double send is refused meanwhile.
  {
    const f=fixture();f.leases.add('account-credentials');
    f.start(async()=>{f.emit('turn/started');f.emit('turn/completed');return {turn:{id:'synthetic-turn'}};});
    const sent=f.context.send(f.s,'Synthetic input');
    await assert.rejects(f.context.send(f.s,'Synthetic input'),error=>error.notSent);
    setTimeout(()=>f.leases.delete('account-credentials'),300);
    await sent;
    assert.equal(f.s.sendingTask,false);assert.ok(f.calls.some(call=>call.method==='turn/start'));
  }
  // Started notification already arrived when the reply times out.
  let f = fixture();
  f.start(async () => { f.emit('turn/started');throw uncertain(); });
  await assert.rejects(f.context.send(f.s, 'Synthetic input'));
  f.assertOwned();assert.equal(f.s.turnId, 'synthetic-turn');
  assert.equal(f.calls.length, 1, 'Known running turn needs no query or resend');
  f.server.emit('disconnected', 'Synthetic disconnect after timeout');f.assertReleased();
  f.emit('turn/completed');f.assertReleased();

  // No notification: bounded query finds a running turn.
  f = fixture();f.list(async () => ({ data: [{ id: 'synthetic-turn', status: 'inProgress' }] }));
  await assert.rejects(f.context.send(f.s, 'Synthetic input'));
  f.assertOwned();assert.equal(f.calls[1].timeout, 5000);assert.equal(f.s.turnId, 'synthetic-turn');
  f.server.emit('disconnected', 'Synthetic disconnect after reconciliation');f.assertReleased();
  f.emit('turn/completed');f.assertReleased();

  // Failed check retains ownership; unrelated thread notifications cannot reconcile it.
  f = fixture();await assert.rejects(f.context.send(f.s, 'Synthetic input'));
  f.assertOwned();f.emit('turn/completed', 'synthetic-other-turn', 'completed', 'synthetic-other-thread');
  f.assertOwned();f.emit('turn/started');f.assertOwned();f.emit('turn/completed');f.assertReleased();

  // A completion arriving while the query is pending wins over its stale running reply.
  f = fixture();let resolveList;
  f.list(() => new Promise(resolve => { resolveList = resolve; }));
  const sending = f.context.send(f.s, 'Synthetic input');await tick();
  f.emit('turn/completed');f.assertReleased();
  resolveList({ data: [{ id: 'synthetic-turn', status: 'inProgress' }] });
  await assert.rejects(sending);f.assertReleased();

  // A started notification wins over a stale empty reply.
  f = fixture();f.list(() => new Promise(resolve => { resolveList = resolve; }));
  const starting = f.context.send(f.s, 'Synthetic input');await tick();
  f.emit('turn/started');resolveList({ data: [] });
  await assert.rejects(starting);f.assertOwned();f.emit('turn/completed');f.assertReleased();

  // Empty, previous, malformed and failed lists all keep leases until the same bound.
  for (const result of [{data:[]}, {data:[{id:'synthetic-old-turn',status:'completed'}]}, {}, null]) {
    f = fixture();f.s.turnId='synthetic-old-turn';
    f.list(async () => {if(!result)throw Error('Synthetic list timeout');return result;});
    await assert.rejects(f.context.send(f.s, 'Synthetic input'),error=>error.deliveryUncertain===true);
    f.assertOwned();await f.advance(29999);f.assertOwned();
    await f.advance(1);f.assertReleased();assert.match(f.s.error,/Проверьте чат/);
    assert.equal(f.calls.filter(call=>call.method==='thread/turns/list').length,6);
    assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
  }
  // A delayed new turn resolves polling, whether running or already finished.
  for(const status of ['inProgress','completed','interrupted','failed']){
    f=fixture();f.s.turnId='synthetic-old-turn';f.list(async()=>({data:[{id:'synthetic-old-turn',status:'completed'}]}));
    await assert.rejects(f.context.send(f.s,'Synthetic input'));f.assertOwned();
    f.list(async()=>({data:[{id:'synthetic-new-turn',status}]}));await f.advance(5000);
    if(status==='inProgress'){f.assertOwned();assert.equal(f.s.turnId,'synthetic-new-turn');f.emit('turn/completed','synthetic-new-turn');}
    f.assertReleased();assert.equal(f.timers.size,0);
  }
  // Notifications stop retries, and the deadline cannot overwrite a known running turn.
  f=fixture();await assert.rejects(f.context.send(f.s,'Synthetic input'));
  f.emit('turn/started');assert.equal(f.timers.size,0);await f.advance(30000);f.assertOwned();
  f.emit('turn/completed');f.assertReleased();
  // A reply still pending at the deadline cannot reclaim released ownership.
  f=fixture();f.context.locale.language='en';f.list(async()=>({data:[]}));
  await assert.rejects(f.context.send(f.s,'Synthetic input'),error=>error.deliveryUncertain===true);
  f.list(()=>new Promise(resolve=>{resolveList=resolve;}));
  await f.advance(30000);f.assertReleased();assert.match(f.s.error,/Check the chat before resending/);
  resolveList({data:[{id:'synthetic-late-turn',status:'inProgress'}]});await tick();f.assertReleased();
  // A normal completed send clears turnId; the next send must still recognize that previous turn.
  f=fixture();f.start(async()=>{f.emit('turn/started');f.emit('turn/completed');return {turn:{id:'synthetic-turn'}};});
  await f.context.send(f.s,'Synthetic first input');assert.equal(f.s.turnId,null);
  f.start(async()=>{throw uncertain();});f.list(async()=>({data:[{id:'synthetic-turn',status:'completed'}]}));
  await assert.rejects(f.context.send(f.s,'Synthetic second input'));f.assertOwned();
  await f.advance(30000);f.assertReleased();
  f=fixture();f.s.items=[{id:'synthetic-history-item',turnId:'synthetic-history-turn'}];
  f.list(async()=>({data:[{id:'synthetic-history-turn',status:'completed'}]}));
  await assert.rejects(f.context.send(f.s,'Synthetic input'));f.assertOwned();await f.advance(30000);f.assertReleased();
  f = fixture();f.list(async () => ({}));
  await assert.rejects(f.context.send(f.s, 'Synthetic input'));f.assertOwned();
  f.emit('turn/completed');f.assertReleased();

  // A host disconnect means the Codex process is gone: the chat is freed, and the rejection stays deliveryUncertain.
  f = fixture();f.start(async () => { f.server.emit('disconnected', 'Synthetic disconnect');throw uncertain(); });
  await assert.rejects(f.context.send(f.s, 'Synthetic input'));f.assertReleased();
  f.emit('turn/completed');f.assertReleased();

  // Even after turn/started, a disconnect ends the turn with the process.
  f = fixture();f.start(async () => {
    f.emit('turn/started');f.server.emit('disconnected', 'Synthetic disconnect');throw uncertain();
  });
  await assert.rejects(f.context.send(f.s, 'Synthetic input'));f.assertReleased();
  f.emit('turn/completed');f.assertReleased();

  // A replacement server's state must not be overwritten by an old query reply.
  f = fixture();f.list(() => new Promise(resolve => { resolveList = resolve; }));
  const replaced = f.context.send(f.s, 'Synthetic input');await tick();
  f.context.server = new EventEmitter();f.s.turnId = 'synthetic-replacement-turn';
  resolveList({ data: [] });await assert.rejects(replaced);
  assert.equal(f.s.turnId, 'synthetic-replacement-turn');f.assertOwned();
  f.context.server = f.server;f.emit('turn/completed');f.assertReleased();

  // Definite refusal releases; fast completion before a lost reply stays completed.
  f = fixture();f.start(async () => { throw Object.assign(Error('Synthetic refusal'), { deliveryUncertain: false }); });
  await assert.rejects(f.context.send(f.s, 'Synthetic input'));f.assertReleased();assert.equal(f.calls.length, 1);
  f = fixture();f.start(async () => { f.emit('turn/started');f.emit('turn/completed');throw uncertain(); });
  await assert.rejects(f.context.send(f.s, 'Synthetic input'));f.assertReleased();assert.equal(f.calls.length, 1);
}

async function queueChecks() {
  let f = fixture();
  const attachment = { id: 'synthetic-file', kind: 'file', path: 'synthetic/file.cjs' };
  f.s.attachments = [attachment];
  const attachments = f.s.attachments, queue = f.s.followUps;
  f.failDisk(true);
  await assert.rejects(f.context.queueFollowUp(f.s, f.s.draft, [...attachments]), /Synthetic atomic write failure/);
  assert.equal(f.s.followUps, queue);assert.equal(f.s.followUps.length, 0);
  assert.equal(f.s.attachments, attachments);assert.equal(f.s.draft, 'Synthetic input');
  f.failDisk(false);await f.context.queueFollowUp(f.s, f.s.draft, [...attachments]);
  assert.equal(f.s.followUps.length, 1);assert.equal(f.s.attachments.length, 0);assert.equal(f.s.draft, '');
  assert.equal(f.records.get(f.s.key).followUps.length, 1);

  // Pending cache writes cannot expose an uncommitted in-memory queue or lose the composer.
  f = fixture();f.s.attachments = [attachment];let finish;
  f.cache(() => new Promise(resolve => { finish = resolve; }));
  const enqueuing = f.context.queueFollowUp(f.s, f.s.draft, [attachment]);await tick();
  assert.equal(f.s.followUps.length, 0);assert.equal(f.s.attachments.length, 1);assert.equal(f.s.draft, 'Synthetic input');
  await assert.rejects(f.context.queueFollowUp(f.s, 'Synthetic concurrent input', []));
  finish();await enqueuing;assert.equal(f.s.followUps.length, 1);
  f.cache(async () => { throw Error('Synthetic cache failure'); });
  await f.context.queueFollowUp(f.s, 'Synthetic second input', []);
  assert.equal(f.s.followUps.length, 2, 'Durable local write succeeds despite cache failure');
  assert.deepEqual(f.diagnostics, ['[queue] workspace-state-update-failed']);

  // An in-flight drain cannot overwrite or resurrect an enqueue snapshot.
  for (const lostReply of [false, true]) {
    f = fixture();await f.context.queueFollowUp(f.s, f.s.draft, []);
    let finishStart;
    f.start(() => new Promise((resolve, reject) => {
      finishStart = () => lostReply ? reject(uncertain()) : resolve({ turn: { id: 'synthetic-turn' } });
    }));
    const draining = f.context.drainFollowUps(f.s);
    // Attach immediately so the intentional rejection is always observed.
    const drained = lostReply ? assert.rejects(draining) : draining;
    await tick();
    let finishCache;
    f.cache(() => new Promise(resolve => { finishCache = resolve; }));
    const adding = f.context.queueFollowUp(f.s, 'Synthetic concurrent follow-up', []);
    await tick();f.cache(async () => {});finishStart();await tick();
    finishCache();await adding;await drained;
    const expected = lostReply ? ['Synthetic input', 'Synthetic concurrent follow-up'] : ['Synthetic concurrent follow-up'];
    assert.deepEqual(Array.from(f.s.followUps, row => row.text), expected);
    assert.deepEqual(f.records.get(f.s.key).followUps.map(row => row.text), expected);
    if (lostReply) assert.equal(f.records.get(f.s.key).followUps[0].deliveryUncertain, true);
    f.emit('turn/completed', 'synthetic-turn', 'interrupted');await tick();f.assertReleased();
  }

  // Uncertain queued starts are durable and blocked after completion and manual drain.
  for (const started of [false, true]) {
    f = fixture();await f.context.queueFollowUp(f.s, f.s.draft, []);
    if (started) f.start(async () => { f.emit('turn/started');throw uncertain(); });
    await assert.rejects(f.context.drainFollowUps(f.s));f.assertOwned();
    assert.equal(f.s.followUps[0].deliveryUncertain, true);
    assert.equal(f.records.get(f.s.key).followUps[0].deliveryUncertain, true);
    f.emit('turn/completed');await tick();f.assertReleased();
    f.s.error = null;
    await assert.rejects(f.context.drainFollowUps(f.s, { manual: true }));
    assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
    assert.equal(f.s.followUps.length, 1);
  }
  f=fixture();await f.context.queueFollowUp(f.s,f.s.draft,[]);
  await assert.rejects(f.context.drainFollowUps(f.s));await f.advance(30000);f.assertReleased();
  assert.equal(f.records.get(f.s.key).followUps[0].deliveryUncertain,true);
  await assert.rejects(f.context.drainFollowUps(f.s,{manual:true}));
  assert.equal(f.calls.filter(call=>call.method==='turn/start').length,1);
}

async function rotatedDraftChecks() {
  const edited=fixture(),draft=require('../runtime/composer-draft.cjs');
  edited.start(async()=>{
    draft.userEdit(edited.s,'Synthetic intermediate edit',{explicit:true});
    draft.userEdit(edited.s,'Synthetic input',{explicit:true});
    edited.emit('turn/started');edited.emit('turn/completed');return {turn:{id:'synthetic-edited-turn'}};
  });
  await edited.context.send(edited.s,'Synthetic input');
  assert.equal(edited.s.draft,'Synthetic input','An edit back to the submitted text is not consumed');
  for(const edited of [false,true]){
    const f=fixture();let prepares=0;f.context.providerClient=()=>({});
    f.context.activeConnection.provider={authenticate:async()=>{},prepareTurn:async()=>{
      if(++prepares===1)throw Object.assign(Error('Synthetic rotation pending'),{retryable:true});
    }};
    await assert.rejects(f.context.send(f.s,'Synthetic input'),error=>error.notSent && error.retryable);
    assert.equal(f.s.draft,'Synthetic input','Pre-send rotation failure preserves recoverable input');
    f.start(async()=>{
      if(edited)f.s.draft='Synthetic user edit';
      f.emit('turn/started');f.emit('turn/completed');return {turn:{id:'synthetic-delivered'}};
    });
    await f.context.send(f.s,'Synthetic input');
    assert.equal(f.calls.filter(call=>call.method==='turn/start').length,1);
    assert.equal(f.s.draft,edited?'Synthetic user edit':'','Successful retry consumes only the delivered draft');
    await f.context.save(f.s);
    assert.equal(f.records.get(f.s.key).draft,f.s.draft,'Consumed draft stays cleared in persistence');
  }
  // A task in another window refuses an account change unless the provider keeps its selection per window.
  for(const windowSelection of [false,true]){
    const f=fixture();f.context.providerClient=()=>({});
    f.context.store.assertNoActiveTurns=()=>{throw Error('Synthetic task in another window');};
    f.context.activeConnection.provider={authenticate:async()=>{},windowSelection,prepareTurn:async({assertCanChange})=>assertCanChange()};
    f.start(async()=>{f.emit('turn/started');f.emit('turn/completed');return {turn:{id:'synthetic-window-turn'}};});
    if(windowSelection)await f.context.send(f.s,'Synthetic input');
    else await assert.rejects(f.context.send(f.s,'Synthetic input'),error=>error.notSent && error.retryable);
    assert.equal(f.calls.filter(call=>call.method==='turn/start').length,windowSelection?1:0);
  }
}

async function movedOnChecks() {
  // The chat's connection changed while the start reply was lost: leases still settle.
  let f = fixture();
  f.start(async () => { f.context.activeConnection = {}; throw uncertain(); });
  await assert.rejects(f.context.send(f.s, 'Synthetic input'));
  assert(f.leases.has('synthetic-directory'), 'An uncertain start keeps the project until it settles');
  await f.advance(30000);
  assert(!f.leases.has('synthetic-directory') && !f.leases.has(f.s.id) && !f.context.turnLeases.has(f.s.id), 'Leases of a moved-on chat expire');
  f = fixture();
  f.start(async () => { f.emit('turn/started'); f.context.activeConnection = {}; throw uncertain(); });
  await assert.rejects(f.context.send(f.s, 'Synthetic input'));
  assert(f.leases.has('synthetic-directory'), 'A running turn keeps the project');
  f.emit('turn/completed', 'synthetic-turn', 'failed');
  assert(!f.leases.has('synthetic-directory') && !f.leases.has(f.s.id), 'Its own completion releases the leases after the chat moved on');

  // A thread that never ran has no rollout after an app-server restart: it is replaced.
  const { resume } = require('../runtime/session-resume.cjs');
  for (const serviceMode of [false, true]) {
    const s = { id: 'synthetic-thread', items: [] };
    const deps = { serviceMode, save: async () => {}, resumeThread: async () => { throw Error('Synthetic no rollout found for thread'); } };
    if (serviceMode) { await resume(deps, s, s.id); assert.equal(s.id, null, 'Service drops an empty thread without a rollout'); }
    else { await assert.rejects(resume(deps, s, s.id), /no rollout/); assert.equal(s.id, 'synthetic-thread', 'Window resume behavior is unchanged'); }
  }
  for (const ran of [false, true]) {
    f = fixture();f.s.loaded = false;if (ran) f.s.lastStartedTurnId = 'synthetic-old-turn';
    const lost = { serviceMode: true, save: async () => {}, resumeThread: async () => { throw Object.assign(Error('Synthetic no rollout found for thread'), { code: -32600 }); } };
    f.context.resume = (s, id) => resume(lost, s, id);
    f.context.library = { migrate: async () => {} };f.context.mcpThreadConfig = () => null;
    const request = f.server.request;
    f.server.request = async (method, params, timeout) => {
      if (method === 'thread/start') { f.calls.push({ method, params }); return { thread: { id: 'synthetic-replacement', cwd: params.cwd }, model: 'synthetic-model' }; }
      if (method === 'thread/name/set') return {};
      return request(method, params, timeout);
    };
    f.start(async () => { f.emit('turn/started', 'synthetic-turn', 'inProgress', 'synthetic-replacement'); f.emit('turn/completed', 'synthetic-turn', 'completed', 'synthetic-replacement'); return { turn: { id: 'synthetic-turn' } }; });
    if (ran) { await assert.rejects(f.context.send(f.s, 'Synthetic input'), /no rollout/); assert.equal(f.s.id, 'synthetic-thread', 'A thread with turns is never silently replaced'); }
    else { await f.context.send(f.s, 'Synthetic input'); assert.equal(f.s.id, 'synthetic-replacement'); assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1); }
  }
}

async function capacityChecks() {
  const {atCapacity,createCapacityRecovery,DELAYS,CONTINUE}=require('../runtime/model-capacity.cjs');
  assert.equal(atCapacity({codexErrorInfo:'serverOverloaded',message:'Synthetic localized overload'}),true);
  assert.equal(atCapacity({codexErrorInfo:'usageLimitExceeded',message:'Selected model is at capacity.'}),false);
  assert.equal(atCapacity({codexErrorInfo:{httpConnectionFailed:{httpStatusCode:503}},message:'Synthetic transport failure'}),false);
  assert.equal(atCapacity({codexErrorInfo:'other',message:'Selected model is at capacity.'}),true);
  function setup() {
    const f=fixture();
    f.context.capacityRecovery=createCapacityRecovery(f.context);
    f.s.lastStartedTurnId='synthetic-original';
    f.fail=(id='synthetic-original',message='Selected model is at capacity. Please try a different model.')=>
      f.server.emit('notification',{method:'turn/completed',params:{threadId:f.s.id,turn:{id,status:'failed',error:{message}}}});
    f.start(async()=>{
      const id='synthetic-auto-'+f.calls.filter(c=>c.method==='turn/start').length;
      f.emit('turn/started',id,'inProgress');return {turn:{id}};
    });
    return f;
  }
  {
    const f=setup();f.s.draft='Synthetic newer draft';f.s.attachments=[{id:'synthetic-attachment'}];
    f.s.followUps=[{id:'synthetic-follow-up',text:'Synthetic queued input',attachments:[]}];
    f.fail();f.fail();assert.equal(f.timers.size,1,'Duplicate failure schedules once');
    for(let attempt=0;attempt<DELAYS.length;attempt++) {
      await f.advance(DELAYS[attempt]-1);
      assert.equal(f.calls.filter(c=>c.method==='turn/start').length,attempt);
      await f.advance(1);f.assertOwned();
      const call=f.calls.filter(c=>c.method==='turn/start').at(-1);
      assert.deepEqual(call.params.input,[{type:'text',text:CONTINUE}]);
      assert.equal(call.params.threadId,'synthetic-thread');
      assert.equal(f.s.draft,'Synthetic newer draft');assert.equal(f.s.attachments.length,1);
      assert.equal(f.s.followUps.length,1);
      f.fail(f.s.lastStartedTurnId);f.assertReleased();
    }
    await f.advance(1000000);assert.equal(f.calls.filter(c=>c.method==='turn/start').length,3);
    assert.equal(f.s.capacityRetry,null);
  }
  for(const mutate of [f=>f.context.capacityRecovery.cancel(f.s),f=>f.context.capacityRecovery.clear(),
    f=>{f.context.server={};},f=>{f.context.activeConnection={};},f=>{f.context.account={type:'chatgpt',email:'synthetic@example.test'};},
    f=>{f.context.limitsEpoch++;},f=>{f.s.id='synthetic-other';},f=>{f.s.model='synthetic-other';},
    f=>{f.s.cwd='synthetic-other-project';},f=>{f.s.prefs.access='manual';},f=>{f.s.prefs.plan=true;},
    f=>{f.context.sessions.delete(f.s.key);},f=>{f.s.lastStartedTurnId='synthetic-newer';}]) {
    const f=setup();f.fail();mutate(f);await f.advance(60000);
    assert.equal(f.calls.filter(c=>c.method==='turn/start').length,0,'Changed ownership cancels continuation');
  }
  for(const reason of ['Synthetic network failure','Usage limit exceeded']) {
    const f=setup();f.fail(undefined,reason);assert.equal(f.timers.size,0);
  }
  for(const key of ['mcpTask','preflight','stopRequested']) {
    const f=setup();f.s[key]=key==='preflight'?{enabled:true}:true;f.fail();assert.equal(f.timers.size,0);
  }
  {
    const f=setup();f.s.busy=true;f.s.turnId='synthetic-original';
    f.server.emit('notification',{method:'error',params:{threadId:f.s.id,turnId:f.s.turnId,
      willRetry:true,error:{message:'Selected model is at capacity. Please try a different model.'}}});
    assert.equal(f.timers.size,0,'CLI retry is not a terminal failure');
    assert.equal(f.s.busy,true);assert.equal(f.s.error,null);assert.equal(f.s.retrying,true);
    f.server.emit('notification',{method:'item/agentMessage/delta',params:{threadId:f.s.id,turnId:f.s.turnId,itemId:'synthetic-progress',delta:'Synthetic progress'}});
    assert.equal(f.s.retrying,false,'Real progress clears the retry indicator');
    f.server.emit('notification',{method:'error',params:{threadId:f.s.id,turnId:f.s.turnId,willRetry:true,error:{message:'Synthetic retry'}}});
    f.emit('turn/completed','synthetic-original');assert.equal(f.s.error,null);
    assert.equal(f.s.retrying,false);
    assert.equal(f.timers.size,0);
    f.emit('turn/started','synthetic-newer','inProgress');f.fail();assert.equal(f.s.busy,true,'Stale failure cannot stop a newer turn');
    assert.equal(f.timers.size,0);
  }
  {
    const f=setup();f.s.busy=true;f.s.turnId='synthetic-original';
    f.server.emit('notification',{method:'error',params:{threadId:f.s.id,turnId:'synthetic-stale',willRetry:true,error:{message:'Synthetic stale retry'}}});
    assert.notEqual(f.s.retrying,true);
    f.server.emit('notification',{method:'error',params:{threadId:f.s.id,turnId:f.s.turnId,willRetry:false,error:{message:'Synthetic terminal overload',codexErrorInfo:'serverOverloaded'}}});
    assert.equal(f.s.error,'Synthetic terminal overload');assert.equal(f.s.retrying,false);
    assert.equal(f.timers.size,0,'Terminal error alone does not prove the turn stopped');
    f.server.emit('notification',{method:'turn/completed',params:{threadId:f.s.id,turn:{id:f.s.turnId,status:'failed',error:{message:'Synthetic localized overload',codexErrorInfo:'serverOverloaded'}}}});
    assert.equal(f.s.capacityRetry.attempt,1,'Typed failure arms recovery after terminal confirmation');
    f.server.emit('disconnected','Synthetic disconnect');assert.equal(f.s.retrying,false);
    assert.equal(f.s.capacityRetry,null);
  }
  {
    const f=setup();f.fail();await f.advance(60000);
    f.emit('turn/completed',f.s.lastStartedTurnId);f.assertReleased();
    assert.equal(f.s.error,null);assert.equal(f.s.capacityRetry,null);
    f.emit('turn/started','synthetic-new-task','inProgress');f.fail('synthetic-new-task');
    assert.equal(f.s.capacityRetry.attempt,1,'A successful task resets the attempt budget');
    f.context.capacityRecovery.beforeSend(f.s,{});await f.advance(1000000);
    assert.equal(f.calls.filter(c=>c.method==='turn/start').length,1,'Manual send cancels the pending continuation');
  }
  {
    const f=setup();f.fail();f.start(async()=>{throw uncertain();});await f.advance(60000);await f.advance(1000000);
    assert.equal(f.calls.filter(c=>c.method==='turn/start').length,1,'Ambiguous continuation never replays');
    assert.equal(f.s.capacityRetry,null);
  }
  {
    const f=setup();f.fail();f.context.refreshAccount=async()=>{f.context.limitsEpoch++;return false;};
    await f.advance(60000);assert.equal(f.calls.filter(c=>c.method==='turn/start').length,0,'Recheck ownership after async preparation');
    f.assertReleased();
  }
}

async function limitChecks() {
  const {createLimitRecovery,DELAY_MS,MAX_CONTINUATIONS,MAX_TOTAL}=require('../runtime/limit-recovery.cjs');
  const {CONTINUE}=require('../runtime/model-capacity.cjs');
  const limitError={message:'Synthetic usage limit',codexErrorInfo:'usageLimitExceeded'};
  function setup({recovers=true}={}) {
    const f=fixture();f.prepared=[];
    f.context.account={type:'chatgpt',email:'synthetic-first@example.test'};
    f.context.providerClient=()=>({});
    f.context.activeConnection={id:'synthetic-companion',provider:{
      authenticate:async()=>{},
      recoversUsageLimit:()=>recovers,
      prepareTurn:async args=>{f.prepared.push(args);return f.decision?.(args) ?? null;},
      waitForReset:async()=>{f.waited=(f.waited || 0)+1;return true;},
    }};
    f.context.limitRecovery=createLimitRecovery(f.context);
    f.s.lastStartedTurnId='synthetic-original';
    f.fail=(id='synthetic-original',error=limitError)=>
      f.server.emit('notification',{method:'turn/completed',params:{threadId:f.s.id,turn:{id,status:'failed',error}}});
    f.start(async()=>{
      const id='synthetic-limit-'+f.calls.filter(c=>c.method==='turn/start').length;
      f.emit('turn/started',id,'inProgress');return {turn:{id}};
    });
    f.starts=()=>f.calls.filter(c=>c.method==='turn/start');
    return f;
  }
  {
    const f=setup();f.s.draft='Synthetic newer draft';
    f.decision=()=>{f.context.account={type:'chatgpt',email:'synthetic-second@example.test'};return {reconnected:true};};
    f.fail();f.fail();assert.equal(f.timers.size,1,'Duplicate failure schedules once');
    assert.equal(f.s.limitRetry.attempt,1);assert.equal(f.s.limitRetry.max,MAX_TOTAL);
    await f.advance(DELAY_MS-1);assert.equal(f.starts().length,0);
    await f.advance(1);f.assertOwned();
    assert.equal(f.prepared[0].usageLimitReached,true,'Companion learns which account hit the limit');
    assert.equal(f.prepared[0].automatic,true,'Companion knows nobody is waiting for a dialog');
    assert.deepEqual(f.starts()[0].params.input,[{type:'text',text:CONTINUE}]);
    assert.equal(f.starts()[0].params.threadId,'synthetic-thread','Same thread continues after an account change');
    assert.equal(f.s.draft,'Synthetic newer draft');assert.equal(f.s.limitRetry,null);
    for(let attempt=2;attempt<=MAX_CONTINUATIONS;attempt++){
      f.fail(f.s.lastStartedTurnId);f.assertReleased();await f.advance(DELAY_MS);
      assert.equal(f.starts().length,attempt);
    }
    f.fail(f.s.lastStartedTurnId);await f.advance(1000000);
    assert.equal(f.starts().length,MAX_CONTINUATIONS,'Consecutive limit failures stop automatic continuation');
    assert.equal(f.s.limitRetry,null);
  }
  // A pool can exhaust many accounts in a row: each replaced CLI restarts the stalled count, up to a hard cap.
  for(const switches of [5,MAX_TOTAL+5]) {
    const f=setup();
    const replaceServer=()=>{const next=new EventEmitter();next.request=f.server.request;f.context.server=next;return next;};
    for(let n=0;n<switches;n++) {
      f.context.limitRecovery.completed(f.s,{method:'turn/completed',params:{turn:{id:'synthetic-limited-'+n,status:'failed',error:limitError}}});
      if(!f.s.limitRetry)break;
      assert.equal(f.s.limitRetry.attempt,n+1);
      f.context.limitRecovery.cancel(f.s);replaceServer();
    }
    f.context.limitRecovery.completed(f.s,{method:'turn/completed',params:{turn:{id:'synthetic-limited-last',status:'failed',error:limitError}}});
    assert.equal(!!f.s.limitRetry,switches<MAX_TOTAL,'Account changes continue only up to the total cap');
  }
  {
    // A lost sign-in continues the same thread and is reported to recovery once, not as a quota hint.
    const unauthorized={message:'Synthetic sign-in failure',codexErrorInfo:'unauthorized'}, untyped={message:'Synthetic transport failure',codexErrorInfo:'other'};
    for(const [error,refuse] of [[unauthorized,false],[untyped,true]]) {
      const f=setup(),hints=[];f.context.activeConnection.provider.recoversAuthorization=()=>true;
      f.context.recoverConnection=async(_required,hint)=>{hints.push(hint.authorizationFailed);};
      if(refuse)f.context.limitRecovery.authorizationRefused(f.server);
      f.fail(undefined,error);
      assert.equal(f.s.limitRetry.reason,'authorization');await f.advance(DELAY_MS);
      assert.deepEqual(hints,[true]);assert.equal(f.prepared[0].usageLimitReached,undefined);
      assert.deepEqual(f.starts()[0].params.input,[{type:'text',text:CONTINUE}]);
      f.emit('turn/completed',f.s.lastStartedTurnId);await f.context.send(f.s,'Synthetic next input',[]);
      assert.deepEqual(hints,[true,false],'The failure is reported once');
    }
    const plain=setup();plain.context.activeConnection.provider.recoversAuthorization=()=>true;
    plain.fail(undefined,untyped);assert.equal(plain.timers.size,0,'An ordinary failure is never treated as a lost sign-in');
    const unsupported=setup();unsupported.fail(undefined,unauthorized);assert.equal(unsupported.timers.size,0,'Providers opt in to sign-in recovery');
  }
  {
    // An account that needs a new sign-in is replaced before anything is sent, within a bound.
    const lost=()=>Object.assign(Error('Synthetic account needs sign-in'),{accountUnavailable:true});
    for(const [failures,starts] of [[1,1],[50,0]]) {
      const f=setup(),hints=[];let logins=0;
      f.context.recoverConnection=async(_required,hint)=>{hints.push(hint.authorizationFailed);};
      f.context.activeConnection.provider.authenticate=async()=>{if(logins++<failures)throw lost();};
      const sending=f.context.send(f.s,'Synthetic manual input',[]);
      if(starts)await sending;else await assert.rejects(sending,/needs sign-in/);
      assert.equal(f.starts().length,starts);assert.equal(hints[0],false);assert(hints.slice(1).every(Boolean));assert.ok(logins<=6);
    }
    // Codex can reject the account only on its first read after a successful sign-in.
    const late=setup(),lateHints=[];let reads=0;
    late.context.recoverConnection=async(_required,hint)=>{lateHints.push(hint.authorizationFailed);};
    late.context.refreshAccount=async()=>{if(reads++<1)throw lost();return false;};
    await late.context.send(late.s,'Synthetic manual input',[]);
    assert.equal(late.starts().length,1);assert.deepEqual(lateHints,[false,true]);assert.equal(reads,2);
    // A pending mode change needs the connection too: it waits for the replacement account.
    const mode=setup(),order=[];let modeLogins=0;
    mode.context.recoverConnection=async(_required,hint)=>{order.push(hint.authorizationFailed?'replaced':'checked');};
    mode.context.connect=async()=>{if(modeLogins++<1)throw lost();order.push('connected');};
    let pendingMode=true;
    mode.context.applyPendingMode=async()=>{if(!pendingMode)return;await mode.context.connect();pendingMode=false;order.push('mode');};
    await mode.context.send(mode.s,'Synthetic manual input',[]);
    assert.deepEqual(order,['replaced','connected','connected','mode'],'The first recovery already knows about the rejection');assert.equal(mode.starts().length,1);
    // A queued message meets the rejection before send(): one recovery with the hint, no second try on the same account.
    const queued=setup(),queuedOrder=[];let queuedMode=true;
    queued.context.recoverConnection=async(_required,hint)=>{queuedOrder.push(hint.authorizationFailed);};
    queued.context.applyPendingMode=async()=>{if(!queuedMode)return;if(!queuedOrder.length){queuedOrder.push('rejected');throw lost();}queuedMode=false;queuedOrder.push('mode');};
    queued.s.followUps=[{id:'synthetic-follow-up',text:'Synthetic follow-up',attachments:[]}];
    await queued.context.drainFollowUps(queued.s);
    assert.deepEqual(queuedOrder,['rejected',true,'mode']);assert.equal(queued.starts().length,1);assert.equal(queued.s.followUps.length,0);
    // Without a rejection the mode still comes first, and its other failures stop the send.
    const ordinary=setup(),steps=[];
    ordinary.context.recoverConnection=async()=>{steps.push('checked');};
    ordinary.context.applyPendingMode=async()=>{steps.push('mode');};
    await ordinary.context.send(ordinary.s,'Synthetic manual input',[]);
    assert.deepEqual(steps.slice(0,2),['mode','checked']);
    const broken=setup();broken.context.recoverConnection=async()=>{};
    broken.context.applyPendingMode=async()=>{throw Error('Synthetic mode failure');};
    await assert.rejects(broken.context.send(broken.s,'Synthetic manual input',[]),/mode failure/);assert.equal(broken.starts().length,0);
    const f=setup();f.context.recoverConnection=async()=>{};let logins=0;
    f.context.activeConnection.provider.authenticate=async()=>{logins++;throw Error('Synthetic other failure');};
    await assert.rejects(f.context.send(f.s,'Synthetic manual input',[]),/other failure/);assert.equal(logins,1);
  }
  {
    const f=setup();f.fail();await f.advance(DELAY_MS);
    f.emit('turn/completed',f.s.lastStartedTurnId);f.assertReleased();
    f.emit('turn/started','synthetic-next-task','inProgress');f.fail('synthetic-next-task');
    assert.equal(f.s.limitRetry.attempt,1,'A successful turn resets the budget');
  }
  {
    const f=setup();delete f.s.lastStartedTurnId;f.s.turnId='synthetic-original';f.s.busy=true;
    f.fail();await f.advance(DELAY_MS);
    assert.equal(f.starts().length,1,'A restored running turn continues without observing its start event');
  }
  {
    const f=setup();f.context.taskDirectory.canonical=value=>value.toLowerCase();
    f.decision=()=>{f.s.cwd=f.s.cwd.toUpperCase();};
    f.fail();await f.advance(DELAY_MS);
    assert.equal(f.starts().length,1,'Equivalent directory spelling after a handoff preserves ownership');
  }
  {
    const f=setup({recovers:false});f.fail();assert.equal(f.timers.size,0,'No continuation without a companion that can switch');
    await f.context.send(f.s,'Synthetic manual input',[]);
    assert.equal(f.prepared[0].usageLimitReached,true,'Manual send still reports the limit once');
    f.emit('turn/completed',f.s.lastStartedTurnId);
    await f.context.send(f.s,'Synthetic second input',[]);
    assert.equal(f.prepared[1].usageLimitReached,undefined,'Evidence is consumed once');
  }
  {
    const f=setup({recovers:false});f.fail();
    f.context.account={type:'chatgpt',email:'synthetic-second@example.test'};
    await f.context.send(f.s,'Synthetic manual input',[]);
    assert.equal(f.prepared[0].usageLimitReached,undefined,'Evidence never moves to a different account');
  }
  for(const [reason,mutate] of [['expired',f=>{f.fail();return f.advance(1800000);}],
    ['CLI replaced',f=>{f.context.server={};f.fail();f.context.server=f.server;}],
    ['later success',f=>{f.fail();f.emit('turn/started','synthetic-other-turn','inProgress');f.s.turnStartedAt=1;f.emit('turn/completed','synthetic-other-turn');}]]) {
    const f=setup({recovers:false});await mutate(f);
    await f.context.send(f.s,'Synthetic manual input',[]);
    assert.equal(f.prepared[0].usageLimitReached,undefined,'Stale evidence is not reported: '+reason);
  }
  {
    const f=setup();f.fail(undefined,{message:'Synthetic overload',codexErrorInfo:'serverOverloaded'});
    f.fail(undefined,{message:'Usage limit text without a typed code'});
    assert.equal(f.timers.size,0,'Only the typed usage-limit code arms recovery');
  }
  for(const key of ['mcpTask','preflight','stopRequested']) {
    const f=setup();f.s[key]=key==='preflight'?{enabled:true}:true;f.fail();assert.equal(f.timers.size,0);
  }
  {
    const f=setup();f.context.activeConnection.provider.recoversUsageLimit=()=>{throw Error('Synthetic companion failure');};
    f.fail();assert.equal(f.timers.size,0);assert.equal(f.s.busy,false);
  }
  {
    // A parallel task that was already running succeeds; that does not disprove the limit.
    const f=setup({recovers:false}),other={key:'synthetic-other-session',id:'synthetic-other-thread',busy:true,turnId:'synthetic-other-turn',
      turnStartedAt:-1,prefs:{},items:[],followUps:[],attachments:[]};
    f.context.sessions.set(other.key,other);f.fail();
    f.context.limitRecovery.completed(other,{method:'turn/completed',params:{turn:{id:'synthetic-other-turn',status:'completed'}}});
    await f.context.send(f.s,'Synthetic manual input',[]);
    assert.equal(f.prepared[0].usageLimitReached,true);
  }
  {
    // Alternating overload and limit failures share no reset: both budgets stay bounded.
    const f=setup();f.context.capacityRecovery=require('../runtime/model-capacity.cjs').createCapacityRecovery(f.context);
    const overload={message:'Synthetic overload',codexErrorInfo:'serverOverloaded'};
    for(let round=0;round<6;round++){f.fail(f.s.lastStartedTurnId,round%2?overload:limitError);await f.advance(300000);}
    assert.ok(f.starts().length<=MAX_CONTINUATIONS+3,'Automatic continuations stop');
  }
  for(const mutate of [f=>f.context.limitRecovery.cancel(f.s),f=>{f.context.activeConnection={...f.context.activeConnection,id:'synthetic-other'};},
    f=>{f.s.id='synthetic-other';},f=>{f.s.model='synthetic-other';},f=>{f.context.sessions.delete(f.s.key);},
    f=>{f.s.lastStartedTurnId='synthetic-newer';},f=>{f.s.panel=null;}]) {
    const f=setup();f.fail();mutate(f);await f.advance(DELAY_MS);
    assert.equal(f.starts().length,0,'Changed ownership cancels continuation');
  }
  for(const [field,reason,value] of [['cwd','directory','synthetic-other-project'],['model','model','synthetic-other-model'],
    ['lastStartedTurnId','turn','synthetic-newer-turn']]) {
    const f=setup();f.fail();f.s[field]=value;await f.advance(DELAY_MS);
    assert.equal(f.starts().length,0,'A genuinely different owner still cancels');
    assert.ok(f.s.error.endsWith('['+reason+']'),'Only a fixed guard name is displayed');
    assert.ok(!f.s.error.includes(value),'Changed values never enter the error');
  }
  {
    const f=setup();f.fail();await f.context.send(f.s,'Synthetic manual input',[]);
    await f.advance(1000000);assert.equal(f.starts().length,1,'Manual send replaces the pending continuation');
    assert.deepEqual(f.starts()[0].params.input,[{type:'text',text:'Synthetic manual input'}]);
  }
  {
    // Parallel tasks hit the same limit: switch only after every task is idle.
    const f=setup(),other={key:'synthetic-other-session',sendingTask:true,prefs:{}};
    f.context.sessions.set(other.key,other);f.fail();
    await f.advance(DELAY_MS*3);assert.equal(f.starts().length,0);assert.equal(f.prepared.length,0);
    other.sendingTask=false;await f.advance(DELAY_MS);assert.equal(f.starts().length,1);
  }
  {
    // A running task refuses the account change itself; the continuation retries until it ends.
    const f=setup(),other={key:'synthetic-other-session',busy:true,prefs:{}};
    f.context.sessions.set(other.key,other);
    f.decision=()=>{if(other.busy)throw Object.assign(Error('Synthetic active task'),{retryable:true});return null;};
    f.fail();await f.advance(DELAY_MS*3);assert.equal(f.starts().length,0);
    other.busy=false;await f.advance(60000);assert.equal(f.starts().length,1);
  }
  {
    let refusals=2;
    const f=setup();f.decision=()=>{if(refusals-->0)throw Object.assign(Error('Synthetic busy connection'),{retryable:true});return null;};
    f.fail();await f.advance(DELAY_MS);assert.equal(f.starts().length,0);
    assert.equal(f.s.limitRetry.attempt,1,'A refused preparation keeps waiting visibly');
    await f.advance(DELAY_MS*3);assert.equal(f.starts().length,1);
    assert.equal(f.prepared.filter(row=>row.usageLimitReached).length,1,'The limit is reported once across retries');
  }
  {
    // A chat or model list that stays unreadable ends the continuation long before the busy limit.
    let attempts=0;
    const f=setup();f.decision=()=>{attempts++;throw Object.assign(Error('Synthetic empty catalog'),{code:'MODEL_CATALOG_EMPTY',retryable:true});};
    f.fail();await f.advance(1000000);
    assert.equal(attempts,6);assert.equal(f.starts().length,0);assert.equal(f.s.error,'Synthetic empty catalog');assert.equal(f.s.limitRetry,null);
  }
  {
    const f=setup();let waits=1;f.decision=()=>waits-->0?{waitUntil:1}:null;
    f.fail();await f.advance(DELAY_MS);
    assert.equal(f.waited,1);assert.equal(f.starts().length,1,'A chosen reset wait continues afterwards');
  }
  {
    const f=setup();f.decision=()=>{throw Error('Synthetic cancelled choice');};
    f.fail();await f.advance(DELAY_MS);await f.advance(1000000);
    assert.equal(f.starts().length,0);assert.equal(f.s.error,'Synthetic cancelled choice');assert.equal(f.s.limitRetry,null);
  }
  {
    const f=setup();f.fail();f.start(async()=>{throw uncertain();});await f.advance(DELAY_MS);await f.advance(1000000);
    assert.equal(f.starts().length,1,'Ambiguous continuation never replays');
  }
}

(async () => {
  await limitChecks();
  {
    const f=fixture(),rows=[];
    f.context.account={type:'chatgpt',email:'synthetic@example.test'};
    f.context.turnDiagnostics=require('../runtime/turn-diagnostics.cjs').createTurnDiagnostics({now:()=>1000,write:row=>rows.push(row)});
    f.start(async()=>{
      f.emit('turn/started','synthetic-diagnostic-1','inProgress');
      f.server.emit('notification',{method:'turn/completed',params:{threadId:f.s.id,turn:{id:'synthetic-diagnostic-1',status:'failed',error:{message:'Synthetic ignored service text',codexErrorInfo:'serverOverloaded'}}}});
      return {turn:{id:'synthetic-diagnostic-1'}};
    });
    await f.context.send(f.s,'Synthetic diagnostic input',[]);
    assert.equal(rows.length,1);assert.equal(rows[0].category,'serverOverloaded');assert.equal(rows[0].transition,'first');
    f.context.account={type:'chatgpt',email:'synthetic-second@example.test'};
    f.start(async()=>{f.emit('turn/started','synthetic-diagnostic-2','inProgress');f.emit('turn/completed','synthetic-diagnostic-2');return {turn:{id:'synthetic-diagnostic-2'}};});
    await f.context.send(f.s,'Synthetic continuation',[]);
    assert.equal(rows[1].transition,'account_changed');assert.equal(rows[1].status,'completed');
    assert.equal(f.calls.filter(row=>row.method==='turn/start').length,2,'Diagnostics do not dispatch or replay model input');
  }
  await capacityChecks();
  {
    const f=fixture(),rows=[];
    f.s.lastStartedTurnId='synthetic-previous';
    f.context.turnDiagnostics=require('../runtime/turn-diagnostics.cjs').createTurnDiagnostics({write:row=>rows.push(row)});
    f.start(async()=>{
      f.emit('turn/started','synthetic-older','inProgress');
      f.server.emit('notification',{method:'turn/completed',params:{threadId:f.s.id,turn:{id:'synthetic-older',status:'failed',error:{codexErrorInfo:'serverOverloaded'}}}});
      assert.equal(rows.length,0);
      f.emit('turn/started','synthetic-current','inProgress');
      f.emit('turn/completed','synthetic-current');
      return {turn:{id:'synthetic-current'}};
    });
    await f.context.send(f.s,'Synthetic late notification diagnostic',[]);
    assert.equal(rows.length,1);assert.equal(rows[0].status,'completed');assert.equal(rows[0].category,'none');
  }
  await rotatedDraftChecks();await transportChecks();await sendChecks();await steerChecks();await queueChecks();await movedOnChecks();
  console.log('Send/queue: uncertain start reconciliation and leases, no follow-up replay, transactional enqueue passed.');
})().catch(error => { console.error(error);process.exitCode = 1; });
