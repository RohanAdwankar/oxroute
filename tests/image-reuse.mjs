import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,readdir} from 'node:fs/promises';
import {watch} from 'node:fs';
import {resolve,join} from 'node:path';
import {createRequire} from 'node:module';
import {chromium,webkit} from 'playwright';
import {Resvg} from '@resvg/resvg-js';
import {fixtureState} from './fixture-state.mjs';
const {WebSocketServer}=createRequire(import.meta.url)('next/dist/compiled/ws');
assert.ok(process.env.TEST_DAEMON&&process.env.TEST_URL,'Use an isolated daemon and prepared web build');
await mkdir(resolve('.tmp'),{recursive:true});const root=await mkdtemp(resolve('.tmp/image-reuse-'));
const listen=server=>new Promise(done=>server.listen(0,'127.0.0.1',()=>done(server.address().port)));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const until=async(check,label)=>{for(let i=0;i<200;i++){if(await check())return;await pause(50);}assert.fail(label);};
const transport=createServer(),rpc=new WebSocketServer({server:transport}),rpcPort=await listen(transport),turns=[];
let serial=0;
rpc.on('connection',socket=>socket.on('message',raw=>{
 const {id,method,params={}}=JSON.parse(raw);if(id===undefined)return;
 let result={};
 if(method==='thread/start')result={thread:{id:`image-thread-${++serial}`}};
 if(method==='thread/resume')result={thread:{id:params.threadId,turns:[]}};
 if(method==='turn/start'){
  const turn={id:`image-turn-${++serial}`,status:'inProgress',items:[]};result={turn};turns.push(params);
  setTimeout(()=>{socket.send(JSON.stringify({method:'turn/started',params:{threadId:params.threadId,turn}}));socket.send(JSON.stringify({method:'turn/completed',params:{threadId:params.threadId,turn:{...turn,status:'completed'}}}));},10);
 }
 socket.send(JSON.stringify({id,result}));
}));
const reserve=createServer(),port=await listen(reserve);await new Promise(done=>reserve.close(done));
const native=`http://127.0.0.1:${port}`,config=join(root,'config.toml');
await writeFile(config,`owner="fixture"\nlisten="127.0.0.1:${port}"\nworkspace=${JSON.stringify(root)}\n[limits]\nmin_free_bytes=0\n[paths]\ndatabase=${JSON.stringify(join(root,'state.sqlite3'))}\nartifacts=${JSON.stringify(join(root,'artifacts'))}\nattachments=${JSON.stringify(join(root,'attachments'))}\n`);
const daemon=spawn(process.env.TEST_DAEMON,[],{stdio:['ignore','ignore','inherit'],env:{PATH:process.env.PATH,HOME:root,LANG:'C.UTF-8',RUST_LOG:'warn',CODEX_HOME:join(root,'codex'),OXROUTE_CONFIG:config,OXROUTE_CODEX_URL:`ws://127.0.0.1:${rpcPort}`,OXROUTE_CODEX_CLI:'/bin/false'}});
let browser,proxy,captures;
const api=async(path,body)=>{const response=await fetch(native+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.ok(response.ok,`${path}: ${await response.clone().text()}`);return response.json();};
try{
 await until(async()=>{try{return(await fetch(native+'/api/health')).ok;}catch{return false;}},'Disposable daemon starts');
 for(const name of ['automatic-titles','automatic-tags','recommendation-learning','next-action-suggestions'])await api(`/api/${name}`,{enabled:false});
 const agent=await api('/api/agents',{}),snapshot=await api('/api/state');assert.ok(snapshot.artifactRoot.startsWith(root));
 const empty=await fetch(native+'/api/say',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({agent:agent.id,text:''})});assert.ok(!empty.ok,'Empty input still returns a normal rejection');
 const bytes=new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#ddd"/><path d="M20 200H620" stroke="#148" stroke-width="8"/></svg>').render().asPng();
 const path=join(snapshot.artifactRoot,'diagram.png');await writeFile(path,bytes);
 await api('/api/say',{agent:agent.id,text:`![Source diagram](/api/artifacts?path=${encodeURIComponent(path)})`});
 await until(async()=>(await api('/api/agents/'+agent.id)).agent.status==='complete','Initial fixture turn completes');
 const requests=[],decisions=[];
 proxy=createServer(async(req,res)=>{
  requests.push({method:req.method,url:req.url});
  if(req.url==='/api/state'){res.setHeader('content-type','application/json');res.end(JSON.stringify(fixtureState(await api('/api/state'),[(await api('/api/agents/'+agent.id)).agent])));return;}
  if(req.url==='/api/focus'){res.setHeader('content-type','application/json');res.end('{"suggestions":[],"feedback":{}}');return;}
  const url=new URL(req.url,req.url.startsWith('/api/')&&!req.url.startsWith('/api/version')?native:process.env.TEST_URL);
  const upstream=request(url,{method:req.method,headers:req.headers},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
  upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
  if(req.method==='POST'&&req.url.endsWith('/decision')){
   const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=Buffer.concat(chunks);decisions.push({bytes:body.length,files:body.toString().includes('name="files"')});upstream.end(body);
  }else req.pipe(upstream);
  res.on('close',()=>upstream.destroy());
 });
 const ui=`http://127.0.0.1:${await listen(proxy)}`;
 browser=await(process.env.TEST_BROWSER==='webkit'?webkit:chromium).launch(process.env.WEBKIT_EXECUTABLE?{executablePath:process.env.WEBKIT_EXECUTABLE}:{});
 const page=await browser.newPage({viewport:{width:1280,height:850}}),errors=[];page.on('pageerror',error=>errors.push(String(error)));
 await page.addInitScript(()=>{
  window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};
  window.imageWork={encode:0,decode:0};
  const blob=HTMLCanvasElement.prototype.toBlob,decode=HTMLImageElement.prototype.decode;
  HTMLCanvasElement.prototype.toBlob=function(...args){window.imageWork.encode++;return blob.apply(this,args);};
  HTMLImageElement.prototype.decode=function(...args){window.imageWork.decode++;return decode.apply(this,args);};
 });
 await page.goto(`${ui}/?agent=${agent.id}`);
 const thumbnail=page.getByRole('button',{name:'Source diagram',exact:true});await thumbnail.evaluate(node=>node.decode());
 const beforeAttachments=(await readdir(join(root,'attachments'))).length;
 let originalUrl,captureEvents=0;
 for(let reply=0;reply<(process.env.BASELINE==='1'?1:2);reply++){
  await thumbnail.click();const dialog=page.getByRole('dialog',{name:'Image preview',exact:true});
  const picture=dialog.getByRole('img',{name:'Document page 1',exact:true});await picture.evaluate(node=>node.decode());
  const url=await picture.getAttribute('src');originalUrl??=url;assert.equal(url,originalUrl);
  if(!captures)captures=watch(join(root,'document-reviews'),()=>captureEvents++);
  else {await pause(30);assert.equal(captureEvents,0,'Reopening unchanged content creates no temporary capture or duplicate snapshot');}
  await dialog.getByRole('textbox',{name:'File review feedback'}).fill(`Keep original image context ${reply+1}.`);
  const before=requests.length,priorTurns=turns.length;await page.evaluate(()=>window.imageWork={encode:0,decode:0});
  await dialog.getByRole('button',{name:'Send image reply',exact:true}).click();await dialog.waitFor({state:'detached'});
  await until(async()=>turns.length>priorTurns&&(await api('/api/agents/'+agent.id)).agent.status==='complete','Image reply turn completes');
  const timeline=(await api('/api/agents/'+agent.id)).timeline,last=timeline.filter(e=>e.kind==='you').at(-1);
  const work=await page.evaluate(()=>window.imageWork),files=(await readdir(join(root,'attachments'))).length;
  if(process.env.BASELINE==='1'){console.log(JSON.stringify({baseline:true,work,uploads:decisions,attachmentGrowth:files-beforeAttachments,presentation:last.text}));break;}
  assert.deepEqual(work,{encode:0,decode:0},'Unchanged reply performs no image encoding or explicit decode');
  assert.ok(!decisions.at(-1).files,'No unchanged image upload');assert.equal(files,beforeAttachments,'No copied reply attachment');
  assert.ok(last.text.includes(`](${originalUrl})`),'Timeline retains the loaded immutable source URL');
  assert.ok(!last.text.includes('Attached:'),'No duplicate uploaded image');
  const input=turns.at(-1).input.find(input=>input.type==='localImage');assert.ok(input,'Model receives image context');assert.deepEqual(await readFile(input.path),bytes,'Model input retains original bytes and resolution');
  const newlyRequested=requests.slice(before).filter(r=>r.method==='GET'&&r.url===originalUrl);assert.equal(newlyRequested.length,0,'Submitting an unchanged image makes no redundant image request');
  await page.reload();await page.locator(`img[src="${originalUrl}"]`).first().evaluate(node=>node.decode());
  await page.getByRole('button',{name:'Image reply',exact:true}).first().click();await page.getByRole('dialog',{name:'Image preview',exact:true}).getByRole('button',{name:'Close file review'}).click();
 }
 if(process.env.BASELINE!=='1'){
  assert.deepEqual(Buffer.from(await(await fetch(native+originalUrl)).arrayBuffer()),bytes,'Reload recovery retains original pixels');
  await thumbnail.click();const dialog=page.getByRole('dialog',{name:'Image preview',exact:true});await dialog.getByRole('img',{name:'Document page 1'}).evaluate(node=>node.decode());
  for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
   await page.setViewportSize({width,height:850});await page.evaluate(value=>document.documentElement.style.zoom=String(value),zoom);
   await dialog.getByRole('textbox',{name:'File review feedback'}).fill('Retained image context');
   assert.ok(await dialog.getByRole('button',{name:'Send image reply'}).isVisible());
   if(process.env.IMAGE_SCREENSHOTS){await mkdir(process.env.IMAGE_SCREENSHOTS,{recursive:true});await page.screenshot({path:`${process.env.IMAGE_SCREENSHOTS}/image-${width}-${zoom}.png`});}
   await dialog.getByRole('button',{name:'Close file review'}).click();
   const posted=page.locator(`img[src="${originalUrl}"]`).last();await posted.scrollIntoViewIfNeeded();
   const dimensions=await posted.evaluate(async node=>{await node.decode();return[node.naturalWidth,node.naturalHeight];});assert.deepEqual(dimensions,[640,400]);
   if(process.env.IMAGE_SCREENSHOTS)await page.screenshot({path:`${process.env.IMAGE_SCREENSHOTS}/posted-${width}-${zoom}.png`});
   await posted.click();await dialog.waitFor();assert.equal(await dialog.getByRole('textbox',{name:'File review feedback'}).inputValue(),'Retained image context');
  }
  await page.setViewportSize({width:1280,height:850});await page.evaluate(()=>document.documentElement.style.zoom='1');
  await dialog.getByRole('button',{name:'Pen',exact:true}).click();const box=await dialog.getByLabel('Document annotations',{exact:true}).boundingBox();
  await page.mouse.move(box.x+box.width*.2,box.y+box.height*.3);await page.mouse.down();await page.mouse.move(box.x+box.width*.7,box.y+box.height*.6,{steps:8});await page.mouse.up();
  const priorTurns=turns.length;
  await page.evaluate(()=>window.imageWork={encode:0,decode:0});await dialog.getByRole('button',{name:'Send image reply'}).click();await dialog.waitFor({state:'detached'});
  await until(async()=>turns.length>priorTurns&&(await api('/api/agents/'+agent.id)).agent.status==='complete','Edited image turn completes');
  assert.equal((await page.evaluate(()=>window.imageWork)).encode,1);assert.ok(decisions.at(-1).files,'Edited image still uploads its distinct revision');
  const input=turns.at(-1).input.find(input=>input.type==='localImage');assert.ok(input);assert.notDeepEqual(await readFile(input.path),bytes,'Marked pixels differ from source');
  assert.equal((await readdir(join(root,'attachments'))).length,beforeAttachments+1);
  const first=await api(`/api/agents/${agent.id}/file-reviews`,{path});
  await writeFile(path,new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#acf"/></svg>').render().asPng());
  const changed=await api(`/api/agents/${agent.id}/file-reviews`,{path});assert.notEqual(changed.id,first.id,'Changed source pixels create a distinct revision');
  assert.deepEqual(Buffer.from(await(await fetch(native+originalUrl)).arrayBuffer()),bytes,'Source edits cannot mutate the retained original revision');
  assert.ok(!(await fetch(native+originalUrl.replace(`/agents/${agent.id}/`,'/agents/other/'))).ok,'Existing conversation ownership boundary remains');
  assert.deepEqual(errors,[]);console.log(JSON.stringify({baseline:false,browser:browser.browserType().name(),unchangedReplies:2,unchangedUploads:decisions.slice(0,2),editedUpload:decisions.at(-1),originalResolution:[640,400],sourceUrl:originalUrl,modelImageContext:true,zeroRedundantReplyImageRequests:true}));
 }
}finally{
 captures?.close();if(browser)await browser.close();if(proxy)await new Promise(done=>proxy.close(done));daemon.kill('SIGTERM');for(const client of rpc.clients)client.close();await new Promise(done=>rpc.close(done));await new Promise(done=>transport.close(done));
}
