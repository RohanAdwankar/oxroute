import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {fixturePresentation} from './fixture-state.mjs';
const base=process.env.TEST_URL||'http://127.0.0.1:3939',version=(await(await fetch(base+'/api/version')).json()).version;
const agent={id:'source-owner',name:'Source investigation',backend:'codex',model:'fixture',status:'complete',updatedAt:1};
const focus={...agent,id:'coordinator',name:'Focus'};
const items=[0,1].map(index=>({signal:{id:'source-'+index,source:'outlook-inbox',conversation:'source-thread-'+index,threadKey:'thread-'+index,externalId:'message-'+index,author:'',label:'Source '+index,text:'Retain the source conversation and its history.',attachments:[],at:10+index,root:true},revision:1,contextRevision:1,state:'waiting',outcome:'',agentIds:[],suggested:null,recommendation:{action:'discard',agentIds:[],reason:'No further action is needed.'},review:{revision:1,state:'unreviewed',reason:'',draft:null,resolvedBy:null}}));
const state={mode:'ask',defaultModel:agent.model,agents:[agent,focus],focusAgentId:focus.id,presentation:fixturePresentation.state,archived:[],tasks:[],taskNotes:[],inbox:items,paneLinks:{},tags:{},boards:[],messages:{},sources:[],models:[],backends:[]};
const browser=await chromium.launch();
try{
 const page=await browser.newPage({viewport:{width:1280,height:900}}),mutations=[],errors=[];
 page.on('pageerror',error=>errors.push(String(error)));
 await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};localStorage.setItem('oxroute.inboxOpen','true');});
 await page.route('**/api/**',async route=>{
  const request=route.request(),path=new URL(request.url()).pathname,json=value=>route.fulfill({json:value});
  if(path==='/api/client-failures')return json({});
  if(path==='/api/settings')return json(fixturePresentation);
  if(path==='/api/focus/agent')return json(focus);
  if(path.startsWith('/api/routing-recommendations/'))return json(items.find(item=>path.endsWith(item.signal.id))?.recommendation??null);
  if(request.method()!=='GET'){
   mutations.push({path,body:request.postDataJSON()});assert.equal(path,'/api/route');
   const body=request.postDataJSON();assert.equal(body.action,'discard');
   state.inbox=state.inbox.filter(item=>item.signal.id!==body.signal);return json(state);
  }
  if(path==='/api/version')return json({version});if(path==='/api/state')return json(state);
  if(path.startsWith('/api/intake/'))return json(items.find(item=>path.endsWith(item.signal.id)));
  if(path.startsWith('/api/agents/'))return json({agent:state.agents.find(agent=>path.endsWith(agent.id)),timeline:[],delivery:'start'});
  if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
  if(path==='/api/focus')return json({suggestions:[],feedback:{}});return json([]);
 });
 await page.goto(base);const cdp=await page.context().newCDPSession(page);
 for(const [index,item] of items.entries()){
  if(index>0&&!await page.locator('[data-inbox-item]').count())await page.getByRole('button',{name:'Show or hide the inbox',exact:true}).click();
  await page.locator('[data-inbox-item]').filter({has:page.getByText('Source '+index,{exact:true})}).getByRole('button',{name:'Open Inbox item',exact:true}).click();
  await page.getByText('Dismiss',{exact:true}).waitFor();const dismiss=page.getByRole('button',{name:'Dismiss',exact:true});
  assert.equal(await dismiss.count(),1,'Recommended dismissal must be an interactive action');
  if(index===0)for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
   const viewport={width:Math.round(width/zoom),height:Math.round(900/zoom)};await page.setViewportSize(viewport);await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:zoom,mobile:false});
   await dismiss.scrollIntoViewIfNeeded();assert.equal(await dismiss.isEnabled(),true);const box=await dismiss.boundingBox();assert.ok(box&&box.x>=0&&box.x+box.width<=viewport.width+.1,'Dismiss fits viewport');
   if(process.env.DISMISS_SCREENSHOTS){await mkdir(process.env.DISMISS_SCREENSHOTS,{recursive:true});await page.screenshot({path:process.env.DISMISS_SCREENSHOTS+'/dismiss-'+width+'-'+zoom+'.png'});}
  }
  await page.setViewportSize({width:1280,height:900});await cdp.send('Emulation.clearDeviceMetricsOverride');
  if(index===0)for(const scale of [200,500]){
   await page.keyboard.press('Control+0');for(let step=100;step<scale;step+=10)await page.keyboard.press('Control+=');
   await dismiss.scrollIntoViewIfNeeded();const box=await dismiss.boundingBox();assert.ok(box&&box.x>=0&&box.x+box.width<=1280.1,'Dismiss remains reachable with enlarged app text');
   if(process.env.DISMISS_SCREENSHOTS)await page.screenshot({path:process.env.DISMISS_SCREENSHOTS+'/dismiss-text-'+scale+'.png'});
  }
  await page.keyboard.press('Control+0');
  if(index===0)await dismiss.click();else{await dismiss.focus();await page.keyboard.press('Enter');}
  await page.locator('[data-inbox-item]').filter({has:page.getByText('Source '+index,{exact:true})}).waitFor({state:'detached'});
  assert.equal(mutations.at(-1).body.signal,item.signal.id);
 }
 assert.equal(mutations.length,2);assert.deepEqual(state.tasks,[]);assert.deepEqual(state.agents.map(agent=>agent.id),[agent.id,focus.id]);assert.deepEqual(errors,[]);
 console.log('Recommended Dismiss supports pointer and keyboard activation, exact-source action and six desktop/narrow zoom views without task or conversation mutation.');
}finally{await browser.close();}
