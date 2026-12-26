/**
 * Public receipt card. T1–T17 from the receipt-page design review.
 * JSON shells, preimages, and inclusion bodies keep the stored xfuel- id.
 */
import { VERIFIER_MIN } from '../src/verifier-min.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import vm from 'node:vm';

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_DIR = join(mkdtempSync(join(tmpdir(), 'chit-receipt-shell-')), 'tasks');
delete process.env.RECEIPT_ANCHOR_PRIVATE_KEY;
delete process.env.SOLANA_ANCHOR_SECRET_KEY;
delete process.env.SOLANA_RPC_URL;

const { createApp } = await import('../src/server.js');
const { initAIListener, getAIListener } = await import('../src/ai-listener.js');
const { getReceiptMerkleTree, resetReceiptMerkleTree } = await import('../src/receipt-merkle.js');
const { normalizeTaskIdForLookup } = await import('../src/receipt.js');
const {
  toPublicShell,
  shellPreimageBytes,
  renderReceiptShellHtml,
  renderReceiptShortIdMissing,
  publicReceiptStatus,
  RECEIPT_HTML_CSP,
  PUBLIC_HTML_CSP,
} = await import('../src/receipt-shell.js');
const {
  RECEIPT_COPY_JS,
  canonicalShortReceiptId,
  receiptShareCopyUrl,
} = await import('../src/receipt-copy.js');
const {
  displayTaskIdForShare,
  shortReceiptIdForShare,
} = await import('../src/receipt-og-meta.js');
const { buildReceiptOgSvg, renderReceiptOgPng } = await import('../src/receipt-og.js');

const here = fileURLToPath(new URL('.', import.meta.url));
const UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const STORED = `xfuel-${UUID}`;
const DISPLAY = `chit-${UUID}`;
const SHORT = `chit-aaaaaaaa…`;
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TX = `0x${'ab'.repeat(32)}`;
const PAYEE = '0x23f713411c30BBd9A989c9cbC22EB0b55F7f7334';
const SOL_SIG = '5'.repeat(87);

const PAYER = '0xPRIVPAYER111111111111111111111111111111';
const MODEL = 'sentinel-model-qqqq';
const PROVIDER = 'sentinel-provider-qqqq';
const PROMPT = 'sentinel-prompt-qqqq';
const OUTPUT = 'sentinel-output-qqqq';
const MEMO = '"><script>alert(1)</script>';
const AGENT = 'sentinel-agent-998877';
const BOOK = 'orb_sentinel_book_qqqq';
const TOKENS = '42424242';

const NO_LOG = 'xfuel-bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const OR_ID = `openrouter-${'cd'.repeat(16)}`;
const OR_GEN = '"><img src=x onerror=alert(1)>';

let server;
let base;
let httpApp;
const planted = [];

function paidTask(taskId, extra = {}) {
  return {
    taskId,
    status: 'completed',
    createdAt: 1_790_962_201_000,
    updatedAt: 1_790_962_202_000,
    intent: {
      type: 'inference_request',
      paymentRail: 'usdc',
      paymentRef: `base:${TX}`,
      amount: '2000',
      modelId: MODEL,
      prompt: PROMPT,
      ...(extra.intent || {}),
    },
    meta: {
      payerWallet: PAYER,
      payTo: PAYEE,
      paymentAsset: BASE_USDC,
      provider: PROVIDER,
      chain: 'base',
      agentId: AGENT,
      memo: MEMO,
      book_id: BOOK,
      ...(extra.meta || {}),
    },
    result: {
      provider: PROVIDER,
      model: MODEL,
      output: OUTPUT,
      text: OUTPUT,
    },
    usage: { prompt_tokens: Number(TOKENS), completion_tokens: 7, total_tokens: Number(TOKENS) + 7 },
    book_id: BOOK,
    ...extra.top,
  };
}

before(async () => {
  resetReceiptMerkleTree();
  await initAIListener();
  const store = getAIListener().activeTasks;
  httpApp = await createApp();
  const tree = getReceiptMerkleTree();
  const put = (task) => {
    store.set(task.taskId, task);
    planted.push(task.taskId);
  };
  const main = paidTask(STORED);
  put(main);
  await tree.appendReceipt(STORED, 'row-shell-card', { publish: false });
  put(paidTask(NO_LOG, {
    intent: { paymentRef: `base:0x${'ef'.repeat(32)}` },
  }));
  put({
    taskId: OR_ID,
    status: 'completed',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    kind: 'openrouter_broadcast',
    intent: {
      type: 'openrouter_broadcast',
      paymentRail: 'reported',
      paymentRef: `openrouter:${BOOK}:${OR_GEN}`,
      amount: '460',
      model: MODEL,
    },
    meta: {
      paymentAsset: 'USD',
      provider: PROVIDER,
      payerWallet: PAYER,
      memo: MEMO,
      book_id: BOOK,
      agentId: AGENT,
    },
    result: { provider: PROVIDER, model: MODEL, output: OUTPUT },
    book_id: BOOK,
  });
  await new Promise((resolve) => {
    server = httpApp.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try {
    const store = getAIListener().activeTasks;
    for (const id of planted) store.delete(id);
  } catch { /* listener already down */ }
  resetReceiptMerkleTree();
});

async function fetchText(path, headers) {
  // Close each socket so a long later test cannot reuse an idle keep-alive.
  const res = await fetch(`${base}${path}`, {
    headers: { ...(headers || {}), connection: 'close' },
    redirect: 'manual',
  });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers, type: res.headers.get('content-type') || '' };
}

function rawGet(path, headers = {}) {
  const url = new URL(path, base);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        text: Buffer.concat(chunks).toString('utf8'),
        type: String(res.headers['content-type'] || ''),
        headers: {
          get(name) {
            const value = res.headers[name.toLowerCase()];
            return Array.isArray(value) ? value.join(', ') : (value || null);
          },
        },
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

function attributeValues(html) {
  const values = [];
  const tagRe = /<[^>]+>/g;
  let tag;
  while ((tag = tagRe.exec(html))) {
    const attrRe = /=\s*"([^"]*)"|=\s*'([^']*)'/g;
    let attr;
    const raw = tag[0];
    while ((attr = attrRe.exec(raw))) values.push(attr[1] ?? attr[2] ?? '');
    const stripped = raw.replace(/=\s*"[^"]*"/g, '=Q').replace(/=\s*'[^']*'/g, '=Q');
    if (stripped.includes('"') || stripped.includes("'")) {
      throw new Error(`broken attribute: ${raw}`);
    }
  }
  return values;
}

const COPY_SCRIPT = '<script src="/assets/receipt-copy.js"></script>';

function htmlWithoutCopyScript(html) {
  return String(html).split(COPY_SCRIPT).join('');
}

function svgTexts(svg) {
  return [...svg.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map((match) => match[1]
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"'));
}

test('T5 display id round-trips and leaves other families alone', () => {
  const families = [
    'xfuel-39af100b-23dd-4d86-a16b-4556ca6796af',
    'xfuel-job-board-77',
    'xfuel-assign-9',
    'foreign-x402-muy1hh8y',
    'openrouter-abcdef0123456789abcdef0123456789',
    'ingest-stamp-44',
  ];
  for (const id of families) {
    const shown = displayTaskIdForShare(id);
    assert.equal(normalizeTaskIdForLookup(shown), id, id);
    if (!id.startsWith('xfuel-')) assert.equal(shown, id);
    else assert.equal(shown, `chit-${id.slice(6)}`);
  }
});

test('T2 quote escape: attributes have no raw quotes and no script handlers', () => {
  const nasty = `"'<>&`;
  const shell = {
    receipt_id: nasty,
    payload_version: nasty,
    asset: nasty,
    chain: nasty,
    pay_to: nasty,
    amount_gross: nasty,
    amount_settled: nasty,
    payment_tx: nasty,
    issued_at: nasty,
    payer_wallet: PAYER,
    inclusion: {
      leaf_hash: nasty,
      proof: [nasty],
      signed_head: { root: nasty, tree_size: nasty, signature: `eyJ${nasty}.jws` },
    },
  };
  const html = renderReceiptShellHtml(shell, { publicBaseUrl: 'https://api.chit402.com' });
  for (const value of attributeValues(html)) {
    assert.equal(value.includes('"'), false, value);
    assert.equal(value.includes("'"), false, value);
  }
  assert.equal(htmlWithoutCopyScript(html).includes('<script'), false);
  assert.equal(html.includes('onerror='), false);
  assert.equal(html.includes('javascript:'), false);
  assert.equal(html.includes(PAYER), false);
  assert.equal(html.includes('eyJ'), false);
  assert.match(html, /&quot;&#39;&lt;&gt;&amp;/);
});

test('T11 tx links only for real base and solana refs', () => {
  const page = (chain, tx) => renderReceiptShellHtml({
    receipt_id: STORED,
    chain,
    payment_tx: tx,
    pay_to: PAYEE,
    asset: BASE_USDC,
    amount_gross: '2000',
    amount_settled: '2000',
  });
  const baseHtml = page('base', TX);
  assert.match(baseHtml, new RegExp(`href="https://basescan\\.org/tx/${TX}"`));
  assert.match(baseHtml, /rel="noopener noreferrer"/);
  const solHtml = page('solana', SOL_SIG);
  assert.match(solHtml, new RegExp(`href="https://solscan\\.io/tx/${SOL_SIG}"`));
  const devHtml = page('solana-devnet', SOL_SIG);
  assert.match(devHtml, new RegExp(`href="https://solscan\\.io/tx/${SOL_SIG}\\?cluster=devnet"`));
  assert.equal(devHtml.includes('/tx/?cluster'), false);
  assert.equal(devHtml.includes('Solana Devnet'), true);
  for (const [chain, tx] of [
    ['base', 'javascript:alert(1)'],
    ['base', '"><img'],
    ['base', 'not-a-hash'],
    ['solana', TX],
    ['openrouter', TX],
    ['reported', SOL_SIG],
  ]) {
    const html = page(chain, tx);
    assert.equal(html.includes('basescan.org'), false, `${chain} ${tx}`);
    assert.equal(html.includes('solscan.io'), false, `${chain} ${tx}`);
    assert.equal(html.includes('javascript:'), false, chain);
  }
});

test('T12 USDC label and matches tick follow the shell', () => {
  const page = (overrides) => renderReceiptShellHtml({
    receipt_id: STORED,
    chain: 'base',
    asset: BASE_USDC,
    amount_gross: '2000',
    amount_settled: '2000',
    payment_tx: TX,
    ...overrides,
  });
  const known = page();
  assert.match(known, /\$0\.002 USDC/);
  assert.match(known, /<span class="k">Amount<\/span>/);
  assert.match(known, /<span class="k">Paid to<\/span>/);
  assert.match(known, /<span class="k">Date<\/span>/);
  assert.match(known, /<span class="k">Status<\/span>/);
  assert.match(known, /2000 \(6 dp\) matches/);
  const sepolia = page({ chain: 'base-sepolia', asset: BASE_SEPOLIA_USDC });
  assert.match(sepolia, /\$0\.002 USDC/);
  const solana = page({ chain: 'solana', asset: SOLANA_USDC, payment_tx: SOL_SIG });
  assert.match(solana, /\$0\.002 USDC/);
  const wrongChain = page({ chain: 'solana', asset: BASE_USDC, payment_tx: SOL_SIG });
  assert.equal(wrongChain.includes('$0.002'), false);
  assert.match(wrongChain, />2000</);
  const unknown = page({ asset: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' });
  assert.equal(unknown.includes('$0.002'), false);
  assert.equal(unknown.includes('>USDC<'), false);
  assert.match(unknown, />2000</);
  assert.match(unknown, /0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef/);
  assert.match(unknown, /2000 \(6 dp\) matches|2000 matches/);
  const uneven = page({ amount_settled: '1990' });
  assert.equal(uneven.includes('✓'), false);
  assert.match(uneven, /Amounts do not match/);
  const open = page({
    chain: null,
    asset: 'USD',
    amount_gross: '460',
    amount_settled: null,
    payment_tx: OR_GEN,
    pay_to: PAYEE,
  });
  assert.match(open, /not settled by Chit402/);
  assert.equal(open.includes('✓'), false);
  assert.equal(open.includes('USDC'), false);
  assert.equal(open.includes('basescan'), false);
});

test('T1 route HTML hides private sentinels for every HTML accept', async () => {
  const probes = [
    await fetchText(`/receipt/${DISPLAY}`, { accept: 'text/html' }),
    await fetchText(`/receipt/${DISPLAY}`, { accept: '*/*' }),
    rawGet(`/receipt/${DISPLAY}`),
    await fetchText(`/receipt/${DISPLAY}`, { accept: 'application/xml' }),
  ];
  for (const pending of probes) {
    const res = await pending;
    assert.equal(res.status, 200, res.text.slice(0, 180));
    assert.match(res.type, /html/);
    for (const secret of [PAYER, MODEL, PROVIDER, PROMPT, OUTPUT, MEMO, AGENT, BOOK, TOKENS, 'eyJ']) {
      assert.equal(res.text.includes(secret), false, `leaked ${secret}`);
    }
    assert.equal(htmlWithoutCopyScript(res.text).includes('<script'), false);
    assert.equal(res.text.includes('jws'), false);
    assert.doesNotMatch(res.text, /verified/i);
  }
});

test('T3 host header cannot set canonical, og:url, or og:image', () => {
  const gatewayDir = join(here, '..');
  const dir = mkdtempSync(join(tmpdir(), 'chit-host-'));
  const script = join(dir, 'host.mjs');
  writeFileSync(script, `
    import net from 'node:net';
    import { createApp } from ${JSON.stringify(join(gatewayDir, 'src/server.js'))};
    import { initAIListener, getAIListener } from ${JSON.stringify(join(gatewayDir, 'src/ai-listener.js'))};
    import { resetReceiptMerkleTree } from ${JSON.stringify(join(gatewayDir, 'src/receipt-merkle.js'))};
    const id = ${JSON.stringify(STORED)};
    resetReceiptMerkleTree();
    await initAIListener();
    const app = await createApp();
    getAIListener().activeTasks.set(id, {
      taskId: id,
      status: 'completed',
      createdAt: 1790962201000,
      intent: { type: 'inference_request', paymentRail: 'usdc', paymentRef: 'base:${TX}', amount: '2000' },
      meta: { chain: 'base', paymentAsset: ${JSON.stringify(BASE_USDC)}, payTo: ${JSON.stringify(PAYEE)} },
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    function raw(host) {
      return new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(
            'GET /receipt/${DISPLAY} HTTP/1.1\\r\\n' +
            'Host: ' + host + '\\r\\n' +
            'Accept: text/html\\r\\n' +
            'Connection: close\\r\\n\\r\\n'
          );
        });
        const chunks = [];
        sock.on('data', (chunk) => chunks.push(chunk));
        sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        sock.on('error', reject);
      });
    }
    const hosts = ['api.chit402.com:1" data-x="', 'api.chit402.com:443@evil.example'];
    const out = {};
    for (const host of hosts) out[host] = await raw(host);
    console.log('T3_JSON ' + JSON.stringify(out));
    server.close();
    process.exit(0);
  `);
  const run = spawnSync(process.execPath, [script], {
    cwd: gatewayDir,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      PUBLIC_BASE_URL: 'https://api.chit402.com',
      PUBLIC_HOSTS: 'api.chit402.com,api.xfuel.app',
      HUB_CATALOG_OFFLINE: 'true',
      NODE_ENV: 'test',
      // Own store: the parent process already sealed issuer history with its key.
      TASK_STORE_DIR: join(mkdtempSync(join(tmpdir(), 'chit-host-store-')), 'tasks'),
      RECEIPT_ANCHOR_PRIVATE_KEY: '',
      SOLANA_ANCHOR_SECRET_KEY: '',
      SOLANA_RPC_URL: '',
    },
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const line = run.stdout.split('\n').find((row) => row.startsWith('T3_JSON '));
  assert.ok(line, run.stdout.slice(0, 500));
  const bodies = JSON.parse(line.slice('T3_JSON '.length));
  for (const raw of Object.values(bodies)) {
    assert.match(raw, /^HTTP\/1\.1 200/);
    const html = raw.slice(raw.indexOf('\r\n\r\n') + 4);
    const canonical = html.match(/rel="canonical" href="([^"]*)"/)[1];
    const ogUrl = html.match(/property="og:url" content\s*=\s*"([^"]*)"/)[1];
    const ogImage = html.match(/property="og:image" content\s*=\s*"([^"]*)"/)[1];
    for (const value of [canonical, ogUrl, ogImage]) {
      assert.ok(value.startsWith('https://api.chit402.com/'), value);
      assert.equal(value.includes('evil.example'), false, value);
      assert.equal(value.includes('data-x'), false, value);
    }
    assert.equal(ogUrl, canonical);
    assert.equal(ogImage, `${canonical}/og.png`);
  }
});

test('T4 one canonical body for xfuel, chit, trailing slash, and junk format', async () => {
  const paths = [
    `/receipt/${STORED}`,
    `/receipt/${DISPLAY}`,
    `/receipt/${DISPLAY}/`,
    `/receipt/${DISPLAY}?format=junk`,
  ];
  const bodies = [];
  for (const path of paths) {
    const res = await fetchText(path, { accept: 'text/html' });
    assert.equal(res.status, 200, `${path} ${res.text.slice(0, 160)}`);
    assert.match(res.type, /html/);
    bodies.push(res.text);
  }
  assert.equal(bodies[1], bodies[0]);
  assert.equal(bodies[2], bodies[0]);
  assert.equal(bodies[3], bodies[0]);
  assert.match(bodies[0], new RegExp(`rel="canonical" href="/receipt/${DISPLAY}"`));
  assert.match(bodies[0], new RegExp(`property="og:url" content\\s*=\\s*"/receipt/${DISPLAY}"`));
});

test('T6 full chit id is on the page and xfuel stays in the technical proof drawer', async () => {
  const res = await fetchText(`/receipt/${DISPLAY}`);
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(`<div class="id">${DISPLAY}</div>`));
  assert.match(res.text, new RegExp(`<title>Chit402 receipt · ${SHORT}</title>`));
  assert.match(res.text, new RegExp(`property="og:title" content\\s*=\\s*"Chit402 receipt · ${SHORT}"`));
  assert.match(res.text, /<details class="proof">/);
  assert.match(res.text, /Technical proof/);
  const drawer = res.text.slice(res.text.indexOf('<details class="proof">'));
  const above = res.text.slice(0, res.text.indexOf('<details class="proof">'));
  assert.match(drawer, new RegExp(`Signed id</span><span class="v">${STORED}</span>`));
  assert.match(drawer, new RegExp(`href="/v1/receipts/${STORED}/inclusion(?:\\?tree_size=\\d+)?"`));
  assert.equal(above.includes(STORED), false);
  assert.equal(above.includes('xfuel-'), false);
  assert.equal(above.includes('Signed id'), false);
  assert.equal(shortReceiptIdForShare(STORED), SHORT);
  const withoutTitles = above
    .replace(/<title>[^<]*<\/title>/, '')
    .replace(/property="og:title" content\s*=\s*"[^"]*"/, '');
  assert.equal(withoutTitles.includes(SHORT), false);
  assert.doesNotMatch(res.text, /verified/i);
});

test('T7 shell and preimage bytes match the golden captures', async () => {
  const dir = join(here, 'fixtures/receipt-shell');
  for (const name of ['chit-39af100b', 'chit-1ebc5616']) {
    const receipt = JSON.parse(readFileSync(join(fileURLToPath(new URL('../../../packages/verify/test/fixtures/public/', import.meta.url)), `${name}.json`), 'utf8'));
    const shell = toPublicShell(receipt);
    assert.equal(shell.receipt_id.startsWith('xfuel-'), true);
    assert.equal(Object.hasOwn(shell, 'display_id'), false);
    assert.equal(JSON.stringify(shell), readFileSync(join(dir, `${name}.shell.json`), 'utf8'));
    assert.equal(shellPreimageBytes(shell).toString('utf8'), readFileSync(join(dir, `${name}.preimage.json`), 'utf8'));
  }
  const xfuel = await fetchText(`/receipt/${STORED}/preimage`);
  const chit = await fetchText(`/receipt/${DISPLAY}/preimage`);
  assert.equal(xfuel.status, 200, xfuel.text.slice(0, 180));
  assert.equal(chit.text, xfuel.text);
  const doc = JSON.parse(xfuel.text);
  assert.equal(doc.receipt_id, STORED);
  assert.equal(doc.task_id, STORED);
  assert.equal(Object.hasOwn(doc, 'display_id'), false);
  assert.equal(xfuel.text.includes('display_id'), false);
  const json = await fetchText(`/receipt/${DISPLAY}?format=json`);
  const body = JSON.parse(json.text);
  assert.equal(body.receipt_id, STORED);
  assert.equal(body.task_id, STORED);
  assert.equal(Object.hasOwn(body, 'display_id'), false);
  const { verifier_min: _min, ...rest } = body;
  assert.equal(JSON.stringify(rest).includes('display_id'), false);
});

test('T8 chit inclusion matches xfuel bytes, and T8b does not guess', async () => {
  const xfuel = await fetchText(`/v1/receipts/${STORED}/inclusion`);
  const chit = await fetchText(`/v1/receipts/${DISPLAY}/inclusion`);
  assert.equal(xfuel.status, 200, xfuel.text.slice(0, 180));
  assert.equal(chit.status, 200, chit.text.slice(0, 180));
  const strip = (text) => text.replace(/"verified_at":"[^"]*"/g, '"verified_at":"*"');
  assert.equal(strip(chit.text), strip(xfuel.text));
  assert.equal(JSON.parse(chit.text).task_id, STORED);
  assert.equal(Object.hasOwn(JSON.parse(chit.text), 'display_id'), false);
  const upperUuid = UUID.toUpperCase();
  const misses = [
    `CHIT-${UUID}`,
    `Chit-${UUID}`,
    `chit-${upperUuid}`,
    'chit-aaaaaaaa',
    'chit-00000000-0000-4000-8000-000000000000',
  ];
  for (const id of misses) {
    const res = await fetchText(`/v1/receipts/${encodeURIComponent(id)}/inclusion`);
    assert.equal(res.status, 404, id);
    assert.equal(res.text, '{"error":"not_in_tree"}', `${id} ${res.text}`);
  }
});

test('T9 a receipt with no log entry does not print an empty leaf', async () => {
  const res = await fetchText(`/receipt/chit-${NO_LOG.slice(6)}`);
  assert.equal(res.status, 200, res.text.slice(0, 160));
  assert.match(res.text, /Not in the log yet/);
  assert.equal(res.text.includes('Log leaf'), false);
  assert.equal(res.text.includes('Tree root'), false);
  assert.equal(res.text.includes('/inclusion'), false);
  assert.equal(res.text.includes('>null<'), false);
  assert.equal(res.text.includes('undefined'), false);
});

test('T10 OpenRouter HTML drops the book ref, the generation text, and USDC', async () => {
  const html = await fetchText(`/receipt/${OR_ID}`);
  assert.equal(html.status, 200, html.text.slice(0, 180));
  assert.equal(html.text.includes('orb_'), false);
  assert.equal(html.text.includes('onerror'), false);
  assert.equal(html.text.includes('basescan'), false);
  assert.equal(html.text.includes('solscan'), false);
  assert.equal(html.text.includes('✓'), false);
  assert.equal(html.text.includes('USDC'), false);
  assert.match(html.text, /not settled by Chit402/);
  assert.equal(html.text.includes(PAYER), false);
  assert.equal(html.text.includes(MODEL), false);
  const json = JSON.parse((await fetchText(`/receipt/${OR_ID}?format=json`)).text);
  assert.equal(json.receipt_id, OR_ID);
  assert.ok(String(json.payment_tx).includes('onerror'));
  assert.equal(Object.hasOwn(json, 'display_id'), false);
});

test('T13 HTML has no script, CSP is HTML-only, and cache headers stay', async () => {
  const html = await fetchText(`/receipt/${DISPLAY}`, { accept: 'text/html' });
  const star = await fetchText(`/receipt/${DISPLAY}`, { accept: '*/*' });
  const json = await fetchText(`/receipt/${DISPLAY}?format=json`, { accept: 'text/html' });
  assert.match(html.type, /html/);
  assert.match(html.text, /<script src="\/assets\/receipt-copy.js"><\/script>/);
  assert.equal(htmlWithoutCopyScript(html.text).includes('<script'), false);
  assert.equal(html.text.includes('onerror='), false);
  assert.doesNotMatch(html.text, /on\w+=/);
  assert.equal(html.headers.get('content-security-policy'), RECEIPT_HTML_CSP);
  assert.match(RECEIPT_HTML_CSP, /script-src 'self'/);
  assert.equal(RECEIPT_HTML_CSP.includes("script-src 'unsafe-inline'"), false);
  assert.equal(star.headers.get('content-security-policy'), RECEIPT_HTML_CSP);
  assert.equal(json.headers.get('content-security-policy'), null);
  assert.equal(json.text.includes('<script'), false);
  for (const res of [html, star, json]) {
    const cache = res.headers.get('cache-control') || '';
    assert.match(cache, /private/);
    assert.match(cache, /no-store/);
    assert.match(res.headers.get('vary') || '', /accept/i);
  }
  assert.equal(html.text.includes('fonts.googleapis'), false);
  assert.equal(html.text.includes('rel="stylesheet"'), false);
  assert.match(html.text, /name="referrer" content\s*=\s*"no-referrer"/);
});

test('T14 og card does not uppercase USDC and caps every line', async () => {
  const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('../../../packages/verify/test/fixtures/public/chit-39af100b.json', import.meta.url)), 'utf8'));
  const svg = buildReceiptOgSvg(fixture);
  assert.equal(svg.includes('0X833589'), false);
  assert.equal(svg.includes('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), false);
  const huge = 'Z'.repeat(300);
  const hostile = {
    task_id: `xfuel-${huge}`,
    payment: {
      rail: huge,
      gross_amount: '9'.repeat(20),
      asset: `0x${'ab'.repeat(150)}`,
      ref: `base:0x${'cd'.repeat(32)}`,
      collected: true,
    },
    route: { model: `model-${huge}`, provider: `provider-${huge}` },
    caller_binding: { payer_wallet: `payer-${huge}` },
    book_id: `orb_${huge}`,
  };
  const capped = buildReceiptOgSvg(hostile);
  const lines = svgTexts(capped);
  assert.ok(lines.length >= 4);
  assert.ok(lines[1].length <= 28, lines[1]);
  assert.ok(lines[2].length <= 60, lines[2]);
  assert.ok(lines[3].length <= 56, lines[3]);
  for (const line of lines) assert.ok(line.length <= 60, line);
  await renderReceiptOgPng(fixture);
  const started = performance.now();
  const png = await renderReceiptOgPng(hostile);
  assert.ok(performance.now() - started < 500, 'og render');
  assert.ok(png.length > 100);
});

test('T15 og text does not include payer, model, provider, or book', () => {
  const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('../../../packages/verify/test/fixtures/public/chit-39af100b.json', import.meta.url)), 'utf8'));
  const svg = buildReceiptOgSvg(fixture);
  for (const secret of [
    fixture.caller_binding.payer_wallet,
    fixture.route.model,
    fixture.route.provider,
    'orb_',
  ]) {
    assert.equal(svg.includes(secret), false, secret);
  }
  const huge = 'Z'.repeat(40);
  const hostile = buildReceiptOgSvg({
    task_id: 'xfuel-og-privacy',
    payment: { rail: 'usdc', gross_amount: '2000', asset: BASE_USDC, ref: `base:${TX}`, collected: true },
    route: { model: `model-${huge}`, provider: `provider-${huge}` },
    caller_binding: { payer_wallet: `payer-${huge}` },
    book_id: `orb_${huge}`,
  });
  assert.equal(hostile.includes(`model-${huge}`), false);
  assert.equal(hostile.includes(`provider-${huge}`), false);
  assert.equal(hostile.includes(`payer-${huge}`), false);
  assert.equal(hostile.includes('orb_'), false);
});

test('T16 unknown ids return a generic not-found page', async () => {
  const longId = `ECHO_ME_SENTINEL${'x'.repeat(6000)}`;
  const probes = [
    '/receipt/%3Cscript%3E',
    `/receipt/${encodeURIComponent(longId)}`,
  ];
  for (const path of probes) {
    const res = await fetchText(path);
    assert.equal(res.status, 404, `${path} ${res.status}`);
    assert.match(res.text, /Not found/);
    assert.equal(res.text.includes('<script'), false, path);
    assert.equal(res.text.includes('ECHO_ME_SENTINEL'), false, path);
    assert.equal(res.text.includes('39af100b'), false, path);
  }
  const short = await fetchText('/receipt/chit-39af100b');
  assert.equal(short.status, 404);
  assert.match(short.text, /Receipt not found/);
  assert.match(short.text, /https:\/\/www\.chit402\.com\/check/);
  assert.equal(short.text.toLowerCase().includes('<script'), false);
  assert.match(short.text, /<meta name="referrer" content\s*=\s*"no-referrer" \/>/);
  assert.equal(short.text.includes('39af100b'), false);
  assert.equal(short.headers.get('content-security-policy'), PUBLIC_HTML_CSP);
  assert.equal((short.headers.get('content-security-policy') || '').includes("script-src 'self'"), false);
  assert.match(short.headers.get('cache-control') || '', /no-store/);
  const shortJson = await fetchText('/receipt/chit-39af100b?format=json');
  assert.equal(shortJson.status, 404);
  assert.deepEqual(JSON.parse(shortJson.text), { error: 'not_found' });
});

test('T17 verifier accepts the public shell as INCLUDED_SHELL', () => {
  const verifyDir = fileURLToPath(new URL('../../../packages/verify/', import.meta.url));
  const built = spawnSync('npm', ['run', 'build'], { cwd: verifyDir, encoding: 'utf8', timeout: 60000 });
  assert.equal(built.status, 0, built.stderr);
  const receipt = JSON.parse(readFileSync(fileURLToPath(new URL('../../../packages/verify/test/fixtures/public/chit-39af100b.json', import.meta.url)), 'utf8'));
  const shell = toPublicShell(receipt);
  shell.verifier_min = VERIFIER_MIN;
  const dir = mkdtempSync(join(tmpdir(), 'chit-shell-'));
  const file = join(dir, 'shell.json');
  writeFileSync(file, JSON.stringify(shell));
  const cli = join(verifyDir, 'dist/cli.js');
  const run = spawnSync(process.execPath, [cli, file, '--accept-shell'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stderr, /removed in 0\.4: a shell is not a verified payment/);
  assert.doesNotMatch(`${run.stdout}\n${run.stderr}`, /INCLUDED_SHELL/);
  const plain = spawnSync(process.execPath, [cli, file], { encoding: 'utf8', timeout: 15000 });
  assert.equal(plain.status, 2, `${plain.stdout}\n${plain.stderr}`);
  assert.match(plain.stdout, /COULD_NOT_CHECK/);
  assert.doesNotMatch(plain.stdout, /INCLUDED_SHELL/);
  assert.doesNotMatch(plain.stdout, /^VERIFIED\n/);
});

test('T18 shell technical proof points at the primary verifier package', () => {
  const receipt = JSON.parse(readFileSync(fileURLToPath(new URL('../../../packages/verify/test/fixtures/public/chit-39af100b.json', import.meta.url)), 'utf8'));
  const shell = toPublicShell(receipt);
  const html = renderReceiptShellHtml(shell, { publicBaseUrl: 'https://api.chit402.com' });
  const drawer = html.slice(html.indexOf('<details class="proof">'));
  const above = html.slice(0, html.indexOf('<details class="proof">'));
  assert.ok(drawer.includes(`Check it with chit402-verify ${VERIFIER_MIN} or later: <code>run npx chit402-verify@latest</code>.`), 'drawer names the advisory minimum');
  assert.match(drawer, /npx chit402-verify@latest https:\/\/api\.chit402\.com\/receipt\/chit-39af100b-23dd-4d86-a16b-4556ca6796af/);
  assert.doesNotMatch(html, /0\.4\.2 or later/);
  assert.doesNotMatch(above, /only it can verify/);
  assert.doesNotMatch(html, /Unsigned shell/);
  assert.doesNotMatch(html, /@xfuel\/verify<\/code> 0\.3\.5 or later/);
});

// Pre-attestation copy. Copy only: none of these change a verdict.
const preShellReceipt = () => JSON.parse(readFileSync(fileURLToPath(new URL('../../../packages/verify/test/fixtures/public/chit-39af100b.json', import.meta.url)), 'utf8'));
const { PRE_ATTESTATION_NOTE, isPreAttestationBaseShell } = await import('../src/receipt-shell.js');

test('T19 a Base shell with no attestation on record says it was issued without a public attestation', () => {
  const shell = toPublicShell(preShellReceipt());
  assert.equal(shell.chain, 'base');
  const html = renderReceiptShellHtml(shell, { noAttestation: true });
  assert.ok(html.includes(`<p class="note">${PRE_ATTESTATION_NOTE.replace(/'/g, '&#39;')}</p>`) || html.includes(PRE_ATTESTATION_NOTE), 'pre-attestation note shown');
  assert.match(html, /Issued without a public attestation\./);
  assert.doesNotMatch(html, /only it can verify/);
  assert.doesNotMatch(html, /Public attestation/);
  assert.doesNotMatch(html, /VERIFIED/);
});

test('T20 without the server lookup the generic note stays (flag off, or attestation withheld)', () => {
  const shell = toPublicShell(preShellReceipt());
  for (const opts of [undefined, {}, { noAttestation: false }, { noAttestation: 'true' }, { noAttestation: 1 }]) {
    const html = renderReceiptShellHtml(shell, opts);
    assert.match(html, /chit402-verify/);
    assert.doesNotMatch(html, /Issued without a public attestation/);
    assert.doesNotMatch(html.slice(0, html.indexOf('<details class="proof">')), /not signed/);
  }
});

test('T21 attested and pending shells keep their copy even if noAttestation is passed', () => {
  for (const att of [{ jws: 'eyJhbGciOiJFUzI1NiJ9.e30.sig' }, { status: 'pending' }]) {
    const shell = { ...toPublicShell(preShellReceipt()), public_attestation: att };
    const html = renderReceiptShellHtml(shell, { noAttestation: true });
    assert.doesNotMatch(html, /Issued without a public attestation/);
    assert.match(html, /chit402-verify/);
    assert.match(html, /Public attestation/);
  }
});

test('T22 non-Base chains, signed shells, and non-shells never get the pre-attestation note', () => {
  const base = toPublicShell(preShellReceipt());
  for (const chain of ['solana', 'base-sepolia', '', null, 'BASE']) {
    const html = renderReceiptShellHtml({ ...base, chain }, { noAttestation: true });
    assert.doesNotMatch(html, /Issued without a public attestation/, String(chain));
  }
  assert.equal(isPreAttestationBaseShell({ ...base, issuer_signature: 'x' }, null, true), false);
  assert.equal(isPreAttestationBaseShell({ ...base, unsigned: false }, null, true), false);
  assert.equal(isPreAttestationBaseShell({ ...base, schema: 'other' }, null, true), false);
  assert.equal(isPreAttestationBaseShell(Object.create({ chain: 'base', unsigned: true, schema: base.schema }), null, true), false);
  assert.equal(isPreAttestationBaseShell(base, null, true), true);
});

test('T23 pre-attestation page leaks nothing beyond the public card', () => {
  const receipt = preShellReceipt();
  const SENT = ['SENTINEL_PROMPT_9f1', 'sk-live-SENTINEL', 'sentinel@example.invalid', '0xSENTINELWALLET'];
  receipt.output = { text: SENT[0] };
  receipt.caller_binding = { email: SENT[2], wallet: SENT[3] };
  receipt.route = { key: SENT[1] };
  const shell = toPublicShell(receipt);
  const html = renderReceiptShellHtml(shell, { noAttestation: true });
  assert.match(html, /Issued without a public attestation/);
  for (const s of SENT) assert.ok(!html.includes(s), `leaked ${s}`);
  for (const k of ['caller_binding', 'provider_cogs', 'issuer_signature', 'claim_id', 'fulfillment', 'tolerance']) assert.ok(!html.includes(k), `field ${k}`);
});

test('T24 failed and skipped attestation rows serve as none, so the page gets the no-attestation note', async () => {
  const { PublicAttestationStore } = await import('../src/public-attestation-store.js');
  for (const state of ['failed', 'skipped']) {
    const fake = { pending: new Map(), cache: new Map(), _cacheSet(k, v) { this.cache.set(k, v); }, async _readDone() { return { state, reason: 'x' }; } };
    assert.equal(await PublicAttestationStore.prototype.servedAttestation.call(fake, 'chit-x'), null, state);
  }
  // A signed row with no JWS string is served as none too.
  for (const done of [{ state: 'signed' }, { state: 'signed', jws: null }, { state: 'signed', jws: 42 }]) {
    const fake = { pending: new Map(), cache: new Map(), _cacheSet(k, v) { this.cache.set(k, v); }, async _readDone() { return done; } };
    assert.equal(await PublicAttestationStore.prototype.servedAttestation.call(fake, 'chit-x'), null, JSON.stringify(done));
  }
  const html = renderReceiptShellHtml(toPublicShell(preShellReceipt()), { noAttestation: true });
  assert.match(html, /Issued without a public attestation\./);
});

// Pre-log note: Base receipts issued before the public log began.
const { PRE_LOG_NOTE, PRE_LOG_NOTE_SOLANA, PUBLIC_LOG_START, isPreLogBaseShell, preLogNoteFor, withPreLogNote } = await import('../src/receipt-shell.js');
const preLogReceipt = () => JSON.parse(readFileSync(fileURLToPath(new URL('../../../packages/verify/test/fixtures/chit-5d775d12.v7.json', import.meta.url)), 'utf8'));

test('T30 a pre-log Base receipt gets the pre-log note on the page and in the JSON', () => {
  const shell = toPublicShell(preLogReceipt());
  assert.equal(shell.chain, 'base');
  assert.equal(shell.inclusion.leaf_hash, null);
  assert.ok(Date.parse(shell.issued_at) < Date.parse(PUBLIC_LOG_START));
  assert.equal(isPreLogBaseShell(shell), true);
  const html = renderReceiptShellHtml(shell, { noAttestation: true });
  assert.ok(html.includes(`<p class="note">${PRE_LOG_NOTE}</p>`), 'page shows the exact note');
  assert.doesNotMatch(html, /Issued without a public attestation/, 'attestation note does not promise a log check');
  const body = withPreLogNote(shell);
  assert.equal(body.log_note, PRE_LOG_NOTE, 'JSON carries the same text');
  assert.equal('log_note' in shell, false, 'shell object itself is unchanged');
});

test('T31 the pre-log note text is plain and makes no green claim', () => {
  for (const note of [PRE_LOG_NOTE, PRE_LOG_NOTE_SOLANA]) {
    assert.match(note, /^Issued before the public log began on Oct 2, 2026\./);
    assert.match(note, /NOT_IN_LOG \(exit 1\)/);
    assert.doesNotMatch(note, /\u2014|VERIFIED|verifies|still verif/);
  }
  assert.match(PRE_LOG_NOTE, /payment tx on Base\./);
  assert.match(PRE_LOG_NOTE_SOLANA, /payment tx on Solana\./);
  assert.doesNotMatch(PRE_LOG_NOTE_SOLANA, /\bBase\b/);
  assert.equal(PUBLIC_LOG_START, '2026-10-02T17:30:00.000Z');
});

test('T32 logged receipts and later receipts never get the pre-log note', () => {
  const pre = toPublicShell(preLogReceipt());
  const logged = { ...pre, inclusion: { ...pre.inclusion, leaf_hash: 'ab'.repeat(32) } };
  assert.equal(isPreLogBaseShell(logged), false);
  assert.ok(!renderReceiptShellHtml(logged, {}).includes(PRE_LOG_NOTE));
  assert.equal('log_note' in withPreLogNote(logged), false);
  const after = toPublicShell(preShellReceipt()); // chit-39af100b, Oct 2, first logged receipt
  assert.equal(isPreLogBaseShell(after), false);
  assert.ok(!renderReceiptShellHtml(after, { noAttestation: true }).includes(PRE_LOG_NOTE));
  for (const chain of ['base-sepolia', 'solana-devnet', 'nano', null]) assert.equal(isPreLogBaseShell({ ...pre, chain }), false, String(chain));
  assert.equal(preLogNoteFor({ ...pre, chain: 'solana' }), PRE_LOG_NOTE_SOLANA);
  assert.equal(isPreLogBaseShell({ ...pre, issued_at: null }), false);
  assert.equal(isPreLogBaseShell({ ...pre, issued_at: 'not a date' }), false);
  assert.equal(isPreLogBaseShell({ ...pre, issued_at: PUBLIC_LOG_START }), false);
});

test('T33 the server sends the pre-log note through the public shell JSON', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/server.js', import.meta.url)), 'utf8');
  assert.match(src, /res\.json\(withVerifierAdvisory\(withPreLogNote\(shell, \{ attestationWithheld \}\)\)\)/);
});

test('T34 #609 review: only log-checked ids get the note; foreign and register rows are exit 2', () => {
  const pre = toPublicShell(preLogReceipt());
  assert.equal(preLogNoteFor(pre), PRE_LOG_NOTE);
  // chit402-verify 0.4.10 gives exit 2 signed_receipt_unavailable for these, not exit 1 not_in_log.
  for (const id of ['foreign-x402-muq262x0-1467b076fc62', 'foreign-x402-muq264r9-69896464bb19', 'register-f79c8294773597c843c5acc5bdc8b01f', null, '']) {
    const shell = { ...pre, task_id: id, issued_at: '2026-10-01T21:40:00.000Z' };
    assert.equal(preLogNoteFor(shell), null, String(id));
    assert.equal('log_note' in withPreLogNote(shell), false, String(id));
    assert.ok(!renderReceiptShellHtml(shell, {}).includes(PRE_LOG_NOTE), String(id));
  }
  assert.equal(preLogNoteFor({ ...pre, task_id: pre.task_id.replace(/^xfuel-/, 'chit-') }), PRE_LOG_NOTE);
});

test('T35 #609 review: attested, pending and withheld attestations get no pre-log note', () => {
  const pre = toPublicShell(preLogReceipt());
  for (const att of [{ jws: 'a.b.c' }, { status: 'pending' }]) {
    const shell = { ...pre, public_attestation: att };
    assert.equal(preLogNoteFor(shell), null, JSON.stringify(att));
    assert.equal('log_note' in withPreLogNote(shell), false);
    assert.ok(!renderReceiptShellHtml(shell, {}).includes(PRE_LOG_NOTE));
  }
  assert.equal(preLogNoteFor(pre, { attestationWithheld: true }), null);
  assert.equal('log_note' in withPreLogNote(pre, { attestationWithheld: true }), false);
  assert.ok(!renderReceiptShellHtml(pre, { attestationWithheld: true }).includes(PRE_LOG_NOTE));
  assert.ok(renderReceiptShellHtml(pre, {}).includes(PRE_LOG_NOTE), 'control: same shell, no attestation, gets the note');
});

test('T36 human-first card keeps forensic fields inside Technical proof', async () => {
  const res = await fetchText(`/receipt/${DISPLAY}`, { accept: 'text/html' });
  assert.equal(res.status, 200, res.text.slice(0, 180));
  const html = res.text;
  const cut = html.indexOf('<details class="proof">');
  assert.ok(cut > 0, 'technical proof drawer');
  const above = html.slice(0, cut);
  const drawer = html.slice(cut);
  assert.doesNotMatch(above, /Unsigned shell/i);
  assert.doesNotMatch(html, /UNSIGNED SHELL/);
  assert.doesNotMatch(above, /only it can verify/);
  assert.doesNotMatch(html, /\u2014/);
  assert.match(above, /Recorded in the public log, amounts match/);
  assert.match(above, /<span class="k">Amount<\/span><span class="v">\$0\.002 USDC<\/span>/);
  assert.match(above, /<span class="k">Paid to<\/span><span class="v">Chit402<\/span>/);
  assert.match(above, /<span class="k">Date<\/span>/);
  assert.match(above, /<span class="k">Status<\/span><span class="v">Recorded, amount matches<\/span>/);
  assert.match(above, new RegExp(`href="https://www\\.chit402\\.com/check\\?id=${DISPLAY}"`));
  assert.match(above, />Check this receipt</);
  assert.match(above, /data-copy-url="https:\/\/www\.chit402\.com\/r\/chit-aaaaaaaa"/);
  assert.match(above, />Copy link</);
  assert.match(above, />Receipt JSON</);
  assert.equal(above.includes('Receipt link'), false);
  assert.match(above, /<svg aria-hidden="true"/);
  assert.match(above, /class="status status-ok"/);
  assert.equal(above.includes('Download JSON'), false);
  assert.equal(above.includes('Not signed'), false);
  assert.equal(above.includes('Charged'), false);
  assert.equal(above.includes('Log leaf'), false);
  assert.equal(above.includes(PAYEE), false);
  assert.match(drawer, /Charged/);
  assert.match(drawer, /6 dp/);
  assert.match(drawer, new RegExp(PAYEE));
  assert.match(drawer, /Format/);
  assert.match(drawer, /Log leaf/);
  assert.match(drawer, /Tree root/);
  assert.match(drawer, /Head signature/);
  assert.match(drawer, /Raw JSON/);
  assert.match(drawer, /Inclusion proof/);
  assert.match(drawer, /Tree head/);
  assert.match(drawer, /Issuer keys/);
  assert.match(drawer, /Trust/);
  assert.match(drawer, new RegExp(`npx chit402-verify@latest .*/receipt/${DISPLAY}`));
  assert.doesNotMatch(html, /verified/i);
});

test('T37 a unique short id redirects HTML to the canonical receipt and JSON stays 404', async () => {
  const short = await fetchText('/receipt/chit-aaaaaaaa', { accept: 'text/html' });
  assert.equal(short.status, 302, short.text.slice(0, 180));
  assert.equal(short.headers.get('location'), `/receipt/${DISPLAY}`);
  const xfuelShort = await fetchText('/receipt/xfuel-aaaaaaaa', { accept: 'text/html' });
  assert.equal(xfuelShort.status, 302);
  assert.equal(xfuelShort.headers.get('location'), `/receipt/${DISPLAY}`);
  const json = await fetchText('/receipt/chit-aaaaaaaa?format=json');
  assert.equal(json.status, 404);
  assert.deepEqual(JSON.parse(json.text), { error: 'not_found' });
  const withTx = await fetchText(`/receipt/chit-aaaaaaaa?tx=${encodeURIComponent(`base:${TX}`)}`, { accept: 'text/html' });
  assert.equal(withTx.status, 302, withTx.text.slice(0, 180));
  assert.equal(withTx.headers.get('location'), `/receipt/${DISPLAY}?tx=${encodeURIComponent(`base:${TX}`)}`);
  const wrongTx = await fetchText(`/receipt/${DISPLAY}?tx=${encodeURIComponent(`base:0x${'cd'.repeat(32)}`)}`, { accept: 'text/html' });
  assert.equal(wrongTx.status, 404);
  const followed = await fetchText(`/receipt/${DISPLAY}`, { accept: 'text/html' });
  assert.equal(followed.status, 200);
  const upper = await fetchText('/receipt/CHIT-AAAAAAAA', { accept: 'text/html' });
  assert.equal(upper.status, 302, upper.text.slice(0, 180));
  assert.equal(upper.headers.get('location'), `/receipt/${DISPLAY}`);
});

test('T38 an ambiguous short id returns the friendly 404 and does not redirect', async () => {
  const store = getAIListener().activeTasks;
  const left = 'xfuel-11111111-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const right = 'xfuel-11111111-cccc-4ddd-8eee-ffffffffffff';
  store.set(left, paidTask(left));
  store.set(right, paidTask(right));
  planted.push(left, right);
  try {
    const res = await fetchText('/receipt/chit-11111111', { accept: 'text/html' });
    assert.equal(res.status, 404, res.text.slice(0, 180));
    assert.equal(res.headers.get('location'), null);
    assert.match(res.text, /Receipt not found/);
    assert.match(res.text, /https:\/\/www\.chit402\.com\/check/);
    assert.equal(res.text.includes('11111111'), false);
    assert.equal(res.text.toLowerCase().includes('<script'), false);
  } finally {
    store.delete(left);
    store.delete(right);
  }
});

test('T39 a disk-retained receipt still resolves from its short id after hot-map eviction', async () => {
  const store = getAIListener().activeTasks;
  const id = 'xfuel-22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const display = 'chit-22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  assert.equal(store.persist, true, 'disk retention needs a durable store');
  store.set(id, paidTask(id));
  planted.push(id);
  store.delete(id);
  assert.equal([...store.keys()].includes(id), false, 'evicted from the hot map');
  assert.equal(store.listTaskIds().includes(id), true, 'retained on disk');
  const res = await fetchText('/receipt/chit-22222222', { accept: 'text/html' });
  assert.equal(res.status, 302, res.text.slice(0, 180));
  assert.equal(res.headers.get('location'), `/receipt/${display}`);
});

test('T40 a ledger-only receipt id still resolves from its short id', async () => {
  const store = getAIListener().activeTasks;
  const ledger = httpApp.locals.__test.usageSettled;
  const id = 'xfuel-33333333-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const display = 'chit-33333333-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  assert.equal(store.get(id), undefined);
  assert.equal(store.listTaskIds().includes(id), false);
  ledger.byTask.set(id, { task_id: id });
  try {
    assert.equal(getReceiptMerkleTree().byTask.has(id), false);
    const res = await fetchText('/receipt/chit-33333333', { accept: 'text/html' });
    assert.equal(res.status, 302, res.text.slice(0, 180));
    assert.equal(res.headers.get('location'), `/receipt/${display}`);
  } finally {
    ledger.byTask.delete(id);
  }
});

test('T41 a merkle-tree-only receipt id still resolves from its short id', async () => {
  const store = getAIListener().activeTasks;
  const ledger = httpApp.locals.__test.usageSettled;
  const tree = getReceiptMerkleTree();
  const id = 'xfuel-44444444-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const display = 'chit-44444444-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  assert.equal(store.get(id), undefined);
  assert.equal(store.listTaskIds().includes(id), false);
  assert.equal(ledger.byTask.has(id), false);
  tree.byTask.set(id, 0);
  try {
    const res = await fetchText('/receipt/chit-44444444', { accept: 'text/html' });
    assert.equal(res.status, 302, res.text.slice(0, 180));
    assert.equal(res.headers.get('location'), `/receipt/${display}`);
  } finally {
    tree.byTask.delete(id);
  }
});

test('T42 hostile receipt ids and card fields stay HTML-escaped', () => {
  const hostileId = '"><script>alert(1)</script>';
  const html = renderReceiptShellHtml({
    receipt_id: hostileId,
    pay_to: '0xdead"><script>alert(1)</script>',
    asset: '"><img src=x onerror=alert(1)>',
    amount_gross: '2000',
    amount_settled: '2000',
    chain: 'base',
    issued_at: '2026-10-20T09:00:00.000Z',
    inclusion: {
      leaf_hash: '"><script>alert(2)</script>',
      signed_head: { root: '"><script>alert(3)</script>', tree_size: 2 },
    },
  }, { publicBaseUrl: 'https://api.chit402.com' });
  assert.equal(htmlWithoutCopyScript(html).toLowerCase().includes('<script'), false);
  assert.equal(html.includes(hostileId), false);
  assert.match(html, /&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /0xdead&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&quot;&gt;&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  assert.match(html, /&quot;&gt;&lt;script&gt;alert\(3\)&lt;\/script&gt;/);
  assert.equal(html.includes('<img'), false);
});

test('T43 a pre-log receipt shows the exact unchecked status in a neutral tone', () => {
  const shell = toPublicShell(preLogReceipt());
  const card = {
    amount_gross: shell.amount_gross,
    amount_settled: shell.amount_settled,
    leaf_hash: shell.inclusion?.leaf_hash ?? null,
  };
  const view = publicReceiptStatus(card, { preLog: true });
  assert.equal(view.tone, 'neutral');
  assert.equal(view.line, 'Not checked: this receipt was issued before the public log began');
  assert.equal(view.status, 'Not checked');
  const html = renderReceiptShellHtml(shell, {});
  assert.match(html, /class="status status-pending"/);
  assert.match(html, /Not checked: this receipt was issued before the public log began/);
  assert.match(html, /<svg aria-hidden="true"/);
  assert.equal(html.includes('class="status status-ok"'), false);
});

test('T44 a non-Chit402 payee shows the shortened address on the human card', () => {
  const payTo = '0xabcdef0123456789abcdef0123456789abcdef01';
  const html = renderReceiptShellHtml({
    receipt_id: STORED,
    chain: 'base',
    asset: BASE_USDC,
    pay_to: payTo,
    amount_gross: '2000',
    amount_settled: '2000',
    issued_at: '2026-10-20T09:00:00.000Z',
  });
  const above = html.slice(0, html.indexOf('<details class="proof">'));
  assert.match(above, /<span class="k">Paid to<\/span><span class="v">0xabcd…ef01<\/span>/);
  assert.equal(above.includes('<span class="k">Paid to</span><span class="v">Chit402</span>'), false);
  assert.equal(above.includes(payTo), false);
});

test('T45 the short-id missing page has no script and sets no-referrer', () => {
  const html = renderReceiptShortIdMissing();
  assert.equal(html.toLowerCase().includes('<script'), false);
  assert.match(html, /<meta name="referrer" content\s*=\s*"no-referrer" \/>/);
  assert.match(html, /Receipt not found/);
});

test('T46 a missing amount, payee, or date on the human card says Not shown', () => {
  const html = renderReceiptShellHtml({
    receipt_id: STORED,
    chain: 'base',
  });
  const above = html.slice(0, html.indexOf('<details class="proof">'));
  assert.match(above, /<span class="k">Amount<\/span><span class="v">Not shown<\/span>/);
  assert.match(above, /<span class="k">Paid to<\/span><span class="v">Not shown<\/span>/);
  assert.match(above, /<span class="k">Date<\/span><span class="v">Not shown<\/span>/);
  assert.equal(above.includes('Not signed'), false);
});

test('T47 copy-link uses the canonical short share URL and falls back without a UUID', () => {
  const html = renderReceiptShellHtml({
    receipt_id: STORED,
    chain: 'base',
    amount_gross: '2000',
    amount_settled: '2000',
    inclusion: { leaf_hash: 'ab'.repeat(32) },
  }, { publicBaseUrl: 'https://api.chit402.com' });
  assert.match(html, /<button type="button" class="copy-link" data-copy-url="https:\/\/www\.chit402\.com\/r\/chit-aaaaaaaa">Copy link<\/button>/);
  assert.match(html, /<noscript><a href="https:\/\/www\.chit402\.com\/r\/chit-aaaaaaaa">Copy link<\/a><\/noscript>/);
  const odd = renderReceiptShellHtml({
    receipt_id: 'openrouter-abcdef0123456789abcdef0123456789',
    chain: 'base',
  }, { publicBaseUrl: 'https://api.chit402.com' });
  assert.match(odd, /data-copy-url="https:\/\/api\.chit402\.com\/receipt\/openrouter-abcdef0123456789abcdef0123456789"/);
  assert.match(odd, /<noscript><a href="https:\/\/api\.chit402\.com\/receipt\/openrouter-abcdef0123456789abcdef0123456789">Copy link<\/a><\/noscript>/);
  assert.equal(odd.includes('https://www.chit402.com/r/'), false);
});

test('T48 receipt HTML CSP allows self scripts and the copy asset is served with the required headers', async () => {
  const html = await fetchText(`/receipt/${DISPLAY}`, { accept: 'text/html' });
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-security-policy') || '', /script-src 'self'/);
  assert.equal((html.headers.get('content-security-policy') || '').includes('unsafe-inline'), true);
  assert.equal((html.headers.get('content-security-policy') || '').includes("script-src 'unsafe-inline'"), false);
  assert.match(html.text, /<script src="\/assets\/receipt-copy.js"><\/script>/);
  const json = await fetchText(`/receipt/${DISPLAY}?format=json`);
  assert.equal(json.text.includes('<script'), false);
  assert.equal(json.headers.get('content-security-policy'), null);
  const missing = await fetchText('/receipt/chit-deadbeef', { accept: 'text/html' });
  assert.equal(missing.status, 404);
  assert.equal(missing.text.toLowerCase().includes('<script'), false);
  assert.equal(missing.headers.get('content-security-policy'), PUBLIC_HTML_CSP);
  assert.equal((missing.headers.get('content-security-policy') || '').includes("script-src 'self'"), false);
  assert.equal(html.headers.get('content-security-policy'), "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  assert.equal(RECEIPT_HTML_CSP, "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  assert.match(RECEIPT_HTML_CSP, /frame-ancestors 'none'/);
  assert.match(RECEIPT_HTML_CSP, /base-uri 'none'/);
  assert.equal(RECEIPT_HTML_CSP.includes("script-src 'unsafe-inline'"), false);

  const asset = await fetchText('/assets/receipt-copy.js');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=3600');
  assert.equal(asset.headers.get('referrer-policy'), 'no-referrer');
  assert.match(asset.text, /data-copy-url/);
  assert.match(asset.text, /navigator\.clipboard\.writeText/);
  assert.match(asset.text, /document\.execCommand\('copy'\)/);
  assert.match(asset.text, /Copied!/);
  assert.match(asset.text, /data-copied/);
  assert.equal(asset.text.includes('unsafe-inline'), false);
});

test('T49 status badges use green, amber, and red icons for good, pending, and mismatch', () => {
  const good = renderReceiptShellHtml({
    receipt_id: STORED,
    amount_gross: '2000',
    amount_settled: '2000',
    inclusion: { leaf_hash: 'ab'.repeat(32) },
  });
  assert.match(good, /class="status status-ok"/);
  assert.match(good, /fill="#16a34a"/);
  assert.match(good, /Recorded, amount matches/);

  const pending = renderReceiptShellHtml({
    receipt_id: STORED,
    amount_gross: '2000',
    amount_settled: '2000',
  });
  assert.match(pending, /class="status status-pending"/);
  assert.match(pending, /fill="#d97706"/);
  assert.match(pending, /not in the public log yet/);

  const bad = renderReceiptShellHtml({
    receipt_id: STORED,
    amount_gross: '2000',
    amount_settled: '1990',
    inclusion: { leaf_hash: 'ab'.repeat(32) },
  });
  assert.match(bad, /class="status status-bad"/);
  assert.match(bad, /fill="#dc2626"/);
  assert.match(bad, /Amounts do not match/);
  assert.doesNotMatch(good, /verified/i);

  const settlementHidden = renderReceiptShellHtml({
    receipt_id: STORED,
    amount_gross: '2000',
    inclusion: { leaf_hash: 'ab'.repeat(32) },
  });
  assert.match(settlementHidden, /Settlement is not shown on this page/);
  assert.match(settlementHidden, /class="status status-pending"/);
  assert.equal(settlementHidden.includes('class="status status-ok"'), false);
  assert.equal(bad.includes('class="status status-ok"'), false);
  assert.equal(pending.includes('class="status status-ok"'), false);
});

test('T50 copy script reads data-copy-url and only says Copied when the copy succeeds', async () => {
  assert.equal(canonicalShortReceiptId('chit-AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'), 'chit-aaaaaaaa');
  assert.equal(
    receiptShareCopyUrl('xfuel-AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE', 'https://api.chit402.com/receipt/full'),
    'https://www.chit402.com/r/chit-aaaaaaaa',
  );
  assert.equal(canonicalShortReceiptId('openrouter-not-a-uuid'), null);
  assert.equal(
    receiptShareCopyUrl('openrouter-not-a-uuid', 'https://api.chit402.com/receipt/openrouter-not-a-uuid'),
    'https://api.chit402.com/receipt/openrouter-not-a-uuid',
  );

  async function runCopy({ clipboard, execResult }) {
    const written = [];
    let click = null;
    const btn = {
      textContent: 'Copy link',
      attrs: { 'data-copy-url': 'https://www.chit402.com/r/chit-aaaaaaaa' },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      removeAttribute(name) { delete this.attrs[name]; },
      closest(sel) { return sel === '[data-copy-url]' ? this : null; },
    };
    const document = {
      body: {
        nodes: [],
        appendChild(node) { this.nodes.push(node); },
        removeChild(node) { this.nodes = this.nodes.filter((item) => item !== node); },
      },
      createElement() {
        return { value: '', style: {}, setAttribute() {}, select() {} };
      },
      execCommand(command) {
        written.push(`exec:${command}`);
        return execResult;
      },
      addEventListener(type, fn) { if (type === 'click') click = fn; },
    };
    const navigator = clipboard === 'empty'
      ? { clipboard: {} }
      : clipboard
        ? { clipboard: { writeText(url) { written.push(url); return clipboard(url); } } }
        : {};
    const window = { setTimeout() {} };
    vm.runInNewContext(RECEIPT_COPY_JS, { document, navigator, window });
    click({ target: btn, preventDefault() {} });
    await Promise.resolve();
    await Promise.resolve();
    return { btn, written };
  }

  const viaClipboard = await runCopy({
    clipboard: async () => {},
    execResult: false,
  });
  assert.deepEqual(viaClipboard.written, ['https://www.chit402.com/r/chit-aaaaaaaa']);
  assert.equal(viaClipboard.btn.textContent, 'Copied!');
  assert.equal(viaClipboard.btn.attrs['data-copied'], 'true');

  const missingClipboard = await runCopy({ clipboard: null, execResult: true });
  assert.deepEqual(missingClipboard.written, ['exec:copy']);
  assert.equal(missingClipboard.btn.textContent, 'Copied!');

  const clipboardWithoutWriteText = await runCopy({ clipboard: 'empty', execResult: true });
  assert.deepEqual(clipboardWithoutWriteText.written, ['exec:copy']);
  assert.equal(clipboardWithoutWriteText.btn.textContent, 'Copied!');
  assert.equal(clipboardWithoutWriteText.btn.attrs['data-copied'], 'true');

  const failedFallback = await runCopy({ clipboard: null, execResult: false });
  assert.equal(failedFallback.btn.textContent, 'Copy link');
  assert.equal(failedFallback.btn.attrs['data-copied'], undefined);

  const rejected = await runCopy({
    clipboard: () => Promise.reject(new Error('denied')),
    execResult: true,
  });
  assert.equal(rejected.written.includes('exec:copy'), true);
  assert.equal(rejected.btn.textContent, 'Copied!');

  const rejectedAndFailed = await runCopy({
    clipboard: () => Promise.reject(new Error('denied')),
    execResult: false,
  });
  assert.equal(rejectedAndFailed.btn.textContent, 'Copy link');
  assert.equal(rejectedAndFailed.btn.attrs['data-copied'], undefined);
});


