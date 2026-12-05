// Disposable real daemon with a local deterministic app-server transport.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {resolve,join} from 'node:path';
import {createRequire} from 'node:module';
const {WebSocketServer}=createRequire(import.meta.url)('next/dist/compiled/ws');
assert.ok(process.env.TEST_DAEMON);
await mkdir(resolve('.tmp'),{recursive:true});const root=await mkdtemp(resolve('.tmp/terminal-events-'));
const pause=ms=>new Promise(done=>setTimeout(done,ms));
const listen=server=>new Promise(done=>server.listen(0,'127.0.0.1',()=>done(server.address().port)));
const until=async(check,label,timeout=12000)=>{for(let n=0;n<timeout/50;n++){if(await check())return;await pause(50);}assert.fail(label);};
const transport=createServer(),rpc=new WebSocketServer({server:transport}),rpcPort=await listen(transport);
const sessions=new Map(),turns=[];let serial=0,interrupts=0;
const send=(socket,method,params)=>{if(socket.readyState===1)socket.send(JSON.stringify({method,params}));};
const finish=(threadId,text,status='completed',notify=true)=>{
 const saved=sessions.get(threadId);saved.turn.status=status;
 saved.turn.items=status==='completed'?[{id:`answer-${saved.turn.id}`,type:'agentMessage',text,phase:'final_answer'}]:[];
 if(notify){for(const item of saved.turn.items)send(saved.socket,'item/completed',{threadId,item});send(saved.socket,'turn/completed',{threadId,turn:saved.turn});}
};
rpc.on('connection',socket=>socket.on('message',async raw=>{
 const {id,method,params={}}=JSON.parse(raw);if(id===undefined)return;let result={};
 if(method==='thread/start'||method==='thread/fork')result={thread:{id:`session-${++serial}`,turns:[]}};
 if(method==='thread/resume'||method==='thread/read'){
  const saved=sessions.get(params.threadId);if(saved)saved.socket=socket;
  result={thread:{id:params.threadId,turns:saved?[saved.turn]:[]}};
 }
 if(method==='turn/interrupt'){interrupts++;finish(params.threadId,'Interrupted','interrupted');}
 if(method==='turn/start'){
  const turn={id:`turn-${++serial}`,status:'inProgress',items:[]};result={turn};
  sessions.set(params.threadId,{turn,socket});turns.push({...params,turn});
  setTimeout(()=>{if(turn.status==='inProgress')send(socket,'turn/started',{threadId:params.threadId,turn});},5);
 }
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
try {
 await healthy();for(const name of ['automatic-titles','automatic-tags','recommendation-learning','next-action-suggestions'])await api(`/api/${name}`,{enabled:false});
 const owner=await api('/api/agents',{});const thread=await working(owner);
 const {terminal}=await api('/api/terminals',{agentId:owner.id});
 const path='/api/terminals/'+terminal.id;
 const {controller}=await api(path+'/claim',{});
 const input=(data,human=false)=>api(path+'/input',human?{controller,data}:{agentId:owner.id,data});
 await pause(3000);
 const before=turns.length;
 await input("printf 'authentication prompt\\n'; read -s reply; printf '\\noperation finished\\n'\r");
 await pause(2500);assert.equal(turns.length,before,'Active owner must not be interrupted by its own output');
 await input('private-authentication-value\r',true);
 await pause(3000);assert.equal(turns.length,before,'Human intervention waits until active turn ends');
 await stop();daemon=start();await healthy();await until(()=>sessions.get(thread).socket.readyState===1,'Active owner did not reconnect');
 assert.equal(turns.length,before,'Pending terminal observation must not replace resumed active work');
 finish(thread,'Waiting task inspected');await until(()=>turns.length===before+1,'Terminal did not wake idle owner');
 const wake=turns.at(-1);const text=JSON.stringify(wake.input);
 assert.match(text,/Terminal activity/);assert.ok(!text.includes('private-authentication-value'),'Wake must not contain sensitive stdin');
 const wakeAt=Date.now();await input("printf 'follow-up activity\\n'\r",true);
 finish(wake.threadId,'Current terminal state inspected');await settled(owner.id);
 await pause(3500);assert.equal(turns.length,before+1,'Polling must not wake itself');
 await stop();daemon=start();await healthy();await pause(3500);
 assert.equal(turns.length,before+1,'Restart must not replay acknowledged output');
 // A stopped owner receives no background wake, including after reattachment.
 await api(path+'/input',{controller,data:'',automated:true});
 await until(()=>turns.length===before+2,'Newer pending activity was lost',45000);
 const cooldownMs=Date.now()-wakeAt;assert.ok(cooldownMs>=30000,'Human intervention during a notice must preserve its cooldown across restart');
 finish(turns.at(-1).threadId,'Follow-up terminal state inspected');await settled(owner.id);
 await pause(30000);assert.equal(turns.length,before+2,'Cooldown must not replay acknowledged activity');
 await working(owner);assert.equal((await api('/api/interrupt',{agent:owner.id})).stopped,true);await settled(owner.id);
 assert.equal((await view(owner.id)).agent.stallReason,'stopped');const stoppedCount=turns.length;
 await input("printf 'later-output\\n'\r",true);await pause(3500);
 assert.equal(turns.length,stoppedCount,'Stopped owner must stay stopped');
 await stop();daemon=start();await healthy();await pause(3500);assert.equal(turns.length,stoppedCount,'Restart must preserve stopped state');
 const second=await api('/api/agents',{});const secondThread=await working(second);finish(secondThread,'Ready to observe');await settled(second.id);
 const created=await api('/api/terminals',{agentId:second.id});await pause(3000);
 const outputBefore=turns.length;
 await api('/api/terminals/'+created.terminal.id+'/input',{agentId:second.id,data:"for i in 1 2 3 4 5 6; do printf '.'; sleep 1; done; printf 'completed\\n'\r"});
 await until(()=>turns.length===outputBefore+1,'Quiet output did not wake idle owner');
 finish(turns.at(-1).threadId,'Output observed');await settled(second.id);await pause(4000);assert.equal(turns.length,outputBefore+1,'Output burst must be coalesced');
 const resumed=await api('/api/agents',{});await working(resumed);
 const resTerminal=(await api('/api/terminals',{agentId:resumed.id})).terminal;
 const resPath='/api/terminals/'+resTerminal.id,resController=(await api(resPath+'/claim',{})).controller;
 await pause(3000);await api(resPath+'/input',{controller:resController,data:'\r'});
 assert.equal((await api('/api/interrupt',{agent:resumed.id})).stopped,true);await settled(resumed.id);
 const resumedThread=await working(resumed);await api(resPath+'/input',{controller:resController,data:"printf 'new activity\\n'\r"});
 const resumedBefore=turns.length;finish(resumedThread,'Explicitly resumed work finished');await settled(resumed.id);
 await until(()=>turns.length===resumedBefore+1,'Old stop epoch discarded fresh activity after explicit resumption');
 finish(turns.at(-1).threadId,'Fresh activity inspected');await settled(resumed.id);
 console.log(JSON.stringify({passed:true,root,activeOwnerPreserved:true,humanInputCoalesced:true,sensitiveInputExcluded:true,outputAndCompletionObserved:true,restartDedup:true,stoppedOwnerPreserved:true,cooldownMs,resumedActivityPreserved:true,interrupts}));
} finally {await stop();for(const socket of rpc.clients)socket.terminate();await new Promise(done=>rpc.close(done));await new Promise(done=>transport.close(done));}
