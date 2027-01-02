'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {pipeline} = require('node:stream/promises');
const {createGunzip} = require('node:zlib');
const base = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/';
const ru = {name:'en-ru-uk.tzf', size:38257705, hash:'78ab8bfdf294829dcc804ec9403283bb9ce4e69483ea59812c49ea5934b7ee69'};
const kk = {name:'kk-ky.tzf', size:42249763, hash:'10a4794ec58ad81a25be9e41e15c06f7a0e8fb567091730cdf69309a50a094fd'};
const bundled = path.join(__dirname,'../vendor/tinyasr/models',ru.name);
const local = root => path.join(root,'dictation-models',kk.name);
function valid(bytes, model) {
  return bytes.length === model.size && crypto.createHash('sha256').update(bytes).digest('hex') === model.hash;
}
function load(file, model) {
  if (fs.statSync(file).size !== model.size) throw Error('model');
  const bytes = fs.readFileSync(file);
  if (!valid(bytes,model)) throw Error('model');
  return bytes;
}
async function installed(file) {
  try {
    return (await fs.promises.stat(file)).size === kk.size && valid(await fs.promises.readFile(file),kk);
  } catch { return false; }
}
function request(url,signal) {
  return new Promise((resolve,reject) => require('node:https').get(url,{signal},resolve).on('error',reject));
}
async function download(file,model,{transport=request,signal,report=()=>{},limit=48*1024*1024,idle=20000,total=180000}={}) {
  const timeout = new AbortController();
  const abort = () => timeout.abort();
  const timer = setTimeout(abort,total);
  const combined = signal ? AbortSignal.any([signal,timeout.signal]) : timeout.signal;
  let inactivity, response;
  const reset = () => { clearTimeout(inactivity); inactivity=setTimeout(abort,idle); };
  const temp = file+'.'+crypto.randomUUID()+'.tmp';
  try {
    let url = new URL(base+model.name+'.gz');
    for (let redirects=0;;redirects++) {
      combined.throwIfAborted();
      if (redirects>5 || url.protocol!=='https:' || url.username || url.password || url.port ||
          !/^(?:huggingface\.co|.+\.(?:huggingface|hf)\.co)$/.test(url.hostname)) throw Error('redirect');
      reset();
      response = await transport(url,combined);
      if (response.statusCode===200) break;
      response.destroy();
      if (![301,302,303,307,308].includes(response.statusCode) || !response.headers.location) throw Error('download');
      url = new URL(response.headers.location,url);
    }
    let received=0, size=0;
    const chunks=[];
    await pipeline(response, async function* (source) {
      for await (const chunk of source) {
        reset();
        received+=chunk.length;
        if (received>limit) throw Error('compressed size');
        report(received);
        yield chunk;
      }
    },createGunzip(), async source => {
      for await (const chunk of source) {
        size+=chunk.length;
        if (size>model.size) throw Error('model size');
        chunks.push(chunk);
      }
    },{signal:combined});
    clearTimeout(inactivity);
    const bytes=Buffer.concat(chunks);
    if (!valid(bytes,model)) throw Error('model');
    await fs.promises.mkdir(path.dirname(file),{recursive:true});
    await fs.promises.writeFile(temp,bytes,{flag:'wx',signal:combined});
    combined.throwIfAborted();
    await fs.promises.rename(temp,file);
  } finally {
    response?.destroy();
    clearTimeout(timer);
    clearTimeout(inactivity);
    await fs.promises.rm(temp,{force:true}).catch(()=>{});
  }
}
module.exports={ru,kk,bundled,local,load,installed,download};
