const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {Readable}=require('node:stream');
const {EventEmitter}=require('node:events');
const {setTimeout:wait}=require('node:timers/promises');
const models=require('../runtime/dictation-models.cjs');
const {controller}=require('../runtime/dictation.cjs');

function requireModel(file) {
  if (!fs.existsSync(file)) throw Error('Missing Russian dictation model. Run node scripts/fetch-dictation-model.cjs from standalone/ before testing.');
}
requireModel(models.bundled);
const wav=fs.readFileSync(path.join(__dirname,'fixtures/short.wav'));
const start=wav.indexOf('data')+8;
const samples=new Int16Array(wav.buffer,wav.byteOffset+start,wav.readUInt32LE(start-4)/2);
const count=Math.ceil(samples.length/1600);
if(process.argv[2]==='fake'){
  const mode=process.argv[3];
  const brokenEngine=(_bytes,_language,sentence)=>({
    push(){sentence('First');throw Error('synthetic');},
    finish(){return 'First Last';}
  });
  require('../runtime/dictation-worker.cjs').run(()=>class {
    offset=0;
    start(){}
    stop(){}
    release(){}
    readSync(){
      if (mode==='read' && this.offset>=samples.length) throw Error('synthetic');
      if (mode==='empty') throw Error('synthetic');
      const frame=new Int16Array(1600);
      frame.set(samples.subarray(this.offset,this.offset+1600));
      this.offset+=1600;
      return frame;
    }
  },mode==='push'?brokenEngine:undefined);
}

const request={sessionKey:'fixture',requestId:'1',command:'start',language:'ru'};
async function realEngine(mode='normal'){
  const child=require('node:child_process').fork(__filename,['fake',mode],{silent:true,execArgv:[]});
  let frames=0,sentences=0;
  try {
    await new Promise((resolve,reject)=>{
      child.once('exit',()=>reject(Error('Unexpected exit')));
      child.on('error',reject);
      child.on('message',m=>{
        if(m.type==='sentence')sentences++;
        if(mode==='normal' && m.type==='level' && ++frames===count)child.send({type:'stop'});
        if(m.type==='error'){
          if(mode==='empty' && m.code==='microphone')resolve();
          else reject(Error('Engine error'));
        }
        if(m.type==='result'){
          const expected=mode==='push'?'First Last':'Добавь кнопку микрофона рядом с полем ввода и проверь обе темы.';
          if(m.text===expected && sentences && m.interrupted===(mode!=='normal'))resolve();
          else reject(Error('Synthetic speech mismatch'));
        }
      });
      child.send({type:'start',language:'ru',root:''});
      setTimeout(()=>reject(Error('Engine timeout')),30000).unref();
    });
  } finally {child.kill();}
}
async function ownership(){
  const events=[],host={panel:{webview:{postMessage:m=>events.push(m)}}};
  let child;
  const api=controller({prepare:async()=>{},timeout:40,limit:15,spawn(){
    child=new EventEmitter();
    child.send=m=>child.last=m.type;
    child.kill=()=>child.killed=true;
    return child;
  }});
  const start=()=>api.handle(host,request);
  const message=type=>child.emit('message',{type,text:'fixture'});
  await start();
  message('recording');
  await api.handle(host,{...request,requestId:'2'});
  assert.equal(events.at(-1).code,'busy');
  await api.handle(host,{...request,sessionKey:'other',command:'stop'});
  assert.equal(child.last,'start');
  await api.handle(host,{...request,command:'cancel'});
  assert(child.killed);
  const old=child;
  await start();
  old.emit('message',{type:'result',text:'late'});
  assert.equal(events.at(-1).type,'cancelled');
  child.emit('exit',1);
  assert.equal(events.at(-1).code,'recognition');
  await start();
  await wait(70);
  assert(child.killed);
  await start();
  message('recording');
  await wait(25);
  assert.equal(child.last,'stop');
  await wait(60);
  assert(child.killed);
  await start();
  message('recording');
  await api.handle(host,{...request,command:'stop'});
  message('result');
  assert.equal(events.at(-1).type,'result');
  assert.equal(events.at(-1).key,'fixture');
  await start();
  api.close(host,'fixture');
  assert(child.killed);
}
async function lifecycle(){
  const events=[],writes=[],queue=[];
  const session={key:'fixture',draft:'Typed',attachments:[{id:'fixture'}]};
  const host={panel:{visible:true,webview:{postMessage:m=>{events.push(m);return true;}}}};
  host.delivery=require('../runtime/dictation-delivery.cjs').delivery({
    owner:key=>key===session.key?session:null,enqueue:fn=>queue.push(fn),
    save:async s=>writes.push(s.draft),publish:s=>assert.equal(s,session)
  });
  let child;
  const api=controller({timeout:50,prepare:async()=>{},spawn(){
    child=new EventEmitter();
    child.send=m=>child.last=m.type;
    child.kill=()=>child.killed=true;
    return child;
  }});
  const message=(type,text)=>child.emit('message',{type,text});
  async function begin(){
    await api.handle(host,request);
    message('recording');
  }
  await begin();
  host.panel.visible=false;
  api.detach(host);
  api.detach(host);
  assert.equal(child.last,'stop');
  message('result','Speech');
  assert.equal(queue.length,1);
  await api.handle(host,{...request,requestId:'before-save'});
  assert.equal(events.at(-1).code,'busy');
  await queue.shift()();
  assert.deepEqual(writes,['Typed Speech']);
  assert.equal(session.attachments.length,1);
  assert.equal(host.delivery.snapshot('fixture').text,'Speech');
  assert.equal(host.delivery.edit('fixture','Typed later'),'Typed later Speech');
  host.delivery.edit('fixture','Typed Speech','1');
  assert.equal(host.delivery.snapshot('fixture'),null);
  host.panel.visible=true;
  await begin();
  await api.handle(host,{...request,command:'stop'});
  message('result','Again');
  api.detach(host); // Reload after postMessage, before the page acknowledged it.
  await queue.shift()();
  assert.equal(session.draft,'Typed Speech Again');
  host.delivery.edit('fixture',session.draft,'1');
  await begin();
  message('sentence','First');
  message('sentence','Second');
  child.emit('exit',1);
  assert(events.at(-1).interrupted && events.at(-1).text==='First Second');
  host.delivery.edit('fixture','ack','1');
  await begin();
  message('sentence','First');
  api.detach(host);
  await wait(90);
  assert(child.killed);
  await queue.shift()();
  assert(host.delivery.snapshot('fixture').interrupted);
  assert.equal(session.draft,'Typed Speech Again First');
  host.delivery.edit('fixture',session.draft,'1');
  await begin();
  message('sentence','First');
  api.close(host);
  assert.equal(events.at(-1).type,'cancelled');
  assert.equal(queue.length,0);
  await begin();
  await api.handle(host,{...request,command:'stop'});
  message('result','Cancelled');
  await api.handle(host,{...request,command:'cancel'});
  api.detach(host);
  assert.equal(queue.length,0);
  session.draft='x'.repeat(200000);
  await begin();
  api.detach(host);
  message('result','Extra');
  await queue.shift()();
  assert.equal(session.draft.length,200006);
  assert(host.delivery.accepts(session,session.draft,'1'));
  host.delivery.edit('fixture',session.draft,'1');
  assert.equal(host.delivery.edit('fixture',session.draft).length,200006);
  require('../ui/composer-drafts.js');
  const cache=new globalThis.WorkbenchComposerDrafts();
  cache.edit('fixture');
  const recovery={requestId:'same',text:'same'};
  assert.equal(cache.receive('fixture','same','same',recovery).text,'same same');
  assert.equal(cache.receive('fixture','same same','same',recovery).text,'same same');
  let complete,downloadSignal,spawned=false;
  const downloading=controller({
    prepare:(_lang,_cmd,signal)=>new Promise(resolve=>{complete=resolve;downloadSignal=signal;}),
    spawn(){spawned=true;throw Error('unexpected');}
  });
  const started=downloading.handle(host,{...request,language:'kk'});
  host.panel.visible=false;
  downloading.detach(host);
  assert(!downloadSignal.aborted);
  complete();
  await started;
  assert(!spawned);
  const source=fs.readFileSync(path.join(__dirname,'../extension.cjs'),'utf8');
  assert.match(source,/function resetChatPage\(host\)\s*{\s*dictation\.detach\(host\)/);
  assert.match(source,/onDidReceiveMessage\(\(msg\) => {\s*if\(msg\?\.action==='ready'\){\s*dictation\.detach\(host\)/);
  assert.match(source,/if\(!host.panel\?\.visible\)dictation.detach\(host\)/);
}
async function downloads(){
  const bytes=Buffer.from('synthetic');
  const model={name:'fixture',size:bytes.length,hash:require('node:crypto').createHash('sha256').update(bytes).digest('hex')};
  const dir=fs.mkdtempSync(path.join(__dirname,'model-'));
  const file=path.join(dir,'fixture');
  const response=(location)=>Object.assign(Readable.from([require('node:zlib').gzipSync(bytes)]),
    {statusCode:location?302:200,headers:{location}});
  const transport=async()=>response();
  try{
    fs.writeFileSync(file,'damaged');
    let calls=0;
    await models.download(file,model,{transport:async()=>response(calls++?null:'https://cdn.hf.co/file')});
    assert.equal(calls,2);
    assert.deepEqual(fs.readFileSync(file),bytes);
    for(const location of ['http://cdn.hf.co/file','https://untrusted.invalid','https://cdn.huggingface.co/loop'])
      await assert.rejects(models.download(file,model,{transport:async()=>response(location)}),/redirect/);
    await assert.rejects(models.download(file,{...model,hash:''},{transport}),/model/);
    await assert.rejects(models.download(file,{...model,size:1},{transport}),/model size/);
    await assert.rejects(models.download(file,model,{transport,limit:1}),/compressed size/);
    const cancel=new AbortController();
    await assert.rejects(models.download(file,model,{transport,signal:cancel.signal,report:()=>cancel.abort()}));
    for(const options of [{idle:15},{total:15}])
      await assert.rejects(models.download(file,model,{...options,transport:async()=>Object.assign(new Readable({read(){}}),{statusCode:200})}));
    await assert.rejects(models.download(file,model,{idle:15,transport:(_url,signal)=>new Promise((resolve,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    })}));
    assert.deepEqual(fs.readdirSync(dir),['fixture']);
    assert.deepEqual(fs.readFileSync(file),bytes);
  } finally {fs.rmSync(file,{force:true});fs.rmdirSync(dir);}
}
async function consent(){
  const events=[];
  const host={panel:{webview:{postMessage:m=>events.push(m)}}};
  const vscode={env:{remoteName:'fixture'},window:{
    async showInformationMessage(message,options){
      assert.equal(options.modal,true);
      assert.match(message,/Hugging Face.*38/);
      return undefined;
    }
  }};
  const api=require('../runtime/dictation.cjs').create(vscode,__dirname,require('../ui/i18n.js'),()=>assert.fail('Unexpected recording'));
  const choose={...request,command:'choose',language:'kk'};
  await api.handle(host,choose);
  assert.equal(events.at(-1).code,'unsupported');
  vscode.env.remoteName=undefined;
  await api.handle(host,choose);
  assert.equal(events.at(-1).type,'cancelled');
  await api.handle(host,{...choose,command:'start'});
  assert.equal(events.at(-1).type,'cancelled');
}
async function dictionary(){
  const {normalize,validate,replace}=require('../runtime/dictation-dictionary.cjs');
  const entries=normalize([{from:' пол   реквест ',to:'pull request'},{from:'реквест',to:'request'},{from:'c++',to:'$& C'},
    {from:'request',to:'again'},{from:'қала',to:'city'},null,{from:'',to:'x'},{from:'Пол Реквест',to:'duplicate'},{from:'x'.repeat(101),to:'x'}]);
  assert.equal(entries.length,5);
  assert.equal(replace('Пол  реквест, пол реквесты. Реквест c++! қала қалада',entries),'pull request, пол реквесты. request $& C! city қалада');
  assert.equal(replace('a '.repeat(99999),[{from:'a',to:'b'.repeat(200)}]),'a '.repeat(99999));
  assert.equal(normalize(Array.from({length:300},(_,i)=>({from:'w'+i,to:'x'}))).length,200);
  assert.deepEqual(normalize({from:'x'}),[]);
  assert.equal(validate([{from:'a',to:'b'},{from:'A',to:'c'}]),null);
  assert.deepEqual(validate([]),[]);
  const defaults=require('../package.json').contributes.configuration.properties['rundix.dictationDictionary'].default;
  assert.deepEqual(validate(defaults),defaults);

  // Host: saved globally, refused or failed saves are reported, every kind of result is corrected.
  const events=[],host={panel:{webview:{postMessage:m=>events.push(m)}}};
  let stored=defaults,failing=false,child;
  const vscode={env:{},ConfigurationTarget:{Global:1},workspace:{getConfiguration:()=>({
    get:key=>key==='dictationDictionary'?stored:undefined,
    async update(key,value,target){
      assert.deepEqual([key,target],['dictationDictionary',1]);
      if(failing)throw Error('fixture');
      stored=value;
    }
  })}};
  const api=require('../runtime/dictation.cjs').create(vscode,__dirname,require('../ui/i18n.js'),()=>{
    child=new EventEmitter();
    child.send=()=>{};
    child.kill=()=>{};
    return child;
  });
  await api.saveDictionary(host,{entries:[{from:'мейн',to:'main'}],requestId:'a'});
  assert.deepEqual(events.at(-1),{type:'dictationDictionary',ok:true,requestId:'a'});
  failing=true;
  for(const entries of [[{from:'b',to:'c'}],'broken',[{from:'',to:''}]]){
    await api.saveDictionary(host,{entries,requestId:'b'});
    assert.equal(events.at(-1).ok,false);
  }
  assert.deepEqual(api.dictionary(),[{from:'мейн',to:'main'}]);
  await api.handle(host,request);
  child.emit('message',{type:'recording'});
  child.emit('message',{type:'sentence',text:'Ветка мейн.'});
  child.emit('exit',1);
  assert.equal(events.at(-1).text,'Ветка main.');
  await api.handle(host,request);
  child.emit('message',{type:'recording'});
  await api.handle(host,{...request,command:'stop'});
  child.emit('message',{type:'result',text:'Мейн'});
  assert.equal(events.at(-1).text,'main');

  // A draft refused as too long does not keep the chat busy once it is shortened.
  const session={key:'fixture',draft:''};
  const delivery=require('../runtime/dictation-delivery.cjs').delivery({owner:()=>session,enqueue(){},save(){},publish(){}});
  delivery.offer('fixture',{type:'result',text:'speech',requestId:'1'},false,async()=>true);
  assert(!delivery.accepts(session,'x'.repeat(250000),'1'));
  assert(delivery.pending('fixture'));
  assert(delivery.accepts(session,'short speech','1'));
  assert.equal(delivery.edit('fixture','short speech','1'),'short speech');
  assert(!delivery.pending('fixture'));
}
async function main(){
  const locale=require('../ui/i18n.js');
  locale.setLanguage('en');
  assert.equal(locale.t('Начать диктовку'),'Start dictation');
  locale.setLanguage('ru');
  assert.equal(locale.t('Начать диктовку'),'Начать диктовку');
  assert.throws(()=>requireModel(path.join(__dirname,'missing-fixture')),/node scripts\/fetch-dictation-model.cjs/);
  await Promise.all([realEngine(),ownership(),lifecycle(),downloads(),consent(),dictionary()]);
  for (const mode of ['read','push','empty']) await realEngine(mode);
  console.log('Dictation checks passed, including synthetic Russian speech.');
}

if(process.argv[2]!=='fake')main().catch(error=>{console.error(error);process.exitCode=1;});
