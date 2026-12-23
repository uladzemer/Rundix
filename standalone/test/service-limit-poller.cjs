require('./test-isolation.cjs').isolate();
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createLimitPoller} = require('../runtime/service-limit-poller.cjs');
const {createHeadlessHost}=require('../runtime/service-headless-host.cjs');
const {fixture}=require('./service-fixture.cjs');
async function main() {
  const pollMs=1000000;
  let now = 100000, calls = 0, saves = 0, schedules = 0, outcome, releaseProbe, probeError;
  const provider = new EventEmitter();
  provider.prepareTurn = async (_task, options) => {calls++; assert.equal(options.mode, 'probe'); if (releaseProbe) await new Promise(resolve => {releaseProbe = resolve;}); if(probeError)throw probeError;return outcome;};
  const tasks = new Map(Array.from({length:100}, (_, index) => ['synthetic-' + index, {taskId:'synthetic-' + index, space:'synthetic-space', waitId:'synthetic-wait-' + index,
    state:'waiting_limit', waitingLimit:{resetAt:null, reason:'limits_unknown'}, revision:1, nextCheckAt:0}]));
  const host = {provider, core:{connect:async () => {}}, mcp:{tasks:{tasks, store:{write() {}}, save(task) {saves++; task.revision++;}, schedule() {schedules++;}, release() {}}}};
  const poller = createLimitPoller({host, now:() => now, pollMs});
  try {
    outcome = {kind:'unavailable', code:'LIMITS_UNKNOWN', retryAfterMs:90000};
    releaseProbe = true; const probing = poller.tick(); await Promise.resolve(); await Promise.resolve();
    await poller.tick(); assert.equal(calls, 1); releaseProbe(); releaseProbe = null; await probing;
    assert.equal(saves, 0, 'Unchanged quota result does not bump task revisions');
    now += 60000; await poller.tick(); assert.equal(calls, 1, 'retryAfterMs is a lower bound');
    now += 30000; await poller.tick(); assert.equal(calls, 2);
    now += 119999; await poller.tick(); assert.equal(calls, 2, 'Unknown backoff doubles globally');
    now++; outcome = {kind:'ready'}; await poller.tick(); assert.equal(calls, 3);
    assert.equal(saves, 100); assert.equal(schedules, 1); assert([...tasks.values()].every(task => task.state === 'queued'));
    const one = tasks.values().next().value; one.state = 'waiting_limit'; one.waitingLimit = {resetAt:now + 100, reason:'low_remaining'};
    await poller.tick(); assert.equal(calls, 3); now += 100; await poller.tick(); assert.equal(calls, 4, 'Known reset requires a fresh probe');
    // An account added to the pool is found long before the known reset.
    one.state = 'waiting_limit'; one.waitingLimit = {resetAt:now + 86400000, reason:'exhausted'};one.nextCheckAt=now;
    now += 119999; await poller.tick(); assert.equal(calls, 4, 'Early rechecks are rate limited');
    now++; await poller.tick(); assert.equal(calls, 5); assert.equal(one.state, 'queued', 'A new account ends the wait before the reset'); calls--;
    one.state = 'waiting_limit'; one.waitingLimit = {resetAt:null, reason:'active_turns'}; one.nextCheckAt = now + 500;one.retryNotBefore=now+500;
    provider.emit('idle'); await Promise.resolve(); assert.equal(calls, 4); now += 500; await poller.tick(); assert.equal(calls, 5);
    const fresh={taskId:'synthetic-new',space:'synthetic-other-space',waitId:'synthetic-new-wait',state:'waiting_limit',waitingLimit:{resetAt:null,reason:'active_turns'},nextCheckAt:now};
    tasks.set(fresh.taskId,fresh);one.state='waiting_limit';one.waitingLimit={resetAt:null,reason:'limits_unknown'};one.nextCheckAt=now;
    outcome={kind:'unavailable',code:'LIMITS_UNKNOWN',retryAfterMs:0};await poller.tick();const backed=calls;
    fresh.waitingLimit={resetAt:null,reason:'active_turns'};fresh.nextCheckAt=now;fresh.retryNotBefore=now;
    provider.emit('idle');await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,backed+1,'New active waiter/idle is not gated by old unknown backoff');
    const newcomer={...fresh,taskId:'synthetic-fresh',waitId:'synthetic-fresh-wait',nextCheckAt:now};tasks.set(newcomer.taskId,newcomer);
    probeError=Object.assign(Error('Synthetic restart'),{code:'PROVIDER_UNAVAILABLE'});await poller.tick();assert.equal(newcomer.state,'waiting_limit');assert.equal(one.state,'waiting_limit');
    let cancelled=0;provider.cancelWait=async()=>{cancelled++;};probeError=Object.assign(Error('Synthetic auth'),{code:'AUTH_REQUIRED'});
    now+=pollMs;newcomer.nextCheckAt=now;one.nextCheckAt=fresh.nextCheckAt=now+pollMs;
    await poller.tick();assert.equal(newcomer.state,'error');assert.equal(one.state,'waiting_limit');assert.equal(cancelled,1);
    provider.cli={needsAuthentication:true};
    let logins=0;
    provider.authenticate=async()=>{logins++;provider.cli.needsAuthentication=false;};
    const prepare=provider.prepareTurn;
    provider.prepareTurn=(...args)=>{assert(!provider.cli.needsAuthentication,'Start and authenticate the stopped CLI before probing');return prepare(...args);};
    one.nextCheckAt=now;probeError=null;outcome={kind:'ready'};
    await poller.tick();
    assert.equal(logins,1);assert.equal(one.state,'queued');
    console.log('PASS recoverBeforeLimitProbe: a limit wait can recover a stopped CLI without a fresh submission.');
    console.log('PASS shared limit poller: 100 waits/one probe, single-flight, unchanged revisions, retry lower bound, backoff, known reset and idle wake.');
  } finally {poller.dispose();}
}

async function neverWaitsLongerThanTheRecheck(){
  for(const failure of [null,Object.assign(Error('Synthetic restart'),{code:'PROVIDER_UNAVAILABLE'})]){
    let now=100000;const probes=[],provider=new EventEmitter();
    provider.prepareTurn=async()=>{probes.push(now);if(failure)throw failure;return {kind:'unavailable',code:'LIMITS_UNKNOWN',retryAfterMs:0};};
    const task={taskId:'synthetic-long',space:'synthetic-space',waitId:'synthetic-wait',state:'waiting_limit',waitingLimit:{resetAt:null,reason:'limits_unknown'},nextCheckAt:0};
    const poller=createLimitPoller({host:{provider,core:{connect:async()=>{}},mcp:{tasks:{tasks:new Map([[task.taskId,task]]),store:{write(){}},save(){},schedule(){},release(){}}}},now:()=>now});
    // An hour of ordinary 15-second ticks, driven here instead of by the timer.
    try{for(let step=0;step<240;step++){await poller.tick();now+=15000;}}finally{poller.dispose();}
    const gaps=probes.slice(1).map((at,index)=>at-probes[index]);
    assert(gaps.length>=25 && Math.max(...gaps)<=120000,'Every wait is rechecked at least every two minutes');
  }
  console.log('PASS neverWaitsLongerThanTheRecheck: unknown limits and connection failures cannot postpone checks beyond two minutes.');
}
async function preserveQuotaBackoffWhileCliCloseIsUnconfirmed(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rundix-poller-close-synthetic-'));
  const data=fixture(root),pollMs=15000;
  let now=Date.now(),host,poller,releaseClose;
  try{
    host=await createHeadlessHost({root,generation:'synthetic-poller-close',taskOptions:{scope:()=> 'synthetic-space'},...data.hostOptions});
    await host.core.connect();
    const {provider}=host,{providerGeneration}=provider.authority;
    await provider.configureByClient({clientId:'synthetic-client',operationId:'synthetic-configure',expectedSelectionRevision:1,
      action:'synthetic',payload:{scenario:'unknown-limits'}});
    const tasks=host.mcp.tasks;tasks.schedule=()=>{};
    async function wait(suffix,nextCheckAt){
      const submitted=await tasks.call('submit_task',{requestId:'synthetic-poller-'+suffix,description:'Synthetic task',acceptanceCriteria:'Synthetic check',projectDirectory:root});
      const row=tasks.get(submitted.taskId);
      Object.assign(row,{state:'waiting_limit',waitId:'synthetic-wait-'+suffix,waitingLimit:{resetAt:null,reason:'limits_unknown'},nextCheckAt});
      tasks.save(row);return row;
    }
    const due=await wait('due',now),future=await wait('future',now+90000);
    const oldCli=data.children[1],kill=oldCli.child.kill.bind(oldCli.child);
    oldCli.child.kill=()=>true;
    releaseClose=()=>{oldCli.child.kill=kill;kill();};
    provider.cli.dispose();
    poller=createLimitPoller({host,now:()=>now,pollMs});
    await poller.tick();
    assert.equal(data.children.length,2,'The real provider cannot replace a CLI before close');
    assert.equal(due.state,'waiting_limit');
    assert.equal(due.nextCheckAt,now);
    assert.equal(future.nextCheckAt,now+90000);
    assert.equal((await provider.status()).counts.prepareTurn,0);
    const activity=provider.handoverActivity;
    now+=pollMs-1;
    await poller.tick();
    assert.equal(provider.handoverActivity,activity,'Transport retries wait until the next polling interval');
    const quotaCheck=due.nextCheckAt;
    now++;
    await poller.tick();
    assert.notEqual(provider.handoverActivity,activity,'The second transport retry runs after one polling interval');
    assert.equal(due.nextCheckAt,quotaCheck,'A repeated transport failure leaves the quota schedule unchanged');
    const retried=provider.handoverActivity;
    now+=2*pollMs-1;
    await poller.tick();
    assert.equal(provider.handoverActivity,retried,'Repeated transport failures double the connection retry interval');

    releaseClose();releaseClose=null;await oldCli.closed;
    now++;
    await provider.authenticate();
    await poller.tick();
    assert.equal(provider.authority.providerGeneration,providerGeneration);
    assert.equal(data.children.length,3);
    assert.equal((await provider.status()).counts.prepareTurn,1);
    assert.equal(due.nextCheckAt,now+60000,'The first quota result still uses the initial quota backoff');
    console.log('PASS preserveQuotaBackoffWhileCliCloseIsUnconfirmed: real CLI restart failure preserves quota scheduling.');
  }finally{
    poller?.dispose();releaseClose?.();await host?.dispose({force:true});await data.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
}
main().then(neverWaitsLongerThanTheRecheck).then(preserveQuotaBackoffWhileCliCloseIsUnconfirmed).catch(error => {console.error(error); process.exitCode = 1;});
