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
    for(const file of ['translations','i18n','forms','questions','question-panel','icons','tabs','controls','toggles','modes','speed','changes','limits','limits-view','task-preflight','markdown','markdown-view','messages','activity','transcript-scroll','queued-editor','composer-drafts','dictation-dictionary','dictation-waveform','dictation','app'])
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
          await page.evaluate(()=>{reply('recording');for(let i=0;i<90;i++)reply('level',{level:(Math.sin(i/3)*Math.sin(i/11))**2*.8});});
          assert(await page.$eval('.dictation-stop',b=>/Остановить и вставить|Stop and put/.test(b.title)));
          assert(await page.$eval('.dictation-waveform',c=>{
            const {data}=c.getContext('2d').getImageData(0,0,c.width,c.height);
            return c.clientWidth>100 && data.some((value,index)=>index%4===3 && value>200);
          }));
          assert(await page.$eval('.dictation-stop',b=>b.getBoundingClientRect().right<document.querySelector('.submit-button').getBoundingClientRect().left));
          assert(await page.$eval('.submit-button',b=>/запись и отправить|recording and send/.test(b.title) && b.getBoundingClientRect().right<=innerWidth));
        }
        if(phase==='recognizing'){
          await page.click('.dictation-stop');
          assert.equal(await page.evaluate(()=>calls.at(-1).command),'stop');
          await page.evaluate(()=>reply('recognizing'));
          assert(await page.evaluate(()=>document.activeElement.matches('.composer textarea')));
        }
        assert.equal(await page.$eval('.submit-button',b=>b.disabled),false);
        assert.equal(await page.$eval('.dictation-mic',b=>b.offsetWidth>0),phase==='idle');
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
    // Send during a recording: failures, silence and interruptions never send.
    const sends=()=>page.evaluate(()=>calls.filter(m=>m.action==='send').length);
    for(const [type,data] of [['error',{code:'recognition'}],['result',{text:''}],['result',{text:'',interrupted:true}],['detached',{}]]){
      await page.click('.dictation-mic');
      assert(await page.$eval('.submit-button',b=>b.disabled));
      await page.evaluate(()=>reply('recording'));
      await page.click('.submit-button');
      assert.equal(await page.evaluate(()=>calls.at(-1).command),'stop');
      assert(await page.$eval('.submit-button',b=>b.disabled));
      await page.evaluate((type,data)=>{reply('recognizing');reply(type,data);},type,data);
      assert.equal(await sends(),0);
      assert.equal(await page.$eval('.composer textarea',box=>box.value),'Edited later');
    }
    // Leaving the chat withdraws Send, even after coming back. Its recorder moves above the other chat's composer.
    const clear=()=>page.evaluate(()=>{
      const box=document.querySelector('.composer textarea');
      box.value='Edited later';
      box.dispatchEvent(new Event('input'));
    });
    await page.click('.dictation-mic');
    await page.evaluate(()=>reply('recording'));
    await page.click('.submit-button');
    await page.evaluate(()=>{window.home=fixture;fixture={...fixture,key:'other',busy:true,draft:'Other draft',attachments:[]};update();});
    assert(await page.$eval('.dictation-bar .dictation-cancel',b=>b.offsetWidth>0));
    for(const width of [900,340]){
      await page.setViewport({width,height:900});
      await page.screenshot({path:path.join(__dirname,'../.verification/dictation-'+language+'-dark-'+width+'-away.png')});
    }
    assert(await page.$eval('.model-button',b=>b.offsetWidth>0));
    assert.equal(await page.$eval('.submit-button',b=>b.disabled),false);
    await page.evaluate(()=>{fixture=home;update();reply('recognizing');reply('result',{text:'said'});});
    assert.equal(await page.$eval('.composer textarea',box=>box.value),'Edited later said');
    assert.equal(await sends(),0);
    await clear();
    // Too long to send: stays in the draft.
    await page.click('.dictation-mic');
    await page.evaluate(()=>reply('recording'));
    await page.click('.submit-button');
    await page.evaluate(()=>{reply('recognizing');reply('result',{text:'x'.repeat(200001)});});
    assert.equal(await sends(),0);
    await clear();
    // Choosing a language keeps the composer buttons and can be cancelled.
    await page.click('.dictation-language');
    await page.click('.menu-row[aria-pressed="false"]');
    assert(await page.$eval('.model-button',b=>b.offsetWidth>0));
    assert.equal(await page.$eval('.submit-button',b=>b.disabled),false);
    assert(await page.$eval('.dictation-bar .dictation-cancel',b=>/Отмена|Cancel/.test(b.title) && b.offsetWidth>0));
    await page.click('.dictation-cancel');
    assert.equal(await page.evaluate(()=>calls.at(-1).command),'cancel');
    // A slow start, such as a model download, gives the composer buttons back. Send waits.
    await page.click('.dictation-mic');
    await page.waitForSelector('.dictation-bar .dictation-cancel',{visible:true});
    assert(await page.$eval('.model-button',b=>b.offsetWidth>0));
    assert(await page.$eval('.submit-button',b=>b.disabled));
    await page.evaluate(()=>reply('recording'));
    assert(await page.$eval('.composer .dictation-stop',b=>b.offsetWidth>0));
    await page.click('.dictation-cancel');
    // Focus follows disappearing buttons, but is not taken from the page.
    await page.focus('.dictation-mic');
    await page.keyboard.press('Enter');
    await page.evaluate(()=>reply('recording'));
    assert(await page.evaluate(()=>document.activeElement.matches('.dictation-stop')));
    await page.keyboard.press('Enter');
    await page.evaluate(()=>reply('recognizing'));
    assert(await page.evaluate(()=>document.activeElement.matches('.composer textarea')));
    await page.evaluate(()=>{document.activeElement.blur();reply('result',{text:''});});
    assert(await page.evaluate(()=>document.activeElement===document.body));
    // Moving a chat waits for the recording and takes its text along.
    await page.click('.dictation-mic');
    await page.evaluate(()=>reply('recording'));
    await page.click('.submit-button');
    await page.evaluate(()=>window.dispatchEvent(new MessageEvent('message',{data:{type:'open',action:'commands'}})));
    await page.evaluate(()=>[...document.querySelectorAll('.menu-row')].find(r=>/Продолжить в новом|Continue in/.test(r.textContent)).click());
    assert(await page.evaluate(()=>!calls.some(m=>m.action==='continueWindow')));
    assert.equal(await page.evaluate(()=>calls.at(-1).command),'stop');
    await page.evaluate(()=>{reply('recognizing');reply('result',{text:'moved'});});
    const [saved,moved]=await page.evaluate(()=>calls.slice(-2));
    assert.equal(saved.action,'draft');
    assert.equal(moved.action,'continueWindow');
    assert.equal(moved.currentDraft,'Edited later moved');
    assert.equal(moved.dictationId,saved.dictationId);
    assert.equal(await sends(),0);
    // After a failure or Cancel the chat stays where its message is.
    for(const end of ['error','cancel']){
      await page.click('.dictation-mic');
      await page.evaluate(()=>reply('recording'));
      await page.evaluate(()=>window.dispatchEvent(new MessageEvent('message',{data:{type:'open',action:'commands'}})));
      await page.evaluate(()=>[...document.querySelectorAll('.menu-row')].find(r=>/Продолжить в новом|Continue in/.test(r.textContent)).click());
      await page.evaluate(end=>end==='error'?reply('error',{code:'recognition'}):document.querySelector('.dictation-cancel').click(),end);
      assert.equal(await page.evaluate(()=>calls.filter(m=>m.action==='continueWindow').length),1);
    }
    // An oversized draft is refused by the host; the shortened one still names the dictation.
    await page.evaluate(()=>{
      const box=document.querySelector('.composer textarea');
      box.value='Edited later';
      box.dispatchEvent(new Event('input'));
    });
    assert.equal(await page.evaluate(()=>calls.at(-1).dictationId),saved.dictationId);
    // Dictionary.
    async function openDictionary() {
      await page.click('.dictation-language');
      await page.click('.menu-row:last-child');
    }
    await openDictionary();
    await page.keyboard.press('Escape');
    // Changed elsewhere after an untouched dialog was closed.
    await page.evaluate(()=>{fixture.dictationDictionary=[{from:'пол реквест',to:'pull request'}];update();});
    await openDictionary();
    assert.equal(await page.$$eval('.dictation-dictionary-row',rows=>rows.length),1);
    await page.click('.dictation-dictionary-actions button');
    await page.keyboard.type('ПОЛ  реквест');
    await page.keyboard.press('Enter');
    assert(await page.$eval('.dictation-dictionary-message',n=>/оба поля|both fields/.test(n.textContent)));
    await page.keyboard.type('PR');
    await page.keyboard.press('Enter');
    assert(await page.$eval('.dictation-dictionary-message',n=>/уже есть|already/.test(n.textContent)));
    for(const dark of [false,true]) for(const width of [340,900]){
      await page.setViewport({width,height:900});
      await page.evaluate(dark=>{
        document.documentElement.classList.toggle('vscode-dark',dark);document.body.classList.toggle('vscode-dark',dark);
        for(const [key,value] of Object.entries({'editor-background':dark?'#181818':'#ffffff','sideBar-background':dark?'#181818':'#ffffff','input-background':dark?'#242424':'#f5f5f5','editorWidget-background':dark?'#242424':'#f5f5f5','foreground':dark?'#cccccc':'#242424','descriptionForeground':dark?'#a0a0a0':'#666666','widget-border':dark?'#383838':'#dddddd'}))document.documentElement.style.setProperty('--vscode-'+key,value);
      },dark);
      assert(await page.$eval('.menu',m=>m.scrollWidth<=m.clientWidth && m.getBoundingClientRect().right<=innerWidth));
      await page.screenshot({path:path.join(__dirname,'../.verification/dictation-'+language+'-'+(dark?'dark':'light')+'-'+width+'-dictionary.png')});
    }
    await page.evaluate(()=>update());
    assert.equal(await page.$$eval('.dictation-dictionary-row',rows=>rows.length),2);
    assert.equal(await page.evaluate(()=>window.saved.dictationEdits.length),2);
    await page.keyboard.press('Escape');
    await openDictionary();
    assert.equal(await page.$eval('.dictation-dictionary-row:last-child input',b=>b.value),'ПОЛ  реквест');
    await page.click('.dictation-dictionary-row:last-child input',{count:3});
    await page.keyboard.type('мейн');
    await page.keyboard.press('Enter');
    const answer=ok=>page.evaluate(ok=>{
      const requestId=calls.findLast(m=>m.action==='dictationDictionary').requestId;
      window.dispatchEvent(new MessageEvent('message',{data:{type:'dictationDictionary',ok,requestId}}));
    },ok);
    await answer(false);
    assert(await page.$eval('.dictation-dictionary-message',n=>/сохранить|save/.test(n.textContent)));
    await page.click('.dictation-dictionary-row .icon-button');
    await page.click('.dictation-dictionary-save');
    assert.deepEqual(await page.evaluate(()=>calls.at(-1).entries),[{from:'мейн',to:'PR'}]);
    await page.keyboard.press('Escape');
    await openDictionary();
    await answer(true);
    assert.equal(await page.$('.menu'),null);
    assert.equal(await page.evaluate(()=>window.saved.dictationEdits),undefined);
    await openDictionary();
    assert.equal(await page.$eval('.dictation-dictionary',f=>f.inert),false);
    await page.keyboard.press('Escape');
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
    for(const [interrupted,expected] of [[true,0],[false,1]]){
      await page.evaluate(()=>{fixture.dictationRecovery=null;update();});
      await page.click('.dictation-mic');
      await page.evaluate(()=>reply('recording'));
      if(interrupted)await page.click('.submit-button');
      else { await page.focus('.composer textarea');await page.keyboard.press('Enter'); }
      await page.evaluate(interrupted=>{reply('recognizing');reply('result',{text:'said',interrupted});},interrupted);
      assert.equal(await sends(),expected);
    }
    const [draftSaved,sent]=await page.evaluate(()=>calls.filter(m=>['draft','send'].includes(m.action)).slice(-2));
    assert.equal(draftSaved.action,'draft');
    assert.equal(sent.action,'send');
    assert.equal(sent.text,'Typed locally Speech more said said');
    assert.equal(sent.sessionKey,'other');
    assert.deepEqual(errors,[]);
    await page.close();
    }
    console.log('Dictation UI passed, 36 screenshots.');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
