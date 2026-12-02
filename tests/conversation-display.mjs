import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {chromium} from 'playwright';
const base=process.env.TEST_URL||'http://127.0.0.1:3939';
const agent={id:'display-context',name:'Conversation display',backend:'codex',model:'fixture',status:'complete',updatedAt:1};
const source={...agent,id:'source-context',name:'Source context'};
const start=Date.parse('2026-02-12T09:24:10Z')/1000;
const entry=(id,kind,offset,text)=>({id,agentId:agent.id,kind,at:start+offset,text,detail:'',output:'',origin:''});
let timeline=[entry(1,'you',0,'Retain this source request.'),entry(2,'said',5,'The response remains available.')];
const browser=await chromium.launch();
const context=await browser.newContext({timezoneId:'UTC'}),page=await context.newPage({viewport:{width:1280,height:850}});
const writes=[],errors=[],metrics=[];
try{
 page.on('pageerror',error=>errors.push(String(error)));
 await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{constructor(){super();window.fixtureEvents=this;}close(){}};});
 await page.route('**/api/**',route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname,json=value=>route.fulfill({json:value});
  if(path==='/api/version')return route.continue();
  if(request.method()!=='GET'){writes.push(path);return json({});}
  if(path==='/api/state')return json({mode:'ask',agents:[agent,source],archived:[],messages:{},tasks:[],taskNotes:[],inbox:[],paneLinks:{},quoteThreads:[],tags:{},boards:[],sources:[],models:[],backends:[]});
  if(path==='/api/terminals'||path==='/api/browsers')return json([]);
  if(path==='/api/focus')return json({suggestions:[],feedback:{}});
  if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
  if(path==='/api/focus/agent')return json(source);
  if(path.startsWith('/api/agents/'))return json({agent:path.endsWith(source.id)?source:agent,timeline:path.endsWith(source.id)?[]:timeline,delivery:'start',hasEarlier:false});
  throw Error('Unexpected read '+path);
 });
 await page.goto(`${base}/?agent=${agent.id}`);
 const title=page.locator('[data-pane-title]'),composer=page.locator('[data-composer]');
 await title.waitFor();await composer.fill('Retained local draft.');
 for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
  await page.setViewportSize({width,height:850});
  await page.evaluate(value=>document.documentElement.style.zoom=String(value),zoom);
  for(const scale of [50,100,200,500]){
   await page.evaluate(value=>{document.documentElement.style.setProperty('--text-scale',String(value/100));document.documentElement.style.setProperty('--ui-scale',String(Math.min(1,value/100)));},scale);
   const result=await title.evaluate(node=>{
    const header=node.closest('[data-pane-header]'),status=header.querySelector('select[aria-label="model"]').parentElement;
    const font=element=>parseFloat(getComputedStyle(element).fontSize);
    return{title:font(node),status:font(status),model:font(status.querySelector('select')),overflow:document.documentElement.scrollWidth>innerWidth};
   });
   metrics.push({width,zoom,scale,...result});
   if(!process.env.DISPLAY_BASELINE){
    assert.ok(Math.abs(result.title-result.status)<.1,'Comparable header text shares one size');
    assert.ok(Math.abs(result.model-result.status)<.1,'Model inherits header typography once');
    assert.ok(!result.overflow,'Layout remains inside the viewport');
   }
   assert.equal(await composer.inputValue(),'Retained local draft.');
   if(scale===100&&process.env.DISPLAY_SCREENSHOTS){
    await mkdir(process.env.DISPLAY_SCREENSHOTS,{recursive:true});
    await page.screenshot({path:`${process.env.DISPLAY_SCREENSHOTS}/display-${width}-${zoom}.png`});
   }
  }
 }
 if(process.env.DISPLAY_SCREENSHOTS)await writeFile(`${process.env.DISPLAY_SCREENSHOTS}/metrics.json`,JSON.stringify(metrics,null,2));
 assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
 console.log(JSON.stringify({baseline:!!process.env.DISPLAY_BASELINE,checks:metrics.length,titleToStatus:metrics[0].title/metrics[0].status,draftsRetained:true,mutations:writes.length}));
}finally{await page.unrouteAll({behavior:'wait'});await browser.close();}
