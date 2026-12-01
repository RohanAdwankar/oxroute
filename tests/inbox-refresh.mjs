import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {chromium} from 'playwright';
import {baseEnv} from './daemon-env.mjs';
assert.ok(process.env.TEST_URL && process.env.TEST_DAEMON);
await mkdir(resolve('.tmp'),{recursive:true});const root=await mkdtemp(resolve('.tmp/inbox-refresh-'));
const reserve=createServer();await new Promise(done=>reserve.listen(0,'127.0.0.1',done));const port=reserve.address().port;await new Promise(done=>reserve.close(done));
const native=`http://127.0.0.1:${port}`,config=join(root,'config.toml');
await writeFile(config,`owner="fixture"\nlisten="127.0.0.1:${port}"\nworkspace=${JSON.stringify(root)}\n[limits]\nmin_free_bytes=0\n[paths]\ndatabase=${JSON.stringify(join(root,'state.sqlite3'))}\nartifacts=${JSON.stringify(join(root,'artifacts'))}\nattachments=${JSON.stringify(join(root,'attachments'))}\n`);
const daemon=spawn(process.env.TEST_DAEMON,[],{stdio:['ignore','ignore','inherit'],env:{...baseEnv,OXROUTE_CONFIG:config,CODEX_HOME:join(root,'codex'),OXROUTE_CODEX_URL:'ws://127.0.0.1:9',OXROUTE_CODEX_CLI:'/bin/false'}});
const pause=ms=>new Promise(done=>setTimeout(done,ms));
const until=async(check,label)=>{for(let n=0;n<200;n++){if(await check())return;await pause(50);}assert.fail(label);};
let browser,release;
try{
 await until(async()=>{try{return(await fetch(native+'/api/health')).ok;}catch{return false;}},'Disposable daemon readiness');
 const version=(await(await fetch(process.env.TEST_URL+'/api/version')).json()).version;
 const agent={id:'source-owner',name:'Source investigation',backend:'codex',model:'fixture',status:'complete',updatedAt:1};
 const task={id:'independent-task',text:'Inspect unrelated evidence',agentId:agent.id,status:'incomplete',parentTaskId:'',blockedByTaskId:'',position:0,images:[],createdAt:1,updatedAt:1};
 const item=index=>({signal:{id:'source-'+index,source:'slack-inbox',conversation:'thread-'+index,threadKey:'thread-'+index,externalId:'message-'+index,author:'',label:'Source '+index,text:'Read-only source context '+index,attachments:[],at:10+index,root:true},revision:1,contextRevision:1,state:'waiting',outcome:'',agentIds:[],suggested:null,recommendation:null,review:{revision:1,state:'unreviewed',reason:'',draft:'Retained source draft',resolvedBy:null}});
 const state={mode:'ask',defaultModel:agent.model,agents:[agent],archived:[],tasks:[task],taskNotes:[],inbox:[item(0)],inboxConnectors:[{source:'slack-inbox',configured:true,lastSync:1,partial:true,error:'History coverage incomplete'}],paneLinks:{},tags:{},boards:[],messages:{},sources:[],models:[],backends:[]};
 const requests=[],errors=[];let refreshes=0,fail=false;
 browser=await chromium.launch();const page=await browser.newPage({viewport:{width:1280,height:900}});
 page.on('pageerror',error=>errors.push(String(error)));
 await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};localStorage.setItem('oxroute.inboxOpen','true');localStorage.setItem('oxroute.tasks','true');sessionStorage.setItem('oxroute.windowTasks','false');});
 await page.route('**/api/**',async route=>{
  const request=route.request(),path=new URL(request.url()).pathname,json=value=>route.fulfill({json:value});
  if(path==='/api/client-failures')return json({});
  if(path.startsWith('/api/routing-recommendations/'))return json(null);
  if(path==='/api/inbox/refresh'){
   requests.push({path,method:request.method()});refreshes++;assert.equal(request.method(),'POST');
   if(fail)return route.fulfill({status:503,json:{error:'Inbox refresh unavailable'}});
   const response=await fetch(native+path,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
   assert.ok(response.ok);const result=await response.json();assert.equal(result.connectors.length,2);
   await new Promise(done=>{release=done;});state.inbox=[...state.inbox,item(refreshes)];return json(result);
  }
  if(request.method()!=='GET'){
   requests.push({path,method:request.method()});assert.equal(path,'/api/tasks/'+task.id);assert.equal(request.method(),'PUT');Object.assign(task,request.postDataJSON());return json(task);
  }
  if(path==='/api/version')return json({version});if(path==='/api/state')return json(state);
  if(path==='/api/tasks')return json(state.tasks);
  if(path.startsWith('/api/intake/'))return json(state.inbox.find(item=>path.endsWith(item.signal.id)));
  if(path.startsWith('/api/agents/'))return json({agent,timeline:[],delivery:'start'});
  if(path==='/api/focus/agent')return json(agent);
  if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
  if(path==='/api/focus')return json({suggestions:[],feedback:{}});return json([]);
 });
 await page.goto(process.env.TEST_URL+'/?agent='+agent.id);
 await page.locator('[data-inbox-header]').waitFor();
 const refresh=page.getByRole('button',{name:'Refresh inbox',exact:true});assert.equal(await refresh.count(),1,'Inbox must expose an accessible refresh action');await refresh.waitFor();
 assert.equal(await page.getByText('Slack · partial sync',{exact:true}).count(),0);
 assert.ok((await refresh.getAttribute('title')).includes('History coverage incomplete'),'Source metadata remains available');
 await refresh.click();await until(()=>Boolean(release),'Refresh did not invoke the collection endpoint');
 assert.equal(await refresh.isDisabled(),true);assert.equal(await refresh.getAttribute('aria-busy'),'true');
 const taskRow=page.locator('[data-task-row]').filter({hasText:task.text});await taskRow.waitFor();
 const status=taskRow.getByRole('combobox',{name:'status for '+task.text});assert.equal(await status.isEnabled(),true);
 await status.selectOption('done');const note=taskRow.locator('input[placeholder^="Why "]');await note.fill('Prepared independently');await note.press('Enter');
 await until(()=>task.status==='done','Unrelated task editing froze during inbox refresh');
 const composer=page.locator('[data-composer]').first();await composer.fill('Retained independent draft');assert.equal(await composer.inputValue(),'Retained independent draft');
 assert.equal(await refresh.isDisabled(),true);assert.equal(refreshes,1);
 release();release=null;await page.getByText('Source 1',{exact:true}).waitFor();await until(async()=>!await refresh.isDisabled(),'Refresh did not settle');
 assert.equal(task.status,'done');assert.equal(await composer.inputValue(),'Retained independent draft');assert.equal(state.inbox[0].review.draft,'Retained source draft');
 await page.getByRole('button',{name:'Show or hide tasks',exact:true}).click();
 const cdp=await page.context().newCDPSession(page);
 for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
  const viewport={width:Math.round(width/zoom),height:Math.round(900/zoom)};await page.setViewportSize(viewport);await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:zoom,mobile:false});
  await refresh.scrollIntoViewIfNeeded();const box=await refresh.boundingBox();assert.ok(box&&box.x>=0&&box.y>=0&&box.x+box.width<=viewport.width+.1,'Refresh must remain reachable');
  assert.equal(await refresh.isEnabled(),true);
  if(process.env.REFRESH_SCREENSHOTS){await mkdir(process.env.REFRESH_SCREENSHOTS,{recursive:true});await page.screenshot({path:process.env.REFRESH_SCREENSHOTS+`/refresh-${width}-${zoom}.png`});}
 }
 await page.setViewportSize({width:1280,height:900});await cdp.send('Emulation.clearDeviceMetricsOverride');
 fail=true;await refresh.focus();await refresh.press('Enter');await page.getByText('Inbox refresh unavailable',{exact:true}).waitFor();await until(async()=>!await refresh.isDisabled(),'Failed refresh left its control stuck');
 assert.equal(task.status,'done');assert.equal(state.inbox.length,2);assert.equal(refreshes,2);assert.deepEqual(errors,[]);
 assert.deepEqual(requests.map(request=>request.path),['/api/inbox/refresh','/api/tasks/'+task.id,'/api/inbox/refresh']);
 console.log('Inbox refresh invokes the real local endpoint, removes visible sync text, retains metadata/drafts/navigation, permits independent task edits while loading, recovers from failure and remains reachable in six desktop/narrow zoom views.');
}finally{
 release?.();if(browser)await browser.close();daemon.kill('SIGTERM');if(daemon.exitCode===null)await new Promise(done=>daemon.once('exit',done));await rm(root,{recursive:true,force:true});
}
