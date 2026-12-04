import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';
import { fixturePresentation } from './fixture-state.mjs';

const terminal = { id: 'terminal_display', name: 'Shared shell', pending: [], granted: [] };
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 750 } });
  const writes = [], reads = [], errors = [];
  page.on('request', r => { if (r.method() !== 'GET') writes.push(r.url()); });
  page.on('pageerror', e => errors.push(String(e)));
  await page.route('**/api/state', r => r.fulfill({ json: { mode: 'ask', agents: [], archived: [], messages: {}, tasks: [], taskNotes: [], inbox: [], paneLinks: {}, tags: {}, boards: [], sources: [], models: [], backends: [] } }));
  await page.route('**/api/events', r => r.fulfill({ contentType: 'text/event-stream', body: ': test\n\n' }));
  await page.route('**/api/settings', r => r.fulfill({ json: fixturePresentation }));
  await page.route('**/api/terminals', r => r.fulfill({ json: [terminal] }));
  const colored = '\x1b[48;5;236mHighlighted cell\x1b[0m\r\n\x1b[33mColored heading\x1b[0m\r\n';
  const bytes = [...Buffer.from(`\x1b[?1049hShell history survives theme changes.\r\n${colored}`)];
  await page.route(`**/api/terminals/${terminal.id}/history`, r => r.fulfill({ json: { text: colored.repeat(100), alternate: false } }));
  await page.route(`**/api/terminals/${terminal.id}?*`, async r => {
    reads.push(r.request().url());
    if (reads.length > 1) await new Promise(resolve => setTimeout(resolve, 2000));
    await r.fulfill({ json: { terminal, bytes: reads.length === 1 ? bytes : [], end: bytes.length, reset: false } }).catch(() => {});
  });
  await page.goto(`${process.env.TEST_URL ?? 'http://127.0.0.1:3941'}/?agent=${terminal.id}`);
  const pane = page.locator('[data-terminal-pane]');
  await pane.locator('.xterm:visible .xterm-rows').getByText('Shell history survives theme changes.').waitFor();
  const foreground = () => pane.locator('.xterm:visible .xterm-rows > div').first().evaluate(node => getComputedStyle(node).color);
  const checkContrast = async () => {
    for (const label of ['Highlighted cell', 'Colored heading']) {
      await expect(async () => {
        const ratio = await pane.locator('.xterm:visible .xterm-rows').getByText(label, { exact: true }).first().evaluate(node => {
          const luminance = color => color.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => {
            v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
          }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
          let background = node;
          while (getComputedStyle(background).backgroundColor === 'rgba(0, 0, 0, 0)') background = background.parentElement;
          const foreground = getComputedStyle(node).color, backdrop = getComputedStyle(background).backgroundColor;
          if (!foreground || !backdrop) throw Error(`Detached terminal cell: ${node.outerHTML}`);
          const fg = luminance(foreground), bg = luminance(backdrop);
          return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
        });
        assert.ok(ratio >= 4.5, `${label} stays readable, contrast ${ratio}`);
      }).toPass({ timeout: 3000 });
    }
  };
  const setTheme = async index => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'settings' });
    await dialog.locator('section').filter({ has: page.getByText('Look', { exact: true }) }).getByRole('button').nth(index).click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
  };
  const selectText = async () => {
    const text = pane.locator('.xterm:visible .xterm-rows > div > span').first();
    const cell = await text.boundingBox(), width = cell.width / (await text.textContent()).length;
    await page.mouse.move(cell.x + 0.1, cell.y + cell.height / 2);
    await page.mouse.down(); await page.mouse.move(cell.x + width * 5 + 0.1, cell.y + cell.height / 2); await page.mouse.up();
    const selection = pane.locator('.xterm:visible .xterm-selection div').first();
    await selection.waitFor();
    const contrast = await selection.evaluate(node => {
      const channels = color => color.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => {
        v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      const luminance = color => channels(color).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
      const selected = luminance(getComputedStyle(node).backgroundColor);
      const background = luminance(getComputedStyle(node.closest('[data-terminal-pane]')).backgroundColor);
      return (Math.max(selected, background) + 0.05) / (Math.min(selected, background) + 0.05);
    });
    assert.ok(contrast >= 4.5, 'Terminal selection is clearly distinct from its background');
    const background = await selection.evaluate(node => getComputedStyle(node).backgroundColor);
    await page.getByRole('button', { name: 'Settings', exact: true }).focus();
    assert.equal(await selection.evaluate(node => getComputedStyle(node).backgroundColor), background, 'Selection stays visible when focus moves away');
  };
  await setTheme(0);
  await checkContrast();
  await selectText();
  const light = await foreground();
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/terminal-light.png` });
  await setTheme(1);
  await checkContrast();
  await selectText();
  assert.notEqual(await foreground(), light, 'Terminal palette follows the app theme');
  assert.ok((await pane.locator('.xterm:visible .xterm-rows').innerText()).includes('Shell history survives theme changes.'));
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/terminal-dark.png` });
  const text = pane.locator('.xterm:visible .xterm-rows > div > span').first();
  const originalText = await text.boundingBox();
  const originalHeader = await pane.locator('[data-pane-header]').boundingBox();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'settings' });
  await dialog.locator('section').filter({ has: page.getByText('Scale panes with width', { exact: true }) }).getByRole('button').nth(1).click();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 500, height: 750 });
  await page.waitForTimeout(100);
  assert.equal(await pane.evaluate(node => Number(getComputedStyle(node).zoom)), 0.7, 'Terminal uses the shared scale floor');
  assert.ok(Math.abs((await text.boundingBox()).height - originalText.height * 0.7) <= 1, 'Terminal text scales with its pane');
  assert.ok(Math.abs((await pane.locator('[data-pane-header]').boundingBox()).height - originalHeader.height * 0.7) < 0.5, 'Terminal titlebar scales with its pane');
  const screen = await pane.locator('.xterm:visible .xterm-screen').boundingBox(), host = await pane.getByLabel('Interactive terminal').boundingBox();
  assert.ok(screen.width <= host.width && screen.height <= host.height, 'Terminal cells still fit the scaled viewport');
  const cell = await text.boundingBox(), cellWidth = cell.width / (await text.textContent()).length;
  await page.mouse.move(cell.x + 0.1, cell.y + cell.height / 2);
  await page.mouse.down(); await page.mouse.move(cell.x + cellWidth * 5 + 0.1, cell.y + cell.height / 2); await page.mouse.up();
  const copied = await pane.locator('.xterm:visible').evaluate(node => {
    const data = new DataTransfer();
    node.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true }));
    return data.getData('text/plain');
  });
  assert.equal(copied, 'Shell', 'Mouse selection still matches visible cells when scaled');
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/terminal-scaled.png` });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await dialog.getByRole('spinbutton', { name: 'Minimum pane scale' }).fill('85');
  await page.keyboard.press('Escape');
  assert.equal(await pane.evaluate(node => Number(getComputedStyle(node).zoom)), 0.85, 'Terminal follows the chosen scale floor');
  await page.setViewportSize({ width: 1100, height: 750 });
  await page.waitForTimeout(100);
  assert.equal(await pane.evaluate(node => Number(getComputedStyle(node).zoom)), 1, 'Terminal returns to full size when widened');
  assert.ok(reads.length >= 2 && reads.every(url => url.includes('wait=true')), 'Output uses waiting reads');
  assert.ok(reads[1].includes(`after=${bytes.length}`), 'Only new output is requested');
  await pane.locator('.xterm:visible .xterm-screen').hover();
  await page.mouse.wheel(0, -180);
  await page.waitForTimeout(150);
  await expect(pane.locator('.xterm:visible .xterm-rows').getByText('Highlighted cell', { exact: true })).not.toHaveCount(1);
  for (const theme of [0, 1]) {
    await setTheme(theme);
    for (const width of [1100, 500]) for (const zoom of [0.8, 1, 1.25]) {
      await page.setViewportSize({ width, height: 750 });
      await page.evaluate(value => { document.documentElement.style.zoom = String(value); }, zoom);
      await page.waitForTimeout(100);
      await checkContrast();
      if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/history-${theme}-${width}-${zoom}.png` });
    }
  }
  assert.deepEqual(writes, [], 'Display verification never mutates terminal sessions');
  assert.deepEqual(errors, []);
  console.log('Terminal waiting reads and light/dark switching preserve shell history without mutations.');
} finally { await browser.close(); }
