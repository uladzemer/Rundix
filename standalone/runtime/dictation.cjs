'use strict';
const path=require('node:path');
const models=require('./dictation-models.cjs');
const dictionary=require('./dictation-dictionary.cjs');
function spawnWorker() {
  return require('node:child_process').fork(path.join(__dirname,'dictation-worker.cjs'),[],{
    execPath:process.execPath,execArgv:[],env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},
    stdio:['ignore','ignore','ignore','ipc'],windowsHide:true
  });
}
function controller({root,prepare,correct=text=>text,spawn=spawnWorker,timeout=30000,limit=600000}) {
  let active;
  function close(host,key) {
    if (active?.host===host && (!key || active.key===key)) active.finish({type:'cancelled'});
  }
  function detach(host) {
    if (active?.host===host) active.detach();
    host.delivery?.detach();
  }
  async function handle(host,{sessionKey:key,requestId,command,language}) {
    if (typeof key!=='string' || typeof requestId!=='string' || !requestId || requestId.length>100) return;
    async function post(data) {
      try { return await host.panel?.webview.postMessage({...data,channel:'dictation',key,requestId}); }
      catch { return false; }
    }
    if (command==='stop' || command==='cancel') {
      if (command==='cancel') host.delivery?.cancel(key,requestId);
      if (!active || active.host!==host || active.key!==key || active.requestId!==requestId) return;
      if (command==='cancel') close(host,key);
      else active.stop();
      return;
    }
    if (!['start','choose'].includes(command) || !['ru','kk'].includes(language)) return;
    if (active || host.delivery?.pending(key)) return post({type:'error',code:'busy'});
    const abort=new AbortController();
    let worker,timer,phase='preparing';
    let detached=false, partial='';
    const job=active={host,key,requestId,finish,stop,detach(){
      if (detached) return;
      detached=true;
      post({type:'detached'});
      if (phase==='recording') stop();
    }};
    function finish(message) {
      if (active!==job) return;
      active=null;
      clearTimeout(timer);
      abort.abort();
      worker?.kill();
      if (message.type==='error' && partial)
        message={type:'result',text:partial,interrupted:true};
      if (message.type==='result' && message.text) message={...message,text:correct(message.text)};
      if (message.type==='result' && message.text && host.delivery)
        host.delivery.offer(key,{...message,requestId},detached,post);
      else if (!detached) post(message);
      else if (message.type==='error' || message.type==='result') host.delivery?.notice(key,{...message,requestId});
    }
    const fail=()=>finish({type:'error',code:'recognition'});
    function arm(ms,fn=fail) {
      clearTimeout(timer);
      timer=setTimeout(fn,ms);
    }
    function send(type) {
      try { worker.send({type,root,language},error=>{if(error)fail();}); }
      catch { fail(); }
    }
    function stop() {
      if (active!==job || phase!=='recording') return;
      phase='recognizing';
      if (!detached) post({type:phase});
      arm(timeout);
      send('stop');
    }
    try {
      const code=await prepare(language,command,abort.signal);
      if (active!==job) return;
      if (code) return finish(code==='cancelled'?{type:code}:{type:'error',code});
      if (command==='choose') return finish({type:'chosen',language});
      if (detached || host.panel?.visible===false) return finish({type:'cancelled'});
      phase='starting';
      worker=spawn();
      worker.on('error',fail).once('exit',fail).once('disconnect',fail);
      worker.on('message',m=>{
        if (active!==job || !m) return;
        if (m.type==='error' && ['model','unsupported','microphone','recognition'].includes(m.code))
          return finish({type:'error',code:m.code});
        if (m.type==='recording' && phase==='starting') {
          phase='recording';
          arm(limit,stop);
          if (detached) stop();
          else post({type:phase});
        } else if (m.type==='sentence' && ['recording','recognizing'].includes(phase) &&
          typeof m.text==='string' && m.text.trim() && partial.length+m.text.length<200000) {
          partial=partial ? partial+' '+m.text.trim() : m.text.trim();
        } else if (m.type==='level' && phase==='recording' && Number.isFinite(m.level) && m.level>=0 && m.level<=1)
          post({type:'level',level:m.level});
        else if (m.type==='result' && (phase==='recognizing' || phase==='recording' && m.interrupted===true) && typeof m.text==='string' && m.text.length<=200000)
          finish({type:'result',text:m.text.trim() || partial,interrupted:m.interrupted===true});
      });
      arm(timeout);
      send('start');
    } catch { finish({type:'error',code:phase==='preparing'?'model':'recognition'}); }
  }
  return {handle,close,detach,dispose(){if(active)close(active.host);}};
}

function create(vscode,root,{t},spawn=spawnWorker) {
  const supported=['win32-x64','win32-arm64','darwin-x64','darwin-arm64','linux-x64'].includes(process.platform+'-'+process.arch);
  const settings=()=>vscode.workspace.getConfiguration('rundix');
  const entries=()=>dictionary.normalize(settings().get('dictationDictionary'));
  const api=controller({root,spawn,correct:text=>dictionary.replace(text,entries()),async prepare(language,command,signal) {
    if (!supported || vscode.env.remoteName) return 'unsupported';
    const file=models.local(root);
    if (language==='kk' && !await models.installed(file)) {
      signal.throwIfAborted();
      const yes=t('Скачать модель');
      if (await vscode.window.showInformationMessage(t('Скачать модель казахского языка с Hugging Face (около 38 МБ)?'),{modal:true},yes)!==yes)
        return 'cancelled';
      signal.throwIfAborted();
      const cancel=new AbortController();
      try {
        await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,cancellable:true,
          title:t('Загрузка модели казахского языка')},async (progress,token)=>{
          const listener=token.onCancellationRequested(()=>cancel.abort());
          try {
            if (token.isCancellationRequested) cancel.abort();
            await models.download(file,models.kk,{signal:AbortSignal.any([signal,cancel.signal]),
              report:n=>progress.report({message:t('{0} МБ',(n/1e6).toFixed(1))})});
          } finally { listener.dispose(); }
        });
      } catch { return cancel.signal.aborted?'cancelled':'model'; }
    }
    signal.throwIfAborted();
    if (command==='choose') await settings().update('dictationLanguage',language,vscode.ConfigurationTarget.Global);
  }});
  async function saveDictionary(host,{entries:value,requestId}) {
    let ok=false;
    try {
      const valid=dictionary.validate(value);
      if (valid) {
        await settings().update('dictationDictionary',valid,vscode.ConfigurationTarget.Global);
        ok=true;
      }
    } catch { /* The dialog keeps the entries and reports the failure. */ }
    try { await host.panel?.webview.postMessage({type:'dictationDictionary',ok,requestId}); }
    catch { /* The page may have closed meanwhile. */ }
  }
  return {...api,dictionary:entries,saveDictionary};
}
module.exports={create,controller};
