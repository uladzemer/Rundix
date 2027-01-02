const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const puppeteer=require('puppeteer-core');
const chrome=process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
(async()=>{
  fs.mkdirSync(path.join(__dirname,'../.verification'),{recursive:true});
  const browser=await puppeteer.launch({executablePath:chrome,headless:true,pipe:true});
  try {
    for(const language of ['ru','en']) {
    const page=await browser.newPage(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    async function load(previous={}) {
    await page.setContent('<html data-language="'+language+'"><body><main id="app"></main></body></html>');
    await page.addStyleTag({content:fs.readFileSync(path.join(__dirname,'../ui/app.css'),'utf8')});
    await page.evaluate(previous=>{
      window.calls=[];
      window.fixture={key:'synthetic',id:null,name:'Synthetic menu',account:{type:'chatgpt'},models:[],prefs:{access:'workspace'},items:[],tabs:[],requests:[],limits:{buckets:[]},
        connection:{id:'synthetic',label:'Synthetic connection',external:true,configurable:true}};
      window.acquireVsCodeApi=()=>({getState:()=>previous,setState:s=>window.saved=s,postMessage:message=>window.calls.push(message)});
      window.update=()=>window.dispatchEvent(new MessageEvent('message',{data:{type:'state',data:window.fixture}}));
    },previous);
    for(const file of ['translations','i18n','forms','questions','question-panel','icons','tabs','controls','toggles','modes','speed','changes','limits','limits-view','task-preflight','markdown','markdown-view','messages','activity','transcript-scroll','queued-editor','composer-drafts','dictation','app'])
      await page.addScriptTag({content:fs.readFileSync(path.join(__dirname,'../ui',file+'.js'),'utf8')});
    assert(await page.$eval('.dictation-mic',b=>b.disabled));
    await page.evaluate(()=>{
      window.fixture.tabs=[{key:'synthetic',name:'Fixture'},{key:'other',name:'Other'}];
      window.fixture.attachments=[{id:'sample',name:'sample.txt',kind:'file'}];
      window.update();
      window.reply=(type,data={})=>{
        const request=window.calls.findLast(m=>m.action==='dictation');
        window.dispatchEvent(new MessageEvent('message',{data:{channel:'dictation',type,key:request.sessionKey,requestId:request.requestId,...data}}));
      };
    });
    }
    await load();
    for(const dark of [false,true]) for(const width of [340,900]) {
      await page.setViewport({width,height:900});
      await page.evaluate(({language,dark})=>{
        document.documentElement.classList.toggle('vscode-dark',dark);document.body.classList.toggle('vscode-dark',dark);
        for(const [key,value] of Object.entries({'editor-background':dark?'#181818':'#ffffff','sideBar-background':dark?'#181818':'#ffffff','input-background':dark?'#242424':'#f5f5f5','editorWidget-background':dark?'#242424':'#f5f5f5','foreground':dark?'#cccccc':'#242424','descriptionForeground':dark?'#a0a0a0':'#666666','widget-border':dark?'#383838':'#dddddd'}))document.documentElement.style.setProperty('--vscode-'+key,value);
        WorkbenchI18n.setLanguage(language);
        window.fixture.language=language;
        window.update();
        const box=document.querySelector('.composer textarea');
        box.value='One X three';
        box.dispatchEvent(new Event('input'));
        box.setSelectionRange(4,5);
      },{language,dark});
      for(const phase of ['idle','recording','recognizing']){
        if(phase==='recording'){
          await page.focus('.composer textarea');
          await page.click('.dictation-mic');
          assert(await page.evaluate(()=>document.activeElement.matches('.composer textarea')));
          await page.evaluate(()=>{reply('recording');reply('level',{level:0.42});});
          assert.equal(await page.$eval('.dictation-stop',b=>b.textContent),language==='ru'?'Стоп':'Stop');
          await page.focus('.composer textarea');
          await page.keyboard.press('Enter');
        }
        if(phase==='recognizing'){
          await page.click('.dictation-stop');
          assert.equal(await page.evaluate(()=>calls.at(-1).command),'stop');
          await page.evaluate(()=>reply('recognizing'));
          assert(await page.evaluate(()=>document.activeElement.matches('.composer textarea')));
        }
        assert.equal(await page.$eval('.submit-button',b=>b.disabled),phase!=='idle');
        assert(await page.$eval('.dictation-mic',b=>b.getBoundingClientRect().right<=innerWidth));
        await page.screenshot({path:path.join(__dirname,'../.verification/dictation-'+language+'-'+(dark?'dark':'light')+'-'+width+'-'+phase+'.png')});
      }
      await page.evaluate(()=>reply('result',{text:'two'}));
      assert.equal(await page.$eval('.composer textarea',box=>box.value),'One two three');
      assert(await page.evaluate(()=>!calls.some(m=>m.action==='send'||m.action==='enqueue')));
    }
    await page.click('.dictation-mic');
    await page.evaluate(()=>{
      reply('recording');
      const box=document.querySelector('.composer textarea');
      box.value='Edited';
      box.dispatchEvent(new Event('input'));
      reply('recognizing');
      reply('result',{text:'later'});
    });
    assert.equal(await page.$eval('.composer textarea',box=>box.value),'Edited later');
    assert(await page.$eval('.attachments',node=>node.textContent.includes('sample.txt')));
    await page.click('.dictation-language');
    await page.click('.menu-row[aria-pressed="false"]');
    assert.equal(await page.evaluate(()=>calls.at(-1).language),'kk');
    await page.evaluate(()=>reply('cancelled'));
    assert.equal(await page.$eval('.dictation-language',b=>b.textContent),'RU');
    await page.click('.dictation-mic');
    await page.evaluate(()=>reply('recording'));
    await page.evaluate(()=>{
      fixture.requests=[{id:'quiz',method:'item/tool/requestUserInput',params:{questions:[{id:'note',question:'Fixture?'}]}}];
      update();
    });
    assert(await page.$eval('.question-panel',p=>p.classList.contains('is-expanded')));
    assert(await page.$eval('.dictation-stop',b=>b.offsetWidth>0));
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval('.question-panel',p=>p.classList.contains('is-expanded')),false);
    assert.equal(await page.evaluate(()=>calls.at(-1).command),'start');
    await page.evaluate(()=>{fixture.requests=[];update();});
    await page.evaluate(()=>window.dispatchEvent(new MessageEvent('message',{data:{type:'open',action:'attach'}})));
    assert(await page.$('.menu'));
    await page.keyboard.press('Escape');
    assert.equal(await page.$('.menu'),null);
    assert.equal(await page.evaluate(()=>calls.at(-1).command),'start');
    await page.evaluate(()=>window.dispatchEvent(new MessageEvent('message',{data:{type:'rename'}})));
    assert(await page.$('.session-name-input'));
    await page.keyboard.press('Escape');
    assert.equal(await page.$('.session-name-input'),null);
    assert.equal(await page.evaluate(()=>calls.at(-1).command),'start');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(()=>calls.at(-1).command),'cancel');
    await page.click('.dictation-mic');
    await page.evaluate(()=>{reply('recording');reply('recognizing');reply('result',{text:''});});
    assert.equal(await page.$eval('.dictation-status',s=>s.textContent),language==='ru'?'Речь не обнаружена':'No speech detected');
    await page.click('.dictation-mic');
    await page.evaluate(()=>{
      reply('recording');
      window.fixture={...fixture,key:'other',draft:'Other draft',attachments:[]};
      update();
      reply('recognizing');reply('result',{text:'Four'});
    });
    assert.equal(await page.$eval('.composer textarea',box=>box.value),'Other draft');
    assert(await page.evaluate(()=>calls.at(-1).action==='draft' && calls.at(-1).sessionKey==='synthetic' && saved.drafts.synthetic.includes('Four')));
    await page.focus('.dictation-mic');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await page.focus('.composer textarea');
    await page.evaluate(()=>reply('recording'));
    assert(await page.evaluate(()=>document.activeElement.matches('.composer textarea')));
    await page.focus('.dictation-stop');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await page.evaluate(()=>reply('recognizing'));
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(()=>calls.at(-1).command),'stop');
    assert(await page.evaluate(()=>calls.slice(-2).map(m=>m.command).join(',')==='start,stop'));
    await page.evaluate(()=>{
      window.dispatchEvent(new MessageEvent('message',{data:{type:'rename'}}));
      reply('result',{text:'Partial',interrupted:true});
    });
    assert(await page.evaluate(()=>document.activeElement.matches('.session-name-input')));
    assert(await page.$eval('.dictation-status',n=>/прервана|interrupted/.test(n.textContent)));
    await page.keyboard.press('Escape');
    await page.click('.dictation-mic');
    const snapshot=await page.evaluate(()=>{
      reply('recording');
      const box=document.querySelector('.composer textarea');
      box.value='Typed locally';
      box.dispatchEvent(new Event('input'));
      return saved;
    });
    await page.reload();
    await load(snapshot);
    await page.evaluate(()=>{
      Object.assign(fixture,{key:'other',draft:'Typed Speech',dictationRecovery:{requestId:'reload',text:'Speech'}});
      update();update();
    });
    assert.equal(await page.$eval('.composer textarea',box=>box.value),'Typed locally Speech');
    const restored=await page.evaluate(()=>saved);
    await page.reload();
    await load(restored);
    await page.evaluate(()=>{
      Object.assign(fixture,{key:'other',draft:'Typed Speech',dictationRecovery:{requestId:'reload',text:'Speech'}});
      update();
    });
    assert.equal(await page.$eval('.composer textarea',box=>box.value),'Typed locally Speech');
    await page.click('.dictation-mic');
    await page.evaluate(()=>{
      reply('recording');
      const requestId=calls.at(-1).requestId;
      reply('detached');
      fixture.draft='Typed locally Speech more';
      fixture.dictationRecovery={requestId,text:'more',interrupted:true};
      update();update();
    });
    assert.equal(await page.$eval('.composer textarea',box=>box.value),'Typed locally Speech more');
    assert(await page.$eval('.dictation-status',n=>/прервана|interrupted/.test(n.textContent)));
    assert.deepEqual(errors,[]);
    await page.close();
    }
    console.log('Dictation UI passed, 24 screenshots.');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
