// Real disposable daemon and SQLite recovery, using a credential-free local harness.
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {resolve,join} from 'node:path';
import {createRequire} from 'node:module';
const {WebSocketServer}=createRequire(import.meta.url)('next/dist/compiled/ws');
assert.ok(process.env.TEST_DAEMON);
await mkdir(resolve('.tmp'),{recursive:true});const root=await mkdtemp(resolve('.tmp/focus-events-'));
const listen=server=>new Promise(done=>server.listen(0,'127.0.0.1',()=>done(server.address().port)));
const pause=ms=>new Promise(done=>setTimeout(done,ms));
const until=async(check,label)=>{for(let n=0;n<200;n++){if(await check())return;await pause(50);}assert.fail(label);};
const transport=createServer(),rpc=new WebSocketServer({server:transport}),rpcPort=await listen(transport);
const opened=[];
let serial=0,focusThread='',rejectFocus=false,rejected=0,interrupts=0;
const turns=[],sessions=new Map();
const send=(socket,method,params)=>{if(socket.readyState===1)socket.send(JSON.stringify({method,params}));};
const finish=(threadId,status='completed',notify=true,text='Local investigation result.')=>{
 const current=sessions.get(threadId);current.turn.status=status;
 current.turn.items=[{id:`answer-${current.turn.id}`,type:'agentMessage',text,phase:'final_answer'}];
 if(notify){for(const item of current.turn.items)send(current.socket,'item/completed',{threadId,item});send(current.socket,'turn/completed',{threadId,turn:current.turn});}
};
rpc.on('connection',socket=>socket.on('message',raw=>{
 const {id,method,params={}}=JSON.parse(raw);if(id===undefined)return;
 let result={};
 if(method==='thread/start'){result={thread:{id:`session-${++serial}`}};opened.push({thread:result.thread.id,...params});}
 if(method==='thread/resume'){
  const saved=sessions.get(params.threadId);if(saved)saved.socket=socket;
  result={thread:{id:params.threadId,turns:saved?[saved.turn]:[]}};
 }
 if(method==='turn/interrupt'){interrupts++;finish(params.threadId,'interrupted');}
 if(method==='turn/start'){
  if(params.threadId===focusThread&&rejectFocus){rejected++;socket.send(JSON.stringify({id,error:{code:-32000,message:'Temporary transport rejection'}}));return;}
  const turn={id:`turn-${++serial}`,status:'inProgress',items:[]};result={turn};
  sessions.set(params.threadId,{turn,socket});turns.push({...params,turn});
  setTimeout(()=>send(socket,'turn/started',{threadId:params.threadId,turn}),5);
 }
 socket.send(JSON.stringify({id,result}));
}));
const reserve=createServer(),port=await listen(reserve);await new Promise(done=>reserve.close(done));
const base=`http://127.0.0.1:${port}`,config=join(root,'config.toml');
await writeFile(config,`owner="fixture"\nlisten="127.0.0.1:${port}"\nworkspace=${JSON.stringify(root)}\n[limits]\nmin_free_bytes=0\n[paths]\ndatabase=${JSON.stringify(join(root,'state.sqlite3'))}\nartifacts=${JSON.stringify(join(root,'artifacts'))}\nattachments=${JSON.stringify(join(root,'attachments'))}\n`);
const env={PATH:process.env.PATH,HOME:root,LANG:'C.UTF-8',RUST_LOG:'warn',CODEX_HOME:join(root,'codex'),OXROUTE_CONFIG:config,OXROUTE_CODEX_URL:`ws://127.0.0.1:${rpcPort}`,OXROUTE_CODEX_CLI:'/bin/false'};
let runtimeBinary=process.env.TEST_PRIOR_DAEMON??process.env.TEST_DAEMON;
const start=()=>spawn(runtimeBinary,[],{stdio:['ignore','ignore','inherit'],env});let daemon=start();
const stop=async()=>{daemon.kill('SIGKILL');if(daemon.exitCode===null)await new Promise(done=>daemon.once('exit',done));};
const api=async(path,body,method='POST')=>{const r=await fetch(base+path,body===undefined?{}:{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.ok(r.ok,`${path}: ${r.status} ${await r.clone().text()}`);return r.json();};
const healthy=()=>until(async()=>{try{return(await fetch(base+'/api/health')).ok;}catch{return false;}},'Daemon did not start');
const focusTurns=()=>turns.filter(turn=>turn.threadId===focusThread);
const worker=async()=>{
 const agent=await api('/api/agents',{});
 await api('/api/say',{agent:agent.id,text:'Inspect authorized local evidence'});
 await until(async()=>{const current=(await api(`/api/agents/${agent.id}`)).agent;return current.sessionId&&sessions.get(current.sessionId)?.turn.status==='inProgress';},'Worker session did not start');
 return {agent,thread:(await api(`/api/agents/${agent.id}`)).agent.sessionId};
};
try {
 await healthy();for(const name of ['automatic-titles','automatic-tags','recommendation-learning','next-action-suggestions'])await api(`/api/${name}`,{enabled:false});
 const first=await worker();await writeFile(join(root,'inspection-result.txt'),'Representative inspection evidence.\n');finish(first.thread,'completed',true,'The inspection result and its supporting evidence are available.');await until(async()=>(await api(`/api/agents/${first.agent.id}`)).agent.status==='complete','Initial result did not settle');
 const focus=await api('/api/focus/agent',{});await until(()=>turns.length===2,'Focus did not open');focusThread=turns.at(-1).threadId;
 const second=await worker();await writeFile(join(root,'prepared-result.txt'),'Representative prepared artifact.\n');finish(second.thread,'completed',true,'The requested artifact is prepared with inspected evidence; review remains outstanding.');await until(async()=>(await api(`/api/agents/${second.agent.id}`)).agent.status==='complete','Second result did not settle');
 const detail=id=>api(`/api/agents/${id}`);
 const evidence=async id=>{await until(async()=>{const rows=(await detail(id)).timeline,request=rows.filter(e=>e.kind==='you').at(-1);return request&&rows.some(e=>e.kind==='said'&&e.id>request.id);},'Worker result evidence did not persist');const data=await detail(id);return {request:data.timeline.filter(e=>e.kind==='you').at(-1).id,result:data.timeline.filter(e=>e.kind==='said').at(-1).id};};
 const firstEvidence=await evidence(first.agent.id),secondEvidence=await evidence(second.agent.id);
 const connection=opened.find(value=>value.thread===focusThread).config['mcp_servers.oxroute_internal'];
 const call=async(args,name='publish_focus_update')=>{
  const response=await fetch(connection.url,{method:'POST',headers:{'content-type':'application/json',authorization:connection.http_headers.Authorization},body:JSON.stringify({jsonrpc:'2.0',id:++serial,method:'tools/call',params:{name,arguments:args}})});
  assert.ok(response.ok);return(await response.json()).result;
 };
 const update=(kind,owner,ref,outcomeId)=>({requestId:crypto.randomUUID(),kind,outcomeId,sourceAgentId:owner.id,sourceRequestEntryId:ref.request,sourceContextEntryId:ref.request,revisionEntryId:ref.request,focusCycle:0,text:kind==='decision'?'Choose a validation environment.':'Source inspection is complete; preparation continues.'});
 const informational=update('progress',first.agent,firstEvidence,'progress-0'),firstProgress=(await call(informational)).structuredContent;assert.ok(firstProgress);
 assert.deepEqual((await call({...informational,requestId:crypto.randomUUID()})).structuredContent,firstProgress,'Unchanged progress is not repeated with fresh request IDs');
 assert.equal((await call({...update('progress',first.agent,firstEvidence,'progress-1'),text:'Validation evidence is being collected.'})).isError,false);
 for(let i=0;i<2;i++)assert.equal((await call({...update('decision',first.agent,firstEvidence,`decision-${i}`),text:i===0?'Choose a validation environment.':'Choose a release window.'})).isError,false);
 const task=await api('/api/tasks',{text:'Validate generated result'});
 await api(`/api/tasks/${task.id}`,{...task,agentId:second.agent.id,status:'done',note:'Prepared result, approval remains outstanding'},'PUT');
 const completed={...update('completion',second.agent,secondEvidence,'requested-result'),text:'The requested artifact is prepared. Review is still outstanding.',qualification:'prepared',evidenceEntryIds:[secondEvidence.result],taskId:task.id};
 const delivered=await call(completed);assert.equal(delivered.isError,false);const receipt=delivered.structuredContent;
 const visible=async()=>(await detail(focus.id)).timeline.filter(entry=>entry.id===receipt.entryId);
 assert.equal((await visible()).length,1);assert.ok((await visible())[0].text.startsWith('Prepared:'));
 assert.deepEqual((await visible())[0].sourceResults,{[second.agent.id]:secondEvidence.result},'Publication cards cite their original narrative result');
 assert.equal((await api('/api/tasks')).find(t=>t.id===task.id).status,'done','Completion does not approve tracked work');
 const duplicate={...completed,requestId:crypto.randomUUID()};assert.deepEqual((await call(duplicate)).structuredContent,receipt);
 finish(focusThread,'completed',true,'');await until(()=>focusTurns().length===2,'Queued event check did not run');
 const context=focusTurns().at(-1).input.map(i=>i.text??'').join('\n');
 assert.ok(context.includes('"unansweredDecisions":2')&&context.includes('"kind":"progress"')&&context.includes('"kind":"completion"'),'Only explicit decisions count; completed publication remains in context');
 assert.ok(context.includes('independently of unrelated unanswered')&&context.includes('This reminder limit does not suppress a new relevant completion notification')&&context.includes('user opt-outs')&&context.includes('not a delivered user-facing completion'),'Publication policy and wake/publication distinction reach the runtime');
 await api('/api/say',{agent:first.agent.id,text:'Investigate a separate independent outcome.'});await until(async()=>(await detail(first.agent.id)).agent.status==='working','Separate work did not start');
 const unrelated=(await detail(first.agent.id)).timeline.filter(e=>e.kind==='you').at(-1).id;
 const retained={...update('completion',first.agent,firstEvidence,'earlier-inspection'),sourceContextEntryId:unrelated,qualification:'prepared',evidenceEntryIds:[firstEvidence.result],text:'The earlier inspection result remains available; the separate request did not invalidate it.'};
 assert.equal((await call(retained)).isError,false,'Fresh inspection allows a still-valid result that predates an unrelated later message');
 await api('/api/interrupt',{agent:first.agent.id});
 const taskBody=(await api('/api/tasks')).find(t=>t.id===task.id);
 await api(`/api/tasks/${task.id}`,{...taskBody,status:'incomplete',note:'A newer revision requires preparation'},'PUT');
 assert.equal((await call({...completed,requestId:crypto.randomUUID()})).isError,true,'A reopened task rejects old result evidence');
 assert.deepEqual((await call(duplicate)).structuredContent,receipt,'An accepted duplicate request retains its receipt after reopening');
 await until(()=>turns.some(t=>t.threadId===second.thread&&t.turn.status==='inProgress'),'Reopened work did not start');
 await writeFile(join(root,'revised-result.txt'),'Representative revised artifact.\n');finish(second.thread,'completed',true,'The revised artifact and its supporting evidence are prepared; review remains outstanding.');await until(async()=>(await detail(second.agent.id)).agent.status==='complete','Reopened result did not settle');
 const refreshed=await evidence(second.agent.id),newCompletion={...completed,requestId:crypto.randomUUID(),evidenceEntryIds:[refreshed.result],text:'The revised artifact is prepared from the new requirements. Review remains outstanding.'};
 const freshReceipt=(await call(newCompletion)).structuredContent;assert.ok(freshReceipt&&freshReceipt.entryId!==receipt.entryId,'Fresh result evidence permits a new revision');
 assert.deepEqual((await visible())[0].sourceResults,{[second.agent.id]:secondEvidence.result},'Later publications never rewrite historical source grounding');
 assert.deepEqual((await detail(focus.id)).timeline.find(entry=>entry.id===freshReceipt.entryId).sourceResults,{[second.agent.id]:refreshed.result});
 assert.equal((await api('/api/tasks')).find(t=>t.id===task.id).status,'incomplete','Publishing never closes a reopened task');
 await api('/api/say',{agent:second.agent.id,text:'Use the corrected source requirements.'});await until(async()=>(await detail(second.agent.id)).agent.status==='working','New source correction did not start');
 assert.equal((await call({...newCompletion,requestId:crypto.randomUUID()})).isError,true,'A newer source request supersedes the old completion');
 const correction=(await detail(second.agent.id)).timeline.filter(e=>e.kind==='you').at(-1).id;
 assert.equal((await call({...newCompletion,requestId:crypto.randomUUID(),sourceContextEntryId:correction,revisionEntryId:correction})).isError,true,'Evidence must follow a relevant correction even after refreshing the inspection context');
 assert.deepEqual((await call(completed)).structuredContent,receipt);
 await api('/api/interrupt',{agent:second.agent.id});await api('/api/interrupt',{agent:focus.id});
 assert.deepEqual((await call(completed)).structuredContent,receipt);
 assert.equal((await call({...completed,requestId:crypto.randomUUID(),outcomeId:'another-outcome'})).isError,true,'Stopped Focus cannot publish new autonomous updates');
 if(process.env.TEST_URL){
  const {chromium}=await import('playwright'),browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1280,height:1000}});
  const proxy=createServer((incoming,response)=>{
   if(incoming.method!=='GET'){response.setHeader('content-type','application/json');response.end('[]');return;}
   const url=new URL(incoming.url,incoming.url.startsWith('/api/')&&!incoming.url.startsWith('/api/version')?base:process.env.TEST_URL);
   const upstream=request(url,{headers:incoming.headers},reply=>{response.writeHead(reply.statusCode,reply.headers);reply.pipe(response);});
   upstream.on('error',()=>{if(!response.headersSent)response.writeHead(502);response.end();});incoming.pipe(upstream);response.on('close',()=>upstream.destroy());
  });
  const preview=`http://127.0.0.1:${await listen(proxy)}`;
  try{
   await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};});
   await page.goto(`${preview}/?agent=${focus.id}`);
   await page.locator(`[data-entry="${freshReceipt.entryId}"]`).waitFor();
   assert.equal(await page.locator(`[data-entry="${receipt.entryId}"]`).count(),1);
   if(process.env.SCREENSHOT)await page.screenshot({path:process.env.SCREENSHOT});
  }finally{await browser.close();await new Promise(done=>proxy.close(done));}
 }
 await stop();runtimeBinary=process.env.TEST_DAEMON;daemon=start();await healthy();assert.deepEqual((await call(duplicate)).structuredContent,receipt,'Visible publication receipts survive restart');
 assert.equal((await visible()).length,1);
 const before=focusTurns().length;await api('/api/say',{agent:focus.id,text:'Answer this new direct request.'});await until(()=>focusTurns().length>before,'Direct replies must remain available after stop');
 // The same task now tracks an independent request; classify a result already shown.
 const finishedTask=(await api('/api/tasks')).find(t=>t.id===task.id);
 await api(`/api/tasks/${task.id}`,{...finishedTask,status:'done',note:'The earlier deliverable is prepared.'},'PUT');
 await api('/api/say',{agent:second.agent.id,text:'Audit an independent evidence category.'});
 await until(()=>sessions.get(second.thread)?.turn.status==='inProgress'&&JSON.stringify(turns.filter(t=>t.threadId===second.thread).at(-1)?.input).includes('Audit an independent evidence category.'),'Source audit turn did not start');
 const audit=(await detail(second.agent.id)).timeline.filter(e=>e.kind==='you').at(-1).id;
 await api(`/api/tasks/${task.id}`,{...finishedTask,status:'incomplete',note:'Track the independently requested audit.'},'PUT');
 const sourceRead=(await call({agentId:second.agent.id,limit:5},'read_conversation')).structuredContent;
 const reopen=sourceRead.taskReopens.find(t=>t.taskId===task.id).entryId;
 const toolResult={id:'recorded-inspection',type:'commandExecution',command:'node --version',aggregatedOutput:process.version,exitCode:0,status:'completed'};
 send(sessions.get(second.thread).socket,'item/completed',{threadId:second.thread,item:toolResult});
 await until(async()=>(await detail(second.agent.id)).timeline.some(e=>e.kind==='worked'&&e.detail===toolResult.command),'Recorded tool result was not retained');
 const toolEvidence=(await detail(second.agent.id)).timeline.find(e=>e.kind==='worked'&&e.detail===toolResult.command).id;
 const recorded=(await call({agentId:second.agent.id,limit:10},'read_conversation')).structuredContent.entries.find(e=>e.id===toolEvidence);assert.equal(recorded.output,process.version);

 finish(focusThread,'completed',true,'The independent deliverable was already shown.');
 await until(async()=>(await detail(focus.id)).timeline.some(e=>e.text==='The independent deliverable was already shown.'),'Visible result missing');
 const existing=(await detail(focus.id)).timeline.find(e=>e.text==='The independent deliverable was already shown.').id;
 await api('/api/say',{agent:focus.id,text:'Reconcile the previously delivered independent result.'});
 await until(()=>JSON.stringify(focusTurns().at(-1)?.input).includes('Reconcile the previously delivered independent result.')&&sessions.get(focusThread)?.turn.status==='inProgress','Focus reconciliation did not start');
 const cycle=(await detail(focus.id)).timeline.filter(e=>e.kind==='you').at(-1).id;
 const classification={...completed,requestId:crypto.randomUUID(),outcomeId:'independent-delivery',sourceContextEntryId:audit,focusCycle:cycle,text:'',existingEntryId:existing};
 const unscoped=await call(classification);assert.equal(unscoped.isError,true,'Unscoped reopening remains conservative');assert.ok(unscoped.structuredContent.error.includes('result entries'),JSON.stringify(unscoped));
 classification.taskReopenScope={entryId:reopen,revisionEntryId:audit,outcomeIds:['independent-audit']};
 classification.evidenceEntryIds=[...classification.evidenceEntryIds,toolEvidence];
 const count=(await detail(focus.id)).timeline.filter(e=>e.kind==='said').length;
 const classified=await call(classification);assert.equal(classified.isError,false,JSON.stringify(classified));assert.equal(classified.structuredContent.entryId,existing);
 assert.equal((await detail(focus.id)).timeline.filter(e=>e.kind==='said').length,count,'Classification cannot send the visible result again');
 const scopedSource=(await call({agentId:second.agent.id,limit:5},'read_conversation')).structuredContent;
 assert.deepEqual(scopedSource.taskReopens.find(t=>t.taskId===task.id).scope.outcomeIds,['independent-audit']);
 await stop();daemon=start();await healthy();assert.deepEqual((await call(classification)).structuredContent,classified.structuredContent,'Scoped classification receipt survives restart');
 assert.equal((await api('/api/tasks')).find(t=>t.id===task.id).status,'incomplete','Independent audit is neither closed nor approved');
 const crossPublications=[];
 for(let index=0;index<2;index++){
  const origin=await worker();finish(origin.thread,'completed',true,'Origin inspection retained.');await until(async()=>(await detail(origin.agent.id)).agent.status==='complete','Origin inspection did not settle');
  const request=(await evidence(origin.agent.id)).request;
  await api('/api/say',{agent:origin.agent.id,text:`Refine evidence category ${index}.`});
  await until(()=>sessions.get(origin.thread)?.turn.status==='inProgress','Origin revision did not start');
  const revision=(await detail(origin.agent.id)).timeline.filter(entry=>entry.kind==='you').at(-1).id;
  finish(origin.thread,'completed',true,'Origin revision retained.');await until(async()=>(await detail(origin.agent.id)).agent.status==='complete','Origin revision did not settle');
  const owner=await worker();finish(owner.thread,'completed',true,'Worker result independently validated.');await until(async()=>(await detail(owner.agent.id)).agent.status==='complete','Independent worker did not settle');
  const workerEvidence=await evidence(owner.agent.id),originEvidence=await evidence(origin.agent.id);
  const narrative=`Evidence category ${index} is already delivered.`;finish(focusThread,'completed',true,narrative);
  await until(async()=>(await detail(focus.id)).timeline.some(entry=>entry.kind==='said'&&entry.text===narrative),'Existing cross-origin delivery missing');
  const deliveredEntry=(await detail(focus.id)).timeline.find(entry=>entry.kind==='said'&&entry.text===narrative).id;
  const prompt=`Reconcile evidence category ${index}.`;await api('/api/say',{agent:focus.id,text:prompt});
  await until(()=>sessions.get(focusThread)?.turn.status==='inProgress'&&JSON.stringify(focusTurns().at(-1)?.input).includes(prompt),'Cross-origin reconciliation did not start');
  const currentCycle=(await detail(focus.id)).timeline.filter(entry=>entry.kind==='you').at(-1).id;
  const publication={...update('completion',owner.agent,workerEvidence,`cross-origin-${index}`),sourceRequestEntryId:request,revisionEntryId:revision,focusCycle:currentCycle,origin:{agentId:origin.agent.id,contextEntryId:revision},text:'',existingEntryId:deliveredEntry,qualification:'live',evidenceEntryIds:[workerEvidence.result]};
  const invalid=async changes=>assert.equal((await call({...publication,...changes,requestId:crypto.randomUUID()})).isError,true);
  await invalid({origin:{agentId:owner.agent.id,contextEntryId:workerEvidence.request}});
  await invalid({origin:{agentId:'absent-origin',contextEntryId:0}});
  await invalid({origin:{agentId:origin.agent.id,contextEntryId:0}});
  await invalid({sourceContextEntryId:0});await invalid({sourceRequestEntryId:0});
  await invalid({sourceRequestEntryId:revision,revisionEntryId:request});
  await invalid({evidenceEntryIds:[originEvidence.result]});
  const saidBefore=(await detail(focus.id)).timeline.filter(entry=>entry.kind==='said').length;
  const classifiedOrigin=await call(publication);assert.equal(classifiedOrigin.isError,false,JSON.stringify(classifiedOrigin));assert.equal(classifiedOrigin.structuredContent.entryId,deliveredEntry);
  assert.deepEqual((await detail(focus.id)).timeline.find(entry=>entry.id===deliveredEntry).sourceResults,{[owner.agent.id]:workerEvidence.result},'Visible source links remain bound to the actual worker evidence');
  assert.deepEqual((await call({...publication,requestId:crypto.randomUUID()})).structuredContent,classifiedOrigin.structuredContent);
  assert.equal((await detail(focus.id)).timeline.filter(entry=>entry.kind==='said').length,saidBefore,'Cross-origin classification does not replay delivery');
  await api('/api/say',{agent:origin.agent.id,text:`Inspect a separate category ${index}.`});
  const advanced=(await detail(origin.agent.id)).timeline.filter(entry=>entry.kind==='you').at(-1).id;
  await invalid({});
  const inspected={...publication,requestId:crypto.randomUUID(),origin:{agentId:origin.agent.id,contextEntryId:advanced}};
  assert.deepEqual((await call(inspected)).structuredContent,classifiedOrigin.structuredContent,'Fresh unrelated origin context preserves the existing outcome');
  await invalid({origin:inspected.origin,revisionEntryId:advanced});
  await api('/api/interrupt',{agent:origin.agent.id});
  crossPublications.push({publication,receipt:classifiedOrigin.structuredContent});
 }
 await stop();daemon=start();await healthy();
 for(const {publication,receipt} of crossPublications)assert.deepEqual((await call(publication)).structuredContent,receipt,'Cross-origin receipts survive restart and advanced contexts');
 if(process.env.TEST_URL){
  const {chromium}=await import('playwright'),browser=await chromium.launch();
  try{
   const page=await browser.newPage();await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};});
   await page.route('**/api/**',async route=>{const request=route.request(),url=new URL(request.url());if(url.pathname==='/api/version')return route.continue();if(request.method()!=='GET')return route.fulfill({json:[]});return route.fulfill({response:await page.request.get(base+url.pathname+url.search,{headers:request.headers()})});});
   const cdp=await page.context().newCDPSession(page);
   await page.goto(`${process.env.TEST_URL}/?agent=${focus.id}`);
   for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
    const viewport={width:Math.round(width/zoom),height:Math.round(900/zoom)};await page.setViewportSize(viewport);await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:zoom,mobile:false});
    for(const {receipt} of crossPublications){const entry=page.locator(`[data-entry="${receipt.entryId}"]`);await entry.waitFor();assert.equal(await entry.count(),1);}
    await page.locator(`[data-entry="${crossPublications.at(-1).receipt.entryId}"]`).scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Classified completion stays within the viewport');
    if(process.env.SCREENSHOT)await page.screenshot({path:`${process.env.SCREENSHOT}.origin-${width}-${zoom}.png`});
   }
  }finally{await browser.close();}
 }
 await api('/api/interrupt',{agent:focus.id});
 assert.equal((await call({...crossPublications.at(-1).publication,requestId:crypto.randomUUID()})).isError,true,'Explicit origin cannot bypass stopped Focus');
 console.log('Authenticated native publication delivered one relevant completion despite two unrelated progress updates and two pending decisions; duplicate/restart receipts, new revisions, task reopen evidence, stop, direct replies and unchanged approval state pass.');
 console.log('Interchangeable independent origins retain actual human requests/revisions and worker evidence; stale contexts, wrong ownership, reversed chronology, old evidence, duplicate delivery and stopped publication are rejected.');
}finally{await stop();for(const socket of rpc.clients)socket.terminate();await new Promise(done=>rpc.close(done));await new Promise(done=>transport.close(done));await rm(root,{recursive:true,force:true});}
