/**
 * Public anchor row. Local server, dummy header, offline.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { openStore } from '../../chit-store/store.js';
import { PUBLIC_HTML_CSP } from '../src/receipt-shell.js';
import { publicAnchorClaim, releasedReceipt, renderPublicAnchorPage, setV13Runtime } from '../src/v13-issue.js';
import { peekIssuerSigner, resetIssuerSigner } from '../src/issuer-signer-state.js';
import { _setIssuerSignerForTest } from '../src/issuer-signer.js';
import { getAIListener, initAIListener } from '../src/ai-listener.js';

process.env.NODE_ENV = 'test';
process.env.M2M_DEMO_MODE = 'true';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_ENABLED = 'false';
delete process.env.CHIT_V13_ANCHOR_SCHEDULER;
delete process.env.CHIT_V13_ISSUANCE;
delete process.env.PENDING_STATEMENT_ENABLED;

const HOLDER = 'holder-demo-header';
const HOLDER_HASH = createHash('sha256').update(HOLDER).digest('hex');
const OTHER = 'other-demo-header';
const BOOK = { id: 'aa'.repeat(32), token: 'book-token', bookPk: new Uint8Array(32).fill(7), wallets: [] };
const TX = 'd4'.repeat(32);
const AMOUNT = '4242424242';
const PAYER = `0x${'19'.repeat(20)}`;
const PAY_TO = `0x${'28'.repeat(20)}`;
const HOUR = 1700001111;
const EPOCH_MARK = 1700003333;
const DEADLINE = 1899999999;
const SALT = 'cd'.repeat(32);
const CANARIES = [TX, AMOUNT, PAYER, PAY_TO, String(HOUR), String(EPOCH_MARK), String(DEADLINE), SALT, 'aaa.bbb.ccc'];

let server;
let httpApp;
let base;
let signs = 0;

before(async () => {
  await initAIListener();
  resetIssuerSigner();
  _setIssuerSignerForTest({
    kind: 'env',
    kid: 'public-anchor-test',
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'AA' },
    async sign() {
      signs += 1;
      throw new Error('sign');
    },
  });
  const { createApp } = await import('../src/server.js');
  const app = await createApp();
  httpApp = app;
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  setV13Runtime(null);
  resetIssuerSigner();
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function world() {
  const root = mkdtempSync(join(tmpdir(), 'public-anchor-'));
  const dir = join(root, 'store');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const store = openStore(dir, { books: [BOOK] });
  return { root, dir: store.dir, store };
}

function statement(pendingId) {
  return JSON.stringify({
    schema: 'chit402.cs2.pending.v1',
    pending_id: pendingId,
    state: 'pending_anchor',
    anchor_deadline: DEADLINE,
    verify_url: `http://127.0.0.1/receipt/${pendingId}`,
    jws: 'aaa.bbb.ccc',
  });
}

function row(over) {
  const pendingId = over.pendingId;
  return {
    paymentRef: `${pendingId}${'ab'.repeat(64)}`.slice(0, 160),
    pendingId,
    bookId: BOOK.id,
    tokenHash: 'ef'.repeat(32),
    line: 'ab'.repeat(64),
    hourStart: HOUR,
    state: 'pending_anchor',
    finality: 'pending',
    receiptId: null,
    epoch: null,
    txHash: TX,
    paymentHash: HOLDER_HASH,
    amount: AMOUNT,
    payer: PAYER,
    payTo: PAY_TO,
    salt: SALT,
    epochMark: EPOCH_MARK,
    anchorOverdue: false,
    pendingStatement: statement(pendingId),
    ...over,
  };
}

function writeRows(dir, leaves) {
  writeFileSync(join(dir, 'pending-intake.json'), JSON.stringify({ v: 1, leaves }));
}

function use(box) {
  setV13Runtime({ store: box.store });
}

async function hit(path, headers = {}, { redirect = 'follow' } = {}) {
  const res = await fetch(`${base}${path}`, { headers, redirect });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status: res.status, headers: res.headers, text, body };
}

function jsonHeaders(extra = {}) {
  return { accept: 'application/json', ...extra };
}

function absent(text) {
  for (const needle of CANARIES) assert.equal(text.includes(needle), false, needle);
}

function publicBody(pendingId) {
  return { state: 'pending_anchor', finality: 'pending', pending_id: pendingId };
}

test('G1 public JSON is the same for every non-released row', async () => {
  const box = world();
  try {
    const ids = ['11', '22', '33', '44', '55', '66', '77'].map((n) => n.repeat(16));
    writeRows(box.dir, [
      row({ pendingId: ids[0], state: 'pending_anchor', anchorOverdue: false }),
      row({ pendingId: ids[1], state: 'pending_anchor', anchorOverdue: true }),
      row({ pendingId: ids[2], state: 'reorged' }),
      row({ pendingId: ids[3], state: 'refund_owed' }),
      row({ pendingId: ids[4], state: 'not_settled' }),
      row({ pendingId: ids[5], state: 'pending_anchor', receiptId: 'f6'.repeat(16), epoch: 1, finality: 'pending' }),
      row({ pendingId: ids[6], state: 'pending_anchor', finality: 'final', receiptId: null, epoch: null }),
    ]);
    use(box);
    const seen = [];
    for (const id of ids) {
      const res = await hit(`/receipt/${id}`, jsonHeaders());
      assert.equal(res.status, 202);
      assert.equal(res.headers.get('retry-after'), '30');
      assert.deepEqual(Object.keys(res.body), ['state', 'finality', 'pending_id']);
      assert.equal(res.body.finality, 'pending');
      assert.equal(Object.hasOwn(res.body, 'stage'), false);
      assert.equal(res.text, JSON.stringify(publicBody(id)));
      absent(res.text);
      seen.push(res.text.replace(id, 'ID'));
    }
    assert.equal(new Set(seen).size, 1);
  } finally {
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('G2 a holder keeps the exact state and other headers get the public view', async () => {
  const box = world();
  try {
    const ids = {
      pending: 'a1'.repeat(16),
      overdue: 'a2'.repeat(16),
      reorged: 'a3'.repeat(16),
      owed: 'a4'.repeat(16),
      unsettled: 'a5'.repeat(16),
    };
    writeRows(box.dir, [
      row({ pendingId: ids.pending, state: 'pending_anchor' }),
      row({ pendingId: ids.overdue, state: 'pending_anchor', anchorOverdue: true }),
      row({ pendingId: ids.reorged, state: 'reorged' }),
      row({ pendingId: ids.owed, state: 'refund_owed' }),
      row({ pendingId: ids.unsettled, state: 'not_settled' }),
    ]);
    use(box);
    const heldPending = await hit(`/receipt/${ids.pending}`, jsonHeaders({ 'x-payment': HOLDER }));
    assert.equal(heldPending.status, 202);
    assert.equal(heldPending.body.state, 'pending_anchor');
    assert.equal(heldPending.body.stage, 'awaiting_finality');
    assert.equal(heldPending.body.chit402_pending.jws, 'aaa.bbb.ccc');
    assert.equal(heldPending.body.chit402_pending.anchor_deadline, DEADLINE);
    assert.equal(Object.hasOwn(heldPending.body, 'anchor_overdue'), false);
    const heldOverdue = await hit(`/receipt/${ids.overdue}`, jsonHeaders({ 'x-payment': HOLDER }));
    assert.equal(heldOverdue.status, 202);
    assert.equal(heldOverdue.body.state, 'pending_anchor');
    assert.equal(Object.hasOwn(heldOverdue.body, 'anchor_overdue'), false);
    assert.equal(JSON.stringify(heldOverdue.body).includes('overdue'), false);
    assert.deepEqual(Object.keys(heldOverdue.body).sort(), Object.keys(heldPending.body).sort());
    const owed = await hit(`/receipt/${ids.owed}`, jsonHeaders({ 'x-payment': HOLDER }));
    assert.equal(owed.status, 409);
    assert.equal(owed.body.state, 'refund_owed');
    assert.equal(owed.headers.get('retry-after'), null);
    const unsettled = await hit(`/receipt/${ids.unsettled}`, jsonHeaders({ 'x-payment': HOLDER }));
    assert.equal(unsettled.status, 409);
    assert.equal(unsettled.body.state, 'not_settled');
    assert.equal(unsettled.body.code, 'not_settled');
    assert.equal(unsettled.body.retryable, false);
    const reorged = await hit(`/receipt/${ids.reorged}`, jsonHeaders({ 'x-payment': HOLDER }));
    assert.equal(reorged.status, 202);
    assert.equal(reorged.body.state, 'reorged');
    for (const header of [OTHER, '%%%', '']) {
      const extra = header ? { 'x-payment': header } : {};
      const res = await hit(`/receipt/${ids.owed}`, jsonHeaders(extra));
      assert.equal(res.status, 202);
      assert.equal(res.text, JSON.stringify(publicBody(ids.owed)));
      assert.equal(res.text.includes('refund_owed'), false);
    }
    const missing = await hit(`/receipt/${ids.unsettled}`, jsonHeaders());
    assert.equal(missing.text, JSON.stringify(publicBody(ids.unsettled)));
    assert.equal(missing.text.includes('not_settled'), false);
  } finally {
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('G3 a released public body stays the short claim and the holder body stays the receipt', async () => {
  const box = world();
  try {
    const pendingId = 'b1'.repeat(16);
    const planted = row({ pendingId, state: 'pending_anchor', receiptId: 'ee'.repeat(16), epoch: 1 });
    writeRows(box.dir, [planted]);
    box.store.epochs.set('1', {
      epoch: 1, released: true, hourStart: EPOCH_MARK, size: 1,
      root: 'ab'.repeat(32), stateRoot: 'cd'.repeat(32),
    });
    box.store.receipts.set(planted.receiptId, {
      id: planted.receiptId, bookId: BOOK.id, epoch: 1, index: 0, line: planted.line,
      proof: [], epochProof: '00'.repeat(32), paymentProof: '00'.repeat(32),
      saltedBook: '11'.repeat(32), slotKey: '22'.repeat(32), slotValue: '33'.repeat(32),
      slotProof: '44'.repeat(32),
    });
    use(box);
    const pub = await hit(`/receipt/${pendingId}`, jsonHeaders());
    assert.equal(pub.status, 200);
    assert.equal(pub.text, JSON.stringify({ state: 'released', finality: 'final', pending_id: pendingId }));
    absent(pub.text);
    const held = await hit(`/receipt/${pendingId}`, jsonHeaders({ 'x-payment': HOLDER }));
    assert.equal(held.status, 200);
    assert.equal(held.text, JSON.stringify(releasedReceipt(box.store, planted)));
    assert.equal(held.body.v, 13);
    assert.equal(Object.keys(held.body).length, 18);
  } finally {
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('G4 page and JSON variants agree and carry no seeded payment facts', async () => {
  const box = world();
  try {
    const pendingId = 'c1'.repeat(16);
    const releasedId = 'c2'.repeat(16);
    const releasedRow = row({ pendingId: releasedId, receiptId: 'ef'.repeat(16), epoch: 1 });
    writeRows(box.dir, [
      row({ pendingId, state: 'refund_owed' }),
      releasedRow,
    ]);
    box.store.epochs.set('1', {
      epoch: 1, released: true, hourStart: EPOCH_MARK, size: 1,
      root: 'ab'.repeat(32), stateRoot: 'cd'.repeat(32),
    });
    box.store.receipts.set(releasedRow.receiptId, {
      id: releasedRow.receiptId, bookId: BOOK.id, epoch: 1, index: 0, line: releasedRow.line,
      proof: [], epochProof: '00'.repeat(32), paymentProof: '00'.repeat(32),
      saltedBook: '11'.repeat(32), slotKey: '22'.repeat(32), slotValue: '33'.repeat(32),
      slotProof: '44'.repeat(32),
    });
    use(box);
    const accept = await hit(`/receipt/${pendingId}`, jsonHeaders());
    const query = await hit(`/receipt/${pendingId}?format=json`, { accept: 'text/html' });
    const suffix = await hit(`/receipt/${pendingId}.json`, { accept: 'text/html' });
    assert.equal(accept.text, query.text);
    assert.equal(accept.text, suffix.text);
    const page = await hit(`/receipt/${pendingId}`, { accept: 'text/html' });
    assert.equal(page.status, 202);
    assert.equal(page.headers.get('retry-after'), '30');
    absent(page.text);
    absent(accept.text);
    for (const key of ['txHash', 'amount', 'payTo', 'hourStart', 'epoch', 'salt', 'anchor_deadline', 'chit402_pending', 'jws']) {
      assert.equal(page.text.includes(key), false, key);
      assert.equal(accept.text.includes(key), false, key);
    }
    assert.equal(accept.text.includes('payer'), false);
    assert.equal(page.text.includes(PAYER), false);
    assert.equal(page.text.includes(`ID ${pendingId}`), true);
    assert.equal(page.text.includes('not anchored yet'), true);
    assert.equal(accept.body.state, 'pending_anchor');
    assert.equal(accept.body.pending_id, pendingId);
    assert.equal(page.text.includes(accept.body.pending_id), true);
    const releasedPage = await hit(`/receipt/${releasedId}`, { accept: 'text/html' });
    const releasedJson = await hit(`/receipt/${releasedId}`, jsonHeaders());
    const releasedQuery = await hit(`/receipt/${releasedId}?format=json`, { accept: 'text/html' });
    const releasedSuffix = await hit(`/receipt/${releasedId}.json`, { accept: 'text/html' });
    assert.equal(releasedPage.status, 200);
    assert.equal(releasedJson.status, 200);
    assert.equal(releasedJson.text, releasedQuery.text);
    assert.equal(releasedJson.text, releasedSuffix.text);
    absent(releasedPage.text);
    absent(releasedJson.text);
    assert.equal(releasedPage.text.includes(`ID ${releasedId}`), true);
    assert.equal(releasedPage.text.includes('Anchor: anchored'), true);
    assert.equal(releasedPage.text.includes('pending_anchor'), false);
    assert.equal(releasedJson.text.includes(String(EPOCH_MARK)), false);
    assert.equal(releasedJson.body.pending_id, releasedId);
    assert.equal(releasedPage.text.includes(releasedJson.body.pending_id), true);
  } finally {
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('G5 a receipt read does not sign and a second read matches', async () => {
  const box = world();
  try {
    const pendingId = 'd1'.repeat(16);
    writeRows(box.dir, [row({ pendingId, state: 'reorged' })]);
    use(box);
    const before = signs;
    const signer = peekIssuerSigner();
    const issueSrc = fs.readFileSync(new URL('../src/v13-issue.js', import.meta.url), 'utf8');
    const serveSrc = issueSrc.slice(
      issueSrc.indexOf('export function serveHousePending'),
      issueSrc.indexOf('export function v13ByTxRedirectAllowed'),
    );
    const claimSrc = issueSrc.slice(
      issueSrc.indexOf('export function publicAnchorClaim'),
      issueSrc.indexOf('export function renderPublicAnchorPage'),
    );
    assert.equal(serveSrc.includes('signJwsAsync'), false);
    assert.equal(serveSrc.includes('getIssuerSigner'), false);
    assert.equal(claimSrc.includes('signJwsAsync'), false);
    assert.equal(claimSrc.includes('getIssuerSigner'), false);
    const first = await hit(`/receipt/${pendingId}`, jsonHeaders());
    const second = await hit(`/receipt/${pendingId}`, jsonHeaders());
    assert.equal(first.status, 202);
    assert.equal(first.text, second.text);
    assert.equal(signs, before);
    assert.equal(peekIssuerSigner(), signer);
    const page = await hit(`/receipt/${pendingId}`, { accept: 'text/html' });
    const pageAgain = await hit(`/receipt/${pendingId}`, { accept: 'text/html' });
    assert.equal(page.status, 202);
    assert.equal(page.text, pageAgain.text);
    assert.equal(signs, before);
  } finally {
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('G6 a bad id is a generic miss and is not echoed', async () => {
  const box = world();
  try {
    const pendingId = 'e1'.repeat(16);
    writeRows(box.dir, [row({ pendingId })]);
    use(box);
    const unknown = await hit(`/receipt/${'ab'.repeat(16)}`, jsonHeaders());
    assert.equal(unknown.status, 404);
    const probes = [
      encodeURIComponent('<script>alert(1)</script>'),
      'a'.repeat(6000),
      '__proto__',
      'AB'.repeat(16),
    ];
    for (const id of probes) {
      const res = await hit(`/receipt/${id}`, jsonHeaders());
      assert.equal(res.status, unknown.status);
      assert.equal(res.text, unknown.text);
      assert.equal(res.text.includes('<script>'), false);
      assert.equal(res.text.includes('alert(1)'), false);
      assert.equal(res.text.includes('__proto__'), false);
      assert.equal(res.text.includes('AB'.repeat(16)), false);
    }
  } finally {
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('G7 page and JSON carry private no-store, vary, CSP, and no referrer', async () => {
  const box = world();
  try {
    const pendingId = 'f1'.repeat(16);
    writeRows(box.dir, [row({ pendingId, state: 'refund_owed' })]);
    use(box);
    const page = await hit(`/receipt/${pendingId}`, { accept: 'text/html' });
    const json = await hit(`/receipt/${pendingId}`, jsonHeaders());
    for (const res of [page, json]) {
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.match(String(res.headers.get('vary')), /Accept/);
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    }
    assert.equal(page.headers.get('content-security-policy'), PUBLIC_HTML_CSP);
    assert.equal((page.headers.get('content-security-policy') || '').includes("script-src 'self'"), false);
    assert.equal(json.headers.get('content-security-policy'), null);
  } finally {
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

function shape(res) {
  return {
    status: res.status,
    text: res.text,
    cache: res.headers.get('cache-control'),
    vary: res.headers.get('vary'),
    csp: res.headers.get('content-security-policy'),
    type: res.headers.get('content-type'),
    referrer: res.headers.get('referrer-policy'),
    location: res.headers.get('location'),
    retry: res.headers.get('retry-after'),
  };
}

function plantTask(taskId, tx, meta) {
  getAIListener().activeTasks.set(taskId, {
    taskId,
    status: 'completed',
    intent: { paymentRef: `base:0x${tx}` },
    meta,
  });
}

test('G8 by-tx redirects a released v13 payment and misses every other v13 payment', async () => {
  const box = world();
  const txPending = 'a1'.repeat(32);
  const txReleased = 'a2'.repeat(32);
  const txLegacy = 'a3'.repeat(32);
  const txUnknown = 'a4'.repeat(32);
  const txRetired = 'a5'.repeat(32);
  const pendingId = '91'.repeat(16);
  const releasedId = '92'.repeat(16);
  const retiredId = '95'.repeat(16);
  try {
    const releasedRow = row({ pendingId: releasedId, receiptId: 'f2'.repeat(16), epoch: 1 });
    const retiredRow = row({
      pendingId: retiredId,
      state: 'retired',
      receiptId: 'f5'.repeat(16),
      epoch: 1,
      retiredReason: 'legacy_receipt_exists',
    });
    writeRows(box.dir, [
      row({ pendingId, state: 'refund_owed' }),
      releasedRow,
      retiredRow,
    ]);
    box.store.epochs.set('1', {
      epoch: 1, released: true, hourStart: 0, size: 1,
      root: 'ab'.repeat(32), stateRoot: 'cd'.repeat(32),
    });
    box.store.receipts.set(releasedRow.receiptId, {
      id: releasedRow.receiptId, bookId: BOOK.id, epoch: 1, index: 0, line: releasedRow.line,
      proof: [], epochProof: '00'.repeat(32), paymentProof: '00'.repeat(32),
      saltedBook: '11'.repeat(32), slotKey: '22'.repeat(32), slotValue: '33'.repeat(32),
      slotProof: '44'.repeat(32),
    });
    box.store.receipts.set(retiredRow.receiptId, {
      id: retiredRow.receiptId, bookId: BOOK.id, epoch: 1, index: 0, line: retiredRow.line,
      proof: [], epochProof: '00'.repeat(32), paymentProof: '00'.repeat(32),
      saltedBook: '11'.repeat(32), slotKey: '22'.repeat(32), slotValue: '33'.repeat(32),
      slotProof: '44'.repeat(32),
    });
    use(box);
    plantTask('task-pending', txPending, { receiptTrack: 'v13', pendingId });
    plantTask('task-released', txReleased, { receiptTrack: 'v13', pendingId: releasedId });
    plantTask('task-retired', txRetired, { receiptTrack: 'v13', pendingId: retiredId });
    plantTask('task-legacy', txLegacy, {});
    for (const accept of ['application/json', 'text/html']) {
      const unknown = await hit(`/receipt/by-tx?tx=0x${txUnknown}`, { accept }, { redirect: 'manual' });
      const hidden = await hit(`/receipt/by-tx?tx=0x${txPending}`, { accept }, { redirect: 'manual' });
      const retired = await hit(`/receipt/by-tx?tx=0x${txRetired}`, { accept }, { redirect: 'manual' });
      assert.equal(hidden.status, 404);
      assert.deepEqual(shape(hidden), shape(unknown));
      assert.equal(hidden.headers.get('location'), null);
      assert.equal(retired.status, 404);
      assert.deepEqual(shape(retired), shape(unknown));
      assert.equal(retired.headers.get('location'), null);
    }
    const released = await hit(`/receipt/by-tx?tx=0x${txReleased}`, jsonHeaders(), { redirect: 'manual' });
    assert.equal(released.status, 302);
    assert.match(released.headers.get('location') || '', new RegExp(`/receipt/${releasedId}$`));
    const legacy = await hit(`/receipt/by-tx?tx=0x${txLegacy}`, jsonHeaders(), { redirect: 'manual' });
    assert.equal(legacy.status, 302);
    assert.match(legacy.headers.get('location') || '', /\/receipt\/task-legacy$/);
  } finally {
    for (const id of ['task-pending', 'task-released', 'task-retired', 'task-legacy']) getAIListener().activeTasks.delete(id);
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('G9 the page names the server claim and does not refresh or promise a refund', async () => {
  const box = world();
  try {
    const pendingId = '93'.repeat(16);
    const releasedId = '94'.repeat(16);
    const releasedRow = row({ pendingId: releasedId, receiptId: 'f3'.repeat(16), epoch: 1, state: 'pending_anchor' });
    writeRows(box.dir, [row({ pendingId, state: 'reorged', anchorOverdue: true }), releasedRow]);
    box.store.epochs.set('1', {
      epoch: 1, released: true, hourStart: 0, size: 1,
      root: 'ab'.repeat(32), stateRoot: 'cd'.repeat(32),
    });
    box.store.receipts.set(releasedRow.receiptId, {
      id: releasedRow.receiptId, bookId: BOOK.id, epoch: 1, index: 0, line: releasedRow.line,
      proof: [], epochProof: '00'.repeat(32), paymentProof: '00'.repeat(32),
      saltedBook: '11'.repeat(32), slotKey: '22'.repeat(32), slotValue: '33'.repeat(32),
      slotProof: '44'.repeat(32),
    });
    use(box);
    for (const id of [pendingId, releasedId]) {
      const page = await hit(`/receipt/${id}`, { accept: 'text/html' });
      assert.match(page.text, /Chit402 reports/);
      assert.equal(page.text.includes('<script'), false);
      assert.equal(page.text.includes('http-equiv'), false);
      assert.equal(page.text.includes('verified'), false);
      assert.equal(page.text.includes('refund'), false);
      assert.equal(page.text.includes('overdue'), false);
    }
    const pending = await hit(`/receipt/${pendingId}`, { accept: 'text/html' });
    assert.match(pending.text, /Reload this page/);
    assert.match(pending.text, /not anchored yet/);
    assert.match(pending.text, new RegExp(`ID ${pendingId}`));
    assert.match(pending.text, /npx chit402-verify &lt;receipt-file&gt; \(the payer holds the file\)/);
    assert.equal(pending.text.includes('<receipt-file>'), false);
    assert.equal(pending.text.includes('Check it yourself'), false);
    const released = await hit(`/receipt/${releasedId}`, { accept: 'text/html' });
    assert.match(released.text, new RegExp(`ID ${releasedId}`));
    assert.match(released.text, /Anchor: anchored/);
    assert.match(released.text, /npx chit402-verify &lt;receipt-file&gt;/);
    assert.equal(released.text.includes('<receipt-file>'), false);
    assert.equal(released.text.includes('Reload this page'), false);
    assert.equal(released.text.includes('the payer holds the file'), false);
  } finally {
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('G12 a legacy id does not read the intake and a v13 id reads it once', async () => {
  const box = world();
  const pendingId = '96'.repeat(16);
  const orig = {
    existsSync: fs.existsSync,
    openSync: fs.openSync,
    readFileSync: fs.readFileSync,
  };
  let touches = 0;
  let opens = 0;
  const note = (target, kind) => {
    if (typeof target === 'string' && target.endsWith('pending-intake.json')) {
      touches += 1;
      if (kind === 'open') opens += 1;
    }
  };
  fs.existsSync = (target, ...args) => {
    note(target, 'exists');
    return orig.existsSync.call(fs, target, ...args);
  };
  fs.openSync = (target, ...args) => {
    note(target, 'open');
    return orig.openSync.call(fs, target, ...args);
  };
  fs.readFileSync = (target, ...args) => {
    note(target, 'read');
    return orig.readFileSync.call(fs, target, ...args);
  };
  try {
    writeRows(box.dir, [row({ pendingId })]);
    use(box);
    touches = 0;
    opens = 0;
    const legacy = await hit('/receipt/not-a-v13-id', jsonHeaders());
    assert.equal(legacy.status, 404);
    assert.equal(touches, 0);
    touches = 0;
    opens = 0;
    const live = await hit(`/receipt/${pendingId}`, jsonHeaders());
    assert.equal(live.status, 202);
    assert.equal(opens, 1);
  } finally {
    fs.existsSync = orig.existsSync;
    fs.openSync = orig.openSync;
    fs.readFileSync = orig.readFileSync;
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('G11 an unreadable intake is the same miss as an unknown id', async () => {
  const box = world();
  const tx = 'b5'.repeat(32);
  const pendingId = '95'.repeat(16);
  try {
    writeRows(box.dir, [row({ pendingId, state: 'refund_owed', receiptId: 'f4'.repeat(16), epoch: 1 })]);
    use(box);
    box.store.epochs.get = () => { throw new Error('store down'); };
    const unknown = await hit(`/receipt/${'ab'.repeat(16)}`, jsonHeaders());
    const broken = await hit(`/receipt/${pendingId}`, jsonHeaders());
    assert.equal(broken.status, 404);
    assert.equal(broken.text, unknown.text);
    assert.equal(broken.text.includes('refund_owed'), false);
    assert.equal(broken.text.includes('pending_anchor'), false);
    plantTask('task-broken', tx, { receiptTrack: 'v13', pendingId });
    const unknownTx = await hit(`/receipt/by-tx?tx=0x${'c6'.repeat(32)}`, jsonHeaders(), { redirect: 'manual' });
    const hidden = await hit(`/receipt/by-tx?tx=0x${tx}`, jsonHeaders(), { redirect: 'manual' });
    assert.deepEqual(shape(hidden), shape(unknownTx));
    assert.equal(hidden.status, 404);
    writeFileSync(join(box.dir, 'pending-intake.json'), '{');
    const garbled = await hit(`/receipt/${pendingId}`, jsonHeaders());
    assert.equal(garbled.status, 404);
    assert.equal(garbled.text, unknown.text);
    const garbledTx = await hit(`/receipt/by-tx?tx=0x${tx}`, jsonHeaders(), { redirect: 'manual' });
    assert.equal(garbledTx.status, 404);
    assert.equal(garbledTx.headers.get('location'), null);
  } finally {
    getAIListener().activeTasks.delete('task-broken');
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('public claim guards return null and a retired id stays 410', async () => {
  const id = 'b8'.repeat(16);
  const retiredId = 'b9'.repeat(16);
  const badId = 'AB'.repeat(16);
  assert.equal(publicAnchorClaim({ pendingId: badId, state: 'pending_anchor' }, false), null);
  assert.equal(publicAnchorClaim({ pendingId: 'ab'.repeat(15), state: 'pending_anchor' }, false), null);
  const retiredRow = row({
    pendingId: retiredId,
    state: 'retired',
    retiredReason: 'legacy_receipt_exists',
    txHash: TX,
  });
  const retiredClaim = publicAnchorClaim(retiredRow, false);
  assert.equal(retiredClaim.kind, 'retired');
  assert.equal(retiredClaim.status, 410);
  assert.equal(retiredClaim.body.state, 'retired');
  assert.equal(Object.hasOwn(retiredClaim.body, 'receipt_url'), true);
  assert.equal(renderPublicAnchorPage(retiredClaim), null);
  assert.equal(publicAnchorClaim({ pendingId: id, state: 'retired' }, true).kind, 'retired');

  const pending = publicAnchorClaim(row({ pendingId: id, state: 'refund_owed' }), false);
  const anchored = publicAnchorClaim(row({ pendingId: id, state: 'pending_anchor' }), true);
  assert.equal(typeof renderPublicAnchorPage(pending), 'string');
  assert.equal(typeof renderPublicAnchorPage(anchored), 'string');
  assert.equal(renderPublicAnchorPage(null), null);
  assert.equal(renderPublicAnchorPage({ ...pending, kind: 'retired' }), null);
  assert.equal(renderPublicAnchorPage({
    ...pending,
    body: { ...pending.body, pending_id: badId },
    lines: [`ID ${badId}`, ...pending.lines.slice(1)],
  }), null);
  assert.equal(renderPublicAnchorPage({ ...pending, body: { ...pending.body, state: 'released' } }), null);
  assert.equal(renderPublicAnchorPage({ ...anchored, body: { ...anchored.body, state: 'pending_anchor' } }), null);
  assert.equal(renderPublicAnchorPage({ ...pending, lines: [`NO ${id}`, ...pending.lines.slice(1)] }), null);
  assert.equal(renderPublicAnchorPage({ ...pending, lines: [] }), null);
  assert.equal(renderPublicAnchorPage({ ...pending, lines: 'ID' }), null);
  assert.equal(renderPublicAnchorPage({ ...pending, lines: [pending.lines[0], null] }), null);

  const box = world();
  try {
    writeRows(box.dir, [retiredRow]);
    use(box);
    const json = await hit(`/receipt/${retiredId}`, jsonHeaders());
    const held = await hit(`/receipt/${retiredId}`, jsonHeaders({ 'x-payment': HOLDER }));
    const page = await hit(`/receipt/${retiredId}`, { accept: 'text/html' });
    assert.equal(json.status, 410);
    assert.equal(held.status, 410);
    assert.equal(json.body.state, 'retired');
    assert.equal(held.body.state, 'retired');
    assert.equal(Object.hasOwn(json.body, 'receipt_url'), true);
    assert.equal(Object.hasOwn(held.body, 'receipt_url'), true);
    assert.equal(page.status, 410);
    assert.equal(page.text, '<!doctype html><title>Chit402 receipt</title><p>state retired</p>');
    assert.equal(page.headers.get('content-security-policy'), PUBLIC_HTML_CSP);
    assert.equal((page.headers.get('content-security-policy') || '').includes("script-src 'self'"), false);
  } finally {
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('by-tx follows the ledger track when the task map has no row', async () => {
  const box = world();
  const txHidden = createHash('sha256').update('public-anchor-evicted-hidden').digest('hex');
  const txReleased = createHash('sha256').update('public-anchor-evicted-released').digest('hex');
  const txPlain = createHash('sha256').update('public-anchor-evicted-plain').digest('hex');
  const hiddenId = 'd1'.repeat(16);
  const releasedId = 'd2'.repeat(16);
  const planted = [];
  const ledger = httpApp.locals.__test.usageSettled;
  try {
    const releasedRow = row({ pendingId: releasedId, receiptId: 'f7'.repeat(16), epoch: 1 });
    writeRows(box.dir, [
      row({ pendingId: hiddenId, state: 'refund_owed' }),
      releasedRow,
    ]);
    box.store.epochs.set('1', {
      epoch: 1, released: true, hourStart: 0, size: 1,
      root: 'ab'.repeat(32), stateRoot: 'cd'.repeat(32),
    });
    box.store.receipts.set(releasedRow.receiptId, {
      id: releasedRow.receiptId, bookId: BOOK.id, epoch: 1, index: 0, line: releasedRow.line,
      proof: [], epochProof: '00'.repeat(32), paymentProof: '00'.repeat(32),
      saltedBook: '11'.repeat(32), slotKey: '22'.repeat(32), slotValue: '33'.repeat(32),
      slotProof: '44'.repeat(32),
    });
    use(box);
    const remember = (taskId, tx) => {
      const entry = {
        task_id: taskId,
        payment_ref: `base:0x${tx}`,
        receipt_track: 'v13',
        agent_id: 1,
        collected: true,
      };
      ledger._remember(entry, { persist: false, notify: false });
      planted.push(entry);
    };
    remember(hiddenId, txHidden);
    remember(releasedId, txReleased);
    remember('task-evicted-plain', txPlain);
    assert.equal(getAIListener().activeTasks.get(hiddenId), undefined);
    assert.equal(getAIListener().activeTasks.get(releasedId), undefined);
    assert.equal(getAIListener().activeTasks.get('task-evicted-plain'), undefined);
    const unknown = await hit(`/receipt/by-tx?tx=0x${createHash('sha256').update('public-anchor-evicted-unknown').digest('hex')}`, jsonHeaders(), { redirect: 'manual' });
    const hidden = await hit(`/receipt/by-tx?tx=0x${txHidden}`, jsonHeaders(), { redirect: 'manual' });
    const plain = await hit(`/receipt/by-tx?tx=0x${txPlain}`, jsonHeaders(), { redirect: 'manual' });
    assert.equal(hidden.status, 404);
    assert.equal(plain.status, 404);
    assert.deepEqual(shape(hidden), shape(unknown));
    assert.deepEqual(shape(plain), shape(unknown));
    assert.equal(hidden.headers.get('location'), null);
    assert.equal(plain.headers.get('location'), null);
    assert.equal(hidden.text.includes('track_orphan'), false);
    const released = await hit(`/receipt/by-tx?tx=0x${txReleased}`, jsonHeaders(), { redirect: 'manual' });
    assert.equal(released.status, 302);
    assert.match(released.headers.get('location') || '', new RegExp(`/receipt/${releasedId}$`));
    const releasedFmt = await hit(`/receipt/by-tx?tx=0x${txReleased}&format=json`, { accept: 'text/html' }, { redirect: 'manual' });
    assert.equal(releasedFmt.status, 302);
    assert.match(releasedFmt.headers.get('location') || '', new RegExp(`/receipt/${releasedId}(\\?|$)`));
  } finally {
    for (const entry of planted) ledger._forget(entry);
    setV13Runtime(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});
