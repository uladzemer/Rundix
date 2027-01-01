// Parallel service tasks on separate Codex processes. A lane owns one provider
// process, one CLI and one sign-in, and runs one task at a time. Chats, tasks and
// settings are shared. A provider that cannot keep sign-ins apart gets one lane,
// which then runs every task, as before.
const MAX_LANES=8, LANE_IDLE_MS=120000, SWEEP_MS=15000, UNSUBSCRIBE_MS=9000;
// createLane(number) builds {number, scope, core, provider, ready(), dispose({force,confirmProviderExit})}.
function createLanes({sessions, tasks, createLane, clock, idleMs=LANE_IDLE_MS, log=()=>{}}) {
  const lanes=[], owners=new Map(), assigning=new Map();
  let closed=false, closing=null;
  const root=()=>lanes[0];
  const ownerOf=key=>owners.get(key);
  // A provider replaced meanwhile may answer differently in one lane first.
  const separate=()=>lanes.some(lane=>lane.provider.separateSignIns===false) ? false : root().provider.separateSignIns;
  // A start that was never confirmed may hold its lane forever, so waiting for one is not free.
  function occupied() {
    const ends=closed || lanes.some(lane=>lane.reserved || lane.provider.occupied || !lane.provider.turnTasks.length);
    return Object.assign(Error('Every Codex process is busy with another task.'),
      {code:'BUSY_ACTIVE',notSent:true,deliveryUncertain:false,retryable:true,...(ends ? {connectionOccupied:'turn'} : {serviceReadiness:true})});
  }
  const laneOf=s=>ownerOf(s?.key) || root();
  const current=s=>laneOf(s).core;
  // The same interface as chat-connections: a core sees only the chats of its own lane.
  const chats={
    view(scope) {
      const owns=s=>s && laneOf(s)?.scope===scope;
      return {
        *values(){for(const s of sessions.values())if(owns(s))yield s;},
        get(key){const s=sessions.get(key);if(owns(s))return s;},
        delete(key){if(this.get(key))sessions.delete(key);},
      };
    },
    current, send:(s,...args)=>current(s).sendHere(s,...args),
    choose(){throw Error('Chat selection is unavailable.');}, display:()=>null, release(){}, dispose(){},
  };
  // An app-server keeps a chat in memory even after unsubscribing. Once the chat has
  // run elsewhere, that copy is stale and must never be continued.
  function threads(lane) {
    const generation=lane.provider.cli?.binding?.appServerGeneration;
    if(!lane.copies || lane.copies.generation!==generation)lane.copies={generation,loaded:new Set(),stale:new Set()};
    return lane.copies;
  }
  // Called before a chat is opened: the copy exists even when the reply is lost.
  function loaded(lane, id) {
    if(!id)return;
    const session=[...sessions.values()].find(s=>s.id===id), owner=session && ownerOf(session.key);
    threads(lane)[owner && owner!==lane ? 'stale' : 'loaded'].add(id);
  }
  function holding(task) {
    const s=sessions.get(task.sessionKey);
    return ['running','waiting_approval'].includes(task.state) || !!task.recoveryRequired || !!tasks().starting?.has(task.taskId) ||
      !!s && !!(s.busy || s.sendingTask || s.loading || s.compacting || s.followUpSending || s.asyncQuestionSending || s.modeChange);
  }
  function free(lane, key, taskId) {
    if(lane.closing || lane.reserved && lane.reserved!==key || lane.provider.turnTasks.some(id=>id!==taskId))return false;
    for(const task of tasks()?.tasks.values() || [])
      if(task.sessionKey!==key && laneOf({key:task.sessionKey})===lane && holding(task))return false;
    return true;
  }
  const threadOf=task=>sessions.get(task.sessionKey)?.id || task.chatId || null;
  function add() {
    let number=1;while(lanes.some(lane=>lane.number===number))number++;
    const lane=createLane(number);lanes.push(lane);
    if(number>1)log({code:'lane_opened',lane:number});
    return lane;
  }
  async function choose(task, reserved) {
    const key=task.sessionKey;
    // A running turn stays where it is, whatever else this lane holds.
    if(ownerOf(key) && sessions.get(key)?.busy)return ownerOf(key);
    // Only the first provider process knows whether sign-ins can be kept apart.
    if(separate()===null)await root().ready();
    if(closed)throw occupied();
    const mine=ownerOf(key), id=threadOf(task), stale=lane=>!!id && threads(lane).stale.has(id);
    // Without that, the first lane runs every task. Other lanes remain only after a change of provider.
    if(!separate() && !stale(root())) {
      if(mine!==root())move(root(),key,id);
      return root();
    }
    const take=lane=>{if(reserved)lane.reserved=key;return lane;};
    if(mine && free(mine,key,task.taskId))return take(mine);
    const usable=lanes.filter(lane=>free(lane,key,task.taskId) && !stale(lane));
    // A chat already in memory saves a reading, a signed-in CLI saves a start.
    const rank=lane=>id && threads(lane).loaded.has(id) ? 0 : lane.provider.cli?.authenticated ? 1 : 2;
    const lane=usable.sort((a,b)=>rank(a)-rank(b) || a.number-b.number)[0] || (lanes.length<MAX_LANES ? add() : null);
    if(!lane)throw occupied();
    take(lane);
    await move(lane,key,id); // Everything but the release of old copies happens at once, before any other choice.
    return lane;
  }
  async function move(lane, key, id) {
    const previous=laneOf({key}), session=sessions.get(key), releases=[];
    owners.set(key,lane);
    if(previous!==lane && session) {session.loaded=false;session.cliGeneration=null;}
    if(id)for(const other of lanes)if(other!==lane) {
      const copies=threads(other);
      if(copies.loaded.delete(id)) {
        copies.stale.add(id);
        const server=other.core.state.server;
        if(server)releases.push(Promise.resolve().then(()=>server.request('thread/unsubscribe',{threadId:id},UNSUBSCRIBE_MS)).catch(()=>{}));
      }
    }
    await Promise.all(releases);
  }
  // Gives a task its lane before anything of it is read or sent.
  async function assign(task, reserved=false) {
    for(;;) {
      const pending=assigning.get(task.sessionKey);
      if(!pending)break;
      await pending.catch(()=>{});
    }
    const work=choose(task,reserved);assigning.set(task.sessionKey,work);
    try {return await work;} finally {assigning.delete(task.sessionKey);}
  }
  // A check without a turn: nobody else may sign in on this lane meanwhile.
  async function reserve(task) {
    const lane=await assign(task,true);
    return {core:lane.core,provider:lane.provider,release(){if(lane.reserved===task.sessionKey)lane.reserved=null;}};
  }
  // Reading a chat does not move it, unless every process holds a stale copy.
  async function reader(task) {
    const id=threadOf(task), lane=ownerOf(task.sessionKey) ||
      lanes.find(lane=>!lane.closing && !(id && threads(lane).stale.has(id))) || await assign(task);
    lane.idleSince=null;
    return lane.core;
  }
  // A wait is known to the provider process that started it, wherever the task is now.
  const cancelWait=task=>Promise.all((lanes.some(lane=>lane.provider.ownsWait(task.waitId)) ? lanes.filter(lane=>lane.provider.ownsWait(task.waitId)) : [laneOf({key:task.sessionKey})])
    .map(lane=>lane.provider.cancelWait({taskId:task.taskId,spaceId:task.space,waitId:task.waitId})));
  const neighbours=lane=>lanes.filter(other=>other!==lane && !other.closing).map(other=>other.provider.usedSignIn).filter(Boolean);
  async function close(lane, options) {
    lane.closing=true;
    try {await lane.dispose(options);}
    catch(error) {lane.closing=false;throw error;}
    const index=lanes.indexOf(lane);if(index>0)lanes.splice(index,1);
    for(const [key,owner] of owners)if(owner===lane) {
      owners.delete(key);
      const session=sessions.get(key);if(session) {session.loaded=false;session.cliGeneration=null;}
    }
    if(lane.number>1)log({code:'lane_closed',lane:lane.number});
  }
  function sweep() {
    if(closed || closing)return closing;
    const now=clock.now();
    for(const lane of lanes.slice(1)) {
      if(!free(lane) || lane.provider.handoverBusy || lane.core.state.connectionStarting) {lane.idleSince=null;continue;}
      lane.idleSince ??= now;
      if(now-lane.idleSince<idleMs)continue;
      closing=close(lane,{confirmProviderExit:true}).catch(()=>{lane.idleSince=null;}).finally(()=>{closing=null;});
      return closing;
    }
  }
  const timer=setInterval(()=>void sweep(),SWEEP_MS);timer.unref?.();
  async function dispose(options={}) {
    closed=true; // No new lane and no idle close while these wait for their processes.
    try {
      await closing;
      // The first lane goes last: after a refusal the service keeps working on it.
      for(const lane of lanes.slice().reverse())await close(lane,options);
    } catch(error) {closed=false;throw error;}
    clearInterval(timer);
  }
  return {chats, add, assign, reserve, reader, laneOf:task=>laneOf({key:task?.sessionKey}), neighbours, loaded, sweep, dispose, cancelWait,
    sessionsOf:lane=>chats.view(lane.scope).values(), get list(){return lanes.slice();}};
}
module.exports={createLanes,MAX_LANES,LANE_IDLE_MS};
