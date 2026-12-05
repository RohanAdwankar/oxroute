// Real Chromium + disposable daemon + local app-server transport. No accounts,
// external sites, credentials or shared services are used by this fixture.
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import {baseEnv} from './daemon-env.mjs';

assert.ok(process.env.TEST_DAEMON && process.env.TEST_URL);
const { WebSocketServer, WebSocket } = createRequire(import.meta.url)('next/dist/compiled/ws');
await mkdir(resolve('.tmp'), { recursive: true });
const root = await mkdtemp(resolve('.tmp/browser-handoff-'));
const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));
const pause = ms => new Promise(done => setTimeout(done, ms));
const until = async check => { for (let i = 0; i < 150; i++) { if (await check()) return; await pause(100); } assert.fail('Condition did not settle'); };
const rpcHttp = createServer(), rpc = new WebSocketServer({ server: rpcHttp });
const rpcPort = await listen(rpcHttp);
const turns = [];
let sequence = 0;
rpc.on('connection', socket => socket.on('message', raw => {
  const { id, method, params = {} } = JSON.parse(raw);
  if (id === undefined) return;
  let result = {};
  if (method === 'thread/start') result = { thread: { id: `thread-${++sequence}` } };
  if (method === 'thread/resume') result = { thread: { id: params.threadId } };
  if (method === 'turn/start') {
    const turn = { id: `turn-${++sequence}`, status: 'completed' };
    result = { turn };
    if (!params.outputSchema) turns.push(params.input);
    setTimeout(() => {
      for (const [method, extra] of [['turn/started', { turn }], ['item/completed', { item: { id: 'reply-' + sequence, type: 'agentMessage', text: 'Browser task resumed.', phase: 'final_answer' } }], ['turn/completed', { turn }]]) {
        if (socket.readyState === 1) socket.send(JSON.stringify({ method, params: { threadId: params.threadId, ...extra } }));
      }
    }, 20);
  }
  socket.send(JSON.stringify({ id, result }));
}));
const reserve = createServer(), port = process.env.TEST_PORT ? Number(process.env.TEST_PORT) : await listen(reserve);
if (reserve.listening) await new Promise(done => reserve.close(done));
const native = `http://127.0.0.1:${port}`, config = join(root, 'config.toml');
await writeFile(config, `owner = "fixture"\nlisten = "127.0.0.1:${port}"\nworkspace = ${JSON.stringify(root)}\n[limits]\nmin_free_bytes = 0\n[paths]\ndatabase = ${JSON.stringify(join(root, 'test.sqlite3'))}\nartifacts = ${JSON.stringify(join(root, 'artifacts'))}\nattachments = ${JSON.stringify(join(root, 'attachments'))}\n`);
const sandbox = process.env.TEST_BROWSER_SANDBOX ?? 'false';
assert.ok(['true', 'false'].includes(sandbox));
const start = () => spawn(process.env.TEST_DAEMON, [], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...baseEnv, HOME: root, CODEX_HOME: join(root, 'codex'), OXROUTE_CONFIG: config, OXROUTE_CODEX_URL: `ws://127.0.0.1:${rpcPort}`, OXROUTE_CODEX_CLI: '/bin/false', OXROUTE_BROWSER_EXECUTABLE: process.env.TEST_BROWSER_EXECUTABLE ?? chromium.executablePath(), OXROUTE_BROWSER_SANDBOX: sandbox, OXROUTE_NEXT_ACTION_SUGGESTIONS: 'false' } });
let daemon = start();
const proxy = createServer((req, res) => {
  const target = new URL(req.url, req.url.startsWith('/api/') && !req.url.startsWith('/api/version') ? native : process.env.TEST_URL);
  const upstream = request(target, { method: req.method, headers: req.headers }, reply => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(upstream); res.on('close', () => upstream.destroy());
});
// Exercise the same-origin WebSocket through Next's rewrite, not a direct CDP connection.
const tunnels = new Set();
proxy.on('upgrade', (req, socket, head) => {
  const destination = new URL(process.env.TEST_URL);
  const upstream = connect(Number(destination.port), destination.hostname, () => {
    upstream.write(req.method + ' ' + req.url + ' HTTP/' + req.httpVersion + '\r\n' + req.rawHeaders.reduce((lines, value, index) => lines + (index % 2 ? ': ' + value + '\r\n' : value), '') + '\r\n');
    if (head.length) upstream.write(head);
    socket.pipe(upstream); upstream.pipe(socket);
  });
  tunnels.add(socket); tunnels.add(upstream);
  for (const connection of [socket, upstream]) connection.on('error', () => { socket.destroy(); upstream.destroy(); });
  socket.on('close', () => { upstream.destroy(); tunnels.delete(socket); tunnels.delete(upstream); });
});
const base = `http://127.0.0.1:${await listen(proxy)}`;
const fixture = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  if (req.url === '/child') { res.end(`<script>addEventListener('message',()=>{location.hash='frame-state';parent.postMessage('child navigated',location.origin)})</script>`); return; }
  res.end(`<!doctype html><title>${req.url === "/static" ? "Static browser demo" : "Shared browser demo"}</title><style>body{font:20px system-ui;padding:56px;background:#fafafa;color:#222;min-height:1600px}input,button{font:inherit;padding:12px;margin:8px 0;border:1px solid #999;background:white}h1{font-size:32px}p{color:#555}label{display:block}</style><h1>Browser handoff</h1><p>The agent and you share this page.</p><label>Project name<br><input id="project" value="" autocomplete="off"></label><button id="save" onclick="document.querySelector('#result').textContent='Saved: '+document.querySelector('#project').value;sessionStorage.setItem('saved',document.querySelector('#project').value)">Save project</button><p id="result" aria-live="polite">Ready</p><span id="pulse"></span>${req.url === "/static" ? "" : '<script>let frame=0;setInterval(()=>document.querySelector("#pulse").textContent="Frame "+(++frame),80)</script>'}<a href="/second" target="_blank">Open another tab</a><p id="scroll-status">Scroll: 0</p><script>addEventListener("scroll",()=>document.querySelector("#scroll-status").textContent="Scroll: "+Math.round(scrollY))</script><p id="input-state"></p><script>
const held=new Set();let dragging=false,startX=0,drag=0,releaseX=0,wheelShift=false,lastKey="";const mouseEvents=[];
const show=()=>document.querySelector('#input-state').textContent='Held:'+Array.from(held).join(',')+' Buttons:'+(dragging?1:0)+' Drag:'+drag+' Release:'+releaseX+' WheelShift:'+wheelShift+' Mouse:'+mouseEvents.slice(-8).join(',')+' Key:'+lastKey;
addEventListener('keydown',e=>{held.add(e.key);lastKey=e.code+':'+e.key+':'+e.keyCode;show()});addEventListener('keyup',e=>{held.delete(e.key);show()});
for(const [type,label] of [['mousedown','down'],['mouseup','up']])addEventListener(type,e=>{mouseEvents.push(label+':'+e.button+':'+e.buttons);show()});addEventListener('contextmenu',e=>e.preventDefault());addEventListener('wheel',e=>{wheelShift=e.shiftKey;if(e.shiftKey)e.preventDefault();show()},{passive:false});
addEventListener('pointerdown',e=>{dragging=true;startX=e.clientX;show()});addEventListener('pointermove',e=>{if(dragging){drag=Math.round(e.clientX-startX);show()}});addEventListener('pointerup',e=>{dragging=false;releaseX=Math.round(e.clientX);show()});show();
</script><iframe id="child" src="/child" style="position:absolute;width:1px;height:1px;right:0;top:0;border:0"></iframe><p id="child-state">Child ready</p><script>addEventListener('keydown',e=>{if(e.key==='F9')document.querySelector('#child').contentWindow.postMessage('navigate',location.origin)});addEventListener('message',e=>{if(e.data==='child navigated')document.querySelector('#child-state').textContent='Child navigation ready'})</script><div aria-hidden="true" style="position:fixed;left:12px;top:12px;width:24px;height:24px;background:#46505a"></div>`);
});
const site = `http://127.0.0.1:${await listen(fixture)}`;
async function api(path, body, method = 'POST') {
  const response = await fetch(native + path, body === undefined ? {} : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.ok(response.ok, await response.clone().text()); return response.json();
}
const browser = await chromium.launch();
const errors = [];
let page;
let lastScreenPixel = -1;
const receivedFrames = [];
try {
  await until(async () => { try { return (await fetch(native + '/api/health')).ok; } catch { return false; } });
  const agent = await api('/api/agents', {});
  const other = await api('/api/agents', {});
  await api('/api/rename', { agent: agent.id, name: 'Browser handoff demo' });
  page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.on('pageerror', error => errors.push(String(error)));
  const frameRequests = [];
  let streamedFrames = 0;
  const sentInputs = [], receipts = [];
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { readText: () => new Promise(resolve => { window.resolveFixturePaste = resolve; }) } });
    addEventListener('keydown', event => { window.fixtureKey = { key: event.key, code: event.code, keyCode: event.keyCode }; }, { capture: true });
    addEventListener('pointerdown', event => { window.fixturePointer = event.pointerId; }, { capture: true });
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      constructor(...args) { super(...args); if (String(args[0]).endsWith('/stream')) window.fixtureViewer = this; }
    };
  });
  page.on('request', request => { if (request.url().endsWith('/frame')) frameRequests.push(request.url()); });
  page.on('websocket', socket => { if (socket.url().endsWith('/stream')) {
    socket.on('framereceived', event => { if (typeof event.payload !== 'string') streamedFrames++; else { try { const message = JSON.parse(event.payload); if (message.receipt) receipts.push(message.receipt); if (message.frame) receivedFrames.push(message.frame); } catch {} } });
    socket.on('framesent', event => { try { const message = JSON.parse(event.payload); if (message.type === 'input') sentInputs.push(message); } catch {} });
  } });
  const appResponse = await page.goto(`${base}/?agent=${agent.id}`);
  assert.ok(appResponse?.ok(), "App server did not serve the fixture UI");
  await page.getByLabel('Choose visible agents', { exact: true }).click();
  await page.getByRole('button', { name: 'New browser', exact: true }).click();
  const pane = page.locator('[data-browser-pane]');
  await pane.waitFor();
  const [info] = await api('/api/browsers');
  assert.equal(info.agentId, agent.id);
  const target = `/api/browsers/${info.id}`;
  const act = input => api(target + '/action', { agentId: agent.id, ...input });
  const text = async () => JSON.stringify((await api(target + '/snapshot')).nodes);
  const currentView = async () => {
    const context = (await api(target)).context;
    await until(() => JSON.stringify(receivedFrames.at(-1)) === JSON.stringify(context));
    await pane.getByText('You have control', { exact: true }).waitFor();
  };
  const screenPixel = () => pane.getByAltText('Shared browser screen').evaluate(image => {
    if (!image.complete || !image.naturalWidth) return -1;
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d'); context.drawImage(image, 24, 24, 1, 1, 0, 0, 1, 1);
    return context.getImageData(0, 0, 1, 1).data[0];
  }).then(value => { lastScreenPixel = value; return value; });
  assert.equal((await api('/api/browsers', { agentId: agent.id })).id, info.id, 'Reopening reuses the conversation browser');
  assert.ok(!Object.hasOwn(info, 'controller'), 'Agent metadata never exposes human credentials');
  await assert.rejects(() => api(target + '/action', { agentId: other.id, action: 'type', text: 'wrong owner' }));
  await assert.rejects(() => act({ action: 'navigate', url: 'file:///etc/passwd' }));
  await act({ action: 'navigate', url: site });
  await until(async () => (await text()).includes('Project name'));
  const isolation = await api(target + '/isolation');
  assert.equal(isolation.requested, sandbox === 'true');
  const expectedIsolation = process.env.TEST_EXPECT_ISOLATION ?? (process.platform === 'linux' ? sandbox === 'true' ? 'verified' : 'disabled' : 'unsupported');
  assert.equal(isolation.status, expectedIsolation);
  if (process.platform === 'linux') assert.ok(isolation.renderers.length > 0, 'The browser must identify its real renderer processes');
  if (expectedIsolation === 'verified') {
    assert.ok(isolation.renderers.every(renderer => renderer.verified), 'Every observed renderer is isolated');
  }
  if (process.env.ISOLATION_REPORT) await writeFile(process.env.ISOLATION_REPORT, JSON.stringify(isolation, null, 2) + '\n');
  await act({ action: 'click', x: 160, y: 255 });
  await act({ action: 'key', key: 'Tab' });
  await act({ action: 'key', key: 'Tab', modifiers: 8 });
  await act({ action: 'type', text: 'Agent draft' });
  await until(async () => (await text()).includes('Agent draft'));
  await until(() => streamedFrames > 2);
  const beforeAnimation = streamedFrames;
  await pause(1200);
  assert.ok(streamedFrames - beforeAnimation >= 4, 'Animation must arrive faster than the old screenshot poll');
  console.log('Animation: ' + (streamedFrames - beforeAnimation) + ' streamed images in 1.2 seconds.');
  assert.deepEqual(frameRequests, [], 'The viewer must not poll the screenshot API');
  // A static final update must survive a slow viewer, without animation masking it.
  await act({ action: 'navigate', url: site + '/static' });
  await until(async () => (await api(target + '/snapshot')).page.title === 'Static browser demo');
  await act({ action: 'click', x: 160, y: 255 });
  await act({ action: 'type', text: 'Static draft' });
  await until(async () => (await text()).includes('Static draft'));
  const stalled = new WebSocket(base.replace('http:', 'ws:') + target + '/stream');
  let stalledFrames = 0; const retainedImages = [];
  stalled.on('message', (data, binary) => { if (binary) { stalledFrames++; retainedImages.push(Buffer.from(data)); } });
  await until(() => stalledFrames === 1);
  await act({ action: 'key', key: 'Tab' });
  await act({ action: 'key', key: 'Enter' });
  await until(async () => (await text()).includes('Saved: Static draft'));
  await pause(600);
  assert.equal(stalledFrames, 1);
  stalled.send('ack');
  await until(() => stalledFrames === 2);
  assert.notDeepEqual(retainedImages[0], retainedImages[1], 'The delayed viewer must receive the newer static state');
  const jpeg = await fetch(native + target + '/frame');
  assert.equal(jpeg.headers.get('content-type'), 'image/jpeg');
  assert.ok((await jpeg.arrayBuffer()).byteLength > 1000);

  const cursor = pane.locator('[data-agent-cursor]');
  await act({ action: 'move', x: 320, y: 240 });
  await cursor.waitFor();
  await until(async () => await cursor.evaluate(node => node.style.left) === '25%');
  assert.equal(await cursor.evaluate(node => node.style.top), '30%');
  await act({ action: 'click', x: 160, y: 255 });
  await act({ action: 'move', x: 320, y: 240 });
  await pane.locator('[data-agent-click]').waitFor();
  await until(async () => await cursor.evaluate(node => node.style.left) === '25%');
  assert.equal(await pane.locator('[data-agent-click]').evaluate(node => node.style.left), '12.5%', 'Click retains its own location after pointer movement');
  await pane.getByLabel('Browser view zoom', { exact: true }).selectOption('1');
  const cursorBox = await cursor.boundingBox();
  const viewportBox = await pane.getByRole('application', { name: 'Browser viewport' }).boundingBox();
  assert.ok(Math.abs(cursorBox.x - viewportBox.x - 320) < 1);
  if (process.env.SCREENSHOT_DIR) { await mkdir(process.env.SCREENSHOT_DIR, { recursive: true }); await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'agent-cursor-click.png') }); }
  await pause(650);
  assert.equal(await pane.locator('[data-agent-click]').count(), 0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await act({ action: 'click', x: 160, y: 255 });
  await pane.locator('[data-agent-click]').waitFor();
  assert.equal(await pane.locator('[data-agent-click]').evaluate(node => getComputedStyle(node).animationName), 'none', 'Reduced motion retains a static click marker');
  await pause(650);
  assert.equal(await pane.locator('[data-agent-click]').count(), 0, 'Reduced-motion feedback expires');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.reload();
  await cursor.waitFor();
  assert.equal(await pane.locator('[data-agent-click]').count(), 0, 'Reconnect restores position without replaying an expired click');
  await pane.getByLabel('Browser view zoom', { exact: true }).selectOption('fit');
  await pane.getByRole('button', { name: 'Take control', exact: true }).click();
  await cursor.waitFor({ state: 'hidden' });
  await pane.getByText('You have control', { exact: true }).waitFor();
  await pause(600);
  assert.equal(stalledFrames, 2, 'A control generation change preserves the outstanding image receipt');
  stalled.send('ack');
  await until(() => stalledFrames === 3);
  stalled.close();
  await assert.rejects(() => act({ action: 'type', text: 'blocked agent' }), /Human has control/);
  await assert.rejects(() => act({ action: 'click', x: 100, y: 100 }), /Human has control/);
  assert.equal(await cursor.count(), 0);
  const screen = pane.getByRole('application', { name: 'Browser viewport' });
  const box = await screen.boundingBox();
  await screen.click({ position: { x: 160 * box.width / 1280, y: 255 * box.height / 800 } });
  await page.keyboard.press('Control+a');
  await page.keyboard.type('Human edit');
  await until(async () => (await text()).includes('Human edit'));
  assert.ok(!(await text()).includes('blocked agent'));
  await screen.focus(); await page.keyboard.press('F9');
  await until(async () => (await text()).includes('Child navigation ready'));
  await pane.getByText('You have control', { exact: true }).waitFor();
  await screen.focus(); await page.keyboard.down('Shift'); await page.keyboard.press('Digit1'); await page.keyboard.up('Shift');
  const physicalKey = await page.evaluate(() => window.fixtureKey);
  await until(async () => (await text()).includes(`Key:${physicalKey.code}:${physicalKey.key}:${physicalKey.keyCode}`));
  // Real press/release events preserve held keys and drag state until release.
  await screen.focus();
  await page.keyboard.down('ArrowRight');
  await until(async () => (await text()).includes('Held:ArrowRight'));
  await pause(100);
  assert.ok((await text()).includes('Held:ArrowRight'));
  await page.keyboard.up('ArrowRight');
  await until(async () => !(await text()).includes('Held:ArrowRight'));
  await page.keyboard.down('Shift');
  await page.keyboard.down('ArrowLeft');
  await until(async () => (await text()).includes('Held:Shift,ArrowLeft'));
  await page.keyboard.up('ArrowLeft');
  const dragBox = await screen.boundingBox();
  await page.mouse.move(dragBox.x + 500 * dragBox.width / 1280, dragBox.y + 600 * dragBox.height / 800);
  await page.mouse.down();
  await until(async () => (await text()).includes('Buttons:1'));
  await page.mouse.move(dragBox.x + 680 * dragBox.width / 1280, dragBox.y + 600 * dragBox.height / 800, { steps: 6 });
  await page.mouse.up();
  await until(async () => (await text()).includes('Buttons:0 Drag:180'));
  assert.ok((await text()).includes('Held:Shift'), 'Normal pointer release preserves a physically held modifier');
  await page.mouse.down();
  await until(async () => (await text()).includes('Buttons:1'));
  const beforeCaptureLoss = sentInputs.length;
  await screen.evaluate(node => { if (node.hasPointerCapture(window.fixturePointer)) node.releasePointerCapture(window.fixturePointer); });
  await pause(20);
  await page.mouse.move(dragBox.x + 681 * dragBox.width / 1280, dragBox.y + 600 * dragBox.height / 800);
  await until(async () => (await text()).includes('Buttons:0'));
  assert.ok((await text()).includes('Held:Shift'), 'Unexpected pointer capture loss preserves held keyboard state');
  await until(() => sentInputs.slice(beforeCaptureLoss).some(input => input.action === 'pointerMove' && input.buttons === 0));
  await page.mouse.up();
  await page.mouse.down({ button: 'left' }); await page.mouse.down({ button: 'right' });
  await page.mouse.up({ button: 'left' }); await page.mouse.up({ button: 'right' });
  await until(async () => (await text()).includes('down:0:1,down:2:3,up:0:2,up:2:0'));
  assert.ok((await text()).includes('Held:Shift'), 'Mouse chording preserves the held keyboard modifier');
  await page.mouse.wheel(0, 1);
  await until(async () => (await text()).includes('WheelShift:true'));
  await page.keyboard.up('Shift');
  await until(async () => !(await text()).includes('Held:Shift'));
  await page.mouse.move(dragBox.x + 500 * dragBox.width / 1280, dragBox.y + 600 * dragBox.height / 800);
  await page.mouse.down();
  await page.mouse.move(dragBox.x + 580 * dragBox.width / 1280, dragBox.y + 600 * dragBox.height / 800);
  await page.mouse.move(dragBox.x + 699 * dragBox.width / 1280, dragBox.y + 600 * dragBox.height / 800);
  await page.mouse.up();
  await until(async () => (await text()).includes('Buttons:0 Drag:199 Release:699'));

  await screen.focus(); await page.keyboard.down('Shift');
  await until(async () => (await text()).includes('Held:Shift'));
  await pane.getByLabel('Browser address').focus();
  await until(async () => !(await text()).includes('Held:Shift'));
  await page.keyboard.up('Shift');
  const cleanupBox = await screen.boundingBox();
  await page.mouse.move(cleanupBox.x + 500 * cleanupBox.width / 1280, cleanupBox.y + 600 * cleanupBox.height / 800);
  await page.mouse.down();
  await page.mouse.move(cleanupBox.x + 620 * cleanupBox.width / 1280, cleanupBox.y + 600 * cleanupBox.height / 800, { steps: 4 });
  await screen.focus(); await page.keyboard.down('Alt');
  await until(async () => (await text()).includes('Held:Alt'));
  const disconnectedImage = await pane.getByAltText('Shared browser screen').getAttribute('src');
  await page.evaluate(() => window.fixtureViewer.close());
  await until(async () => !(await text()).includes('Held:Alt') && (await text()).includes('Buttons:0 Drag:120 Release:620'));
  await pane.getByText('You have control', { exact: true }).waitFor();
  await until(async () => await pane.getByAltText('Shared browser screen').evaluate((image, previous) => image.complete && image.src !== previous, disconnectedImage));
  await page.keyboard.up('Alt'); await page.mouse.up();
  // View magnification keeps remote coordinates stable while the pane is panned.
  const viewZoom = pane.getByLabel('Browser view zoom', { exact: true });
  const scroller = pane.locator('[data-browser-scroll]');
  await page.setViewportSize({ width: 640, height: 960 });
  const fitWidth = (await screen.boundingBox()).width;
  await viewZoom.selectOption('1');
  await until(async () => (await screen.boundingBox()).width > fitWidth * 2);
  await scroller.evaluate(node => { node.scrollLeft = 100; node.scrollTop = 100; });
  const enlarged = await screen.boundingBox();
  const beforeClickPan = await scroller.evaluate(node => ({ left: node.scrollLeft, top: node.scrollTop }));
  await page.mouse.click(enlarged.x + 160 * enlarged.width / 1280, enlarged.y + 255 * enlarged.height / 800);
  assert.deepEqual(await scroller.evaluate(node => ({ left: node.scrollLeft, top: node.scrollTop })), beforeClickPan, 'Focusing the remote viewport preserves the local pan');
  await page.keyboard.press('Control+a'); await page.keyboard.type('Zoom edit');
  await until(async () => (await text()).includes('Zoom edit'));
  await page.keyboard.press('Control+a'); await page.keyboard.type('Human edit');
  const pan = await scroller.evaluate(node => ({ left: node.scrollLeft, top: node.scrollTop }));
  await page.mouse.wheel(0, 160);
  await until(async () => (await text()).includes('Scroll: 160'));
  assert.deepEqual(await scroller.evaluate(node => ({ left: node.scrollLeft, top: node.scrollTop })), pan, 'Remote scrolling must not also pan the zoomed view');
  await page.mouse.wheel(0, -160);
  await until(async () => (await text()).includes('Scroll: 0'));
  if (process.env.SCREENSHOT_DIR) { await mkdir(process.env.SCREENSHOT_DIR, { recursive: true }); await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'zoom-narrow-panned.png') }); }
  await page.reload();
  await pane.getByText('You have control', { exact: true }).waitFor();
  await until(async () => (await viewZoom.inputValue()) === '1');
  assert.ok((await screen.boundingBox()).width > fitWidth * 2, 'View zoom survives reload');
  await viewZoom.selectOption('2');
  assert.ok((await screen.boundingBox()).width > fitWidth * 4, '200% magnification is available');
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'zoom-narrow-200.png') });
  await viewZoom.selectOption('fit');
  await until(async () => Math.abs((await screen.boundingBox()).width - fitWidth) < 2);
  await page.setViewportSize({ width: 1440, height: 960 });
  assert.ok((await text()).includes('Human edit'), 'Reloading Oxroute preserves the remote page state and human control');
  if (process.env.SCREENSHOT) { await pane.getByAltText('Shared browser screen').waitFor(); await pause(700); await page.screenshot({ path: process.env.SCREENSHOT }); }
  if (process.env.SCREENSHOT_DIR) {
    await mkdir(process.env.SCREENSHOT_DIR, { recursive: true });
    for (const width of [1440, 640]) for (const zoom of [0.8, 1, 1.25]) {
      await page.setViewportSize({ width, height: 960 });
      await page.evaluate(zoom => { document.body.style.zoom = String(zoom); }, zoom);
      await pause(250);
      assert.ok(await pane.getByRole('button', { name: 'Resume agent', exact: true }).isVisible());
      const bounds = await pane.boundingBox();
      assert.ok(await pane.getByLabel('Browser address').evaluate(node => node.clientWidth - parseFloat(getComputedStyle(node).paddingLeft) - parseFloat(getComputedStyle(node).paddingRight)) >= 96, 'The address retains usable text width');
      for (const control of [pane.getByRole('button', { name: 'Resume agent', exact: true }), pane.getByRole('button', { name: 'End browser', exact: true }), viewZoom]) {
        const box = await control.boundingBox();
        assert.ok(box.x >= bounds.x - 1 && box.x + box.width <= bounds.x + bounds.width + 1, 'Browser controls remain inside narrow and magnified panes');
      }
      await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'browser-' + width + '-' + zoom + '.png') });
    }
    await page.evaluate(() => { document.body.style.zoom = ''; });
    await page.setViewportSize({ width: 1440, height: 960 });
  }
  const staleInput = sentInputs.at(-1);
  assert.ok(staleInput?.context?.document && staleInput.context.control && staleInput.context.target);
  const rejectedPacket = async context => {
    const id = 100000 + receipts.length;
    await page.evaluate(packet => window.fixtureViewer.send(JSON.stringify(packet)), { type: 'input', id, context, action: 'type', text: 'stale input' });
    await until(() => receipts.some(receipt => receipt.id === id));
    assert.ok(receipts.find(receipt => receipt.id === id).error);
    assert.ok(!(await text()).includes('stale input'));
  };
  const options = pane.getByLabel('Browser options', { exact: true });
  const pageSize = pane.getByLabel('Browser page size', { exact: true });
  await options.click();
  for (const [width, height] of [[960, 600], [1920, 1080]]) {
    await pageSize.selectOption(`${width}x${height}`);
    await until(async () => { const snapshot = await api(target + '/snapshot'); return snapshot.width === width && snapshot.height === height; });
    await pane.getByText('You have control', { exact: true }).waitFor();
    const snapshot = await api(target + '/snapshot');
    assert.deepEqual([snapshot.width, snapshot.height], [width, height]);
    await until(async () => await pane.getByAltText('Shared browser screen').evaluate((image, size) => image.naturalWidth === size[0] && image.naturalHeight === size[1], [width, height]));
    await rejectedPacket(staleInput.context);
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, `viewport-${width}-${height}.png`) });
    const resizedBox = await screen.boundingBox();
    await page.mouse.click(resizedBox.x + 160 * resizedBox.width / width, resizedBox.y + 255 * resizedBox.height / height);
    await page.keyboard.press('Control+a'); await page.keyboard.type('Viewport edit');
    await until(async () => (await text()).includes('Viewport edit'));
    await page.keyboard.press('Control+a'); await page.keyboard.type('Human edit');
  }
  const paneSize = await scroller.boundingBox();
  await pageSize.selectOption('pane');
  await until(async () => { const snapshot = await api(target + '/snapshot'); return snapshot.width === Math.max(320, Math.round(paneSize.width)) && snapshot.height === Math.max(200, Math.round(paneSize.height)); });
  await pane.getByText('You have control', { exact: true }).waitFor();
  const matched = await api(target + '/snapshot');
  assert.deepEqual([matched.width, matched.height], [Math.max(320, Math.round(paneSize.width)), Math.max(200, Math.round(paneSize.height))]);
  await page.reload();
  await pane.getByText('You have control', { exact: true }).waitFor();
  assert.deepEqual([(await api(target + '/snapshot')).width, (await api(target + '/snapshot')).height], [matched.width, matched.height]);
  await options.click(); await pageSize.selectOption('1280x800');
  await until(async () => (await api(target + '/snapshot')).width === 1280);
  await pane.getByText('You have control', { exact: true }).waitFor();
  await page.setViewportSize({ width: 640, height: 960 });
  await page.evaluate(() => { document.body.style.zoom = '1.25'; });
  const menuBox = await pageSize.locator('..').boundingBox(), menuPane = await pane.boundingBox();
  assert.ok(menuBox.x >= menuPane.x && menuBox.x + menuBox.width <= menuPane.x + menuPane.width + 1, 'Page size menu stays within the narrow pane');
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'viewport-menu-narrow.png') });
  await page.evaluate(() => { document.body.style.zoom = ''; });
  await page.setViewportSize({ width: 1440, height: 960 });
  await options.click();
  await rejectedPacket(staleInput.context);
  const beforeHash = (await api(target)).context;
  await pane.getByLabel('Browser address').fill(site + '/static#view');
  await pane.getByLabel('Browser address').press('Enter');
  await until(async () => (await api(target + '/snapshot')).page.url.endsWith('#view'));
  await currentView();
  await rejectedPacket(beforeHash);
  await pane.getByLabel('Browser address').fill(site + '/static');
  await pane.getByLabel('Browser address').press('Enter');
  await until(async () => !(await api(target + '/snapshot')).page.url.includes('#'));
  await currentView();
  const originalInputBox = await screen.boundingBox();
  await page.mouse.click(originalInputBox.x + 160 * originalInputBox.width / 1280, originalInputBox.y + 255 * originalInputBox.height / 800);
  await page.keyboard.press('Control+a'); await page.keyboard.type('Human edit');
  await until(async () => (await text()).includes('Human edit'));
  await screen.focus(); await page.keyboard.press('Control+v');
  await page.waitForFunction(() => typeof window.resolveFixturePaste === 'function');
  await pane.getByLabel('New browser tab', { exact: true }).click();
  await until(async () => (await api(target)).tabs.length === 2);
  await currentView();
  await pane.getByLabel('Browser address').fill(site + '/static');
  await pane.getByLabel('Browser address').press('Enter');
  await until(async () => (await api(target + '/snapshot')).page.url === site + '/static');
  await currentView();
  const pasteBox = await screen.boundingBox();
  await page.mouse.click(pasteBox.x + 160 * pasteBox.width / 1280, pasteBox.y + 255 * pasteBox.height / 800);
  await page.keyboard.down('Shift');
  await until(async () => (await text()).includes('Held:Shift'));
  const clipboardReceipts = receipts.length;
  await page.evaluate(() => window.resolveFixturePaste('Delayed clipboard input'));
  await until(() => receipts.slice(clipboardReceipts).some(receipt => receipt.error?.includes('Page changed')));
  assert.ok(!(await text()).includes('Delayed clipboard input'), 'Deferred paste must remain bound to its originating view');
  assert.ok((await text()).includes('Held:Shift'), 'Rejected stale input does not release accepted input on the current page');
  await page.keyboard.up('Shift');
  await pane.getByLabel('Close browser tab', { exact: true }).click();
  await until(async () => (await api(target)).tabs.length === 1);
  await currentView();
  assert.ok((await text()).includes('Human edit'), 'Closing the temporary tab preserves original populated input');
  await rejectedPacket({ ...staleInput.context, document: 'previous-document' });
  await rejectedPacket({ ...staleInput.context, target: 'previous-tab' });
  const previousTurns = turns.length;
  await pane.getByRole('button', { name: 'Resume agent', exact: true }).click();
  await pane.getByText('Agent has control', { exact: true }).waitFor();
  await until(() => turns.length > previousTurns);
  await rejectedPacket(staleInput.context);
  await pane.getByRole('button', { name: 'Take control', exact: true }).click();
  await pane.getByText('You have control', { exact: true }).waitFor();
  await rejectedPacket(staleInput.context);
  await pane.getByRole('button', { name: 'Resume agent', exact: true }).click();
  await pane.getByText('Agent has control', { exact: true }).waitFor();
  assert.equal(await cursor.count(), 0, 'Resume does not restore an old agent cursor');
  await act({ action: 'click', x: 160, y: 255 });
  await act({ action: 'key', key: 'Tab' });
  await act({ action: 'key', key: 'Enter' });
  await until(async () => (await text()).includes('Saved: Human edit'));
  await act({ action: 'move', x: 450, y: 350 });
  await cursor.waitFor();
  await act({ action: 'newTab' });
  await cursor.waitFor({ state: 'hidden' });
  const tabs = await api(target);
  assert.equal(tabs.tabs.length, 2);
  await until(async () => (await pane.getByLabel('Browser address').inputValue()) === 'about:blank');
  await until(async () => (await screenPixel()) >= 254);
  const original = tabs.tabs.find(tab => tab.url.startsWith(site));
  await act({ action: 'selectTab', target: original.id });
  assert.ok((await text()).includes('Saved: Human edit'), 'Switching tabs preserves form and page state');
  await until(async () => (await pane.getByLabel('Browser address').inputValue()).startsWith(site));
  await until(async () => { const pixel = await screenPixel(); return pixel > 0 && pixel < 120; });
  await act({ action: 'closeTab', target: tabs.target });
  await until(async () => (await api(target)).tabs.length === 1);
  daemon.kill('SIGTERM'); if (daemon.exitCode === null) await new Promise(done => daemon.once('exit', done));
  daemon = start();
  await until(async () => { try { return (await fetch(native + '/api/health')).ok; } catch { return false; } });
  assert.equal((await api('/api/browsers'))[0].human, true, 'Daemon restart restores the browser in human control');
  // The existing viewer reconnects without a page reload after daemon restart.
  await pane.getByText('You have control', { exact: true }).waitFor();
  await assert.rejects(() => act({ action: 'type', text: 'still paused' }), /Human has control/);
  assert.deepEqual(frameRequests, [], 'No frame polling after handoff, tabs or reconnect');
  assert.deepEqual(errors, []);
  await pane.getByRole('button', { name: 'End browser', exact: true }).click();
  await until(async () => !(await api('/api/browsers')).length);
  await assert.rejects(() => act({ action: 'type', text: 'ended session' }), /No such browser/);
  console.log('Real Chromium: WebSocket animation, bounded slow viewers, screenshots, accessibility, scaled input, takeover, preserved state, resume wake, tabs, reconnect and cleanup pass.');
} catch (error) {
  console.error(errors, "Viewer marker red channel", lastScreenPixel);
  if (page) { console.error((await page.locator("body").innerText()).slice(0, 3000)); if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT }); }
  if (process.env.SCREENSHOT) {
    try {
      const [current] = await api('/api/browsers');
      if (current) {
        console.error('Browser failure context', await api(`/api/browsers/${current.id}`), 'Last frame', receivedFrames.at(-1));
        const source = await fetch(native + `/api/browsers/${current.id}/frame`);
        if (source.ok) await writeFile(process.env.SCREENSHOT + '-source.jpg', Buffer.from(await source.arrayBuffer()));
      }
    } catch { /* Preserve the original fixture failure. */ }
  }
  throw error;
} finally {
  await browser.close();
  daemon.kill('SIGTERM'); if (daemon.exitCode === null) await new Promise(done => daemon.once('exit', done));
  for (const socket of tunnels) socket.destroy();
  for (const server of [proxy, fixture]) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  for (const socket of rpc.clients) socket.terminate(); rpc.close(); await new Promise(done => rpcHttp.close(done));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
