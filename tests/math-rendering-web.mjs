import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
const base=process.env.TEST_URL||'http://127.0.0.1:3962',version=(await(await fetch(base+'/api/version')).json()).version;
const agent={id:'math-source',name:'Equation context',backend:'codex',model:'gpt-6.2-sol',status:'complete',updatedAt:1};
const currency='About $65 for an adult ($30 application and $35 acceptance). Budget $4.75 hosting + $9.20 equipment + $2 support.';
const ranges='- **$1.25M–$2.75M per unit** planned\n- **$3.50M–$6.25M per unit** installed';
const source=String.raw`Before inline \(a^2+b^2=c^2\) and $x_1$ after.

\[
\frac{\sum_{k=1}^{n} k^2}{n}=\frac{(n+1)(2n+1)}{6}
\]

${currency}

${ranges}

Numeric inline $2+3$ remains math.

A $7 budget preserves $q^2$ inline.

That saves about **$850** ($596 federal, $252 California), assuming a move, and $y^2$ stays math.

Preserve **formatted prose**, [source](https://example.test/) and literal code:

~~~tex
\[literal\]
~~~

~~~math
x + literal
~~~

`+'`$literal$`'+String.raw`

\[\underbrace{x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x+x}_{\text{A longer equation scrolls within its own region}}\]`;
const entry={id:1,agentId:agent.id,kind:'said',text:source,at:1,detail:'',output:'',origin:''};
const browser=await chromium.launch();
try{
 const page=await browser.newPage({viewport:{width:1280,height:900}}),errors=[],writes=[];
 page.on('pageerror',error=>errors.push(String(error)));
 await page.addInitScript(()=>{window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};});
 await page.route('**/api/**',route=>{
  const path=new URL(route.request().url()).pathname,json=value=>route.fulfill({json:value});
  if(route.request().method()!=='GET'){if(path!=='/api/client-failures')writes.push(path);return json({});}
  if(path==='/api/version')return json({version});
  if(path==='/api/state')return json({mode:'ask',agents:[agent],archived:[],messages:{},tasks:[],taskNotes:[],inbox:[],paneLinks:{},quoteThreads:[],tags:{},boards:[],sources:[],models:[],backends:[]});
  if(path.startsWith('/api/agents/'))return json({agent,timeline:[entry],delivery:'start'});
  if(path==='/api/focus/agent')return json(agent);
  if(path==='/api/focus/task-priorities')return json({priorities:{},reviews:{},review:{changed:false}});
  if(path==='/api/focus')return json({suggestions:[],feedback:{}});
  return json([]);
 });
 await page.goto(base+'/?agent='+agent.id);
 const rendered=page.locator('[data-entry="1"]');await rendered.locator('mjx-container').first().waitFor();
 assert.equal(await rendered.locator('mjx-container').count(),7);
 assert.ok((await rendered.locator('p').first().boundingBox()).height<60,'Inline equations stay in the prose line flow');
 assert.ok((await rendered.locator('pre').nth(0).innerText()).includes('\\[literal\\]'));
 assert.ok((await rendered.locator('pre').nth(1).innerText()).includes('x + literal'));
 assert.ok((await rendered.innerText()).includes('$literal$'));
 assert.ok((await rendered.innerText()).includes(currency),'Currency amounts and prose retain literal dollars and spaces');
 assert.ok((await rendered.innerText()).includes('A $7 budget preserves'),'Currency remains literal alongside genuine math');
 assert.ok((await rendered.innerText()).includes('That saves about $850 ($596 federal, $252 California), assuming'),'Bold and parenthesised amounts stay literal');
 assert.ok((await rendered.innerText()).includes('$1.25M–$2.75M per unit'));
 assert.ok((await rendered.innerText()).includes('$3.50M–$6.25M per unit'));
 assert.equal(await rendered.locator('strong').first().innerText(),'$1.25M–$2.75M per unit');
 assert.ok(await rendered.getByText('$850',{exact:true}).count());
 assert.equal(await rendered.locator('strong').last().innerText(),'formatted prose');
 assert.equal(await rendered.getByRole('link',{name:'source',exact:true}).getAttribute('href'),'https://example.test/');
 const cdp=await page.context().newCDPSession(page);
 if(process.env.MATH_SCREENSHOTS)await mkdir(process.env.MATH_SCREENSHOTS,{recursive:true});
 for(const width of [1280,390])for(const zoom of [.8,1,1.25]){
  const viewport={width:Math.round(width/zoom),height:Math.round(900/zoom)};
  await page.setViewportSize(viewport);await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:zoom,mobile:false});
  await rendered.scrollIntoViewIfNeeded();
  assert.ok(await rendered.evaluate(node=>node.scrollWidth<=node.clientWidth+1),'Equations do not overflow the conversation');
  assert.ok(await rendered.locator('mjx-container[display="true"]').evaluateAll(nodes=>nodes.every(node=>node.clientWidth<=node.parentElement.clientWidth+1)));
  assert.ok(await rendered.locator('mjx-container[display="true"]').evaluateAll(nodes=>nodes.every(node=>{node.scrollLeft=node.scrollWidth;return node.scrollLeft+node.clientWidth>=node.scrollWidth-1;})),'Long equations remain horizontally reachable');
  if(process.env.MATH_SCREENSHOTS)await page.screenshot({path:join(process.env.MATH_SCREENSHOTS,'math-'+width+'-'+zoom+'.png')});
 }
 assert.deepEqual(errors,[]);assert.deepEqual(writes,[],'Rendering never submits or mutates source state');
 console.log('Real browser inline/display math, literal code, prose/links, zero writes and six wide/narrow zoom layouts pass.');
}finally{await browser.close();}
