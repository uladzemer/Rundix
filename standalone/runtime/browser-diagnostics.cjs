const {execFile} = require('node:child_process');
const path = require('node:path');

function running(image) {
  return new Promise(resolve=>{
    execFile(path.join(process.env.SystemRoot,'System32','tasklist.exe'),
      ['/FI','IMAGENAME eq '+image,'/NH','/FO','CSV'],{windowsHide:true,timeout:3000},
      (error,stdout)=>resolve(error ? null : stdout.toLowerCase().includes('"'+image.toLowerCase()+'"')));
  });
}

async function bridge(server) {
  if (!server) return null;
  try {
    const result = await server.request('mcpServerStatus/list',{limit:100},5000);
    if (result.data.some(row=>['cua_repl','node_repl'].includes(row.name) && row.tools?.js)) return true;
    return result.nextCursor ? null : false;
  } catch { return null; }
}

// The CLI reports tool registration, not the connection to an individual surface.
async function diagnose(server,localWindows) {
  if (!localWindows) return {};
  const [chrome,desktop,registered] = await Promise.all([running('chrome.exe'),running('Codex.exe'),bridge(server)]);
  return {chrome,desktop,registered};
}

module.exports = {diagnose};
