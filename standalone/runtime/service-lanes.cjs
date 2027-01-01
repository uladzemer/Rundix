// Parallel service tasks on separate Codex processes. A lane owns one provider
// process, one CLI and one sign-in, and runs one task at a time. Chats, tasks and
// settings are shared. A provider that cannot keep sign-ins apart gets one lane,
// which then runs every task, as before.
const MAX_LANES=8, LANE_IDLE_MS=120000, SWEEP_MS=15000;
// createLane(number) builds {number, scope, core, provider, ready(), replaceCli(), dispose({force,confirmProviderExit})}.
function createLanes({sessions, tasks, createLane, clock, idleMs=LANE_IDLE_MS, log=()=>{}}) {
  const lanes=[], owners=new Map(), assigning=new Map();
  let closed=false, closing=null;
  const root=()=>lanes[0];
  const ownerOf=key=>owners.get(key);
  // A provider replaced meanwhile may answer differently in one lane first.
  const separate=()=>lanes.some(lane=>lane.provider.separateSignIns===false) ? false : root().provider.separateSignIns;
  // A start that was never confirmed may hold its lane forever, so waiting for one is not free.
  function occupied(holder) {
    const ends=closed || (holder ? [holder] : lanes).some(lane=>lane.reserved || lane.provider.occupied || !lane.provider.turnTasks.length);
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
  // Codex lets one process write to a chat and keeps that right until the process
  // exits, even after unsubscribing. So a process holds the chat of its current task
  // only: it is replaced before another task gets the lane.
  function copies(lane) {
    const generation=lane.provider.cli?.binding?.appServerGeneration;
    if(!lane.copies || lane.copies.generation!==generation)lane.copies={generation,ids:new Set()};
    return lane.copies.ids;
  }
  // Called before a chat is opened: the process may hold it even when the reply is lost.
  const loaded=(lane,id)=>{if(id)copies(lane).add(id);};
  const refused=(lane,id)=>{copies(lane).delete(id);};
  const holderOf=id=>id ? lanes.find(lane=>copies(lane).has(id)) : undefined;
  const foreign=(lane,id)=>[...copies(lane)].some(other=>other!==id);
  // Nothing on this process would be cut off by replacing it.
  const idle=lane=>!lane.provider.occupied && !lane.provider.cli?.busy && !lane.core.state.connectionStarting;
  const replace=lane=>lane.replacing ||= Promise.resolve().then(()=>lane.replaceCli()).finally(()=>{lane.replacing=null;});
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
    const id=threadOf(task);
    // A process being replaced for another task is about to let this chat go.
    for(let lane;(lane=holderOf(id))?.replacing && !free(lane,key,task.taskId);)await lane.replacing.catch(()=>{});
    if(closed)throw occupied();
    const mine=ownerOf(key), holder=holderOf(id), fits=lane=>free(lane,key,task.taskId);
    // Without that, the first lane runs every task. Other lanes remain only after a change of provider.
    if(!separate()) {
      if(holder && holder!==root()) {
        if(!fits(holder) || !idle(holder))throw occupied(holder);
        await replace(holder);
      }
      move(root(),key);
      return root();
    }
    if(holder && (!fits(holder) || foreign(holder,id) && !idle(holder)))throw occupied(holder);
    // A signed-in CLI saves a start, a clean one saves its replacement.
    const rank=lane=>foreign(lane,id) ? 3 : lane===mine ? 0 : lane.provider.cli?.authenticated ? 1 : 2;
    const lane=holder || lanes.filter(lane=>fits(lane) && (!foreign(lane,id) || idle(lane)))
      .sort((a,b)=>rank(a)-rank(b) || a.number-b.number)[0] || (lanes.length<MAX_LANES ? add() : null);
    if(!lane)throw occupied();
    if(reserved)lane.reserved=key;
    move(lane,key); // Before any wait, so that no other choice takes this lane.
    if(foreign(lane,id))try {await replace(lane);}
    catch(error) {if(reserved && lane.reserved===key)lane.reserved=null;throw error;}
    return lane;
  }
  function move(lane, key) {
    const session=sessions.get(key);
    if(laneOf({key})!==lane && session) {session.loaded=false;session.cliGeneration=null;}
    owners.set(key,lane);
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
  // Reading a chat does not move it, and needs no right to write.
  async function reader(task) {
    const own=ownerOf(task.sessionKey), lane=own && !own.closing ? own : root();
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
  return {chats, add, assign, reserve, reader, laneOf:task=>laneOf({key:task?.sessionKey}), neighbours, loaded, refused, sweep, dispose, cancelWait,
    sessionsOf:lane=>chats.view(lane.scope).values(), get list(){return lanes.slice();}};
}
module.exports={createLanes,MAX_LANES,LANE_IDLE_MS};
