'use strict';
const {setImmediate:yieldTurn}=require('node:timers/promises');
const models=require('./dictation-models.cjs');
const {createEngine}=require('./dictation-engine.cjs');

function run(makeRecorder,makeEngine=createEngine) {
  let starting=false, recording=false, remaining=null, frames=0, started;
  const send=message=>process.send(message,error=>{if(error)process.exit(1);});
  const done=message=>process.send(message,()=>process.exit(0));
  process.on('disconnect',()=>process.exit(0));
  process.on('message',message=>{
    if (message?.type==='cancel') process.exit(0);
    if (message?.type==='stop' && recording && remaining===null) {
      // readSync waits for a complete 100 ms frame. Drain any backlog through Stop.
      remaining=Math.max(0,Math.ceil((performance.now()-started)/100)-frames);
    }
    if (starting || message?.type!=='start' || !['ru','kk'].includes(message.language) ||
        typeof message.root!=='string') return;
    starting=true;
    void record(message);
  });
  async function record({language,root}) {
    let recorder,engine,code='model',result;
    try {
      const bytes=models.load(language==='ru'?models.bundled:models.local(root),models[language]);
      engine=makeEngine(bytes,language,text=>send({type:'sentence',text}));
      code='unsupported';
      const Recorder=makeRecorder ? makeRecorder() : require('../vendor/pvrecorder/dist/index.js').PvRecorder;
      code='microphone';
      recorder=new Recorder(1600,-1,300);
      recorder.start();
      started=performance.now();
      recording=true;
      send({type:'recording'});
      while (remaining===null || remaining>0) {
        if (remaining!==null) remaining--;
        code='microphone';
        const pcm=recorder.readSync();
        frames++;
        const audio=Float32Array.from(pcm,value=>value/32768);
        let peak=0;
        for (const sample of audio) peak=Math.max(peak,Math.abs(sample));
        send({type:'level',level:peak});
        code='recognition';
        engine.push(audio);
        await yieldTurn();
      }
      code='microphone';
      recorder.stop();
    } catch { result={type:'error',code}; }
    finally {
      try { recorder?.release(); } catch {}
    }
    if (recording) {
      recording=false;
      try {
        const text=engine.finish();
        if (!result || text.trim()) result={type:'result',text,interrupted:!!result};
      } catch { result ??= {type:'error',code:'recognition'}; }
    }
    done(result);
  }
}
if (require.main===module) run();
module.exports={run};
