import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {cpus,loadavg} from 'node:os';
const require = createRequire(import.meta.url);
const {chromium} = require('playwright');
const {WebSocketServer} = require('next/dist/compiled/ws');
const environment={cpu:cpus()[0].model,logicalCpus:cpus().length,initialLoad:loadavg()};
const width=1280,height=800,duration=3000,runs=Number(process.env.BENCH_RUNS??3);
assert.ok(Number.isInteger(runs)&&runs>0&&runs<=10);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const until=async check=>{for(let i=0;i<200;i++){if(check())return;await wait(50)}throw Error('Benchmark timeout')};
const summary=values=>{const v=values.toSorted((a,b)=>a-b);return {p50:v[Math.floor(v.length*.5)]??0,p95:v[Math.floor(v.length*.95)]??0}};
let viewerSocket;
const workers = new Set();
const server=createServer((req,res)=>{res.setHeader('content-type','text/html');res.end(`<!doctype html><canvas width="${width}" height="${height}"></canvas><script>
const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');
window.startScene=scene=>{clearInterval(window.animation);let frame=0;const draw=()=>{ctx.fillStyle='#f8f8f8';ctx.fillRect(0,0,${width},${height});ctx.font='20px sans-serif';ctx.fillStyle='#111';ctx.fillText('Browser sample',32,40);for(let i=0;i<40;i++){let y=80+i*28-(scene==='scroll'?(frame*6)%400:0);ctx.fillStyle=i%2?'#444':'#222';ctx.fillText('Project status '+i+'  Running  Ready  Sample browser text',32,y)}if(scene==='animation'){for(let i=0;i<30;i++){ctx.fillStyle=['#333','#888','#bbb'][i%3];ctx.fillRect((frame*7+i*73)%${width},100+(i*37)%600,36,24)}}frame++};draw();if(scene!=='static')window.animation=setInterval(draw,1000/30)};
window.connectViewer=async(codec,url)=>{let decoder;const socket=new WebSocket(url);socket.binaryType='arraybuffer';const ack=index=>requestAnimationFrame(()=>socket.send(JSON.stringify({index})));if(codec==='h264'){decoder=new VideoDecoder({output:frame=>{ctx.drawImage(frame,0,0);const index=frame.timestamp;frame.close();ack(index)},error:error=>{window.viewerError=String(error)}});decoder.configure({codec:'avc1.42001f',codedWidth:${width},codedHeight:${height},optimizeForLatency:true})}socket.onmessage=async event=>{const data=new Uint8Array(event.data),index=new DataView(data.buffer).getUint32(0);if(codec==='jpeg'){const bitmap=await createImageBitmap(new Blob([data.subarray(5)],{type:'image/jpeg'}));ctx.drawImage(bitmap,0,0);bitmap.close();ack(index)}else decoder.decode(new EncodedVideoChunk({type:data[4]?'key':'delta',timestamp:index,data:data.subarray(5)}))};socket.onclose=()=>decoder?.close();await new Promise(resolve=>socket.onopen=resolve);window.viewerSocket=socket};
</script>`)});
const sockets=new WebSocketServer({server});sockets.on('connection',socket=>{viewerSocket=socket});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({executablePath:process.env.TEST_BROWSER_EXECUTABLE??'/opt/oxroute-browser/current/chrome',chromiumSandbox:true});
const browserCdp=await browser.newBrowserCDPSession();
const cpu=async()=>Object.fromEntries((await browserCdp.send('SystemInfo.getProcessInfo')).processInfo.map(p=>[p.id,p.cpuTime]));
const cpuDelta=(a,b)=>Object.entries(b).reduce((total,[id,value])=>total+Math.max(0,value-(a[id]??0)),0);
const source=await browser.newPage({viewport:{width,height}}),viewer=await browser.newPage({viewport:{width,height}});
await source.goto(base);await viewer.goto(base);
const support=await viewer.evaluate(async()=>({decode:await VideoDecoder.isConfigSupported({codec:'avc1.42001f',codedWidth:1280,codedHeight:800}),encode:await VideoEncoder.isConfigSupported({codec:'avc1.42001f',width:1280,height:800,bitrate:2500000,framerate:30})}));
assert.ok(support.decode.supported);
const cdp=await source.context().newCDPSession(source),results=[];
try{
for(let run=1;run<=runs;run++)for(const scene of ['static','scroll','animation']){
  const frames=[];let started=performance.now();
  const capture=async frame=>{frames.push({image:Buffer.from(frame.data,'base64'),offset:performance.now()-started,captureMs:Date.now()-frame.metadata.timestamp*1000});await cdp.send('Page.screencastFrameAck',{sessionId:frame.sessionId})};
  cdp.on('Page.screencastFrame',capture);await source.bringToFront();await source.evaluate(scene=>window.startScene(scene),scene);
  const captureCpu=await cpu();started=performance.now();await cdp.send('Page.startScreencast',{format:'jpeg',quality:75,maxWidth:width,maxHeight:height,everyNthFrame:1});await wait(duration);await cdp.send('Page.stopScreencast');cdp.off('Page.screencastFrame',capture);await source.evaluate(()=>clearInterval(window.animation));
  const commonCpu=cpuDelta(captureCpu,await cpu());assert.ok(frames.length);
  let referenceBackground;
  for(const codec of ['jpeg','h264']){
    let worker,workerCpu=0,workerBuffer=Buffer.alloc(0),workerReady=false;
    let pending=false,latest=null,bytes=0,rendered=0,sent=0;const latency=[],captureLatency=[];
    const transmit=(index,payload)=>{const header=Buffer.alloc(4);header.writeUInt32BE(index);const data=Buffer.concat([header,payload]);bytes+=data.length;viewerSocket.send(data)};
    if(codec==='h264'){
      worker=spawn('uv',['run','--with','av==19.0.2','python',new URL('./browser-video-encoder.py',import.meta.url).pathname,String(width),String(height)],{stdio:['pipe','pipe','pipe']});
      workers.add(worker); worker.once('exit', () => workers.delete(worker));
      let err='';worker.stderr.on('data',chunk=>{err+=chunk;for(const line of err.split('\n').slice(0,-1)){try{const data=JSON.parse(line);if(data.ready)workerReady=true;if(data.cpuSeconds!==undefined)workerCpu=data.cpuSeconds}catch{}}err=err.slice(err.lastIndexOf('\n')+1)});
      worker.stdout.on('data',chunk=>{workerBuffer=Buffer.concat([workerBuffer,chunk]);while(workerBuffer.length>=8&&workerBuffer.length>=8+workerBuffer.readUInt32BE(4)){const index=workerBuffer.readUInt32BE(0),length=workerBuffer.readUInt32BE(4);transmit(index,workerBuffer.subarray(8,8+length));workerBuffer=workerBuffer.subarray(8+length)}});
      await until(()=>workerReady||worker.exitCode!==null);assert.equal(worker.exitCode,null,'Encoder setup failed');
    }
    await viewer.bringToFront();
    await viewer.evaluate(([codec,url])=>window.connectViewer(codec,url),[codec,base.replace('http:','ws:')]);await until(()=>viewerSocket?.readyState===1);
    const begin=performance.now(),startCpu=await cpu(),nodeCpu=process.cpuUsage();
    const send=frame=>{pending=true;sent++;if(codec==='jpeg')transmit(frame.index,Buffer.concat([Buffer.from([1]),frame.image]));else{const header=Buffer.alloc(8);header.writeUInt32BE(frame.index);header.writeUInt32BE(frame.image.length,4);worker.stdin.write(Buffer.concat([header,frame.image]))}};
    viewerSocket.on('message',raw=>{const {index}=JSON.parse(raw);rendered++;latency.push(performance.now()-begin-frames[index].offset);captureLatency.push(frames[index].captureMs);pending=false;if(latest){const frame=latest;latest=null;send(frame)}});
    for(let index=0;index<frames.length;index++){const frame={...frames[index],index};await wait(Math.max(0,frame.offset-(performance.now()-begin)));if(pending)latest=frame;else send(frame)}
    await until(()=>!pending&&!latest);await wait(Math.max(0,duration-(performance.now()-begin)));
    const chromeCpu=cpuDelta(startCpu,await cpu()),nodeUse=process.cpuUsage(nodeCpu);
    if(worker){worker.stdin.end();if(worker.exitCode===null)await new Promise(resolve=>worker.once('exit',resolve));assert.equal(worker.exitCode,0)}
    const error=await viewer.evaluate(()=>window.viewerError);assert.ok(!error,error);
    const background = await viewer.evaluate(()=>Array.from(ctx.getImageData(canvas.width-16,16,1,1).data));
    if(codec==='jpeg')referenceBackground=background;else assert.ok(background.every((value,index)=>Math.abs(value-referenceBackground[index])<=3), 'Candidate must preserve the source flat-field range');
    const jpegReferencePsnr = await viewer.evaluate(codec=>{
      const pixels=ctx.getImageData(0,0,canvas.width,canvas.height).data;
      if(codec==='jpeg'){window.referencePixels=pixels;return null}
      let error=0;for(let i=0;i<pixels.length;i++)if(i%4!==3)error+=(pixels[i]-window.referencePixels[i])**2;
      return error ? 10*Math.log10(255**2/(error/(pixels.length/4*3))) : null;
    },codec);
    if(process.env.SCREENSHOT_DIR){await mkdir(process.env.SCREENSHOT_DIR,{recursive:true});await viewer.screenshot({path:join(process.env.SCREENSHOT_DIR,`${run}-${scene}-${codec}.png`)})}
    console.error(`Run ${run} ${scene} ${codec}: ${rendered}/${frames.length} frames`);
    results.push({run,scene,codec,background,jpegReferencePsnr,sourceFrames:frames.length,sent,rendered,dropped:frames.length-rendered,bytes,kbps:bytes*8/duration,captureMs:summary(captureLatency),postCapturePresentationMs:summary(latency),commonCaptureCpuSeconds:commonCpu,viewerChromeCpuSeconds:chromeCpu,nodeCpuSeconds:(nodeUse.user+nodeUse.system)/1e6,encoderCpuSeconds:workerCpu});
    await viewer.evaluate(()=>window.viewerSocket.close());viewerSocket=null;await wait(100);
  }
}
console.log(JSON.stringify({width,height,runs,environment,durationMs:duration,chromium:browser.version(),support,method:'Identical recorded Chromium JPEG75 frames replayed at capture cadence; one outstanding frame and latest pending. H264 candidate transcodes source JPEG with software libx264 ultrafast CRF23 baseline zero-latency. Local WebSocket decode/draw-to-next-RAF acknowledgment; post-capture presentation-ready latency excludes measured common capture latency. CPU seconds include exact replay interval; no remote network/TLS or photon measurement.',results},null,2));
}finally{for (const worker of workers) { worker.stdin.end(); worker.kill("SIGTERM"); } await browser.close();await new Promise(resolve=>sockets.close(resolve));await new Promise(resolve=>server.close(resolve))}
