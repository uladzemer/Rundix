const fs=require('node:fs');
const path=require('node:path');
const {recoveryRequired}=require('./mcp-tasks.cjs');
const inputRecovery=require('./mcp-input-recovery.cjs');
const {preferredModel}=require('./mcp-model.cjs');
const {compareVersions}=require('./service-version.cjs');
function readRecords(directory) {
  if(!fs.existsSync(directory))return [];
  return fs.readdirSync(directory).filter(name=>/^mcp-task-[\w-]+\.json$/.test(name)).map(name=>{
    const record=JSON.parse(fs.readFileSync(path.join(directory,name),'utf8'));
    if(record.taskId!==name.slice(9,-5) || !record.sessionKey)throw Error('MCP task metadata is unavailable.');
    return record;
  });
}
function snapshot({records,language,connection,connected,bridgeRunning,pending,modelDefaults,models}) {
  const tasks=records.slice().sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,100).map(task=>({
    lastSelection:task.lastSelection || null,
    taskId:task.taskId,title:(task.description || task.taskId).slice(0,160),state:task.state,
    chatId:task.chatId || null,projectDirectory:task.projectDirectory,progress:task.progress,
    report:task.report || null,error:task.error || null,recoveryRequired:recoveryRequired(task),
    ...inputRecovery.counts(task),
    unsentInputs:inputRecovery.visible(task).slice(-3).map(row=>({id:row.id,text:row.text.slice(0,2000),truncated:row.text.length>2000,
      ...(row.possiblyNotDelivered?{possiblyNotDelivered:true}:{})})),
    pendingRequests:pending(task).map(request=>({id:request.id,method:request.method})),
  }));
  return {language,connection,connected,bridgeRunning,tasks,modelDefaults,models,preferredModel};
}
function serviceSnapshot({client,language,installed,selectedSpaceId,error,taskChatsAvailable=false,modelDefaults,models,extensionVersion,restart,
  serviceHealth,lastAutomaticRestart}) {
  const spaces=(client?.spaces || []).map(space=>({spaceId:space.spaceId,label:space.kind==='legacy'?(language==='ru'?'История старой версии':'Legacy history')+' · '+space.spaceId.slice(-8):space.root}));
  const spaceId=spaces.some(space=>space.spaceId===selectedSpaceId)?selectedSpaceId:spaces[0]?.spaceId || null;
  const projection=client?.snapshots.get(spaceId);
  const peer=client?.peer && !client.peer.closed ? client.peer : null;
  const serviceVersion=peer?.serviceVersion || null;
  return {language,serviceMode:true,bridgeRunning:!!peer,serviceVersion,extensionVersion,
    serviceOutdated:compareVersions(serviceVersion,extensionVersion)===-1,
    serviceCanRestart:!!peer?.binding?.capabilities?.includes('service.retire'),
    serviceCanClearFinished:!!peer?.binding?.capabilities?.includes('space.clearFinished') && !!projection?.clearFinishedCount,
    archiveView:!!projection?.archiveView,archivedCount:projection?.archivedCount || 0,
    serviceRestart:restart ? {phase:restart.phase,activeTasks:restart.activeTasks} : null,
    serviceHealth,lastAutomaticRestart,
    configurationAvailable:!!installed,spaces,spaceId,error:error || null,legacyStatus:client?.legacyStatus,
    tasks:projection?.tasks || [],totalTasks:projection?.totalTasks || 0,hasMoreHistory:!!projection?.hasMoreHistory,
    taskChatsAvailable,modelDefaults,models,preferredModel};
}
module.exports={readRecords,snapshot,serviceSnapshot};
