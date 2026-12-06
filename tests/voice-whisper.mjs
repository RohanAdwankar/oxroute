import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {distance} from 'fastest-levenshtein';
import {register} from 'node:module';
register('./voice/ts-loader.mjs',import.meta.url);
const {createListener}=await import('../app/lib/speech.ts');
const {loadRecognizer}=await import('../app/lib/whisper.ts');

// Real Silero VAD and Whisper models on real (synthesized) audio fed at microphone speed through the listener the worker uses.
const dir=resolve(process.env.VOICE_FIXTURES??'.tmp/voice/fixtures');
if(!existsSync(`${dir}/manifest.json`))assert.equal(spawnSync('uv',['run','tests/voice/fixtures.py',dir],{stdio:'inherit'}).status,0);
const {sentences}=JSON.parse(readFileSync(`${dir}/manifest.json`,'utf8'));
const normalize=s=>s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu,'').replace(/\s+/g,' ').trim();
const wav=name=>{const b=readFileSync(`${dir}/${name}.wav`);return Float32Array.from(new Int16Array(b.buffer.slice(b.byteOffset+44)),x=>x/32768);};
const recognizer=await loadRecognizer();
console.log(`model ${recognizer.model} on ${recognizer.device}`);

const allEvents=[];
async function listen(name){
 const audio=wav(name),events=[];let fed=0;
 const listener=createListener(recognizer,heard=>events.push({...heard,at:fed/16000}));
 const start=performance.now();
 for(;fed<audio.length;){const next=Math.min(audio.length,fed+1600);listener.feed(audio.subarray(fed,next));fed=next;const wait=start+fed/16-performance.now();if(wait>0)await new Promise(r=>setTimeout(r,wait));}
 await listener.settle();
 assert.ok(!events.some(e=>e.error),JSON.stringify(events));
 allEvents.push(...events);
 return events;
}
// Whisper small slips ("logs" heard as "laws") are not what is under test; invented or missing sentences are.
const same=(heard,expected)=>distance(normalize(heard),normalize(expected))<=normalize(expected).length*0.15;
const texts=(events,key)=>events.filter(e=>key in e).map(e=>e[key]);

for(const name of ['silence','room']){
 const events=await listen(name);
 assert.deepEqual([...texts(events,'partial'),...texts(events,'final')].filter(Boolean),[],`${name} produced text`);
 console.log(name,'60s: no text');
}
for(const [index,sentence] of sentences.entries()){
 const events=await listen(`sentence${index}`);
 const finals=texts(events,'final').filter(Boolean),partials=texts(events,'partial');
 assert.ok(finals.length===1&&same(finals[0],sentence),JSON.stringify(finals));
 assert.ok(partials.length>=1,'partial text appears before the sentence ends');
 const final=events.find(e=>e.final);assert.ok(events.find(e=>e.partial).at<final.at,'partial arrives before the final');
 console.log(`sentence${index}`,JSON.stringify({partials,finals,partialAt:events.filter(e=>e.partial).map(e=>+e.at.toFixed(1)),finalAt:+final.at.toFixed(1)}));
}
const events=await listen('pauses');
const typed=texts(events,'final').filter(Boolean);
assert.ok(typed.length===sentences.length&&typed.every((text,i)=>same(text,sentences[i])),`only the spoken sentences are typed: ${JSON.stringify(typed)}`);
console.log('pauses',JSON.stringify(texts(events,'final')));
const ms=allEvents.filter(e=>e.partial).map(e=>e.ms).sort((a,b)=>a-b);
console.log(`partials ${ms.length}, transcription latency median ${ms[ms.length>>1]}ms max ${ms.at(-1)}ms`);
