import assert from 'node:assert/strict';
import {fixturePresentation} from './fixture-state.mjs';
import {mkdir,writeFile} from 'node:fs/promises';
import {chromium,webkit} from 'playwright';
const base=process.env.TEST_URL||'http://127.0.0.1:3939';
const agent={id:'display-context',name:'Conversation display',backend:'codex',model:'fixture',status:'complete',updatedAt:1};
const source={...agent,id:'source-context',name:'Source context'};
const start=Date.parse('2026-02-12T09:24:10Z')/1000;
const entry=(id,kind,offset,text)=>({id,agentId:agent.id,kind,at:start+offset,text,detail:'',output:'',origin:''});
let hasEarlier=false;
const timeline=[
 entry(10,'you',0,'Retain this source request.'),entry(20,'said',5,'The response remains available.'),
 {...entry(30,'worked',10,'Command'),detail:'printf first',output:'First source output.'},
 {...entry(40,'worked',15,'Command'),detail:'printf second',output:'Second source output.'},
 entry(50,'said',20,'A response in the same minute.'),
 {...entry(60,'coordination',25,'Complete internal source content.'),origin:source.id},
 entry(70,'notice',60,'Another displayed minute.'),entry(80,'said',86460,'The same clock minute on the next day.'),
 {...entry(90,'worked',86530,'Command'),detail:'printf next',output:'Later source output.'},
 {...entry(100,'worked',86590,'Command'),detail:'printf last',output:'Last source output.'},
 entry(110,'said',86595,'Response after collapsed activity.'),
];
const engine={chromium,webkit}[process.env.TEST_BROWSER??'chromium'];
assert.ok(engine,'Choose a supported browser engine');
const minimumFont=Number(process.env.TEST_MINIMUM_FONT_SIZE??0);
assert.ok(Number.isInteger(minimumFont)&&minimumFont>=0&&minimumFont<=40);
assert.ok(!minimumFont||engine===chromium,'Minimum font emulation requires Chromium');
const browser=await engine.launch(minimumFont?{args:[`--blink-settings=minimumFontSize=${minimumFont},minimumLogicalFontSize=${minimumFont}`]}:process.env.WEBKIT_EXECUTABLE?{executablePath:process.env.WEBKIT_EXECUTABLE}:{});
const context=await browser.newContext({timezoneId:'UTC'}),page=await context.newPage({viewport:{width:1280,height:850}});
const writes=[],errors=[],metrics=[];
try{
 page.on('pageerror',error=>errors.push(String(error)));
 await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{constructor(){super();window.fixtureEvents=this;}close(){}};});
 await page.route('**/api/**',route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname,json=value=>route.fulfill({json:value});
  if(path==='/api/version')return route.continue();
  if(path==='/api/settings')return json(fixturePresentation);
  if(request.method()!=='GET'){writes.push(path);return json({});}
  if(path==='/api/state')return json({mode:'ask',agents:[agent,source],archived:[],messages:{},tasks:[],taskNotes:[],inbox:[],paneLinks:{},quoteThreads:[],tags:{},boards:[],sources:[],models:[],backends:[]});
  if(path==='/api/terminals'||path==='/api/browsers')return json([]);
  if(path==='/api/focus')return json({suggestions:[],feedback:{}});
  if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
  if(path==='/api/focus/agent')return json(source);
  if(path.startsWith('/api/agents/')){
   const earlier=url.searchParams.has('before');
   return json({agent:path.endsWith(source.id)?source:agent,timeline:path.endsWith(source.id)?[]:earlier?[entry(5,'you',-5,'An earlier source in the same minute.')]:timeline,delivery:'start',hasEarlier:hasEarlier&&!earlier});
  }
  throw Error('Unexpected read '+path);
 });
 await page.goto(`${base}/?agent=${agent.id}`);
 const title=page.locator('[data-pane-title]'),composer=page.locator('[data-composer]');
 await title.waitFor();await composer.fill('Retained local draft.');
 const displayed=()=>page.locator('time[data-time-visible="true"] > span').evaluateAll(nodes=>nodes.filter(node=>node.getClientRects().length>0).map(node=>node.textContent));
 const collapsed=['09:24','09:25','09:25','09:27'];
 assert.deepEqual(await displayed(),collapsed,'Only displayed date/minute boundaries are labeled');
 const group=page.getByText('2 tool calls',{exact:true}).nth(1).locator('..');
 await group.click();
 await page.getByText('Later source output.',{exact:true}).waitFor();
 assert.deepEqual(await displayed(),['09:24','09:25','09:25','09:26','09:27'],'Expanded source calls compare their own chronology');
 assert.equal(await page.locator('[data-entry="90"] time').getAttribute('datetime'),new Date((start+86530)*1000).toISOString());
 await group.click();await group.locator('time').waitFor();assert.deepEqual(await displayed(),collapsed);
 const times=page.locator('time[data-message-time]');
 for(const time of await times.all())assert.ok((await time.getAttribute('title')).includes('2026'),'Precise source date/time remains accessible');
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
   assert.ok(Math.abs(result.title-result.status)<.1,'Comparable header text shares one size');
   assert.ok(Math.abs(result.model-result.status)<.1,'Model inherits header typography once');
   assert.ok(!result.overflow,'Layout remains inside the viewport');
   await page.evaluate(()=>document.fonts.ready);
   const clocks=await page.locator('time[data-time-visible="true"]').evaluateAll(nodes=>nodes.map(node=>{
    const range=document.createRange();range.selectNodeContents(node);
    return{width:node.clientWidth,scroll:node.scrollWidth,gap:node.nextElementSibling?.getBoundingClientRect().left-range.getBoundingClientRect().right};
   }));
   assert.ok(clocks.length>0,'The spacing check measures displayed timestamps');
   assert.ok(clocks.every(node=>node.scroll<=node.width+1),`Visible clocks fit: ${JSON.stringify({width,zoom,scale,clocks})}`);
   assert.ok(clocks.every(node=>node.gap==null||node.gap>0),`Timestamp text stays separated from row content: ${JSON.stringify({width,zoom,scale,clocks})}`);
   assert.equal(await composer.inputValue(),'Retained local draft.');
   const first=page.locator('[data-entry="10"] time');
   assert.ok(await first.isVisible(),'The first timeline timestamp stays available at narrow widths');
   assert.deepEqual(await displayed(),collapsed);
   if(scale===100&&process.env.DISPLAY_SCREENSHOTS){
    await mkdir(process.env.DISPLAY_SCREENSHOTS,{recursive:true});
    await page.locator('[data-transcript]').evaluate(node=>{node.scrollTop=0;});
    await page.screenshot({path:`${process.env.DISPLAY_SCREENSHOTS}/display-${width}-${zoom}.png`});
   }
  }
 }
 await page.evaluate(()=>document.documentElement.style.zoom='1');
 await page.evaluate(()=>{document.documentElement.style.setProperty('--text-scale','1');document.documentElement.style.setProperty('--ui-scale','1');});
 await page.setViewportSize({width:1280,height:850});
 const append=async value=>{
  timeline.push(value);
  await page.evaluate(entry=>window.fixtureEvents.onmessage({data:JSON.stringify({type:'timeline',entry})}),value);
 };
 await append({...entry(120,'worked',86600,'Command'),detail:'printf pending',output:''});
 await page.getByText('1 tool call',{exact:true}).waitFor();
 assert.deepEqual(await displayed(),collapsed,'An appended same-minute group adds no label');
 await append({...entry(130,'worked',86660,'Command'),detail:'printf arriving',output:'Partial source output.'});
 await page.getByText('2 tool calls',{exact:true}).nth(2).waitFor();
 assert.deepEqual(await displayed(),[...collapsed,'09:28'],'A growing group advances its displayed minute');
 timeline[timeline.length-1]={...timeline.at(-1),output:'Complete streamed source output.'};
 await page.evaluate(entry=>window.fixtureEvents.onmessage({data:JSON.stringify({type:'timeline',entry})}),timeline.at(-1));
 const streaming=page.getByText('2 tool calls',{exact:true}).nth(2).locator('..');
 await streaming.click();await page.getByText('Complete streamed source output.',{exact:true}).waitFor();
 assert.deepEqual(await displayed(),[...collapsed,'09:28'],'Streaming output preserves source timestamps');
 await streaming.click();await streaming.locator('time').waitFor();
 await append(entry(140,'said',86665,'Final streamed response.'));
 await page.locator('[data-entry="140"]').waitFor();
 assert.deepEqual(await displayed(),[...collapsed,'09:28']);
 await append(entry(150,'notice',86670,'Focus checked the fleet'));
 await append(entry(160,'commentary',86730,'Retained activity detail.'));
 const activity=page.locator('[data-fleet-checks] > summary');await activity.waitFor();
 assert.deepEqual(await displayed(),[...collapsed,'09:28','09:29']);
 assert.ok((await activity.locator('time').getAttribute('title')).includes(' to '),'Collapsed activity retains its full source range');
 await activity.click();await page.getByText('Retained activity detail.',{exact:true}).waitFor();
 assert.deepEqual(await displayed(),[...collapsed,'09:28','09:29']);
 await page.getByRole('button',{name:'Open Source context',exact:true}).click();
 await page.locator(`[data-agent-pane="${source.id}"]`).waitFor();await page.goBack();
 await composer.waitFor();assert.equal(await composer.inputValue(),'Retained local draft.');
 hasEarlier=true;await page.reload();await composer.waitFor();
 await page.locator('[data-transcript]').evaluate(node=>{node.scrollTop=0;node.dispatchEvent(new Event('scroll',{bubbles:true}));});
 await page.locator('[data-entry="5"]').waitFor();
 assert.equal(await page.locator('[data-entry="5"] time').getAttribute('data-time-visible'),'true');
 assert.equal(await page.locator('[data-entry="10"] time').getAttribute('data-time-visible'),'false','Prepending a page recomputes the first minute boundary');
 const protocol=JSON.stringify({signal:'source-record',action:{action:'route_manual',target:source.id,targets:[]}});
 await append({...entry(170,'audit',86760,'Route Inbox item internally'),detail:protocol});
 await append(entry(180,'you',86765,protocol));
 const audit=page.locator('[data-entry="170"]');
 await audit.getByText('Context queued for',{exact:true}).waitFor();
 assert.ok(!(await audit.innerText()).includes('source-record'),'Audit protocol is outside the ordinary conversation presentation');
 assert.ok((await page.locator('[data-entry="180"]').innerText()).includes(protocol),'The same structured text remains intact when a human says it');
 await audit.locator('summary').click();assert.ok((await audit.innerText()).includes(protocol));
 await audit.getByRole('button',{name:'Open Source context',exact:true}).click();
 await page.locator(`[data-agent-pane="${source.id}"]`).waitFor();await page.goBack();await composer.waitFor();
 assert.equal(await composer.inputValue(),'Retained local draft.');
 for(const [id,label,output]of [[190,'Runtime state',''],[200,'Background event','Retained activity error.'],[210,'Command','Retained command output.']])await append({...entry(id,'worked',86800+id,label),output});
 await append(entry(220,'said',87100,'Response after runtime activity.'));
 await page.getByText('3 tool calls',{exact:true}).last().click();
 for(const [id,label,output]of [[190,'Runtime state',''],[200,'Background event','Retained activity error.'],[210,'Command','Retained command output.']]){
  const activityRow=page.locator(`[data-entry="${id}"]`);await activityRow.waitFor();
  assert.equal(await activityRow.getByText(label,{exact:true}).count(),1,'An activity without details displays its label once');
  if(output)assert.ok((await activityRow.innerText()).includes(output),'Activity output and errors remain available');
 }
 if(process.env.DISPLAY_SCREENSHOTS)for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
  await page.setViewportSize({width,height:850});await page.evaluate(value=>document.documentElement.style.zoom=String(value),zoom);
  await page.locator('[data-entry="190"]').scrollIntoViewIfNeeded();
  assert.ok(await page.getByText('3 tool calls',{exact:true}).last().isVisible(),'The existing tool group remains reachable');
  await page.screenshot({path:`${process.env.DISPLAY_SCREENSHOTS}/activity-${width}-${zoom}.png`});
 }
 if(process.env.DISPLAY_SCREENSHOTS)await writeFile(`${process.env.DISPLAY_SCREENSHOTS}/metrics.json`,JSON.stringify(metrics,null,2));
 assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
 console.log(JSON.stringify({browser:process.env.TEST_BROWSER??'chromium',version:browser.version(),checks:metrics.length,titleToStatus:metrics[0].title/metrics[0].status,timestampTransitions:true,draftsRetained:true,mutations:writes.length}));
}finally{await page.unrouteAll({behavior:'wait'});await browser.close();}
