import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {fixtureState,fixtureIntakeStatus,fixturePresentation} from './fixture-state.mjs';
const agent={id:'reading-context',name:'Reading context',backend:'codex',model:'fixture',status:'complete',updatedAt:1};
const text='Reading content stays at its requested size while navigation labels and source headers retain enough space for their text.';
const inbox={signal:{id:'source-context',source:'fixture',conversation:'source',threadKey:'thread',externalId:'message',author:'source',label:'Source context',text:'Retain the source request and its navigation.',at:1,attachments:[],root:true},state:'waiting',agentIds:[],suggested:null,outcome:'',review:{state:'response_needed',reason:'Source reply pending'}};
const state={...fixtureState({mode:'ask',nextActionMode:'ask',nextActionSuggestions:true,automaticTitles:false,automaticTags:false,recommendationLearning:false,defaultModel:'fixture',artifactRoot:'/fixtures/artifacts',sources:[],models:[],backends:[]},[agent]),messages:{[agent.id]:text},inbox:[inbox],inboxWaiting:1};
const browser=await chromium.launch();let page,snapshotReads=0;const errors=[],consoleErrors=[],unknownReads=new Set();
try{
 page=await browser.newPage({viewport:{width:1701,height:941}});const writes=[];page.on('pageerror',e=>errors.push(String(e)));page.on('console',message=>{if(message.type()==='error')consoleErrors.push(message.text());});
 await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};});
 await page.route('**/api/**',route=>{const path=new URL(route.request().url()).pathname;if(route.request().method()!=='GET')writes.push(path);else unknownReads.add(path);return route.fulfill({status:501,json:{error:'Fixture endpoint is undeclared'}});});
 await page.route('**/api/version',route=>route.continue());
 await page.route('**/api/settings',route=>route.fulfill({json:fixturePresentation}));
 await page.route('**/api/intake/policies',route=>route.fulfill({json:fixtureIntakeStatus}));
 await page.route('**/api/state',route=>{snapshotReads++;return route.fulfill({json:state});});
 for(const path of ['terminals','browsers'])await page.route(`**/api/${path}`,route=>route.fulfill({json:[]}));
 await page.route('**/api/focus',route=>route.fulfill({json:{suggestions:[],feedback:{}}}));
 await page.route('**/api/agents/*',route=>route.fulfill({json:{agent,timeline:[{id:1,agentId:agent.id,kind:'said',text,detail:'',at:1}],delivery:'start'}}));
 const metrics=()=>page.evaluate(()=>{
  const measure=(node,parent)=>{const range=document.createRange();range.selectNodeContents(node);const text=range.getBoundingClientRect(),box=parent.getBoundingClientRect();return{top:text.top-box.top,bottom:box.bottom-text.bottom,height:box.height,font:parseFloat(getComputedStyle(node).fontSize)};};
  const title=document.querySelector('[data-pane-title]'),tab=document.querySelector('[role="tab"][aria-selected="true"]'),heading=document.querySelector('[data-inbox-header]')||document.querySelector('aside>div');
  const input=document.querySelector('[data-composer]'),style=getComputedStyle(input);
  const tag=document.querySelector('input[aria-label="add a tag"]'),tagStyle=getComputedStyle(tag),canvas=document.createElement('canvas').getContext('2d');canvas.font=`${tagStyle.fontWeight} ${tagStyle.fontSize} ${tagStyle.fontFamily}`;
  const tagWidth=canvas.measureText(tag.placeholder).width+parseFloat(tagStyle.paddingLeft)+parseFloat(tagStyle.paddingRight);
  return{pane:measure(title,title.closest('[data-pane-header]')),tab:measure(tab,tab.closest('nav')),inbox:measure(heading.querySelector('span'),heading),icon:document.querySelector('button[aria-label="Settings"] svg').getBoundingClientRect().height,font:parseFloat(getComputedStyle(document.querySelector('[data-entry="1"] p')).fontSize),composer:{height:input.clientHeight,scroll:input.scrollHeight,line:parseFloat(style.lineHeight),overflow:style.overflowY},tag:{visible:tag.getClientRects().length>0,width:tag.clientWidth,needed:tagWidth},overflow:document.documentElement.scrollWidth>innerWidth,viewport:innerWidth,scrollWidth:document.documentElement.scrollWidth};
 });
 const menuFits=async(menu)=>{await page.evaluate(()=>new Promise(requestAnimationFrame));const box=await menu.boundingBox(),view=await page.evaluate(()=>({left:visualViewport.offsetLeft,top:visualViewport.offsetTop,width:visualViewport.width,height:visualViewport.height}));assert.ok(box.x>=view.left-1&&box.y>=view.top-1&&box.x+box.width<=view.left+view.width+1&&box.y+box.height<=view.top+view.height+1,`Menu fits the visible viewport: ${JSON.stringify({box,view})}`);};
 const checkMenu=async(menu)=>{
  await menu.waitFor();const url=page.url();
  for(const key of [null,'Control+-','Control+=']){if(key)await page.keyboard.press(key);await menuFits(menu);}
  await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:1.25});await menuFits(menu);
  if(process.env.HIGH_ZOOM_SCREENSHOTS)await page.screenshot({path:`${process.env.HIGH_ZOOM_SCREENSHOTS}/pinch-menu.png`});
  await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:1});await menuFits(menu);
  await menu.locator('button').last().scrollIntoViewIfNeeded();await page.keyboard.press('Escape');await menu.waitFor({state:'hidden'});assert.equal(page.url(),url,'Closing a menu preserves the current conversation');
 };
 const cdp=await page.context().newCDPSession(page);
 const observations=[];
 for(const width of [1701,390]){
  await page.setViewportSize({width,height:941});await page.goto(`${process.env.TEST_URL}/?agent=${agent.id}`);const composer=page.locator('[data-composer]');await composer.waitFor({state:'attached'});if(!await composer.isVisible())await page.getByRole('button',{name:'Show or hide the inbox',exact:true}).click();await composer.fill('Retained reply draft.');
  await page.waitForLoadState('networkidle',{timeout:3000}).catch(error=>{throw new Error(`Data reads did not settle (${snapshotReads} snapshots): ${error.message}`);});
  if(!await page.locator('[data-inbox-item]').isVisible())await page.getByRole('button',{name:'Show or hide the inbox',exact:true}).click();
  if(width===1701&&!process.env.HIGH_ZOOM_BASELINE){await page.getByRole('button',{name:'Settings',exact:true}).click();const settings=page.getByRole('dialog',{name:'settings',exact:true});await settings.locator('section').filter({has:page.getByText('Scale panes with width',{exact:true})}).getByRole('button').nth(1).click();await page.keyboard.press('Escape');await settings.waitFor({state:'hidden'});assert.equal(await page.locator('html').getAttribute('data-scale-panes'),'on');}
  await page.keyboard.press('Control+0');const normal=await metrics();
  for(const scale of [50,100,200,400,500]){
   await page.keyboard.press('Control+0');for(let step=100;step<scale;step+=10)await page.keyboard.press('Control+=');for(let step=100;step>scale;step-=10)await page.keyboard.press('Control+-');
   const result=await metrics();observations.push({width,scale,...result});
   if(process.env.HIGH_ZOOM_SCREENSHOTS){await mkdir(process.env.HIGH_ZOOM_SCREENSHOTS,{recursive:true});await page.screenshot({path:`${process.env.HIGH_ZOOM_SCREENSHOTS}/${width}-${scale}.png`});}
   if(process.env.HIGH_ZOOM_BASELINE){if(width===1701&&scale===500){assert.ok(result.pane.top<0||result.pane.bottom<0||result.tab.top<0||result.tab.bottom<0);break;}continue;}
   assert.ok(Math.abs(result.font-normal.font*scale/100)<.2,'Reading text retains the full requested scale');assert.ok(result.icon<=normal.icon+.2,'Accepted icon cap remains');assert.ok(!result.overflow,'Page stays within its viewport');
   if(await composer.isVisible()){assert.ok(result.composer.height>=result.composer.line,'A populated composer retains a readable text line');assert.ok(result.composer.scroll<=result.composer.height+1||result.composer.overflow==='auto','Wrapped draft text remains readable or scrollable');}
   if(result.tag.visible)assert.ok(result.tag.width+1>=result.tag.needed,'Header input preserves its complete action placeholder');
   for(const key of width===1701?['pane','tab','inbox']:['tab','inbox'])assert.ok(result[key].top>=-1&&result[key].bottom>=-1,`${key} text fits its row at ${scale}%: ${JSON.stringify(result[key])}`);
   if(scale>=200||scale===50){await page.getByRole('tab',{name:agent.name,exact:true}).click({button:'right'});const tabs=page.getByRole('menu',{name:'Tab actions',exact:true});await tabs.waitFor();if(process.env.HIGH_ZOOM_SCREENSHOTS)await page.screenshot({path:`${process.env.HIGH_ZOOM_SCREENSHOTS}/tabs-${width}-${scale}.png`});await checkMenu(tabs);await page.getByRole('button',{name:'Continue next actions automatically options',exact:true}).click();const dropdown=page.getByRole('menu').filter({has:page.getByRole('menuitemcheckbox',{name:'Suggest next actions',exact:true})});await checkMenu(dropdown);}
   assert.equal(await composer.inputValue(),'Retained reply draft.');
   if(scale===400&&!process.env.HIGH_ZOOM_BASELINE){for(const zoom of [.8,1,1.25]){const viewport={width:Math.round(width/zoom),height:Math.round(941/zoom)};await page.setViewportSize(viewport);await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:zoom,mobile:false});const scaled=await metrics();assert.ok(!scaled.overflow,JSON.stringify({width,zoom,...scaled}));for(const key of width===1701?['pane','tab','inbox']:['tab','inbox'])assert.ok(scaled[key].top>=-1&&scaled[key].bottom>=-1,'Enlarged headers fit at browser viewport scales');if(process.env.HIGH_ZOOM_SCREENSHOTS)await page.screenshot({path:`${process.env.HIGH_ZOOM_SCREENSHOTS}/browser-${width}-${zoom}.png`});}await cdp.send('Emulation.clearDeviceMetricsOverride');await page.setViewportSize({width,height:941});}
   if(width===390&&scale===400&&!process.env.HIGH_ZOOM_BASELINE){const tasks=page.getByRole('button',{name:'Show or hide tasks',exact:true}),inboxToggle=page.getByRole('button',{name:'Show or hide the inbox',exact:true});await tasks.click();const search=page.getByRole('searchbox',{name:'Search tasks',exact:true});await search.fill('Retained search');assert.equal(await search.inputValue(),'Retained search');assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Both sidebars share the viewport without replacing saved widths');await tasks.click();await inboxToggle.click();await composer.waitFor({state:'visible'});await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));const draft=await composer.evaluate(input=>({height:input.clientHeight,scroll:input.scrollHeight,font:parseFloat(getComputedStyle(input).fontSize),overflow:getComputedStyle(input).overflowY}));assert.ok(draft.height>=draft.font&&(draft.scroll<=draft.height+1||draft.overflow==='auto'),'Draft stays readable after a narrow layout change');if(process.env.HIGH_ZOOM_SCREENSHOTS)await page.screenshot({path:`${process.env.HIGH_ZOOM_SCREENSHOTS}/draft-narrow.png`});await inboxToggle.click();}
  }
  if(!process.env.HIGH_ZOOM_BASELINE){await page.reload();await page.locator('[data-composer]').waitFor({state:'attached'});await page.waitForFunction(expected=>parseFloat(getComputedStyle(document.querySelector('[data-entry="1"] p')).fontSize)===expected,normal.font*5);assert.equal(await page.locator('[data-composer]').inputValue(),'Retained reply draft.');}
  await page.keyboard.press('Control+0');
 }
 if(process.env.HIGH_ZOOM_SCREENSHOTS)await writeFile(`${process.env.HIGH_ZOOM_SCREENSHOTS}/metrics.json`,JSON.stringify(observations));
 assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);assert.deepEqual([...unknownReads],[],'Required API fixtures are declared');console.log(process.env.HIGH_ZOOM_BASELINE?'Reproduced high text zoom clipping with capped icons.':'Headers/tabs fit requested text at 50/100/200/400/500 percent on desktop/narrow layouts; icon caps, drafts and read-only navigation remain.');
}catch(error){if(process.env.HIGH_ZOOM_SCREENSHOTS&&page){await writeFile(`${process.env.HIGH_ZOOM_SCREENSHOTS}/failure.json`,JSON.stringify({errors,consoleErrors,unknownReads:[...unknownReads],url:page.url(),overflow:await page.evaluate(()=>[...document.querySelectorAll('body *')].map(n=>({tag:n.tagName,role:n.getAttribute('role'),label:n.getAttribute('aria-label'),class:n.className?.toString().slice(0,150),right:n.getBoundingClientRect().right,width:n.getBoundingClientRect().width})).filter(n=>n.right>innerWidth&&n.width>0).slice(0,16))}));await page.screenshot({path:`${process.env.HIGH_ZOOM_SCREENSHOTS}/failure.png`}).catch(()=>{});}throw error;}
finally{await browser.close();}
