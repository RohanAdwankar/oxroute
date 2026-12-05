import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {chromium} from 'playwright';
import {fixturePresentation} from './fixture-state.mjs';
const base=process.env.TEST_URL||'http://127.0.0.1:14779',out=process.env.TEST_OUTPUT;
assert.ok(out,'Private screenshot/evidence directory required');await mkdir(out,{recursive:true});
const version=(await readFile('.next/BUILD_ID','utf8')).trim();
const extension=await mkdtemp(resolve('.tmp/merge-zoom-'));await writeFile(join(extension,'manifest.json'),JSON.stringify({manifest_version:3,name:'Merge zoom fixture',version:'1.0',permissions:['tabs'],background:{service_worker:'worker.js'}}));await writeFile(join(extension,'worker.js'),'chrome.runtime.onInstalled.addListener(()=>{});');
const profile=await mkdtemp(resolve('.tmp/merge-profile-'));
const browser=await chromium.launchPersistentContext(profile,{headless:true,channel:'chromium',viewport:{width:1280,height:900},args:[`--disable-extensions-except=${extension}`,`--load-extension=${extension}`]});
const parent={id:'agent_parent',name:'Main investigation',backend:'codex',model:'fixture',status:'working',updatedAt:Date.now()/1000},child={...parent,id:'agent_child',name:'Branch investigation'};
const entry=(id,kind,text,detail='')=>({id,kind,text,detail,agentId:child.id,at:id,output:'',origin:''});
let intent=null,clicks=0;
const timeline=[entry(1,'forkedFrom','Forked from parent',parent.id),entry(2,'you','Compare the two designs'),entry(3,'commentary','Checking the final measurements')];
const snapshot=()=>({mode:'ask',defaultModel:'fixture',agents:[parent,child],archived:[],tasks:[],taskNotes:[],inbox:[],paneLinks:{[child.id]:parent.id},quoteThreads:[],tags:{},boards:[],messages:{},sources:[],models:[],backends:[{backend:'codex',fork:true,merge:true}]});
try{
 const page=browser.pages()[0],errors=[];page.on('pageerror',error=>errors.push(String(error)));
 await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{constructor(){super();window.fixtureEvents=this;}close(){}};localStorage.setItem('oxroute.inboxOpen','false');});
 await page.route('**/api/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname,json=value=>route.fulfill({json:value});
  if(path==='/api/client-failures')return json({});
  if(req.method()!=='GET'){
   assert.equal(path,'/api/merge');assert.equal(req.postDataJSON().agent,child.id);clicks++;
   intent={childId:child.id,parentId:parent.id,state:'queued',error:null};timeline.push(entry(4,'notice','Fork merge queued'));
   await json({agent:parent,queued:true});return;
  }
  if(path==='/api/version')return json({version});
  if(path==='/api/settings')return json(fixturePresentation);
  if(path==='/api/state')return json(snapshot());
  if(path.startsWith('/api/agents/')){const agent=path.endsWith(child.id)?child:parent;return json({agent,timeline:agent===child?timeline:[],delivery:'steer',forkMerge:agent===child?intent:null});}
  if(path==='/api/focus')return json({suggestions:[],feedback:{}});
  if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
  return json([]);
 });
 await page.goto(base+'/?agent='+parent.id);const panel=page.locator("[data-agent-panel]").last();
 await panel.waitFor();let button=panel.getByRole('button',{name:'merge into parent',exact:true});await button.waitFor();assert.equal(await button.isEnabled(),true,'An active fork must permit Merge');
 await button.click();await page.evaluate(()=>window.fixtureEvents.onmessage({data:JSON.stringify({type:'sync'})}));
 await panel.getByTitle('Merge queued',{exact:true}).waitFor();assert.equal(clicks,1);assert.equal(await panel.getByRole('button',{name:'merge into parent',exact:true}).isDisabled(),true);
 await panel.getByText('Fork merge queued',{exact:true}).waitFor();
 const worker=browser.serviceWorkers()[0]??await browser.waitForEvent('serviceworker');const cases=[];
 for(const width of [1280,500])for(const zoom of [.8,1,1.25]){
  await page.setViewportSize({width,height:900});await worker.evaluate(async factor=>{const tabs=await chrome.tabs.query({});const tab=tabs.find(tab=>tab.url?.startsWith('http://127.0.0.1:'));await chrome.tabs.setZoom(tab.id,factor);},zoom);
  await page.waitForFunction(zoom=>Math.abs(window.devicePixelRatio-zoom)<.02,zoom);
  const queued=panel.getByTitle('Merge queued',{exact:true});await queued.scrollIntoViewIfNeeded();const box=await queued.boundingBox(),viewport=await page.evaluate(()=>({width:innerWidth,height:innerHeight}));
  assert.ok(box&&box.x>=0&&box.x+box.width<=viewport.width+1&&box.y>=0&&box.y+box.height<=viewport.height+1,'Queued control must remain reachable');
  assert.equal(await queued.isDisabled(),true);await page.screenshot({path:join(out,`queued-${width}-${zoom}.png`)});cases.push({width,zoom,viewport,dpr:await page.evaluate(()=>devicePixelRatio)});
 }
 intent={...intent,state:'failed',error:'A descendant remains open'};timeline.push(entry(5,'notice','Fork merge failed: A descendant remains open'));await page.evaluate(()=>window.fixtureEvents.onmessage({data:JSON.stringify({type:'sync'})}));await panel.getByText('Fork merge failed: A descendant remains open',{exact:true}).waitFor();await page.screenshot({path:join(out,'failure-narrow.png')});
 intent={...intent,state:'done',error:null};timeline.push(entry(6,'mergedInto','Merged into parent',parent.id));child.status='complete';await page.evaluate(()=>window.fixtureEvents.onmessage({data:JSON.stringify({type:'sync'})}));await panel.getByText('Merged into parent',{exact:true}).waitFor();await page.screenshot({path:join(out,'success-narrow.png')});assert.deepEqual(errors,[]);
 await writeFile(join(out,'display.json'),JSON.stringify({passed:true,version,cases,clicks,queuedVisible:true,failureVisible:true,successVisible:true,errors},null,2));console.log(JSON.stringify({passed:true,cases:cases.length,clicks,version}));
}finally{await browser.close();}
