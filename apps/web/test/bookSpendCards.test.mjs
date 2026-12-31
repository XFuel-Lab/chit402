/**
 * Compact /book spend cards: collapse/expand state and desktop table snapshot.
 * Offline. Strict assertions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withChromePage } from './chromePage.mjs';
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
import { verifyUrlFor } from '../src/lib/agentBookCore.mjs';
import { sidecarCostLabel } from '../src/lib/bookSidecar.mjs';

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
  assert.equal(
    spendCardToggleLabel(refund, false, {
      amount: '$4.20',
      status: 'Verified',
      when: '4h ago',
      rail: 'Base',
      sample: true,
    }),
    'Expand spend details for Coordinator: ' + spendCardWhatBought(refund) + ', $4.20, Verified, 4h ago, Base, Sample',
  );
  assert.equal(
    spendCardToggleLabel(refund, true, { amount: 'Hidden', status: 'Pending', when: '5h ago', rail: 'Base' }),
    'Collapse spend details for Coordinator: ' + spendCardWhatBought(refund) + ', Hidden, Pending, 5h ago, Base',
  );
  const feed = read('src/components/BookSpendFeed.tsx');
  assert.ok(/amount:\s*amountText/.test(feed));
  assert.ok(/status,/.test(feed));
  assert.ok(/when:\s*spendCardWhen\(row\.collected_at\)/.test(feed));
  assert.ok(/rail:\s*sidecar \? '' : railLabel\(row\.payment\?\.rail\)/.test(feed));
  assert.ok(/sample,/.test(feed));
  const now = Date.parse('2026-12-30T12:00:00.000Z');
  assert.equal(spendCardWhen(new Date(now - 20 * 1000).toISOString(), now), 'Just now');
  assert.equal(spendCardWhen(new Date(now - 18 * 60 * 1000).toISOString(), now), '18m ago');
  assert.equal(spendCardWhen(new Date(now - 3 * 60 * 60 * 1000).toISOString(), now), '3h ago');
  assert.equal(spendCardWhen(new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString(), now), '2d ago');
  assert.equal(spendCardWhen('', now), 'Unknown time');
});

test('spend card labels name amount, status, time, rail, and Sample', async () => {
  const rendered = await withChromePage(await mountedFeedPage(), { width: 390, height: 844 }, async (send) => {
    await waitForValue(send, `Boolean(document.querySelector('.book-spend-card-sample'))`);
    const evaluated = await send('Runtime.evaluate', {
      expression: `(() => { const card = document.querySelector('.book-spend-card-sample').closest('.book-spend-card'); return { label: card.querySelector('.book-spend-card-toggle').getAttribute('aria-label') || '', amount: card.querySelector('.book-spend-card-amount').textContent.trim(), status: card.querySelector('.badge').textContent.trim(), when: card.querySelector('.book-spend-card-when').textContent.trim(), rail: card.querySelector('.book-rail-chip').textContent.trim() }; })()`,
      returnByValue: true,
    });
    return evaluated.result.result.value;
  });
  for (const part of [rendered.amount, rendered.status, rendered.when, rendered.rail, 'Sample']) assert.equal(rendered.label.includes(part), true);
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
  assert.equal(feed.includes('Original charge'), true);
  assert.equal(feed.includes('href={verifyHref(refund.originalId as string)}'), true);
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
  assert.equal(mobile.includes('.book-spend-card .book-refund-chip .book-ghost-action'), false);
  assert.equal(mobile.includes('Open original charge'), false);
  assert.equal(/margin-top:\s*-/.test(mobile.slice(mobile.indexOf('.book-spend-card .book-refund-chip'))), false);
  assert.equal(/margin:\s*-/.test(mobile.slice(mobile.indexOf('.book-spend-card-actions'))), false);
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

const CHARGE_TASK_ID = 'charge-row-3';
const ORIGINAL_RECEIPT_ID = 'charge-receipt-3';
const REFUND_ROW_ID = 'refund-row-9';
const SAMPLE_NORMAL_ID = 'sample-normal-4';
const REAL_NORMAL_ID = 'real-live-7';
const ORPHAN_REFUND_ID = 'refund-orphan-2';

const feedRows = [
  {
    task_id: CHARGE_TASK_ID,
    agent_id: 'agent-a',
    agent_name: 'Coordinator',
    what_bought: 'Paid model call for the weekly plan',
    evidence: 'collected',
    collected: true,
    payment: { rail: 'base', amount: '2000', ref: 'base:charge-3' },
    payee: 'Chit402',
    refund_status: 'owed',
    linked_refund_id: REFUND_ROW_ID,
  },
  {
    task_id: REFUND_ROW_ID,
    parent_ref: ORIGINAL_RECEIPT_ID,
    act: 'refund',
    evidence: 'refund_owed',
    agent_id: 'agent-a',
    agent_name: 'Coordinator',
    what_bought: 'Refund for the weekly plan call',
    collected: false,
    payment: { rail: 'base', amount: '0', ref: 'base:refund-9' },
    payee: 'Chit402',
  },
  {
    task_id: SAMPLE_NORMAL_ID,
    agent_id: 'agent-b',
    agent_name: 'Research specialist',
    what_bought: 'Monday standup research brief',
    evidence: 'collected',
    collected: true,
    payment: { rail: 'solana', amount: '4200000' },
    payee: 'Research API',
  },
  {
    task_id: REAL_NORMAL_ID,
    agent_id: 'agent-a',
    agent_name: 'Coordinator',
    what_bought: 'Paid Chit402 receipt for $0.002 USDC on Base',
    evidence: 'collected',
    collected: true,
    payment: { rail: 'base', amount: '2000' },
    payee: 'Chit402',
  },
];

function feedCanVerify(taskId) {
  return taskId === REAL_NORMAL_ID;
}

async function renderComponent(entry, exportName, props) {
  const require = createRequire(new URL('../package.json', import.meta.url));
  const { build } = require('esbuild');
  const outfile = join(root, 'test', `.book-feed-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  try {
    await build({
      absWorkingDir: root,
      entryPoints: [entry],
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/server'],
      logLevel: 'silent',
    });
    const mod = await import(pathToFileURL(outfile).href);
    const Component = mod[exportName] || mod.default;
    const React = require('react');
    const { renderToStaticMarkup } = require('react-dom/server');
    return renderToStaticMarkup(React.createElement(Component, props));
  } finally {
    rmSync(outfile, { force: true });
  }
}

async function renderSpendFeed(rows = feedRows) {
  return renderComponent('src/components/BookSpendFeed.tsx', 'default', {
    rows,
    verifyHref: (taskId) => verifyUrlFor(taskId, ''),
    shareHref: (taskId) => `/book?task=${taskId}`,
    canVerify: feedCanVerify,
    onOpen: () => {},
    onJumpToTask: () => {},
    caps: { dailyCapAtomic: '80000000' },
  });
}

const orphanRefundRows = [
  {
    task_id: ORPHAN_REFUND_ID,
    act: 'refund',
    evidence: 'refund_owed',
    agent_id: 'agent-a',
    agent_name: 'Coordinator',
    what_bought: 'Refund with no linked charge',
    collected: false,
    payment: { rail: 'base', amount: '0', ref: 'base:orphan-2' },
    payee: 'Chit402',
  },
];

let feedBundle = '';

async function bookSpendFeedBundle() {
  if (feedBundle) return feedBundle;
  const require = createRequire(new URL('../package.json', import.meta.url));
  const { build } = require('esbuild');
  const outfile = join(root, 'test', `.book-feed-app-${process.pid}-${Date.now()}.js`);
  try {
    await build({
      absWorkingDir: root,
      stdin: {
        contents: `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import BookSpendFeed from './src/components/BookSpendFeed.tsx';
          const jumps = [];
          window.__jumps = jumps;
          window.__mount = (rows) => {
            createRoot(document.getElementById('root')).render(React.createElement(BookSpendFeed, {
              rows,
              verifyHref: (taskId) => '/receipt/' + taskId,
              shareHref: (taskId) => '/book?task=' + taskId,
              canVerify: (taskId) => taskId === ${JSON.stringify(REAL_NORMAL_ID)},
              onOpen: () => {},
              onJumpToTask: (taskId) => { jumps.push(taskId); },
              caps: { dailyCapAtomic: '80000000' },
            }));
          };
        `,
        resolveDir: root,
        loader: 'js',
      },
      bundle: true,
      format: 'iife',
      platform: 'browser',
      outfile,
      jsx: 'automatic',
      logLevel: 'silent',
    });
    feedBundle = readFileSync(outfile, 'utf8').replace(/<\/script/gi, '<\\/script');
    return feedBundle;
  } finally {
    rmSync(outfile, { force: true });
  }
}

async function mountedFeedPage(rows = feedRows) {
  const bundle = await bookSpendFeedBundle();
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>
    <div id="root"></div>
    <script>${bundle}</script>
    <script>window.__mount(${JSON.stringify(rows)});</script>
  </body></html>`;
}

async function waitForValue(send, expression) {
  for (let i = 0; i < 40; i += 1) {
    const evaluated = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (evaluated.result && evaluated.result.result && evaluated.result.result.value) {
      return evaluated.result.result.value;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${expression}`);
}

async function clickOriginalCharge() {
  const page = await mountedFeedPage();
  return withChromePage(page, { width: 390, height: 844 }, async (send) => {
    await waitForValue(send, `Boolean(document.querySelector('.book-spend-card.is-refund'))`);
    const evaluated = await send('Runtime.evaluate', {
      expression: `(() => {
        const refund = document.querySelector('.book-spend-card.is-refund');
        const toggle = refund.querySelector('.book-spend-card-toggle');
        if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
        return true;
      })()`,
      returnByValue: true,
    });
    assert.equal(evaluated.result.result.value, true);
    await waitForValue(send, `document.querySelector('.book-spend-card.is-refund .book-spend-card-toggle').getAttribute('aria-expanded') === 'true'`);
    const clicked = await send('Runtime.evaluate', {
      expression: `(() => {
        const refund = document.querySelector('.book-spend-card.is-refund');
        const link = [...refund.querySelectorAll('.book-spend-card-actions a')].find((el) => el.textContent.trim() === 'Original charge');
        const event = new MouseEvent('click', { bubbles: true, cancelable: true });
        link.dispatchEvent(event);
        return {
          href: link.getAttribute('href'),
          jumps: window.__jumps.slice(),
          prevented: event.defaultPrevented,
        };
      })()`,
      returnByValue: true,
    });
    return clicked.result.result.value;
  });
}

function cardArticles(html) {
  return html.split('<article').slice(1).map((chunk) => `<article${chunk.split('</article>')[0]}</article>`);
}

function cardBy(html, predicate) {
  const card = cardArticles(html).find(predicate);
  assert.equal(Boolean(card), true);
  return card;
}

function actionMarkup(card) {
  const start = card.indexOf('book-spend-card-actions');
  assert.notEqual(start, -1);
  const open = card.lastIndexOf('<div', start);
  const end = card.indexOf('</div>', start);
  return card.slice(open, end + '</div>'.length);
}

function actionLabels(actions) {
  return [...actions.matchAll(/<(?:a|button)\b[^>]*>([^<]*)<\/(?:a|button)>/g)].map((match) => match[1].trim());
}

function firstAction(actions) {
  const match = actions.match(/<(a|button)\b([^>]*)>([^<]*)<\/\1>/);
  assert.equal(Boolean(match), true);
  return { tag: match[1], attrs: match[2], label: match[3].trim() };
}

function hrefOf(attrs) {
  const match = attrs.match(/\bhref="([^"]*)"/);
  return match ? match[1] : '';
}

function openCards(html) {
  return html
    .replace(/class="book-spend-card(?=[" ])/g, 'class="book-spend-card is-open')
    .replace(/aria-expanded="false"/g, 'aria-expanded="true"')
    .replace(/aria-hidden="true"/g, 'aria-hidden="false"')
    .replace(/\sinert(?:="")?/g, '');
}

function cardsSection(html) {
  const start = html.indexOf('<div class="book-spend-cards"');
  assert.notEqual(start, -1);
  return html.slice(start);
}

function phoneFixture(css, width, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    ${css}
    html, body { margin: 0; background: #000; -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
  </style></head><body>
    <div class="container" style="width:${width}px;padding:0 1rem;box-sizing:border-box">${body}</div>
  </body></html>`;
}

async function refundSpacingFixture(css, width) {
  const html = openCards(await renderSpendFeed());
  return phoneFixture(css, width, cardsSection(html));
}

async function measureRefundSpacing(css, width) {
  const fixture = await refundSpacingFixture(css, width);
  return withChromePage(fixture, { width, height: 844 }, async (send) => {
    const evaluated = await send('Runtime.evaluate', {
      expression: `(() => {
        const textRect = (el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          const r = range.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
        };
        const box = (el) => {
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, width: r.width };
        };
        const hit = (el) => {
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
          const r = el.getBoundingClientRect();
          const found = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(found && (found === el || el.contains(found)));
        };
        const refund = document.querySelector('.book-spend-card.is-refund');
        const normal = [...document.querySelectorAll('.book-spend-card')].find((card) => !card.classList.contains('is-refund') && (card.textContent || '').includes('Monday standup research brief'));
        const actionRow = refund.querySelector('.book-spend-card-actions');
        const normalRow = normal.querySelector('.book-spend-card-actions');
        const actions = [...actionRow.querySelectorAll('a, button')];
        actions.forEach((el, index) => { el.id = 'refund-action-' + index; });
        const charge = actions[0];
        const copy = actions.find((el) => el.textContent.trim() === 'Copy link');
        const details = actions.find((el) => el.textContent.trim() === 'Details');
        const targets = [charge, copy, details];
        const gaps = [];
        for (let i = 0; i < targets.length; i += 1) {
          for (let j = i + 1; j < targets.length; j += 1) {
            const a = box(targets[i]);
            const b = box(targets[j]);
            const overlapX = a.left < b.right && a.right > b.left;
            const overlapY = a.top < b.bottom && a.bottom > b.top;
            if (overlapX && overlapY) gaps.push(-1);
            else if (overlapY) gaps.push(Math.max(0, Math.max(a.left, b.left) - Math.min(a.right, b.right)));
            else if (overlapX) gaps.push(Math.max(0, Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom)));
            else gaps.push(Math.hypot(
              Math.max(0, Math.max(a.left, b.left) - Math.min(a.right, b.right)),
              Math.max(0, Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom)),
            ));
          }
        }
        const refundNote = refund.querySelector('.book-spend-card-note');
        const normalNote = normal.querySelector('.book-spend-card-note');
        const tops = targets.map((el) => el.offsetTop);
        const clipped = targets.some((el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
        return {
          href: charge.getAttribute('href'),
          label: charge.textContent.trim(),
          firstAction: actionRow.firstElementChild === charge,
          detailGap: actionRow.getBoundingClientRect().top - textRect(refundNote).bottom,
          normalGap: normalRow.getBoundingClientRect().top - textRect(normalNote).bottom,
          sameLine: tops.every((top) => top === tops[0]),
          actionText: targets.map((el) => el.textContent.trim()).join(' '),
          nonAction: [...actionRow.childNodes].some((node) => {
            if (node.nodeType === Node.TEXT_NODE) return node.textContent.trim() !== '';
            return !(node.matches && node.matches('a, button'));
          }),
          charge: box(charge),
          copy: box(copy),
          details: box(details),
          minGap: Math.min(...gaps),
          hits: {
            charge: hit(charge),
            copy: hit(copy),
            details: hit(details),
          },
          scrollWidth: refund.scrollWidth,
          clientWidth: refund.clientWidth,
          pageScroll: document.documentElement.scrollWidth,
          pageClient: window.innerWidth,
          clipped,
          whiteSpace: targets.map((el) => getComputedStyle(el).whiteSpace),
          minWidth: targets.map((el) => getComputedStyle(el).minWidth),
        };
      })()`,
      returnByValue: true,
    });
    return evaluated.result.result.value;
  });
}

test('phone card refund original charge href uses the original receipt', async () => {
  let html = '';
  try {
    html = await renderSpendFeed();
  } catch (err) {
    assert.fail(`BookSpendFeed render threw ${err && err.message}`);
  }
  html = guardedHtml(html, 'feed html');
  assert.notEqual(ORIGINAL_RECEIPT_ID, REFUND_ROW_ID);
  const refund = cardBy(html, (card) => card.includes('is-refund'));
  const actions = actionMarkup(refund);
  const first = firstAction(actions);
  assert.equal(first.label, 'Original charge');
  assert.equal(hrefOf(first.attrs), verifyUrlFor(ORIGINAL_RECEIPT_ID, ''));
  assert.equal(hrefOf(first.attrs).includes(REFUND_ROW_ID), false);
  assert.equal(actions.includes(verifyUrlFor(REFUND_ROW_ID, '')), false);
});

test('phone card actions follow refund and normal kind', async () => {
  let html = '';
  try {
    html = await renderSpendFeed();
  } catch (err) {
    assert.fail(`BookSpendFeed render threw ${err && err.message}`);
  }
  html = guardedHtml(html, 'feed html');
  const refund = cardBy(html, (card) => card.includes('is-refund'));
  const sample = cardBy(html, (card) => card.includes('Monday standup research brief'));
  const real = cardBy(html, (card) => card.includes('Paid Chit402 receipt'));
  assert.deepEqual(actionLabels(actionMarkup(refund)), ['Original charge', 'Copy link', 'Details']);
  assert.deepEqual(actionLabels(actionMarkup(sample)), ['Copy link', 'Details']);
  assert.deepEqual(actionLabels(actionMarkup(real)), ['Verify', 'Copy link', 'Details']);
  const verify = actionMarkup(real).match(/<a\b([^>]*)>Verify<\/a>/);
  assert.equal(Boolean(verify), true);
  assert.equal(hrefOf(verify[1]), `/receipt/${REAL_NORMAL_ID}`);
});

test('phone card sample note stays a detail line', async () => {
  let html = '';
  try {
    html = await renderSpendFeed();
  } catch (err) {
    assert.fail(`BookSpendFeed render threw ${err && err.message}`);
  }
  html = guardedHtml(html, 'feed html');
  const refund = cardBy(html, (card) => card.includes('is-refund'));
  const sample = cardBy(html, (card) => card.includes('Monday standup research brief'));
  const real = cardBy(html, (card) => card.includes('Paid Chit402 receipt'));
  for (const card of [refund, sample]) {
    assert.equal(card.includes('class="book-muted book-spend-card-note">Sample row</p>'), true);
    assert.equal(actionMarkup(card).includes('Sample row'), false);
  }
  assert.equal(real.includes('Sample row'), false);
  assert.equal(real.includes('book-spend-card-note'), false);
});

function parseCssColor(value) {
  const match = String(value).match(/rgba?\(([^)]+)\)/);
  assert.equal(Boolean(match), true, value);
  const parts = match[1].split(',').map((part) => Number(part.trim()));
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
}

function compositeColor(fg, bg) {
  const alpha = fg.a;
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
    a: 1,
  };
}

function contrastRatio(fg, bg) {
  const lin = (channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (color) => 0.2126 * lin(color.r) + 0.7152 * lin(color.g) + 0.0722 * lin(color.b);
  const a = luminance(fg);
  const b = luminance(bg);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

test('phone card refund with no original id omits Original charge', async () => {
  let html = '';
  try {
    html = await renderSpendFeed(orphanRefundRows);
  } catch (err) {
    assert.fail(`BookSpendFeed render threw ${err && err.message}`);
  }
  html = guardedHtml(html, 'orphan feed html');
  const refund = cardBy(html, (card) => card.includes('Refund with no linked charge'));
  const actions = actionMarkup(refund);
  assert.deepEqual(actionLabels(actions), ['Copy link', 'Details']);
  assert.equal(actions.includes('Original charge'), false);
  const css = read('src/index.css');
  const measured = await withChromePage(phoneFixture(css, 360, cardsSection(openCards(html))), { width: 360, height: 844 }, async (send) => {
    const evaluated = await send('Runtime.evaluate', {
      expression: `(() => {
        const row = document.querySelector('.book-spend-card-actions');
        const actions = [...row.querySelectorAll('a, button')];
        return {
          labels: actions.map((el) => el.textContent.trim()),
          tops: actions.map((el) => el.offsetTop),
        };
      })()`,
      returnByValue: true,
    });
    return evaluated.result.result.value;
  });
  assert.deepEqual(measured.labels, ['Copy link', 'Details']);
  assert.equal(measured.tops.length, 2);
  assert.equal(measured.tops[0], measured.tops[1]);
});

test('phone card original charge click jumps to the original id', async () => {
  const clicked = await clickOriginalCharge();
  assert.equal(clicked.href, `/receipt/${ORIGINAL_RECEIPT_ID}`);
  assert.deepEqual(clicked.jumps, [ORIGINAL_RECEIPT_ID]);
  assert.equal(clicked.jumps.includes(REFUND_ROW_ID), false);
});

test('phone card original charge click prevents default', async () => {
  const clicked = await clickOriginalCharge();
  assert.equal(clicked.prevented, true);
});

test('phone card linked charge refund href uses the refund receipt', async () => {
  let html = '';
  try {
    html = await renderSpendFeed();
  } catch (err) {
    assert.fail(`BookSpendFeed render threw ${err && err.message}`);
  }
  html = guardedHtml(html, 'feed html');
  const chargeRow = feedRows.find((row) => row.what_bought === 'Paid model call for the weekly plan');
  const refundRow = feedRows.find((row) => row.task_id === REFUND_ROW_ID);
  assert.equal(Boolean(chargeRow), true);
  assert.equal(Boolean(refundRow), true);
  const chargeTaskId = chargeRow.task_id;
  const refundTaskId = refundRow.task_id;
  const originalId = refundRow.parent_ref;
  assert.equal(new Set([refundTaskId, chargeTaskId, originalId]).size, 3);
  const charge = cardBy(html, (card) => card.includes('Paid model call for the weekly plan') && !card.includes('Refund for the weekly plan call'));
  const actions = actionMarkup(charge);
  const refund = actions.match(/<a\b([^>]*)>Refund<\/a>/);
  assert.equal(Boolean(refund), true);
  const href = hrefOf(refund[1]);
  assert.equal(href, verifyUrlFor(refundTaskId, ''));
});

test('phone sample note contrast stays at least 4.5:1', async () => {
  const css = read('src/index.css');
  const html = openCards(await renderSpendFeed());
  const fixture = phoneFixture(css, 390, `<div class="book-treasury">${cardsSection(html)}</div>`);
  const measured = await withChromePage(fixture, { width: 390, height: 844 }, async (send) => {
    const evaluated = await send('Runtime.evaluate', {
      expression: `(() => {
        const parse = (value) => {
          const match = String(value).match(/rgba?\\(([^)]+)\\)/);
          const parts = match[1].split(',').map((part) => Number(part.trim()));
          return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
        };
        const stack = (el) => {
          const layers = [];
          let node = el;
          while (node && node.nodeType === 1) {
            layers.push(parse(getComputedStyle(node).backgroundColor));
            node = node.parentElement;
          }
          layers.push(parse(getComputedStyle(document.body).backgroundColor));
          return layers;
        };
        const sample = [...document.querySelectorAll('.book-spend-card')].find((card) => (card.textContent || '').includes('Monday standup research brief'));
        const refund = document.querySelector('.book-spend-card.is-refund');
        return {
          sampleNote: getComputedStyle(sample.querySelector('.book-spend-card-note')).color,
          refundNote: getComputedStyle(refund.querySelector('.book-spend-card-note')).color,
          sampleCard: getComputedStyle(sample).backgroundColor,
          refundCard: getComputedStyle(refund).backgroundColor,
          sampleStack: stack(sample),
          refundStack: stack(refund),
        };
      })()`,
      returnByValue: true,
    });
    return evaluated.result.result.value;
  });
  const flatten = (layers) => {
    let bg = { r: 0, g: 0, b: 0, a: 1 };
    for (let i = layers.length - 1; i >= 0; i -= 1) bg = compositeColor(layers[i], bg);
    return bg;
  };
  const sampleBg = flatten(measured.sampleStack);
  const refundBg = flatten(measured.refundStack);
  const sampleFg = parseCssColor(measured.sampleNote);
  const refundFg = parseCssColor(measured.refundNote);
  assert.equal(measured.sampleCard.includes('0.03') || measured.sampleCard.includes('rgba'), true);
  assert.equal(measured.refundCard.includes('245') || measured.refundCard.includes('0.05'), true);
  assert.equal(contrastRatio(sampleFg, sampleBg) >= 4.5, true);
  assert.equal(contrastRatio(refundFg, refundBg) >= 4.5, true);
});

test('phone card refund original-charge action has the charge href and a 44px target', async () => {
  const css = read('src/index.css');
  for (const width of [360, 390, 430]) {
    const measured = await measureRefundSpacing(css, width);
    assert.equal(measured.label, 'Original charge');
    assert.equal(measured.href, `/receipt/${ORIGINAL_RECEIPT_ID}`);
    assert.equal(measured.firstAction, true);
    assert.equal(measured.charge.height, 44);
    assert.equal(measured.copy.height, 44);
    assert.equal(measured.details.height, 44);
    assert.equal(measured.hits.charge, true);
    assert.equal(measured.hits.copy, true);
    assert.equal(measured.hits.details, true);
    assert.equal(measured.minGap >= 0, true);
    assert.equal(measured.scrollWidth <= measured.clientWidth, true);
    assert.equal(measured.pageScroll <= measured.pageClient, true);
    assert.equal(measured.clipped, false);
    assert.equal(measured.sameLine, true);
    assert.equal(measured.nonAction, false);
    assert.equal(measured.actionText, 'Original charge Copy link Details');
    assert.equal(measured.charge.width >= 44, true);
    assert.equal(measured.copy.width >= 44, true);
    assert.equal(measured.details.width >= 44, true);
    assert.deepEqual(measured.whiteSpace, ['nowrap', 'nowrap', 'nowrap']);
    assert.deepEqual(measured.minWidth, ['44px', '44px', '44px']);
  }
});

test('phone card refund detail line sits within 16px of the action row', async () => {
  const css = read('src/index.css');
  for (const width of [360, 390, 430]) {
    const measured = await measureRefundSpacing(css, width);
    assert.equal(measured.detailGap <= 16, true);
    assert.equal(Math.abs(measured.detailGap - measured.normalGap) <= 2, true);
  }
});

test('phone agent controls stay on one row', async () => {
  const css = read('src/index.css');
  let html = '';
  try {
    html = await renderComponent('src/components/BookAgentCards.tsx', 'default', {
      interactive: true,
      agents: [{
        id: 'agent-a',
        name: 'Coordinator',
        agentId: '1',
        rail: 'base',
        spentAtomic: '2000',
        capAtomic: '80000000',
        paused: false,
        status: 'Active',
        pct: 4,
      }, {
        id: 'agent-b',
        name: 'Research specialist',
        agentId: '2',
        rail: 'solana',
        spentAtomic: '4200000',
        capAtomic: '18000000',
        paused: true,
        status: 'Paused',
        pct: 23,
      }],
    });
  } catch (err) {
    assert.fail(`BookAgentCards render threw ${err && err.message}`);
  }
  html = guardedHtml(html, 'agent html');
  assert.equal(html.includes('New cap'), true);
  assert.equal(html.includes('Set cap'), true);
  assert.equal(html.includes('Pause'), true);
  assert.equal(html.includes('Resume'), true);
  for (const width of [360, 390, 430]) {
    const measured = await withChromePage(phoneFixture(css, width, html), { width, height: 844 }, async (send) => {
      const evaluated = await send('Runtime.evaluate', {
        expression: `(() => {
          const rows = [...document.querySelectorAll('.book-agent-controls')].map((row) => {
            const input = row.querySelector('input');
            const buttons = [...row.querySelectorAll('button')];
            const items = [input, ...buttons];
            items.forEach((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
            const tops = items.map((el) => el.offsetTop);
            return {
              sameLine: tops.every((top) => top === tops[0]),
              tops,
              heights: items.map((el) => el.getBoundingClientRect().height),
              widths: buttons.map((el) => el.getBoundingClientRect().width),
              clipped: buttons.some((el) => {
                const range = document.createRange();
                range.selectNodeContents(el);
                const text = range.getBoundingClientRect();
                const box = el.getBoundingClientRect();
                return text.left < box.left - 0.5 || text.right > box.right + 0.5 || text.width < 1;
              }),
              labels: buttons.map((el) => el.textContent.trim()),
              inputFlex: input.getBoundingClientRect().width > 0,
              rowScroll: row.scrollWidth,
              rowClient: row.clientWidth,
              pad: getComputedStyle(buttons[0]).paddingLeft,
            };
          });
          return { rows, pad: rows[0] && rows[0].pad };
        })()`,
        returnByValue: true,
        awaitPromise: false,
      });
      let value = evaluated.result.result.value;
      for (let i = 0; i < 8 && value && value.pad !== '10.4px'; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const again = await send('Runtime.evaluate', {
          expression: `(() => {
            const rows = [...document.querySelectorAll('.book-agent-controls')].map((row) => {
              const input = row.querySelector('input');
              const buttons = [...row.querySelectorAll('button')];
              const items = [input, ...buttons];
              const tops = items.map((el) => el.offsetTop);
              return {
                sameLine: tops.every((top) => top === tops[0]),
                tops,
                heights: items.map((el) => el.getBoundingClientRect().height),
                widths: buttons.map((el) => el.getBoundingClientRect().width),
                clipped: buttons.some((el) => {
                  const range = document.createRange();
                  range.selectNodeContents(el);
                  const text = range.getBoundingClientRect();
                  const box = el.getBoundingClientRect();
                  return text.left < box.left - 0.5 || text.right > box.right + 0.5 || text.width < 1;
                }),
                labels: buttons.map((el) => el.textContent.trim()),
                inputFlex: input.getBoundingClientRect().width > 0,
                rowScroll: row.scrollWidth,
                rowClient: row.clientWidth,
                pad: getComputedStyle(buttons[0]).paddingLeft,
              };
            });
            return { rows, pad: rows[0] && rows[0].pad };
          })()`,
          returnByValue: true,
        });
        value = again.result.result.value;
      }
      return value;
    });
    assert.equal(measured.rows.length, 2);
    assert.deepEqual(measured.rows.map((row) => row.labels), [['Set cap', 'Pause'], ['Set cap', 'Resume']]);
    for (const row of measured.rows) {
      assert.equal(row.sameLine, true);
      assert.equal(row.heights.every((height) => height >= 44), true);
      assert.equal(row.widths.every((widthPx) => widthPx >= 44), true);
      assert.equal(row.clipped, false);
      assert.equal(row.inputFlex, true);
      assert.equal(row.rowScroll <= row.rowClient + 1, true);
    }
  }
});

const SIDECAR_CARD_ID = 'sidecar-card-5';
const sidecarCardRow = {
  task_id: SIDECAR_CARD_ID,
  agent_id: 'agent-c',
  agent_name: 'Sidecar agent',
  what_bought: 'example/model',
  evidence: 'sidecar_reported',
  source: 'sidecar',
  collected: false,
  collected_at: '2026-12-30T03:00:01.000Z',
  cost_reported: { amount: '0.012', currency: 'USD' },
  payment: { rail: 'base', amount: '9990000', ref: 'base:sidecar-decoy' },
  payee: 'api.example.com',
  upstream_origin: 'https://api.example.com',
  trust_tier: 'reported_unverified',
  label: 'Recorded by your sidecar (reported)',
};

function sidecarFeedRows() {
  return [...feedRows, sidecarCardRow];
}

function cardAmount(card) {
  const match = card.match(/<span class="book-spend-card-amount[^"]*">([^<]*)<\/span>/);
  assert.equal(Boolean(match), true);
  return match[1];
}

function cardChip(card) {
  const match = card.match(/<span class="book-spend-card-line3">\s*<span class="([^"]*)">([^<]*)<\/span>/);
  assert.equal(Boolean(match), true);
  return { className: match[1], label: match[2] };
}

test('phone card sidecar Reported row shows reported cost, Reported chip, and No receipt', async () => {
  let html = '';
  try {
    html = await renderSpendFeed(sidecarFeedRows());
  } catch (err) {
    assert.fail(`BookSpendFeed render threw ${err && err.message}`);
  }
  html = guardedHtml(html, 'feed html');
  const cards = cardsSection(html);
  const sidecar = cardBy(cards, (card) => card.includes('example/model'));
  const normal = cardBy(cards, (card) => card.includes('Paid Chit402 receipt'));
  assert.equal(sidecarCostLabel(sidecarCardRow.cost_reported), '$0.012');
  assert.equal(cardAmount(sidecar), '$0.012');
  assert.equal(cardAmount(sidecar) === '$9.99', false);
  assert.equal(sidecar.includes('Not reported'), false);
  const chip = cardChip(sidecar);
  assert.equal(chip.label, 'Reported');
  assert.equal(chip.label === 'Verified', false);
  assert.equal(chip.className.includes('book-reported-chip'), true);
  assert.equal(sidecar.includes('book-rail-chip'), false);
  assert.equal(normal.includes('book-rail-chip'), true);
  assert.equal(sidecar.includes('>No receipt</p>'), true);
  assert.equal(sidecar.includes('Sample row'), false);
  assert.deepEqual(actionLabels(actionMarkup(sidecar)), ['Details']);
  assert.equal(actionMarkup(sidecar).includes('Verify'), false);
  assert.equal(actionMarkup(sidecar).includes('Copy link'), false);
  assert.equal(sidecar.includes(`/receipt/${SIDECAR_CARD_ID}`), false);
  assert.equal(sidecar.includes('href='), false);
});

test('phone card list stays hidden at desktop widths', async () => {
  const css = read('src/index.css');
  let rendered = '';
  try {
    rendered = await renderSpendFeed(sidecarFeedRows());
  } catch (err) {
    assert.fail(`BookSpendFeed render threw ${err && err.message}`);
  }
  rendered = guardedHtml(rendered, 'feed html');
  const page = `<!doctype html><html><head><meta charset="utf-8"><style>
    ${css}
    html, body { margin: 0; background: #000; }
  </style></head><body>${rendered}</body></html>`;
  async function measure(width) {
    return withChromePage(page, { width, height: 900 }, async (send) => {
      const evaluated = await send('Runtime.evaluate', {
        expression: `(() => {
          const cards = document.querySelector('.book-spend-cards');
          const table = document.querySelector('.book-spend-feed');
          const sidecar = [...document.querySelectorAll('.book-spend-card')].find((card) => (card.textContent || '').includes('example/model'));
          return {
            cardsDisplay: getComputedStyle(cards).display,
            tableDisplay: getComputedStyle(table).display,
            sidecarShown: Boolean(sidecar && sidecar.getClientRects().length),
            inner: window.innerWidth,
          };
        })()`,
        returnByValue: true,
      });
      return evaluated.result.result.value;
    });
  }
  const desktop = await measure(1440);
  assert.equal(desktop.inner, 1440);
  assert.equal(desktop.cardsDisplay, 'none');
  assert.notEqual(desktop.tableDisplay, 'none');
  assert.equal(desktop.sidecarShown, false);
  const phone = await measure(390);
  assert.equal(phone.inner, 390);
  assert.equal(phone.cardsDisplay, 'flex');
  assert.equal(phone.tableDisplay, 'none');
  assert.equal(phone.sidecarShown, true);
});

test('phone pricing completions code keeps the page within the viewport', async () => {
  const css = read('src/index.css');
  const code = 'POST https://api.chit402.com/v1/chat/completions';
  const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>
    ${css}
    html, body { margin: 0; }
  </style></head><body>
    <div class="page docs-page">
      <div class="container" style="max-width:720px">
        <section>
          <p>Without payment or a partner key, <code>${code}</code> returns HTTP 402.</p>
        </section>
      </div>
    </div>
  </body></html>`;
  for (const width of [360, 390, 430]) {
    const measured = await withChromePage(page, { width, height: 844 }, async (send) => {
      const evaluated = await send('Runtime.evaluate', {
        expression: `(() => {
          const el = document.querySelector('.docs-page code');
          return {
            inner: window.innerWidth,
            scroll: document.documentElement.scrollWidth,
            text: el ? el.textContent : '',
            wrap: el ? getComputedStyle(el).overflowWrap : '',
          };
        })()`,
        returnByValue: true,
      });
      return evaluated.result.result.value;
    });
    assert.equal(measured.text, code);
    assert.equal(measured.inner, width);
    assert.equal(measured.scroll, measured.inner);
    assert.equal(measured.wrap, 'anywhere');
  }
  const desktop = await withChromePage(page, { width: 1440, height: 900 }, async (send) => {
    const evaluated = await send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector('.docs-page code');
        return {
          inner: window.innerWidth,
          scroll: document.documentElement.scrollWidth,
          wrap: getComputedStyle(el).overflowWrap,
          word: getComputedStyle(el).wordBreak,
        };
      })()`,
      returnByValue: true,
    });
    return evaluated.result.result.value;
  });
  assert.equal(desktop.inner, 1440);
  assert.equal(desktop.scroll, desktop.inner);
  assert.equal(desktop.wrap, 'normal');
  assert.equal(desktop.word, 'normal');
});
