/**
 * Weekly /book view. Offline: dummy session strings, no network.
 */
import { createRequire } from 'node:module';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';

const root = fileUrl('..');
const {
  WEEKLY_EMPTY_COPY,
  WEEKLY_EXPORT_LIMIT_COPY,
  bookErrorCopy,
  fetchWeeklyBook,
  fetchWeeklyExport,
  isWeeklyBookView,
  pinWeeklyWindow,
  weeklyAmountLabel,
  weeklyBookExportRequest,
  weeklyBookReadRequest,
  weeklyBoundsLabel,
  weeklyCallLabel,
  weeklyCoverageCopy,
  weeklyNanoCaption,
  weeklyOwedLine,
  weeklyPayeesTile,
  weeklyReceiptsLabel,
  weeklyScreenModel,
  weeklyPayeeCell,
  weeklyTimeLabel,
  weeklyTopPayees,
  hasWeeklySummary,
  weeklyPaidCallsLabel,
  weeklySpendLabel,
  weeklyHumanSummary,
} = await import('../src/lib/weeklyBook.mjs');
const {
  bookAuditJson,
  buildAccountantPack,
  csvSafeCell,
  humanTrustLabel,
  readZipEntries,
  receiptShareUrl,
  weeklyReportHtml,
  weeklySpendCsv,
} = await import('../src/lib/accountantPack.mjs');

const XSS = '<img src=x onerror=alert(1)>';
const SESSION = 'sess-dummy-weekly';
const EM = '\u2014';

function fileUrl(rel) {
  return new URL(rel, import.meta.url);
}

function read(rel) {
  return readFileSync(fileUrl(rel), 'utf8');
}

function unescapeHtml(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function visibleText(html) {
  return unescapeHtml(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

function elementByTestId(html, testid) {
  const at = html.indexOf(`data-testid="${testid}"`);
  assert.ok(at >= 0, `missing ${testid}`);
  const open = html.lastIndexOf('<', at);
  const tag = html.slice(open + 1).match(/^([a-zA-Z0-9]+)/)[1];
  const re = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'g');
  re.lastIndex = open;
  let depth = 0;
  let match;
  while ((match = re.exec(html))) {
    if (match[0].startsWith('</')) depth -= 1;
    else if (!match[0].endsWith('/>')) depth += 1;
    if (depth === 0) return html.slice(open, match.index + match[0].length);
  }
  throw new Error(`unclosed ${testid}`);
}

function weeklySummary(extra = {}) {
  return {
    from: '2026-12-11T15:37:00.000Z',
    to: '2026-12-18T15:37:00.000Z',
    spend_atomic: '1500000',
    payments: 2,
    vendors_paid: 99,
    receipts: 2,
    receipts_verified: 2,
    verified_percent: 100,
    top_payees: [
      { payee: '0xpayee', spend_atomic: '1500000', payments: 2, nano_payments: 0 },
    ],
    payees_distinct: 1,
    payees_unlabeled: 0,
    payees_new: 1,
    payees_repeat: 0,
    owed_count: 0,
    owed_atomic: '0',
    owed_amount_unavailable_count: 0,
    blocked_count: 0,
    ...extra,
  };
}

function row(extra = {}) {
  return {
    task_id: 'task-1',
    collected_at: '2026-12-17T12:00:00.000Z',
    route: { hub: 'Theta', model: 'qwen' },
    payment: { ref: 'base:1', rail: 'usdc', amount: '1500000' },
    payee: '0xpayee',
    ...extra,
  };
}

const require = createRequire(fileUrl('../package.json'));
const webRoot = fileURLToPath(new URL('..', import.meta.url));
const screenFile = join(webRoot, 'test', '.weekly-book-screen.mjs');
const { build } = require('esbuild');
await build({
  absWorkingDir: webRoot,
  entryPoints: ['src/components/WeeklyBook.tsx'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: screenFile,
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-router-dom'],
  logLevel: 'silent',
});
const { WeeklyBookScreen } = await import(pathToFileURL(screenFile).href);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { MemoryRouter } = require('react-router-dom');

function renderScreen(props) {
  return renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(WeeklyBookScreen, {
        agentId: '7',
        loadState: 'ready',
        error: null,
        exportMessage: null,
        onExport: () => {},
        receiptHref: (taskId) => `/receipt/${encodeURIComponent(taskId)}`,
        ...props,
      }),
    ),
  );
}

test('T15 pinned from and to are shared by the book read and the export', async () => {
  const now = Date.parse('2026-12-18T15:37:08.123Z');
  const pin = pinWeeklyWindow(now);
  assert.equal(pin.to, '2026-12-18T15:37:08.123Z');
  assert.equal(pin.from, '2026-12-11T15:37:08.123Z');
  assert.ok(pin.from.endsWith('Z'));
  assert.ok(pin.to.endsWith('Z'));

  const bookRead = weeklyBookReadRequest('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    from: pin.from,
    to: pin.to,
  });
  const exported = weeklyBookExportRequest('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    format: 'csv',
    from: pin.from,
    to: pin.to,
  });
  const readUrl = new URL(bookRead.url);
  const exportUrl = new URL(exported.url);
  assert.equal(bookRead.method, 'POST');
  assert.equal(bookRead.body.session, SESSION);
  assert.equal(readUrl.searchParams.get('view'), 'weekly');
  assert.equal(bookRead.body.view, 'weekly');
  assert.equal(bookRead.body.limit, 200);
  assert.equal(readUrl.searchParams.get('limit'), '200');
  assert.equal(readUrl.searchParams.get('from'), pin.from);
  assert.equal(readUrl.searchParams.get('to'), pin.to);
  assert.equal(bookRead.body.from, pin.from);
  assert.equal(bookRead.body.to, pin.to);
  assert.equal(exportUrl.pathname, '/v1/agents/7/book/export');
  assert.equal(exportUrl.searchParams.get('from'), bookRead.body.from);
  assert.equal(exportUrl.searchParams.get('to'), bookRead.body.to);
  assert.equal(exportUrl.searchParams.get('limit'), '200');
  assert.equal(exportUrl.searchParams.get('format'), 'csv');
  assert.equal(bookRead.headers['X-XFuel-Session'], SESSION);
  assert.equal(exported.headers['X-XFuel-Session'], SESSION);
  assert.equal(exported.method, 'GET');
  assert.equal(readUrl.search.includes(SESSION), false);
  assert.equal(exportUrl.search.includes(SESSION), false);
  assert.equal(Object.hasOwn(bookRead.body, 'budget'), false);
  assert.equal(Object.hasOwn(bookRead.body, 'cap'), false);
  assert.equal(Object.hasOwn(bookRead.body, 'Y'), false);

  let seen;
  const loaded = await fetchWeeklyBook('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    from: pin.from,
    to: pin.to,
  }, async (url, init) => {
    seen = { url, init };
    return {
      status: 200,
      ok: true,
      async json() {
        return {
          entries: [row()],
          summary: weeklySummary({ from: pin.from, to: pin.to }),
        };
      },
    };
  });
  assert.equal(loaded.ok, true);
  assert.equal(typeof seen, 'object');
  assert.equal(typeof seen.init, 'object');
  assert.equal(seen.init.method, 'POST');
  assert.equal(typeof seen.init.body, 'string');
  let sent;
  let parseThrew = false;
  try {
    sent = JSON.parse(seen.init.body);
  } catch {
    parseThrew = true;
  }
  assert.equal(parseThrew, false);
  assert.equal(sent.session, SESSION);
  assert.equal(sent.from, pin.from);
  assert.equal(sent.to, pin.to);
  assert.equal(new URL(seen.url).searchParams.get('from'), pin.from);
  assert.equal(new URL(seen.url).searchParams.get('to'), pin.to);

  let exportSeen;
  await fetchWeeklyExport('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    format: 'csv',
    from: pin.from,
    to: pin.to,
  }, async (url, init) => {
    exportSeen = { url, init };
    return {
      status: 200,
      ok: true,
      headers: { get: () => '' },
      async blob() {
        return new Blob(['task_id\n']);
      },
    };
  });
  assert.equal(new URL(exportSeen.url).searchParams.get('from'), sent.from);
  assert.equal(new URL(exportSeen.url).searchParams.get('to'), sent.to);
  assert.equal(exportSeen.init.headers['X-XFuel-Session'], SESSION);
  assert.equal(exportSeen.url.includes(SESSION), false);

  const page = read('../src/components/WeeklyBook.tsx');
  assert.equal((page.match(/from: pin\.from/g) || []).length, 2);
  assert.equal((page.match(/to: pin\.to/g) || []).length, 2);

  const html = renderScreen({
    model: weeklyScreenModel({
      entries: [row()],
      summary: weeklySummary({ from: pin.from, to: pin.to }),
    }),
  });
  const bounds = visibleText(elementByTestId(html, 'weekly-bounds'));
  assert.ok(bounds.includes(pin.from), bounds);
  assert.ok(bounds.includes(pin.to), bounds);
  assert.equal(loaded.data.summary.from, pin.from);
  assert.equal(loaded.data.summary.to, pin.to);
});

test('T11 incomplete coverage never says complete and shows count unavailable', () => {
  const book = {
    entries: [row()],
    summary: weeklySummary(),
    coverage: { complete: false, universe_count: null, truncated: false },
  };
  assert.equal(weeklyCoverageCopy(book.coverage, 1), 'count unavailable');
  assert.equal(/complete/i.test(weeklyCoverageCopy(book.coverage, 1)), false);
  const html = renderScreen({ model: weeklyScreenModel(book) });
  const coverage = visibleText(elementByTestId(html, 'weekly-coverage'));
  assert.match(coverage, /count unavailable/);
  assert.equal(/complete/i.test(coverage), false);
  assert.equal(/paid calls/i.test(coverage), false);
});

test('T14 a Nano summary count shows the Nano caption and rows are not counted in the browser', () => {
  const present = {
    entries: [row({
      task_id: 'nano-1',
      payee: 'nano_3Topen1',
      payment: { ref: 'nano:1', rail: 'nano', amount: '5000' },
    })],
    summary: weeklySummary({
      spend_atomic: '0',
      payments: 1,
      top_payees: [
        { payee: 'nano_3Topen1', spend_atomic: '0', payments: 1, nano_payments: 1 },
      ],
    }),
    totals: { by_rail: { nano: { count: 1, amount: '5000' } } },
  };
  const caption = weeklyNanoCaption(present);
  assert.equal(caption, 'Includes 1 Nano payment, not in USDC spend.');
  const html = renderScreen({ model: weeklyScreenModel(present) });
  assert.match(visibleText(elementByTestId(html, 'weekly-nano')), /Includes 1 Nano payment, not in USDC spend\./);

  const ignored = {
    entries: [row({
      task_id: 'nano-hidden',
      payment: { ref: 'nano:2', rail: 'nano', amount: '9' },
    })],
    summary: weeklySummary({
      top_payees: [
        { payee: '0xpayee', spend_atomic: '1500000', payments: 2, nano_payments: 0 },
      ],
    }),
  };
  assert.equal(weeklyNanoCaption(ignored), null);
});

test('T16 a payee label is literal text, capped at 24 characters, with the full value in title', () => {
  assert.equal(XSS.length > 24, true);
  const book = {
    entries: [row({ payee: XSS, task_id: 'xss-1' })],
    summary: weeklySummary({
      top_payees: [
        { payee: XSS, spend_atomic: '1500000', payments: 1, nano_payments: 0 },
      ],
    }),
  };
  const cell = weeklyPayeeCell(book.entries[0], true);
  assert.equal(cell.display, XSS.slice(0, 24));
  assert.equal(cell.display.length, 24);
  assert.equal(cell.title, XSS);
  const html = renderScreen({ model: weeklyScreenModel(book) });
  assert.equal(/<img\b/i.test(html), false);
  assert.equal(html.includes('dangerouslySetInnerHTML'), false);
  const spans = [...html.matchAll(/<span class="weekly-payee" title="([^"]*)">([^<]*)<\/span>/g)];
  assert.ok(spans.length >= 1);
  for (const span of spans) {
    assert.equal(unescapeHtml(span[1]), XSS);
    assert.equal(unescapeHtml(span[2]), XSS.slice(0, 24));
    assert.equal(unescapeHtml(span[2]).includes('alert(1)'), false);
  }
  const page = read('../src/components/WeeklyBook.tsx');
  assert.equal(page.includes('dangerouslySetInnerHTML'), false);
});

test('T18 truncation names the newest 200 rows and never says all', () => {
  const book = {
    entries: [row()],
    summary: weeklySummary({ payees_distinct: 1 }),
    coverage: { complete: false, universe_count: 250, truncated: true },
  };
  const copy = weeklyCoverageCopy(book.coverage, book.entries.length);
  assert.equal(copy, `Showing 200 of 250 rows. ${WEEKLY_EXPORT_LIMIT_COPY}`);
  assert.equal(/\ball\b/i.test(copy), false);
  assert.equal(/complete/i.test(copy), false);
  const html = renderScreen({ model: weeklyScreenModel(book) });
  const coverage = visibleText(elementByTestId(html, 'weekly-coverage'));
  assert.match(coverage, /Showing 200 of 250 rows/);
  assert.match(coverage, /CSV, JSON and HTML export hold up to the newest 200 rows of this window/);
  assert.equal(/\ball\b/i.test(coverage), false);
  assert.equal(/complete/i.test(coverage), false);
});

test('T20 a response without weekly fields keeps HUB and does not invent payee totals', () => {
  const book = {
    summary: {
      from: '2026-12-11T15:37:00.000Z',
      to: '2026-12-18T15:37:00.000Z',
      spend_atomic: '1000',
      payments: 2,
      vendors_paid: 9,
      receipts: 2,
      receipts_verified: 1,
      verified_percent: 50,
    },
    entries: [
      row({ task_id: 'a', payee: 'should-not-use', route: { hub: 'Theta', model: 'qwen' } }),
      row({ task_id: 'b', route: { hub: 'Akash', model: 'llama' }, payee: undefined }),
    ],
  };
  delete book.entries[1].payee;
  const model = weeklyScreenModel(book);
  assert.equal(model.weekly, false);
  assert.equal(model.column, 'HUB');
  assert.equal(model.rows[0].payee.display, 'Theta');
  assert.equal(model.rows[1].payee.display, 'Akash');
  assert.equal(model.payees.value, 'unavailable');
  assert.equal(model.payees.detail, 'unavailable');
  assert.equal(model.topPayees.unavailable, true);
  assert.notEqual(model.payees.value, '2');
  assert.notEqual(model.payees.value, '9');
  const html = renderScreen({ model });
  const text = visibleText(html);
  assert.match(elementByTestId(html, 'weekly-ready'), /<th>HUB<\/th>/);
  assert.equal(text.includes('Vendors paid'), false);
  assert.equal(text.includes('vendors_paid'), false);
  assert.equal(text.includes('should-not-use'), false);
  assert.match(visibleText(elementByTestId(html, 'weekly-payees')), /unavailable/);
  assert.match(visibleText(elementByTestId(html, 'weekly-top')), /unavailable/);
});

test('T21 owed amounts that cannot be read are partial or unavailable, never $0', () => {
  const partialSummary = weeklySummary({
    owed_count: 6,
    owed_atomic: '16500',
    owed_amount_unavailable_count: 2,
    blocked_count: 1,
  });
  const partial = weeklyOwedLine(partialSummary);
  assert.match(partial, /Owed back: 6 rows, \$0\.0165 \(partial, 2 owed amounts unavailable\)\. Blocked by cap: 1\./);

  const noneSummary = weeklySummary({
    owed_count: 3,
    owed_atomic: '0',
    owed_amount_unavailable_count: 3,
    blocked_count: 1,
  });
  const none = weeklyOwedLine(noneSummary);
  assert.match(none, /Owed back: 3 rows, amount unavailable\. Blocked by cap: 1\./);
  assert.equal(none.includes('$'), false);
  assert.equal(none.includes('$0'), false);

  const partialHtml = renderScreen({
    model: weeklyScreenModel({ entries: [row()], summary: partialSummary }),
  });
  assert.match(visibleText(elementByTestId(partialHtml, 'weekly-owed')), /partial, 2 owed amounts unavailable/);
  const noneHtml = renderScreen({
    model: weeklyScreenModel({ entries: [row()], summary: noneSummary }),
  });
  const owed = visibleText(elementByTestId(noneHtml, 'weekly-owed'));
  assert.match(owed, /amount unavailable/);
  assert.equal(owed.includes('$'), false);
});

test('T25 a null payee on a weekly row is unlabeled under PAYEE', () => {
  const book = {
    entries: [row({ payee: null, route: { hub: 'HiddenHub', model: 'mistral' } })],
    summary: weeklySummary(),
  };
  const cell = weeklyPayeeCell(book.entries[0], true);
  assert.equal(cell.display, 'unlabeled');
  const model = weeklyScreenModel(book);
  assert.equal(model.column, 'PAYEE');
  assert.equal(model.rows[0].payee.display, 'unlabeled');
  const html = renderScreen({ model });
  assert.match(html, /<th>PAYEE<\/th>/);
  assert.equal(html.includes('HiddenHub'), false);
  const spans = [...html.matchAll(/<span class="weekly-payee" title="([^"]*)">([^<]*)<\/span>/g)];
  assert.ok(spans.some((span) => unescapeHtml(span[2]) === 'unlabeled'));
});

test('a non-200 error is not an empty week, and HTTP 200 with no rows is', async () => {
  const denied = await fetchWeeklyBook('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    from: '2026-12-11T00:00:00.000Z',
    to: '2026-12-18T00:00:00.000Z',
  }, async () => ({ status: 403, ok: false, async json() { return {}; } }));
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'forbidden');

  const unauth = await fetchWeeklyBook('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    from: '2026-12-11T00:00:00.000Z',
    to: '2026-12-18T00:00:00.000Z',
  }, async () => ({ status: 401, ok: false, async json() { return {}; } }));
  assert.equal(unauth.error, 'unauth');

  const bad = await fetchWeeklyBook('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    from: '2026-12-11T00:00:00.000Z',
    to: '2026-12-18T00:00:00.000Z',
  }, async () => ({ status: 400, ok: false, async json() { return { error: 'bad_window' }; } }));
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'network');

  const emptyBook = {
    entries: [],
    summary: weeklySummary({
      spend_atomic: '0',
      payments: 0,
      receipts: 0,
      receipts_verified: 0,
      top_payees: [],
      payees_distinct: 0,
      payees_new: 0,
      payees_repeat: 0,
    }),
    coverage: { complete: true, universe_count: 0, truncated: false },
  };
  const emptyHtml = renderScreen({ model: weeklyScreenModel(emptyBook) });
  const emptyText = visibleText(emptyHtml);
  assert.match(emptyText, new RegExp(WEEKLY_EMPTY_COPY.replace(/[.]/g, '\\.')));
  assert.match(emptyHtml, /href="\/docs\/chit-in-15-lines"/);
  assert.match(emptyText, /Quickstart/);
  assert.equal(emptyText.includes('Possession required'), false);
  assert.equal(emptyText.includes('Wrong possession or unknown agent'), false);

  const errorHtml = renderScreen({
    loadState: 'error',
    error: 'forbidden',
    model: weeklyScreenModel(emptyBook),
  });
  const errorText = visibleText(errorHtml);
  assert.match(errorText, /Wrong possession or unknown agent/);
  assert.equal(errorText.includes(WEEKLY_EMPTY_COPY), false);
  assert.equal(errorText.includes('Quickstart'), false);

  const unauthHtml = renderScreen({ loadState: 'error', error: 'unauth', model: null });
  assert.match(visibleText(unauthHtml), /Possession required/);
  assert.equal(visibleText(unauthHtml).includes(WEEKLY_EMPTY_COPY), false);
  assert.equal(bookErrorCopy('forbidden').body, 'The session does not match this agent_id, or the agent does not exist. There is no public index. Check both values from your register response.');
  assert.match(read('../src/pages/Book.tsx'), /There is no public index\. Check both values from your register response\./);
});

test('the default /book page is the weekly summary', () => {
  assert.equal(isWeeklyBookView('weekly'), true);
  assert.equal(isWeeklyBookView('Weekly'), true);
  assert.equal(isWeeklyBookView(null), true);
  assert.equal(isWeeklyBookView(''), true);
  assert.equal(isWeeklyBookView('rows'), false);
  const book = read('../src/pages/Book.tsx');
  const principal = book.slice(book.indexOf('function PrincipalBook'));
  assert.match(book, /isWeeklyBookView\(searchParams\.get\('view'\)\)/);
  assert.match(principal, /fetchAgentBook/);
  assert.match(principal, /BookKpiStrip/);
  assert.match(principal, /Who paid which call/);
  assert.match(principal, /handleExport\('csv', true\)/);
  assert.match(principal, /All spend/);
  assert.doesNotMatch(principal, /fetchWeeklyBook/);
  assert.doesNotMatch(principal, /WEEKLY BOOK/);
  assert.doesNotMatch(book, /GET\|POST \/v1\/agents\/:agent_id\/book/);
  assert.doesNotMatch(book, /possession-gated/);
  assert.doesNotMatch(book, /Last-N/);
  const strip = read('../src/components/BookKpiStrip.tsx');
  assert.match(strip, /Vendors paid/);
  assert.match(strip, /Checked/);
  assert.doesNotMatch(strip, /33\.3%/);
  const weekly = read('../src/components/WeeklyBook.tsx');
  assert.match(weekly, /Download Accountant Pack/);
  assert.match(weekly, /Example week|EXAMPLE_WEEK_LABEL/);
  assert.match(weekly, /Copy link/);
  const exampleHtml = renderScreen({
    loadState: 'idle',
    model: null,
    specimenModel: weeklyScreenModel({
      entries: [
        row({ task_id: 'chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15', evidence: 'collected' }),
        row({ task_id: 'chit-specimen-02-policy-block', evidence: 'policy_blocked' }),
      ],
      summary: weeklySummary(),
    }),
  });
  assert.match(exampleHtml, /chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15/);
  assert.equal(exampleHtml.includes('chit-specimen-02-policy-block'), false);
  assert.match(exampleHtml, /specimen row/);
});

test('/book and /book/ send Referrer-Policy no-referrer in both vercel configs', () => {
  const web = JSON.parse(read('../vercel.json'));
  const rootConfig = JSON.parse(read('../../../vercel.json'));
  for (const [label, vercel] of [['apps/web', web], ['root', rootConfig]]) {
    for (const source of ['/book', '/book/']) {
      const block = vercel.headers.find((item) => item.source === source);
      assert.ok(block, `${label} ${source}`);
      assert.equal(
        block.headers.some((item) => item.key === 'Referrer-Policy' && item.value === 'no-referrer'),
        true,
        `${label} ${source}`,
      );
    }
    assert.equal(vercel.headers.some((item) => item.source === '/audit'), true, label);
    assert.equal(
      vercel.rewrites.some((item) => item.source === '/book' && item.destination === '/book/index.html'),
      true,
      label,
    );
    assert.equal(vercel.rewrites.filter((item) => item.destination === '/index.html').length, 1, label);
  }
  assert.equal(rootConfig.headers.some((item) => item.source === '/api/solana-audit/(.*)'), true);
  assert.equal(web.headers.some((item) => item.source === '/llms.txt'), true);
});

test('weekly copy has no em dash', () => {
  const forbidden = bookErrorCopy('forbidden').body;
  assert.equal(forbidden.includes(EM), false);
  const files = [
    '../src/lib/weeklyBook.mjs',
    '../src/lib/weeklyBook.d.mts',
    '../src/components/WeeklyBook.tsx',
  ];
  for (const rel of files) {
    assert.equal(read(rel).includes(EM), false, rel);
  }
  const addedCss = read('../src/index.css').slice(read('../src/index.css').indexOf('Weekly book:'));
  assert.equal(addedCss.slice(0, addedCss.indexOf('.receipt-check')).includes(EM), false);
});

test('more payees uses the gateway distinct count, and a blank payee is unlabeled', () => {
  const five = ['a', 'b', 'c', 'd', 'e'].map((payee, index) => ({
    payee,
    spend_atomic: String(index + 1),
    payments: 1,
    nano_payments: 0,
  }));
  const many = weeklyScreenModel({
    entries: [],
    summary: weeklySummary({
      top_payees: five,
      payees_distinct: 7,
      payees_new: 4,
      payees_repeat: 2,
      payees_unlabeled: 1,
    }),
  });
  assert.equal(many.topPayees.rows.length, 5);
  assert.equal(many.topPayees.more, 'and 2 more payees');
  assert.match(many.payees.detail, /\(4 new, 2 repeat\)/);
  assert.match(many.payees.detail, /includes unlabeled/);
  assert.equal(many.payees.caption, 'new = no earlier row for this payee in this book');

  const oneMore = weeklyScreenModel({
    entries: [],
    summary: weeklySummary({ top_payees: five, payees_distinct: 6 }),
  });
  assert.equal(oneMore.topPayees.more, 'and 1 more payee');

  const blank = weeklyPayeeCell(row({ payee: '   ' }), true);
  assert.equal(blank.display, 'unlabeled');
  const missing = weeklyPayeeCell(row({ route: { hub: 'OpenRouter', model: 'm' } }), true);
  const entry = row({ route: { hub: 'OpenRouter', model: 'm' } });
  delete entry.payee;
  assert.equal(weeklyPayeeCell(entry, true).display, 'OpenRouter');
  assert.equal(missing.display, '0xpayee');

  const broken = weeklyScreenModel({
    entries: [row()],
    summary: weeklySummary({
      spend_atomic: 'not-atomic',
      payments: '2',
      receipts: '1',
      receipts_verified: '1',
    }),
  });
  assert.equal(broken.spend, 'unavailable');
  assert.notEqual(broken.spend, '$0.00');
  assert.equal(broken.paidCalls, 'unavailable');
  assert.equal(broken.receipts, 'unavailable');
});

test('pinWeeklyWindow accepts an ISO string and does not coerce it with Number', () => {
  const iso = '2026-12-18T15:37:08.123Z';
  let pin;
  let threw = false;
  try {
    pin = pinWeeklyWindow(iso);
  } catch {
    threw = true;
  }
  assert.equal(threw, false);
  assert.equal(typeof pin, 'object');
  assert.equal(pin.to, iso);
  assert.equal(pin.from, '2026-12-11T15:37:08.123Z');
  assert.equal(pin.from.endsWith('Z'), true);
  assert.equal(pin.to.endsWith('Z'), true);
  assert.equal(Number.isNaN(Number(iso)), true);
});

test('weekly export defaults to csv and uses the export pathname', () => {
  const req = weeklyBookExportRequest('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    from: '2026-12-11T15:37:08.123Z',
    to: '2026-12-18T15:37:08.123Z',
  });
  const url = new URL(req.url);
  assert.equal(req.method, 'GET');
  assert.equal(url.pathname, '/v1/agents/7/book/export');
  assert.equal(url.searchParams.get('format'), 'csv');
  assert.equal(url.searchParams.get('limit'), '200');
  assert.equal(url.search.includes(SESSION), false);
  assert.equal(req.headers['X-XFuel-Session'], SESSION);
});

test('counts stay 0 when the integer is 0 and reject negatives and fractions', () => {
  assert.equal(weeklyPaidCallsLabel({ payments: 0 }), '0');
  assert.notEqual(weeklyPaidCallsLabel({ payments: 0 }), 'unavailable');
  assert.equal(weeklyPaidCallsLabel({ payments: -1 }), 'unavailable');
  assert.equal(weeklyPaidCallsLabel({ payments: 1.5 }), 'unavailable');
  assert.equal(weeklySpendLabel({ spend_atomic: '' }), 'unavailable');
  assert.equal(weeklySpendLabel({ spend_atomic: '-5' }), 'unavailable');
  assert.notEqual(weeklySpendLabel({ spend_atomic: '' }), '$0.00');
  assert.notEqual(weeklySpendLabel({ spend_atomic: '-5' }), '$0.00');
});

test('weekly summary detection rejects arrays and accepts a partial object', () => {
  const tagged = Object.assign([], { owed_count: 1 });
  assert.equal(hasWeeklySummary(tagged), false);
  assert.equal(hasWeeklySummary({ owed_count: 1 }), true);
  assert.equal(hasWeeklySummary(null), false);
  let model;
  let threw = false;
  try {
    model = weeklyScreenModel({});
  } catch {
    threw = true;
  }
  assert.equal(threw, false);
  assert.equal(typeof model, 'object');
  assert.equal(model.empty, false);
  assert.equal(model.weekly, false);
});

test('call, amount, and time labels use the gateway fields without inventing text', () => {
  assert.equal(weeklyCallLabel({ route: { model: 'qwen' }, task_id: 'task-1' }), 'qwen');
  assert.notEqual(weeklyCallLabel({ route: { model: 'qwen' }, task_id: 'task-1' }), 'unlabeled');
  assert.equal(weeklyCallLabel({ route: { model: '  ' }, task_id: 'task-9' }), 'task-9');
  assert.equal(weeklyAmountLabel({ payment: { rail: 'usdc', amount: 'abc' } }), 'unavailable');
  assert.equal(weeklyAmountLabel({ payment: { rail: 'nano', amount: '7' } }), '7 nano');
  assert.notEqual(weeklyAmountLabel({ payment: { rail: 'nano', amount: '7' } }), '$0.000007');
  assert.equal(weeklyTimeLabel('nope'), 'nope');
  assert.notEqual(weeklyTimeLabel('nope'), 'unavailable');
  assert.equal(weeklyTimeLabel('2026-12-17T12:00:00.000Z'), '2026-12-17 12:00 UTC');
});

test('payee and receipt tiles ignore vendors_paid and keep receipt order', () => {
  const distinct = weeklyPayeesTile({
    owed_count: 1,
    payees_distinct: 'x',
    vendors_paid: 9,
    payees_new: 1,
    payees_repeat: 1,
  });
  assert.equal(distinct.value, 'unavailable');
  assert.notEqual(distinct.value, '0');
  assert.notEqual(distinct.value, '9');
  const oneSide = weeklyPayeesTile({
    owed_count: 1,
    payees_distinct: 2,
    payees_new: 1,
    payees_repeat: null,
  });
  assert.equal(oneSide.detail, '');
  assert.equal(oneSide.detail.includes('null'), false);
  const labeled = weeklyPayeesTile({
    owed_count: 1,
    payees_distinct: 2,
    payees_new: 1,
    payees_repeat: 1,
    payees_unlabeled: 0,
  });
  assert.equal(labeled.detail.includes('includes unlabeled'), false);
  assert.equal(labeled.detail, '(1 new, 1 repeat)');
  assert.equal(weeklyReceiptsLabel({ receipts_verified: 3, receipts: '5' }), 'unavailable');
  assert.equal(weeklyReceiptsLabel({ receipts_verified: '3', receipts: 5 }), 'unavailable');
  assert.equal(weeklyReceiptsLabel({ receipts_verified: 3, receipts: 5 }), '3 of 5 receipts');
  assert.notEqual(weeklyReceiptsLabel({ receipts_verified: 3, receipts: 5 }), '5 of 3 receipts');
});

test('owed line uses amount unavailable for a missing count and singular row copy', () => {
  const zeroBad = weeklySummary({
    owed_count: 0,
    owed_atomic: 'bad',
    blocked_count: 0,
  });
  assert.equal(weeklyOwedLine(zeroBad), 'Owed back: 0 rows, amount unavailable. Blocked by cap: 0.');
  assert.equal(weeklyOwedLine(zeroBad).includes('null'), false);

  const missingCount = weeklySummary({
    owed_count: 2,
    owed_atomic: '0',
    blocked_count: 0,
  });
  delete missingCount.owed_amount_unavailable_count;
  const missingLine = weeklyOwedLine(missingCount);
  assert.equal(missingLine, 'Owed back: 2 rows, amount unavailable. Blocked by cap: 0.');
  assert.equal(missingLine.includes('$'), false);
  assert.equal(missingLine.includes('$0.00'), false);

  const malformed = weeklySummary({
    owed_count: 2,
    owed_atomic: '16500',
    owed_amount_unavailable_count: null,
    blocked_count: 0,
  });
  assert.equal(weeklyOwedLine(malformed).includes('amount unavailable'), true);
  assert.equal(weeklyOwedLine(malformed).includes('$'), false);

  const noneMissing = weeklySummary({
    owed_count: 2,
    owed_atomic: '16500',
    owed_amount_unavailable_count: 0,
    blocked_count: 4,
  });
  const noneMissingLine = weeklyOwedLine(noneMissing);
  assert.equal(noneMissingLine.includes('(partial'), false);
  assert.equal(noneMissingLine, 'Owed back: 2 rows, $0.0165. Blocked by cap: 4.');

  const blocked = weeklySummary({
    owed_count: 2,
    owed_atomic: '16500',
    owed_amount_unavailable_count: 0,
    blocked_count: null,
  });
  assert.equal(weeklyOwedLine(blocked).includes('Blocked by cap: unavailable.'), true);

  const one = weeklySummary({
    owed_count: 1,
    owed_atomic: '16500',
    owed_amount_unavailable_count: 0,
    blocked_count: 0,
  });
  assert.equal(weeklyOwedLine(one), 'Owed back: 1 row, $0.0165. Blocked by cap: 0.');
  assert.equal(weeklyOwedLine(noneMissing).includes('2 rows'), true);
  assert.equal(weeklyOwedLine(one).includes('1 rows'), false);
});

test('top payees renders five rows, hides a zero extra, and does not invent spend', () => {
  assert.equal(weeklyTopPayees({ owed_count: 1, top_payees: 'x' }).unavailable, true);
  const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((payee, index) => ({
    payee,
    spend_atomic: String(index + 1),
    payments: 1,
  }));
  const sliced = weeklyTopPayees({ owed_count: 1, top_payees: six, payees_distinct: 6 });
  assert.equal(sliced.unavailable, false);
  assert.equal(sliced.rows.length, 5);
  assert.equal(sliced.rows.some((row) => row.display === 'f'), false);
  const exact = weeklyTopPayees({
    owed_count: 1,
    top_payees: six.slice(0, 5),
    payees_distinct: 5,
  });
  assert.equal(exact.more, null);
  assert.equal(exact.rows.length, 5);
  const unreadable = weeklyTopPayees({
    owed_count: 1,
    payees_distinct: 1,
    top_payees: [{ payee: 'a', spend_atomic: 'nope', payments: 1 }],
  });
  assert.equal(unreadable.rows[0].spend, 'unavailable');
  assert.notEqual(unreadable.rows[0].spend, '$0.00');
});

test('nano caption takes the larger valid count and stays quiet without a weekly summary', () => {
  const bookFor = (nanoPayments, railCount) => ({
    summary: weeklySummary({
      top_payees: nanoPayments.map((nano, index) => ({
        payee: `p${index}`,
        spend_atomic: '0',
        payments: 1,
        nano_payments: nano,
      })),
    }),
    totals: railCount == null ? undefined : { by_rail: { nano: { count: railCount } } },
  });
  assert.equal(weeklyNanoCaption(bookFor([-2, 3], null)), 'Includes 3 Nano payments, not in USDC spend.');
  assert.equal(weeklyNanoCaption(bookFor([1.5], null)), null);
  assert.equal(weeklyNanoCaption(bookFor([0], 7)), 'Includes 7 Nano payments, not in USDC spend.');
  assert.equal(weeklyNanoCaption(bookFor([1, 2], 7)), 'Includes 7 Nano payments, not in USDC spend.');
  assert.equal(weeklyNanoCaption(bookFor([4, 1], 2)), 'Includes 5 Nano payments, not in USDC spend.');
  assert.equal(weeklyNanoCaption(bookFor([1], null)), 'Includes 1 Nano payment, not in USDC spend.');
  assert.equal(weeklyNanoCaption(bookFor([3], null)), 'Includes 3 Nano payments, not in USDC spend.');
  const bare = {
    summary: { spend_atomic: '1', payments: 1 },
    totals: { by_rail: { nano: { count: 2 } } },
  };
  assert.equal(hasWeeklySummary(bare.summary), false);
  assert.equal(weeklyNanoCaption(bare), null);
});

test('coverage copy never treats a string complete flag as complete', () => {
  const stringComplete = weeklyCoverageCopy({ complete: 'true', universe_count: 4, truncated: false }, 4);
  assert.equal(stringComplete.includes('Coverage: complete'), false);
  assert.equal(stringComplete, 'Showing 4 of 4 rows');
  const missingComplete = weeklyCoverageCopy({ universe_count: 4, truncated: false }, 4);
  assert.equal(missingComplete.includes('Coverage: complete'), false);
  const atLimit = weeklyCoverageCopy({ universe_count: 200, truncated: false, complete: false }, 12);
  assert.equal(atLimit, 'Showing 12 of 200 rows');
  assert.equal(atLimit.includes(WEEKLY_EXPORT_LIMIT_COPY), false);
  const over = weeklyCoverageCopy({ universe_count: 250, truncated: false, complete: false }, 12);
  assert.equal(over, `Showing 200 of 250 rows. ${WEEKLY_EXPORT_LIMIT_COPY}`);
  assert.equal(/\ball\b/i.test(over), false);
  const unknown = weeklyCoverageCopy({ universe_count: null, truncated: true, complete: false }, 3);
  assert.equal(unknown, `count unavailable. ${WEEKLY_EXPORT_LIMIT_COPY}`);
  assert.equal(unknown.includes('Coverage: complete'), false);
  const shownMissing = weeklyCoverageCopy({ universe_count: 0, truncated: false, complete: false }, undefined);
  assert.equal(shownMissing, 'Showing 0 of 0 rows');
  const done = weeklyCoverageCopy({ universe_count: 4, truncated: false, complete: true }, 4);
  assert.equal(done, 'Showing 4 of 4 rows. Coverage: complete');
  assert.equal(done.includes('rows'), true);
  assert.equal(/paid calls/i.test(done), false);
});

test('bounds and an empty entries field stay unavailable or not empty', () => {
  assert.equal(weeklyBoundsLabel({ from: 5, to: '2026-12-18T00:00:00.000Z' }).from, 'unavailable');
  assert.equal(weeklyBoundsLabel({ to: '2026-12-18T00:00:00.000Z' }).from, 'unavailable');
  assert.equal(weeklyBoundsLabel({ from: 5, to: '2026-12-18T00:00:00.000Z' }).to, '2026-12-18T00:00:00.000Z');
  const missingEntries = weeklyScreenModel({ summary: weeklySummary() });
  assert.equal(missingEntries.empty, false);
  assert.equal(missingEntries.rows.length, 0);
});

test('book and export fetches map parse, network, and forbidden without throwing', async () => {
  const params = {
    agentId: 7,
    session: SESSION,
    from: '2026-12-11T00:00:00.000Z',
    to: '2026-12-18T00:00:00.000Z',
  };
  const parsed = await fetchWeeklyBook('https://api.example.test/v1', params, async () => ({
    status: 200,
    ok: true,
    async json() {
      return null;
    },
  }));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'parse');

  let network;
  let networkThrew = false;
  try {
    network = await fetchWeeklyBook('https://api.example.test/v1', params, async () => {
      throw new Error('offline');
    });
  } catch {
    networkThrew = true;
  }
  assert.equal(networkThrew, false);
  assert.equal(network.ok, false);
  assert.equal(network.error, 'network');

  let exportNetwork;
  let exportThrew = false;
  try {
    exportNetwork = await fetchWeeklyExport('https://api.example.test/v1', params, async () => {
      throw new Error('offline');
    });
  } catch {
    exportThrew = true;
  }
  assert.equal(exportThrew, false);
  assert.equal(exportNetwork.ok, false);
  assert.equal(exportNetwork.error, 'network');

  const denied = await fetchWeeklyExport('https://api.example.test/v1', params, async () => ({
    status: 403,
    ok: false,
    headers: { get() { return ''; } },
    async blob() {
      return new Blob(['nope']);
    },
  }));
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'forbidden');
});

test('plain-English weekly summary keeps trust tiers and currencies apart', () => {
  const mixed = {
    entries: [
      row({ evidence: 'collected', payment: { rail: 'usdc', amount: '1500000', ref: 'base:1' } }),
      row({
        task_id: 'inflow-1',
        evidence: 'inflow_claimed',
        payment: { rail: 'usdc', amount: '1250000', ref: 'patron grant' },
      }),
      row({
        task_id: 'nano-1',
        evidence: 'collected',
        payment: { rail: 'nano', amount: '5000', ref: 'nano:1' },
      }),
    ],
    summary: weeklySummary({
      spend_atomic: '1500000',
      payments: 2,
      payees_distinct: 1,
      receipts: 3,
      receipts_verified: 2,
    }),
  };
  const line = weeklyHumanSummary(mixed);
  assert.match(line, /^This week: \$1\.5 across 2 calls to 1 vendor\. 2 checked, 1 self-reported\./);
  assert.match(line, /Nano payments are listed separately/);
  assert.equal(line.includes('$2.75'), false);
  assert.equal(humanTrustLabel('collected'), 'Checked');
  assert.equal(humanTrustLabel('inflow_claimed'), 'Self-reported');
  assert.equal(humanTrustLabel('UNVERIFIED'), 'Could not check');
  assert.equal(humanTrustLabel('ARRIVAL_UNVERIFIED'), 'Could not check');
  assert.equal(humanTrustLabel('RECORDED_BY_SETTLE'), 'Recorded');

  const truncated = weeklyHumanSummary({
    entries: [row({ evidence: 'collected' })],
    summary: weeklySummary({ payments: 250, payees_distinct: 4, receipts_verified: 240, spend_atomic: '1500000' }),
    coverage: { truncated: true, universe_count: 250 },
  });
  assert.match(truncated, /250 calls/);
  assert.match(truncated, /240 checked/);
  assert.match(truncated, /partial page/);
  assert.equal(truncated.includes('1 checked'), false);

  const unfinished = weeklyHumanSummary({
    entries: [row({ evidence: 'collected' })],
    summary: weeklySummary({ payments: 12, payees_distinct: 3, receipts_verified: 9, spend_atomic: '1500000' }),
    coverage: { complete: false, universe_count: null, truncated: false },
  });
  assert.match(unfinished, /12 calls/);
  assert.match(unfinished, /9 checked/);
  assert.match(unfinished, /partial page/);
  assert.equal(unfinished.includes('1 checked'), false);

  const noneSelf = weeklyHumanSummary({
    entries: [row({ evidence: 'collected' })],
    summary: weeklySummary({ payments: 1, payees_distinct: 1, receipts_verified: 1 }),
  });
  assert.match(noneSelf, /1 checked\./);
  assert.equal(noneSelf.includes('self-reported'), false);

  const html = renderScreen({ model: weeklyScreenModel(mixed) });
  assert.match(visibleText(html), /This week: \$1\.5 across 2 calls to 1 vendor/);
  assert.match(html, /Copy link/);
  assert.equal(receiptShareUrl('chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'), 'https://www.chit402.com/r/chit-aaaaaaaa');
});

test('Accountant Pack ZIP has the four files, CSV formula safety, and no session leak', () => {
  const session = 'sess-secret-should-never-leak';
  const book = {
    agent_id: 7,
    session,
    entries: [
      row({
        evidence: 'collected',
        payee: '=1+1',
        route: { hub: 'Theta', model: 'qwen' },
        task_id: 'chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      }),
    ],
    summary: weeklySummary(),
  };
  assert.equal(csvSafeCell('=1+1'), '"\'=1+1"');
  const zip = buildAccountantPack(book, {
    apiHost: 'https://api.chit402.com',
    summaryLine: weeklyHumanSummary(book),
    forbiddenSecrets: [session],
  });
  assert.equal(zip[0], 0x50);
  assert.equal(zip[1], 0x4b);
  const entries = readZipEntries(zip);
  assert.deepEqual(entries.map((entry) => entry.name), [
    'weekly-spend.csv',
    'book-audit.json',
    'weekly-report.html',
    'README.txt',
  ]);
  const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry.text]));
  assert.match(byName['weekly-spend.csv'], /"'=1\+1"/);
  assert.equal(byName['weekly-spend.csv'].includes(',=1+1,'), false);
  assert.match(byName['README.txt'], /npx chit402-verify@latest <receipt-url>/);
  assert.match(byName['README.txt'], /--offline/);
  assert.match(byName['book-audit.json'], /"trust": "Checked"/);
  assert.match(byName['weekly-report.html'], /Checked/);
  const nanoHtml = weeklyReportHtml({
    entries: [row({ payment: { rail: 'nano', amount: '5000', ref: 'nano:1' } })],
  });
  assert.match(nanoHtml, /5000 nano/);
  assert.equal(nanoHtml.includes('$0.005'), false);
  const truncatedPack = buildAccountantPack({
    ...book,
    coverage: { truncated: true, universe_count: 250 },
  }, { apiHost: 'https://api.chit402.com', summaryLine: weeklyHumanSummary(book) });
  const truncatedFiles = Object.fromEntries(readZipEntries(truncatedPack).map((entry) => [entry.name, entry.text]));
  assert.match(truncatedFiles['README.txt'], /not the full week/);
  assert.match(truncatedFiles['weekly-report.html'], /not the full week/);
  const unfinishedPack = buildAccountantPack({
    ...book,
    coverage: { complete: false, universe_count: null, truncated: false },
  }, { apiHost: 'https://api.chit402.com', summaryLine: weeklyHumanSummary(book) });
  const unfinishedFiles = Object.fromEntries(readZipEntries(unfinishedPack).map((entry) => [entry.name, entry.text]));
  assert.match(unfinishedFiles['README.txt'], /not the full week/);
  assert.match(unfinishedFiles['weekly-report.html'], /not the full week/);
  assert.match(unfinishedFiles['README.txt'], /count is unavailable/);
  const packed = entries.map((entry) => entry.text).join('\n');
  assert.equal(packed.includes(session), false);
  assert.equal(new TextDecoder().decode(zip).includes(session), false);
  assert.equal(byName['book-audit.json'].includes('session'), false);
});

function zipU16(bytes, at) {
  return bytes[at] | (bytes[at + 1] << 8);
}

function zipU32(bytes, at) {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

function verifyZipIndependently(zipBytes) {
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
  const eocd = bytes.length - 22;
  assert.equal(zipU32(bytes, eocd), 0x06054b50);
  const count = zipU16(bytes, eocd + 10);
  const centralSize = zipU32(bytes, eocd + 12);
  const centralOffset = zipU32(bytes, eocd + 16);
  assert.equal(zipU16(bytes, eocd + 8), count);
  assert.equal(centralOffset + centralSize, eocd);
  const names = [];
  let at = centralOffset;
  for (let i = 0; i < count; i += 1) {
    assert.equal(zipU32(bytes, at), 0x02014b50);
    const crc = zipU32(bytes, at + 16);
    const size = zipU32(bytes, at + 24);
    const nameLen = zipU16(bytes, at + 28);
    const extraLen = zipU16(bytes, at + 30);
    const commentLen = zipU16(bytes, at + 32);
    const localOffset = zipU32(bytes, at + 42);
    const name = new TextDecoder().decode(bytes.slice(at + 46, at + 46 + nameLen));
    assert.equal(zipU32(bytes, localOffset), 0x04034b50);
    const localNameLen = zipU16(bytes, localOffset + 26);
    const localExtra = zipU16(bytes, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtra;
    const data = bytes.slice(dataStart, dataStart + size);
    assert.equal(crc32(data) >>> 0, crc);
    assert.equal(zipU32(bytes, localOffset + 14), crc);
    names.push(name);
    at += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(at, eocd);
  return names;
}

test('CSV formula cells, partial-week comments, and row pluralization', () => {
  assert.equal(csvSafeCell('=1+1'), '"\'=1+1"');
  assert.equal(csvSafeCell('+1'), '"\'+1"');
  assert.equal(csvSafeCell('-1'), '"\'-1"');
  assert.equal(csvSafeCell('@sum'), '"\'@sum"');
  assert.equal(csvSafeCell('\t=1'), '"\'\t=1"');
  assert.equal(csvSafeCell('\r=1'), '"\'\r=1"');
  assert.equal(csvSafeCell('\tplain'), '"\'\tplain"');
  assert.equal(csvSafeCell('\rplain'), '"\'\rplain"');
  assert.equal(csvSafeCell(' =1+1'), '"\' =1+1"');
  assert.equal(csvSafeCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvSafeCell('a,b'), '"a,b"');

  const one = {
    entries: [row({ route: { hub: 'Theta' }, task_id: 'xfuel-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' })],
    coverage: { complete: false, universe_count: null, truncated: false },
  };
  const csv = weeklySpendCsv(one.entries, 'https://api.chit402.com', one);
  assert.match(csv, /^# This pack lists 1 row\. The week count is unavailable, so this is not the full week\./);
  assert.equal(csv.includes('xfuel-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee,'), false);
  const dataLine = csv.trim().split('\n')[2];
  assert.equal(dataLine.split(',')[3], '');

  for (const coverage of [
    { truncated: true, complete: true, universe_count: 1 },
    { truncated: false, complete: false, universe_count: 1 },
    { truncated: false, complete: true, universe_count: null },
  ]) {
    const pack = buildAccountantPack({
      entries: [row({ evidence: 'collected' })],
      summary: weeklySummary({ payments: 1, payees_distinct: 1, receipts: 1, receipts_verified: 1 }),
      coverage,
    }, { apiHost: 'https://api.chit402.com' });
    const files = Object.fromEntries(readZipEntries(pack).map((entry) => [entry.name, entry.text]));
    assert.match(files['weekly-spend.csv'], /^# /);
    assert.match(files['weekly-spend.csv'], /not the full week/);
    assert.match(files['README.txt'], /not the full week/);
  }
});

test('book-audit allowlist drops secrets in summary, coverage, and nested arrays', () => {
  const secret = 'leak-secret-value';
  const book = {
    agent_id: 7,
    summary: {
      ...weeklySummary(),
      session: secret,
      authorization: `Bearer ${secret}`,
      token: secret,
      cookie: secret,
      note: `https://example.test/?token=${secret}`,
      top_payees: [
        { payee: 'ok', spend_atomic: '1', payments: 1, nano_payments: 0, session: secret },
        { payee: `https://pay.example/?session=${secret}`, spend_atomic: '1', payments: 1, nano_payments: 0 },
        { payee: `https://pay.example/?token=${secret}`, spend_atomic: '1', payments: 1, nano_payments: 0 },
      ],
    },
    coverage: {
      complete: true,
      universe_count: 1,
      truncated: false,
      order: 'collected_at,task_id',
      row_commitment: 'sha256(task_id|evidence|amount|payment_ref|collected_at)',
      enumerated_hash: 'enum-hash-safe',
      universe_hash: 'univ-hash-safe',
      hash_covers: 'universe',
      subject_task_id: null,
      subject_in_universe: false,
      token: secret,
      cookie: secret,
      proves: `Bearer ${secret}`,
      issuer_signature: { alg: 'ES256', jws: 'header.payload.sig', kid: 'k1', payload_version: 1, issuer_jwk: { kty: 'EC' } },
      scope: { book_id: 7, from: null, to: null, limit: 200, extra: 'drop-scope-extra', session: secret, filters: { evidence: null, intent_id: null, extra: 'drop-filters-extra', token: secret } },
    },
    entries: [row({ evidence: 'collected' })],
  };
  const json = bookAuditJson(book, { apiHost: 'https://api.chit402.com' });
  assert.equal(json.includes(secret), false);
  assert.equal(json.includes('session'), false);
  assert.equal(json.includes('authorization'), false);
  assert.equal(json.includes('cookie'), false);
  assert.equal(json.includes('token='), false);
  assert.equal(json.includes('Bearer '), false);
  assert.match(json, /"spend_atomic": "1500000"/);
  assert.match(json, /"order": "collected_at,task_id"/);
  assert.match(json, /"row_commitment": "sha256\(task_id\|evidence\|amount\|payment_ref\|collected_at\)"/);
  assert.match(json, /"hash_covers": "universe"/);
  assert.match(json, /"enumerated_hash": "enum-hash-safe"/);
  assert.match(json, /"universe_hash": "univ-hash-safe"/);
  assert.match(json, /"filters": \{/);
  assert.match(json, /"evidence": null/);
  assert.match(json, /"intent_id": null/);
  assert.match(json, /"subject_task_id": null/);
  assert.match(json, /"subject_in_universe": false/);
  assert.match(json, /"jws": "header.payload.sig"/);
  assert.equal(json.includes('drop-scope-extra'), false);
  assert.equal(json.includes('drop-filters-extra'), false);
  assert.equal(json.includes('issuer_jwk'), false);
  assert.equal(json.includes(`https://pay.example/?token=${secret}`), false);
  assert.throws(
    () => buildAccountantPack({
      entries: [row({ payee: 'plain' })],
      summary: weeklySummary({ from: secret }),
    }, { forbiddenSecrets: [secret] }),
    /secret would leak/,
  );
});

test('Accountant Pack ZIP headers and CRCs verify without the pack reader', () => {
  const zip = buildAccountantPack({
    agent_id: 7,
    entries: [row({ evidence: 'collected' })],
    summary: weeklySummary(),
  });
  assert.deepEqual(verifyZipIndependently(zip), [
    'weekly-spend.csv',
    'book-audit.json',
    'weekly-report.html',
    'README.txt',
  ]);
});

test('pack rows keep rails, partial coverage, share URLs, and escaped HTML', () => {
  const other = weeklyReportHtml({
    entries: [row({ payment: { rail: 'sol', amount: '5000', ref: 'sol:1' } })],
  });
  assert.match(other, /5000 sol/);
  assert.equal(other.includes('$'), false);

  for (const coverage of [
    { truncated: true, universe_count: 250, complete: false },
    { complete: false, universe_count: null, truncated: false },
    { complete: true, truncated: false, universe_count: 4 },
  ]) {
    const pack = buildAccountantPack({
      entries: [row({ evidence: 'collected' })],
      summary: weeklySummary(),
      coverage,
    });
    const files = Object.fromEntries(readZipEntries(pack).map((entry) => [entry.name, entry.text]));
    assert.match(files['weekly-spend.csv'], /^# /);
    assert.match(files['README.txt'], /not the full week/);
  }

  assert.equal(
    receiptShareUrl('xfuel-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'),
    'https://www.chit402.com/r/chit-aaaaaaaa',
  );
  assert.equal(
    receiptShareUrl('weird id/with space', 'https://api.chit402.com'),
    'https://api.chit402.com/receipt/weird%20id%2Fwith%20space',
  );

  const hostile = weeklyReportHtml({
    entries: [row({
      payee: '"><img src=x onerror=alert(1)>',
      task_id: 'id"><script>alert(1)</script>',
      route: { hub: 'Theta', model: '"><b>' },
    })],
  }, { apiHost: 'https://api.chit402.com' });
  assert.equal(hostile.includes('<img'), false);
  assert.equal(hostile.includes('<script>'), false);
  assert.match(hostile, /&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(hostile, /href="https:\/\/api\.chit402\.com\/receipt\/id%22%3E%3Cscript%3Ealert\(1\)%3C%2Fscript%3E"/);

  const quotedHost = weeklyReportHtml({
    entries: [row({ task_id: 'openrouter-not-a-uuid' })],
  }, { apiHost: 'https://evil.example/"onclick="x' });
  assert.match(quotedHost, /href="https:\/\/evil\.example\/&quot;onclick=&quot;x\/receipt\/openrouter-not-a-uuid"/);
  assert.equal(quotedHost.includes('href="https://evil.example/"'), false);

  const recorded = weeklyHumanSummary({
    entries: [row({ evidence: 'RECORDED_BY_SETTLE' })],
    summary: weeklySummary({ payments: 1, payees_distinct: 1, receipts_verified: 0 }),
  });
  assert.match(recorded, /0 checked/);
  assert.match(recorded, /1 recorded/);
  assert.equal(recorded.includes('1 checked'), false);
});

test.after(() => {
  rmSync(screenFile, { force: true });
});
