// Exercise native browser drag/drop without provider access or real submissions.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
const base=process.env.TEST_URL||'http://127.0.0.1:3939',version=(await(await fetch(base+'/api/version')).json()).version;
const agent={id:'context-owner',name:'Source investigation',backend:'codex',model:'fixture',status:'complete',updatedAt:1};
const items=['Compare the measured results before choosing the next step.','Keep the existing deployment boundary and source assumptions.'].map((text,index)=>({signal:{id:'source-'+index,source:index?'slack-inbox':'outlook-inbox',conversation:'source-thread-'+index,threadKey:'thread-'+index,externalId:'message-'+index,author:'',label:'Source '+(index+1),text,attachments:[],at:10+index,root:true},revision:3+index,contextRevision:6,sourceUrl:'https://example.test/source/'+index,state:'waiting',outcome:'',agentIds:[],suggested:null,review:{revision:3+index,state:'response_needed',reason:'',draft:null,resolvedBy:null},...(index?{group:{key:'source-thread-1',latestAt:11,historyCount:2,draft:null,members:[{id:'source-1',revision:4,at:11,preview:text,state:'waiting',attention:'response_needed'},{id:'earlier-source',revision:2,at:9,preview:'Earlier source context',state:'waiting',attention:'response_needed'}]}}:{})}));
const timeline=Array.from({length:28},(_,i)=>({id:i+1,agentId:agent.id,kind:'said',text:'Retained conversation context '+(i+1),at:i+1,detail:'',output:'',origin:''}));
const state={mode:'ask',defaultModel:agent.model,agents:[agent],archived:[],tasks:[],taskNotes:[],inbox:items,paneLinks:{},tags:{},boards:[],messages:{},sources:[],models:[],backends:[]};
const browser=await chromium.launch();
try{
 const page=await browser.newPage({viewport:{width:1280,height:900}}),mutations=[],errors=[];let fail=false;
 page.on('pageerror',e=>errors.push(String(e)));
 await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{constructor(){super();window.fixtureEvents=this;}close(){}};localStorage.setItem('oxroute.inboxOpen','true');});
 await page.route('**/api/**',async route=>{
  const request=route.request(),path=new URL(request.url()).pathname,json=value=>route.fulfill({json:value});
  if(path==='/api/client-failures')return json({});
  if(request.method()!=='GET'){
   mutations.push({path,body:request.postDataJSON()});assert.equal(path,'/api/say','Drop may not route, resolve, create tasks or invoke a model');
   if(fail)return route.fulfill({status:500,json:{error:'Isolated submission rejected'}});
   const body=request.postDataJSON(),entry={id:100+mutations.length,agentId:agent.id,at:40,kind:'you',text:body.text,detail:'diff-attachments:'+JSON.stringify(body.diffs),output:'',origin:'',requestId:body.requestId};timeline.push(entry);await json({});await page.evaluate(entry=>window.fixtureEvents.onmessage({data:JSON.stringify({type:'timeline',entry})}),entry);return;
  }
  if(path==='/api/version')return json({version});
  if(path==='/api/state')return json(state);
  if(path.startsWith('/api/agents/'))return json({agent,timeline,delivery:'start'});
  if(path==='/api/focus/agent')return json(agent);
  if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
  if(path==='/api/focus')return json({suggestions:[],feedback:{}});
  return json([]);
 });
 await page.goto(base+'/?agent='+agent.id);
 const row=index=>page.locator('[data-inbox-item]').filter({has:page.getByText('Source '+(index+1),{exact:true})}),panel=page.locator('[data-agent-panel]'),composer=panel.locator('[data-composer]'),cards=panel.getByRole('region',{name:'Attached Inbox context'});
 await row(0).waitFor();await composer.fill('Retained typed draft');
 const drop=async(index,target=panel)=>{
  const source=row(index).getByRole('button',{name:'Open Inbox item',exact:true});assert.equal(await source.getAttribute('draggable'),'true','Inbox source supports native drag');
  await source.dragTo(target,{targetPosition:{x:20,y:20}});
 };
 const sourceBefore=JSON.stringify(items),url=page.url();await panel.locator('[data-transcript]').evaluate(e=>e.scrollTop=0);const scroll=await panel.locator('[data-transcript]').evaluate(e=>e.scrollTop);
 for(const index of [0,1]){await drop(index,index?composer:panel);await panel.getByText(items[index].signal.text,{exact:true}).waitFor();}
 assert.equal(await cards.count(),2);await drop(0);assert.equal(await cards.count(),2,'Duplicate drop deduplicates exact source revision');
 assert.equal(await composer.inputValue(),'Retained typed draft');assert.equal(page.url(),url);assert.equal(await panel.locator('[data-transcript]').evaluate(e=>e.scrollTop),scroll,'Drop preserves transcript position');assert.deepEqual(mutations,[],'Drop only attaches local context');assert.equal(JSON.stringify(items),sourceBefore,'Source state and group membership remain unchanged');
 assert.equal(await cards.first().getByRole('link',{name:'Open attached source'}).getAttribute('href'),items[0].sourceUrl);
 await cards.first().getByRole('button',{name:'Remove Inbox context'}).click();assert.equal(await cards.count(),1);assert.equal(await composer.inputValue(),'Retained typed draft');await drop(0);
 const urls=['http://example.test/source','javascript:alert(1)','data:text/html,source','not a URL'];
 for(const [index,url] of urls.entries()){
  const transfer=await page.evaluateHandle(({index,url})=>{const transfer=new DataTransfer();transfer.setData('application/x-oxroute-inbox',JSON.stringify({inbox:{id:'link-source-'+index,revision:1,contextRevision:1,source:'outlook-inbox',label:'Source link',url,members:[]},body:'Retained source link text'}));return transfer;},{index,url});await panel.dispatchEvent('drop',{dataTransfer:transfer});await transfer.dispose();assert.equal(await cards.last().getByRole('link').count(),Number(index===0),'Only valid native HTTP/HTTPS source links are navigable; all source text stays readable');if(index<urls.length-1)await cards.last().getByRole('button',{name:'Remove Inbox context'}).click();
 }
 await page.reload();await composer.waitFor();assert.equal(await composer.inputValue(),'Retained typed draft');assert.equal(await cards.count(),3,'Unsent source quotes survive draft reload');for(const item of items)await panel.getByText(item.signal.text,{exact:true}).waitFor();assert.equal(await cards.last().getByRole('link').count(),0,'Restored source URLs are validated before rendering');await cards.last().getByRole('button',{name:'Remove Inbox context'}).click();
 await page.reload();await composer.waitFor();assert.equal(await cards.count(),2,'Removed context stays removed after reload');assert.equal(await composer.inputValue(),'Retained typed draft');
 // Normal file drops continue through the existing upload path.
 const file=await page.evaluateHandle(()=>{const transfer=new DataTransfer();transfer.items.add(new File(['local bytes'],'context.txt',{type:'text/plain'}));return transfer;});await panel.dispatchEvent('drop',{dataTransfer:file});await file.dispose();await panel.getByText('context.txt',{exact:true}).waitFor();await panel.getByRole('button',{name:'remove context.txt'}).click();
 const cdp=await page.context().newCDPSession(page);if(process.env.INBOX_DRAG_SCREENSHOTS)await mkdir(process.env.INBOX_DRAG_SCREENSHOTS,{recursive:true});
 for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
  const viewport={width:Math.round(width/zoom),height:Math.round(900/zoom)};await page.setViewportSize(viewport);await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:zoom,mobile:false});
  if(width===390){const collapse=page.getByRole('button',{name:'collapse inbox',exact:true});if(await collapse.count())await collapse.click();}
  for(const card of await cards.all()){assert.ok(await card.evaluate(e=>e.scrollWidth<=e.clientWidth+1),'Source context fits viewport');const button=card.getByRole('button',{name:'Remove Inbox context'});await button.scrollIntoViewIfNeeded();const box=await button.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=viewport.width+.1,'Remove control remains reachable');}
  if(process.env.INBOX_DRAG_SCREENSHOTS)await page.screenshot({path:process.env.INBOX_DRAG_SCREENSHOTS+'/context-'+width+'-'+zoom+'.png'});
 }
 await page.setViewportSize({width:1280,height:900});await cdp.send('Emulation.clearDeviceMetricsOverride');
 fail=true;await panel.getByRole('button',{name:'Send message',exact:true}).click();await page.waitForFunction(()=>document.querySelector('[data-composer]')?.value==='Retained typed draft');assert.equal(await cards.count(),2,'Rejected submission restores both source attachments');
 fail=false;const accepted=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/say'&&response.status()===200);await panel.getByRole('button',{name:'Send message',exact:true}).click();await accepted;await page.waitForLoadState('networkidle');await page.waitForFunction(()=>document.querySelector('[data-composer]')?.value==='');
 const sent=mutations.at(-1).body;assert.equal(sent.diffs.length,2);for(const item of items){const attached=sent.diffs.find(q=>q.inbox.id===item.signal.id);assert.equal(attached.inbox.revision,item.revision);assert.equal(attached.inbox.contextRevision,item.contextRevision);assert.deepEqual(attached.inbox.members,item.group?.members.map(({id,revision})=>({id,revision}))??[]);assert.equal(attached.rows[0].text,item.signal.text);assert.ok(sent.text.includes(item.signal.text));}
 await page.reload();await panel.locator('[data-entry]').filter({has:page.getByRole('region',{name:'Attached Inbox context'})}).first().waitFor();assert.equal(JSON.stringify(items),sourceBefore);assert.deepEqual(errors,[]);
 console.log('Inbox native drag, exact revision/group context, removable quotes, draft/scroll/source retention, file drops, failed-send recovery and explicit-submit history pass; six desktop/narrow80/100/125% views captured.');
}finally{await browser.close();}
