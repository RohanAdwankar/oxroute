// Real disposable daemon and persisted human replies; no shared services or credentials.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {createServer,request} from 'node:http';
import {resolve,join} from 'node:path';
import {chromium,webkit} from 'playwright';
import {baseEnv} from './daemon-env.mjs';
assert.ok(process.env.TEST_URL&&process.env.TEST_DAEMON);await mkdir(resolve('.tmp'),{recursive:true});const root=await mkdtemp(resolve('.tmp/automatic-sidebars-'));
const listen=s=>new Promise(done=>s.listen(0,'127.0.0.1',()=>done(s.address().port)));const reserve=createServer(),port=await listen(reserve);await new Promise(done=>reserve.close(done));const native=`http://127.0.0.1:${port}`,config=join(root,'config.toml');
await writeFile(config,`owner="fixture"\nlisten="127.0.0.1:${port}"\nworkspace=${JSON.stringify(root)}\n[limits]\nmin_free_bytes=0\n[paths]\ndatabase=${JSON.stringify(join(root,'db.sqlite3'))}\nartifacts=${JSON.stringify(join(root,'artifacts'))}\nattachments=${JSON.stringify(join(root,'attachments'))}\n`);
const start=()=>spawn(process.env.TEST_DAEMON,[],{stdio:['ignore','ignore','inherit'],env:{...baseEnv,OXROUTE_CONFIG:config,CODEX_HOME:join(root,'codex'),OXROUTE_CODEX_CLI:'/bin/false',OXROUTE_CODEX_URL:'ws://127.0.0.1:9'}});let daemon=start();const stop=async()=>{daemon.kill('SIGKILL');if(daemon.exitCode===null)await new Promise(done=>daemon.once('exit',done));};
const until=async check=>{for(let n=0;n<120;n++){if(await check())return;await new Promise(done=>setTimeout(done,75));}assert.fail('Expected sidebar transition did not arrive');};const ready=()=>until(async()=>{try{return(await fetch(native+'/api/health')).ok;}catch{return false;}});
const api=async(path,body,method='POST')=>{const response=await fetch(native+path,body===undefined?{}:{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.ok(response.ok,`${path}: ${await response.clone().text()}`);return response.json();};
const proxy=createServer((req,res)=>{const target=new URL(req.url,req.url.startsWith('/api/')&&!req.url.startsWith('/api/version')?native:process.env.TEST_URL);const up=request(target,{method:req.method,headers:req.headers},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});up.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});req.pipe(up);res.on('close',()=>up.destroy());});const base=`http://127.0.0.1:${await listen(proxy)}`;
let db,browser;
try{
 await ready();for(const name of ['automatic-titles','automatic-tags','next-action-suggestions','recommendation-learning'])await api('/api/'+name,{enabled:false});
 const owner=await api('/api/agents',{}),focus=await api('/api/focus/agent',{});
 db=new DatabaseSync(join(root,'db.sqlite3'));db.exec('PRAGMA busy_timeout=10000');
 let serial=0;
 const incoming=async()=>{const result=await api('/api/signal',{source:'outlook-inbox',conversation:'fixture-mailbox',threadKey:'source-'+(++serial),label:'Current source '+serial,text:'Retain this request and its source context. '.repeat(12)});return result.signal;};
 const resolveSource=async id=>{const item=await api('/api/intake/'+id);await api('/api/intake/'+id+'/action',{requestId:crypto.randomUUID(),revision:item.revision,contextRevision:item.contextRevision,action:'resolve'});};
 for(let n=0;n<10;n++)await resolveSource(await incoming());
 const decisions=[];
 const addDecision=async()=>{
  let task=await api('/api/tasks',{text:'Choose prepared scope '+(++serial)});task=await api('/api/tasks/'+task.id,{...task,agentId:owner.id,status:'waiting_for_human',note:'A scoped decision is ready.'},'PUT');
  const evidence=Number(db.prepare("INSERT INTO entries(agent_id,at,kind,text,detail,output) VALUES(?,?,'said',?,'','')").run(owner.id,Date.now()/1000,'Prepared scope evidence '+serial).lastInsertRowid);
  decisions.push({task,evidence,active:true});await publish();
 };
 const publish=async()=>{
  const state=await api('/api/focus/task-priorities');await api('/api/focus/task-priorities',{agentId:focus.id,requestId:crypto.randomUUID(),focusContextEntryId:state.review.focusContextEntryId,items:decisions.map(({task,evidence,active})=>({taskId:task.id,basis:state.priorities[task.id].basis,nextAction:'Choose the prepared scope',reason:'Evidence supports a bounded choice.',nextActor:active?'human':'agent',humanReason:active?'The user chooses this scope.':'',unblocks:'Continue the prepared work.',urgency:'normal',impact:'routine',effort:'small',deadlineAt:null,evidenceEntryIds:[evidence]}))},'PUT');
 };
 const clearDecisions=async()=>{for(const item of decisions)item.active=false;await publish();};
 const engine=process.env.TEST_BROWSER==='webkit'?webkit:chromium;
 browser=await engine.launch(process.env.WEBKIT_EXECUTABLE&&engine===webkit?{executablePath:process.env.WEBKIT_EXECUTABLE}:{});
 const page=await browser.newPage({viewport:{width:1280,height:900}}),errors=[];page.on('pageerror',error=>errors.push(String(error)));
 await page.addInitScript(()=>{if(localStorage.getItem('oxroute.tasks')===null)localStorage.setItem('oxroute.tasks','true');});
 await page.goto(base+'/?view=focus');
 const inbox=page.locator('[data-inbox-pane]'),tasks=page.locator('[data-task-pane]');
 const inboxToggle=page.getByRole('button',{name:'Show or hide the inbox',exact:true}),tasksToggle=page.getByRole('button',{name:'Show or hide tasks',exact:true});
 const shown=async(pane,open)=>{await until(async()=>{if(!await pane.count())return !open;return open?(await pane.getAttribute('aria-hidden'))!=='true'&&(await pane.boundingBox())?.width>0:(await pane.getAttribute('aria-hidden'))==='true';});if(await pane.count())await pane.evaluate(node=>Promise.all(node.getAnimations().map(animation=>animation.finished.catch(()=>{}))));};
 await page.locator('[data-pane-active="true"] [data-composer]').waitFor();
 await shown(inbox,false);await shown(tasks,false);
 const composer=page.locator('[data-pane-active="true"] [data-composer]');await composer.fill('Preserved unsent sidebar draft');
 const observePending=async id=>{const item=await api('/api/intake/'+id);await inbox.getByText(item.signal.label,{exact:true}).waitFor();await tasks.locator(`[data-decision="${decisions.at(-1).task.id}"]`).waitFor();await page.evaluate(()=>new Promise(requestAnimationFrame));};
 const focused=()=>composer.evaluate(node=>document.activeElement===node);
 await composer.evaluate(node=>node.setSelectionRange(4,12));
 let source=await incoming();await addDecision();await shown(inbox,true);await shown(tasks,true);await observePending(source);
 assert.ok(await focused(),'Automatic arrivals do not steal composer focus');assert.deepEqual(await composer.evaluate(node=>[node.selectionStart,node.selectionEnd]),[4,12],'Automatic arrivals retain the draft selection');
 const search=tasks.getByRole('searchbox',{name:'Search tasks',exact:true});await search.fill('No matching scope');await shown(tasks,true);await search.fill('');
 await resolveSource(source);await clearDecisions();await shown(inbox,false);await shown(tasks,false);
 assert.equal(await composer.inputValue(),'Preserved unsent sidebar draft');
 await inboxToggle.click();await tasksToggle.click();await shown(inbox,true);await shown(tasks,true);
 await inbox.getByRole('button',{name:/Handled/}).click();
 const inboxScroll=inbox.locator('[data-inbox-scroll]');await inboxScroll.evaluate(node=>node.scrollTop=node.scrollHeight);
 const retainedScroll=await inboxScroll.evaluate(node=>node.scrollTop);assert.ok(retainedScroll>0,'History fixture actually scrolls');
 await inboxToggle.click();await shown(inbox,false);await inboxToggle.click();await shown(inbox,true);assert.equal(await inboxScroll.evaluate(node=>node.scrollTop),retainedScroll,'Visibility preserves history scroll without changing source content');
 await page.evaluate(()=>{window.sidebarVisibilityChanges=0;window.sidebarVisibilityObserver=new MutationObserver(records=>window.sidebarVisibilityChanges+=records.length);for(const node of document.querySelectorAll('[data-inbox-pane],[data-task-pane]'))window.sidebarVisibilityObserver.observe(node,{attributes:true,attributeFilter:['aria-hidden']});});
 const refreshed=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/state'&&response.request().method()==='GET');await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await refreshed;await page.evaluate(()=>new Promise(requestAnimationFrame));
 await shown(inbox,true);await shown(tasks,true);assert.equal(await page.evaluate(()=>{window.sidebarVisibilityObserver.disconnect();return window.sidebarVisibilityChanges;}),0,'A no-change refresh never flickers either sidebar');
 source=await incoming();await addDecision();await shown(inbox,true);await shown(tasks,true);await observePending(source);
 await resolveSource(source);await clearDecisions();await shown(inbox,false);await shown(tasks,false);
 await inboxToggle.click();await tasksToggle.click();await shown(inbox,true);await shown(tasks,true);
 assert.ok(await inboxScroll.evaluate(node=>node.scrollTop)>0,'Source arrivals and automatic closure do not reset history to the top');
 const restoredScroll=await inboxScroll.evaluate(node=>node.scrollTop);await inboxToggle.click();await shown(inbox,false);await inboxToggle.click();await shown(inbox,true);
 assert.equal(await inboxScroll.evaluate(node=>node.scrollTop),restoredScroll,'A visibility-only round trip preserves the exact scroll offset');
 await inboxToggle.click();await tasksToggle.click();
 source=await incoming();await addDecision();await shown(inbox,false);await shown(tasks,false);
 await page.evaluate(()=>localStorage.setItem('oxroute.tasks','true'));await page.reload();await composer.waitFor();await shown(inbox,false);await shown(tasks,false);
 assert.equal(await composer.inputValue(),'Preserved unsent sidebar draft','Manual collapse and the unsent draft survive reload');
 await inboxToggle.click();await tasksToggle.click();await shown(inbox,true);await shown(tasks,true);
 await inboxToggle.click();await tasksToggle.click();
 const newer=await incoming();await addDecision();await shown(inbox,false);await shown(tasks,false);
 await resolveSource(source);await resolveSource(newer);await clearDecisions();await shown(inbox,false);await shown(tasks,false);
 await inboxToggle.click();await tasksToggle.click();await shown(inbox,true);await shown(tasks,true);
 await page.reload();await composer.waitFor();await shown(inbox,false);await shown(tasks,false);
 // Each engine uses one zoom model: device metrics or CSS zoom at a fixed viewport.
 const cdp=engine===chromium?await page.context().newCDPSession(page):null;
 const capture=async(name,width,zoom)=>{if(process.env.SIDEBAR_SCREENSHOTS){await mkdir(process.env.SIDEBAR_SCREENSHOTS,{recursive:true});await page.screenshot({path:join(process.env.SIDEBAR_SCREENSHOTS,`${name}-${width}-${zoom}.png`),fullPage:false});}};
 for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
  const viewport=cdp?{width:Math.round(width/zoom),height:Math.round(900/zoom)}:{width,height:900};await page.setViewportSize(viewport);
  if(cdp)await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:zoom,mobile:false});else await page.evaluate(value=>document.documentElement.style.zoom=String(value),zoom);
  await shown(inbox,false);await shown(tasks,false);await capture('empty',width,zoom);
  await composer.focus();await composer.evaluate(node=>node.setSelectionRange(3,9));source=await incoming();await addDecision();await shown(inbox,true);await shown(tasks,true);await observePending(source);
  assert.ok(await focused(),'Visible sidebars preserve active editor focus');assert.deepEqual(await composer.evaluate(node=>[node.selectionStart,node.selectionEnd]),[3,9],'Responsive opening retains the caret selection');
  for(const pane of [inbox,tasks]){const box=await pane.boundingBox();assert.ok(box&&box.width>=200&&box.height>100&&box.x>=0&&box.x+box.width<=viewport.width+1,'Actionable pane remains readable within the viewport');}
  const editor=await composer.boundingBox();assert.ok(editor&&editor.width>=100&&editor.height>0,'The active composer remains reachable beside automatic sidebars');
  for(const name of ['resize inbox','resize tasks']){const resize=page.getByRole('separator',{name,exact:true});await resize.focus();await resize.press('ArrowLeft');await resize.press('ArrowRight');}
  await capture('populated',width,zoom);
  await inboxToggle.click();await tasksToggle.click();await shown(inbox,false);await shown(tasks,false);await capture('manual',width,zoom);
  await resolveSource(source);await clearDecisions();await shown(inbox,false);await shown(tasks,false);
  await inboxToggle.click();await tasksToggle.click();source=await incoming();await addDecision();await observePending(source);await resolveSource(source);await clearDecisions();await shown(inbox,false);await shown(tasks,false);
 }
 assert.equal(await composer.inputValue(),'Preserved unsent sidebar draft');assert.ok((await api('/api/tasks')).every(task=>task.status==='waiting_for_human'),'Visibility never closes a task');
 await page.evaluate(()=>Object.defineProperty(Storage.prototype,'setItem',{configurable:true,value(){throw new DOMException('Persistence unavailable','QuotaExceededError');}}));
 await inboxToggle.click();await tasksToggle.click();await shown(inbox,true);await shown(tasks,true);await inboxToggle.click();await tasksToggle.click();await shown(inbox,false);await shown(tasks,false);
 assert.deepEqual(errors,[],'Manual controls remain usable when persistence is unavailable');
 console.log('Real daemon and browser verified automatic empty/arrival cycles, persisted manual collapse, manual empty-history access, restored-open emptiness, history scroll, drafts, focus and responsive controls.');
}catch(error){if(browser&&process.env.SIDEBAR_SCREENSHOTS){await mkdir(process.env.SIDEBAR_SCREENSHOTS,{recursive:true});const page=browser.contexts()[0]?.pages()[0];if(page)await page.screenshot({path:join(process.env.SIDEBAR_SCREENSHOTS,'failure.png')});}throw error;}
finally{await browser?.close();await stop();db?.close();await new Promise(done=>proxy.close(done));await rm(root,{recursive:true,force:true});}
