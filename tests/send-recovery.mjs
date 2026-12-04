// Verify accepted-once delivery with real disposable storage and a local harness.
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
assert.ok(process.env.TEST_URL&&process.env.TEST_DAEMON);
const evidence=process.env.SEND_EVIDENCE??await mkdtemp(join(tmpdir(),'send-evidence-'));await mkdir(evidence,{recursive:true});
const require=createRequire(import.meta.url),{chromium}=require('playwright'),{WebSocketServer}=require('next/dist/compiled/ws');
const listen=s=>new Promise(done=>s.listen(0,'127.0.0.1',()=>done(s.address().port)));
const delay=ms=>new Promise(done=>setTimeout(done,ms));
const until=async(fn,label)=>{for(let n=0;n<180;n++){if(await fn())return;await delay(50);}assert.fail(label);};
const transport=createServer(),rpc=new WebSocketServer({server:transport}),rpcPort=await listen(transport),sessions=new Map(),turns=[];let serial=0;
const send=(s,method,params)=>s.readyState===1&&s.send(JSON.stringify({method,params}));
rpc.on('connection',socket=>socket.on('message',raw=>{
 const{id,method,params={}}=JSON.parse(raw);if(id===undefined)return;let result={};
 if(method==='thread/start')result={thread:{id:'fixture-session-'+(++serial)}};
 if(method==='thread/resume')result={thread:{id:params.threadId,turns:sessions.has(params.threadId)?[sessions.get(params.threadId)]:[]}};
 if(method==='turn/start'){
  const turn={id:'fixture-turn-'+(++serial),status:'inProgress',items:[]};sessions.set(params.threadId,turn);turns.push(params);result={turn};
  setTimeout(()=>{turn.status='completed';turn.items=[{id:'fixture-result',type:'agentMessage',text:'Local fixture completed.',phase:'final_answer'}];for(const item of turn.items)send(socket,'item/completed',{threadId:params.threadId,item});send(socket,'turn/completed',{threadId:params.threadId,turn});},15);
 }
 socket.send(JSON.stringify({id,result}));
}));
const root=await mkdtemp(join(tmpdir(),'send-review-')),reservation=createServer(),port=await listen(reservation);await new Promise(done=>reservation.close(done));const base='http://127.0.0.1:'+port;
const config=join(root,'config.toml');await writeFile(config,'owner="fixture"\nlisten="127.0.0.1:'+port+'"\nworkspace='+JSON.stringify(root)+'\n[limits]\nmin_free_bytes=0\n[paths]\ndatabase='+JSON.stringify(join(root,'state.sqlite3'))+'\nartifacts='+JSON.stringify(join(root,'artifacts'))+'\nattachments='+JSON.stringify(join(root,'attachments'))+'\n');
const daemon=spawn(process.env.TEST_DAEMON,[],{env:{PATH:process.env.PATH,HOME:root,CODEX_HOME:join(root,'codex'),LANG:'C.UTF-8',OXROUTE_CONFIG:config,OXROUTE_CODEX_URL:'ws://127.0.0.1:'+rpcPort,OXROUTE_CODEX_CLI:'/bin/false',OXROUTE_LOG:'warn'},stdio:['ignore','ignore','pipe']});
let daemonLog='';daemon.stderr.on('data',x=>{daemonLog+=x;});
const read=async path=>{const r=await fetch(base+path);assert.ok(r.ok,path+':'+r.status);return r.json();};
const post=async(path,body)=>{const r=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.ok(r.ok,path+':'+r.status);return r.json();};
const frontend=process.env.TEST_URL;
const proxy=createServer((req,res)=>{const api=req.url.startsWith('/api/')&&new URL(req.url,'http://fixture').pathname!=='/api/version';const target=new URL(req.url,api?base:frontend);const upstream=request(target,{method:req.method,headers:req.headers},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});req.pipe(upstream);res.on('close',()=>upstream.destroy());});
const web='http://127.0.0.1:'+await listen(proxy);let browser,page;const results=[];
try{
 await until(async()=>{try{return(await fetch(base+'/api/health')).ok;}catch{return false;}},'Disposable daemon readiness');
 for(const name of ['automatic-titles','automatic-tags','next-action-suggestions','recommendation-learning'])await post('/api/'+name,{enabled:false});
 browser=await chromium.launch();
 for(const image of [false,true])for(const scenario of ['transient-refresh','permanent-refresh','lost-response','post-500']){
  const agent=await post('/api/agents',{});await post('/api/rename',{agent:agent.id,name:'Send fixture'});
  page=await browser.newPage({viewport:{width:1280,height:900}});const errors=[];page.on('pageerror',e=>errors.push(String(e)));
  let accepted=false,failedReads=0,readAttempts=0;const attempts=[];
  await page.route('**/api/**',async route=>{
   const req=route.request(),path=new URL(req.url()).pathname;
   if(req.method()==='POST'&&(path==='/api/say'||path==='/api/say-attachments')){
    let payload;
    if(path==='/api/say')payload=req.postDataJSON();else{const form=await new Response(req.postDataBuffer(),{headers:{'content-type':req.headers()['content-type']}}).formData();payload={agent:form.get('agent'),requestId:form.get('requestId'),fileCount:form.getAll('files').length};}
    if(payload.agent!==agent.id)return route.continue();
    attempts.push({requestId:payload.requestId,fileCount:payload.fileCount??0});
    if(scenario==='post-500')return route.fulfill({status:500,json:{error:'Unaccepted fixture send failure'}});
    const reply=await route.fetch();assert.ok(reply.ok());accepted=true;
    if(scenario==='lost-response'&&attempts.length===1)return route.abort('connectionreset');
    return route.fulfill({response:reply});
   }
   if(accepted&&req.method()==='GET'&&path==='/api/agents/'+agent.id){
    readAttempts++;
    if(scenario==='permanent-refresh'||(scenario==='transient-refresh'&&failedReads<2)){failedReads++;return route.fulfill({status:500,json:{error:'Fixture conversation refresh failure'}});}
   }
   return route.continue();
  });
  await page.goto(web+'/?agent='+agent.id);const composer=page.locator('[data-agent-pane="'+agent.id+'"] [data-composer]');await composer.waitFor();
  const text='Retain fixture message '+results.length;await composer.fill(text);
  if(image){await composer.evaluate(async input=>{const canvas=document.createElement('canvas');canvas.width=16;canvas.height=12;canvas.getContext('2d').fillRect(0,0,16,12);const blob=await new Promise(done=>canvas.toBlob(done,'image/png'));const data=new DataTransfer();data.items.add(new File([blob],'acceptance.png',{type:'image/png'}));input.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));});await page.getByRole('button',{name:'Annotate acceptance.png',exact:true}).waitFor();}
  await page.getByRole('button',{name:'Send message',exact:true}).click();await until(()=>attempts.length>0,'Send did not reach disposable transport');
  if(scenario==='post-500'){
   await until(async()=>(await composer.inputValue()).includes(text),'Rejected send did not restore local draft');await delay(1700);assert.equal(attempts.length,1,'HTTP POST500 must not replay');
   if(image)assert.ok(await page.getByRole('button',{name:'Annotate acceptance.png',exact:true}).isVisible());
  }else{
   await until(()=>accepted,'Send did not persist');await until(async()=>await composer.inputValue()==='','Accepted send did not clear composer');
   await composer.fill('Retained next draft.');
   if(scenario==='lost-response')await until(()=>attempts.length===2,'Lost transport response did not exercise existing explicit POST retry');
   if(scenario==='permanent-refresh')await page.getByText(/Message saved\. Conversation refresh failed:/).waitFor();
   if(scenario==='transient-refresh')await until(()=>failedReads===2&&readAttempts>=3,'Transient GET500 did not retry and recover');
   await delay(100);assert.equal(await composer.inputValue(),'Retained next draft.');
   assert.equal(attempts.length,scenario==='lost-response'?2:1);
   assert.equal(new Set(attempts.map(x=>x.requestId)).size,1,'Transport retries must retain exact request identity');
   if(image)assert.equal(await page.getByRole('button',{name:'Annotate acceptance.png',exact:true}).count(),0,'Accepted attachment cannot reappear in draft');
  }
  const view=await read('/api/agents/'+agent.id),requestId=attempts[0].requestId,stored=view.timeline.filter(x=>x.kind==='you'&&x.requestId===requestId);
  assert.equal(stored.length,scenario==='post-500'?0:1,'Accepted request must store exactly once');
  if(stored.length){assert.ok(stored[0].text.startsWith(text));assert.equal(stored[0].text.includes('Attached:'),image);await until(()=>turns.filter(x=>x.threadId===view.agent.sessionId&&!x.outputSchema).length===1,'Accepted request must reach one local model turn');}
  assert.ok(attempts.every(x=>x.fileCount===(image?1:0)),'Every retry retains the selected image count');
  if(stored.length){const captured=turns.filter(x=>x.threadId===view.agent.sessionId&&!x.outputSchema);const media=captured[0].input.filter(x=>x.type==='localImage');assert.equal(media.length,image?1:0,'Accepted request provides exactly the selected image to one model turn');if(image){const png=await readFile(media[0].path);assert.ok(png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])));}}
  assert.deepEqual(errors,[]);
  if(image&&scenario==='permanent-refresh')await page.screenshot({path:join(evidence,'accepted-image-refresh-failure.png'),fullPage:true});
  results.push({image,scenario,postAttempts:attempts.length,requestId,storedEntries:stored.length,readAttempts,failedReads,modelTurns:turns.filter(x=>x.threadId===view.agent.sessionId&&!x.outputSchema).length});
  await writeFile(join(evidence,'results.json'),JSON.stringify(results,null,2));await page.close();page=null;
 }
 console.log(JSON.stringify({passed:true,cases:results.length}));
}catch(error){if(page&&!page.isClosed())await page.screenshot({path:join(evidence,'failure.png'),fullPage:true}).catch(()=>{});throw error;}
finally{await browser?.close();daemon.kill('SIGTERM');if(daemon.exitCode===null)await new Promise(done=>daemon.once('exit',done));for(const socket of rpc.clients)socket.terminate();proxy.closeAllConnections();await new Promise(done=>proxy.close(done));await new Promise(done=>rpc.close(done));await new Promise(done=>transport.close(done));await writeFile(join(evidence,'daemon.log'),daemonLog);await rm(root,{recursive:true,force:true});if(!process.env.SEND_EVIDENCE)await rm(evidence,{recursive:true,force:true});}
