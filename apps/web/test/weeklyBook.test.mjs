/**
 * /book leftover weekly helpers and Accountant Pack. Offline: dummy session strings, no network.
 */
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { bookWindowQuery } from '../src/lib/agentBookCore.mjs';
import { BOOK_OPEN_COPY, retainBookSearch } from '../src/lib/weeklyBook.mjs';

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

const EM = '\u2014';

function fileUrl(rel) {
  return new URL(rel, import.meta.url);
}

function read(rel) {
  return readFileSync(fileUrl(rel), 'utf8');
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

test('/book?view=weekly lands on the main book with Last 7 days selected', () => {
  const book = read('../src/pages/Book.tsx');
  const app = read('../src/App.tsx');
  assert.match(app, /path="\/book" element=\{<Book \/>\}/);
  assert.match(book, /export default function Book\(\) \{\s*return <PrincipalBook active \/>;\s*\}/);
  assert.match(book, /function tabFromView\(view: string \| null\): TreasuryTab \{\n  if \(view === 'rows'\) return 'rows';\n  if \(view === 'tree'\) return 'tree';\n  return 'overview';\n\}/);
  assert.match(book, /const tab = tabFromView\(searchParams\.get\('view'\)\)/);
  assert.match(book, /useState<BookWindowPreset>\('7d'\)/);
  assert.equal(bookWindowQuery('7d').label, 'Last 7 days');
  assert.match(book, /Who paid which call/);
  assert.match(book, /BookKpiStrip/);
  assert.match(book, /BookSignInModal/);
  assert.doesNotMatch(book, /WeeklyBook/);
  assert.doesNotMatch(book, /Weekly summary/);
  assert.doesNotMatch(book, /fetchWeeklyBook/);
  assert.equal(retainBookSearch('view=weekly&session=secret').get('view'), 'weekly');
  assert.equal(retainBookSearch('view=weekly&session=secret').get('session'), null);
});

test('stale classic specimen rows are gone from /book', () => {
  const book = read('../src/pages/Book.tsx');
  const weekly = read('../src/lib/weeklyBook.mjs');
  const live = read('../src/lib/liveReceiptSpecimen.ts');
  assert.equal(existsSync(fileUrl('../src/components/BookSpecimenPanel.tsx')), false);
  assert.equal(existsSync(fileUrl('../src/lib/bookSpecimen.ts')), false);
  assert.doesNotMatch(book, /BookSpecimenPanel/);
  assert.doesNotMatch(book, /Classic specimen rows/);
  assert.doesNotMatch(book, /No specimen timestamps in the last 24h/);
  assert.doesNotMatch(book, /2026-09-03/);
  assert.doesNotMatch(book, /2026-09-04/);
  assert.match(book, /sampleTreasuryEntries/);
  assert.match(book, /SAMPLE_TREASURY_NOTE/);
  assert.equal(BOOK_OPEN_COPY.includes('agent ID'), true);
  assert.doesNotMatch(weekly, /weeklyScreenModel|fetchWeeklyBook|WEEKLY_SPECIMEN_BOOK|isWeeklyBookView/);
  assert.match(live, /LIVE_RECEIPT_COLLECTED_AT/);
  assert.match(read('../src/lib/sampleTreasury.mjs'), /isoAgo\(now/);
});

test('the cream Weekly summary login is gone from /book', () => {
  const book = read('../src/pages/Book.tsx');
  const principal = book.slice(book.indexOf('function PrincipalBook'));
  assert.doesNotMatch(book, /WeeklyBook/);
  assert.doesNotMatch(book, /Weekly summary/);
  assert.doesNotMatch(book, /view=weekly/);
  assert.doesNotMatch(book, /Classic specimen rows/);
  assert.doesNotMatch(book, /No specimen timestamps in the last 24h/);
  assert.doesNotMatch(book, /BookSpecimenPanel/);
  assert.match(book, /BookSignInModal/);
  assert.match(principal, /fetchAgentBook/);
  assert.match(principal, /BookKpiStrip/);
  assert.match(principal, /Who paid which call/);
  assert.match(principal, /handleExport\('csv', true\)/);
  assert.match(principal, /All spend/);
  assert.match(principal, /Download Accountant Pack|handleAccountantPack/);
  assert.doesNotMatch(principal, /fetchWeeklyBook/);
  assert.doesNotMatch(principal, /WEEKLY BOOK/);
  assert.doesNotMatch(book, /GET\|POST \/v1\/agents\/:agent_id\/book/);
  assert.doesNotMatch(book, /possession-gated/);
  assert.doesNotMatch(book, /Last-N/);
  const strip = read('../src/components/BookKpiStrip.tsx');
  assert.match(strip, /Vendors paid/);
  assert.match(strip, /Checked/);
  assert.doesNotMatch(strip, /33\.3%/);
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
  const files = [
    '../src/lib/weeklyBook.mjs',
    '../src/lib/weeklyBook.d.mts',
    '../src/pages/Book.tsx',
  ];
  for (const rel of files) {
    assert.equal(read(rel).includes(EM), false, rel);
  }
  assert.equal(BOOK_OPEN_COPY.includes(EM), false);
});

test('Accountant Pack ZIP has the pack files, CSV formula safety, and no session leak', () => {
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
    summaryLine: 'This week.',
    forbiddenSecrets: [session],
  });
  assert.equal(zip[0], 0x50);
  assert.equal(zip[1], 0x4b);
  const entries = readZipEntries(zip);
  assert.deepEqual(entries.map((entry) => entry.name), [
    'weekly-spend.csv',
    'quickbooks.csv',
    'xero.csv',
    'manifest.json',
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
  assert.equal(nanoHtml.includes('Amount not checked'), false);
  const truncatedPack = buildAccountantPack({
    ...book,
    coverage: { truncated: true, universe_count: 250 },
  }, { apiHost: 'https://api.chit402.com', summaryLine: 'This week.' });
  const truncatedFiles = Object.fromEntries(readZipEntries(truncatedPack).map((entry) => [entry.name, entry.text]));
  assert.match(truncatedFiles['README.txt'], /not the full week/);
  assert.match(truncatedFiles['weekly-report.html'], /not the full week/);
  const unfinishedPack = buildAccountantPack({
    ...book,
    coverage: { complete: false, universe_count: null, truncated: false },
  }, { apiHost: 'https://api.chit402.com', summaryLine: 'This week.' });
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
    'quickbooks.csv',
    'xero.csv',
    'manifest.json',
    'book-audit.json',
    'weekly-report.html',
    'README.txt',
  ]);
});

test('pack rows keep rails, partial coverage, share URLs, and escaped HTML', () => {
  const other = weeklyReportHtml({
    entries: [row({ payment: { rail: 'sol', amount: '5000', ref: 'sol:1' } })],
  });
  assert.match(other, /\$0\.005 USDC/);
  assert.match(other, />Solana</);
  assert.equal(other.includes('5000 sol'), false);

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

  assert.equal(humanTrustLabel('collected'), 'Checked');
  assert.equal(humanTrustLabel('inflow_claimed'), 'Self-reported');
  assert.equal(humanTrustLabel('UNVERIFIED'), 'Could not check');
  assert.equal(humanTrustLabel('ARRIVAL_UNVERIFIED'), 'Could not check');
  assert.equal(humanTrustLabel('RECORDED_BY_SETTLE'), 'Recorded');
});

