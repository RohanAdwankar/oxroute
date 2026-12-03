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
assert.ok(process.env.TEST_DAEMON);await mkdir(join(sourceRoot,'.tmp'),{recursive:true});const root=await mkdtemp(resolve(sourceRoot,'.tmp/inbox-source-format-'));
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
const web='http://127.0.0.1:'+await listen(proxy);let browser,page,db;
try{
 await healthy();for(const name of ['automatic-titles','automatic-tags','next-action-suggestions','recommendation-learning'])await post('/api/'+name,{enabled:false});
 const owner=await post('/api/focus/agent',{});
 await post('/api/settings',{action:'profile',name:'maximum'});
 db=new DatabaseSync(join(root,'state.sqlite3'));db.exec('PRAGMA busy_timeout=5000');
 db.prepare("INSERT INTO kv(key,value) VALUES('inbox-dm:workspace:source-format','true')").run();
 const formatted='Source operator: Read **current** values.\n```cluster&gt;mode --limit=42.75\nratio=86% &amp; enabled```\nRetain the source.';
 const incoming=text=>post('/api/signal',{source:'slack-inbox',conversation:'workspace:reader:source-format',threadKey:'100.2',label:'Formatted source',text});
 const first=await incoming(formatted);await post('/api/routing-recommendations/'+first.signal,{});
 const original=await read('/api/intake/'+first.signal),draft='Saved source draft 42.75%';
 await post('/api/intake/'+first.signal+'/action',{requestId:crypto.randomUUID(),revision:original.revision,contextRevision:original.contextRevision,action:'save_draft',draft});
 const later=await incoming(formatted.replace('Read **current** values.','Updated **current** values.'));await post('/api/routing-recommendations/'+later.signal,{});
 const grouped=(await read('/api/state')).inbox.find(item=>item.group?.members.some(member=>member.id===first.signal));assert.ok(grouped?.group);
 if(process.env.INBOX_SCREENSHOTS)await mkdir(process.env.INBOX_SCREENSHOTS,{recursive:true});
 browser=await chromium.launch();page=await browser.newPage({viewport:{width:1280,height:900}});
 const errors=[];page.on('pageerror',error=>errors.push(String(error)));
 await page.goto(`${web}/?agent=${owner.id}`);
 const background=page.locator('[data-agent-pane='+JSON.stringify(owner.id)+'] [data-composer]');await background.waitFor();await background.fill('Retained conversation draft.');
 const row=page.locator('[data-inbox-thread='+JSON.stringify(grouped.group.key)+']');await row.waitFor();
 const preview=await row.getByRole('button',{name:'Open Inbox item',exact:true}).innerText();
 for(const expected of ['42.75','86%','cluster>mode'])assert.ok(preview.includes(expected));
 assert.ok(!preview.includes('```')&&!preview.includes('&gt;')&&!preview.includes('**'));
 await row.getByRole('button',{name:'Open Inbox item',exact:true}).click();
 const choices=page.locator('[data-routing-choices]'),message=row.getByLabel('Selected source message',{exact:true});await choices.waitFor();
 await row.getByRole('button',{name:'Show thread history',exact:true}).click();
 const history=row.getByLabel('Thread history',{exact:true});await history.getByLabel('Source code',{exact:true}).first().waitFor();
 const session=await page.context().newCDPSession(page);
 for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
  const viewport={width:Math.round(width/zoom),height:Math.round(900/zoom)};await page.setViewportSize(viewport);await session.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:zoom,mobile:false});
  const selectedCode=message.getByLabel('Source code',{exact:true});await selectedCode.scrollIntoViewIfNeeded();
  assert.ok((await selectedCode.innerText()).includes('cluster>mode --limit=42.75\nratio=86% & enabled'));
  const historyCode=await history.getByLabel('Source code',{exact:true}).allInnerTexts();assert.equal(historyCode.length,2);assert.ok(historyCode.every(text=>text.includes('cluster>mode --limit=42.75')));
  assert.equal(await row.getByRole('textbox',{name:'Local Inbox response',exact:true}).inputValue(),draft);
  assert.ok(await row.getByText('Draft from earlier context',{exact:true}).isVisible(),'Retained drafts remain accurately labeled after source changes');
  assert.equal(await page.locator('[data-routing-background]').isVisible(),false,'The source composer cannot overlay the conversation grid');
  assert.ok(!(await choices.innerText()).includes('cluster>mode'),'The routing heading never repeats the source body');
  assert.equal(await background.inputValue(),'Retained conversation draft.');
  assert.ok(await message.evaluate(node=>node.scrollWidth<=node.clientWidth+1),'Formatted source wraps inside the selected source pane');
  await selectedCode.focus();assert.ok(await selectedCode.evaluate(node=>node===document.activeElement),'Source code remains keyboard reachable');
  if(process.env.INBOX_SCREENSHOTS){
   await page.evaluate(async()=>{await new Promise(requestAnimationFrame);await Promise.all(document.getAnimations().filter(animation=>animation.effect?.getComputedTiming().endTime!==Infinity).map(animation=>animation.finished.catch(()=>{})));});
   const image=await page.screenshot({path:join(process.env.INBOX_SCREENSHOTS,`source-format-${width}-${zoom}.png`),clip:{x:0,y:0,...viewport},captureBeyondViewport:false});
   assert.equal(image.readUInt32BE(16),viewport.width);assert.equal(image.readUInt32BE(20),viewport.height);
  }
 }
 const editor=row.getByRole('textbox',{name:'Local Inbox response',exact:true}),updatedDraft=draft+' locally revised';
 await editor.fill(updatedDraft);await editor.blur();
 await until(async()=>{const state=await read('/api/state');return state.inbox.some(item=>item.group?.key===grouped.group.key&&item.group.draft===updatedDraft&&item.group.draftContextRevision===item.contextRevision);},'Fresh grouped draft retains matching context metadata');
 await row.getByText('Draft from earlier context',{exact:true}).waitFor({state:'hidden'});
 await choices.getByRole('button',{name:'Exit routing',exact:true}).click();await background.waitFor();assert.equal(await background.inputValue(),'Retained conversation draft.');
 assert.equal((await read('/api/intake/'+first.signal)).signal.text,original.signal.text,'Display formatting never rewrites retained source evidence');
 assert.equal((await read('/api/intake/'+first.signal)).state,'waiting','Reading formatted source cannot route or dismiss it');
 assert.deepEqual(errors,[]);console.log('Source preview/code/history, retained earlier-context draft, hidden conversation grid and exact raw evidence pass desktop/narrow80/100/125% without dispatch.');
}catch(error){if(process.env.INBOX_SCREENSHOTS&&page&&!page.isClosed())await page.screenshot({path:join(process.env.INBOX_SCREENSHOTS,'failure.png'),fullPage:true}).catch(()=>{});throw error;}
finally{db?.close();await browser?.close();await stop();for(const client of rpc.clients)client.terminate();proxy.closeAllConnections();await new Promise(done=>proxy.close(done));await new Promise(done=>rpc.close(done));await new Promise(done=>transport.close(done));await rm(root,{recursive:true,force:true});}
