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
  ZERO_EVM_ADDRESS,
  ZERO_EVM_HASH,
  buildAndSealIdentityRow,
  buildIdentityRowBody,
  defaultFreshness,
  evidenceDigest,
  evmAddr,
  evmHash,
  evmStatePosition,
  hex64,
  identityRowSigningBytes,
  newRowId,
  paymentKeyFromReceipt,
  receiptJoinHash,
  settlementFromReceipt,
  sha256Hex,
  signedBookClaims,
  signedReceiptClaims,
  sourceIdFor,
  utcSecond,
  utcSecondNow,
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
  parseHexInt,
  parseTxReceipt,
  decodeAddressWord,
  decodeBoolWord,
  decodeUintWord,
  resolveSettlementBlock,
  verifyBaseChainId,
  MAX_IDENTITY_RPC_BODY_BYTES,
} = await import('../src/identity-rpc.js');
const { UsageSettledLedger, setReceiptBoundHook } = await import('../src/usage-settled.js');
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
    assert.equal(noPayer.resolved_payer, ZERO_EVM_ADDRESS);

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

    const huge = await localServer(async (req, res) => {
      const body = await readJson(req);
      res.setHeader('content-type', 'application/json');
      res.end(`{"jsonrpc":"2.0","id":${body.id},"result":"${'a'.repeat(MAX_IDENTITY_RPC_BODY_BYTES)}"}`);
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
    assert.equal(parseBlock({ hash: BLOCK_HASH, timestamp: '0x1' }), null);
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
    assert.equal(ran.ok, true);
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
    const scheduleAt = serverSrc.indexOf('scheduleIdentityReads(receipt, entry)');
    const snapAt = serverSrc.indexOf('if (!snap || !receipt) return;');
    assert.equal(scheduleAt > 0 && snapAt > scheduleAt, true);
    assert.equal(serverSrc.includes('usageSettled.findByTask(entry.task_id) === entry'), true);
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
    for (const message of ['out of gas', 'invalid opcode', 'execution reverted: out of gas', 'execution reverted: invalid opcode']) {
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

function validRowInput(receipt = holderReceipt(), over = {}) {
  return {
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
    issued_at: ISSUED,
    ...over,
  };
}

function nativeCollectedReceipt(over = {}) {
  const receipt = holderReceipt(over);
  receipt.payment = { ...receipt.payment, collected: true, rail: 'usdc' };
  return receipt;
}

describe('round 2 mutant and branch coverage', () => {
  test('native collected ledger rows schedule identity reads without a snapshot', async () => {
    const receipt = nativeCollectedReceipt();
    const enabled = {
      CHIT_IDENTITY_ROWS_ENABLED: 'true',
      CHIT_IDENTITY_ROWS_DIR: sidecarDir,
      CHIT_IDENTITY_ERC8004_REGISTRY: REGISTRY,
      CHIT_IDENTITY_MANDATE_CONTRACT: MANDATE,
      CHIT_IDENTITY_POLICY_HASH: POLICY,
    };
    const prev = { ...process.env };
    Object.assign(process.env, enabled);
    let rpcCalls = 0;
    const rpcCall = mockRpc({ wallet: PAYER, mandate: { payer: PAYER } });
    const counted = async (...args) => {
      rpcCalls += 1;
      return rpcCall(...args);
    };
    setReceiptBoundHook(async (boundReceipt, entry) => {
      if (boundReceipt) {
        try {
          scheduleIdentityReads(boundReceipt, entry, {
            env: process.env,
            rpcCall: counted,
            sign: testSign,
            dir: sidecarDir,
          });
        } catch {
          /* identity schedule stays off the money path */
        }
      }
      const snap = entry?.receipt_snapshot;
      if (!snap || !boundReceipt) return;
    });
    try {
      _resetIdentityRunnerForTest();
      const ledger = new UsageSettledLedger({ persist: false });
      const appended = await ledger.append(receipt, { agentId: 11 });
      assert.equal(appended.ok, true);
      assert.equal(Object.prototype.hasOwnProperty.call(appended.entry, 'receipt_snapshot'), false);
      await new Promise((resolve) => setImmediate(resolve));
      await _drainIdentityRunnerForTest(3000);
      assert.equal(identityRunnerStats().scheduled >= 1, true);
      assert.equal(rpcCalls > 0, true);

      process.env.CHIT_IDENTITY_ROWS_ENABLED = 'false';
      _resetIdentityRunnerForTest();
      rpcCalls = 0;
      const offReceipt = nativeCollectedReceipt({
        task_id: 'xfuel-00000000-0000-4000-8000-0000000000b4',
        payment: { rail: 'usdc', ref: `base:0x${'cd'.repeat(32)}`, asset: USDC, gross_amount: '2000', collected: true },
      });
      offReceipt.task_id = 'xfuel-00000000-0000-4000-8000-0000000000b4';
      offReceipt.payment = { rail: 'usdc', ref: `base:0x${'cd'.repeat(32)}`, asset: USDC, gross_amount: '2000', collected: true };
      const offLedger = new UsageSettledLedger({ persist: false });
      const offAppend = await offLedger.append(offReceipt, { agentId: 12 });
      assert.equal(offAppend.ok, true);
      assert.equal(Object.prototype.hasOwnProperty.call(offAppend.entry, 'receipt_snapshot'), false);
      await new Promise((resolve) => setImmediate(resolve));
      await _drainIdentityRunnerForTest(1000);
      assert.equal(identityRunnerStats().scheduled, 0);
      assert.equal(identityRunnerStats().rpcCalls, 0);
      assert.equal(rpcCalls, 0);
    } finally {
      setReceiptBoundHook(null);
      for (const key of Object.keys(enabled)) {
        if (prev[key] === undefined) delete process.env[key];
        else process.env[key] = prev[key];
      }
      _resetIdentityRunnerForTest();
    }
  });

  test('a failed book persist does not schedule identity reads', async () => {
    const receipt = nativeCollectedReceipt({
      task_id: 'xfuel-00000000-0000-4000-8000-0000000000c1',
    });
    receipt.task_id = 'xfuel-00000000-0000-4000-8000-0000000000c1';
    const dir = mkdtempSync(path.join(tmpdir(), 'identity-persist-'));
    const enabled = {
      CHIT_IDENTITY_ROWS_ENABLED: 'true',
      CHIT_IDENTITY_ROWS_DIR: sidecarDir,
      CHIT_IDENTITY_ERC8004_REGISTRY: REGISTRY,
      CHIT_IDENTITY_MANDATE_CONTRACT: MANDATE,
      CHIT_IDENTITY_POLICY_HASH: POLICY,
    };
    const prev = { ...process.env };
    Object.assign(process.env, enabled);
    let rpcCalls = 0;
    const rpcCall = mockRpc({ wallet: PAYER, mandate: { payer: PAYER } });
    let ledger;
    setReceiptBoundHook(async (boundReceipt, entry) => {
      await Promise.resolve();
      if (boundReceipt && entry?.task_id && ledger?.findByTask(entry.task_id) === entry) {
        scheduleIdentityReads(boundReceipt, entry, {
          env: process.env,
          rpcCall: async (...args) => {
            rpcCalls += 1;
            return rpcCall(...args);
          },
          sign: testSign,
          dir: sidecarDir,
        });
      }
    });
    try {
      _resetIdentityRunnerForTest();
      ledger = new UsageSettledLedger({ dir, persist: true });
      await ledger.ready;
      const file = path.join(dir, 'usage-settled.jsonl');
      if (fs.existsSync(file)) fs.unlinkSync(file);
      fs.mkdirSync(file);
      await assert.rejects(
        () => ledger.append(receipt, { agentId: 31 }),
        (err) => err && err.code === 'persist_failed',
      );
      assert.equal(ledger.findByTask(receipt.task_id), null);
      await new Promise((resolve) => setImmediate(resolve));
      await _drainIdentityRunnerForTest(1000);
      assert.equal(identityRunnerStats().scheduled, 0);
      assert.equal(identityRunnerStats().rpcCalls, 0);
      assert.equal(rpcCalls, 0);
    } finally {
      setReceiptBoundHook(null);
      for (const key of Object.keys(enabled)) {
        if (prev[key] === undefined) delete process.env[key];
        else process.env[key] = prev[key];
      }
      _resetIdentityRunnerForTest();
    }
  });

  test('payment keys, joins, and signed claims fail closed', () => {
    const receipt = holderReceipt();
    assert.equal(paymentKeyFromReceipt({
      payment: receipt.payment,
      caller_binding: receipt.caller_binding,
    }), null);
    assert.equal(paymentKeyFromReceipt(null), null);
    assert.equal(paymentKeyFromReceipt([]), null);
    assert.equal(receiptJoinHash({ ...receipt, book_chain: undefined }), null);
    assert.equal(receiptJoinHash({ ...receipt, book_chain: { row_hash: BOOK_ROW } }), null);
    assert.equal(receiptJoinHash({
      ...receipt,
      book_chain: { issuer_signature: { jws: 'not-a-jws' } },
    }), null);
    const wrongTyp = {
      ...receipt,
      book_chain: {
        issuer_signature: {
          jws: signBytes(JSON.stringify({ task_id: TASK, row_hash: BOOK_ROW }), 'chit402-receipt+jwt'),
        },
      },
    };
    assert.equal(receiptJoinHash(wrongTyp), null);
    const mismatchBook = {
      ...receipt,
      book_chain: {
        issuer_signature: {
          jws: signBytes(JSON.stringify({ task_id: 'other-task', row_hash: BOOK_ROW }), 'chit402-book-seq+jwt'),
        },
      },
    };
    assert.equal(receiptJoinHash(mismatchBook), null);
    const missingBookTask = {
      ...receipt,
      book_chain: {
        issuer_signature: {
          jws: signBytes(JSON.stringify({ row_hash: BOOK_ROW }), 'chit402-book-seq+jwt'),
        },
      },
    };
    assert.equal(receiptJoinHash(missingBookTask), null);
    assert.equal(receiptJoinHash(receipt, { jwk: KEY.publicJwk }), receiptLeafHash(TASK, BOOK_ROW));
    const otherKey = syntheticIssuerKey('identity-readers-other');
    assert.equal(receiptJoinHash(receipt, { jwk: otherKey.publicJwk }), null);
    assert.equal(signedBookClaims(receipt).task_id, TASK);
    assert.equal(signedReceiptClaims(receipt, { jwk: KEY.publicJwk }).task_id, TASK);
    assert.equal(signedReceiptClaims({ issuer_signature: { jws: 'a.b' } }), null);
    assert.equal(signedBookClaims({ book_chain: [] }), null);
    assert.equal(signedBookClaims(null), null);

    for (const [ref, chain] of [
      [`eip155:84532:${TX}`, 'eip155:84532'],
      [`eip155:8453:${TX}`, 'eip155:8453'],
      [`eip155:5042002:${TX}`, 'eip155:5042002'],
      [`eip155:5042:${TX}`, 'eip155:5042'],
      [`base-sepolia:${TX}`, 'eip155:84532'],
      [`base:${TX}`, 'eip155:8453'],
      [`arc-testnet:${TX}`, 'eip155:5042002'],
      [`arc:${TX}`, 'eip155:5042'],
    ]) {
      const keyed = paymentKeyFromReceipt(holderReceipt({
        payment: { rail: 'usdc', ref, asset: USDC, gross_amount: '2000' },
      }));
      assert.equal(keyed.chain_id, chain, ref);
    }
    assert.equal(paymentKeyFromReceipt(holderReceipt({
      payment: { rail: 'usdc', ref: `solana:${TX}`, asset: USDC },
    })), null);
    const nonce = `0x${'ab'.repeat(32)}`;
    const withNonce = paymentKeyFromReceipt(holderReceipt({ auth_nonce: nonce }));
    assert.equal(withNonce.auth_nonce, nonce);
    const payNonce = paymentKeyFromReceipt(holderReceipt({
      payment: { rail: 'usdc', ref: `base:${TX}`, asset: USDC, auth_nonce: nonce.toUpperCase().replace('0X', '0x') },
    }));
    assert.equal(payNonce.auth_nonce, nonce);
    assert.equal(paymentKeyFromReceipt(holderReceipt({
      payment: { rail: 'usdc', ref: `base:${TX}`, asset: 'not-an-address' },
    })), null);
    assert.equal(paymentKeyFromReceipt(holderReceipt({
      caller_binding: { payer_wallet: 'nope' },
    })), null);

    const settled = settlementFromReceipt(holderReceipt({
      settlement: { block_number: '0x14', block_hash: BLOCK_HASH, tx_index: 2, log_index: 3 },
    }));
    assert.equal(settled.block_number, 20);
    assert.equal(settled.block_hash, BLOCK_HASH);
    assert.equal(settled.tx_index, 2);
    assert.equal(settled.log_index, 3);
    const missingSettle = settlementFromReceipt({ task_id: TASK });
    assert.equal(missingSettle.block_number, null);
    assert.equal(settlementFromReceipt(holderReceipt({
      payment: { rail: 'usdc', ref: `base:${TX}`, asset: USDC, block_number: 9, block_hash: BLOCK_HASH, tx_index: 1, log_index: 0 },
    })).block_number, 9);
    assert.equal(settlementFromReceipt(holderReceipt({
      settlement: { blockNumber: '20', blockHash: BLOCK_HASH, txIndex: 1, logIndex: 0 },
    })).tx_index, 1);
    assert.equal(settlementFromReceipt(holderReceipt({
      settlement: { block_number: -1 },
    })).block_number, null);
    assert.equal(settlementFromReceipt(holderReceipt({
      settlement: { tx_index: -1, log_index: 1.5 },
    })).tx_index, null);
  });

  test('row builder validates every identity_row field and boundary', async () => {
    const shaped = validRowInput();
    assert.equal(buildIdentityRowBody(null), null);
    assert.equal(buildIdentityRowBody('row'), null);
    assert.equal(buildIdentityRowBody({ ...shaped, receipt_hash: 'zz' }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, policy_hash: 'short' }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, payment_key: null }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, payment_key: [] }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      payment_key: { ...shaped.payment_key, extra: 'x' },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      payment_key: { ...shaped.payment_key, chain_id: '' },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      payment_key: { ...shaped.payment_key, tx_ref: 1 },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      payment_key: { ...shaped.payment_key, asset: '' },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      payment_key: { ...shaped.payment_key, payer: '' },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      payment_key: { ...shaped.payment_key, auth_nonce: '0x1234' },
    }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, source: null }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, source: [] }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      source: { kind: 'ERC8004', id: 'x', impl: null },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      source: { kind: 'erc8004_registry', id: '', impl: null },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      source: { kind: 'erc8004_registry', id: 'x', impl: '0xABC' },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      source: { kind: 'erc8004_registry', id: 'x' },
    }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, subject: null }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, subject: [] }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      subject: { kind: 'org', id: '1', payer_link: shaped.subject.payer_link },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      subject: { kind: 'wallet', id: '', payer_link: shaped.subject.payer_link },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      subject: { kind: 'registration', id: MANDATE_ID, payer_link: null },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      subject: { kind: 'agent_id', id: AGENT_8004, payer_link: { method: '', resolved_payer: PAYER } },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      subject: { kind: 'agent_id', id: AGENT_8004, payer_link: { method: 'm', resolved_payer: '' } },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      subject: { kind: 'agent_id', id: AGENT_8004, payer_link: { method: 'm', resolved_payer: PAYER, extra: 1 } },
    }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, read_position: null }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      read_position: { form: 'evm_state', chain_id: 'eip155:1', block_number: BLOCK, block_hash: BLOCK_HASH },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      read_position: { form: 'evm_state', chain_id: BASE_CHAIN_ID, block_number: -1, block_hash: BLOCK_HASH },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      read_position: { form: 'evm_state', chain_id: BASE_CHAIN_ID, block_number: BLOCK, block_hash: '0x1234' },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      read_position: {
        form: 'evm_event',
        chain_id: BASE_CHAIN_ID,
        block_number: BLOCK,
        block_hash: BLOCK_HASH,
        tx_index: 0,
        log_index: 0,
        tx_hash: TX,
      },
    }).read_position.form, 'evm_event');
    assert.equal(buildIdentityRowBody({
      ...shaped,
      read_position: {
        form: 'evm_event',
        chain_id: BASE_CHAIN_ID,
        block_number: BLOCK,
        block_hash: BLOCK_HASH,
        tx_index: -1,
        log_index: 0,
        tx_hash: TX,
      },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      read_position: {
        form: 'solana_slot',
        chain_id: BASE_CHAIN_ID,
        block_number: BLOCK,
        block_hash: BLOCK_HASH,
      },
    }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, verdict: 'maybe', reason: null }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, verdict: 'holds', reason: '' }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, verdict: 'holds', reason: 'subject_mismatch' }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, verdict: 'fails', reason: null }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, verdict: 'fails', reason: '' }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, verdict: 'unverified', reason: 'revoked_before_settlement' }), null);
    assert.equal(buildIdentityRowBody({ ...shaped, verdict: 'fails', reason: 'subject_mismatch' }).reason, 'subject_mismatch');
    assert.equal(buildIdentityRowBody({ ...shaped, verdict: 'unverified', reason: 'source_down' }).reason, 'source_down');
    assert.equal(buildIdentityRowBody({
      ...shaped, freshness: { reference: 'latest', max_lag_blocks: null },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped, freshness: { reference: 'settlement_position', max_lag_blocks: 1.5 },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped, freshness: { reference: 'settlement_position', max_lag_blocks: 0 },
    }).freshness.max_lag_blocks, 0);
    assert.equal(buildIdentityRowBody({ ...shaped, evidence: null }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped, evidence: { class: 'hearsay', digest: 'ff'.repeat(32), raw_ref: null },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped, evidence: { class: 'onchain_state', digest: 'nope', raw_ref: null },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped, evidence: { class: 'issuer_observed', digest: 'ff'.repeat(32), raw_ref: 1 },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped, evidence: { class: 'onchain_event', digest: 'ff'.repeat(32), raw_ref: 'tx' },
    }).evidence.raw_ref, 'tx');
    assert.equal(buildIdentityRowBody({ ...shaped, supersedes_row_id: 'nope' }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped, supersedes_row_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    }).supersedes_row_id, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const generated = buildIdentityRowBody({ ...shaped, row_id: 'bad', issued_at: 'yesterday' });
    assert.equal(/^[0-9a-f]{32}$/.test(generated.row_id), true);
    assert.equal(utcSecond(generated.issued_at), true);

    assert.equal(utcSecond('2026-06-01T00:00:00Z'), true);
    assert.equal(utcSecond('2026-06-01T00:00:00.000Z'), false);
    assert.equal(utcSecond('2026-13-01T00:00:00Z'), false);
    assert.equal(utcSecond(ISSUED + ' '), false);
    assert.equal(utcSecond(1), false);
    assert.equal(utcSecondNow(Date.parse(ISSUED)), ISSUED);
    assert.equal(evmAddr(PAYER.toUpperCase().replace('0X', '0x')), PAYER);
    assert.equal(evmAddr('0x1234'), null);
    assert.equal(evmAddr(1), null);
    assert.equal(evmHash(TX.slice(2)), TX);
    assert.equal(evmHash(`0X${TX.slice(2)}`), null);
    assert.equal(evmHash('0x1234'), null);
    assert.equal(evmHash(1), null);
    assert.equal(hex64(`0x${'ab'.repeat(32)}`), 'ab'.repeat(32));
    assert.equal(hex64('zz'), null);
    assert.equal(hex64(1), null);
    assert.equal(sourceIdFor(BASE_CHAIN_ID, REGISTRY), `${BASE_CHAIN_ID}:${REGISTRY}`);
    assert.equal(sourceIdFor('base', REGISTRY), null);
    assert.equal(sourceIdFor(BASE_CHAIN_ID, 'nope'), null);
    assert.equal(newRowId().length, 32);
    assert.equal(sha256Hex('abc').length, 64);
    assert.equal(evmStatePosition(null, null).block_hash, ZERO_EVM_HASH);
    assert.equal(evmStatePosition(BLOCK, BLOCK_HASH).block_number, BLOCK);
    assert.deepEqual(defaultFreshness(4).max_lag_blocks, 4);
    assert.equal(defaultFreshness().max_lag_blocks, null);
    assert.equal(evidenceDigest({ b: 1, a: 2 }), evidenceDigest({ a: 2, b: 1 }));
    assert.equal(ZERO_EVM_ADDRESS.length, 42);

    const body = buildIdentityRowBody(shaped);
    const unordered = { verdict: body.verdict, schema: body.schema, ...body };
    const canonical = identityRowSigningBytes(unordered);
    assert.equal(canonical, jcsCanonicalize(body));
    assert.notEqual(canonical, JSON.stringify(unordered));
    const sealedDefault = await sealIdentityRow(body);
    const payload = Buffer.from(sealedDefault.signature.jws.split('.')[1], 'base64url').toString('utf8');
    assert.equal(payload, canonical);
    assert.notEqual(payload, JSON.stringify(body));
    assert.equal(await sealIdentityRow(null), null);
    assert.equal(await sealIdentityRow(body, { sign: async () => { throw new Error('sign'); } }), null);
    assert.equal(await sealIdentityRow(body, { sign: async () => ({ kid: 'k' }) }), null);
    assert.equal(await sealIdentityRow(body, { sign: async () => ({ jws: 'a.b.c' }) }), null);
    const cyclic = { ...body };
    cyclic.self = cyclic;
    assert.equal(await sealIdentityRow(cyclic), null);
    assert.equal(await buildAndSealIdentityRow({ ...shaped, receipt_hash: 'nope' }), null);
    const built = await buildAndSealIdentityRow(shaped, { sign: testSign });
    assert.equal(typeof built.row_hash, 'string');
  });

  test('rpc helper covers envelopes, redirects, oversized bodies, and parsers', async () => {
    assert.equal(identityRpcTimeoutMs(''), 3000);
    assert.equal(identityRpcTimeoutMs(null), 3000);
    assert.equal(identityRpcTimeoutMs(1.2), 2);
    assert.deepEqual(parseRpcUrls([' http://a ', '', 'http://b']), ['http://a', 'http://b']);
    assert.deepEqual(parseRpcUrls(''), []);
    assert.deepEqual(parseRpcUrls(null), []);
    assert.equal(parseHexInt(0), 0);
    assert.equal(parseHexInt(-1), null);
    assert.equal(parseHexInt('20'), null);
    assert.equal(parseHexInt('0x14'), 20);
    assert.equal(parseHexInt('0xgg'), null);
    assert.equal(parseBlock(null), null);
    assert.equal(parseBlock([]), null);
    assert.equal(parseTxReceipt(null), null);
    assert.equal(parseTxReceipt([]), null);
    assert.equal(parseTxReceipt({ blockHash: '0x1234', blockNumber: '0x1', status: '0x1' }), null);
    assert.equal(parseTxReceipt({ blockHash: BLOCK_HASH, blockNumber: 'nope', status: '0x1' }), null);
    assert.equal(parseTxReceipt({ blockHash: BLOCK_HASH, blockNumber: '0x14', status: '0x0' }), null);
    assert.equal(parseTxReceipt({ blockHash: BLOCK_HASH, blockNumber: '0x14', status: 0 }), null);
    assert.equal(parseTxReceipt({ blockHash: BLOCK_HASH, blockNumber: '0x14', status: '0x1' }).blockNumber, 20);
    assert.equal(parseTxReceipt({ blockHash: BLOCK_HASH, blockNumber: '0x14', status: 1 }).blockNumber, 20);
    assert.equal(parseTxReceipt({ blockHash: BLOCK_HASH, blockNumber: '0x14', status: '0x01' }).blockNumber, 20);
    assert.equal(parseTxReceipt({ blockHash: BLOCK_HASH, blockNumber: '0x14' }).blockNumber, 20);
    assert.equal(decodeAddressWord(`0x${'00'.repeat(32)}${'00'.repeat(32)}`), null);
    assert.equal(decodeAddressWord(`0x${'00'.repeat(12)}${PAYER.slice(2)}${'00'.repeat(32)}`), null);
    assert.equal(decodeAddressWord(null), null);
    assert.equal(decodeUintWord('0x1234', 0), null);
    assert.equal(decodeUintWord('zz', 0), null);
    assert.equal(decodeUintWord(`0x${'00'.repeat(32)}`, 0), 0n);
    assert.equal(decodeBoolWord('0x', 0), null);
    assert.equal(decodeBoolWord(`0x${'00'.repeat(16)}`, 0), null);
    assert.equal(decodeBoolWord(null, 0), null);

    const neither = await localServer(async (req, res) => {
      const body = await readJson(req);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id }));
    });
    try {
      const out = await identityRpcCall({ url: neither.url, method: 'eth_chainId', timeoutMs: 300 });
      assert.equal(out.ok, false);
      assert.equal(out.reason, 'source_down');
    } finally {
      await neither.close();
    }

    const nonRevert = await identityRpcCall({
      method: 'eth_call',
      rpcCall: async () => {
        throw Object.assign(new Error('header not found'), { code: -32000 });
      },
    });
    assert.equal(nonRevert.ok, false);
    assert.equal(nonRevert.reason, 'source_down');
    assert.equal(nonRevert.reverted, undefined);

    const headerMiss = await localServer(async (req, res) => {
      const body = await readJson(req);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'header not found' } }));
    });
    try {
      const out = await identityRpcCall({ url: headerMiss.url, method: 'eth_call', timeoutMs: 300 });
      assert.equal(out.ok, false);
      assert.equal(out.reverted, undefined);
    } finally {
      await headerMiss.close();
    }

    let targetHits = 0;
    const target = await localServer((_req, res) => {
      targetHits += 1;
      res.setHeader('content-type', 'application/json');
      res.end(rpcOk(1, '0x2105'));
    });
    const redirect = await localServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader('location', target.url);
      res.end();
    });
    try {
      const out = await identityRpcCall({ url: redirect.url, method: 'eth_chainId', timeoutMs: 300 });
      assert.equal(out.ok, false);
      assert.equal(out.reason, 'source_down');
      assert.equal(targetHits, 0);
    } finally {
      await redirect.close();
      await target.close();
    }

    const streamed = await localServer(async (req, res) => {
      const body = await readJson(req);
      res.setHeader('content-type', 'application/json');
      res.end(`{"jsonrpc":"2.0","id":${body.id},"result":"${'b'.repeat(MAX_IDENTITY_RPC_BODY_BYTES)}"}`);
    });
    try {
      const out = await identityRpcCall({ url: streamed.url, method: 'eth_chainId', timeoutMs: 400 });
      assert.equal(out.ok, false);
      assert.equal(out.reason, 'source_down');
    } finally {
      await streamed.close();
    }

    const textPath = await identityRpcCall({
      url: 'http://127.0.0.1:9',
      method: 'eth_chainId',
      timeoutMs: 300,
      fetchImpl: async (_url, init) => {
        const sent = JSON.parse(init.body);
        const text = `{"jsonrpc":"2.0","id":${sent.id},"result":"${'c'.repeat(MAX_IDENTITY_RPC_BODY_BYTES)}"}`;
        return {
          ok: true,
          body: null,
          text: async () => text,
        };
      },
    });
    assert.equal(textPath.ok, false);
    assert.equal(textPath.reason, 'source_down');

    const noUrl = await identityRpcCall({ method: 'eth_chainId' });
    assert.equal(noUrl.reason, 'source_down');
    const badRes = await identityRpcCall({
      url: 'http://127.0.0.1:9',
      method: 'eth_chainId',
      fetchImpl: async () => ({ ok: true }),
    });
    assert.equal(badRes.reason, 'source_down');
    const notJson = await identityRpcCall({
      url: 'http://127.0.0.1:9',
      method: 'eth_chainId',
      fetchImpl: async (_url, init) => {
        const sent = JSON.parse(init.body);
        return { ok: true, body: null, text: async () => `not-json-${sent.id}` };
      },
    });
    assert.equal(notJson.reason, 'source_down');
    const arrayBody = await identityRpcCall({
      url: 'http://127.0.0.1:9',
      method: 'eth_chainId',
      fetchImpl: async (_url, init) => {
        const sent = JSON.parse(init.body);
        return { ok: true, body: null, text: async () => JSON.stringify([{ id: sent.id }]) };
      },
    });
    assert.equal(arrayBody.reason, 'source_down');
    const viaRpc = await identityRpcCall({
      method: 'eth_chainId',
      rpcCall: async () => '0x2105',
    });
    assert.equal(viaRpc.ok, true);
    assert.equal(viaRpc.result, '0x2105');

    const emptyAll = await identityRpcCallAll([], 'eth_chainId', []);
    assert.equal(emptyAll.reason, 'source_down');
    const disagree = await identityRpcCallAll(['http://a', 'http://b'], 'eth_chainId', [], {
      rpcCall: async (_m, _p, ctx) => (ctx.url === 'http://a' ? '0x2105' : '0x1'),
    });
    assert.equal(disagree.reason, 'rpc_disagreement');
    const uncanon = await identityRpcCallAll(['http://a'], 'eth_chainId', [], {
      rpcCall: async () => 1n,
    });
    assert.equal(uncanon.reason, 'source_down');

    const chain = await verifyBaseChainId({ rpcCall: async () => '0x2105' });
    assert.equal(chain.ok, true);
    const badChain = await verifyBaseChainId({ rpcCall: async () => 8453 });
    assert.equal(badChain.reason, 'source_down');
    const badTx = await resolveSettlementBlock({ rpcCall: mockRpc({}) }, '0x1234');
    assert.equal(badTx.reason, 'position_unreadable');
    const failedTx = await resolveSettlementBlock({ rpcCall: mockRpc({ receiptStatus: '0x0' }) }, TX);
    assert.equal(failedTx.reason, 'position_unreadable');
    const failedRead = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), readerOpts(mockRpc({ receiptStatus: '0x0' })));
    assert.equal(failedRead.verdict, 'unverified');
    assert.equal(failedRead.reason, 'position_unreadable');
    const failedMandate = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: MANDATE_ID,
    }), readerOpts(mockRpc({ receiptStatus: '0x0' })));
    assert.equal(failedMandate.reason, 'position_unreadable');
  });

  test('erc8004 reader covers invalid inputs and call outcomes', async () => {
    const badRegistry = await observeErc8004(observeBase({
      registry: 'nope', agent_id: AGENT_8004,
    }), readerOpts(mockRpc({})));
    assert.equal(badRegistry.reason, 'unbound_subject');
    const badAgent = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: '07',
    }), readerOpts(mockRpc({})));
    assert.equal(badAgent.reason, 'unbound_subject');
    const negativeRpc = mockRpc({});
    const negativeAgent = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: -1,
    }), readerOpts(negativeRpc));
    assert.equal(negativeAgent.reason, 'unbound_subject');
    assert.equal(negativeRpc.calls.length, 0);
    assert.equal(negativeAgent.read_position.block_hash, ZERO_EVM_HASH);
    const fractionalRpc = mockRpc({});
    const fractionalAgent = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: 1.5,
    }), readerOpts(fractionalRpc));
    assert.equal(fractionalAgent.reason, 'unbound_subject');
    assert.equal(fractionalRpc.calls.length, 0);
    const nanRpc = mockRpc({});
    const nanAgent = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: Number.NaN,
    }), readerOpts(nanRpc));
    assert.equal(nanAgent.reason, 'unbound_subject');
    assert.equal(nanRpc.calls.length, 0);
    const numeric = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: 7,
    }), readerOpts(mockRpc({ wallet: PAYER, owner: PAYER })));
    assert.equal(numeric.verdict, 'holds');
    const badPayer = await observeErc8004({
      settled_payer: 'nope', registry: REGISTRY, agent_id: AGENT_8004, tx_ref: TX,
    }, readerOpts(mockRpc({})));
    assert.equal(badPayer.reason, 'payment_key_not_checkable');
    const badTx = await observeErc8004({
      settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004, tx_ref: '0x1234',
    }, readerOpts(mockRpc({})));
    assert.equal(badTx.reason, 'position_unreadable');
    const missingTx = await observeErc8004({
      settled_payer: PAYER, registry: REGISTRY, agent_id: AGENT_8004,
    }, readerOpts(mockRpc({})));
    assert.equal(missingTx.reason, 'position_unreadable');
    assert.equal(missingTx.evidence.digest, evidenceDigest({ kind: 'erc8004_registry', status: 'unread' }));
    assert.equal(missingTx.read_position.block_hash, ZERO_EVM_HASH);
    const otherChain = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004, chain_id: 'eip155:1',
    }), readerOpts(mockRpc({})));
    assert.equal(otherChain.reason, 'unsupported_source_kind');
    const badBlock = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), readerOpts(mockRpc({ badBlockHash: true })));
    assert.equal(badBlock.reason, 'position_unreadable');
    const numberMismatch = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), readerOpts(async (method) => {
      if (method === 'eth_chainId') return '0x2105';
      if (method === 'eth_getTransactionReceipt') return txReceipt({ blockNumber: 20 });
      if (method === 'eth_getBlockByHash') return blockResult(21, BLOCK_HASH);
      return addrWord(PAYER);
    }));
    assert.equal(numberMismatch.reason, 'rpc_disagreement');

    const walletRevert = await localServer(async (req, res) => {
      const body = await readJson(req);
      res.setHeader('content-type', 'application/json');
      if (body.method === 'eth_chainId') return res.end(rpcOk(body.id, '0x2105'));
      if (body.method === 'eth_getTransactionReceipt') return res.end(rpcOk(body.id, txReceipt()));
      if (body.method === 'eth_getBlockByHash') return res.end(rpcOk(body.id, blockResult()));
      const data = String(body.params?.[0]?.data || '');
      if (data.startsWith(registryIface.getFunction('ownerOf').selector)) {
        return res.end(rpcOk(body.id, addrWord(PAYER)));
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: 3, message: 'execution reverted' } }));
    });
    try {
      const gone = await observeErc8004(observeBase({
        registry: REGISTRY, agent_id: AGENT_8004,
      }), { rpcUrls: [walletRevert.url], timeoutMs: 400 });
      assert.equal(gone.verdict, 'fails');
      assert.equal(gone.reason, 'registration_absent');
    } finally {
      await walletRevert.close();
    }

    const walletDown = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), readerOpts(async (method, params) => {
      if (method === 'eth_chainId') return '0x2105';
      if (method === 'eth_getTransactionReceipt') return txReceipt();
      if (method === 'eth_getBlockByHash') return blockResult();
      const data = String(params[0]?.data || '');
      if (data.startsWith(registryIface.getFunction('getAgentWallet').selector)) {
        throw new Error('header not found');
      }
      return addrWord(PAYER);
    }));
    assert.equal(walletDown.verdict, 'unverified');
    assert.equal(walletDown.reason, 'source_down');

    const twoWord = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), readerOpts(mockRpc({ ownerRaw: `${addrWord(PAYER)}${'00'.repeat(32)}` })));
    assert.equal(twoWord.reason, 'source_down');

    assert.equal(await readErc8004Identity({
      ...baseInput(), agent_id: AGENT_8004,
    }, readerOpts(mockRpc({}))), null);
    const withImpl = await readErc8004Identity({
      ...baseInput(), registry: REGISTRY, agent_id: AGENT_8004, impl: REGISTRY,
    }, readerOpts(mockRpc({ wallet: PAYER, owner: PAYER })));
    assert.equal(withImpl.source.impl, REGISTRY);
    const viaSubject = await readErc8004Identity({
      ...baseInput(), registry: REGISTRY, subject_id: AGENT_8004,
    }, readerOpts(mockRpc({ wallet: PAYER, owner: PAYER })));
    assert.equal(viaSubject.subject.id, AGENT_8004);
  });

  test('mandate reader covers decoder, expiry, and status branches', async () => {
    const good = encodeMandate({ expiresAt: 1 });
    assert.equal(decodeMandate(good).payer, PAYER);
    assert.equal(decodeMandate(`${good}${'00'.repeat(32)}`), null);
    assert.equal(decodeMandate(good.slice(0, -2)), null);
    assert.equal(decodeMandate(`${good}00`), null);
    assert.equal(decodeMandate(null), null);
    const eight = `0x${good.slice(2)}${'00'.repeat(32)}`;
    assert.equal(eight.length, 2 + 512);
    assert.equal(decodeMandate(eight), null);
    const dirtyAgent = `0x${good.slice(2, 2 + 64)}${'11'.repeat(12)}${good.slice(2 + 64 + 24)}`;
    assert.equal(decodeMandate(dirtyAgent), null);
    const badActive = `${good.slice(0, 2 + 320)}${'00'.repeat(31)}02${good.slice(2 + 384)}`;
    assert.equal(decodeMandate(badActive), null);

    const noContract = await observeMandate(observeBase({
      mandate_id: MANDATE_ID,
    }), readerOpts(mockRpc({})));
    assert.equal(noContract.reason, 'unbound_subject');
    assert.equal(noContract.resolved_payer, PAYER);
    const badId = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: 'nope',
    }), readerOpts(mockRpc({})));
    assert.equal(badId.reason, 'unbound_subject');
    assert.equal(badId.resolved_payer, PAYER);
    const noPayer = await observeMandate({
      contract: MANDATE, mandate_id: MANDATE_ID, tx_ref: TX,
    }, readerOpts(mockRpc({})));
    assert.equal(noPayer.reason, 'payment_key_not_checkable');
    assert.equal(noPayer.resolved_payer, ZERO_EVM_ADDRESS);
    const missingTx = await observeMandate({
      settled_payer: PAYER, contract: MANDATE, mandate_id: MANDATE_ID,
    }, readerOpts(mockRpc({})));
    assert.equal(missingTx.reason, 'position_unreadable');
    assert.equal(missingTx.evidence.digest, evidenceDigest({ kind: 'mandate_contract', status: 'unread' }));
    const otherChain = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: MANDATE_ID, chain_id: 'eip155:1',
    }), readerOpts(mockRpc({})));
    assert.equal(otherChain.reason, 'unsupported_source_kind');
    const missingBlock = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: MANDATE_ID,
    }), readerOpts(mockRpc({ missingBlock: true })));
    assert.equal(missingBlock.reason, 'position_unreadable');

    const bareId = MANDATE_ID.slice(2);
    const bare = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: bareId,
    }), readerOpts(mockRpc({ mandate: { payer: PAYER } })));
    assert.equal(bare.verdict, 'holds');

    const equal = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: MANDATE_ID,
    }), readerOpts(mockRpc({ timestamp: 100, mandate: { expiresAt: 100, payer: PAYER } })));
    assert.equal(equal.verdict, 'holds');
    const after = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: MANDATE_ID,
    }), readerOpts(mockRpc({ timestamp: 101, mandate: { expiresAt: 100, payer: PAYER } })));
    assert.equal(after.reason, 'mandate_expired');
    const before = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: MANDATE_ID,
    }), readerOpts(mockRpc({ timestamp: 99, mandate: { expiresAt: 100, payer: PAYER } })));
    assert.equal(before.verdict, 'holds');
    const never = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: MANDATE_ID,
    }), readerOpts(mockRpc({ timestamp: 9_999_999, mandate: { expiresAt: 0, payer: PAYER } })));
    assert.equal(never.verdict, 'holds');
    const atCap = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: MANDATE_ID,
    }), readerOpts(mockRpc({ mandate: { spendCap: 10, spent: 10, payer: PAYER } })));
    assert.equal(atCap.verdict, 'holds');
    const uncapped = await observeMandate(observeBase({
      contract: MANDATE, mandate_id: MANDATE_ID,
    }), readerOpts(mockRpc({ mandate: { spendCap: 0, spent: 99, payer: PAYER } })));
    assert.equal(uncapped.verdict, 'holds');

    const reverted = await localServer(async (req, res) => {
      const body = await readJson(req);
      res.setHeader('content-type', 'application/json');
      if (body.method === 'eth_chainId') return res.end(rpcOk(body.id, '0x2105'));
      if (body.method === 'eth_getTransactionReceipt') return res.end(rpcOk(body.id, txReceipt()));
      if (body.method === 'eth_getBlockByHash') return res.end(rpcOk(body.id, blockResult()));
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: 3, message: 'execution reverted' } }));
    });
    try {
      const gone = await observeMandate(observeBase({
        contract: MANDATE, mandate_id: MANDATE_ID,
      }), { rpcUrls: [reverted.url], timeoutMs: 400 });
      assert.equal(gone.verdict, 'fails');
      assert.equal(gone.reason, 'registration_absent');
    } finally {
      await reverted.close();
    }

    assert.equal(await readMandateIdentity({
      ...baseInput(), mandate_id: MANDATE_ID,
    }, readerOpts(mockRpc({}))), null);
    const withImpl = await readMandateIdentity({
      ...baseInput(), contract: MANDATE, mandate_id: MANDATE_ID, impl: MANDATE,
    }, readerOpts(mockRpc({ mandate: { payer: PAYER } })));
    assert.equal(withImpl.source.impl, MANDATE);
    const viaSubject = await readMandateIdentity({
      ...baseInput(), contract: MANDATE, subject_id: MANDATE_ID,
    }, readerOpts(mockRpc({ mandate: { payer: PAYER } })));
    assert.equal(viaSubject.subject.id, MANDATE_ID);
  });

  test('runner binds signed subjects, releases concurrency, and parses env bounds', async () => {
    _resetIdentityRunnerForTest();
    const env = {
      CHIT_IDENTITY_ROWS_ENABLED: 'true',
      CHIT_IDENTITY_ROWS_DIR: sidecarDir,
      CHIT_IDENTITY_ERC8004_REGISTRY: REGISTRY,
      CHIT_IDENTITY_MANDATE_CONTRACT: MANDATE,
      CHIT_IDENTITY_POLICY_HASH: POLICY,
    };
    assert.equal(identityRowsEnabled({ CHIT_IDENTITY_ROWS_ENABLED: '1' }), true);
    assert.equal(identityRowsEnabled({ CHIT_IDENTITY_ROWS_ENABLED: 'TRUE' }), false);
    assert.equal(concurrencyOf({ CHIT_IDENTITY_CONCURRENCY: '8' }), 8);
    assert.equal(concurrencyOf({ CHIT_IDENTITY_CONCURRENCY: '9' }), 8);
    assert.equal(concurrencyOf({ CHIT_IDENTITY_CONCURRENCY: '1.5' }), 2);
    assert.equal(queueCapOf({ CHIT_IDENTITY_QUEUE_CAP: '256' }), 256);
    assert.equal(queueCapOf({ CHIT_IDENTITY_QUEUE_CAP: '257' }), 256);
    assert.equal(queueCapOf({ CHIT_IDENTITY_QUEUE_CAP: '-1' }), 32);
    assert.deepEqual(rpcUrlsOf({ CHIT_IDENTITY_RPC_URL: 'http://one' }), ['http://one']);
    assert.deepEqual(rpcUrlsOf({ BASE_RPC_URL: 'http://base' }), ['http://base']);
    assert.deepEqual(rpcUrlsOf({ SETTLEMENT_RPC_URL: 'http://settle' }), ['http://settle']);
    assert.deepEqual(rpcUrlsOf({}), []);
    assert.equal(identitySourcesConfigured({ CHIT_IDENTITY_MANDATE_CONTRACT: MANDATE }), true);

    const onlyAgent = holderReceipt({ erc8004_agent_id: undefined, agent_id: AGENT_8004 });
    assert.equal(signedErc8004AgentId(onlyAgent), null);
    assert.equal(signedErc8004AgentId(holderReceipt({ erc8004_agent_id: 7 })), '7');
    assert.equal(signedErc8004AgentId(holderReceipt({ erc8004_agent_id: '07' })), null);
    assert.equal(signedErc8004AgentId(holderReceipt({ erc8004_agent_id: -1 })), null);
    assert.equal(signedErc8004AgentId(holderReceipt({ erc8004_agent_id: 1.5 })), null);
    assert.equal(signedErc8004AgentId(holderReceipt({ erc8004_agent_id: Number.NaN })), null);
    assert.equal(signedMandateId(holderReceipt({ mandate_id: MANDATE_ID.toUpperCase().replace('0X', '0x') })), MANDATE_ID);
    assert.equal(signedMandateId(holderReceipt({ mandate_id: 'nope' })), null);
    assert.equal(signedErc8004AgentId({ task_id: TASK }), null);
    assert.equal(signedErc8004AgentId(null), null);
    assert.equal(signedMandateId(null), null);
    assert.equal(signedErc8004AgentId(undefined), null);

    let calls = 0;
    const skippedAgent = await runIdentityReads(onlyAgent, { agent_id: '8', task_id: TASK }, {
      env,
      erc8004AgentId: AGENT_8004,
      agent_id: AGENT_8004,
      mandateId: MANDATE_ID,
      rpcCall: async (method, params) => {
        calls += 1;
        return mockRpc({ wallet: PAYER, mandate: { payer: PAYER } })(method, params);
      },
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(skippedAgent.rows.some((row) => row.source.kind === 'erc8004_registry'), false);
    assert.equal(skippedAgent.rows.some((row) => row.source.kind === 'mandate_contract'), true);

    const overrideMandate = holderReceipt({ mandate_id: undefined });
    const skippedMandate = await runIdentityReads(overrideMandate, { agent_id: '8', task_id: TASK }, {
      env,
      mandateId: MANDATE_ID,
      mandate_id: MANDATE_ID,
      rpcCall: mockRpc({ wallet: PAYER, mandate: { payer: PAYER } }),
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(skippedMandate.rows.some((row) => row.source.kind === 'mandate_contract'), false);
    assert.equal(skippedMandate.rows.some((row) => row.source.kind === 'erc8004_registry'), true);

    const noPolicy = await runIdentityReads(holderReceipt(), { agent_id: '8', task_id: TASK }, {
      env: { ...env, CHIT_IDENTITY_POLICY_HASH: '' },
      rpcCall: mockRpc({}),
      sign: testSign,
    });
    assert.equal(noPolicy.skipped, true);

    const noRpc = await runIdentityReads(holderReceipt(), { agent_id: '8', task_id: TASK }, {
      env,
      sign: testSign,
    });
    assert.equal(noRpc.skipped, true);

    const throwingEntry = {};
    Object.defineProperty(throwingEntry, 'task_id', { get() { throw new Error('entry'); } });
    Object.defineProperty(throwingEntry, 'agent_id', { get() { throw new Error('agent'); } });
    const trappedEntry = await runIdentityReads(holderReceipt(), throwingEntry, {
      env,
      rpcCall: mockRpc({ wallet: PAYER, mandate: { payer: PAYER } }),
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(trappedEntry.ok, true);

    _resetIdentityRunnerForTest();
    const boom = scheduleIdentityReads(holderReceipt(), { agent_id: 5, task_id: TASK }, {
      env: { ...env, CHIT_IDENTITY_CONCURRENCY: '1' },
      rpcCall: async () => { throw new Error('reader boom'); },
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(boom.scheduled, true);
    await _drainIdentityRunnerForTest(2000);
    assert.equal(identityRunnerStats().active, 0);

    const throwingReceipt = {};
    Object.defineProperty(throwingReceipt, 'task_id', { get() { throw new Error('receipt'); } });
    const scheduledThrow = scheduleIdentityReads(throwingReceipt, null, {
      env,
      rpcCall: mockRpc({}),
    });
    assert.equal(typeof scheduledThrow.scheduled, 'boolean');
    await _drainIdentityRunnerForTest(1000);
    await _drainIdentityRunnerForTest(0);
    assert.equal(identityRunnerStats().queued, 0);
  });
});

describe('round 2 surviving mutant kills', () => {
  test('builder rejects non-string refs, extra keys, and tainted signing bodies', async () => {
    const receipt = holderReceipt();
    const numericRef = holderReceipt({
      payment: { rail: 'usdc', ref: 12, asset: USDC, gross_amount: '2000' },
    });
    assert.equal(paymentKeyFromReceipt(numericRef), null);
    const arrayReceipt = [];
    arrayReceipt.issuer_signature = receipt.issuer_signature;
    arrayReceipt.book_chain = receipt.book_chain;
    assert.equal(signedReceiptClaims(arrayReceipt), null);
    assert.equal(signedBookClaims(arrayReceipt), null);
    const arrayBook = { ...receipt, book_chain: [] };
    arrayBook.book_chain.issuer_signature = receipt.book_chain.issuer_signature;
    assert.equal(signedBookClaims(arrayBook), null);
    assert.equal(receiptJoinHash(holderReceipt({ task_id: 12 })), null);
    const badRow = {
      ...receipt,
      book_chain: {
        issuer_signature: {
          jws: signBytes(JSON.stringify({ task_id: TASK, row_hash: 'zz' }), 'chit402-book-seq+jwt'),
        },
      },
    };
    assert.equal(receiptJoinHash(badRow), null);
    assert.equal(settlementFromReceipt(holderReceipt({
      settlement: { block_number: true },
    })).block_number, null);
    assert.equal(settlementFromReceipt(holderReceipt({
      settlement: { block_number: 'nope' },
    })).block_number, null);
    assert.equal(paymentKeyFromReceipt(holderReceipt({
      payment: 'usdc',
    })), null);
    assert.equal(paymentKeyFromReceipt(holderReceipt({
      caller_binding: 'payer',
    })), null);
    assert.equal(paymentKeyFromReceipt(holderReceipt({
      auth_nonce: 12,
    })).auth_nonce, null);

    const shaped = validRowInput();
    assert.equal(buildIdentityRowBody({
      ...shaped,
      source: { ...shaped.source, extra: true },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      subject: { ...shaped.subject, extra: true },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      subject: {
        ...shaped.subject,
        payer_link: { ...shaped.subject.payer_link, extra: true },
      },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      read_position: { ...shaped.read_position, extra: true },
    }), null);
    assert.equal(buildIdentityRowBody({
      ...shaped,
      freshness: 'settlement_position',
    }).freshness.reference, 'settlement_position');
    const body = buildIdentityRowBody(shaped);
    const tainted = { ...body, row_hash: 'ab'.repeat(32), signature: { alg: 'ES256' } };
    assert.equal(identityRowSigningBytes(tainted), identityRowSigningBytes(body));
    assert.equal(identityRowSigningBytes(tainted).includes('row_hash'), false);
    assert.equal(await sealIdentityRow('body'), null);
    assert.equal(await sealIdentityRow(12), null);
    const headerArr = `${Buffer.from('[]').toString('base64url')}.${receipt.issuer_signature.jws.split('.')[1]}.sig`;
    assert.equal(signedReceiptClaims({ issuer_signature: { jws: `${headerArr}.x` } }), null);
    const payloadArr = `${receipt.issuer_signature.jws.split('.')[0]}.${Buffer.from('[]').toString('base64url')}.sig`;
    assert.equal(signedReceiptClaims({ issuer_signature: { jws: payloadArr } }), null);
    assert.equal(utcSecond({ toString() { return ISSUED; } }), false);
    assert.equal(utcSecond('2026-06-01 00:00:00Z'), false);
  });

  test('rpc abort codes, text bodies, and error objects stay fail closed', async () => {
    for (const err of [
      Object.assign(new Error('timeout'), { name: 'TimeoutError' }),
      Object.assign(new Error('abort'), { code: 'ABORT_ERR' }),
      Object.assign(new Error('rpc'), { code: 'rpc_timeout' }),
      'plain-failure',
    ]) {
      const out = await identityRpcCall({
        method: 'eth_chainId',
        rpcCall: async () => { throw err; },
      });
      assert.equal(out.ok, false);
      if (err === 'plain-failure') assert.equal(out.reason, 'source_down');
      else assert.equal(out.reason, 'source_timeout');
    }

    const textOk = await identityRpcCall({
      url: 'http://127.0.0.1:9',
      method: 'eth_chainId',
      timeoutMs: 300,
      fetchImpl: async (_url, init) => {
        const sent = JSON.parse(init.body);
        return {
          ok: true,
          body: null,
          text: async () => JSON.stringify({ jsonrpc: '2.0', id: sent.id, result: '0x2105' }),
        };
      },
    });
    assert.equal(textOk.ok, true);
    assert.equal(textOk.result, '0x2105');

    const noMessage = await identityRpcCall({
      url: 'http://127.0.0.1:9',
      method: 'eth_call',
      fetchImpl: async (_url, init) => {
        const sent = JSON.parse(init.body);
        return {
          ok: true,
          body: null,
          text: async () => JSON.stringify({ jsonrpc: '2.0', id: sent.id, error: { code: 3 } }),
        };
      },
    });
    assert.equal(noMessage.ok, false);
    assert.equal(noMessage.reason, 'source_down');
    assert.equal(noMessage.reverted, undefined);

    const stringError = await identityRpcCall({
      url: 'http://127.0.0.1:9',
      method: 'eth_call',
      fetchImpl: async (_url, init) => {
        const sent = JSON.parse(init.body);
        return {
          ok: true,
          body: null,
          text: async () => JSON.stringify({
            jsonrpc: '2.0',
            id: sent.id,
            error: 'execution reverted',
          }),
        };
      },
    });
    assert.equal(stringError.reverted, true);

    const badTx = await resolveSettlementBlock({ rpcCall: mockRpc({}) }, '0x1234');
    assert.equal(badTx.ok, false);
    assert.equal(badTx.block, null);
    assert.equal(decodeBoolWord(`0x${'00'.repeat(32)}ff`, 0), false);
    assert.equal(decodeBoolWord(`0x${'00'.repeat(31)}`, 0), null);
    assert.equal(decodeUintWord('0xzz', 0), null);
    assert.equal(decodeUintWord(12, 0), null);

    const fetched = await identityRpcCallAll(['http://127.0.0.1:9'], 'eth_chainId', [], {
      fetchImpl: async (_url, init) => {
        const sent = JSON.parse(init.body);
        return {
          ok: true,
          body: null,
          text: async () => JSON.stringify({ jsonrpc: '2.0', id: sent.id, result: '0x2105' }),
        };
      },
    });
    assert.equal(fetched.ok, true);
    assert.equal(fetched.result, '0x2105');

    const viaFetch = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), {
      rpcUrls: ['http://127.0.0.1:9'],
      timeoutMs: 300,
      fetch: async (_url, init) => {
        const sent = JSON.parse(init.body);
        let result = '0x2105';
        if (sent.method === 'eth_getTransactionReceipt') result = txReceipt();
        else if (sent.method === 'eth_getBlockByHash') result = blockResult();
        else if (sent.method === 'eth_call') result = addrWord(PAYER);
        return {
          ok: true,
          body: null,
          text: async () => JSON.stringify({ jsonrpc: '2.0', id: sent.id, result }),
        };
      },
    });
    assert.equal(viaFetch.verdict, 'holds');
  });

  test('readers use receipt fallbacks and evidence flags change the digest', async () => {
    const receipt = holderReceipt();
    const fromReceipt = await readErc8004Identity({
      receipt,
      registry: REGISTRY,
      agent_id: AGENT_8004,
      policy_hash: POLICY,
      issued_at: ISSUED,
    }, readerOpts(mockRpc({ wallet: PAYER, owner: PAYER })));
    assert.equal(fromReceipt.verdict, 'holds');
    const mandateFromReceipt = await readMandateIdentity({
      receipt,
      contract: MANDATE,
      mandate_id: MANDATE_ID,
      policy_hash: POLICY,
      issued_at: ISSUED,
    }, readerOpts(mockRpc({ mandate: { payer: PAYER } })));
    assert.equal(mandateFromReceipt.verdict, 'holds');

    const keyOnly = await observeErc8004({
      payment_key: paymentKeyFromReceipt(receipt),
      registry: REGISTRY,
      agent_id: AGENT_8004,
    }, readerOpts(mockRpc({ wallet: PAYER, owner: PAYER })));
    assert.equal(keyOnly.verdict, 'holds');
    const optsRegistry = await observeErc8004({
      settled_payer: PAYER,
      agent_id: AGENT_8004,
      tx_ref: TX,
    }, readerOpts(mockRpc({ wallet: PAYER, owner: PAYER }), { registry: REGISTRY }));
    assert.equal(optsRegistry.verdict, 'holds');
    const optsContract = await observeMandate({
      settled_payer: PAYER,
      mandate_id: MANDATE_ID,
      tx_ref: TX,
    }, readerOpts(mockRpc({ mandate: { payer: PAYER } }), { contract: MANDATE }));
    assert.equal(optsContract.verdict, 'holds');
    const payerOnlyKey = await observeErc8004({
      payment_key: { payer: PAYER, tx_ref: TX },
      registry: REGISTRY,
      agent_id: 7,
    }, readerOpts(mockRpc({ wallet: PAYER, owner: PAYER })));
    assert.equal(payerOnlyKey.verdict, 'holds');
    const mandatePayerOnly = await observeMandate({
      payment_key: { payer: PAYER, tx_ref: TX },
      contract: MANDATE,
      mandate_id: MANDATE_ID.slice(2),
    }, readerOpts(mockRpc({ mandate: { payer: PAYER } })));
    assert.equal(mandatePayerOnly.verdict, 'holds');
    const mandateKeyOnly = await observeMandate({
      payment_key: paymentKeyFromReceipt(receipt),
      contract: MANDATE,
      mandate_id: MANDATE_ID,
    }, readerOpts(mockRpc({ mandate: { payer: PAYER } })));
    assert.equal(mandateKeyOnly.verdict, 'holds');

    const reverted = await localServer(async (req, res) => {
      const body = await readJson(req);
      res.setHeader('content-type', 'application/json');
      if (body.method === 'eth_chainId') return res.end(rpcOk(body.id, '0x2105'));
      if (body.method === 'eth_getTransactionReceipt') return res.end(rpcOk(body.id, txReceipt()));
      if (body.method === 'eth_getBlockByHash') return res.end(rpcOk(body.id, blockResult()));
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: 3, message: 'execution reverted' } }));
    });
    try {
      const ownerRevert = await observeErc8004(observeBase({
        registry: REGISTRY, agent_id: AGENT_8004,
      }), { rpcUrls: [reverted.url], timeoutMs: 400 });
      const ownerMalformed = await observeErc8004(observeBase({
        registry: REGISTRY, agent_id: AGENT_8004,
      }), readerOpts(mockRpc({ ownerRaw: '0x1234' })));
      assert.equal(ownerRevert.reason, 'registration_absent');
      assert.equal(ownerMalformed.reason, 'source_down');
      assert.notEqual(ownerRevert.evidence.digest, ownerMalformed.evidence.digest);

      const mandateRevert = await observeMandate(observeBase({
        contract: MANDATE, mandate_id: MANDATE_ID,
      }), { rpcUrls: [reverted.url], timeoutMs: 400 });
      const mandateMalformed = await observeMandate(observeBase({
        contract: MANDATE, mandate_id: MANDATE_ID,
      }), readerOpts(mockRpc({ mandateRaw: '0x1234' })));
      assert.equal(mandateRevert.reason, 'registration_absent');
      assert.equal(mandateMalformed.reason, 'source_down');
      assert.notEqual(mandateRevert.evidence.digest, mandateMalformed.evidence.digest);
      assert.equal(mandateMalformed.evidence.digest, evidenceDigest({ kind: 'mandate_contract', malformed: true }));
      assert.equal(mandateRevert.evidence.digest, evidenceDigest({ kind: 'mandate_contract', reverted: true }));
    } finally {
      await reverted.close();
    }

    const held = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), readerOpts(mockRpc({ wallet: PAYER, owner: PAYER })));
    const zeroWallet = await observeErc8004(observeBase({
      registry: REGISTRY, agent_id: AGENT_8004,
    }), readerOpts(mockRpc({ wallet: ZERO_EVM_ADDRESS, owner: PAYER })));
    assert.equal(held.verdict, 'holds');
    assert.notEqual(held.evidence.digest, zeroWallet.evidence.digest);
    assert.equal(held.evidence.digest, evidenceDigest({
      kind: 'erc8004_registry',
      block_number: BLOCK,
      block_hash: BLOCK_HASH,
      owner: PAYER,
      wallet: PAYER,
    }));
    assert.equal(zeroWallet.evidence.digest, evidenceDigest({
      kind: 'erc8004_registry',
      block_number: BLOCK,
      block_hash: BLOCK_HASH,
      owner: PAYER,
      wallet: null,
    }));
  });

  test('runner source selection and drain timeout stay bounded', async () => {
    _resetIdentityRunnerForTest();
    const receipt = holderReceipt();
    const ercOnly = await runIdentityReads(receipt, { agent_id: '21', task_id: TASK }, {
      env: {
        CHIT_IDENTITY_ROWS_ENABLED: 'true',
        CHIT_IDENTITY_ROWS_DIR: sidecarDir,
        CHIT_IDENTITY_ERC8004_REGISTRY: REGISTRY,
        CHIT_IDENTITY_POLICY_HASH: POLICY,
      },
      rpcCall: mockRpc({ wallet: PAYER, owner: PAYER }),
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(ercOnly.rows.length, 1);
    assert.equal(ercOnly.rows[0].source.kind, 'erc8004_registry');

    const optsRegistryRun = await runIdentityReads(receipt, { agent_id: '25', task_id: TASK }, {
      env: {
        CHIT_IDENTITY_ROWS_ENABLED: 'true',
        CHIT_IDENTITY_ROWS_DIR: sidecarDir,
        CHIT_IDENTITY_MANDATE_CONTRACT: MANDATE,
        CHIT_IDENTITY_POLICY_HASH: POLICY,
      },
      registry: REGISTRY,
      rpcCall: mockRpc({ wallet: PAYER, owner: PAYER }),
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(optsRegistryRun.rows.some((row) => row.source.kind === 'erc8004_registry'), true);
    assert.equal(optsRegistryRun.rows.length, 2);

    const mandateOnly = await runIdentityReads(receipt, { agent_id: '22', task_id: TASK }, {
      env: {
        CHIT_IDENTITY_ROWS_ENABLED: 'true',
        CHIT_IDENTITY_ROWS_DIR: sidecarDir,
        CHIT_IDENTITY_MANDATE_CONTRACT: MANDATE,
        CHIT_IDENTITY_POLICY_HASH: POLICY,
      },
      rpcCall: mockRpc({ mandate: { payer: PAYER } }),
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(mandateOnly.rows.length, 1);
    assert.equal(mandateOnly.rows[0].source.kind, 'mandate_contract');

    const missingSubject = holderReceipt({ erc8004_agent_id: undefined, mandate_id: undefined });
    let methods = [];
    const skipped = await runIdentityReads(missingSubject, { agent_id: '23', task_id: TASK }, {
      env: {
        CHIT_IDENTITY_ROWS_ENABLED: 'true',
        CHIT_IDENTITY_ROWS_DIR: sidecarDir,
        CHIT_IDENTITY_ERC8004_REGISTRY: REGISTRY,
        CHIT_IDENTITY_MANDATE_CONTRACT: MANDATE,
        CHIT_IDENTITY_POLICY_HASH: POLICY,
      },
      rpcCall: async (method, params) => {
        methods.push(method);
        return mockRpc({ wallet: PAYER, mandate: { payer: PAYER } })(method, params);
      },
      sign: testSign,
      dir: sidecarDir,
    });
    assert.equal(skipped.rows.length, 0);
    assert.equal(methods.length, 0);

    _resetIdentityRunnerForTest();
    const hang = async (_m, _p, ctx) => {
      await new Promise((_, reject) => {
        ctx.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };
    scheduleIdentityReads(receipt, { agent_id: 24, task_id: TASK }, {
      env: {
        CHIT_IDENTITY_ROWS_ENABLED: 'true',
        CHIT_IDENTITY_ROWS_DIR: sidecarDir,
        CHIT_IDENTITY_ERC8004_REGISTRY: REGISTRY,
        CHIT_IDENTITY_POLICY_HASH: POLICY,
        CHIT_IDENTITY_CONCURRENCY: '1',
      },
      rpcCall: hang,
      timeoutMs: 200,
      sign: testSign,
      dir: sidecarDir,
    });
    const started = Date.now();
    await _drainIdentityRunnerForTest(30);
    assert.ok(Date.now() - started < 120);
    assert.equal(identityRunnerStats().active > 0, true);
    await _drainIdentityRunnerForTest(2000);
    assert.equal(identityRunnerStats().active, 0);
  });

  test('divergent RPC reverts are rpc_disagreement in either URL order', async () => {
    async function rpcNode(ethCall) {
      return localServer(async (req, res) => {
        const body = await readJson(req);
        res.setHeader('content-type', 'application/json');
        if (body.method === 'eth_chainId') return res.end(rpcOk(body.id, '0x2105'));
        if (body.method === 'eth_getTransactionReceipt') return res.end(rpcOk(body.id, txReceipt()));
        if (body.method === 'eth_getBlockByHash') return res.end(rpcOk(body.id, blockResult()));
        if (body.method === 'eth_call') return ethCall(body, res);
        res.end(rpcOk(body.id, null));
      });
    }
    const stateNode = await rpcNode((body, res) => {
      const data = String(body.params?.[0]?.data || '');
      if (data.startsWith(registryIface.getFunction('ownerOf').selector)) {
        return res.end(rpcOk(body.id, addrWord(PAYER)));
      }
      if (data.startsWith(registryIface.getFunction('getAgentWallet').selector)) {
        return res.end(rpcOk(body.id, addrWord(PAYER)));
      }
      if (data.startsWith(mandateIface.getFunction('getMandate').selector)) {
        return res.end(rpcOk(body.id, encodeMandate({ payer: PAYER })));
      }
      return res.end(rpcOk(body.id, '0x'));
    });
    const revertNode = await rpcNode((body, res) => {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: 3, message: 'execution reverted' } }));
    });
    try {
      for (const urls of [[revertNode.url, stateNode.url], [stateNode.url, revertNode.url]]) {
        const registry = await observeErc8004(observeBase({
          registry: REGISTRY, agent_id: AGENT_8004,
        }), { rpcUrls: urls, timeoutMs: 400 });
        assert.equal(registry.verdict, 'unverified', JSON.stringify(registry));
        assert.equal(registry.reason, 'rpc_disagreement');
        const mandate = await observeMandate(observeBase({
          contract: MANDATE, mandate_id: MANDATE_ID,
        }), { rpcUrls: urls, timeoutMs: 400 });
        assert.equal(mandate.verdict, 'unverified', JSON.stringify(mandate));
        assert.equal(mandate.reason, 'rpc_disagreement');
      }
      const bothRevert = await observeErc8004(observeBase({
        registry: REGISTRY, agent_id: AGENT_8004,
      }), { rpcUrls: [revertNode.url, revertNode.url], timeoutMs: 400 });
      assert.equal(bothRevert.verdict, 'fails');
      assert.equal(bothRevert.reason, 'registration_absent');
      const splitCall = await identityRpcCallAll(
        [revertNode.url, stateNode.url],
        'eth_call',
        [{ to: REGISTRY, data: registryIface.encodeFunctionData('ownerOf', [AGENT_8004]) }, { blockHash: BLOCK_HASH }],
        { timeoutMs: 400 },
      );
      assert.equal(splitCall.ok, false);
      assert.equal(splitCall.reason, 'rpc_disagreement');
      assert.equal(splitCall.reverted, undefined);
    } finally {
      await stateNode.close();
      await revertNode.close();
    }
  });

  test('mixed RPC failures across URLs are rpc_disagreement', async () => {
    async function rpcNode(handler) {
      return localServer(async (req, res) => {
        const body = await readJson(req);
        res.setHeader('content-type', 'application/json');
        if (body.method === 'eth_chainId') return res.end(rpcOk(body.id, '0x2105'));
        if (body.method === 'eth_getTransactionReceipt') return res.end(rpcOk(body.id, txReceipt()));
        if (body.method === 'eth_getBlockByHash') return res.end(rpcOk(body.id, blockResult()));
        if (body.method === 'eth_call') return handler(body, res, req);
        res.end(rpcOk(body.id, null));
      });
    }
    const okNode = await rpcNode((body, res) => {
      res.end(rpcOk(body.id, addrWord(PAYER)));
    });
    const revertNode = await rpcNode((body, res) => {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: 3, message: 'execution reverted' } }));
    });
    const downNode = await localServer((_req, res) => {
      res.statusCode = 503;
      res.end('no');
    });
    const hangNode = await localServer(() => {});
    const resetNode = await localServer((req) => {
      req.socket.destroy();
    });
    const call = (urls, timeoutMs = 250) => identityRpcCallAll(
      urls,
      'eth_call',
      [{ to: REGISTRY, data: registryIface.encodeFunctionData('ownerOf', [AGENT_8004]) }, { blockHash: BLOCK_HASH }],
      { timeoutMs },
    );
    try {
      for (const urls of [
        [revertNode.url, hangNode.url],
        [hangNode.url, revertNode.url],
        [revertNode.url, downNode.url],
        [downNode.url, revertNode.url],
        [revertNode.url, resetNode.url],
        [resetNode.url, revertNode.url],
      ]) {
        const mixed = await call(urls, 80);
        assert.equal(mixed.ok, false, JSON.stringify(mixed));
        assert.equal(mixed.reason, 'rpc_disagreement', JSON.stringify({ urls, mixed }));
        assert.equal(mixed.reverted, undefined);
      }
      for (const urls of [
        [okNode.url, hangNode.url],
        [hangNode.url, okNode.url],
        [okNode.url, downNode.url],
        [downNode.url, okNode.url],
        [okNode.url, resetNode.url],
        [resetNode.url, okNode.url],
      ]) {
        const mixed = await call(urls, 80);
        assert.equal(mixed.ok, false, JSON.stringify(mixed));
        assert.equal(mixed.reason, 'rpc_disagreement', JSON.stringify({ urls, mixed }));
      }
      const timeoutAndDown = await call([hangNode.url, downNode.url], 80);
      assert.equal(timeoutAndDown.reason, 'rpc_disagreement');
      const bothDown = await call([downNode.url, downNode.url], 250);
      assert.equal(bothDown.ok, false);
      assert.equal(bothDown.reason, 'source_down');
      const bothRevert = await call([revertNode.url, revertNode.url], 250);
      assert.equal(bothRevert.ok, false);
      assert.equal(bothRevert.reverted, true);
      const registry = await observeErc8004(observeBase({
        registry: REGISTRY, agent_id: AGENT_8004,
      }), { rpcUrls: [revertNode.url, downNode.url], timeoutMs: 250 });
      assert.equal(registry.verdict, 'unverified', JSON.stringify(registry));
      assert.equal(registry.reason, 'rpc_disagreement');
    } finally {
      await okNode.close();
      await revertNode.close();
      await downNode.close();
      await hangNode.close();
      await resetNode.close();
    }
  });
});



