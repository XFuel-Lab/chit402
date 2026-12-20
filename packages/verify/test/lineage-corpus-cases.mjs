import { readFileSync } from 'node:fs';
import { createHash, sign } from 'node:crypto';
import { receiptLeafHash } from '../dist/eip712.js';
import { jcsCanonicalize } from '../dist/jcs.js';
import { loadBundledIssuerHistory } from '../dist/issuer-history.js';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

const key = syntheticIssuerKey('lineage-rows primary');
const history = { entries: [{ kid: key.kid, jwk: key.publicJwk, alg: 'ES256', not_before: '2020-01-01T00:00:00Z', not_after: null, status: 'active', revoked_at: null }] };
function signHeader(header, bytes, k = key) {
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: k.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}
function holder(taskId, rowHash, iat = 1717200000) {
  const claims = { task_id: taskId, payload_version: 7, iat, payment: { rail: 'usdc', ref: `base:0x${'aa'.repeat(32)}`, asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', gross_amount: '2000' }, caller_binding: { payer_wallet: '0x253695Ff2DAa549980D9181B962d042B73A5e499' } };
  const book = { schema: 'chit402.book_seq.v1', task_id: taskId, row_hash: rowHash };
  return {
    task_id: taskId,
    row_hash: rowHash,
    payment: claims.payment,
    caller_binding: claims.caller_binding,
    issuer_signature: { alg: 'ES256', kid: key.kid, jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(claims)) },
    book_chain: { row_hash: rowHash, issuer_signature: { alg: 'ES256', kid: key.kid, jws: signHeader({ alg: 'ES256', typ: 'chit402-book-seq+jwt', kid: key.kid }, JSON.stringify(book)) } },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
  };
}
const parentTask = 'xfuel-00000000-0000-4000-8000-0000000000a1';
const childTask = 'xfuel-00000000-0000-4000-8000-0000000000a2';
const parent = holder(parentTask, '11'.repeat(32));
const child = holder(childTask, '22'.repeat(32), 1717200010);
const parentHash = receiptLeafHash(parentTask, '11'.repeat(32));
const childHash = receiptLeafHash(childTask, '22'.repeat(32));
function edgeBody(extra = {}) {
  return {
    schema: 'x402.lineage_row.v1', row_version: 1, edge_id: '0123456789abcdef0123456789abcdef', canon: 'chit402-jcs-v1',
    issued_at: '2024-06-01T00:00:00Z', relation: 'delegated_spend', timing: 'settlement_adjacent',
    parent: { receipt_hash: parentHash, task_id: parentTask, book_ref: 'ab'.repeat(16), payment_key: null },
    child: { receipt_hash: childHash, task_id: childTask, book_ref: 'ab'.repeat(16), payment_key: null },
    cross_book: false, parent_consent: 'same_book', anchor_ref: null, ...extra,
  };
}
function seal(body) {
  const canonical = jcsCanonicalize(body);
  return { ...body, row_hash: createHash('sha256').update(canonical).digest('hex'), signature: { alg: 'ES256', kid: key.kid, jws: signHeader({ alg: 'ES256', typ: 'chit402-lineage-row+jwt', kid: key.kid }, canonical) } };
}
const edge = seal(edgeBody());
const doc = { schema: 'x402.lineage_bundle.v1', bundle_version: 1, root_receipt_hash: parentHash, exported_at: '2024-06-02T00:00:00Z', receipts: [{ receipt_hash: parentHash, receipt: parent }, { receipt_hash: childHash, receipt: child }], edges: [edge], opaque_nodes: [] };
const tape = JSON.parse(readFileSync(new URL('./corpus/tapes/public.json', import.meta.url), 'utf8'));
const shell = JSON.parse(tape.entries['GET https://api.chit402.com/receipt/xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15?format=json'].body);
const bundled = loadBundledIssuerHistory().document;
const headPayload = { schema: 'chit402.tree_head.v1', payload_version: 1, root: parentHash, tree_size: 1, published_at: '2024-06-01T00:00:00.000Z' };
const headJws = signHeader({ alg: 'ES256', typ: 'chit402-tree-head+jwt', kid: key.kid }, JSON.stringify(headPayload));
const noBook = { ...parent };
delete noBook.book_chain;
delete noBook.row_hash;
noBook.inclusion = { leaf: parentHash, leaf_index: 0, proof: [] };
const bare = structuredClone(shell);
delete bare.public_attestation;

const inputs = {
  ok: { bundle: doc, history },
  badSchema: { bundle: { ...doc, schema: 'nope' }, history },
  badVersion: { bundle: { ...doc, bundle_version: 2 }, history },
  badRoot: { bundle: { ...doc, root_receipt_hash: 'zz' }, history },
  badTime: { bundle: { ...doc, exported_at: 'nope' }, history },
  missingRoot: { bundle: { ...doc, receipts: [{ receipt_hash: childHash, receipt: child }] }, history },
  text: { bundleText: JSON.stringify(doc), history },
  badJson: { bundleText: '{"nope":true}', history },
  shell: { bundle: { ...doc, root_receipt_hash: shell.inclusion.leaf_hash, receipts: [{ receipt_hash: shell.inclusion.leaf_hash, receipt: shell }], edges: [] }, history: bundled },
  bareShell: { bundle: { ...doc, root_receipt_hash: shell.inclusion.leaf_hash, receipts: [{ receipt_hash: shell.inclusion.leaf_hash, receipt: bare }], edges: [] }, history: bundled },
  untrusted: { bundle: doc, history: { entries: [] } },
  retiredOpen: { bundle: doc, history: { entries: [{ ...history.entries[0], status: 'retired', not_after: null }] } },
  retiredWindow: { bundle: doc, history: { entries: [{ ...history.entries[0], status: 'retired', not_after: '2025-01-01T00:00:00Z' }] } },
  signedHead: { bundle: { ...doc, receipts: [{ receipt_hash: parentHash, receipt: noBook }, { receipt_hash: childHash, receipt: child }] }, history, signedHead: { signature: headJws } },
  headJws: { bundle: { ...doc, receipts: [{ receipt_hash: parentHash, receipt: noBook }], edges: [] }, history, signedHead: { jws: headJws } },
  headIssuer: { bundle: { ...doc, receipts: [{ receipt_hash: parentHash, receipt: noBook }], edges: [] }, history, signedHead: { issuer_signature: { jws: headJws } } },
  paired: { bundle: doc, history, receipt: parent },
  pinMiss: { bundle: doc, history, trustedKids: ['nope'] },
  parentRef: { bundle: { ...doc, receipts: [{ receipt_hash: parentHash, receipt: { ...parent, parent_ref: childHash } }, { receipt_hash: childHash, receipt: child }] }, history },
  parentRefObj: { bundle: { ...doc, receipts: [{ receipt_hash: parentHash, receipt: { ...parent, parent_ref: { receipt_hash: childHash } } }, { receipt_hash: childHash, receipt: child }] }, history },
  payMismatch: { bundle: { ...doc, edges: [seal(edgeBody({ parent: { receipt_hash: parentHash, task_id: parentTask, book_ref: 'ab'.repeat(16), payment_key: { chain_id: 'eip155:8453', tx_ref: `0x${'ff'.repeat(32)}`, asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', payer: '0x253695ff2daa549980d9181b962d042b73a5e499', auth_nonce: null } } }))] }, history },
  upperTx: { bundle: { ...doc, edges: [seal(edgeBody({ parent: { receipt_hash: parentHash, task_id: parentTask, book_ref: 'ab'.repeat(16), payment_key: { chain_id: 'eip155:8453', tx_ref: `0X${'aa'.repeat(32)}`, asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payer: '0x253695Ff2DAa549980D9181B962d042B73A5e499', auth_nonce: null } } }))] }, history },
  bareTx: { bundle: { ...doc, edges: [seal(edgeBody({ parent: { receipt_hash: parentHash, task_id: parentTask, book_ref: 'ab'.repeat(16), payment_key: { chain_id: 'eip155:8453', tx_ref: 'aa'.repeat(32), asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payer: '0x253695Ff2DAa549980D9181B962d042B73A5e499', auth_nonce: null } } }))] }, history },
  emptyPay: { bundle: { ...doc, edges: [{ ...edge, parent: { ...edge.parent, payment_key: { chain_id: '', tx_ref: 'x', asset: 'x', payer: 'x', auth_nonce: null } } }] }, history },
  badEdgeId: { bundle: { ...doc, edges: [{ ...edge, edge_id: 'nope' }] }, history },
  badRelation: { bundle: { ...doc, edges: [{ ...edge, relation: 'nope' }] }, history },
  badTiming: { bundle: { ...doc, edges: [{ ...edge, timing: 'nope' }] }, history },
  anchor: { bundle: { ...doc, edges: [{ ...edge, anchor_ref: 'x' }] }, history },
  selfEdge: { bundle: { ...doc, receipts: [{ receipt_hash: parentHash, receipt: parent }], edges: [seal(edgeBody({ child: { receipt_hash: parentHash, task_id: parentTask, book_ref: 'ab'.repeat(16), payment_key: null } }))] }, history },
  dupReceipt: { bundle: { ...doc, receipts: [...doc.receipts, { receipt_hash: parentHash, receipt: { ...parent, note: 'x' } }] }, history },
  sameReceipt: { bundle: { ...doc, receipts: [...doc.receipts, { receipt_hash: parentHash, receipt: parent }] }, history },
  jwks: { bundle: doc, history: { entries: [] }, jwks: { keys: [key.publicJwk] }, trustedKids: [key.kid] },
  noHistoryJwk: { bundle: { ...doc, edges: [], receipts: [{ receipt_hash: parentHash, receipt: parent }] }, jwks: { keys: [key.publicJwk] } },
  headText: { bundle: { ...doc, receipts: [{ receipt_hash: parentHash, receipt: noBook }], edges: [] }, history, signedHeadText: JSON.stringify({ signature: headJws }) },
  badHead: { bundle: doc, history, signedHead: { signature: 1 } },
  issuedHead: { bundle: { ...doc, receipts: [{ receipt_hash: parentHash, receipt: noBook }], edges: [] }, history, signedHead: { signature: signHeader({ alg: 'ES256', typ: 'chit402-tree-head+jwt', kid: key.kid }, JSON.stringify({ ...headPayload, published_at: undefined, issued_at: '2024-06-01T00:00:00.000Z' })) } },
};

export function buildLineageCorpusInputs() {
  return inputs;
}
