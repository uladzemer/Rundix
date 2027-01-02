globalThis.WorkbenchDictation=function({input,submit,send,dialog,row,close,updateSubmitState,current,blocked,draft,insert,edited,onEdit}) {
  const {t}=WorkbenchI18n;
  const messages={
    busy:'Диктовка уже идёт',
    microphone:'Микрофон недоступен. Проверьте разрешения.',
    unsupported:'Диктовка доступна только в локальном окне на поддерживаемой платформе.',
    model:'Не удалось загрузить или проверить модель.',
    recognition:'Не удалось распознать речь.'
  };
  const make=(tag,cls)=>{
    const node=document.createElement(tag);
    node.className=cls;
    if(tag==='button')node.type='button';
    return node;
  };
  const mic=make('button','icon-button dictation-mic'),language=make('button','quiet-button dictation-language');
  mic.innerHTML='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6"/></svg>';
  language.setAttribute('aria-haspopup','dialog');
  submit.before(language,mic);
  const bar=make('div','dictation-bar'),status=make('span','dictation-status'),clock=make('span','dictation-time'),
    level=make('meter','dictation-level'),stop=make('button','quiet-button dictation-stop'),cancel=make('button','quiet-button dictation-cancel');
  status.setAttribute('role','status');
  bar.append(status,clock,level,stop,cancel);
  bar.hidden=true;
  const dictionary=WorkbenchDictationDictionary({input,send,dialog,close,current,edited,onEdit});
  let job,note='',timer,clearNote,started;
  const selected=()=>current().dictationLanguage==='kk'?'kk':'ru';
  function render() {
    const recording=job?.phase==='recording';
    bar.hidden=!job && !note;
    bar.classList.toggle('recording',recording);
    stop.hidden=clock.hidden=level.hidden=!recording;
    cancel.hidden=!job;
    language.disabled=!!job || blocked();
    mic.disabled=language.disabled || input.value.length>200000;
    language.textContent=selected().toUpperCase();
    language.title=t('Язык диктовки');
    language.setAttribute('aria-label',language.title+' · '+language.textContent);
    mic.title=t('Начать диктовку');
    mic.setAttribute('aria-label',mic.title);
    stop.textContent=t('Стоп');
    stop.setAttribute('aria-label',t('Остановить запись'));
    cancel.textContent=t('Отмена');
    level.setAttribute('aria-label',t('Уровень звука'));
    status.textContent=t(!job?note:recording?'Идёт запись':job.phase==='recognizing'?'Распознавание…':'Подготовка диктовки…');
  }
  function command(command) {
    send('dictation',{command,language:job.language,sessionKey:job.key,requestId:job.id});
  }
  function start(action,lang) {
    if(job || blocked())return;
    close();
    clearTimeout(clearNote);
    job={key:current().key,id:crypto.getRandomValues(new Uint32Array(4)).join('-'),language:lang,original:input.value,
      from:input.selectionStart,to:input.selectionEnd,phase:'starting'};
    command(action);
    updateSubmitState();
  }
  function finish(message='',done=false) {
    clearInterval(timer);
    clearTimeout(clearNote);
    const after=done && job?.after;
    job=null;
    note=message;
    updateSubmitState();
    if(note) clearNote=setTimeout(()=>{note='';render();},6000);
    if(after)after();
  }
  // Moving a chat: insert what was said first, then move it with its draft.
  // After an error or Cancel the chat stays, together with the explanation.
  function settle(key,action) {
    if(job?.key!==key)return action();
    job.after=action;
    if(job.phase==='recording')command('stop');
  }
  language.onclick=()=>{
    const menu=dialog(t('Язык диктовки'),'dictation');
    for(const [code,label] of [['ru','Русский'],['kk','Казахский']])
      row(menu,t(label),'',()=>start('choose',code),{checked:selected()===code});
    row(menu,t('Словарь замен'),t('Исправляет слова, которые распознаются неверно'),dictionary.open);
    menu.querySelector('.menu-row').focus();
  };
  mic.onclick=()=>start('start',selected());
  stop.onclick=()=>{if(job?.phase==='recording')command('stop');};
  cancel.onclick=()=>{
    if(!job)return;
    command('cancel');
    finish();
  };
  for (const button of [mic,stop,cancel]) button.addEventListener('mousedown',event=>{
    if (document.activeElement.matches('input,textarea,[contenteditable]')) event.preventDefault();
  });
  for (const button of [mic,stop]) button.addEventListener('keydown',event=>{
    if (event.repeat && (event.key==='Enter' || event.key===' ')) event.preventDefault();
  });
  function notice(m) {
    if (m.code) return messages[m.code] || messages.recognition;
    if (!m.text) return 'Речь не обнаружена';
    return m.interrupted?'Запись прервана. Сохранена распознанная часть.':'';
  }
  function recovered(m) {
    if (job && job.id!==m.requestId) return;
    finish(notice(m));
  }
  function tick(){
    const seconds=Math.floor((performance.now()-started)/1000);
    clock.textContent=[Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,'0')).join(':');
  }
  window.addEventListener('message',({data:m})=>{
    if(!job || m?.channel!=='dictation' || job.key!==m.key || job.id!==m.requestId)return;
    if(m.type==='recording'){
      job.phase=m.type;
      started=performance.now();
      level.value=0;
      tick();
      timer=setInterval(tick,500);
      render();
      if(job.after)command('stop');
    } else if(m.type==='level') level.value=Math.sqrt(m.level);
    else if(m.type==='recognizing'){
      clearInterval(timer);
      job.phase=m.type;
      render();
    } else if(m.type==='error')finish(messages[m.code] || messages.recognition);
    else if(m.type==='cancelled')finish();
    else if(m.type==='detached')finish();
    else if(m.type==='chosen'){
      current().dictationLanguage=m.language;
      finish('',true);
    } else if(m.type==='result'){
      const text=m.text.trim();
      if(!text)return finish('Речь не обнаружена',true);
      const value=draft(job.key) ?? job.original;
      // Never overwrite edits made while listening.
      const unchanged=value===job.original;
      const left=unchanged?value.slice(0,job.from):value;
      const right=unchanged?value.slice(job.to):'';
      const prefix=left+(/[^\s([{«]$/u.test(left) && !/^[.,!?;:]/.test(text)?' ':'')+text;
      const result=prefix+(/^[^\s.,!?;:)\]}»]/u.test(right)?' ':'')+right;
      insert(job.key,result,prefix.length,job.id);
      finish(result.length>200000?'Перед отправкой сократите текст до 200 000 символов.':notice(m),true);
    }
  });
  return {render,bar,recovered,settle,get edits(){return dictionary.edits;},cancel:()=>cancel.click(),get busy(){return !!job;}};
};
