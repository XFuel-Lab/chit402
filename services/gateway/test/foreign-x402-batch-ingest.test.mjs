/**
 * Batched foreign x402 ingest: Base auth_nonce, Solana instruction indices,
 * and fail-closed spend-key / verification branches.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { ethers } from 'ethers';

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_ENABLED = 'true';
process.env.X402_METER_V1 = 'true';
process.env.X402_PAY_TO = '0xBasetreasury';
process.env.X402_NETWORK = 'base';
process.env.TASK_STORE_PERSIST = 'false';
process.env.NODE_ENV = 'test';

const { AgentRegistry } = await import('../src/agent-registry.js');
const { UsageSettledLedger, instructionSpendKey } = await import('../src/usage-settled.js');
const {
  ingestForeignX402,
  parseForeignAuthNonce,
  parseSafeIndex,
  parseForeignSpend,
  buildOnChainVerify,
  resolveForeignIngestVerify,
  setForeignIngestVerifyForTests,
  instructionSpendKey: ingestInstructionSpendKey,
} = await import('../src/foreign-x402-ingest.js');
const {
  confirmForeignSolanaTransfer,
  buildSolanaForeignVerify,
  spoofedTokenAccounts,
  solanaAccountKeys,
  solanaFeePayer,
  solanaUsdcMint,
  isSafeIndex,
} = await import('../src/foreign-solana-verify.js');

const WALLET_A = '0x1111111111111111111111111111111111111111';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const RELAYER = '0x3333333333333333333333333333333333333333';
const N1 = `0x${'11'.repeat(32)}`;
const N2 = `0x${'22'.repeat(32)}`;
const TX = `0x${'ab'.repeat(32)}`;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const AUTH_USED = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';
const pad = (a) => ethers.zeroPadValue(a, 32);

const SOL_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_PAYER = 'SoLPayer1111111111111111111111111111111111';
const SOL_PAYEE = 'SoLPayee1111111111111111111111111111111111';
const SOL_FEE = 'SoLFeePayer11111111111111111111111111111111';
const SOL_SRC = 'SoLSource111111111111111111111111111111111';
const SOL_DST = 'SoLDest11111111111111111111111111111111111';
const SOL_SRC_B = 'SoLSourceB11111111111111111111111111111111';
const SOL_DST_B = 'SoLDestB1111111111111111111111111111111111';
const SOL_SIG = '99eUso3aSbE9tqGSTXzo3TLfKb9RkMTURrHKQ1K7Zh3BbeqPevr5E1iCbpTjqHuTFLtfxTTD5ekfVuZFzQyEQf8';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

function setupDeps(wallet = WALLET_A) {
  const registry = new AgentRegistry();
  const ledger = new UsageSettledLedger();
  const identity = registry.allocate({ taskId: 'initial' });
  if (wallet) registry.bindWallet(identity.agent_id, { agentWallet: wallet });
  return { registry, ledger, identity };
}

function ingestBody(over = {}) {
  return {
    payment_required: {
      resource: 'https://shop.example/v1/infer',
      amount: over.amount || '10000',
      payTo: over.payTo || PAY_TO,
    },
    payment_response: {
      tx: over.tx || TX,
      payer: over.payer || WALLET_A,
      network: over.network || 'base',
      ...(over.auth_nonce ? { auth_nonce: over.auth_nonce } : {}),
      ...(over.instruction_index != null ? { instruction_index: over.instruction_index } : {}),
      ...(over.inner_instruction_index != null ? { inner_instruction_index: over.inner_instruction_index } : {}),
    },
    session: over.session,
  };
}

function authLog(authorizer, nonce, logIndex) {
  return {
    address: USDC,
    topics: [AUTH_USED, pad(authorizer), pad(nonce)],
    data: '0x',
    logIndex,
  };
}

function transferLog(from, to, value, logIndex) {
  return {
    address: USDC,
    topics: [TRANSFER, pad(from), pad(to)],
    data: ethers.toBeHex(value, 32),
    logIndex,
  };
}

function tokenBalance(accountIndex, owner, amount, mint = SOL_MINT) {
  return {
    accountIndex,
    mint,
    owner,
    uiTokenAmount: { amount: String(amount), decimals: 6 },
  };
}

function transferIx(source, destination, amount, mint = SOL_MINT) {
  return {
    program: 'spl-token',
    programId: TOKEN_PROGRAM,
    parsed: {
      type: 'transferChecked',
      info: {
        source,
        destination,
        mint,
        tokenAmount: { amount: String(amount), decimals: 6 },
        authority: SOL_PAYER,
      },
    },
  };
}

function solTx({
  instructions,
  innerInstructions = [],
  pre,
  post,
  keys,
  err = null,
  signatures = [SOL_SIG],
} = {}) {
  return {
    meta: {
      err,
      preTokenBalances: pre,
      postTokenBalances: post,
      innerInstructions,
    },
    transaction: {
      signatures,
      message: {
        accountKeys: keys.map((pubkey) => ({ pubkey })),
        instructions,
      },
    },
  };
}

test('parseForeignAuthNonce accepts canonical and uppercase, rejects malformed', () => {
  assert.deepEqual(parseForeignAuthNonce(null), { ok: true, nonce: null });
  assert.deepEqual(parseForeignAuthNonce(''), { ok: true, nonce: null });
  assert.equal(parseForeignAuthNonce(N1).nonce, N1);
  assert.equal(parseForeignAuthNonce(`0x${'11'.repeat(32).toUpperCase()}`).nonce, N1);
  assert.equal(parseForeignAuthNonce('0x1234').ok, false);
  assert.equal(parseForeignAuthNonce('11'.repeat(32)).ok, false);
  assert.equal(parseForeignAuthNonce(12).ok, false);
  assert.equal(parseForeignAuthNonce(`0x${'zz'.repeat(32)}`).ok, false);
});

test('parseSafeIndex rejects negative, fractional, string, and unsafe integers', () => {
  assert.equal(parseSafeIndex(null).index, null);
  assert.equal(parseSafeIndex(0).index, 0);
  assert.equal(parseSafeIndex(3).index, 3);
  assert.equal(parseSafeIndex(-1).ok, false);
  assert.equal(parseSafeIndex(1.5).ok, false);
  assert.equal(parseSafeIndex('1').ok, false);
  assert.equal(parseSafeIndex(Number.MAX_SAFE_INTEGER + 1).ok, false);
  assert.equal(parseSafeIndex(NaN).ok, false);
  assert.equal(parseSafeIndex(undefined, { required: true }).ok, false);
});

test('parseForeignSpend fail-closes combined nonce+index and inner without outer', () => {
  const both = parseForeignSpend({ auth_nonce: N1, instruction_index: 1 }, {});
  assert.equal(both.ok, false);
  const innerOnly = parseForeignSpend({ inner_instruction_index: 0 }, {});
  assert.equal(innerOnly.ok, false);
  const ok = parseForeignSpend({}, { auth_nonce: N1 });
  assert.equal(ok.authNonce, N1);
  assert.equal(ok.spendKey, N1);
  const ix = parseForeignSpend({ instruction_index: 2, inner_instruction_index: 1 }, {});
  assert.equal(ix.spendKey, 'ix:2:1');
  assert.equal(instructionSpendKey(2, 1), 'ix:2:1');
  assert.equal(instructionSpendKey(2), 'ix:2');
  assert.equal(instructionSpendKey(-1), null);
  assert.equal(instructionSpendKey(1.5), null);
  assert.equal(instructionSpendKey('1'), null);
  assert.equal(instructionSpendKey(2, 1.5), null);
  assert.equal(instructionSpendKey(2, '1'), null);
  assert.equal(instructionSpendKey(2, ''), 'ix:2');
  assert.equal(ingestInstructionSpendKey(1.5), null);
  assert.equal(ingestInstructionSpendKey('1'), null);
  assert.equal(ingestInstructionSpendKey(2, 1.5), null);
  assert.equal(ingestInstructionSpendKey(2, '1'), null);
  assert.equal(ingestInstructionSpendKey(0, 0), 'ix:0:0');
  assert.equal(ingestInstructionSpendKey(-1), null);
  assert.equal(ingestInstructionSpendKey(1, -1), null);
});

test('malformed auth_nonce is 400 before verify', async () => {
  const { registry, ledger, identity } = setupDeps();
  const result = await ingestForeignX402({
    ...ingestBody({ session: identity.session }),
    payment_response: { tx: TX, payer: WALLET_A, network: 'base', auth_nonce: '0xdead' },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session,
    verify: async () => ({ valid: true, payer: WALLET_A }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(result.error, 'invalid_auth_nonce');
  assert.equal(ledger.entries.length, 0);
});

test('malformed instruction_index is 400 before verify', async () => {
  const { registry, ledger, identity } = setupDeps('SoLPayer1111111111111111111111111111111111');
  const result = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/x', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: -1,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session,
    verify: async () => ({ valid: true, payer: SOL_PAYER }),
  });
  assert.equal(result.status, 400);
  assert.equal(result.error, 'invalid_instruction_index');
});

test('two Base receipts share a tx when auth_nonce differs; replay of one nonce is 409', async () => {
  const { registry, ledger, identity } = setupDeps();
  const verify = async (args) => ({
    valid: true, payer: args.payer, feePayer: RELAYER, verifiedAmount: '10000',
  });
  const first = await ingestForeignX402(ingestBody({ session: identity.session, auth_nonce: N1 }), {
    ledger, registry, agentId: identity.agent_id, session: identity.session,
    verify: async (args) => ({ ...(await verify(args)), logIndex: 11 }),
  });
  const second = await ingestForeignX402(ingestBody({ session: identity.session, auth_nonce: N2 }), {
    ledger, registry, agentId: identity.agent_id, session: identity.session,
    verify: async (args) => ({ ...(await verify(args)), logIndex: 13 }),
  });
  assert.equal(first.ok, true, first.message);
  assert.equal(second.ok, true, second.message);
  assert.equal(ledger.entries.length, 2);
  assert.equal(ledger.entries[0].auth_nonce, N1);
  assert.equal(ledger.entries[1].auth_nonce, N2);
  assert.equal(ledger.entries[0].receipt_snapshot.payment.auth_nonce, N1);
  assert.equal(first.body.payment.auth_nonce, N1);
  assert.equal(ledger.byRef.has(`base:${TX}#11`), false);
  assert.equal(ledger.byRef.has(`base:${TX}#13`), false);

  const replay = await ingestForeignX402(ingestBody({ session: identity.session, auth_nonce: N1 }), {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  assert.equal(replay.status, 409);
  assert.equal(replay.error, 'duplicate_ref');
  const replaySecond = await ingestForeignX402(ingestBody({ session: identity.session, auth_nonce: N2 }), {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  assert.equal(replaySecond.status, 409);
  assert.equal(ledger.findByRef(`base:${TX}`, N2)?.auth_nonce, N2);
  assert.equal(ledger.findByRef(`base:${TX}`, `0x${'33'.repeat(32)}`), null);

  const mixed = setupDeps();
  const mixedTx = `0x${'AB'.repeat(32)}`;
  const mixedFirst = await ingestForeignX402(ingestBody({
    session: mixed.identity.session, tx: mixedTx, auth_nonce: N1,
  }), {
    ledger: mixed.ledger, registry: mixed.registry, agentId: mixed.identity.agent_id,
    session: mixed.identity.session, verify,
  });
  const mixedSecond = await ingestForeignX402(ingestBody({
    session: mixed.identity.session, tx: mixedTx, auth_nonce: N2,
  }), {
    ledger: mixed.ledger, registry: mixed.registry, agentId: mixed.identity.agent_id,
    session: mixed.identity.session, verify,
  });
  assert.equal(mixedFirst.ok, true, mixedFirst.message);
  assert.equal(mixedSecond.ok, true, mixedSecond.message);
  assert.equal(mixed.ledger.findByRef(`base:${mixedTx.toLowerCase()}`, N2)?.auth_nonce, N2);
  assert.equal(mixed.ledger.findByRef(`base:${mixedTx}`, N1)?.auth_nonce, N1);
});

test('un-nonced ingest conflicts with a prior nonced sibling and the reverse', async () => {
  const a = setupDeps();
  const verify = async (args) => ({ valid: true, payer: args.payer });
  const nonced = await ingestForeignX402(ingestBody({ session: a.identity.session, auth_nonce: N1 }), {
    ledger: a.ledger, registry: a.registry, agentId: a.identity.agent_id, session: a.identity.session, verify,
  });
  assert.equal(nonced.ok, true);
  const bareAfter = await ingestForeignX402(ingestBody({ session: a.identity.session }), {
    ledger: a.ledger, registry: a.registry, agentId: a.identity.agent_id, session: a.identity.session, verify,
  });
  assert.equal(bareAfter.status, 409);

  const b = setupDeps();
  const bare = await ingestForeignX402(ingestBody({ session: b.identity.session, tx: `0x${'cd'.repeat(32)}` }), {
    ledger: b.ledger, registry: b.registry, agentId: b.identity.agent_id, session: b.identity.session, verify,
  });
  assert.equal(bare.ok, true);
  const noncedAfter = await ingestForeignX402(ingestBody({
    session: b.identity.session, tx: `0x${'cd'.repeat(32)}`, auth_nonce: N1,
  }), {
    ledger: b.ledger, registry: b.registry, agentId: b.identity.agent_id, session: b.identity.session, verify,
  });
  assert.equal(noncedAfter.status, 409);
});

test('single-payment foreign receipt without auth_nonce stays backward compatible', async () => {
  const { registry, ledger, identity } = setupDeps();
  const result = await ingestForeignX402(ingestBody({ session: identity.session }), {
    ledger, registry, agentId: identity.agent_id, session: identity.session,
    verify: async (args) => ({ valid: true, payer: args.payer, logIndex: 4 }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.body.payment.ref, `base:${TX}`);
  assert.equal(result.body.payment.auth_nonce, undefined);
  assert.equal(ledger.entries[0].auth_nonce, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(ledger.entries[0].receipt_snapshot.payment, 'auth_nonce'), false);
  assert.equal(ledger.byRef.get(`base:${TX}#4`)?.task_id, ledger.entries[0].task_id);
});

test('buildOnChainVerify pairs AuthorizationUsed with the following Transfer', async () => {
  const provider = {
    async getTransactionReceipt() {
      return {
        status: 1,
        blockNumber: 9,
        logs: [
          authLog(WALLET_A, N1, 10),
          transferLog(WALLET_A, PAY_TO, 10000n, 11),
          authLog(WALLET_A, N2, 12),
          transferLog(WALLET_A, PAY_TO, 10000n, 13),
        ],
      };
    },
    async getTransaction() {
      return { from: RELAYER };
    },
  };
  const verify = buildOnChainVerify(provider);
  const one = await verify({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base', authNonce: N1,
  });
  const two = await verify({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base', authNonce: N2,
  });
  assert.equal(one.valid, true, one.reason);
  assert.equal(two.valid, true, two.reason);
  assert.equal(one.authNonce, N1);
  assert.equal(one.feePayer, RELAYER.toLowerCase());
  const bare = await verify({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base',
  });
  assert.equal(bare.valid, false);
  assert.equal(bare.reason, 'ambiguous_transfers');
  assert.equal(one.logIndex, 11);
  assert.equal(two.logIndex, 13);
});

test('buildOnChainVerify fail-closes a missing nonce pair, underpay, and malformed nonce', async () => {
  const provider = {
    async getTransactionReceipt() {
      return {
        status: 1,
        blockNumber: 3,
        logs: [
          authLog(WALLET_A, N1, 0),
          transferLog(WALLET_A, PAY_TO, 500n, 1),
        ],
      };
    },
  };
  const verify = buildOnChainVerify(provider);
  const under = await verify({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base', authNonce: N1,
  });
  assert.equal(under.valid, false);
  assert.equal(under.reason, 'underpaid');
  const missing = await verify({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '100', network: 'base', authNonce: N2,
  });
  assert.equal(missing.valid, false);
  const bad = await verify({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '100', network: 'base', authNonce: '0x12',
  });
  assert.equal(bad.valid, false);
  assert.equal(bad.reason, 'malformed_auth_nonce');
  const bareNonce = await verify({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base',
    authNonce: '11'.repeat(32),
  });
  assert.equal(bareNonce.valid, false);
  assert.equal(bareNonce.reason, 'underpaid');
});

test('single-transfer Base verify without nonce still requires exactly one Transfer', async () => {
  const provider = {
    async getTransactionReceipt() {
      return {
        status: 1,
        blockNumber: 1,
        logs: [transferLog(WALLET_A, PAY_TO, 10000n, 0)],
      };
    },
  };
  const verify = buildOnChainVerify(provider);
  const ok = await verify({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base',
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.verifiedAmount, '10000');
});

function twoTransferSolTx() {
  return solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST, SOL_SRC_B, SOL_DST_B],
    instructions: [
      transferIx(SOL_SRC, SOL_DST, 5000),
      transferIx(SOL_SRC_B, SOL_DST_B, 7000),
    ],
    pre: [
      tokenBalance(1, SOL_PAYER, 20000),
      tokenBalance(2, SOL_PAYEE, 0),
      tokenBalance(3, SOL_PAYER, 20000),
      tokenBalance(4, SOL_PAYEE, 0),
    ],
    post: [
      tokenBalance(1, SOL_PAYER, 15000),
      tokenBalance(2, SOL_PAYEE, 5000),
      tokenBalance(3, SOL_PAYER, 13000),
      tokenBalance(4, SOL_PAYEE, 7000),
    ],
  });
}

test('Solana batched ingest accepts distinct instruction indices on one signature', async () => {
  const { registry, ledger, identity } = setupDeps(SOL_PAYER);
  const tx = twoTransferSolTx();
  const verify = buildSolanaForeignVerify({ rpcCall: async () => tx });
  const first = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: 0,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  const second = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/b', amount: '7000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: 1,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  assert.equal(first.ok, true, first.message);
  assert.equal(second.ok, true, second.message);
  assert.equal(first.body.payment.instruction_index, 0);
  assert.equal(second.body.payment.instruction_index, 1);
  assert.equal(ledger.entries.length, 2);
  assert.equal(ledger.entries[0].instruction_index, 0);
  assert.equal(ledger.entries[1].instruction_index, 1);
  assert.equal(ledger.findByRef(`solana:${SOL_SIG}`, 'ix:0')?.instruction_index, 0);
  assert.equal(ledger.findByRef(`solana:${SOL_SIG}`, 'ix:1')?.instruction_index, 1);
  assert.equal(ledger.entries[0].fee_payer, SOL_FEE);
  assert.equal(ledger.entries[0].payer, SOL_PAYER);
  assert.notEqual(ledger.entries[0].fee_payer, ledger.entries[0].payer);

  const replay = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: 0,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  assert.equal(replay.status, 409);
});

test('bare Solana signature conflicts with an indexed sibling', async () => {
  const { registry, ledger, identity } = setupDeps(SOL_PAYER);
  const verify = async (args) => ({ valid: true, payer: args.payer, feePayer: SOL_FEE });
  const indexed = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: 0,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  assert.equal(indexed.ok, true, indexed.message);
  const bare = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: { tx: SOL_SIG, payer: SOL_PAYER, network: 'solana' },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  assert.equal(bare.status, 409);

  const other = setupDeps(SOL_PAYER);
  const firstBare = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: { tx: SOL_SIG, payer: SOL_PAYER, network: 'solana' },
  }, {
    ledger: other.ledger, registry: other.registry, agentId: other.identity.agent_id, session: other.identity.session, verify,
  });
  assert.equal(firstBare.ok, true, firstBare.message);
  const indexedAfter = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: 0,
    },
  }, {
    ledger: other.ledger, registry: other.registry, agentId: other.identity.agent_id, session: other.identity.session, verify,
  });
  assert.equal(indexedAfter.status, 409);
});

test('single-transfer Solana ingest without indices stays valid', () => {
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const ok = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', network: 'solana',
  });
  assert.equal(ok.valid, true, ok.reason);
  assert.equal(ok.payer, SOL_PAYER);
  assert.equal(ok.feePayer, SOL_FEE);
  assert.equal(ok.verifiedAmount, '5000');
});

test('un-indexed Solana verify rejects two matching transfers as ambiguous', () => {
  const result = confirmForeignSolanaTransfer(twoTransferSolTx(), {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', network: 'solana',
  });
  assert.equal(result.valid, false);
  assert.equal(result.reason, 'ambiguous_transfers');
});

test('Solana index 1 then index 0 on one signature both ingest', async () => {
  const { registry, ledger, identity } = setupDeps(SOL_PAYER);
  const tx = twoTransferSolTx();
  const verify = buildSolanaForeignVerify({ rpcCall: async () => tx });
  const later = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/b', amount: '7000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: 1,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  const earlier = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: 0,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  assert.equal(later.ok, true, later.message);
  assert.equal(earlier.ok, true, earlier.message);
  assert.equal(earlier.body.payment.instruction_index, 0);
});

test('Solana indexed verify reads the targeted inner instruction', () => {
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', parsed: 'memo' }],
    innerInstructions: [{ index: 0, instructions: [transferIx(SOL_SRC, SOL_DST, 5000)] }],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const ok = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG,
    payer: SOL_PAYER,
    payTo: SOL_PAYEE,
    amount: '5000',
    network: 'solana',
    instructionIndex: 0,
    innerInstructionIndex: 0,
  });
  assert.equal(ok.valid, true, ok.reason);
  const missing = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG,
    payer: SOL_PAYER,
    payTo: SOL_PAYEE,
    amount: '5000',
    network: 'solana',
    instructionIndex: 0,
    innerInstructionIndex: 3,
  });
  assert.equal(missing.valid, false);
  assert.equal(missing.reason, 'inner_instruction_index_out_of_range');
});

test('Solana verify rejects out-of-range index, signature mismatch, revert, and underpay', () => {
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 1000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 8000), tokenBalance(2, SOL_PAYEE, 1000)],
  });
  const oor = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '1000',
    instructionIndex: 9,
  });
  assert.equal(oor.valid, false);
  assert.equal(oor.reason, 'instruction_index_out_of_range');
  const mismatch = confirmForeignSolanaTransfer(tx, {
    signature: 'otherSig111111111111111111111111111111111111111111111111111111111',
    payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '1000',
  });
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.reason, 'signature_mismatch');
  const reverted = { ...tx, meta: { ...tx.meta, err: { InstructionError: [0, 'Custom'] } } };
  const revertedResult = confirmForeignSolanaTransfer(reverted, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '1000',
  });
  assert.equal(revertedResult.valid, false);
  assert.equal(revertedResult.reason, 'transaction reverted');
  const under = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', instructionIndex: 0,
  });
  assert.equal(under.valid, false);
  assert.equal(under.reason, 'underpaid');
});

test('same-tx SetAuthority spoof fails closed for the targeted transfer', () => {
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [
      {
        program: 'spl-token',
        programId: TOKEN_PROGRAM,
        parsed: { type: 'setAuthority', info: { account: SOL_DST, authority: SOL_PAYER } },
      },
      transferIx(SOL_SRC, SOL_DST, 5000),
    ],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const keys = solanaAccountKeys(tx);
  assert.equal(spoofedTokenAccounts(tx, keys).has(SOL_DST), true);
  const targeted = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', instructionIndex: 1,
  });
  assert.equal(targeted.valid, false);
  assert.equal(targeted.reason, 'spoofed_token_account');
});

test('owner disagreement between pre and post token balances is spoofed', () => {
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_FEE, 5000)],
  });
  const keys = solanaAccountKeys(tx);
  assert.equal(spoofedTokenAccounts(tx, keys).has(SOL_DST), true);
  const result = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', instructionIndex: 0,
  });
  assert.equal(result.valid, false);
});

test('unparsed token instruction marks named accounts spoofed', () => {
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [
      { programId: TOKEN_PROGRAM, accounts: [SOL_DST], data: 'deadbeef' },
      transferIx(SOL_SRC, SOL_DST, 5000),
    ],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(spoofedTokenAccounts(tx, solanaAccountKeys(tx)).has(SOL_DST), true);
});

test('fee payer is accountKeys[0] and is not reported as the USDC payer', () => {
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(solanaFeePayer(tx), SOL_FEE);
  const result = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(result.payer, SOL_PAYER);
  assert.notEqual(result.payer, result.feePayer);
});

test('buildSolanaForeignVerify throws when RPC fails and rejects a missing tx', async () => {
  const verify = buildSolanaForeignVerify({
    rpcCall: async () => { throw new Error('rpc down'); },
  });
  await assert.rejects(() => verify({
    paymentRef: `solana:${SOL_SIG}`, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '1', network: 'solana',
  }));
  const missing = buildSolanaForeignVerify({ rpcCall: async () => null });
  const result = await missing({
    paymentRef: `solana:${SOL_SIG}`, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '1', network: 'solana',
  });
  assert.equal(result.valid, false);
});

test('solanaUsdcMint uses the mainnet mint for solana and solana-mainnet', () => {
  assert.equal(solanaUsdcMint('solana'), SOL_MINT);
  assert.equal(solanaUsdcMint('solana-mainnet'), SOL_MINT);
  assert.equal(solanaUsdcMint('solana-devnet'), '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
  assert.equal(solanaUsdcMint('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'), SOL_MINT);
  assert.equal(solanaUsdcMint('not-solana-etwtrab'), SOL_MINT);
});

test('parseForeignSpend reads nonce and indices from payment_response aliases', () => {
  const fromBody = parseForeignSpend({
    payment_response: { auth_nonce: N2 },
  }, {});
  assert.equal(fromBody.authNonce, N2);
  const camel = parseForeignSpend({
    paymentResponse: { instructionIndex: 4, innerInstructionIndex: 1 },
  }, {});
  assert.equal(camel.spendKey, 'ix:4:1');
  const malformedInner = parseForeignSpend({ instruction_index: 1, inner_instruction_index: 1.5 }, {});
  assert.equal(malformedInner.ok, false);
});

test('ingest omits fee_payer when the sponsor is the USDC payer', async () => {
  const { registry, ledger, identity } = setupDeps();
  const result = await ingestForeignX402(ingestBody({ session: identity.session, auth_nonce: N1 }), {
    ledger, registry, agentId: identity.agent_id, session: identity.session,
    verify: async (args) => ({ valid: true, payer: args.payer, feePayer: WALLET_A }),
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.body.payment.fee_payer, undefined);
  assert.equal(ledger.entries[0].fee_payer, WALLET_A);
});

test('plain SPL transfer (not transferChecked) still binds mint from token balances', () => {
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transfer', info: { source: SOL_SRC, destination: SOL_DST, amount: '5000' } },
    }],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const ok = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', network: 'solana',
  });
  assert.equal(ok.valid, true, ok.reason);
});

test('Solana verify rejects missing signatures, empty keys, and inner without outer', () => {
  const missingTx = confirmForeignSolanaTransfer(null, {});
  assert.equal(missingTx.valid, false);
  assert.equal(missingTx.reason, 'transaction not found on-chain');
  const noSig = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
    signatures: [],
  });
  assert.equal(confirmForeignSolanaTransfer(noSig, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, false);
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const innerOnly = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', innerInstructionIndex: 0,
  });
  assert.equal(innerOnly.valid, false);
  assert.equal(innerOnly.reason, 'inner_instruction_index_requires_instruction_index');
  const badAmount = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: 'not-a-number',
  });
  assert.equal(badAmount.valid, false);
  assert.equal(badAmount.reason, 'invalid_amount');
  const noMeta = confirmForeignSolanaTransfer({ transaction: tx.transaction }, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(noMeta.valid, false);
  const emptyKeys = confirmForeignSolanaTransfer({
    ...tx,
    transaction: { ...tx.transaction, message: { ...tx.transaction.message, accountKeys: [] } },
  }, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(emptyKeys.valid, false);
  const badIx = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', instructionIndex: -1,
  });
  assert.equal(badIx.valid, false);
  assert.equal(badIx.reason, 'malformed_instruction_index');
  const badInner = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
    instructionIndex: 0, innerInstructionIndex: 1.5,
  });
  assert.equal(badInner.valid, false);
  assert.equal(badInner.reason, 'malformed_inner_instruction_index');
  const noMatch = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', instructionIndex: 0,
    network: 'solana',
  });
  assert.equal(noMatch.valid, true);
  const wrongPayee = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_FEE, amount: '5000', instructionIndex: 0,
  });
  assert.equal(wrongPayee.valid, false);
  assert.equal(wrongPayee.reason, 'no_matching_transfer');
});

test('buildOnChainVerify still confirms when getTransaction throws', async () => {
  const provider = {
    async getTransactionReceipt() {
      return { status: 1, blockNumber: 1, logs: [transferLog(WALLET_A, PAY_TO, 10000n, 0)] };
    },
    async getTransaction() { throw new Error('no tx'); },
  };
  const verify = buildOnChainVerify(provider);
  const ok = await verify({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base',
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.feePayer, null);
});

test('fractional and string inner indices fail closed at ingest', async () => {
  const { registry, ledger, identity } = setupDeps(SOL_PAYER);
  for (const inner of [1.2, '0', -2]) {
    const result = await ingestForeignX402({
      payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
      payment_response: {
        tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: 0, inner_instruction_index: inner,
      },
    }, {
      ledger, registry, agentId: identity.agent_id, session: identity.session,
      verify: async () => ({ valid: true, payer: SOL_PAYER }),
    });
    assert.equal(result.status, 400, String(inner));
  }
  assert.equal(ledger.entries.length, 0);
});

test('inner instruction ingest persists inner_instruction_index including zero', async () => {
  const { registry, ledger, identity } = setupDeps(SOL_PAYER);
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', parsed: 'memo' }],
    innerInstructions: [{ index: 0, instructions: [transferIx(SOL_SRC, SOL_DST, 5000)] }],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const verify = buildSolanaForeignVerify({ rpcCall: async () => tx });
  const result = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana',
      instruction_index: 0, inner_instruction_index: 0,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.body.payment.instruction_index, 0);
  assert.equal(result.body.payment.inner_instruction_index, 0);
  assert.equal(ledger.entries[0].inner_instruction_index, 0);
  assert.equal(ledger.findByRef(`solana:${SOL_SIG}`, 'ix:0:0')?.inner_instruction_index, 0);
});

test('ingest stores snake_case fee_payer and omits a matching Solana sponsor from the response', async () => {
  const { registry, ledger, identity } = setupDeps(SOL_PAYER);
  const sponsored = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: { tx: SOL_SIG, payer: SOL_PAYER, network: 'solana' },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session,
    verify: async (args) => ({ valid: true, payer: args.payer, fee_payer: SOL_FEE }),
  });
  assert.equal(sponsored.ok, true, sponsored.message);
  assert.equal(sponsored.body.payment.fee_payer, SOL_FEE);
  assert.equal(ledger.entries[0].fee_payer, SOL_FEE);

  const other = setupDeps(SOL_PAYER);
  const same = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: { tx: SOL_SIG, payer: SOL_PAYER, network: 'solana' },
  }, {
    ledger: other.ledger, registry: other.registry, agentId: other.identity.agent_id, session: other.identity.session,
    verify: async (args) => ({ valid: true, payer: args.payer, feePayer: SOL_PAYER }),
  });
  assert.equal(same.ok, true, same.message);
  assert.equal(same.body.payment.fee_payer, undefined);
});

test('resolveForeignIngestVerify routes Solana separately from EVM', async () => {
  setForeignIngestVerifyForTests(null);
  const provider = {
    async getTransactionReceipt() {
      return { status: 1, blockNumber: 1, logs: [transferLog(WALLET_A, PAY_TO, 10000n, 0)] };
    },
  };
  const verify = resolveForeignIngestVerify(provider);
  assert.equal(typeof verify, 'function');
  const evm = await verify({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base',
  });
  assert.equal(evm.valid, true);
  await assert.rejects(() => verify({
    paymentRef: `solana:${SOL_SIG}`, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', network: 'solana',
  }));
});

test('buildOnChainVerify fail-closes a paired transfer with undecodable data', async () => {
  const provider = {
    async getTransactionReceipt() {
      return {
        status: 1,
        blockNumber: 1,
        logs: [
          authLog(WALLET_A, N1, 0),
          { ...transferLog(WALLET_A, PAY_TO, 10000n, 1), data: '0xzz' },
        ],
      };
    },
  };
  const verify = buildOnChainVerify(provider);
  const bad = await verify({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base', authNonce: N1,
  });
  assert.equal(bad.valid, false);
});

test('Solana helpers bind string keys, loaded addresses, token-2022, and account index zero', () => {
  assert.equal(isSafeIndex(0), true);
  assert.equal(isSafeIndex(-1), false);
  assert.equal(isSafeIndex(1.2), false);
  assert.equal(solanaUsdcMint('solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'), '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');

  const token2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
  const tx = {
    meta: {
      err: null,
      preTokenBalances: [
        tokenBalance(1, SOL_PAYER, 9000),
        tokenBalance(2, SOL_PAYEE, 0),
      ],
      postTokenBalances: [
        tokenBalance(1, SOL_PAYER, 4000),
        tokenBalance(2, SOL_PAYEE, 5000),
      ],
      loadedAddresses: { writable: [SOL_SRC], readonly: [SOL_DST] },
      innerInstructions: [],
    },
    transaction: {
      signatures: [SOL_SIG],
      message: {
        accountKeys: [SOL_FEE, SOL_SRC, SOL_DST],
        instructions: [{
          program: 'spl-token-2022',
          programId: token2022,
          parsed: {
            type: 'transferChecked',
            info: {
              source: SOL_SRC,
              destination: SOL_DST,
              mint: SOL_MINT,
              tokenAmount: { amount: '5000', decimals: 6 },
            },
          },
        }],
      },
    },
  };
  const keys = solanaAccountKeys(tx);
  assert.equal(keys[0], SOL_FEE);
  assert.equal(keys.includes(SOL_SRC), true);
  const ok = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', network: 'solana',
  });
  assert.equal(ok.valid, true, ok.reason);
  assert.equal(ok.payer, SOL_PAYER);

  const namedOnly = {
    ...tx,
    transaction: {
      ...tx.transaction,
      message: {
        ...tx.transaction.message,
        instructions: [{
          program: 'spl-token',
          parsed: {
            type: 'transfer',
            info: { source: SOL_SRC, destination: SOL_DST, amount: '5000' },
          },
        }],
      },
    },
  };
  assert.equal(confirmForeignSolanaTransfer(namedOnly, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, true);

  const destIsPayee = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_PAYEE],
    instructions: [transferIx(SOL_SRC, SOL_PAYEE, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_FEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_FEE, 5000)],
  });
  const destMatch = confirmForeignSolanaTransfer(destIsPayee, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(destMatch.valid, true, destMatch.reason);
  assert.equal(destMatch.payTo, SOL_FEE);
  assert.equal(destMatch.payer, SOL_PAYER);

  const sourceIsPayer = solTx({
    keys: [SOL_FEE, SOL_PAYER, SOL_DST],
    instructions: [transferIx(SOL_PAYER, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_FEE, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_FEE, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const payerByAccount = confirmForeignSolanaTransfer(sourceIsPayer, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(payerByAccount.valid, true, payerByAccount.reason);
  assert.equal(payerByAccount.payer, SOL_FEE);
  assert.equal(payerByAccount.payTo, SOL_PAYEE);

  const mintOnlyPost = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transfer', info: { source: SOL_SRC, destination: SOL_DST, amount: '5000' } },
    }],
    pre: [],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(confirmForeignSolanaTransfer(mintOnlyPost, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, true);

  const spoofIndex0 = solTx({
    keys: [SOL_SRC, SOL_DST, SOL_FEE],
    instructions: [
      { programId: TOKEN_PROGRAM, accounts: [0], data: '00' },
      transferIx(SOL_SRC, SOL_DST, 5000),
    ],
    pre: [tokenBalance(0, SOL_PAYER, 9000), tokenBalance(1, SOL_PAYEE, 0)],
    post: [tokenBalance(0, SOL_PAYER, 4000), tokenBalance(1, SOL_PAYEE, 5000)],
  });
  assert.equal(spoofedTokenAccounts(spoofIndex0, solanaAccountKeys(spoofIndex0)).has(SOL_SRC), true);

  const missingAccounts = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transferChecked', info: { destination: SOL_DST, mint: SOL_MINT, tokenAmount: { amount: '5000' } } },
    }],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const missingSource = confirmForeignSolanaTransfer(missingAccounts, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(missingSource.valid, false);

  const unknownDest = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transfer', info: { source: SOL_SRC, destination: 'UnknownDest111111111111111111111111111111', amount: '5000' } },
    }],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(confirmForeignSolanaTransfer(unknownDest, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, false);

  const indexZero = solTx({
    keys: [SOL_SRC, SOL_DST, SOL_FEE],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transfer', info: { source: SOL_SRC, destination: SOL_DST, amount: '5000' } },
    }],
    pre: [tokenBalance(0, SOL_PAYER, 9000), tokenBalance(1, SOL_PAYEE, 0)],
    post: [tokenBalance(0, SOL_PAYER, 4000), tokenBalance(1, SOL_PAYEE, 5000)],
  });
  const zeroOk = confirmForeignSolanaTransfer(indexZero, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(zeroOk.valid, true, zeroOk.reason);
  assert.equal(zeroOk.payer, SOL_PAYER);

  const destOwnerMissing = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [{ accountIndex: 1, mint: SOL_MINT, owner: SOL_PAYER, uiTokenAmount: { amount: '4000', decimals: 6 } },
      { accountIndex: 2, mint: SOL_MINT, uiTokenAmount: { amount: '5000', decimals: 6 } }],
  });
  const resolvedDest = confirmForeignSolanaTransfer(destOwnerMissing, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(resolvedDest.valid, true, resolvedDest.reason);

  const sourceMintPostOnly = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transfer', info: { source: SOL_SRC, destination: SOL_DST, amount: '5000' } },
    }],
    pre: [tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(confirmForeignSolanaTransfer(sourceMintPostOnly, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, true);

  const destMintPreOnly = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transfer', info: { source: SOL_SRC, destination: SOL_DST, amount: '5000' } },
    }],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000)],
  });
  assert.equal(confirmForeignSolanaTransfer(destMintPreOnly, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, false);

  const missingSourceKey = solTx({
    keys: [SOL_FEE, SOL_DST],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transfer', info: { source: SOL_SRC, destination: SOL_DST, amount: '5000' } },
    }],
    pre: [tokenBalance(1, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYEE, 5000)],
  });
  assert.equal(confirmForeignSolanaTransfer(missingSourceKey, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, false);

  const nonStringLoaded = {
    meta: {
      err: null,
      preTokenBalances: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
      postTokenBalances: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
      loadedAddresses: { writable: [{ pubkey: SOL_SRC }], readonly: [] },
    },
    transaction: {
      signatures: [SOL_SIG],
      message: {
        accountKeys: [SOL_FEE, SOL_SRC, SOL_DST],
        instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
      },
    },
  };
  assert.equal(solanaAccountKeys(nonStringLoaded)[3], '');

  const named2022 = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{
      program: 'spl-token-2022',
      parsed: {
        type: 'transferChecked',
        info: {
          source: SOL_SRC, destination: SOL_DST, mint: SOL_MINT,
          tokenAmount: { amount: '5000', decimals: 6 },
        },
      },
    }],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(confirmForeignSolanaTransfer(named2022, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, true);

  const metaNotObject = confirmForeignSolanaTransfer({
    meta: 'bad',
    transaction: { signatures: [SOL_SIG], message: { accountKeys: [SOL_FEE], instructions: [] } },
  }, { signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000' });
  assert.equal(metaNotObject.valid, false);
  assert.equal(metaNotObject.reason, 'transaction not found on-chain');

  const blankAmount = confirmForeignSolanaTransfer(indexZero, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '',
  });
  assert.equal(blankAmount.valid, true, blankAmount.reason);

  const innerHole = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' }],
    innerInstructions: [null, { index: 0, instructions: [transferIx(SOL_SRC, SOL_DST, 5000)] }],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(confirmForeignSolanaTransfer(innerHole, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
    instructionIndex: 0, innerInstructionIndex: 0,
  }).valid, true);
});

test('two inner indices on one outer instruction both ingest, including inner zero', async () => {
  const { registry, ledger, identity } = setupDeps(SOL_PAYER);
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST, SOL_SRC_B, SOL_DST_B],
    instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' }],
    innerInstructions: [{
      index: 0,
      instructions: [transferIx(SOL_SRC, SOL_DST, 5000), transferIx(SOL_SRC_B, SOL_DST_B, 7000)],
    }],
    pre: [
      tokenBalance(1, SOL_PAYER, 20000),
      tokenBalance(2, SOL_PAYEE, 0),
      tokenBalance(3, SOL_PAYER, 20000),
      tokenBalance(4, SOL_PAYEE, 0),
    ],
    post: [
      tokenBalance(1, SOL_PAYER, 15000),
      tokenBalance(2, SOL_PAYEE, 5000),
      tokenBalance(3, SOL_PAYER, 13000),
      tokenBalance(4, SOL_PAYEE, 7000),
    ],
  });
  const verify = buildSolanaForeignVerify({ rpcCall: async () => tx });
  const second = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/b', amount: '7000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana',
      instruction_index: 0, inner_instruction_index: 1,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  const first = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana',
      instruction_index: 0, inner_instruction_index: 0,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  assert.equal(second.ok, true, second.message);
  assert.equal(first.ok, true, first.message);
  assert.equal(first.body.payment.inner_instruction_index, 0);
  const replay = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/b', amount: '7000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana',
      instruction_index: 0, inner_instruction_index: 1,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  assert.equal(replay.status, 409);
});

test('buildSolanaForeignVerify rejects missing payment fields and reads fetch RPC', async () => {
  const verifyMissing = buildSolanaForeignVerify({ rpcCall: async () => null });
  const noRef = await verifyMissing({ paymentRef: '', payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '1', network: 'solana' });
  assert.equal(noRef.valid, false);
  const noPayer = await verifyMissing({ paymentRef: `solana:${SOL_SIG}`, payTo: SOL_PAYEE, amount: '1', network: 'solana' });
  assert.equal(noPayer.valid, false);
  assert.equal(noPayer.reason, 'payer, payTo, and amount are required');
  const noPayTo = await verifyMissing({ paymentRef: SOL_SIG, payer: SOL_PAYER, amount: '1', network: 'solana' });
  assert.equal(noPayTo.valid, false);
  assert.equal(noPayTo.reason, 'payer, payTo, and amount are required');
  const noAmount = await verifyMissing({ paymentRef: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, network: 'solana' });
  assert.equal(noAmount.valid, false);
  assert.equal(noAmount.reason, 'payer, payTo, and amount are required');

  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const verify = buildSolanaForeignVerify({
    rpcUrl: 'http://solana.example',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ result: tx }),
    }),
  });
  const ok = await verify({
    paymentRef: `solana:${SOL_SIG}`, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', network: 'solana',
  });
  assert.equal(ok.valid, true, ok.reason);
  assert.equal(ok.txHash, SOL_SIG);

  const httpFail = buildSolanaForeignVerify({
    rpcUrl: 'http://solana.example',
    fetchImpl: async () => ({ ok: false, json: async () => ({}) }),
  });
  await assert.rejects(() => httpFail({
    paymentRef: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', network: 'solana',
  }));
  const rpcErr = buildSolanaForeignVerify({
    rpcUrl: 'http://solana.example',
    fetchImpl: async () => ({ ok: true, json: async () => ({ error: { message: 'nope' } }) }),
  });
  await assert.rejects(() => rpcErr({
    paymentRef: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', network: 'solana',
  }));
});

test('mutation guards reject tampered Solana accounts, amounts, indexes, and RPC fallbacks', async () => {
  const boxedOwner = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  boxedOwner.meta.preTokenBalances[0].owner = new String(SOL_PAYER);
  boxedOwner.meta.postTokenBalances[0].owner = new String(SOL_PAYER);
  const boxed = confirmForeignSolanaTransfer(boxedOwner, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(boxed.valid, false);

  const numericAmount = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transfer', info: { source: SOL_SRC, destination: SOL_DST, amount: 5000 } },
    }],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(confirmForeignSolanaTransfer(numericAmount, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, false);

  assert.equal(solanaAccountKeys({
    transaction: { message: { accountKeys: [{ length: 2 }, null, { pubkey: 12 }, { pubkey: ['a'] }] } },
  }).every((key) => key === ''), true);

  const fractionalIndex = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [{ ...tokenBalance(1, SOL_PAYER, 9000), accountIndex: 1.5 }, tokenBalance(2, SOL_PAYEE, 0)],
    post: [{ ...tokenBalance(1, SOL_PAYER, 4000), accountIndex: 1.5 }, tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(confirmForeignSolanaTransfer(fractionalIndex, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, false);

  const negativeIndex = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{ programId: TOKEN_PROGRAM, accounts: [-1, 99], data: '00' }],
    pre: [{ ...tokenBalance(1, SOL_PAYER, 9000), accountIndex: -1 }],
    post: [tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const spoofNeg = spoofedTokenAccounts(negativeIndex, solanaAccountKeys(negativeIndex));
  assert.equal(spoofNeg.has(undefined), false);
  assert.equal([...spoofNeg].some((item) => item == null), false);

  const stringTokenAmount = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: {
        type: 'transferChecked',
        info: { source: SOL_SRC, destination: SOL_DST, mint: SOL_MINT, tokenAmount: '5000' },
      },
    }],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(confirmForeignSolanaTransfer(stringTokenAmount, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, false);

  const destAtZero = solTx({
    keys: [SOL_DST, SOL_SRC, SOL_FEE],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transfer', info: { source: SOL_SRC, destination: SOL_DST, amount: '5000' } },
    }],
    pre: [tokenBalance(0, SOL_PAYEE, 0), tokenBalance(1, SOL_PAYER, 9000)],
    post: [tokenBalance(0, SOL_PAYEE, 5000), tokenBalance(1, SOL_PAYER, 4000)],
  });
  const destZero = confirmForeignSolanaTransfer(destAtZero, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(destZero.valid, true, destZero.reason);

  const destCheckedZero = solTx({
    keys: [SOL_DST, SOL_SRC, SOL_FEE],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(0, SOL_PAYEE, 0), tokenBalance(1, SOL_PAYER, 9000)],
    post: [tokenBalance(0, SOL_PAYEE, 5000), tokenBalance(1, SOL_PAYER, 4000)],
  });
  assert.equal(confirmForeignSolanaTransfer(destCheckedZero, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, true);

  const missingSourceMint = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transfer', info: { source: SOL_SRC, destination: SOL_DST, amount: '5000' } },
    }],
    pre: [tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(confirmForeignSolanaTransfer(missingSourceMint, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, false);

  const missingDest = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [{
      program: 'spl-token',
      programId: TOKEN_PROGRAM,
      parsed: { type: 'transfer', info: { source: SOL_SRC, amount: '5000' } },
    }],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  assert.equal(confirmForeignSolanaTransfer(missingDest, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, false);

  const omittedAmount = confirmForeignSolanaTransfer(solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  }), {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE,
  });
  assert.equal(omittedAmount.valid, true, omittedAmount.reason);

  const spoofOnly = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [
      {
        program: 'spl-token',
        programId: TOKEN_PROGRAM,
        parsed: { type: 'setAuthority', info: { account: SOL_DST, authority: SOL_PAYER } },
      },
      transferIx(SOL_SRC, SOL_DST, 5000),
    ],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const unindexedSpoof = confirmForeignSolanaTransfer(spoofOnly, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(unindexedSpoof.valid, false);

  const underOnly = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 100)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 8900), tokenBalance(2, SOL_PAYEE, 100)],
  });
  const unindexedUnder = confirmForeignSolanaTransfer(underOnly, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  });
  assert.equal(unindexedUnder.valid, false);

  const thirdPartyDest = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_FEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), { accountIndex: 2, mint: SOL_MINT, uiTokenAmount: { amount: '5000', decimals: 6 } }],
  });
  assert.equal(confirmForeignSolanaTransfer(thirdPartyDest, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
  }).valid, false);

  const prevRpc = process.env.SOLANA_RPC_URL;
  process.env.SOLANA_RPC_URL = 'http://solana-env.example';
  try {
    const fromEnv = buildSolanaForeignVerify();
    assert.equal(typeof fromEnv, 'function');
  } finally {
    if (prevRpc == null) delete process.env.SOLANA_RPC_URL;
    else process.env.SOLANA_RPC_URL = prevRpc;
  }

  const ledger = new UsageSettledLedger();
  assert.equal(ledger.findByRef('base:0xabc', ''), null);
  assert.equal(ledger.findByRef('base:0xabc', 'ix:01'), null);
  assert.equal(ledger.findByRef('base:0xabc', 1), null);
});

test('cross-rail spend keys cannot rebook one foreign transfer', async () => {
  const sol = setupDeps(SOL_PAYER);
  const solVerify = async (args) => ({ valid: true, payer: args.payer, verifiedAmount: '5000' });
  const solNonce = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: { tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', auth_nonce: N1 },
  }, {
    ledger: sol.ledger, registry: sol.registry, agentId: sol.identity.agent_id,
    session: sol.identity.session, verify: solVerify,
  });
  assert.equal(solNonce.ok, false);
  assert.equal(solNonce.status, 400);
  assert.equal(solNonce.error, 'invalid_auth_nonce');
  assert.equal(sol.ledger.entries.length, 0);

  const solSecond = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: { tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', auth_nonce: N2 },
  }, {
    ledger: sol.ledger, registry: sol.registry, agentId: sol.identity.agent_id,
    session: sol.identity.session, verify: solVerify,
  });
  assert.equal(solSecond.status, 400);
  assert.equal(sol.ledger.entries.length, 0);

  const base = setupDeps();
  const baseVerify = async (args) => ({ valid: true, payer: args.payer, verifiedAmount: '10000' });
  const baseIndex = await ingestForeignX402(ingestBody({
    session: base.identity.session, instruction_index: 0,
  }), {
    ledger: base.ledger, registry: base.registry, agentId: base.identity.agent_id,
    session: base.identity.session, verify: baseVerify,
  });
  assert.equal(baseIndex.ok, false);
  assert.equal(baseIndex.status, 400);
  assert.equal(baseIndex.error, 'invalid_instruction_index');
  assert.equal(base.ledger.entries.length, 0);

  const baseInner = await ingestForeignX402({
    ...ingestBody({ session: base.identity.session }),
    payment_response: {
      tx: TX, payer: WALLET_A, network: 'base', instruction_index: 0, inner_instruction_index: 0,
    },
  }, {
    ledger: base.ledger, registry: base.registry, agentId: base.identity.agent_id,
    session: base.identity.session, verify: baseVerify,
  });
  assert.equal(baseInner.status, 400);
  assert.equal(baseInner.error, 'invalid_instruction_index');
  assert.equal(base.ledger.entries.length, 0);

  const eipIndex = await ingestForeignX402({
    ...ingestBody({ session: base.identity.session }),
    payment_response: {
      tx: TX, payer: WALLET_A, network: 'eip155:8453', instruction_index: 0,
    },
  }, {
    ledger: base.ledger, registry: base.registry, agentId: base.identity.agent_id,
    session: base.identity.session, verify: baseVerify,
  });
  assert.equal(eipIndex.status, 400);
  assert.equal(eipIndex.error, 'invalid_instruction_index');
  assert.equal(base.ledger.entries.length, 0);

  const baseIndexOne = await ingestForeignX402(ingestBody({
    session: base.identity.session, instruction_index: 1,
  }), {
    ledger: base.ledger, registry: base.registry, agentId: base.identity.agent_id,
    session: base.identity.session, verify: baseVerify,
  });
  assert.equal(baseIndexOne.status, 400);
  assert.equal(baseIndexOne.error, 'invalid_instruction_index');
  assert.equal(base.ledger.entries.length, 0);

  const indexedThenNonce = setupDeps(SOL_PAYER);
  const single = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [transferIx(SOL_SRC, SOL_DST, 5000)],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const indexed = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: 0,
    },
  }, {
    ledger: indexedThenNonce.ledger, registry: indexedThenNonce.registry,
    agentId: indexedThenNonce.identity.agent_id, session: indexedThenNonce.identity.session,
    verify: buildSolanaForeignVerify({ rpcCall: async () => single }),
  });
  assert.equal(indexed.ok, true, indexed.message);
  assert.equal(indexed.status, 201);
  const nonceAfterIndex = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: { tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', auth_nonce: N1 },
  }, {
    ledger: indexedThenNonce.ledger, registry: indexedThenNonce.registry,
    agentId: indexedThenNonce.identity.agent_id, session: indexedThenNonce.identity.session,
    verify: async (args) => ({ valid: true, payer: args.payer, verifiedAmount: '5000' }),
  });
  assert.equal(nonceAfterIndex.ok, false);
  assert.equal(nonceAfterIndex.status, 400);
  assert.equal(nonceAfterIndex.error, 'invalid_auth_nonce');
  assert.equal(indexedThenNonce.ledger.entries.length, 1);
});

test('verifiers reject the other rail spend key and ingest rejects a mismatched echo', async () => {
  const provider = {
    async getTransactionReceipt() {
      return { status: 1, blockNumber: 1, logs: [transferLog(WALLET_A, PAY_TO, 10000n, 0)] };
    },
  };
  const evm = buildOnChainVerify(provider);
  const indexed = await evm({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base',
    instructionIndex: 0,
  });
  assert.equal(indexed.valid, false);
  assert.equal(indexed.reason, 'instruction_index_not_evm');
  const innerOnly = await evm({
    paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base',
    innerInstructionIndex: 0,
  });
  assert.equal(innerOnly.valid, false);
  assert.equal(innerOnly.reason, 'instruction_index_not_evm');

  const tx = twoTransferSolTx();
  const sol = buildSolanaForeignVerify({ rpcCall: async () => tx });
  const nonced = await sol({
    paymentRef: `solana:${SOL_SIG}`, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
    network: 'solana', instructionIndex: 0, authNonce: N1,
  });
  assert.equal(nonced.valid, false);
  assert.equal(nonced.reason, 'auth_nonce_not_solana');
  const confirmedNonce = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
    instructionIndex: 0, authNonce: N1,
  });
  assert.equal(confirmedNonce.valid, false);
  assert.equal(confirmedNonce.reason, 'auth_nonce_not_solana');
  const emptyNonce = await sol({
    paymentRef: `solana:${SOL_SIG}`, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
    network: 'solana', instructionIndex: 0, authNonce: '',
  });
  assert.equal(emptyNonce.valid, true, emptyNonce.reason);

  const { registry, ledger, identity } = setupDeps();
  const mismatch = await ingestForeignX402(ingestBody({ session: identity.session, auth_nonce: N1 }), {
    ledger, registry, agentId: identity.agent_id, session: identity.session,
    verify: async (args) => ({ valid: true, payer: args.payer, authNonce: N2 }),
  });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.error, 'payment_invalid');
  assert.equal(ledger.entries.length, 0);

  const snake = await ingestForeignX402(ingestBody({ session: identity.session, auth_nonce: N1 }), {
    ledger, registry, agentId: identity.agent_id, session: identity.session,
    verify: async (args) => ({ valid: true, payer: args.payer, auth_nonce: '0xdead' }),
  });
  assert.equal(snake.status, 400);
  assert.equal(ledger.entries.length, 0);

  const solDeps = setupDeps(SOL_PAYER);
  const ixMismatch = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: 0,
    },
  }, {
    ledger: solDeps.ledger, registry: solDeps.registry, agentId: solDeps.identity.agent_id,
    session: solDeps.identity.session,
    verify: async (args) => ({ valid: true, payer: args.payer, instructionIndex: 1 }),
  });
  assert.equal(ixMismatch.status, 400);
  assert.equal(solDeps.ledger.entries.length, 0);

  const innerMismatch = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana',
      instruction_index: 0, inner_instruction_index: 0,
    },
  }, {
    ledger: solDeps.ledger, registry: solDeps.registry, agentId: solDeps.identity.agent_id,
    session: solDeps.identity.session,
    verify: async (args) => ({
      valid: true, payer: args.payer, instructionIndex: 0, innerInstructionIndex: 1,
    }),
  });
  assert.equal(innerMismatch.status, 400);
  assert.equal(solDeps.ledger.entries.length, 0);
});

test('indexed Solana ingest accepts a payee credit that a later instruction partly debits', async () => {
  const tx = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [
      transferIx(SOL_SRC, SOL_DST, 5000),
      transferIx(SOL_DST, SOL_SRC, 4000),
    ],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 8000), tokenBalance(2, SOL_PAYEE, 1000)],
  });
  const indexed = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000',
    instructionIndex: 0, network: 'solana',
  });
  assert.equal(indexed.valid, true, indexed.reason);
  assert.equal(indexed.verifiedAmount, '5000');

  const bare = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', network: 'solana',
  });
  assert.equal(bare.valid, false);

  const { registry, ledger, identity } = setupDeps(SOL_PAYER);
  const ingested = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: {
      tx: SOL_SIG, payer: SOL_PAYER, network: 'solana', instruction_index: 0,
    },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session,
    verify: buildSolanaForeignVerify({ rpcCall: async () => tx }),
  });
  assert.equal(ingested.ok, true, ingested.message);
  assert.equal(ingested.status, 201);
  assert.equal(ledger.entries.length, 1);

  const reverted = confirmForeignSolanaTransfer({ ...tx, meta: { ...tx.meta, err: { InstructionError: [1, 'Custom'] } } }, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', instructionIndex: 0,
  });
  assert.equal(reverted.valid, false);
  assert.equal(reverted.reason, 'transaction reverted');

  const wrongAmount = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '6000', instructionIndex: 0,
  });
  assert.equal(wrongAmount.valid, false);
  assert.equal(wrongAmount.reason, 'underpaid');

  const wrongDest = confirmForeignSolanaTransfer(tx, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_FEE, amount: '5000', instructionIndex: 0,
  });
  assert.equal(wrongDest.valid, false);
  assert.equal(wrongDest.reason, 'no_matching_transfer');

  const wrongMint = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [
      transferIx(SOL_SRC, SOL_DST, 5000, 'WrongMint111111111111111111111111111111111'),
      transferIx(SOL_DST, SOL_SRC, 4000),
    ],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 8000), tokenBalance(2, SOL_PAYEE, 1000)],
  });
  assert.equal(confirmForeignSolanaTransfer(wrongMint, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', instructionIndex: 0,
  }).reason, 'no_matching_transfer');

  const spoofed = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [
      {
        program: 'spl-token',
        programId: TOKEN_PROGRAM,
        parsed: { type: 'setAuthority', info: { account: SOL_DST, authority: SOL_PAYER } },
      },
      transferIx(SOL_SRC, SOL_DST, 5000),
      transferIx(SOL_DST, SOL_SRC, 4000),
    ],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 8000), tokenBalance(2, SOL_PAYEE, 1000)],
  });
  const spoofedResult = confirmForeignSolanaTransfer(spoofed, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', instructionIndex: 1,
  });
  assert.equal(spoofedResult.valid, false);
  assert.equal(spoofedResult.reason, 'spoofed_token_account');
});

test('spoofed source or destination returns spoofed_token_account', () => {
  const destSpoof = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [
      {
        program: 'spl-token',
        programId: TOKEN_PROGRAM,
        parsed: { type: 'setAuthority', info: { account: SOL_DST, authority: SOL_PAYEE } },
      },
      transferIx(SOL_SRC, SOL_DST, 5000),
    ],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const destResult = confirmForeignSolanaTransfer(destSpoof, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', instructionIndex: 1,
  });
  assert.equal(destResult.valid, false);
  assert.equal(destResult.reason, 'spoofed_token_account');

  const sourceSpoof = solTx({
    keys: [SOL_FEE, SOL_SRC, SOL_DST],
    instructions: [
      {
        program: 'spl-token',
        programId: TOKEN_PROGRAM,
        parsed: { type: 'setAuthority', info: { account: SOL_SRC, authority: SOL_PAYER } },
      },
      transferIx(SOL_SRC, SOL_DST, 5000),
    ],
    pre: [tokenBalance(1, SOL_PAYER, 9000), tokenBalance(2, SOL_PAYEE, 0)],
    post: [tokenBalance(1, SOL_PAYER, 4000), tokenBalance(2, SOL_PAYEE, 5000)],
  });
  const sourceResult = confirmForeignSolanaTransfer(sourceSpoof, {
    signature: SOL_SIG, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', instructionIndex: 1,
  });
  assert.equal(sourceResult.valid, false);
  assert.equal(sourceResult.reason, 'spoofed_token_account');
});

test('Solana RPC HTTP 500 throws and foreign ingest returns 502', async () => {
  const verify = buildSolanaForeignVerify({
    rpcUrl: 'http://solana.example',
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  });
  await assert.rejects(
    () => verify({
      paymentRef: `solana:${SOL_SIG}`, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', network: 'solana',
    }),
    /failed to fetch solana transaction/,
  );

  const { registry, ledger, identity } = setupDeps(SOL_PAYER);
  const result = await ingestForeignX402({
    payment_required: { resource: 'https://sol.example/a', amount: '5000', payTo: SOL_PAYEE },
    payment_response: { tx: SOL_SIG, payer: SOL_PAYER, network: 'solana' },
  }, {
    ledger, registry, agentId: identity.agent_id, session: identity.session, verify,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 502);
  assert.equal(result.error, 'verify_failed');
  assert.equal(ledger.entries.length, 0);
});

test('resolveForeignIngestVerify fail-closes missing rail verifiers', async () => {
  setForeignIngestVerifyForTests(null);
  const prevSol = process.env.SOLANA_RPC_URL;
  const prevBase = process.env.BASE_RPC_URL;
  delete process.env.SOLANA_RPC_URL;
  try {
    const provider = {
      async getTransactionReceipt() {
        return { status: 1, blockNumber: 1, logs: [transferLog(WALLET_A, PAY_TO, 10000n, 0)] };
      },
    };
    const evmOnly = resolveForeignIngestVerify(provider);
    assert.equal(typeof evmOnly, 'function');
    await assert.rejects(
      () => evmOnly({
        paymentRef: `solana:${SOL_SIG}`, payer: SOL_PAYER, payTo: SOL_PAYEE, amount: '5000', network: 'solana',
      }),
      /Solana transfer verification not yet supported/,
    );
    const evmOk = await evmOnly({
      paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base',
    });
    assert.equal(evmOk.valid, true);

    process.env.SOLANA_RPC_URL = 'http://solana.example';
    const solOnly = resolveForeignIngestVerify({ getTransactionReceipt: null });
    if (solOnly) {
      await assert.rejects(
        () => solOnly({
          paymentRef: `base:${TX}`, payer: WALLET_A, payTo: PAY_TO, amount: '10000', network: 'base',
        }),
        /EVM transfer verification unavailable/,
      );
    }
  } finally {
    if (prevSol == null) delete process.env.SOLANA_RPC_URL;
    else process.env.SOLANA_RPC_URL = prevSol;
    if (prevBase == null) delete process.env.BASE_RPC_URL;
    else process.env.BASE_RPC_URL = prevBase;
    setForeignIngestVerifyForTests(null);
  }
});
