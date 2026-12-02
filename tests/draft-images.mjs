import assert from 'node:assert/strict';
import {fixturePresentation} from './fixture-state.mjs';
import {chromium,webkit} from 'playwright';
const browser=await(process.env.BROWSER==='webkit'?webkit:chromium).launch(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{});
const agent={id:'draft-picture',name:'Draft picture',backend:'codex',model:'fixture',status:'complete',updatedAt:1};
try{
 const page=await browser.newPage({viewport:{width:1280,height:900}}),writes=[];
 await page.addInitScript(()=>{
  window.SharedWorker=undefined;window.EventSource=class extends EventTarget{close(){}};
  const fetch=window.fetch;window.fetch=async(input,init)=>{
   if(init?.body instanceof FormData){window.sentImages=await Promise.all(init.body.getAll('files').map(async file=>btoa(String.fromCharCode(...new Uint8Array(await file.arrayBuffer())))));}
   return fetch(input,init);
  };
 });
 await page.route('**/api/**',async r=>{
  const path=new URL(r.request().url()).pathname;
  if(path==='/api/version')return r.continue();
  if(path==='/api/settings')return r.fulfill({json:fixturePresentation});
  if(r.request().method()==='POST'){
   assert.equal(path,'/api/say-attachments','Editing an attachment must not upload, review or send it');
   const form=await new Response(r.request().postDataBuffer(),{headers:{'content-type':r.request().headers()['content-type']}}).formData();
   writes.push({text:form.get('text'),files:await Promise.all(form.getAll('files').map(async f=>({name:f.name,type:f.type,bytes:Buffer.from(await f.arrayBuffer())})))});
   return r.fulfill({json:{ok:true}});
  }
  if(path==='/api/state')return r.fulfill({json:{mode:'ask',agents:[agent],archived:[],messages:{},tasks:[],taskNotes:[],inbox:[],paneLinks:{},tags:{},boards:[],sources:[],models:[],backends:[]}});
  if(path==='/api/terminals'||path==='/api/browsers')return r.fulfill({json:[]});
  return r.fulfill({json:{agent,timeline:[],delivery:'start'}});
 });
 await page.goto(`${process.env.TEST_URL}/?agent=${agent.id}`);
 const composer=page.locator('[data-composer]');await composer.fill('Keep the original draft');
 await composer.evaluate(async input=>{
  const canvas=document.createElement('canvas');canvas.width=400;canvas.height=240;const c=canvas.getContext('2d');c.fillStyle='white';c.fillRect(0,0,400,240);
  const blob=await new Promise(done=>canvas.toBlob(done,'image/png'));
  const data=new DataTransfer();data.items.add(new File([blob],'clipboard.png',{type:'image/png'}));
  input.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
 });
 const thumbnail=page.getByRole('button',{name:'Annotate clipboard.png',exact:true});await thumbnail.click();
 const dialog=page.getByRole('dialog',{name:'Image preview',exact:true});await dialog.waitFor();
 await dialog.getByRole('img',{name:'Document page 1',exact:true}).evaluate(async image=>image.decode());
 await dialog.getByRole('button',{name:'Close file review',exact:true}).click();
 assert.equal(writes.length,0);assert.equal(await composer.inputValue(),'Keep the original draft');
  const originalUrl=await thumbnail.locator('img').getAttribute('src');
  await thumbnail.click();await dialog.waitFor();await dialog.getByRole('button',{name:'Apply image annotations',exact:true}).click();await dialog.waitFor({state:'detached'});
  assert.equal(await thumbnail.locator('img').getAttribute('src'),originalUrl,'Applying an unchanged local image retains its loaded browser URL');
  assert.equal(writes.length,0,'Unchanged local image is not uploaded');assert.equal(await composer.inputValue(),'Keep the original draft');
 await thumbnail.focus();await page.keyboard.press('Enter');await dialog.waitFor();
 await dialog.getByRole('button',{name:'Pen',exact:true}).click();
 const surface=dialog.locator('svg[preserveAspectRatio="none"]');const box=await surface.boundingBox();
 await page.mouse.move(box.x+box.width*.2,box.y+box.height*.3);await page.mouse.down();await page.mouse.move(box.x+box.width*.6,box.y+box.height*.6,{steps:8});await page.mouse.up();
 await dialog.getByRole('textbox',{name:'File review feedback',exact:true}).fill('Inspect the marked area');
 if(process.env.SCREENSHOT)await page.screenshot({path:process.env.SCREENSHOT});
 await dialog.getByRole('button',{name:'Apply image annotations',exact:true}).click();await dialog.waitFor({state:'detached'});
 assert.equal(writes.length,0,'Apply updates only the local composer');
 await page.getByRole('button',{name:'Annotate clipboard-annotated.png',exact:true}).waitFor();
 assert.equal(await composer.inputValue(),'Keep the original draft\n\nInspect the marked area');
 await page.getByRole('button',{name:'Show the fleet',exact:true}).click();
 await page.getByRole('tab',{name:agent.name,exact:true}).click();await composer.waitFor();
 await page.getByRole('button',{name:'Annotate clipboard-annotated.png',exact:true}).waitFor();
 const firstDelivery=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/say-attachments'&&response.request().method()==='POST');
 await page.getByRole('button',{name:'Send message',exact:true}).click();await firstDelivery;assert.equal(writes.length,1);
 assert.equal(writes[0].files.length,1);assert.equal(writes[0].files[0].type,'image/png');
 const marked=await page.evaluate(async encoded=>{
  const image=new Image();image.src='data:image/png;base64,'+encoded;await image.decode();const c=document.createElement('canvas');c.width=image.width;c.height=image.height;const ctx=c.getContext('2d');ctx.drawImage(image,0,0);const data=ctx.getImageData(0,0,c.width,c.height).data;let count=0;for(let i=0;i<data.length;i+=4)if(data[i]>150&&data[i+1]<100&&data[i+2]<100)count++;return count;
 },await page.evaluate(()=>window.sentImages[0]));
 assert.ok(marked>30,'Delivered image includes the visible drawing');
 assert.equal(writes[0].text.replaceAll('\r\n','\n'),'Keep the original draft\n\nInspect the marked area');
 await page.getByRole('button',{name:'Attach files options',exact:true}).click();await page.getByRole('menuitem',{name:'Draw',exact:true}).click();
 const sketch=page.getByLabel('sketch',{exact:true}),bounds=await sketch.boundingBox();
 const line=async y=>{await page.mouse.move(bounds.x+bounds.width*.2,bounds.y+bounds.height*y);await page.mouse.down();await page.mouse.move(bounds.x+bounds.width*.8,bounds.y+bounds.height*y,{steps:8});await page.mouse.up();};
 assert.equal(await page.getByLabel('Marker color',{exact:true}).inputValue(),'#d23c2e');
 assert.equal(await page.getByLabel('Marker thickness',{exact:true}).inputValue(),'1');
 await line(.25);
 await page.getByLabel('Marker color',{exact:true}).fill('#2468c7');await page.getByLabel('Marker thickness',{exact:true}).selectOption('4');await line(.5);
 await page.getByLabel('Marker color',{exact:true}).fill('#28a745');await page.getByLabel('Marker thickness',{exact:true}).selectOption('0.5');await line(.75);
 await page.getByRole('button',{name:'Undo',exact:true}).click();
 for(const width of [1280,390]) {
  await page.setViewportSize({width,height:900});
  for(const name of ['Marker color','Marker thickness']){const bounds=await page.getByLabel(name,{exact:true}).boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width,'Marker controls remain visible at narrow widths');}
  if(process.env.SCREENSHOT)await page.screenshot({path:process.env.SCREENSHOT.replace('.png',`-drawing-${width}.png`)});
 }
 await page.setViewportSize({width:1280,height:900});

 const drawingDelivery=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/say-attachments'&&response.request().method()==='POST');
 await page.getByRole('button',{name:'Send the picture',exact:true}).click();await drawingDelivery;
 assert.equal(writes.length,2);assert.equal(writes[1].files[0].type,'image/png');
 const styles=await page.evaluate(async encoded=>{
  const image=new Image();image.src='data:image/png;base64,'+encoded;await image.decode();const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);const data=ctx.getImageData(0,0,canvas.width,canvas.height).data;let red=0,blue=0,green=0;
  for(let i=0;i<data.length;i+=4){if(data[i]>150&&data[i+1]<100&&data[i+2]<100)red++;if(data[i]<100&&data[i+1]<160&&data[i+2]>150)blue++;if(data[i]<100&&data[i+1]>120&&data[i+2]<120)green++;}return {red,blue,green};
 },await page.evaluate(()=>window.sentImages[0]));
 assert.ok(styles.red>100&&styles.blue>styles.red*2,'Export retains each stroke color and relative thickness');assert.equal(styles.green,0,'Undo removes only the last styled stroke');
 console.log('Pasted image previews open the shared annotator; cancel is safe, apply edits the draft locally, and navigation/send preserve the marked image and text without premature uploads.');
}finally{await browser.close();}
