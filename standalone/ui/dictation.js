globalThis.WorkbenchDictation=function({input,submit,send,dialog,row,close,updateSubmitState,current,blocked,draft,insert,icon,submitText,edited,onEdit}) {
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
  // The bar above the composer explains what happened after a recording. It also holds the
  // recorder while another chat is open or a language model is loading.
  const bar=make('div','dictation-bar'),status=make('span','dictation-status');
  status.setAttribute('role','status');
  bar.append(status);
  bar.hidden=true;
  // While this chat is recording, this replaces the composer buttons next to Send.
  const recorder=make('div','dictation-recorder'),phase=make('span','dictation-phase'),clock=make('span','dictation-time'),
    wave=WorkbenchDictationWaveform(),stop=make('button','icon-button dictation-stop'),cancel=make('button','icon-button dictation-cancel');
  phase.setAttribute('role','status');
  stop.append(icon('stop'));
  recorder.append(cancel,clock,phase,wave.element,stop);
  recorder.hidden=true;
  const dictionary=WorkbenchDictationDictionary({input,send,dialog,close,current,edited,onEdit});
  let job,note='',timer,clearNote,started;
  const here=()=>!!job && !job.choosing && job.key===current().key;
  const selected=()=>current().dictationLanguage==='kk'?'kk':'ru';
  function render() {
    const recording=job?.phase==='recording';
    const away=!!job && (!here() || job.slow && job.phase==='starting');
    // Leaving the chat withdraws Send: the text waits in its draft.
    if(job && !here())job.submit=null;
    bar.hidden=job?!away:!note;
    const said=job?(!here() && !job.choosing?t('Диктовка в другом чате'):''):t(note);
    if(status.textContent!==said)status.textContent=said;
    recorder.hidden=!job;
    recorder.dataset.phase=job?.phase || '';
    submit.closest('.composer')?.classList.toggle('is-dictating',!!job && !away);
    if(away!==(recorder.parentNode===bar)){
      if(away)bar.append(recorder);
      else submit.parentNode.before(recorder);
      wave.draw();
    }
    stop.hidden=clock.hidden=!recording;
    wave.element.hidden=!job || job.phase==='starting';
    language.disabled=!!job || blocked();
    mic.disabled=language.disabled || input.value.length>200000;
    language.textContent=selected().toUpperCase();
    language.title=t('Язык диктовки');
    language.setAttribute('aria-label',language.title+' · '+language.textContent);
    mic.title=t('Начать диктовку');
    mic.setAttribute('aria-label',mic.title);
    stop.title=t('Остановить и вставить текст в поле');
    stop.setAttribute('aria-label',stop.title);
    cancel.title=t(job?.choosing?'Отмена':'Удалить запись');
    cancel.setAttribute('aria-label',cancel.title);
    const text=!job?'':t(recording?'Идёт запись':job.phase!=='recognizing'?'Подготовка диктовки…':
      job.submit?'Распознаю и отправлю…':'Распознавание…');
    if(phase.textContent!==text)phase.textContent=text;
  }
  function command(command) {
    send('dictation',{command,language:job.language,sessionKey:job.key,requestId:job.id});
  }
  function start(action,lang) {
    if(job || blocked())return;
    close();
    clearTimeout(clearNote);
    job={key:current().key,id:crypto.getRandomValues(new Uint32Array(4)).join('-'),language:lang,original:input.value,choosing:action==='choose',
      from:input.selectionStart,to:input.selectionEnd,phase:'starting'};
    cancel.replaceChildren(icon(job.choosing?'close':'trash'));
    command(action);
    change(cancel);
    // The first recording may load a model for minutes: give the composer buttons back meanwhile.
    const {id}=job;
    setTimeout(()=>{
      if(job?.id!==id || job.phase!=='starting')return;
      job.slow=true;
      render();
    },1000);
  }
  // Buttons disappear between phases: pass their keyboard focus on, and never take it from anything else.
  function change(target) {
    const focused=document.activeElement,held=[mic,language,submit].includes(focused) || recorder.contains(focused);
    updateSubmitState();
    if(held)target.focus();
  }
  function finish(message='',done=false) {
    clearInterval(timer);
    wave.stop();
    clearTimeout(clearNote);
    const after=done && job?.after;
    job=null;
    note=message;
    change(input);
    if(note) clearNote=setTimeout(()=>{note='';render();},6000);
    if(after)after();
  }
  // Moving a chat: insert what was said first, then move it with its draft.
  // After an error or Cancel the chat stays, together with the explanation.
  function settle(key,action) {
    if(job?.key!==key)return action();
    job.after=action;
    job.submit=null;
    if(job.phase==='recording')command('stop');
  }
  // Send during a recording: finish it, then send the draft together with what was said.
  const sendable=()=>here() && !job.submit && !job.after && ['recording','recognizing'].includes(job.phase);
  function submitRecording(action) {
    if(!sendable())return;
    job.submit=action;
    if(job.phase==='recording')command('stop');
    change(input);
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
  for (const button of [mic,stop,cancel]) button.addEventListener('keydown',event=>{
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
      tick();
      timer=setInterval(tick,500);
      change(stop);
      wave.start();
      if(job.after)command('stop');
    } else if(m.type==='level') wave.push(Math.sqrt(m.level));
    else if(m.type==='recognizing'){
      clearInterval(timer);
      wave.stop();
      job.phase=m.type;
      change(input);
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
      // Only a complete recording of the visible chat is sent. Otherwise the text waits in the draft.
      const action=!m.interrupted && result.length<=200000 && here() && job.submit;
      insert(job.key,result,prefix.length,job.id);
      finish(result.length>200000?'Перед отправкой сократите текст до 200 000 символов.':notice(m),true);
      if(action && !submitText(action))finish('Текст не отправлен и остался в поле. Отправьте его ещё раз.');
    }
  });
  return {render,bar,recorder,recovered,settle,submit:submitRecording,get here(){return here();},get sendable(){return sendable();},get edits(){return dictionary.edits;},cancel:()=>cancel.click(),get busy(){return !!job;}};
};
