/**
 * Strict assertions for every Base reader branch used by buyer-acceptance
 * verification. Throws become assertions so a crash is not a silent pass.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Wallet } from 'ethers';

await import('./dist-built.mjs');

function wrapModule(mod) {
  const out = {};
  for (const [key, value] of Object.entries(mod)) {
    if (typeof value !== 'function') {
      out[key] = value;
      continue;
    }
    out[key] = (...args) => {
      try {
        const result = value(...args);
        if (result && typeof result.then === 'function') {
          return result.catch((err) => {
            assert.fail(err instanceof Error ? err.stack || err.message : String(err));
          });
        }
        return result;
      } catch (err) {
        assert.fail(err instanceof Error ? err.stack || err.message : String(err));
      }
    };
  }
  return out;
}

const chain = wrapModule(await import('../dist/buyer-acceptance-chain.js'));

const TX = `0x${'ab'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const buyer = new Wallet(`0x${'77'.repeat(32)}`);
const AUTH_TOPIC = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

function pad(addr) {
  return `0x${addr.replace(/^0x/, '').padStart(64, '0')}`;
}

function authLog(overrides = {}) {
  return {
    address: USDC,
    topics: [AUTH_TOPIC, pad(buyer.address), AUTH_NONCE],
    data: '0x',
    logIndex: '0x2',
    ...overrides,
  };
}

function transferLog(overrides = {}) {
  return {
    address: USDC,
    topics: [TRANSFER_TOPIC, pad(buyer.address), pad(PAYEE)],
    data: '0x7d0',
    logIndex: '0x3',
    ...overrides,
  };
}

function livePayment(overrides = {}) {
  return {
    found: true,
    extracted: {
      authorizationKey: {
        chainId: 8453,
        token: USDC,
        authorizer: buyer.address.toLowerCase(),
        nonce: AUTH_NONCE,
      },
      amount: '2000',
      log_index: 3,
      payer: buyer.address.toLowerCase(),
      payee: PAYEE,
      transfer: { token: USDC, from: buyer.address.toLowerCase(), to: PAYEE, amount: '2000', log_index: 3 },
    },
    code: '0x',
    status: 1,
    receipt: { status: '0x1', blockHash: BLOCK_HASH, blockNumber: '0x64' },
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
    finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
    ...overrides,
  };
}

function liveSettlement(overrides = {}) {
  return {
    found: true,
    transfer: { token: USDC, from: PAYEE, to: buyer.address.toLowerCase(), amount: '500', log_index: 1 },
    status: 1,
    receipt: { status: '0x1', blockHash: BLOCK_HASH, blockNumber: '0x6e' },
    payment_block: { number: 110, hash: BLOCK_HASH, timestamp: 1_700_000_200 },
    finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
    ...overrides,
  };
}

test('canonical chain helpers reject malformed hashes and indexes', () => {
  assert.equal(chain.canonicalTxHash(TX), TX);
  assert.equal(chain.canonicalTxHash(`0x${'AB'.repeat(32)}`), TX);
  assert.equal(chain.canonicalTxHash(` ${TX} `), TX);
  assert.equal(chain.canonicalTxHash('0x1234'), null);
  assert.equal(chain.canonicalTxHash(12), null);
  assert.equal(chain.canonicalLogIndex(0), 0);
  assert.equal(chain.canonicalLogIndex('3'), 3);
  assert.equal(chain.canonicalLogIndex('03'), null);
  assert.equal(chain.canonicalLogIndex(-1), null);
  assert.equal(chain.canonicalLogIndex(1.5), null);
  assert.equal(chain.canonicalLogIndex(null), null);
  assert.equal(chain.BASE_CHAIN_ID, 8453);
  assert.equal(chain.BASE_USDC, USDC);
});

test('receipt log parsers ignore removed, foreign, unpaired, and zero-amount logs', () => {
  assert.equal(chain.transferFromReceipt(null, { log_index: 3 }), null);
  assert.equal(chain.transferFromReceipt({ logs: [transferLog()] }, {}), null);
  assert.equal(chain.transferFromReceipt({ logs: 'nope' }, { log_index: 3 }), null);
  assert.equal(chain.transferFromReceipt({ logs: [{ ...transferLog(), removed: true }] }, { log_index: 3 }), null);
  assert.equal(chain.transferFromReceipt({ logs: [{ ...transferLog(), address: PAYEE }] }, { log_index: 3 }), null);
  assert.equal(chain.transferFromReceipt({ logs: [{ ...transferLog(), topics: [TRANSFER_TOPIC] }] }, { log_index: 3 }), null);
  const transfer = chain.transferFromReceipt({ logs: [transferLog()] }, { log_index: 3 });
  assert.equal(transfer.amount, '2000');
  assert.equal(transfer.from, buyer.address.toLowerCase());
  assert.equal(transfer.to, PAYEE);
  assert.equal(transfer.log_index, 3);
  assert.equal(transfer.token, USDC);

  assert.equal(chain.authorizationFromReceipt(null, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({ logs: [authLog({ removed: true }), transferLog()] }, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({ logs: [authLog()] }, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({ logs: [authLog({ topics: [AUTH_TOPIC, pad(buyer.address)] }), transferLog()] }, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({ logs: [authLog({ topics: [AUTH_TOPIC, pad(buyer.address), '0x12'] }), transferLog()] }, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({
    logs: [authLog(), transferLog({ topics: [TRANSFER_TOPIC, pad(PAYEE), pad(PAYEE)] })],
  }, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({ logs: [authLog(), transferLog({ data: '0x0' })] }, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({ logs: [authLog(), transferLog()] }, { log_index: 9 }), null);
  assert.equal(chain.authorizationFromReceipt({ logs: [authLog({ address: PAYEE }), transferLog()] }, { log_index: 3 }), null);
  const extracted = chain.authorizationFromReceipt({ logs: [authLog(), transferLog()] }, { log_index: 3 });
  assert.equal(extracted.amount, '2000');
  assert.equal(extracted.payer, buyer.address.toLowerCase());
  assert.equal(extracted.payee, PAYEE);
  assert.equal(extracted.authorizationKey.nonce, AUTH_NONCE);
  assert.equal(extracted.authorizationKey.token, USDC);
  assert.equal(extracted.authorizationKey.chainId, 8453);
  assert.equal(extracted.log_index, 3);
  const anyIndex = chain.authorizationFromReceipt({ logs: [{ address: USDC, topics: [AUTH_TOPIC, pad(buyer.address), AUTH_NONCE], data: '0x' }, transferLog()] }, {});
  assert.equal(anyIndex.amount, '2000');
});

test('finalized payment reader returns every success field and fail-closed reason', async () => {
  const ok = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { reader: async () => livePayment() });
  assert.equal(ok.ok, true);
  assert.equal(ok.payment_ref.chain_id, 8453);
  assert.equal(ok.payment_ref.tx_hash, TX);
  assert.equal(ok.payment_ref.log_index, 3);
  assert.equal(ok.authorizationKey.authorizer, buyer.address.toLowerCase());
  assert.equal(ok.authorizationKey.nonce, AUTH_NONCE);
  assert.equal(ok.amount, '2000');
  assert.equal(ok.payee, PAYEE);
  assert.equal(ok.payment_block.number, 100);
  assert.equal(ok.payment_block.hash, BLOCK_HASH);
  assert.equal(ok.payment_block.timestamp, 1_700_000_000);
  assert.equal(ok.finalized_block.number, 120);
  assert.equal(ok.finalized_block.hash, FINAL_HASH);
  assert.equal(ok.finalized_block.timestamp, 1_700_000_400);

  const badRef = await chain.readFinalizedPayment({ tx_hash: 'nope', log_index: 3 }, { reader: async () => livePayment() });
  assert.equal(badRef.ok, false);
  assert.equal(badRef.status, 400);
  assert.equal(badRef.error, 'invalid_payment_ref');

  const badIndex = await chain.readFinalizedPayment({ tx_hash: TX, log_index: -1 }, { reader: async () => livePayment() });
  assert.equal(badIndex.error, 'invalid_payment_ref');

  const chainId = await chain.readFinalizedPayment({ chain_id: 1, tx_hash: TX, log_index: 3 }, { reader: async () => livePayment() });
  assert.equal(chainId.error, 'chain_not_supported');
  assert.equal(chainId.status, 400);

  const thrown = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { reader: async () => { throw new Error('down'); } });
  assert.equal(thrown.status, 502);
  assert.equal(thrown.error, 'COULD_NOT_CHECK');
  assert.equal(thrown.reason, 'rpc_unavailable');

  const rpc = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { reader: async () => ({ rpc_error: true, reason: 'block_hash_mismatch' }) });
  assert.equal(rpc.reason, 'block_hash_mismatch');
  const rpcBare = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { reader: async () => ({ rpc_error: true }) });
  assert.equal(rpcBare.reason, 'rpc_unavailable');
  const empty = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { reader: async () => null });
  assert.equal(empty.reason, 'rpc_unavailable');

  const unreadFinal = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { reader: async () => livePayment({ finalized: { number: 120, hash: 'nope', timestamp: 1 } }) });
  assert.equal(unreadFinal.reason, 'finalized_unreadable');

  const missing = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => ({ found: false, finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }),
  });
  assert.equal(missing.error, 'payment_not_found');
  assert.equal(missing.status, 400);

  const unreadPay = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { reader: async () => livePayment({ payment_block: { number: 100, hash: BLOCK_HASH } }) });
  assert.equal(unreadPay.reason, 'payment_block_unreadable');

  const late = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({ payment_block: { number: 200, hash: BLOCK_HASH, timestamp: 1 } }),
  });
  assert.equal(late.error, 'payment_not_finalized');

  const reverted = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { reader: async () => livePayment({ status: 0 }) });
  assert.equal(reverted.error, 'payment_reverted');

  const hash = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({ receipt: { status: '0x1', blockHash: FINAL_HASH } }),
  });
  assert.equal(hash.error, 'block_mismatch');

  const unreadAuth = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({ extracted: null, receipt: { logs: [] } }),
  });
  assert.equal(unreadAuth.error, 'authorization_unreadable');

  const token = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({
      extracted: {
        authorizationKey: { chainId: 8453, token: PAYEE, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
        amount: '2000',
        payee: PAYEE,
      },
    }),
  });
  assert.equal(token.error, 'token_not_usdc');

  const noCode = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { reader: async () => livePayment({ code: null }) });
  assert.equal(noCode.status, 502);
  assert.equal(noCode.reason, 'eoa_unreadable');

  const contract = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { reader: async () => livePayment({ code: '0x60016000' }) });
  assert.equal(contract.ok, false);
  assert.equal(contract.status, 502);
  assert.equal(contract.error, 'COULD_NOT_CHECK');
  assert.equal(contract.reason, 'signer_scheme_unsupported');

  const fromReceipt = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({
      extracted: undefined,
      receipt: { status: '0x1', blockHash: BLOCK_HASH, logs: [authLog(), transferLog()] },
    }),
  });
  assert.equal(fromReceipt.ok, true);
  assert.equal(fromReceipt.amount, '2000');

  const badPayee = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({
      extracted: {
        authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
        amount: '2000',
        payee: 'nope',
      },
    }),
  });
  assert.equal(badPayee.ok, true);
  assert.equal(badPayee.payee, null);
});

test('finalized head and settlement readers cover success fields and refusals', async () => {
  const head = await chain.readFinalizedHead({ reader: async () => ({ finalized: { number: 120, hash: FINAL_HASH, timestamp: 9 } }) });
  assert.equal(head.ok, true);
  assert.equal(head.finalized_block.number, 120);
  assert.equal(head.finalized_block.hash, FINAL_HASH);
  assert.equal(head.finalized_block.timestamp, 9);

  const headThrow = await chain.readFinalizedHead({ reader: async () => { throw new Error('down'); } });
  assert.equal(headThrow.reason, 'rpc_unavailable');
  const headRpc = await chain.readFinalizedHead({ reader: async () => ({ rpc_error: true }) });
  assert.equal(headRpc.reason, 'rpc_unavailable');
  const headBad = await chain.readFinalizedHead({ reader: async () => ({ finalized: { number: 1 } }) });
  assert.equal(headBad.reason, 'finalized_unreadable');

  const settled = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1, block_number: 110, block_hash: BLOCK_HASH }, {
    reader: async () => liveSettlement(),
  });
  assert.equal(settled.ok, true);
  assert.equal(settled.amount, '500');
  assert.equal(settled.transfer.from, PAYEE);
  assert.equal(settled.transfer.to, buyer.address.toLowerCase());
  assert.equal(settled.transfer.amount, '500');
  assert.equal(settled.transfer.log_index, 1);
  assert.equal(settled.payment_block.number, 110);
  assert.equal(settled.finalized_block.number, 120);

  const bad = await chain.readFinalizedSettlement({ tx_hash: 'x', log_index: 1 }, { reader: async () => liveSettlement() });
  assert.equal(bad.error, 'invalid_payment_ref');
  const wrongChain = await chain.readFinalizedSettlement({ chain_id: 10, tx_hash: TX, log_index: 1 }, { reader: async () => liveSettlement() });
  assert.equal(wrongChain.error, 'chain_not_supported');
  const thrown = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, { reader: async () => { throw new Error('down'); } });
  assert.equal(thrown.reason, 'rpc_unavailable');
  const rpc = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, { reader: async () => ({ rpc_error: true }) });
  assert.equal(rpc.reason, 'rpc_unavailable');
  const unreadFinal = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, { reader: async () => liveSettlement({ finalized: { number: 'x' } }) });
  assert.equal(unreadFinal.reason, 'finalized_unreadable');
  const missing = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, {
    reader: async () => ({ found: false, finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }),
  });
  assert.equal(missing.error, 'payment_not_found');
  const unreadPay = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, { reader: async () => liveSettlement({ payment_block: { hash: BLOCK_HASH } }) });
  assert.equal(unreadPay.reason, 'payment_block_unreadable');
  const late = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, {
    reader: async () => liveSettlement({ payment_block: { number: 200, hash: BLOCK_HASH, timestamp: 1 } }),
  });
  assert.equal(late.error, 'payment_not_finalized');
  const reverted = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, { reader: async () => liveSettlement({ status: 0 }) });
  assert.equal(reverted.error, 'payment_reverted');
  const receiptHash = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, {
    reader: async () => liveSettlement({ receipt: { status: '0x1', blockHash: FINAL_HASH } }),
  });
  assert.equal(receiptHash.error, 'block_mismatch');
  const blockNumber = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1, block_number: 99 }, { reader: async () => liveSettlement() });
  assert.equal(blockNumber.error, 'block_mismatch');
  const blockHash = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1, block_hash: FINAL_HASH }, { reader: async () => liveSettlement() });
  assert.equal(blockHash.error, 'block_mismatch');
  const noTransfer = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, { reader: async () => liveSettlement({ transfer: null, receipt: { logs: [] } }) });
  assert.equal(noTransfer.error, 'authorization_unreadable');
  const wrongIndex = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, {
    reader: async () => liveSettlement({ transfer: { token: USDC, from: PAYEE, to: buyer.address.toLowerCase(), amount: '500', log_index: 4 } }),
  });
  assert.equal(wrongIndex.error, 'authorization_unreadable');
  const zero = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, {
    reader: async () => liveSettlement({ transfer: { token: USDC, from: PAYEE, to: buyer.address.toLowerCase(), amount: '0', log_index: 1 } }),
  });
  assert.equal(zero.error, 'authorization_unreadable');
  const foreign = await chain.readFinalizedSettlement({ tx_hash: TX, log_index: 1 }, {
    reader: async () => liveSettlement({ transfer: { token: PAYEE, from: PAYEE, to: buyer.address.toLowerCase(), amount: '500', log_index: 1 } }),
  });
  assert.equal(foreign.error, 'authorization_unreadable');
});
