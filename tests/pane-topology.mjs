// Exercise browser zoom itself; viewport and device scale do not reproduce its layout behavior.
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,writeFile,rm,statfs} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {fileDigest} from '../deploy/layout-evidence.mjs';
import {availableMemory} from '../deploy/frontend-artifact.mjs';

const base=process.env.TEST_URL??'http://127.0.0.1:3939';
const {version}=await(await fetch(base+'/api/version')).json();
const agent={id:'layout-source',name:'Active investigation',backend:'codex',model:'fixture',status:'complete',updatedAt:1};
const task={id:'layout-task',text:'Retain source context',agentId:agent.id,status:'incomplete',images:[],createdAt:1,updatedAt:1};
const inbox=[{signal:{id:'layout-incoming',source:'fixture',conversation:'source',label:'Incoming request',text:'Compare the retained measurements.',at:1,attachments:[]},state:'waiting',outcome:'',agentIds:[],suggested:null}];
const state={mode:'ask',agents:[agent,{...agent,id:'layout-context',name:'Reference context'}],archived:[],tasks:[task],taskNotes:[],messages:{},inbox,paneLinks:{},tags:{},boards:[],sources:[],models:[],backends:[]};
const artifactPath=process.env.TOPOLOGY_ARTIFACT;
const artifact=artifactPath?JSON.parse(await readFile(artifactPath,'utf8')):undefined;
if(artifact){assert.equal(artifact.version,version);assert.equal(artifact.payloadSha256,await fileDigest(artifactPath.replace(/\.json$/,'')));}
const directory=process.env.TOPOLOGY_EVIDENCE??await mkdtemp(join(process.env.TMPDIR??'/tmp','layout-evidence-'));
await mkdir(directory,{recursive:true});
const disk=await statfs(directory),shm=await statfs('/dev/shm'),memory=await availableMemory();
assert.ok(disk.bavail*disk.bsize>96*1024*1024&&shm.bavail*shm.bsize>256*1024*1024&&memory>1792*1024*1024,'Browser validation requires service headroom');
const profile=await mkdtemp(join(directory,'profile-')),extension=join(profile,'extension');await mkdir(extension);
await writeFile(join(extension,'manifest.json'),JSON.stringify({manifest_version:3,name:'Layout Validation',version:'1.0',permissions:['tabs'],background:{service_worker:'worker.js'}}));
await writeFile(join(extension,'worker.js'),'chrome.runtime.onInstalled.addListener(()=>{});');
let browser;const cases=[],errors=[],writes=[],external=[];
try{
 browser=await chromium.launchPersistentContext(join(profile,'browser'),{channel:'chromium',headless:true,executablePath:process.env.TEST_CHROMIUM_EXECUTABLE,args:['--disable-dev-shm-usage','--disk-cache-size=1048576','--media-cache-size=1',`--disable-extensions-except=${extension}`,`--load-extension=${extension}`]});
 const worker=browser.serviceWorkers()[0]??await browser.waitForEvent('serviceworker');
 await browser.route('**/*',route=>{const url=new URL(route.request().url());if(['http:','https:'].includes(url.protocol)&&url.origin!==new URL(base).origin){external.push(url.origin);return route.abort();}return route.continue();});
 await browser.routeWebSocket('**/*',socket=>socket.close());
 for(const {width,height=900,zoom,scale=100,inboxWidth=340,taskWidth=150} of [
  ...[1280,390].flatMap(width=>[.8,1,1.25].map(zoom=>({width,zoom}))),
  {width:3000,height:1800,zoom:5,scale:25,inboxWidth:220,taskWidth:70},
 ]){
  const page=await browser.newPage();await page.setViewportSize({width,height});
  page.on('pageerror',error=>errors.push(error.stack??String(error)));
  await page.addInitScript(({scale,inboxWidth,taskWidth,caseId})=>{
   window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};
   if(sessionStorage.getItem('layout-validation-case')!==caseId){
    localStorage.setItem('oxroute.tasks','true');localStorage.setItem('oxroute.textScale',String(scale));
    localStorage.setItem('oxroute.inboxWidth',String(inboxWidth));localStorage.setItem('oxroute.taskWidth',String(taskWidth));
    sessionStorage.setItem('layout-validation-case',caseId);
   }
  },{scale,inboxWidth,taskWidth,caseId:`${width}-${height}-${zoom}-${scale}`});
  await page.route('**/api/**',route=>{
   const request=route.request(),path=new URL(request.url()).pathname,json=value=>route.fulfill({json:value});
   if(request.method()!=='GET'){writes.push(path);return route.abort();}
   if(path==='/api/version')return json({version});
   if(path==='/api/gmail-access')return json({requests:[],grants:{}});
   if(path==='/api/state')return json(state);
   if(path.startsWith('/api/agents/'))return json({agent,timeline:Array.from({length:60},(_,index)=>({id:index+1,agentId:agent.id,kind:'said',text:'Retained conversation context. '.repeat(12),at:index+1,detail:''})),delivery:'start'});
   if(path==='/api/focus/agent')return json(agent);
   if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
   return json([]);
  });
  await page.goto(base+'/?agent='+agent.id);
  const actualZoom=await worker.evaluate(async({base,zoom})=>{const tab=(await chrome.tabs.query({})).find(tab=>tab.url?.startsWith(base));if(!tab?.id)throw Error('Validation tab unavailable');await chrome.tabs.setZoom(tab.id,zoom);return chrome.tabs.getZoom(tab.id);},{base,zoom});
  assert.ok(Math.abs(actualZoom-zoom)<1e-9,'Requested native zoom was not applied');
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  const root=page.locator('[data-task-drag-layout],[data-automatic-sidebars]'),composer=page.locator('[data-composer]').first();
  await composer.waitFor();
  const openInbox=async()=>{if(!await page.getByRole('button',{name:'collapse inbox',exact:true}).count())await page.getByRole('button',{name:'Show or hide the inbox',exact:true}).click();await page.getByRole('button',{name:'collapse inbox',exact:true}).waitFor();};
  await openInbox();
  const taskPane=page.locator('[data-task-pane]');
  if(await taskPane.getAttribute('aria-hidden')==='true')await page.getByRole('button',{name:'Show or hide tasks',exact:true}).click();
  await root.evaluate(node=>Promise.all(node.getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{}))));
  assert.ok(await taskPane.getByText(task.text,{exact:true}).isVisible(),'The initial task pane contains the retained task');
  assert.ok(await page.locator('[data-inbox-pane]').getByText(inbox[0].signal.text,{exact:true}).isVisible(),'The inbox contains the retained source request');
  await composer.fill('Preserved unsent layout draft');
  const innerWidth=await page.evaluate(()=>window.innerWidth),compact=innerWidth<=700*Math.min(1,scale/100);
  const geometry=await root.evaluate(node=>({direction:getComputedStyle(node).flexDirection,height:node.clientHeight,children:[...node.children].map(child=>{const box=child.getBoundingClientRect();return{x:box.x,y:box.y,width:box.width,height:box.height,workspace:child.hasAttribute('data-pane-zoomed')||child.hasAttribute('data-routing-background')};})}));
  assert.equal(geometry.direction,compact?'column':'row');
  const workspace=geometry.children.find(child=>child.workspace);assert.ok(workspace&&workspace.height>=geometry.height*.49,'Both sidebars leave a usable conversation');
  const bounds=await composer.boundingBox();assert.ok(bounds.width>20&&bounds.height>0,'The draft composer remains visible');
  const transcript=page.locator('[data-transcript]').first();
  assert.ok(await transcript.evaluate(node=>{node.scrollTop=node.scrollHeight;return node.scrollHeight>node.clientHeight&&node.scrollTop>0;}),'Conversation history scrolls inside the pane');
  const trigger=page.getByRole('button',{name:'Add panes',exact:true}).first();await trigger.click();
  const menu=page.getByRole('group',{name:'Visible agents',exact:true});await menu.waitFor();
  const choices=await menu.getByRole('checkbox').count();assert.ok(choices>=2);
  const filter=menu.getByLabel('Filter agents',{exact:true});await filter.fill('unmatched validation context');assert.equal(await menu.getByRole('checkbox').count(),0);await filter.fill('');assert.equal(await menu.getByRole('checkbox').count(),choices);
  for(const name of ['New browser','New terminal','New follow terminal'])assert.ok(await menu.getByRole('button',{name,exact:true}).isVisible());
  await page.keyboard.press('Escape');await menu.waitFor({state:'hidden'});assert.equal(await trigger.getAttribute('aria-label'),'Add panes');assert.ok(await trigger.evaluate(node=>node===document.activeElement));
  for(const [name,key] of [['resize inbox','oxroute.inboxWidth'],['resize tasks','oxroute.taskWidth']]){
   const separator=page.getByRole('separator',{name,exact:true});const box=await separator.boundingBox();assert.ok(box.height>0,'Every sidebar resize handle remains reachable');
   const before=await page.evaluate(key=>localStorage.getItem(key),key);
   await separator.focus();const widths=[];
   for(const direction of ['ArrowLeft','ArrowRight']){await page.keyboard.press(direction);widths.push(await page.evaluate(key=>localStorage.getItem(key),key));}
   assert.ok(widths.some(width=>width!==before),'A permitted resize direction changes the owning saved width');
  }
  assert.equal(await composer.inputValue(),'Preserved unsent layout draft');
  const savedWidths=await page.evaluate(()=>[localStorage.getItem('oxroute.inboxWidth'),localStorage.getItem('oxroute.taskWidth')]);
  const taskVisibleAfterResize=await taskPane.getByText(task.text,{exact:true}).isVisible();
  if(!taskVisibleAfterResize)assert.ok(await taskPane.locator('[data-task-rail]').isVisible(),'A deliberately collapsed task pane retains its rail');
  await page.reload();await composer.waitFor();await openInbox();
  await root.evaluate(node=>Promise.all(node.getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{}))));
  assert.equal(await composer.inputValue(),'Preserved unsent layout draft','Reload restores the unsent draft');
  assert.equal(await page.evaluate(()=>localStorage.getItem('oxroute.textScale')),String(scale),'Responsive layout never changes preferences');
  assert.deepEqual(await page.evaluate(()=>[localStorage.getItem('oxroute.inboxWidth'),localStorage.getItem('oxroute.taskWidth')]),savedWidths,'Reload restores sidebar widths');
  assert.equal(await taskPane.getByText(task.text,{exact:true}).isVisible(),taskVisibleAfterResize,'Reload preserves the chosen expanded or collapsed task state');
  if(!taskVisibleAfterResize)assert.ok(await taskPane.locator('[data-task-rail]').isVisible());
  const taskBounds=await taskPane.boundingBox();assert.ok(taskBounds.width>0&&taskBounds.height>0,'The chosen task state remains reachable');
  const screenshot=`topology-${width}-${zoom}.png`;await page.screenshot({path:join(directory,screenshot)});
  cases.push({width,height,zoom,actualZoom,innerWidth,scale,compact,geometry,savedWidths,taskVisibleAfterResize,taskBounds,screenshot,screenshotSha256:await fileDigest(join(directory,screenshot)),coverage:{panes:true,scroll:true,composer:true,menus:true,resize:true,reload:true}});
  await page.close();
 }
 assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);assert.deepEqual(external,[]);
 await writeFile(join(directory,'result.json'),JSON.stringify({status:'passed',nativeZoom:true,version,artifact,cases,errors,writes,external},null,2)+'\n');
 console.log('Seven native-browser-zoom cases preserve populated panes, history scrolling, menus, resizing and restored drafts.');
}catch(error){const page=browser?.pages().at(-1);if(page){await page.screenshot({path:join(directory,'failure.png')});await writeFile(join(directory,'failure.json'),JSON.stringify({errors,writes,url:page.url(),error:String(error)},null,2));}throw error;}finally{if(browser)await browser.close();await rm(profile,{recursive:true,force:true});}
