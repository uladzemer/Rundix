// Dialog for the phrases that dictation replaces.
globalThis.WorkbenchDictationDictionary=function({input,send,dialog,close,current,edited,onEdit}) {
  const {t}=WorkbenchI18n;
  const make=(tag,cls,text)=>{
    const node=document.createElement(tag);
    if(cls)node.className=cls;
    if(text)node.textContent=t(text);
    if(tag==='button')node.type='button';
    return node;
  };
  // Changed entries outlive the dialog and the page: a click outside or another
  // editor tab closes it. Unchanged ones are read again, they may be outdated.
  let edits=Array.isArray(edited)?edited:null,changed=!!edits,saving;
  function keep(value=true) {
    changed=value;
    onEdit();
  }
  function open() {
    if(!changed && !saving)edits=(current().dictationDictionary || []).map(({from,to})=>({from,to}));
    const menu=dialog(t('Словарь замен'),'dictation-dictionary');
    const form=make('form','dictation-dictionary'),head=make('div','dictation-dictionary-head'),list=make('div'),
      message=make('p','dictation-dictionary-message'),actions=make('div','dictation-dictionary-actions'),
      add=make('button','quiet-button','Добавить'),discard=make('button','quiet-button','Отмена'),
      save=make('button','quiet-button dictation-dictionary-save','Сохранить');
    save.type='submit';
    message.setAttribute('role','status');
    head.append(make('span','','Слышится'),make('span','','Писать'));
    actions.append(add,discard,save);
    form.append(head,list,message,actions);
    menu.append(form);
    function update() {
      form.inert=!!saving;
      add.disabled=edits.length>=200;
    }
    function append(entry) {
      const line=make('div','dictation-dictionary-row'),remove=make('button','icon-button');
      for(const [field,label,max] of [['from','Слышится',100],['to','Писать',200]]){
        const box=make('input');
        box.value=entry[field];
        box.maxLength=max;
        box.setAttribute('aria-label',t(label));
        box.oninput=()=>{
          entry[field]=box.value;
          keep();
          message.textContent='';
          box.removeAttribute('aria-invalid');
        };
        line.append(box);
      }
      remove.textContent='×';
      remove.title=t('Удалить замену');
      remove.setAttribute('aria-label',remove.title+' · '+entry.from);
      remove.onclick=()=>{
        const next=line.nextElementSibling || line.previousElementSibling;
        edits.splice(edits.indexOf(entry),1);
        keep();
        line.remove();
        message.textContent='';
        update();
        (next?.querySelector('input') || add).focus();
      };
      line.append(remove);
      list.append(line);
      return line;
    }
    edits.forEach(append);
    update();
    add.onclick=()=>{
      const entry={from:'',to:''};
      edits.push(entry);
      keep();
      append(entry).querySelector('input').focus();
      update();
    };
    discard.onclick=()=>{keep(false);close();input.focus();};
    form.onsubmit=event=>{
      event.preventDefault();
      if(saving)return;
      const seen=new Set(),entries=[];
      for(const [index,entry] of edits.entries()){
        const from=entry.from.trim(),to=entry.to.trim(),key=from.toLowerCase().replace(/\s+/gu,' ');
        if(!from && !to)continue;
        const problem=!from || !to?'Заполните оба поля.':seen.has(key)?'Эта фраза уже есть в словаре.':'';
        if(problem){
          const box=list.children[index].querySelectorAll('input')[from && !to?1:0];
          message.textContent=t(problem);
          box.setAttribute('aria-invalid','true');
          box.focus();
          return;
        }
        seen.add(key);
        entries.push({from,to});
      }
      const requestId=crypto.getRandomValues(new Uint32Array(4)).join('-');
      function settled(ok) {
        clearTimeout(saving.timer);
        saving=null;
        if(ok){
          current().dictationDictionary=entries;
          keep(false);
          // The dialog may have been closed and opened again while saving.
          if(document.querySelector('.dictation-dictionary')){close();input.focus();}
          return;
        }
        keep();
        if(!menu.isConnected)open();
        update();
        document.querySelector('.dictation-dictionary-message').textContent=t('Не удалось сохранить словарь. Попробуйте ещё раз.');
      }
      saving={requestId,settled,timer:setTimeout(()=>settled(false),15000)};
      update();
      send('dictationDictionary',{entries,requestId});
    };
    (list.querySelector('input') || add).focus();
  }
  window.addEventListener('message',({data:m})=>{
    if(m?.type==='dictationDictionary' && saving?.requestId===m.requestId)saving.settled(m.ok===true);
  });
  return {open,get edits(){return changed?edits:undefined;}};
};
