// A choice belongs to an open chat. Never mutate the provider used by the
// window (including MCP), nor move an in-flight turn to another transport.
function createChatConnections({sessions,store,library,connections,create,root}) {
  const active=new Map();
  let next=new WeakMap();
  const current=s=>active.get(s)?.core || root();
  function release(s) {
    next.delete(s);
    const old=active.get(s);
    if(!old)return;
    active.delete(s);
    s.loaded=false;
    old.core.state.disposed=true;
    old.core.stopAccountServer();
    try { old.binding.dispose?.(); } catch {}
  }
  function dispose() { next=new WeakMap(); for(const s of active.keys())release(s); }
  function view(scope) {
    const owns=s=>s && active.get(s)===scope;
    return {
      *values(){for(const s of sessions.values())if(owns(s))yield s;},
      get(key){const s=sessions.get(key);if(owns(s))return s;},
      delete(key){const s=this.get(key);if(s){release(s);sessions.delete(key);}},
    };
  }
  function choose(s,revision,id) {
    if(!s || s.mcpTask || sessions.get(s.key)!==s || root().state.authBusy)
      throw Error('Chat selection is unavailable.');
    const {owner}=connections.menu.consume(revision,id,true);
    if(typeof owner.provider.bindChat!=='function')throw Error('Chat selection is unavailable.');
    next.set(s,{owner,id});
  }
  function display(s) {
    const result=connections.display(), choice=next.get(s) || active.get(s);
    if(!result.menu?.items)return result;
    let selected;
    if(choice)try { connections.assertCurrent(choice.owner);selected=choice.id; } catch {}
    result.menu={...result.menu,items:result.menu.items.map(item=>item.chatSelection ?
      {...item,disabled:item.disabled || !!s.mcpTask,checked:selected ? selected===item.id : item.checked} : item)};
    return result;
  }
  function attach(s,choice) {
    const {owner,id}=choice;
    connections.assertCurrent(owner);
    const binding=owner.provider.bindChat(id);
    if(!binding || binding===owner.provider || typeof binding.authenticate!=='function' ||
       (owner.provider.requestMethods?.length && typeof binding.handleRequest!=='function'))
      throw Error('The selected chat connection is unavailable.');
    const provider={
      authenticate:client=>binding.authenticate(client),
      requestMethods:owner.provider.requestMethods?.slice(),
      handleRequest:(client,request)=>binding.handleRequest(client,request),
      // Also check for a previous writer before resuming an existing thread.
      prepareTurn:async()=>{},
    };
    const connection={...owner,provider};
    const scope={owner,id,binding,store,library,sessions,chats:api,connections:{
      assertCurrent(value){
        if(value!==connection || active.get(s)!==scope || sessions.get(s.key)!==s)
          throw Error('This chat connection has closed.');
        connections.assertCurrent(owner);
      },
      async resolve(){this.assertCurrent(connection);return connection;},
      selection:()=>connections.selection(),
      windowScoped:()=>true,
    }};
    scope.core=create(scope);
    const previous=current(s).state.server;
    if(previous && s.id && s.loaded && !active.has(s)){
      const threadId=s.id;
      const unsubscribe=previous.request('thread/unsubscribe',{threadId},9000).catch(()=>{});
      scope.core.threadReleases.set(threadId,unsubscribe);
    }
    release(s);
    active.set(s,scope);
    s.loaded=false;
  }
  async function send(s,text,files,options) {
    const choice=next.get(s);
    if(choice && !options?.limitRecovery && !options?.capacityRecovery) {
      try {
        if(s.mcpTask || sessions.get(s.key)!==s || s.busy || s.compacting || s.sendingTask || s.loading ||
           root().state.authBusy || current(s).hasPendingQuestions(s))
          throw Error('Wait for the chat to be ready before changing connections.');
        attach(s,choice);
      } catch(error) {throw Object.assign(error,{notSent:true});}
    }
    return current(s).sendHere(s,text,files,options);
  }
  const api={view,choose,current,display,send,release,dispose};
  return api;
}
module.exports={createChatConnections};
