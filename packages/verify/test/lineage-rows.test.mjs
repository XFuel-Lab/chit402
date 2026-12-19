/**
 * Signed portable lineage bundles. Offline unit and CLI checks.
 * A receipt verified without --lineage keeps the verdict it had before.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { receiptLeafHash } from '../dist/eip712.js';
import { deriveJoin, inclusionLeaf } from '../dist/identity-rows.js';
import { ISSUER_JWS_TYP } from '../dist/index.js';
import { evaluateLineage, lineageExitCode } from '../dist/lineage-rows.js';
import { jcsCanonicalize } from '../dist/jcs.js';
import { publicReceiptPayload } from '../dist/public-attestation.js';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const harness = fileURLToPath(new URL('./offline-net-harness.mjs', import.meta.url));
const holderFixture = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAYER = '0x253695Ff2DAa549980D9181B962d042B73A5e499';
const BOOK = 'ab'.repeat(16);
const BOOK2 = 'cd'.repeat(16);
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);
const SOL_ASSET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_PAYER = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const SOL_TX = '4nLHmApkgsGNeVyAR7pKwsdVo2kA2czWWzesYJiPvmcM8f45SMTqmG3wtn7AsSL9DveDCSzELDvtDHShtpM5LTBj';

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function signBytes(bytes, typ, key) {
  return signHeader({ alg: 'ES256', typ, kid: key.kid }, bytes, key);
}

function signHeader(header, bytes, key) {
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function historyEntry(key, patch = {}) {
  return {
    kid: key.kid,
    jwk: key.publicJwk,
    alg: 'ES256',
    not_before: '2020-01-01T00:00:00Z',
    not_after: null,
    status: 'active',
    revoked_at: null,
    ...patch,
  };
}

function holder({
  key,
  taskId,
  rowHash,
  payer = PAYER,
  asset = USDC,
  ref,
  iat = IAT,
  gross = '2000',
  extra = {},
}) {
  const claims = {
    task_id: taskId,
    payload_version: 7,
    iat,
    payment: { rail: 'usdc', ref, asset, gross_amount: gross },
    caller_binding: { payer_wallet: payer },
  };
  const book = { schema: 'chit402.book_seq.v1', task_id: taskId, row_hash: rowHash };
  return {
    task_id: taskId,
    row_hash: rowHash,
    payment: claims.payment,
    caller_binding: claims.caller_binding,
    issuer_signature: {
      alg: 'ES256',
      kid: key.kid,
      jws: signBytes(JSON.stringify(claims), 'chit402-receipt+jwt', key),
    },
    book_chain: {
      row_hash: rowHash,
      issuer_signature: {
        alg: 'ES256',
        kid: key.kid,
        jws: signBytes(JSON.stringify(book), 'chit402-book-seq+jwt', key),
      },
    },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
    ...extra,
  };
}

function payKey({ chain = 'eip155:8453', tx, asset = USDC.toLowerCase(), payer = PAYER.toLowerCase(), nonce = null } = {}) {
  return { chain_id: chain, tx_ref: tx, asset, payer, auth_nonce: nonce };
}

function edgeBody({
  edgeId,
  parentHash,
  childHash,
  parentTask,
  childTask,
  parentBook = BOOK,
  childBook = BOOK,
  parentPay = null,
  childPay = null,
  relation = 'delegated_spend',
  timing = 'settlement_adjacent',
  cross = false,
  consent = 'same_book',
  issued = '2024-06-01T00:00:00Z',
  patch = {},
}) {
  return {
    schema: 'x402.lineage_row.v1',
    row_version: 1,
    edge_id: edgeId,
    canon: 'chit402-jcs-v1',
    issued_at: issued,
    relation,
    timing,
    parent: { receipt_hash: parentHash, task_id: parentTask, book_ref: parentBook, payment_key: parentPay },
    child: { receipt_hash: childHash, task_id: childTask, book_ref: childBook, payment_key: childPay },
    cross_book: cross,
    parent_consent: consent,
    anchor_ref: null,
    ...patch,
  };
}

function sealEdge(body, key, extraHeader = {}) {
  const canonical = jcsCanonicalize(body);
  const row_hash = sha256(canonical);
  const jws = signHeader({ alg: 'ES256', typ: 'chit402-lineage-row+jwt', kid: key.kid, ...extraHeader }, canonical, key);
  return { ...body, row_hash, signature: { alg: 'ES256', kid: key.kid, jws } };
}

function bundle({ root, receipts, edges, opaque = [], exported = '2024-06-02T00:00:00Z', patch = {} }) {
  return {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: root,
    exported_at: exported,
    receipts,
    edges,
    opaque_nodes: opaque,
    ...patch,
  };
}

function wrap(receipt, hash) {
  return { receipt_hash: hash, receipt };
}

function scene() {
  const key = syntheticIssuerKey('lineage-rows primary');
  const history = { entries: [historyEntry(key)] };
  const parentTask = 'xfuel-00000000-0000-4000-8000-0000000000a1';
  const childTask = 'xfuel-00000000-0000-4000-8000-0000000000a2';
  const parentRow = '11'.repeat(32);
  const childRow = '22'.repeat(32);
  const parentRef = `base:0x${'aa'.repeat(32)}`;
  const childRef = `solana:${SOL_TX}`;
  const parent = holder({ key, taskId: parentTask, rowHash: parentRow, ref: parentRef, gross: '2000' });
  const child = holder({
    key,
    taskId: childTask,
    rowHash: childRow,
    ref: childRef,
    asset: SOL_ASSET,
    payer: SOL_PAYER,
    gross: '3000',
    iat: IAT + 10,
  });
  const parentHash = receiptLeafHash(parentTask, parentRow);
  const childHash = receiptLeafHash(childTask, childRow);
  const parentPay = payKey({ tx: `0x${'aa'.repeat(32)}` });
  const childPay = payKey({ chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', tx: SOL_TX, asset: SOL_ASSET, payer: SOL_PAYER });
  const edge = sealEdge(edgeBody({
    edgeId: '0123456789abcdef0123456789abcdef',
    parentHash,
    childHash,
    parentTask,
    childTask,
    parentPay,
    childPay,
  }), key);
  const doc = bundle({
    root: parentHash,
    receipts: [wrap(parent, parentHash), wrap(child, childHash)],
    edges: [edge],
  });
  return { key, history, parent, child, parentHash, childHash, parentTask, childTask, edge, doc, parentPay, childPay };
}

async function run(input) {
  const report = await evaluateLineage({ offline: true, ...input });
  return { ...report, exit_code: lineageExitCode(report) };
}

function runCli(args, { traceNet = false } = {}) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  let trace = null;
  const nodeArgs = [cli, ...args];
  if (traceNet) {
    const dir = mkdtempSync(path.join(tmpdir(), 'chit402-lin-'));
    trace = path.join(dir, 'trace.jsonl');
    writeFileSync(trace, '');
    env.CHIT402_NET_TRACE = trace;
    delete env.CHIT402_STUB_HISTORY;
    nodeArgs.unshift('--import', pathToFileURL(harness).href);
  }
  const result = spawnSync(process.execPath, nodeArgs, { encoding: 'utf8', env, timeout: 30000 });
  const calls = trace ? readFileSync(trace, 'utf8').split('\n').filter(Boolean) : [];
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '', calls };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-lin-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function corpusShell() {
  const tape = JSON.parse(readFileSync(fileURLToPath(new URL('./corpus/tapes/public.json', import.meta.url)), 'utf8'));
  const key = 'GET https://api.chit402.com/receipt/xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15?format=json';
  return JSON.parse(tape.entries[key].body);
}

test('T1 multi-rail tree verifies offline with separate spend rows', async () => {
  const s = scene();
  const got = await run({ bundle: s.doc, history: s.history, receipt: s.parent });
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.result, 'verified');
  assert.equal(got.spend_rollup_label, 'sum of included verified receipt gross amounts');
  assert.equal(got.completeness, 'holder_assembled_partial');
  assert.equal(got.time_basis, 'issuer_issued_at_unanchored');
  assert.equal(got.spend_by_asset.length, 2);
  const chains = got.spend_by_asset.map((row) => row.chain_id).sort();
  assert.deepEqual(chains, ['eip155:8453', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp']);
  const receiptFile = writeTemp('parent.json', s.parent);
  const bundleFile = writeTemp('bundle.json', s.doc);
  const historyFile = writeTemp('history.json', s.history);
  const cliOut = runCli([receiptFile, '--offline', '--json', '--lineage', bundleFile, '--issuer-history', historyFile], { traceNet: true });
  assert.equal(cliOut.calls.length, 0, cliOut.calls.join('\n'));
});

test('T1b real public shell joins through shared deriveJoin and inclusionLeaf', async () => {
  const shell = corpusShell();
  assert.equal(Object.prototype.hasOwnProperty.call(shell.inclusion, 'leaf_index'), false);
  const { loadBundledIssuerHistory } = await import('../dist/issuer-history.js');
  const history = loadBundledIssuerHistory().document;
  const trust = { history, jwks: null };
  const join = deriveJoin(shell, trust, null, true);
  assert.equal(join.hard, false, JSON.stringify(join));
  assert.equal(join.leaf, shell.inclusion.leaf_hash);
  const leaf = inclusionLeaf(shell, trust, 34);
  assert.equal(leaf, shell.inclusion.leaf_hash);

  const key = syntheticIssuerKey('lineage-rows public shell');
  const childTask = 'xfuel-00000000-0000-4000-8000-0000000000b2';
  const childRow = '33'.repeat(32);
  const child = holder({
    key,
    taskId: childTask,
    rowHash: childRow,
    ref: `base:0x${'bb'.repeat(32)}`,
  });
  const childHash = receiptLeafHash(childTask, childRow);
  const mergedHistory = { entries: [...history.entries, historyEntry(key)] };
  const edge = sealEdge(edgeBody({
    edgeId: '1123456789abcdef0123456789abcdef',
    parentHash: shell.inclusion.leaf_hash,
    childHash,
    parentTask: shell.task_id,
    childTask,
    parentPay: null,
    childPay: payKey({ tx: `0x${'bb'.repeat(32)}` }),
  }), key);
  const doc = bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(shell, shell.inclusion.leaf_hash), wrap(child, childHash)],
    edges: [edge],
  });
  const ok = await run({ bundle: doc, history: mergedHistory, receipt: shell });
  assert.equal(ok.exit_code, 0, JSON.stringify(ok));

  const edited = structuredClone(shell);
  edited.inclusion.leaf_hash = `${edited.inclusion.leaf_hash.slice(0, 63)}${edited.inclusion.leaf_hash.endsWith('0') ? '1' : '0'}`;
  const badLeaf = bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(edited, shell.inclusion.leaf_hash), wrap(child, childHash)],
    edges: [edge],
  });
  const leafFail = await run({ bundle: badLeaf, history: mergedHistory });
  assert.equal(leafFail.exit_code, 1, JSON.stringify(leafFail));

  const wrongIndex = structuredClone(shell);
  wrongIndex.inclusion.leaf_index = 1;
  const badIndex = bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(wrongIndex, shell.inclusion.leaf_hash), wrap(child, childHash)],
    edges: [edge],
  });
  const indexFail = await run({ bundle: badIndex, history: mergedHistory });
  assert.equal(indexFail.exit_code, 1, JSON.stringify(indexFail));

  const badProof = structuredClone(shell);
  badProof.inclusion.proof[0].hash = `${badProof.inclusion.proof[0].hash.slice(0, 63)}${badProof.inclusion.proof[0].hash.endsWith('0') ? '1' : '0'}`;
  const proofFail = await run({
    bundle: bundle({
      root: shell.inclusion.leaf_hash,
      receipts: [wrap(badProof, shell.inclusion.leaf_hash), wrap(child, childHash)],
      edges: [edge],
    }),
    history: mergedHistory,
  });
  assert.equal(proofFail.exit_code, 1, JSON.stringify(proofFail));
});

function withoutBook(receipt) {
  const { book_chain: _drop, row_hash: _row, ...rest } = receipt;
  return rest;
}

test('T1c signed-head file trust, mismatch, and fallthrough', async () => {
  const s = scene();
  const headPayload = {
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: s.parentHash,
    tree_size: 1,
    published_at: '2024-06-01T00:00:00.000Z',
  };
  const headJws = signBytes(JSON.stringify(headPayload), 'chit402-tree-head+jwt', s.key);
  const headDoc = { root: s.parentHash, tree_size: 1, signature: headJws };
  const parent = {
    ...withoutBook(s.parent),
    inclusion: { leaf: s.parentHash, leaf_index: 0, proof: [], signed_head: headDoc },
  };
  const parentOnlyHead = bundle({
    root: s.parentHash,
    receipts: [
      wrap(parent, s.parentHash),
      wrap({ ...withoutBook(s.child), inclusion: { leaf: s.childHash, leaf_index: 0, proof: [] } }, s.childHash),
    ],
    edges: [s.edge],
  });
  const fallthrough = await run({ bundle: parentOnlyHead, history: s.history, signedHead: headDoc });
  assert.equal(fallthrough.exit_code, 2, JSON.stringify(fallthrough));
  assert.equal(fallthrough.reason, 'receipt_hash_unavailable');

  const foreign = syntheticIssuerKey('lineage-rows foreign head');
  const foreignHead = {
    root: s.parentHash,
    tree_size: 1,
    signature: signBytes(JSON.stringify(headPayload), 'chit402-tree-head+jwt', foreign),
  };
  const foreignGot = await run({ bundle: parentOnlyHead, history: s.history, signedHead: foreignHead });
  assert.equal(foreignGot.exit_code, 1, JSON.stringify(foreignGot));

  const wrongTyp = {
    root: s.parentHash,
    tree_size: 1,
    signature: signBytes(JSON.stringify(headPayload), 'chit402-receipt+jwt', s.key),
  };
  const typGot = await run({ bundle: parentOnlyHead, history: s.history, signedHead: wrongTyp });
  assert.equal(typGot.exit_code, 1, JSON.stringify(typGot));

  const otherPayload = { ...headPayload, root: s.childHash };
  const mismatchHead = {
    root: s.childHash,
    tree_size: 1,
    signature: signBytes(JSON.stringify(otherPayload), 'chit402-tree-head+jwt', s.key),
  };
  const mismatch = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parent, s.parentHash), wrap(s.child, s.childHash)],
      edges: [s.edge],
    }),
    history: s.history,
    signedHead: mismatchHead,
  });
  assert.equal(mismatch.exit_code, 1, JSON.stringify(mismatch));
  assert.equal(mismatch.reason, 'lineage_signed_head_mismatch');

  const validPinned = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [
        wrap({ ...withoutBook(s.parent), inclusion: { leaf: s.parentHash, leaf_index: 0, proof: [] } }, s.parentHash),
        wrap(s.child, s.childHash),
      ],
      edges: [s.edge],
    }),
    history: s.history,
    signedHead: headDoc,
  });
  assert.equal(validPinned.exit_code, 0, JSON.stringify(validPinned));

  const noHead = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [
        wrap({ ...withoutBook(s.parent), inclusion: { leaf: s.parentHash, proof: [] } }, s.parentHash),
        wrap(s.child, s.childHash),
      ],
      edges: [s.edge],
    }),
    history: s.history,
  });
  assert.equal(noHead.exit_code, 2, JSON.stringify(noHead));
  assert.equal(noHead.reason, 'receipt_hash_unavailable');
});

test('T2 flipping one hex character in hashes or the signature exits 1', async () => {
  const s = scene();
  const flip = (hex) => `${hex.slice(0, 63)}${hex.endsWith('0') ? '1' : '0'}`;
  const cases = [];
  const parentFlip = structuredClone(s.edge);
  parentFlip.parent.receipt_hash = flip(parentFlip.parent.receipt_hash);
  cases.push(parentFlip);
  const childFlip = structuredClone(s.edge);
  childFlip.child.receipt_hash = flip(childFlip.child.receipt_hash);
  cases.push(childFlip);
  const hashFlip = structuredClone(s.edge);
  hashFlip.row_hash = flip(hashFlip.row_hash);
  cases.push(hashFlip);
  const sigFlip = structuredClone(s.edge);
  const parts = sigFlip.signature.jws.split('.');
  const sig = Buffer.from(parts[2], 'base64url');
  sig[0] ^= 1;
  parts[2] = sig.toString('base64url');
  sigFlip.signature.jws = parts.join('.');
  cases.push(sigFlip);
  for (const edge of cases) {
    const got = await run({
      bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [edge] }),
      history: s.history,
    });
    assert.equal(got.exit_code, 1, JSON.stringify(got));
  }
});

test('T3 wrong typ, forbidden headers, kid mismatch, and bundle-carried keys exit 1', async () => {
  const s = scene();
  const body = edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: s.parentPay,
    childPay: s.childPay,
  });
  const canonical = jcsCanonicalize(body);
  const wrongTyp = {
    ...body,
    row_hash: sha256(canonical),
    signature: { alg: 'ES256', kid: s.key.kid, jws: signBytes(canonical, 'chit402-identity-row+jwt', s.key) },
  };
  assert.equal((await run({ bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [wrongTyp] }), history: s.history })).exit_code, 1);

  for (const extra of [{ jku: 'https://example.test/jwks.json' }, { x5u: 'https://example.test/x5u' }, { jwk: s.key.publicJwk }, { crit: ['b64'], b64: false }, { b64: true }]) {
    const edge = sealEdge(body, s.key, extra);
    const got = await run({ bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [edge] }), history: s.history });
    assert.equal(got.exit_code, 1, JSON.stringify({ extra, got }));
  }

  const kidMismatch = structuredClone(s.edge);
  kidMismatch.signature.kid = 'A'.repeat(43);
  assert.equal((await run({ bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [kidMismatch] }), history: s.history })).exit_code, 1);

  const otherKid = syntheticIssuerKey('lineage-rows other kid');
  const headerKidSwap = {
    ...body,
    row_hash: sha256(canonical),
    signature: {
      alg: 'ES256',
      kid: s.key.kid,
      jws: signHeader({ alg: 'ES256', typ: 'chit402-lineage-row+jwt', kid: otherKid.kid }, canonical, s.key),
    },
  };
  const headerKidGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [headerKidSwap] }),
    history: { entries: [historyEntry(s.key), historyEntry(otherKid)] },
  });
  assert.equal(headerKidGot.exit_code, 1, JSON.stringify(headerKidGot));

  const loose = JSON.stringify(body);
  const noncanonical = {
    ...body,
    row_hash: sha256(canonical),
    signature: { alg: 'ES256', kid: s.key.kid, jws: signBytes(loose, 'chit402-lineage-row+jwt', s.key) },
  };
  const noncanonicalGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [noncanonical] }),
    history: s.history,
  });
  assert.equal(noncanonicalGot.exit_code, 1, JSON.stringify(noncanonicalGot));

  const foreign = syntheticIssuerKey('lineage-rows bundle keys');
  const foreignEdge = sealEdge(body, foreign);
  const carried = bundle({
    root: s.parentHash,
    receipts: s.doc.receipts,
    edges: [foreignEdge],
    patch: { jwks: { keys: [foreign.publicJwk] }, issuer_history: { entries: [historyEntry(foreign)] } },
  });
  const carriedGot = await run({ bundle: carried, history: s.history });
  assert.equal(carriedGot.exit_code, 1, JSON.stringify(carriedGot));
  assert.equal(carriedGot.reason, 'invalid_lineage_bundle_schema');
});

test('T4 retired kid inside its window verifies; revoked or unknown kid exits 1', async () => {
  const s = scene();
  const retired = {
    entries: [historyEntry(s.key, { status: 'retired', not_after: '2025-01-01T00:00:00Z' })],
  };
  const ok = await run({ bundle: s.doc, history: retired });
  assert.equal(ok.exit_code, 0, JSON.stringify(ok));

  const revoked = {
    entries: [historyEntry(s.key, { status: 'revoked', revoked_at: '2024-01-01T00:00:00Z' })],
  };
  const revokedGot = await run({ bundle: s.doc, history: revoked });
  assert.equal(revokedGot.exit_code, 1, JSON.stringify(revokedGot));

  const receiptKey = syntheticIssuerKey('lineage-rows receipt key');
  const parent = holder({
    key: receiptKey,
    taskId: s.parentTask,
    rowHash: '11'.repeat(32),
    ref: `base:0x${'aa'.repeat(32)}`,
  });
  const child = holder({
    key: receiptKey,
    taskId: s.childTask,
    rowHash: '22'.repeat(32),
    ref: `solana:${SOL_TX}`,
    asset: SOL_ASSET,
    payer: SOL_PAYER,
    gross: '3000',
    iat: IAT + 10,
  });
  const revokedEdge = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: s.parentPay,
    childPay: s.childPay,
  }), s.key);
  const splitWindow = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parent, s.parentHash), wrap(child, s.childHash)],
      edges: [revokedEdge],
    }),
    history: {
      entries: [
        historyEntry(receiptKey),
        historyEntry(s.key, { status: 'revoked', revoked_at: '2024-01-01T00:00:00Z' }),
      ],
    },
  });
  assert.equal(splitWindow.exit_code, 1, JSON.stringify(splitWindow));

  const unknown = await run({ bundle: s.doc, history: { entries: [] } });
  assert.equal(unknown.exit_code, 1, JSON.stringify(unknown));
});

test('T5 cycles and a 65-hop chain exit 1', async () => {
  const key = syntheticIssuerKey('lineage-rows cycles');
  const history = { entries: [historyEntry(key)] };
  const make = (n) => {
    const taskId = `xfuel-00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
    const rowHash = n.toString(16).padStart(64, '0');
    const receipt = holder({ key, taskId, rowHash, ref: `base:0x${'aa'.repeat(32)}` });
    return { taskId, receipt, hash: receiptLeafHash(taskId, rowHash) };
  };

  const a = make(1);
  const self = sealEdge(edgeBody({
    edgeId: 'aa'.repeat(16),
    parentHash: a.hash,
    childHash: a.hash,
    parentTask: a.taskId,
    childTask: a.taskId,
  }), key);
  const selfGot = await run({
    bundle: bundle({ root: a.hash, receipts: [wrap(a.receipt, a.hash)], edges: [self] }),
    history,
  });
  assert.equal(selfGot.exit_code, 1, JSON.stringify(selfGot));
  assert.equal(selfGot.reason, 'lineage_cycle_detected');

  const b = make(2);
  const ab = sealEdge(edgeBody({ edgeId: '01'.repeat(16), parentHash: a.hash, childHash: b.hash, parentTask: a.taskId, childTask: b.taskId }), key);
  const ba = sealEdge(edgeBody({ edgeId: '02'.repeat(16), parentHash: b.hash, childHash: a.hash, parentTask: b.taskId, childTask: a.taskId }), key);
  const two = await run({
    bundle: bundle({ root: a.hash, receipts: [wrap(a.receipt, a.hash), wrap(b.receipt, b.hash)], edges: [ab, ba] }),
    history,
  });
  assert.equal(two.exit_code, 1, JSON.stringify(two));
  assert.equal(two.reason, 'lineage_cycle_detected');

  const c = make(3);
  const bc = sealEdge(edgeBody({ edgeId: '03'.repeat(16), parentHash: b.hash, childHash: c.hash, parentTask: b.taskId, childTask: c.taskId }), key);
  const ca = sealEdge(edgeBody({ edgeId: '04'.repeat(16), parentHash: c.hash, childHash: a.hash, parentTask: c.taskId, childTask: a.taskId }), key);
  const three = await run({
    bundle: bundle({
      root: a.hash,
      receipts: [wrap(a.receipt, a.hash), wrap(b.receipt, b.hash), wrap(c.receipt, c.hash)],
      edges: [ab, bc, ca],
    }),
    history,
  });
  assert.equal(three.exit_code, 1, JSON.stringify(three));

  const opaqueHash = 'ee'.repeat(32);
  const aOp = sealEdge(edgeBody({
    edgeId: '05'.repeat(16),
    parentHash: a.hash,
    childHash: opaqueHash,
    parentTask: a.taskId,
    childTask: 'opaque-child',
    childBook: BOOK2,
    cross: true,
    consent: 'dual_possession',
    parentBook: BOOK,
  }), key);
  const opA = sealEdge(edgeBody({
    edgeId: '06'.repeat(16),
    parentHash: opaqueHash,
    childHash: a.hash,
    parentTask: 'opaque-parent',
    childTask: a.taskId,
    parentBook: BOOK2,
    childBook: BOOK,
    cross: true,
    consent: 'dual_possession',
  }), key);
  const opaqueCycle = await run({
    bundle: bundle({
      root: a.hash,
      receipts: [wrap(a.receipt, a.hash)],
      edges: [aOp, opA],
      opaque: [{ receipt_hash: opaqueHash, book_ref: BOOK2, node_status: 'cross_book_opaque' }],
    }),
    history,
  });
  assert.equal(opaqueCycle.exit_code, 1, JSON.stringify(opaqueCycle));

  const nodes = [];
  const edges = [];
  for (let i = 0; i < 66; i += 1) nodes.push(make(100 + i));
  for (let i = 0; i < 65; i += 1) {
    edges.push(sealEdge(edgeBody({
      edgeId: i.toString(16).padStart(32, '0'),
      parentHash: nodes[i].hash,
      childHash: nodes[i + 1].hash,
      parentTask: nodes[i].taskId,
      childTask: nodes[i + 1].taskId,
    }), key));
  }
  const deep = await run({
    bundle: bundle({
      root: nodes[0].hash,
      receipts: nodes.map((node) => wrap(node.receipt, node.hash)),
      edges,
    }),
    history,
  });
  assert.equal(deep.exit_code, 1, JSON.stringify(deep));
  assert.equal(deep.reason, 'lineage_depth_exceeded');
});

test('T6 conflicting parent, equivocation, and duplicate semantic edges', async () => {
  const s = scene();
  const otherTask = 'xfuel-00000000-0000-4000-8000-0000000000c3';
  const otherRow = '44'.repeat(32);
  const other = holder({ key: s.key, taskId: otherTask, rowHash: otherRow, ref: `base:0x${'cc'.repeat(32)}` });
  const otherHash = receiptLeafHash(otherTask, otherRow);
  const conflict = sealEdge(edgeBody({
    edgeId: '77'.repeat(16),
    parentHash: otherHash,
    childHash: s.childHash,
    parentTask: otherTask,
    childTask: s.childTask,
  }), s.key);
  const conflictGot = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [...s.doc.receipts, wrap(other, otherHash)],
      edges: [s.edge, conflict],
    }),
    history: s.history,
  });
  assert.equal(conflictGot.exit_code, 1, JSON.stringify(conflictGot));
  assert.equal(conflictGot.reason, 'lineage_conflicting_parent');

  const twin = structuredClone(s.edge);
  twin.row_hash = '00'.repeat(32);
  const equivId = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [s.edge, twin] }),
    history: s.history,
  });
  assert.equal(equivId.exit_code, 1, JSON.stringify(equivId));

  const resealedTwin = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: s.parentPay,
    childPay: s.childPay,
    relation: 'a2a_handoff',
  }), s.key);
  const equivSealed = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [s.edge, resealedTwin] }),
    history: s.history,
  });
  assert.equal(equivSealed.exit_code, 1, JSON.stringify(equivSealed));
  assert.equal(equivSealed.reason, 'lineage_equivocating_edge_id');

  const same = sealEdge(edgeBody({
    edgeId: '88'.repeat(16),
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: s.parentPay,
    childPay: s.childPay,
  }), s.key);
  const deduped = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [s.edge, same] }),
    history: s.history,
  });
  assert.equal(deduped.exit_code, 0, JSON.stringify(deduped));
  assert.equal(deduped.edge_count, 1);
  assert.equal(deduped.spend_by_asset.reduce((n, row) => n + row.receipt_count, 0), 2);

  const different = sealEdge(edgeBody({
    edgeId: '99'.repeat(16),
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: s.parentPay,
    childPay: s.childPay,
    relation: 'a2a_handoff',
  }), s.key);
  const equiv = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [s.edge, different] }),
    history: s.history,
  });
  assert.equal(equiv.exit_code, 1, JSON.stringify(equiv));
  assert.equal(equiv.reason, 'lineage_equivocating_edge');
});

test('T7 unsigned copies, task_id, and unsigned parent_ref', async () => {
  const s = scene();
  const edited = structuredClone(s.parent);
  edited.row_hash = '00'.repeat(32);
  const rowGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(edited, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
    history: s.history,
  });
  assert.equal(rowGot.exit_code, 1, JSON.stringify(rowGot));

  const wrapGot = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, '00'.repeat(32)), wrap(s.child, s.childHash)],
      edges: [s.edge],
    }),
    history: s.history,
  });
  assert.equal(wrapGot.exit_code, 1, JSON.stringify(wrapGot));

  const badTask = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: 'xfuel-00000000-0000-4000-8000-0000000000ff',
    childTask: s.childTask,
    parentPay: s.parentPay,
    childPay: s.childPay,
  }), s.key);
  const taskGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [badTask] }),
    history: s.history,
  });
  assert.equal(taskGot.exit_code, 1, JSON.stringify(taskGot));

  const withParent = { ...s.child, parent_ref: s.parentHash.replace(/.$/, '0'), lineage: { parent_receipt_hash: '11'.repeat(32) } };
  const warn = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash), wrap(withParent, s.childHash)], edges: [s.edge] }),
    history: s.history,
  });
  assert.equal(warn.exit_code, 0, JSON.stringify(warn));
  assert.ok(warn.warnings.includes('lineage_unsigned_parent_ignored'));
});

test('T8 missing nodes, opaque book_ref, and payment_key checks', async () => {
  const s = scene();
  const missingRoot = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.child, s.childHash)], edges: [s.edge] }),
    history: s.history,
  });
  assert.equal(missingRoot.exit_code, 2, JSON.stringify(missingRoot));
  assert.equal(missingRoot.reason, 'lineage_incomplete');

  const opaqueRoot = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.child, s.childHash)],
      edges: [s.edge],
      opaque: [{ receipt_hash: s.parentHash, book_ref: BOOK, node_status: 'cross_book_opaque' }],
    }),
    history: s.history,
  });
  assert.equal(opaqueRoot.exit_code, 2, JSON.stringify(opaqueRoot));
  assert.equal(opaqueRoot.reason, 'lineage_incomplete');

  const dangling = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [s.edge],
      opaque: [{ receipt_hash: 'ff'.repeat(32), book_ref: null, node_status: 'cross_book_opaque' }],
    }),
    history: s.history,
  });
  assert.equal(dangling.exit_code, 2, JSON.stringify(dangling));
  assert.equal(dangling.reason, 'lineage_disconnected_subgraph');

  const shellPay = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: s.parentPay,
    childPay: { ...s.childPay, auth_nonce: `0x${'11'.repeat(32)}` },
  }), s.key);
  const nonce = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [shellPay] }),
    history: s.history,
  });
  assert.equal(nonce.exit_code, 2, JSON.stringify(nonce));
  assert.equal(nonce.reason, 'lineage_payment_key_not_checkable');

  const mismatch = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: { ...s.parentPay, tx_ref: `0x${'ff'.repeat(32)}` },
    childPay: s.childPay,
  }), s.key);
  const mismatchGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [mismatch] }),
    history: s.history,
  });
  assert.equal(mismatchGot.exit_code, 1, JSON.stringify(mismatchGot));
  assert.equal(mismatchGot.reason, 'lineage_payment_key_mismatch');

  const opaqueChild = 'dd'.repeat(32);
  const cross = sealEdge(edgeBody({
    edgeId: 'ab'.repeat(16),
    parentHash: s.parentHash,
    childHash: opaqueChild,
    parentTask: s.parentTask,
    childTask: 'opaque-task',
    parentBook: BOOK,
    childBook: BOOK2,
    cross: true,
    consent: 'dual_possession',
  }), s.key);
  const nullBook = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash)],
      edges: [cross],
      opaque: [
        { receipt_hash: opaqueChild, book_ref: null, node_status: 'cross_book_opaque' },
        { receipt_hash: opaqueChild, book_ref: BOOK2, node_status: 'cross_book_opaque' },
      ],
    }),
    history: s.history,
  });
  assert.notEqual(nullBook.reason, 'lineage_book_ref_contradiction');
  assert.equal(nullBook.exit_code, 2, JSON.stringify(nullBook));

  const differ = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash)],
      edges: [cross],
      opaque: [{ receipt_hash: opaqueChild, book_ref: BOOK, node_status: 'cross_book_opaque' }],
    }),
    history: s.history,
  });
  assert.equal(differ.exit_code, 1, JSON.stringify(differ));
});

test('T9 book matrix, anchor_ref, and merged unconfirmed edges', async () => {
  const s = scene();
  const bad = [
    { cross: false, consent: 'dual_possession', parentBook: BOOK, childBook: BOOK },
    { cross: false, consent: 'unconfirmed', parentBook: BOOK, childBook: BOOK },
    { cross: true, consent: 'same_book', parentBook: BOOK, childBook: BOOK2 },
    { cross: true, consent: 'dual_possession', parentBook: BOOK, childBook: BOOK },
    { cross: false, consent: 'same_book', parentBook: BOOK, childBook: BOOK2 },
    { cross: true, consent: 'unconfirmed', parentBook: BOOK, childBook: BOOK2, keepParent: true },
  ];
  for (const item of bad) {
    const edge = sealEdge(edgeBody({
      edgeId: s.edge.edge_id,
      parentHash: s.parentHash,
      childHash: s.childHash,
      parentTask: item.consent === 'unconfirmed' && !item.keepParent ? null : s.parentTask,
      childTask: s.childTask,
      parentBook: item.consent === 'unconfirmed' && !item.keepParent ? null : item.parentBook,
      childBook: item.childBook,
      parentPay: item.consent === 'unconfirmed' && !item.keepParent ? null : s.parentPay,
      childPay: s.childPay,
      cross: item.cross,
      consent: item.consent,
    }), s.key);
    const got = await run({
      bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [edge] }),
      history: s.history,
    });
    assert.equal(got.exit_code, 1, JSON.stringify({ item, got }));
    assert.equal(got.reason, 'lineage_book_ref_contradiction');
  }

  const anchored = sealEdge({
    ...edgeBody({
      edgeId: s.edge.edge_id,
      parentHash: s.parentHash,
      childHash: s.childHash,
      parentTask: s.parentTask,
      childTask: s.childTask,
      parentPay: s.parentPay,
      childPay: s.childPay,
    }),
    anchor_ref: 'not-null',
  }, s.key);
  const anchorGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [anchored] }),
    history: s.history,
  });
  assert.equal(anchorGot.exit_code, 1);
  assert.equal(anchorGot.reason, 'lineage_anchor_ref_unsupported');

  const unconfirmed = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: null,
    childTask: s.childTask,
    parentBook: null,
    childBook: BOOK2,
    parentPay: null,
    childPay: s.childPay,
    cross: true,
    consent: 'unconfirmed',
  }), s.key);
  const merged = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [unconfirmed] }),
    history: s.history,
  });
  assert.equal(merged.exit_code, 2, JSON.stringify(merged));
  assert.equal(merged.reason, 'lineage_cross_book_unverified');
});

test('T10 exit 1 always precedes exit 2', async () => {
  const s = scene();
  const tampered = structuredClone(s.edge);
  tampered.row_hash = '00'.repeat(32);
  const missingAndTamper = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [tampered] }),
    history: s.history,
  });
  assert.equal(missingAndTamper.exit_code, 1, JSON.stringify(missingAndTamper));

  const unsigned = { task_id: s.childTask };
  const receipt2 = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(unsigned, s.childHash)],
      edges: [s.edge],
    }),
    history: s.history,
  });
  assert.equal(receipt2.exit_code, 2, JSON.stringify(receipt2));

  const childHeadPayload = {
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: s.childHash,
    tree_size: 1,
    published_at: '2024-06-01T00:00:00.000Z',
  };
  const proofOnly = {
    schema: 'chit402.receipt_shell.v1',
    task_id: s.childTask,
    inclusion: {
      leaf_hash: s.childHash,
      leaf_index: 0,
      proof: [],
      signed_head: {
        root: s.childHash,
        tree_size: 1,
        signature: signBytes(JSON.stringify(childHeadPayload), 'chit402-tree-head+jwt', s.key),
      },
    },
  };
  const leafOnlyEdge = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
  }), s.key);
  const leafOnlyGot = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(proofOnly, s.childHash)],
      edges: [leafOnlyEdge],
    }),
    history: s.history,
  });
  assert.equal(leafOnlyGot.exit_code, 2, JSON.stringify(leafOnlyGot));

  const receipt2Tamper = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(unsigned, s.childHash)],
      edges: [tampered],
    }),
    history: s.history,
  });
  assert.equal(receipt2Tamper.exit_code, 1, JSON.stringify(receipt2Tamper));
});

test('T11 bound_later, order anomalies, mixed bases, and text defects', async () => {
  const s = scene();
  const later = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: s.parentPay,
    childPay: s.childPay,
    timing: 'bound_later',
  }), s.key);
  const laterGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [later] }),
    history: s.history,
  });
  assert.equal(laterGot.exit_code, 0, JSON.stringify(laterGot));
  assert.equal(laterGot.bound_later_edge_count, 1);

  const equalChild = holder({
    key: s.key,
    taskId: s.childTask,
    rowHash: '22'.repeat(32),
    ref: `solana:${SOL_TX}`,
    asset: SOL_ASSET,
    payer: SOL_PAYER,
    gross: '3000',
    iat: IAT,
  });
  const equalGot = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(equalChild, s.childHash)],
      edges: [s.edge],
    }),
    history: s.history,
  });
  assert.equal(equalGot.exit_code, 0, JSON.stringify(equalGot));

  const lateParent = holder({
    key: s.key,
    taskId: s.parentTask,
    rowHash: '11'.repeat(32),
    ref: `base:0x${'aa'.repeat(32)}`,
    iat: IAT + 50,
  });
  const anomaly = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(lateParent, s.parentHash), wrap(s.child, s.childHash)],
      edges: [s.edge],
    }),
    history: s.history,
  });
  assert.equal(anomaly.exit_code, 2, JSON.stringify(anomaly));
  assert.equal(anomaly.reason, 'lineage_order_anomaly');
  assert.equal(anomaly.order_anomaly_count, 1);

  const shell = corpusShell();
  const mixed = await run({
    bundle: bundle({
      root: shell.inclusion.leaf_hash,
      receipts: [wrap(shell, shell.inclusion.leaf_hash), wrap(s.child, s.childHash)],
      edges: [sealEdge(edgeBody({
        edgeId: 'cd'.repeat(16),
        parentHash: shell.inclusion.leaf_hash,
        childHash: s.childHash,
        parentTask: shell.task_id,
        childTask: s.childTask,
      }), s.key)],
    }),
    history: { entries: [...(await import('../dist/issuer-history.js')).loadBundledIssuerHistory().document.entries, historyEntry(s.key)] },
  });
  assert.ok(mixed.warnings.includes('lineage_order_not_checkable'), JSON.stringify(mixed));

  const editedShell = structuredClone(shell);
  editedShell.issued_at = '1999-01-01T00:00:00.000Z';
  const ignored = await run({
    bundle: bundle({
      root: shell.inclusion.leaf_hash,
      receipts: [wrap(editedShell, shell.inclusion.leaf_hash)],
      edges: [],
    }),
    history: (await import('../dist/issuer-history.js')).loadBundledIssuerHistory().document,
  });
  assert.notEqual(ignored.reason, 'lineage_order_anomaly');

  const dup = `{"schema":"x402.lineage_bundle.v1","schema":"x402.lineage_bundle.v1","bundle_version":1,"root_receipt_hash":"${s.parentHash}","exported_at":"2024-06-02T00:00:00Z","receipts":[],"edges":[],"opaque_nodes":[]}`;
  const dupGot = await run({ bundleText: dup, history: s.history });
  assert.equal(dupGot.exit_code, 1);

  const badUtfFile = writeTemp('bad-utf8.json', 'placeholder');
  writeFileSync(badUtfFile, Buffer.from([0xff, 0xfe, 0xfd]));
  const parentFile = writeTemp('parent-utf8.json', s.parent);
  const badUtfCli = runCli([parentFile, '--offline', '--json', '--lineage', badUtfFile]);
  assert.equal(badUtfCli.status, 1, badUtfCli.stdout + badUtfCli.stderr);

  const lone = `{"schema":"x402.lineage_bundle.v1","bundle_version":1,"root_receipt_hash":"${s.parentHash}","exported_at":"2024-06-02T00:00:00Z","receipts":[],"edges":[],"opaque_nodes":[],"x":"\uD800"}`;
  const loneGot = await run({ bundleText: lone, history: s.history });
  assert.equal(loneGot.exit_code, 1);

  const nested = structuredClone(s.doc);
  nested.edges[0].parent.extra = true;
  const nestedGot = await run({ bundle: nested, history: s.history });
  assert.equal(nestedGot.exit_code, 1);
  assert.equal(nestedGot.reason, 'invalid_lineage_schema');

  const extraTop = sealEdge({
    ...edgeBody({
      edgeId: s.edge.edge_id,
      parentHash: s.parentHash,
      childHash: s.childHash,
      parentTask: s.parentTask,
      childTask: s.childTask,
      parentPay: s.parentPay,
      childPay: s.childPay,
    }),
    extra: true,
  }, s.key);
  const extraGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [extraTop] }),
    history: s.history,
  });
  assert.equal(extraGot.exit_code, 1, JSON.stringify(extraGot));
  assert.equal(extraGot.reason, 'invalid_lineage_schema');

  function shellClaims(taskId, leaf, issued) {
    return {
      attested_at: '2024-06-01T00:03:00.000Z',
      iss: 'chit402',
      issued_at: issued,
      log: { epoch: 1, leaf_hash: leaf, leaf_index: 0 },
      payment: {
        asset: USDC.toLowerCase(),
        gross_amount: '2000',
        payee: `0x${'22'.repeat(20)}`,
        rail: 'usdc',
        ref: `base:0x${'aa'.repeat(32)}`,
        settled_amount: '2000',
      },
      task_id: taskId,
    };
  }
  function syntheticShell(taskId, leaf, issued, extra = {}) {
    return {
      schema: 'chit402.receipt_shell.v1',
      task_id: taskId,
      issued_at: issued,
      public_attestation: { jws: signBytes(publicReceiptPayload(shellClaims(taskId, leaf, issued)), 'chit402-public-receipt+jwt', s.key) },
      inclusion: { leaf_hash: leaf, ...extra },
    };
  }
  const parentShell = syntheticShell(s.parentTask, s.parentHash, '2024-06-01T00:02:00.000Z');
  const childShell = syntheticShell(s.childTask, s.childHash, '2024-06-01T00:01:00.000Z');
  const shellEdge = sealEdge(edgeBody({
    edgeId: 'ef'.repeat(16),
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
  }), s.key);
  const shellAnomaly = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentShell, s.parentHash), wrap(childShell, s.childHash)],
      edges: [shellEdge],
    }),
    history: s.history,
  });
  assert.equal(shellAnomaly.exit_code, 2, JSON.stringify(shellAnomaly));
  assert.equal(shellAnomaly.reason, 'lineage_order_anomaly');

  const editedParent = { ...parentShell, issued_at: '2024-06-01T00:00:00.000Z' };
  const editedOrder = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(editedParent, s.parentHash), wrap(childShell, s.childHash)],
      edges: [shellEdge],
    }),
    history: s.history,
  });
  assert.equal(editedOrder.exit_code, 2, JSON.stringify(editedOrder));
  assert.equal(editedOrder.reason, 'lineage_order_anomaly');

  const headPayload = {
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: s.parentHash,
    tree_size: 1,
    published_at: '2024-06-01T00:00:00.000Z',
  };
  const headDoc = {
    root: s.parentHash,
    tree_size: 1,
    signature: signBytes(JSON.stringify(headPayload), 'chit402-tree-head+jwt', s.key),
  };
  const shellNoIndex = syntheticShell(s.parentTask, s.parentHash, '2024-06-01T00:00:00.000Z', { proof: [] });
  const fallback = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(shellNoIndex, s.parentHash)],
      edges: [],
    }),
    history: s.history,
    signedHead: headDoc,
  });
  assert.equal(fallback.exit_code, 0, JSON.stringify(fallback));
});

test('T12 receipts without --lineage stay unchanged; version 2 is refused', async () => {
  const plain = runCli([holderFixture, '--offline', '--json']);
  const body = JSON.parse(plain.stdout);
  assert.equal(body.lineage, undefined);
  assert.equal(body.exit_code, plain.status);
  const again = runCli([holderFixture, '--offline', '--json']);
  assert.equal(again.stdout, plain.stdout);
  assert.equal(again.status, plain.status);

  const s = scene();
  const rowV2 = sealEdge({
    ...edgeBody({
      edgeId: s.edge.edge_id,
      parentHash: s.parentHash,
      childHash: s.childHash,
      parentTask: s.parentTask,
      childTask: s.childTask,
      parentPay: s.parentPay,
      childPay: s.childPay,
    }),
    row_version: 2,
  }, s.key);
  const rowGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [rowV2] }),
    history: s.history,
  });
  assert.equal(rowGot.exit_code, 1);

  const bundleV2 = { ...s.doc, bundle_version: 2 };
  const bundleGot = await run({ bundle: bundleV2, history: s.history });
  assert.equal(bundleGot.exit_code, 1);
  assert.equal(ISSUER_JWS_TYP.lineageRow[0], 'chit402-lineage-row+jwt');
});
