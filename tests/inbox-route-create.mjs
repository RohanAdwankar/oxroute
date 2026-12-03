// Real disposable Inbox actions; no credentials or external services.
import assert from 'node:assert/strict';
import {DatabaseSync}from'node:sqlite';
import{createServer,request}from'node:http';
import{spawn}from'node:child_process';
import{mkdtemp,mkdir,writeFile,rm}from'node:fs/promises';
import{resolve,join}from'node:path';
import{createRequire}from'node:module';
import{fileURLToPath}from'node:url';
import{chromium}from'playwright';
import{baseEnv}from'./daemon-env.mjs';
const{WebSocketServer}=createRequire(import.meta.url)('next/dist/compiled/ws');
const sourceRoot=fileURLToPath(new URL('../',import.meta.url));
assert.ok(process.env.TEST_DAEMON);await mkdir(join(sourceRoot,'.tmp'),{recursive:true});const root=await mkdtemp(resolve(sourceRoot,'.tmp/inbox-route-create-'));
const listen=s=>new Promise(done=>s.listen(0,'127.0.0.1',()=>done(s.address().port)));
const pause=ms=>new Promise(done=>setTimeout(done,ms));
const until=async(check,label)=>{for(let n=0;n<240;n++){if(await check())return;await pause(50);}assert.fail(label);};
const transport=createServer(),rpc=new WebSocketServer({server:transport}),rpcPort=await listen(transport);
let serial=0;const sessions=new Map(),turns=[];
const send=(s,method,params)=>s.readyState===1&&s.send(JSON.stringify({method,params}));
const finish=(id,notify=true)=>{const saved=sessions.get(id);saved.turn.status='completed';if(notify){send(saved.socket,'item/completed',{threadId:id,item:{id:'result',type:'agentMessage',text:saved.text,phase:'final_answer'}});send(saved.socket,'turn/completed',{threadId:id,turn:saved.turn});}};
rpc.on('connection',socket=>socket.on('message',raw=>{
 const{id,method,params={}}=JSON.parse(raw);if(id===undefined)return;let result={};
 if(method==='thread/start')result={thread:{id:'session-'+(++serial)}};
 if(method==='thread/resume'){const saved=sessions.get(params.threadId);if(saved)saved.socket=socket;result={thread:{id:params.threadId,turns:saved?[saved.turn]:[]}};}
 if(method==='turn/interrupt'){const saved=sessions.get(params.threadId);saved.turn.status='interrupted';setTimeout(()=>send(socket,'turn/completed',{threadId:params.threadId,turn:saved.turn}),5);}
 if(method==='turn/start'){
  const schema=params.outputSchema?.properties,ordinary=!schema,turn={id:'turn-'+(++serial),status:'inProgress',items:[]};
  const text=schema?.agentIds?JSON.stringify({attention:'response_needed',evidenceMessageIds:[],action:'spawn',agentIds:[],reason:'A new investigation is needed'}):schema?.attention?JSON.stringify({attention:'response_needed',evidenceMessageIds:[],reason:'Current source request remains unanswered'}):schema?JSON.stringify({title:'Source review'}):'Internal source handling completed.';
  sessions.set(params.threadId,{turn,text,socket});turns.push(params);result={turn};
  if(!ordinary)setTimeout(()=>finish(params.threadId),10);
 }
 socket.send(JSON.stringify({id,result}));
}));
const reserve=createServer(),port=await listen(reserve);await new Promise(done=>reserve.close(done));const base='http://127.0.0.1:'+port;
const legacy=new DatabaseSync(join(root,'legacy.sqlite3'));legacy.exec('CREATE TABLE threads(slack_user TEXT,channel TEXT,root_ts TEXT,codex_thread_id TEXT);CREATE TABLE pending_context(thread_id TEXT,message_ts TEXT,question TEXT,answer TEXT);CREATE TABLE dashboard(singleton INTEGER,channel TEXT,message_ts TEXT)');legacy.close();
const config=join(root,'config.toml');
await writeFile(config,'owner="fixture"\nlisten="127.0.0.1:'+port+'"\nworkspace='+JSON.stringify(root)+'\n[limits]\nmin_free_bytes=0\n[paths]\ndatabase='+JSON.stringify(join(root,'state.sqlite3'))+'\nartifacts='+JSON.stringify(join(root,'artifacts'))+'\nattachments='+JSON.stringify(join(root,'attachments'))+'\n');
const env={...baseEnv,OXROUTE_CONFIG:config,CODEX_SLACK_DATABASE:join(root,'legacy.sqlite3'),CODEX_HOME:join(root,'codex'),OXROUTE_CODEX_URL:'ws://127.0.0.1:'+rpcPort,OXROUTE_CODEX_CLI:'/bin/false',RUST_LOG:'warn'};
const start=()=>spawn(process.env.TEST_DAEMON,[],{env,stdio:['ignore','ignore','inherit']});let daemon=start();
const stop=async()=>{daemon.kill('SIGKILL');if(daemon.exitCode===null)await new Promise(done=>daemon.once('exit',done));};
const read=async path=>{const r=await fetch(base+path);assert.ok(r.ok,path+': '+r.status);return r.json();};
const post=async(path,body)=>{const r=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.ok(r.ok,path+': '+r.status+' '+await r.clone().text());return r.json();};
const healthy=()=>until(async()=>{try{return(await fetch(base+'/api/health')).ok;}catch{return false;}},'Disposable daemon readiness');
const proxy=createServer((req,res)=>{const upstream=request(new URL(req.url,req.url.startsWith('/api/')&&!req.url.startsWith('/api/version')?base:process.env.TEST_URL),{method:req.method,headers:req.headers},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});req.pipe(upstream);res.on('close',()=>upstream.destroy());});
const web='http://127.0.0.1:'+await listen(proxy);let browser,page;
try{
 await healthy();for(const name of ['automatic-titles','automatic-tags','next-action-suggestions','recommendation-learning'])await post('/api/'+name,{enabled:false});
 const focus=await post('/api/focus/agent',{}),originalTasks=await read('/api/tasks');
 await post('/api/settings',{action:'profile',name:'maximum'});
 if(process.env.INBOX_SCREENSHOTS)await mkdir(process.env.INBOX_SCREENSHOTS,{recursive:true});
 browser=await chromium.launch();page=await browser.newPage({viewport:{width:1280,height:900}});
 const cdp=await page.context().newCDPSession(page),errors=[];page.on('pageerror',error=>errors.push(String(error)));
  // A new destination is created once and opened on acceptance, before its model turn completes.
  let caseAt=0;const destinations=[];
  for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
    const currentCase=caseAt++,label=`Creation source ${currentCase+1}`;
    const incoming=await post('/api/signal',{source:'outlook-inbox',conversation:`creation-${currentCase}`,threadKey:'current-request',label,text:'Inspect the current source request inside this application.'});
    const recommendation=await post('/api/routing-recommendations/'+incoming.signal,{});
    assert.equal(recommendation?.action,'spawn');
    await page.goto(`${web}/?agent=${focus.id}`);
    const viewport={width:Math.round(width/zoom),height:Math.round(900/zoom)};
    await page.setViewportSize(viewport);await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:zoom,mobile:false});
    const dimensions=await page.evaluate(()=>({width:innerWidth,height:innerHeight,scale:devicePixelRatio}));
    assert.equal(dimensions.width,viewport.width);assert.equal(dimensions.height,viewport.height);
    assert.ok(Math.abs(dimensions.scale-zoom)<.001,'The browser uses the requested zoom scale');
    const capture=async name=>{
      if(!process.env.INBOX_SCREENSHOTS)return;
      await page.evaluate(async()=>{
        await new Promise(requestAnimationFrame);
        await Promise.all(document.getAnimations().filter(animation=>animation.effect?.getComputedTiming().endTime!==Infinity).map(animation=>animation.finished.catch(()=>{})));
      });
      const image=await page.screenshot({path:join(process.env.INBOX_SCREENSHOTS,name+'.png'),clip:{x:0,y:0,...viewport},captureBeyondViewport:false});
      assert.equal(image.readUInt32BE(16),viewport.width);assert.equal(image.readUInt32BE(20),viewport.height);
    };
    const row=page.locator('[data-inbox-item]').filter({has:page.getByText(label,{exact:true})});
    await row.waitFor();
    await row.scrollIntoViewIfNeeded();await row.hover();
    const button=row.getByRole('button',{name:'Create new agent',exact:true}),created=[];
    const agentCount=(await read('/api/state')).agents.length;let releaseCreation;
    const creationGate=new Promise(done=>releaseCreation=done);
    await page.route('**/api/agents',async route=>{
      if(route.request().method()!=='POST')return route.continue();
      created.push(route.request().postDataJSON().id);await creationGate;await route.continue();
    });
    const dispatched=[];let fail=currentCase===0;
    await page.route('**/api/intake/'+incoming.signal+'/action',async route=>{
      dispatched.push(route.request().postDataJSON());
      if(fail){fail=false;return route.fulfill({status:503,json:{error:'The internal handoff was not accepted. Try again.'}});}
      if(currentCase===5){await route.fetch();return route.fulfill({status:503,json:{error:'Acceptance response was interrupted.'}});}
      await route.continue();
    });
    await button.dblclick();
    await until(()=>created.length===1,'One click snapshot must start one creation request');
    assert.equal(await button.isDisabled(),true);assert.equal(await button.getAttribute('aria-busy'),'true');
    assert.ok(await row.getByText('Creating conversation…',{exact:true}).isVisible(),'Pending creation is acknowledged before transport acceptance');
    assert.equal(new URL(page.url()).searchParams.get('agent'),focus.id,'A pending creation cannot navigate to an unaccepted destination');
    await capture(`creation-pending-${width}-${zoom}`);
    releaseCreation();
    if(currentCase===0){
      await row.getByRole('alert').waitFor();assert.ok(await button.isEnabled());
      await capture('creation-retry');
      await button.click();
    }
    await until(async()=>new URL(page.url()).searchParams.get('agent')===created[0],'Accepted creation did not open its exact destination');
    const accepted=await read('/api/intake/'+incoming.signal),destination=created[0];
    destinations.push(destination);
    assert.deepEqual(accepted.agentIds,[destination]);assert.equal(new Set(created).size,1,'Retries reuse the same destination identity');
    assert.equal((await read('/api/state')).agents.length,agentCount+1,'A retry cannot create another agent');
    assert.equal(new Set(dispatched.map(action=>action.requestId)).size,1,'Retry retains the exact routing request identity');
    await until(async()=>(await read('/api/agents/'+destination)).agent.status==='working','The selected destination did not receive internal context');
    await until(()=>turns.some(turn=>!turn.outputSchema&&JSON.stringify(turn.input).includes(incoming.signal)),'The selected destination did not receive the exact source snapshot');
    const view=await read('/api/agents/'+destination);
    assert.equal(turns.filter(turn=>!turn.outputSchema&&turn.threadId===view.agent.sessionId).length,1,'One accepted handoff produces one internal model input');
    assert.equal(view.timeline.filter(entry=>entry.kind==='you').length,0,'Routing cannot fabricate human speech');
    assert.ok(!view.timeline.some(entry=>entry.kind==='said'),'Navigation does not wait for a model result');
    await capture(`creation-open-${width}-${zoom}`);
    await page.unroute('**/api/agents');await page.unroute('**/api/intake/'+incoming.signal+'/action');
    await post('/api/rename',{agent:destination,name:'Routed investigation'});
    const audit=(await read('/api/agents/'+focus.id)).timeline.find(entry=>entry.kind==='audit'&&JSON.parse(entry.detail).action?.requestId===dispatched[0].requestId);
    assert.ok(audit,'The accepted routing action retains its audit record');
    await page.goto(`${web}/?agent=${focus.id}`);const rendered=page.locator(`[data-entry="${audit.id}"]`);await rendered.scrollIntoViewIfNeeded();
    assert.ok(await rendered.getByText('Context queued for',{exact:true}).isVisible());
    assert.ok(!(await rendered.innerText()).includes(destination),'Opaque routing identities remain outside the ordinary presentation');
    const link=rendered.getByRole('button',{name:'Open Routed investigation',exact:true});await link.waitFor();
    assert.equal(await rendered.locator('details').getAttribute('open'),null);
    await capture(`routing-outcome-${width}-${zoom}`);
    await rendered.locator('summary').click();assert.ok((await rendered.innerText()).includes(dispatched[0].requestId));
    await link.click();await until(()=>new URL(page.url()).searchParams.get('agent')===destination,'The routing outcome link opened another destination');
  }
  for(const [id,session]of sessions)if(session.turn.status==='inProgress')finish(id);
  await until(async()=>{
    const state=await read('/api/state');return destinations.every(id=>state.agents.some(agent=>agent.id===id&&agent.status==='complete'));
  },'The accepted destinations did not reach their expected terminal state');
  for(const id of destinations)assert.equal((await read('/api/agents/'+id)).timeline.filter(entry=>entry.kind==='said').length,1,'Each selected destination retains one completed result');
  await page.locator('[data-agent-panel]:visible').getByText('Internal source handling completed.',{exact:true}).waitFor();
  assert.deepEqual(await read('/api/tasks'),originalTasks);
  assert.deepEqual(errors,[]);
  console.log('Isolated desktop/narrow80/100/125% creation, pending acknowledgment, retry/deduplication, interrupted acceptance, internal delivery, readable audit and exact navigation pass.');
}catch(error){if(process.env.INBOX_SCREENSHOTS&&page&&!page.isClosed())await page.screenshot({path:join(process.env.INBOX_SCREENSHOTS,'failure.png'),fullPage:true}).catch(()=>{});throw error;}
finally{await browser?.close();await stop();for(const client of rpc.clients)client.terminate();proxy.closeAllConnections();await new Promise(done=>proxy.close(done));await new Promise(done=>rpc.close(done));await new Promise(done=>transport.close(done));await rm(root,{recursive:true,force:true});}
