const vscode = require('vscode'), fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict');
const browser = require('../runtime/browser-preview.cjs');
exports.run = async () => {
  const fixture = fs.readFileSync(path.join(__dirname,'browser-fixture.html'));
  const http = require('node:http').createServer((req,res)=>{
    res.setHeader('Content-Type','text/html');
    res.end(req.url === '/next' ? '<title>Next</title><h1>Second page</h1>' :
      req.url === '/private' ? '<title>Blocked</title><input type=password>' : fixture);
  });
  const report = {passed:false,steps:[]};
  let result, snapshot;
  const session = {key:'s',id:'synthetic',turnId:'one'};
  const server = {respond:(_,data)=>{result=data;}};
  const deps = {server,connections:{assertCurrent(){}},sessions:new Map([['s',session]]),
    trusted:()=>true,hasChat:()=>true,browserPreview:{
      selected:()=>true,generation:()=>0,enabled:()=>true,available:()=>true,
      confirm:async()=>true,review:async()=>true,failed:()=>{},
      cancellation:()=>new vscode.CancellationTokenSource(),
      invoke:(name,input,token)=>vscode.lm.invokeTool(name,{input},token),
    }};
  const run = async (action,args={},success=true)=>{
    report.pending = action;
    await browser.handle(deps,session,{id:report.steps.length,params:{threadId:session.id,turnId:session.turnId,
      tool:browser.control.name,arguments:{action,...args}}},server);
    assert.equal(result.success,success);
    snapshot = result.contentItems[0].text;
    report.steps.push(action);
    return snapshot;
  };
  const ref = label=>snapshot.split('\n').find(line=>line.includes('"'+label+'"')).match(/ref=(e\d+)/)[1];
  const shot = ()=>{
    const data = result.contentItems[1].imageUrl;
    assert.match(data,/^data:image\/(jpeg|png);base64,/);
    assert.ok(data.length>2000);
    return data;
  };
  try {
    await new Promise(r=>http.listen(0,'127.0.0.1',r));
    for(let i=0;i<50 && !vscode.lm.tools.some(t=>t.name==='read_page');i++) await new Promise(r=>setTimeout(r,100));
    const url='http://127.0.0.1:'+http.address().port+'/';
    const count=()=>vscode.window.tabGroups.all.flatMap(g=>g.tabs).length;
    const initial=count();
    await run('open',{url,screenshot:true});
    const first=snapshot.split('\n')[0].slice(4), before=shot();
    await run('read');
    await run('fill',{ref:ref('City'),text:'Synthetic'});
    await run('select',{ref:ref('Color'),text:'Blue'});
    assert.match(await run('click',{ref:ref('Apply'),screenshot:true}),/Synthetic Blue/);
    const after=shot();
    assert.ok(before!==after);
    report.imagesChanged=true;
    await run('scroll',{pixels:1500});
    await run('screenshot');
    assert.ok(after!==shot());
    assert.match(await run('click',{ref:ref('Next')}),/Second page/);
    assert.match(await run('back'),/City/);
    assert.match(await run('forward'),/Second page/);
    assert.match(await run('reload'),/Second page/);
    assert.match(await run('navigate',{url}),/City/);
    await run('open',{url:url+'next'});
    assert.equal(count(),initial+2);
    assert.ok((await run('list')).includes(first));
    assert.match(await run('switch',{tab:first}),/City/);
    await new Promise(resolve=>setTimeout(resolve,350));
    report.focused=vscode.window.tabGroups.activeTabGroup.activeTab?.label==='Fixture';
    assert.ok(report.focused);
    await run('close');
    assert.equal(count(),initial+1);
    assert.ok(!(await run('list')).includes(first));
    await run('open',{url:url+'private',screenshot:true},false);
    assert.equal(result.contentItems.length,1);
    report.passed=true;
    delete report.pending;
  } catch(e) {
    report.line=e.stack?.match(/browser-host\.cjs:(\d+)/)?.[1];
  } finally {
    http.close();
    fs.writeFileSync(path.join(__dirname,'../.verification/browser-host.json'),JSON.stringify(report));
  }
};
