// Parallel service tasks with separate sign-ins: synthetic accounts, providers and CLIs.
require('./test-isolation.cjs').isolate();
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createHeadlessHost}=require('../runtime/service-headless-host.cjs');
const {createLimitPoller}=require('../runtime/service-limit-poller.cjs');
const {createLanes,MAX_LANES}=require('../runtime/service-lanes.cjs');
const {install}=require('./service-provider-fixture.cjs');
const {fixture}=require('./service-fixture.cjs');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const lines=file=>{try{return fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));}catch{return [];}};
function replace(file,value) {
  fs.writeFileSync(file,JSON.stringify(value)); // Readers repeat a partial read.
}
async function world(name, {accounts=['a','b','c'], separate=true, parallel=4, laneOptions}={}, run) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-lanes-synthetic-'));
  const turnsFile=path.join(root,'turns.json'),logFile=path.join(root,'turns.log');
  fs.writeFileSync(path.join(root,'settings.json'),JSON.stringify({mcpMaxParallelTasks:parallel}));
  const installed=install(root,'fake-lane-provider.cjs'),poolFile=path.join(installed.directory,'synthetic-pool.json');
  const w={root,policy:{default:'hold'},pool:{accounts,separate,exhausted:[]},
    turns:()=>lines(logFile),signIns:()=>lines(path.join(installed.directory,'synthetic-pool.log')),
    set(policy){w.policy=policy;replace(turnsFile,policy);},
    exhaust(...names){w.pool.exhausted=names;replace(poolFile,w.pool);},
    log:()=>{const dir=path.join(root,'diagnostics');return fs.existsSync(dir)?fs.readdirSync(dir).flatMap(file=>lines(path.join(dir,file))):[];},
    async open(generation='synthetic-first'){
      w.host=await createHeadlessHost({root,generation,laneOptions,taskOptions:{scope:()=>'synthetic-space'},...w.data.hostOptions});
      w.poller=createLimitPoller({host:w.host,pollMs:50});
    },
    async submit(id){
      const projectDirectory=path.join(root,'project-'+id);fs.mkdirSync(projectDirectory,{recursive:true});
      const {taskId}=await w.host.mcp.tasks.call('submit_task',{requestId:'synthetic-'+id,description:'Synthetic task '+id,acceptanceCriteria:'Synthetic check',projectDirectory});
      return w.host.mcp.tasks.get(taskId);
    },
    more:(task,id)=>w.host.mcp.tasks.call('continue_task',{taskId:task.taskId,requestId:'synthetic-more-'+id,clarification:'Synthetic more '+id}),
    of:task=>w.turns().filter(turn=>turn.threadId===task.chatId),
    last:task=>w.of(task).at(-1),
    async until(check,label){
      const deadline=Date.now()+15000;
      while(Date.now()<deadline){
        for(const task of w.host.mcp.tasks.tasks.values())if(task.blockedUntil)task.blockedUntil=Math.min(task.blockedUntil,Date.now()+50);
        await w.host.mcp.tasks.tick();if(check())return;await pause(20);
      }
      throw Error(name+': '+label+' '+JSON.stringify({tasks:[...w.host.mcp.tasks.tasks.values()].map(t=>[t.state,t.progress,t.error,t.waitingLimit]),turns:w.turns(),signIns:w.signIns().slice(-12),log:w.log().slice(-15)}));
    }};
  w.set(w.policy);replace(poolFile,w.pool);
  w.data=fixture(root,{installed,cliEnv:{RUNDIX_SYNTHETIC_ACCOUNT_TURNS:turnsFile,RUNDIX_SYNTHETIC_TURN_LOG:logFile}});
  try{
    await w.open();await run(w);
    assert.equal(w.turns().filter(turn=>turn.stale).length,0,'No turn continues an outdated copy of a chat');
    console.log('ok lanes: '+name);
  }catch(error){throw Object.assign(Error(name+': '+(error.stack || error)),{cause:error});}
  finally{
    w.poller?.dispose();await w.host?.dispose({force:true});await w.data.close();
    assert.equal(path.dirname(root),os.tmpdir());fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});
  }
}
const running=(w,...tasks)=>()=>tasks.every(task=>task.state==='running' && task.turnId && w.last(task)?.turnId===task.turnId);
const accountsOf=(w,...tasks)=>tasks.map(task=>w.last(task).account);
const completed=(...tasks)=>()=>tasks.every(task=>task.state==='completed');
// The choice of a lane alone, with lanes that only report their state.
async function unit() {
  let time=0,separate=true,unsubscribed=()=>{};
  const sessions=new Map(),starting=new Set(),rows=new Map(),made=[];
  const createLane=number=>{
    const provider={separateSignIns:number===1?separate:true,turnTasks:[],occupied:false,waits:new Set(),cancelled:[],
      ownsWait:id=>provider.waits.has(id),async cancelWait(wait){provider.cancelled.push(wait.waitId);},cli:{authenticated:true,binding:{appServerGeneration:'synthetic-'+number}}};
    const lane={number,scope:{},provider,core:{state:{server:{request:()=>unsubscribed()}}},async ready(){},disposals:[],async dispose(options){lane.disposals.push(options);await lane.hold?.();}};
    made.push(lane);return lane;
  };
  const lanes=createLanes({sessions,tasks:()=>({tasks:rows,starting}),createLane,clock:{now:()=>time},idleMs:10});
  lanes.add();
  const task=(name,state='queued')=>{const row={taskId:name,sessionKey:'key-'+name,chatId:'chat-'+name,state,space:'synthetic'};rows.set(name,row);return row;};
  const one=task('one'),two=task('two'),three=task('three');
  // A check holds its lane from the moment of the choice, while the old copy is still being released.
  lanes.loaded(made[0],'chat-two');assert.equal(await lanes.assign(one),made[0]);starting.add('one');
  let finish;unsubscribed=()=>new Promise(resolve=>{finish=resolve;});
  const check=lanes.reserve(two);await pause(0);time=100;lanes.sweep();
  assert.equal(await lanes.assign(three),made[2],'The reserved lane is not given away');assert.equal(made[1].disposals.length,0);
  finish();const held=await check;assert.equal(held.core,made[1].core);held.release();
  // An unconfirmed turn keeps its task where it is.
  starting.clear();made[0].provider.turnTasks=['one'];assert.equal(await lanes.assign(one),made[0]);
  // A wait is cancelled by the process that knows it.
  one.waitId='synthetic-wait';made[2].provider.waits.add(one.waitId);await lanes.cancelWait(one);
  assert.deepEqual(made.map(lane=>lane.provider.cancelled.length),[0,0,1]);
  // Only turns that end by themselves may be waited for without counting attempts.
  while(lanes.list.length<MAX_LANES)lanes.add();
  for(const lane of made)lane.provider.turnTasks=['synthetic-other'];
  await assert.rejects(lanes.assign(task('four')),error=>!error.connectionOccupied && error.serviceReadiness===true);
  made[4].provider.occupied=true;await assert.rejects(lanes.assign(task('five')),error=>error.connectionOccupied==='turn');
  // A provider replaced by one without the capability gets every task in the first lane.
  made[4].provider.separateSignIns=false;assert.equal(await lanes.assign(task('six-a')),made[0]);
  made[4].provider.separateSignIns=true;made[0].provider.separateSignIns=false;assert.equal(await lanes.assign(task('six')),made[0]);
  // No idle close overtakes a handover, and a refusal leaves the lanes usable.
  for(const lane of made){lane.provider.turnTasks=[];lane.provider.occupied=false;}
  time=200;let refuse;made.at(-1).hold=()=>new Promise((_,reject)=>{refuse=reject;});
  const closing=lanes.dispose({confirmProviderExit:true});await pause(0);time=300;assert(!lanes.sweep());
  await assert.rejects(lanes.assign(task('seven')),{code:'BUSY_ACTIVE'});
  refuse(Error('Synthetic refusal'));await assert.rejects(closing);assert.equal(await lanes.assign(rows.get('seven')),made[0]);
  made.at(-1).hold=null;await lanes.dispose({confirmProviderExit:true});
  assert(made.every(lane=>lane.disposals.at(-1).confirmProviderExit));
  console.log('ok lanes: reservation, unconfirmed turns, waits, provider change and handover');
}
const scenarios=[
  ()=>world('a limit in one of three tasks moves only that task',{accounts:['a','b','c','d']},async w=>{
    const [one,two,three]=[await w.submit('1'),await w.submit('2'),await w.submit('3')];
    await w.until(running(w,one,two,three),'three running');
    const before=accountsOf(w,one,two,three);assert.equal(new Set(before).size,3,'Each task signs in to its own account');
    const others=[w.last(two),w.last(three)];
    w.exhaust(before[0]);w.set({default:'hold',[before[0]]:'limit'});
    await w.until(()=>w.of(one).length===2 && running(w,one)(),'continued');
    assert(!before.includes(w.last(one).account),'The limited task goes on with a free account');
    assert.deepEqual([w.last(two),w.last(three)],others);assert.deepEqual([two.state,three.state],['running','running']);
    w.set({default:'complete'});await w.until(completed(one,two,three),'all done');
    assert.equal(w.turns().length,4,'Nothing was sent twice');
    assert.equal(w.log().filter(row=>row.code==='lane_opened').length,2);
  }),
  ()=>world('two limits at once',{accounts:['a','b','c','d']},async w=>{
    const one=await w.submit('1'),two=await w.submit('2');await w.until(running(w,one,two),'running');
    const before=accountsOf(w,one,two);w.exhaust(...before);w.set({default:'hold',[before[0]]:'limit',[before[1]]:'limit'});
    await w.until(()=>w.turns().length===4 && running(w,one,two)(),'both continued');
    assert.equal(new Set([...before,...accountsOf(w,one,two)]).size,4);
    w.set({default:'complete'});await w.until(completed(one,two),'done');
  }),
  ()=>world('fewer accounts than tasks',{accounts:['a','b']},async w=>{
    const tasks=[await w.submit('1'),await w.submit('2'),await w.submit('3')];await w.until(running(w,...tasks),'three running');
    assert.equal(new Set(accountsOf(w,...tasks)).size,2);
    assert.equal(w.log().filter(row=>row.code==='provider_admission_ready' && row.shared).length,1);
    w.set({default:'complete'});await w.until(completed(...tasks),'done');
  }),
  ()=>world('a lost CLI leaves the neighbours running',{},async w=>{
    const one=await w.submit('1'),two=await w.submit('2'),three=await w.submit('3');await w.until(running(w,one,two,three),'running');
    const others=[w.last(one),w.last(three)],lost=w.last(two);
    w.set({default:'hold',[lost.account]:'crash'});await w.until(()=>!w.host.lanes.laneOf(two).provider.activeTurns,'crash noticed');
    w.set({default:'hold'});await pause(300);
    assert.deepEqual([w.last(one),w.last(three)],others);assert.deepEqual([one.state,three.state],['running','running']);
    w.set({default:'complete'});
    await w.until(()=>completed(one,three)() && ['completed','error','cancelled'].includes(two.state) && !two.recoveryRequired,'settled');
    if(two.state!=='completed'){await w.more(two,'after-crash');await w.until(completed(two),'recovered');}
  }),
  ()=>world('cancel and answers in an added lane',{},async w=>{
    const one=await w.submit('1'),two=await w.submit('2'),three=await w.submit('3');await w.until(running(w,one,two,three),'running');
    await w.host.mcp.tasks.call('cancel_task',{taskId:two.taskId,requestId:'synthetic-cancel'});
    await w.until(()=>two.state==='cancelled','cancelled');assert.deepEqual([one.state,three.state],['running','running']);
    w.set({default:'hold',[w.last(three).account]:'question'});await w.until(()=>three.state==='waiting_approval','question');
    const {pendingRequests}=await w.host.mcp.tasks.call('get_task',{taskId:three.taskId});
    await w.host.mcp.tasks.call('continue_task',{taskId:three.taskId,requestId:'synthetic-answer',approval:{id:pendingRequests[0].id,decision:'accept'}});
    await w.until(completed(three),'answered');assert.equal(one.state,'running');
    w.set({default:'complete'});await w.until(completed(one),'done');
  }),
  ()=>world('chats move between lanes without old copies, idle lanes close',{laneOptions:{idleMs:0}},async w=>{
    const one=await w.submit('1'),two=await w.submit('2');await w.until(running(w,one,two),'running');
    w.set({default:'complete'});await w.until(completed(one,two),'first turns');
    for(let n=0;n<3;n++){
      w.set({default:'hold'});
      const filler=await w.submit('filler-'+n);await w.until(running(w,filler),'filler');
      await w.more(one,'one-'+n);await w.more(two,'two-'+n);await w.until(()=>w.of(one).length===n+2 && w.of(two).length===n+2 && running(w,one,two)(),'moved');
      w.set({default:'complete'});await w.until(completed(one,two,filler),'moved done');
    }
    assert.equal(w.of(one).length,4);assert([one,two].some(task=>new Set(w.of(task).map(turn=>turn.pid)).size>1),'A chat really moved');
    for(let n=0;n<20 && w.host.lanes.list.length>1;n++){await w.host.lanes.sweep();await pause(20);}
    assert.equal(w.host.lanes.list.length,1,'Only the first lane stays');
    await w.more(two,'after-close');await w.until(()=>completed(two)() && w.of(two).length===5,'after close');
  }),
  ()=>world('a free lane with an old copy of the chat is skipped',{},async w=>{
    const one=await w.submit('1');await w.until(running(w,one),'first');const first=w.last(one);
    w.set({default:'complete'});await w.until(completed(one),'first done');
    w.set({default:'hold'});const a=await w.submit('a');await w.until(running(w,a),'first lane taken');
    assert.equal(w.last(a).pid,first.pid);
    await w.more(one,'moved');await w.until(()=>w.of(one).length===2 && running(w,one)(),'moved');const second=w.last(one);assert.notEqual(second.pid,first.pid);
    w.set({default:'complete'});await w.until(completed(one,a),'moved done');
    w.set({default:'hold'});const b=await w.submit('b'),c=await w.submit('c');await w.until(running(w,b,c),'both lanes taken');
    const held=[b,c].find(task=>w.last(task).pid===second.pid),released=held===b?c:b;assert(held);assert.equal(w.last(released).pid,first.pid);
    w.set({default:'hold',[w.last(released).account]:'complete'});await w.until(completed(released),'first lane free');
    w.set({default:'hold'});await w.more(one,'again');await w.until(()=>w.of(one).length===3 && running(w,one)(),'again');
    assert(![first.pid,second.pid].includes(w.last(one).pid),'A new process reads the saved chat');
    w.set({default:'complete'});await w.until(completed(one,held),'done');
  }),
  ()=>world('the first task answers in the lane where it started',{},async w=>{
    w.set({default:'question'});
    const one=await w.submit('1');await w.until(()=>one.state==='waiting_approval','question');
    const {pendingRequests}=await w.host.mcp.tasks.call('get_task',{taskId:one.taskId});
    await w.host.mcp.tasks.call('continue_task',{taskId:one.taskId,requestId:'synthetic-first-answer',approval:{id:pendingRequests[0].id,decision:'accept'}});
    await w.until(completed(one),'answered');assert.equal(w.host.lanes.list.length,1);
  }),
  ()=>world('history never comes from an old copy, even after a lost reply',{laneOptions:{idleMs:0}},async w=>{
    const {history}=require('../runtime/service-task-chat.cjs');
    const one=await w.submit('1');await w.until(running(w,one),'first');w.set({default:'complete'});await w.until(completed(one),'first done');
    // The root process opened the chat again, but its reply was lost.
    const root=w.host.lanes.list[0],server=root.core.state.server,request=server.request;
    w.host.core.sessions.get(one.sessionKey).loaded=false;
    const cli=root.provider.cli,send=cli.request.bind(cli);
    cli.request=async(method,...args)=>{const result=await send(method,...args);if(method==='thread/resume')throw Error('Synthetic lost reply');return result;};
    await assert.rejects(history({core:await w.host.readerOf(one),tasks:w.host.mcp.tasks,task:one,cursor:'@latest'}));
    cli.request=send;assert.equal(server.request,request);
    w.set({default:'hold'});const a=await w.submit('a');await w.until(running(w,a),'root taken');
    await w.more(one,'moved');await w.until(()=>w.of(one).length===2 && running(w,one)(),'moved');
    w.set({default:'complete'});await w.until(completed(one,a),'moved done');
    for(let n=0;n<20 && w.host.lanes.list.length>1;n++){await w.host.lanes.sweep();await pause(20);}
    assert.equal(w.host.lanes.list.length,1);
    const core=await w.host.readerOf(one);assert.notEqual(core,root.core,'A new process reads the chat');
    const page=await history({core,tasks:w.host.mcp.tasks,task:one,cursor:'@latest'});
    assert.equal(page.items.filter(item=>item.type==='agentMessage').length,2);
  }),
  ()=>world('a provider that never answers leaves a continuation unsent',{},async w=>{
    const one=await w.submit('1');await w.until(running(w,one),'first');w.set({default:'complete'});await w.until(completed(one),'done');
    w.poller.dispose();await w.host.dispose();w.host=null;await w.open('synthetic-second');
    const task=w.host.mcp.tasks.get(one.taskId);
    w.host.provider.start=async()=>{throw Object.assign(Error('Synthetic incompatible provider'),{code:'PROVIDER_INCOMPATIBLE',reason:'action_required'});};
    await w.more(task,'refused');await w.until(()=>task.state==='error','stopped');
    assert.equal(task.recoveryRequired,false);assert.match(task.error,/action_required/);assert.equal(w.turns().length,1);
  }),
  ()=>world('a wait cancelled while its chat moves is not started again',{accounts:['a','b']},async w=>{
    const one=await w.submit('1');await w.until(running(w,one),'running');
    w.exhaust('a','b');w.set({default:'limit'});await w.until(()=>one.state==='waiting_limit' && one.waitingLimit?.resetAt,'waiting');
    const probes=()=>w.signIns().filter(row=>'prepare' in row).length,reserve=w.host.reserveLane;let cancelled=false;
    w.host.reserveLane=async task=>{const lane=await reserve(task);if(!cancelled){cancelled=true;await w.host.mcp.tasks.call('cancel_task',{taskId:one.taskId,requestId:'synthetic-cancel-wait'});w.before=probes();}return lane;};
    await w.until(()=>{if(one.waitingLimit){one.waitingLimit.resetAt=Date.now();one.nextCheckAt=0;}return cancelled && one.state==='cancelled';},'cancelled');
    await pause(300);assert.equal(probes(),w.before);
  }),
  ()=>world('history of a saved chat before any process started',{},async w=>{
    const one=await w.submit('1');await w.until(running(w,one),'first');w.set({default:'complete'});await w.until(completed(one),'done');
    w.poller.dispose();await w.host.dispose();w.host=null;await w.open('synthetic-second');
    const task=w.host.mcp.tasks.get(one.taskId);assert.equal(await w.host.readerOf(task),w.host.core);
    await w.more(task,'after');await w.until(()=>completed(task)() && w.turns().length===2,'continued');
  }),
  unit,
  ()=>world('service restart reconciles every lane',{},async w=>{
    const one=await w.submit('1'),two=await w.submit('2');await w.until(running(w,one,two),'running');
    const records=[one,two].map(task=>JSON.parse(JSON.stringify(task))),store=w.host.mcp.tasks.store;
    w.poller.dispose();await w.host.dispose({force:true});w.host=null;await w.data.close();
    for(const record of records)store.write('mcp-task',record.taskId,record);
    w.set({default:'complete'});await w.open('synthetic-second');
    const tasks=records.map(record=>w.host.mcp.tasks.get(record.taskId));
    await w.until(()=>tasks.every(task=>['cancelled','error','completed'].includes(task.state) && !task.recoveryRequired),'reconciled');
    assert.equal(w.turns().length,2,'Nothing is replayed');
    for(const task of tasks)await w.more(task,'restart-'+task.taskId);
    await w.until(()=>completed(...tasks)() && w.turns().length===4,'continued');
  }),
  ()=>world('a provider without separate sign-ins keeps one lane',{separate:false},async w=>{
    const one=await w.submit('1'),two=await w.submit('2');await w.until(running(w,one,two),'running');
    assert.equal(w.host.lanes.list.length,1);assert.equal(new Set(w.turns().map(turn=>turn.pid)).size,1);
    assert(w.signIns().every(row=>row.avoid===undefined),'The old wire format is unchanged');
    w.set({default:'complete'});await w.until(completed(one,two),'done');
  }),
  ()=>world('every account exhausted: tasks wait and continue apart',{accounts:['a','b']},async w=>{
    const one=await w.submit('1'),two=await w.submit('2');await w.until(running(w,one,two),'running');
    w.exhaust('a','b');w.set({default:'limit'});
    await w.until(()=>[one,two].every(task=>task.state==='waiting_limit'),'waiting');
    w.set({default:'hold'});w.exhaust();
    const due=()=>{for(const task of [one,two])if(task.waitingLimit?.resetAt)task.waitingLimit.resetAt=Date.now();};
    await w.until(()=>{due();return w.turns().length===4 && running(w,one,two)();},'continued');
    assert.equal(new Set(accountsOf(w,one,two)).size,2);
    w.set({default:'complete'});await w.until(completed(one,two),'done');
  }),
];
(async()=>{
  // Separate roots and processes; three at a time keeps the computer responsive.
  const only=process.env.RUNDIX_LANE_TEST,queue=only?[scenarios[only]]:scenarios.slice(),errors=[];
  await Promise.all([0,1,2].map(async()=>{while(queue.length)try{await queue.shift()();}catch(error){errors.push(error);}}));
  for(const error of errors)console.error(String(error.stack || error).slice(0,5000));
  if(errors.length){process.exitCode=1;return;}
  console.log('PASS lanes: separate accounts, independent limits, sharing, CLI loss, cancel, answers, moved chats, idle close, restart and old providers.');
})();
