import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {chromium} from 'playwright';

// Use real browser recognition and real audio input. Never inject recognition results.
const base=process.env.TEST_URL??'http://127.0.0.1:3957';
assert.ok(process.env.VOICE_SAMPLES,'VOICE_SAMPLES must name a JSON array of {path,text,kind?} audio fixtures; include two spoken samples, silence and denied access.');
const samples=JSON.parse(await readFile(process.env.VOICE_SAMPLES,'utf8'));
assert.ok(samples.filter(s=>s.text).length>=2 && samples.some(s=>s.kind==='silence') && samples.some(s=>s.kind==='denied'));
const output=resolve(process.env.VOICE_EVIDENCE??'.tmp/voice/audio');await mkdir(output,{recursive:true});
const results=[];
for(const [index,sample] of samples.entries()){
 const browser=await chromium.launch({args:['--use-fake-device-for-media-stream',`--use-file-for-fake-audio-capture=${resolve(sample.path)}`,'--autoplay-policy=no-user-gesture-required',...(sample.kind==='denied'?['--deny-permission-prompts']:['--use-fake-ui-for-media-stream'])]});
 const agent={id:'audio-check',name:'Audio check',status:'complete',updatedAt:1};
 const page=await browser.newPage();const sends=[];const errors=[];page.on('pageerror',e=>errors.push(e.message));
 try{
  await page.addInitScript(()=>{
   window.SharedWorker=undefined;window.EventSource=class extends EventTarget{constructor(){super();window.audioStream=this;}close(){}};
   window.audioTrace=[];window.replyTrace=[];
   const Native=window.SpeechRecognition??window.webkitSpeechRecognition;
   if(Native)window.SpeechRecognition=function(){const instance=new Native();const start=instance.start.bind(instance);instance.start=(...args)=>{window.audioTrace.push({type:'start-call',userActivation:navigator.userActivation.isActive});return start(...args);};for(const type of ['start','audiostart','speechstart','speechend','error','result','end'])instance.addEventListener(type,e=>window.audioTrace.push({type,error:e.error,transcripts:e.results?Array.from(e.results,r=>r[0].transcript):undefined}));return instance;};
   const speak=speechSynthesis.speak.bind(speechSynthesis);
   speechSynthesis.speak=utterance=>{for(const type of ['start','end','error'])utterance.addEventListener(type,e=>window.replyTrace.push({type,error:e.error}));speak(utterance);};
  });
  await page.route('**/api/**',r=>{
   const path=new URL(r.request().url()).pathname;
   // Isolate the input path from unrelated deployment/version polling.
   if(path==='/api/version')return r.fulfill({status:503,json:{error:'Isolated audio fixture'}});
   if(path==='/api/state')return r.fulfill({json:{mode:'ask',agents:[agent],archived:[],messages:{},tasks:[],taskNotes:[],inbox:[],paneLinks:{},tags:{},boards:[],sources:[],models:[],backends:[],reviews:{}}});
   if(path==='/api/say'){sends.push(r.request().postDataJSON());return r.fulfill({json:{ok:true}});}
   if(path.startsWith('/api/agents/'))return r.fulfill({json:{agent,timeline:[],delivery:'start'}});
   return r.fulfill({json:[]});
  });
  await page.goto(`${base}/?agent=${agent.id}`);
  await page.locator('[data-composer]').waitFor();
  const level=sample.kind==='denied'?null:await page.evaluate(async()=>{
   const stream=await navigator.mediaDevices.getUserMedia({audio:true});const context=new AudioContext();await context.resume();const meter=context.createAnalyser();context.createMediaStreamSource(stream).connect(meter);let peak=0;
   for(let i=0;i<20;i++){const values=new Float32Array(meter.fftSize);meter.getFloatTimeDomainData(values);peak=Math.max(peak,...values.map(Math.abs));await new Promise(r=>setTimeout(r,100));}
   stream.getTracks().forEach(t=>t.stop());await context.close();return peak;
  });
  if(sample.kind!=='denied')assert.ok(sample.kind==='silence'?level<0.001:level>0.001,'Virtual microphone contains the intended audio');
  await page.getByRole('button',{name:'Dictate options',exact:true}).click();await page.getByRole('menuitem',{name:'Voice mode',exact:true}).click();
  await page.waitForFunction(()=>window.audioTrace.some(e=>e.type==='error'||e.type==='result')||document.querySelector('[role="alert"]'),{},{timeout:20000}).catch(()=>{});
  if(sample.text){
   await page.waitForFunction(()=>document.querySelector('[data-transcript]')?.querySelectorAll('[data-entry]').length>0,{},{timeout:1000}).catch(()=>{});
   if(sends.length){await page.evaluate(id=>window.audioStream.onmessage({data:JSON.stringify({type:'timeline',entry:{id:9,agentId:id,at:9,kind:'said',text:'Audio reply received.',detail:'',output:'',origin:''}})}),agent.id);await page.waitForFunction(()=>window.replyTrace.some(e=>e.type==='end'||e.type==='error'),{},{timeout:10000}).catch(()=>{});}
  }
  const evidence=await page.evaluate(()=>({recognition:window.audioTrace,reply:window.replyTrace,status:Array.from(document.querySelectorAll('[role="alert"],[role="status"]'),e=>e.textContent)}));
  const normalize=s=>s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu,'').trim();
  const passed=sample.text?sends.some(s=>normalize(s.text)===normalize(sample.text))&&evidence.reply.some(e=>e.type==='end')&&!evidence.reply.some(e=>e.type==='error'):sends.length===0&&evidence.recognition.some(e=>e.type==='error')&&evidence.status.some(Boolean);
  results.push({index,kind:sample.kind??'speech',text:sample.text,level,passed,sends:sends.map(s=>s.text),errors,...evidence});
  await page.screenshot({path:resolve(output,`${index}.png`)});
  }catch(error){results.push({index,passed:false,error:String(error).slice(0,1200)});}
 finally{await browser.close();}
}
await writeFile(resolve(output,'result.json'),JSON.stringify({realRecognition:true,injectedResults:false,passed:results.every(r=>r.passed),results},null,2));
const summary=JSON.stringify(results.map(({index,kind,passed,error,recognition})=>({index,kind,passed,error,recognition:recognition?.slice(0,8)})));
assert.ok(Buffer.byteLength(summary)<8192,'Diagnostic summary must fit before emission');console.log(summary);
assert.ok(results.every(r=>r.passed),'Real audio recognition/reply gate failed; inspect retained evidence.');
