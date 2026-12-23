const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {executor,report}=require('../runtime/mcp-executor.cjs');
const {SessionStore}=require('../runtime/store.cjs');
const {canonical,reserve,acquire}=require('../runtime/task-directory.cjs');
async function rotationCheckpointChecks(project) {
 const connection={id:'synthetic-pool',owner:'synthetic.owner',revision:'synthetic-revision'};
 const s={key:'synthetic-rotation-session',id:'synthetic-rotation-chat',loaded:true,cwd:project,items:[],draft:''};
 const task={taskId:'synthetic-rotation-task',sessionKey:s.key,projectDirectory:project,connection};
 let attempts=0,acknowledged=0;
 const adapter=executor({connections:{selection:()=>connection,resolve:async()=>({...connection,provider:{}})},
  sessions:new Map([[s.key,s]]),store:{},save:async()=>{},alive:()=>true,pending:new Map(),
  send:async()=>{
   if(++attempts===1)throw Object.assign(Error('Synthetic rotation pending'),{retryable:true,notSent:true});
   return {turnId:'synthetic-rotation-turn'};
  },sent:()=>{acknowledged++;}});
 await assert.rejects(()=>adapter.start(task,'Synthetic rotation clarification'),error=>error.retryable);
 assert.equal(s.draft,'Synthetic rotation clarification','Unsent continuation remains recoverable');
 await assert.rejects(()=>adapter.start(task,'Synthetic rotation clarification',()=>{
  if(task.turnId)throw Error('Synthetic checkpoint failure');
 }),/Synthetic checkpoint failure/);
 assert.equal(s.draft,'','Accepted continuation is consumed even when the following checkpoint fails');
 assert.equal(acknowledged,1,'The composer receives confirmation before checkpoint failure');
}
// A chat restored after a window reload can meet a rejected account before send() runs.
async function rejectedAccountChecks(project) {
 const connection={id:'synthetic-pool',owner:'synthetic.owner',revision:'synthetic-revision'};
 for(const [failures,busy,lostTwice] of [[1,false],[50,false],[1,true],[1,false,true]]) {
  const s={key:'synthetic-rejected-session',id:'synthetic-rejected-chat',loaded:false,cwd:project,items:[],draft:''};
  const task={taskId:'synthetic-rejected-task',sessionKey:s.key,projectDirectory:project,connection};
  let resumes=0,recoveries=0,sends=0;
  const adapter=executor({connections:{selection:()=>connection,resolve:async()=>({...connection,provider:{}})},
   sessions:new Map([[s.key,s]]),store:{},save:async()=>{},alive:()=>true,pending:new Map(),
   resume:async()=>{if(resumes++<failures)throw Object.assign(Error('Synthetic rejected account'),{accountUnavailable:true});s.loaded=true;},
   recoverAccount:async required=>{assert.equal(required,connection);recoveries++;if(lostTwice && recoveries===1)throw Object.assign(Error('Synthetic next rejected account'),{accountUnavailable:true});if(busy)throw Object.assign(Error('Synthetic busy chat'),{retryable:true});},
   send:async()=>{sends++;return {turnId:'synthetic-rejected-turn'};}});
  const started=adapter.start(task,'Synthetic continuation');
  if(failures===1 && !busy)await started;
  else await assert.rejects(started,error=>error.notSent===true && (!!error.retryable)===busy);
  assert.equal(recoveries,lostTwice?2:failures===1?1:5);assert.equal(sends,failures===1 && !busy?1:0);
 }
}
// Status polling and cancelling restore an unloaded chat through the same replacement.
async function rejectedStatusChecks(project) {
 const connection={id:'synthetic-pool',owner:'synthetic.owner',revision:'synthetic-revision'};
 const setup=(failures,recover=async()=>{})=>{
  const s={key:'synthetic-status-session',id:'synthetic-status-chat',loaded:false,cwd:project,items:[],lastTurnStatus:'completed'};
  const task={taskId:'synthetic-status-task',sessionKey:s.key,projectDirectory:project,connection,needsReconcile:true},f={s,task,resumes:0,recoveries:0,stops:0};
  f.adapter=executor({connections:{selection:()=>connection},sessions:new Map([[s.key,s]]),store:{},save:async()=>{},alive:()=>true,pending:new Map(),
   resume:async()=>{if(f.resumes++<failures)throw Object.assign(Error('Synthetic rejected account'),{accountUnavailable:true});s.loaded=true;},
   recoverAccount:async()=>{f.recoveries++;await recover(f);},handle:async()=>{f.stops++;}});
  return f;
 };
 const status=setup(1),result=await status.adapter.status(status.task);
 assert.equal(result.done,true);assert.equal(result.failed,false);assert.equal(status.recoveries,1);assert.equal(status.task.needsReconcile,false);
 const cancel=setup(1);cancel.task.cancelRequested=true;await cancel.adapter.cancel(cancel.task);
 assert.equal(cancel.recoveries,1,'A requested cancellation does not prevent the recovery it needs');assert.equal(cancel.stops,1);
 // The task was continued while its cancellation was still restoring the chat.
 const late=setup(1,async f=>{f.task.cancelRequested=false;});late.task.cancelRequested=true;
 await late.adapter.cancel(late.task);assert.equal(late.stops,0,'An overtaken cancellation cannot interrupt the next run');
 let busy=true;
 const waiting=setup(2,async()=>{if(busy)throw Object.assign(Error('Synthetic busy chat'),{retryable:true});});
 assert.equal((await waiting.adapter.status(waiting.task)).done,false,'A busy chat postpones the check instead of failing the task');
 assert.equal(waiting.task.needsReconcile,true);busy=false;
 assert.equal((await waiting.adapter.status(waiting.task)).done,true);
 const empty=setup(Infinity);
 await assert.rejects(empty.adapter.status(empty.task),/rejected account/);assert.equal(empty.recoveries,5);
 await assert.rejects(empty.adapter.status(empty.task),/rejected account/);assert.equal(empty.recoveries,5,'Polling does not press an exhausted connection');
}
async function hostSendChecks(project,store) {
 const turns=[],turnLeases=new Map();let complete=true,lostReply=false;
 const noop=async()=>{};
 const context={authBusy:false,store,taskDirectory:require('../runtime/task-directory.cjs'),cwd:()=>project,
  locale:{t:text=>text},trusted:()=>true,hasChat:s=>!!s.panel,syncExternal:noop,applyPendingMode:noop,connect:noop,
  accountReadRevision:1,activeConnection:{},connections:{assertCurrent(){}},refreshAccount:async()=>false,account:{},
  limits:{updatedAt:Date.now(),buckets:[{id:'codex',windows:[{remaining:100}]}]},limitsRequest:null,refreshLimits:noop,refreshCatalog:noop,catalogUpdatedAt:Date.now(),
  updateDraftModel(){},resume:noop,
  catalog:['synthetic-default','synthetic-other'].map(model=>({model,supportedReasoningEfforts:['low','medium','high'].map(reasoningEffort=>({reasoningEffort}))})),
  preflight:{preparing:()=>false},modes:{current:()=>({id:'workspace'}),policy:()=>({})},
  speed:{effectiveTier:(_,fast)=>fast?'fast':'default'},buildInput:text=>[{type:'text',text}],turnLeases,publish(){},
  server:{request:async(method,params)=>{
   // An uncertain start is reconciled by listing turns; the synthetic turn already finished.
   if(method==='thread/turns/list')return {data:[{id:'synthetic-host-turn-'+turns.length,status:'completed'}]};
   assert.equal(method,'turn/start');turns.push(params);
   if(lostReply)throw Error('Synthetic accepted turn response lost');
   if(complete){s.busy=false;s.turnId=null;turnLeases.get(s.id)?.();turnLeases.delete(s.id);}
   return {turn:{id:'synthetic-host-turn-'+turns.length}};
  }},
 };
 const send=(...args)=>require('../runtime/send-queue.cjs').send(context,...args);
 const s={id:'synthetic-host-chat',cwd:project,loaded:true,busy:false,model:'synthetic-default',effort:'low',prefs:{fast:true},attachments:[],items:[]};
 const result=await send(s,'Synthetic effort-only host input',[],{modelSelection:{effort:'high'},includeIde:false});
 assert.deepEqual(s.lastSelection,{model:'synthetic-default',displayName:'synthetic-default',effort:'high',turnId:'synthetic-host-turn-1'});
 assert.equal(s.effort,'low','Recording does not change the next-turn composer effort');
 assert.equal(result.turnId,'synthetic-host-turn-1','Host returns accepted turn ID even if it already completed');
 assert.equal(s.turnId,null);
 assert.equal(turns[0].model,'synthetic-default');assert.equal(turns[0].effort,'high');
 assert.equal(turns[0].collaborationMode.settings.reasoning_effort,'high');assert.equal(turns[0].serviceTierForTurn,'fast');
 await send(s,'Synthetic defaults',[],{includeIde:false});
 assert.equal(turns[1].effort,'low');assert.equal(turns[1].model,'synthetic-default');
 const ordinaryInstructions=turns[1].collaborationMode.settings.developer_instructions;
 assert.match(ordinaryInstructions,/ask a concise structured quiz using request_user_input or request_user_input_async/);
 assert.doesNotMatch(ordinaryInstructions,/automated agent client/);
 await send(s,'Synthetic explicit model',[],{modelSelection:{model:'synthetic-other',effort:'medium',fast:false},includeIde:false});
 assert.deepEqual(s.lastSelection,{model:'synthetic-other',displayName:'synthetic-other',effort:'medium',turnId:'synthetic-host-turn-3'});
 assert.equal(turns[2].model,'synthetic-other');assert.equal(turns[2].effort,'medium');assert.equal(turns[2].serviceTierForTurn,'default');

 complete=false;
 const task={taskId:'synthetic-host-task',sessionKey:'synthetic-host-session',projectDirectory:project,connection:{id:'synthetic-pool'}};
 const adapter=executor({connections:{selection:()=>task.connection,resolve:async()=>({...task.connection,provider:{}})},sessions:new Map([[task.sessionKey,s]]),store,
  send:(session,text,attached,options)=>send(session,text,attached,{...options,requiredConnection:undefined}),
  create(){throw Error('Unexpected creation');},pending:new Map(),save:noop,alive:()=>true});
 await assert.rejects(()=>adapter.start(task,'Synthetic checkpoint failure',()=>{if(task.turnId)throw Error('Synthetic persistence failure');}),/Synthetic persistence failure/);
 assert.equal(task.turnId,'synthetic-host-turn-4');assert.equal(s.busy,true,'Post-send checkpoint failure must preserve the active host turn');
 assert.equal(s.draft,'','Confirmed input is consumed before a post-send checkpoint can fail');
 const agentInstructions=turns[3].collaborationMode.settings.developer_instructions;
 assert.match(agentInstructions,/requester is an automated agent client/);
 assert.match(agentInstructions,/Decide routine implementation details yourself/);
 assert.match(agentInstructions,/blocking request_user_input tool with concise options/);
 assert.match(agentInstructions,/recommended option first/);
 assert.match(agentInstructions,/Never use request_user_input_async and never wait for a human/);
 assert.throws(()=>acquire(store,project), 'Accepted turn retains its directory lease after checkpoint failure');
 turnLeases.get(s.id)();turnLeases.delete(s.id);
 s.busy=false;complete=true;
 await send(s,'Synthetic directory-only routing',[],{projectDirectory:project,includeIde:false});
 assert.equal(turns.at(-1).collaborationMode.settings.developer_instructions,agentInstructions);
 await send(s,'Synthetic task-only routing',[],{taskId:task.taskId,includeIde:false});
 assert.equal(turns.at(-1).collaborationMode.settings.developer_instructions,agentInstructions);
 await send(s,'Synthetic ordinary chat after MCP',[],{includeIde:false});
 assert.equal(turns.at(-1).collaborationMode.settings.developer_instructions,ordinaryInstructions);
 // send() itself marks failures before turn/start as notSent, including failures inside send preparation.
 const wrapped=send;
 const count=turns.length;
 for(const stage of ['authenticate','prepareTurn','model','lease']){
   context.activeConnection={provider:{authenticate:async()=>{if(stage==='authenticate')throw Error('Synthetic authentication refusal');},
     prepareTurn:async()=>{if(stage==='prepareTurn')throw Error('Synthetic preparation refusal');}}};
   const model=s.model;if(stage==='model')s.model='synthetic-unavailable-model';
   const acquire=store.acquire.bind(store);if(stage==='lease')store.acquire=key=>{if(key===s.id)throw Error('Synthetic session lease conflict');return acquire(key);};
   await assert.rejects(()=>wrapped(s,'Synthetic preparation failure',[],{includeIde:false}),error=>error.notSent===true);
   store.acquire=acquire;s.model=model;
   assert.equal(turns.length,count);
 }
 context.activeConnection={};lostReply=true;
 await assert.rejects(()=>wrapped(s,'Synthetic accepted lost reply',[],{includeIde:false}),error=>error.notSent!==true);
 assert.equal(turns.length,count+1,'Accepted RPC loss is never classified as a pre-send refusal');
 lostReply=false;
}
(async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-mcp-executor-synthetic-'));
 try{
  const project=canonical(root),store=new SessionStore(path.join(root,'records'));
  const bridgeLease=store.acquire('mcp-bridge'),directoryLease=store.acquire('directory-synthetic');
  store.assertNoActiveTurns();const turnLease=store.acquire('synthetic-thread');assert.throws(()=>store.assertNoActiveTurns());turnLease();directoryLease();bridgeLease();
  let selected={id:'synthetic-pool',owner:'synthetic.companion',revision:'synthetic-revision'},resumes=0,interrupts=0,retained=0,checkpointed=false;
  const s={key:'synthetic-session',id:'synthetic-chat',cwd:project,loaded:true,busy:false,turnId:null,items:[{id:'synthetic-old-report',type:'agentMessage',text:'Synthetic old result'}],prefs:{}};
  const task={taskId:'synthetic-task',sessionKey:s.key,projectDirectory:project,connection:{...selected},needsReconcile:true};
  const sessions=new Map([[s.key,s]]);
  const sent=[],sendOptions=[];let sendMode='success',turnNumber=0,turnCheckpointed=false;
  const adapter=executor({connections:{selection:()=>selected,resolve:async()=>({...selected,provider:{}}),assertCurrent(){}},sessions,store,
   create(){throw Error('Unexpected synthetic creation');},send:async(session,text,attached,options)=>{
    assert(checkpointed);assert.equal(options.projectDirectory,project);assert(options.outputSchema);
    sendOptions.push(options);
    if(sendMode==='failure')throw Error('Synthetic send failure');
    if(sendMode==='edited')session.draft='Synthetic newer draft';
    if(sendMode==='quota')return {waitUntil:1,connection:{provider:{waitForReset:async()=>false}}};
    // A fast turn may complete before turn/start responds, clearing session.turnId.
    session.turnId=null;session.busy=false;
    return {turnId:'synthetic-started-turn-'+(++turnNumber)};
   },
   resume:async session=>{resumes++;session.loaded=true;session.busy=true;session.turnId='synthetic-active-turn';},
   handle:async(session,msg)=>{if(msg.action==='stop'){assert.equal(session.turnId,'synthetic-active-turn');interrupts++;}},
   pending:new Map(),save:async()=>{},alive:()=>true,sent:async(session,text)=>{sent.push({key:session.key,text,draft:session.draft});},
   retainTurn(session){assert.equal(session.busy,true);retained++;}});
  await adapter.cancel(task);assert.equal(resumes,1);assert.equal(interrupts,1,'Ambiguous send cancellation must reconcile then interrupt');
  task.needsReconcile=true;s.loaded=true;s.busy=false;s.turnId=null;
  assert.equal((await adapter.status(task)).done,false);assert.equal(resumes,2,'Ambiguous status must read the server');
  assert.equal(retained,2,'Recovered active turns must retain cross-window leases');
  s.busy=false;s.lastTurnStatus='completed';
  await adapter.start(task,'Synthetic continuation',()=>{checkpointed=true;assert.deepEqual(task.baselineItems,['synthetic-old-report']);if(task.turnId)turnCheckpointed=true;});
  assert.equal(task.turnId,'synthetic-started-turn-1');assert(turnCheckpointed,'Started turn ID must be checkpointed even after fast completion');
  assert.equal(sendOptions.at(-1).modelSelection,undefined,'No override keeps composer defaults');
  assert.deepEqual(sent,[{key:s.key,text:'Synthetic continuation',draft:''}],'Accepted MCP input acknowledges the exact text for the owning chat');
  sendMode='edited';await adapter.start(task,'Synthetic accepted input');
  assert.equal(s.draft,'Synthetic newer draft');assert.equal(sent.at(-1).text,'Synthetic accepted input');
  for(const mode of ['failure','quota']){
   sendMode=mode;s.draft='';
   await assert.rejects(()=>adapter.start(task,'Synthetic unsent input'));
   assert.equal(s.draft,'Synthetic unsent input');assert.equal(sent.length,2,'Failed or cancelled sends must not clear the composer');
  }
  s.draft='Synthetic unrelated user draft';sendMode='success';
  await adapter.start(task,'Synthetic separate continuation');
  assert.equal(s.draft,'Synthetic unrelated user draft','A continuation preserves an existing unrelated draft');
  // The task scheduler re-enters start() after a definite retryable refusal.
  s.draft='';sendMode='failure';
  await assert.rejects(()=>adapter.start(task,'Synthetic rotation continuation'));
  assert.equal(s.draft,'Synthetic rotation continuation');
  s.draft='Synthetic edit during rotation';sendMode='success';
  await adapter.start(task,'Synthetic rotation continuation');
  assert.equal(s.draft,'Synthetic edit during rotation','Retry setup must not overwrite user edits');
  sendMode='success';
  s.items.push({id:'synthetic-commentary',type:'agentMessage',text:'Synthetic progress commentary'});
  s.items.push({id:'synthetic-new-report',type:'agentMessage',text:JSON.stringify({result:'Synthetic new result',changedFiles:[],checks:[],remainingIssues:[]})});
  assert.equal((await adapter.status(task)).report.result,'Synthetic new result');
  const structured=text=>JSON.stringify({result:text,changedFiles:[],checks:[],remainingIssues:[]});
  const scopedTask={turnId:'synthetic-current-turn',baselineItems:['synthetic-baseline']};
  const scopedSession={items:[
   {id:'synthetic-baseline',turnId:'synthetic-prior-turn',type:'agentMessage',text:'Synthetic baseline'},
   {id:'synthetic-old-command',turnId:'synthetic-prior-turn',type:'commandExecution',command:'synthetic-old-check',exitCode:0},
   {id:'synthetic-current-message',turnId:scopedTask.turnId,type:'agentMessage',text:'Synthetic current result'},
   {id:'synthetic-current-change',turnId:scopedTask.turnId,type:'fileChange',changes:[{path:'synthetic-current.cjs'}]},
   {id:'synthetic-current-check',turnId:scopedTask.turnId,type:'commandExecution',command:'synthetic-current-check',exitCode:0,status:'completed'},
   {id:'synthetic-late-old-json',turnId:'synthetic-prior-turn',type:'agentMessage',text:structured('Synthetic stale JSON')},
  ]};
  let evidence=report(scopedSession,scopedTask);
  assert.equal(evidence.source,'transcript_evidence');assert.equal(evidence.result,'Synthetic current result');
  assert.deepEqual(evidence.changedFiles,['synthetic-current.cjs']);assert.equal(evidence.checks.length,1);assert.equal(evidence.checks[0].command,'synthetic-current-check');
  scopedSession.cursor='synthetic-older-page';
  evidence=report(scopedSession,scopedTask);
  assert(evidence.remainingIssues.some(issue=>/evidence is incomplete/.test(issue)),'Truncated fallback must disclose missing commands and file changes');
  scopedSession.cursor=null;
  assert(!report(scopedSession,scopedTask).remainingIssues.some(issue=>/evidence is incomplete/.test(issue)));
  scopedSession.items.splice(3,0,{id:'synthetic-current-json',turnId:scopedTask.turnId,type:'agentMessage',text:structured('Synthetic scoped JSON')});
  assert.equal(report(scopedSession,scopedTask).result,'Synthetic scoped JSON','Older-turn JSON loaded later cannot replace the current report');
  assert.equal(report({items:[{id:'synthetic-baseline',type:'agentMessage',text:structured('Synthetic baseline JSON')},{id:'synthetic-unattributed',type:'agentMessage',text:'Synthetic fallback'}]},scopedTask).result,'Synthetic fallback','Unattributed transcripts retain baseline compatibility');
  task.effort='high';await adapter.start(task,'Synthetic effort-only input');
  assert.deepEqual(sendOptions.at(-1).modelSelection,{effort:'high'});
  task.model='synthetic-model';await adapter.start(task,'Synthetic model input');
  assert.deepEqual(sendOptions.at(-1).modelSelection,{model:'synthetic-model',effort:'high',fast:false});
  await rotationCheckpointChecks(project);
  await rejectedAccountChecks(project);await rejectedStatusChecks(project);await hostSendChecks(project,store);
  selected={id:'local',revision:'synthetic-local'};assert.throws(()=>adapter.assertConnection());await assert.rejects(()=>adapter.cancel(task));
  selected={...task.connection,revision:'synthetic-new-revision'};await assert.rejects(()=>adapter.start(task,'Synthetic input'));
  reserve(store,project,'synthetic-task');
  const reservation=fs.readdirSync(store.directory).find(name=>name.startsWith('task-directory-'));
  fs.writeFileSync(path.join(store.directory,reservation),'{');assert.throws(()=>acquire(store,project),/unreadable/);
  console.log('MCP executor: scoped recovery, turn checkpoint/report isolation, truncation disclosure, effort-only input and administrative leases passed.');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
})().catch(()=>{console.error('MCP executor synthetic checks failed.');process.exitCode=1;});
