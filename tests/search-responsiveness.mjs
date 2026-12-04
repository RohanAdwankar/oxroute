import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mkdir } from 'node:fs/promises';
const base = process.env.TEST_URL;
assert.ok(base);
const agents = Array.from({length: 12}, (_, i) => ({id: `session-${i}`, name: `Session ${i}`, status: 'complete', backend: 'codex', model: 'test', updatedAt: 0}));
const state = {mode:'ask',agents,archived:[],messages:{},tasks:[],taskNotes:[],inbox:[],paneLinks:{},quoteThreads:[],tags:{},boards:[],sources:[],models:[],backends:[]};
const browser = await (process.env.BROWSER==='webkit'?webkit:chromium).launch(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{});
const page = await browser.newPage({reducedMotion:'reduce'});
const gates = new Map();
const pending = query => { let release; const promise = new Promise(resolve => { release = resolve; }); gates.set(query,{promise,release}); };
pending('quartz'); pending('cobalt'); pending('quartz r');
const warmed = new Set(), requests = new Map(), failures = [];
let pendingAgentReads=0;
const requested=async query=>{for(let n=0;n<150;n++){if(requests.has(query))return;await page.waitForTimeout(20);}assert.fail('Search request did not start');};
await page.addInitScript(() => { window.SharedWorker = class {port = {postMessage(){},close(){}}}; });
await page.route('**/api/**', async route => {
 const url = new URL(route.request().url()), path = url.pathname;
 if(path==='/api/version') return route.continue();
 if(path==='/api/state') return route.fulfill({json:state});
 if(path==='/api/terminals') return route.fulfill({json:[]});
 if(path==='/api/client-failures') { failures.push(route.request().postDataJSON()); return route.fulfill({json:{}}); }
 if(path==='/api/search/native') return route.fulfill({json:[{backend:'codex',sessionId:'native',name:'Native session',preview:'Native words',updatedAt:1}]});
 if(path==='/api/native-preview') return route.fulfill({json:[{role:'user',text:'Native conversation is available'}]});
 if(path==='/api/search') {
  const query=url.searchParams.get('q'); requests.set(query,route.request());
  if(gates.has(query)) await gates.get(query).promise;
  return route.fulfill({json:[{at:1,kind:'said',text:`${query} result`,detail:'',origin:'',destinations:[{agentId:agents[0].id,agentName:agents[0].name,entryId:7}]}]});
 }
 if(path.includes('/context/')) return route.fulfill({json:[{id:7,agentId:agents[0].id,kind:'said',text:'Matching context',detail:'',at:1}]});
 if(path.startsWith('/api/agents/')) {
  const id=path.split('/').at(-1); warmed.add(id);
  pendingAgentReads++;
  try{await new Promise(resolve=>setTimeout(resolve,100));return await route.fulfill({json:{agent:agents.find(a=>a.id===id),timeline:[],hasEarlier:false,delivery:'start'}});}
  finally{pendingAgentReads--;}
 }
 return route.fulfill({json:[]});
});
try {
 await page.goto(base);
 await page.getByRole('button',{name:'Search sessions',exact:true}).click();
 const input=page.getByRole('searchbox',{name:'search all sessions',exact:true});
 const dialog=page.getByRole('dialog',{name:'Session search',exact:true});
 const count=warmed.size;
 await input.fill('quartz');
 await dialog.getByText('Native conversation is available',{exact:true}).waitFor();
 assert.ok(requests.has('quartz'));
 assert.equal(warmed.size,count,'Prefetch pauses during interactive search');
 gates.get('quartz').release();
 await dialog.getByText('quartz result',{exact:true}).waitFor();
 await dialog.getByText('Matching context',{exact:true}).waitFor();
 await input.fill('quartz r');
 await requested('quartz r');
 assert.ok(await dialog.getByText('quartz result',{exact:true}).isVisible(),'A known matching result remains usable during refinement');
 gates.get('quartz r').release();
 await dialog.getByText('quartz r result',{exact:true}).waitFor();
 for(const code of [0xC0,0x395,0x416]){
  const upper=String.fromCodePoint(code)+'token',lower=upper.toLowerCase();pending(lower);
  await input.fill(upper);await dialog.getByText(upper+' result',{exact:true}).waitFor();
  await input.fill(lower);await requested(lower);
  assert.equal(await dialog.getByText(upper+' result',{exact:true}).count(),0,'A Unicode case edit cannot expose an unproven stale literal match');
  gates.get(lower).release();await dialog.getByText(lower+' result',{exact:true}).waitFor();
 }
 await input.fill('cobalt');
 await page.waitForFunction(()=>document.querySelector('[aria-label="search all sessions"]').value==='cobalt');
 await requested('cobalt');
 await input.fill('topaz');
 await dialog.getByText('topaz result',{exact:true}).waitFor();
 assert.ok(requests.get('cobalt').failure(),'Superseded requests are aborted');
 gates.get('cobalt').release();
 const clear=async field=>{
  const point=await field.evaluate(input=>{const box=input.getBoundingClientRect(),style=getComputedStyle(input);return{x:box.right-(parseFloat(style.paddingRight)+7)*box.width/input.offsetWidth,y:box.y+box.height/2};});
  await page.mouse.click(point.x,point.y);assert.equal(await field.inputValue(),'','The native clear control remains functional');
 };
 if(process.env.SEARCH_SCREENSHOTS)await mkdir(process.env.SEARCH_SCREENSHOTS,{recursive:true});
 for(const scheme of ['light','dark'])for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
  await page.emulateMedia({colorScheme:scheme});await page.evaluate(scheme=>document.documentElement.dataset.theme=scheme,scheme);await page.setViewportSize({width,height:900});await page.evaluate(zoom=>document.documentElement.style.zoom=String(zoom),zoom);
  await input.fill('topaz');await dialog.getByText('topaz result',{exact:true}).waitFor();
  const bounds=await dialog.boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width&&bounds.y+bounds.height<=900,'Search controls and scroll regions fit the viewport');
  if(process.env.SEARCH_SCREENSHOTS)await page.screenshot({path:`${process.env.SEARCH_SCREENSHOTS}/search-${scheme}-${width}-${zoom}.png`});
  await clear(input);
 }
 await page.evaluate(()=>document.documentElement.style.zoom='1');await page.setViewportSize({width:1280,height:900});
 await page.getByRole('button',{name:'Close search',exact:true}).click();
 await page.getByRole('button',{name:'Show or hide tasks',exact:true}).click();
 const taskSearch=page.getByRole('searchbox',{name:'Search tasks',exact:true});await taskSearch.fill('Retained task');if(process.env.SEARCH_SCREENSHOTS)await page.screenshot({path:process.env.SEARCH_SCREENSHOTS+'/task-search.png'});await clear(taskSearch);
 for(let i=0;i<100&&(warmed.size<agents.length||pendingAgentReads);i++) await page.waitForTimeout(20);
 assert.equal(warmed.size,agents.length,'Conversation prefetch resumes after closing search');
 assert.equal(pendingAgentReads,0,'All delayed responses settle before route teardown');
 assert.equal(failures.length,0,'Cancellation does not report a client failure');
 console.log('Native results remain usable during a slow stored search; stale reads cancel; conversation prefetch pauses and resumes.');
} finally { for(const gate of gates.values())gate.release(); await page.unrouteAll({behavior:'wait'}); await browser.close(); }
