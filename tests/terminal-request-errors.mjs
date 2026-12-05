import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {chromium} from 'playwright';
import {fixturePresentation} from './fixture-state.mjs';
const base=process.env.TEST_URL,out=process.env.TEST_OUTPUT;assert.ok(base&&out);await mkdir(out,{recursive:true});await mkdir(resolve('.tmp'),{recursive:true});
const extension=await mkdtemp(resolve('.tmp/terminal-zoom-'));await writeFile(join(extension,'manifest.json'),JSON.stringify({manifest_version:3,name:'Terminal zoom fixture',version:'1.0',permissions:['tabs'],background:{service_worker:'worker.js'}}));await writeFile(join(extension,'worker.js'),'chrome.runtime.onInstalled.addListener(()=>{});');
const profile=await mkdtemp(resolve('.tmp/terminal-profile-'));
const browser=await chromium.launchPersistentContext(profile,{headless:true,channel:'chromium',viewport:{width:1280,height:900},args:[`--disable-extensions-except=${extension}`,`--load-extension=${extension}`]});
const version=process.env.TEST_VERSION??(await readFile('.next/BUILD_ID','utf8')).trim();
const terminal={id:'terminal_fixture',name:'Shared terminal',pending:[],granted:[]},errors=[];let inputRequests=0,resizeFail=true,reads=0,historyRequests=0,protocolRequests=0,protocolSent=false;
try {
 const page=browser.pages()[0];page.on('pageerror',e=>errors.push(String(e)));
 await page.addInitScript(id=>{localStorage.setItem(`oxroute.terminal.${id}`,'fixture-controller');window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};},terminal.id);
 await page.route('**/api/**',async route=>{
  const path=new URL(route.request().url()).pathname;
  const json=value=>route.fulfill({json:value});
  if(path==='/api/state')return json({mode:'ask',agents:[],archived:[],messages:{},tasks:[],taskNotes:[],inbox:[],paneLinks:{},tags:{},boards:[],sources:[],models:[],backends:[]});
  if(path==='/api/version')return json({version});
  if(path==='/api/focus')return json({suggestions:[],feedback:{}});
  if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
  if(path==='/api/settings')return json(fixturePresentation);
  if(path==='/api/terminals')return json([terminal]);
  if(path.endsWith('/input')){if(route.request().postDataJSON().automated){protocolRequests++;return json({ok:true});}inputRequests++;return inputRequests===1?route.abort('failed'):json({ok:true});}
  if(path.endsWith('/history')){historyRequests++;return route.abort('failed');}
  if(path.endsWith('/resize'))return resizeFail?route.abort('failed'):json({ok:true});
  if(path==='/api/terminals/'+terminal.id){const initial=reads++===0,protocol=!protocolSent&&inputRequests===1&&reads>3;if(protocol)protocolSent=true;await new Promise(done=>setTimeout(done,100));return json({terminal,bytes:initial?[...Buffer.from('\x1b[?1049hOperation finished.\r\n$ ')]:protocol?[27,91,54,110]:[],end:24,reset:false});}
  return json([]);
 });
 await page.goto(base+'/?agent='+terminal.id,{waitUntil:'domcontentloaded'});const pane=page.locator('[data-terminal-pane]');
 await pane.locator('.xterm:visible .xterm-rows').getByText('Operation finished.').waitFor();
 await pane.locator('.xterm:visible .xterm-helper-textarea').focus();await page.keyboard.type('x');
 if(process.env.EXPECT_GENERIC){await pane.getByRole('alert').filter({hasText:/Failed to fetch/}).first().waitFor();assert.ok(!(await pane.getByRole('alert').allTextContents()).join(' ').includes('Terminal input:'));console.log('Baseline reproduced: a failed terminal request loses operation identity.');await browser.close();process.exit(0);}
 const inputError=pane.getByRole('alert').filter({hasText:'Terminal input: connection lost'});await inputError.waitFor();
 await pane.getByRole('alert').filter({hasText:'Terminal resize: connection lost'}).waitFor();
 await page.waitForTimeout(1000);assert.equal(inputRequests,1,'Successful polls must not replay unconfirmed input');assert.ok(reads>2);assert.ok(protocolRequests>0,'Fresh device query must receive an automatic reply');assert.equal(await inputError.count(),1,'Successful polls preserve input failure');
 await pane.locator('.xterm:visible .xterm-screen').hover();await page.mouse.wheel(0,-200);
 const historyError=pane.getByRole('alert').filter({hasText:'Terminal history: connection lost.'});await historyError.waitFor();assert.ok(!(await historyError.textContent()).includes('Reconnecting'));await page.waitForTimeout(500);assert.equal(historyRequests,1,'History reads must not promise an automatic retry');
 const worker=browser.serviceWorkers()[0]??await browser.waitForEvent('serviceworker');
 for(const width of [1280,500])for(const zoom of [.8,1,1.25]){
  await page.setViewportSize({width,height:900});await worker.evaluate(async factor=>{const tabs=await chrome.tabs.query({});await chrome.tabs.setZoom(tabs.find(tab=>tab.url?.startsWith('http://127.0.0.1:')).id,factor);},zoom);
  await page.waitForFunction(z=>Math.abs(devicePixelRatio-z)<.02,zoom);await inputError.waitFor();
  const box=await inputError.boundingBox(),viewport=await page.evaluate(()=>({width:innerWidth,height:innerHeight}));assert.ok(box&&box.x>=0&&box.x+box.width<=viewport.width+1&&box.y+box.height<viewport.height,'Error remains readable and reachable');
  await page.screenshot({path:join(out,`errors-${width}-${zoom}.png`)});
 }
 resizeFail=false;await page.setViewportSize({width:1100,height:800});await pane.getByRole('alert').filter({hasText:'Terminal resize:'}).waitFor({state:'detached'});await inputError.waitFor();
 await pane.locator('.xterm:visible .xterm-helper-textarea').focus();await page.keyboard.type('y');await inputError.waitFor({state:'detached'});assert.equal(inputRequests,2);assert.deepEqual(errors,[]);
 console.log(JSON.stringify({passed:true,cases:6,inputRequests,protocolRequests,noReplay:true,separateRecovery:true,successfulOutputPreserved:true,errors}));
} catch(error) {await browser.pages()[0]?.screenshot({path:join(out,'failure.png')});await writeFile(join(out,'failure.txt'),await browser.pages()[0]?.locator('body').innerText()+'\n'+JSON.stringify(errors));throw error;} finally {await browser.close();}
