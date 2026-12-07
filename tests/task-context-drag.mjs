// Native browser drag/drop with isolated task records and explicit submission.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';

const base=process.env.TEST_URL||'http://127.0.0.1:3939';
const ready=await fetch(base+'/api/version');assert.ok(ready.ok,'A prepared production frontend is required');const {version}=await ready.json();assert.equal(typeof version,'string');assert.ok(version);
const agent={id:'context-owner',name:'Source investigation',backend:'codex',model:'fixture',status:'complete',updatedAt:1};
const tasks=['Review the retained measurements','Check deployment boundaries','Unassigned follow-up','Retain original requirements','Confirm the dependency'].map((text,index)=>({id:'task_fixture_'+index,text,status:['blocked','waiting_for_human','incomplete','done','incomplete'][index],agentId:index===2?'':agent.id,parentTaskId:index===0?'task_fixture_3':'',blockedByTaskId:index===0?'task_fixture_4':'',createdAt:1,updatedAt:10+index,images:index===0?['fixture-diagram.svg']:[]}));
tasks.push({...tasks[4],id:'task_fixture_5',text:'',images:['fixture-diagram.svg']});
const notes=[{id:'note_fixture',taskId:tasks[0].id,text:'Retain the source assumption and compare λ values.',agentId:'',at:7}];
const timeline=Array.from({length:24},(_,index)=>({id:index+1,agentId:agent.id,kind:'said',text:'Retained context '+index,at:index+1,detail:'',output:'',origin:''}));
timeline.push({id:25,agentId:agent.id,kind:'said',text:`[Task context](#task/${tasks[0].id}) and [Unassigned context](#task/${tasks[2].id})`,at:25,detail:'',output:'',origin:''});
const state={mode:'ask',defaultModel:agent.model,agents:[agent],archived:[],tasks,taskNotes:notes,taskNotesDeferred:false,inbox:[],paneLinks:{},tags:{},boards:[],messages:{},sources:[],models:[],backends:[]};
const browser=await chromium.launch();
try{
  const page=await browser.newPage({viewport:{width:1280,height:900}}),mutations=[],errors=[];let reject=false;
  page.on('pageerror',error=>errors.push(String(error)));
  await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{constructor(){super();window.fixtureEvents=this;}close(){}};localStorage.setItem('oxroute.tasks','true');localStorage.setItem('oxroute.inboxOpen','false');});
  await page.route('**/api/**',async route=>{
    const request=route.request(),path=new URL(request.url()).pathname,json=value=>route.fulfill({json:value});
    if(path==='/api/client-failures')return json({});
    if(path.endsWith('/fixture-diagram.svg'))return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="gray"/></svg>'});
    if(request.method()!=='GET'){
      const body=request.postDataJSON();mutations.push({path,body});assert.equal(path,'/api/say','Attaching task context must not update, assign, approve or delegate a task');
      if(reject)return route.fulfill({status:500,json:{error:'Isolated send failure'}});
      const entry={id:100+mutations.length,agentId:agent.id,at:40,kind:'you',text:body.text,detail:'diff-attachments:'+JSON.stringify(body.diffs),output:'',origin:'',requestId:body.requestId};timeline.push(entry);
      await json({});await page.evaluate(entry=>window.fixtureEvents.onmessage({data:JSON.stringify({type:'timeline',entry})}),entry);return;
    }
    if(path==='/api/version')return json({version});
    if(path==='/api/state')return json(state);
    if(path.startsWith('/api/agents/'))return json({agent,timeline,delivery:'start'});
    if(path==='/api/task-notes')return json(notes);
    if(path==='/api/focus/agent')return json(agent);
    if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
    if(path==='/api/focus')return json({suggestions:[],feedback:{}});
    return json([]);
  });
  await page.goto(base+'/?agent='+agent.id);
  const panel=page.locator('[data-agent-panel]'),composer=panel.locator('[data-composer]'),cards=panel.getByRole('region',{name:'Attached task context',exact:true});
  const source=index=>page.locator(`[data-task-panel] [data-task-drag="${tasks[index].id}"]`);
  await source(0).waitFor();await composer.fill('Retained typed draft');
  await source(0).dblclick();const editor=page.locator('[data-task-panel] textarea').first();await editor.waitFor();await editor.press('Escape');await source(0).waitFor();
  const before=JSON.stringify({tasks,notes}),url=page.url(),transcript=panel.locator('[data-transcript]');await transcript.evaluate(element=>element.scrollTop=0);
  const drag=async(index,target=panel)=>{assert.equal(await source(index).getAttribute('draggable'),'true');await source(index).dragTo(target,{targetPosition:{x:20,y:20}});};
  await drag(0);await cards.first().getByText(notes[0].text,{exact:false}).waitFor();
  assert.equal(await transcript.evaluate(element=>element.scrollTop),0,'Attaching task context preserves the reading position');
  for(const text of ['Parent task: '+tasks[3].text,'Blocked by: '+tasks[4].text,'Assignment: '+agent.name,'Attachment: fixture-diagram.svg'])await cards.first().getByText(text,{exact:false}).waitFor();
  await drag(1,composer);assert.equal(await cards.count(),2);
  await drag(0);assert.equal(await cards.count(),2,'An unchanged task snapshot is not duplicated');
  await panel.locator('[data-transcript]').getByRole('button',{name:'Task '+tasks[0].text,exact:true}).dragTo(composer);assert.equal(await cards.count(),2,'Inline and sidebar drags retain identical available metadata');
  await drag(3);await cards.last().getByText('Status: Done, for review',{exact:false}).waitFor();await cards.last().getByRole('button',{name:'Remove task context'}).click();
  await drag(5);await cards.last().getByText('Task attachments',{exact:true}).waitFor();await cards.last().getByText('Attachment: fixture-diagram.svg',{exact:false}).waitFor();await cards.last().getByRole('button',{name:'Remove task context'}).click();
  assert.equal(await composer.inputValue(),'Retained typed draft');assert.equal(page.url(),url);assert.deepEqual(mutations,[]);assert.equal(JSON.stringify({tasks,notes}),before);
  assert.equal(await cards.first().getByRole('link',{name:'Open task conversation'}).getAttribute('href'),'?agent='+agent.id);
  await cards.first().getByRole('button',{name:'Remove task context'}).click();assert.equal(await cards.count(),1);await drag(0);
  const inline=panel.locator('[data-transcript]').getByRole('button',{name:'Task '+tasks[2].text,exact:true});
  await inline.dragTo(composer);assert.equal(await cards.count(),3);assert.equal(await cards.last().getByRole('link').count(),0,'Unassigned task context does not invent an owner');
  await page.reload();await composer.waitFor();assert.equal(await composer.inputValue(),'Retained typed draft');assert.equal(await cards.count(),3,'Task context survives draft reload');
  await cards.last().getByRole('button',{name:'Remove task context'}).click();await page.reload();await composer.waitFor();assert.equal(await cards.count(),2,'Removed context stays removed');
  const invalid=await page.evaluateHandle(()=>{const data=new DataTransfer();data.setData('application/x-oxroute-task','{"path":"Task context","reference":null}');return data;});
  await panel.dispatchEvent('drop',{dataTransfer:invalid});await invalid.dispose();await panel.getByRole('alert').filter({hasText:'Could not attach'}).waitFor();assert.equal(await cards.count(),2);await drag(0);
  const file=await page.evaluateHandle(()=>{const data=new DataTransfer();data.items.add(new File(['retained file'],'context.txt',{type:'text/plain'}));return data;});
  await panel.dispatchEvent('drop',{dataTransfer:file});await file.dispose();await panel.getByRole('button',{name:'remove context.txt'}).click();
  if(process.env.TASK_DRAG_SCREENSHOTS){
    await mkdir(process.env.TASK_DRAG_SCREENSHOTS,{recursive:true});const cdp=await page.context().newCDPSession(page);
    for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
      const viewport={width:Math.round(width/zoom),height:Math.round(900/zoom)};await page.setViewportSize(viewport);await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:zoom,mobile:false});
      if(width===390){await page.evaluate(()=>localStorage.setItem('oxroute.tasks','false'));await page.reload();await composer.waitFor();}
      for(const card of await cards.all()){assert.ok(await card.evaluate(element=>element.scrollWidth<=element.clientWidth+1));const remove=card.getByRole('button',{name:'Remove task context'});await remove.scrollIntoViewIfNeeded();const box=await remove.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=viewport.width+1);}
      await page.screenshot({path:process.env.TASK_DRAG_SCREENSHOTS+`/task-${width}-${zoom}.png`});
    }
    await page.setViewportSize({width:1280,height:900});await cdp.send('Emulation.clearDeviceMetricsOverride');
  }
  reject=true;await panel.getByRole('button',{name:'Send message',exact:true}).click();await page.waitForFunction(()=>document.querySelector('[data-composer]')?.value==='Retained typed draft');assert.equal(await cards.count(),2,'Rejected send retains task attachments');
  reject=false;const accepted=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/say'&&response.status()===200);await panel.getByRole('button',{name:'Send message',exact:true}).click();await accepted;await page.waitForFunction(()=>document.querySelector('[data-composer]')?.value==='');
  const body=mutations.at(-1).body;assert.equal(body.diffs.length,2);assert.ok(body.text.includes(notes[0].text));
  for(const [index,task] of tasks.slice(0,2).entries()){const quote=body.diffs.find(quote=>quote.reference.taskId===task.id);assert.equal(quote.reference.agentId,task.agentId);assert.equal(quote.reference.title,task.text);assert.ok(quote.rows[0].text.includes(index?'Status: Waiting for human':'Status: Blocked'));assert.ok(quote.text.includes(`Task updated: ${task.updatedAt}`));assert.equal(quote.decision,undefined);}
  assert.ok(body.diffs.find(quote=>quote.reference.taskId===tasks[0].id).text.includes('Parent task reference: '+tasks[3].id));
  await page.reload();await panel.locator('[data-entry]').filter({has:page.getByRole('region',{name:'Attached task context',exact:true})}).first().waitFor();assert.equal(JSON.stringify({tasks,notes}),before);assert.deepEqual(errors,[]);
  console.log('Native task and inline-task drag, exact snapshots, local-only attachment, notes/owner/status, deduplication, removals, reload, file coexistence and failed/explicit send history pass.');
}finally{await browser.close();}
