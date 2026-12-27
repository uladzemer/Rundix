const assert = require('node:assert/strict');
const { handle, previewOptions } = require('../runtime/browser-preview.cjs');

module.exports = async () => {
  const url = 'https://example.test/';
  const session = {key:'session',id:'thread',turnId:'turn'};
  const params = {threadId:'thread', turnId:'turn', tool:"rundix_browser_preview",arguments:{url,screenshot:true}};
  const opened = {content:[{value:'Page ID: 12345678-1111-2222-3333-aaaaaaaaaaaa\n'}, {value:'Synthetic page'}]};
  let reply, calls=[], approved=true, valid=true, cancelled=false;
  const server = {respond(id,data){assert.equal(id,1);reply=data;}};
  const browserPreview = {
    selected:()=>true, review:async()=>true, generation:()=>0, failed:()=>{},
    enabled:()=>true, available:()=>true, confirm:async()=>approved,
    cancellation:()=>({cancel(){cancelled=true;},dispose(){}}),
    async invoke(name,input) {
      calls.push(name);
      if(name==='open_browser_page'){assert.deepEqual(input,{url,forceNew:true});return opened;}
      if(name==='run_playwright_code')return {content:[{value:'Result: "safe"'}]};
      if(name==='click_element')return {content:[{value:'Page Title: Test'}]};
      if(name==='read_page')return {content:[{value:'URL: '+url+'\nSnapshot: button "Go" [ref=e1]'}]};
      return {content:[{mimeType:'image/jpeg',data:Buffer.from('synthetic')}]};
    },
  };
  const deps = {server,browserPreview,trusted:()=>true,isActive:()=>true,hasChat:()=>true,
    sessions:new Map([[session.key,session]]),activeConnection:{},
    connections:{assertCurrent(){if(!valid)throw Error('changed');}}};
  let serial=0;
  const run = async (callId=String(++serial)) => {
    params.callId=callId;
    calls=[];reply=null;
    await handle(deps,session,{params,id:1},server);
    return reply.success;
  };
  assert.ok(previewOptions(deps,session).dynamicTools);
  assert.deepEqual(previewOptions(deps,{mcpTask:true}),{});
  assert.equal(await run(),true);
  assert.deepEqual(calls,['open_browser_page','run_playwright_code','read_page','screenshot_page','run_playwright_code','read_page']);
  assert.equal(reply.contentItems[1].type,'inputImage');
  params.arguments.screenshot=false;
  assert.equal(await run(),true);
  assert.deepEqual(calls,['open_browser_page','run_playwright_code','read_page']);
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
  params.tool='rundix_browser_control';
  params.arguments={action:'list'};
  assert.ok(await run());
  const tab=reply.contentItems[0].text.split('*').at(-1);
  assert.match(tab,/^[a-f0-9-]{12}$/);
  const other = {key:'second',id:'second-thread',turnId:'second-turn'};
  deps.sessions.set(other.key,other);
  calls=[];
  await handle(deps,other,{id:1,params:{threadId:other.id,turnId:other.turnId,tool:params.tool,
    arguments:{action:'read',tab}}},server);
  assert.equal(reply.success,false);
  assert.deepEqual(calls,[]);
  assert.ok(!JSON.stringify(reply).includes(tab));
  for (const args of [{action:'click',ref:'e1',tab:'other'}, {action:'select',ref:'e1";'}, {action:'scroll',pixels:99999},
      {action:'open',url:url+'?token=synthetic'}, {action:'fill',ref:'e1',text:'Password'}]) {
    params.arguments=args;
    assert.equal(await run(),false);assert.deepEqual(calls,[]);
  }
  params.arguments={action:'read',tab};
  browserPreview.review=async()=>false;
  assert.equal(await run(),false);
  assert.doesNotMatch(JSON.stringify(reply),/Snapshot/);
  browserPreview.review=async()=>true;
  params.arguments={action:'click',ref:'e1',tab};
  assert.equal(await run(),false);assert.deepEqual(calls,[]);
  params.arguments={action:'read',tab};
  assert.ok(await run());
  params.arguments={action:'click',ref:'e1',tab};
  assert.ok(await run('replayed'));
  assert.equal(await run('replayed'),false);assert.deepEqual(calls,[]);
  const invoke=browserPreview.invoke;
  browserPreview.invoke=(name,input)=>name==='read_page'?{content:[{value:'URL: '+url+'\nSnapshot: button "Different" [ref=e1]'}]}:invoke(name,input);
  assert.equal(await run(),false);assert.ok(!calls.includes('click_element'));
  for (const extra of [' [ref=e1]', '\n- paragraph: [ref=e1] Go', '\n'+' '.repeat(33000)+'[ref=e1]']) {
    browserPreview.invoke=async(name,input)=>{
      const response=await invoke(name,input);
      if(name==='read_page')response.content[0].value+=extra;
      return response;
    };
    assert.equal(await run(),false);
    assert.ok(!calls.includes('click_element'));
  }
  let selection=0;
  browserPreview.selection=()=>selection;
  browserPreview.invoke=(name,input)=>{
    if(name==='read_page')selection+=2;
    return invoke(name,input);
  };
  assert.equal(await run(),false);assert.ok(!calls.includes('click_element'));
  deps.limitsEpoch=1;
  assert.equal(await run(),false);assert.deepEqual(calls,[]);
  params.arguments={action:'open',url,screenshot:true};
  browserPreview.invoke=invoke;
  for(const change of ['server','connection','generation']) {
    let generation=0;
    browserPreview.generation=()=>generation;
    browserPreview.review=async()=>{
      if(change==='server')deps.server={};
      if(change==='connection')deps.activeConnection={};
      if(change==='generation')generation++;
      return true;
    };
    params.callId=String(++serial);
    calls=[];reply=null;
    await handle(deps,session,{id:1,params},server);
    if(change==='server')assert.equal(reply,null);
    else assert.equal(reply.success,false);
    assert.doesNotMatch(JSON.stringify(reply),/Snapshot|inputImage/);
    deps.server=server;
  }
  browserPreview.review=async()=>true;
  let finish;
  browserPreview.invoke=name=>{calls.push(name);return new Promise(resolve=>{finish=resolve;});};
  deps.setTimeout=fn=>setImmediate(fn);deps.clearTimeout=clearImmediate;
  assert.equal(await run('timeout'),false);assert.equal(cancelled,true);
  finish(opened);await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,['open_browser_page']);
  assert.equal(await run('timeout'),false);assert.deepEqual(calls,[]);
};
