'use strict';
const composerDraft=require('./composer-draft.cjs');

function append(before,text) {
  return before+(/[^\s([{«]$/u.test(before) && !/^[.,!?;:]/.test(text)?' ':'')+text;
}

// Keep a result until its page acknowledges the draft. postMessage success alone
// does not mean a page survived long enough to save it.
function delivery({owner,enqueue,save,publish}) {
  const pending=new Map();
  function recover(key,item) {
    if (item.queued) return;
    item.queued=true;
    enqueue(async()=>{
      const session=owner(key);
      if (!session || pending.get(key)!==item) return;
      item.recovered=true;
      if (item.text) {
        composerDraft.userEdit(session,append(session.draft || '',item.text),{explicit:true});
        await save(session);
      }
      publish(session,true);
    });
  }
  function offer(key,message,detached,post) {
    const item={...message};
    pending.set(key,item);
    if (detached) recover(key,item);
    else void post(message).then(sent=>{if(sent===false)recover(key,item);});
  }
  return {
    offer,
    pending:key=>pending.has(key),
    notice(key,message) { offer(key,message,true); },
    detach() { for (const [key,item] of pending) recover(key,item); },
    forget(key) { pending.delete(key); },
    cancel(key,id) {
      const item=pending.get(key);
      if (item?.requestId===id && !item.recovered) pending.delete(key);
    },
    accepts(session,text,id) {
      if (typeof text!=='string') return false;
      if (text.length<=200000) return true;
      // A full draft can still receive one bounded dictation. Sending keeps
      // its existing limit. Allow the user to shorten the saved draft.
      const item=pending.get(session.key);
      return text.length<=400001 && (text.length<=(session.draft || '').length ||
        item?.requestId===id && !!item?.text && text.length<=200001+item.text.length);
    },
    snapshot(key) {
      const item=pending.get(key);
      if (!item?.recovered) return null;
      const {requestId,text,interrupted,code}=item;
      return {requestId,text,interrupted,code};
    },
    // A keystroke can be in flight when the host publishes the recovered draft.
    edit(key,text,id) {
      const item=pending.get(key);
      if (item && id===item.requestId) pending.delete(key);
      else if (item?.recovered && item.text) return append(text,item.text);
      return text;
    }
  };
}
module.exports={delivery};
