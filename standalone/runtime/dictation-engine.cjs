'use strict';
// Adapted from Caplayer js/worker/{asr-worker,gaps}.js and samples/bench.mjs (Apache-2.0).
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'../vendor/tinyasr');
// TinyASR sometimes writes nothing at all for clear speech, depending on where the piece happens to begin
// (https://github.com/dkaraush/tinyasr/issues/91 and 107), and goes on. Listen to such places again in another way.
const RATE = 16000;
const SHORTEST = 2; // Seconds without words worth another look. The engine itself skips what is not speech, at little cost.
const AFTER = .3;   // The end of a word is approximate.
const BEFORE = 2;   // Seconds of earlier sound that give the piece another beginning.
const PATIENCE = 5000; // ms: no new attempts after that, a slow phone must keep up and answer the page in time.

class Gaps {
  // decode(audio,beam) -> words with times from the beginning of `audio`; beam: what the engine uses normally.
  constructor(decode,beam=4) {
    Object.assign(this,{decode,beam});
    this.parts = []; // Sound from `base` on.
    this.base = this.from = 0; // from: everything before has words or has been checked. Both in seconds.
    this.found = 0;
  }
  push(x) { this.parts.push(x.slice()); }
  slice(from,to) {
    const first = Math.max(0,Math.round((from-this.base)*RATE)), out = new Float32Array(Math.max(0,Math.round((to-this.base)*RATE)-first));
    let at = -first;
    for (const x of this.parts) {
      const skip = Math.max(0,-at);
      if (skip < x.length && at+skip < out.length) out.set(x.subarray(skip,skip+out.length-at-skip),at+skip);
      at += x.length;
    }
    return out;
  }
  again(from,to) {
    const {beam} = this, earlier = Math.max(this.base,from-BEFORE);
    // The last one gives up a word or two to save the rest.
    for (const [start,width] of [[earlier,beam],[from,beam > 1 ? 1 : 4],[from+1,beam]]) {
      if (width === beam && start === from) continue; // The same as what has just failed.
      if (performance.now() > this.deadline) break;
      // A word at the very end belongs to what follows.
      const words = this.decode(this.slice(start,to),width).map(w=>({...w,start:w.start+start,end:w.end+start}))
        .filter(w=>w.start >= from-.05 && w.start < to-.15);
      if (!words.length) continue;
      this.found += words.length;
      const rest = words.at(-1).end+AFTER;
      return to-rest >= SHORTEST ? words.concat(this.again(rest,to)) : words;
    }
    return [];
  }
  // lists: what the engine has just written; position: it will not return to anything before.
  fill(lists,position) {
    const out = [];
    this.deadline = performance.now()+PATIENCE;
    for (const list of lists) {
      let words = [];
      for (const word of list) {
        const lost = word.start-this.from >= SHORTEST ? this.again(this.from,word.start) : [];
        if (lost.length) {
          if (words.length) out.push(words);
          out.push(lost);
          words = [];
        }
        words.push(word);
        this.from = Math.max(this.from,word.end+AFTER);
      }
      if (words.length) out.push(words);
    }
    if (position-this.from >= SHORTEST) {
      const lost = this.again(this.from,position);
      if (lost.length) out.push(lost);
      this.from = position;
    }
    while (this.parts.length && this.base+this.parts[0].length/RATE < this.from-BEFORE) this.base += this.parts.shift().length/RATE;
    return out;
  }
}

function createEngine(bytes,language,onSentence=()=>{}) {
  function instantiate(name) {
    const wasm=new WebAssembly.Module(fs.readFileSync(path.join(root,name)));
    return new WebAssembly.Instance(wasm,{env:{now:()=>performance.now()/1000}}).exports;
  }
  let x;
  try { x=instantiate('tinyasr-relaxed.wasm'); }
  catch { x=instantiate('tinyasr.wasm'); }
  const put=(data,fn)=>{
    const n=data.byteLength, p=x.tinyasr_alloc(n);
    if (!p) throw Error('allocation');
    try {
      new Uint8Array(x.memory.buffer,p,n).set(new Uint8Array(data.buffer,data.byteOffset,n));
      return fn(p,n);
    } finally { x.tinyasr_dealloc(p,n); }
  };
  const checked=fn=>put(new Uint8Array(512),(p,n)=>{
    const value=fn(p,n);
    if (!value) throw Error('recognition');
    return value;
  });
  const vad=fs.readFileSync(path.join(root,'models/silero_vad.onnx'));
  const model=put(bytes,(a,b)=>put(vad,(v,n)=>checked((e,k)=>x.tinyasr_load(a,b,v,n,e,k))));
  const open=beam=>put(Buffer.from(language+'\0'),l=>checked((e,k)=>x.tinyasr_file_new(model,l,beam,e,k)));
  function read(session,audio) {
    if (audio) put(audio,p=>x.tinyasr_file_push(session,p,audio.length));
    else x.tinyasr_file_finish(session);
    const lists=[];
    for (let p; (p=x.tinyasr_file_next(session));) {
      const view=new Uint8Array(x.memory.buffer);
      lists.push(JSON.parse(new TextDecoder().decode(view.slice(p,view.indexOf(0,p)))));
    }
    return lists;
  }
  const session=open(4), sentences=[];
  const gaps=new Gaps((audio,width)=>{
    const once=open(width);
    try { return [...read(once,audio),...read(once,null)].flat(); }
    finally { x.tinyasr_file_free(once); }
  });
  function push(audio) {
    if (audio) gaps.push(audio);
    const lists=gaps.fill(read(session,audio),x.tinyasr_file_position(session));
    for (const words of lists) {
      const text=words.map(w=>w.text ?? w.word).join(' ').trim();
      if (text) {
        sentences.push(text);
        onSentence(text);
      }
    }
  }
  return {push,finish(){
    try { push(null); return sentences.filter(Boolean).join(' '); }
    finally { x.tinyasr_file_free(session); }
  }};
}
module.exports={createEngine};
