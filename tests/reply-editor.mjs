import assert from 'node:assert/strict';
import {fixturePresentation} from './fixture-state.mjs';
import {mkdir} from 'node:fs/promises';
import {chromium,webkit} from 'playwright';
const base=process.env.TEST_URL??'http://127.0.0.1:3954';
const agent={id:'reply-layout',name:'Reply layout',status:'complete',backend:'codex',updatedAt:1};
const review={agentId:agent.id,id:'image-review',name:'Diagram',extension:'png',sha256:'fixture',pages:1,text:null,status:'pending',feedback:'',annotations:[]};
const browser=await (process.env.TEST_BROWSER==='webkit'?webkit:chromium).launch(process.env.WEBKIT_EXECUTABLE?{executablePath:process.env.WEBKIT_EXECUTABLE}:{});
const page=await browser.newPage({viewport:{width:1280,height:850}}),writes=[],errors=[],results=[];
try{
 page.on('pageerror',error=>errors.push(String(error)));
 await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};});
 await page.route('**/api/**',route=>{
  const request=route.request(),path=new URL(request.url()).pathname,json=value=>route.fulfill({json:value});
  if(path==='/api/version')return route.continue();
  if(path==='/api/settings')return json(fixturePresentation);
  if(path==='/api/artifacts'||path.endsWith('/pages/1'))return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#ddd"/><path d="M40 200H600" stroke="#333"/></svg>'});
  if(path.endsWith('/file-reviews')&&request.method()==='POST')return json(review);
  if(request.method()!=='GET'){writes.push(path);return json({});}
  if(path==='/api/state')return json({mode:'ask',agents:[agent],archived:[],tasks:[],taskNotes:[],messages:{},inbox:[],quoteThreads:[],paneLinks:{},tags:{},boards:[],sources:[],models:[],backends:[]});
  if(path==='/api/terminals'||path==='/api/browsers')return json([]);
  if(path==='/api/focus')return json({suggestions:[],feedback:{}});
  if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
  if(path.startsWith('/api/agents/'))return json({agent,timeline:[{id:1,agentId:agent.id,kind:'said',at:1,text:'![Diagram](/api/artifacts?path=diagram.png)',detail:''}],delivery:'start'});
  throw Error('Unexpected fixture read '+path);
 });
 await page.goto(`${base}/?agent=${agent.id}`);
 await page.evaluate(()=>{const node=document.createElement('textarea');node.id='resize-capability';node.style.cssText='position:fixed;left:100px;top:100px;width:200px;height:100px;resize:vertical;z-index:9999';document.body.append(node);});
 const probe=page.locator('#resize-capability'),probeBox=await probe.boundingBox();
 await page.mouse.move(probeBox.x+probeBox.width-8,probeBox.y+probeBox.height-8);await page.mouse.down();await page.mouse.move(probeBox.x+probeBox.width-8,probeBox.y+probeBox.height+72,{steps:8});await page.mouse.up();
 const nativeResize=(await probe.boundingBox()).height>probeBox.height+20;await probe.evaluate(node=>node.remove());
 const image=page.getByRole('button',{name:'Diagram',exact:true});await image.click();
 const dialog=page.getByRole('dialog',{name:'Image preview',exact:true}),field=dialog.getByRole('textbox',{name:'File review feedback'});
 await field.waitFor();
 const size=()=>field.evaluate(node=>({height:node.getBoundingClientRect().height,client:node.clientHeight,scroll:node.scrollHeight,value:node.value,focused:document.activeElement===node,selection:node.selectionStart}));
 for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
  await page.setViewportSize({width,height:850});await page.evaluate(value=>document.documentElement.style.zoom=String(value),zoom);
  await field.fill('A short reply');const short=await size();
  const multiline=Array.from({length:12},(_,i)=>`Line ${i+1}: retain the complete reply content.`).join('\n');
  await field.fill('');await page.keyboard.insertText(multiline);await page.waitForTimeout(60);const grown=await size();
  if(process.env.BASELINE==='1'){results.push({width,zoom,short:short.height,multiline:grown.height,scroll:grown.scroll,client:grown.client});continue;}
  assert.ok(grown.height>short.height+10,'Multiline content grows into available space');
  await field.press('End');await field.pressSequentially(' Additional typed content.');
  assert.ok((await size()).focused,'Typing retains focus');
  const long=multiline.repeat(30);await field.fill(long);await page.waitForTimeout(60);
  assert.ok((await size()).scroll>(await size()).client,'Long content scrolls at the pane limit');
  const reachable=await dialog.evaluate(node=>{
   const box=node.getBoundingClientRect();return [...node.querySelectorAll('textarea,header button,aside button,header a')].every(control=>{const r=control.getBoundingClientRect();return r.top>=box.top-1&&r.bottom<=box.bottom+1&&r.right<=box.right+1&&r.left>=box.left-1;});
  });assert.ok(reachable,'Editor and submit/close/attachment controls fit the pane');
  await field.evaluate(node=>node.setSelectionRange(17,17));
  await page.setViewportSize({width,height:650});await page.waitForTimeout(60);assert.equal(await field.inputValue(),long,'Resizing preserves the draft');
  assert.equal((await size()).selection,17,'Resizing preserves the caret');assert.ok((await size()).focused);
  await page.setViewportSize({width,height:850});await field.fill('Reduced draft');await page.waitForTimeout(60);
  assert.ok((await size()).height<grown.height,'Deleting content shrinks the editor');
  await field.fill(multiline);await page.waitForTimeout(60);
  assert.equal(await field.evaluate(node=>getComputedStyle(node).resize),'vertical','Manual vertical resizing remains supported');
  if(process.env.REPLY_SCREENSHOTS){await mkdir(process.env.REPLY_SCREENSHOTS,{recursive:true});await page.screenshot({path:`${process.env.REPLY_SCREENSHOTS}/reply-${width}-${zoom}.png`});}
  results.push({width,zoom,short:short.height,grown:grown.height});
 }
 if(process.env.BASELINE!=='1'||process.env.TEST_MANUAL==='1'){
  await page.setViewportSize({width:1280,height:850});await page.evaluate(()=>document.documentElement.style.zoom='1');
  await field.fill('Manual sizing');await page.waitForTimeout(60);const before=await field.boundingBox();
  await page.mouse.move(before.x+before.width-8,before.y+before.height-8);await page.mouse.down();await page.mouse.move(before.x+before.width-8,before.y+before.height+72,{steps:8});await page.mouse.up();
  const resized=await size();if(nativeResize)assert.ok(resized.height>before.height+20,'Supported native manual resize remains usable');
  await field.pressSequentially(' retained');await page.waitForTimeout(60);if(nativeResize)assert.ok((await size()).height>=resized.height-1,'Typing preserves manual height');
  await dialog.getByRole('button',{name:'Close file review'}).click();await image.waitFor();
  await image.click();await field.waitFor();assert.ok((await field.inputValue()).includes('Manual sizing'),'Reopening retains saved local draft');
 }
 assert.deepEqual(writes,[],'No user draft is submitted');assert.deepEqual(errors,[]);
 console.log(JSON.stringify({browser:browser.browserType().name(),nativeResize,baseline:process.env.BASELINE==='1',results,writes:writes.length}));
}finally{await page.unrouteAll({behavior:'wait'});await browser.close();}
