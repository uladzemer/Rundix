require('./test-isolation.cjs').isolate();
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once,EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const {createServiceWatchdog,restartHistory} = require('../runtime/service-watchdog.cjs');
const {locations,probeOwner,recoverHung,publish} = require('../runtime/service-endpoint.cjs');
const {processIdentityAsync} = require('../runtime/service-process.cjs');
const {recoveryProcess} = require('../runtime/service-recovery-process.cjs');
const {createWindowRpc} = require('../runtime/service-window-rpc.cjs');
const {createServiceConnection} = require('../runtime/service-connection.cjs');
const generation = 'synthetic-owner';

function fixture({active = false, recover, restart, probe} = {}) {
  const calls = [], status = [];
  let time = 0, owner = {state:'hung',generation};
  const watchdog = createServiceWatchdog({
    now:()=>time, wallNow:()=>Date.UTC(2026,0,2)+time, probe:probe || (async()=>owner),
    recover:async (key,eligible)=>{
      calls.push(key);
      if (recover) await recover(key,eligible);
      owner = {state:'responding',generation:'synthetic-replacement'};
    },
    restart:restart || (async()=>owner.generation),
    onStatus:()=>status.push(watchdog.status().state)
  });
  watchdog.observeActivity(generation,active);
  return {watchdog,calls,status,owner(value,key=generation){owner={state:value,generation:key};},
    tick(ms){time=ms;return watchdog.tick();}};
}

async function nativeTreeRace() {
  const root = path.join(process.env.RUNDIX_SERVICE_ROOT,'watchdog-tree');
  const directory = path.join(root,'versions','1-synthetic','runtime');
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  const entryPath = path.join(directory,'service-main.cjs');
  const endpointPath = JSON.stringify(require.resolve('../runtime/service-endpoint.cjs'));
  fs.writeFileSync(entryPath,`const endpoint = require(${endpointPath});\n`+String.raw`
    const {spawn}=require('node:child_process');
    const spawnFixture=kind=>spawn(process.execPath,[__filename,kind],{stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});
    setTimeout(()=>process.exit(0),45000);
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
  fs.writeFileSync(path.join(root,'installation.json'),JSON.stringify({
    schemaVersion:1,nodePath:process.execPath,entryPath,adapterPath:entryPath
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
    assert.equal(await processTree.verifyEntry({...identity,entryPath:path.join(directory,'other.cjs')}),false);
    assert.equal(await processTree.verifyEntry({...identity,processStart:String(BigInt(processStart)-10000000n)}),false);
    assert.equal(await processTree.verifyEntry({...identity,pid:unrelated.pid,processStart:(await processIdentityAsync(unrelated.pid)).processStart}),false);
    await assert.rejects(recoverHung({...options,...processTree,generation:'synthetic-older-owner'}),{code:'owner_unverified'});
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
      probe:()=>probeOwner(options),
      recover:key=>recoverHung({...options,generation:key,verifyEntry:processTree.verifyEntry,
        stopVerified:async (verified,authorize)=>{stops++;await processTree.stopVerified(verified,authorize);}}),
      restart:async()=>{restarts++;replacement=await connection.connect();return replacement.generation;}
    }));
    await Promise.all(watchers.map(watch=>watch.tick(0)));
    await Promise.all(watchers.map(watch=>watch.tick(120000)));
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

(async()=>{
  let count = 0;
  const test = async (name,fn)=>{await fn();count++;console.log('ok service watchdog: '+name);};
  await test('idle owner at two minutes, once',async()=>{
    const watch=fixture();
    await watch.tick(0);await watch.tick(119999);
    assert.equal(watch.calls.length,0);
    assert.deepEqual(watch.watchdog.status(),{state:'hung',hungSince:Date.UTC(2026,0,2)});
    await watch.tick(120000);await watch.tick(125000);
    assert.deepEqual(watch.calls,[generation]);
    assert.deepEqual(watch.status,['hung','restarting','running']);
  });
  await test('active or unknown task evidence waits ten minutes',async()=>{
    for (const active of [true,null]) {
      const watch=fixture({active});
      await watch.tick(0);await watch.tick(120000);await watch.tick(599999);
      assert.equal(watch.calls.length,0);
      await watch.tick(600000);
      assert.equal(watch.calls.length,1);
    }
  });
  await test('responding, unverified and unknown owners are never recovered',async()=>{
    for (const state of ['responding','unverified','unknown','dead','absent']) {
      const watch=fixture();watch.owner(state);
      await watch.tick(0);await watch.tick(600000);
      assert.equal(watch.calls.length,0);
    }
  });
  await test('flapping and replacement generations reset the hung timer',async()=>{
    const watch=fixture();
    await watch.tick(0);watch.owner('responding');await watch.tick(119000);
    watch.owner('hung');await watch.tick(120000);await watch.tick(239999);
    assert.equal(watch.calls.length,0);
    watch.owner('hung','synthetic-replacement');await watch.tick(240000);
    await watch.tick(360000);
    assert.equal(watch.calls.length,0);
    await watch.tick(840000);
    assert.deepEqual(watch.calls,['synthetic-replacement']);
  });
  await test('failed recovery is single-flight and backs off before retry',async()=>{
    let attempts = 0;
    const watch=fixture({recover:async()=>{if (++attempts <= 2) throw Error('synthetic_failure');}});
    await watch.tick(0);
    await Promise.all([watch.tick(120000),watch.tick(120000)]);
    await watch.tick(179999);assert.equal(attempts,1);
    await watch.tick(180000);await watch.tick(299999);assert.equal(attempts,2);
    await watch.tick(300000);assert.equal(attempts,3);
  });
  await test('late task evidence revokes early eligibility and disposal cancels polling',async()=>{
    const watch=fixture({recover:async (key,eligible)=>{
      watch.watchdog.observeActivity(key,true);
      assert.equal(eligible(),false);
      throw Error('synthetic_busy');
    }});
    await watch.tick(0);await watch.tick(120000);watch.watchdog.dispose();
    await watch.tick(600000);
    assert.deepEqual(watch.calls,[generation]);
  });
  await test('response confirmed during recovery resets the timer',async()=>{
    const watch=fixture({recover:async()=>{throw Object.assign(Error(),{code:'service_busy',reason:'owner_responding'});}});
    await watch.tick(0);await watch.tick(120000);
    assert.equal(watch.watchdog.status().state,'running');
    await watch.tick(125000);await watch.tick(180000);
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
  });
  if (process.platform === 'win32')
    await test('two watchdogs share the real startup lease and stop one verified job tree',nativeTreeRace);
  console.log('PASS service watchdog: '+count+' groups.');
})().catch(error=>{console.error(error);process.exitCode=1;});
