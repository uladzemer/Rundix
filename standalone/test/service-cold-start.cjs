require('./test-isolation.cjs').isolate();
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {mock}=require('node:test');
const {createHeadlessHost}=require('../runtime/service-headless-host.cjs');
const {fixture}=require('./service-fixture.cjs');
async function scenario(parallel, transient=false) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-cold-synthetic-'));
  const data=fixture(root,{cliEnv:{RUNDIX_SYNTHETIC_COLD_ACCOUNT_UPDATE:'1'}});let host;
  try {
    fs.writeFileSync(path.join(root,'settings.json'),JSON.stringify({mcpMaxParallelTasks:3}));
    host=await createHeadlessHost({root,generation:'synthetic-cold',...data.hostOptions});
    let attempts=0;
    if(transient){
      const start=host.provider.start.bind(host.provider);
      host.provider.start=async()=>{if(++attempts===1)throw Object.assign(Error('Synthetic cold bootstrap timeout'),{code:'PROVIDER_UNAVAILABLE',reason:'action_required'});return start();};
    }
    const tasks=await Promise.all(Array.from({length:parallel},async(_,i)=>{
      const project=path.join(root,'synthetic-project-'+i);fs.mkdirSync(project);
      return host.mcp.tasks.call('submit_task',{requestId:'synthetic-cold-'+i,description:'Synthetic cold task',acceptanceCriteria:'Synthetic success',projectDirectory:project});
    }));
    if(transient){
      await host.mcp.tasks.tick();await host.mcp.tasks.idle();
      assert.equal(host.mcp.tasks.get(tasks[0].taskId).state,'queued','Definite cold bootstrap timeout stays queued');
    }
    for(const task of tasks){
      const done=await host.mcp.tasks.call('wait_task',{taskId:task.taskId,waitSeconds:10});
      assert.equal(done.state,'completed','Login notification must not poison the initial catalog read');
      assert.equal(done.report.result,'Synthetic success');
    }
    assert.equal(data.children.length,2,'Racing tasks share one provider and one ephemeral CLI');
    // The refused start, then one start that asks for capabilities and one that connects.
    if(transient)assert.equal(attempts,3,'Only a definite pre-dispatch bootstrap is retried');
  }finally{await host?.dispose({force:true});await data.close();fs.rmSync(root,{recursive:true,force:true});}
}
// Codex can refuse account/read while its own sign-in is still settling.
async function settlingSignIn(failures,refusal) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-settling-synthetic-')),remaining=path.join(root,'synthetic-failures');
  fs.writeFileSync(remaining,String(failures));
  const data=fixture(root,{cliEnv:{RUNDIX_SYNTHETIC_ACCOUNT_FAILURES:remaining,...(refusal?{RUNDIX_SYNTHETIC_ACCOUNT_ERROR:refusal}:{})}});let host;
  try {
    host=await createHeadlessHost({root,generation:'synthetic-settling',...data.hostOptions});
    const project=path.join(root,'synthetic-project');fs.mkdirSync(project);
    const task=await host.mcp.tasks.call('submit_task',{requestId:'synthetic-settling',description:'Synthetic task',acceptanceCriteria:'Synthetic success',projectDirectory:project});
    const done=await host.mcp.tasks.call('wait_task',{taskId:task.taskId,waitSeconds:20});
    if(refusal){
      assert.equal(done.state,'error');assert.equal(fs.readFileSync(remaining,'utf8'),String(failures-1),'A definite refusal is read once');return;
    }
    assert.equal(done.state,'completed','A settling sign-in cannot fail the first task');
    assert.equal(fs.readFileSync(remaining,'utf8'),'0');
    if(failures<3)assert.equal(data.children.length,2,'Repeating the read keeps the same CLI');
  }finally{await host?.dispose({force:true});await data.close();fs.rmSync(root,{recursive:true,force:true});}
}
// Codex rejects the selected account on its first read of a new connection.
async function rejectedAccount(rejections, recovers) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-rejected-synthetic-')),remaining=path.join(root,'synthetic-rejections');
  fs.writeFileSync(remaining,'0');
  const data=fixture(root,{cliEnv:{RUNDIX_SYNTHETIC_REJECTED_ACCOUNTS:remaining}});let host;
  try {
    host=await createHeadlessHost({root,generation:'synthetic-rejected',...data.hostOptions});
    await host.core.connect();
    await host.provider.configureByClient({clientId:'synthetic',operationId:'synthetic-refuse',expectedSelectionRevision:1,action:'synthetic',payload:{scenario:'refresh-refuse-AUTH_REQUIRED'}});
    const logins=(await host.provider.status()).counts.authenticate;
    host.core.stopAccountServer();fs.writeFileSync(remaining,String(rejections));
    if(recovers){
      // The whole first task: signing in again must not lose or repeat its input.
      const project=path.join(root,'synthetic-project');fs.mkdirSync(project);
      const task=await host.mcp.tasks.call('submit_task',{requestId:'synthetic-rejected',description:'Synthetic task',acceptanceCriteria:'Synthetic success',projectDirectory:project});
      const done=await host.mcp.tasks.call('wait_task',{taskId:task.taskId,waitSeconds:20});
      assert.equal(done.state,'completed','A rejected account cannot fail the first task');
      assert.equal((await host.provider.status()).counts.authenticate,logins+rejections,'Each rejected account is followed by a new sign-in');
      // An open connection: overlapping reads share one new sign-in.
      fs.writeFileSync(remaining,'1');
      await Promise.all([host.core.refreshAccount(),host.core.refreshAccount()]);
      assert.equal((await host.provider.status()).counts.authenticate,logins+rejections+1);
      assert(host.provider.cli.authenticated);
    }else{
      await assert.rejects(host.core.connect());
      assert.equal((await host.provider.status()).counts.authenticate,logins+5,'A series of rejected accounts is bounded');
    }
  }finally{await host?.dispose({force:true});await data.close();fs.rmSync(root,{recursive:true,force:true});}
}
// Tasks restored together: one signs in with another account while a neighbour reads its chat.
async function overtakenRestore(times, completes) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-overtaken-synthetic-')),data=fixture(root);let host;
  try {
    host=await createHeadlessHost({root,generation:'synthetic-overtaken',...data.hostOptions});
    const project=path.join(root,'synthetic-project');fs.mkdirSync(project);
    const {tasks}=host.mcp,first=await tasks.call('submit_task',{requestId:'synthetic-overtaken',description:'Synthetic task',acceptanceCriteria:'Synthetic success',projectDirectory:project});
    const settled=revision=>tasks.call('wait_task',{taskId:first.taskId,waitSeconds:20,...(revision?{afterRevision:revision}:{})});
    const before=await settled();assert.equal(before.state,'completed');
    const session=host.core.sessions.get(tasks.tasks.get(first.taskId).sessionKey) || host.core.createSession({key:tasks.tasks.get(first.taskId).sessionKey});
    session.loaded=false;
    const server=host.core.state.server,request=server.request.bind(server);let left=times,resumes=0,turns=0;
    server.request=async(method,...args)=>{
      if(method==='turn/start')turns++;
      const result=await request(method,...args);
      // The same effect as an account/updated notification of the neighbour's sign-in.
      if(method==='thread/resume'){resumes++;if(left-->0)host.core.state.limitsEpoch++;}
      return result;
    };
    await tasks.call('continue_task',{taskId:first.taskId,requestId:'synthetic-overtaken-next',clarification:'Synthetic continuation'});
    if(completes){
      const done=await settled(before.revision);
      assert.equal(done.state,'completed','A neighbour changing the account cannot stop a restored task');
      assert.equal(turns,1);assert.equal(resumes,times+1);
    }else{
      const end=Date.now()+20000;while(resumes<6 && Date.now()<end)await new Promise(resolve=>setTimeout(resolve,20));
      await new Promise(resolve=>setTimeout(resolve,300));
      const task=await tasks.call('get_task',{taskId:first.taskId});
      assert.equal(resumes,6,'Repeating is bounded');assert.equal(turns,0);assert.equal(task.state,'queued','The unsent input waits instead of failing');
    }
  }finally{await host?.dispose({force:true});await data.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
}
// An account change clears the model catalog; a neighbour's sign-in can make its next reading stale too.
async function overtakenCatalog(times, outcome) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-catalog-synthetic-')),data=fixture(root);let host;
  try {
    host=await createHeadlessHost({root,generation:'synthetic-catalog',...data.hostOptions});
    const project=path.join(root,'synthetic-project');fs.mkdirSync(project);
    const {tasks}=host.mcp,first=await tasks.call('submit_task',{requestId:'synthetic-catalog',description:'Synthetic task',acceptanceCriteria:'Synthetic success',projectDirectory:project});
    const settled=revision=>tasks.call('wait_task',{taskId:first.taskId,waitSeconds:20,...(revision?{afterRevision:revision}:{})});
    const before=await settled();assert.equal(before.state,'completed');
    const {state}=host.core,server=state.server,request=server.request.bind(server);let left=times,reads=0,turns=0;
    server.request=async(method,...args)=>{
      if(method==='turn/start')turns++;
      const result=await request(method,...args);
      if(method==='model/list'){
        reads++;if(left-->0)state.limitsEpoch++;
        if(outcome==='unavailable')return {...result,data:result.data.map(model=>({...model,model:'synthetic-unrelated-model'}))};
      }
      return result;
    };
    state.catalog=[];state.catalogUpdatedAt=0;
    await tasks.call('continue_task',{taskId:first.taskId,requestId:'synthetic-catalog-next',clarification:'Synthetic private continuation'});
    if(outcome==='queued'){
      const end=Date.now()+20000;while(reads<4 && Date.now()<end)await new Promise(resolve=>setTimeout(resolve,20));
      await new Promise(resolve=>setTimeout(resolve,300));
      assert.equal(reads,4,'Repeating is bounded');assert.equal(turns,0);
      assert.equal((await tasks.call('get_task',{taskId:first.taskId})).state,'queued','A missing catalog postpones the task');
      // The connection works, so its smaller readiness budget must not end the task with a false request to reconnect.
      const row=()=>tasks.tasks.get(first.taskId);
      for(let i=0;i<20 && row().state==='queued';i++){row().blockedUntil=0;await tasks.tick();await tasks.idle();}
      assert.equal(row().state,'error');assert.equal(reads,48,'Twelve starts are made');assert.equal(turns,0);
      assert.doesNotMatch(row().error,/action_required/);
      const log=fs.readFileSync(path.join(root,'diagnostics','service-0.log'),'utf8');
      assert.match(log,/"task_start_refused","errorCode":"MODEL_CATALOG_EMPTY"/);return;
    }
    const done=await settled(before.revision);
    if(outcome==='completed'){assert.equal(done.state,'completed','An overtaken catalog reading cannot stop a task');assert.equal(turns,1);return;}
    assert.equal(done.state,'error');assert.equal(turns,0);
    const log=fs.readFileSync(path.join(root,'diagnostics','service-0.log'),'utf8');
    const row=log.trim().split('\n').map(line=>JSON.parse(line)).find(item=>item.code==='task_start_refused');
    assert.equal(row?.errorCode,'MODEL_UNAVAILABLE','The log names the reason');
    assert.doesNotMatch(log,/private continuation|synthetic-unrelated-model/);
  }finally{await host?.dispose({force:true});await data.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
}
async function boundedFailure(code,{recover=false,expire=false,hang=false}={}){
  const {MAX_ATTEMPTS,BUDGET_MS,progress}=require('../runtime/service-readiness.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-budget-synthetic-'));
  const data=fixture(root);let host,release;
  try{
    host=await createHeadlessHost({root,generation:'synthetic-budget',...data.hostOptions});
    const tasks=host.mcp.tasks;clearTimeout(tasks.scheduled);tasks.scheduled=null;tasks.schedule=()=>{};
    let attempts=0;
    let entered;
    const started=new Promise(resolve=>{entered=resolve;});
    const start=host.provider.start.bind(host.provider);
    host.provider.start=async()=>{
      attempts++;
      if(hang)return new Promise(resolve=>{release=resolve;entered();});
      if(recover && attempts>1)return start();
      throw Object.assign(Error('Synthetic bootstrap refusal'),{code,reason:'action_required'});
    };
    const project=path.join(root,'synthetic-project');fs.mkdirSync(project);
    const submitted=await tasks.call('submit_task',{requestId:'synthetic-budget',description:'Synthetic task',acceptanceCriteria:'Synthetic success',projectDirectory:project});
    const task=tasks.tasks.get(submitted.taskId);
    if(expire)task.serviceReadiness={startedAt:Date.now()-BUDGET_MS-1,attempts:0};
    if(hang)mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
    for(let i=0;i<MAX_ATTEMPTS;i++){
      task.blockedUntil=0;await tasks.tick();
      if(hang){
        // The bootstrap enters under a frozen clock. Expire its real readiness
        // timer only after provider.start has begun.
        await started;
        mock.timers.tick(BUDGET_MS);
      }
      await tasks.idle();
      if(task.state==='error')break;
      if(recover && attempts>1){
        const deadline=Date.now()+10000;
        while(task.state==='running' && Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,20));await tasks.tick();}
        assert.equal(task.state,'completed');break;
      }
      assert.equal(task.state,'queued');assert.equal(task.progress,progress);
      assert.equal(task.serviceReadiness.attempts,i+1,'Retry count is durable in the task checkpoint');
    }
    if(recover){assert.equal(attempts,3,'The refused start, one for capabilities and one that connects');assert.equal(task.serviceReadiness,undefined);}
    else{
      assert.equal(task.state,'error');assert.match(task.error,/action_required/);
      assert.equal(task.recoveryRequired,false);assert.equal(task.needsReconcile,false);
      assert(task.unsentInputs?.length || task.unsentInput,'Unsent input remains recoverable');
      assert.equal(attempts,expire?0:hang?1:MAX_ATTEMPTS);
      release?.();await new Promise(resolve=>setImmediate(resolve));
      assert.equal(data.children.length,0,'An expired bootstrap never continues into model dispatch');
      task.blockedUntil=0;await tasks.tick();await tasks.idle();
      assert.equal(task.state,'error','Terminal tasks do not restart automatically');
    }
  }finally{if(hang)mock.timers.reset();release?.();await host?.dispose({force:true});await data.close();fs.rmSync(root,{recursive:true,force:true});}
}
// Waiting for a neighbour is not a failed connection: neither its count nor its clock may stop the task.
async function occupiedConnection(kind){
  const {MAX_ATTEMPTS,BUDGET_MS}=require('../runtime/service-readiness.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-occupied-synthetic-'));
  const data=fixture(root,{cliEnv:kind==='turn'?{RUNDIX_SYNTHETIC_HOLD:'1'}:{}});let host,release;
  try{
    fs.writeFileSync(path.join(root,'settings.json'),JSON.stringify({mcpMaxParallelTasks:5}));
    host=await createHeadlessHost({root,generation:'synthetic-occupied',...data.hostOptions});
    await host.core.connect();
    const {tasks}=host.mcp;clearTimeout(tasks.scheduled);tasks.scheduled=null;tasks.schedule=()=>{};
    const submit=async name=>{
      const project=path.join(root,'synthetic-project-'+name);fs.mkdirSync(project);
      const view=await tasks.call('submit_task',{requestId:'synthetic-occupied-'+name,description:'Synthetic task',acceptanceCriteria:'Synthetic success',projectDirectory:project});
      return tasks.tasks.get(view.taskId);
    };
    const step=async task=>{task.blockedUntil=0;await tasks.tick();await tasks.idle();};
    if(kind==='lease')release=host.core.store.acquire('account-credentials');
    else{
      const neighbour=await submit('neighbour');await step(neighbour);
      assert.equal(host.provider.activeTurns,1);
      release=()=>host.provider.cli.request('turn/interrupt',{threadId:neighbour.chatId,turnId:neighbour.turnId});
      // The running turn keeps its CLI, while the sign-in is no longer accepted for new turns.
      host.provider.cli.invalidateProvider();
    }
    const task=await submit('waiting');
    if(kind==='lease')task.serviceReadiness={startedAt:Date.now()-BUDGET_MS+5000,attempts:1};
    for(let i=0;i<MAX_ATTEMPTS*2;i++){
      await step(task);
      assert.equal(task.state,'queued','A busy neighbour postpones the task');
      assert.equal(task.serviceReadiness?.attempts || 0,kind==='lease'?1:0,'Only real connection failures are counted');
      assert.equal(task.serviceReadiness.startedAt,null,'Waiting does not use up the connection time');
    }
    await release();release=null;
    // The synthetic CLI holds every turn of the second scenario, so starting it is the proof there.
    const started=()=>kind==='lease'?task.state==='completed':task.state==='running' && !!task.turnId;
    const deadline=Date.now()+15000;
    while(!started() && Date.now()<deadline){await step(task);await new Promise(resolve=>setTimeout(resolve,20));}
    assert(started(),'The task starts when the neighbour is done');
  }finally{if(kind==='lease')release?.();await host?.dispose({force:true});await data.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
}
async function occupiedBudget(){
  const {attempt,startupFailure,BUDGET_MS,MAX_ATTEMPTS,MAX_LEASE_WAITS}=require('../runtime/service-readiness.cjs');
  const busy=()=>Object.assign(Error('Synthetic busy'),{code:'BUSY_ACTIVE'});
  const run=(task,error)=>attempt(task,()=>{},async()=>{throw error;}).catch(caught=>caught);
  // One real failure, then a wait longer than the whole budget, saved and read back by another service.
  let task={};await run(task,startupFailure(busy(),'cli'));assert.equal(task.serviceReadiness.attempts,1);
  await run(task,startupFailure(busy(),'cli',true));
  task=JSON.parse(JSON.stringify(task));
  const now=Date.now;Date.now=()=>now()+BUDGET_MS*2;
  try{assert.equal(await attempt(task,()=>{},async()=>'started'),'started');}finally{Date.now=now;}
  // Two series of lease refusals with a real failure between them are not one endless series.
  const lease=()=>Object.assign(Error('Synthetic lease'),{retryable:true,connectionOccupied:'lease'});
  task={};for(let i=0;i<MAX_LEASE_WAITS;i++)await run(task,lease());
  await run(task,startupFailure(busy(),'cli'));
  for(let i=0;i<MAX_LEASE_WAITS;i++)await run(task,lease());
  assert.equal(await attempt(task,()=>{},async()=>'started'),'started');
  // A connection held by something that never ends is still reported.
  task={};let failure;
  for(let i=0;i<MAX_LEASE_WAITS;i++)failure=await run(task,Object.assign(Error('Synthetic lease'),{retryable:true,connectionOccupied:'lease'}));
  assert.equal(failure.code,undefined);assert.equal(task.serviceReadiness.attempts,0);
  for(let i=0;i<=MAX_ATTEMPTS;i++)failure=await run(task,Object.assign(Error('Synthetic lease'),{retryable:true,connectionOccupied:'lease'}));
  assert.equal(failure.code,'SERVICE_READINESS_EXHAUSTED','A lease that is never released is bounded');
}
// A start that was never acknowledged leaves a grant nobody can end: waiting for it stays bounded.
async function unconfirmedNeighbour(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-uncertain-synthetic-')),data=fixture(root);let host;
  try{
    host=await createHeadlessHost({root,generation:'synthetic-uncertain',...data.hostOptions});
    await host.core.connect();
    const {provider}=host,{grant}=await provider.prepareTurn({taskId:'synthetic',spaceId:'synthetic',attemptId:'synthetic'});
    assert.equal(provider.occupied,true);
    const cli=provider.cli,request=cli.request;
    cli.request=async()=>{throw Object.assign(Error('Synthetic timeout'),{deliveryUncertain:true});};
    await assert.rejects(provider.dispatchTurn(grant,{threadId:'synthetic'}));cli.request=request;
    assert.equal(provider.activeTurns,1);assert.equal(provider.occupied,false);
  }finally{await host?.dispose({force:true});await data.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
}
// A neighbour signs in on the same CLI while this task reads its chat.
async function signInDuringRestore(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-restore-synthetic-')),data=fixture(root);let host;
  try{
    host=await createHeadlessHost({root,generation:'synthetic-restore',...data.hostOptions});
    const project=path.join(root,'synthetic-project');fs.mkdirSync(project);
    const {tasks}=host.mcp,first=await tasks.call('submit_task',{requestId:'synthetic-restore',description:'Synthetic task',acceptanceCriteria:'Synthetic success',projectDirectory:project});
    const before=await tasks.call('wait_task',{taskId:first.taskId,waitSeconds:20});assert.equal(before.state,'completed');
    const key=tasks.tasks.get(first.taskId).sessionKey;
    (host.core.sessions.get(key) || host.core.createSession({key})).loaded=false;
    const cli=host.provider.cli,request=cli.request.bind(cli);let resumes=0;
    cli.request=async(method,...args)=>{
      if(method==='thread/resume' && !resumes++)
        throw Object.assign(Error('Synthetic'),{code:'connection_unavailable',reason:'connection_changed',deliveryUncertain:true});
      return request(method,...args);
    };
    await tasks.call('continue_task',{taskId:first.taskId,requestId:'synthetic-restore-next',clarification:'Synthetic continuation'});
    const done=await tasks.call('wait_task',{taskId:first.taskId,waitSeconds:20,afterRevision:before.revision});
    assert(resumes>1);assert.equal(done.state,'completed','A read ended by a sign-in is repeated');
  }finally{await host?.dispose({force:true});await data.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
}
async function cancelAfterDeadline(){
  const {BUDGET_MS}=require('../runtime/service-readiness.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-cancel-budget-synthetic-'));
  const data=fixture(root,{cliEnv:{RUNDIX_SYNTHETIC_HOLD:'1'}});let host;
  try{
    host=await createHeadlessHost({root,generation:'synthetic-cancel-budget',...data.hostOptions});
    await host.core.connect();
    const tasks=host.mcp.tasks;clearTimeout(tasks.scheduled);tasks.scheduled=null;tasks.schedule=()=>{};
    const dispatch=host.provider.dispatchTurn.bind(host.provider);let dispatched=false,interrupts=0;
    // Exercise cancellation handled by the original start after its delayed ACK,
    // rather than an eager interrupt sent by the separate cancel RPC context.
    tasks.adapter.cancel=async()=>{};
    const request=host.provider.cli.request.bind(host.provider.cli);
    host.provider.cli.request=(method,...args)=>{if(method==='turn/interrupt')interrupts++;return request(method,...args);};
    host.provider.dispatchTurn=async(grant,params)=>{
      const result=await dispatch(grant,params);dispatched=true;
      await new Promise(resolve=>setTimeout(resolve,2500));return result;
    };
    const project=path.join(root,'synthetic-project');fs.mkdirSync(project);
    const submitted=await tasks.call('submit_task',{requestId:'synthetic-cancel-budget',description:'Synthetic held task',acceptanceCriteria:'Synthetic cancellation',projectDirectory:project});
    const task=tasks.tasks.get(submitted.taskId);task.serviceReadiness={startedAt:Date.now()-BUDGET_MS+2000,attempts:0};
    await tasks.tick();
    // The held dispatch (2.5 s) outlasts the remaining 2 s budget; a loaded machine needs that much to bootstrap.
    const deadline=Date.now()+15000;
    while(!dispatched && Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));
    assert(dispatched);
    await tasks.call('cancel_task',{taskId:task.taskId,requestId:'synthetic-cancel'});
    await tasks.idle();
    while(task.state!=='cancelled' && Date.now()<deadline){await tasks.tick();await new Promise(resolve=>setTimeout(resolve,10));}
    assert.equal(task.state,'cancelled');assert(interrupts>0,'An accepted turn is interrupted even after its bootstrap deadline');
    assert.equal(host.provider.activeTurns,0,'Cancellation is confirmed by the actual CLI terminal event');
  }finally{await host?.dispose({force:true});await data.close();fs.rmSync(root,{recursive:true,force:true});}
}
(async()=>{
  await require('./provider-notifications.cjs')();
  const {startupFailure,attempt,remaining,BUDGET_MS}=require('../runtime/service-readiness.cjs');
  const waiting={createdAt:Date.now()};
  await assert.rejects(attempt(waiting,()=>{},async()=>{throw Object.assign(Error('Synthetic availability wait'),{providerWait:{reason:'active_turns'}});}));
  waiting.createdAt-=BUDGET_MS*2;waiting.readinessOrigin=waiting.createdAt;
  await attempt(waiting,()=>{},async()=>assert(remaining()>0,'An availability wait does not consume the next bootstrap budget'));
  for(const code of ['AUTH_REQUIRED','AUTH_REVOKED','PROVIDER_CONFIG_INVALID','STORE_UNAVAILABLE'])
    assert(!startupFailure(Object.assign(Error('Synthetic access refusal'),{code}),'authentication').retryable);
  await scenario(1);await scenario(2);await scenario(1,true);
  await Promise.all([rejectedAccount(1,true),rejectedAccount(3,true),rejectedAccount(50,false)]);
  await Promise.all([overtakenRestore(1,true),overtakenRestore(3,true),overtakenRestore(50,false)]);
  await Promise.all([overtakenCatalog(1,'completed'),overtakenCatalog(3,'completed'),overtakenCatalog(50,'queued'),overtakenCatalog(0,'unavailable')]);
  await Promise.all([settlingSignIn(2),settlingSignIn(4),settlingSignIn(4,'Synthetic unauthorized (401)')]);
  await occupiedBudget();
  const waits=await Promise.allSettled([occupiedConnection('lease'),occupiedConnection('turn'),signInDuringRestore(),unconfirmedNeighbour()]);
  for(const {reason} of waits)if(reason)console.error(reason.message);
  assert(waits.every(row=>row.status==='fulfilled'),'Waiting for a neighbour must not stop a task');
  await boundedFailure('PROVIDER_UNAVAILABLE');
  await boundedFailure('BUSY_ACTIVE',{recover:true});
  await boundedFailure('PROVIDER_UNAVAILABLE',{expire:true});
  await boundedFailure('PROVIDER_UNAVAILABLE',{hang:true});
  await cancelAfterDeadline();
  console.log('PASS cold provider login: fenced account notification, single/racing submissions, bounded bootstrap queue and genuine access refusals.');
})()
  .catch(error=>{console.error(error);process.exitCode=1;});
