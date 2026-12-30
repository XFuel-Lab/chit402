/**
 * Phone header overflow and burger menu behavior.
 * Each check is a strict node:assert/strict assertion (ERR_ASSERTION on failure).
 * Chrome runs with --dump-dom so Node 20 and Node 22 can drive the page
 * without a WebSocket client.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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

const DRIVER = `
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (fn, label) => {
    for (let i = 0; i < 40; i++) {
      if (fn()) return;
      await sleep(50);
    }
    throw new Error('timed out waiting for ' + label);
  };
  const report = (value) => {
    document.documentElement.setAttribute(
      'data-header-nav',
      btoa(unescape(encodeURIComponent(JSON.stringify(value)))),
    );
  };
  const menuState = () => {
    const burger = document.querySelector('.header-burger');
    const nav = document.querySelector('#header-nav');
    const links = [...nav.querySelectorAll('a')];
    const burgerBox = burger.getBoundingClientRect();
    return {
      expanded: burger.getAttribute('aria-expanded'),
      controls: burger.getAttribute('aria-controls'),
      navId: nav.id,
      navDisplay: getComputedStyle(nav).display,
      openClass: nav.classList.contains('header-nav-open'),
      labels: links.map((a) => a.textContent.trim()),
      linkHeights: links.map((a) => Math.round(a.getBoundingClientRect().height)),
      burgerBox: { width: Math.round(burgerBox.width), height: Math.round(burgerBox.height) },
      burgerDisplay: getComputedStyle(burger).display,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      page: document.querySelector('[data-page]')?.getAttribute('data-page') || '',
      brand: document.querySelector('header a span')?.textContent?.trim() || '',
    };
  };
  const focusState = (el) => {
    const style = getComputedStyle(el);
    return {
      visible: el.matches(':focus-visible'),
      outline: style.outlineStyle,
      width: style.outlineWidth,
      color: style.outlineColor,
    };
  };
  try {
    await waitFor(() => document.querySelector('.header-burger') && document.querySelector('#header-nav'), 'header');
    await sleep(200);
    const scenario = new URLSearchParams(location.search).get('scenario') || 'toggle';
    const burger = document.querySelector('.header-burger');
    const nav = document.querySelector('#header-nav');
    if (scenario === 'toggle') {
      const closed = menuState();
      burger.click();
      await waitFor(() => burger.getAttribute('aria-expanded') === 'true', 'open');
      await sleep(80);
      const opened = menuState();
      const box = nav.getBoundingClientRect();
      burger.click();
      await waitFor(() => burger.getAttribute('aria-expanded') === 'false', 'close');
      await sleep(80);
      report({
        closed,
        opened,
        closedAgain: menuState(),
        sheet: { top: Math.round(box.top), height: Math.round(box.height), width: Math.round(box.width) },
      });
      return;
    }
    if (scenario === 'escape') {
      burger.click();
      await waitFor(() => burger.getAttribute('aria-expanded') === 'true', 'open');
      await sleep(80);
      const opened = menuState();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await waitFor(() => burger.getAttribute('aria-expanded') === 'false', 'escape');
      await sleep(80);
      report({ opened, closed: menuState() });
      return;
    }
    if (scenario === 'route') {
      burger.click();
      await waitFor(() => burger.getAttribute('aria-expanded') === 'true', 'open');
      await sleep(80);
      const opened = menuState();
      window.__headerNavGo('/pricing');
      await waitFor(() => document.querySelector('[data-page]')?.getAttribute('data-page') === 'pricing', 'pricing route');
      await sleep(80);
      report({ opened, closed: menuState() });
      return;
    }
    if (scenario === 'focus') {
      burger.focus({ focusVisible: true });
      await sleep(50);
      const burgerFocus = focusState(burger);
      burger.click();
      await waitFor(() => burger.getAttribute('aria-expanded') === 'true', 'open');
      await sleep(80);
      const link = nav.querySelector('a');
      link.focus({ focusVisible: true });
      await waitFor(() => getComputedStyle(link).outlineColor === 'rgb(0, 212, 255)', 'link focus ring');
      report({ burgerFocus, linkFocus: { ...focusState(link), inNav: Boolean(link.closest('#header-nav')) } });
      return;
    }
    if (scenario === 'desktop') {
      report(menuState());
      return;
    }
    throw new Error('unknown scenario ' + scenario);
  } catch (err) {
    report({ error: String(err && err.message || err) });
  }
})();
`;

async function withHarness(run) {
  const dir = mkdtempSync(join(tmpdir(), 'header-nav-'));
  try {
    const outfile = join(dir, 'harness.js');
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
<script>${DRIVER}</script>
</body>
</html>`);
    await run(pagePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function dumpScenario(pagePath, { brand = 'xfuel', scenario, width, height }) {
  const chrome = chromePath();
  assert.equal(Boolean(chrome), true, 'Chrome is required for header menu behavior tests');
  const userData = mkdtempSync(join(tmpdir(), 'header-nav-chrome-'));
  try {
    const url = `${pathToFileURL(pagePath).href}?brand=${brand}&scenario=${scenario}`;
    const dumped = spawnSync(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--user-data-dir=${userData}`,
      `--window-size=${width},${height}`,
      '--virtual-time-budget=8000',
      '--dump-dom',
      url,
    ], { encoding: 'utf8', timeout: 30000 });
    assert.equal(dumped.status, 0, dumped.stderr || 'chrome dump-dom failed');
    const match = dumped.stdout.match(/data-header-nav="([^"]*)"/);
    assert.equal(Boolean(match), true, 'header nav report missing');
    const result = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
    assert.equal(result.error, undefined, result.error || 'header scenario failed');
    return result;
  } finally {
    rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const XFUEL_LINKS = ['Home', 'Docs', 'Doors', 'Pricing', 'Security', 'Audit'];
const CHIT_LINKS = ['Book', 'Check', 'Audit', 'Docs', 'Pricing', 'Trust', 'GitHub'];

function assertFocusRing(focus) {
  assert.equal(focus.visible, true);
  assert.equal(focus.outline, 'solid');
  assert.equal(Number.parseFloat(focus.width) >= 2, true);
  assert.equal(focus.color, 'rgb(0, 212, 255)');
}

test('burger opens and closes the phone menu for both brands', async () => {
  await withHarness(async (pagePath) => {
    for (const [brand, links, name] of [
      ['xfuel', XFUEL_LINKS, 'XFuel'],
      ['chit', CHIT_LINKS, 'Chit402'],
    ]) {
      const result = dumpScenario(pagePath, { brand, scenario: 'toggle', width: 768, height: 900 });
      assert.equal(result.closed.brand, name);
      assert.equal(result.closed.expanded, 'false');
      assert.equal(result.closed.controls, 'header-nav');
      assert.equal(result.closed.navId, 'header-nav');
      assert.equal(result.closed.navDisplay, 'none');
      assert.equal(result.closed.openClass, false);
      assert.equal(result.closed.scrollWidth, result.closed.innerWidth);
      assert.equal(result.closed.burgerBox.width >= 44, true);
      assert.equal(result.closed.burgerBox.height >= 44, true);

      assert.equal(result.opened.expanded, 'true');
      assert.equal(result.opened.openClass, true);
      assert.equal(result.opened.navDisplay, 'flex');
      assert.deepEqual(result.opened.labels, links);
      assert.equal(result.opened.linkHeights.every((height) => height >= 44), true);
      assert.equal(result.opened.scrollWidth, result.opened.innerWidth);
      assert.equal(result.sheet.top, 64);
      assert.equal(result.sheet.height, result.opened.innerHeight - 64);
      assert.equal(result.sheet.width, result.opened.innerWidth);

      assert.equal(result.closedAgain.expanded, 'false');
      assert.equal(result.closedAgain.openClass, false);
      assert.equal(result.closedAgain.navDisplay, 'none');
    }
  });
});

test('Escape closes the open phone menu', async () => {
  await withHarness(async (pagePath) => {
    const result = dumpScenario(pagePath, { scenario: 'escape', width: 768, height: 900 });
    assert.equal(result.opened.expanded, 'true');
    assert.equal(result.opened.navDisplay, 'flex');
    assert.equal(result.closed.expanded, 'false');
    assert.equal(result.closed.openClass, false);
    assert.equal(result.closed.navDisplay, 'none');
  });
});

test('route change closes the open phone menu', async () => {
  await withHarness(async (pagePath) => {
    const result = dumpScenario(pagePath, { scenario: 'route', width: 768, height: 900 });
    assert.equal(result.opened.expanded, 'true');
    assert.equal(result.opened.page, 'home');
    assert.equal(result.closed.page, 'pricing');
    assert.equal(result.closed.expanded, 'false');
    assert.equal(result.closed.openClass, false);
    assert.equal(result.closed.navDisplay, 'none');
  });
});

test('phone burger and open menu links show a visible focus ring', async () => {
  await withHarness(async (pagePath) => {
    const result = dumpScenario(pagePath, { scenario: 'focus', width: 768, height: 900 });
    assertFocusRing(result.burgerFocus);
    assert.equal(result.linkFocus.inNav, true);
    assertFocusRing(result.linkFocus);
  });
});

test('desktop header keeps the inline nav and hides the burger', async () => {
  await withHarness(async (pagePath) => {
    const desk = dumpScenario(pagePath, { scenario: 'desktop', width: 1024, height: 900 });
    assert.equal(desk.navDisplay, 'flex');
    assert.equal(desk.openClass, false);
    assert.deepEqual(desk.labels, XFUEL_LINKS);
    assert.equal(desk.burgerDisplay, 'none');
    assert.equal(desk.scrollWidth, desk.innerWidth);
  });
});
