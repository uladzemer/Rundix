// Synthetic connection lifecycle only: no CLI sign-in or real account is used.
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createSessionCore}=require('../runtime/session-core.cjs');
const {CONTINUE}=require('../runtime/model-capacity.cjs');
const tick=()=>new Promise(setImmediate);
async function until(check){for(let n=0;n<200;n++){if(check())return;await tick();}assert.fail('Synthetic handoff did not settle');}
async function main(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-handoff-synthetic-'));
 const transports=[],timers=new Map(),values=new Map(),calls=[];
 let core,s,account=1,now=100000,sequence=0,releaseLimits,failStart=false,blockExit=false,writerBusy=false;
 let latest={id:'synthetic-original',status:'failed',error:{codexErrorInfo:'usageLimitExceeded',message:'Synthetic limit'}};
 const model={model:'synthetic-model',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'}]};
 class SyntheticTransport extends EventEmitter{
  constructor(){super();this.number=transports.length+1;this.exited=new Promise(resolve=>{this.close=()=>{this.closed=true;resolve();};});transports.push(this);}
  async start(){if(failStart){this.emit('disconnected','Synthetic startup failure');throw Error('Synthetic startup failure');}return this;}
  dispose(){this.stopped=true;this.removeAllListeners();}
  async waitForExit(){if(blockExit)throw Object.assign(Error('Synthetic exit deadline'),{code:'CLI_EXIT_PENDING',retryable:true});await this.exited;}
  async request(method,params){
   calls.push({server:this.number,method,params});
   if(method==='thread/unsubscribe' || method==='turn/interrupt')return {};
   if(method==='account/read')return {account:{type:'chatgpt',email:'synthetic-'+account+'@example.test'}};
   if(method==='account/rateLimits/read'){
    if(this.number===2)await new Promise(resolve=>{releaseLimits=resolve;});
    return {rateLimits:{primary:{usedPercent:account===1?100:20,windowDurationMins:300}}};
   }
   if(method==='model/list')return {data:[model]};
   if(method==='config/read')return {config:{model:model.model,model_reasoning_effort:'medium'}};
   if(method==='thread/turns/list')return {data:[writerBusy?{id:'synthetic-retiring-writer',status:'inProgress'}:latest]};
   if(method==='thread/items/list')return {data:[]};
   if(method==='thread/resume')return {thread:{name:'Synthetic chat',cwd:root,status:{type:'idle'}},model:'synthetic-historical-model',reasoningEffort:'low',serviceTier:'fast'};
   if(method==='turn/start'){
    const turn={id:'synthetic-continuation',status:'inProgress'};
    this.emit('notification',{method:'turn/started',params:{threadId:s.id,turn}});
    return {turn};
   }
   throw Error('Unexpected synthetic method: '+method);
  }
 }
 const noop=()=>{};
 const host={paths:{storage:path.join(root,'storage')},workspaceState:{get:(k,d)=>values.get(k)??d,update:async(k,v)=>values.set(k,v)},
  settings:(_k,d)=>d,trusted:()=>true,logger:noop,events:{changed:noop,sessionChanged:noop,treeChanged:noop,notify:noop,completed:noop},
  hasChat:()=>true,isActive:()=>true,activeSession:()=>s,openChat:noop,loadSelected:noop,defaultDirectory:()=>root,editorSelection:()=>null,
  activateConnectionOwner:noop,resolveCli:async()=>path.join(root,'synthetic-cli.exe'),checkCliUpdates:noop,cliCheckPending:()=>true,
  acceptCli:noop,clearProjectFiles:noop,applyPendingMode:async()=>{},taskSessions:()=>null,createTransport:SyntheticTransport,
  clock:{now:()=>now,setTimeout:(fn,ms)=>{const id=++sequence;timers.set(id,{fn,ms});return id;},clearTimeout:id=>timers.delete(id)}};
 const provider={id:'synthetic-companion',label:'Synthetic connection',configure:noop,authenticate:async()=>{},recoversUsageLimit:()=>true,
  async prepareTurn(args){if(args.usageLimitReached){args.assertCanChange();account=2;await args.reconnect();}}};
 const starts=()=>calls.filter(row=>row.method==='turn/start');
 try{
  core=createSessionCore(host);core.connections.register('synthetic.connection',provider);core.connections.select(provider.id);
  s=core.createSession({key:'synthetic-session',saved:{id:'synthetic-thread',loaded:true,model:model.model,effort:'medium',
   lastStartedTurnId:latest.id,busy:true,turnId:latest.id,draft:'Synthetic newer draft',followUps:[{id:'synthetic-queued',text:'Synthetic queued input',attachments:[]}]}});
  await core.connect();await core.refreshLimits();
  transports[0].emit('notification',{method:'turn/completed',params:{threadId:s.id,turn:latest}});
  assert.equal(s.busy,false);assert.equal(timers.size,1);
  const timer=timers.entries().next().value;timers.delete(timer[0]);now+=timer[1].ms;timer[1].fn();
  await until(()=>transports[0].stopped);
  assert.equal(transports.length,1,'A requested stop must not start a replacement before exit');
  assert.equal(starts().length,0);
  transports[0].close();await until(()=>releaseLimits);
  assert.equal(transports.length,2);assert.equal(starts().length,0,'Fresh limits must finish before reconnect returns to preparation');
  // The previous writer may still appear in a saved snapshot. It must refuse
  // once without latching local busy forever and blocking all later retries.
  writerBusy=true;releaseLimits();await until(()=>s.limitRetry?.delaySeconds===5);
  assert.equal(s.busy,false);assert.equal(s.turnId,null);assert.equal(starts().length,0);
  writerBusy=false;
  const retry=timers.entries().next().value;timers.delete(retry[0]);now+=retry[1].ms;retry[1].fn();
  // The second preparation refreshes limits too.
  const priorRelease=releaseLimits;await until(()=>releaseLimits!==priorRelease);releaseLimits();await until(()=>{if(!s.limitRetry && s.error)throw Error(s.error);return starts().length===1 && !s.sendingTask;});
  assert.equal(starts()[0].server,2);assert.equal(starts()[0].params.threadId,'synthetic-thread');
  assert.deepEqual(starts()[0].params.input,[{type:'text',text:CONTINUE}]);
  assert.equal(starts()[0].params.model,model.model,'Historical model must not replace the next-turn selection');
  assert.equal(s.model,model.model);assert.equal(s.effort,'medium');
  assert.notEqual(s.prefs.fast,true,'Historical tier must not enable Fast during recovery');
  assert.equal(s.draft,'Synthetic newer draft');assert.equal(s.followUps.length,1);assert.equal(s.limitRetry,null);
  latest={id:'synthetic-continuation',status:'completed'};
  // Prevent normal FIFO draining so this test isolates connection recovery.
  s.queuePaused=true;
  transports[1].emit('notification',{method:'turn/completed',params:{threadId:s.id,turn:latest}});
  await tick();
  // A bounded stop failure retains its process fence across manual retries.
  blockExit=true;
  await assert.rejects(core.withLocalSignIn(()=>core.resetConnection()),{code:'CLI_EXIT_PENDING'});
  assert.equal(transports.length,2);assert.equal(core.state.authBusy,false);
  blockExit=false;
  const reconnect=core.withLocalSignIn(()=>core.resetConnection());
  await tick();assert.equal(transports.length,2);
  transports[1].close();await reconnect;
  assert.equal(transports.length,3);assert.equal(s.loaded,false);assert.equal(s.draft,'Synthetic newer draft');
  // Failed startup is also retired before a later connect may create a CLI.
  transports[2].close();failStart=true;
  await assert.rejects(core.resetConnection(),/Synthetic startup failure/);
  assert.equal(transports.length,4);assert.equal(transports[3].stopped,true);
  failStart=false;const next=core.connect();await tick();assert.equal(transports.length,4);
  transports[3].close();await next;assert.equal(transports.length,5);
  // A stopped attempt waiting for exit must not create a client or clear the
  // replacement attempt's connecting/starting state when it resumes later.
  core.stopAccountServer();
  const oldAttempt=assert.rejects(core.connect(),/attempt was replaced/);
  core.stopAccountServer();const replacement=core.connect();
  transports[4].close();await oldAttempt;await replacement;
  assert.equal(transports.length,6);assert.equal(core.state.server,transports[5]);
  assert.equal(transports[5].stopped,undefined);assert.equal(core.state.connectionStarting,false);
  assert.equal(await core.connect(),transports[5]);
  // Idle status refresh performs provider recovery under the credential lease,
  // replacing an already-authenticated CLI without reloading the window.
  let recoveries=0;
  provider.recoverConnection=async({assertCanChange})=>{
    assert.equal(core.state.authBusy,true);
    assertCanChange();recoveries++;account=3;return true;
  };
  const refresh=core.refreshAccountStatus();
  await until(()=>transports[5].stopped);
  transports[5].close();await refresh;
  assert.equal(transports.length,7);assert.equal(recoveries,1);
  assert.equal(core.state.account.email,'synthetic-3@example.test');
  assert.equal(core.state.limits.error,false);assert.equal(core.state.limits.loading,false);
  assert.equal(core.state.authBusy,false);assert.equal(s.draft,'Synthetic newer draft');
  // A busy task still permits ordinary status reads, never account recovery.
  s.busy=true;await core.refreshAccountStatus();s.busy=false;
  assert.equal(recoveries,1);assert.equal(transports.length,7);
  core.stopAccountServer();transports[6].close();core.state.activeConnection=null;
  assert.equal(core.connections.supportsRecovery(),true,'Cold recovery depends on persisted selection, not an old CLI');
  await core.refreshAccountStatus();
  assert.equal(transports.length,8);assert.equal(recoveries,2);
  // Another window's running turn blocks an account change unless the provider keeps selection per window.
  const otherWindowTurn=core.store.acquire('synthetic-other-window-turn');
  try{
   await assert.rejects(core.withLocalSignIn(async()=>{}));assert.equal(core.state.authBusy,false);
   provider.windowSelection=true;
   assert.equal(await core.withLocalSignIn(async()=>'changed'),'changed');
   await assert.rejects(core.withLocalSignIn(async()=>{}, {exclusive:true}));
   s.busy=true;await assert.rejects(core.withLocalSignIn(async()=>{}));s.busy=false;
   assert.equal(core.state.authBusy,false);
  }finally{otherWindowTurn();delete provider.windowSelection;}
  // The ordinary MCP connection remains live while this chat pins another client.
  const mainClient=core.state.server, bindings=[];
  const mcp=core.createSession({key:'synthetic-task',saved:{id:'synthetic-task-thread',mcpTask:true,busy:true,turnId:'synthetic-task-turn'}});
  provider.readMenu=async()=>({title:'Synthetic',items:[{id:'second',label:'Second',chatSelection:true},{id:'third',label:'Third',chatSelection:true}]});
  provider.runMenuAction=()=>assert.fail('Must not switch the window');
  provider.bindChat=id=>({authenticate(){bindings.push(id);}});
  const menu=core.connections.menu;
  await menu.refresh();
  const revision=menu.snapshot().revision;
  assert.throws(()=>core.chats.choose(mcp,revision,'second'));
  await assert.rejects(menu.run(revision,'second'));
  s.busy=true;
  core.chats.choose(s,revision,'second');
  assert.throws(()=>core.chats.choose(s,revision,'third'));
  assert.equal(core.chats.current(s),core);
  assert.equal(core.chats.current(mcp),core);
  s.loaded=true;s.queuePaused=false;s.followUps=[];s.stopRequested=false;s.turnId='synthetic-before-switch';
  await core.save(s);
  await core.queueFollowUp(s,'Synthetic manual turn',[]);
  assert.equal(bindings.length,0);
  mainClient.emit('notification',{method:'turn/completed',params:{threadId:s.id,turn:{id:s.turnId,status:'completed'}}});
  await until(()=>!s.followUpSending);
  assert.equal(s.error || null,null);
  assert.equal(s.followUps.length,0);
  const chat=core.chats.current(s);
  assert.notEqual(chat,core);
  assert.ok(bindings.length && bindings.every(id=>id==='second'));
  assert.equal(starts().at(-1).server,chat.state.server.number);
  assert.equal(core.state.server,mainClient);assert.ok(!mainClient.stopped && mcp.busy && s.busy);
  await menu.refresh();core.chats.choose(s,menu.snapshot().revision,'third');
  await core.chats.current(s).stop(s);
  assert.equal(calls.at(-1).method,'turn/interrupt');assert.equal(calls.at(-1).server,chat.state.server.number);
  chat.state.server.emit('notification',{method:'turn/completed',params:{threadId:s.id,turn:{id:s.turnId,status:'interrupted'}}});
  assert.ok(!s.busy && mcp.busy);
  provider.bindChat=()=>{throw Error('Synthetic unavailable');};
  const before=starts().length;
  await assert.rejects(core.send(s,'Synthetic draft'),/Synthetic unavailable/);
  assert.equal(starts().length,before);assert.equal(core.chats.current(s),chat);
  const pending=core.createSession({key:'synthetic-pending'});
  await menu.refresh();core.chats.choose(pending,menu.snapshot().revision,'second');
  await menu.refresh();
  assert.equal(core.chats.display(pending).menu.items[0].checked,true);
  core.chats.dispose();
  assert.equal(core.chats.display(pending).menu.items[0].checked,false);
  console.log('PASS handoff: per-window selection barrier, confirmed exit, fresh quotas, transient writer retry, same-thread continuation, preserved draft/FIFO, stop deadline and startup failure recovery.');
 }finally{
  core?.stopAccountServer();for(const client of transports)client.close();
  if(core)await core.library.queue;
  assert.equal(path.dirname(root),os.tmpdir());assert(path.basename(root).startsWith('rundix-handoff-synthetic-'));
  fs.rmSync(root,{recursive:true,force:true});
 }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
