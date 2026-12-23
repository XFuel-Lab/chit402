/**
 * Batch-tx settlement: default-off flag, composite replay keys, 1-to-1
 * AuthorizationUsed/Transfer pairing, and book-row indexing by authorization.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

import { ChallengeStore } from '../src/x402-adapter.js';
import { DurableChallengeStore, setActiveChallengeStore } from '../src/x402-durable-store.js';
import {
  settleBoundPayment,
  paymentForRow,
  agreeParkedReceipt,
  rereadBaseObservation,
} from '../src/x402-settle.js';
import {
  confirmEvmReceipt,
  localTransferIndex,
  pairedTransferIndex,
  readEvmAuthorization,
  clearChainReaderForTests,
  confirmSolanaTransaction,
  associatedTokenAddress,
  noncedBatchAuthNonce,
  compositeSettlementKey,
} from '../src/x402-chain.js';
import { batchTxSettlementEnabled } from '../src/x402-flags.js';
import { publicHealthBody } from '../src/public-metrics.js';
import { encodeBase58 } from '../src/payment-ref.js';
import { resolveLateRecord } from '../src/late-issue.js';
import { evmAuthKey } from '../src/late-issue.js';
import { resetStuckPaymentAlertsForTests } from '../src/stuck-payment-alert.js';
import {
  listReceiptFailures,
  resetReceiptFailuresForTests,
} from '../src/receipt-failures.js';

process.env.NODE_ENV = 'test';

const HOUSE = `0x${'11'.repeat(20)}`;
const PAYER = `0x${'55'.repeat(20)}`;
const PAYER_B = `0x${'66'.repeat(20)}`;
const OTHER = `0x${'33'.repeat(20)}`;
const ROUTER = `0x${'77'.repeat(20)}`;
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TX = `0x${'ab'.repeat(32)}`;
const TX_OTHER = `0x${'cd'.repeat(32)}`;
const ARC_SYSTEM = '0xfffffffffffffffffffffffffffffffffffffffe';
const SOLANA_MAINNET_CAIP = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const N1 = `0x${'11'.repeat(32)}`;
const N2 = `0x${'22'.repeat(32)}`;
const RESOURCE = 'https://api.chit402.com/v1/chat/completions';
const pad = (a) => ethers.zeroPadValue(a, 32);
const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const AUTH_USED = ethers.id('AuthorizationUsed(address,bytes32)');
const APPROVAL = ethers.id('Approval(address,address,uint256)');
const BARE_USDC = USDC.slice(2).toLowerCase();
const BARE_PAYER = PAYER.slice(2).toLowerCase();
const BARE_HOUSE = HOUSE.slice(2).toLowerCase();
const FLAG = 'CHIT_BATCH_TX_SETTLEMENT_ENABLED';

const SOL_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_HOUSE = '2SKNEcAnVCiKtFwWhYvj3QjSLepR4eh8rDpHab3xPtP1';
const SOL_PAYER = 'SoLPayer1111111111111111111111111111111111';
const SOL_FEE = 'SoLFeePayer11111111111111111111111111111111';
const SOL_SIG = encodeBase58(Buffer.alloc(64, 7));
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

function withFlag(value, fn) {
  const saved = process.env[FLAG];
  if (value == null) delete process.env[FLAG];
  else process.env[FLAG] = value;
  const restore = () => {
    if (saved == null) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function authLog(authorizer, nonce, logIndex) {
  return {
    address: USDC,
    topics: [AUTH_USED, pad(authorizer), pad(nonce)],
    data: '0x',
    logIndex: logIndex != null ? logIndex : '0x0',
  };
}

function transferLog(from, to, value, logIndex) {
  return {
    address: USDC,
    topics: [TRANSFER, pad(from), pad(to)],
    data: ethers.toBeHex(value, 32),
    logIndex: logIndex != null ? logIndex : '0x1',
  };
}

function receiptOf(logs) {
  return {
    status: '0x1',
    blockNumber: '0x10',
    contractAddress: null,
    blockHash: `0x${'ee'.repeat(32)}`,
    transactionIndex: '0x0',
    logs,
  };
}

function singleReceipt({ from = PAYER, nonce = N1, value = 2000n, to = HOUSE } = {}) {
  return receiptOf([
    authLog(from, nonce, '0x0'),
    transferLog(from, to, value, '0x1'),
  ]);
}

function legacyOrderReceipt({ from = PAYER, nonce = N1, value = 2000n } = {}) {
  return receiptOf([
    transferLog(from, HOUSE, value, '0x0'),
    authLog(from, nonce, '0x1'),
  ]);
}

function batchTwoPayers() {
  return receiptOf([
    authLog(PAYER, N1, '0x0'),
    transferLog(PAYER, HOUSE, 2000n, '0x1'),
    authLog(PAYER_B, N2, '0x2'),
    transferLog(PAYER_B, HOUSE, 2000n, '0x3'),
  ]);
}

function batchIdentical() {
  return receiptOf([
    authLog(PAYER, N1, '0x0'),
    transferLog(PAYER, HOUSE, 2000n, '0x1'),
    authLog(PAYER, N2, '0x2'),
    transferLog(PAYER, HOUSE, 2000n, '0x3'),
  ]);
}

function header({ from = PAYER, nonce = N1, value = '2000', amount = '2000' } = {}) {
  return Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: {
      scheme: 'exact', network: 'eip155:8453', amount, asset: USDC, payTo: HOUSE,
      maxTimeoutSeconds: 120, extra: { name: 'USD Coin', version: '2' },
    },
    payload: {
      signature: `0x${'11'.repeat(65)}`,
      authorization: {
        from, to: HOUSE, value, validAfter: '0',
        validBefore: String(Math.floor(Date.now() / 1000) + 3600),
        nonce,
      },
    },
  })).toString('base64');
}

function permit2Header() {
  return Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: { scheme: 'exact', network: 'eip155:8453', amount: '2000', asset: USDC, payTo: HOUSE, extra: { assetTransferMethod: 'permit2' } },
    payload: {
      signature: `0x${'11'.repeat(65)}`,
      permit2Authorization: {
        from: PAYER, permitted: { token: USDC, amount: '2000' }, spender: HOUSE,
        nonce: '1', deadline: '9999999999', witness: { to: HOUSE },
      },
    },
  })).toString('base64');
}

function listenFac({ tx = TX, payer = PAYER } = {}) {
  const hits = { verify: 0, settle: 0 };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits[String(req.url).endsWith('/settle') ? 'settle' : 'verify'] += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(String(req.url).endsWith('/settle')
        ? { success: true, settled: true, transaction: tx, txRef: tx, network: 'base', payer }
        : { valid: true, isValid: true, payer }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      hits,
      close: () => new Promise((r) => server.close(r)),
    });
  }));
}

function chainReaderFor(receipt, payerFallback = PAYER) {
  return async ({ challenge, facilitator, paymentHeader, expectedPayTo, authorization }) => {
    const confirmed = confirmEvmReceipt(receipt, {
      challenge,
      expectedPayTo,
      authorization: authorization || readEvmAuthorization(paymentHeader),
      facilitatorPayer: facilitator?.payer || payerFallback,
    });
    if (!confirmed.ok) return confirmed;
    return {
      ...confirmed,
      finalized: true,
      blockTimestamp: Math.floor(Date.now() / 1000) + 30,
      tx: facilitator?.transaction || facilitator?.txRef || TX,
    };
  };
}

async function settleOnce({
  store, fac, challengeNonce, paymentHeader, receipt, amount = '2000',
  expectedPayer = null, network = 'base', payTo = HOUSE, asset = USDC, payer,
} = {}) {
  store.put(challengeNonce, {
    resource: RESOURCE, amount, payTo, network, asset,
    issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
  });
  return settleBoundPayment({
    req: { headers: { 'x-payment': paymentHeader, 'x-payment-nonce': challengeNonce }, method: 'POST', path: '/v1/chat/completions' },
    taskId: `t-${challengeNonce.slice(0, 10)}`,
    cfg: {
      enabled: true, payTo, network, asset: 'USDC',
      gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: amount,
      challengeTtlMs: 120000, defaultRail: 'usdc',
      chainReader: chainReaderFor(receipt, payer || PAYER),
    },
    priceBody: {},
    amount,
    baseUrl: 'https://api.chit402.com',
    resource: RESOURCE,
    store,
    paymentHeader,
    clientVersion: 2,
    nonce: challengeNonce,
    serveStoredResponse: false,
    resolveQuote: async () => amount,
    expectedPayer,
  });
}

function spentKeys(store) {
  return [...store.txSpent].sort();
}

test.beforeEach(() => {
  clearChainReaderForTests();
  setActiveChallengeStore(null);
  delete process.env[FLAG];
});

test.afterEach(() => {
  resetStuckPaymentAlertsForTests();
});

test('flag accepts only true or 1 and stays off /health', () => {
  assert.equal(batchTxSettlementEnabled({}), false);
  assert.equal(batchTxSettlementEnabled({ [FLAG]: 'false' }), false);
  assert.equal(batchTxSettlementEnabled({ [FLAG]: 'TRUE' }), false);
  assert.equal(batchTxSettlementEnabled({ [FLAG]: 'true' }), true);
  assert.equal(batchTxSettlementEnabled({ [FLAG]: '1' }), true);
  const health = JSON.stringify(publicHealthBody({}));
  assert.equal(health.includes('BATCH_TX'), false);
  assert.equal(health.includes('batch_tx'), false);
});

test('flag OFF single-transfer EVM keeps bare spent key and settles once', async () => {
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  const fac = await listenFac();
  try {
    const first = await settleOnce({
      store, fac, challengeNonce: `0x${'a1'.repeat(32)}`,
      paymentHeader: header(), receipt: legacyOrderReceipt(),
    });
    assert.equal(first.kind, 'settled', JSON.stringify(first));
    assert.deepEqual(spentKeys(store), [`base:${TX}`]);
    const second = await settleOnce({
      store, fac, challengeNonce: `0x${'a2'.repeat(32)}`,
      paymentHeader: header(), receipt: legacyOrderReceipt(),
    });
    assert.equal(second.kind, 'failed');
    assert.equal(second.reason || second.code, 'payment_replayed');
  } finally {
    await fac.close();
  }
});

test('flag ON single-transfer EVM settles with the paired transfer amount', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    try {
      const out = await settleOnce({
        store, fac, challengeNonce: `0x${'b1'.repeat(32)}`,
        paymentHeader: header(), receipt: singleReceipt(),
      });
      assert.equal(out.kind, 'settled', JSON.stringify(out));
      assert.equal(out.settledAmount, '2000');
      assert.equal(store.isTxSpent(`base:${TX}|${N1}`), true);
      assert.equal(store.isTxSpent(`base:${TX}`), false);
    } finally {
      await fac.close();
    }
  });
});

test('flag ON still refuses a batch receipt on the bare path when the flag is off', () => {
  const confirmed = confirmEvmReceipt(batchIdentical(), {
    challenge: { asset: USDC, amount: '2000', network: 'base' },
    expectedPayTo: HOUSE,
    authorization: { from: PAYER, nonce: N1 },
    facilitatorPayer: PAYER,
  });
  assert.equal(confirmed.ok, false);
});

test('Permit2 stays on the bare refusal path with the flag on', async () => {
  await withFlag('1', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    try {
      store.put(`0x${'c1'.repeat(32)}`, {
        resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
        issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
      });
      const out = await settleBoundPayment({
        req: { headers: {}, method: 'POST', path: '/v1/chat/completions' },
        taskId: 't-permit2',
        cfg: {
          enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
          gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: '2000',
          challengeTtlMs: 120000, defaultRail: 'usdc',
          chainReader: chainReaderFor(singleReceipt()),
        },
        priceBody: {}, amount: '2000', baseUrl: 'https://api.chit402.com', resource: RESOURCE,
        store, paymentHeader: permit2Header(), clientVersion: 2, nonce: `0x${'c1'.repeat(32)}`,
        serveStoredResponse: false, resolveQuote: async () => '2000',
      });
      assert.equal(out.kind, 'failed');
      assert.equal(out.reason || out.code, 'payment_scheme_unsupported');
      assert.equal(fac.hits.settle, 0);
    } finally {
      await fac.close();
    }
  });
});

test('Solana settle is unchanged with the flag on and off', async () => {
  const run = async (flag) => withFlag(flag, async () => {
    const hits = [];
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        hits.push(req.url || '');
        res.setHeader('content-type', 'application/json');
        if ((req.url || '').endsWith('/verify')) {
          res.end(JSON.stringify({ valid: true, isValid: true, payer: SOL_PAYER }));
          return;
        }
        res.end(JSON.stringify({
          settled: true, success: true, txRef: SOL_SIG, transaction: SOL_SIG, network: 'solana', payer: SOL_PAYER,
        }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const ata = associatedTokenAddress(SOL_HOUSE, SOL_MINT);
    const built = {
      slot: 4, blockTime: 1795800000, confirmationStatus: 'finalized',
      meta: {
        err: null,
        preTokenBalances: [{ accountIndex: 1, mint: SOL_MINT, uiTokenAmount: { amount: '0' } }],
        postTokenBalances: [{ accountIndex: 1, mint: SOL_MINT, uiTokenAmount: { amount: '2000' } }],
      },
      transaction: {
        signatures: [SOL_SIG],
        message: {
          accountKeys: [SOL_PAYER, ata],
          instructions: [{
            programId: TOKEN_PROGRAM,
            parsed: {
              type: 'transferChecked',
              info: {
                mint: SOL_MINT, destination: ata, authority: SOL_PAYER,
                source: 'SourceToken111111111111111111111111111111',
                tokenAmount: { amount: '2000', decimals: 6 },
              },
            },
          }],
        },
      },
    };
    const store = new ChallengeStore();
    const nonce = `0x${'51'.repeat(32)}`;
    store.put(nonce, {
      taskId: 'task-sol', amount: '2000', asset: SOL_MINT, network: 'solana', payTo: SOL_HOUSE,
      resource: '/task-request', state: 'issued', expiresAt: Date.now() + 60_000, feePayer: SOL_FEE, nonce,
    });
    const headerSol = Buffer.from(JSON.stringify({
      x402Version: 2,
      network: 'solana',
      accepted: {
        scheme: 'exact', network: 'solana', amount: '2000', payTo: SOL_HOUSE, asset: SOL_MINT,
        extra: { feePayer: SOL_FEE, recentBlockhash: 'blockhash', lastValidBlockHeight: 40 },
      },
      payload: { transaction: 'AQAAAA==' },
    })).toString('base64');
    try {
      const settled = await settleBoundPayment({
        taskId: 'task-sol', amount: '2000', store, nonce, paymentHeader: headerSol, clientVersion: 2,
        cfg: {
          network: 'solana', payTo: SOL_HOUSE, facilitatorProvider: 'zan',
          gatewayUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', asset: USDC,
          allowUnboundPayments: false,
          solana: { enabled: true, network: 'solana', payTo: SOL_HOUSE, facilitatorUrl: `http://127.0.0.1:${server.address().port}` },
          chainReader: async (args) => confirmSolanaTransaction(built, {
            challenge: args.challenge, expectedPayTo: args.expectedPayTo,
            facilitatorPayer: args.facilitator?.payer, signature: SOL_SIG,
          }),
        },
      });
      assert.equal(settled.kind, 'settled', JSON.stringify(settled));
      assert.equal([...store.txSpent].some((k) => String(k).includes('|')), false);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
  await run(null);
  await run('true');
});

test('Arc confirmation stays on the bare path with the flag on', async () => {
  const FIX = JSON.parse(readFileSync(new URL('./fixtures/arc-testnet-settle-receipt.json', import.meta.url), 'utf8'));
  await withFlag('true', async () => {
    const savedArc = process.env.ARC_RAIL_ENABLED;
    process.env.ARC_RAIL_ENABLED = 'true';
    try {
      const ok = confirmEvmReceipt(FIX.receipt, {
        challenge: { asset: '0x3600000000000000000000000000000000000000', amount: '10000', network: 'eip155:5042002' },
        expectedPayTo: FIX.payTo,
        authorization: FIX.authorization,
        facilitatorPayer: FIX.authorization?.from,
      });
      assert.equal(ok.ok, true, JSON.stringify(ok));
      assert.equal(ok.amount, '10000');
    } finally {
      if (savedArc == null) delete process.env.ARC_RAIL_ENABLED;
      else process.env.ARC_RAIL_ENABLED = savedArc;
    }
  });
});

test('batch tx with two payers settles twice and writes two receipts', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const facA = await listenFac({ payer: PAYER });
    const facB = await listenFac({ payer: PAYER_B });
    const receipt = batchTwoPayers();
    try {
      const first = await settleOnce({
        store, fac: facA, challengeNonce: `0x${'d1'.repeat(32)}`,
        paymentHeader: header({ from: PAYER, nonce: N1 }), receipt, payer: PAYER,
      });
      const second = await settleOnce({
        store, fac: facB, challengeNonce: `0x${'d2'.repeat(32)}`,
        paymentHeader: header({ from: PAYER_B, nonce: N2 }), receipt, payer: PAYER_B,
      });
      assert.equal(first.kind, 'settled', JSON.stringify(first));
      assert.equal(second.kind, 'settled', JSON.stringify(second));
      assert.equal(store.isTxSpent(`base:${TX}|${N1}`), true);
      assert.equal(store.isTxSpent(`base:${TX}|${N2}`), true);
      assert.equal(store.isTxSpent(`base:${TX}`), false);
    } finally {
      await facA.close();
      await facB.close();
    }
  });
});

test('identical batched transfers from one payer settle to distinct log indexes', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    const receipt = batchIdentical();
    try {
      const first = await settleOnce({
        store, fac, challengeNonce: `0x${'e1'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt,
      });
      const second = await settleOnce({
        store, fac, challengeNonce: `0x${'e2'.repeat(32)}`,
        paymentHeader: header({ nonce: N2 }), receipt,
      });
      assert.equal(first.kind, 'settled', JSON.stringify(first));
      assert.equal(second.kind, 'settled', JSON.stringify(second));
      assert.equal(first.settlementEvidence.logIndex, 1);
      assert.equal(second.settlementEvidence.logIndex, 3);
      assert.equal(localTransferIndex(receipt.logs, {
        token: USDC, from: PAYER, to: HOUSE, value: '2000', authNonce: N1,
      }), 1);
      assert.equal(localTransferIndex(receipt.logs, {
        token: USDC, from: PAYER, to: HOUSE, value: '2000', authNonce: N2,
      }), 3);
      assert.equal(localTransferIndex(receipt.logs, {
        token: USDC, from: PAYER, to: HOUSE, value: '2000',
      }), null);
    } finally {
      await fac.close();
    }
  });
});

test('same composite authorization replay is payment_replayed', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    try {
      const first = await settleOnce({
        store, fac, challengeNonce: `0x${'f1'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt: batchIdentical(),
      });
      const replay = await settleOnce({
        store, fac, challengeNonce: `0x${'f2'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt: batchIdentical(),
      });
      assert.equal(first.kind, 'settled');
      assert.equal(replay.kind, 'failed');
      assert.equal(replay.reason || replay.code, 'payment_replayed');
    } finally {
      await fac.close();
    }
  });
});

test('concurrent settles of the same composite: one wins', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    try {
      const receipt = singleReceipt();
      const [a, b] = await Promise.all([
        settleOnce({
          store, fac, challengeNonce: `0x${'aa'.repeat(32)}`,
          paymentHeader: header({ nonce: N1 }), receipt,
        }),
        settleOnce({
          store, fac, challengeNonce: `0x${'bb'.repeat(32)}`,
          paymentHeader: header({ nonce: N1 }), receipt,
        }),
      ]);
      const kinds = [a.kind, b.kind].sort();
      assert.deepEqual(kinds, ['failed', 'settled']);
      const loser = a.kind === 'failed' ? a : b;
      assert.equal(loser.reason || loser.code, 'payment_replayed');
    } finally {
      await fac.close();
    }
  });
});

test('two processes racing reserveSettlement produce one winner', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit-batch-reserve-'));
  const file = path.join(dir, 'store.json');
  const store = new DurableChallengeStore(file, { createIfMissing: true });
  const childPath = fileURLToPath(new URL('./support/reserve-settlement-race-child.mjs', import.meta.url));
  const left = fork(childPath, [file], { execArgv: [] });
  const right = fork(childPath, [file], { execArgv: [] });
  let seq = 0;
  const ask = (child, msg) => {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`race timeout ${id}`)), 15000);
      const on = (row) => {
        if (!row || row.id !== id) return;
        clearTimeout(timer);
        child.off('message', on);
        resolve(row);
      };
      child.on('message', on);
      child.send({ cmd: 'reserve', id, ...msg });
    });
  };
  try {
    const bare = `base:${TX}`;
    const composite = `${bare}|${N1}`;
    const [a, b] = await Promise.all([
      ask(left, { bare, composite, owner: 'left', spend: true }),
      ask(right, { bare, composite, owner: 'right', spend: true }),
    ]);
    assert.equal(a.error, null, a.error);
    assert.equal(b.error, null, b.error);
    assert.equal(Number(a.ok) + Number(b.ok), 1);
    assert.equal(store.isTxSpent(composite), true);
  } finally {
    left.kill();
    right.kill();
  }
});

test('concurrent settles of the same tx with different nonces both succeed and release leases', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    try {
      const receipt = batchIdentical();
      const [a, b] = await Promise.all([
        settleOnce({
          store, fac, challengeNonce: `0x${'c3'.repeat(32)}`,
          paymentHeader: header({ nonce: N1 }), receipt,
        }),
        settleOnce({
          store, fac, challengeNonce: `0x${'c4'.repeat(32)}`,
          paymentHeader: header({ nonce: N2 }), receipt,
        }),
      ]);
      assert.equal(a.kind, 'settled', JSON.stringify(a));
      assert.equal(b.kind, 'settled', JSON.stringify(b));
      assert.equal(store.txReserved.size, 0);
    } finally {
      await fac.close();
    }
  });
});

test('bare then nonced and nonced then bare both refuse the second settlement', async () => {
  const storeBareFirst = new ChallengeStore();
  setActiveChallengeStore(storeBareFirst);
  const fac = await listenFac();
  try {
    const bare = await settleOnce({
      store: storeBareFirst, fac, challengeNonce: `0x${'91'.repeat(32)}`,
      paymentHeader: header({ nonce: N1 }), receipt: legacyOrderReceipt(),
    });
    assert.equal(bare.kind, 'settled', JSON.stringify(bare));
    await withFlag('true', async () => {
      const nonced = await settleOnce({
        store: storeBareFirst, fac, challengeNonce: `0x${'92'.repeat(32)}`,
        paymentHeader: header({ nonce: N2 }), receipt: batchIdentical(),
      });
      assert.equal(nonced.kind, 'failed');
      assert.equal(nonced.reason || nonced.code, 'payment_replayed');
    });
  } finally {
    await fac.close();
  }

  const storeNoncedFirst = new ChallengeStore();
  setActiveChallengeStore(storeNoncedFirst);
  const fac2 = await listenFac();
  try {
    await withFlag('true', async () => {
      const nonced = await settleOnce({
        store: storeNoncedFirst, fac: fac2, challengeNonce: `0x${'93'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt: batchIdentical(),
      });
      assert.equal(nonced.kind, 'settled', JSON.stringify(nonced));
    });
    const bare = await settleOnce({
      store: storeNoncedFirst, fac: fac2, challengeNonce: `0x${'94'.repeat(32)}`,
      paymentHeader: header({ nonce: N2 }), receipt: legacyOrderReceipt(),
    });
    assert.equal(bare.kind, 'failed');
    assert.equal(bare.reason || bare.code, 'payment_replayed');
  } finally {
    await fac2.close();
  }
});

test('concurrent bare and nonced for the same tx: only one settles, both arrival orders', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    const bare = `base:${TX}`;
    assert.equal(store.reserveSettlement({
      bare, composite: `${bare}|${N1}`, authKey: 'auth-1', owner: 'n', leaseMs: 60_000,
    }), true);
    assert.equal(store.reserveTx(bare, 'auth-2', 'b', 60_000), false);
    store.releaseTx(`${bare}|${N1}`, 'auth-1', 'n');
    assert.equal(store.reserveTx(bare, 'auth-2', 'b', 60_000), true);
    assert.equal(store.reserveSettlement({
      bare, composite: `${bare}|${N2}`, authKey: 'auth-3', owner: 'n2', leaseMs: 60_000,
    }), false);
    store.releaseTx(bare, 'auth-2', 'b');

    const dir = mkdtempSync(path.join(tmpdir(), 'chit-batch-mixed-'));
    const file = path.join(dir, 'store.json');
    new DurableChallengeStore(file, { createIfMissing: true });
    const childPath = fileURLToPath(new URL('./support/reserve-settlement-race-child.mjs', import.meta.url));
    const race = async (firstBare) => {
      const left = fork(childPath, [file], { execArgv: [] });
      const right = fork(childPath, [file], { execArgv: [] });
      let seq = 0;
      const ask = (child, msg) => {
        const id = ++seq;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`mixed race timeout ${id}`)), 15000);
          const on = (row) => {
            if (!row || row.id !== id) return;
            clearTimeout(timer);
            child.off('message', on);
            resolve(row);
          };
          child.on('message', on);
          child.send({ id, ...msg });
        });
      };
      try {
        const bareMsg = { cmd: 'reserveBare', bare, owner: 'bare', spend: true };
        const noncedMsg = {
          cmd: 'reserve', bare, composite: `${bare}|${N1}`, owner: 'nonced', spend: true,
        };
        const [a, b] = firstBare
          ? await Promise.all([ask(left, bareMsg), ask(right, noncedMsg)])
          : await Promise.all([ask(left, noncedMsg), ask(right, bareMsg)]);
        assert.equal(a.error, null, a.error);
        assert.equal(b.error, null, b.error);
        assert.equal(Number(a.ok) + Number(b.ok), 1);
      } finally {
        left.kill();
        right.kill();
      }
    };
    await race(true);
    writeFileSync(file, JSON.stringify({
      map: [], spent: [], authSpent: [], txSpent: [], txFacts: [], txReserved: [], authReserved: [], pending: [],
    }));
    await race(false);
  });
});

test('restart loads legacy bare entries and composite entries', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit-batch-restart-'));
  const file = path.join(dir, 'store.json');
  const first = new DurableChallengeStore(file, { createIfMissing: true });
  first.markTxSpent(`base:${TX}`, { amount: '2000' });
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(raw.txSpent, [`base:${TX}`]);
  const reopened = new DurableChallengeStore(file, { createIfMissing: false });
  assert.equal(reopened.isTxSpent(`base:${TX}`), true);
  assert.equal(reopened.isBareTxSpent(`base:${TX}`), true);
  reopened.markTxSpent(`base:${TX}|${N1}`, { amount: '2000' });
  const again = new DurableChallengeStore(file, { createIfMissing: false });
  assert.equal(again.isTxSpent(`base:${TX}|${N1}`), true);
  assert.equal(again.isBareTxSpent(`base:${TX}`), true);
  assert.equal(again.reserveTx(`base:${TX}`, null, 'bare', 1000), false);
  assert.equal(again.reserveSettlement({
    bare: `base:${TX}`, composite: `base:${TX}|${N2}`, owner: 'n', leaseMs: 1000,
  }), false);

  const legacyFile = path.join(dir, 'legacy.json');
  writeFileSync(legacyFile, JSON.stringify({
    map: [], spent: [], authSpent: [], txSpent: [`base:${TX}`], txFacts: [], txReserved: [], authReserved: [], pending: [],
  }));
  const legacy = new DurableChallengeStore(legacyFile, { createIfMissing: false });
  assert.equal(legacy.isBareTxSpent(`base:${TX}`), true);
});

test('adversarial pairing refusals', async () => {
  await withFlag('true', async () => {
    const opts = (authorization) => ({
      challenge: { asset: USDC, amount: '2000', network: 'base' },
      expectedPayTo: HOUSE,
      authorization,
      facilitatorPayer: authorization.from,
    });

    const decoy = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, OTHER, 2000n, '0x1'),
      transferLog(PAYER_B, HOUSE, 2000n, '0x2'),
    ]);
    assert.equal(confirmEvmReceipt(decoy, opts({ from: PAYER, nonce: N1 })).ok, false);

    const twoAuthOneTransfer = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, HOUSE, 2000n, '0x1'),
      authLog(PAYER, N2, '0x2'),
    ]);
    assert.equal(confirmEvmReceipt(twoAuthOneTransfer, opts({ from: PAYER, nonce: N1 })).ok, true);
    assert.equal(confirmEvmReceipt(twoAuthOneTransfer, opts({ from: PAYER, nonce: N2 })).ok, false);

    const intervening = receiptOf([
      authLog(PAYER, N1, '0x0'),
      authLog(PAYER, N2, '0x1'),
      transferLog(PAYER, HOUSE, 2000n, '0x2'),
    ]);
    assert.equal(confirmEvmReceipt(intervening, opts({ from: PAYER, nonce: N1 })).ok, false);

    const router = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, ROUTER, 2000n, '0x1'),
    ]);
    assert.equal(confirmEvmReceipt(router, opts({ from: PAYER, nonce: N1 })).ok, false);

    const dupAuth = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, HOUSE, 2000n, '0x1'),
      authLog(PAYER, N1, '0x2'),
      transferLog(PAYER, HOUSE, 2000n, '0x3'),
    ]);
    assert.equal(confirmEvmReceipt(dupAuth, opts({ from: PAYER, nonce: N1 })).ok, false);

    const under = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, HOUSE, 1999n, '0x1'),
      authLog(PAYER, N2, '0x2'),
      transferLog(PAYER, HOUSE, 2000n, '0x3'),
    ]);
    assert.equal(confirmEvmReceipt(under, opts({ from: PAYER, nonce: N1 })).ok, false);
    const sibling = confirmEvmReceipt(under, opts({ from: PAYER, nonce: N2 }));
    assert.equal(sibling.ok, true);
    assert.equal(sibling.amount, '2000');

    const over = confirmEvmReceipt(receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, HOUSE, 2500n, '0x1'),
    ]), opts({ from: PAYER, nonce: N1 }));
    assert.equal(over.ok, true);
    assert.equal(over.amount, '2500');
    assert.equal(over.transferCount, 1);
  });
});

test('late issue of one batched authorization leaves the sibling free', async () => {
  await withFlag('true', async () => {
    process.env.X402_LATE_ISSUE = '1';
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    const receipt = batchIdentical();
    try {
      const pendingHeader = header({ nonce: N1 });
      const nonce = `0x${'81'.repeat(32)}`;
      store.put(nonce, {
        resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
        issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
      });
      const pending = await settleBoundPayment({
        req: { headers: { 'x-payment': pendingHeader }, method: 'POST', path: '/v1/chat/completions' },
        taskId: 'late-batch-1',
        cfg: {
          enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
          gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: '2000',
          challengeTtlMs: 120000, defaultRail: 'usdc', lateIssue: true,
          lateForcePaymentOnly: true,
          lateSigner: () => 'jws.late.batch',
          lateAppendLog: () => {},
          chainReader: async () => ({ ok: false, pending: true }),
        },
        priceBody: {}, amount: '2000', baseUrl: 'https://api.chit402.com', resource: RESOURCE,
        store, paymentHeader: pendingHeader, clientVersion: 2, nonce,
        serveStoredResponse: false, resolveQuote: async () => '2000',
      });
      assert.equal(pending.code, 'settle_pending', JSON.stringify(pending));
      const sibling = await settleOnce({
        store, fac, challengeNonce: `0x${'82'.repeat(32)}`,
        paymentHeader: header({ nonce: N2 }), receipt,
      });
      assert.equal(sibling.kind, 'settled', JSON.stringify(sibling));
      const row = store.listLate()[0];
      const issued = await resolveLateRecord(store, row, {
        cfg: {
          lateIssue: true, payTo: HOUSE, network: 'base',
          lateForcePaymentOnly: true,
          chainReader: chainReaderFor(receipt),
        },
        signer: () => 'jws.late.batch',
        appendLog: () => {},
        forcePaymentOnly: true,
        chainReader: chainReaderFor(receipt),
      });
      assert.ok(issued.jws, JSON.stringify(issued));
      const again = await resolveLateRecord(store, store.getLate(row.pending_id), {
        cfg: { lateIssue: true, payTo: HOUSE, network: 'base', chainReader: chainReaderFor(receipt) },
        signer: () => 'jws.late.batch.2',
        appendLog: () => {},
        forcePaymentOnly: true,
        chainReader: chainReaderFor(receipt),
      });
      assert.equal(again.jws, issued.jws);
    } finally {
      delete process.env.X402_LATE_ISSUE;
      await fac.close();
    }
  });
});

test('book rows for two batched authorizations stay distinct across reload', async () => {
  await withFlag('true', async () => {
    const { UsageSettledLedger, recordSettleBookRow } = await import('../src/usage-settled.js');
    const { AgentRegistry } = await import('../src/agent-registry.js');
    const dir = mkdtempSync(path.join(tmpdir(), 'chit-batch-book-'));
    const ledger = new UsageSettledLedger({ dir, persist: true });
    const registry = new AgentRegistry();
    const first = await recordSettleBookRow({
      taskId: 'book-1', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N1,
    });
    const second = await recordSettleBookRow({
      taskId: 'book-2', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N2,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, false);
    assert.notEqual(first.entry.task_id, second.entry.task_id);
    assert.equal(ledger.entries.filter((e) => e.payment_ref === `base:${TX}`).length, 2);
    const agentId = first.entry.agent_id;
    const forks = ledger.seqReport(agentId).duplicate_rows.filter((f) => f.kind === 'duplicate_payment_ref');
    assert.equal(forks.length, 0);
    assert.equal((ledger._forks.get(Number(agentId)) || []).filter((f) => f.kind === 'duplicate_payment_ref').length, 0);
    const replay = await recordSettleBookRow({
      taskId: 'book-1', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N1,
    });
    assert.equal(replay.duplicate, true);
    const reloaded = new UsageSettledLedger({ dir, persist: true });
    await reloaded.ready;
    assert.equal(reloaded.entries.filter((e) => e.payment_ref === `base:${TX}`).length, 2);
    assert.equal(reloaded.findByRef(`base:${TX}`, N1)?.task_id, 'book-1');
    assert.equal(reloaded.findByRef(`base:${TX}`, N2)?.task_id, 'book-2');
  });
});

test('house booking facts resolve each identical batched authorization', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    const receipt = batchIdentical();
    try {
      const first = await settleOnce({
        store, fac, challengeNonce: `0x${'41'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt,
      });
      const second = await settleOnce({
        store, fac, challengeNonce: `0x${'42'.repeat(32)}`,
        paymentHeader: header({ nonce: N2 }), receipt,
      });
      assert.equal(first.kind, 'settled');
      assert.equal(second.kind, 'settled');
      const facts = store.txFactsMatching(`base:${TX}`);
      const composites = facts.filter((row) => String(row.key).includes('|'));
      assert.equal(composites.length, 2);
      const rec1 = store.replayRecord(`0x${'41'.repeat(32)}`);
      const rec2 = store.replayRecord(`0x${'42'.repeat(32)}`);
      assert.equal(String(rec1.settlement.authNonce).replace(/^0x/, ''), N1.slice(2));
      assert.equal(String(rec2.settlement.authNonce).replace(/^0x/, ''), N2.slice(2));
      assert.equal(rec1.settlement.logIndex, 1);
      assert.equal(rec2.settlement.logIndex, 3);
    } finally {
      await fac.close();
    }
  });
});

test('payer mismatch on one batched authorization marks only that composite spent', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    const receipt = batchTwoPayers();
    try {
      store.put(`0x${'51'.repeat(32)}`, {
        resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
        issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
      });
      const mismatch = await settleBoundPayment({
        req: { headers: {}, method: 'POST', path: '/v1/chat/completions' },
        taskId: 't-mismatch',
        cfg: {
          enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
          gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: '2000',
          challengeTtlMs: 120000, defaultRail: 'usdc',
          chainReader: async () => ({
            ok: true, confirmed: true, amount: '2000', payer: OTHER, payTo: HOUSE,
            authorizer: PAYER, asset: USDC, transferCount: 1, logIndex: 1, localLogIndex: 1,
            blockNumber: 16,
          }),
        },
        priceBody: {}, amount: '2000', baseUrl: 'https://api.chit402.com', resource: RESOURCE,
        store, paymentHeader: header({ from: PAYER, nonce: N1 }), clientVersion: 2,
        nonce: `0x${'51'.repeat(32)}`, serveStoredResponse: false, resolveQuote: async () => '2000',
        expectedPayer: PAYER,
      });
      assert.equal(mismatch.code, 'payer_mismatch', JSON.stringify(mismatch));
      assert.equal(store.isTxSpent(`base:${TX}|${N1}`), true);
      assert.equal(store.isTxSpent(`base:${TX}`), false);
      const facB = await listenFac({ payer: PAYER_B });
      try {
        const sibling = await settleOnce({
          store, fac: facB, challengeNonce: `0x${'52'.repeat(32)}`,
          paymentHeader: header({ from: PAYER_B, nonce: N2 }), receipt, payer: PAYER_B,
        });
        assert.equal(sibling.kind, 'settled', JSON.stringify(sibling));
      } finally {
        await facB.close();
      }
    } finally {
      await fac.close();
    }
  });
});

test('reserveTx bare path still works and composite keys persist as strings', () => {
  const store = new ChallengeStore();
  assert.equal(store.reserveTx(`base:${TX}`, 'a', 'owner', 1000), true);
  store.markTxSpent(`base:${TX}|${N1}`);
  const dumped = store.dumpState();
  assert.equal(dumped.txSpent.includes(`base:${TX}|${N1}`), true);
  const loaded = new ChallengeStore();
  loaded.loadState({
    map: [], spent: [], authSpent: [], txSpent: [`base:${TX}`], txFacts: [],
    txReserved: [], authReserved: [], pending: [],
  });
  assert.equal(loaded.isTxSpent(`base:${TX}`), true);
  assert.equal(evmAuthKey('base', USDC, PAYER, N1).endsWith(N1), true);
});

function wantPair(extra = {}) {
  return {
    token: USDC, from: PAYER, to: HOUSE, value: '2000', authNonce: N1, ...extra,
  };
}

function approvalLog(owner, spender, value, logIndex) {
  return {
    address: USDC,
    topics: [APPROVAL, pad(owner), pad(spender)],
    data: ethers.toBeHex(value, 32),
    logIndex: logIndex != null ? logIndex : '0x1',
  };
}

function storeWithoutReserve(inner = new ChallengeStore()) {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'reserveTx' || prop === 'reserveSettlement') return undefined;
      if (prop === 'findLate') return () => null;
      if (prop === 'putLate') {
        return (row) => {
          if (!row || !row.pending_id) return { ok: false, reason: 'replay_store_unavailable' };
          target.late.push(row);
          return { ok: true, row };
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function listenRpc(receipt) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      let result = null;
      if (body.method === 'eth_getTransactionReceipt') result = receipt;
      if (body.method === 'eth_getBlockByNumber') {
        const tag = body.params?.[0];
        result = {
          number: tag === 'finalized' ? '0x20' : (receipt.blockNumber || '0x10'),
          hash: receipt.blockHash,
          timestamp: '0x64',
        };
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((r) => server.close(r)),
    });
  }));
}

function parkedFetch(receipt) {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    let result = null;
    if (body.method === 'eth_getTransactionReceipt') result = receipt;
    if (body.method === 'eth_getBlockByNumber') {
      result = { hash: receipt.blockHash, timestamp: '0x64', number: receipt.blockNumber };
    }
    const payload = JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result });
    return {
      ok: true,
      text: async () => payload,
      json: async () => JSON.parse(payload),
    };
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('pairedTransferIndex accepts bare and 0x token from to and refuses bad pairings', async () => {
  await withFlag('true', async () => {
    const logs = batchIdentical().logs;
    assert.equal(pairedTransferIndex(logs, wantPair()), 1);
    assert.equal(pairedTransferIndex(logs, wantPair({ authNonce: N2 })), 3);
    assert.equal(pairedTransferIndex(logs, wantPair({
      token: BARE_USDC, from: BARE_PAYER, to: BARE_HOUSE,
    })), 1);
    assert.equal(localTransferIndex(logs, wantPair({
      token: BARE_USDC, from: `0x${BARE_PAYER}`, to: BARE_HOUSE, authNonce: N2,
    })), 3);
    assert.equal(pairedTransferIndex(logs, wantPair({ value: 'not-a-uint' })), null);
    assert.equal(pairedTransferIndex(logs, wantPair({ value: '2000.5' })), null);

    const foreign = receiptOf([
      { ...authLog(PAYER, N1, '0x0'), address: OTHER },
      { ...transferLog(PAYER, HOUSE, 2000n, '0x1'), address: OTHER },
      authLog(PAYER, N1, '0x2'),
      transferLog(PAYER, HOUSE, 2000n, '0x3'),
    ]);
    assert.equal(pairedTransferIndex(foreign.logs, wantPair({ token: BARE_USDC })), 3);

    const approvalNext = receiptOf([
      authLog(PAYER, N1, '0x0'),
      approvalLog(PAYER, HOUSE, 2000n, '0x1'),
    ]);
    assert.equal(pairedTransferIndex(approvalNext.logs, wantPair()), null);
    assert.equal(confirmEvmReceipt(approvalNext, {
      challenge: { asset: USDC, amount: '2000', network: 'base' },
      expectedPayTo: HOUSE,
      authorization: { from: PAYER, nonce: N1 },
      facilitatorPayer: PAYER,
    }).ok, false);

    const wrongFrom = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(OTHER, HOUSE, 2000n, '0x1'),
    ]);
    assert.equal(pairedTransferIndex(wrongFrom.logs, wantPair()), null);

    const lastAuth = receiptOf([
      transferLog(PAYER, HOUSE, 2000n, '0x0'),
      authLog(PAYER, N1, '0x1'),
    ]);
    assert.equal(pairedTransferIndex(lastAuth.logs, wantPair()), null);

    const dupAuth = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, HOUSE, 2000n, '0x1'),
      authLog(PAYER, N1, '0x2'),
      transferLog(PAYER, HOUSE, 2000n, '0x3'),
    ]);
    assert.equal(pairedTransferIndex(dupAuth.logs, wantPair()), null);

    const interveningToken = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER_B, HOUSE, 1n, '0x1'),
      transferLog(PAYER, HOUSE, 2000n, '0x2'),
    ]);
    assert.equal(pairedTransferIndex(interveningToken.logs, wantPair()), null);

    const interveningOther = receiptOf([
      authLog(PAYER, N1, '0x0'),
      { ...transferLog(PAYER, HOUSE, 2000n, '0x1'), address: OTHER },
      transferLog(PAYER, HOUSE, 2000n, '0x2'),
    ]);
    assert.equal(pairedTransferIndex(interveningOther.logs, wantPair()), 2);
  });
});

test('paymentForRow agreeParkedReceipt and rereadBaseObservation pair bare-token batched transfers', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    const receipt = batchIdentical();
    const rpc = await listenRpc(receipt);
    try {
      const first = await settleOnce({
        store, fac, challengeNonce: `0x${'61'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt,
      });
      const second = await settleOnce({
        store, fac, challengeNonce: `0x${'62'.repeat(32)}`,
        paymentHeader: header({ nonce: N2 }), receipt,
      });
      assert.equal(first.kind, 'settled', JSON.stringify(first));
      assert.equal(second.kind, 'settled', JSON.stringify(second));

      const rec1 = store.replayRecord(`0x${'61'.repeat(32)}`);
      const rec2 = store.replayRecord(`0x${'62'.repeat(32)}`);
      assert.equal(String(rec1.settlement.token).startsWith('0x'), false);
      const { houseAuthorizationKey } = await import('../src/v13-issue.js');
      assert.equal(paymentForRow(store, { txHash: TX.slice(2) }), null);
      const bound1 = houseAuthorizationKey({
        chainId: 8453,
        token: rec1.settlement.token,
        authorizer: rec1.settlement.authorizer,
        nonce: rec1.settlement.authNonce,
      });
      const bound2 = houseAuthorizationKey({
        chainId: 8453,
        token: rec2.settlement.token,
        authorizer: rec2.settlement.authorizer,
        nonce: rec2.settlement.authNonce,
      });
      const got1 = paymentForRow(store, { txHash: TX.slice(2), paymentRef: bound1.hex });
      const got2 = paymentForRow(store, { txHash: `0x${TX.slice(2)}`, paymentRef: bound2.hex });
      assert.ok(got1);
      assert.ok(got2);
      assert.equal(got1.nonce, String(rec1.settlement.authNonce).replace(/^0x/, ''));
      assert.equal(got2.nonce, String(rec2.settlement.authNonce).replace(/^0x/, ''));
      assert.equal(got1.token, BARE_USDC);
      assert.equal(got2.token, BARE_USDC);

      const parked1 = await agreeParkedReceipt(
        ['http://primary.example.test/rpc', 'http://secondary.example.org/rpc'],
        parkedFetch(receipt),
        TX.slice(2),
        { ...got1, nonce: got1.nonce },
        2000,
      );
      const parked2 = await agreeParkedReceipt(
        ['http://primary.example.test/rpc', 'http://secondary.example.org/rpc'],
        parkedFetch(receipt),
        TX.slice(2),
        got2,
        2000,
      );
      assert.equal(parked1.ok, true, JSON.stringify(parked1));
      assert.equal(parked2.ok, true, JSON.stringify(parked2));
      assert.equal(parked1.observation.localLogIndex, 1);
      assert.equal(parked2.observation.localLogIndex, 3);

      const obs1 = await rereadBaseObservation({
        ...rec1, network: 'base', asset: USDC, payTo: HOUSE, payer: PAYER,
      }, { baseRpcUrl: rpc.url });
      const obs2 = await rereadBaseObservation({
        ...rec2, network: 'base', asset: USDC, payTo: HOUSE, payer: PAYER,
      }, { baseRpcUrl: rpc.url });
      assert.equal(obs1.localLogIndex, 1);
      assert.equal(obs2.localLogIndex, 3);
    } finally {
      await fac.close();
      await rpc.close();
    }
  });
});

test('in-memory inflight fallback covers composite bare and sibling keys', async () => {
  const runGated = async ({ flag, nonce, challengeNonce, store, fac, gate, receipt }) => withFlag(flag, () => settleBoundPayment({
    req: { headers: { 'x-payment': header({ nonce }), 'x-payment-nonce': challengeNonce }, method: 'POST', path: '/v1/chat/completions' },
    taskId: `t-${challengeNonce.slice(0, 10)}`,
    cfg: {
      enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
      gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: '2000',
      challengeTtlMs: 120000, defaultRail: 'usdc',
      chainReader: async (args) => {
        await gate;
        return chainReaderFor(receipt)(args);
      },
    },
    priceBody: {}, amount: '2000', baseUrl: 'https://api.chit402.com', resource: RESOURCE,
    store, paymentHeader: header({ nonce }), clientVersion: 2, nonce: challengeNonce,
    serveStoredResponse: false, resolveQuote: async () => '2000',
  }));

  {
    const inner = new ChallengeStore();
    const store = storeWithoutReserve(inner);
    setActiveChallengeStore(store);
    const fac = await listenFac();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    try {
      await withFlag('true', async () => {
        inner.put(`0x${'71'.repeat(32)}`, {
          resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
          issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
        });
        inner.put(`0x${'72'.repeat(32)}`, {
          resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
          issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
        });
        const firstP = runGated({
          flag: 'true', nonce: N1, challengeNonce: `0x${'71'.repeat(32)}`, store, fac, gate,
          receipt: singleReceipt(),
        });
        await sleep(80);
        const blocked = await settleOnce({
          store, fac, challengeNonce: `0x${'72'.repeat(32)}`,
          paymentHeader: header({ nonce: N1 }), receipt: singleReceipt(),
        });
        assert.equal(blocked.kind, 'failed');
        assert.equal(blocked.reason || blocked.code, 'payment_replayed');
        release();
        const first = await firstP;
        assert.equal(first.kind, 'settled', JSON.stringify(first));
      });
    } finally {
      await fac.close();
    }
  }

  {
    const inner = new ChallengeStore();
    const store = storeWithoutReserve(inner);
    setActiveChallengeStore(store);
    const fac = await listenFac();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    try {
      await withFlag('true', async () => {
        inner.put(`0x${'73'.repeat(32)}`, {
          resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
          issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
        });
        inner.put(`0x${'74'.repeat(32)}`, {
          resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
          issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
        });
        const firstP = runGated({
          flag: 'true', nonce: N1, challengeNonce: `0x${'73'.repeat(32)}`, store, fac, gate,
          receipt: batchIdentical(),
        });
        await sleep(80);
        const sibling = runGated({
          flag: 'true', nonce: N2, challengeNonce: `0x${'74'.repeat(32)}`, store, fac, gate,
          receipt: batchIdentical(),
        });
        await sleep(40);
        release();
        const [a, b] = await Promise.all([firstP, sibling]);
        assert.equal(a.kind, 'settled', JSON.stringify(a));
        assert.equal(b.kind, 'settled', JSON.stringify(b));
      });
    } finally {
      await fac.close();
    }
  }

  {
    const inner = new ChallengeStore();
    const store = storeWithoutReserve(inner);
    setActiveChallengeStore(store);
    const fac = await listenFac();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    try {
      inner.put(`0x${'75'.repeat(32)}`, {
        resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
        issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
      });
      const firstP = runGated({
        flag: null, nonce: N1, challengeNonce: `0x${'75'.repeat(32)}`, store, fac, gate,
        receipt: legacyOrderReceipt(),
      });
      await sleep(80);
      const nonced = await withFlag('true', () => settleOnce({
        store, fac, challengeNonce: `0x${'76'.repeat(32)}`,
        paymentHeader: header({ nonce: N2 }), receipt: batchIdentical(),
      }));
      assert.equal(nonced.kind, 'failed');
      assert.equal(nonced.reason || nonced.code, 'payment_replayed');
      release();
      const first = await firstP;
      assert.equal(first.kind, 'settled', JSON.stringify(first));
    } finally {
      await fac.close();
    }
  }

  {
    const inner = new ChallengeStore();
    const store = storeWithoutReserve(inner);
    setActiveChallengeStore(store);
    const fac = await listenFac();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    try {
      await withFlag('true', async () => {
        inner.put(`0x${'77'.repeat(32)}`, {
          resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
          issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
        });
        const firstP = runGated({
          flag: 'true', nonce: N1, challengeNonce: `0x${'77'.repeat(32)}`, store, fac, gate,
          receipt: singleReceipt(),
        });
        await sleep(80);
        delete process.env[FLAG];
        const bare = await settleOnce({
          store, fac, challengeNonce: `0x${'78'.repeat(32)}`,
          paymentHeader: header({ nonce: N2 }), receipt: legacyOrderReceipt({ nonce: N2 }),
        });
        process.env[FLAG] = 'true';
        assert.equal(bare.kind, 'failed');
        assert.equal(bare.reason || bare.code, 'payment_replayed');
        release();
        const first = await firstP;
        assert.equal(first.kind, 'settled', JSON.stringify(first));
      });
    } finally {
      await fac.close();
    }
  }

  {
    const inner = new ChallengeStore();
    const store = storeWithoutReserve(inner);
    setActiveChallengeStore(store);
    const fac = await listenFac();
    try {
      await withFlag('true', async () => {
        inner.put(`0x${'79'.repeat(32)}`, {
          resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
          issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
        });
        const failed = await settleBoundPayment({
          req: { headers: {}, method: 'POST', path: '/v1/chat/completions' },
          taskId: 't-inflight-release',
          cfg: {
            enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
            gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: '2000',
            challengeTtlMs: 120000, defaultRail: 'usdc', lateIssue: false,
            chainReader: async () => ({ ok: false, pending: true }),
          },
          priceBody: {}, amount: '2000', baseUrl: 'https://api.chit402.com', resource: RESOURCE,
          store, paymentHeader: header({ nonce: N1 }), clientVersion: 2, nonce: `0x${'79'.repeat(32)}`,
          serveStoredResponse: false, resolveQuote: async () => '2000',
        });
        assert.notEqual(failed.kind, 'settled');
        const retry = await settleOnce({
          store, fac, challengeNonce: `0x${'7a'.repeat(32)}`,
          paymentHeader: header({ nonce: N1 }), receipt: singleReceipt(),
        });
        assert.equal(retry.kind, 'settled', JSON.stringify(retry));
      });
    } finally {
      await fac.close();
    }
  }
});

test('adapter and durable store refuse spent keys and live leases', () => {
  const bare = `base:${TX}`;
  const composite = `${bare}|${N1}`;
  const sibling = `${bare}|${N2}`;
  const exercise = (store) => {
    assert.equal(store.isBareTxSpent(bare), false);
    store.markTxSpent(composite, { amount: '2000' });
    assert.equal(store.isTxSpent(composite), true);
    assert.equal(store.isBareTxSpent(bare), true);
    assert.equal(store.reserveTx(bare, 'auth-bare', 'bare', 60_000), false);
    assert.equal(store.reserveSettlement({
      bare, composite: sibling, authKey: 'auth-sib', owner: 'n2', leaseMs: 60_000,
    }), true);
    store.releaseTx(sibling, 'auth-sib', 'n2');

    const live = new ChallengeStore();
    live.markTxSpent(bare);
    assert.equal(live.isBareTxSpent(bare), true);
    assert.equal(live.reserveSettlement({
      bare, composite, owner: 'n', leaseMs: 60_000,
    }), false);

    const spentC = new ChallengeStore();
    spentC.markTxSpent(composite);
    assert.equal(spentC.reserveSettlement({
      bare, composite, owner: 'n', leaseMs: 60_000,
    }), false);

    const authSpent = new ChallengeStore();
    authSpent.markAuthSpent('auth-1', bare);
    assert.equal(authSpent.reserveSettlement({
      bare, composite, authKey: 'auth-1', owner: 'n', leaseMs: 60_000,
    }), false);

    const bareLease = new ChallengeStore();
    assert.equal(bareLease.reserveTx(bare, 'auth-b', 'bare', 60_000), true);
    assert.equal(bareLease.reserveSettlement({
      bare, composite, authKey: 'auth-n', owner: 'n', leaseMs: 60_000,
    }), false);
    bareLease.releaseTx(bare, 'auth-b', 'bare');

    const held = new ChallengeStore();
    assert.equal(held.reserveSettlement({
      bare, composite, authKey: 'auth-n', owner: 'owner-a', leaseMs: 60_000,
    }), true);
    assert.equal(held.reserveSettlement({
      bare, composite, authKey: 'auth-n', owner: 'owner-b', leaseMs: 60_000,
    }), false);
    assert.equal(held.reserveSettlement({
      bare, composite: sibling, authKey: 'auth-n', owner: 'owner-b', leaseMs: 60_000,
    }), false);
    assert.equal(held.hasLiveLeasePrefix(bare), true);
    assert.equal(held.reserveTx(bare, 'auth-bare', 'bare', 60_000), false);
    assert.equal(held.releaseTx(composite, 'auth-n', 'owner-a'), true);
    assert.equal(held.hasLiveLeasePrefix(bare), false);
    held.putTxFacts(composite, { amount: '2000', nonce: 'c1' });
    held.putTxFacts(bare, { amount: '2000', nonce: 'bare' });
    const matched = held.txFactsMatching(bare);
    assert.equal(matched.some((row) => row.key === composite), true);
    assert.equal(matched.some((row) => row.key === bare), true);
    assert.equal(held.reserveSettlement({
      bare, composite, authKey: 'auth-n', owner: 'owner-b', leaseMs: 60_000,
    }), true);
    held.releaseTx(composite, 'auth-n', 'owner-b');
  };

  exercise(new ChallengeStore());

  const dir = mkdtempSync(path.join(tmpdir(), 'chit-batch-durable-'));
  const file = path.join(dir, 'store.json');
  const durable = new DurableChallengeStore(file, { createIfMissing: true });
  durable.markTxSpent(composite, { amount: '2000', nonce: 'c1' });
  assert.equal(durable.isBareTxSpent(bare), true);
  assert.equal(durable.reserveSettlement({
    bare, composite: sibling, owner: 'n2', leaseMs: 60_000,
  }), true);
  durable.releaseTx(sibling, null, 'n2');
  durable.putTxFacts(composite, { amount: '2000', nonce: 'c1' });
  durable.putTxFacts(bare, { amount: '9', nonce: 'bare' });
  const matched = durable.txFactsMatching(bare);
  assert.equal(matched.some((row) => row.key === composite), true);
  const freshFile = path.join(dir, 'fresh.json');
  const fresh = new DurableChallengeStore(freshFile, { createIfMissing: true });
  assert.equal(fresh.reserveSettlement({
    bare, composite, authKey: 'auth-n', owner: 'owner-a', leaseMs: 60_000,
  }), true);
  assert.equal(fresh.reserveTx(bare, 'auth-b', 'bare', 60_000), false);
  assert.equal(fresh.releaseTx(composite, 'auth-n', 'owner-a'), true);
  assert.equal(fresh.reserveTx(bare, 'auth-b', 'bare', 60_000), true);
});

test('late-issuing the first batched authorization leaves the sibling free', async () => {
  await withFlag('true', async () => {
    process.env.X402_LATE_ISSUE = '1';
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    const receipt = batchIdentical();
    try {
      const pendingHeader = header({ nonce: N1 });
      const nonce = `0x${'83'.repeat(32)}`;
      store.put(nonce, {
        resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
        issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
      });
      const pending = await settleBoundPayment({
        req: { headers: { 'x-payment': pendingHeader }, method: 'POST', path: '/v1/chat/completions' },
        taskId: 'late-batch-first',
        cfg: {
          enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
          gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: '2000',
          challengeTtlMs: 120000, defaultRail: 'usdc', lateIssue: true,
          lateForcePaymentOnly: true,
          lateSigner: () => 'jws.late.first',
          lateAppendLog: () => {},
          chainReader: async () => ({ ok: false, pending: true }),
        },
        priceBody: {}, amount: '2000', baseUrl: 'https://api.chit402.com', resource: RESOURCE,
        store, paymentHeader: pendingHeader, clientVersion: 2, nonce,
        serveStoredResponse: false, resolveQuote: async () => '2000',
      });
      assert.equal(pending.code, 'settle_pending', JSON.stringify(pending));
      const row = store.listLate()[0];
      await assert.rejects(() => resolveLateRecord(store, row, {
        cfg: {
          lateIssue: true, payTo: HOUSE, network: 'base',
          lateForcePaymentOnly: true,
          crashBeforeLedger: true,
          chainReader: chainReaderFor(receipt),
        },
        signer: () => 'jws.late.first',
        appendLog: () => {},
        forcePaymentOnly: true,
        crashBeforeLedger: true,
        chainReader: chainReaderFor(receipt),
      }));
      assert.equal(store.txReserved.size, 0);
      const issued = await resolveLateRecord(store, store.getLate(row.pending_id), {
        cfg: {
          lateIssue: true, payTo: HOUSE, network: 'base',
          lateForcePaymentOnly: true,
          chainReader: chainReaderFor(receipt),
        },
        signer: () => 'jws.late.first',
        appendLog: () => {},
        forcePaymentOnly: true,
        chainReader: chainReaderFor(receipt),
      });
      assert.ok(issued.jws, JSON.stringify(issued));
      assert.equal(store.isTxSpent(`base:${TX}|${N1}`), true);
      assert.equal(store.isTxSpent(`base:${TX}`), false);
      const issuedRow = store.getLate(row.pending_id);
      assert.equal(issuedRow.public_receipt?.auth_nonce, N1);
      const sibling = await settleOnce({
        store, fac, challengeNonce: `0x${'84'.repeat(32)}`,
        paymentHeader: header({ nonce: N2 }), receipt,
      });
      assert.equal(sibling.kind, 'settled', JSON.stringify(sibling));
      const replay = await settleOnce({
        store, fac, challengeNonce: `0x${'85'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt,
      });
      assert.equal(replay.kind, 'failed');
      assert.equal(replay.reason || replay.code, 'payment_replayed');
      const again = await resolveLateRecord(store, store.getLate(row.pending_id), {
        cfg: { lateIssue: true, payTo: HOUSE, network: 'base', chainReader: chainReaderFor(receipt) },
        signer: () => 'jws.late.first.2',
        appendLog: () => {},
        forcePaymentOnly: true,
        chainReader: chainReaderFor(receipt),
      });
      assert.equal(again.jws, issued.jws);
    } finally {
      delete process.env.X402_LATE_ISSUE;
      await fac.close();
    }
  });
});

test('late-issue bare and nonced collisions fail closed in both orders', async () => {
  process.env.X402_LATE_ISSUE = '1';
  const fac = await listenFac();
  try {
    const storeNonced = new ChallengeStore();
    setActiveChallengeStore(storeNonced);
    await withFlag('true', async () => {
      const pendingHeader = header({ nonce: N1 });
      const nonce = `0x${'86'.repeat(32)}`;
      storeNonced.put(nonce, {
        resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
        issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
      });
      const pending = await settleBoundPayment({
        req: { headers: { 'x-payment': pendingHeader }, method: 'POST', path: '/v1/chat/completions' },
        taskId: 'late-nonced-first',
        cfg: {
          enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
          gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: '2000',
          challengeTtlMs: 120000, defaultRail: 'usdc', lateIssue: true,
          lateForcePaymentOnly: true,
          lateSigner: () => 'jws.late.nonced',
          lateAppendLog: () => {},
          chainReader: async () => ({ ok: false, pending: true }),
        },
        priceBody: {}, amount: '2000', baseUrl: 'https://api.chit402.com', resource: RESOURCE,
        store: storeNonced, paymentHeader: pendingHeader, clientVersion: 2, nonce,
        serveStoredResponse: false, resolveQuote: async () => '2000',
      });
      assert.equal(pending.code, 'settle_pending', JSON.stringify(pending));
      const issued = await resolveLateRecord(storeNonced, storeNonced.listLate()[0], {
        cfg: { lateIssue: true, payTo: HOUSE, network: 'base', chainReader: chainReaderFor(batchIdentical()) },
        signer: () => 'jws.late.nonced',
        appendLog: () => {},
        forcePaymentOnly: true,
        chainReader: chainReaderFor(batchIdentical()),
      });
      assert.ok(issued.jws, JSON.stringify(issued));
    });
    const bare = await settleOnce({
      store: storeNonced, fac, challengeNonce: `0x${'87'.repeat(32)}`,
      paymentHeader: header({ nonce: N2 }), receipt: legacyOrderReceipt({ nonce: N2 }),
    });
    assert.equal(bare.kind, 'failed');
    assert.equal(bare.reason || bare.code, 'payment_replayed');

    const storeBare = new ChallengeStore();
    setActiveChallengeStore(storeBare);
    const settledBare = await settleOnce({
      store: storeBare, fac, challengeNonce: `0x${'88'.repeat(32)}`,
      paymentHeader: header({ nonce: N1 }), receipt: legacyOrderReceipt(),
    });
    assert.equal(settledBare.kind, 'settled', JSON.stringify(settledBare));
    await withFlag('true', async () => {
      const pendingHeader = header({ nonce: N2 });
      const nonce = `0x${'89'.repeat(32)}`;
      storeBare.put(nonce, {
        resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
        issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
      });
      const pending = await settleBoundPayment({
        req: { headers: { 'x-payment': pendingHeader }, method: 'POST', path: '/v1/chat/completions' },
        taskId: 'late-after-bare',
        cfg: {
          enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
          gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: '2000',
          challengeTtlMs: 120000, defaultRail: 'usdc', lateIssue: true,
          lateForcePaymentOnly: true,
          lateSigner: () => 'jws.late.after.bare',
          lateAppendLog: () => {},
          chainReader: async () => ({ ok: false, pending: true }),
        },
        priceBody: {}, amount: '2000', baseUrl: 'https://api.chit402.com', resource: RESOURCE,
        store: storeBare, paymentHeader: pendingHeader, clientVersion: 2, nonce,
        serveStoredResponse: false, resolveQuote: async () => '2000',
      });
      if (pending.code === 'settle_pending') {
        const late = await resolveLateRecord(storeBare, storeBare.listLate()[0], {
          cfg: { lateIssue: true, payTo: HOUSE, network: 'base', chainReader: chainReaderFor(batchIdentical()) },
          signer: () => 'jws.late.after.bare',
          appendLog: () => {},
          forcePaymentOnly: true,
          chainReader: chainReaderFor(batchIdentical()),
        });
        assert.equal(late.duplicate, true, JSON.stringify(late));
        assert.equal(late.jws == null, true);
      } else {
        assert.equal(pending.kind, 'failed');
        assert.equal(pending.reason || pending.code, 'payment_replayed');
      }
    });
  } finally {
    delete process.env.X402_LATE_ISSUE;
    await fac.close();
  }
});

test('writeSettleBookRow findByRef late-issue forks and forget keep sibling aliases', async () => {
  const { UsageSettledLedger, recordSettleBookRow } = await import('../src/usage-settled.js');
  const { writeSettleBookRow } = await import('../src/openai-gateway.js');
  const { AgentRegistry } = await import('../src/agent-registry.js');

  await withFlag('true', async () => {
    const ledger = new UsageSettledLedger({ persist: false });
    const registry = new AgentRegistry();
    const req = { headers: {}, body: {} };
    const first = await writeSettleBookRow({
      taskId: 'write-1',
      payment: { ref: `base:${TX}`, amount: '2000', payer: PAYER, nonce: N1 },
      model: 'xfuel/auto',
      req,
      ledger,
      registry,
    });
    const second = await writeSettleBookRow({
      taskId: 'write-2',
      payment: { ref: `base:${TX}`, amount: '2000', payer: PAYER, nonce: N2 },
      model: 'xfuel/auto',
      req,
      ledger,
      registry,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, false);
    assert.equal(ledger.findByRef(`base:${TX}`, N1)?.task_id, 'write-1');
    assert.equal(ledger.findByRef(`base:${TX}`, N2)?.task_id, 'write-2');
    assert.equal(ledger.findByRef(`base:${TX}`)?.task_id, 'write-1');
  });

  {
    const ledger = new UsageSettledLedger({ persist: false });
    const registry = new AgentRegistry();
    const bare = await recordSettleBookRow({
      taskId: 'legacy-1', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry,
    });
    assert.equal(bare.ok, true);
    assert.equal(ledger.findByRef(`base:${TX}`, N1)?.task_id, 'legacy-1');
    assert.equal(ledger.findByRef(`base:${TX}`)?.auth_nonce == null, true);
  }

  await withFlag('true', async () => {
    const ledger = new UsageSettledLedger({ persist: false });
    const one = await ledger.recordLateIssue({
      task_id: 'late-book-1',
      payment: { ref: `base:${TX}`, auth_nonce: N1, settled_amount: '2000' },
      issuer_signature: { jws: 'jws.late.book.1' },
    });
    const two = await ledger.recordLateIssue({
      task_id: 'late-book-2',
      payment: { ref: `base:${TX}`, auth_nonce: N2, settled_amount: '2000' },
      issuer_signature: { jws: 'jws.late.book.2' },
    });
    const dup = await ledger.recordLateIssue({
      task_id: 'late-book-1b',
      payment: { ref: `base:${TX}`, auth_nonce: N1, settled_amount: '2000' },
      issuer_signature: { jws: 'jws.late.book.1b' },
    });
    assert.equal(one.duplicate, false);
    assert.equal(two.duplicate, false);
    assert.equal(dup.duplicate, true);
    assert.equal(ledger.findByRef(`base:${TX}`, N1)?.task_id, 'late-book-1');
    assert.equal(ledger.findByRef(`base:${TX}`, N2)?.task_id, 'late-book-2');
  });

  const forkReload = async (order) => {
    const dir = mkdtempSync(path.join(tmpdir(), `chit-batch-fork-${order}-`));
    const ledger = new UsageSettledLedger({ dir, persist: true });
    const bareRow = {
      task_id: 'fork-bare', payment_ref: `base:${TX}`, agent_id: 1, collected: true,
      rail: 'usdc', amount: '2000',
    };
    const noncedRow = {
      task_id: 'fork-nonced', payment_ref: `base:${TX}`, agent_id: 1, collected: true,
      rail: 'usdc', amount: '2000', auth_nonce: N1,
    };
    if (order === 'bare-then-nonced') {
      await ledger._index(bareRow);
      await ledger._index(noncedRow);
    } else {
      await ledger._index(noncedRow);
      await ledger._index(bareRow);
    }
    const liveForks = ledger.seqReport(1).duplicate_rows.filter((f) => f.kind === 'duplicate_payment_ref');
    assert.equal(liveForks.length > 0, true, JSON.stringify(ledger.seqReport(1)));
    const reloaded = new UsageSettledLedger({ dir, persist: true });
    await reloaded.ready;
    assert.equal(reloaded.refCollisionCount > 0, true);
    const forks = reloaded.seqReport(1).duplicate_rows.filter((f) => f.kind === 'duplicate_payment_ref');
    assert.equal(forks.length > 0, true, JSON.stringify(reloaded.seqReport(1)));
  };
  await forkReload('bare-then-nonced');
  await forkReload('nonced-then-bare');

  await withFlag('true', async () => {
    const ledger = new UsageSettledLedger({ persist: false });
    const registry = new AgentRegistry();
    const first = await recordSettleBookRow({
      taskId: 'forget-1', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N1,
    });
    const second = await recordSettleBookRow({
      taskId: 'forget-2', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N2,
    });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(ledger.findByRef(`base:${TX}`)?.task_id, 'forget-1');
    ledger._forget(first.entry);
    assert.equal(ledger.findByRef(`base:${TX}`, N1), null);
    assert.equal(ledger.findByRef(`base:${TX}`, N2)?.task_id, 'forget-2');
    assert.equal(ledger.findByRef(`base:${TX}`)?.task_id, 'forget-2');
    ledger._forget(second.entry);
    assert.equal(ledger.findByRef(`base:${TX}`), null);
    assert.equal(ledger.findByRef(`base:${TX}`, N2), null);
  });
});

function lastFailureSub() {
  const rows = listReceiptFailures();
  assert.ok(rows.length > 0);
  const last = rows[rows.length - 1];
  assert.ok(last);
  return last.sub_reason;
}

function pairedConfirmOpts(authorization = { from: PAYER, nonce: N1 }) {
  return {
    challenge: { asset: USDC, amount: '2000', network: 'base' },
    expectedPayTo: HOUSE,
    authorization,
    facilitatorPayer: authorization.from,
  };
}

async function openPendingLate({
  store, nonce, authNonce = N1, taskId, receipt = batchIdentical(),
} = {}) {
  const pendingHeader = header({ nonce: authNonce });
  store.put(nonce, {
    resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
    issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
  });
  const fac = await listenFac();
  try {
    const pending = await settleBoundPayment({
      req: { headers: { 'x-payment': pendingHeader }, method: 'POST', path: '/v1/chat/completions' },
      taskId,
      cfg: {
        enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
        gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: '2000',
        challengeTtlMs: 120000, defaultRail: 'usdc', lateIssue: true,
        lateForcePaymentOnly: true,
        lateSigner: () => 'jws.late.pending',
        lateAppendLog: () => {},
        chainReader: async () => ({ ok: false, pending: true }),
      },
      priceBody: {}, amount: '2000', baseUrl: 'https://api.chit402.com', resource: RESOURCE,
      store, paymentHeader: pendingHeader, clientVersion: 2, nonce,
      serveStoredResponse: false, resolveQuote: async () => '2000',
    });
    assert.equal(pending.code, 'settle_pending', JSON.stringify(pending));
  } finally {
    await fac.close();
  }
  const row = store.findLate({ nonce }) || store.listLate().find((item) => item.nonce === nonce);
  assert.ok(row);
  return { row, receipt };
}

function lateResolveDeps(receipt, extra = {}) {
  return {
    cfg: {
      lateIssue: true, payTo: HOUSE, network: 'base',
      lateForcePaymentOnly: true,
      chainReader: chainReaderFor(receipt),
    },
    signer: () => 'jws.late.resolve',
    appendLog: () => {},
    forcePaymentOnly: true,
    chainReader: chainReaderFor(receipt),
    ...extra,
  };
}

test('durable putTxFacts survives reopen and txFactsOf returns the stored facts', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit-batch-facts-'));
  const file = path.join(dir, 'store.json');
  const store = new DurableChallengeStore(file, { createIfMissing: true });
  const key = `base:${TX}|${N1}`;
  const facts = { amount: '2000', nonce: 'c1', payer: PAYER, payTo: HOUSE };
  store.putTxFacts(key, facts);
  const live = store.txFactsOf(key);
  assert.ok(live);
  assert.equal(live.amount, '2000');
  assert.equal(live.nonce, 'c1');
  assert.equal(live.payer, PAYER);
  const reopened = new DurableChallengeStore(file, { createIfMissing: false });
  const loaded = reopened.txFactsOf(key);
  assert.ok(loaded);
  assert.equal(loaded.amount, '2000');
  assert.equal(loaded.nonce, 'c1');
  assert.equal(loaded.payTo, HOUSE);
  assert.equal(reopened.txFactsOf(`base:${TX_OTHER}`), null);
});

test('noncedBatchAuthNonce stays on the bare path for empty Solana and Arc networks', async () => {
  await withFlag('true', () => {
    assert.equal(noncedBatchAuthNonce(null, N1), null);
    assert.equal(noncedBatchAuthNonce('', N1), null);
    assert.equal(noncedBatchAuthNonce('solana', N1), null);
    assert.equal(noncedBatchAuthNonce(SOLANA_MAINNET_CAIP, N1), null);
    assert.equal(noncedBatchAuthNonce('solana:mainnet', N1), N1);
    assert.equal(noncedBatchAuthNonce('arc-testnet', N1), null);
    assert.equal(noncedBatchAuthNonce('eip155:5042002', N1), null);
    assert.equal(noncedBatchAuthNonce('arc:5042002', N1), N1);
    assert.equal(noncedBatchAuthNonce('base', N1), N1);
    assert.equal(noncedBatchAuthNonce('eip155:8453', N1), N1);
  });
  await withFlag(null, () => {
    assert.equal(noncedBatchAuthNonce('base', N1), null);
  });
});

test('paired confirmation ignores Arc system logs and refuses mismatched transfers', async () => {
  await withFlag('true', () => {
    const arcBetween = receiptOf([
      authLog(PAYER, N1, '0x0'),
      {
        address: ARC_SYSTEM,
        topics: [TRANSFER, pad(PAYER), pad(HOUSE)],
        data: ethers.toBeHex(2000n * 10n ** 12n, 32),
        logIndex: '0x1',
      },
      transferLog(PAYER, HOUSE, 2000n, '0x2'),
    ]);
    assert.equal(pairedTransferIndex(arcBetween.logs, wantPair()), 2);
    const arcOk = confirmEvmReceipt(arcBetween, pairedConfirmOpts());
    assert.equal(arcOk.ok, true, JSON.stringify(arcOk));
    assert.equal(arcOk.amount, '2000');

    const wrongTopic = receiptOf([
      { ...authLog(PAYER, N1, '0x0'), topics: [TRANSFER, pad(PAYER), pad(N1)] },
      transferLog(PAYER, HOUSE, 2000n, '0x1'),
    ]);
    assert.equal(pairedTransferIndex(wrongTopic.logs, wantPair()), null);

    const wrongFrom = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(OTHER, HOUSE, 2000n, '0x1'),
    ]);
    assert.equal(pairedTransferIndex(wrongFrom.logs, wantPair()), null);

    const wrongTo = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, OTHER, 2000n, '0x1'),
    ]);
    assert.equal(pairedTransferIndex(wrongTo.logs, wantPair()), null);

    const wrongValue = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, HOUSE, 1999n, '0x1'),
    ]);
    assert.equal(pairedTransferIndex(wrongValue.logs, wantPair()), null);

    const twoTopicThenPair = receiptOf([
      { address: USDC, topics: [AUTH_USED, pad(PAYER)], data: pad(N1), logIndex: '0x0' },
      authLog(PAYER, N1, '0x1'),
      transferLog(PAYER, HOUSE, 2000n, '0x2'),
    ]);
    const twoTopicOk = confirmEvmReceipt(twoTopicThenPair, pairedConfirmOpts());
    assert.equal(twoTopicOk.ok, true, JSON.stringify(twoTopicOk));

    const decoyThenPair = receiptOf([
      {
        address: USDC,
        topics: [TRANSFER, pad(PAYER), pad(N1)],
        data: ethers.toBeHex(1n, 32),
        logIndex: '0x0',
      },
      authLog(PAYER, N1, '0x1'),
      transferLog(PAYER, HOUSE, 2000n, '0x2'),
    ]);
    const decoyOk = confirmEvmReceipt(decoyThenPair, pairedConfirmOpts());
    assert.equal(decoyOk.ok, true, JSON.stringify(decoyOk));
    assert.equal(decoyOk.localLogIndex, 2);

    const wrongFromConfirm = confirmEvmReceipt(receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(OTHER, HOUSE, 2000n, '0x1'),
    ]), pairedConfirmOpts());
    assert.equal(wrongFromConfirm.ok, false);

    const wrongToConfirm = confirmEvmReceipt(receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, OTHER, 2000n, '0x1'),
    ]), pairedConfirmOpts());
    assert.equal(wrongToConfirm.ok, false);

    const stamped = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, HOUSE, 2000n, '0x1'),
    ]);
    stamped.transactionIndex = '0x3';
    stamped.blockNumber = '0x2a';
    const confirmed = confirmEvmReceipt(stamped, pairedConfirmOpts());
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    assert.equal(confirmed.transactionIndex, 3);
    assert.equal(confirmed.blockNumber, 42);
  });
});

test('late ledger flag-off refuses a second auth key on the same tx and flag-on allows siblings', () => {
  const bare = `base:${TX}`;
  const off = new ChallengeStore();
  assert.equal(off.putLate({
    pending_id: 'late-off-a', state: 'unknown', auth_key: 'auth-a', tx_ref: null,
  }).ok, true);
  assert.equal(off.putLate({
    pending_id: 'late-off-b', state: 'unknown', auth_key: 'auth-b', tx_ref: null,
  }).ok, true);
  const firstOff = off.casLate('late-off-a', 'unknown', 'confirmed', { tx_ref: bare });
  assert.ok(firstOff);
  assert.equal(off.casLate('late-off-b', 'unknown', 'confirmed', { tx_ref: bare }), null);
  const ledgerOff = off.appendLateLedger({ auth_key: 'auth-a', tx_ref: bare, pending_id: 'late-off-a' });
  assert.ok(ledgerOff);
  assert.equal(ledgerOff.duplicate, false);
  const dupOff = off.appendLateLedger({ auth_key: 'auth-b', tx_ref: bare, pending_id: 'late-off-b' });
  assert.ok(dupOff);
  assert.equal(dupOff.duplicate, true);

  withFlag('true', () => {
    const on = new ChallengeStore();
    const a = on.appendLateLedger({ auth_key: 'auth-a', tx_ref: bare, pending_id: 'late-on-a' });
    const b = on.appendLateLedger({ auth_key: 'auth-b', tx_ref: bare, pending_id: 'late-on-b' });
    assert.ok(a);
    assert.ok(b);
    assert.equal(a.duplicate, false);
    assert.equal(b.duplicate, false);

    assert.equal(on.putLate({
      pending_id: 'late-self', state: 'unknown', auth_key: 'auth-self', tx_ref: bare,
    }).ok, true);
    const self = on.casLate('late-self', 'unknown', 'confirmed', { tx_ref: bare, why: 'confirmed' });
    assert.ok(self);
    assert.equal(self.state, 'confirmed');
    assert.equal(self.tx_ref, bare);
  });
});

test('bare spent checks and lease expiry stay scoped to the matching tx', () => {
  const bare = `base:${TX}`;
  const other = `base:${TX_OTHER}`;
  const composite = `${bare}|${N1}`;
  const sibling = `${bare}|${N2}`;
  const store = new ChallengeStore();
  store.markTxSpent(bare);
  assert.equal(store.isBareTxSpent(bare), true);
  assert.equal(store.isBareTxSpent(other), false);

  const leased = new ChallengeStore();
  const t0 = 1_700_000_000_000;
  assert.equal(leased.reserveSettlement({
    bare, composite, authKey: 'auth-n', owner: 'owner-a', leaseMs: 5_000,
  }, t0), true);
  assert.equal(leased.hasLiveLeasePrefix(bare, t0), true);
  assert.equal(leased.hasLiveLeasePrefix(other, t0), false);
  assert.equal(leased.reserveTx(other, 'auth-o', 'bare-other', 1_000, t0), true);
  const held = leased.txReserved.get(composite);
  assert.ok(held);
  assert.equal(leased.hasLiveLeasePrefix(bare, held.until), false);
  assert.equal(leased.reserveTx(bare, 'auth-b', 'bare', 1_000, held.until), true);

  const expired = new ChallengeStore();
  assert.equal(expired.reserveSettlement({
    bare, composite, authKey: 'auth-n', owner: 'owner-a', leaseMs: 5_000,
  }, t0), true);
  const expiredHeld = expired.txReserved.get(composite);
  assert.ok(expiredHeld);
  assert.equal(expired.reserveTx(bare, 'auth-b', 'bare', 1_000, expiredHeld.until + 1), true);

  const refresh = new ChallengeStore();
  assert.equal(refresh.reserveSettlement({
    bare, composite, authKey: 'auth-n', owner: 'owner-a', leaseMs: 5_000,
  }, t0), true);
  assert.equal(refresh.reserveSettlement({
    bare, composite, authKey: 'auth-n', owner: 'owner-a', leaseMs: 5_000,
  }, t0 + 10), true);
  assert.equal(refresh.reserveSettlement({
    bare, composite, authKey: null, owner: 'owner-b', leaseMs: 5_000,
  }, t0 + 10), false);
  assert.equal(refresh.reserveSettlement({
    bare, composite, authKey: 'auth-other', owner: 'owner-b', leaseMs: 5_000,
  }, t0 + 10), false);

  const authHeld = new ChallengeStore();
  assert.equal(authHeld.reserveSettlement({
    bare, composite, authKey: 'auth-n', owner: 'owner-a', leaseMs: 5_000,
  }, t0), true);
  assert.equal(authHeld.reserveSettlement({
    bare, composite: sibling, authKey: 'auth-n', owner: 'owner-b', leaseMs: 5_000,
  }, t0), false);
  assert.equal(authHeld.reserveSettlement({
    bare, composite: sibling, authKey: 'auth-n', owner: 'owner-a', leaseMs: 5_000,
  }, t0), false);
});

test('paymentForRow refuses mismatched facts and falls back to a single sibling', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    const receipt = batchIdentical();
    try {
      const first = await settleOnce({
        store, fac, challengeNonce: `0x${'b3'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt,
      });
      assert.equal(first.kind, 'settled', JSON.stringify(first));
      const rec = store.replayRecord(`0x${'b3'.repeat(32)}`);
      assert.ok(rec);
      assert.ok(rec.settlement);
      const { houseAuthorizationKey } = await import('../src/v13-issue.js');
      const bound = houseAuthorizationKey({
        chainId: 8453,
        token: rec.settlement.token,
        authorizer: rec.settlement.authorizer,
        nonce: rec.settlement.authNonce,
      });
      assert.ok(bound);
      const single = paymentForRow(store, { txHash: TX.slice(2) });
      assert.ok(single);
      assert.equal(single.nonce, String(rec.settlement.authNonce).replace(/^0x/, ''));

      const savedTx = rec.settlement.txRef;
      rec.settlement.txRef = `base:${TX_OTHER}`;
      assert.equal(paymentForRow(store, { txHash: TX.slice(2), paymentRef: bound.hex }), null);
      rec.settlement.txRef = savedTx;

      const savedNonce = rec.settlement.authNonce;
      rec.settlement.authNonce = 'not-a-nonce';
      assert.equal(paymentForRow(store, { txHash: TX.slice(2), paymentRef: bound.hex }), null);
      rec.settlement.authNonce = savedNonce;

      assert.equal(paymentForRow(store, {
        txHash: TX.slice(2), paymentRef: `0x${'ff'.repeat(32)}`,
      }), null);

      const second = await settleOnce({
        store, fac, challengeNonce: `0x${'b4'.repeat(32)}`,
        paymentHeader: header({ nonce: N2 }), receipt,
      });
      assert.equal(second.kind, 'settled', JSON.stringify(second));
      assert.equal(paymentForRow(store, { txHash: TX.slice(2) }), null);
    } finally {
      await fac.close();
    }
  });
});

test('spent-tx replays log tx_spent and a live lease logs reserve_lost without spending the nonce', async () => {
  const storeBareFirst = new ChallengeStore();
  setActiveChallengeStore(storeBareFirst);
  const fac = await listenFac();
  try {
    const bare = await settleOnce({
      store: storeBareFirst, fac, challengeNonce: `0x${'c5'.repeat(32)}`,
      paymentHeader: header({ nonce: N1 }), receipt: legacyOrderReceipt(),
    });
    assert.equal(bare.kind, 'settled', JSON.stringify(bare));
    resetReceiptFailuresForTests();
    await withFlag('true', async () => {
      const nonce = `0x${'c6'.repeat(32)}`;
      const nonced = await settleOnce({
        store: storeBareFirst, fac, challengeNonce: nonce,
        paymentHeader: header({ nonce: N2 }), receipt: batchIdentical(),
      });
      assert.equal(nonced.kind, 'failed');
      assert.equal(nonced.code, 'payment_replayed');
      assert.equal(lastFailureSub(), 'tx_spent');
      assert.equal(storeBareFirst.isSpent(nonce), true);
    });
  } finally {
    await fac.close();
  }

  const storeNoncedFirst = new ChallengeStore();
  setActiveChallengeStore(storeNoncedFirst);
  const fac2 = await listenFac();
  try {
    await withFlag('true', async () => {
      const nonced = await settleOnce({
        store: storeNoncedFirst, fac: fac2, challengeNonce: `0x${'c7'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt: batchIdentical(),
      });
      assert.equal(nonced.kind, 'settled', JSON.stringify(nonced));
      const spentComposite = new ChallengeStore();
      setActiveChallengeStore(spentComposite);
      spentComposite.markTxSpent(`base:${TX}|${N1}`);
      resetReceiptFailuresForTests();
      const replayNonce = `0x${'c8'.repeat(32)}`;
      const replay = await settleOnce({
        store: spentComposite, fac: fac2, challengeNonce: replayNonce,
        paymentHeader: header({ nonce: N1 }), receipt: batchIdentical(),
      });
      assert.equal(replay.kind, 'failed');
      assert.equal(replay.code, 'payment_replayed');
      assert.equal(lastFailureSub(), 'tx_spent');
      assert.equal(spentComposite.isSpent(replayNonce), true);
      setActiveChallengeStore(storeNoncedFirst);
    });
    resetReceiptFailuresForTests();
    const bareNonce = `0x${'c9'.repeat(32)}`;
    const bare = await settleOnce({
      store: storeNoncedFirst, fac: fac2, challengeNonce: bareNonce,
      paymentHeader: header({ nonce: N2 }), receipt: legacyOrderReceipt({ nonce: N2 }),
    });
    assert.equal(bare.kind, 'failed');
    assert.equal(bare.code, 'payment_replayed');
    assert.equal(lastFailureSub(), 'tx_spent');
    assert.equal(storeNoncedFirst.isSpent(bareNonce), true);
  } finally {
    await fac2.close();
  }

  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac3 = await listenFac();
    const nonce = `0x${'ca'.repeat(32)}`;
    try {
      assert.equal(store.reserveTx(`base:${TX}`, 'auth-bare', 'bare-owner', 60_000), true);
      resetReceiptFailuresForTests();
      const blocked = await settleOnce({
        store, fac: fac3, challengeNonce: nonce,
        paymentHeader: header({ nonce: N1 }), receipt: singleReceipt(),
      });
      assert.equal(blocked.kind, 'failed');
      assert.equal(blocked.code, 'payment_replayed');
      assert.equal(lastFailureSub(), 'reserve_lost');
      assert.equal(store.isSpent(nonce), false);
    } finally {
      await fac3.close();
    }
  });
});

test('composite settle writes bare tx facts for the booked transfer', async () => {
  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    try {
      const out = await settleOnce({
        store, fac, challengeNonce: `0x${'cb'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt: singleReceipt(),
      });
      assert.equal(out.kind, 'settled', JSON.stringify(out));
      const facts = store.txFactsOf(`base:${TX}`);
      assert.ok(facts);
      assert.equal(facts.amount, '2000');
      assert.equal(facts.nonce, `0x${'cb'.repeat(32)}`);
    } finally {
      await fac.close();
    }
  });
});

test('in-memory inflight blocks the same bare tx and allows an unrelated bare settle', async () => {
  const runGated = async ({ flag, nonce, challengeNonce, store, fac, gate, receipt, tx }) => withFlag(flag, () => settleBoundPayment({
    req: { headers: { 'x-payment': header({ nonce }), 'x-payment-nonce': challengeNonce }, method: 'POST', path: '/v1/chat/completions' },
    taskId: `t-${challengeNonce.slice(0, 10)}`,
    cfg: {
      enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
      gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: '2000',
      challengeTtlMs: 120000, defaultRail: 'usdc',
      chainReader: async (args) => {
        await gate;
        return chainReaderFor(receipt)(args);
      },
    },
    priceBody: {}, amount: '2000', baseUrl: 'https://api.chit402.com', resource: RESOURCE,
    store, paymentHeader: header({ nonce }), clientVersion: 2, nonce: challengeNonce,
    serveStoredResponse: false, resolveQuote: async () => '2000',
  }));

  {
    const inner = new ChallengeStore();
    const store = storeWithoutReserve(inner);
    setActiveChallengeStore(store);
    const fac = await listenFac();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    try {
      inner.put(`0x${'d3'.repeat(32)}`, {
        resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
        issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
      });
      const firstP = runGated({
        flag: null, nonce: N1, challengeNonce: `0x${'d3'.repeat(32)}`, store, fac, gate,
        receipt: legacyOrderReceipt(),
      });
      await sleep(80);
      const blocked = await settleOnce({
        store, fac, challengeNonce: `0x${'d4'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt: legacyOrderReceipt(),
      });
      assert.equal(blocked.kind, 'failed');
      assert.equal(blocked.reason || blocked.code, 'payment_replayed');
      release();
      const first = await firstP;
      assert.equal(first.kind, 'settled', JSON.stringify(first));
    } finally {
      await fac.close();
    }
  }

  {
    const inner = new ChallengeStore();
    const store = storeWithoutReserve(inner);
    setActiveChallengeStore(store);
    const facA = await listenFac({ tx: TX });
    const facB = await listenFac({ tx: TX_OTHER });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    try {
      await withFlag('true', async () => {
        inner.put(`0x${'d5'.repeat(32)}`, {
          resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
          issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
        });
        const firstP = runGated({
          flag: 'true', nonce: N1, challengeNonce: `0x${'d5'.repeat(32)}`, store, fac: facA, gate,
          receipt: singleReceipt(),
        });
        await sleep(80);
        delete process.env[FLAG];
        const other = await settleOnce({
          store, fac: facB, challengeNonce: `0x${'d6'.repeat(32)}`,
          paymentHeader: header({ nonce: N2 }), receipt: legacyOrderReceipt({ nonce: N2 }),
        });
        process.env[FLAG] = 'true';
        assert.equal(other.kind, 'settled', JSON.stringify(other));
        release();
        const first = await firstP;
        assert.equal(first.kind, 'settled', JSON.stringify(first));
      });
    } finally {
      await facA.close();
      await facB.close();
    }
  }
});

test('late resolve refuses spent keys, waits on a live lease, and skips release after spend', async () => {
  process.env.X402_LATE_ISSUE = '1';
  try {
    await withFlag('true', async () => {
      const storeBare = new ChallengeStore();
      setActiveChallengeStore(storeBare);
      const openedBare = await openPendingLate({
        store: storeBare, nonce: `0x${'e3'.repeat(32)}`, authNonce: N1, taskId: 'late-bare-spent',
      });
      storeBare.markTxSpent(`base:${TX}`);
      const bareSpent = await resolveLateRecord(storeBare, openedBare.row, lateResolveDeps(openedBare.receipt));
      assert.ok(bareSpent);
      assert.equal(bareSpent.duplicate, true);
      const bareRow = storeBare.getLate(openedBare.row.pending_id);
      assert.ok(bareRow);
      assert.equal(bareRow.why, 'tx_already_receipted');

      const storeComp = new ChallengeStore();
      setActiveChallengeStore(storeComp);
      const openedComp = await openPendingLate({
        store: storeComp, nonce: `0x${'e4'.repeat(32)}`, authNonce: N1, taskId: 'late-comp-spent',
      });
      storeComp.markTxSpent(`base:${TX}|${N1}`);
      const compSpent = await resolveLateRecord(storeComp, openedComp.row, lateResolveDeps(openedComp.receipt));
      assert.ok(compSpent);
      assert.equal(compSpent.duplicate, true);
      const compRow = storeComp.getLate(openedComp.row.pending_id);
      assert.ok(compRow);
      assert.equal(compRow.why, 'tx_already_receipted');

      const storeLease = new ChallengeStore();
      setActiveChallengeStore(storeLease);
      const openedLease = await openPendingLate({
        store: storeLease, nonce: `0x${'e5'.repeat(32)}`, authNonce: N1, taskId: 'late-leased',
      });
      assert.equal(storeLease.reserveSettlement({
        bare: `base:${TX}`, composite: `base:${TX}|${N1}`, authKey: 'held', owner: 'holder', leaseMs: 60_000,
      }), true);
      const leased = await resolveLateRecord(storeLease, openedLease.row, lateResolveDeps(openedLease.receipt));
      assert.ok(leased);
      assert.equal(leased.state, 'confirmed');
      const leasedRow = storeLease.getLate(openedLease.row.pending_id);
      assert.ok(leasedRow);
      assert.equal(leasedRow.why, 'tx_reserved');

      const storeBareLease = new ChallengeStore();
      setActiveChallengeStore(storeBareLease);
      const openedBareLease = await openPendingLate({
        store: storeBareLease, nonce: `0x${'e6'.repeat(32)}`, authNonce: N1, taskId: 'late-bare-lease',
      });
      assert.equal(storeBareLease.reserveTx(`base:${TX}`, 'auth-bare', 'bare-holder', 60_000), true);
      const bareLeased = await resolveLateRecord(
        storeBareLease, openedBareLease.row, lateResolveDeps(openedBareLease.receipt),
      );
      assert.ok(bareLeased);
      assert.equal(bareLeased.state, 'confirmed');
      const bareLeasedRow = storeBareLease.getLate(openedBareLease.row.pending_id);
      assert.ok(bareLeasedRow);
      assert.equal(bareLeasedRow.why, 'tx_reserved');

      const storeIssue = new ChallengeStore();
      setActiveChallengeStore(storeIssue);
      const openedIssue = await openPendingLate({
        store: storeIssue, nonce: `0x${'e7'.repeat(32)}`, authNonce: N1, taskId: 'late-issue-release',
      });
      let releaseCalls = 0;
      const origRelease = storeIssue.releaseTx.bind(storeIssue);
      storeIssue.releaseTx = (...args) => {
        releaseCalls += 1;
        return origRelease(...args);
      };
      const issued = await resolveLateRecord(storeIssue, openedIssue.row, lateResolveDeps(openedIssue.receipt));
      assert.ok(issued);
      assert.ok(issued.jws, JSON.stringify(issued));
      assert.equal(storeIssue.isTxSpent(`base:${TX}|${N1}`), true);
      assert.equal(releaseCalls, 0);
      const issuedRow = storeIssue.getLate(openedIssue.row.pending_id);
      assert.ok(issuedRow);
      assert.ok(issuedRow.public_receipt);
      assert.equal(issuedRow.public_receipt.auth_nonce, N1);
    });

    const storeOffSpent = new ChallengeStore();
    setActiveChallengeStore(storeOffSpent);
    const openedOff = await openPendingLate({
      store: storeOffSpent, nonce: `0x${'e8'.repeat(32)}`, authNonce: N1, taskId: 'late-off-after-comp',
      receipt: legacyOrderReceipt(),
    });
    storeOffSpent.markTxSpent(`base:${TX}|${N1}`);
    const offSpent = await resolveLateRecord(
      storeOffSpent, openedOff.row, lateResolveDeps(legacyOrderReceipt()),
    );
    assert.ok(offSpent);
    assert.equal(offSpent.duplicate, true);
    const offRow = storeOffSpent.getLate(openedOff.row.pending_id);
    assert.ok(offRow);
    assert.equal(offRow.why, 'tx_already_receipted');

    const storeOffIssue = new ChallengeStore();
    setActiveChallengeStore(storeOffIssue);
    const openedOffIssue = await openPendingLate({
      store: storeOffIssue, nonce: `0x${'e9'.repeat(32)}`, authNonce: N1, taskId: 'late-off-receipt',
      receipt: legacyOrderReceipt(),
    });
    const issuedOff = await resolveLateRecord(
      storeOffIssue, openedOffIssue.row, lateResolveDeps(legacyOrderReceipt()),
    );
    assert.ok(issuedOff);
    assert.ok(issuedOff.jws, JSON.stringify(issuedOff));
    const offIssuedRow = storeOffIssue.getLate(openedOffIssue.row.pending_id);
    assert.ok(offIssuedRow);
    assert.ok(offIssuedRow.public_receipt);
    assert.equal(Object.prototype.hasOwnProperty.call(offIssuedRow.public_receipt, 'auth_nonce'), false);
  } finally {
    delete process.env.X402_LATE_ISSUE;
  }
});

test('book reload and append treat same-nonce refs as collisions and forget keeps siblings', async () => {
  const { UsageSettledLedger } = await import('../src/usage-settled.js');

  const reload = async (rows) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'chit-batch-reload-'));
    writeFileSync(
      path.join(dir, 'usage-settled.jsonl'),
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
    );
    const ledger = new UsageSettledLedger({ dir, persist: true });
    await ledger.ready;
    return ledger;
  };

  const sameNonce = await reload([
    {
      agent_id: 1, task_id: 'same-a', payment_ref: `base:${TX}`, auth_nonce: N1, seq: 1,
      collected: true, rail: 'usdc', amount: '2000',
    },
    {
      agent_id: 1, task_id: 'same-b', payment_ref: `base:${TX}`, auth_nonce: N1, seq: 2,
      collected: true, rail: 'usdc', amount: '2000',
    },
  ]);
  assert.equal(sameNonce.refCollisionCount, 1);
  const sameForks = sameNonce.seqReport(1).duplicate_rows.filter((f) => f.kind === 'duplicate_payment_ref');
  assert.equal(sameForks.length > 0, true, JSON.stringify(sameNonce.seqReport(1)));

  const distinct = await reload([
    {
      agent_id: 1, task_id: 'diff-a', payment_ref: `base:${TX}`, auth_nonce: N1, seq: 1,
      collected: true, rail: 'usdc', amount: '2000',
    },
    {
      agent_id: 1, task_id: 'diff-b', payment_ref: `base:${TX}`, auth_nonce: N2, seq: 2,
      collected: true, rail: 'usdc', amount: '2000',
    },
  ]);
  assert.equal(distinct.refCollisionCount, 0);
  assert.equal(distinct.findByRef(`base:${TX}`, N1)?.task_id, 'diff-a');
  assert.equal(distinct.findByRef(`base:${TX}`, N2)?.task_id, 'diff-b');

  const bareBare = await reload([
    {
      agent_id: 1, task_id: 'bare-a', payment_ref: `base:${TX}`, seq: 1,
      collected: true, rail: 'usdc', amount: '2000',
    },
    {
      agent_id: 1, task_id: 'bare-b', payment_ref: `base:${TX}`, seq: 2,
      collected: true, rail: 'usdc', amount: '2000',
    },
  ]);
  assert.equal(bareBare.refCollisionCount, 1);

  const bareNonced = await reload([
    {
      agent_id: 1, task_id: 'mix-bare', payment_ref: `base:${TX}`, seq: 1,
      collected: true, rail: 'usdc', amount: '2000',
    },
    {
      agent_id: 1, task_id: 'mix-nonced', payment_ref: `base:${TX}`, auth_nonce: N1, seq: 2,
      collected: true, rail: 'usdc', amount: '2000',
    },
  ]);
  assert.equal(bareNonced.refCollisionCount, 1);

  const noncedBare = await reload([
    {
      agent_id: 1, task_id: 'mix-nonced-first', payment_ref: `base:${TX}`, auth_nonce: N1, seq: 1,
      collected: true, rail: 'usdc', amount: '2000',
    },
    {
      agent_id: 1, task_id: 'mix-bare-second', payment_ref: `base:${TX}`, seq: 2,
      collected: true, rail: 'usdc', amount: '2000',
    },
  ]);
  assert.equal(noncedBare.refCollisionCount, 1);

  await withFlag('true', async () => {
    const ledger = new UsageSettledLedger({ persist: false });
    const first = await ledger.append({
      task_id: 'append-1',
      auth_nonce: N1,
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000' },
    }, { agentId: 1 });
    assert.ok(first);
    assert.equal(first.ok, true, JSON.stringify(first));
    const dup = await ledger.append({
      task_id: 'append-1b',
      auth_nonce: N1,
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000' },
    }, { agentId: 1 });
    assert.ok(dup);
    assert.equal(dup.ok, false);
    assert.equal(dup.code, 'duplicate_ref');
    const sibling = await ledger.append({
      task_id: 'append-2',
      auth_nonce: N2,
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000' },
    }, { agentId: 1 });
    assert.ok(sibling);
    assert.equal(sibling.ok, true, JSON.stringify(sibling));
  });

  await withFlag('true', async () => {
    const ledger = new UsageSettledLedger({ persist: false });
    const first = await ledger.append({
      task_id: 'forget-first',
      auth_nonce: N1,
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000' },
    }, { agentId: 1 });
    const second = await ledger.append({
      task_id: 'forget-second',
      auth_nonce: N2,
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000' },
    }, { agentId: 1 });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(ledger.entries[0], first.entry);
    ledger._forget(first.entry);
    assert.equal(ledger.findByRef(`base:${TX}`, N1), null);
    const bareAfter = ledger.findByRef(`base:${TX}`);
    assert.ok(bareAfter);
    assert.equal(bareAfter.task_id, 'forget-second');
    assert.notEqual(bareAfter.task_id, 'forget-first');
  });

  await withFlag('true', async () => {
    const ledger = new UsageSettledLedger({ persist: false });
    const unrelated = await ledger.append({
      task_id: 'forget-other',
      payment: { rail: 'usdc', collected: true, ref: `base:${TX_OTHER}`, amount: '2000' },
    }, { agentId: 1 });
    const first = await ledger.append({
      task_id: 'forget-sib-1',
      auth_nonce: N1,
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000' },
    }, { agentId: 1 });
    const second = await ledger.append({
      task_id: 'forget-sib-2',
      auth_nonce: N2,
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000' },
    }, { agentId: 1 });
    assert.equal(unrelated.ok, true);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    ledger._forget(first.entry);
    const keptNonce = ledger.findByRef(`base:${TX}`, N2);
    const keptBare = ledger.findByRef(`base:${TX}`);
    const keptOther = ledger.findByRef(`base:${TX_OTHER}`);
    assert.ok(keptNonce);
    assert.ok(keptBare);
    assert.ok(keptOther);
    assert.equal(keptNonce.task_id, 'forget-sib-2');
    assert.equal(keptBare.task_id, 'forget-sib-2');
    assert.equal(keptOther.task_id, 'forget-other');
    assert.notEqual(keptBare.task_id, 'forget-other');
  });
});

function bookRow(taskId, extra = {}) {
  return {
    agent_id: 1,
    task_id: taskId,
    seq: extra.seq ?? 1,
    collected: true,
    rail: 'usdc',
    amount: '2000',
    ...extra,
  };
}

function stateUpdateLine(taskId, set) {
  return {
    record_kind: 'state_update',
    v: 1,
    task_id: taskId,
    at: '2026-12-23T00:00:00.000Z',
    set,
  };
}

async function reloadBook(lines) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit-batch-index-'));
  writeFileSync(
    path.join(dir, 'usage-settled.jsonl'),
    `${lines.map((row) => JSON.stringify(row)).join('\n')}\n`,
  );
  const { UsageSettledLedger } = await import('../src/usage-settled.js');
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  return ledger;
}

function forkCount(ledger) {
  return ledger.seqReport(1).duplicate_rows.filter((f) => f.kind === 'duplicate_payment_ref').length;
}

test('state_update indexing covers bare and nonced payment_ref collisions', async () => {
  const ref = `base:${TX}`;
  const collide = async (first, second) => {
    const ledger = await reloadBook([
      bookRow('idx-first', { ...first, seq: 1 }),
      bookRow('idx-second', { seq: 2, ...(second.auth_nonce ? { auth_nonce: second.auth_nonce } : {}) }),
      stateUpdateLine('idx-second', { payment_ref: second.payment_ref || ref }),
    ]);
    return ledger;
  };

  const bareBare = await collide({ payment_ref: ref }, { payment_ref: ref });
  assert.equal(bareBare.refCollisionCount, 1);
  assert.equal(forkCount(bareBare) > 0, true, JSON.stringify(bareBare.seqReport(1)));

  const sameNonce = await collide(
    { payment_ref: ref, auth_nonce: N1 },
    { payment_ref: ref, auth_nonce: N1 },
  );
  assert.equal(sameNonce.refCollisionCount, 1);
  assert.equal(forkCount(sameNonce) > 0, true, JSON.stringify(sameNonce.seqReport(1)));

  const distinct = await collide(
    { payment_ref: ref, auth_nonce: N1 },
    { payment_ref: ref, auth_nonce: N2 },
  );
  assert.equal(distinct.refCollisionCount, 0);
  assert.equal(forkCount(distinct), 0);
  assert.equal(distinct.findByRef(ref, N1)?.task_id, 'idx-first');
  assert.equal(distinct.findByRef(ref, N2)?.task_id, 'idx-second');
  assert.equal(distinct.findByRef(ref)?.task_id, 'idx-first');

  const bareNonced = await collide({ payment_ref: ref }, { payment_ref: ref, auth_nonce: N1 });
  assert.equal(bareNonced.refCollisionCount, 1);
  assert.equal(forkCount(bareNonced) > 0, true, JSON.stringify(bareNonced.seqReport(1)));

  const noncedBare = await collide({ payment_ref: ref, auth_nonce: N1 }, { payment_ref: ref });
  assert.equal(noncedBare.refCollisionCount, 1);
  assert.equal(forkCount(noncedBare) > 0, true, JSON.stringify(noncedBare.seqReport(1)));
});

test('raw payment refs populate normalized and raw nonce aliases', async () => {
  await withFlag('true', async () => {
    const { UsageSettledLedger, applyRefundOwedMemory } = await import('../src/usage-settled.js');
    const raw = `eip155:8453:${TX}`;
    const upper = `base:0x${TX.slice(2).toUpperCase()}`;
    const key = `base:${TX}`;
    const ledger = new UsageSettledLedger({ persist: false });
    await ledger._index(bookRow('raw-1', { payment_ref: raw, auth_nonce: N1, seq: 1 }));
    await ledger._index(bookRow('raw-2', { payment_ref: raw, auth_nonce: N2, seq: 2 }));
    assert.equal(ledger.byRef.get(`${key}|${N1}`)?.task_id, 'raw-1');
    assert.equal(ledger.byRef.get(`${raw}|${N1}`)?.task_id, 'raw-1');
    assert.equal(ledger.byRef.get(`${raw}|${N2}`)?.task_id, 'raw-2');
    assert.equal(ledger.findByRef(raw, N1)?.task_id, 'raw-1');
    assert.equal(ledger.findByRef(key, N2)?.task_id, 'raw-2');
    assert.equal(ledger.findByRef(raw, N2)?.task_id, 'raw-2');
    assert.equal(ledger.findByRef(raw)?.task_id, 'raw-1');
    assert.equal(ledger.findByRef(key)?.task_id, 'raw-1');
    assert.equal(ledger.findByRef(raw, `0x${'33'.repeat(32)}`), null);

    const first = ledger.findByRef(raw, N1);
    assert.ok(first);
    ledger._forget(first);
    assert.equal(ledger.byRef.has(`${key}|${N1}`), false);
    assert.equal(ledger.byRef.has(`${raw}|${N1}`), false);
    assert.equal(ledger.findByRef(raw, N1), null);
    assert.equal(ledger.findByRef(key, N2)?.task_id, 'raw-2');
    assert.equal(ledger.findByRef(raw, N2)?.task_id, 'raw-2');
    assert.equal(ledger.findByRef(key)?.task_id, 'raw-2');
    assert.equal(ledger.findByRef(raw)?.task_id, 'raw-2');

    const only = new UsageSettledLedger({ persist: false });
    await only._index(bookRow('raw-only', { payment_ref: raw, auth_nonce: N1, seq: 1 }));
    const sole = only.findByRef(raw, N1);
    assert.ok(sole);
    only._forget(sole);
    assert.equal(only.findByRef(raw), null);
    assert.equal(only.findByRef(key), null);
    assert.equal(only.findByRef(raw, N1), null);
    assert.equal(only.byRef.has(raw), false);
    assert.equal(only.byRef.has(key), false);

    const late = new UsageSettledLedger({ persist: false });
    await late._index(bookRow('late-ref', { seq: 1 }));
    const marked = applyRefundOwedMemory(late, {
      taskId: 'late-ref', amount: '2000', paymentRef: raw,
    });
    assert.equal(marked.ok, true, JSON.stringify(marked));
    assert.equal(late.findByRef(raw)?.task_id, 'late-ref');
    assert.equal(late.findByRef(key)?.task_id, 'late-ref');

    const upperLedger = new UsageSettledLedger({ persist: false });
    await upperLedger._index(bookRow('upper-1', { payment_ref: upper, auth_nonce: N1, seq: 1 }));
    await upperLedger._index(bookRow('upper-2', { payment_ref: upper, auth_nonce: N2, seq: 2 }));
    assert.equal(upperLedger.byRef.get(`${key}|${N1}`)?.task_id, 'upper-1');
    assert.equal(upperLedger.byRef.get(`${upper}|${N1}`)?.task_id, 'upper-1');
    assert.equal(upperLedger.findByRef(upper, N2)?.task_id, 'upper-2');
    assert.equal(upperLedger.findByRef(key, N1)?.task_id, 'upper-1');
    const upperFirst = upperLedger.findByRef(upper, N1);
    assert.ok(upperFirst);
    upperLedger._forget(upperFirst);
    assert.equal(upperLedger.byRef.has(`${upper}|${N1}`), false);
    assert.equal(upperLedger.findByRef(upper, N2)?.task_id, 'upper-2');
    assert.equal(upperLedger.findByRef(key)?.task_id, 'upper-2');
    assert.equal(upperLedger.findByRef(upper)?.task_id, 'upper-2');
  });
});

test('recordCollectedSpend treats a ref miss or a task miss as the existing row', async () => {
  const { UsageSettledLedger, recordCollectedSpend } = await import('../src/usage-settled.js');
  const { AgentRegistry } = await import('../src/agent-registry.js');
  const ledger = new UsageSettledLedger({ persist: false });
  const registry = new AgentRegistry();
  const first = await recordCollectedSpend({
    task_id: 'spend-1',
    payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000' },
  }, { ledger, registry, agentId: 1, payer: PAYER });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.duplicate, false);

  const byTask = await recordCollectedSpend({
    task_id: 'spend-1',
    payment: { rail: 'usdc', collected: true, ref: `base:${TX_OTHER}`, amount: '2000' },
  }, { ledger, registry, agentId: 1, payer: PAYER });
  assert.equal(byTask.ok, true, JSON.stringify(byTask));
  assert.equal(byTask.duplicate, true);
  assert.ok(byTask.entry);
  assert.equal(byTask.entry.task_id, 'spend-1');

  const byRef = await recordCollectedSpend({
    task_id: 'spend-2',
    payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000' },
  }, { ledger, registry, agentId: 1, payer: PAYER });
  assert.equal(byRef.ok, true, JSON.stringify(byRef));
  assert.equal(byRef.duplicate, true);
  assert.ok(byRef.entry);
  assert.equal(byRef.entry.task_id, 'spend-1');
});

test('composite keys Arc skips and paired receipt stamps stay exact', async () => {
  assert.equal(compositeSettlementKey(null, N1), null);
  assert.equal(compositeSettlementKey('', N1), null);
  assert.equal(compositeSettlementKey(`base:${TX}`, null), null);
  assert.equal(compositeSettlementKey(`base:${TX}`, ''), null);
  assert.equal(compositeSettlementKey(`base:${TX}`, N1), `base:${TX}|${N1}`);

  await withFlag('true', () => {
    const arcBetween = [
      authLog(PAYER, N1, '0x0'),
      {
        address: ARC_SYSTEM,
        topics: [TRANSFER, pad(PAYER), pad(HOUSE)],
        data: ethers.toBeHex(2000n * 10n ** 12n, 32),
        logIndex: '0x1',
      },
      transferLog(PAYER, HOUSE, 2000n, '0x2'),
    ];
    assert.equal(pairedTransferIndex(arcBetween, {
      from: PAYER, to: HOUSE, value: '2000', authNonce: N1,
    }), 2);

    assert.equal(pairedTransferIndex(singleReceipt().logs, wantPair({ authNonce: null })), null);
    assert.equal(pairedTransferIndex(singleReceipt().logs, wantPair({ authNonce: 'nope' })), null);
    assert.equal(pairedTransferIndex(singleReceipt().logs, {
      token: USDC, from: PAYER, to: HOUSE, authNonce: N1,
    }), 1);
    assert.equal(pairedTransferIndex(singleReceipt().logs, wantPair({ value: '' })), 1);
    assert.equal(pairedTransferIndex(receiptOf([
      authLog(OTHER, N1, '0x0'),
      transferLog(PAYER, HOUSE, 2000n, '0x1'),
    ]), wantPair()), null);

    const legacyLogs = [transferLog(PAYER, HOUSE, 2000n, '0x0')];
    assert.equal(localTransferIndex(legacyLogs, {
      token: USDC, from: PAYER, to: HOUSE, value: '2000',
    }), 0);

    const twoTopicBefore = receiptOf([
      { address: USDC, topics: [AUTH_USED, pad(PAYER)], data: pad(N1), logIndex: '0x0' },
      authLog(PAYER, N1, '0x1'),
      transferLog(PAYER, HOUSE, 2000n, '0x2'),
    ]);
    const twoTopicOk = confirmEvmReceipt(twoTopicBefore, pairedConfirmOpts());
    assert.equal(twoTopicOk.ok, true, JSON.stringify(twoTopicOk));

    const shortTransfer = receiptOf([
      authLog(PAYER, N1, '0x0'),
      { address: USDC, topics: [TRANSFER, pad(PAYER)], data: ethers.toBeHex(2000n, 32), logIndex: '0x1' },
    ]);
    assert.equal(confirmEvmReceipt(shortTransfer, pairedConfirmOpts()).ok, false);
    assert.equal(pairedTransferIndex(shortTransfer.logs, wantPair()), null);

    assert.equal(confirmEvmReceipt(receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(OTHER, HOUSE, 2000n, '0x1'),
    ]), pairedConfirmOpts()).ok, false);
    assert.equal(confirmEvmReceipt(receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, OTHER, 2000n, '0x1'),
    ]), pairedConfirmOpts()).ok, false);

    const stamped = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(PAYER, HOUSE, 2000n, '0x9'),
    ]);
    stamped.blockHash = `0x${'ab'.repeat(32)}`;
    const confirmed = confirmEvmReceipt(stamped, pairedConfirmOpts());
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    assert.equal(confirmed.logIndex, 9);
    assert.equal(confirmed.localLogIndex, 1);
    assert.equal(confirmed.network, 'base');
    assert.equal(confirmed.blockHash, stamped.blockHash);

    const noIndex = receiptOf([
      authLog(PAYER, N1, '0x0'),
      { ...transferLog(PAYER, HOUSE, 2000n, '0x1'), logIndex: null },
    ]);
    const fallback = confirmEvmReceipt(noIndex, pairedConfirmOpts());
    assert.equal(fallback.ok, true, JSON.stringify(fallback));
    assert.equal(fallback.logIndex, 1);
    assert.equal(fallback.localLogIndex, 1);
  });
});

test('late authorization null keys leases and tx facts stay fail closed', () => {
  const bare = `base:${TX}`;
  const composite = `${bare}|${N1}`;
  const sibling = `${bare}|${N2}`;
  withFlag('true', () => {
    const missing = new ChallengeStore();
    assert.equal(missing.putLate({
      pending_id: 'null-a', state: 'unknown', auth_key: 'auth-a', tx_ref: null,
    }).ok, true);
    assert.equal(missing.putLate({
      pending_id: 'null-b', state: 'unknown', tx_ref: null,
    }).ok, true);
    assert.ok(missing.casLate('null-a', 'unknown', 'confirmed', { tx_ref: bare }));
    assert.equal(missing.casLate('null-b', 'unknown', 'confirmed', { tx_ref: bare }), null);
    const first = missing.appendLateLedger({ auth_key: 'auth-a', tx_ref: bare, pending_id: 'null-a' });
    assert.ok(first);
    assert.equal(first.duplicate, false);
    const second = missing.appendLateLedger({ tx_ref: bare, pending_id: 'null-b' });
    assert.ok(second);
    assert.equal(second.duplicate, true);

    const bothMissing = new ChallengeStore();
    const a = bothMissing.appendLateLedger({ tx_ref: bare, pending_id: 'miss-a' });
    const b = bothMissing.appendLateLedger({ tx_ref: bare, pending_id: 'miss-b' });
    assert.ok(a);
    assert.ok(b);
    assert.equal(a.duplicate, false);
    assert.equal(b.duplicate, true);
  });

  const store = new ChallengeStore();
  assert.equal(store.isBareTxSpent(null), false);
  assert.equal(store.isBareTxSpent(''), false);
  assert.equal(store.hasLiveLeasePrefix(null), false);
  assert.equal(store.hasLiveLeasePrefix(''), false);
  assert.deepEqual(store.txFactsMatching(null), []);
  assert.deepEqual(store.txFactsMatching(bare), []);
  store.putTxFacts(`${bare}|${N1}`, { amount: '2000' });
  store.putTxFacts(`base:${TX_OTHER}`, { amount: '9' });
  const matched = store.txFactsMatching(bare);
  assert.equal(matched.some((row) => row == null), false);
  assert.equal(matched.some((row) => row.key === `${bare}|${N1}`), true);
  assert.equal(matched.some((row) => row.key === `base:${TX_OTHER}`), false);

  assert.equal(store.reserveSettlement({ composite, owner: 'o', leaseMs: 1000 }), false);
  assert.equal(store.reserveSettlement({ bare, owner: 'o', leaseMs: 1000 }), false);
  assert.equal(store.reserveSettlement({ bare, composite, leaseMs: 1000 }), false);
  assert.equal(store.reserveSettlement({ bare: '', composite, owner: 'o' }), false);

  const t0 = 1_800_000_000_000;
  const bareLease = new ChallengeStore();
  assert.equal(bareLease.reserveTx(bare, 'auth-b', 'bare', 5_000, t0), true);
  const bareHeld = bareLease.txReserved.get(bare);
  assert.ok(bareHeld);
  assert.equal(bareLease.reserveSettlement({
    bare, composite, owner: 'n', leaseMs: 5_000,
  }, bareHeld.until), true);

  const compositeLease = new ChallengeStore();
  assert.equal(compositeLease.reserveSettlement({
    bare, composite, authKey: 'auth-n', owner: 'owner-a', leaseMs: 5_000,
  }, t0), true);
  const held = compositeLease.txReserved.get(composite);
  assert.ok(held);
  assert.equal(compositeLease.reserveSettlement({
    bare, composite, authKey: 'auth-n', owner: 'owner-b', leaseMs: 5_000,
  }, held.until), true);

  const authLease = new ChallengeStore();
  assert.equal(authLease.reserveSettlement({
    bare, composite, authKey: 'auth-n', owner: 'owner-a', leaseMs: 5_000,
  }, t0), true);
  const authHeld = authLease.authReserved.get('auth-n');
  assert.ok(authHeld);
  assert.equal(authLease.reserveSettlement({
    bare, composite: sibling, authKey: 'auth-n', owner: 'owner-b', leaseMs: 5_000,
  }, t0), false);
  authLease.releaseTx(composite, 'auth-n', 'owner-a');
  assert.equal(authLease.reserveSettlement({
    bare, composite, authKey: 'auth-n', owner: 'owner-a', leaseMs: 5_000,
  }, t0), true);
  const liveAuth = authLease.authReserved.get('auth-n');
  assert.ok(liveAuth);
  authLease.txReserved.delete(composite);
  assert.equal(authLease.reserveSettlement({
    bare, composite: sibling, authKey: 'auth-n', owner: 'owner-b', leaseMs: 5_000,
  }, liveAuth.until), true);

  const fallback = new ChallengeStore();
  assert.equal(fallback.reserveSettlement({
    bare, composite, owner: 'owner-a', leaseMs: 0,
  }, t0), true);
  const zeroHeld = fallback.txReserved.get(composite);
  assert.ok(zeroHeld);
  assert.equal(zeroHeld.until, t0 + 180_000);
  assert.equal(fallback.reserveSettlement({
    bare, composite, owner: 'owner-b', leaseMs: -5,
  }, t0 + 1), false);
});

function storeReserveTxOnly(inner = new ChallengeStore()) {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'reserveSettlement') return undefined;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('settle reserve paths mark spent nonces and skip release after a successful spend', async () => {
  await withFlag('true', async () => {
    const inner = new ChallengeStore();
    const store = storeReserveTxOnly(inner);
    setActiveChallengeStore(store);
    const fac = await listenFac();
    try {
      const out = await settleOnce({
        store, fac, challengeNonce: `0x${'f1'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt: singleReceipt(),
      });
      assert.equal(out.kind, 'settled', JSON.stringify(out));
      assert.equal(inner.isTxSpent(`base:${TX}|${N1}`), true);
    } finally {
      await fac.close();
    }
  });

  await withFlag('true', async () => {
    const inner = new ChallengeStore();
    const store = storeWithoutReserve(inner);
    setActiveChallengeStore(store);
    const fac = await listenFac();
    try {
      const out = await settleOnce({
        store, fac, challengeNonce: `0x${'f2'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt: singleReceipt(),
      });
      assert.equal(out.kind, 'settled', JSON.stringify(out));
    } finally {
      await fac.close();
    }
  });

  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    const nonce = `0x${'f3'.repeat(32)}`;
    let releaseCalls = 0;
    const orig = store.releaseTx.bind(store);
    store.releaseTx = (...args) => {
      releaseCalls += 1;
      return orig(...args);
    };
    try {
      const out = await settleOnce({
        store, fac, challengeNonce: nonce,
        paymentHeader: header({ nonce: N1 }), receipt: singleReceipt(),
      });
      assert.equal(out.kind, 'settled', JSON.stringify(out));
      assert.equal(store.isTxSpent(`base:${TX}|${N1}`), true);
      assert.equal(releaseCalls, 0);
    } finally {
      await fac.close();
    }
  });

  await withFlag('true', async () => {
    const inner = new ChallengeStore();
    let spentReads = 0;
    const store = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === 'reserveSettlement') return () => false;
        if (prop === 'isTxSpent') {
          return (key) => {
            spentReads += 1;
            if (spentReads <= 2) return false;
            return target.isTxSpent(key) || true;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    setActiveChallengeStore(store);
    const fac = await listenFac();
    const nonce = `0x${'f4'.repeat(32)}`;
    try {
      const out = await settleOnce({
        store, fac, challengeNonce: nonce,
        paymentHeader: header({ nonce: N1 }), receipt: singleReceipt(),
      });
      assert.equal(out.kind, 'failed');
      assert.equal(out.code, 'payment_replayed');
      assert.equal(inner.isSpent(nonce), true);
    } finally {
      await fac.close();
    }
  });

  await withFlag('true', async () => {
    const store = new ChallengeStore();
    setActiveChallengeStore(store);
    const fac = await listenFac();
    const receipt = batchIdentical();
    try {
      const first = await settleOnce({
        store, fac, challengeNonce: `0x${'f5'.repeat(32)}`,
        paymentHeader: header({ nonce: N1 }), receipt,
      });
      assert.equal(first.kind, 'settled', JSON.stringify(first));
      const rec = store.replayRecord(`0x${'f5'.repeat(32)}`);
      assert.ok(rec);
      assert.ok(rec.settlement);
      store.txFacts.delete(`base:${TX}`);
      const single = paymentForRow(store, { txHash: TX.slice(2) });
      assert.ok(single);
      assert.equal(single.nonce, String(rec.settlement.authNonce).replace(/^0x/, ''));
      assert.equal(paymentForRow(store, {
        txHash: TX.slice(2), paymentRef: `0x${'ee'.repeat(32)}`,
      }), null);
    } finally {
      await fac.close();
    }
  });
});

test('late sibling stays free after the other composite is spent', async () => {
  process.env.X402_LATE_ISSUE = '1';
  try {
    await withFlag('true', async () => {
      const store = new ChallengeStore();
      setActiveChallengeStore(store);
      const opened = await openPendingLate({
        store, nonce: `0x${'a7'.repeat(32)}`, authNonce: N2, taskId: 'late-sib-free',
      });
      store.markTxSpent(`base:${TX}|${N1}`);
      const issued = await resolveLateRecord(store, opened.row, lateResolveDeps(opened.receipt));
      assert.ok(issued);
      assert.ok(issued.jws, JSON.stringify(issued));
      assert.equal(store.isTxSpent(`base:${TX}|${N2}`), true);
      const row = store.getLate(opened.row.pending_id);
      assert.ok(row);
      assert.notEqual(row.why, 'tx_already_receipted');

      const inner = new ChallengeStore();
      const minimal = new Proxy(inner, {
        get(target, prop, receiver) {
          if (prop === 'isBareTxSpent' || prop === 'reserveSettlement') return undefined;
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      setActiveChallengeStore(minimal);
      const openedMin = await openPendingLate({
        store: inner, nonce: `0x${'a8'.repeat(32)}`, authNonce: N1, taskId: 'late-minimal',
      });
      const issuedMin = await resolveLateRecord(minimal, openedMin.row, lateResolveDeps(openedMin.receipt));
      assert.ok(issuedMin);
      assert.ok(issuedMin.jws, JSON.stringify(issuedMin));
      assert.equal(inner.isTxSpent(`base:${TX}|${N1}`), true);

      const bareInner = new ChallengeStore();
      const bareMinimal = new Proxy(bareInner, {
        get(target, prop, receiver) {
          if (prop === 'isBareTxSpent' || prop === 'reserveSettlement') return undefined;
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      setActiveChallengeStore(bareMinimal);
      const openedBare = await openPendingLate({
        store: bareInner, nonce: `0x${'a9'.repeat(32)}`, authNonce: N1, taskId: 'late-minimal-spent',
        receipt: legacyOrderReceipt(),
      });
      bareInner.markTxSpent(`base:${TX}`);
      delete process.env[FLAG];
      const refusedBare = await resolveLateRecord(
        bareMinimal, openedBare.row, lateResolveDeps(legacyOrderReceipt()),
      );
      process.env[FLAG] = 'true';
      assert.ok(refusedBare);
      assert.equal(refusedBare.duplicate, true);
      const bareRow = bareInner.getLate(openedBare.row.pending_id);
      assert.ok(bareRow);
      assert.equal(bareRow.why, 'tx_already_receipted');

      const storeNoTx = new ChallengeStore();
      setActiveChallengeStore(storeNoTx);
      const openedNoTx = await openPendingLate({
        store: storeNoTx, nonce: `0x${'aa'.repeat(32)}`, authNonce: N1, taskId: 'late-no-tx',
      });
      const noTx = await resolveLateRecord(storeNoTx, openedNoTx.row, {
        ...lateResolveDeps(openedNoTx.receipt),
        chainReader: async () => ({
          ok: true, confirmed: true, finalized: true, amount: '2000',
          payer: PAYER, payTo: HOUSE, asset: USDC,
        }),
      });
      assert.ok(noTx);
      const noTxRow = storeNoTx.getLate(openedNoTx.row.pending_id);
      assert.ok(noTxRow);
      assert.notEqual(noTxRow.why, 'tx_already_receipted');
    });
  } finally {
    delete process.env.X402_LATE_ISSUE;
  }
});

test('paired confirmation rejects a wrong-from transfer and skips logs without topics', async () => {
  await withFlag('true', () => {
    const wrongFrom = receiptOf([
      authLog(PAYER, N1, '0x0'),
      transferLog(OTHER, HOUSE, 2000n, '0x1'),
    ]);
    const rejected = confirmEvmReceipt(wrongFrom, pairedConfirmOpts());
    assert.equal(rejected.ok, false);
    assert.equal(pairedTransferIndex(wrongFrom.logs, wantPair()), null);

    const missingBefore = receiptOf([
      { address: USDC, data: '0x', logIndex: '0x0' },
      authLog(PAYER, N1, '0x1'),
      transferLog(PAYER, HOUSE, 2000n, '0x2'),
    ]);
    const skipped = confirmEvmReceipt(missingBefore, pairedConfirmOpts());
    assert.equal(skipped.ok, true, JSON.stringify(skipped));
    assert.equal(skipped.localLogIndex, 2);

    const missingPaired = receiptOf([
      authLog(PAYER, N1, '0x0'),
      { address: USDC, data: ethers.toBeHex(2000n, 32), logIndex: '0x1' },
    ]);
    const unpaired = confirmEvmReceipt(missingPaired, pairedConfirmOpts());
    assert.equal(unpaired.ok, false);
    assert.equal(pairedTransferIndex(missingPaired.logs, wantPair()), null);
  });
});

test('bare inflight fallback blocks a second bare settle of the same tx', async () => {
  const inner = new ChallengeStore();
  const store = storeWithoutReserve(inner);
  setActiveChallengeStore(store);
  const fac = await listenFac();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  try {
    inner.put(`0x${'b1'.repeat(32)}`, {
      resource: RESOURCE, amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
      issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
    });
    const firstP = settleBoundPayment({
      req: { headers: { 'x-payment': header({ nonce: N1 }), 'x-payment-nonce': `0x${'b1'.repeat(32)}` }, method: 'POST', path: '/v1/chat/completions' },
      taskId: 't-bare-inflight-a',
      cfg: {
        enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
        gatewayUrl: fac.url, apiKey: 'k', usdcPriceDefault: '2000',
        challengeTtlMs: 120000, defaultRail: 'usdc',
        chainReader: async (args) => {
          await gate;
          return chainReaderFor(legacyOrderReceipt())(args);
        },
      },
      priceBody: {}, amount: '2000', baseUrl: 'https://api.chit402.com', resource: RESOURCE,
      store, paymentHeader: header({ nonce: N1 }), clientVersion: 2, nonce: `0x${'b1'.repeat(32)}`,
      serveStoredResponse: false, resolveQuote: async () => '2000',
    });
    await sleep(80);
    resetReceiptFailuresForTests();
    const blocked = await settleOnce({
      store, fac, challengeNonce: `0x${'b2'.repeat(32)}`,
      paymentHeader: header({ nonce: N2 }), receipt: legacyOrderReceipt({ nonce: N2 }),
    });
    assert.equal(blocked.kind, 'failed');
    assert.equal(blocked.reason || blocked.code, 'payment_replayed');
    assert.equal(lastFailureSub(), 'inflight_tx');
    release();
    const first = await firstP;
    assert.equal(first.kind, 'settled', JSON.stringify(first));
  } finally {
    await fac.close();
  }
});

test('late sibling lease loss stays reserved when the other nonce is spent', async () => {
  process.env.X402_LATE_ISSUE = '1';
  try {
    await withFlag('true', async () => {
      const store = new ChallengeStore();
      setActiveChallengeStore(store);
      const opened = await openPendingLate({
        store, nonce: `0x${'b3'.repeat(32)}`, authNonce: N2, taskId: 'late-sib-lease',
      });
      store.markTxSpent(`base:${TX}|${N1}`);
      assert.equal(store.reserveSettlement({
        bare: `base:${TX}`,
        composite: `base:${TX}|${N2}`,
        authKey: 'held-n2',
        owner: 'holder-n2',
        leaseMs: 60_000,
      }), true);
      const leased = await resolveLateRecord(store, opened.row, lateResolveDeps(opened.receipt));
      assert.ok(leased);
      assert.equal(leased.state, 'confirmed');
      assert.notEqual(leased.duplicate, true);
      const row = store.getLate(opened.row.pending_id);
      assert.ok(row);
      assert.equal(row.why, 'tx_reserved');
      assert.notEqual(row.why, 'tx_already_receipted');
      assert.equal(store.isTxSpent(`base:${TX}|${N2}`), false);
    });
  } finally {
    delete process.env.X402_LATE_ISSUE;
  }
});

test('reserveSettlement rejects a second owner while the auth lease is live', () => {
  const store = new ChallengeStore();
  const bare = `base:${TX}`;
  const composite = `${bare}|${N1}`;
  const t0 = 1_800_000_000_000;
  assert.equal(store.reserveSettlement({
    bare, composite, authKey: 'auth-race', owner: 'owner-a', leaseMs: 5_000,
  }, t0), true);
  store.txReserved.delete(composite);
  const held = store.authReserved.get('auth-race');
  assert.ok(held);
  assert.equal(held.owner, 'owner-a');
  assert.equal(store.reserveSettlement({
    bare, composite, authKey: 'auth-race', owner: 'owner-b', leaseMs: 5_000,
  }, t0), false);
  assert.equal(store.txReserved.has(composite), false);
  assert.equal(store.authReserved.get('auth-race')?.owner, 'owner-a');
});

test('paid sibling receipts close their own settle rows from payment.auth_nonce', async () => {
  await withFlag('true', async () => {
    const { UsageSettledLedger, recordSettleBookRow, recordCollectedSpend } = await import('../src/usage-settled.js');
    const { AgentRegistry } = await import('../src/agent-registry.js');
    const ledger = new UsageSettledLedger({ persist: false });
    const registry = new AgentRegistry();
    const first = await recordSettleBookRow({
      taskId: 'close-sib-1', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N1,
    });
    const second = await recordSettleBookRow({
      taskId: 'close-sib-2', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N2,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.ok(first.entry);
    assert.ok(second.entry);
    assert.equal(first.entry.fulfillment_closed === true, false);
    assert.equal(second.entry.fulfillment_closed === true, false);

    const closeFirst = await recordCollectedSpend({
      task_id: 'close-sib-1',
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000', auth_nonce: N1 },
    }, { ledger, registry, agentId: first.agent_id, closeSettle: true });
    const closeSecond = await recordCollectedSpend({
      task_id: 'close-sib-2',
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000', auth_nonce: N2 },
    }, { ledger, registry, agentId: second.agent_id, closeSettle: true });
    assert.equal(closeFirst.ok, true, JSON.stringify(closeFirst));
    assert.equal(closeSecond.ok, true, JSON.stringify(closeSecond));
    assert.equal(closeFirst.idempotent_replay, false);
    assert.equal(closeSecond.idempotent_replay, false);
    assert.ok(closeFirst.entry);
    assert.ok(closeSecond.entry);
    assert.equal(closeFirst.entry.task_id, 'close-sib-1');
    assert.equal(closeSecond.entry.task_id, 'close-sib-2');
    assert.equal(closeFirst.entry.fulfillment_closed, true);
    assert.equal(closeSecond.entry.fulfillment_closed, true);
    assert.equal(ledger.findByTask('close-sib-1')?.fulfillment_closed, true);
    assert.equal(ledger.findByTask('close-sib-2')?.fulfillment_closed, true);
  });
});

test('house anchor confirmation pairs identical sibling transfers by authorization nonce', async () => {
  const { sameTransfer } = await import('../src/v13-anchor-scheduler.js');
  const receipt = batchIdentical();
  const leaf = (nonce) => ({
    token: USDC,
    from: PAYER,
    to: HOUSE,
    value: 2000n,
    nonce: String(nonce).replace(/^0x/, ''),
  });
  await withFlag('true', () => {
    assert.equal(sameTransfer(receipt, leaf(N1)), true);
    assert.equal(sameTransfer(receipt, leaf(N2)), true);
    assert.equal(sameTransfer(receipt, leaf(`0x${'33'.repeat(32)}`)), false);
    assert.equal(sameTransfer(receipt, { ...leaf(N1), nonce: null }), false);
  });
  await withFlag(null, () => {
    assert.equal(sameTransfer(receipt, leaf(N1)), false);
    assert.equal(sameTransfer(singleReceipt(), leaf(N1)), true);
  });
});

test('flag-off recordCollectedSpend ignores payment.auth_nonce and replays the bare ref', async () => {
  await withFlag(null, async () => {
    const { UsageSettledLedger, recordCollectedSpend } = await import('../src/usage-settled.js');
    const { AgentRegistry } = await import('../src/agent-registry.js');
    const ledger = new UsageSettledLedger({ persist: false });
    const registry = new AgentRegistry();
    const first = await recordCollectedSpend({
      task_id: 'off-nonce-1',
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000', auth_nonce: N1 },
    }, { ledger, registry, agentId: 1, payer: PAYER });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.ok(first.entry);
    assert.equal(first.entry.auth_nonce == null, true);
    const second = await recordCollectedSpend({
      task_id: 'off-nonce-2',
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000', auth_nonce: N2 },
    }, { ledger, registry, agentId: 1, payer: PAYER });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.duplicate, true);
    assert.equal(second.idempotent_replay, true);
    assert.ok(second.entry);
    assert.equal(second.entry.task_id, 'off-nonce-1');
    assert.equal(ledger.entries.filter((row) => row.payment_ref === `base:${TX}`).length, 1);
  });
});

test('flag-on recordCollectedSpend canonicalizes payment.auth_nonce and ignores a malformed nonce', async () => {
  await withFlag('true', async () => {
    const { UsageSettledLedger, recordSettleBookRow, recordCollectedSpend } = await import('../src/usage-settled.js');
    const { AgentRegistry } = await import('../src/agent-registry.js');
    const ledger = new UsageSettledLedger({ persist: false });
    const registry = new AgentRegistry();
    const first = await recordSettleBookRow({
      taskId: 'canon-1', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N1,
    });
    const second = await recordSettleBookRow({
      taskId: 'canon-2', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N2,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.ok(first.entry);
    assert.ok(second.entry);
    assert.equal(first.entry.auth_nonce, N1);
    assert.equal(second.entry.auth_nonce, N2);

    const upper = await recordCollectedSpend({
      task_id: 'canon-upper',
      payment: {
        rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000',
        auth_nonce: `0x${N2.slice(2).toUpperCase()}`,
      },
    }, { ledger, registry, agentId: second.agent_id, payer: PAYER });
    assert.equal(upper.ok, true, JSON.stringify(upper));
    assert.equal(upper.duplicate, true);
    assert.ok(upper.entry);
    assert.equal(upper.entry.task_id, 'canon-2');
    assert.equal(ledger.entries.filter((row) => row.payment_ref === `base:${TX}`).length, 2);

    const malformed = await recordCollectedSpend({
      task_id: 'canon-bad',
      auth_nonce: N2,
      payment: {
        rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000',
        auth_nonce: '0x1234',
      },
    }, { ledger, registry, agentId: second.agent_id, payer: PAYER });
    assert.equal(malformed.ok, true, JSON.stringify(malformed));
    assert.equal(malformed.duplicate, true);
    assert.ok(malformed.entry);
    assert.equal(malformed.entry.task_id, 'canon-2');
    assert.equal(ledger.entries.filter((row) => row.payment_ref === `base:${TX}`).length, 2);
  });
});

test('house anchor confirmation accepts a 0x-prefixed leaf nonce', async () => {
  const { sameTransfer } = await import('../src/v13-anchor-scheduler.js');
  const receipt = batchIdentical();
  const leaf = (nonce) => ({
    token: USDC,
    from: PAYER,
    to: HOUSE,
    value: 2000n,
    nonce,
  });
  await withFlag('true', () => {
    assert.equal(sameTransfer(receipt, leaf(N1)), true);
    assert.equal(sameTransfer(receipt, leaf(N2)), true);
    assert.equal(sameTransfer(receipt, leaf(N1.slice(2))), true);
    assert.equal(sameTransfer(receipt, leaf(`0x${'33'.repeat(32)}`)), false);
  });
});

test('reorg restamp resolves identical sibling transfers by leaf nonce', async () => {
  const { chmodSync, mkdirSync, rmSync } = await import('node:fs');
  const { LAYOUT, encodeLine } = await import('../../../packages/cs2-core/line/index.mjs');
  const { SAMPLE } = await import('../../../packages/cs2-core/line/sample.mjs');
  const { acceptCoreLine } = await import('../../chit-sealer/lines.js');
  const { bookLeaf, openIntake, readIntakeLeaves, updateLeaf } = await import('../../chit-store/intake.js');
  const { openStore } = await import('../../chit-store/store.js');
  const { runAnchorTick } = await import('../src/v13-anchor-scheduler.js');
  const { resetHouseState, setV13Runtime } = await import('../src/v13-issue.js');

  const root = mkdtempSync(path.join(tmpdir(), 'chit-batch-reorg-'));
  const book = {
    id: 'aa'.repeat(32),
    token: 'test-house-token-1',
    bookPk: new Uint8Array(32).fill(7),
    wallets: [PAYER],
  };
  const store = openStore(path.join(root, 'store'), { books: [book] });
  chmodSync(store.dir, 0o700);
  const caller = { bookId: book.id, token: book.token };
  const bare = (value) => String(value).toLowerCase().replace(/^0x/, '');
  const lineFor = (nonce, localLogIndex, salt) => {
    const encoded = encodeLine({
      payment: {
        ...SAMPLE.payment,
        blockHash: 'ee'.repeat(32),
        blockNumber: 16,
        txIndex: 0,
        localLogIndex,
        txHash: bare(TX),
        token: bare(USDC),
        from: bare(PAYER),
        to: bare(HOUSE),
        authorizer: bare(PAYER),
        nonce: bare(nonce),
        value: '2000',
        saltP: salt,
      },
      content: { ...SAMPLE.content, sellerKeyId: '00'.repeat(32), saltC: salt.replace(/^../, '63') },
      sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
    });
    assert.equal(encoded.ok, true, encoded.reason);
    const line = new Uint8Array(encoded.line);
    line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
    return line;
  };

  await withFlag('true', async () => {
    resetHouseState();
    setV13Runtime({ store, caller });
    try {
      const intake = openIntake(store.dir);
      const firstRef = 'a1'.repeat(80);
      const secondRef = 'b2'.repeat(80);
      const bookedFirst = bookLeaf(intake, {
        paymentRef: firstRef, line: lineFor(N1, 1, '51'.repeat(32)), caller, txHash: bare(TX),
      });
      const bookedSecond = bookLeaf(intake, {
        paymentRef: secondRef, line: lineFor(N2, 3, '52'.repeat(32)), caller, txHash: bare(TX),
      });
      assert.equal(bookedFirst.ok, true, JSON.stringify(bookedFirst));
      assert.equal(bookedSecond.ok, true, JSON.stringify(bookedSecond));
      updateLeaf(store.dir, firstRef, (target) => { target.state = 'reorged'; });
      updateLeaf(store.dir, secondRef, (target) => { target.state = 'reorged'; });

      const receipt = batchIdentical();
      const newHash = `0x${'cd'.repeat(32)}`;
      const anchorDir = path.join(root, 'anchor');
      mkdirSync(anchorDir, { recursive: true, mode: 0o700 });
      const rpcResult = (result) => {
        const text = JSON.stringify({ jsonrpc: '2.0', id: 1, result });
        return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
      };
      await runAnchorTick({
        dir: anchorDir,
        env: {},
        log() {},
        lookup: Object.assign(async () => ({ ok: true }), { testStub: true }),
        broadcaster: { async prepare() {} },
        sealer: {
          clock: () => Date.now(),
          store: { dir: store.dir },
          state: { commits: [] },
        },
        rpc: {
          urls: ['http://127.0.0.1:9'],
          timeoutMs: 2000,
          fetchImpl: async (_url, opts) => {
            const body = JSON.parse(opts.body);
            if (body.method === 'eth_getTransactionReceipt') {
              return rpcResult({
                ...receipt,
                blockNumber: '0x13',
                blockHash: newHash,
                transactionIndex: '0x2',
              });
            }
            if (body.method === 'eth_getBlockByHash') {
              return rpcResult({ hash: newHash, timestamp: '0x6553f100' });
            }
            return rpcResult(null);
          },
        },
      });

      const leaves = readIntakeLeaves(store.dir).leaves;
      const first = leaves.find((row) => row && row.paymentRef === firstRef);
      const second = leaves.find((row) => row && row.paymentRef === secondRef);
      assert.ok(first);
      assert.ok(second);
      assert.equal(first.state, 'pending_anchor');
      assert.equal(second.state, 'pending_anchor');
      const firstLine = acceptCoreLine(Uint8Array.from(Buffer.from(first.line, 'hex')));
      const secondLine = acceptCoreLine(Uint8Array.from(Buffer.from(second.line, 'hex')));
      assert.equal(firstLine.ok, true);
      assert.equal(secondLine.ok, true);
      assert.equal(Number(firstLine.payment.localLogIndex), 1);
      assert.equal(Number(secondLine.payment.localLogIndex), 3);
      assert.equal(Buffer.from(firstLine.payment.nonce).toString('hex'), bare(N1));
      assert.equal(Buffer.from(secondLine.payment.nonce).toString('hex'), bare(N2));
    } finally {
      setV13Runtime(null);
      resetHouseState();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test('nonce-paired house match rejects a leaf whose value differs from the paired transfer', async () => {
  const { sameTransfer } = await import('../src/v13-anchor-scheduler.js');
  const receipt = batchIdentical();
  const leaf = {
    token: USDC,
    from: PAYER,
    to: HOUSE,
    value: 2000n,
    nonce: N1.slice(2),
  };
  await withFlag('true', () => {
    assert.equal(sameTransfer(receipt, leaf), true);
    assert.equal(sameTransfer(receipt, { ...leaf, value: 3000n }), false);
  });
});

test('flag-on recordCollectedSpend prefers payment.auth_nonce over top-level auth_nonce', async () => {
  await withFlag('true', async () => {
    const { UsageSettledLedger, recordSettleBookRow, recordCollectedSpend } = await import('../src/usage-settled.js');
    const { AgentRegistry } = await import('../src/agent-registry.js');
    const ledger = new UsageSettledLedger({ persist: false });
    const registry = new AgentRegistry();
    const first = await recordSettleBookRow({
      taskId: 'pref-1', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N1,
    });
    const second = await recordSettleBookRow({
      taskId: 'pref-2', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N2,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.ok(first.entry);
    assert.ok(second.entry);

    const closed = await recordCollectedSpend({
      task_id: 'pref-2',
      auth_nonce: N1,
      payment: {
        rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000',
        auth_nonce: N2,
      },
    }, { ledger, registry, agentId: second.agent_id, closeSettle: true });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closed.idempotent_replay, false);
    assert.ok(closed.entry);
    assert.equal(closed.entry.task_id, 'pref-2');
    assert.equal(closed.entry.auth_nonce, N2);
    assert.equal(closed.entry.fulfillment_closed, true);
    assert.equal(ledger.findByTask('pref-2')?.fulfillment_closed, true);
    assert.equal(ledger.findByTask('pref-1')?.fulfillment_closed === true, false);
  });
});

test('flag-on book lookup canonicalizes a bare or uppercase top-level auth_nonce', async () => {
  await withFlag('true', async () => {
    const { UsageSettledLedger, recordSettleBookRow, recordCollectedSpend } = await import('../src/usage-settled.js');
    const { AgentRegistry } = await import('../src/agent-registry.js');
    const ledger = new UsageSettledLedger({ persist: false });
    const registry = new AgentRegistry();
    const first = await recordSettleBookRow({
      taskId: 'fall-1', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N1,
    });
    const second = await recordSettleBookRow({
      taskId: 'fall-2', paymentRef: `base:${TX}`, amount: '2000', payer: PAYER,
      model: 'xfuel/auto', ledger, registry, authNonce: N2,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.ok(second.entry);

    const bare = await recordCollectedSpend({
      task_id: 'fall-bare',
      auth_nonce: N2.slice(2),
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000' },
    }, { ledger, registry, agentId: second.agent_id, payer: PAYER });
    assert.equal(bare.ok, true, JSON.stringify(bare));
    assert.equal(bare.duplicate, true);
    assert.ok(bare.entry);
    assert.equal(bare.entry.task_id, 'fall-2');
    assert.equal(bare.entry.auth_nonce, N2);

    const upper = await recordCollectedSpend({
      task_id: 'fall-upper',
      auth_nonce: `0x${N2.slice(2).toUpperCase()}`,
      payment: { rail: 'usdc', collected: true, ref: `base:${TX}`, amount: '2000' },
    }, { ledger, registry, agentId: second.agent_id, payer: PAYER });
    assert.equal(upper.ok, true, JSON.stringify(upper));
    assert.equal(upper.duplicate, true);
    assert.ok(upper.entry);
    assert.equal(upper.entry.task_id, 'fall-2');
    assert.equal(ledger.entries.filter((row) => row.payment_ref === `base:${TX}`).length, 2);

    const late = await ledger.recordLateIssue({
      task_id: 'fall-late',
      auth_nonce: N1.slice(2),
      payment: { ref: `base:${TX}`, settled_amount: '2000' },
      issuer_signature: { jws: 'jws.fall.late' },
    });
    assert.equal(late.ok, true, JSON.stringify(late));
    assert.equal(late.duplicate, true);
    assert.ok(late.entry);
    assert.equal(late.entry.task_id, 'fall-1');
  });
});

test('flag-on late issue with no payment object uses top-level auth_nonce without throwing', async () => {
  await withFlag('true', async () => {
    const { UsageSettledLedger } = await import('../src/usage-settled.js');
    const ledger = new UsageSettledLedger({ persist: false });
    let recorded;
    try {
      recorded = await ledger.recordLateIssue({
        task_id: 'nopay-1',
        auth_nonce: N1,
        issuer_signature: { jws: 'jws.nopay.1' },
      });
    } catch (err) {
      assert.fail(`recordLateIssue threw ${err && err.name}: ${err && err.message}`);
    }
    assert.ok(recorded);
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    assert.equal(recorded.duplicate, false);
    assert.ok(recorded.entry);
    assert.equal(recorded.entry.auth_nonce, N1);
    assert.equal(recorded.entry.payment_ref, null);
  });
});

test('house anchor confirmation rejects a non-string leaf nonce without throwing', async () => {
  const { sameTransfer } = await import('../src/v13-anchor-scheduler.js');
  const receipt = batchIdentical();
  const leaf = {
    token: USDC,
    from: PAYER,
    to: HOUSE,
    value: 2000n,
    nonce: N1.slice(2),
  };
  await withFlag('true', () => {
    assert.equal(sameTransfer(receipt, leaf), true);
    let matched;
    try {
      matched = sameTransfer(receipt, { ...leaf, nonce: 12345 });
    } catch (err) {
      assert.fail(`sameTransfer threw ${err && err.name}: ${err && err.message}`);
    }
    assert.equal(matched, false);
  });
});

test('flag-on recordLateIssue stores a bare top-level auth_nonce in canonical form', async () => {
  await withFlag('true', async () => {
    const { UsageSettledLedger } = await import('../src/usage-settled.js');
    const ledger = new UsageSettledLedger({ persist: false });
    const bare = '33'.repeat(32);
    const recorded = await ledger.recordLateIssue({
      task_id: 'late-canon-1',
      auth_nonce: bare,
      payment: { ref: `base:${TX}`, settled_amount: '2000' },
      issuer_signature: { jws: 'jws.late.canon.1' },
    });
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    assert.equal(recorded.duplicate, false);
    assert.ok(recorded.entry);
    assert.equal(recorded.entry.auth_nonce, `0x${bare}`);
    const stored = ledger.findByTask('late-canon-1');
    assert.ok(stored);
    assert.equal(stored.auth_nonce, `0x${bare}`);
  });
});

test('house anchor confirmation rejects an uppercase 0X-prefixed leaf nonce', async () => {
  const { sameTransfer } = await import('../src/v13-anchor-scheduler.js');
  const receipt = batchIdentical();
  const leaf = {
    token: USDC,
    from: PAYER,
    to: HOUSE,
    value: 2000n,
    nonce: N1,
  };
  await withFlag('true', () => {
    assert.equal(sameTransfer(receipt, leaf), true);
    assert.equal(sameTransfer(receipt, { ...leaf, nonce: `0X${N1.slice(2)}` }), false);
  });
});

test('house anchor confirmation rejects an inner-0x non-hex leaf nonce', async () => {
  const { sameTransfer } = await import('../src/v13-anchor-scheduler.js');
  const receipt = batchIdentical();
  const leaf = {
    token: USDC,
    from: PAYER,
    to: HOUSE,
    value: 2000n,
    nonce: N1,
  };
  const malformed = `0x${'ab'.repeat(15)}0x${'cd'.repeat(16)}`;
  await withFlag('true', () => {
    assert.equal(sameTransfer(receipt, leaf), true);
    assert.equal(malformed.length, 66);
    assert.equal(sameTransfer(receipt, { ...leaf, nonce: malformed }), false);
  });
});
