/**
 * Compact /book spend cards: collapse/expand state and desktop table snapshot.
 * Offline. Strict assertions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SPEND_CARD_DESKTOP_MIN_PX,
  SPEND_CARD_MOBILE_MAX_PX,
  SPEND_CARD_TAP_MIN_PX,
  isSpendCardMobileWidth,
  nextSpendCardExpandedId,
  spendCardAgentName,
  spendCardAmountText,
  spendCardIsExpanded,
  spendCardIsSample,
  spendCardPanelId,
  spendCardToggleLabel,
  spendCardWhatBought,
  spendCardWhen,
  formatSpendCardUsd,
  spendCardRewriteUsd,
  applySpendCardCapLine,
} from '../src/lib/bookSpendCards.mjs';
import { formatSpendUsd, sampleTreasuryEntries } from '../src/lib/sampleTreasury.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const EM = '\u2014';

function read(rel) {
  return readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

function extractDesktopTable(src) {
  const start = src.indexOf('<table className="book-table book-spend-feed">');
  const end = src.indexOf('</table>', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  return src.slice(start, end + '</table>'.length);
}

function extractCssBlock(css, selector) {
  const start = css.indexOf(selector);
  assert.notEqual(start, -1, selector);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  return css.slice(start, close + 1);
}

test('spend card expand state toggles one row and collapses on a second tap', () => {
  assert.equal(nextSpendCardExpandedId(null, 'row-a'), 'row-a');
  assert.equal(spendCardIsExpanded('row-a', 'row-a'), true);
  assert.equal(spendCardIsExpanded('row-a', 'row-b'), false);
  assert.equal(nextSpendCardExpandedId('row-a', 'row-a'), null);
  assert.equal(nextSpendCardExpandedId('row-a', 'row-b'), 'row-b');
  assert.equal(spendCardIsExpanded(null, 'row-a'), false);
  assert.equal(nextSpendCardExpandedId('row-a', ''), 'row-a');
  assert.equal(nextSpendCardExpandedId(null, null), null);
});

test('spend cards stay on phone widths and leave 640px and up on the desktop table', () => {
  assert.equal(SPEND_CARD_MOBILE_MAX_PX, 639);
  assert.equal(SPEND_CARD_DESKTOP_MIN_PX, 640);
  assert.equal(SPEND_CARD_TAP_MIN_PX, 44);
  assert.equal(isSpendCardMobileWidth(390), true);
  assert.equal(isSpendCardMobileWidth(639), true);
  assert.equal(isSpendCardMobileWidth(640), false);
  assert.equal(isSpendCardMobileWidth(768), false);
  assert.equal(isSpendCardMobileWidth(1440), false);
  assert.equal(isSpendCardMobileWidth(0), false);
  assert.equal(isSpendCardMobileWidth('nope'), false);
});

test('spend card labels truncate sources stay intact and refund amounts stay $0.00', () => {
  const rows = sampleTreasuryEntries(Date.parse('2026-12-30T12:00:00.000Z'));
  const refund = rows.find((row) => row.task_id === 'chit-sample-base-weekly-refund');
  const live = rows.find((row) => row.what_bought === 'Paid Chit402 receipt for $0.002 USDC on Base');
  assert.equal(spendCardAgentName(refund), 'Coordinator');
  assert.equal(spendCardWhatBought(refund), 'Refund for the weekly plan call');
  assert.equal(formatSpendUsd('4200000'), '$4.2');
  assert.equal(formatSpendCardUsd('4200000'), '$4.20');
  assert.equal(formatSpendCardUsd('1800000'), '$1.80');
  assert.equal(formatSpendCardUsd('12500000'), '$12.50');
  assert.equal(formatSpendCardUsd('8600000'), '$8.60');
  assert.equal(formatSpendCardUsd('2000'), '$0.002');
  assert.equal(formatSpendCardUsd('0'), '$0.00');
  assert.equal(formatSpendCardUsd('1000000'), '$1.00');
  assert.equal(formatSpendCardUsd(null), '$0.00');
  assert.equal(spendCardRewriteUsd('Final total: $4.2 (within your $18.00 cap)'), 'Final total: $4.20 (within your $18.00 cap)');
  assert.equal(spendCardRewriteUsd('Final total: $1.8 (within your $18.00 cap)'), 'Final total: $1.80 (within your $18.00 cap)');
  assert.equal(spendCardRewriteUsd('Final total: $12.5 (within your $40.00 cap)'), 'Final total: $12.50 (within your $40.00 cap)');
  assert.equal(spendCardRewriteUsd('Final total: $0.002 (within your $80.00 cap)'), 'Final total: $0.002 (within your $80.00 cap)');
  assert.equal(spendCardRewriteUsd('Final total: $0.00 (within your $80.00 cap)'), 'Final total: $0.00 (within your $80.00 cap)');
  assert.equal(spendCardRewriteUsd(''), '');
  assert.equal(spendCardRewriteUsd(null), '');
  assert.equal(spendCardRewriteUsd('$4.20 and $0.002'), '$4.20 and $0.002');
  assert.equal(spendCardRewriteUsd('$4.2 and $1.8'), '$4.20 and $1.80');
  assert.equal(applySpendCardCapLine('Final total: $4.2 (within your $18.00 cap)', spendCardRewriteUsd), 'Final total: $4.20 (within your $18.00 cap)');
  let rawWhenRewriteMissing = '';
  try {
    rawWhenRewriteMissing = applySpendCardCapLine('Final total: $4.2 (within your $18.00 cap)', null);
  } catch (err) {
    assert.fail(`cap line rewrite guard threw ${err && err.message}`);
  }
  assert.equal(rawWhenRewriteMissing, 'Final total: $4.2 (within your $18.00 cap)');
  assert.equal(applySpendCardCapLine('', spendCardRewriteUsd), '');
  assert.equal(formatSpendCardUsd('abc'), '$0.00');
  assert.equal(spendCardAmountText(refund, false, formatSpendCardUsd), '$0.00');
  assert.equal(spendCardAmountText(live, false, formatSpendCardUsd), '$0.002');
  assert.equal(spendCardAmountText({ payment: { amount: '4200000' } }, false, formatSpendCardUsd), '$4.20');
  assert.equal(spendCardAmountText({ payment: { amount: null } }, true, formatSpendCardUsd), 'Hidden');
  assert.equal(spendCardAmountText({ payment: { amount: null } }, false, formatSpendCardUsd), 'Amount unavailable');
  assert.equal(spendCardAgentName({}), 'Agent');
  assert.equal(spendCardWhatBought({}), 'Paid call');
  assert.equal(spendCardAgentName({ agent_name: 'A very long specialist name that should stay one field' }).startsWith('A very long'), true);
  assert.equal(spendCardIsSample(refund, (taskId) => taskId === live.task_id), true);
  assert.equal(spendCardIsSample(live, (taskId) => taskId === live.task_id), false);
  assert.equal(spendCardPanelId('chit-sample-base-weekly-refund'), 'book-spend-card-panel-chit-sample-base-weekly-refund');
  assert.match(spendCardToggleLabel(refund, false), /^Expand spend details for Coordinator:/);
  assert.match(spendCardToggleLabel(refund, true), /^Collapse spend details for Coordinator:/);
  const now = Date.parse('2026-12-30T12:00:00.000Z');
  assert.equal(spendCardWhen(new Date(now - 20 * 1000).toISOString(), now), 'Just now');
  assert.equal(spendCardWhen(new Date(now - 18 * 60 * 1000).toISOString(), now), '18m ago');
  assert.equal(spendCardWhen(new Date(now - 3 * 60 * 60 * 1000).toISOString(), now), '3h ago');
  assert.equal(spendCardWhen(new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString(), now), '2d ago');
  assert.equal(spendCardWhen('', now), 'Unknown time');
});

test('desktop spend table markup stays the snapshot', () => {
  const feed = read('src/components/BookSpendFeed.tsx');
  const snap = read('test/fixtures/book-spend-desktop.snap.txt');
  assert.equal(extractDesktopTable(feed), snap.trimEnd());
  assert.equal(feed.includes('onClick={() => onOpen(row)}'), true);
  assert.equal(feed.includes('<th>Agent</th>'), true);
  assert.equal(feed.includes('<th>What it bought</th>'), true);
  assert.equal(feed.includes('<th>Amount & rail</th>'), true);
  assert.equal(feed.includes('<th>Status</th>'), true);
  assert.equal(feed.includes('<th>When</th>'), true);
  assert.equal(feed.includes('<th>Actions</th>'), true);
  assert.equal(feed.includes('aria-expanded={expanded}'), true);
  assert.equal(feed.includes('className="book-spend-card-toggle"'), true);
  assert.equal(feed.includes('Open original charge'), true);
  assert.equal(feed.includes('book-spend-card-full-what'), false);
  assert.equal(feed.includes('formatSpendCardUsd'), true);
  assert.equal(feed.includes('spendCardRewriteUsd'), true);
  assert.equal(feed.includes('rewriteCapLine={spendCardRewriteUsd}'), true);
  assert.equal(feed.includes('is-hidden'), true);
  assert.equal(feed.includes('Copy link') || feed.includes('compactCopyLabel(false)'), true);
  assert.equal(feed.includes(EM), false);
  assert.equal(read('src/lib/bookSpendCards.mjs').includes(EM), false);
});

test('desktop spend table CSS stays the snapshot and mobile cards start below 640px', () => {
  const css = read('src/index.css');
  const snap = read('test/fixtures/book-spend-desktop-css.snap.txt');
  const blocks = [
    extractCssBlock(css, '.book-table-wrap {'),
    extractCssBlock(css, '.book-table {'),
    extractCssBlock(css, '.book-table th {'),
    extractCssBlock(css, '.book-table td {'),
    extractCssBlock(css, '.book-spend-row {'),
    extractCssBlock(css, '.book-row-actions {'),
  ].join('\n');
  assert.equal(blocks, snap.trimEnd());
  assert.equal(css.includes('.book-spend-cards { display: none; }'), true);
  assert.equal(css.includes('@media (max-width: 639px)'), true);
  assert.equal(css.includes('@media (max-width: 639px) and (prefers-reduced-motion: reduce)'), true);
  const mobile = css.slice(css.indexOf('@media (max-width: 639px)'));
  assert.equal(mobile.includes('.book-spend-feed {\n    display: none;\n  }'), true);
  assert.equal(mobile.includes('min-height: 44px'), true);
  assert.equal(mobile.includes('font-variant-numeric: tabular-nums'), true);
  assert.equal(mobile.includes('text-overflow: ellipsis'), true);
  assert.equal(mobile.includes('.book-spend-card-amount.is-hidden'), true);
  assert.equal(mobile.includes('text-align: right'), true);
  assert.equal(mobile.includes('.book-spend-card.is-open .book-spend-card-what'), true);
  assert.equal(mobile.includes('.book-spend-card.is-open .book-spend-card-amount'), true);
  assert.equal(mobile.includes('.book-spend-card.is-open .book-spend-card-agent'), true);
  assert.equal(mobile.includes('.book-spend-card.is-open .book-spend-card-agent {\n    white-space: normal;\n    overflow: visible;\n    text-overflow: unset;\n    overflow-wrap: anywhere;\n  }'), true);
  assert.equal(mobile.includes('.book-spend-card .book-refund-chip .book-ghost-action {\n    min-height: 44px;\n    margin-top: 0;\n    margin-bottom: 0;\n  }'), true);
  assert.equal(mobile.includes('.book-spend-card:has(.book-refund-chip) .book-spend-card-actions'), true);
  assert.equal(/margin-top:\s*-/.test(mobile.slice(mobile.indexOf('.book-spend-card .book-refund-chip'))), false);
  assert.equal(css.includes('.book-table thead { display: none; }'), true);
  assert.equal(css.includes('.site-nav { display: none !important; }'), true);
  assert.equal(css.includes('.site-nav.is-open {'), true);
  assert.equal(css.includes('display: flex !important;'), true);
  assert.equal(css.includes('min-width: 44px'), true);
  assert.equal(css.includes('.site-nav-layer'), true);
  assert.equal(css.includes('@media (prefers-reduced-motion: reduce)'), true);
});

const capRow = {
  task_id: 'chit-sample-solana-standup-brief',
  agent_id: 'agent-b',
  agent_name: 'Research specialist',
  what_bought: 'Monday standup research brief',
  evidence: 'collected',
  collected: true,
  payment: { rail: 'solana', amount: '4200000' },
  payee: 'Research API',
};
const capContext = { dailyCapAtomic: '18000000' };

async function renderSellerLine(props) {
  const require = createRequire(new URL('../package.json', import.meta.url));
  const { build } = require('esbuild');
  const outfile = join(root, 'test', `.book-seller-line-${process.pid}-${Date.now()}.mjs`);
  try {
    await build({
      absWorkingDir: root,
      entryPoints: ['src/components/BookSellerLine.tsx'],
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react/jsx-runtime'],
      logLevel: 'silent',
    });
    const { default: BookSellerLine } = await import(pathToFileURL(outfile).href);
    const React = require('react');
    const { renderToStaticMarkup } = require('react-dom/server');
    return renderToStaticMarkup(React.createElement(BookSellerLine, props));
  } finally {
    rmSync(outfile, { force: true });
  }
}

function guardedHtml(html, label) {
  assert.equal(typeof html, 'string', label);
  return html;
}

test('phone card seller line rewrites the cap total to $4.20', async () => {
  let cardHtml = '';
  try {
    cardHtml = await renderSellerLine({
      row: capRow,
      caps: capContext,
      showCap: true,
      compact: true,
      rewriteCapLine: spendCardRewriteUsd,
    });
  } catch (err) {
    assert.fail(`BookSellerLine card render threw ${err && err.message}`);
  }
  cardHtml = guardedHtml(cardHtml, 'card html');
  assert.equal(cardHtml.includes('Final total: $4.20 (within your $18.00 daily cap)'), true);
  assert.equal(cardHtml.includes('Final total: $4.2 (within your $18.00 daily cap)'), false);

  let desktopHtml = '';
  try {
    desktopHtml = await renderSellerLine({
      row: capRow,
      caps: capContext,
      showCap: true,
      compact: true,
    });
  } catch (err) {
    assert.fail(`BookSellerLine desktop render threw ${err && err.message}`);
  }
  desktopHtml = guardedHtml(desktopHtml, 'desktop html');
  assert.equal(desktopHtml.includes('Final total: $4.2 (within your $18.00 daily cap)'), true);
  assert.equal(desktopHtml.includes('$4.20'), false);
});

function chromeBin() {
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const found = spawnSync('which', [name], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  }
  return '';
}

async function waitForJson(url) {
  const start = Date.now();
  while (Date.now() - start < 8000) {
    try {
      const res = await fetch(url);
      if (res.ok) return res.json();
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`chrome debugger did not start at ${url}`);
}

async function withChromePage(html, viewport, run) {
  const bin = chromeBin();
  assert.notEqual(bin, '', 'chrome is required for the tap-target check');
  const dir = mkdtempSync(join(tmpdir(), 'book-refund-gap-'));
  const file = join(dir, 'card.html');
  writeFileSync(file, html);
  const port = 9333 + Math.floor(Math.random() * 200);
  const profile = mkdtempSync(join(tmpdir(), 'book-refund-chrome-'));
  const chrome = spawn(bin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    `--window-size=${viewport.width},${viewport.height}`,
    'about:blank',
  ], { stdio: 'ignore' });
  try {
    await waitForJson(`http://127.0.0.1:${port}/json/version`);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const pageTarget = targets.find((item) => item.type === 'page') || targets[0];
    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', reject);
    });
    let nextId = 0;
    const pending = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) pending.get(msg.id)(msg);
    });
    const send = (method, params = {}) => new Promise((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await send('Page.navigate', { url: pathToFileURL(file).href });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const widthCheck = await send('Runtime.evaluate', { expression: 'innerWidth', returnByValue: true });
    assert.equal(widthCheck.result.result.value, viewport.width);
    const result = await run(send);
    ws.close();
    return result;
  } finally {
    chrome.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  }
}

test('refund card tap targets stay 44px and do not overlap the action row', async () => {
  const css = read('src/index.css');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>
    <article class="book-spend-card is-open is-refund">
      <div class="book-spend-card-panel"><div class="book-spend-card-panel-inner">
        <div class="book-refund-chip"><span>Linked to the original charge</span>
          <button type="button" class="book-ghost-action" id="charge">Open original charge</button>
        </div>
        <div class="book-row-actions book-spend-card-actions">
          <span class="book-muted" id="sample">Sample row</span>
          <button type="button" class="book-ghost-action" id="copy">Copy link</button>
          <button type="button" class="book-ghost-action" id="details">Details</button>
        </div>
      </div></div>
    </article>
  </body></html>`;
  const boxes = await withChromePage(html, { width: 390, height: 844 }, async (send) => {
    const evaluated = await send('Runtime.evaluate', {
      expression: `(() => {
        const box = (id) => {
          const r = document.getElementById(id).getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
        };
        return { charge: box('charge'), sample: box('sample'), copy: box('copy'), details: box('details') };
      })()`,
      returnByValue: true,
    });
    return evaluated.result.result.value;
  });
  assert.equal(boxes.charge.height >= 44, true);
  assert.equal(boxes.copy.height >= 44, true);
  assert.equal(boxes.details.height >= 44, true);
  const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  assert.equal(overlaps(boxes.charge, boxes.sample), false);
  assert.equal(overlaps(boxes.charge, boxes.copy), false);
  assert.equal(overlaps(boxes.charge, boxes.details), false);
});
