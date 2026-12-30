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

function refundSpacingFixture(css, width) {
  const cardWidth = width - 82;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    ${css}
    body { margin: 0; background: #000; }
    .book-spend-card { width: ${cardWidth}px; }
  </style></head><body>
    <article class="book-spend-card is-open is-refund" id="refund-card">
      <div class="book-spend-card-panel"><div class="book-spend-card-panel-inner">
        <div class="book-seller-line">
          <span class="book-seller-cap" id="refund-cap">Final total: $0.00 (within your $80.00 cap)</span>
        </div>
        <div class="book-refund-chip"><span id="refund-label">Linked to the original charge</span></div>
        <p class="book-muted book-spend-card-note" id="refund-note">Sample row</p>
        <div class="book-row-actions book-spend-card-actions" id="refund-actions">
          <a class="book-ghost-action" id="charge" href="/receipt/chit-sample-base-weekly-plan">Original charge</a>
          <button type="button" class="book-ghost-action" id="copy">Copy link</button>
          <button type="button" class="book-ghost-action" id="details">Details</button>
        </div>
      </div></div>
    </article>
    <article class="book-spend-card is-open" id="normal-card">
      <div class="book-spend-card-panel"><div class="book-spend-card-panel-inner">
        <div class="book-seller-line">
          <span class="book-seller-cap" id="normal-cap">Final total: $4.20 (within your $18.00 daily cap)</span>
        </div>
        <p class="book-muted book-spend-card-note" id="normal-note">Sample row</p>
        <div class="book-row-actions book-spend-card-actions" id="normal-actions">
          <a class="book-ghost-action" id="normal-verify" href="#verify">Verify</a>
          <button type="button" class="book-ghost-action" id="normal-copy">Copy link</button>
          <button type="button" class="book-ghost-action" id="normal-details">Details</button>
        </div>
      </div></div>
    </article>
  </body></html>`;
}

async function measureRefundSpacing(css, width) {
  return withChromePage(refundSpacingFixture(css, width), { width, height: 844 }, async (send) => {
    const evaluated = await send('Runtime.evaluate', {
      expression: `(() => {
        const textRect = (el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          const r = range.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
        };
        const box = (id) => {
          const r = document.getElementById(id).getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, width: r.width };
        };
        const hit = (id) => {
          const r = document.getElementById(id).getBoundingClientRect();
          const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(el && (el.id === id || el.closest('#' + id)));
        };
        const ids = ['charge', 'copy', 'details'];
        const targets = ids.map((id) => ({ id, ...box(id) }));
        const gaps = [];
        for (let i = 0; i < targets.length; i += 1) {
          for (let j = i + 1; j < targets.length; j += 1) {
            const a = targets[i];
            const b = targets[j];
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
        const refundActions = document.getElementById('refund-actions').getBoundingClientRect();
        const normalActions = document.getElementById('normal-actions').getBoundingClientRect();
        const refundNote = textRect(document.getElementById('refund-note'));
        const normalNote = textRect(document.getElementById('normal-note'));
        const actionRow = document.getElementById('refund-actions');
        const actionText = actionRow.textContent.replace(/\\s+/g, ' ').trim();
        const tops = ids.map((id) => document.getElementById(id).offsetTop);
        const card = document.getElementById('refund-card');
        const clipped = ids.some((id) => {
          const el = document.getElementById(id);
          return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
        });
        return {
          href: document.getElementById('charge').getAttribute('href'),
          label: document.getElementById('charge').textContent.trim(),
          firstAction: document.getElementById('refund-actions').firstElementChild.id,
          detailGap: refundActions.top - refundNote.bottom,
          normalGap: normalActions.top - normalNote.bottom,
          sameLine: tops.every((top) => top === tops[0]),
          actionText,
          nonAction: [...actionRow.childNodes].some((node) => {
            if (node.nodeType === Node.TEXT_NODE) return node.textContent.trim() !== '';
            return !(node.matches && node.matches('a, button'));
          }),
          charge: box('charge'),
          copy: box('copy'),
          details: box('details'),
          minGap: Math.min(...gaps),
          hits: {
            charge: hit('charge'),
            copy: hit('copy'),
            details: hit('details'),
          },
          scrollWidth: card.scrollWidth,
          clientWidth: card.clientWidth,
          pageScroll: document.documentElement.scrollWidth,
          pageClient: document.documentElement.clientWidth,
          clipped,
        };
      })()`,
      returnByValue: true,
    });
    return evaluated.result.result.value;
  });
}

test('refund original-charge action has the charge href and a 44px target', async () => {
  const css = read('src/index.css');
  for (const width of [360, 390, 430]) {
    const measured = await measureRefundSpacing(css, width);
    assert.equal(measured.label, 'Original charge');
    assert.equal(measured.href, '/receipt/chit-sample-base-weekly-plan');
    assert.equal(measured.firstAction, 'charge');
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
  }
});

test('refund detail line sits within 16px of the action row', async () => {
  const css = read('src/index.css');
  for (const width of [360, 390, 430]) {
    const measured = await measureRefundSpacing(css, width);
    assert.equal(measured.detailGap <= 16, true);
    assert.equal(Math.abs(measured.detailGap - measured.normalGap) <= 2, true);
  }
});
