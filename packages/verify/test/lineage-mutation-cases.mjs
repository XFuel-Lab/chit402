/**
 * Broad behavioral probe for lineage mutation classification.
 * Prints a stable JSON digest of evaluateLineage reports.
 */
import { createHash, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { receiptLeafHash } from '../dist/eip712.js';
import { jcsCanonicalize } from '../dist/jcs.js';
import { loadBundledIssuerHistory } from '../dist/issuer-history.js';
import { evaluateLineage, lineageExitCode } from '../dist/lineage-rows.js';
import { publicReceiptPayload } from '../dist/public-attestation.js';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';
import { buildLineageCorpusInputs } from './lineage-corpus-cases.mjs';

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAYER = '0x253695Ff2DAa549980D9181B962d042B73A5e499';
const BOOK = 'ab'.repeat(16);
const BOOK2 = 'cd'.repeat(16);
const IAT = 1717200000;
const SOL_ASSET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_PAYER = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const SOL_TX = '4nLHmApkgsGNeVyAR7pKwsdVo2kA2czWWzesYJiPvmcM8f45SMTqmG3wtn7AsSL9DveDCSzELDvtDHShtpM5LTBj';

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}
function signHeader(header, bytes, key) {
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}
function signBytes(bytes, typ, key) {
  return signHeader({ alg: 'ES256', typ, kid: key.kid }, bytes, key);
}
function historyEntry(key, patch = {}) {
  return {
    kid: key.kid, jwk: key.publicJwk, alg: 'ES256',
    not_before: '2020-01-01T00:00:00Z', not_after: null, status: 'active', revoked_at: null, ...patch,
  };
}
function holder({ key, taskId, rowHash, payer = PAYER, asset = USDC, ref, iat = IAT, gross = '2000', extra = {} }) {
  const claims = {
    task_id: taskId, payload_version: 7, iat,
    payment: { rail: 'usdc', ref, asset, gross_amount: gross },
    caller_binding: { payer_wallet: payer },
  };
  const book = { schema: 'chit402.book_seq.v1', task_id: taskId, row_hash: rowHash };
  return {
    task_id: taskId, row_hash: rowHash, payment: claims.payment, caller_binding: claims.caller_binding,
    issuer_signature: { alg: 'ES256', kid: key.kid, jws: signBytes(JSON.stringify(claims), 'chit402-receipt+jwt', key) },
    book_chain: { row_hash: rowHash, issuer_signature: { alg: 'ES256', kid: key.kid, jws: signBytes(JSON.stringify(book), 'chit402-book-seq+jwt', key) } },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
    ...extra,
  };
}
function payKey({ chain = 'eip155:8453', tx, asset = USDC.toLowerCase(), payer = PAYER.toLowerCase(), nonce = null } = {}) {
  return { chain_id: chain, tx_ref: tx, asset, payer, auth_nonce: nonce };
}
function edgeBody(opts) {
  const {
    edgeId, parentHash, childHash, parentTask, childTask,
    parentBook = BOOK, childBook = BOOK, parentPay = null, childPay = null,
    relation = 'delegated_spend', timing = 'settlement_adjacent',
    cross = false, consent = 'same_book', issued = '2024-06-01T00:00:00Z', patch = {},
  } = opts;
  return {
    schema: 'x402.lineage_row.v1', row_version: 1, edge_id: edgeId, canon: 'chit402-jcs-v1',
    issued_at: issued, relation, timing,
    parent: { receipt_hash: parentHash, task_id: parentTask, book_ref: parentBook, payment_key: parentPay },
    child: { receipt_hash: childHash, task_id: childTask, book_ref: childBook, payment_key: childPay },
    cross_book: cross, parent_consent: consent, anchor_ref: null, ...patch,
  };
}
function sealEdge(body, key, extraHeader = {}) {
  const canonical = jcsCanonicalize(body);
  return { ...body, row_hash: sha256(canonical), signature: { alg: 'ES256', kid: key.kid, jws: signHeader({ alg: 'ES256', typ: 'chit402-lineage-row+jwt', kid: key.kid, ...extraHeader }, canonical, key) } };
}
function bundle({ root, receipts, edges, opaque = [], exported = '2024-06-02T00:00:00Z', patch = {} }) {
  return {
    schema: 'x402.lineage_bundle.v1', bundle_version: 1, root_receipt_hash: root,
    exported_at: exported, receipts, edges, opaque_nodes: opaque, ...patch,
  };
}
function wrap(receipt, hash) { return { receipt_hash: hash, receipt }; }
function withoutBook(receipt) {
  const copy = { ...receipt };
  delete copy.book_chain;
  delete copy.row_hash;
  return copy;
}

const key = syntheticIssuerKey('lineage-rows primary');
const keyB = syntheticIssuerKey('lineage-rows second trusted');
const history = { entries: [historyEntry(key)] };
const parentTask = 'xfuel-00000000-0000-4000-8000-0000000000a1';
const childTask = 'xfuel-00000000-0000-4000-8000-0000000000a2';
const parent = holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: `base:0x${'aa'.repeat(32)}` });
const child = holder({ key, taskId: childTask, rowHash: '22'.repeat(32), ref: `solana:${SOL_TX}`, asset: SOL_ASSET, payer: SOL_PAYER, gross: '3000', iat: IAT + 10 });
const parentHash = receiptLeafHash(parentTask, '11'.repeat(32));
const childHash = receiptLeafHash(childTask, '22'.repeat(32));
const parentPay = payKey({ tx: `0x${'aa'.repeat(32)}` });
const childPay = payKey({ chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', tx: SOL_TX, asset: SOL_ASSET, payer: SOL_PAYER });
const edge = sealEdge(edgeBody({ edgeId: '0123456789abcdef0123456789abcdef', parentHash, childHash, parentTask, childTask, parentPay, childPay }), key);
const doc = bundle({ root: parentHash, receipts: [wrap(parent, parentHash), wrap(child, childHash)], edges: [edge] });
const tape = JSON.parse(readFileSync(new URL('./corpus/tapes/public.json', import.meta.url), 'utf8'));
const shell = JSON.parse(tape.entries['GET https://api.chit402.com/receipt/xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15?format=json'].body);
const bundled = loadBundledIssuerHistory().document;
const headPayload = { schema: 'chit402.tree_head.v1', payload_version: 1, root: parentHash, tree_size: 1, published_at: '2024-06-01T00:00:00.000Z' };
const headJws = signBytes(JSON.stringify(headPayload), 'chit402-tree-head+jwt', key);
const noBook = { ...withoutBook(parent), inclusion: { leaf: parentHash, leaf_index: 0, proof: [] } };

function cases() {
  const out = { ...buildLineageCorpusInputs() };
  const add = (name, input) => { out[name] = input; };
  add('ok', { bundle: doc, history });
  add('null-bundle', { bundle: null, history });
  add('array-bundle', { bundle: [], history });
  add('extra-key', { bundle: { ...doc, extra: true }, history });
  add('missing-key', { bundle: (() => { const c = { ...doc }; delete c.exported_at; return c; })(), history });
  add('bad-schema', { bundle: { ...doc, schema: 'nope' }, history });
  add('bad-version', { bundle: { ...doc, bundle_version: 2 }, history });
  add('bad-version-str', { bundle: { ...doc, bundle_version: '1' }, history });
  add('bad-root', { bundle: { ...doc, root_receipt_hash: 'zz' }, history });
  add('upper-root', { bundle: { ...doc, root_receipt_hash: parentHash.toUpperCase() }, history });
  add('bad-time', { bundle: { ...doc, exported_at: 'yesterday' }, history });
  add('receipts-str', { bundle: { ...doc, receipts: 'nope' }, history });
  add('edges-str', { bundle: { ...doc, edges: 'nope' }, history });
  add('opaque-str', { bundle: { ...doc, opaque_nodes: 'nope' }, history });
  add('text-ok', { bundleText: JSON.stringify(doc), history });
  add('text-bad', { bundleText: '{', history });
  add('text-closed', { bundleText: '{"nope":true}', history });
  add('text-dup', { bundleText: '{"schema":"a","schema":"b"}', history });
  add('text-surrogate', { bundleText: '{"schema":"\\uD800"}', history });
  add('obj-surrogate', { bundle: { ...doc, exported_at: '2024-06-02T00:00:00Z', schema: 'x402.lineage_bundle.v1', note: '\uD800' }, history });
  add('wrap-bad', { bundle: bundle({ root: parentHash, receipts: [{ receipt_hash: parentHash }], edges: [] }), history });
  add('wrap-hash', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, 'nope')], edges: [] }), history });
  add('wrap-receipt-array', { bundle: bundle({ root: parentHash, receipts: [{ receipt_hash: parentHash, receipt: [] }], edges: [] }), history });
  add('same-dup-receipt', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash), wrap(parent, parentHash)], edges: [] }), history });
  add('conflict-receipt', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash), wrap({ ...parent, note: 'x' }, parentHash)], edges: [] }), history });
  add('opaque-bad-hash', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [], opaque: [{ receipt_hash: 'nope', book_ref: null, node_status: 'cross_book_opaque' }] }), history });
  add('opaque-bad-status', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [], opaque: [{ receipt_hash: 'ee'.repeat(32), book_ref: null, node_status: 'other' }] }), history });
  add('opaque-bad-book', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [], opaque: [{ receipt_hash: 'ee'.repeat(32), book_ref: 'nope', node_status: 'cross_book_opaque' }] }), history });
  add('opaque-extra', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [], opaque: [{ receipt_hash: 'ee'.repeat(32), book_ref: null, node_status: 'cross_book_opaque', extra: 1 }] }), history });
  add('opaque-same', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [], opaque: [{ receipt_hash: 'ee'.repeat(32), book_ref: BOOK, node_status: 'cross_book_opaque' }, { receipt_hash: 'ee'.repeat(32), book_ref: BOOK, node_status: 'cross_book_opaque' }] }), history });
  add('opaque-fill', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [], opaque: [{ receipt_hash: 'ee'.repeat(32), book_ref: null, node_status: 'cross_book_opaque' }, { receipt_hash: 'ee'.repeat(32), book_ref: BOOK, node_status: 'cross_book_opaque' }] }), history });
  add('opaque-keep', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [], opaque: [{ receipt_hash: 'ee'.repeat(32), book_ref: BOOK, node_status: 'cross_book_opaque' }, { receipt_hash: 'ee'.repeat(32), book_ref: null, node_status: 'cross_book_opaque' }] }), history });
  add('opaque-conflict', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [], opaque: [{ receipt_hash: 'ee'.repeat(32), book_ref: BOOK, node_status: 'cross_book_opaque' }, { receipt_hash: 'ee'.repeat(32), book_ref: BOOK2, node_status: 'cross_book_opaque' }] }), history });

  const rowMuts = {
    'row-null': null,
    'row-array': [],
    'row-schema': { ...edge, schema: 'nope' },
    'row-canon': { ...edge, canon: 'nope' },
    'row-version': { ...edge, row_version: 2 },
    'row-version-str': { ...edge, row_version: '1' },
    'row-edge-id': { ...edge, edge_id: 'nope' },
    'row-edge-uuid': { ...edge, edge_id: '123e4567-e89b-42d3-a456-426614174000' },
    'row-issued': { ...edge, issued_at: '2024-06-01' },
    'row-relation': { ...edge, relation: 'nope' },
    'row-timing': { ...edge, timing: 'nope' },
    'row-cross': { ...edge, cross_book: 'yes' },
    'row-consent': { ...edge, parent_consent: 'nope' },
    'row-anchor': { ...edge, anchor_ref: '0xabc' },
    'row-hash': { ...edge, row_hash: 'nope' },
    'row-extra': { ...edge, extra: 1 },
    'parent-hash-num': { ...edge, parent: { ...edge.parent, receipt_hash: 1 } },
    'parent-hash-upper': { ...edge, parent: { ...edge.parent, receipt_hash: parentHash.toUpperCase() } },
    'child-task-empty': { ...edge, child: { ...edge.child, task_id: '' } },
    'child-task-num': { ...edge, child: { ...edge.child, task_id: 1 } },
    'child-book': { ...edge, child: { ...edge.child, book_ref: 'nope' } },
    'child-book-null': { ...edge, child: { ...edge.child, book_ref: null } },
    'parent-task-empty': { ...edge, parent: { ...edge.parent, task_id: '' } },
    'parent-task-num': { ...edge, parent: { ...edge.parent, task_id: 1 } },
    'parent-book-bad': { ...edge, parent: { ...edge.parent, book_ref: 'nope' } },
    'parent-extra': { ...edge, parent: { ...edge.parent, extra: 1 } },
    'pay-keys': { ...edge, parent: { ...edge.parent, payment_key: { chain_id: 'eip155:8453' } } },
    'pay-chain-empty': { ...edge, parent: { ...edge.parent, payment_key: { ...parentPay, chain_id: '' } } },
    'pay-chain-num': { ...edge, parent: { ...edge.parent, payment_key: { ...parentPay, chain_id: 1 } } },
    'pay-tx-empty': { ...edge, parent: { ...edge.parent, payment_key: { ...parentPay, tx_ref: '' } } },
    'pay-tx-num': { ...edge, parent: { ...edge.parent, payment_key: { ...parentPay, tx_ref: 1 } } },
    'pay-asset-empty': { ...edge, parent: { ...edge.parent, payment_key: { ...parentPay, asset: '' } } },
    'pay-asset-num': { ...edge, parent: { ...edge.parent, payment_key: { ...parentPay, asset: 1 } } },
    'pay-payer-empty': { ...edge, parent: { ...edge.parent, payment_key: { ...parentPay, payer: '' } } },
    'pay-payer-num': { ...edge, parent: { ...edge.parent, payment_key: { ...parentPay, payer: 1 } } },
    'pay-nonce-empty': { ...edge, parent: { ...edge.parent, payment_key: { ...parentPay, auth_nonce: '' } } },
    'pay-nonce-num': { ...edge, parent: { ...edge.parent, payment_key: { ...parentPay, auth_nonce: 1 } } },
    'pay-null-ok': sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask }), key),
    'sig-alg': { ...edge, signature: { ...edge.signature, alg: 'ES384' } },
    'sig-kid-empty': { ...edge, signature: { ...edge.signature, kid: '' } },
    'sig-kid-num': { ...edge, signature: { ...edge.signature, kid: 1 } },
    'sig-jws-empty': { ...edge, signature: { ...edge.signature, jws: '' } },
    'sig-jws-num': { ...edge, signature: { ...edge.signature, jws: 1 } },
    'sig-shape': { ...edge, signature: 'nope' },
    'sig-extra': { ...edge, signature: { ...edge.signature, extra: 1 } },
  };
  for (const [name, row] of Object.entries(rowMuts)) {
    add(name, { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [row] }), history });
  }

  add('self-edge', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [sealEdge(edgeBody({ edgeId: '11'.repeat(16), parentHash, childHash: parentHash, parentTask, childTask: parentTask, parentPay, childPay: parentPay }), key)] }), history });
  add('book-same-missing-parent-book', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentBook: null }), key)] }), history });
  add('book-same-mismatch', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentBook: BOOK2 }), key)] }), history });
  add('book-same-no-task', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask: null, childTask }), key)] }), history });
  add('book-dual', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentBook: BOOK2, cross: true, consent: 'dual_possession' }), key)] }), history });
  add('book-dual-same', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, cross: true, consent: 'dual_possession' }), key)] }), history });
  add('book-unconfirmed', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask: null, childTask, parentBook: null, cross: true, consent: 'unconfirmed' }), key)] }), history });
  add('book-unconfirmed-task', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentBook: null, cross: true, consent: 'unconfirmed' }), key)] }), history });
  add('book-bad-combo', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, cross: true, consent: 'same_book' }), key)] }), history });
  add('relation-subtask', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay, childPay, relation: 'subtask_payment' }), key)] }), history });
  add('relation-a2a', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay, childPay, relation: 'a2a_handoff' }), key)] }), history });
  add('timing-later', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay, childPay, timing: 'bound_later' }), key)] }), history });
  add('uuid-edge', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: '123e4567-e89b-42d3-a456-426614174000', parentHash, childHash, parentTask, childTask, parentPay, childPay }), key)] }), history });

  add('upper-tx', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay: { ...parentPay, tx_ref: `0X${'aa'.repeat(32)}` }, childPay }), key)] }), history });
  add('bare-tx', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay: { ...parentPay, tx_ref: 'aa'.repeat(32) }, childPay }), key)] }), history });
  add('nonce-0x', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay: { ...parentPay, auth_nonce: `0x${'11'.repeat(16)}` }, childPay }), key)] }), history });
  add('nonce-0X', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay: { ...parentPay, auth_nonce: `0X${'11'.repeat(16)}` }, childPay }), key)] }), history });
  add('pay-mismatch-tx', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay: { ...parentPay, tx_ref: `0x${'ff'.repeat(32)}` }, childPay }), key)] }), history });
  add('pay-mismatch-asset', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay: { ...parentPay, asset: `0x${'11'.repeat(20)}` }, childPay }), key)] }), history });
  add('pay-mismatch-payer', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay: { ...parentPay, payer: `0x${'11'.repeat(20)}` }, childPay }), key)] }), history });
  add('pay-mismatch-chain', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay: { ...parentPay, chain_id: 'eip155:84532' }, childPay }), key)] }), history });
  add('sol-mismatch-payer', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay, childPay: { ...childPay, payer: SOL_PAYER.replace('8', '9') } }), key)] }), history });

  add('untrusted-history', { bundle: doc, history: { entries: [] } });
  add('revoked', { bundle: doc, history: { entries: [historyEntry(key, { status: 'revoked', revoked_at: '2024-01-01T00:00:00Z' })] } });
  add('retired-open', { bundle: doc, history: { entries: [historyEntry(key, { status: 'retired', not_after: null })] } });
  add('retired-empty-after', { bundle: doc, history: { entries: [historyEntry(key, { status: 'retired', not_after: '' })] } });
  add('retired-window', { bundle: doc, history: { entries: [historyEntry(key, { status: 'retired', not_after: '2025-01-01T00:00:00Z' })] } });
  add('retired-expired', { bundle: doc, history: { entries: [historyEntry(key, { status: 'retired', not_after: '2024-01-01T00:00:00Z' })] } });
  add('before-window', { bundle: doc, history: { entries: [historyEntry(key, { not_before: '2025-01-01T00:00:00Z' })] } });
  add('pin-miss', { bundle: doc, history, trustedKids: ['nope'] });
  add('pin-hit', { bundle: doc, history, trustedKids: [key.kid] });
  add('jwks-pin', { bundle: doc, history: { entries: [] }, jwks: { keys: [key.publicJwk] }, trustedKids: [key.kid] });
  add('jwks-no-pin', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [] }), jwks: { keys: [key.publicJwk] } });
  add('jwks-bad', { bundle: doc, history: { entries: [] }, jwks: { keys: [{ kty: 'oct' }] }, trustedKids: [key.kid] });
  add('history-bad-jwk', { bundle: doc, history: { entries: [{ ...historyEntry(key), jwk: { kty: 'oct' } }] } });

  const crossedBody = edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay, childPay });
  const crossedCanon = jcsCanonicalize(crossedBody);
  add('kid-cross', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [{ ...crossedBody, row_hash: sha256(crossedCanon), signature: { alg: 'ES256', kid: keyB.kid, jws: signHeader({ alg: 'ES256', typ: 'chit402-lineage-row+jwt', kid: key.kid }, crossedCanon, key) } }] }), history: { entries: [historyEntry(key), historyEntry(keyB)] } });
  add('header-alg-mismatch', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [{ ...edge, signature: { ...edge.signature, alg: 'ES256', jws: signHeader({ alg: 'ES384', typ: 'chit402-lineage-row+jwt', kid: key.kid }, jcsCanonicalize(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay, childPay })), key) } }] }), history });
  for (const typ of ['chit402-receipt+jwt', 'chit402-book-seq+jwt', 'chit402-identity-row+jwt']) {
    add(`typ-${typ}`, { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [{ ...crossedBody, row_hash: sha256(crossedCanon), signature: { alg: 'ES256', kid: key.kid, jws: signBytes(crossedCanon, typ, key) } }] }), history });
  }
  add('jku-header', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(crossedBody, key, { jku: 'https://example.test' })] }), history });
  add('bad-sig', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [{ ...edge, signature: { ...edge.signature, jws: `${edge.signature.jws.slice(0, -2)}aa` } }] }), history });
  add('row-hash-mismatch', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [{ ...edge, row_hash: '00'.repeat(32) }] }), history });
  add('noncanon-jws', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [{ ...edge, signature: { ...edge.signature, jws: `${edge.signature.jws}=` } }] }), history });

  add('dup-edge-id-same', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [edge, edge] }), history });
  const otherEdge = sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay, childPay, relation: 'subtask_payment' }), key);
  add('equiv-id', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [edge, otherEdge] }), history });
  const pairEdge = sealEdge(edgeBody({ edgeId: '22'.repeat(16), parentHash, childHash, parentTask, childTask, parentPay, childPay, relation: 'a2a_handoff' }), key);
  add('equiv-pair', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [edge, pairEdge] }), history });
  add('same-pair', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [edge, sealEdge(edgeBody({ edgeId: '33'.repeat(16), parentHash, childHash, parentTask, childTask, parentPay, childPay }), key)] }), history });

  const thirdTask = 'xfuel-00000000-0000-4000-8000-0000000000a3';
  const third = holder({ key, taskId: thirdTask, rowHash: '33'.repeat(32), ref: `base:0x${'cc'.repeat(32)}`, iat: IAT + 20 });
  const thirdHash = receiptLeafHash(thirdTask, '33'.repeat(32));
  const conflictParent = sealEdge(edgeBody({ edgeId: '44'.repeat(16), parentHash: thirdHash, childHash, parentTask: thirdTask, childTask }), key);
  add('conflict-parent', { bundle: bundle({ root: parentHash, receipts: [...doc.receipts, wrap(third, thirdHash)], edges: [edge, conflictParent] }), history });

  add('missing-child', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [edge] }), history });
  add('missing-root', { bundle: bundle({ root: parentHash, receipts: [wrap(child, childHash)], edges: [edge] }), history });
  add('disconnected-receipt', { bundle: bundle({ root: parentHash, receipts: [...doc.receipts, wrap(third, thirdHash)], edges: [edge] }), history });
  add('order-anomaly', { bundle: bundle({ root: parentHash, receipts: [wrap(holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: `base:0x${'aa'.repeat(32)}`, iat: IAT + 50 }), parentHash), wrap(child, childHash)], edges: [edge] }), history });
  add('task-mismatch', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask: 'xfuel-00000000-0000-4000-8000-0000000000ff', childTask, parentPay, childPay }), key)] }), history });
  add('leaf-mismatch', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, childHash), wrap(child, childHash)], edges: [] }), history });
  add('unsigned-holder', { bundle: bundle({ root: parentHash, receipts: [wrap({ task_id: parentTask, inclusion: { leaf: parentHash } }, parentHash)], edges: [] }), history });
  add('bad-holder-sig', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, issuer_signature: { ...parent.issuer_signature, jws: `${parent.issuer_signature.jws.slice(0, -2)}aa` } }, parentHash)], edges: [] }), history });
  add('untrusted-receipt', { bundle: bundle({ root: parentHash, receipts: [wrap(holder({ key: syntheticIssuerKey('other'), taskId: parentTask, rowHash: '11'.repeat(32), ref: `base:0x${'aa'.repeat(32)}` }), parentHash)], edges: [] }), history });

  const v10Claims = { task_id: parentTask, payload_version: 10, iat: IAT, payment: parent.payment, caller_binding: parent.caller_binding };
  const v10 = { ...parent, issuer_signature: { alg: 'ES256', kid: key.kid, jws: signBytes(JSON.stringify(v10Claims), 'chit402-receipt+jwt', key) } };
  add('v10-no-pin', { bundle: bundle({ root: parentHash, receipts: [wrap(v10, parentHash)], edges: [] }), history });

  add('parent-ref', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, parent_ref: childHash }, parentHash), wrap(child, childHash)], edges: [edge] }), history });
  add('parent-ref-obj', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, parent_ref: { receipt_hash: childHash } }, parentHash), wrap(child, childHash)], edges: [edge] }), history });
  add('parent-ref-0x', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, parent_ref: `0x${childHash}` }, parentHash), wrap(child, childHash)], edges: [edge] }), history });
  add('lineage-obj', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, lineage: { parent_receipt_hash: childHash } }, parentHash), wrap(child, childHash)], edges: [edge] }), history });
  add('lineage-arr', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, lineage: [{ parent_receipt_hash: childHash }] }, parentHash), wrap(child, childHash)], edges: [edge] }), history });
  add('lineage-arr-junk', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, lineage: [null, 'x', { parent_receipt_hash: 1 }] }, parentHash), wrap(child, childHash)], edges: [edge] }), history });
  add('signed-parent-match', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...child, parent_ref: parentHash }, childHash), wrap(parent, parentHash)], edges: [edge] }), history });

  add('shell', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(shell, shell.inclusion.leaf_hash)], edges: [] }), history: bundled });
  const bare = structuredClone(shell); delete bare.public_attestation;
  add('bare-shell', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(bare, shell.inclusion.leaf_hash)], edges: [] }), history: bundled });
  const badShell = structuredClone(shell); badShell.public_attestation.jws = `${badShell.public_attestation.jws.slice(0, -2)}aa`;
  add('bad-shell-sig', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(badShell, shell.inclusion.leaf_hash)], edges: [] }), history: bundled });
  add('shell-no-history', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(shell, shell.inclusion.leaf_hash)], edges: [] }), history: null });
  add('shell-pin-miss', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(shell, shell.inclusion.leaf_hash)], edges: [] }), history: bundled, trustedKids: ['nope'] });
  add('shell-pin-hit', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(shell, shell.inclusion.leaf_hash)], edges: [] }), history: bundled, trustedKids: [shell.public_attestation ? undefined : 'x'].filter(Boolean) });
  const shellAtt = shell.public_attestation?.jws;
  add('shell-gap-pay', {
    bundle: bundle({
      root: shell.inclusion.leaf_hash,
      receipts: [wrap(shell, shell.inclusion.leaf_hash), wrap(child, childHash)],
      edges: [sealEdge(edgeBody({
        edgeId: 'aa'.repeat(16), parentHash: shell.inclusion.leaf_hash, childHash, parentTask: shell.task_id, childTask,
        parentPay: { chain_id: 'eip155:8453', tx_ref: typeof shell.payment_tx === 'string' ? shell.payment_tx : `0x${'11'.repeat(32)}`, asset: USDC, payer: PAYER, auth_nonce: null },
        childPay,
      }), key)],
    }),
    history: { entries: [...bundled.entries, historyEntry(key)] },
  });
  void shellAtt;

  const stripped = structuredClone(shell);
  const embedded = stripped.inclusion.signed_head;
  delete stripped.inclusion.signed_head;
  add('signed-head-fallback', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(stripped, shell.inclusion.leaf_hash)], edges: [] }), history: bundled, signedHead: embedded });
  const mismatchIndex = structuredClone(stripped);
  mismatchIndex.inclusion.leaf_index = 0;
  add('index-mismatch', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(mismatchIndex, shell.inclusion.leaf_hash)], edges: [] }), history: bundled, signedHead: embedded });
  const badIndex = structuredClone(stripped);
  badIndex.inclusion.leaf_index = '0';
  add('index-bad', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(badIndex, shell.inclusion.leaf_hash)], edges: [] }), history: bundled, signedHead: embedded });

  add('head-signature', { bundle: bundle({ root: parentHash, receipts: [wrap(noBook, parentHash)], edges: [] }), history, signedHead: { signature: headJws } });
  add('head-jws', { bundle: bundle({ root: parentHash, receipts: [wrap(noBook, parentHash)], edges: [] }), history, signedHead: { jws: headJws } });
  add('head-issuer', { bundle: bundle({ root: parentHash, receipts: [wrap(noBook, parentHash)], edges: [] }), history, signedHead: { issuer_signature: { jws: headJws } } });
  add('head-text', { bundle: bundle({ root: parentHash, receipts: [wrap(noBook, parentHash)], edges: [] }), history, signedHeadText: JSON.stringify({ signature: headJws }) });
  add('head-bad-text', { bundle: doc, history, signedHeadText: '{' });
  add('head-num', { bundle: doc, history, signedHead: { signature: 1 } });
  add('head-array', { bundle: doc, history, signedHead: [] });
  add('head-surrogate', { bundle: doc, history, signedHead: { signature: headJws, note: '\uD800' } });
  add('head-noncanon', { bundle: doc, history, signedHead: { signature: `${headJws}=` } });
  add('head-issued', { bundle: bundle({ root: parentHash, receipts: [wrap(noBook, parentHash)], edges: [] }), history, signedHead: { signature: signBytes(JSON.stringify({ ...headPayload, published_at: undefined, issued_at: '2024-06-01T00:00:00.000Z' }), 'chit402-tree-head+jwt', key) } });
  add('head-iat', { bundle: bundle({ root: parentHash, receipts: [wrap(noBook, parentHash)], edges: [] }), history, signedHead: { signature: signBytes(JSON.stringify({ root: parentHash, tree_size: 1, iat: IAT }), 'chit402-tree-head+jwt', key) } });
  add('head-size', { bundle: bundle({ root: parentHash, receipts: [wrap(noBook, parentHash)], edges: [] }), history, signedHead: { signature: signBytes(JSON.stringify({ root: parentHash, size: 1, published_at: '2024-06-01T00:00:00.000Z' }), 'chit402-tree-head+jwt', key) } });
  add('head-no-time', { bundle: doc, history, signedHead: { signature: signBytes(JSON.stringify({ root: parentHash, tree_size: 1 }), 'chit402-tree-head+jwt', key) } });
  add('head-no-root', { bundle: doc, history, signedHead: { signature: signBytes(JSON.stringify({ tree_size: 1, published_at: '2024-06-01T00:00:00.000Z' }), 'chit402-tree-head+jwt', key) } });
  add('head-bad-typ', { bundle: doc, history, signedHead: { signature: signBytes(JSON.stringify(headPayload), 'chit402-receipt+jwt', key) } });
  add('head-jku', { bundle: doc, history, signedHead: { signature: signHeader({ alg: 'ES256', typ: 'chit402-tree-head+jwt', kid: key.kid, jku: 'https://example.test' }, JSON.stringify(headPayload), key) } });
  add('head-alg', { bundle: doc, history, signedHead: { signature: signHeader({ alg: 'ES384', typ: 'chit402-tree-head+jwt', kid: key.kid }, JSON.stringify(headPayload), key) } });
  add('head-retired', { bundle: bundle({ root: parentHash, receipts: [wrap(noBook, parentHash)], edges: [] }), history: { entries: [historyEntry(key, { status: 'retired', not_after: null })] }, signedHead: { signature: headJws } });
  add('head-untrusted', { bundle: doc, history: { entries: [] }, signedHead: { signature: headJws } });
  add('embedded-mismatch', {
    bundle: bundle({
      root: parentHash,
      receipts: [wrap({ ...noBook, inclusion: { ...noBook.inclusion, signed_head: { signature: signBytes(JSON.stringify({ ...headPayload, root: childHash }), 'chit402-tree-head+jwt', key) } } }, parentHash)],
      edges: [],
    }),
    history,
    signedHead: { signature: headJws },
  });
  add('embedded-bad', {
    bundle: bundle({
      root: parentHash,
      receipts: [wrap({ ...parent, inclusion: { ...parent.inclusion, signed_head: { signature: 'nope' } } }, parentHash)],
      edges: [],
    }),
    history,
    signedHead: { signature: headJws },
  });

  add('paired-ok', { bundle: doc, history, receipt: parent });
  add('paired-absent', { bundle: doc, history, receipt: holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000ff', rowHash: 'ff'.repeat(32), ref: `base:0x${'aa'.repeat(32)}` }) });
  add('paired-canon', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...withoutBook(parent), inclusion: {} }, parentHash)], edges: [] }), history, receipt: { ...withoutBook(parent), inclusion: {} } });
  const holderNoBook = { ...withoutBook(parent), parent_ref: childHash, inclusion: { leaf: parentHash, leaf_index: 0, proof: [] } };
  const strippedParent = { ...holderNoBook }; delete strippedParent.parent_ref;
  add('paired-signed-head', { bundle: bundle({ root: parentHash, receipts: [wrap(strippedParent, parentHash), wrap(child, childHash)], edges: [edge] }), history, signedHead: { signature: headJws }, receipt: holderNoBook });
  add('paired-hard', { bundle: doc, history, receipt: { ...parent, inclusion: { leaf: childHash } } });

  add('numeric-gross', (() => {
    const receipt = holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: `base:0x${'aa'.repeat(32)}` });
    receipt.payment = { ...receipt.payment, gross_amount: 2000 };
    receipt.issuer_signature.jws = signBytes(JSON.stringify({ task_id: parentTask, payload_version: 7, iat: IAT, payment: { rail: 'usdc', ref: `base:0x${'aa'.repeat(32)}`, asset: USDC, gross_amount: 2000 }, caller_binding: { payer_wallet: PAYER } }), 'chit402-receipt+jwt', key);
    return { bundle: bundle({ root: parentHash, receipts: [wrap(receipt, parentHash)], edges: [] }), history };
  })());
  add('ms-iat', { bundle: bundle({ root: parentHash, receipts: [wrap(holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: `base:0x${'aa'.repeat(32)}`, iat: IAT * 1000 }), parentHash), wrap(child, childHash)], edges: [edge] }), history });
  add('offline-false', { bundle: doc, history, offline: false });
  add('no-history-no-jwks', { bundle: doc });

  // depth and cycle
  const chainKey = syntheticIssuerKey('lineage-rows depth');
  const chainHistory = { entries: [historyEntry(chainKey)] };
  const nodes = [];
  for (let i = 0; i < 66; i += 1) {
    const taskId = `xfuel-00000000-0000-4000-8000-${(300 + i).toString(16).padStart(12, '0')}`;
    const receipt = holder({ key: chainKey, taskId, rowHash: (300 + i).toString(16).padStart(64, '0'), ref: `base:0x${'aa'.repeat(32)}` });
    nodes.push({ taskId, receipt, hash: receiptLeafHash(taskId, (300 + i).toString(16).padStart(64, '0')) });
  }
  const depthEdges = [];
  for (let i = 0; i < 65; i += 1) {
    depthEdges.push(sealEdge(edgeBody({ edgeId: (i + 1).toString(16).padStart(32, '0'), parentHash: nodes[i].hash, childHash: nodes[i + 1].hash, parentTask: nodes[i].taskId, childTask: nodes[i + 1].taskId }), chainKey));
  }
  add('depth-65', { bundle: bundle({ root: nodes[0].hash, receipts: nodes.map((n) => wrap(n.receipt, n.hash)), edges: depthEdges }), history: chainHistory });
  add('depth-64', { bundle: bundle({ root: nodes[0].hash, receipts: nodes.slice(0, 65).map((n) => wrap(n.receipt, n.hash)), edges: depthEdges.slice(0, 64) }), history: chainHistory });
  const rootOnly = holder({ key: chainKey, taskId: 'xfuel-00000000-0000-4000-8000-000000000001', rowHash: '01'.repeat(32), ref: `base:0x${'aa'.repeat(32)}` });
  const rootOnlyHash = receiptLeafHash(rootOnly.task_id, '01'.repeat(32));
  add('depth-disconnected', { bundle: bundle({ root: rootOnlyHash, receipts: [wrap(rootOnly, rootOnlyHash), ...nodes.map((n) => wrap(n.receipt, n.hash))], edges: depthEdges }), history: chainHistory });
  const cycA = nodes[0];
  const cycB = nodes[1];
  add('cycle', { bundle: bundle({ root: cycA.hash, receipts: [wrap(cycA.receipt, cycA.hash), wrap(cycB.receipt, cycB.hash)], edges: [
    sealEdge(edgeBody({ edgeId: 'aa'.repeat(16), parentHash: cycA.hash, childHash: cycB.hash, parentTask: cycA.taskId, childTask: cycB.taskId }), chainKey),
    sealEdge(edgeBody({ edgeId: 'bb'.repeat(16), parentHash: cycB.hash, childHash: cycA.hash, parentTask: cycB.taskId, childTask: cycA.taskId }), chainKey),
  ] }), history: chainHistory });

  // mixed time bases
  function shellClaims(taskId, leaf, issued) {
    return {
      attested_at: '2024-06-01T00:03:00.000Z', iss: 'chit402', issued_at: issued,
      log: { epoch: 1, leaf_hash: leaf, leaf_index: 0 },
      payment: { asset: USDC.toLowerCase(), gross_amount: '3000', payee: `0x${'22'.repeat(20)}`, rail: 'usdc', ref: `base:0x${'bb'.repeat(32)}`, settled_amount: '3000' },
      task_id: taskId,
    };
  }
  const childShell = {
    schema: 'chit402.receipt_shell.v1', task_id: childTask, issued_at: '2024-06-01T00:00:00.000Z',
    public_attestation: { jws: signBytes(publicReceiptPayload(shellClaims(childTask, childHash, '2024-06-01T00:00:00.000Z')), 'chit402-public-receipt+jwt', key) },
    inclusion: { leaf_hash: childHash },
  };
  const mixedParent = holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: `base:0x${'aa'.repeat(32)}`, iat: IAT + 3600 });
  add('mixed-time', { bundle: bundle({ root: parentHash, receipts: [wrap(mixedParent, parentHash), wrap(childShell, childHash)], edges: [sealEdge(edgeBody({ edgeId: 'bb'.repeat(16), parentHash, childHash, parentTask, childTask }), key)] }), history });
  add('shell-shell-order', { bundle: bundle({ root: parentHash, receipts: [
    wrap({ schema: 'chit402.receipt_shell.v1', task_id: parentTask, issued_at: '2024-06-01T00:01:00.000Z', public_attestation: { jws: signBytes(publicReceiptPayload(shellClaims(parentTask, parentHash, '2024-06-01T00:01:00.000Z')), 'chit402-public-receipt+jwt', key) }, inclusion: { leaf_hash: parentHash } }, parentHash),
    wrap(childShell, childHash),
  ], edges: [sealEdge(edgeBody({ edgeId: 'cc'.repeat(16), parentHash, childHash, parentTask, childTask }), key)] }), history });

  // nest depth
  let deep = { v: 1 };
  for (let i = 0; i < 70; i += 1) deep = { n: deep };
  add('deep-bundle', { bundle: { ...doc, receipts: [{ receipt_hash: parentHash, receipt: deep }] }, history });
  add('deep-head', { bundle: doc, history, signedHead: deep });

  // list limits
  add('too-many-receipts', { bundle: bundle({ root: parentHash, receipts: Array.from({ length: 257 }, () => wrap(parent, parentHash)), edges: [] }), history });
  add('too-many-edges', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: Array.from({ length: 257 }, () => edge) }), history });
  add('too-many-opaque', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [], opaque: Array.from({ length: 257 }, (_, i) => ({ receipt_hash: i.toString(16).padStart(64, '0'), book_ref: null, node_status: 'cross_book_opaque' })) }), history });
  add('edge-too-big', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask: 't'.repeat(40000) }), key)] }), history });
  add('text-too-big', { bundleText: 'x'.repeat(2 * 1024 * 1024 + 1), history });

  // opaque referenced
  add('opaque-parent', { bundle: bundle({ root: parentHash, receipts: [wrap(child, childHash)], edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask: null, childTask, parentBook: null, cross: true, consent: 'unconfirmed' }), key)], opaque: [{ receipt_hash: parentHash, book_ref: null, node_status: 'cross_book_opaque' }] }), history });
  add('opaque-book-mismatch', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [edge], opaque: [{ receipt_hash: parentHash, book_ref: BOOK2, node_status: 'cross_book_opaque' }] }), history });

  // payment unread receipt
  add('pay-no-derived', { bundle: bundle({ root: parentHash, receipts: [wrap({ task_id: parentTask, inclusion: { leaf: parentHash } }, parentHash), wrap(child, childHash)], edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay, childPay }), key)] }), history });

  // solana prefixes and chain prefixes
  add('base-sepolia', (() => {
    const receipt = holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: `base-sepolia:0x${'aa'.repeat(32)}` });
    return { bundle: bundle({ root: parentHash, receipts: [wrap(receipt, parentHash)], edges: [] }), history };
  })());
  add('eip155-ref', (() => {
    const receipt = holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: `eip155:8453:0x${'aa'.repeat(32)}` });
    return { bundle: bundle({ root: parentHash, receipts: [wrap(receipt, parentHash)], edges: [] }), history };
  })());
  for (const [name, ref] of [
    ['prefix-84532', `eip155:84532:0x${'aa'.repeat(32)}`],
    ['prefix-5042002', `eip155:5042002:0x${'aa'.repeat(32)}`],
    ['prefix-5042', `eip155:5042:0x${'aa'.repeat(32)}`],
    ['prefix-arc-testnet', `arc-testnet:0x${'aa'.repeat(32)}`],
    ['prefix-arc', `arc:0x${'aa'.repeat(32)}`],
    ['prefix-base', `base:0X${'aa'.repeat(32)}`],
  ]) {
    const receipt = holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref });
    add(name, { bundle: bundle({ root: parentHash, receipts: [wrap(receipt, parentHash)], edges: [] }), history });
  }
  add('head-bad-sig', { bundle: doc, history, signedHead: { signature: `${headJws.slice(0, -4)}abcd` } });
  add('edge-bad-sig-canon', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [{ ...edge, signature: { ...edge.signature, jws: `${edge.signature.jws.slice(0, -4)}abcd` } }] }), history });
  for (const header of ['jku', 'x5u', 'jwk', 'crit', 'b64']) {
    add(`edge-header-${header}`, { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay, childPay }), key, { [header]: header === 'crit' ? ['b64'] : header === 'jwk' ? key.publicJwk : 'x' })] }), history });
    add(`head-header-${header}`, { bundle: doc, history, signedHead: { signature: signHeader({ alg: 'ES256', typ: 'chit402-tree-head+jwt', kid: key.kid, [header]: header === 'crit' ? ['b64'] : 'x' }, JSON.stringify(headPayload), key) } });
  }
  add('same-length-wrong-key', { bundle: { ...doc, schema: doc.schema, bundle_version: 1, root_receipt_hash: parentHash, exported_at: doc.exported_at, receipts: doc.receipts, edges: doc.edges, opaque_nodes: doc.opaque_nodes, extra: true }, history });
  const swapped = { ...doc };
  delete swapped.schema;
  swapped.schema_x = doc.schema;
  add('same-length-swapped-key', { bundle: swapped, history });
  add('exact-256-receipts', { bundle: bundle({ root: parentHash, receipts: Array.from({ length: 256 }, () => wrap(parent, parentHash)), edges: [] }), history });
  add('exact-256-edges', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: Array.from({ length: 256 }, () => edge) }), history });
  add('exact-256-opaque', { bundle: bundle({ root: parentHash, receipts: [wrap(parent, parentHash)], edges: [], opaque: Array.from({ length: 256 }, (_, i) => ({ receipt_hash: (i + 1).toString(16).padStart(64, '0'), book_ref: null, node_status: 'cross_book_opaque' })) }), history });
  add('gross-zero', (() => {
    const receipt = holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: `base:0x${'aa'.repeat(32)}`, gross: '0' });
    receipt.issuer_signature.jws = signBytes(JSON.stringify({ task_id: parentTask, payload_version: 7, iat: IAT, payment: { rail: 'usdc', ref: `base:0x${'aa'.repeat(32)}`, asset: USDC, gross_amount: 0 }, caller_binding: { payer_wallet: PAYER } }), 'chit402-receipt+jwt', key);
    receipt.payment = { ...receipt.payment, gross_amount: 0 };
    return { bundle: bundle({ root: parentHash, receipts: [wrap(receipt, parentHash)], edges: [] }), history };
  })());
  add('sol-exact-min', (() => {
    const tx = '1'.repeat(64);
    const asset = '1'.repeat(32);
    const payer = '1'.repeat(32);
    const receipt = holder({ key, taskId: childTask, rowHash: '22'.repeat(32), ref: `solana:${tx}`, asset, payer });
    return { bundle: bundle({ root: childHash, receipts: [wrap(receipt, childHash)], edges: [] }), history };
  })());
  add('sol-exact-max', (() => {
    const tx = '1'.repeat(88);
    const asset = '1'.repeat(44);
    const payer = '1'.repeat(44);
    const receipt = holder({ key, taskId: childTask, rowHash: '22'.repeat(32), ref: `solana:${tx}`, asset, payer });
    return { bundle: bundle({ root: childHash, receipts: [wrap(receipt, childHash)], edges: [] }), history };
  })());
  add('sol-under-min', (() => {
    const receipt = holder({ key, taskId: childTask, rowHash: '22'.repeat(32), ref: `solana:${'1'.repeat(63)}`, asset: '1'.repeat(31), payer: '1'.repeat(31) });
    return { bundle: bundle({ root: childHash, receipts: [wrap(receipt, childHash)], edges: [] }), history };
  })());
  add('head-empty-published', { bundle: doc, history, signedHead: { signature: signBytes(JSON.stringify({ root: parentHash, tree_size: 1, published_at: '' }), 'chit402-tree-head+jwt', key) } });
  add('head-empty-issued', { bundle: doc, history, signedHead: { signature: signBytes(JSON.stringify({ root: parentHash, tree_size: 1, issued_at: '' }), 'chit402-tree-head+jwt', key) } });
  add('head-diff-epoch', {
    bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, inclusion: { ...parent.inclusion, signed_head: { signature: signBytes(JSON.stringify({ ...headPayload, epoch: 2 }), 'chit402-tree-head+jwt', key) } } }, parentHash)], edges: [] }),
    history,
    signedHead: { signature: signBytes(JSON.stringify({ ...headPayload, epoch: 1 }), 'chit402-tree-head+jwt', key) },
  });
  add('head-diff-prev-root', {
    bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, inclusion: { ...parent.inclusion, signed_head: { signature: signBytes(JSON.stringify({ ...headPayload, prev_root: childHash }), 'chit402-tree-head+jwt', key) } } }, parentHash)], edges: [] }),
    history,
    signedHead: { signature: signBytes(JSON.stringify({ ...headPayload, prev_root: parentHash }), 'chit402-tree-head+jwt', key) },
  });
  add('head-diff-prev-epoch-root', {
    bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, inclusion: { ...parent.inclusion, signed_head: { signature: signBytes(JSON.stringify({ ...headPayload, prev_epoch_root: childHash }), 'chit402-tree-head+jwt', key) } } }, parentHash)], edges: [] }),
    history,
    signedHead: { signature: signBytes(JSON.stringify({ ...headPayload, prev_epoch_root: parentHash }), 'chit402-tree-head+jwt', key) },
  });
  add('head-diff-prev-epoch-size', {
    bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, inclusion: { ...parent.inclusion, signed_head: { signature: signBytes(JSON.stringify({ ...headPayload, prev_epoch_size: 2 }), 'chit402-tree-head+jwt', key) } } }, parentHash)], edges: [] }),
    history,
    signedHead: { signature: signBytes(JSON.stringify({ ...headPayload, prev_epoch_size: 1 }), 'chit402-tree-head+jwt', key) },
  });
  add('head-diff-size', {
    bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, inclusion: { ...parent.inclusion, signed_head: { signature: signBytes(JSON.stringify({ ...headPayload, tree_size: 2 }), 'chit402-tree-head+jwt', key) } } }, parentHash)], edges: [] }),
    history,
    signedHead: { signature: headJws },
  });
  const bareWithLeaf = structuredClone(shell);
  delete bareWithLeaf.public_attestation;
  add('bare-shell-leaf', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap(bareWithLeaf, shell.inclusion.leaf_hash)], edges: [] }), history: bundled });
  add('shell-attest-not-object', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap({ ...shell, public_attestation: 'nope' }, shell.inclusion.leaf_hash)], edges: [] }), history: bundled });
  add('shell-attest-no-jws', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap({ ...shell, public_attestation: {} }, shell.inclusion.leaf_hash)], edges: [] }), history: bundled });
  add('kid-empty-history', { bundle: doc, history: { entries: [{ ...historyEntry(key), kid: '' }] } });
  add('pay-gap-missing-payer', (() => {
    const receipt = holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: `base:0x${'aa'.repeat(32)}` });
    const claims = { task_id: parentTask, payload_version: 7, iat: IAT, payment: { rail: 'usdc', ref: `base:0x${'aa'.repeat(32)}`, asset: USDC, gross_amount: '2000' } };
    receipt.issuer_signature.jws = signBytes(JSON.stringify(claims), 'chit402-receipt+jwt', key);
    delete receipt.caller_binding;
    return {
      bundle: bundle({
        root: parentHash,
        receipts: [wrap(receipt, parentHash), wrap(child, childHash)],
        edges: [edge],
      }),
      history,
    };
  })());
  add('exact-text-limit', { bundleText: `${JSON.stringify(doc)}${' '.repeat(Math.max(0, 2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(doc))))}`, history });
  add('nest-64', (() => {
    let deep = 'leaf';
    for (let i = 0; i < 59; i += 1) deep = { n: deep };
    const receipts = structuredClone(doc.receipts);
    receipts[0].receipt.nest = deep;
    return { bundle: { ...doc, receipts }, history };
  })());
  add('nest-65', (() => {
    let deep = 'leaf';
    for (let i = 0; i < 60; i += 1) deep = { n: deep };
    const receipts = structuredClone(doc.receipts);
    receipts[0].receipt.nest = deep;
    return { bundle: { ...doc, receipts }, history };
  })());
  const edgePad = (target) => {
    const grown = sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentPay, childPay }), key);
    const baseLen = Buffer.byteLength(jcsCanonicalize(grown));
    grown.signature = { ...grown.signature, jws: `${grown.signature.jws}${'A'.repeat(Math.max(0, target - baseLen))}` };
    return grown;
  };
  add('edge-exact-limit', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [edgePad(32 * 1024)] }), history });
  add('edge-over-limit', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [edgePad(32 * 1024 + 1)] }), history });
  add('head-nest-64', (() => {
    let deep = 'leaf';
    for (let i = 0; i < 62; i += 1) deep = { n: deep };
    return { bundle: bundle({ root: parentHash, receipts: [wrap(noBook, parentHash)], edges: [] }), history, signedHead: { signature: headJws, nest: deep } };
  })());
  add('head-nest-65', (() => {
    let deep = 'leaf';
    for (let i = 0; i < 63; i += 1) deep = { n: deep };
    return { bundle: doc, history, signedHead: { signature: headJws, nest: deep } };
  })());
  add('text-over-limit', { bundleText: `${JSON.stringify(doc)}${' '.repeat(2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(doc)) + 1)}`, history });
  add('parent-task-null-book', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask: null, childTask, parentBook: BOOK }), key)] }), history });
  add('unconfirmed-with-pay', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask: null, childTask, parentBook: null, parentPay, cross: true, consent: 'unconfirmed' }), key)] }), history });
  add('unconfirmed-with-book', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask: null, childTask, parentBook: BOOK, cross: true, consent: 'unconfirmed' }), key)] }), history });
  add('dual-missing-book', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask, childTask, parentBook: null, cross: true, consent: 'dual_possession' }), key)] }), history });
  add('dual-missing-task', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [sealEdge(edgeBody({ edgeId: edge.edge_id, parentHash, childHash, parentTask: null, childTask, parentBook: BOOK2, cross: true, consent: 'dual_possession' }), key)] }), history });
  add('payment-null-key-object', { bundle: bundle({ root: parentHash, receipts: doc.receipts, edges: [{ ...edge, parent: { ...edge.parent, payment_key: null } }] }), history });
  add('issuer-kid-mismatch-outer', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, issuer_signature: { ...parent.issuer_signature, kid: keyB.kid } }, parentHash)], edges: [] }), history });
  add('no-issuer-object', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...parent, issuer_signature: null }, parentHash)], edges: [] }), history });
  add('inclusion-missing', { bundle: bundle({ root: parentHash, receipts: [wrap((() => { const c = { ...parent }; delete c.inclusion; return c; })(), parentHash)], edges: [] }), history });
  add('proof-not-array', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...noBook, inclusion: { leaf: parentHash, leaf_index: 0, proof: 'nope' } }, parentHash)], edges: [] }), history, signedHead: { signature: headJws } });
  add('leaf-index-null', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...noBook, inclusion: { leaf: parentHash, leaf_index: null, proof: [] } }, parentHash)], edges: [] }), history, signedHead: { signature: headJws } });
  add('attest-index-only', { bundle: bundle({ root: shell.inclusion.leaf_hash, receipts: [wrap((() => { const c = structuredClone(shell); delete c.inclusion.signed_head; delete c.inclusion.leaf_index; return c; })(), shell.inclusion.leaf_hash)], edges: [] }), history: bundled, signedHead: shell.inclusion.signed_head });
  add('solana-devnet', (() => {
    const receipt = holder({ key, taskId: childTask, rowHash: '22'.repeat(32), ref: `solana-devnet:${SOL_TX}`, asset: SOL_ASSET, payer: SOL_PAYER });
    return { bundle: bundle({ root: childHash, receipts: [wrap(receipt, childHash)], edges: [] }), history };
  })());
  add('unknown-ref', (() => {
    const receipt = holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: 'unknown:abc' });
    return { bundle: bundle({ root: parentHash, receipts: [wrap(receipt, parentHash)], edges: [] }), history };
  })());
  add('short-sol-tx', (() => {
    const receipt = holder({ key, taskId: childTask, rowHash: '22'.repeat(32), ref: 'solana:short', asset: SOL_ASSET, payer: SOL_PAYER });
    return { bundle: bundle({ root: childHash, receipts: [wrap(receipt, childHash)], edges: [] }), history };
  })());

  // gross shapes
  add('gross-bad', (() => {
    const receipt = holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: `base:0x${'aa'.repeat(32)}`, gross: 'nope' });
    return { bundle: bundle({ root: parentHash, receipts: [wrap(receipt, parentHash)], edges: [] }), history };
  })());
  add('gross-neg', (() => {
    const receipt = holder({ key, taskId: parentTask, rowHash: '11'.repeat(32), ref: `base:0x${'aa'.repeat(32)}` });
    receipt.issuer_signature.jws = signBytes(JSON.stringify({ task_id: parentTask, payload_version: 7, iat: IAT, payment: { rail: 'usdc', ref: `base:0x${'aa'.repeat(32)}`, asset: USDC, gross_amount: -1 }, caller_binding: { payer_wallet: PAYER } }), 'chit402-receipt+jwt', key);
    return { bundle: bundle({ root: parentHash, receipts: [wrap(receipt, parentHash)], edges: [] }), history };
  })());

  // inclusion proof failure against head
  add('head-bad-proof', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...noBook, inclusion: { leaf: parentHash, leaf_index: 0, proof: [{ sibling: childHash, position: 'left' }] } }, parentHash)], edges: [] }), history, signedHead: { signature: headJws } });
  add('head-no-index', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...withoutBook(parent), inclusion: { leaf: parentHash, proof: [] } }, parentHash)], edges: [] }), history, signedHead: { signature: headJws } });
  add('head-leaf-hash', { bundle: bundle({ root: parentHash, receipts: [wrap({ ...withoutBook(parent), inclusion: { leaf_hash: parentHash, leaf_index: 0, proof: [] } }, parentHash)], edges: [] }), history, signedHead: { signature: headJws } });

  return out;
}

export function buildLineageMutationInputs() {
  return cases();
}
