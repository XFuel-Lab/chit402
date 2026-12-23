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
import { attachLineageVerdict, buildVerifyVerdict, humanVerdictLines } from '../dist/verdict.js';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';
import { buildLineageCorpusInputs } from './lineage-corpus-cases.mjs';
import { buildLineageMutationInputs } from './lineage-mutation-cases.mjs';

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
  nonce,
  extra = {},
}) {
  const payment = { rail: 'usdc', ref, asset, gross_amount: gross };
  if (nonce !== undefined) payment.auth_nonce = nonce;
  const claims = {
    task_id: taskId,
    payload_version: 7,
    iat,
    payment,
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
  let report;
  try {
    report = await evaluateLineage({ offline: true, ...input });
  } catch (err) {
    assert.fail(err instanceof Error ? err.stack || err.message : String(err));
  }
  return { ...report, exit_code: lineageExitCode(report) };
}

function runCli(args, { traceNet = false, input } = {}) {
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
  const result = spawnSync(process.execPath, nodeArgs, { encoding: 'utf8', env, timeout: 30000, input });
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
  assert.equal(got.spend_rollup_label, 'sum of payment-deduplicated verified receipt gross amounts; receipt_count is unique payments');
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
  assert.equal(JSON.parse(badUtfCli.stdout).reason, 'invalid_lineage_bundle_schema');
  assert.match(JSON.parse(badUtfCli.stdout).message, /lineage file is invalid/);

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

function lineageReport(result, extra = {}) {
  return {
    mode: 'enforced',
    result,
    reason: result === 'verified' ? null : (extra.reason ?? (result === 'invalid' ? 'signature_invalid' : 'lineage_incomplete')),
    root_receipt_hash: 'aa'.repeat(32),
    completeness: 'holder_assembled_partial',
    time_basis: 'issuer_issued_at_unanchored',
    node_count: 1,
    verified_receipt_count: result === 'verified' ? 1 : 0,
    opaque_node_count: 0,
    missing_receipt_count: 0,
    edge_count: 0,
    bound_later_edge_count: extra.bound_later_edge_count ?? 0,
    cross_book_edge_count: 0,
    unconfirmed_parent_edge_count: 0,
    unconfirmed_edge_ids: [],
    order_anomaly_count: extra.order_anomaly_count ?? 0,
    order_anomalies: extra.order_anomalies ?? [],
    warnings: extra.warnings ?? [],
    max_depth: 0,
    spend_rollup_label: 'sum of payment-deduplicated verified receipt gross amounts; receipt_count is unique payments',
    spend_by_asset: [],
    ...extra,
  };
}

function paymentVerdict(exit) {
  const base = buildVerifyVerdict({
    version: '0.5.1',
    signatureChecked: true,
    signatureValid: exit !== 1,
    logInclusion: exit === 0 ? 'pass' : 'could_not_check',
    anchor: exit === 0 ? 'pass' : 'could_not_check',
    payerChecked: exit === 0,
    payerMatch: exit === 0,
  });
  return {
    ...base,
    exit_code: exit,
    result: exit === 0 ? 'verified' : exit === 1 ? 'invalid' : 'could_not_check',
    reason: exit === 1 ? 'invalid' : exit === 2 ? 'could_not_check' : null,
  };
}

test('review regressions: receipt exit, verified count, depth, and pairing', async () => {
  const s = scene();
  const v10 = holder({
    key: s.key,
    taskId: s.parentTask,
    rowHash: '11'.repeat(32),
    ref: `base:0x${'aa'.repeat(32)}`,
  });
  const v10Claims = {
    task_id: s.parentTask,
    payload_version: 10,
    iat: IAT,
    payment: v10.payment,
    caller_binding: v10.caller_binding,
  };
  v10.issuer_signature = {
    alg: 'ES256',
    kid: s.key.kid,
    jws: signBytes(JSON.stringify(v10Claims), 'chit402-receipt+jwt', s.key),
  };
  const v10Got = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(v10, s.parentHash)], edges: [] }),
    history: s.history,
  });
  assert.equal(v10Got.exit_code, 1, JSON.stringify(v10Got));

  const shell = corpusShell();
  const bare = structuredClone(shell);
  delete bare.public_attestation;
  const history = (await import('../dist/issuer-history.js')).loadBundledIssuerHistory().document;
  const unattested = await run({
    bundle: bundle({
      root: shell.inclusion.leaf_hash,
      receipts: [wrap(bare, shell.inclusion.leaf_hash)],
      edges: [],
    }),
    history,
  });
  assert.equal(unattested.verified_receipt_count, 0, JSON.stringify(unattested));
  assert.equal(unattested.spend_by_asset.length, 0, JSON.stringify(unattested));
  assert.notEqual(unattested.exit_code, 0, JSON.stringify(unattested));

  const key = syntheticIssuerKey('lineage-rows disconnected depth');
  const discHistory = { entries: [historyEntry(key)] };
  const make = (n) => {
    const taskId = `xfuel-00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
    const rowHash = n.toString(16).padStart(64, '0');
    const receipt = holder({ key, taskId, rowHash, ref: `base:0x${'aa'.repeat(32)}` });
    return { taskId, receipt, hash: receiptLeafHash(taskId, rowHash) };
  };
  const root = make(1);
  const chain = [];
  for (let i = 0; i < 66; i += 1) chain.push(make(200 + i));
  const discEdges = [];
  for (let i = 0; i < 65; i += 1) {
    discEdges.push(sealEdge(edgeBody({
      edgeId: (i + 1).toString(16).padStart(32, '0'),
      parentHash: chain[i].hash,
      childHash: chain[i + 1].hash,
      parentTask: chain[i].taskId,
      childTask: chain[i + 1].taskId,
    }), key));
  }
  const disconnected = await run({
    bundle: bundle({
      root: root.hash,
      receipts: [wrap(root.receipt, root.hash), ...chain.map((node) => wrap(node.receipt, node.hash))],
      edges: discEdges,
    }),
    history: discHistory,
  });
  assert.equal(disconnected.exit_code, 1, JSON.stringify(disconnected));
  assert.equal(disconnected.reason, 'lineage_depth_exceeded');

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
  const holderNoBook = {
    ...withoutBook(s.parent),
    parent_ref: s.childHash,
    inclusion: { leaf: s.parentHash, leaf_index: 0, proof: [] },
  };
  const stripped = { ...holderNoBook };
  delete stripped.parent_ref;
  const paired = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [
        wrap(stripped, s.parentHash),
        wrap(s.child, s.childHash),
      ],
      edges: [s.edge],
    }),
    history: s.history,
    signedHead: headDoc,
    receipt: holderNoBook,
  });
  assert.equal(paired.exit_code, 0, JSON.stringify(paired));

  const absent = await run({
    bundle: s.doc,
    history: s.history,
    receipt: holder({
      key: s.key,
      taskId: 'xfuel-00000000-0000-4000-8000-0000000000ff',
      rowHash: 'ff'.repeat(32),
      ref: `base:0x${'aa'.repeat(32)}`,
    }),
  });
  assert.equal(absent.exit_code, 1, JSON.stringify(absent));
  assert.equal(absent.reason, 'lineage_receipt_binding_mismatch');
});

test('named mutation survivors and remaining review branches', async () => {
  const s = scene();
  const shell = corpusShell();
  const bundled = (await import('../dist/issuer-history.js')).loadBundledIssuerHistory().document;
  const merged = { entries: [...bundled.entries, historyEntry(s.key)] };

  const gapPay = payKey({
    tx: shell.payment_tx?.startsWith('0x') ? shell.payment_tx : `0x${'aa'.repeat(32)}`,
    payer: PAYER,
  });
  const gapEdge = sealEdge(edgeBody({
    edgeId: 'aa'.repeat(16),
    parentHash: shell.inclusion.leaf_hash,
    childHash: s.childHash,
    parentTask: shell.task_id,
    childTask: s.childTask,
    parentPay: {
      chain_id: 'eip155:8453',
      tx_ref: typeof shell.payment_tx === 'string' ? shell.payment_tx : `0x${'11'.repeat(32)}`,
      asset: USDC,
      payer: PAYER,
      auth_nonce: null,
    },
    childPay: s.childPay,
  }), s.key);
  const gapGot = await run({
    bundle: bundle({
      root: shell.inclusion.leaf_hash,
      receipts: [wrap(shell, shell.inclusion.leaf_hash), wrap(s.child, s.childHash)],
      edges: [gapEdge],
    }),
    history: merged,
  });
  assert.equal(gapGot.exit_code, 2, JSON.stringify(gapGot));
  assert.equal(gapGot.reason, 'lineage_payment_key_not_checkable');
  void gapPay;

  const payerMismatch = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: { ...s.parentPay, payer: `0x${'11'.repeat(20)}` },
    childPay: s.childPay,
  }), s.key);
  const payerGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [payerMismatch] }),
    history: s.history,
  });
  assert.equal(payerGot.exit_code, 1, JSON.stringify(payerGot));
  assert.equal(payerGot.reason, 'lineage_payment_key_mismatch');

  const keyB = syntheticIssuerKey('lineage-rows second trusted');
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
  const crossed = {
    ...body,
    row_hash: sha256(canonical),
    signature: {
      alg: 'ES256',
      kid: keyB.kid,
      jws: signHeader({ alg: 'ES256', typ: 'chit402-lineage-row+jwt', kid: s.key.kid }, canonical, s.key),
    },
  };
  const crossedGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [crossed] }),
    history: { entries: [historyEntry(s.key), historyEntry(keyB)] },
  });
  assert.equal(crossedGot.exit_code, 1, JSON.stringify(crossedGot));

  for (const typ of ['chit402-receipt+jwt', 'chit402-book-seq+jwt', 'chit402-identity-row+jwt']) {
    const wrong = {
      ...body,
      row_hash: sha256(canonical),
      signature: { alg: 'ES256', kid: s.key.kid, jws: signBytes(canonical, typ, s.key) },
    };
    const typGot = await run({
      bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [wrong] }),
      history: s.history,
    });
    assert.equal(typGot.exit_code, 1, JSON.stringify({ typ, typGot }));
  }

  const conflictReceipt = { ...s.parent, task_id: s.parent.task_id, note: 'other-bytes' };
  const conflict = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(conflictReceipt, s.parentHash), wrap(s.child, s.childHash)],
      edges: [s.edge],
    }),
    history: s.history,
  });
  assert.equal(conflict.exit_code, 1, JSON.stringify(conflict));
  assert.equal(conflict.reason, 'lineage_conflicting_receipt');

  const retiredOpen = await run({
    bundle: s.doc,
    history: { entries: [historyEntry(s.key, { status: 'retired', not_after: null })] },
  });
  assert.equal(retiredOpen.exit_code, 1, JSON.stringify(retiredOpen));

  const mixedParent = holder({
    key: s.key,
    taskId: s.parentTask,
    rowHash: '11'.repeat(32),
    ref: `base:0x${'aa'.repeat(32)}`,
    iat: IAT + 3600,
  });
  function shellClaims(taskId, leaf, issued) {
    return {
      attested_at: '2024-06-01T00:03:00.000Z',
      iss: 'chit402',
      issued_at: issued,
      log: { epoch: 1, leaf_hash: leaf, leaf_index: 0 },
      payment: {
        asset: USDC.toLowerCase(),
        gross_amount: '3000',
        payee: `0x${'22'.repeat(20)}`,
        rail: 'usdc',
        ref: `base:0x${'bb'.repeat(32)}`,
        settled_amount: '3000',
      },
      task_id: taskId,
    };
  }
  const childShell = {
    schema: 'chit402.receipt_shell.v1',
    task_id: s.childTask,
    issued_at: '2024-06-01T00:00:00.000Z',
    public_attestation: { jws: signBytes(publicReceiptPayload(shellClaims(s.childTask, s.childHash, '2024-06-01T00:00:00.000Z')), 'chit402-public-receipt+jwt', s.key) },
    inclusion: { leaf_hash: s.childHash },
  };
  const mixed = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(mixedParent, s.parentHash), wrap(childShell, s.childHash)],
      edges: [sealEdge(edgeBody({
        edgeId: 'bb'.repeat(16),
        parentHash: s.parentHash,
        childHash: s.childHash,
        parentTask: s.parentTask,
        childTask: s.childTask,
      }), s.key)],
    }),
    history: s.history,
  });
  assert.equal(mixed.order_anomaly_count, 0, JSON.stringify(mixed));
  assert.ok(mixed.warnings.includes('lineage_order_not_checkable'), JSON.stringify(mixed));

  const headPayload = {
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: shell.inclusion.leaf_hash,
    tree_size: shell.inclusion.signed_head.tree_size,
    published_at: '2024-06-01T00:00:00.000Z',
  };
  const fallbackHead = {
    root: shell.inclusion.signed_head.root,
    tree_size: shell.inclusion.signed_head.tree_size,
    signature: shell.inclusion.signed_head.signature,
  };
  const mismatched = structuredClone(shell);
  delete mismatched.inclusion.signed_head;
  mismatched.inclusion.leaf_index = 0;
  const indexGot = await run({
    bundle: bundle({
      root: shell.inclusion.leaf_hash,
      receipts: [wrap(mismatched, shell.inclusion.leaf_hash)],
      edges: [],
    }),
    history: bundled,
    signedHead: fallbackHead,
  });
  assert.equal(indexGot.exit_code, 1, JSON.stringify(indexGot));
  assert.equal(indexGot.reason, 'lineage_receipt_binding_mismatch');
  void headPayload;

  const upper = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: { ...s.parentPay, tx_ref: `0X${'aa'.repeat(32)}` },
    childPay: s.childPay,
  }), s.key);
  const upperGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [upper] }),
    history: s.history,
  });
  assert.equal(upperGot.exit_code, 0, JSON.stringify(upperGot));

  const padded = signBytes(JSON.stringify({
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: s.parentHash,
    tree_size: 1,
    published_at: '2024-06-01T00:00:00.000Z',
  }), 'chit402-tree-head+jwt', s.key);
  const nonCanon = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [] }),
    history: s.history,
    signedHead: { root: s.parentHash, tree_size: 1, signature: `${padded}=` },
  });
  assert.equal(nonCanon.exit_code, 1, JSON.stringify(nonCanon));

  const surrogateHead = {
    root: s.parentHash,
    tree_size: 1,
    signature: padded,
    note: '\uD800',
  };
  const surrogateGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [] }),
    history: s.history,
    signedHead: surrogateHead,
  });
  assert.equal(surrogateGot.exit_code, 1, JSON.stringify(surrogateGot));

  const oversizedEdge = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: `${'t'.repeat(40_000)}`,
    parentPay: s.parentPay,
    childPay: s.childPay,
  }), s.key);
  const oversized = await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [oversizedEdge] }),
    history: s.history,
  });
  assert.equal(oversized.exit_code, 1, JSON.stringify(oversized));
  assert.equal(oversized.reason, 'lineage_input_limit_exceeded');

  const pinOnly = await run({
    bundle: s.doc,
    history: s.history,
    trustedKids: ['not-the-kid'],
  });
  assert.equal(pinOnly.exit_code, 1, JSON.stringify(pinOnly));

  const shellPin = await run({
    bundle: bundle({
      root: shell.inclusion.leaf_hash,
      receipts: [wrap(shell, shell.inclusion.leaf_hash)],
      edges: [],
    }),
    history: bundled,
    trustedKids: ['not-the-kid'],
  });
  assert.equal(shellPin.exit_code, 1, JSON.stringify(shellPin));

  const unsignedHolder = { task_id: s.parentTask, inclusion: { leaf: s.parentHash } };
  const unsignedGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(unsignedHolder, s.parentHash)], edges: [] }),
    history: s.history,
  });
  assert.equal(unsignedGot.exit_code, 2, JSON.stringify(unsignedGot));

  const retiredHead = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap({ ...withoutBook(s.parent), inclusion: { leaf: s.parentHash, leaf_index: 0, proof: [] } }, s.parentHash)],
      edges: [],
    }),
    history: { entries: [historyEntry(s.key, { status: 'retired', not_after: null })] },
    signedHead: {
      root: s.parentHash,
      tree_size: 1,
      signature: padded,
    },
  });
  assert.equal(retiredHead.exit_code, 1, JSON.stringify(retiredHead));
});

test('verdict lineage exit precedence and human lines', () => {
  const results = {
    0: lineageReport('verified'),
    1: lineageReport('invalid'),
    2: lineageReport('incomplete'),
  };
  for (const payment of [0, 1, 2]) {
    for (const lineage of [0, 1, 2]) {
      const attached = attachLineageVerdict(paymentVerdict(payment), results[lineage]);
      const want = payment === 1 || lineage === 1 ? 1 : payment === 2 || lineage === 2 ? 2 : 0;
      assert.equal(attached.exit_code, want, `${payment},${lineage}`);
      assert.equal(attached.lineage.result, results[lineage].result);
    }
  }
  const mixed12 = attachLineageVerdict(paymentVerdict(1), results[2]);
  const mixed21 = attachLineageVerdict(paymentVerdict(2), results[1]);
  assert.equal(mixed12.exit_code, 1);
  assert.equal(mixed21.exit_code, 1);

  for (const code of [0, 1, 2]) {
    const lines = humanVerdictLines(attachLineageVerdict(paymentVerdict(0), results[code])).join('\n');
    assert.match(lines, /Lineage:/);
    assert.match(lines, /completeness: holder_assembled_partial/);
    assert.doesNotMatch(lines, /bound after settlement/);
  }
  const paymentInvalid = attachLineageVerdict(paymentVerdict(1), results[1]);
  assert.equal(paymentInvalid.exit_code, 1);
  assert.notEqual(paymentInvalid.message, 'The lineage bundle does not verify.');
  const lineageInvalid = attachLineageVerdict(paymentVerdict(0), results[1]);
  assert.equal(lineageInvalid.message, 'The lineage bundle does not verify.');
  assert.equal(lineageInvalid.result, 'invalid');
  const lineageGap = attachLineageVerdict(paymentVerdict(0), results[2]);
  assert.equal(lineageGap.exit_code, 2);
  assert.equal(lineageGap.result, 'could_not_check');
  assert.equal(lineageGap.message, 'A lineage check could not be completed.');
  const paymentGap = attachLineageVerdict(paymentVerdict(2), results[0]);
  assert.equal(paymentGap.exit_code, 2);
  assert.notEqual(paymentGap.message, 'A lineage check could not be completed.');
  const later = humanVerdictLines(attachLineageVerdict(paymentVerdict(0), lineageReport('verified', { bound_later_edge_count: 1 }))).join('\n');
  assert.match(later, /bound after settlement/);
  const anomalyLines = humanVerdictLines(attachLineageVerdict(paymentVerdict(0), lineageReport('incomplete', {
    reason: 'lineage_order_anomaly',
    order_anomaly_count: 1,
    order_anomalies: [{ edge_id: 'aa'.repeat(16), parent_time: '2024-06-01T00:00:02Z', child_time: '2024-06-01T00:00:01Z' }],
  }))).join('\n');
  assert.match(anomalyLines, /lineage_order_anomaly/);
});

test('standalone and paired CLI lineage modes', async () => {
  const shell = corpusShell();
  const bundledPath = fileURLToPath(new URL('../issuer-history.snapshot.json', import.meta.url));
  const okDoc = bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(shell, shell.inclusion.leaf_hash)],
    edges: [],
  });
  const okFile = writeTemp('standalone-ok.json', okDoc);
  const okJson = runCli(['--lineage', okFile, '--offline', '--json'], { traceNet: true });
  assert.equal(okJson.status, 0, okJson.stdout + okJson.stderr);
  assert.equal(okJson.calls.length, 0, okJson.calls.join('\n'));
  const okBody = JSON.parse(okJson.stdout);
  assert.equal(okBody.exit_code, 0);
  assert.equal(okBody.lineage.result, 'verified');

  const okHuman = runCli(['--lineage', okFile, '--offline']);
  assert.equal(okHuman.status, 0, okHuman.stdout + okHuman.stderr);
  assert.match(okHuman.stdout, /VERIFIED/);
  assert.match(okHuman.stdout, /completeness: holder_assembled_partial/);
  assert.doesNotMatch(okHuman.stdout, /bound after settlement/);

  const none = runCli([]);
  assert.equal(none.status, 1);
  assert.match(none.stdout, /Usage:/);
  const lineageNeeds = runCli(['--lineage', '--offline', '--json']);
  assert.equal(lineageNeeds.status, 1, lineageNeeds.stdout + lineageNeeds.stderr);
  assert.equal(JSON.parse(lineageNeeds.stdout).reason, 'unreadable');
  assert.match(JSON.parse(lineageNeeds.stdout).message, /--lineage needs a file/);
  const headNeeds = runCli(['--lineage', okFile, '--signed-head', '--offline', '--json']);
  assert.equal(headNeeds.status, 1, headNeeds.stdout + headNeeds.stderr);
  assert.equal(JSON.parse(headNeeds.stdout).reason, 'unreadable');
  assert.match(JSON.parse(headNeeds.stdout).message, /--signed-head needs a file/);
  const rowsNeed = runCli([holderFixture, '--offline', '--json', '--identity-rows']);
  assert.equal(JSON.parse(rowsNeed.stdout).reason, 'unreadable');
  const policyNeed = runCli([holderFixture, '--offline', '--json', '--identity-policy']);
  assert.equal(JSON.parse(policyNeed.stdout).reason, 'unreadable');
  const rowsOnly = writeTemp('rows-only.json', []);
  const rowsCli = runCli([holderFixture, '--offline', '--json', '--identity-rows', rowsOnly]);
  assert.equal(typeof JSON.parse(rowsCli.stdout).identity, 'object', rowsCli.stdout + rowsCli.stderr);
  const policyOnly = writeTemp('policy-only.json', {
    schema: 'chit402.identity_policy.v1',
    policy_version: 1,
    canon: 'chit402-jcs-v1',
    required_sources: [],
  });
  const policyCli = runCli([holderFixture, '--offline', '--json', '--identity-policy', policyOnly]);
  assert.equal(typeof JSON.parse(policyCli.stdout).identity, 'object', policyCli.stdout + policyCli.stderr);
  const rowsAndLineage = runCli([holderFixture, '--offline', '--json', '--identity-rows', rowsOnly, '--lineage', okFile]);
  const rowsAndLineageBody = JSON.parse(rowsAndLineage.stdout);
  assert.equal(typeof rowsAndLineageBody.identity, 'object', rowsAndLineage.stdout + rowsAndLineage.stderr);
  assert.equal(typeof rowsAndLineageBody.lineage, 'object', rowsAndLineage.stdout + rowsAndLineage.stderr);
  const twoReceipts = runCli([holderFixture, holderFixture, '--lineage', okFile, '--offline', '--json']);
  assert.equal(twoReceipts.status, 1, twoReceipts.stdout + twoReceipts.stderr);
  const offlineUrl = runCli(['https://example.test/receipt.json', '--offline', '--json']);
  assert.equal(offlineUrl.status, 2, offlineUrl.stdout + offlineUrl.stderr);
  assert.equal(JSON.parse(offlineUrl.stdout).reason, 'offline_url_input');
  const served = writeTemp('served.json', { ok: true });
  const servedCli = runCli([holderFixture, '--served-response', served, '--offline']);
  assert.doesNotMatch(servedCli.stdout + servedCli.stderr, /served: not_checked/);

  const bad = structuredClone(shell);
  bad.inclusion.leaf_hash = `${bad.inclusion.leaf_hash.slice(0, 63)}${bad.inclusion.leaf_hash.endsWith('0') ? '1' : '0'}`;
  const badFile = writeTemp('standalone-bad.json', bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(bad, shell.inclusion.leaf_hash)],
    edges: [],
  }));
  const badCli = runCli(['--lineage', badFile, '--offline', '--json']);
  assert.equal(badCli.status, 1, badCli.stdout + badCli.stderr);
  assert.equal(JSON.parse(badCli.stdout).result, 'invalid');
  const badHuman = runCli(['--lineage', badFile, '--offline']);
  assert.equal(badHuman.status, 1, badHuman.stdout + badHuman.stderr);
  assert.match(badHuman.stdout, /INVALID/);

  const bare = structuredClone(shell);
  delete bare.public_attestation;
  const gapFile = writeTemp('standalone-gap.json', bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(bare, shell.inclusion.leaf_hash)],
    edges: [],
  }));
  const gapCli = runCli(['--lineage', gapFile, '--offline', '--json']);
  assert.equal(gapCli.status, 2, gapCli.stdout + gapCli.stderr);
  assert.equal(JSON.parse(gapCli.stdout).result, 'could_not_check');
  const gapHuman = runCli(['--lineage', gapFile, '--offline']);
  assert.equal(gapHuman.status, 2, gapHuman.stdout + gapHuman.stderr);
  assert.match(gapHuman.stdout, /COULD_NOT_CHECK/);

  const stripped = structuredClone(shell);
  const head = stripped.inclusion.signed_head;
  delete stripped.inclusion.signed_head;
  const headFile = writeTemp('head.json', head);
  const strippedFile = writeTemp('standalone-head.json', bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(stripped, shell.inclusion.leaf_hash)],
    edges: [],
  }));
  const headCli = runCli(['--lineage', strippedFile, '--signed-head', headFile, '--offline', '--json']);
  assert.equal(headCli.status, 0, headCli.stdout + headCli.stderr);

  const historyCli = runCli(['--lineage', okFile, '--issuer-history', bundledPath, '--offline', '--json']);
  assert.equal(historyCli.status, 0, historyCli.stdout + historyCli.stderr);

  const junkHistory = writeTemp('junk-history.json', { schema: 'nope' });
  const junkCli = runCli(['--lineage', okFile, '--issuer-history', junkHistory, '--offline', '--json']);
  assert.equal(junkCli.status, 1, junkCli.stdout + junkCli.stderr);
  const dupHistory = writeTemp('dup-history.json', '{"schema":"a","schema":"b"}');
  const dupCli = runCli(['--lineage', okFile, '--issuer-history', dupHistory, '--offline', '--json']);
  assert.equal(dupCli.status, 1, dupCli.stdout + dupCli.stderr);
  const badHistoryJson = writeTemp('bad-history.json', '{');
  const badHistoryCli = runCli(['--lineage', okFile, '--issuer-history', badHistoryJson, '--offline', '--json']);
  assert.equal(badHistoryCli.status, 1, badHistoryCli.stdout + badHistoryCli.stderr);
  const surrogateHistory = writeTemp('sur-history.json', '{"schema":"\uD800"}');
  const surrogateCli = runCli(['--lineage', okFile, '--issuer-history', surrogateHistory, '--offline', '--json']);
  assert.equal(surrogateCli.status, 1, surrogateCli.stdout + surrogateCli.stderr);
  const bundledDoc = JSON.parse(readFileSync(bundledPath, 'utf8'));
  const brokenSig = structuredClone(bundledDoc);
  brokenSig.issuer_signature.jws = `${brokenSig.issuer_signature.jws.slice(0, -2)}aa`;
  const brokenSigFile = writeTemp('broken-history.json', brokenSig);
  const brokenSigCli = runCli(['--lineage', okFile, '--issuer-history', brokenSigFile, '--offline', '--json']);
  assert.equal(brokenSigCli.status, 1, brokenSigCli.stdout + brokenSigCli.stderr);
  const bundledText = readFileSync(bundledPath, 'utf8');
  const dupBundled = writeTemp('dup-bundled-history.json', bundledText.replace('{', '{"schema":"dup",'));
  const dupBundledCli = runCli(['--lineage', okFile, '--issuer-history', dupBundled, '--offline', '--json']);
  assert.equal(dupBundledCli.status, 1, dupBundledCli.stdout + dupBundledCli.stderr);
  const surBundled = structuredClone(bundledDoc);
  surBundled.note = '\uD800';
  const surBundledFile = writeTemp('sur-bundled-history.json', surBundled);
  const surBundledCli = runCli(['--lineage', okFile, '--issuer-history', surBundledFile, '--offline', '--json']);
  assert.equal(surBundledCli.status, 1, surBundledCli.stdout + surBundledCli.stderr);

  const staleHistory = fileURLToPath(new URL('./fixtures/public/issuer-history-v1.json', import.meta.url));
  const staleCli = runCli(['--lineage', okFile, '--issuer-history', staleHistory, '--offline', '--json']);
  assert.equal(staleCli.status, 1, staleCli.stdout + staleCli.stderr);
  assert.equal(JSON.parse(staleCli.stdout).reason, 'issuer_history_invalid');
  assert.equal(JSON.parse(staleCli.stdout).exit_code, 1);

  const laterScene = scene();
  const laterEdge = sealEdge(edgeBody({
    edgeId: laterScene.edge.edge_id,
    parentHash: laterScene.parentHash,
    childHash: laterScene.childHash,
    parentTask: laterScene.parentTask,
    childTask: laterScene.childTask,
    parentPay: laterScene.parentPay,
    childPay: laterScene.childPay,
    timing: 'bound_later',
  }), laterScene.key);
  const laterFile = writeTemp('standalone-bound-later.json', bundle({
    root: laterScene.parentHash,
    receipts: laterScene.doc.receipts,
    edges: [laterEdge],
  }));
  const trustDir = mkdtempSync(path.join(tmpdir(), 'chit402-lin-'));
  const trustFile = path.join(trustDir, 'history.json');
  const preload = path.join(trustDir, 'preload.cjs');
  writeFileSync(trustFile, JSON.stringify(laterScene.history));
  writeFileSync(preload, [
    "const fs = require('fs');",
    `const hist = require(${JSON.stringify(fileURLToPath(new URL('../dist/issuer-history.js', import.meta.url)))});`,
    `const bytes = fs.readFileSync(${JSON.stringify(trustFile)}, 'utf8');`,
    'hist.loadBundledIssuerHistory = () => ({ document: JSON.parse(bytes), bytes });',
    '',
  ].join('\n'));
  const laterEnv = { ...process.env };
  delete laterEnv.NODE_TEST_CONTEXT;
  const laterHuman = spawnSync(process.execPath, ['--require', preload, cli, '--lineage', laterFile, '--offline'], {
    encoding: 'utf8',
    env: laterEnv,
    timeout: 30000,
  });
  assert.equal(laterHuman.status, 0, `${laterHuman.stdout}${laterHuman.stderr}`);
  assert.match(laterHuman.stdout, /VERIFIED/);
  assert.match(laterHuman.stdout, /Some lineage edges were bound after settlement\./);
  assert.doesNotMatch(laterHuman.stdout, /"bound_later_edge_count"/);

  const signedOnly = runCli([holderFixture, '--signed-head', headFile, '--offline', '--json']);
  assert.equal(signedOnly.status, 1, signedOnly.stdout + signedOnly.stderr);
  const signedBody = JSON.parse(signedOnly.stdout);
  assert.match(String(signedBody.message || signedBody.reason), /signed-head requires --lineage|signature_invalid/);

  const huge = writeTemp('huge-lineage.json', 'x'.repeat(2 * 1024 * 1024 + 8));
  const hugeCli = runCli(['--lineage', huge, '--offline', '--json']);
  assert.equal(hugeCli.status, 1, hugeCli.stdout + hugeCli.stderr);
  const hugeBody = JSON.parse(hugeCli.stdout);
  assert.equal(hugeBody.reason, 'lineage_input_limit_exceeded');
  assert.match(hugeBody.message, /lineage input is too large/);

  const exactDoc = structuredClone(okDoc);
  exactDoc.receipts[0].receipt.pad = '';
  const exactBase = JSON.stringify(exactDoc);
  exactDoc.receipts[0].receipt.pad = 'p'.repeat(2 * 1024 * 1024 - Buffer.byteLength(exactBase));
  const exactText = JSON.stringify(exactDoc);
  assert.equal(Buffer.byteLength(exactText), 2 * 1024 * 1024);
  const exact = writeTemp('exact-lineage.json', exactText);
  const exactCli = runCli(['--lineage', exact, '--offline', '--json']);
  assert.notEqual(JSON.parse(exactCli.stdout).reason, 'lineage_input_limit_exceeded');

  const hugeHead = writeTemp('huge-head.json', 'x'.repeat(128 * 1024 + 8));
  const hugeHeadCli = runCli(['--lineage', okFile, '--signed-head', hugeHead, '--offline', '--json']);
  assert.equal(hugeHeadCli.status, 1, hugeHeadCli.stdout + hugeHeadCli.stderr);
  assert.equal(JSON.parse(hugeHeadCli.stdout).reason, 'lineage_input_limit_exceeded');
  assert.match(JSON.parse(hugeHeadCli.stdout).message, /signed head file is too large/);

  const badHeadUtf = writeTemp('bad-head.json', 'placeholder');
  writeFileSync(badHeadUtf, Buffer.from([0xff, 0xfe, 0xfd]));
  const badHeadCli = runCli(['--lineage', okFile, '--signed-head', badHeadUtf, '--offline', '--json']);
  assert.equal(badHeadCli.status, 1, badHeadCli.stdout + badHeadCli.stderr);
  assert.equal(JSON.parse(badHeadCli.stdout).reason, 'signature_invalid');
  assert.match(JSON.parse(badHeadCli.stdout).message, /signed head file is invalid/);
  const badLineageUtf = writeTemp('bad-lineage-utf8.json', 'placeholder');
  writeFileSync(badLineageUtf, Buffer.from([0xff, 0xfe, 0xfd]));
  const badLineageUtfCli = runCli(['--lineage', badLineageUtf, '--offline', '--json']);
  assert.equal(badLineageUtfCli.status, 1, badLineageUtfCli.stdout + badLineageUtfCli.stderr);
  assert.equal(JSON.parse(badLineageUtfCli.stdout).reason, 'invalid_lineage_bundle_schema');
  assert.match(JSON.parse(badLineageUtfCli.stdout).message, /lineage file is invalid/);

  const missingHead = runCli(['--lineage', okFile, '--signed-head', path.join(tmpdir(), 'chit402-missing-head.json'), '--offline', '--json']);
  assert.equal(missingHead.status, 1, missingHead.stdout + missingHead.stderr);

  const missingLineage = runCli(['--lineage', path.join(tmpdir(), 'chit402-missing-lineage.json'), '--offline', '--json']);
  assert.equal(missingLineage.status, 1, missingLineage.stdout + missingLineage.stderr);

  const s = scene();
  const receiptFile = writeTemp('paired-parent.json', s.parent);
  const bundleFile = writeTemp('paired-bundle.json', s.doc);
  const shellFile = writeTemp('shell.json', shell);
  const pairedShell = runCli([shellFile, '--lineage', okFile, '--offline', '--json']);
  const pairedShellBody = JSON.parse(pairedShell.stdout);
  assert.equal(pairedShellBody.lineage?.result, 'verified', pairedShell.stdout + pairedShell.stderr);
  assert.equal(typeof pairedShellBody.checks, 'object');
  assert.equal(pairedShell.status, 0, pairedShell.stdout + pairedShell.stderr);

  const paired = runCli([receiptFile, '--lineage', bundleFile, '--offline', '--json']);
  assert.equal(paired.status, 1, paired.stdout + paired.stderr);
  const pairedBody = JSON.parse(paired.stdout);
  assert.equal(pairedBody.lineage != null || pairedBody.reason != null, true);
  const pairedHuman = runCli([receiptFile, '--lineage', bundleFile, '--offline']);
  assert.match(pairedHuman.stdout + pairedHuman.stderr, /Lineage:|INVALID|COULD_NOT_CHECK|VERIFIED/);

  const missingLineageRead = runCli(['--lineage', path.join(tmpdir(), 'no-such-lineage-dir', 'missing.json'), '--offline', '--json']);
  assert.equal(missingLineageRead.status, 1);
  assert.match(JSON.parse(missingLineageRead.stdout).message, /lineage file/);
  const missingHeadRead = runCli(['--lineage', okFile, '--signed-head', path.join(tmpdir(), 'no-such-head-dir', 'missing.json'), '--offline', '--json']);
  assert.equal(missingHeadRead.status, 1);
  assert.match(JSON.parse(missingHeadRead.stdout).message, /signed head file/);
});

test('stdin receipt uses the same --lineage bundle membership check as a file', () => {
  const shell = corpusShell();
  const okDoc = bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(shell, shell.inclusion.leaf_hash)],
    edges: [],
  });
  const okFile = writeTemp('stdin-lineage-ok.json', okDoc);
  const shellFile = writeTemp('stdin-shell.json', shell);
  const fileIn = runCli([shellFile, '--lineage', okFile, '--offline', '--json']);
  const stdinIn = runCli(['-', '--lineage', okFile, '--offline', '--json'], { input: JSON.stringify(shell) });
  assert.equal(fileIn.status, 0, fileIn.stdout + fileIn.stderr);
  assert.equal(stdinIn.status, fileIn.status, stdinIn.stdout + stdinIn.stderr);
  assert.equal(JSON.parse(stdinIn.stdout).lineage.result, JSON.parse(fileIn.stdout).lineage.result);

  const outsider = scene().parent;
  const outsiderFile = writeTemp('stdin-outsider.json', outsider);
  const fileOut = runCli([outsiderFile, '--lineage', okFile, '--offline', '--json']);
  const stdinOut = runCli(['-', '--lineage', okFile, '--offline', '--json'], { input: JSON.stringify(outsider) });
  const fileOutBody = JSON.parse(fileOut.stdout);
  const stdinOutBody = JSON.parse(stdinOut.stdout);
  assert.equal(fileOut.status, 1, fileOut.stdout + fileOut.stderr);
  assert.equal(fileOutBody.lineage?.reason, 'lineage_receipt_binding_mismatch', fileOut.stdout);
  assert.equal(stdinOut.status, fileOut.status, stdinOut.stdout + stdinOut.stderr);
  assert.equal(stdinOutBody.lineage?.reason, 'lineage_receipt_binding_mismatch', stdinOut.stdout);
});

test('standalone --lineage evaluates identity flags and fails closed on an invalid policy', () => {
  const shell = corpusShell();
  const okDoc = bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(shell, shell.inclusion.leaf_hash)],
    edges: [],
  });
  const okFile = writeTemp('standalone-identity-ok.json', okDoc);
  const invalidPolicy = writeTemp('standalone-bad-policy.json', {
    schema: 'chit402.identity_policy.v1',
    policy_version: 1,
  });
  const badPolicyCli = runCli(['--lineage', okFile, '--offline', '--json', '--identity-policy', invalidPolicy]);
  assert.equal(badPolicyCli.status, 1, badPolicyCli.stdout + badPolicyCli.stderr);
  const badPolicyBody = JSON.parse(badPolicyCli.stdout);
  assert.equal(badPolicyBody.reason, 'invalid_policy');
  assert.equal(badPolicyBody.identity?.reason, 'invalid_policy');
  assert.equal(badPolicyBody.lineage?.result, 'verified');

  const badPolicyHuman = runCli(['--lineage', okFile, '--offline', '--identity-policy', invalidPolicy]);
  assert.equal(badPolicyHuman.status, 1, badPolicyHuman.stdout + badPolicyHuman.stderr);
  assert.match(badPolicyHuman.stdout, /INVALID/);
  assert.match(badPolicyHuman.stdout, /invalid_policy/);

  const rowsFile = writeTemp('standalone-rows.json', []);
  const rowsCli = runCli(['--lineage', okFile, '--offline', '--json', '--identity-rows', rowsFile]);
  const rowsBody = JSON.parse(rowsCli.stdout);
  assert.equal(typeof rowsBody.identity, 'object', rowsCli.stdout + rowsCli.stderr);
  assert.equal(rowsBody.identity.mode, 'informational');
  assert.equal(rowsBody.identity.result, 'not_checked');
  assert.equal(rowsBody.lineage?.result, 'verified');

  const rowsHuman = runCli(['--lineage', okFile, '--offline', '--identity-rows', rowsFile]);
  assert.equal(rowsHuman.status, 0, rowsHuman.stdout + rowsHuman.stderr);
  assert.match(rowsHuman.stdout, /Identity rows: not checked \(no receipt to join\)/);
  assert.doesNotMatch(rowsHuman.stdout, /signatures and bindings checked/);

  const invalidRows = writeTemp('standalone-bad-rows.json', [{ schema: 'x402.identity_row.v1' }]);
  const invalidRowsHuman = runCli(['--lineage', okFile, '--offline', '--identity-rows', invalidRows]);
  assert.equal(invalidRowsHuman.status, 1, invalidRowsHuman.stdout + invalidRowsHuman.stderr);
  assert.match(invalidRowsHuman.stdout, /INVALID/);
  assert.match(invalidRowsHuman.stdout, /Identity rows: INVALID \(invalid_row_schema\)/);
  assert.match(invalidRowsHuman.stdout, /Identity row: INVALID \(invalid_row_schema\)/);
  assert.doesNotMatch(invalidRowsHuman.stdout, /signatures and bindings checked/);
  assert.doesNotMatch(invalidRowsHuman.stdout, /informational only/);

  assert.match(badPolicyHuman.stdout, /Identity row: INVALID \(invalid_policy\)/);
  assert.doesNotMatch(badPolicyHuman.stdout, /signatures and bindings checked/);
  assert.doesNotMatch(badPolicyHuman.stdout, /informational only/);
});

test('standalone lineage and identity exit and reason precedence', () => {
  const shell = corpusShell();
  const okFile = writeTemp('precedence-ok.json', bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(shell, shell.inclusion.leaf_hash)],
    edges: [],
  }));
  const bad = structuredClone(shell);
  bad.inclusion.leaf_hash = `${bad.inclusion.leaf_hash.slice(0, 63)}${bad.inclusion.leaf_hash.endsWith('0') ? '1' : '0'}`;
  const invalidFile = writeTemp('precedence-invalid.json', bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(bad, shell.inclusion.leaf_hash)],
    edges: [],
  }));
  const bare = structuredClone(shell);
  delete bare.public_attestation;
  const incompleteFile = writeTemp('precedence-incomplete.json', bundle({
    root: shell.inclusion.leaf_hash,
    receipts: [wrap(bare, shell.inclusion.leaf_hash)],
    edges: [],
  }));
  const invalidRows = writeTemp('precedence-bad-rows.json', [{ schema: 'x402.identity_row.v1' }]);
  const invalidPolicy = writeTemp('precedence-bad-policy.json', {
    schema: 'chit402.identity_policy.v1',
    policy_version: 1,
  });
  const policyBody = {
    schema: 'chit402.identity_policy.v1',
    policy_version: 1,
    canon: 'chit402-jcs-v1',
    issued_at: '2024-06-01T00:00:00Z',
    effective_position: {
      form: 'evm_state',
      chain_id: 'eip155:8453',
      block_number: 1,
      block_hash: `0x${'33'.repeat(32)}`,
    },
    combination_rule: 'all_required',
    reject_unknown_rows: true,
    require_chain_recompute: false,
    trusted_row_kids: [],
    required_sources: [{ kind: 'erc8004_registry', id: `eip155:8453:0x${'11'.repeat(20)}`, max_lag_blocks: 5 }],
    optional_sources: [],
  };
  const policyHash = sha256(jcsCanonicalize(policyBody));
  const validPolicy = writeTemp('precedence-policy.json', {
    ...policyBody,
    policy_hash: policyHash,
    principal_signature: null,
  });
  const emptyRows = writeTemp('precedence-rows.json', []);

  const run = (args) => {
    const out = runCli([...args, '--offline', '--json']);
    const body = JSON.parse(out.stdout);
    return { status: out.status, body, text: out.stdout + out.stderr };
  };

  const verifiedInfo = run(['--lineage', okFile, '--identity-rows', emptyRows]);
  assert.equal(verifiedInfo.status, 0, verifiedInfo.text);
  assert.equal(verifiedInfo.body.exit_code, 0);
  assert.equal(verifiedInfo.body.reason, null);
  assert.equal(verifiedInfo.body.lineage.result, 'verified');
  assert.equal(verifiedInfo.body.identity.result, 'not_checked');

  const verifiedInvalidRows = run(['--lineage', okFile, '--identity-rows', invalidRows]);
  assert.equal(verifiedInvalidRows.status, 1, verifiedInvalidRows.text);
  assert.equal(verifiedInvalidRows.body.exit_code, 1);
  assert.equal(verifiedInvalidRows.body.reason, 'invalid_row_schema');
  assert.equal(verifiedInvalidRows.body.lineage.result, 'verified');
  assert.equal(verifiedInvalidRows.body.identity.reason, 'invalid_row_schema');

  const verifiedInvalidPolicy = run(['--lineage', okFile, '--identity-policy', invalidPolicy]);
  assert.equal(verifiedInvalidPolicy.status, 1, verifiedInvalidPolicy.text);
  assert.equal(verifiedInvalidPolicy.body.reason, 'invalid_policy');
  assert.equal(verifiedInvalidPolicy.body.lineage.result, 'verified');

  const verifiedPolicyGap = run(['--lineage', okFile, '--identity-policy', validPolicy]);
  assert.equal(verifiedPolicyGap.status, 2, verifiedPolicyGap.text);
  assert.equal(verifiedPolicyGap.body.exit_code, 2);
  assert.equal(verifiedPolicyGap.body.reason, 'missing_required_source');
  assert.equal(verifiedPolicyGap.body.lineage.result, 'verified');
  assert.equal(verifiedPolicyGap.body.identity.result, 'unverified');

  const invalidInfo = run(['--lineage', invalidFile, '--identity-rows', emptyRows]);
  assert.equal(invalidInfo.status, 1, invalidInfo.text);
  assert.equal(invalidInfo.body.lineage.result, 'invalid');
  assert.equal(invalidInfo.body.reason, invalidInfo.body.lineage.reason);

  const invalidAndInvalid = run(['--lineage', invalidFile, '--identity-rows', invalidRows]);
  assert.equal(invalidAndInvalid.status, 1, invalidAndInvalid.text);
  assert.equal(invalidAndInvalid.body.exit_code, 1);
  assert.equal(invalidAndInvalid.body.lineage.result, 'invalid');
  assert.equal(invalidAndInvalid.body.identity.reason, 'invalid_row_schema');
  assert.equal(invalidAndInvalid.body.reason, invalidAndInvalid.body.lineage.reason);
  assert.notEqual(invalidAndInvalid.body.reason, 'invalid_row_schema');

  const invalidAndPolicy = run(['--lineage', invalidFile, '--identity-policy', validPolicy]);
  assert.equal(invalidAndPolicy.status, 1, invalidAndPolicy.text);
  assert.equal(invalidAndPolicy.body.reason, invalidAndPolicy.body.lineage.reason);
  assert.equal(invalidAndPolicy.body.identity.reason, 'missing_required_source');

  const incompleteInfo = run(['--lineage', incompleteFile, '--identity-rows', emptyRows]);
  assert.equal(incompleteInfo.status, 2, incompleteInfo.text);
  assert.equal(incompleteInfo.body.lineage.result, 'incomplete');
  assert.equal(incompleteInfo.body.reason, incompleteInfo.body.lineage.reason);

  const incompleteAndInvalid = run(['--lineage', incompleteFile, '--identity-rows', invalidRows]);
  assert.equal(incompleteAndInvalid.status, 1, incompleteAndInvalid.text);
  assert.equal(incompleteAndInvalid.body.exit_code, 1);
  assert.equal(incompleteAndInvalid.body.reason, 'invalid_row_schema');
  assert.equal(incompleteAndInvalid.body.lineage.result, 'incomplete');

  const incompleteAndPolicy = run(['--lineage', incompleteFile, '--identity-policy', validPolicy]);
  assert.equal(incompleteAndPolicy.status, 2, incompleteAndPolicy.text);
  assert.equal(incompleteAndPolicy.body.exit_code, 2);
  assert.equal(incompleteAndPolicy.body.lineage.result, 'incomplete');
  assert.equal(incompleteAndPolicy.body.identity.reason, 'missing_required_source');
  assert.equal(incompleteAndPolicy.body.reason, incompleteAndPolicy.body.lineage.reason);
  assert.notEqual(incompleteAndPolicy.body.reason, 'missing_required_source');
});

test('shared payment keys deduplicate or fail closed on conflict', async () => {
  const s = scene();
  const otherAsset = `0x${'11'.repeat(20)}`;
  const otherPayer = `0x${'22'.repeat(20)}`;
  const sharedTx = `0x${'aa'.repeat(32)}`;
  const sharedRef = `base:${sharedTx}`;

  const pair = async ({ childGross = '2000', childAsset = USDC, childPayer = PAYER, childPay } = {}) => {
    const child = holder({
      key: s.key,
      taskId: s.childTask,
      rowHash: '22'.repeat(32),
      ref: sharedRef,
      gross: childGross,
      asset: childAsset,
      payer: childPayer,
      iat: IAT + 10,
    });
    const childHash = receiptLeafHash(s.childTask, '22'.repeat(32));
    const edge = sealEdge(edgeBody({
      edgeId: '0123456789abcdef0123456789abcdef',
      parentHash: s.parentHash,
      childHash,
      parentTask: s.parentTask,
      childTask: s.childTask,
      parentPay: s.parentPay,
      childPay: childPay ?? payKey({
        tx: sharedTx,
        asset: childAsset.toLowerCase(),
        payer: childPayer.toLowerCase(),
      }),
    }), s.key);
    return run({
      bundle: bundle({
        root: s.parentHash,
        receipts: [wrap(s.parent, s.parentHash), wrap(child, childHash)],
        edges: [edge],
      }),
      history: s.history,
    });
  };

  const matched = await pair();
  assert.equal(matched.exit_code, 0, JSON.stringify(matched));
  assert.equal(matched.verified_receipt_count, 2);
  assert.equal(matched.spend_by_asset.length, 1);
  assert.equal(matched.spend_by_asset[0].total_gross_atomic, '2000');
  assert.equal(matched.spend_by_asset[0].receipt_count, 1);
  assert.equal(matched.spend_rollup_label, 'sum of payment-deduplicated verified receipt gross amounts; receipt_count is unique payments');

  const grossConflict = await pair({ childGross: '3000' });
  assert.equal(grossConflict.exit_code, 1, JSON.stringify(grossConflict));
  assert.equal(grossConflict.reason, 'lineage_payment_conflict');

  const assetConflict = await pair({ childAsset: otherAsset });
  assert.equal(assetConflict.exit_code, 1, JSON.stringify(assetConflict));
  assert.equal(assetConflict.reason, 'lineage_payment_conflict');

  const payerConflict = await pair({ childPayer: otherPayer });
  assert.equal(payerConflict.exit_code, 1, JSON.stringify(payerConflict));
  assert.equal(payerConflict.reason, 'lineage_payment_conflict');

  const shellClaims = (taskId, leaf, issued) => ({
    attested_at: '2024-06-01T00:03:00.000Z',
    iss: 'chit402',
    issued_at: issued,
    log: { epoch: 1, leaf_hash: leaf, leaf_index: 0 },
    payment: {
      asset: USDC.toLowerCase(),
      gross_amount: '2000',
      payee: `0x${'33'.repeat(20)}`,
      rail: 'usdc',
      ref: sharedRef,
      settled_amount: '2000',
    },
    task_id: taskId,
  });
  const shellOf = (taskId, leaf, issued) => ({
    schema: 'chit402.receipt_shell.v1',
    task_id: taskId,
    issued_at: issued,
    public_attestation: { jws: signBytes(publicReceiptPayload(shellClaims(taskId, leaf, issued)), 'chit402-public-receipt+jwt', s.key) },
    inclusion: { leaf_hash: leaf },
  });
  const parentShell = shellOf(s.parentTask, s.parentHash, '2024-06-01T00:01:00.000Z');
  const childShell = shellOf(s.childTask, s.childHash, '2024-06-01T00:02:00.000Z');
  const missingPayerEdge = sealEdge(edgeBody({
    edgeId: '0123456789abcdef0123456789abcdef',
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: null,
    childPay: null,
  }), s.key);
  const missingPayer = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentShell, s.parentHash), wrap(childShell, s.childHash)],
      edges: [missingPayerEdge],
    }),
    history: s.history,
  });
  assert.equal(missingPayer.exit_code, 2, JSON.stringify(missingPayer));
  assert.equal(missingPayer.reason, 'lineage_payment_payer_not_checkable');
});

test('shared payment keys stay order-independent and keep later distinct spend', async () => {
  const s = scene();
  const otherPayer = `0x${'22'.repeat(20)}`;
  const sharedTx = `0x${'aa'.repeat(32)}`;
  const sharedRef = `base:${sharedTx}`;
  const thirdTask = 'xfuel-00000000-0000-4000-8000-0000000000a3';
  const thirdRow = '33'.repeat(32);
  const thirdHash = receiptLeafHash(thirdTask, thirdRow);
  const shellClaims = (taskId, leaf, issued, ref = sharedRef, gross = '2000') => ({
    attested_at: '2024-06-01T00:03:00.000Z',
    iss: 'chit402',
    issued_at: issued,
    log: { epoch: 1, leaf_hash: leaf, leaf_index: 0 },
    payment: {
      asset: USDC.toLowerCase(),
      gross_amount: gross,
      payee: `0x${'33'.repeat(20)}`,
      rail: 'usdc',
      ref,
      settled_amount: gross,
    },
    task_id: taskId,
  });
  const shellOf = (taskId, leaf, issued, ref, gross) => ({
    schema: 'chit402.receipt_shell.v1',
    task_id: taskId,
    issued_at: issued,
    public_attestation: { jws: signBytes(publicReceiptPayload(shellClaims(taskId, leaf, issued, ref, gross)), 'chit402-public-receipt+jwt', s.key) },
    inclusion: { leaf_hash: leaf },
  });
  const holderOf = (taskId, rowHash, payer, ref = sharedRef, gross = '2000') => holder({
    key: s.key,
    taskId,
    rowHash,
    ref,
    gross,
    payer,
    iat: IAT + 10,
  });
  const edgeOf = (id, parentHash, childHash, parentTask, childTask) => sealEdge(edgeBody({
    edgeId: id,
    parentHash,
    childHash,
    parentTask,
    childTask,
    parentPay: null,
    childPay: null,
  }), s.key);

  const parentShell = shellOf(s.parentTask, s.parentHash, '2024-06-01T00:01:00.000Z');
  const childP1 = holderOf(s.childTask, '22'.repeat(32), PAYER);
  const thirdP2 = holderOf(thirdTask, thirdRow, otherPayer);
  const parentP1 = holderOf(s.parentTask, '11'.repeat(32), PAYER);
  const childShell = shellOf(s.childTask, s.childHash, '2024-06-01T00:02:00.000Z');

  const shellThenP1ThenP2 = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentShell, s.parentHash), wrap(childP1, s.childHash), wrap(thirdP2, thirdHash)],
      edges: [
        edgeOf('0123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask),
        edgeOf('1123456789abcdef0123456789abcdef', s.childHash, thirdHash, s.childTask, thirdTask),
      ],
    }),
    history: s.history,
  });
  assert.equal(shellThenP1ThenP2.exit_code, 1, JSON.stringify(shellThenP1ThenP2));
  assert.equal(shellThenP1ThenP2.reason, 'lineage_payment_conflict');

  const p1ThenShellThenP2 = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentP1, s.parentHash), wrap(childShell, s.childHash), wrap(thirdP2, thirdHash)],
      edges: [
        edgeOf('2123456789abcdef0123456789abcdef', s.parentHash, thirdHash, s.parentTask, thirdTask),
        edgeOf('3123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask),
      ],
    }),
    history: s.history,
  });
  assert.equal(p1ThenShellThenP2.exit_code, 1, JSON.stringify(p1ThenShellThenP2));
  assert.equal(p1ThenShellThenP2.reason, 'lineage_payment_conflict');

  const starShellRoot = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentShell, s.parentHash), wrap(childP1, s.childHash), wrap(thirdP2, thirdHash)],
      edges: [
        edgeOf('4123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask),
        edgeOf('5123456789abcdef0123456789abcdef', s.parentHash, thirdHash, s.parentTask, thirdTask),
      ],
    }),
    history: s.history,
  });
  assert.equal(starShellRoot.exit_code, 1, JSON.stringify(starShellRoot));
  assert.equal(starShellRoot.reason, 'lineage_payment_conflict');

  const shellThenP1 = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentShell, s.parentHash), wrap(childP1, s.childHash)],
      edges: [edgeOf('6123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask)],
    }),
    history: s.history,
  });
  assert.equal(shellThenP1.exit_code, 2, JSON.stringify(shellThenP1));
  assert.equal(shellThenP1.reason, 'lineage_payment_payer_not_checkable');

  const p1ThenShell = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentP1, s.parentHash), wrap(childShell, s.childHash)],
      edges: [edgeOf('7123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask)],
    }),
    history: s.history,
  });
  assert.equal(p1ThenShell.exit_code, 2, JSON.stringify(p1ThenShell));
  assert.equal(p1ThenShell.reason, 'lineage_payment_payer_not_checkable');

  const distinctTx = `0x${'bb'.repeat(32)}`;
  const dupChild = holderOf(s.childTask, '22'.repeat(32), PAYER);
  const distinctThird = holderOf(thirdTask, thirdRow, PAYER, `base:${distinctTx}`, '3000');
  const dupDupDistinct = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentP1, s.parentHash), wrap(dupChild, s.childHash), wrap(distinctThird, thirdHash)],
      edges: [
        edgeOf('8123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask),
        edgeOf('9123456789abcdef0123456789abcdef', s.childHash, thirdHash, s.childTask, thirdTask),
      ],
    }),
    history: s.history,
  });
  assert.equal(dupDupDistinct.exit_code, 0, JSON.stringify(dupDupDistinct));
  assert.equal(dupDupDistinct.verified_receipt_count, 3);
  assert.equal(dupDupDistinct.spend_by_asset.length, 1);
  assert.equal(dupDupDistinct.spend_by_asset[0].total_gross_atomic, '5000');
  assert.equal(dupDupDistinct.spend_by_asset[0].receipt_count, 2);

  const sepoliaChild = holderOf(s.childTask, '22'.repeat(32), PAYER, `base-sepolia:${sharedTx}`);
  const twoChains = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentP1, s.parentHash), wrap(sepoliaChild, s.childHash)],
      edges: [edgeOf('a123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask)],
    }),
    history: s.history,
  });
  assert.equal(twoChains.exit_code, 0, JSON.stringify(twoChains));
  assert.equal(twoChains.spend_by_asset.length, 2);
  assert.deepEqual(twoChains.spend_by_asset.map((row) => row.chain_id), ['eip155:8453', 'eip155:84532']);
  assert.equal(twoChains.spend_by_asset[0].receipt_count, 1);
  assert.equal(twoChains.spend_by_asset[1].receipt_count, 1);
  assert.equal(twoChains.spend_by_asset.reduce((n, row) => n + row.receipt_count, 0), 2);

  const paddedParent = holderOf(s.parentTask, '11'.repeat(32), PAYER, sharedRef, '02000');
  const plainChild = holderOf(s.childTask, '22'.repeat(32), PAYER, sharedRef, '2000');
  const paddedGross = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(paddedParent, s.parentHash), wrap(plainChild, s.childHash)],
      edges: [edgeOf('b123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask)],
    }),
    history: s.history,
  });
  assert.equal(paddedGross.exit_code, 0, JSON.stringify(paddedGross));
  assert.equal(paddedGross.spend_by_asset.length, 1);
  assert.equal(paddedGross.spend_by_asset[0].receipt_count, 1);
  assert.equal(BigInt(paddedGross.spend_by_asset[0].total_gross_atomic), 2000n);
});

test('lineage branch matrix for schema, trust, payment, and head shapes', async () => {
  const s = scene();
  const bad = async (bundleValue, extra = {}) => run({ bundle: bundleValue, history: s.history, ...extra });

  assert.equal((await run({ bundleText: '{', history: s.history })).exit_code, 1);
  assert.equal((await run({ bundle: [], history: s.history })).reason, 'invalid_lineage_bundle_schema');
  assert.equal((await run({ bundle: { ...s.doc, schema: 'nope' }, history: s.history })).exit_code, 1);
  assert.equal((await run({ bundle: { ...s.doc, bundle_version: 0 }, history: s.history })).exit_code, 1);
  assert.equal((await run({ bundle: { ...s.doc, root_receipt_hash: 'zz' }, history: s.history })).exit_code, 1);
  assert.equal((await run({ bundle: { ...s.doc, exported_at: 'yesterday' }, history: s.history })).exit_code, 1);
  assert.equal((await run({ bundle: { ...s.doc, receipts: 'nope' }, history: s.history })).exit_code, 1);
  assert.equal((await run({ bundle: { ...s.doc, edges: 'nope' }, history: s.history })).exit_code, 1);
  assert.equal((await run({ bundle: { ...s.doc, opaque_nodes: 'nope' }, history: s.history })).exit_code, 1);
  assert.equal((await run({ bundle: { ...s.doc, extra: true }, history: s.history })).exit_code, 1);

  const many = Array.from({ length: 257 }, (_, i) => wrap(s.parent, s.parentHash));
  assert.equal((await bad(bundle({ root: s.parentHash, receipts: many, edges: [] }))).reason, 'lineage_input_limit_exceeded');

  assert.equal((await bad(bundle({ root: s.parentHash, receipts: [{ receipt_hash: s.parentHash }], edges: [] }))).exit_code, 1);
  assert.equal((await bad(bundle({ root: s.parentHash, receipts: [wrap(s.parent, 'nope')], edges: [] }))).exit_code, 1);
  assert.equal((await bad(bundle({
    root: s.parentHash,
    receipts: [wrap(s.parent, s.parentHash), wrap(s.parent, s.parentHash)],
    edges: [],
  }))).exit_code, 0);

  assert.equal((await bad(bundle({
    root: s.parentHash,
    receipts: [wrap(s.parent, s.parentHash)],
    edges: [],
    opaque: [{ receipt_hash: 'nope', book_ref: null, node_status: 'cross_book_opaque' }],
  }))).exit_code, 1);
  assert.equal((await bad(bundle({
    root: s.parentHash,
    receipts: [wrap(s.parent, s.parentHash)],
    edges: [],
    opaque: [{ receipt_hash: 'ee'.repeat(32), book_ref: null, node_status: 'other' }],
  }))).exit_code, 1);
  assert.equal((await bad(bundle({
    root: s.parentHash,
    receipts: [wrap(s.parent, s.parentHash)],
    edges: [],
    opaque: [
      { receipt_hash: 'ee'.repeat(32), book_ref: BOOK, node_status: 'cross_book_opaque' },
      { receipt_hash: 'ee'.repeat(32), book_ref: BOOK, node_status: 'cross_book_opaque' },
    ],
  }))).reason, 'lineage_disconnected_subgraph');

  const rowCases = [
    null,
    { ...s.edge, schema: 'nope' },
    { ...s.edge, canon: 'nope' },
    { ...s.edge, row_version: 2 },
    { ...s.edge, edge_id: 'nope' },
    { ...s.edge, issued_at: '2024-06-01' },
    { ...s.edge, relation: 'nope' },
    { ...s.edge, timing: 'nope' },
    { ...s.edge, cross_book: 'yes' },
    { ...s.edge, parent_consent: 'nope' },
    { ...s.edge, anchor_ref: '0xabc' },
    { ...s.edge, row_hash: 'nope' },
    { ...s.edge, parent: { ...s.edge.parent, receipt_hash: 1 } },
    { ...s.edge, parent: { ...s.edge.parent, receipt_hash: 'AA'.repeat(32) } },
    { ...s.edge, child: { ...s.edge.child, task_id: '' } },
    { ...s.edge, child: { ...s.edge.child, book_ref: 'nope' } },
    { ...s.edge, parent: { ...s.edge.parent, payment_key: { chain_id: 'eip155:8453' } } },
    { ...s.edge, parent: { ...s.edge.parent, payment_key: { ...s.parentPay, chain_id: '' } } },
    { ...s.edge, parent: { ...s.edge.parent, payment_key: { ...s.parentPay, tx_ref: '' } } },
    { ...s.edge, parent: { ...s.edge.parent, payment_key: { ...s.parentPay, asset: '' } } },
    { ...s.edge, parent: { ...s.edge.parent, payment_key: { ...s.parentPay, payer: '' } } },
    { ...s.edge, parent: { ...s.edge.parent, payment_key: { ...s.parentPay, auth_nonce: '' } } },
    { ...s.edge, signature: { ...s.edge.signature, alg: 'ES384' } },
    { ...s.edge, signature: { ...s.edge.signature, kid: '' } },
    { ...s.edge, signature: { ...s.edge.signature, jws: '' } },
    { ...s.edge, signature: 'nope' },
  ];
  for (const edge of rowCases) {
    const got = await bad(bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [edge] }));
    assert.equal(got.exit_code, 1, JSON.stringify({ edge, got }));
  }

  const sameParent = sealEdge(edgeBody({
    edgeId: '11'.repeat(16),
    parentHash: s.parentHash,
    childHash: s.parentHash,
    parentTask: s.parentTask,
    childTask: s.parentTask,
    parentPay: s.parentPay,
    childPay: s.parentPay,
  }), s.key);
  assert.equal((await bad(bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [sameParent] }))).reason, 'lineage_cycle_detected');

  const headPayload = {
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: s.parentHash,
    tree_size: 1,
    published_at: '2024-06-01T00:00:00.000Z',
  };
  const headJws = signBytes(JSON.stringify(headPayload), 'chit402-tree-head+jwt', s.key);
  const shapes = [
    { issuer_signature: { jws: headJws } },
    { jws: headJws },
    { signature: headJws },
  ];
  for (const signedHead of shapes) {
    const got = await run({
      bundle: bundle({
        root: s.parentHash,
        receipts: [wrap({ ...withoutBook(s.parent), inclusion: { leaf: s.parentHash, leaf_index: 0, proof: [] } }, s.parentHash)],
        edges: [],
      }),
      history: s.history,
      signedHead,
    });
    assert.equal(got.exit_code, 0, JSON.stringify({ signedHead: Object.keys(signedHead), got }));
  }
  assert.equal((await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [] }),
    history: s.history,
    signedHead: { signature: 1 },
  })).exit_code, 1);
  assert.equal((await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [] }),
    history: s.history,
    signedHeadText: '{',
  })).exit_code, 1);

  const issuedHead = {
    signature: signBytes(JSON.stringify({ ...headPayload, published_at: undefined, issued_at: '2024-06-01T00:00:00.000Z' }), 'chit402-tree-head+jwt', s.key),
  };
  const issuedGot = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap({ ...withoutBook(s.parent), inclusion: { leaf: s.parentHash, leaf_index: 0, proof: [] } }, s.parentHash)],
      edges: [],
    }),
    history: s.history,
    signedHead: issuedHead,
  });
  assert.equal(issuedGot.exit_code, 0, JSON.stringify(issuedGot));

  const iatHead = {
    signature: signBytes(JSON.stringify({ root: s.parentHash, tree_size: 1, iat: IAT }), 'chit402-tree-head+jwt', s.key),
  };
  const iatGot = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap({ ...withoutBook(s.parent), inclusion: { leaf: s.parentHash, leaf_index: 0, proof: [] } }, s.parentHash)],
      edges: [],
    }),
    history: s.history,
    signedHead: iatHead,
  });
  assert.equal(iatGot.exit_code, 0, JSON.stringify(iatGot));

  const untrusted = holder({
    key: syntheticIssuerKey('lineage-rows untrusted receipt'),
    taskId: s.parentTask,
    rowHash: '11'.repeat(32),
    ref: `base:0x${'aa'.repeat(32)}`,
  });
  const untrustedGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(untrusted, s.parentHash)], edges: [] }),
    history: s.history,
  });
  assert.equal(untrustedGot.exit_code, 1, JSON.stringify(untrustedGot));

  const jwksOnly = await run({
    bundle: s.doc,
    history: { entries: [] },
    jwks: { keys: [s.key.publicJwk] },
    trustedKids: [s.key.kid],
  });
  assert.notEqual(jwksOnly.reason, 'kid_not_in_history', JSON.stringify(jwksOnly));

  const parentObj = { ...s.parent, parent_ref: { receipt_hash: s.childHash } };
  const objWarn = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(parentObj, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
    history: s.history,
  });
  assert.ok(objWarn.warnings.includes('lineage_unsigned_parent_ignored'), JSON.stringify(objWarn));

  const parentLineage = { ...s.parent, lineage: { parent_receipt_hash: s.childHash } };
  const linWarn = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(parentLineage, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
    history: s.history,
  });
  assert.ok(linWarn.warnings.includes('lineage_unsigned_parent_ignored'), JSON.stringify(linWarn));

  const parentArr = { ...s.parent, lineage: [{ parent_receipt_hash: s.childHash }] };
  const arrWarn = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(parentArr, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
    history: s.history,
  });
  assert.ok(arrWarn.warnings.includes('lineage_unsigned_parent_ignored'), JSON.stringify(arrWarn));

  const numericGross = holder({
    key: s.key,
    taskId: s.parentTask,
    rowHash: '11'.repeat(32),
    ref: `base:0x${'aa'.repeat(32)}`,
    gross: '2000',
  });
  numericGross.payment = { ...numericGross.payment, gross_amount: 2000 };
  numericGross.issuer_signature.jws = signBytes(JSON.stringify({
    task_id: s.parentTask,
    payload_version: 7,
    iat: IAT,
    payment: { rail: 'usdc', ref: `base:0x${'aa'.repeat(32)}`, asset: USDC, gross_amount: 2000 },
    caller_binding: { payer_wallet: PAYER },
  }), 'chit402-receipt+jwt', s.key);
  const numericGot = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(numericGross, s.parentHash)],
      edges: [],
    }),
    history: s.history,
  });
  assert.equal(numericGot.exit_code, 0, JSON.stringify(numericGot));
  assert.equal(numericGot.spend_by_asset[0].total_gross_atomic, '2000');

  const samePayChild = holder({
    key: s.key,
    taskId: s.childTask,
    rowHash: '22'.repeat(32),
    ref: `base:0x${'aa'.repeat(32)}`,
    gross: '2000',
    iat: IAT + 10,
  });
  const samePayChildHash = receiptLeafHash(s.childTask, '22'.repeat(32));
  const samePayEdge = sealEdge(edgeBody({
    edgeId: '0123456789abcdef0123456789abcdef',
    parentHash: s.parentHash,
    childHash: samePayChildHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: s.parentPay,
    childPay: payKey({ tx: `0x${'aa'.repeat(32)}` }),
  }), s.key);
  const samePay = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(samePayChild, samePayChildHash)],
      edges: [samePayEdge],
    }),
    history: s.history,
  });
  assert.equal(samePay.exit_code, 0, JSON.stringify(samePay));
  assert.equal(samePay.verified_receipt_count, 2);
  assert.equal(samePay.spend_by_asset.length, 1);
  assert.equal(samePay.spend_by_asset[0].total_gross_atomic, '2000');
  assert.equal(samePay.spend_by_asset[0].receipt_count, 1);

  const bareTx = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: { ...s.parentPay, tx_ref: 'aa'.repeat(32) },
    childPay: s.childPay,
  }), s.key);
  assert.equal((await run({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [bareTx] }),
    history: s.history,
  })).exit_code, 0);

  const canonMatch = structuredClone(s.parent);
  const noLeaf = { ...withoutBook(s.parent), inclusion: {} };
  const canonGot = await run({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noLeaf, s.parentHash)], edges: [] }),
    history: s.history,
    receipt: noLeaf,
  });
  assert.equal(canonGot.exit_code, 2, JSON.stringify(canonGot));
  void canonMatch;

  const online = await evaluateLineage({ bundle: s.doc, history: s.history, offline: false });
  assert.equal(lineageExitCode(online), 0, JSON.stringify(online));

  const textBundle = await run({ bundleText: JSON.stringify(s.doc), history: s.history });
  assert.equal(textBundle.exit_code, 0, JSON.stringify(textBundle));
  const textHead = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap({ ...withoutBook(s.parent), inclusion: { leaf: s.parentHash, leaf_index: 0, proof: [] } }, s.parentHash)],
      edges: [],
    }),
    history: s.history,
    signedHeadText: JSON.stringify({ signature: headJws }),
  });
  assert.equal(textHead.exit_code, 0, JSON.stringify(textHead));
});

test('lineage corpus outputs stay stable', async () => {
  const s = scene();
  const shell = corpusShell();
  const bundled = (await import('../dist/issuer-history.js')).loadBundledIssuerHistory().document;
  const headPayload = {
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: s.parentHash,
    tree_size: 1,
    published_at: '2024-06-01T00:00:00.000Z',
  };
  const headJws = signBytes(JSON.stringify(headPayload), 'chit402-tree-head+jwt', s.key);
  const noBook = { ...withoutBook(s.parent), inclusion: { leaf: s.parentHash, leaf_index: 0, proof: [] } };
  const bare = structuredClone(shell);
  delete bare.public_attestation;
  const cases = [
    ['ok', { bundle: s.doc, history: s.history }, 0, null, 2],
    ['bad-schema', { bundle: { ...s.doc, schema: 'nope' }, history: s.history }, 1, 'invalid_lineage_bundle_schema', 0],
    ['missing-root', { bundle: bundle({ root: s.parentHash, receipts: [wrap(s.child, s.childHash)], edges: [s.edge] }), history: s.history }, 2, 'lineage_incomplete', 1],
    ['text', { bundleText: JSON.stringify(s.doc), history: s.history }, 0, null, 2],
    ['bad-json', { bundleText: '{', history: s.history }, 1, 'lineage_input_limit_exceeded', 0],
    ['bad-json-closed', { bundleText: '{"nope":true}', history: s.history }, 1, 'invalid_lineage_bundle_schema', 0],
    ['shell', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(shell, shell.inclusion.leaf_hash)], edges: [] }), history: bundled }, 0, null, 1],
    ['bare-shell', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(bare, shell.inclusion.leaf_hash)], edges: [] }), history: bundled }, 2, 'receipt_hash_unavailable', 0],
    ['untrusted', { bundle: s.doc, history: { entries: [] } }, 1, 'kid_not_in_history', 0],
    ['retired-open', { bundle: s.doc, history: { entries: [historyEntry(s.key, { status: 'retired', not_after: null })] } }, 1, 'issued_after_not_after', 0],
    ['signed-head', { bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }), history: s.history, signedHead: { signature: headJws } }, 0, null, 2],
    ['head-jws', { bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }), history: s.history, signedHead: { jws: headJws } }, 0, null, 1],
    ['head-issuer', { bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }), history: s.history, signedHead: { issuer_signature: { jws: headJws } } }, 0, null, 1],
    ['paired', { bundle: s.doc, history: s.history, receipt: s.parent }, 0, null, 2],
    ['pin-miss', { bundle: s.doc, history: s.history, trustedKids: ['nope'] }, 1, 'kid_not_in_history', 0],
    ['parent-ref', { bundle: bundle({ root: s.parentHash, receipts: [wrap({ ...s.parent, parent_ref: s.childHash }, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }), history: s.history }, 0, null, 2],
  ];
  for (const [name, input, exit, reason, verified] of cases) {
    const got = await run(input);
    assert.equal(got.exit_code, exit, `${name} ${JSON.stringify(got)}`);
    assert.equal(got.reason, reason, `${name} ${JSON.stringify(got)}`);
    assert.equal(got.verified_receipt_count, verified, `${name} ${JSON.stringify(got)}`);
  }
  const warned = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap({ ...s.parent, parent_ref: s.childHash }, s.parentHash), wrap(s.child, s.childHash)],
      edges: [s.edge],
    }),
    history: s.history,
  });
  assert.ok(warned.warnings.includes('lineage_unsigned_parent_ignored'), JSON.stringify(warned));
  assert.equal(warned.spend_by_asset.length, 2);
  assert.equal(warned.max_depth, 1);

  const expected = JSON.parse(readFileSync(fileURLToPath(new URL('./lineage-corpus-expected.json', import.meta.url)), 'utf8'));
  const inputs = buildLineageCorpusInputs();
  assert.deepEqual(Object.keys(inputs).sort(), Object.keys(expected).sort());
  for (const [name, input] of Object.entries(inputs)) {
    const got = await run(input);
    const { exit_code: _exit, ...report } = got;
    assert.deepEqual(report, expected[name], name);
  }
});

test('lineage mutation matrix reports stay stable', async () => {
  const expected = JSON.parse(readFileSync(fileURLToPath(new URL('./lineage-mutation-expected.json', import.meta.url)), 'utf8'));
  const inputs = buildLineageMutationInputs();
  assert.equal(lineageExitCode({ result: 'verified' }), expected.__exit.verified);
  assert.equal(lineageExitCode({ result: 'invalid' }), expected.__exit.invalid);
  assert.equal(lineageExitCode({ result: 'incomplete' }), expected.__exit.incomplete);
  assert.equal(lineageExitCode({ result: 'other' }), expected.__exit.other);
  assert.deepEqual(Object.keys(inputs).sort(), Object.keys(expected).filter((name) => name !== '__exit').sort());
  for (const [name, input] of Object.entries(inputs)) {
    const got = await run(input);
    assert.deepEqual(got, expected[name], name);
  }
});

test('lineage survivor branches for receipts, payments, heads, and graphs', async () => {
  const s = scene();
  const check = async (input, exit, reason, extra = {}) => {
    const got = await run({ history: s.history, ...input });
    assert.equal(got.exit_code, exit, JSON.stringify(got));
    assert.equal(got.reason, reason, JSON.stringify(got));
    for (const [key, value] of Object.entries(extra)) assert.deepEqual(got[key], value, `${key} ${JSON.stringify(got)}`);
    return got;
  };
  const resign = (receipt, claims) => {
    const next = structuredClone(receipt);
    next.issuer_signature = { ...next.issuer_signature, jws: signBytes(JSON.stringify(claims), 'chit402-receipt+jwt', s.key) };
    return next;
  };
  const claimsOf = (receipt, patch = {}) => ({
    task_id: receipt.task_id,
    payload_version: 7,
    iat: IAT,
    payment: receipt.payment,
    caller_binding: receipt.caller_binding,
    ...patch,
  });
  const shellClaims = (taskId, leaf, issued, payment) => ({
    attested_at: '2024-06-01T00:03:00.000Z',
    iss: 'chit402',
    issued_at: issued,
    log: { epoch: 1, leaf_hash: leaf, leaf_index: 0 },
    payment,
    task_id: taskId,
  });
  const shellOf = (taskId, leaf, issued, payment, key = s.key) => ({
    schema: 'chit402.receipt_shell.v1',
    task_id: taskId,
    issued_at: issued,
    public_attestation: { jws: signBytes(publicReceiptPayload(shellClaims(taskId, leaf, issued, payment)), 'chit402-public-receipt+jwt', key) },
    inclusion: { leaf_hash: leaf },
  });
  const basePay = {
    asset: USDC.toLowerCase(),
    gross_amount: '2000',
    payee: `0x${'22'.repeat(20)}`,
    rail: 'usdc',
    ref: `base:0x${'aa'.repeat(32)}`,
    settled_amount: '2000',
  };
  const solPay = {
    asset: SOL_ASSET,
    gross_amount: '3000',
    payee: SOL_PAYER,
    rail: 'usdc',
    ref: `solana:${SOL_TX}`,
    settled_amount: '3000',
  };
  const parentShell = shellOf(s.parentTask, s.parentHash, '2024-06-01T00:02:00.000Z', basePay);
  const childShell = shellOf(s.childTask, s.childHash, '2024-06-01T00:01:00.000Z', solPay);
  const headPayload = {
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: s.parentHash,
    tree_size: 1,
    published_at: '2024-06-01T00:00:00.000Z',
  };
  const headJws = signBytes(JSON.stringify(headPayload), 'chit402-tree-head+jwt', s.key);
  const noBook = { ...withoutBook(s.parent), inclusion: { leaf: s.parentHash, leaf_index: 0, proof: [] } };
  const edgeWith = (patch) => sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: s.childHash,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: s.parentPay,
    childPay: s.childPay,
    ...patch,
  }), s.key);

  await check({ bundle: bundle({ root: s.parentHash, receipts: [wrap({ ...parentShell, public_attestation: { jws: 'aaa.bbb.ccc' } }, s.parentHash)], edges: [] }) }, 1, 'signature_invalid');
  const noKidShell = {
    ...parentShell,
    public_attestation: { jws: signHeader({ alg: 'ES256', typ: 'chit402-public-receipt+jwt' }, publicReceiptPayload(shellClaims(s.parentTask, s.parentHash, '2024-06-01T00:02:00.000Z', basePay)), s.key) },
  };
  await check({ bundle: bundle({ root: s.parentHash, receipts: [wrap(noKidShell, s.parentHash)], edges: [] }), trustedKids: [s.key.kid] }, 1, 'signature_invalid');
  const other = syntheticIssuerKey('lineage survivor untrusted shell');
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(shellOf(s.parentTask, s.parentHash, '2024-06-01T00:02:00.000Z', basePay, other), s.parentHash)],
      edges: [],
    }),
  }, 1, 'signature_invalid');
  await check({ bundle: bundle({ root: s.parentHash, receipts: [wrap(parentShell, s.parentHash)], edges: [] }) }, 0, null, { verified_receipt_count: 1 });
  const shellSpend = await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentShell, s.parentHash), wrap(childShell, s.childHash)],
      edges: [edgeWith({ parentPay: null, childPay: null })],
    }),
  }, 2, 'lineage_order_anomaly', { verified_receipt_count: 2 });
  assert.equal(shellSpend.spend_by_asset.length, 2);
  assert.equal(shellSpend.spend_by_asset[0].chain_id, 'eip155:8453');
  assert.equal(shellSpend.spend_by_asset[1].chain_id, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp');
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentShell, s.parentHash), wrap(childShell, s.childHash)],
      edges: [edgeWith({})],
    }),
  }, 2, 'lineage_payment_key_not_checkable');

  const bareKid = structuredClone(s.parent);
  bareKid.issuer_signature = { alg: 'ES256', jws: s.parent.issuer_signature.jws };
  await check({ bundle: bundle({ root: s.parentHash, receipts: [wrap(bareKid, s.parentHash)], edges: [] }) }, 0, null, { verified_receipt_count: 1 });
  await check({
    bundle: s.doc,
    history: { entries: [historyEntry(s.key, { status: 'retired', not_after: null })] },
  }, 1, 'issued_after_not_after');
  await check({
    bundle: s.doc,
    history: { entries: [historyEntry(s.key, { status: 'retired', not_after: '' })] },
  }, 1, 'issued_after_not_after');
  await check({
    bundle: s.doc,
    history: { entries: [historyEntry(s.key, { status: 'retired', not_after: '2030-01-01T00:00:00Z' })] },
  }, 0, null, { verified_receipt_count: 2 });
  await check({ bundle: s.doc, history: { entries: [historyEntry(s.key, { not_before: '2025-01-01T00:00:00Z' })] } }, 1, 'issued_before_not_before');
  const tampered = { ...s.parent, payment: { ...s.parent.payment, gross_amount: '9' } };
  await check({ bundle: bundle({ root: s.parentHash, receipts: [wrap(tampered, s.parentHash)], edges: [] }) }, 1, 'signature_invalid');
  const missingJws = structuredClone(s.parent);
  delete missingJws.issuer_signature.jws;
  await check({ bundle: bundle({ root: s.parentHash, receipts: [wrap(missingJws, s.parentHash)], edges: [] }) }, 1, 'issued_at_missing');

  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [edgeWith({ parentPay: { ...s.parentPay, tx_ref: `0X${'AA'.repeat(32)}` } })],
    }),
  }, 0, null);
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [edgeWith({ parentPay: { ...s.parentPay, asset: USDC, payer: PAYER } })],
    }),
  }, 0, null);
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [edgeWith({ parentPay: { ...s.parentPay, auth_nonce: `0X${'11'.repeat(16)}` } })],
    }),
  }, 1, 'invalid_lineage_schema');
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [edgeWith({ parentPay: { ...s.parentPay, auth_nonce: `0x${'11'.repeat(32)}` } })],
    }),
  }, 2, 'lineage_payment_key_not_checkable');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [{ ...s.edge, parent: { ...s.edge.parent, payment_key: [] } }] }),
  }, 1, 'invalid_lineage_schema');
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [edgeWith({ parentPay: { ...s.parentPay, extra: true } })],
    }),
  }, 1, 'invalid_lineage_schema');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [{ ...s.edge, parent: { ...s.edge.parent, payment_key: { chain_id: 'eip155:8453' } } }] }),
  }, 1, 'invalid_lineage_schema');
  const wrongPay = { ...s.parentPay };
  delete wrongPay.tx_ref;
  wrongPay.tx = s.parentPay.tx_ref;
  await check({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [edgeWith({ parentPay: wrongPay })] }),
  }, 1, 'invalid_lineage_schema');

  const badSolPayer = resign(s.child, claimsOf(s.child, { iat: IAT + 10, caller_binding: { payer_wallet: 'not-a-solana-payer' } }));
  badSolPayer.caller_binding = { payer_wallet: 'not-a-solana-payer' };
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash), wrap(badSolPayer, s.childHash)], edges: [s.edge] }),
  }, 2, 'lineage_payment_key_not_checkable', { verified_receipt_count: 2 });
  const noPayerClaims = claimsOf(s.parent);
  delete noPayerClaims.caller_binding;
  const noPayer = resign(s.parent, noPayerClaims);
  delete noPayer.caller_binding;
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noPayer, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
  }, 2, 'lineage_payment_key_not_checkable');
  const noAssetClaims = claimsOf(s.parent, { payment: { rail: 'usdc', ref: `base:0x${'aa'.repeat(32)}`, gross_amount: '2000' } });
  const noAsset = resign(s.parent, noAssetClaims);
  noAsset.payment = noAssetClaims.payment;
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noAsset, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
  }, 2, 'lineage_payment_key_not_checkable');
  const badRef = resign(s.parent, claimsOf(s.parent, { payment: { ...s.parent.payment, ref: 'nope' } }));
  badRef.payment = { ...s.parent.payment, ref: 'nope' };
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(badRef, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
  }, 2, 'lineage_payment_key_not_checkable');
  const upperRef = resign(s.parent, claimsOf(s.parent, { payment: { ...s.parent.payment, ref: `base:0X${'AA'.repeat(32)}` } }));
  upperRef.payment = { ...s.parent.payment, ref: `base:0X${'AA'.repeat(32)}` };
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(upperRef, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
  }, 2, 'lineage_payment_key_not_checkable');

  for (const [label, pay] of [
    ['chain', { ...s.parentPay, chain_id: 'eip155:1' }],
    ['tx', { ...s.parentPay, tx_ref: `0x${'bb'.repeat(32)}` }],
    ['asset', { ...s.parentPay, asset: `0x${'11'.repeat(20)}` }],
    ['payer', { ...s.parentPay, payer: `0x${'11'.repeat(20)}` }],
  ]) {
    await check({
      bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [edgeWith({ parentPay: pay })] }),
    }, 1, 'lineage_payment_key_mismatch');
    void label;
  }
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [edgeWith({ childPay: { ...s.childPay, payer: s.childPay.payer.toLowerCase() } })],
    }),
  }, 1, 'lineage_payment_key_mismatch');

  const msParent = resign(s.parent, claimsOf(s.parent, { iat: Date.parse('2024-06-01T00:00:00Z') }));
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(msParent, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
  }, 0, null, { order_anomaly_count: 0 });
  const fracClaims = claimsOf(s.parent, { payment: { ...s.parent.payment, gross_amount: 1.5 } });
  const frac = resign(s.parent, fracClaims);
  frac.payment = fracClaims.payment;
  const fracGot = await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(frac, s.parentHash)], edges: [] }),
  }, 0, null, { verified_receipt_count: 1 });
  assert.equal(fracGot.spend_by_asset.length, 0);
  const boundaryParent = resign(s.parent, claimsOf(s.parent, { iat: 1e12 }));
  const boundary = await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(boundaryParent, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
  }, 1, 'signature_invalid', { order_anomaly_count: 1 });
  assert.equal(boundary.order_anomalies[0].parent_time, '+033658-09-27T01:46:40Z');
  const earlyChild = holder({
    key: s.key,
    taskId: s.childTask,
    rowHash: '22'.repeat(32),
    ref: `solana:${SOL_TX}`,
    asset: SOL_ASSET,
    payer: SOL_PAYER,
    gross: '3000',
    iat: IAT - 5,
  });
  const msAnomaly = await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(msParent, s.parentHash), wrap(earlyChild, s.childHash)], edges: [s.edge] }),
  }, 2, 'lineage_order_anomaly', { order_anomaly_count: 1 });
  assert.equal(msAnomaly.order_anomalies[0].parent_time, '2024-06-01T00:00:00Z');
  const noIatClaims = claimsOf(s.parent);
  delete noIatClaims.iat;
  const noIat = resign(s.parent, noIatClaims);
  const noIatGot = await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noIat, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
  }, 1, 'signature_invalid');
  assert.ok(noIatGot.warnings.includes('lineage_order_not_checkable'));
  const infJws = signBytes(`{"task_id":"${s.parentTask}","payload_version":7,"iat":1e999,"payment":{"rail":"usdc","ref":"base:0x${'aa'.repeat(32)}","asset":"${USDC}","gross_amount":"2000"},"caller_binding":{"payer_wallet":"${PAYER}"}}`, 'chit402-receipt+jwt', s.key);
  const infHolder = { ...s.parent, issuer_signature: { ...s.parent.issuer_signature, jws: infJws } };
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(infHolder, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
  }, 1, 'signature_invalid');
  const badJws = { ...s.parent, issuer_signature: { ...s.parent.issuer_signature, jws: `${s.parent.issuer_signature.jws.slice(0, -4)}AAAA` } };
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(badJws, s.parentHash), wrap(s.child, s.childHash)], edges: [s.edge] }),
  }, 1, 'signature_invalid');
  const mixed = await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(childShell, s.childHash)],
      edges: [edgeWith({ parentPay: null, childPay: null })],
    }),
  }, 0, null);
  assert.ok(mixed.warnings.includes('lineage_order_not_checkable'));

  await check({ bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [] }), signedHead: [headJws] }, 1, 'signature_invalid');
  await check({ bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [] }), signedHead: { note: 'x' } }, 1, 'signature_invalid');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }),
    signedHead: { signature: signBytes(JSON.stringify({ ...headPayload, published_at: '' }), 'chit402-tree-head+jwt', s.key) },
  }, 1, 'issued_at_missing');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }),
    signedHead: { signature: signBytes(JSON.stringify({ ...headPayload, published_at: '', issued_at: '' }), 'chit402-tree-head+jwt', s.key) },
  }, 1, 'issued_at_missing');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }),
    signedHead: { signature: signBytes(JSON.stringify({ ...headPayload, published_at: '', issued_at: '2024-06-01T00:00:00.000Z' }), 'chit402-tree-head+jwt', s.key) },
  }, 0, null);
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }),
    signedHead: { signature: signBytes(JSON.stringify({ root: s.parentHash, tree_size: 1, published_at: '', issued_at: '', iat: IAT }), 'chit402-tree-head+jwt', s.key) },
  }, 0, null);
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }),
    signedHead: { signature: signBytes(JSON.stringify({ root: s.parentHash, tree_size: 1, iat: null }), 'chit402-tree-head+jwt', s.key) },
  }, 1, 'issued_at_missing');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }),
    signedHead: { signature: signBytes(JSON.stringify({ root: s.parentHash, tree_size: 1, iat: '1717200000' }), 'chit402-tree-head+jwt', s.key) },
  }, 1, 'issued_at_missing');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [] }),
    signedHead: { signature: signBytes(JSON.stringify(headPayload), 'chit402-receipt+jwt', s.key) },
  }, 1, 'typ_mismatch');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [] }),
    signedHead: { signature: `${headJws.slice(0, -2)}aa` },
  }, 1, 'signature_invalid');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }),
    signedHead: { signature: headJws },
  }, 0, null);
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap({ ...noBook, inclusion: { leaf: s.parentHash, leaf_index: 0, proof: 'nope' } }, s.parentHash)], edges: [] }),
    signedHead: { signature: headJws },
  }, 2, 'receipt_hash_unavailable');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap({ ...noBook, inclusion: { leaf: s.parentHash, leaf_index: 1.5, proof: [] } }, s.parentHash)], edges: [] }),
    signedHead: { signature: headJws },
  }, 1, 'lineage_receipt_binding_mismatch');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap({ ...noBook, inclusion: { leaf: s.parentHash, leaf_index: -1, proof: [] } }, s.parentHash)], edges: [] }),
    signedHead: { signature: headJws },
    receipt: { ...noBook, inclusion: { leaf: s.parentHash, leaf_index: -1, proof: [] } },
  }, 1, 'lineage_receipt_binding_mismatch');
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap({ ...parentShell, inclusion: { leaf_hash: s.parentHash, leaf_index: 3, proof: [] } }, s.parentHash)],
      edges: [],
    }),
    signedHead: { signature: headJws },
  }, 1, 'lineage_receipt_binding_mismatch');
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap({ ...parentShell, inclusion: { leaf_hash: s.parentHash, leaf_index: 0, proof: [] } }, s.parentHash)],
      edges: [],
    }),
    signedHead: { signature: headJws },
  }, 0, null);
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(parentShell, s.parentHash)], edges: [] }),
    history: null,
  }, 1, 'kid_not_in_history');
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap({ ...parentShell, inclusion: { leaf_hash: s.parentHash, leaf_index: 0, proof: [] } }, s.parentHash)],
      edges: [],
    }),
    history: null,
    trustedKids: [s.key.kid],
    jwks: { keys: [{ kty: 'EC', crv: 'P-256', x: s.key.publicJwk.x, y: s.key.publicJwk.y }] },
    signedHead: { signature: headJws },
  }, 1, 'kid_not_in_history');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap({ ...parentShell, public_attestation: {} }, s.parentHash)], edges: [] }),
  }, 1, 'signature_invalid');

  const nest = (levels, arrayNest) => {
    let deep = 'leaf';
    for (let i = 0; i < levels; i += 1) deep = arrayNest ? [deep] : { n: deep };
    const receipts = structuredClone(s.doc.receipts);
    receipts[0].receipt.nest = deep;
    return { ...s.doc, receipts };
  };
  await check({ bundle: nest(59, false) }, 0, null);
  await check({ bundle: nest(60, false) }, 1, 'lineage_input_limit_exceeded');
  await check({ bundle: nest(59, true) }, 0, null);
  await check({ bundle: nest(60, true) }, 1, 'lineage_input_limit_exceeded');
  const headNest = (levels) => {
    let deep = 'leaf';
    for (let i = 0; i < levels; i += 1) deep = { n: deep };
    return { signature: headJws, nest: deep };
  };
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }),
    signedHead: headNest(62),
  }, 0, null);
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }),
    signedHead: headNest(63),
  }, 1, 'lineage_input_limit_exceeded');

  const wrongBundle = { ...s.doc };
  delete wrongBundle.schema;
  wrongBundle.nope = s.doc.schema;
  await check({ bundle: wrongBundle }, 1, 'invalid_lineage_bundle_schema');
  const missingSchema = { ...s.doc };
  delete missingSchema.schema;
  await check({ bundle: missingSchema }, 1, 'invalid_lineage_bundle_schema');
  await check({ bundle: bundle({ root: s.parentHash, receipts: [{ receipt_hash: s.parentHash, receipt: s.parent, extra: true }], edges: [] }) }, 1, 'invalid_lineage_bundle_schema');
  await check({ bundle: bundle({ root: s.parentHash, receipts: [{ receipt_hash: s.parentHash }], edges: [] }) }, 1, 'invalid_lineage_bundle_schema');
  await check({ bundle: bundle({ root: s.parentHash, receipts: [{ receipt_hash: s.parentHash, receipt: [] }], edges: [] }) }, 1, 'invalid_lineage_bundle_schema');
  await check({ bundle: { ...s.doc, bundle_version: '1' } }, 1, 'invalid_lineage_bundle_schema');
  await check({ bundle: { ...s.doc, bundle_version: 1.5 } }, 1, 'invalid_lineage_bundle_schema');

  const parts = s.edge.signature.jws.split('.');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [{ ...s.edge, signature: { ...s.edge.signature, jws: `.${parts[1]}.${parts[2]}` } }] }),
  }, 1, 'signature_invalid');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [{ ...s.edge, signature: { ...s.edge.signature, jws: `${parts[0]}..${parts[2]}` } }] }),
  }, 1, 'signature_invalid');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: s.doc.receipts, edges: [{ ...s.edge, signature: { ...s.edge.signature, jws: parts.map((part) => `${part}=`).join('.') } }] }),
  }, 1, 'signature_invalid');
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [{ ...s.edge, signature: { ...s.edge.signature, jws: `${Buffer.from(JSON.stringify(['ES256'])).toString('base64url')}.${parts[1]}.${parts[2]}` } }],
    }),
  }, 1, 'signature_invalid');
  for (const header of [{ jku: 'https://example.test/jwks' }, { x5u: 'https://example.test/cert' }, { jwk: s.key.publicJwk }, { crit: ['exp'] }, { b64: false }]) {
    await check({
      bundle: bundle({
        root: s.parentHash,
        receipts: s.doc.receipts,
        edges: [sealEdge(edgeBody({
          edgeId: s.edge.edge_id,
          parentHash: s.parentHash,
          childHash: s.childHash,
          parentTask: s.parentTask,
          childTask: s.childTask,
          parentPay: s.parentPay,
          childPay: s.childPay,
        }), s.key, header)],
      }),
    }, 1, 'unsupported_header');
  }
  const algParts = s.edge.signature.jws.split('.');
  const algHeader = Buffer.from(JSON.stringify({ alg: 'ES384', typ: 'chit402-lineage-row+jwt', kid: s.key.kid })).toString('base64url');
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [{ ...s.edge, signature: { ...s.edge.signature, jws: `${algHeader}.${algParts[1]}.${algParts[2]}` } }],
    }),
  }, 1, 'signature_invalid');
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [sealEdge(edgeBody({
        edgeId: s.edge.edge_id,
        parentHash: s.parentHash,
        childHash: s.childHash,
        parentTask: s.parentTask,
        childTask: s.childTask,
        parentPay: s.parentPay,
        childPay: s.childPay,
      }), s.key, { alg: 'none' })],
    }),
  }, 1, 'signature_invalid');

  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [] }),
    history: { entries: [{ ...historyEntry(s.key), jwk: { kty: 'EC', crv: 'P-256', x: 'aa', y: 'bb' } }] },
  }, 1, 'signature_invalid');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [] }),
    history: { entries: [{ ...historyEntry(s.key), jwk: { kty: 'RSA' } }] },
  }, 1, 'signature_invalid');
  const jwksOnly = await evaluateLineage({
    bundle: s.doc,
    jwks: { keys: [{ kty: 'EC', crv: 'P-256', x: s.key.publicJwk.x, y: s.key.publicJwk.y }] },
    offline: true,
  });
  assert.equal(lineageExitCode(jwksOnly), 1, JSON.stringify(jwksOnly));
  assert.equal(jwksOnly.reason, 'signature_invalid');
  const noTrust = await evaluateLineage({ bundle: s.doc, offline: true });
  assert.equal(lineageExitCode(noTrust), 1, JSON.stringify(noTrust));
  assert.equal(noTrust.reason, 'kid_not_in_history');
  await check({
    bundle: s.doc,
    history: null,
    jwks: { keys: [s.key.publicJwk] },
  }, 1, 'kid_not_in_history');

  const thirdTask = 'xfuel-00000000-0000-4000-8000-0000000000a3';
  const third = holder({ key: s.key, taskId: thirdTask, rowHash: '33'.repeat(32), ref: `base:0x${'cc'.repeat(32)}`, iat: IAT + 20 });
  const thirdHash = receiptLeafHash(thirdTask, '33'.repeat(32));
  const cycleEdges = [
    sealEdge(edgeBody({ edgeId: '11'.repeat(16), parentHash: s.parentHash, childHash: s.childHash, parentTask: s.parentTask, childTask: s.childTask }), s.key),
    sealEdge(edgeBody({ edgeId: '22'.repeat(16), parentHash: s.childHash, childHash: thirdHash, parentTask: s.childTask, childTask: thirdTask }), s.key),
    sealEdge(edgeBody({ edgeId: '33'.repeat(16), parentHash: thirdHash, childHash: s.parentHash, parentTask: thirdTask, childTask: s.parentTask }), s.key),
  ];
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(s.child, s.childHash), wrap(third, thirdHash)],
      edges: cycleEdges,
    }),
  }, 1, 'lineage_cycle_detected');
  const chain = await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(s.child, s.childHash), wrap(third, thirdHash)],
      edges: cycleEdges.slice(0, 2),
    }),
  }, 0, null, { max_depth: 2, verified_receipt_count: 3 });
  assert.equal(chain.edge_count, 2);
  const side = sealEdge(edgeBody({
    edgeId: '55'.repeat(16),
    parentHash: s.childHash,
    childHash: thirdHash,
    parentTask: s.childTask,
    childTask: thirdTask,
  }), s.key);
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(s.child, s.childHash), wrap(third, thirdHash)],
      edges: [side],
    }),
  }, 2, 'lineage_disconnected_subgraph', { max_depth: 0 });

  const nodes = [];
  for (let i = 0; i < 66; i += 1) {
    const taskId = `xfuel-00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const rowHash = i.toString(16).padStart(64, '0');
    const receipt = holder({ key: s.key, taskId, rowHash, ref: `base:0x${'aa'.repeat(32)}`, iat: IAT + i });
    nodes.push({ taskId, hash: receiptLeafHash(taskId, rowHash), receipt });
  }
  const depthEdges = (count) => nodes.slice(0, count).map((node, i) => sealEdge(edgeBody({
    edgeId: i.toString(16).padStart(32, '0'),
    parentHash: node.hash,
    childHash: nodes[i + 1].hash,
    parentTask: node.taskId,
    childTask: nodes[i + 1].taskId,
  }), s.key));
  await check({
    bundle: bundle({
      root: nodes[0].hash,
      receipts: nodes.slice(0, 65).map((node) => wrap(node.receipt, node.hash)),
      edges: depthEdges(64),
    }),
  }, 0, null, { max_depth: 64 });
  await check({
    bundle: bundle({
      root: nodes[0].hash,
      receipts: nodes.map((node) => wrap(node.receipt, node.hash)),
      edges: depthEdges(65),
    }),
  }, 1, 'lineage_depth_exceeded');

  const ghost = 'ee'.repeat(32);
  const missingEdge = sealEdge(edgeBody({
    edgeId: s.edge.edge_id,
    parentHash: s.parentHash,
    childHash: ghost,
    parentTask: s.parentTask,
    childTask: s.childTask,
    parentPay: s.parentPay,
  }), s.key);
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [missingEdge] }),
  }, 2, 'lineage_incomplete', { missing_receipt_count: 1, opaque_node_count: 0 });
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash)],
      edges: [missingEdge],
      opaque: [{ receipt_hash: ghost, book_ref: BOOK, node_status: 'cross_book_opaque' }],
    }),
  }, 2, 'lineage_cross_book_unverified', { missing_receipt_count: 1, opaque_node_count: 1 });
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.child, s.childHash)], edges: [s.edge] }),
  }, 2, 'lineage_incomplete', { verified_receipt_count: 1 });
  const nonceEdge = edgeWith({ parentPay: { ...s.parentPay, auth_nonce: `0x${'11'.repeat(16)}` } });
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [nonceEdge] }),
  }, 1, 'invalid_lineage_schema');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(s.parent, s.parentHash)], edges: [sealEdge(edgeBody({
      edgeId: s.edge.edge_id,
      parentHash: s.parentHash,
      childHash: ghost,
      parentTask: s.parentTask,
      childTask: s.childTask,
      parentPay: { ...s.parentPay, auth_nonce: `0x${'11'.repeat(32)}` },
    }), s.key)] }),
  }, 2, 'lineage_payment_key_not_checkable');

  const childBase = holder({
    key: s.key,
    taskId: s.childTask,
    rowHash: '22'.repeat(32),
    ref: `base:0x${'bb'.repeat(32)}`,
    asset: '0x1111111111111111111111111111111111111111',
    gross: '3000',
    iat: IAT + 10,
  });
  const sorted = await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(childBase, s.childHash)],
      edges: [edgeWith({
        childPay: payKey({ tx: `0x${'bb'.repeat(32)}`, asset: '0x1111111111111111111111111111111111111111' }),
      })],
    }),
  }, 0, null);
  assert.deepEqual(sorted.spend_by_asset.map((row) => row.asset), [
    '0x1111111111111111111111111111111111111111',
    '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  ]);
  const multi = await check({ bundle: s.doc }, 0, null);
  assert.deepEqual(multi.spend_by_asset.map((row) => row.chain_id), [
    'eip155:8453',
    'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  ]);

  const omitted = await evaluateLineage({ bundle: s.doc, history: s.history });
  assert.equal(lineageExitCode(omitted), 0, JSON.stringify(omitted));
  assert.equal(omitted.verified_receipt_count, 2);
  const outsider = holder({
    key: s.key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000af',
    rowHash: 'ff'.repeat(32),
    ref: `base:0x${'aa'.repeat(32)}`,
  });
  await check({ bundle: s.doc, receipt: outsider }, 1, 'lineage_receipt_binding_mismatch');
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(noBook, s.parentHash)], edges: [] }),
    receipt: noBook,
    signedHead: { signature: headJws },
  }, 0, null);

  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(parentShell, s.parentHash)], edges: [] }),
    trustedKids: [s.key.kid],
  }, 0, null, { verified_receipt_count: 1 });
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap({ ...parentShell, inclusion: { leaf_hash: s.parentHash, leaf_index: 4, proof: [] } }, s.parentHash)],
      edges: [],
    }),
  }, 0, null, { verified_receipt_count: 1 });
  const indexed = { ...noBook, inclusion: { leaf: s.parentHash, leaf_index: 1, proof: [] } };
  const wideHead = signBytes(JSON.stringify({
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: s.parentHash,
    tree_size: 2,
    published_at: '2024-06-01T00:00:00.000Z',
  }), 'chit402-tree-head+jwt', s.key);
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(indexed, s.parentHash)], edges: [] }),
    receipt: indexed,
    signedHead: { signature: wideHead },
  }, 2, 'receipt_hash_unavailable');
  const missingClaimPay = claimsOf(s.parent);
  delete missingClaimPay.payment;
  const missingClaimReceipt = resign(s.parent, missingClaimPay);
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(missingClaimReceipt, s.parentHash)], edges: [] }),
  }, 1, 'signature_invalid', { verified_receipt_count: 0, spend_by_asset: [] });
  const arrayPayload = {
    ...s.parent,
    issuer_signature: { ...s.parent.issuer_signature, jws: signBytes('[]', 'chit402-receipt+jwt', s.key) },
  };
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(arrayPayload, s.parentHash)], edges: [] }),
  }, 1, 'signature_invalid', { verified_receipt_count: 0 });
  const badChildShell = {
    ...childShell,
    public_attestation: { jws: 'aaa.bbb.ccc' },
  };
  const shellOrder = await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentShell, s.parentHash), wrap(badChildShell, s.childHash)],
      edges: [edgeWith({ parentPay: null, childPay: null })],
    }),
  }, 1, 'signature_invalid', { verified_receipt_count: 1 });
  assert.deepEqual(shellOrder.warnings, ['lineage_order_not_checkable']);
  const stringIat = resign(s.parent, claimsOf(s.parent, { iat: '1717200000' }));
  const stringIatGot = await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(stringIat, s.parentHash), wrap(s.child, s.childHash)],
      edges: [s.edge],
    }),
  }, 1, 'signature_invalid');
  assert.deepEqual(stringIatGot.warnings, ['lineage_order_not_checkable']);
  const unschematized = structuredClone(parentShell);
  delete unschematized.schema;
  await check({
    bundle: bundle({ root: s.parentHash, receipts: [wrap(unschematized, s.parentHash)], edges: [] }),
  }, 2, 'receipt_hash_unavailable', { verified_receipt_count: 0 });
});

test('batch payment auth_nonce is checked on receipts, keys, and spend', async () => {
  const s = scene();
  const nonceA = `0x${'11'.repeat(32)}`;
  const nonceB = `0x${'22'.repeat(32)}`;
  const otherAsset = `0x${'11'.repeat(20)}`;
  const otherPayer = `0x${'22'.repeat(20)}`;
  const sharedTx = `0x${'aa'.repeat(32)}`;
  const sharedRef = `base:${sharedTx}`;
  const thirdTask = 'xfuel-00000000-0000-4000-8000-0000000000a3';
  const thirdRow = '33'.repeat(32);
  const thirdHash = receiptLeafHash(thirdTask, thirdRow);
  const check = async (input, exit, reason, extra = {}) => {
    const got = await run({ history: s.history, ...input });
    assert.equal(got.exit_code, exit, JSON.stringify(got));
    assert.equal(got.reason, reason, JSON.stringify(got));
    for (const [key, value] of Object.entries(extra)) assert.deepEqual(got[key], value, `${key} ${JSON.stringify(got)}`);
    return got;
  };
  const holderOf = ({
    taskId, rowHash, payer = PAYER, asset = USDC, gross = '2000', nonce, iat = IAT + 10, ref = sharedRef,
  }) => holder({
    key: s.key, taskId, rowHash, payer, asset, gross, nonce, iat, ref,
  });
  const edgeOf = (id, parentHash, childHash, parentTask, childTask, parentPay = null, childPay = null) => sealEdge(edgeBody({
    edgeId: id,
    parentHash,
    childHash,
    parentTask,
    childTask,
    parentPay,
    childPay,
  }), s.key);
  const pair = async ({
    parentNonce, childNonce, childGross = '2000', childAsset = USDC, childPayer = PAYER,
    parentPay = null, childPay = null, parentGross = '2000',
  } = {}) => {
    const parent = holderOf({
      taskId: s.parentTask, rowHash: '11'.repeat(32), nonce: parentNonce, iat: IAT, gross: parentGross,
    });
    const child = holderOf({
      taskId: s.childTask, rowHash: '22'.repeat(32), nonce: childNonce, gross: childGross,
      asset: childAsset, payer: childPayer,
    });
    return run({
      bundle: bundle({
        root: s.parentHash,
        receipts: [wrap(parent, s.parentHash), wrap(child, s.childHash)],
        edges: [edgeOf('0123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask, parentPay, childPay)],
      }),
      history: s.history,
    });
  };

  const distinctNonces = await pair({ parentNonce: nonceA, childNonce: nonceB });
  assert.equal(distinctNonces.exit_code, 0, JSON.stringify(distinctNonces));
  assert.equal(distinctNonces.spend_by_asset[0].receipt_count, 2);
  assert.equal(distinctNonces.spend_by_asset[0].total_gross_atomic, '4000');

  const distinctAmounts = await pair({ parentNonce: nonceA, childNonce: nonceB, childGross: '3000' });
  assert.equal(distinctAmounts.exit_code, 0, JSON.stringify(distinctAmounts));
  assert.equal(distinctAmounts.spend_by_asset[0].receipt_count, 2);
  assert.equal(distinctAmounts.spend_by_asset[0].total_gross_atomic, '5000');

  const distinctPayers = await pair({ parentNonce: nonceA, childNonce: nonceB, childPayer: otherPayer });
  assert.equal(distinctPayers.exit_code, 0, JSON.stringify(distinctPayers));
  assert.equal(distinctPayers.spend_by_asset[0].receipt_count, 2);
  assert.equal(distinctPayers.spend_by_asset[0].total_gross_atomic, '4000');

  const sameNonce = await pair({ parentNonce: nonceA, childNonce: nonceA });
  assert.equal(sameNonce.exit_code, 0, JSON.stringify(sameNonce));
  assert.equal(sameNonce.spend_by_asset[0].receipt_count, 1);
  assert.equal(sameNonce.spend_by_asset[0].total_gross_atomic, '2000');

  const sameNonceGross = await pair({ parentNonce: nonceA, childNonce: nonceA, childGross: '3000' });
  assert.equal(sameNonceGross.exit_code, 1, JSON.stringify(sameNonceGross));
  assert.equal(sameNonceGross.reason, 'lineage_payment_conflict');

  const sameNonceAsset = await pair({ parentNonce: nonceA, childNonce: nonceA, childAsset: otherAsset });
  assert.equal(sameNonceAsset.exit_code, 1, JSON.stringify(sameNonceAsset));
  assert.equal(sameNonceAsset.reason, 'lineage_payment_conflict');

  const sameNoncePayer = await pair({ parentNonce: nonceA, childNonce: nonceA, childPayer: otherPayer });
  assert.equal(sameNoncePayer.exit_code, 1, JSON.stringify(sameNoncePayer));
  assert.equal(sameNoncePayer.reason, 'lineage_payment_conflict');

  const parentP1 = holderOf({ taskId: s.parentTask, rowHash: '11'.repeat(32), nonce: nonceA, iat: IAT });
  const childP1 = holderOf({ taskId: s.childTask, rowHash: '22'.repeat(32), nonce: nonceA });
  const thirdP2 = holderOf({ taskId: thirdTask, rowHash: thirdRow, payer: otherPayer, nonce: nonceA });
  const shellClaims = (taskId, leaf, issued) => ({
    attested_at: '2024-06-01T00:03:00.000Z',
    iss: 'chit402',
    issued_at: issued,
    log: { epoch: 1, leaf_hash: leaf, leaf_index: 0 },
    payment: {
      asset: USDC.toLowerCase(),
      gross_amount: '2000',
      payee: `0x${'33'.repeat(20)}`,
      rail: 'usdc',
      ref: sharedRef,
      settled_amount: '2000',
    },
    task_id: taskId,
  });
  const shellOf = (taskId, leaf, issued) => ({
    schema: 'chit402.receipt_shell.v1',
    task_id: taskId,
    issued_at: issued,
    public_attestation: { jws: signBytes(publicReceiptPayload(shellClaims(taskId, leaf, issued)), 'chit402-public-receipt+jwt', s.key) },
    inclusion: { leaf_hash: leaf },
  });
  const parentShell = shellOf(s.parentTask, s.parentHash, '2024-06-01T00:01:00.000Z');
  const shellThenP1ThenP2 = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentShell, s.parentHash), wrap(childP1, s.childHash), wrap(thirdP2, thirdHash)],
      edges: [
        edgeOf('0123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask),
        edgeOf('1123456789abcdef0123456789abcdef', s.childHash, thirdHash, s.childTask, thirdTask),
      ],
    }),
    history: s.history,
  });
  assert.equal(shellThenP1ThenP2.exit_code, 1, JSON.stringify(shellThenP1ThenP2));
  assert.equal(shellThenP1ThenP2.reason, 'lineage_payment_conflict');

  const noPayerClaims = {
    task_id: s.childTask,
    payload_version: 7,
    iat: IAT + 10,
    payment: { rail: 'usdc', ref: sharedRef, asset: USDC, gross_amount: '2000', auth_nonce: nonceA },
  };
  const childNoPayer = holderOf({ taskId: s.childTask, rowHash: '22'.repeat(32), nonce: nonceA });
  childNoPayer.issuer_signature = {
    ...childNoPayer.issuer_signature,
    jws: signBytes(JSON.stringify(noPayerClaims), 'chit402-receipt+jwt', s.key),
  };
  delete childNoPayer.caller_binding;
  const sameNonceNullPayer = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(parentP1, s.parentHash), wrap(childNoPayer, s.childHash)],
      edges: [edgeOf('2123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask)],
    }),
    history: s.history,
  });
  assert.equal(sameNonceNullPayer.exit_code, 2, JSON.stringify(sameNonceNullPayer));
  assert.equal(sameNonceNullPayer.reason, 'lineage_payment_payer_not_checkable');

  const mixedSame = await pair({ parentNonce: nonceA, childNonce: undefined });
  assert.equal(mixedSame.exit_code, 2, JSON.stringify(mixedSame));
  assert.equal(mixedSame.reason, 'lineage_payment_nonce_mixed');
  assert.equal(mixedSame.spend_by_asset[0].receipt_count, 1);
  assert.equal(mixedSame.spend_by_asset[0].total_gross_atomic, '2000');

  const mixedDiff = await pair({ parentNonce: nonceA, childNonce: undefined, childGross: '3000' });
  assert.equal(mixedDiff.exit_code, 2, JSON.stringify(mixedDiff));
  assert.equal(mixedDiff.reason, 'lineage_payment_nonce_mixed');
  assert.equal(mixedDiff.spend_by_asset[0].receipt_count, 1);

  const mixedConflictParent = holderOf({ taskId: s.parentTask, rowHash: '11'.repeat(32), nonce: nonceA, iat: IAT });
  const mixedConflictChild = holderOf({
    taskId: s.childTask, rowHash: '22'.repeat(32), nonce: nonceA, gross: '3000',
  });
  const mixedPlain = holderOf({ taskId: thirdTask, rowHash: thirdRow, nonce: undefined });
  const mixedConflict = await run({
    bundle: bundle({
      root: s.parentHash,
      receipts: [
        wrap(mixedConflictParent, s.parentHash),
        wrap(mixedConflictChild, s.childHash),
        wrap(mixedPlain, thirdHash),
      ],
      edges: [
        edgeOf('3123456789abcdef0123456789abcdef', s.parentHash, s.childHash, s.parentTask, s.childTask),
        edgeOf('4123456789abcdef0123456789abcdef', s.childHash, thirdHash, s.childTask, thirdTask),
      ],
    }),
    history: s.history,
  });
  assert.equal(mixedConflict.exit_code, 1, JSON.stringify(mixedConflict));
  assert.equal(mixedConflict.reason, 'lineage_payment_conflict');

  const unnonced = await pair();
  assert.equal(unnonced.exit_code, 0, JSON.stringify(unnonced));
  assert.equal(unnonced.spend_by_asset[0].receipt_count, 1);
  assert.equal(unnonced.spend_by_asset[0].total_gross_atomic, '2000');

  const malformed = async (nonce) => {
    const parent = holderOf({
      taskId: s.parentTask, rowHash: '11'.repeat(32), nonce, iat: IAT, ref: `base:${sharedTx}`,
    });
    return run({
      bundle: bundle({ root: s.parentHash, receipts: [wrap(parent, s.parentHash)], edges: [] }),
      history: s.history,
    });
  };
  for (const nonce of [`0x${'AA'.repeat(32)}`, `0x${'11'.repeat(31)}a`, '11'.repeat(32), 1, { n: nonceA }]) {
    const got = await malformed(nonce);
    assert.equal(got.exit_code, 1, JSON.stringify({ nonce, got }));
    assert.equal(got.reason, 'lineage_payment_nonce_malformed');
  }
  const explicitNull = await malformed(null);
  assert.equal(explicitNull.exit_code, 0, JSON.stringify(explicitNull));
  assert.equal(explicitNull.verified_receipt_count, 1);

  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [sealEdge(edgeBody({
        edgeId: s.edge.edge_id,
        parentHash: s.parentHash,
        childHash: s.childHash,
        parentTask: s.parentTask,
        childTask: s.childTask,
        parentPay: { ...s.parentPay, auth_nonce: `0x${'AA'.repeat(32)}` },
        childPay: s.childPay,
      }), s.key)],
    }),
  }, 1, 'invalid_lineage_schema');
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: s.doc.receipts,
      edges: [sealEdge(edgeBody({
        edgeId: s.edge.edge_id,
        parentHash: s.parentHash,
        childHash: s.childHash,
        parentTask: s.parentTask,
        childTask: s.childTask,
        parentPay: { ...s.parentPay, auth_nonce: `0x${'11'.repeat(31)}` },
        childPay: s.childPay,
      }), s.key)],
    }),
  }, 1, 'invalid_lineage_schema');

  const bothNull = await pair({
    parentPay: payKey({ tx: sharedTx }),
    childPay: payKey({ tx: sharedTx }),
  });
  assert.equal(bothNull.exit_code, 0, JSON.stringify(bothNull));

  const equalNonce = await pair({
    parentNonce: nonceA,
    childNonce: nonceA,
    parentPay: payKey({ tx: sharedTx, nonce: nonceA }),
    childPay: payKey({ tx: sharedTx, nonce: nonceA }),
  });
  assert.equal(equalNonce.exit_code, 0, JSON.stringify(equalNonce));

  const differentNonce = await pair({
    parentNonce: nonceA,
    childNonce: nonceA,
    parentPay: payKey({ tx: sharedTx, nonce: nonceB }),
    childPay: payKey({ tx: sharedTx, nonce: nonceA }),
  });
  assert.equal(differentNonce.exit_code, 1, JSON.stringify(differentNonce));
  assert.equal(differentNonce.reason, 'lineage_payment_key_mismatch');

  const keyNonceMissing = await pair({
    parentNonce: undefined,
    childNonce: undefined,
    parentPay: payKey({ tx: sharedTx, nonce: nonceA }),
    childPay: payKey({ tx: sharedTx }),
  });
  assert.equal(keyNonceMissing.exit_code, 2, JSON.stringify(keyNonceMissing));
  assert.equal(keyNonceMissing.reason, 'lineage_payment_key_not_checkable');

  const receiptNonceOnly = await pair({
    parentNonce: nonceA,
    childNonce: nonceB,
    parentPay: payKey({ tx: sharedTx }),
    childPay: payKey({ tx: sharedTx }),
  });
  assert.equal(receiptNonceOnly.exit_code, 0, JSON.stringify(receiptNonceOnly));
  assert.equal(receiptNonceOnly.spend_by_asset[0].receipt_count, 2);

  const solPlain = await run({ bundle: s.doc, history: s.history });
  assert.equal(solPlain.exit_code, 0, JSON.stringify(solPlain));
  const solNonce = holder({
    key: s.key,
    taskId: s.childTask,
    rowHash: '22'.repeat(32),
    ref: `solana:${SOL_TX}`,
    asset: SOL_ASSET,
    payer: SOL_PAYER,
    gross: '3000',
    iat: IAT + 10,
    nonce: nonceA,
  });
  await check({
    bundle: bundle({
      root: s.parentHash,
      receipts: [wrap(s.parent, s.parentHash), wrap(solNonce, s.childHash)],
      edges: [s.edge],
    }),
  }, 1, 'lineage_payment_nonce_malformed');
});
