// Disposable real daemon with a local deterministic app-server transport.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {resolve,join} from 'node:path';
import {createRequire} from 'node:module';
const {WebSocketServer}=createRequire(import.meta.url)('next/dist/compiled/ws');
assert.ok(process.env.TEST_DAEMON);
await mkdir(resolve('.tmp'),{recursive:true});const root=await mkdtemp(resolve('.tmp/fork-merge-'));
const pause=ms=>new Promise(done=>setTimeout(done,ms));
const listen=server=>new Promise(done=>server.listen(0,'127.0.0.1',()=>done(server.address().port)));
const until=async(check,label)=>{for(let n=0;n<240;n++){if(await check())return;await pause(50);}assert.fail(label);};
const transport=createServer(),rpc=new WebSocketServer({server:transport}),rpcPort=await listen(transport);
const sessions=new Map(),turns=[],injected=[];let serial=0,interrupts=0,resumeGate=null,forkGate=null;
const gate=thread=>{let arrived,release;return {thread,arrived:new Promise(done=>arrived=done),wait:new Promise(done=>release=done),signal:()=>arrived(),release:()=>release()};};
const send=(socket,method,params)=>{if(socket.readyState===1)socket.send(JSON.stringify({method,params}));};
const finish=(threadId,text,status='completed',notify=true)=>{
 const saved=sessions.get(threadId);saved.turn.status=status;
 saved.turn.items=[{id:`answer-${saved.turn.id}`,type:'agentMessage',text,phase:'final_answer'}];
 if(notify){for(const item of saved.turn.items)send(saved.socket,'item/completed',{threadId,item});send(saved.socket,'turn/completed',{threadId,turn:saved.turn});}
};
rpc.on('connection',socket=>socket.on('message',async raw=>{
 const {id,method,params={}}=JSON.parse(raw);if(id===undefined)return;let result={};
 if(method==='thread/start'||method==='thread/fork')result={thread:{id:`session-${++serial}`,turns:[]}};
 if(method==='thread/resume'||method==='thread/read'){
  const saved=sessions.get(params.threadId);if(saved)saved.socket=socket;
  result={thread:{id:params.threadId,turns:saved?[saved.turn]:[]}};
 }
 if(method==='thread/inject_items')injected.push(params);
 if(method==='turn/interrupt'){interrupts++;finish(params.threadId,'Interrupted','interrupted');}
 if(method==='turn/start'){
  const turn={id:`turn-${++serial}`,status:'inProgress',items:[]};result={turn};
  sessions.set(params.threadId,{turn,socket});turns.push({...params,turn});
  setTimeout(()=>send(socket,'turn/started',{threadId:params.threadId,turn}),5);
 }
 const blocked=(method==='thread/resume'&&resumeGate?.thread===params.threadId)?resumeGate:(method==='thread/fork'&&forkGate?.thread===params.threadId)?forkGate:null;
 if(blocked){blocked.signal();await blocked.wait;}
 if(socket.readyState===1)socket.send(JSON.stringify({id,result}));
}));
const reserve=createServer(),port=await listen(reserve);await new Promise(done=>reserve.close(done));
const base=`http://127.0.0.1:${port}`,config=join(root,'config.toml');
await writeFile(config,`owner="fixture"\nlisten="127.0.0.1:${port}"\nworkspace=${JSON.stringify(root)}\n[limits]\nmin_free_bytes=0\n[paths]\ndatabase=${JSON.stringify(join(root,'state.sqlite3'))}\nartifacts=${JSON.stringify(join(root,'artifacts'))}\nattachments=${JSON.stringify(join(root,'attachments'))}\n`);
const env={PATH:process.env.PATH,HOME:root,LANG:'C.UTF-8',OXROUTE_LOG:'warn',CODEX_HOME:join(root,'codex'),OXROUTE_CONFIG:config,OXROUTE_CODEX_URL:`ws://127.0.0.1:${rpcPort}`,OXROUTE_CODEX_CLI:'/bin/false'};
const start=()=>spawn(process.env.TEST_DAEMON,[],{stdio:['ignore','ignore','inherit'],env});let daemon=start();
const stop=async()=>{daemon.kill('SIGKILL');if(daemon.exitCode===null)await new Promise(done=>daemon.once('exit',done));};
const api=async(path,body)=>{
 const response=await fetch(base+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 assert.ok(response.ok,`${path}: ${response.status} ${await response.clone().text()}`);return response.json();
};
const healthy=()=>until(async()=>{try{return(await fetch(base+'/api/health')).ok;}catch{return false;}},'Daemon did not start');
const view=id=>api('/api/agents/'+id),state=()=>api('/api/state');
const working=async agent=>{
 await api('/api/say',{agent:agent.id,text:'Investigate the current branch',queued:true});
 await until(async()=>(await view(agent.id)).agent.status==='working','Turn did not start');
 return (await view(agent.id)).agent.sessionId;
};
const settled=id=>until(async()=>(await view(id)).agent.status!=='working','Turn did not settle');
const merged=id=>until(async()=>(await view(id)).forkMerge?.state==='done','Merge did not finish');
try {
 await healthy();for(const name of ['automatic-titles','automatic-tags','recommendation-learning','next-action-suggestions'])await api(`/api/${name}`,{enabled:false});
 const parent=await api('/api/agents',{});let parentThread=await working(parent);finish(parentThread,'Initial parent result');await settled(parent.id);
 const child=(await api('/api/fork-in-chat',{agent:parent.id})).agent;
 const childThread=await working(child);parentThread=await working(parent);
 const request=()=>fetch(base+'/api/merge',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({agent:child.id})});
 const response=await request();
 if(process.env.EXPECT_ACTIVE_REJECTION){assert.equal(response.ok,false);assert.match(await response.text(),/stop the fork's active turn/);console.log('Baseline reproduced: active child merge rejected');}
 else {
  assert.ok(response.ok,await response.clone().text());assert.equal((await response.json()).queued,true);
  await Promise.all(Array.from({length:8},async()=>assert.equal((await (await request()).json()).queued,true)));
  assert.equal((await view(child.id)).timeline.filter(e=>e.text==='Fork merge queued').length,1);
  assert.equal((await state()).paneLinks[child.id],parent.id,'Queued child stays in place');
  assert.equal(interrupts,0);assert.equal(injected.length,0);
  // User work accepted after the merge click must complete before retirement.
  await api('/api/say',{agent:child.id,text:'Check another relevant case',queued:true});
  const before=turns.length;finish(childThread,'Final first child result');
  await until(()=>turns.length>before,'Queued child user work was lost');
  assert.equal((await view(child.id)).forkMerge.state,'queued');
  finish(childThread,'Final queued child result');await settled(child.id);
  assert.equal((await view(child.id)).forkMerge.state,'queued','Parent remains active');
  // Durable intent survives daemon loss with a live parent and a settled child.
  await stop();daemon=start();await healthy();
  await until(()=>sessions.get(parentThread).socket.readyState===1,'Parent did not reconnect');
  finish(parentThread,'Final parent result');await merged(child.id);
  let current=await state();assert.ok(current.archived.some(a=>a.id===child.id));assert.ok(!current.paneLinks[child.id]);
  let parentView=await view(parent.id);assert.equal(parentView.timeline.filter(e=>e.kind==='merged'&&e.detail===child.id).length,1);
  assert.ok((await view(child.id)).timeline.some(e=>e.text==='Final queued child result'));
  const inherited=(await api('/api/fork-in-chat',{agent:parent.id})).agent;
  const inheritedThread=await working(inherited);
  assert.ok(JSON.stringify(turns.at(-1).input).includes('Final queued child result'),'Immediate refork must retain the pending import');
  finish(inheritedThread,'Inherited context retained');await settled(inherited.id);
  const turn=await working(parent);
  const context=JSON.stringify(turns.at(-1).input);assert.ok(context.includes("Final first child result"),"First child result missing from accepted parent input");assert.ok(context.includes("Final queued child result"),"Queued child result missing from accepted parent input");
  finish(turn,'Parent continued with imported work');await settled(parent.id);
  await stop();daemon=start();await healthy();await request();await pause(650);
  assert.equal((await view(parent.id)).timeline.filter(e=>e.kind==='merged'&&e.detail===child.id).length,1,'Restart/reclick duplicated import');
  assert.equal(interrupts,0);
  await api('/api/archive',{agent:child.id,archived:false});
  const restoredThread=await working(child);finish(restoredThread,'Post-restoration result');await settled(child.id);
  await api('/api/merge',{agent:child.id});await merged(child.id);
  assert.equal((await view(parent.id)).timeline.filter(e=>e.kind==='merged'&&e.detail===child.id).length,2,'Restored fork must permit a new merge');
  const continued=await working(parent),newContext=JSON.stringify(turns.at(-1).input);
  assert.ok(newContext.includes('Post-restoration result'));assert.ok(!newContext.includes('Final first child result'),'A new merge must not import its previous snapshot again');
  finish(continued,'Restored work integrated');await settled(parent.id);
  // A failed child turn still settles and contributes its retained output.
  const failed=(await api('/api/fork-in-chat',{agent:parent.id})).agent,failedThread=await working(failed);
  await api('/api/merge',{agent:failed.id});finish(failedThread,'Partial child evidence','failed');await merged(failed.id);
  // Structural changes after acceptance fail visibly without archiving the source.
  const branch=(await api('/api/fork-in-chat',{agent:parent.id})).agent,branchThread=await working(branch);
  await api('/api/merge',{agent:branch.id});forkGate=gate(branchThread);
  const pendingFork=api('/api/fork-in-chat',{agent:branch.id});await forkGate.arrived;
  finish(branchThread,'Result with open descendant');await settled(branch.id);await pause(650);
  assert.equal((await view(branch.id)).forkMerge.state,'queued','An admitted fork preparation must settle before retirement');
  forkGate.release();forkGate=null;const nested=(await pendingFork).agent;await until(async()=>(await view(branch.id)).forkMerge.state==='failed','Structural failure not recorded');
  assert.ok((await state()).agents.some(a=>a.id===branch.id));assert.ok((await state()).agents.some(a=>a.id===nested.id));
  assert.match((await view(branch.id)).forkMerge.error,/child panes/);
  assert.equal(interrupts,0);
  // An accepted reply interrupted before a runtime turn is established is
  // retained visibly. No guessed replay or silent retirement is permitted.
  const uncertain=(await api('/api/fork-in-chat',{agent:parent.id})).agent;
  resumeGate=gate(uncertain.sessionId);await api('/api/say',{agent:uncertain.id,text:'Retain the accepted request',queued:true});await resumeGate.arrived;
  await api('/api/merge',{agent:uncertain.id});await pause(650);
  assert.equal((await view(uncertain.id)).forkMerge.state,'queued');
  await stop();resumeGate.release();resumeGate=null;daemon=start();await healthy();
  await until(async()=>(await view(uncertain.id)).forkMerge.state==='failed','Interrupted admission must have a visible result');
  assert.ok((await state()).agents.some(agent=>agent.id===uncertain.id));
  assert.ok((await view(uncertain.id)).timeline.some(entry=>entry.text==='Retain the accepted request'));
  const blocked=await fetch(base+'/api/merge',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({agent:uncertain.id})});assert.equal(blocked.ok,false);assert.match(await blocked.text(),/Resume that conversation/);
  const resumed=await working(uncertain);finish(resumed,'Accepted work resumed');await settled(uncertain.id);await api('/api/merge',{agent:uncertain.id});await merged(uncertain.id);
  console.log(JSON.stringify({passed:true,root,activeChildParent:true,repeatClicks:8,queuedUserWork:true,restarts:3,immediateRefork:true,restoredRemerge:true,interruptedAdmissionRetained:true,inflightFork:true,finalOutputImported:true,failedTurn:true,structuralFailure:true,interrupts}));
 }
} finally {await stop();for(const client of rpc.clients)client.terminate();await new Promise(done=>rpc.close(done));await new Promise(done=>transport.close(done));}
