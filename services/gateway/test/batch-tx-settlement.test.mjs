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
import { settleBoundPayment } from '../src/x402-settle.js';
import {
  confirmEvmReceipt,
  localTransferIndex,
  readEvmAuthorization,
  clearChainReaderForTests,
  confirmSolanaTransaction,
  associatedTokenAddress,
} from '../src/x402-chain.js';
import { batchTxSettlementEnabled } from '../src/x402-flags.js';
import { publicHealthBody } from '../src/public-metrics.js';
import { encodeBase58 } from '../src/payment-ref.js';
import { resolveLateRecord } from '../src/late-issue.js';
import { evmAuthKey } from '../src/late-issue.js';
import { resetStuckPaymentAlertsForTests } from '../src/stuck-payment-alert.js';

process.env.NODE_ENV = 'test';

const HOUSE = `0x${'11'.repeat(20)}`;
const PAYER = `0x${'55'.repeat(20)}`;
const PAYER_B = `0x${'66'.repeat(20)}`;
const OTHER = `0x${'33'.repeat(20)}`;
const ROUTER = `0x${'77'.repeat(20)}`;
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TX = `0x${'ab'.repeat(32)}`;
const N1 = `0x${'11'.repeat(32)}`;
const N2 = `0x${'22'.repeat(32)}`;
const RESOURCE = 'https://api.chit402.com/v1/chat/completions';
const pad = (a) => ethers.zeroPadValue(a, 32);
const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const AUTH_USED = ethers.id('AuthorizationUsed(address,bytes32)');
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
    const forks = (ledger.forks || ledger._forks || []).filter?.((f) => f.kind === 'duplicate_payment_ref') || [];
    assert.equal(forks.length, 0);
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
