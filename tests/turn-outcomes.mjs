import assert from 'node:assert/strict';
import {createServer,request as forward} from 'node:http';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {resolve,join} from 'node:path';
import {createRequire} from 'node:module';
const {WebSocketServer}=createRequire(import.meta.url)('next/dist/compiled/ws');
assert.ok(process.env.TEST_DAEMON);
if(process.env.TEST_URL){const response=await fetch(process.env.TEST_URL+'/api/version');assert.ok(response.ok,'Frontend validation prerequisite is unavailable');assert.equal(typeof(await response.json()).version,'string');}
await mkdir('.tmp',{recursive:true});const root=await mkdtemp(resolve('.tmp/turn-outcomes-'));
const listen=server=>new Promise(done=>server.listen(0,'127.0.0.1',()=>done(server.address().port)));
const pause=ms=>new Promise(done=>setTimeout(done,ms));
const until=async(check,label)=>{for(let n=0;n<300;n++){if(await check())return;await pause(30);}assert.fail(label);};
const transport=createServer(),rpc=new WebSocketServer({server:transport}),rpcPort=await listen(transport);
const sessions=new Map(),turns=[];let serial=0,rejectStart=false;
const send=(socket,method,params)=>{if(socket.readyState===1)socket.send(JSON.stringify({method,params}));};
rpc.on('connection',socket=>socket.on('message',raw=>{
 const {id,method,params={}}=JSON.parse(raw);if(id===undefined)return;let result={};
 if(method==='thread/start')result={thread:{id:`session-${++serial}`}};
 if(method==='thread/resume'){
  const saved=sessions.get(params.threadId);if(saved)saved.socket=socket;
  result={thread:{id:params.threadId,turns:saved?[saved.turn]:[]}};
 }
 if(method==='turn/start'){
  if(rejectStart){socket.send(JSON.stringify({id,error:{code:-32000,message:'Runtime start unavailable'}}));return;}
  const turn={id:`turn-${++serial}`,status:'inProgress',items:[]};result={turn};sessions.set(params.threadId,{turn,socket});turns.push({thread:params.threadId,id:turn.id});
  setTimeout(()=>send(socket,'turn/started',{threadId:params.threadId,turn}),5);
 }
 socket.send(JSON.stringify({id,result}));
}));
const finish=(thread,status,answer,notify=true)=>{
 const saved=sessions.get(thread);saved.turn.status=status;
 saved.turn.items=answer===null?[]:[{id:`answer-${saved.turn.id}`,type:'agentMessage',text:answer,phase:'final_answer'}];
 if(notify){for(const item of saved.turn.items)send(saved.socket,'item/completed',{threadId:thread,item});send(saved.socket,'turn/completed',{threadId:thread,turn:saved.turn});}
};
const reserve=createServer(),port=await listen(reserve);await new Promise(done=>reserve.close(done));
const base=`http://127.0.0.1:${port}`,config=join(root,'config.toml');
await writeFile(config,`owner="fixture"\nlisten="127.0.0.1:${port}"\nworkspace=${JSON.stringify(root)}\n[limits]\nmin_free_bytes=0\n[paths]\ndatabase=${JSON.stringify(join(root,'state.sqlite3'))}\nartifacts=${JSON.stringify(join(root,'artifacts'))}\nattachments=${JSON.stringify(join(root,'attachments'))}\n`);
const env={PATH:process.env.PATH,HOME:root,LANG:'C.UTF-8',RUST_LOG:'warn',CODEX_HOME:join(root,'codex'),OXROUTE_CONFIG:config,OXROUTE_CODEX_URL:`ws://127.0.0.1:${rpcPort}`,OXROUTE_CODEX_CLI:'/bin/false'};
const start=()=>spawn(process.env.TEST_DAEMON,[],{env,stdio:['ignore','ignore','inherit']});let daemon=start();
const stop=async()=>{if(daemon.exitCode===null){daemon.kill('SIGKILL');await new Promise(done=>daemon.once('exit',done));}};
const healthy=async()=>{
 await until(async()=>{try{return(await fetch(base+'/api/health')).ok;}catch{return false;}},'Daemon did not start');
 assert.equal((await(await fetch(base+'/api/state')).json()).artifactRoot,join(root,'artifacts'),'Runtime checks are isolated from installed services');
};
const api=async(path,body)=>{const r=await fetch(base+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.ok(r.ok,`${path}: ${r.status} ${await r.clone().text()}`);return r.json();};
const view=id=>api(`/api/agents/${id}`);
const settled=(id,status)=>until(async()=>(await view(id)).agent.status===status,'Terminal status not retained');
const failures=async id=>(await view(id)).timeline.filter(entry=>entry.kind==='notice');
const begin=async()=>{
 const agent=await api('/api/agents',{});await api('/api/say',{agent:agent.id,text:'Inspect current evidence'});
 let thread;await until(async()=>{thread=(await view(agent.id)).agent.sessionId;return sessions.has(thread);},'Turn did not start');return {agent,thread};
};
try {
 await healthy();for(const name of ['automatic-titles','automatic-tags','recommendation-learning','next-action-suggestions'])await api(`/api/${name}`,{enabled:false});
 for(const answer of [null,'','The result is ready.']){
  const {agent,thread}=await begin();finish(thread,'completed',answer);await settled(agent.id,'complete');assert.equal((await failures(agent.id)).length,0);
  const said=(await view(agent.id)).timeline.filter(entry=>entry.kind==='said');assert.equal(said.length,answer?1:0);
 }
 const failed=await begin();finish(failed.thread,'failed',null);await settled(failed.agent.id,'stalled');
 await until(async()=>(await failures(failed.agent.id)).length===1,'Failure notice was not retained');
 assert.equal((await failures(failed.agent.id)).length,1);finish(failed.thread,'failed',null);await pause(80);assert.equal((await failures(failed.agent.id)).length,1);
 rejectStart=true;const rejected=await api('/api/agents',{});await api('/api/say',{agent:rejected.id,text:'Inspect current evidence'});await settled(rejected.id,'stalled');await until(async()=>(await failures(rejected.id)).length===1,'Rejected start notice was not retained');rejectStart=false;
 const recovered=await begin();await stop();finish(recovered.thread,'completed','',false);daemon=start();await healthy();await settled(recovered.agent.id,'complete');assert.equal((await failures(recovered.agent.id)).length,0);
 const focus=await api('/api/focus/agent',{});await until(async()=>sessions.has((await view(focus.id)).agent.sessionId),'Focus did not start');
 const worker=await api('/api/agents',{}),request={agentId:focus.id,targetId:worker.id,text:'Inspect retained evidence',requestId:crypto.randomUUID(),urgent:false};
 await api('/api/focus/messages',request);let thread;await until(async()=>{thread=(await view(worker.id)).agent.sessionId;return sessions.has(thread);},'Coordination turn did not start');
 await stop();finish(thread,'failed',null,false);daemon=start();await healthy();await settled(worker.id,'stalled');await until(async()=>(await failures(worker.id)).length===1,'Recovered failure notice was not retained');
 const count=turns.filter(turn=>turn.thread===thread).length;await api('/api/focus/messages',request);await pause(100);assert.equal(turns.filter(turn=>turn.thread===thread).length,count,'Accepted coordination input cannot replay after a failed terminal frame and restart');
 if(process.env.TEST_URL){
  const proxy=createServer((req,res)=>{const upstream=forward(new URL(req.url,req.url.startsWith('/api/')&&!req.url.startsWith('/api/version')?base:process.env.TEST_URL),{method:req.method,headers:req.headers},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});req.pipe(upstream);res.on('close',()=>upstream.destroy());});
  const proxyPort=await listen(proxy),{chromium}=await import('playwright'),browser=await chromium.launch();
  try{
   const page=await browser.newPage();await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};});
   await page.goto(`http://127.0.0.1:${proxyPort}/?agent=${failed.agent.id}`);const pane=page.locator(`[data-agent-pane="${failed.agent.id}"]`),composer=pane.locator('[data-composer]');await composer.fill('Retained input');
   const cdp=await page.context().newCDPSession(page),failure=(await failures(failed.agent.id))[0].text;
   for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
    const viewport={width:Math.round(width/zoom),height:Math.round(800/zoom)};await page.setViewportSize(viewport);await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:zoom,mobile:false});
    await page.getByText(failure,{exact:true}).waitFor();assert.equal(await page.getByText(failure,{exact:true}).count(),1);assert.equal(await composer.inputValue(),'Retained input');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Failure details retain a contained layout');
    if(process.env.FAILURE_SCREENSHOTS){await mkdir(process.env.FAILURE_SCREENSHOTS,{recursive:true});await page.screenshot({path:join(process.env.FAILURE_SCREENSHOTS,`failure-${width}-${zoom}.png`)});}
   }
  }finally{await browser.close();proxy.closeAllConnections();await new Promise(done=>proxy.close(done));}
 }
 console.log('Actual daemon and JSON-RPC runtime retain successful empty/nonempty completions, direct failures, rejected starts, terminal-frame deduplication, coordination provenance and restart receipts without external sources.');
}catch(error){
 if(process.env.OUTCOME_EVIDENCE){
  const state=await api('/api/state').catch(()=>null);
  await writeFile(process.env.OUTCOME_EVIDENCE,JSON.stringify({error:String(error),state,turns,sessions:[...sessions].map(([thread,{turn}])=>({thread,turn}))}),{flag:'wx'}).catch(()=>{});
 }
 throw error;
}finally{
 await stop();for(const client of rpc.clients)client.terminate();await new Promise(done=>rpc.close(done));await new Promise(done=>transport.close(done));await rm(root,{recursive:true,force:true});
}
