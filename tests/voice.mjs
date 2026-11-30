import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {mkdir,writeFile} from 'node:fs/promises';
const folder=new URL('../'+(process.env.VOICE_EVIDENCE??'.tmp/voice/ui')+'/',import.meta.url);await mkdir(folder,{recursive:true});
const browser=await chromium.launch();
const capabilityPage=await browser.newPage();
const native=await capabilityPage.evaluate(()=>({recognition:Boolean(window.SpeechRecognition??window.webkitSpeechRecognition),synthesis:Boolean(window.speechSynthesis)}));await capabilityPage.close();
const agent={id:'voice-preview',name:'voice-preview',title:'Voice preview',status:'complete',sources:[],pendingImages:[],createdAt:1,updatedAt:1};
const report={native,layouts:[]};
try{
 for(const width of [1280,390])for(const zoom of [0.8,1,1.25]){
  const page=await browser.newPage({viewport:{width,height:800}}),errors=[],sends=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
   window.SharedWorker=undefined;window.EventSource=class extends EventTarget{constructor(){super();window.stream=this;}close(){}};
   window.starts=0;window.stops=0;window.utterances=[];
   window.SpeechRecognition=class{start(){window.recognition=this;window.starts++;queueMicrotask(()=>this.onstart?.());}abort(){window.stops++;this.onend?.();}};
   Object.defineProperty(window,'speechSynthesis',{value:{cancel(){},speak(u){window.utterances.push(u.text);window.utterance=u;}}});
  });
  await page.route('**/api/**',route=>{
   const path=new URL(route.request().url()).pathname;
   if(path==='/api/version')return route.continue();
   if(path==='/api/state')return route.fulfill({json:{mode:'ask',agents:[agent],archived:[],messages:{},tasks:[],taskNotes:[],inbox:[],paneLinks:{},quoteThreads:[],tags:{},boards:[],sources:[],models:[],backends:[],reviews:{}}});
   if(path==='/api/focus/agent')return route.fulfill({json:agent});
   if(path==='/api/say'){sends.push(route.request().postDataJSON());return route.fulfill({json:{ok:true}});}
   if(path.startsWith('/api/agents/'))return route.fulfill({json:{agent,timeline:[],delivery:'start'}});
   return route.fulfill({json:[]});
  });
  await page.goto(`${process.env.TEST_URL}/?agent=${agent.id}`);
  await page.waitForTimeout(1000);
  await page.screenshot({path:new URL('initial.png',folder).pathname});
  
  await page.evaluate(z=>document.documentElement.style.zoom=String(z),zoom);
  const dictate=page.getByRole('button',{name:'Dictate',exact:true});await dictate.waitFor();
  const composer=page.locator('[data-composer]').first();await composer.fill('Retained draft');await dictate.click();
  await page.waitForFunction(()=>window.starts>0);
  await page.evaluate(()=>window.recognition.onresult({resultIndex:0,results:[{isFinal:true,0:{transcript:' Spoken words '}}]}));
  await page.waitForFunction(()=>document.querySelector('[data-composer]').value==='Retained draft Spoken words');
  await page.getByRole('button',{name:'Stop listening',exact:true}).click();
  await page.getByRole('button',{name:'Dictate options',exact:true}).click();
  const menu=page.getByRole('menuitem',{name:'Voice mode',exact:true});await menu.waitFor();
  const bounds=await menu.boundingBox();assert.ok(bounds&&bounds.x>=-1&&bounds.x+bounds.width<=width+1,'Voice menu remains inside viewport');
  assert.ok(await menu.evaluate(el=>{const box=el.getBoundingClientRect();for(let a=el.parentElement;a;a=a.parentElement){if(['hidden','clip','auto','scroll'].includes(getComputedStyle(a).overflowX)){const clip=a.getBoundingClientRect();if(box.left<clip.left-1||box.right>clip.right+1)return false;}}return true;}),'Menu text remains inside clipping ancestors');
  const filename=`voice-${width}-${zoom}.png`;await page.screenshot({path:new URL(filename,folder).pathname});
  await menu.click();
  await page.evaluate(()=>window.recognition.onresult({resultIndex:0,results:[{isFinal:true,0:{transcript:'Voice input'}}]}));
  await page.waitForFunction(()=>document.body.innerText.includes('Voice input'));assert.equal(sends.length,1);assert.equal(sends[0].text,'Voice input');
  await page.evaluate(id=>window.stream.onmessage({data:JSON.stringify({type:'timeline',entry:{id:9,agentId:id,at:9,kind:'said',text:'Spoken reply',detail:'',output:'',origin:''}})}),agent.id);
  await page.waitForFunction(()=>window.utterances.includes('Spoken reply'));
  const stopped=await page.evaluate(()=>window.stops);assert.ok(stopped>0);
  await page.evaluate(()=>window.utterance.onend());
  await page.getByRole('button',{name:'Stop listening options',exact:true}).click();await page.getByRole('menuitem',{name:'End voice mode',exact:true}).click();
  await page.getByRole('button',{name:'Dictate',exact:true}).click();
  await page.waitForFunction(()=>window.recognition);
  await page.evaluate(()=>window.recognition.onerror({error:'network'}));
  await page.getByRole('alert').filter({hasText:'speech recognition service'}).waitFor();
  const failedStarts=await page.evaluate(()=>window.starts);await page.waitForTimeout(700);assert.equal(await page.evaluate(()=>window.starts),failedStarts,'Fatal recognition error does not restart-loop');
  assert.equal(await composer.inputValue(),'Retained draft Spoken words','Recognition failure preserves the local draft');
  await page.getByRole('button',{name:'Retry microphone',exact:true}).click();await page.getByRole('status').filter({hasText:'Listening'}).waitFor();
  await page.evaluate(()=>window.recognition.onend());await page.getByRole('alert').filter({hasText:'without finalized text'}).waitFor();
  if(width===1280&&zoom===1){
   await page.evaluate(()=>{window.originalStart=window.SpeechRecognition.prototype.start;window.SpeechRecognition.prototype.start=function(){throw new DOMException('Access denied','NotAllowedError');};});
   await page.getByRole('button',{name:'Retry microphone',exact:true}).click();await page.getByRole('alert').filter({hasText:'could not start'}).waitFor();
   await page.evaluate(()=>window.SpeechRecognition.prototype.start=window.originalStart);
   for(const code of ['not-allowed','service-not-allowed','audio-capture']){
    await page.getByRole('button',{name:'Retry microphone',exact:true}).click();await page.evaluate(code=>window.recognition.onerror({error:code}),code);await page.getByRole('alert').waitFor();
   }
   await page.getByRole('button',{name:'Retry microphone',exact:true}).click();
   const beforeSilence=await page.evaluate(()=>window.starts);
   await page.evaluate(()=>{window.recognition.onerror({error:'no-speech'});window.recognition.onend();});
   await page.waitForFunction(n=>window.starts>n,beforeSilence);
   await page.getByRole('button',{name:'Stop listening',exact:true}).click();
   const draft=await composer.inputValue();await page.evaluate(()=>window.recognition.onresult({resultIndex:0,results:[{isFinal:true,0:{transcript:'Late phrase'}}]}));assert.equal(await composer.inputValue(),draft,'Stopped sessions cannot append late results');
   await page.clock.install();await page.evaluate(()=>window.SpeechRecognition.prototype.start=function(){window.recognition=this;window.starts++;});
   await page.getByRole('button',{name:'Dictate',exact:true}).click();await page.clock.fastForward(10001);
   await page.getByRole('alert').filter({hasText:'did not start'}).waitFor();
  }
  const errorFilename=`error-${width}-${zoom}.png`;await page.screenshot({path:new URL(errorFilename,folder).pathname});
  assert.deepEqual(errors,[]);report.layouts.push({width,zoom,dictation:true,voiceSend:true,replySpeech:true,menuReachable:true,screenshot:filename});await page.close();
 }
 await writeFile(new URL('voice-result.json',folder),JSON.stringify(report));console.log(JSON.stringify(report));
}finally{await browser.close();}
