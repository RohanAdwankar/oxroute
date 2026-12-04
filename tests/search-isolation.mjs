// Exercise real SQLite searches and HTTP disconnects without production data or inference.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,writeFile,readFile,rm,stat} from 'node:fs/promises';
import {spawn,execFileSync} from 'node:child_process';
import {resolve,join} from 'node:path';
import {createRequire} from 'node:module';
import {parse} from 'node:url';
import {chromium} from 'playwright';
const require=createRequire(import.meta.url),{WebSocketServer}=require('next/dist/compiled/ws'),{proxyRequest}=require('next/dist/server/lib/router-utils/proxy-request');
assert.ok(process.env.TEST_DAEMON);
const pause=ms=>new Promise(done=>setTimeout(done,ms));
const until=async(check,label)=>{for(let n=0;n<400;n++){if(await check())return;await pause(25);}assert.fail(label);};
const listen=s=>new Promise(done=>s.listen(0,'127.0.0.1',()=>done(s.address().port)));
await mkdir(resolve('.tmp'),{recursive:true});const root=await mkdtemp(resolve('.tmp/search-runtime-'));
const transport=createServer(),rpc=new WebSocketServer({server:transport}),rpcPort=await listen(transport);
const activeTurns=new Set();
rpc.on('connection',socket=>socket.on('message',raw=>{
 const {id,method,params={}}=JSON.parse(raw);if(id===undefined)return;let result={};
 if(method==='thread/start')result={thread:{id:crypto.randomUUID()}};
 if(method==='turn/start'){
  const turn={id:crypto.randomUUID(),status:'inProgress',items:[]};result={turn};activeTurns.add(turn.id);
  setTimeout(()=>{turn.status='completed';turn.items=[{id:crypto.randomUUID(),type:'agentMessage',text:'Local fixture completed.',phase:'final_answer'}];if(socket.readyState===1){for(const item of turn.items)socket.send(JSON.stringify({method:'item/completed',params:{threadId:params.threadId,item}}));socket.send(JSON.stringify({method:'turn/completed',params:{threadId:params.threadId,turn}}));}activeTurns.delete(turn.id);},15);
 }
 socket.send(JSON.stringify({id,result}));
}));
const reserve=createServer(),port=await listen(reserve);await new Promise(done=>reserve.close(done));
const base=`http://127.0.0.1:${port}`,database=join(root,'state.sqlite3'),config=join(root,'config.toml');
await writeFile(config,`owner="fixture"\nlisten="127.0.0.1:${port}"\nworkspace=${JSON.stringify(root)}\n[limits]\nmin_free_bytes=0\n[paths]\ndatabase=${JSON.stringify(database)}\nartifacts=${JSON.stringify(join(root,'artifacts'))}\nattachments=${JSON.stringify(join(root,'attachments'))}\n`);
let daemon,logs='';
const start=async()=>{const at=performance.now();daemon=spawn(process.env.TEST_DAEMON,[],{env:{PATH:process.env.PATH,HOME:root,LANG:'C.UTF-8',OXROUTE_LOG:'warn,oxroute_core::store=debug',CODEX_HOME:join(root,'codex'),OXROUTE_CONFIG:config,OXROUTE_CODEX_URL:`ws://127.0.0.1:${rpcPort}`,OXROUTE_CODEX_CLI:'/bin/false'},stdio:['ignore','pipe','pipe']});daemon.stdout.on('data',d=>logs+=d);daemon.stderr.on('data',d=>logs+=d);await until(async()=>{try{return(await fetch(base+'/api/health')).ok;}catch{return false;}},'Private daemon did not start');return performance.now()-at;};
const stop=async()=>{
 if(!daemon||daemon.exitCode!==null||daemon.signalCode!==null)return;
 await until(()=>activeTurns.size===0,'Local runtime turns did not complete');
 const exited=new Promise(done=>daemon.once('exit',done));let timer;
 daemon.kill('SIGTERM');await Promise.race([exited,new Promise(done=>timer=setTimeout(done,5000))]);clearTimeout(timer);
 if(daemon.exitCode===null&&daemon.signalCode===null){daemon.kill('SIGKILL');await exited;assert.fail('Private daemon did not shut down after completed fixture turns');}
};
const api=async(path,body)=>{const r=await fetch(base+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(r.status,200);return r.json();};
const proxy=createServer((req,res)=>{proxyRequest(req,res,parse((req.url.startsWith('/api/')&&req.url!=='/api/version'?base:process.env.TEST_URL??base)+req.url,true)).catch(()=>res.destroy());});
try{
 await start();for(const setting of ['automatic-titles','automatic-tags','recommendation-learning','next-action-suggestions'])await api('/api/'+setting,{enabled:false});
 const agent=await api('/api/agents',{});await stop();
 const seed=`import sqlite3,sys,json,time,os\np=sys.argv[1];agent=sys.argv[2];n=int(sys.argv[3]);c=sqlite3.connect(p)\nc.execute('PRAGMA journal_mode=WAL')\nc.execute('DROP INDEX entry_search_recent')\nbody=('Shared search evidence repeated across ordinary output. '*80)\nstart=time.monotonic()\nfor i in range(n):\n text='quartz sample '+str(i) if i else 'scarce historical marker'\n c.execute('INSERT INTO entries(agent_id,at,kind,text,detail,origin) VALUES(?,?,?,?,?,?)',(agent,1700000000+(i*7919)%n,'said',text,body,'fixture'))\nc.commit();c.execute('PRAGMA wal_checkpoint(TRUNCATE)');c.close()\nprint(json.dumps({'entries':n,'databaseBytes':os.path.getsize(p),'seedMs':round((time.monotonic()-start)*1000)}))`;
 const seeded=JSON.parse(execFileSync('uv',['run','--no-project','python','-c',seed,database,agent.id,process.env.SEARCH_ROWS??'24000'],{encoding:'utf8'}));
 const migrationMs=await start();await stop();const databaseGrowthBytes=(await stat(database)).size-seeded.databaseBytes;
 const indexBytes=Number(execFileSync('uv',['run','--no-project','python','-c',"import sqlite3,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); print(c.execute(\"SELECT sum(pgsize) FROM dbstat WHERE name='entry_search_recent'\").fetchone()[0])",database],{encoding:'utf8'}));assert.ok(indexBytes>0);const reopenedMs=await start();
 const proxyPort=await listen(proxy),via=`http://127.0.0.1:${proxyPort}`;
 const timings=[];
 for(const [label,q,expected]of [['short','qu',true],['common','quartz',true],['old','scarce historical marker',true],['absent','unmatched evidence phrase',false]]){
  const at=performance.now(),r=await fetch(via+'/api/search?q='+encodeURIComponent(q));assert.equal(r.status,200);const hits=await r.json();assert.equal(hits.length>0,expected);timings.push({label,ms:Math.round(performance.now()-at),results:hits.length});
  if(hits.length){const d=hits[0].destinations[0],context=await api(`/api/agents/${d.agentId}/context/${d.entryId}`);assert.ok(context.some(e=>e.id===d.entryId));}
 }
 const controller=new AbortController(),before=logs.length;
 const searching=fetch(via+'/api/search?q='+encodeURIComponent('∎'),{signal:controller.signal}).catch(e=>e);
 await pause(20);controller.abort();await searching;
 const at=performance.now();await Promise.all([api('/api/state'),api('/api/agents/'+agent.id)]);const ordinaryReadMs=Math.round(performance.now()-at);
 await until(()=>logs.slice(before).replace(/\x1b\[[0-9;]*m/g,'').includes('cancelled=true'),'HTTP disconnect did not cancel the obsolete SQLite search');
 const traces=logs.slice(before).split('\n').filter(l=>l.includes('session search finished')).map(l=>l.replace(/\x1b\[[0-9;]*m/g,''));
 assert.ok(ordinaryReadMs<1000,'Search does not block state/conversation reads');
 const uiTimings=[];
 if(process.env.SEARCH_COMPATIBILITY){
  for(const script of ['card-search','compact-search','task-search'])await new Promise((done,reject)=>{const child=spawn(process.execPath,['tests/'+script+'.mjs'],{env:{...process.env,TEST_URL:via,TEST_NATIVE_URL:base},stdio:'inherit'});child.on('error',reject);child.on('exit',code=>code===0?done():reject(new Error(script+' exited '+code)));});
 }
 if(process.env.TEST_URL){
  const browser=await chromium.launch();
  try{const page=await browser.newPage();await page.addInitScript(()=>{window.SharedWorker=class{port={postMessage(){},close(){}}};});await page.goto(via);await page.getByRole('button',{name:'Search sessions',exact:true}).click();const input=page.getByRole('searchbox',{name:'search all sessions',exact:true}),dialog=page.getByRole('dialog',{name:'Session search',exact:true});
   for(const q of ['qu','quartz','scarce historical marker','unmatched evidence phrase']){const at=performance.now(),response=page.waitForResponse(r=>{const u=new URL(r.url());return u.pathname==='/api/search'&&u.searchParams.get('q')===q;});await input.fill(q);const hits=await(await response).json();if(hits.length)await dialog.getByText(hits[0].text,{exact:true}).first().waitFor();else await dialog.getByText('No conversation matches.',{exact:true}).waitFor();uiTimings.push({queryChars:q.length,ms:Math.round(performance.now()-at),results:hits.length});}
  }finally{await browser.close();}
 }
 const result={seeded,databaseGrowthBytes,indexBytes,uiTimings,migrationMs:Math.round(migrationMs),reopenedMs:Math.round(reopenedMs),timings,ordinaryReadMs,cancellation:traces};
 if(process.env.SEARCH_EVIDENCE)await writeFile(process.env.SEARCH_EVIDENCE,JSON.stringify(result,null,2));
 console.log(JSON.stringify(result));
}finally{if(process.env.SEARCH_LOG)await writeFile(process.env.SEARCH_LOG,logs);await stop();proxy.closeAllConnections();if(proxy.listening)await new Promise(done=>proxy.close(done));for(const s of rpc.clients)s.terminate();await new Promise(done=>rpc.close(done));await new Promise(done=>transport.close(done));await rm(root,{recursive:true,force:true});}
