require('./test-isolation.cjs').isolate();
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once,EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const {createRequire} = require('node:module');
const vm = require('node:vm');
const {setTimeout:delay} = require('node:timers/promises');
const {createServiceWatchdog,restartHistory,observeWindow} = require('../runtime/service-watchdog.cjs');
const {locations,probeOwner,recoverHung,publish,startService} = require('../runtime/service-endpoint.cjs');
const {processIdentityAsync} = require('../runtime/service-process.cjs');
const {recoveryProcess} = require('../runtime/service-recovery-process.cjs');
const {createWindowRpc} = require('../runtime/service-window-rpc.cjs');
const {createServiceConnection} = require('../runtime/service-connection.cjs');
const {ServiceWindowClient} = require('../runtime/service-window-client.cjs');
const {SessionStore} = require('../runtime/store.cjs');
const generation = 'synthetic-owner';
const testRoot = name=>path.join(process.env.RUNDIX_SERVICE_ROOT,'watchdog-'+name);

function fixture({active = false, recover, restart, probe, ...options} = {}) {
  const calls = [], status = [];
  let time = 0, owner = {state:'hung',generation};
  const watchdog = createServiceWatchdog({
    ...options, now:()=>time, wallNow:options.wallNow || (()=>Date.UTC(2026,0,2)+time), probe:probe || (async()=>owner),
    recover:async (key,eligible)=>{
      calls.push(key);
      if (recover) await recover(key,eligible);
      owner = {state:'responding',generation:'synthetic-replacement'};
    },
    restart:restart || (async()=>owner.generation),
    onStatus:()=>status.push(watchdog.status().state)
  });
  watchdog.observeActivity(generation,active);
  function tick(ms){time=ms;return watchdog.tick();}
  return {watchdog,calls,status,owner(value,key=generation){owner={state:value,generation:key};},
    elapse(ms){time+=ms;},
    tick,async advance(ms){while(time+5000<ms) await tick(time+5000);await tick(ms);}};
}

async function heartbeatDisconnect(respondsAfterDisconnect) {
  const root=testRoot(respondsAfterDisconnect?'heartbeat-responding':'heartbeat-hung');
  let serverPeer;
  const service=await startService({root,ipc:{
    hello:()=>({spaces:[],capabilities:['spaceSnapshot.v1']}),
    onAuthenticated:peer=>{serverPeer=peer;},
    pingDetails:()=>({active:false,activityRevision:0})
  }});
  const client=new ServiceWindowClient({root,trusted:true,workspaceFolders:[],heartbeatIntervalMs:1000});
  client.reconnect=()=>{}; // Keep the synthetic window offline after the failed heartbeat.
  const watch=fixture({active:null,probe:async()=>watchdogOwner});
  let watchdogOwner={state:'hung',generation:service.generation};
  observeWindow(client,watch.watchdog);
  try {
    await service.ready();
    await client.start();
    const disconnected=new Promise(resolve=>client.on('status',status=>{if(status==='disconnected')resolve();}));
    serverPeer.socket.pause(); // The regular heartbeat must time out and close the real peer.
    await Promise.race([disconnected,delay(8000,undefined,{ref:false}).then(()=>assert.fail('heartbeat did not disconnect'))]);
    assert.equal(client.peer,null);
    if (respondsAfterDisconnect) {
      watchdogOwner=await probeOwner({root});
      assert.equal(watchdogOwner.state,'responding');
      await watch.tick(0);
      watchdogOwner={state:'hung',generation:service.generation};
    }
    const threshold=respondsAfterDisconnect?600000:120000;
    await watch.tick(0);
    await watch.advance(threshold-1);
    assert.deepEqual(watch.calls,[]);
    await watch.tick(threshold);
    assert.deepEqual(watch.calls,[service.generation]);
  } finally {
    watch.watchdog.dispose();
    client.close();
    await service.dispose();
  }
}

async function nativeTreeRace() {
  const root = path.join(process.env.RUNDIX_SERVICE_ROOT,'watchdog-tree');
  const directory = path.join(root,'versions','1-synthetic','runtime');
  const current = path.join(root,'versions','2-synthetic','runtime','service-main.cjs');
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  const entryPath = path.join(directory,'service-main.cjs');
  const endpointPath = JSON.stringify(require.resolve('../runtime/service-endpoint.cjs'));
  fs.writeFileSync(entryPath,`const endpoint = require(${endpointPath});\n`+String.raw`
    const {spawn}=require('node:child_process');
    const spawnFixture=kind=>spawn(process.execPath,[__filename,kind],{stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});
    // Safety net for an orphaned fixture; process-tree helpers on a loaded machine can take most of a minute.
    setTimeout(()=>process.exit(0),170000);
    if(process.argv[2]==='--service-root' && !process.send){
      endpoint.startService({root:process.argv[3],entryPath:__filename,call:async method=>{
        if(method!=='synthetic.stop')return 'synthetic-replacement';
        setImmediate(()=>service.dispose().then(()=>process.exit(0)));
        return true;
      }}).then(async value=>{service=value;await service.ready();});
      let service;
    }else if(process.argv[2]==='--service-root'){
      let responding=false;
      process.on('message',value=>{responding=value;process.send('updated');});
      const child=spawnFixture('--synthetic-child');
      child.once('message',grandchild=>{
        require('node:net').createServer(socket=>socket.once('data',chunk=>{
          if(!responding)return;
          const {id}=JSON.parse(chunk.toString());
          socket.write(JSON.stringify({jsonrpc:'2.0',id,result:{generation:'synthetic-owner',status:'ready'}})+'\n');
        })).listen(process.env.RUNDIX_SYNTHETIC_ADDRESS,()=>process.send([child.pid,grandchild]));
      });
      process.on('disconnect',()=>{child.disconnect();process.exit(0);});
    }else if(process.argv[2]==='--synthetic-child'){
      const grandchild=spawnFixture('--synthetic-grandchild');
      grandchild.once('message',()=>process.send(grandchild.pid));
      process.on('disconnect',()=>{grandchild.disconnect();process.exit(0);});
    }else{
      process.send('ready');
      process.on('disconnect',()=>process.exit(0));
    }
  `);
  fs.mkdirSync(path.dirname(current),{recursive:true});
  fs.copyFileSync(entryPath,current);
  fs.writeFileSync(path.join(root,'installation.json'),JSON.stringify({
    schemaVersion:1,nodePath:process.execPath,entryPath:current,adapterPath:current
  }),{mode:0o600});
  const where = locations({root});
  const child = spawn(process.execPath,[entryPath,'--service-root',root],{
    detached:true,windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],
    env:{...process.env,RUNDIX_SYNTHETIC_ADDRESS:where.address}
  });
  const unrelated = spawn(process.execPath,[entryPath,'--synthetic-grandchild'],{
    windowsHide:true,stdio:['ignore','ignore','ignore','ipc']
  });
  const exited = new Promise(resolve=>child.once('exit',resolve));
  const unrelatedExited = new Promise(resolve=>unrelated.once('exit',resolve));
  const connection = createServiceConnection({root,pingTimeoutMs:500});
  let replacement;
  const stopWait = async pid=>{
    for (let i=0;i<20;i++) {
      if ((await processIdentityAsync(pid)).state === 'dead') return;
      await delay(50);
    }
    assert.fail('Synthetic process survived job shutdown');
  };
  try {
    const [[descendants]] = await Promise.all([
      once(child,'message',{signal:AbortSignal.timeout(10000)}),
      once(unrelated,'message',{signal:AbortSignal.timeout(10000)})
    ]);
    const {processStart} = await processIdentityAsync(child.pid);
    const identity = {pid:child.pid,processStart,entryPath};
    publish(where,{version:2,endpoint:{kind:where.kind,address:where.address},...identity,
      generation,secret:'a'.repeat(64),status:'ready'});
    const processTree = recoveryProcess(root), options = {root,pingTimeoutMs:100};
    assert.equal(await processTree.verifyEntry(identity),true,'Previous installed version is recoverable');
    const link = path.join(root,'versions','3-synthetic');
    fs.symlinkSync(path.dirname(directory),link,'junction');
    assert.equal(processTree.verifyRegistration({...identity,entryPath:path.join(link,'runtime','service-main.cjs')}),false);
    assert.equal(await processTree.verifyEntry({...identity,entryPath:path.join(directory,'other.cjs')}),false);
    assert.equal(await processTree.verifyEntry({...identity,processStart:String(BigInt(processStart)-10000000n)}),false);
    assert.equal(await processTree.verifyEntry({...identity,pid:unrelated.pid,processStart:(await processIdentityAsync(unrelated.pid)).processStart}),false);
    await assert.rejects(recoverHung({...options,...processTree,generation:'synthetic-older-owner'}),{code:'owner_unverified'});
    // Return one stale row for a synthetic descendant that already exited.
    // Point the real fixture grandchild at that row to exercise orphan reporting.
    const gone = spawn(process.execPath,['-e',''],{windowsHide:true,stdio:'ignore'});
    await once(gone,'exit');
    const helperFile = require.resolve('../runtime/service-recovery-process.cjs');
    function helperWith(transform) {
      const source = transform(fs.readFileSync(helperFile,'utf8'));
      const fixtureModule = {exports:{}};
      vm.runInThisContext('(function(require,module){'+source+'\n})')(createRequire(helperFile),fixtureModule);
      return fixtureModule.exports.recoveryProcess(root);
    }
    function withStaleRow(orphan) {
      return helperWith(source=>source.replace('    foreach ($child in $rows) {',`
            $rows = @($rows | ForEach-Object { [PSCustomObject]@{ProcessId=$_.ProcessId;ParentProcessId=$_.ParentProcessId;CreationDate=$_.CreationDate} })
            $rows = @([PSCustomObject]@{ProcessId=${gone.pid};ParentProcessId=$target.pid;
              CreationDate=[DateTime]::FromFileTimeUtc($owner.Start+1)}) + $rows
            ${orphan ? `foreach ($row in $rows) { if ($row.ProcessId -eq ${descendants[1]}) { $row.ParentProcessId = ${gone.pid} } }` : ''}
    foreach ($child in $rows) {
      `));
    }
    const blocked=helperWith(source=>source.replace("Add-Type @'", "throw 'synthetic blocked helper'\nAdd-Type @'"));
    await assert.rejects(recoverHung({...options,...blocked,verifyEntry:processTree.verifyRegistration,generation}),
      {code:'watchdog_helper_failed'});
    assert.equal((await processIdentityAsync(child.pid)).state,'alive');
    await assert.rejects(recoverHung({...options,...withStaleRow(true),generation}),{code:'recovery_required'});
    assert.equal((await processIdentityAsync(child.pid)).state,'alive','Uncontained grandchild prevented shutdown');
    async function setResponding(value) {
      const ack=once(child,'message',{signal:AbortSignal.timeout(5000)});
      child.send(value);await ack;
    }
    await assert.rejects(recoverHung({...options,...processTree, generation,
      stopVerified:(identity,authorize)=>processTree.stopVerified(identity,async()=>{
        await setResponding(true);
        await authorize();
      })
    }),{code:'owner_responding'});
    assert.equal((await processIdentityAsync(child.pid)).state,'alive');
    await setResponding(false);
    let stops = 0, restarts = 0;
    const watchers = [0,1].map(()=>fixture({
      recover:key=>recoverHung({...options,generation:key,verifyEntry:processTree.verifyEntry,
        stopVerified:async (verified,authorize)=>{stops++;await withStaleRow(false).stopVerified(verified,authorize);}}),
      restart:async()=>{restarts++;replacement=await connection.connect();return replacement.generation;}
    }));
    await Promise.all(watchers.map(watch=>watch.tick(0)));
    await Promise.all(watchers.map(watch=>watch.advance(120000)));
    assert.equal(stops,1);assert.equal(restarts,1);
    assert(replacement);
    assert.notEqual(replacement.generation,generation);
    assert.equal(await replacement.call('synthetic.check'),'synthetic-replacement');
    assert.equal((await probeOwner(options)).state,'responding');
    assert.equal((await processIdentityAsync(unrelated.pid)).state,'alive');
    await Promise.all(descendants.map(stopWait));
  } finally {
    try{await replacement?.call('synthetic.stop',{},3000);}catch{}
    connection.close();
    if (child.connected) child.disconnect();
    if (unrelated.connected) unrelated.disconnect();
    await Promise.all([exited,unrelatedExited]);
  }
}

async function sharedFailure() {
  const root=testRoot('shared-failure'),where=locations({root});
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  const server=net.createServer(socket=>socket.resume());
  await new Promise(resolve=>server.listen(where.address,resolve));
  publish(where,{version:2,endpoint:{kind:where.kind,address:where.address},pid:50000,
    processStart:'synthetic-start',entryPath:'synthetic-entry',generation,secret:'a'.repeat(64),status:'ready'});
  const epoch=Date.UTC(2026,0,2), attempts=[], codes=[];
  let time=0, release, entered;
  const blocked = new Promise(resolve=>{release=resolve;});
  const verifying = new Promise(resolve=>{entered=resolve;});
  function window() {
    const watchdog = createServiceWatchdog({root,now:()=>time,wallNow:()=>epoch+time,
      probe:async()=>({state:'hung',generation}),log:code=>codes.push(code),restart:()=>assert.fail('unexpected restart'),
      recoverOwner:options=>recoverHung({...options,pingTimeoutMs:25,inspectProcess:()=>({state:'alive',processStart:'synthetic-start'})}),
      inspectInstallation:()=>({
        async verifyRegistration(){
          attempts.push(time);entered();await blocked;
          return true;
        },
        stopVerified(){throw Object.assign(Error('SYNTHETIC_PRIVATE_ERROR'),{code:'watchdog_helper_failed'});}
      })});
    watchdog.observeActivity(generation,false);
    return watchdog;
  }
  const windows=[window(),window()];
  try {
    for (;time<120000;time+=5000) await Promise.all(windows.map(watch=>watch.tick()));
    const first=windows[0].tick();await verifying;
    const second=windows[1].tick();release();
    await Promise.all([first,second]);
    assert.deepEqual(attempts,[120000]);
    assert.deepEqual(codes,['service_watchdog_helper_failed']);
    assert(windows.every(watch=>watch.status().state==='hung'));
    const reloaded=window();
    time=125000;await reloaded.tick();
    for (;time<180000;time+=5000) await windows[1].tick();
    assert.deepEqual(attempts,[120000]);
    await windows[1].tick();
    assert.deepEqual(attempts,[120000,180000]);
  } finally {
    release();
    await new Promise(resolve=>server.close(resolve));
  }
}

(async()=>{
  let count = 0, failed = 0;
  const test = async (name,fn)=>{
    try {await fn();count++;console.log('ok service watchdog: '+name);}
    catch(error) {failed++;console.error('FAIL service watchdog: '+name,error);}
  };
  await test('heartbeat timeout caused by a hang preserves two-minute idle evidence',()=>heartbeatDisconnect(false));
  await test('responding while the window is offline requires ten minutes',()=>heartbeatDisconnect(true));
  await test('a slow recovery failure preserves continuity and both retry delays',async()=>{
    let tries=0;
    const watch=fixture({recover:async()=>{
      if (++tries<=2) {watch.elapse(30000);throw Error('synthetic timeout');}
    }});
    await watch.tick(0);await watch.advance(120000);
    await watch.tick(155000);
    assert.equal(watch.watchdog.status().hungSince,Date.UTC(2026,0,2));
    await watch.advance(209999);assert.equal(tries,1);
    await watch.tick(210000);assert.equal(tries,2);
    await watch.advance(359999);assert.equal(tries,2);
    await watch.tick(360000);assert.equal(tries,3);
  });
  await test('probe duration cannot create an observation gap',async()=>{
    const watch=fixture({probe:async()=>{
      watch.elapse(18000);
      return {state:'hung',generation};
    }});
    await watch.tick(0);await watch.tick(23000);
    assert.equal(watch.watchdog.status().hungSince,Date.UTC(2026,0,2)+18000);
  });
  await test('future budget timestamps are expired after clock correction',()=>{
    const root=testRoot('clock-reset'),time=Date.UTC(2026,0,2), future=time+30*86400000;
    const history=restartHistory(root,()=>time),store=new SessionStore(path.join(root,'state'));
    store.write('watchdog','budget',{attempts:[future],retry:{generation,until:future,delay:60000}});
    assert.equal(history.decision(generation),null);
    history.reserve(generation);
    assert.deepEqual(store.read('watchdog','budget').attempts,[time]);
    store.write('watchdog','budget',{attempts:[future],retry:{generation,at:future,delay:60000}});
    history.failed(generation);
    assert.deepEqual(store.read('watchdog','budget'),{attempts:[],retry:{generation,at:time,delay:60000}});
  });
  await test('transient budget reads fail closed once per hang without escalating backoff',async()=>{
    const root=testRoot('history-busy'), history=restartHistory(root),codes=[];
    const budget=new SessionStore(path.join(root,'state')).file('watchdog','budget');
    const watch=fixture({history,log:code=>codes.push(code)});
    const lstat=fs.lstatSync;
    try {
      fs.lstatSync=(file,...args)=>{
        if (file===budget) throw Object.assign(Error(),{code:'EPERM'});
        return lstat(file,...args);
      };
      await watch.tick(0);await watch.advance(130000);
      assert.deepEqual(watch.calls,[]);
      assert.deepEqual(codes,['service_watchdog_history_unavailable']);
    } finally {fs.lstatSync=lstat;}
    await watch.tick(135000);
    assert.deepEqual(watch.calls,[generation]);
  });
  await test('corrupt budget is repaired under the startup lease and skips the acting poll',async()=>{
    const root=testRoot('history-corrupt'),history=restartHistory(root),codes=[];
    const file=new SessionStore(path.join(root,'state')).file('watchdog','budget');
    fs.writeFileSync(file,'{synthetic corrupt data');
    const watch=fixture({history,log:code=>codes.push(code)});
    const release=new SessionStore(root).acquire('service-startup');
    try {
      await watch.tick(0);await watch.advance(120000);
      assert.equal(fs.readFileSync(file,'utf8'),'{synthetic corrupt data');
    } finally {release();}
    await watch.tick(125000);
    assert.deepEqual(watch.calls,[]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{attempts:[]});
    assert.deepEqual(codes,['service_watchdog_history_repaired']);
    await watch.tick(130000);assert.deepEqual(watch.calls,[generation]);
  });
  await test('idle owner at two minutes, once',async()=>{
    const watch=fixture();
    await watch.tick(0);await watch.advance(119999);
    assert.equal(watch.calls.length,0);
    assert.equal(watch.watchdog.status().hungSince,Date.UTC(2026,0,2));
    await watch.advance(120000);await watch.tick(125000);
    assert.deepEqual(watch.calls,[generation]);
    assert.deepEqual(watch.status,['hung','restarting','running']);
  });
  await test('sleep and missed probe intervals reset the elapsed measurement',async()=>{
    for (const active of [false,true]) {
      const watch=fixture({active});
      await watch.tick(0);
      await watch.tick(3600000);
      assert.deepEqual(watch.calls,[]);
      assert.equal(watch.watchdog.status().hungSince,Date.UTC(2026,0,2)+3600000);
      await watch.advance(3600000+(active?600000:120000));
      assert.equal(watch.calls.length,1);
    }
  });
  await test('five-second ping budget and a single probe in flight',async()=>{
    let resolve, probing=0;
    const waiting=new Promise(done=>{resolve=done;});
    const watch=fixture({probe:async (_signal,options)=>{
      assert.equal(options.pingTimeoutMs,5000);
      probing++;return waiting;
    }});
    const first=watch.tick(0), second=watch.tick(5000);
    assert.equal(first,second);
    resolve({state:'responding',generation});await first;
    assert.equal(probing,1);
    assert.equal(watch.watchdog.status().state,'running');
  });
  await test('blocked identity probe logs one fixed code and remains unverified',async()=>{
    const codes=[];
    const watch=fixture({probe:async (_signal,options)=>{
      options.onInspectFailure();
      return {state:'unverified',generation};
    },log:code=>codes.push(code)});
    await watch.tick(0);await watch.advance(120000);
    assert.deepEqual(codes,['service_watchdog_helper_failed']);
    assert.equal(watch.watchdog.status().state,null);
    assert.equal(watch.watchdog.status().inspectionFailed,true);
    assert.deepEqual(watch.calls,[]);
  });
  await test('a verified PID does not hide a failed recovery helper during backoff',async()=>{
    const watch=fixture({recover:async()=>{throw Object.assign(Error(),{code:'watchdog_helper_failed'});}});
    await watch.tick(0);await watch.advance(120000);
    assert.equal(watch.watchdog.status().inspectionFailed,true);
    await watch.tick(125000);
    assert.equal(watch.watchdog.status().inspectionFailed,true);
    watch.owner('responding');await watch.tick(130000);
    assert.equal(watch.watchdog.status().inspectionFailed,undefined);
  });
  await test('status is safe after recovery clears the observation and reconnect fails',async()=>{
    const watch=fixture({restart:async()=>{throw Object.assign(Error(),{code:'watchdog_paused'});}});
    await watch.tick(0);await watch.advance(120000);
    assert.deepEqual(watch.watchdog.status(),{state:null,hungSince:null});
  });
  await test('idle evidence from a different generation cannot shorten the hang threshold',async()=>{
    const watch=fixture();
    await watch.tick(0);await watch.advance(115000);
    watch.watchdog.observeDisconnected();
    watch.watchdog.observeActivity('synthetic-different-generation',false);
    await watch.advance(599999);
    assert.deepEqual(watch.calls,[]);
    await watch.tick(600000);
    assert.deepEqual(watch.calls,[generation]);
  });
  await test('active or unknown task evidence waits ten minutes',async()=>{
    for (const active of [true,null]) {
      const watch=fixture({active});
      await watch.tick(0);await watch.advance(120000);await watch.advance(599999);
      assert.equal(watch.calls.length,0);
      await watch.advance(600000);
      assert.equal(watch.calls.length,1);
    }
  });
  await test('responding, unverified and unknown owners are never recovered',async()=>{
    for (const state of ['responding','unverified','unknown','dead','absent']) {
      const watch=fixture();watch.owner(state);
      await watch.tick(0);await watch.advance(600000);
      assert.equal(watch.calls.length,0);
    }
  });
  await test('flapping and replacement generations reset the hung timer',async()=>{
    const watch=fixture();
    await watch.tick(0);watch.owner('responding');await watch.tick(119000);
    watch.owner('hung');await watch.advance(120000);await watch.advance(239999);
    assert.equal(watch.calls.length,0);
    watch.owner('hung','synthetic-replacement');await watch.tick(240000);
    await watch.advance(360000);
    assert.equal(watch.calls.length,0);
    await watch.advance(840000);
    assert.deepEqual(watch.calls,['synthetic-replacement']);
  });
  await test('failed recovery is single-flight and backs off before retry',async()=>{
    let attempts = 0;
    const watch=fixture({recover:async()=>{if (++attempts <= 2) throw Error('synthetic_failure');}});
    await watch.tick(0);
    await watch.advance(115000);
    await Promise.all([watch.tick(120000),watch.tick(120000)]);
    await watch.advance(179999);assert.equal(attempts,1);
    await watch.advance(180000);await watch.advance(299999);assert.equal(attempts,2);
    await watch.advance(300000);assert.equal(attempts,3);
  });
  await test('late task evidence revokes early eligibility and disposal cancels polling',async()=>{
    const watch=fixture({recover:async (key,eligible)=>{
      watch.watchdog.observeActivity(key,true);
      assert.equal(eligible(),false);
      throw Error('synthetic_busy');
    }});
    await watch.tick(0);await watch.advance(120000);watch.watchdog.dispose();
    await watch.advance(600000);
    assert.deepEqual(watch.calls,[generation]);
  });
  await test('response confirmed during recovery resets the timer',async()=>{
    const watch=fixture({recover:async()=>{throw Object.assign(Error(),{code:'service_busy',reason:'owner_responding'});}});
    await watch.tick(0);await watch.advance(120000);
    assert.equal(watch.watchdog.status().state,'running');
    await watch.tick(125000);await watch.advance(180000);
    assert.deepEqual(watch.calls,[generation]);
  });
  await test('empty-workspace windows see task and turn changes after reconnect',async()=>{
    const task={state:'running',space:'synthetic-space'},session={turnId:null};
    const rpc=createWindowRpc({generation,tasks:()=>({tasks:new Map([['synthetic-task',task]])}),
      core:()=>({sessions:new Map([['synthetic-session',session]])})});
    async function connect() {
      const peer=new EventEmitter(),events=[];
      peer.signal=new AbortController().signal;
      peer.send=event=>events.push(event);
      await rpc.hello({binding:{trusted:true,workspaceFolders:[],windowId:'synthetic-window'}},peer);
      return {peer,events};
    }
    const first=await connect();
    assert.equal(first.peer.windowActivity.active,true);
    first.peer.emit('closed');
    task.state='completed';rpc.taskChanged(task);
    const second=await connect();
    assert.equal(second.peer.windowActivity.active,false);
    task.state='waiting_approval';rpc.taskChanged(task);
    task.state='completed';rpc.taskChanged(task);
    session.turnId='synthetic-turn';rpc.sessionChanged(session);
    assert.deepEqual(second.events.map(event=>event.params.active),[true,false,true]);
  });
  await test('dispatch, pending continuation and reconciliation are active',async()=>{
    const task={taskId:'synthetic-task'},starting=new Set();
    const rpc=createWindowRpc({generation,tasks:()=>({tasks:new Map([[task.taskId,task]]),starting}),
      core:()=>({sessions:new Map()})});
    const peer = new EventEmitter();
    peer.signal=new AbortController().signal;peer.send=()=>{};
    await rpc.hello({binding:{trusted:true,workspaceFolders:[],windowId:'synthetic-window'}},peer);
    task.state='queued';assert.equal(rpc.pingDetails(peer).active,false);
    starting.add(task.taskId);assert.equal(rpc.pingDetails(peer).active,true);
    starting.clear();task.state='waiting_limit';assert.equal(rpc.pingDetails(peer).active,false);
    task.limitContinuation={state:'pending'};assert.equal(rpc.pingDetails(peer).active,true);
    delete task.limitContinuation;task.nextInput='Synthetic pending continuation';
    assert.equal(rpc.pingDetails(peer).active,true);
    delete task.nextInput;task.state='error';task.recoveryRequired=true;
    assert.equal(rpc.pingDetails(peer).active,true);
    task.recoveryRequired=false;task.state='completed';task.needsReconcile=true;
    assert.equal(rpc.pingDetails(peer).active,true);
    task.needsReconcile=false;assert.equal(rpc.pingDetails(peer).active,false);
  });
  await test('restart cooldown and rolling-hour cap survive reload and apply across windows',async()=>{
    const root=testRoot('cap'),epoch=Date.UTC(2026,0,2), codes=[];
    let time=epoch;
    const original=restartHistory(root,()=>time), other=restartHistory(root,()=>time);
    original.reserve(generation);
    time+=899999;
    assert.throws(()=>other.reserve('synthetic-next'),{code:'watchdog_paused'});
    time++;
    other.reserve('synthetic-next');
    time+=900000;
    original.reserve('synthetic-third');
    time+=900000;
    const reloaded=restartHistory(root,()=>time);
    const watch=fixture({history:reloaded,log:code=>codes.push(code)});
    await watch.tick(0);await watch.advance(119999);
    assert.equal(watch.watchdog.status().state,'hung');
    assert.deepEqual(codes,[]);
    await watch.tick(120000);
    assert.equal(watch.watchdog.status().state,'paused');
    assert.equal(watch.watchdog.status().resumeAt,epoch+3600000);
    assert.deepEqual(watch.calls,[]);
    assert.deepEqual(codes,['service_watchdog_paused']);
    time=epoch+3600000;
    assert.equal(reloaded.decision('synthetic-fourth'),null);
    await watch.tick(125000);
    assert.deepEqual(watch.calls,[generation]);
  });
  await test('idle exit, handover and saturated endpoint cannot trigger recovery',async()=>{
    const root=testRoot('exit'),service=await startService({root}),sockets=[];
    try {
      await service.ready();
      for (let i=0;i<64;i++) {
        const socket=net.createConnection(locations({root}).address);
        sockets.push(socket);await once(socket,'connect');
      }
      const deadline=Date.now()+3000;
      while(service.clients()<64 && Date.now()<deadline)await delay(10);
      assert.equal(service.clients(),64);
      assert.equal((await probeOwner({root})).state,'unverified');
      for(const socket of sockets)socket.destroy();
      for (const settings of [{},{allowProbe:true}]) {
        service.pause(settings);
        const watch=fixture({probe:()=>probeOwner({root})});
        await watch.tick(0);await watch.advance(120000);
        assert.equal(watch.watchdog.status().state,'running');
        assert.equal(watch.calls.length,0);
        await assert.rejects(recoverHung({root,verifyEntry:()=>assert.fail('responding owner verified'),
          stopVerified:()=>assert.fail('responding owner stopped')}),{reason:'owner_responding'});
        service.resume();
      }
    } finally {
      for(const socket of sockets)socket.destroy();
      await service.dispose();
    }
  });
  await test('shutdown probe grace expires and cannot be extended by retrying pause',async()=>{
    let time=0;
    const root=testRoot('exit-deadline'),service=await startService({root,shutdownNow:()=>time});
    try {
      await service.ready();
      for (const settings of [{},{allowProbe:true}]) {
        service.pause(settings);
        time+=59999;
        assert.equal((await probeOwner({root})).state,'responding');
        service.pause(settings);
        time++;
        assert.equal((await probeOwner({root})).state,'hung');
        service.resume();
        assert.equal((await probeOwner({root})).state,'responding');
      }
    } finally {await service.dispose();}
  });
  await test('throwing status and eligibility callbacks do not stop the scheduler',async()=>{
    const callbacks=[],codes=[];
    let time=0, probes=0;
    const watch=createServiceWatchdog({now:()=>time,probe:async()=>{probes++;return {state:'hung',generation};},
      onStatus(){throw Error('synthetic status');},canRecover(){throw Error('synthetic policy');},
      log:code=>codes.push(code),recover:()=>assert.fail('unexpected recovery'),
      scheduleTimer:callback=>callbacks.push(callback),cancelTimer:()=>{}});
    watch.observeActivity(generation,false);watch.start();
    for(;time<=130000;time+=5000) {
      assert.equal(callbacks.length,1);await callbacks.shift()();
    }
    assert.equal(probes,27);
    assert(codes.every(code=>code==='service_watchdog_callback_failed'));
    watch.dispose();
  });
  await test('only the leased window runs verification and helper failure shares the retry delay',sharedFailure);
  await test('restart timestamp survives a new window',()=>{
    const root=path.join(process.env.RUNDIX_SERVICE_ROOT,'watchdog-history');
    const history=restartHistory(root);
    assert.equal(history.read(),null);
    history.mark(generation);
    history.confirm(generation);
    assert.equal(history.read(),null);
    const other=restartHistory(root);
    other.confirm('synthetic-replacement');
    assert(Number.isFinite(other.read()));
    assert.equal(other.read(),history.read());
    const store=new (require('../runtime/store.cjs').SessionStore)(path.join(root,'state'));
    store.write('watchdog','restart',{at:Number.MAX_SAFE_INTEGER});
    assert.equal(other.read(),null);
  });
  if (process.platform === 'win32')
    await test('Windows helper refusal, vanished child, orphan report and previous-version tree recovery',nativeTreeRace);
  if (failed) process.exitCode=1;
  else console.log('PASS service watchdog: '+count+' groups.');
})().catch(error=>{console.error(error);process.exitCode=1;});
