/**
 * Phone header overflow and burger menu behavior.
 * Each check is a strict node:assert/strict assertion (ERR_ASSERTION on failure).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function read(rel) {
  return readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

function chromePath() {
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((path) => existsSync(path)) || '';
}

test('header nav display lives in CSS and hides at 768px unless the menu is open', () => {
  const layout = read('src/components/Layout.tsx');
  const css = read('src/index.css');
  assert.match(layout, /className=\{menuOpen \? 'header-nav header-nav-open' : 'header-nav'\}/);
  assert.match(layout, /id="header-nav"/);
  assert.doesNotMatch(layout, /display:\s*'flex',\s*alignItems:\s*'center',\s*gap:\s*'0\.25rem'/);
  assert.doesNotMatch(layout, /styles\.navOpen/);
  assert.match(css, /\.header-nav \{\n  display: flex;\n  align-items: center;\n  gap: 0\.25rem;\n\}/);
  assert.match(css, /@media \(max-width: 768px\) \{[\s\S]*\.header-nav \{ display: none; \}/);
  assert.match(css, /\.header-nav\.header-nav-open \{\n    display: flex;/);
  assert.match(css, /height: calc\(100vh - 64px\);/);
  assert.match(css, /backdrop-filter: none !important;/);
  assert.match(css, /min-height: 44px;/);
  assert.match(layout, /aria-expanded=\{menuOpen\}/);
  assert.match(layout, /aria-controls="header-nav"/);
  assert.match(css, /header a:focus-visible,\n\.header-burger:focus-visible \{\n  outline: 2px solid #00d4ff;\n  outline-offset: 2px;\n\}/);
});

async function bundleHarness(outfile) {
  const { build } = require('esbuild');
  await build({
    absWorkingDir: root,
    entryPoints: ['test/headerNavHarness.tsx'],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    outfile,
    jsx: 'automatic',
    loader: { '.css': 'css', '.mjs': 'js', '.svg': 'file', '.png': 'file' },
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  return new Cdp(ws);
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluate failed');
  }
  return result.result.value;
}

async function waitFor(cdp, expression, label) {
  for (let i = 0; i < 40; i++) {
    if (await evaluate(cdp, expression)) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function withChrome(run) {
  const chrome = chromePath();
  assert.equal(Boolean(chrome), true, 'Chrome is required for header menu behavior tests');
  const port = 9300 + Math.floor(Math.random() * 400);
  const userData = mkdtempSync(join(tmpdir(), 'header-nav-chrome-'));
  const child = spawn(chrome, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userData}`,
    '--hide-scrollbars',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let version;
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (res.ok) {
          version = await res.json();
          break;
        }
      } catch {}
      await sleep(100);
    }
    assert.equal(Boolean(version), true, 'chrome debugger started');
    const created = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
    const target = await created.json();
    const cdp = await connect(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    try {
      await run(cdp);
    } finally {
      try { cdp.ws.close(); } catch {}
    }
  } finally {
    child.kill('SIGKILL');
    rmSync(userData, { recursive: true, force: true });
  }
}

async function openHarness(cdp, pageUrl, width) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.send('Page.navigate', { url: pageUrl });
  await waitFor(cdp, `Boolean(document.querySelector('.header-burger') && document.querySelector('#header-nav'))`, 'header');
  await sleep(150);
}

function menuStateExpr() {
  return `(() => {
    const burger = document.querySelector('.header-burger');
    const nav = document.querySelector('#header-nav');
    const links = [...nav.querySelectorAll('a')];
    return {
      expanded: burger.getAttribute('aria-expanded'),
      controls: burger.getAttribute('aria-controls'),
      navId: nav.id,
      navDisplay: getComputedStyle(nav).display,
      openClass: nav.classList.contains('header-nav-open'),
      labels: links.map((a) => a.textContent.trim()),
      linkHeights: links.map((a) => Math.round(a.getBoundingClientRect().height)),
      burgerBox: (() => {
        const box = burger.getBoundingClientRect();
        return { width: Math.round(box.width), height: Math.round(box.height) };
      })(),
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      page: document.querySelector('[data-page]')?.getAttribute('data-page') || '',
      brand: document.querySelector('header a span')?.textContent?.trim() || '',
    };
  })()`;
}

const XFUEL_LINKS = ['Home', 'Docs', 'Doors', 'Pricing', 'Security', 'Audit'];
const CHIT_LINKS = ['Book', 'Check', 'Audit', 'Docs', 'Pricing', 'Trust', 'GitHub'];

test('burger opens and closes the phone menu for both brands', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'header-nav-'));
  const outfile = join(dir, 'harness.js');
  try {
    await bundleHarness(outfile);
    const pagePath = join(dir, 'harness.html');
    writeFileSync(pagePath, `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./harness.css">
</head>
<body>
<div id="root"></div>
<script src="./harness.js"></script>
</body>
</html>`);
    await withChrome(async (cdp) => {
      for (const [brand, links, name] of [
        ['xfuel', XFUEL_LINKS, 'XFuel'],
        ['chit', CHIT_LINKS, 'Chit402'],
      ]) {
        const url = `${pathToFileURL(pagePath).href}?brand=${brand}`;
        await openHarness(cdp, url, 390);
        const closed = await evaluate(cdp, menuStateExpr());
        assert.equal(closed.brand, name);
        assert.equal(closed.expanded, 'false');
        assert.equal(closed.controls, 'header-nav');
        assert.equal(closed.navId, 'header-nav');
        assert.equal(closed.navDisplay, 'none');
        assert.equal(closed.openClass, false);
        assert.equal(closed.scrollWidth, closed.innerWidth);
        assert.equal(closed.burgerBox.width >= 44, true);
        assert.equal(closed.burgerBox.height >= 44, true);

        await evaluate(cdp, `document.querySelector('.header-burger').click()`);
        await sleep(80);
        const opened = await evaluate(cdp, menuStateExpr());
        assert.equal(opened.expanded, 'true');
        assert.equal(opened.openClass, true);
        assert.equal(opened.navDisplay, 'flex');
        assert.deepEqual(opened.labels, links);
        assert.equal(opened.linkHeights.every((height) => height >= 44), true);
        assert.equal(opened.scrollWidth, opened.innerWidth);
        const sheet = await evaluate(cdp, `(() => {
          const nav = document.querySelector('#header-nav');
          const box = nav.getBoundingClientRect();
          return { height: Math.round(box.height), width: Math.round(box.width), top: Math.round(box.top) };
        })()`);
        assert.equal(sheet.top, 64);
        assert.equal(sheet.height >= 700, true);
        assert.equal(sheet.width, opened.innerWidth);

        await evaluate(cdp, `document.querySelector('.header-burger').click()`);
        await sleep(80);
        const closedAgain = await evaluate(cdp, menuStateExpr());
        assert.equal(closedAgain.expanded, 'false');
        assert.equal(closedAgain.openClass, false);
        assert.equal(closedAgain.navDisplay, 'none');
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Escape closes the open phone menu', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'header-nav-esc-'));
  const outfile = join(dir, 'harness.js');
  try {
    await bundleHarness(outfile);
    const pagePath = join(dir, 'harness.html');
    writeFileSync(pagePath, `<!doctype html>
<html>
<head><meta charset="utf-8"><link rel="stylesheet" href="./harness.css"></head>
<body>
<div id="root"></div>
<script src="./harness.js"></script>
</body>
</html>`);
    await withChrome(async (cdp) => {
      await openHarness(cdp, pathToFileURL(pagePath).href, 390);
      await evaluate(cdp, `document.querySelector('.header-burger').click()`);
      await sleep(80);
      const opened = await evaluate(cdp, menuStateExpr());
      assert.equal(opened.expanded, 'true');
      assert.equal(opened.navDisplay, 'flex');
      await evaluate(cdp, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await sleep(80);
      const closed = await evaluate(cdp, menuStateExpr());
      assert.equal(closed.expanded, 'false');
      assert.equal(closed.openClass, false);
      assert.equal(closed.navDisplay, 'none');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('route change closes the open phone menu', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'header-nav-route-'));
  const outfile = join(dir, 'harness.js');
  try {
    await bundleHarness(outfile);
    const pagePath = join(dir, 'harness.html');
    writeFileSync(pagePath, `<!doctype html>
<html>
<head><meta charset="utf-8"><link rel="stylesheet" href="./harness.css"></head>
<body>
<div id="root"></div>
<script src="./harness.js"></script>
</body>
</html>`);
    await withChrome(async (cdp) => {
      await openHarness(cdp, pathToFileURL(pagePath).href, 390);
      await evaluate(cdp, `document.querySelector('.header-burger').click()`);
      await sleep(80);
      const opened = await evaluate(cdp, menuStateExpr());
      assert.equal(opened.expanded, 'true');
      assert.equal(opened.page, 'home');
      await evaluate(cdp, `window.__headerNavGo('/pricing')`);
      await waitFor(cdp, `document.querySelector('[data-page]')?.getAttribute('data-page') === 'pricing'`, 'pricing route');
      await sleep(80);
      const closed = await evaluate(cdp, menuStateExpr());
      assert.equal(closed.page, 'pricing');
      assert.equal(closed.expanded, 'false');
      assert.equal(closed.openClass, false);
      assert.equal(closed.navDisplay, 'none');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('phone burger and open menu links show a visible focus ring', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'header-nav-focus-'));
  const outfile = join(dir, 'harness.js');
  try {
    await bundleHarness(outfile);
    const pagePath = join(dir, 'harness.html');
    writeFileSync(pagePath, `<!doctype html>
<html>
<head><meta charset="utf-8"><link rel="stylesheet" href="./harness.css"></head>
<body>
<div id="root"></div>
<script src="./harness.js"></script>
</body>
</html>`);
    await withChrome(async (cdp) => {
      await openHarness(cdp, pathToFileURL(pagePath).href, 390);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      const burgerFocus = await evaluate(cdp, `(() => {
        const el = document.activeElement;
        const style = getComputedStyle(el);
        return { tag: el.className, outline: style.outlineStyle, width: style.outlineWidth, color: style.outlineColor, visible: el.matches(':focus-visible') };
      })()`);
      assert.equal(burgerFocus.tag, 'header-burger');
      assert.equal(burgerFocus.visible, true);
      assert.equal(burgerFocus.outline, 'solid');
      assert.equal(burgerFocus.width, '2px');
      assert.equal(burgerFocus.color, 'rgb(0, 212, 255)');

      await evaluate(cdp, `document.querySelector('.header-burger').click()`);
      await sleep(80);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 });
      await sleep(250);
      const linkFocus = await evaluate(cdp, `(() => {
        const el = document.activeElement;
        const style = getComputedStyle(el);
        return { inNav: Boolean(el.closest && el.closest('#header-nav')), outline: style.outlineStyle, width: style.outlineWidth, color: style.outlineColor, visible: el.matches(':focus-visible') };
      })()`);
      assert.equal(linkFocus.inNav, true);
      assert.equal(linkFocus.visible, true);
      assert.equal(linkFocus.outline, 'solid');
      assert.equal(linkFocus.width, '2px');
      assert.equal(linkFocus.color, 'rgb(0, 212, 255)');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop header keeps the inline nav and hides the burger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'header-nav-desk-'));
  const outfile = join(dir, 'harness.js');
  try {
    await bundleHarness(outfile);
    const pagePath = join(dir, 'harness.html');
    writeFileSync(pagePath, `<!doctype html>
<html>
<head><meta charset="utf-8"><link rel="stylesheet" href="./harness.css"></head>
<body>
<div id="root"></div>
<script src="./harness.js"></script>
</body>
</html>`);
    await withChrome(async (cdp) => {
      await openHarness(cdp, pathToFileURL(pagePath).href, 1024);
      const desk = await evaluate(cdp, menuStateExpr());
      assert.equal(desk.navDisplay, 'flex');
      assert.equal(desk.openClass, false);
      assert.deepEqual(desk.labels, XFUEL_LINKS);
      const burgerDisplay = await evaluate(cdp, `getComputedStyle(document.querySelector('.header-burger')).display`);
      assert.equal(burgerDisplay, 'none');
      assert.equal(desk.scrollWidth, desk.innerWidth);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
