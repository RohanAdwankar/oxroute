// Real local daemon, CLI and browser; credential-free harness with held turns.
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createRequire} from 'node:module';
import {chromium,webkit} from 'playwright';
const execute=promisify(execFile),{WebSocketServer}=createRequire(import.meta.url)('next/dist/compiled/ws');
assert.ok(process.env.TEST_DAEMON&&process.env.TEST_TUI&&process.env.TEST_URL);
await mkdir('.tmp',{recursive:true});const root=await mkdtemp(resolve('.tmp/detail-profiles-'));
const listen=server=>new Promise(done=>server.listen(0,'127.0.0.1',()=>done(server.address().port)));
const until=async(check,label)=>{for(let n=0;n<300;n++){if(await check())return;await new Promise(done=>setTimeout(done,50));}assert.fail(label);};
const transport=createServer(),rpc=new WebSocketServer({server:transport}),rpcPort=await listen(transport),sessions=new Map();let serial=0;
const send=(saved,method,params)=>saved.socket.send(JSON.stringify({method,params:{threadId:saved.thread,...params}}));
rpc.on('connection',socket=>socket.on('message',raw=>{
 const {id,method,params={}}=JSON.parse(raw);if(id===undefined)return;let result={};
 if(method==='thread/start')result={thread:{id:'session-'+(++serial)}};
 if(method==='thread/resume')result={thread:{id:params.threadId,turns:[]}};
 if(method==='turn/start'){const turn={id:'turn-'+(++serial),status:'inProgress',items:[]};sessions.set(params.threadId,{socket,thread:params.threadId,turn});result={turn};}
 socket.send(JSON.stringify({id,result}));
}));
const reserve=createServer(),port=await listen(reserve);await new Promise(done=>reserve.close(done));
const base=`http://127.0.0.1:${port}`,config=join(root,'config.toml');
await writeFile(config,`owner="fixture"\nlisten="127.0.0.1:${port}"\nworkspace=${JSON.stringify(root)}\n[limits]\nmin_free_bytes=0\n[paths]\ndatabase=${JSON.stringify(join(root,'state.sqlite3'))}\nartifacts=${JSON.stringify(join(root,'artifacts'))}\nattachments=${JSON.stringify(join(root,'attachments'))}\n`);
const env={PATH:process.env.PATH,HOME:root,LANG:'C.UTF-8',RUST_LOG:'warn',CODEX_HOME:join(root,'codex'),OXROUTE_CONFIG:config,OXROUTE_CODEX_URL:`ws://127.0.0.1:${rpcPort}`,OXROUTE_CODEX_CLI:'/bin/false'};
const daemon=spawn(process.env.TEST_DAEMON,[],{env,stdio:['ignore','ignore','inherit']});
const api=async(path,body)=>{const response=await fetch(base+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.ok(response.ok,`${path}: ${response.status} ${await response.clone().text()}`);return response.json();};
const cli=async(...args)=>JSON.parse((await execute(process.env.TEST_TUI,['--server',base,'settings',...args],{env})).stdout);
const proxy=createServer((req,res)=>{const upstream=request(new URL(req.url,req.url.startsWith('/api/')&&!req.url.startsWith('/api/version')?base:process.env.TEST_URL),{method:req.method,headers:req.headers},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});req.pipe(upstream);res.on('close',()=>upstream.destroy());});
const web=`http://127.0.0.1:${await listen(proxy)}`;let browser,page;
const screenshots=[],errors=[];
try{
 await until(async()=>{try{return(await fetch(base+'/api/health')).ok;}catch{return false;}},'Daemon readiness');
 for(const name of ['automatic-titles','automatic-tags','next-action-suggestions','recommendation-learning'])await api('/api/'+name,{enabled:false});
 const focus=await api('/api/focus/agent',{}),workers=[];
 for(const name of ['Storage checks','Queue analysis']){const agent=await api('/api/agents',{});await api('/api/rename',{agent:agent.id,name});workers.push({...agent,name});}
 for(const agent of [focus,...workers]){
  await api('/api/say',{agent:agent.id,text:'Inspect local runtime evidence.'});
  await until(async()=>sessions.has((await api('/api/agents/'+agent.id)).agent.sessionId),'Held harness turn not ready');
  const view=await api('/api/agents/'+agent.id);
  const saved=sessions.get(view.agent.sessionId);
  send(saved,'item/completed',{item:{id:'source-call',type:'commandExecution',status:'completed',command:'inspect local records',aggregatedOutput:'Recorded local evidence'}});
  send(saved,'item/started',{item:{id:'active-call',type:'commandExecution',status:'inProgress',command:`Check ${agent.name||'Focus'} capacity`}});
 }
 await until(async()=>(await api('/api/agents/'+focus.id)).timeline.some(entry=>entry.kind==='worked'),'Source tool entries missing');
 browser=await ({chromium,webkit}[process.env.TEST_BROWSER??'chromium']).launch(process.env.WEBKIT_EXECUTABLE?{executablePath:process.env.WEBKIT_EXECUTABLE}:{});
 const context=await browser.newContext();await context.addInitScript(()=>{localStorage.setItem('oxroute.verbose','on');});
 page=await context.newPage({viewport:{width:1280,height:900}});page.on('pageerror',error=>errors.push(String(error)));
 await page.goto(web+'/?agent='+focus.id);await page.locator('[data-composer]').waitFor();
 await until(async()=>(await api('/api/settings')).state.values.toolOutput==='latest','Legacy browser output not migrated');
 assert.equal(await page.evaluate(()=>localStorage.getItem('oxroute.verbose')),null,'Old preference is retired after authoritative readback');
 const openSettings=async()=>{await page.getByRole('button',{name:'Settings',exact:true}).click();await page.getByRole('combobox',{name:'Detail profile',exact:true}).waitFor();};
 const apply=async name=>{await page.getByRole('combobox',{name:'Detail profile',exact:true}).selectOption(name);await until(async()=>(await api('/api/settings')).state.profile===name,'Profile write');await until(async()=>await page.getByRole('combobox',{name:'Detail profile',exact:true}).isEnabled(),'Profile readback');};
 await openSettings();
 const schema=await api('/api/settings');for(const field of schema.fields)assert.equal(await page.getByLabel(field.label,{exact:true}).count(),1,'Every canonical setting is available');
 await apply('default');await page.getByLabel('Message times',{exact:true}).click();await until(async()=>(await api('/api/settings')).state.values.timestamps===false&&!(await page.getByLabel('Message times',{exact:true}).isChecked()),'Timestamp override and server readback');
 await page.getByLabel('Current activity',{exact:true}).click();await until(async()=>(await api('/api/settings')).state.values.currentCallPreview&&await page.getByLabel('Current activity',{exact:true}).isChecked(),'Preview override and server readback');
 assert.equal(await page.getByRole('combobox',{name:'Detail profile',exact:true}).inputValue(),'custom');
 await page.getByRole('button',{name:'Save personal default',exact:true}).click();await until(async()=>(await api('/api/settings')).state.personalDefault?.currentCallPreview,'Personal default save');
 await apply('maximum');await page.getByRole('button',{name:'Use personal default',exact:true}).click();await until(async()=>(await api('/api/settings')).state.matchesPersonalDefault,'Personal default restore');
 assert.equal((await cli('list')).state.values.timestamps,false);
 await page.keyboard.press('Escape');await page.reload();await page.locator('[data-composer]').waitFor();
 assert.equal(await page.locator('time[data-time-visible="true"]').count(),0,'Timestamp override survives reload');
 await until(async()=>await page.locator('[data-current-activity]').count()>0,'Current-call override did not render');
 await page.locator('[data-composer]').fill('Preserved unsent local draft');
 for(const profile of ['default','minimum','maximum']){
  await openSettings();await apply(profile);await page.keyboard.press('Escape');
  if(profile==='minimum'){
   await until(async()=>await page.locator('[data-agent-panel]').getAttribute('data-agent-panel')!==null,'Focus presentation');
   assert.equal(await page.getByRole('button',{name:'Show or hide the inbox',exact:true}).count(),0);
   assert.equal(await page.locator('[data-tool-row]').count(),0,'No separate tool rows');
   assert.equal(await page.locator('time[data-time-visible="true"]').count(),0);
   const disclosure=page.locator('[data-message-activity] summary').first();await disclosure.click();await page.getByText('Recorded local evidence',{exact:true}).first().waitFor();await disclosure.click();
   assert.ok(await page.locator('[data-message-activity] .working-bubbles').count(),'Working bubbles stay attached to the message');
   await page.getByRole('button',{name:'Settings',exact:true}).focus();await page.keyboard.press('Escape');
   await until(async()=>await page.locator('[data-composer]').count()===1&&await page.locator('[data-pane-title]').innerText()==='Focus','Minimum navigation returns to Focus when leaving a source');
   for(const direction of ['h','l']){await page.getByRole('button',{name:'Settings',exact:true}).focus();await page.keyboard.press(direction);await page.keyboard.press('i');await until(async()=>await page.locator('[data-pane-active="true"]').getAttribute('data-pane-mode')==='reading','Column shortcuts retain the visible pane reading controls');await page.keyboard.press('Escape');}
  }
  if(profile==='maximum'){
   const sidebar=page.getByRole('complementary',{name:'Working agents',exact:true});await sidebar.waitFor();
   assert.equal(await sidebar.getByRole('button').count(),3,'All working agents appear');
   const state=await api('/api/state');for(const agent of state.agents.filter(agent=>agent.status==='working'))assert.ok((await sidebar.innerText()).includes(agent.activity),'Sidebar uses actual current activity');
   assert.ok(await page.locator('[data-current-activity]').count());
   const activityArea=page.locator('[data-tool-row] > details').last(),wasOpen=await activityArea.getAttribute('open');await activityArea.locator(':scope > summary').click();assert.notEqual(await activityArea.getAttribute('open'),wasOpen,'Tool activity remains collapsible');assert.ok(await activityArea.locator(':scope > summary [data-current-activity]').isVisible(),'Current activity remains visible while output is toggled');await activityArea.locator(':scope > summary').click();
   await sidebar.getByRole('button',{name:'Open Storage checks',exact:true}).click();await page.getByText('Storage checks',{exact:true}).first().waitFor();
   await page.getByLabel('Focus',{exact:true}).click();await page.locator('[data-composer]').waitFor();
  }
  for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
   await page.setViewportSize({width,height:900});await page.evaluate(value=>document.documentElement.style.zoom=String(value),zoom);
   await page.locator('[data-composer]').scrollIntoViewIfNeeded();
   const geometry=await page.evaluate(()=>({overflow:document.documentElement.scrollWidth>window.innerWidth+2,settings:document.querySelector('button[aria-label="Settings"]')?.getBoundingClientRect().toJSON(),composer:document.querySelector('[data-composer]')?.getBoundingClientRect().toJSON()}));
   assert.equal(geometry.overflow,false,'No document-wide horizontal clipping');assert.ok(geometry.settings.width>0&&geometry.composer.width>0,'Settings and composer remain reachable');
   for(const preview of await page.locator('summary [data-current-activity]').all())assert.ok(await preview.evaluate(node=>node.getBoundingClientRect().width>=node.parentElement.getBoundingClientRect().width*.75),'Current activity retains a readable line instead of a single-character column');
   if(process.env.PROFILES_SCREENSHOTS){await mkdir(process.env.PROFILES_SCREENSHOTS,{recursive:true});const path=join(process.env.PROFILES_SCREENSHOTS,`${profile}-${width}-${zoom}.png`);await page.screenshot({path});screenshots.push(path);}
   await openSettings();const select=page.getByRole('combobox',{name:'Detail profile',exact:true});await select.scrollIntoViewIfNeeded();assert.ok(await select.isVisible());
   for(const choice of await page.locator('.detail-settings select').all()){
    const fit=await choice.evaluate(node=>{const copy=node.cloneNode(true);Object.assign(copy.style,{position:'fixed',visibility:'hidden',width:'max-content',maxWidth:'none',font:getComputedStyle(node).font});document.body.append(copy);const result={label:node.getAttribute('aria-label'),width:node.clientWidth,intrinsic:copy.clientWidth};copy.remove();return result;});
    assert.ok(fit.width+1>=fit.intrinsic,'Setting labels fit their browser-native control: '+JSON.stringify(fit));
   }
   if(profile==='default'&&process.env.PROFILES_SCREENSHOTS){const path=join(process.env.PROFILES_SCREENSHOTS,`settings-${width}-${zoom}.png`);await page.screenshot({path});screenshots.push(path);}
   await page.keyboard.press('Escape');
  }
  await page.setViewportSize({width:1280,height:900});await page.evaluate(()=>document.documentElement.style.zoom='1');
 }
 await page.emulateMedia({reducedMotion:'reduce'});assert.equal(await page.locator('.working-bubbles>span').first().evaluate(node=>getComputedStyle(node).animationName),'none');
 const workerView=await api('/api/agents/'+workers[0].id),saved=sessions.get(workerView.agent.sessionId);saved.turn.status='completed';send(saved,'item/completed',{item:{id:'answer',type:'agentMessage',text:'Local checks finished.',phase:'final_answer'}});send(saved,'turn/completed',{turn:saved.turn});
 await until(async()=>await page.getByRole('complementary',{name:'Working agents',exact:true}).getByRole('button').count()===2,'Finished agents leave active section');
 await cli('profile','default');await cli('set','timestamps','false');await until(async()=>await page.locator('time[data-time-visible="true"]').count()===0,'CLI update reaches open UI');
 await openSettings();assert.equal(await page.getByLabel('Message times',{exact:true}).isChecked(),false);await page.keyboard.press('Escape');
 assert.equal(await page.locator('[data-composer]').inputValue(),'Preserved unsent local draft','Navigation/profile changes preserve drafts');
 const fresh=await browser.newContext(),reordered=await fresh.newPage();let releaseSchema,capturedSchema;
 const schemaGate=new Promise(done=>{releaseSchema=done;}),captured=new Promise(done=>{capturedSchema=done;});
 await reordered.route('**/api/settings',async route=>{const response=await route.fetch();capturedSchema();await schemaGate;await route.fulfill({response});});
 try{
  await reordered.goto(web+'/?agent='+focus.id,{waitUntil:'domcontentloaded'});await captured;await reordered.locator('[data-composer]').waitFor();
  await cli('set','timestamps','true');await until(async()=>await reordered.locator('time[data-time-visible="true"]').count()>0,'New settings snapshot arrives before held schema response');
  releaseSchema();await reordered.getByRole('button',{name:'Settings',exact:true}).click();await until(async()=>await reordered.getByLabel('Message times',{exact:true}).isChecked(),'Late schema response cannot overwrite a newer settings revision');
 }finally{releaseSchema();await fresh.close();}
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({profiles:3,canonicalFields:schema.fields.length,customOverrides:true,personalDefault:true,reload:true,legacyMigration:true,cliSync:true,reorderedReadback:true,workingAgents:true,completionTransition:true,reducedMotion:true,privateScreenshots:screenshots.length,errors}));
}catch(error){
 if(page&&process.env.PROFILES_SCREENSHOTS){await mkdir(process.env.PROFILES_SCREENSHOTS,{recursive:true});await page.screenshot({path:join(process.env.PROFILES_SCREENSHOTS,'failure.png')}).catch(()=>{});}
 throw error;
}finally{
 await browser?.close();await new Promise(done=>proxy.close(done));if(daemon.exitCode===null){daemon.kill('SIGKILL');await new Promise(done=>daemon.once('exit',done));}for(const client of rpc.clients)client.terminate();await new Promise(done=>rpc.close(done));await new Promise(done=>transport.close(done));await rm(root,{recursive:true,force:true});
}
