// Geometry coverage uses zoom-equivalent viewports; native zoom is reviewed separately.
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';

const base=process.env.TEST_URL??'http://127.0.0.1:3939';
const {version}=await(await fetch(base+'/api/version')).json();
const agent={id:'layout-source',name:'Active investigation',backend:'codex',model:'fixture',status:'complete',updatedAt:1};
const task={id:'layout-task',text:'Retain source context',agentId:agent.id,status:'incomplete',images:[],createdAt:1,updatedAt:1};
const inbox=[{signal:{id:'layout-incoming',source:'fixture',conversation:'source',label:'Incoming request',text:'Compare the retained measurements.',at:1,attachments:[]},state:'waiting',outcome:'',agentIds:[],suggested:null}];
const state={mode:'ask',agents:[agent],archived:[],tasks:[task],taskNotes:[],messages:{},inbox,paneLinks:{},tags:{},boards:[],sources:[],models:[],backends:[]};
const directory=process.env.TOPOLOGY_EVIDENCE;
if(directory)await mkdir(directory,{recursive:true});
const browser=await chromium.launch(),cases=[],errors=[],writes=[];
try{
 for(const {width,height=900,zoom,scale=100,inboxWidth=340,taskWidth=150} of [
  ...[1280,390].flatMap(width=>[.8,1,1.25].map(zoom=>({width,zoom}))),
  {width:3414,height:2168,zoom:5,scale:25,inboxWidth:227,taskWidth:61},
 ]){
  const page=await browser.newPage({viewport:{width:Math.floor(width/zoom),height:Math.floor(height/zoom)},deviceScaleFactor:zoom});
  page.on('pageerror',error=>errors.push(error.stack??String(error)));
  await page.addInitScript(({scale,inboxWidth,taskWidth})=>{
   window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};
   localStorage.setItem('oxroute.tasks','true');localStorage.setItem('oxroute.textScale',String(scale));
   localStorage.setItem('oxroute.inboxWidth',String(inboxWidth));localStorage.setItem('oxroute.taskWidth',String(taskWidth));
  },{scale,inboxWidth,taskWidth});
  await page.route('**/api/**',route=>{
   const request=route.request(),path=new URL(request.url()).pathname,json=value=>route.fulfill({json:value});
   if(request.method()!=='GET'){writes.push(path);return route.abort();}
   if(path==='/api/version')return json({version});
   if(path==='/api/gmail-access')return json({requests:[],grants:{}});
   if(path==='/api/state')return json(state);
   if(path.startsWith('/api/agents/'))return json({agent,timeline:[{id:1,agentId:agent.id,kind:'said',text:'Retained conversation context.',at:1,detail:''}],delivery:'start'});
   if(path==='/api/focus/agent')return json(agent);
   if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
   return json([]);
  });
  await page.goto(base+'/?agent='+agent.id);
  const root=page.locator('[data-task-drag-layout],[data-automatic-sidebars]'),composer=page.locator('[data-composer]').first();
  await composer.waitFor();
  const openInbox=async()=>{if(!await page.getByRole('button',{name:'collapse inbox',exact:true}).count())await page.getByRole('button',{name:'Show or hide the inbox',exact:true}).click();await page.getByRole('button',{name:'collapse inbox',exact:true}).waitFor();};
  await openInbox();
  const taskPane=page.locator('[data-task-pane]');
  if(await taskPane.getAttribute('aria-hidden')==='true')await page.getByRole('button',{name:'Show or hide tasks',exact:true}).click();
  await root.evaluate(node=>Promise.all(node.getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{}))));
  await composer.fill('Preserved unsent layout draft');
  const compact=width/zoom<=700*Math.min(1,scale/100);
  const geometry=await root.evaluate(node=>({direction:getComputedStyle(node).flexDirection,height:node.clientHeight,children:[...node.children].map(child=>{const box=child.getBoundingClientRect();return{x:box.x,y:box.y,width:box.width,height:box.height,workspace:child.hasAttribute('data-pane-zoomed')||child.hasAttribute('data-routing-background')};})}));
  assert.equal(geometry.direction,compact?'column':'row');
  const workspace=geometry.children.find(child=>child.workspace);assert.ok(workspace&&workspace.height>=geometry.height*.49,'Both sidebars leave a usable conversation');
  const bounds=await composer.boundingBox();assert.ok(bounds.width>20&&bounds.height>0,'The draft composer remains visible');
  for(const name of ['resize inbox','resize tasks']){
   const separator=page.getByRole('separator',{name,exact:true});const box=await separator.boundingBox();assert.ok(box.height>0,'Every sidebar resize handle remains reachable');
   await separator.focus();await page.keyboard.press('ArrowLeft');await page.keyboard.press('ArrowRight');
  }
  assert.equal(await composer.inputValue(),'Preserved unsent layout draft');
  await page.reload();await composer.waitFor();await openInbox();
  await root.evaluate(node=>Promise.all(node.getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{}))));
  assert.equal(await composer.inputValue(),'Preserved unsent layout draft','Reload restores the unsent draft');
  assert.equal(await page.evaluate(()=>localStorage.getItem('oxroute.textScale')),String(scale),'Responsive layout never changes preferences');
  cases.push({width,height,zoom,scale,compact,geometry});
  if(directory)await page.screenshot({path:join(directory,`topology-${width}-${zoom}.png`)});
  await page.close();
 }
 assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
 if(directory)await writeFile(join(directory,'result.json'),JSON.stringify({cases,errors,writes},null,2)+'\n');
 console.log('Seven three-pane responsive footprints preserve the conversation, sidebar resizing and restored draft.');
}catch(error){if(directory){const page=browser.contexts().at(-1)?.pages().at(-1);if(page){await page.screenshot({path:join(directory,'failure.png')});await writeFile(join(directory,'failure.json'),JSON.stringify({errors,writes,url:page.url(),buttons:await page.getByRole('button').evaluateAll(nodes=>nodes.slice(0,12).map(node=>node.getAttribute('aria-label')))},null,2));}}throw error;}finally{await browser.close();}
