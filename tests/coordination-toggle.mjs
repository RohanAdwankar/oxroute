import assert from 'node:assert/strict';
import {mkdir,readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
const base=process.env.TEST_URL||'http://127.0.0.1:3939';
const version=(await(await fetch(base+'/api/version')).json()).version;
const focus={id:'coordination-source',name:'Source context',backend:'codex',status:'complete',updatedAt:1};
const worker={...focus,id:'execution-context',name:'Execution context'};
const saved=process.env.COORDINATION_SOURCE?JSON.parse(await readFile(process.env.COORDINATION_SOURCE,'utf8')).timeline.findLast(entry=>entry.kind==='coordination'):null;
const report={id:10,kind:'coordination',text:'Retain source evidence and the accepted outcome while checking the current result.',detail:'',output:'',at:1700000000,...saved,origin:focus.id,agentId:worker.id};
assert.ok(report.text);
const message=(id,kind,text)=>({id,kind,text,detail:'',output:'',at:report.at+id,origin:'',agentId:worker.id});
const human=message(report.id+1,'you','Internal update remains ordinary human text.');
const result=message(report.id+2,'said','The requested result is ready to inspect.');
const timeline=[report,human,result];
const browser=await chromium.launch();
try{
 const page=await browser.newPage({viewport:{width:1280,height:850}}),mutations=[],errors=[];
 page.on('pageerror',error=>errors.push(String(error)));
 await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{constructor(){super();window.fixtureEvents=this;}close(){}};});
 await page.route('**/api/**',route=>{
  const request=route.request(),path=new URL(request.url()).pathname,json=value=>route.fulfill({json:value});
  if(path==='/api/focus/agent')return json(focus);
  if(request.method()!=='GET'){mutations.push(path);return json({});}
  if(path==='/api/version')return json({version});
  if(path==='/api/state')return json({mode:'ask',agents:[focus,worker],archived:[],messages:{},tasks:[],taskNotes:[],inbox:[],paneLinks:{},quoteThreads:[],tags:{},boards:[],sources:[],models:[],backends:[],focusAgentId:focus.id});
  if(path==='/api/terminals'||path==='/api/browsers')return json([]);
  if(path==='/api/focus')return json({suggestions:[],feedback:{}});
  if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
  if(path.startsWith('/api/agents/')){const agent=path.endsWith(worker.id)?worker:focus;return json({agent,timeline:agent.id===worker.id?timeline:[],delivery:'start'});}
  throw Error('Unexpected read '+path);
 });
 await page.goto(`${base}/?agent=${worker.id}`);
 const row=page.locator(`[data-entry="${report.id}"]`),summary=row.locator('summary');
 await row.waitFor();assert.equal(await row.evaluate(node=>node.tagName),'DETAILS','Structured coordination is a disclosure outside Focus');
 assert.equal(await row.getAttribute('open'),null);
 const body=row.getByText(report.text,{exact:true});assert.equal(await body.isVisible(),false);
 const timestamp=await row.locator('[data-message-time]').innerText();assert.match(timestamp,/\d\d:\d\d/);
 const composer=page.locator('[data-composer]');await composer.fill('Retain this local draft.');
 for(const entry of[human,result]){const ordinary=page.locator(`[data-entry="${entry.id}"]`);assert.notEqual(await ordinary.evaluate(node=>node.tagName),'DETAILS');await ordinary.getByText(entry.text,{exact:true}).waitFor();}
 for(const width of[1280,390])for(const zoom of[0.8,1,1.25]){
  await page.setViewportSize({width,height:850});await page.evaluate(value=>document.documentElement.style.zoom=String(value),zoom);
  await summary.scrollIntoViewIfNeeded();
  assert.equal(await row.getAttribute('open'),null);
  const source=row.getByRole('button',{name:'Open Source context',exact:true});await source.waitFor();
  assert.ok(await summary.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
  if(process.env.SCREENSHOT){await mkdir(process.env.SCREENSHOT,{recursive:true});await page.screenshot({path:`${process.env.SCREENSHOT}/collapsed-${width}-${zoom}.png`});}
  await summary.focus();await page.keyboard.press('Enter');await body.waitFor();
  assert.equal(await body.innerText(),report.text,'Expansion retains complete source content');
  assert.equal(await row.locator('[data-message-time]').innerText(),timestamp);
  assert.ok(await body.evaluate(node=>node.scrollWidth<=node.clientWidth+1),'Expanded content wraps');
  if(process.env.SCREENSHOT)await page.screenshot({path:`${process.env.SCREENSHOT}/expanded-${width}-${zoom}.png`});
  await summary.focus();await page.keyboard.press('Space');assert.equal(await row.getAttribute('open'),null);
  assert.equal(await composer.inputValue(),'Retain this local draft.');
 }
 const incoming={...report,id:report.id+3,text:'Fresh coordination preserves source chronology.'};
 await page.evaluate(entry=>window.fixtureEvents.onmessage({data:JSON.stringify({type:'timeline',entry})}),incoming);
 const eventRow=page.locator(`[data-entry="${incoming.id}"]`);await eventRow.locator('summary').waitFor();assert.equal(await eventRow.getAttribute('open'),null);
 await row.getByRole('button',{name:'Open Source context',exact:true}).click();await page.locator(`[data-agent-pane="${focus.id}"]`).waitFor();
 await page.goBack();await row.waitFor();assert.equal(await composer.inputValue(),'Retain this local draft.');
 assert.deepEqual(errors,[]);assert.deepEqual(mutations,[],'Reading, toggling and source navigation never mutate remote state');
 console.log('Coordination starts collapsed, preserves full content/time/source navigation and drafts, supports Enter/Space and incoming events, and wraps at desktop/narrow zoom without hiding ordinary replies or sending mutations.');
}finally{await browser.close();}
