import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {chromium} from 'playwright';

// The real UI with the real worker, Silero and Whisper, fed by Chromium's fake microphone playing a wav in a loop. Needs VOICE_FIXTURES (see voice-whisper.mjs) and a running frontend at TEST_URL.
const base=process.env.TEST_URL??'http://127.0.0.1:3961';
const dir=resolve(process.env.VOICE_FIXTURES??'.tmp/voice/fixtures');
const out=resolve(process.env.VOICE_EVIDENCE??'.tmp/voice/ui');await mkdir(out,{recursive:true});
const {sentences}=JSON.parse(readFileSync(`${dir}/manifest.json`,'utf8'));
const words=s=>s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu,'').split(/\s+/).filter(Boolean);
const vocabulary=new Set(sentences.flatMap(words));
const browser=await chromium.launch({args:['--use-fake-device-for-media-stream',`--use-file-for-fake-audio-capture=${dir}/${process.env.VOICE_AUDIO??'pauses'}.wav`,'--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required',...(process.env.VOICE_WEBGPU?['--enable-unsafe-webgpu','--enable-features=Vulkan','--use-angle=vulkan']:[])]});
const agent={id:'voice-whisper',name:'voice-whisper',title:'Voice check',status:'complete',sources:[],pendingImages:[],createdAt:1,updatedAt:1};
const page=await browser.newPage({viewport:{width:1280,height:800}});const sends=[],errors=[];page.on('pageerror',e=>errors.push(e.message));
await page.addInitScript(()=>{window.workerTrace=[];const Native=window.Worker;window.Worker=class extends Native{constructor(...a){super(...a);this.addEventListener('message',e=>window.workerTrace.push({at:performance.now(),...e.data}));}};window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};});
await page.route('**/api/**',r=>{
 const path=new URL(r.request().url()).pathname;
 if(path==='/api/version')return r.fulfill({status:503,json:{error:'Isolated fixture'}});
 if(path==='/api/state')return r.fulfill({json:{mode:'ask',agents:[agent],archived:[],messages:{},tasks:[],taskNotes:[],inbox:[],paneLinks:{},quoteThreads:[],tags:{},boards:[],sources:[],models:[],backends:[],reviews:{}}});
 if(path==='/api/say'){sends.push(r.request().postDataJSON());return r.fulfill({json:{ok:true}});}
 if(path.startsWith('/api/agents/'))return r.fulfill({json:{agent,timeline:[],delivery:'start'}});
 if(path.includes('gmail'))return r.fulfill({json:{requests:[],grants:{}}});
 return r.fulfill({json:[]});
});
try{
 await page.goto(`${base}/?agent=${agent.id}`);
 const composer=page.locator('[data-composer]').first();await composer.waitFor();
 await page.getByRole('button',{name:'Dictate',exact:true}).click();
 const seen=[],times=[];const start=Date.now();
 while(Date.now()-start<Number(process.env.VOICE_SECONDS??90)*1000){
  const value=await composer.inputValue();if(value&&value!==seen.at(-1)){seen.push(value);times.push(((Date.now()-start)/1000).toFixed(1));if(seen.length<=4)await page.screenshot({path:`${out}/live-${seen.length}.png`});}
  await page.waitForTimeout(50);
 }
 await page.screenshot({path:`${out}/end.png`});
 const trace=await page.evaluate(()=>window.workerTrace);const ms=trace.filter(e=>e.partial).map(e=>e.ms);
 console.log('worker',JSON.stringify({ready:trace.find(e=>e.ready),events:trace.length,partials:ms.length,partialMs:ms,finalMs:trace.filter(e=>e.final!==undefined).map(e=>e.ms)}));console.log('voice status',(await page.locator('[role=alert],[role=status]').allTextContents()).join('\n'));
 console.log('input values over time',JSON.stringify(seen.map((value,i)=>`${times[i]}s ${value.slice(seen[i-1]?.length??0)}`),null,1));
 assert.ok(seen.length>=3,'text appears and keeps updating while speaking');
 const last=words(seen.at(-1));
 assert.ok(last.length>0&&last.filter(w=>vocabulary.has(w)).length/last.length>=0.8,'only the spoken words are typed');
 assert.deepEqual(errors,[]);
}finally{await browser.close();}
