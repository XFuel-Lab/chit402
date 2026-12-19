/**
 * Offline Base EVM identity readers, row builder, and post-settlement runner.
 * Dummy keys and local mock RPC only. No public network calls.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto, { sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Interface } from 'ethers';
import { syntheticIssuerKey } from '../../../packages/verify/test/fixtures/slot-typing/synthetic-key.mjs';
import { evaluateIdentity } from '../../../packages/verify/dist/identity-rows.js';
import { receiptLeafHash } from '../../../packages/verify/dist/eip712.js';
import { verifyReceipt } from '../../../packages/verify/dist/index.js';
import { loadBundledIssuerHistory } from '../../../packages/verify/dist/issuer-history.js';
import './synthetic-issuer-key-env.mjs';

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.NODE_ENV = 'test';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret-identity-readers';
process.env.X402_ENABLED = 'false';
process.env.RECEIPT_LOG_BOOT = '0';

const sidecarDir = mkdtempSync(path.join(tmpdir(), 'identity-readers-'));
process.env.CHIT_IDENTITY_ROWS_DIR = sidecarDir;

const {
  BASE_CHAIN_ID,
  FAIL_REASONS,
  UNVERIFIED_REASONS,
  buildAndSealIdentityRow,
  buildIdentityRowBody,
  paymentKeyFromReceipt,
  receiptJoinHash,
  signedReceiptClaims,
  utcSecond,
  sealIdentityRow,
} = await import('../src/identity-row-builder.js');
const { readErc8004Identity, observeErc8004 } = await import('../src/erc8004-reader.js');
const { readMandateIdentity, observeMandate, decodeMandate } = await import('../src/mandate-reader.js');
const {
  identityRpcTimeoutMs,
  identityRpcCall,
  identityRpcCallAll,
  parseRpcUrls,
  parseBlock,
  decodeAddressWord,
  decodeBoolWord,
  MAX_IDENTITY_RPC_BODY_BYTES,
} = await import('../src/identity-rpc.js');
const {
  identityRunnerArmed,
  identityRunnerStats,
  identitySourcesConfigured,
  runIdentityReads,
  scheduleIdentityReads,
  signedErc8004AgentId,
  signedMandateId,
  rpcUrlsOf,
  concurrencyOf,
  queueCapOf,
  _drainIdentityRunnerForTest,
  _resetIdentityRunnerForTest,
} = await import('../src/identity-runner.js');
const { identityRowsEnabled, readIdentitySidecar, _resetIdentitySidecarQueuesForTest } = await import('../src/identity-sidecar.js');
const { jcsCanonicalize } = await import('../src/offer-receipt.js');

const KEY = syntheticIssuerKey('identity-readers-pr3');
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const OTHER = '0x9999999999999999999999999999999999999999';
const REGISTRY = '0x1111111111111111111111111111111111111111';
const MANDATE = '0x2222222222222222222222222222222222222222';
const TASK = 'xfuel-00000000-0000-4000-8000-0000000000b3';
const BOOK_ROW = 'cd'.repeat(32);
const TX = `0x${'ab'.repeat(32)}`;
const BLOCK = 20;
const BLOCK_HASH = `0x${'11'.repeat(32)}`;
const OTHER_HASH = `0x${'22'.repeat(32)}`;
const POLICY = 'ee'.repeat(32);
const AGENT_8004 = '7';
const MANDATE_ID = `0x${'33'.repeat(32)}`;
const ISSUED = '2026-06-01T00:00:00Z';

const registryIface = new Interface([
  'function getAgentWallet(uint256 agentId) view returns (address)',
  'function ownerOf(uint256 tokenId) view returns (address)',
]);
const mandateIface = new Interface([
  'function getMandate(bytes32 mandateId) view returns (address payer, address agent, uint64 expiresAt, uint256 spendCap, uint256 spent, bool active, bool revoked)',
]);

function addrWord(addr) {
  return `0x${addr.replace(/^0x/, '').toLowerCase().padStart(64, '0')}`;
}

function signBytes(bytes, typ, key = KEY) {
  const header = { alg: 'ES256', typ, kid: key.kid };
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

async function testSign(canonical) {
  return { kid: KEY.kid, jws: signBytes(canonical, 'chit402-identity-row+jwt') };
}

function history() {
  return {
    entries: [{
      kid: KEY.kid,
      jwk: KEY.publicJwk,
      alg: 'ES256',
      not_before: '2020-01-01T00:00:00Z',
      not_after: null,
      status: 'active',
      revoked_at: null,
    }],
  };
}

function holderReceipt(claimPatch = {}) {
  const claims = {
    task_id: TASK,
    payload_version: 7,
    iat: Math.floor(Date.parse(ISSUED) / 1000),
    payment: { rail: 'usdc', ref: `base:${TX}`, asset: USDC, gross_amount: '2000' },
    caller_binding: { payer_wallet: PAYER },
    agent_id: AGENT_8004,
    erc8004_agent_id: AGENT_8004,
    mandate_id: MANDATE_ID,
    ...claimPatch,
  };
  const book = { schema: 'chit402.book_seq.v1', task_id: TASK, row_hash: BOOK_ROW };
  return {
    task_id: TASK,
    row_hash: BOOK_ROW,
    payment: claims.payment,
    caller_binding: claims.caller_binding,
    issuer_signature: {
      alg: 'ES256',
      kid: KEY.kid,
      jws: signBytes(JSON.stringify(claims), 'chit402-receipt+jwt'),
    },
    book_chain: {
      row_hash: BOOK_ROW,
      issuer_signature: {
        alg: 'ES256',
        kid: KEY.kid,
        jws: signBytes(JSON.stringify(book), 'chit402-book-seq+jwt'),
      },
    },
    inclusion: { leaf: receiptLeafHash(TASK, BOOK_ROW) },
  };
}

function blockResult(number = BLOCK, hash = BLOCK_HASH, timestamp = 1_800_000_000) {
  return {
    number: `0x${number.toString(16)}`,
    hash,
    timestamp: `0x${timestamp.toString(16)}`,
  };
}

function encodeMandate({
  payer = PAYER,
  agent = OTHER,
  expiresAt = 0,
  spendCap = 0,
  spent = 0,
  active = true,
  revoked = false,
} = {}) {
  return mandateIface.encodeFunctionResult('getMandate', [
    payer, agent, expiresAt, spendCap, spent, active, revoked,
  ]);
}

function txReceipt(state = {}) {
  if (state.missingReceipt) return null;
  return {
    blockNumber: `0x${(state.blockNumber ?? BLOCK).toString(16)}`,
    blockHash: state.receiptHash ?? state.blockHash ?? BLOCK_HASH,
    status: state.receiptStatus ?? '0x1',
  };
}

function mockRpc(state) {
  const calls = [];
  async function rpcCall(method, params) {
    calls.push({ method, params });
    if (typeof state.hook === 'function') {
      const hooked = await state.hook(method, params, calls);
      if (hooked !== undefined) return hooked;
    }
    if (method === 'eth_chainId') return state.chainId ?? '0x2105';
    if (method === 'eth_getTransactionReceipt') return txReceipt(state);
    if (method === 'eth_getBlockByHash') {
      if (state.blockError) throw state.blockError;
      if (state.missingBlock) return null;
      const block = blockResult(state.blockNumber ?? BLOCK, state.blockHash ?? BLOCK_HASH, state.timestamp);
      if (state.omitTimestamp) delete block.timestamp;
      if (state.badBlockHash) block.hash = '0x1234';
      return block;
    }
    if (method === 'eth_getBlockByNumber') {
      throw new Error('finalized tip reads are forbidden');
    }
    if (method === 'eth_call') {
      const pin = params[1];
      if (!pin || typeof pin !== 'object' || pin.blockHash !== (state.blockHash ?? BLOCK_HASH)) {
        throw new Error('eth_call must pin blockHash');
      }
      const data = String(params[0]?.data || '');
      if (data.startsWith(registryIface.getFunction('ownerOf').selector)) {
        if (state.ownerRaw !== undefined) return state.ownerRaw;
        return addrWord(state.owner ?? PAYER);
      }
      if (data.startsWith(registryIface.getFunction('getAgentWallet').selector)) {
        if (state.walletRaw !== undefined) return state.walletRaw;
        return addrWord(state.wallet ?? PAYER);
      }
      if (data.startsWith(mandateIface.getFunction('getMandate').selector)) {
        if (state.mandateRaw !== undefined) return state.mandateRaw;
        return encodeMandate(state.mandate || {});
      }
      return '0x';
    }
    throw new Error(`unexpected ${method}`);
  }
  rpcCall.calls = calls;
  return rpcCall;
}

function observeBase(extra = {}) {
  return {
    settled_payer: PAYER,
    tx_ref: TX,
    ...extra,
  };
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function rpcOk(id, result) {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function readerOpts(rpcCall, extra = {}) {
  return {
    rpcCall,
    rpcUrls: extra.rpcUrls || [],
    timeoutMs: extra.timeoutMs ?? 200,
    sign: testSign,
    nowMs: Date.parse(ISSUED),
    ...extra,
  };
}

function baseInput(receipt = holderReceipt()) {
  return {
    receipt,
    payment_key: paymentKeyFromReceipt(receipt),
    receipt_hash: receiptJoinHash(receipt),
    tx_ref: TX,
    policy_hash: POLICY,
    issued_at: ISSUED,
  };
}

async function localServer(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => {
      for (const socket of sockets) socket.destroy();
      server.close(done);
    }),
  };
}

describe('identity row builder', () => {
  test('builds a verifier-shaped row and signs canonical bytes', async () => {
    const receipt = holderReceipt();
    const body = buildIdentityRowBody({
      ...baseInput(receipt),
      source: { kind: 'erc8004_registry', id: `${BASE_CHAIN_ID}:${REGISTRY}`, impl: null },
      subject: {
        kind: 'agent_id',
        id: AGENT_8004,
        payer_link: { method: 'erc8004:getAgentWallet', resolved_payer: PAYER },
      },
      read_position: {
        form: 'evm_state',
        chain_id: BASE_CHAIN_ID,
        block_number: BLOCK,
        block_hash: BLOCK_HASH,
      },
      verdict: 'holds',
      reason: null,
      evidence: { class: 'onchain_state', digest: 'ff'.repeat(32), raw_ref: null },
      supersedes_row_id: null,
      row_id: '0123456789abcdef0123456789abcdef',
    });
    assert.equal(body.schema, 'x402.identity_row.v1');
    assert.equal(body.row_version, 1);
    assert.equal(body.canon, 'chit402-jcs-v1');
    assert.equal(body.reason, null);
    assert.equal(body.supersedes_row_id, null);
    assert.equal(body.payment_key.auth_nonce, null);
    assert.equal(utcSecond(body.issued_at), true);
    const sealed = await buildAndSealIdentityRow({
      ...body,
      payment_key: body.payment_key,
    }, { sign: testSign });
    assert.equal(sealed.row_hash, crypto.createHash('sha256').update(jcsCanonicalize(body), 'utf8').digest('hex'));
    const payload = Buffer.from(sealed.signature.jws.split('.')[1], 'base64url').toString('utf8');
    assert.equal(payload, jcsCanonicalize(body));
    const header = JSON.parse(Buffer.from(sealed.signature.jws.split('.')[0], 'base64url').toString('utf8'));
    assert.deepEqual(header, { alg: 'ES256', typ: 'chit402-identity-row+jwt', kid: KEY.kid });
  });

  test('payment key comes from the signed receipt and rejects unsigned copies', () => {
    const receipt = holderReceipt();
    const key = paymentKeyFromReceipt(receipt);
    assert.equal(key.chain_id, 'eip155:8453');
    assert.equal(key.tx_ref, TX);
    assert.equal(key.asset, USDC);
    assert.equal(key.payer, PAYER);
    assert.equal(key.auth_nonce, null);
    assert.equal(receiptJoinHash(receipt), receiptLeafHash(TASK, BOOK_ROW));
    const tampered = { ...receipt, payment: { ...receipt.payment, asset: OTHER } };
    assert.equal(paymentKeyFromReceipt(tampered).asset, USDC);
    assert.equal(signedReceiptClaims({ task_id: TASK }), null);
    assert.equal(paymentKeyFromReceipt({ issuer_signature: { jws: 'nope' } }), null);
  });

  test('reason codes stay inside the verifier sets', () => {
    assert.equal(FAIL_REASONS.includes('subject_mismatch'), true);
    assert.equal(FAIL_REASONS.includes('registration_absent'), true);
    assert.equal(FAIL_REASONS.includes('mandate_expired'), true);
    assert.equal(UNVERIFIED_REASONS.includes('source_timeout'), true);
    assert.equal(UNVERIFIED_REASONS.includes('source_down'), true);
    assert.equal(UNVERIFIED_REASONS.includes('rpc_disagreement'), true);
    const bad = buildIdentityRowBody({
      ...baseInput(),
      source: { kind: 'erc8004_registry', id: `${BASE_CHAIN_ID}:${REGISTRY}`, impl: null },
      subject: {
        kind: 'agent_id',
        id: AGENT_8004,
        payer_link: { method: 'erc8004:getAgentWallet', resolved_payer: PAYER },
      },
      read_position: {
        form: 'evm_state',
        chain_id: BASE_CHAIN_ID,
        block_number: BLOCK,
        block_hash: BLOCK_HASH,
      },
      verdict: 'unverified',
      reason: 'rpc_timeout',
      evidence: { class: 'onchain_state', digest: 'ff'.repeat(32), raw_ref: null },
    });
    assert.equal(bad, null);
  });
});

describe('erc8004 reader', () => {
  test('holds when the registry wallet matches the settled payer', async () => {
    const rpc = mockRpc({ wallet: PAYER, owner: PAYER });
    const row = await readErc8004Identity({
      ...baseInput(),
      registry: REGISTRY,
      agent_id: AGENT_8004,
    }, readerOpts(rpc));
    assert.equal(row.verdict, 'holds');
    assert.equal(row.reason, null);
    assert.equal(row.source.kind, 'erc8004_registry');
    assert.equal(row.subject.payer_link.resolved_payer, PAYER);
    assert.equal(row.read_position.form, 'evm_state');
    assert.equal(row.read_position.block_hash, BLOCK_HASH);
    assert.equal(rpc.calls.length > 0, true);
  });

  test('fails subject_mismatch, registration_absent, and zero wallet', async () => {
    const mismatch = await readErc8004Identity({
      ...baseInput(), registry: REGISTRY, agent_id: AGENT_8004,
    }, readerOpts(mockRpc({ wallet: OTHER, owner: PAYER })));
    assert.equal(mismatch.verdict, 'fails');
    assert.equal(mismatch.reason, 'subject_mismatch');
    assert.equal(mismatch.subject.payer_link.resolved_payer, OTHER);

    const zero = await readErc8004Identity({
      ...baseInput(), registry: REGISTRY, agent_id: AGENT_8004,
    }, readerOpts(mockRpc({ wallet: `0x${'00'.repeat(20)}`, owner: PAYER })));
    assert.equal(zero.verdict, 'fails');
    assert.equal(zero.reason, 'registration_absent');

    const missing = await observeErc8004({
      settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
      tx_ref: TX,
    }, readerOpts(mockRpc({ owner: `0x${'00'.repeat(20)}` })));
    assert.equal(missing.verdict, 'fails');
    assert.equal(missing.reason, 'registration_absent');
  });

  test('unverified on timeout, HTTP 5xx, malformed payload, hash mismatch, and disagreement', async () => {
    const timeoutRpc = async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    };
    const timed = await observeErc8004({
      settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
      tx_ref: TX,
    }, readerOpts(timeoutRpc, { timeoutMs: 50 }));
    assert.equal(timed.verdict, 'unverified');
    assert.equal(timed.reason, 'source_timeout');

    const down = await localServer((_req, res) => {
      res.statusCode = 503;
      res.end('no');
    });
    try {
      const httpFail = await observeErc8004({
        settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
        tx_ref: TX,
      }, { rpcUrls: [down.url], timeoutMs: 300 });
      assert.equal(httpFail.verdict, 'unverified');
      assert.equal(httpFail.reason, 'source_down');
    } finally {
      await down.close();
    }

    const malformed = await localServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"jsonrpc":"2.0"}');
    });
    try {
      const bad = await observeErc8004({
        settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
        tx_ref: TX,
      }, { rpcUrls: [malformed.url], timeoutMs: 300 });
      assert.equal(bad.verdict, 'unverified');
      assert.equal(bad.reason, 'source_down');
    } finally {
      await malformed.close();
    }

    const mismatch = await observeErc8004({
      settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
      tx_ref: TX,
    }, readerOpts(mockRpc({ receiptHash: BLOCK_HASH, blockHash: OTHER_HASH })));
    assert.equal(mismatch.verdict, 'unverified');
    assert.equal(mismatch.reason, 'rpc_disagreement');

    let n = 0;
    const disagree = async (method) => {
      if (method === 'eth_chainId') return '0x2105';
      if (method === 'eth_getTransactionReceipt') return txReceipt();
      if (method === 'eth_getBlockByHash') {
        n += 1;
        return n === 1 ? blockResult() : blockResult(BLOCK, OTHER_HASH);
      }
      return addrWord(PAYER);
    };
    const split = await observeErc8004({
      settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
      tx_ref: TX,
    }, readerOpts(disagree, { rpcUrls: ['http://127.0.0.1:1', 'http://127.0.0.1:2'] }));
    assert.equal(split.verdict, 'unverified');
    assert.equal(split.reason, 'rpc_disagreement');
  });

  test('unverified when subject or payer is missing, and fails when ownerOf reverts', async () => {
    const unbound = await observeErc8004({
      settled_payer: PAYER, registry: REGISTRY, tx_ref: TX,
    }, readerOpts(mockRpc({})));
    assert.equal(unbound.verdict, 'unverified');
    assert.equal(unbound.reason, 'unbound_subject');

    const noPayer = await observeErc8004({
      registry: REGISTRY, agent_id: AGENT_8004, tx_ref: TX,
    }, readerOpts(mockRpc({})));
    assert.equal(noPayer.reason, 'payment_key_not_checkable');

    const missingBlock = await observeErc8004({
      settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
      tx_ref: TX,
    }, readerOpts(mockRpc({ missingBlock: true })));
    assert.equal(missingBlock.reason, 'position_unreadable');

    const reverted = await localServer(async (req, res) => {
      const body = await readJson(req);
      res.setHeader('content-type', 'application/json');
      if (body.method === 'eth_chainId') {
        res.end(rpcOk(body.id, '0x2105'));
        return;
      }
      if (body.method === 'eth_getTransactionReceipt') {
        res.end(rpcOk(body.id, txReceipt()));
        return;
      }
      if (body.method === 'eth_getBlockByHash') {
        res.end(rpcOk(body.id, blockResult()));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: 3, message: 'execution reverted' } }));
    });
    try {
      const gone = await observeErc8004({
        settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
        tx_ref: TX,
      }, { rpcUrls: [reverted.url], timeoutMs: 400 });
      assert.equal(gone.verdict, 'fails');
      assert.equal(gone.reason, 'registration_absent');
    } finally {
      await reverted.close();
    }

    assert.equal(await readErc8004Identity({ receipt: holderReceipt() }, readerOpts(mockRpc({}))), null);
  });

  test('does not reuse a previous read when the next call changes', async () => {
    const state = { wallet: PAYER, owner: PAYER };
    const rpc = mockRpc(state);
    const first = await observeErc8004({
      settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
      tx_ref: TX,
    }, readerOpts(rpc));
    assert.equal(first.verdict, 'holds');
    state.wallet = OTHER;
    const second = await observeErc8004({
      settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
      tx_ref: TX,
    }, readerOpts(rpc));
    assert.equal(second.verdict, 'fails');
    assert.equal(second.reason, 'subject_mismatch');
  });
});

describe('mandate reader', () => {
  test('holds for an active mandate bound to the settled payer', async () => {
    const row = await readMandateIdentity({
      ...baseInput(),
      contract: MANDATE,
      mandate_id: MANDATE_ID,
    }, readerOpts(mockRpc({ mandate: { payer: PAYER, active: true, revoked: false } })));
    assert.equal(row.verdict, 'holds');
    assert.equal(row.reason, null);
    assert.equal(row.source.kind, 'mandate_contract');
    assert.equal(row.subject.payer_link.resolved_payer, PAYER);
  });

  test('fails revoked, inactive, expired, over-spend, and payer mismatch', async () => {
    const revoked = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(mockRpc({ mandate: { revoked: true, active: true } })));
    assert.equal(revoked.verdict, 'fails');
    assert.equal(revoked.reason, 'revoked_before_settlement');

    const inactive = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(mockRpc({ mandate: { active: false, revoked: false } })));
    assert.equal(inactive.reason, 'revoked_before_settlement');

    const expired = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(mockRpc({ timestamp: 200, mandate: { expiresAt: 100 } })));
    assert.equal(expired.reason, 'mandate_expired');

    const scope = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(mockRpc({ mandate: { spendCap: 10, spent: 11 } })));
    assert.equal(scope.reason, 'scope_exceeded');

    const mismatch = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(mockRpc({ mandate: { payer: OTHER } })));
    assert.equal(mismatch.reason, 'subject_mismatch');
  });

  test('unverified on timeout, HTTP 5xx, malformed payload, hash mismatch, and disagreement', async () => {
    const hang = async (_method, _params, ctx) => {
      await new Promise((_, reject) => {
        ctx.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };
    const timed = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(hang, { timeoutMs: 40 }));
    assert.equal(timed.verdict, 'unverified');
    assert.equal(timed.reason, 'source_timeout');

    const down = await localServer((_req, res) => {
      res.statusCode = 500;
      res.end('err');
    });
    try {
      const httpFail = await observeMandate({
        settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
        tx_ref: TX,
      }, { rpcUrls: [down.url], timeoutMs: 300 });
      assert.equal(httpFail.reason, 'source_down');
    } finally {
      await down.close();
    }

    const malformed = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(async (method) => {
      if (method === 'eth_chainId') return '0x2105';
      if (method === 'eth_getTransactionReceipt') return txReceipt();
      if (method === 'eth_getBlockByHash') return blockResult();
      return '0x1234';
    }));
    assert.equal(malformed.verdict, 'unverified');
    assert.equal(malformed.reason, 'source_down');

    const hashMiss = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(mockRpc({ receiptHash: BLOCK_HASH, blockHash: OTHER_HASH })));
    assert.equal(hashMiss.reason, 'rpc_disagreement');

    let n = 0;
    const disagree = async (method) => {
      if (method === 'eth_chainId') return '0x2105';
      if (method === 'eth_getTransactionReceipt') return txReceipt();
      if (method === 'eth_getBlockByHash') {
        n += 1;
        return n === 1 ? blockResult() : blockResult(BLOCK, OTHER_HASH);
      }
      return encodeMandate();
    };
    const split = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(disagree, { rpcUrls: ['http://a', 'http://b'] }));
    assert.equal(split.reason, 'rpc_disagreement');
  });

  test('unverified when mandate id is missing and fails when the mandate payer is zero', async () => {
    const unbound = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, tx_ref: TX,
    }, readerOpts(mockRpc({})));
    assert.equal(unbound.reason, 'unbound_subject');
    const zero = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(mockRpc({ mandate: { payer: `0x${'00'.repeat(20)}` } })));
    assert.equal(zero.verdict, 'fails');
    assert.equal(zero.reason, 'registration_absent');
    assert.equal(await readMandateIdentity({ receipt: holderReceipt() }, readerOpts(mockRpc({}))), null);
  });

  test('does not reuse a previous mandate read', async () => {
    const state = { mandate: { payer: PAYER, active: true, revoked: false } };
    const rpc = mockRpc(state);
    const first = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(rpc));
    assert.equal(first.verdict, 'holds');
    state.mandate = { payer: PAYER, active: true, revoked: true };
    const second = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(rpc));
    assert.equal(second.verdict, 'fails');
    assert.equal(second.reason, 'revoked_before_settlement');
  });
});

describe('verifier interop', () => {
  test('erc8004 and mandate rows verify offline for holds, fails, and unverified', async () => {
    const receipt = holderReceipt();
    const cases = [];
    cases.push(await readErc8004Identity({
      ...baseInput(receipt), registry: REGISTRY, agent_id: AGENT_8004,
    }, readerOpts(mockRpc({ wallet: PAYER }))));
    cases.push(await readErc8004Identity({
      ...baseInput(receipt), registry: REGISTRY, agent_id: AGENT_8004,
    }, readerOpts(mockRpc({ wallet: OTHER }))));
    cases.push(await readErc8004Identity({
      ...baseInput(receipt), registry: REGISTRY, agent_id: AGENT_8004,
    }, readerOpts(mockRpc({ receiptHash: BLOCK_HASH, blockHash: OTHER_HASH }))));
    cases.push(await readMandateIdentity({
      ...baseInput(receipt), contract: MANDATE, mandate_id: MANDATE_ID,
    }, readerOpts(mockRpc({ mandate: { payer: PAYER } }))));
    cases.push(await readMandateIdentity({
      ...baseInput(receipt), contract: MANDATE, mandate_id: MANDATE_ID,
    }, readerOpts(mockRpc({ mandate: { revoked: true } }))));
    cases.push(await readMandateIdentity({
      ...baseInput(receipt), contract: MANDATE, mandate_id: MANDATE_ID,
    }, readerOpts(async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }, { timeoutMs: 40 })));

    const expected = [
      ['holds', null],
      ['fails', 'subject_mismatch'],
      ['unverified', 'rpc_disagreement'],
      ['holds', null],
      ['fails', 'revoked_before_settlement'],
      ['unverified', 'source_timeout'],
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const row = cases[i];
      assert.equal(row.verdict, expected[i][0], JSON.stringify(row));
      assert.equal(row.reason, expected[i][1]);
      const report = evaluateIdentity({
        rows: [row],
        receipt,
        history: history(),
        offline: true,
      });
      assert.equal(report.result, expected[i][0], JSON.stringify(report));
      assert.equal(report.exit_code, 0);
      assert.equal(report.receipt_join, 'recomputed');
    }

    const holds = cases[0];
    const policyBody = {
      schema: 'chit402.identity_policy.v1',
      policy_version: 1,
      canon: 'chit402-jcs-v1',
      issued_at: ISSUED,
      effective_position: {
        form: 'evm_state',
        chain_id: BASE_CHAIN_ID,
        block_number: 1,
        block_hash: BLOCK_HASH,
      },
      combination_rule: 'all_required',
      reject_unknown_rows: true,
      require_chain_recompute: false,
      trusted_row_kids: [KEY.kid],
      required_sources: [{ kind: 'erc8004_registry', id: `${BASE_CHAIN_ID}:${REGISTRY}` }],
      optional_sources: [],
    };
    const policyHash = crypto.createHash('sha256').update(jcsCanonicalize(policyBody), 'utf8').digest('hex');
    const policy = { ...policyBody, policy_hash: policyHash, principal_signature: null };
    const enforcedHold = evaluateIdentity({
      rows: [holds],
      policy,
      receipt,
      history: history(),
      offline: true,
    });
    assert.equal(enforcedHold.result, 'unverified');
    assert.equal(enforcedHold.reason, 'policy_hash_mismatch');
    assert.equal(enforcedHold.exit_code, 2);

    const matching = await readErc8004Identity({
      ...baseInput(receipt),
      registry: REGISTRY,
      agent_id: AGENT_8004,
      policy_hash: policyHash,
    }, readerOpts(mockRpc({ wallet: PAYER })));
    const ok = evaluateIdentity({
      rows: [matching],
      policy,
      receipt,
      history: history(),
      offline: true,
    });
    assert.equal(ok.result, 'holds', JSON.stringify(ok));
    assert.equal(ok.exit_code, 0);

    const failRow = cases[1];
    const failPolicyBody = {
      ...policyBody,
      required_sources: [{ kind: 'erc8004_registry', id: `${BASE_CHAIN_ID}:${REGISTRY}` }],
    };
    const failHash = crypto.createHash('sha256').update(jcsCanonicalize(failPolicyBody), 'utf8').digest('hex');
    const failSigned = await readErc8004Identity({
      ...baseInput(receipt),
      registry: REGISTRY,
      agent_id: AGENT_8004,
      policy_hash: failHash,
    }, readerOpts(mockRpc({ wallet: OTHER })));
    const failed = evaluateIdentity({
      rows: [failSigned],
      policy: { ...failPolicyBody, policy_hash: failHash, principal_signature: null },
      receipt,
      history: history(),
      offline: true,
    });
    assert.equal(failed.result, 'fails');
    assert.equal(failed.exit_code, 1);

    const fixture = JSON.parse(fs.readFileSync(
      new URL('../../../packages/verify/test/fixtures/public/chit-1ebc5616.json', import.meta.url),
      'utf8',
    ));
    const paid = await verifyReceipt(fixture, { offline: true });
    assert.equal(paid.issuer_signature.valid, true);
    assert.equal(paid.issuer_signature.key_trusted, true);
    assert.equal(paid.verdict.checks.signature, 'pass');

    const bundled = loadBundledIssuerHistory();
    const merged = {
      ...(bundled?.document || {}),
      entries: [...(bundled?.document?.entries || []), ...history().entries],
    };
    const fixtureKey = paymentKeyFromReceipt(fixture);
    const fixtureHash = receiptJoinHash(fixture);
    assert.equal(fixtureKey.chain_id, 'eip155:8453');
    assert.equal(fixtureHash, receiptLeafHash(fixture.task_id, fixture.book_chain.row_hash));
    const fixturePayer = fixtureKey.payer;
    const fixtureHold = await readErc8004Identity({
      receipt: fixture,
      payment_key: fixtureKey,
      receipt_hash: fixtureHash,
      tx_ref: TX,
      policy_hash: POLICY,
      issued_at: ISSUED,
      registry: REGISTRY,
      agent_id: AGENT_8004,
    }, readerOpts(mockRpc({ wallet: fixturePayer, owner: fixturePayer })));
    const fixtureReport = evaluateIdentity({
      rows: [fixtureHold],
      receipt: fixture,
      history: merged,
      jwks: { keys: [KEY.publicJwk] },
      offline: true,
    });
    assert.equal(fixtureHold.verdict, 'holds');
    assert.equal(fixtureReport.result, 'holds', JSON.stringify(fixtureReport));
    assert.equal(fixtureReport.exit_code, 0);
    void failRow;
  });
});

describe('rpc helper', () => {
  test('timeout bounds and url parsing', async () => {
    assert.equal(identityRpcTimeoutMs(undefined), 3000);
    assert.equal(identityRpcTimeoutMs('2500'), 2500);
    assert.equal(identityRpcTimeoutMs(0), 1);
    assert.equal(identityRpcTimeoutMs(-4), 1);
    assert.equal(identityRpcTimeoutMs(99999), 8000);
    assert.equal(identityRpcTimeoutMs('nope'), 3000);
    assert.deepEqual(parseRpcUrls('http://a, http://b'), ['http://a', 'http://b']);
    const hung = await localServer(() => {});
    try {
      const started = Date.now();
      const out = await identityRpcCall({
        url: hung.url,
        method: 'eth_blockNumber',
        params: [],
        timeoutMs: 40,
      });
      assert.equal(out.ok, false);
      assert.equal(out.reason, 'source_timeout');
      assert.ok(Date.now() - started < 1000);
    } finally {
      await hung.close();
    }
  });

  test('rejects HTTP 503 JSON, oversized bodies, redirects, and bad envelopes', async () => {
    const json503 = await localServer(async (req, res) => {
      const body = await readJson(req);
      res.statusCode = 503;
      res.setHeader('content-type', 'application/json');
      res.end(rpcOk(body.id, '0x1'));
    });
    try {
      const out = await identityRpcCall({ url: json503.url, method: 'eth_chainId', timeoutMs: 300 });
      assert.equal(out.ok, false);
      assert.equal(out.reason, 'source_down');
    } finally {
      await json503.close();
    }

    const huge = await localServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(`{"jsonrpc":"2.0","id":1,"result":"${'a'.repeat(MAX_IDENTITY_RPC_BODY_BYTES)}"}`);
    });
    try {
      const out = await identityRpcCall({ url: huge.url, method: 'eth_chainId', timeoutMs: 400 });
      assert.equal(out.ok, false);
      assert.equal(out.reason, 'source_down');
    } finally {
      await huge.close();
    }

    const redirect = await localServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader('location', 'http://127.0.0.1:9/');
      res.end();
    });
    try {
      const out = await identityRpcCall({ url: redirect.url, method: 'eth_chainId', timeoutMs: 300 });
      assert.equal(out.ok, false);
      assert.equal(out.reason, 'source_down');
    } finally {
      await redirect.close();
    }

    const badVer = await localServer(async (req, res) => {
      const body = await readJson(req);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '1.0', id: body.id, result: '0x2105' }));
    });
    try {
      const out = await identityRpcCall({ url: badVer.url, method: 'eth_chainId', timeoutMs: 300 });
      assert.equal(out.reason, 'source_down');
    } finally {
      await badVer.close();
    }

    const badId = await localServer(async (req, res) => {
      await readJson(req);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 999, result: '0x2105' }));
    });
    try {
      const out = await identityRpcCall({ url: badId.url, method: 'eth_chainId', timeoutMs: 300 });
      assert.equal(out.reason, 'source_down');
    } finally {
      await badId.close();
    }
  });

  test('chain id, parseBlock, ABI words, and reordered RPC agreement', async () => {
    const wrongChain = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), readerOpts(mockRpc({ chainId: '0x1' })));
    assert.equal(wrongChain.verdict, 'unverified');
    assert.equal(wrongChain.reason, 'source_down');

    assert.equal(parseBlock({ hash: '0x1234', number: '0x14', timestamp: '0x1' }), null);
    assert.equal(parseBlock({ hash: BLOCK_HASH, number: '0x14' }), null);
    assert.equal(parseBlock({ hash: BLOCK_HASH, number: '0x14', timestamp: 'zz' }), null);
    assert.equal(parseBlock(blockResult()).hash, BLOCK_HASH);

    assert.equal(decodeAddressWord(`0x${'00'.repeat(12)}${PAYER.slice(2)}`), PAYER);
    assert.equal(decodeAddressWord(`0x${'11'.repeat(12)}${PAYER.slice(2)}`), null);
    assert.equal(decodeAddressWord('0x1234'), null);
    assert.equal(decodeBoolWord(`0x${'00'.repeat(32)}`), false);
    assert.equal(decodeBoolWord(`0x${'00'.repeat(31)}01`), true);
    assert.equal(decodeBoolWord(`0x${'00'.repeat(31)}02`), null);

    const left = { hash: BLOCK_HASH, number: '0x14', timestamp: '0x1' };
    const right = { timestamp: '0x1', number: '0x14', hash: BLOCK_HASH };
    let n = 0;
    const agreed = await identityRpcCallAll(['http://a', 'http://b'], 'eth_getBlockByHash', [BLOCK_HASH, false], {
      rpcCall: async () => {
        n += 1;
        return n === 1 ? left : right;
      },
    });
    assert.equal(agreed.ok, true);
    assert.equal(n, 2);
  });
});

describe('off money path runner', () => {
  const enabledEnv = {
    CHIT_IDENTITY_ROWS_ENABLED: 'true',
    CHIT_IDENTITY_ROWS_DIR: sidecarDir,
    CHIT_IDENTITY_ERC8004_REGISTRY: REGISTRY,
    CHIT_IDENTITY_ERC8004_AGENT_ID: AGENT_8004,
    CHIT_IDENTITY_MANDATE_CONTRACT: MANDATE,
    CHIT_IDENTITY_MANDATE_ID: MANDATE_ID,
    CHIT_IDENTITY_POLICY_HASH: POLICY,
    CHIT_IDENTITY_RPC_TIMEOUT_MS: '80',
  };

  before(() => {
    _resetIdentityRunnerForTest();
    _resetIdentitySidecarQueuesForTest();
  });

  after(async () => {
    await _drainIdentityRunnerForTest();
    _resetIdentityRunnerForTest();
  });

  test('flag off schedules nothing and makes zero RPC calls', async () => {
    _resetIdentityRunnerForTest();
    let calls = 0;
    const rpcCall = async () => {
      calls += 1;
      return blockResult();
    };
    assert.equal(identityRowsEnabled({}), false);
    assert.equal(identityRowsEnabled({ CHIT_IDENTITY_ROWS_ENABLED: 'false' }), false);
    assert.equal(identitySourcesConfigured({}), false);
    assert.equal(identityRunnerArmed({ CHIT_IDENTITY_ROWS_ENABLED: 'true' }), false);
    const scheduled = scheduleIdentityReads(holderReceipt(), { agent_id: 1, task_id: TASK, row_hash: BOOK_ROW }, {
      env: { CHIT_IDENTITY_ROWS_ENABLED: 'false', ...enabledEnv, CHIT_IDENTITY_ROWS_ENABLED: 'false' },
      rpcCall,
    });
    assert.equal(scheduled.scheduled, false);
    const ran = await runIdentityReads(holderReceipt(), { agent_id: '1', task_id: TASK, row_hash: BOOK_ROW }, {
      env: { ...enabledEnv, CHIT_IDENTITY_ROWS_ENABLED: 'false' },
      rpcCall,
      sign: testSign,
    });
    assert.equal(ran.skipped, true);
    assert.equal(calls, 0);
    assert.equal(identityRunnerStats().rpcCalls, 0);
    assert.equal(identityRunnerStats().scheduled, 0);
    const unconfigured = scheduleIdentityReads(holderReceipt(), { agent_id: 1, task_id: TASK }, {
      env: { CHIT_IDENTITY_ROWS_ENABLED: 'true' },
    });
    assert.equal(unconfigured.scheduled, false);
    assert.equal(unconfigured.reason, 'sources_unconfigured');
  });

  test('hanging RPC does not delay a caller and errors stay off the hot path', async () => {
    _resetIdentityRunnerForTest();
    const hang = async (_m, _p, ctx) => {
      await new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('late')), 5000);
        ctx.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };
    const started = Date.now();
    const scheduled = scheduleIdentityReads(
      holderReceipt(),
      { agent_id: 9, task_id: TASK, row_hash: BOOK_ROW },
      { env: enabledEnv, rpcCall: hang, sign: testSign, dir: sidecarDir, timeoutMs: 40 },
    );
    assert.equal(scheduled.scheduled, true);
    assert.ok(Date.now() - started < 50, `schedule blocked for ${Date.now() - started} ms`);
    const issueStarted = Date.now();
    const { buildReceipt } = await import('../src/receipt.js');
    const task = {
      taskId: 'xfuel-identity-issue-1',
      status: 'completed',
      createdAt: ISSUED,
      updatedAt: ISSUED,
      intent: { type: 'inference_request', model: 'theta/qwen3', paymentRail: 'usdc', paymentRef: `base:${TX}`, amount: '1000' },
      meta: { chain: 'base', payerWallet: PAYER },
      result: { provider: 'theta-edgecloud', model: 'theta/qwen3' },
    };
    const receipt = await buildReceipt(task, { persistSignature: false, payerWallet: PAYER });
    assert.ok(receipt);
    assert.ok(Date.now() - issueStarted < 2000, 'receipt issuance waited on identity RPC');
    await _drainIdentityRunnerForTest(3000);
  });

  test('writes sidecar rows that export with possession and stay off public receipts', async () => {
    _resetIdentityRunnerForTest();
    process.env.CHIT_IDENTITY_ROWS_ENABLED = 'true';
    const receipt = holderReceipt();
    const ran = await runIdentityReads(receipt, { agent_id: '4', task_id: TASK, row_hash: BOOK_ROW }, {
      env: enabledEnv,
      rpcCall: mockRpc({ wallet: PAYER, mandate: { payer: PAYER } }),
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(ran.skipped, false);
    assert.equal(ran.rows.length, 2);
    const loaded = readIdentitySidecar('4', { dir: sidecarDir, env: enabledEnv });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.rows.length, 2);

    const { createApp } = await import('../src/server.js');
    const { initAIListener, getAIListener } = await import('../src/ai-listener.js');
    const { canonicalRegisterRecoverMessage } = await import('../src/agent-registry.js');
    const { Wallet } = await import('ethers');
    await initAIListener();
    const app = await createApp();
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const agent = Wallet.createRandom();
      const taskId = 'xfuel-identity-reader-surface';
      const listener = getAIListener();
      const regTask = {
        taskId,
        status: 'completed',
        createdAt: ISSUED,
        updatedAt: ISSUED,
        intent: {
          type: 'inference_request',
          model: 'theta/qwen3',
          paymentRail: 'usdc',
          paymentRef: `base:${TX}`,
          amount: '100000',
        },
        feeAmount: '500',
        netAmount: '99500',
        feeBps: 50,
        meta: { chain: 'base', provider: 'theta-edgecloud', payerWallet: agent.address },
        result: { provider: 'theta-edgecloud', model: 'theta/qwen3' },
      };
      listener.activeTasks.set(regTask.taskId, regTask);
      const { buildReceipt } = await import('../src/receipt.js');
      await buildReceipt(regTask, { persistSignature: true, payerWallet: agent.address });
      const signatureTimestamp = Math.floor(Date.now() / 1000);
      const walletSignature = await agent.signMessage(
        canonicalRegisterRecoverMessage(taskId, agent.address, signatureTimestamp),
      );
      const regRes = await fetch(`${base}/v1/agents/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          task_id: taskId,
          agent_wallet: agent.address,
          wallet_signature: walletSignature,
          signature_timestamp: signatureTimestamp,
        }),
      });
      const regBody = JSON.parse(await regRes.text());
      assert.equal(regRes.status, 200, JSON.stringify(regBody));
      const agentId = String(regBody.agent_id);
      await runIdentityReads(receipt, { agent_id: agentId, task_id: TASK, row_hash: BOOK_ROW }, {
        env: enabledEnv,
        rpcCall: mockRpc({ wallet: PAYER, mandate: { payer: PAYER } }),
        sign: testSign,
        dir: sidecarDir,
      });
      const exported = await fetch(`${base}/v1/agents/${agentId}/book/export?format=json&include_identity=1`, {
        headers: { 'x-xfuel-session': regBody.session },
      });
      assert.equal(exported.status, 200);
      const packed = JSON.parse(await exported.text());
      assert.equal(Array.isArray(packed.identity_rows), true);
      assert.equal(packed.identity_rows.length >= 2, true);
      const publicJson = await fetch(`${base}/receipt/${taskId}?format=json`);
      const publicText = await publicJson.text();
      assert.equal(publicText.includes('identity_rows'), false);
      assert.equal(publicText.includes('x402.identity_row.v1'), false);
      assert.equal(publicText.includes(POLICY), false);
      const chit = await fetch(`${base}/receipt/chit-identity-reader-missing?format=json`);
      const chitText = await chit.text();
      assert.equal(chitText.includes('identity_rows'), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      process.env.CHIT_IDENTITY_ROWS_ENABLED = 'false';
    }
  });

  test('bounded queue drops overflow and logs omit row, subject, and policy data', async () => {
    _resetIdentityRunnerForTest();
    const logs = [];
    const orig = console.error;
    const env = { ...enabledEnv, CHIT_IDENTITY_QUEUE_CAP: '1', CHIT_IDENTITY_CONCURRENCY: '1' };
    const hang = async (_m, _p, ctx) => {
      await new Promise((_, reject) => {
        ctx.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };
    const first = scheduleIdentityReads(holderReceipt(), { agent_id: 3, task_id: TASK, row_hash: BOOK_ROW }, {
      env, rpcCall: hang, sign: testSign, timeoutMs: 30, dir: sidecarDir,
    });
    const second = scheduleIdentityReads(holderReceipt(), { agent_id: 3, task_id: TASK, row_hash: BOOK_ROW }, {
      env, rpcCall: hang, sign: testSign, timeoutMs: 30, dir: sidecarDir,
    });
    assert.equal(first.scheduled, true);
    assert.equal(second.scheduled, false);
    assert.equal(second.reason, 'queue_full');
    await _drainIdentityRunnerForTest(2000);
    const src = fs.readFileSync(new URL('../src/identity-runner.js', import.meta.url), 'utf8')
      + fs.readFileSync(new URL('../src/erc8004-reader.js', import.meta.url), 'utf8')
      + fs.readFileSync(new URL('../src/mandate-reader.js', import.meta.url), 'utf8');
    assert.equal(src.includes('logger.info'), false);
    assert.equal(/logger\.(warn|error|info)\([^)]*row/.test(src), false);
    const serverSrc = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
    assert.equal(serverSrc.includes('scheduleIdentityReads(receipt, entry)'), true);
    void logs;
    void orig;
  });
});

describe('review hardening', () => {
  test('row builder rejects unsigned joins and invalid freshness or reasons', async () => {
    const receipt = holderReceipt();
    assert.equal(paymentKeyFromReceipt({ task_id: TASK, payment: receipt.payment }), null);
    assert.equal(receiptJoinHash({ task_id: TASK, row_hash: BOOK_ROW, book_chain: { row_hash: BOOK_ROW } }), null);
    const hs = signBytes(JSON.stringify({ task_id: TASK }), 'chit402-receipt+jwt');
    const badAlg = `${Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'chit402-receipt+jwt', kid: KEY.kid })).toString('base64url')}.${hs.split('.')[1]}.${hs.split('.')[2]}`;
    assert.equal(signedReceiptClaims({ issuer_signature: { jws: badAlg } }), null);

    const shaped = {
      ...baseInput(receipt),
      source: { kind: 'erc8004_registry', id: `${BASE_CHAIN_ID}:${REGISTRY}`, impl: null },
      subject: {
        kind: 'agent_id',
        id: AGENT_8004,
        payer_link: { method: 'erc8004:getAgentWallet', resolved_payer: PAYER },
      },
      read_position: {
        form: 'evm_state',
        chain_id: BASE_CHAIN_ID,
        block_number: BLOCK,
        block_hash: BLOCK_HASH,
      },
      evidence: { class: 'onchain_state', digest: 'ff'.repeat(32), raw_ref: null },
    };
    assert.equal(buildIdentityRowBody({ ...shaped, verdict: 'holds', reason: 'subject_mismatch' }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, verdict: 'fails', reason: 'source_down' }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, verdict: 'fails', reason: 'not_a_reason' }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped, verdict: 'holds', reason: null, freshness: { reference: 'settlement_position', max_lag_blocks: -1 },
    }), null);
    const nonce = `0x${'AB'.repeat(32)}`;
    const lowered = buildIdentityRowBody({
      ...shaped,
      verdict: 'holds',
      reason: null,
      payment_key: { ...shaped.payment_key, auth_nonce: nonce },
    });
    assert.equal(lowered.payment_key.auth_nonce, nonce.toLowerCase());

    const sealed = await sealIdentityRow(lowered);
    assert.equal(typeof sealed.signature.jws, 'string');
    const header = JSON.parse(Buffer.from(sealed.signature.jws.split('.')[0], 'base64url').toString('utf8'));
    assert.equal(header.typ, 'chit402-identity-row+jwt');
    assert.equal(header.alg, 'ES256');
  });

  test('settlement comes from the payment receipt and eth_call pins blockHash', async () => {
    const rpc = mockRpc({ wallet: PAYER, owner: PAYER });
    const held = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), readerOpts(rpc));
    assert.equal(held.verdict, 'holds');
    assert.equal(rpc.calls.some((call) => call.method === 'eth_getBlockByNumber'), false);
    assert.equal(rpc.calls.some((call) => call.method === 'eth_getTransactionReceipt'), true);
    const pinned = rpc.calls.find((call) => call.method === 'eth_call');
    assert.deepEqual(pinned.params[1], { blockHash: BLOCK_HASH });

    const missing = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), readerOpts(mockRpc({ missingReceipt: true })));
    assert.equal(missing.verdict, 'unverified');
    assert.equal(missing.reason, 'position_unreadable');

    const noTx = await observeErc8004({
      settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
    }, readerOpts(mockRpc({})));
    assert.equal(noTx.reason, 'position_unreadable');
  });

  test('malformed registry words stay unverified and zero words fail', async () => {
    for (const raw of ['0x', '0x1234', 'not-hex', null]) {
      const owner = await observeErc8004(observeBase({
        registry: REGISTRY, agent_id: AGENT_8004,
      }), readerOpts(mockRpc({ ownerRaw: raw })));
      assert.equal(owner.verdict, 'unverified', String(raw));
      assert.equal(owner.reason, 'source_down');
      const wallet = await observeErc8004(observeBase({
        registry: REGISTRY, agent_id: AGENT_8004,
      }), readerOpts(mockRpc({ walletRaw: raw })));
      assert.equal(wallet.verdict, 'unverified', String(raw));
      assert.equal(wallet.reason, 'source_down');
    }
    const zero = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), readerOpts(mockRpc({ wallet: `0x${'00'.repeat(20)}` })));
    assert.equal(zero.verdict, 'fails');
    assert.equal(zero.reason, 'registration_absent');
  });

  test('out of gas and invalid opcode stay unverified', async () => {
    for (const message of ['out of gas', 'invalid opcode']) {
      const server = await localServer(async (req, res) => {
        const body = await readJson(req);
        res.setHeader('content-type', 'application/json');
        if (body.method === 'eth_chainId') return res.end(rpcOk(body.id, '0x2105'));
        if (body.method === 'eth_getTransactionReceipt') return res.end(rpcOk(body.id, txReceipt()));
        if (body.method === 'eth_getBlockByHash') return res.end(rpcOk(body.id, blockResult()));
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: 3, message } }));
      });
      try {
        const out = await observeErc8004(observeBase({
          registry: REGISTRY, agent_id: AGENT_8004,
        }), { rpcUrls: [server.url], timeoutMs: 400 });
        assert.equal(out.verdict, 'unverified', message);
        assert.equal(out.reason, 'source_down', message);
      } finally {
        await server.close();
      }
    }
  });

  test('mandate decoder and missing timestamp fail closed', async () => {
    const good = encodeMandate({ expiresAt: 1 });
    assert.equal(decodeMandate(good).expiresAt, 1n);
    assert.equal(decodeMandate('0x1234'), null);
    const dirty = `0x${'11'.repeat(12)}${good.slice(26)}`;
    assert.equal(decodeMandate(dirty), null);
    const tooBig = `${good.slice(0, 2 + 128)}${'ff'.repeat(32)}${good.slice(2 + 192)}`;
    assert.equal(decodeMandate(tooBig), null);

    const missingTs = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: MANDATE_ID,
    }), readerOpts(mockRpc({ omitTimestamp: true, mandate: { expiresAt: 1 } })));
    assert.equal(missingTs.verdict, 'unverified');
    assert.equal(missingTs.reason, 'position_unreadable');
  });

  test('runner binds subjects from signed claims and skips other chains', async () => {
    _resetIdentityRunnerForTest();
    const env = {
      CHIT_IDENTITY_ROWS_ENABLED: 'true',
      CHIT_IDENTITY_ROWS_DIR: sidecarDir,
      CHIT_IDENTITY_ERC8004_REGISTRY: REGISTRY,
      CHIT_IDENTITY_ERC8004_AGENT_ID: '99',
      CHIT_IDENTITY_MANDATE_CONTRACT: MANDATE,
      CHIT_IDENTITY_MANDATE_ID: `0x${'44'.repeat(32)}`,
      CHIT_IDENTITY_POLICY_HASH: POLICY,
      CHIT_IDENTITY_RPC_URLS: 'http://a, http://b',
      CHIT_IDENTITY_CONCURRENCY: '3',
      CHIT_IDENTITY_QUEUE_CAP: '9',
    };
    assert.deepEqual(rpcUrlsOf(env), ['http://a', 'http://b']);
    assert.equal(concurrencyOf(env), 3);
    assert.equal(queueCapOf(env), 9);
    assert.equal(concurrencyOf({}), 2);
    assert.equal(queueCapOf({ CHIT_IDENTITY_QUEUE_CAP: '0' }), 32);

    const receipt = holderReceipt();
    assert.equal(signedErc8004AgentId(receipt), AGENT_8004);
    assert.equal(signedMandateId(receipt), MANDATE_ID);
    const ran = await runIdentityReads(receipt, { agent_id: '8', task_id: TASK, row_hash: BOOK_ROW }, {
      env,
      rpcCall: mockRpc({ wallet: PAYER, mandate: { payer: PAYER } }),
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(ran.skipped, false);
    assert.equal(ran.rows.length, 2);
    assert.equal(ran.rows[0].subject.id, AGENT_8004);
    assert.equal(ran.rows[1].subject.id, MANDATE_ID);

    const unsignedSubject = holderReceipt({
      agent_id: undefined,
      erc8004_agent_id: undefined,
      mandate_id: undefined,
    });
    let calls = 0;
    const skipped = await runIdentityReads(unsignedSubject, { agent_id: '8', task_id: TASK }, {
      env,
      rpcCall: async () => {
        calls += 1;
        return '0x2105';
      },
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(skipped.rows.length, 0);
    assert.equal(calls, 0);

    for (const ref of [`base-sepolia:${TX}`, `arc:${TX}`, `solana:${TX}`]) {
      const other = holderReceipt({ payment: { rail: 'usdc', ref, asset: USDC, gross_amount: '2000' } });
      let otherCalls = 0;
      const out = await runIdentityReads(other, { agent_id: '8', task_id: TASK }, {
        env,
        rpcCall: async () => {
          otherCalls += 1;
          return '0x2105';
        },
        sign: testSign,
      });
      assert.equal(out.skipped, true, ref);
      assert.equal(otherCalls, 0, ref);
    }

    const throwing = holderReceipt();
    Object.defineProperty(throwing, 'task_id', {
      get() { throw new Error('task_id'); },
    });
    const trapped = await runIdentityReads(throwing, { agent_id: '8' }, {
      env,
      rpcCall: mockRpc({ wallet: PAYER, mandate: { payer: PAYER } }),
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(trapped.ok, true);
    const scheduled = scheduleIdentityReads(throwing, { agent_id: '8' }, {
      env,
      rpcCall: mockRpc({ wallet: PAYER, mandate: { payer: PAYER } }),
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(scheduled.scheduled, true);
    await _drainIdentityRunnerForTest(2000);
  });
});
