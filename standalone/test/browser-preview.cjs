const assert = require('node:assert/strict');
const { handle, previewOptions } = require('../runtime/browser-preview.cjs');

module.exports = async () => {
  const url = 'https://example.test/';
  const session = {key:'session',id:'thread',turnId:'turn'};
  const params = {threadId:'thread', turnId:'turn', arguments:{url,screenshot:true}};
  const opened = {content:[{value:'Page ID: 12345678-1111-2222-3333-aaaaaaaaaaaa\n'}, {value:'Synthetic page'}]};
  let reply, calls=[], approved=true, valid=true, cancelled=false;
  const server = {respond(id,data){assert.equal(id,1);reply=data;}};
  const browserPreview = {
    enabled:()=>true, available:()=>true, confirm:async()=>approved,
    cancellation:()=>({cancel(){cancelled=true;},dispose(){}}),
    async invoke(name,input) {
      calls.push(name);
      if(name==='open_browser_page'){assert.deepEqual(input,{url,forceNew:true});return opened;}
      return {content:[{mimeType:'image/jpeg',data:Buffer.from('synthetic')}]};
    },
  };
  const deps = {server,browserPreview,trusted:()=>true,isActive:()=>true,hasChat:()=>true,
    sessions:new Map([[session.key,session]]),activeConnection:{},
    connections:{assertCurrent(){if(!valid)throw Error('changed');}}};
  const run = async () => {
    calls=[];reply=null;
    await handle(deps,session,{params,id:1},server);
    return reply.success;
  };
  assert.ok(previewOptions(deps,session).dynamicTools);
  assert.deepEqual(previewOptions(deps,{mcpTask:true}),{});
  assert.equal(await run(),true);
  assert.deepEqual(calls,['open_browser_page','screenshot_page']);
  assert.equal(reply.contentItems[1].type,'inputImage');
  params.arguments.screenshot=false;
  assert.equal(await run(),true);
  assert.deepEqual(calls,['open_browser_page']);
  for(const bad of ['file:///synthetic','command:test','https://synthetic@example.test/']){
    params.arguments.url=bad;
    assert.equal(await run(),false);assert.deepEqual(calls,[]);
  }
  params.arguments={url,screenshot:true};
  approved=false;
  assert.equal(await run(),false);assert.deepEqual(calls,[]);
  approved=true;
  for(const patch of [{stopRequested:true},{turnId:'other'},{mcpTask:true},{preflight:{enabled:true}}]){
    const saved={...session};Object.assign(session,patch);
    assert.equal(await run(),false);assert.deepEqual(calls,[]);
    for(const key of Object.keys(patch))session[key]=saved[key];
  }
  browserPreview.confirm=async()=>{valid=false;return true;};
  assert.equal(await run(),false);assert.deepEqual(calls,[]);
  valid=true;browserPreview.confirm=async()=>true;
  let finish;
  browserPreview.invoke=name=>{calls.push(name);return new Promise(resolve=>{finish=resolve;});};
  deps.setTimeout=fn=>setImmediate(fn);deps.clearTimeout=clearImmediate;
  assert.equal(await run(),false);assert.equal(cancelled,true);
  finish(opened);await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,['open_browser_page']);
};
