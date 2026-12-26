/**
 * Live Base reader coverage through a loopback JSON-RPC. Offline mode must
 * not open that socket.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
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
const engine = wrapModule(await import('../dist/buyer-acceptance.js'));
const { withOffline } = await import('../dist/offline.js');

const TX = `0x${'ab'.repeat(32)}`;
const TX_REV = `0x${'cd'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const REV_HASH = `0x${'66'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const buyer = new Wallet(`0x${'77'.repeat(32)}`);

function pad(addr) {
  return `0x${addr.replace(/^0x/, '').padStart(64, '0')}`;
}

function paymentReceipt() {
  return {
    status: '0x1',
    blockHash: BLOCK_HASH,
    blockNumber: '0x64',
    logs: [
      {
        address: USDC,
        topics: ['0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5', pad(buyer.address), AUTH_NONCE],
        data: '0x',
        logIndex: '0x2',
      },
      {
        address: USDC,
        topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad(buyer.address), pad(PAYEE)],
        data: '0x7d0',
        logIndex: '0x3',
      },
    ],
  };
}

function settlementReceipt() {
  return {
    status: '0x1',
    blockHash: REV_HASH,
    blockNumber: '0x6e',
    logs: [
      {
        address: USDC,
        topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad(PAYEE), pad(buyer.address)],
        data: '0x1f4',
        logIndex: '0x1',
      },
    ],
  };
}

function startRpc(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = handler(body.method, body.params);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function liveHandler(overrides = {}) {
  return (method, params) => {
    if (params?.[1] === true) return null;
    if (method === 'eth_getBlockByNumber' && params[0] === 'finalized') {
      if (overrides.nullFinalized) return null;
      if (overrides.finalizedNoTimestamp) return { number: '0x78', hash: FINAL_HASH };
      return { number: overrides.finalizedNumber ?? '0x78', hash: FINAL_HASH, timestamp: '0x6553f0a0' };
    }
    if (method === 'eth_getBlockByNumber' && params[0] === '0x64') {
      if (overrides.nullPaymentBlock) return null;
      if (overrides.paymentNoTimestamp) return { number: '0x64', hash: BLOCK_HASH };
      return { number: '0x64', hash: BLOCK_HASH, timestamp: '0x6553ed00' };
    }
    if (method === 'eth_getBlockByNumber' && params[0] === '0x0') {
      return { number: '0x0', hash: BLOCK_HASH, timestamp: '0x6553ed00' };
    }
    if (method === 'eth_getBlockByNumber' && params[0] === '0x6e') {
      return { number: '0x6e', hash: REV_HASH, timestamp: '0x6553ee00' };
    }
    if (method === 'eth_getTransactionReceipt' && String(params[0]).toLowerCase() === TX) {
      if (overrides.missingPayment) return null;
      if (overrides.receiptNoBlock) return { ...paymentReceipt(), blockNumber: null };
      if (overrides.blockZero) return { ...paymentReceipt(), blockNumber: '0x0' };
      return overrides.paymentReceipt || paymentReceipt();
    }
    if (method === 'eth_getTransactionReceipt' && String(params[0]).toLowerCase() === TX_REV) {
      return overrides.settlementReceipt || settlementReceipt();
    }
    if (method === 'eth_getCode') return overrides.code ?? '0x';
    return null;
  };
}

test('default live reader binds a finalized USDC authorization and a later settlement', async () => {
  const rpc = await startRpc(liveHandler());
  try {
    const payment = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: rpc.url });
    assert.equal(payment.ok, true, JSON.stringify(payment));
    assert.equal(payment.authorizationKey.authorizer, buyer.address.toLowerCase());
    assert.equal(payment.amount, '2000');
    assert.equal(payment.payee, PAYEE);
    assert.equal(payment.payment_block.number, 100);
    assert.equal(payment.finalized_block.number, 120);

    const head = await chain.readFinalizedHead({ rpcUrl: rpc.url });
    assert.equal(head.ok, true);
    assert.equal(head.finalized_block.hash, FINAL_HASH);

    const settled = await chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, { rpcUrl: rpc.url });
    assert.equal(settled.ok, true, JSON.stringify(settled));
    assert.equal(settled.amount, '500');
    assert.equal(settled.transfer.from, PAYEE);
    assert.equal(settled.transfer.to, buyer.address.toLowerCase());
  } finally {
    await rpc.close();
  }
});

test('default live reader fails closed on a missing payment, hash mismatch, and contract authorizer', async () => {
  const missing = await startRpc(liveHandler({ missingPayment: true }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: missing.url });
    assert.equal(got.ok, false);
    assert.equal(got.error, 'payment_not_found');
  } finally {
    await missing.close();
  }

  const mismatch = await startRpc(liveHandler({
    paymentReceipt: { ...paymentReceipt(), blockHash: REV_HASH },
  }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: mismatch.url });
    assert.equal(got.ok, false);
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(got.reason, 'block_hash_mismatch');
  } finally {
    await mismatch.close();
  }

  const contract = await startRpc(liveHandler({ code: '0x60016000' }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: contract.url });
    assert.equal(got.ok, false);
    assert.equal(got.status, 502);
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(got.reason, 'signer_scheme_unsupported');
  } finally {
    await contract.close();
  }
});

test('default live reader covers block zero, missing heads, and a one-unit settlement', async () => {
  const zero = await startRpc(liveHandler({ blockZero: true, finalizedNumber: '0x78' }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: zero.url });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.payment_block.number, 0);
  } finally {
    await zero.close();
  }

  const missingHead = await startRpc(liveHandler({ nullFinalized: true }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: missingHead.url });
    assert.equal(got.ok, false);
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(got.reason, 'rpc_unavailable');
    const head = await chain.readFinalizedHead({ rpcUrl: missingHead.url });
    assert.equal(head.ok, false);
    assert.equal(head.reason, 'rpc_unavailable');
  } finally {
    await missingHead.close();
  }

  const noTs = await startRpc(liveHandler({ finalizedNoTimestamp: true }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: noTs.url });
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(got.reason, 'rpc_unavailable');
  } finally {
    await noTs.close();
  }

  const noBlock = await startRpc(liveHandler({ receiptNoBlock: true }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: noBlock.url });
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(got.reason, 'rpc_unavailable');
  } finally {
    await noBlock.close();
  }

  const noPayBlock = await startRpc(liveHandler({ nullPaymentBlock: true }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: noPayBlock.url });
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(got.reason, 'rpc_unavailable');
  } finally {
    await noPayBlock.close();
  }

  const one = await startRpc(liveHandler({
    settlementReceipt: {
      ...settlementReceipt(),
      logs: [{ ...settlementReceipt().logs[0], data: '0x1' }],
    },
  }));
  try {
    const got = await chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, { rpcUrl: one.url });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.amount, '1');
  } finally {
    await one.close();
  }

  const unread = await chain.readFinalizedHead({
    reader: async () => ({ rpc_error: true }),
  });
  assert.equal(unread.ok, false);
  assert.equal(unread.reason, 'rpc_unavailable');
  const unreadable = await chain.readFinalizedHead({
    reader: async () => ({ finalized: { number: 1 } }),
  });
  assert.equal(unreadable.reason, 'finalized_unreadable');
});

test('default live reader keeps log index zero, env RPC selection, and fail-closed RPC errors', async () => {
  const zeroIndexReceipt = {
    ...paymentReceipt(),
    logs: [
      { ...paymentReceipt().logs[0], logIndex: '0x0' },
      { ...paymentReceipt().logs[1], logIndex: '0x0' },
    ],
  };
  const zeroIndex = await startRpc(liveHandler({ paymentReceipt: zeroIndexReceipt }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 0 }, { rpcUrl: zeroIndex.url });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.payment_ref.log_index, 0);
  } finally {
    await zeroIndex.close();
  }

  const numeric = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => ({
      found: true,
      extracted: {
        authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
        amount: '2000',
        transfer: { token: USDC, from: buyer.address.toLowerCase(), to: PAYEE, amount: '2000', log_index: 3 },
      },
      code: '0x',
      status: 1,
      receipt: { status: 1, blockHash: BLOCK_HASH },
      payment_block: { number: 0, hash: BLOCK_HASH, timestamp: 0 },
      finalized: { number: 0, hash: FINAL_HASH, timestamp: 0 },
    }),
  });
  assert.equal(numeric.ok, true, JSON.stringify(numeric));
  assert.equal(numeric.payment_block.number, 0);
  assert.equal(numeric.finalized_block.timestamp, 0);
  assert.equal(numeric.payee, PAYEE);

  const prevBase = process.env.BASE_RPC_URL;
  const prevSettle = process.env.SETTLEMENT_RPC_URL;
  const rpc = await startRpc(liveHandler());
  const other = await startRpc(() => null);
  try {
    process.env.BASE_RPC_URL = rpc.url;
    process.env.SETTLEMENT_RPC_URL = other.url;
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 });
    assert.equal(got.ok, true, JSON.stringify(got));
    delete process.env.BASE_RPC_URL;
    process.env.SETTLEMENT_RPC_URL = rpc.url;
    const fromSettle = await chain.readFinalizedHead();
    assert.equal(fromSettle.ok, true, JSON.stringify(fromSettle));
  } finally {
    if (prevBase == null) delete process.env.BASE_RPC_URL;
    else process.env.BASE_RPC_URL = prevBase;
    if (prevSettle == null) delete process.env.SETTLEMENT_RPC_URL;
    else process.env.SETTLEMENT_RPC_URL = prevSettle;
    await rpc.close();
    await other.close();
  }

  const throwing = await new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"down"}');
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: throwing.url });
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(got.reason, 'rpc_unavailable');
    const head = await chain.readFinalizedHead({ rpcUrl: throwing.url });
    assert.equal(head.reason, 'rpc_unavailable');
  } finally {
    await throwing.close();
  }

  const badHash = await chain.readFinalizedPayment({ tx_hash: 'nope', log_index: 3 }, {
    reader: async () => ({ rpc_error: true, reason: 'invalid_tx_hash' }),
  });
  assert.equal(badHash.error, 'invalid_payment_ref');

  const payNoTs = await startRpc(liveHandler({ paymentNoTimestamp: true }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: payNoTs.url });
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(got.reason, 'rpc_unavailable');
  } finally {
    await payNoTs.close();
  }

  const wrongAuth = await startRpc(liveHandler({
    paymentReceipt: {
      ...paymentReceipt(),
      logs: [
        { ...paymentReceipt().logs[0], topics: [paymentReceipt().logs[1].topics[0], paymentReceipt().logs[0].topics[1], AUTH_NONCE] },
        paymentReceipt().logs[1],
      ],
    },
  }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: wrongAuth.url });
    assert.equal(got.ok, false);
    assert.equal(got.error, 'authorization_unreadable');
  } finally {
    await wrongAuth.close();
  }

  const codeMissing = await startRpc((method, params) => {
    if (method === 'eth_getCode') return undefined;
    return liveHandler()(method, params);
  });
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: codeMissing.url });
    assert.equal(got.ok, false);
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(got.reason, 'eoa_unreadable');
  } finally {
    await codeMissing.close();
  }

  const codeDown = await new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body.method === 'eth_getCode') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end('{"error":"down"}');
          return;
        }
        const result = liveHandler()(body.method, body.params);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: codeDown.url });
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(got.reason, 'rpc_unavailable');
  } finally {
    await codeDown.close();
  }

  const blockThrow = await new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body.method === 'eth_getBlockByNumber' && body.params?.[0] === '0x64') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end('{"error":"down"}');
          return;
        }
        const result = liveHandler()(body.method, body.params);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: blockThrow.url });
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(got.reason, 'rpc_unavailable');
  } finally {
    await blockThrow.close();
  }

  const shortTopics = await startRpc(liveHandler({
    paymentReceipt: {
      ...paymentReceipt(),
      logs: [
        { ...paymentReceipt().logs[0], topics: [paymentReceipt().logs[0].topics[0], paymentReceipt().logs[0].topics[1]] },
        paymentReceipt().logs[1],
      ],
    },
  }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: shortTopics.url });
    assert.equal(got.error, 'authorization_unreadable');
  } finally {
    await shortTopics.close();
  }

  const zeroSettle = await startRpc(liveHandler({
    settlementReceipt: {
      ...settlementReceipt(),
      logs: [{ ...settlementReceipt().logs[0], data: '0x0' }],
    },
  }));
  try {
    const got = await chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, { rpcUrl: zeroSettle.url });
    assert.equal(got.ok, false);
    assert.equal(got.error, 'authorization_unreadable');
  } finally {
    await zeroSettle.close();
  }

  const settleRpcError = await chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, {
    reader: async () => ({ rpc_error: true }),
  });
  assert.equal(settleRpcError.error, 'COULD_NOT_CHECK');
  assert.equal(settleRpcError.reason, 'rpc_unavailable');

  const extraTopic = await startRpc(liveHandler({
    paymentReceipt: {
      ...paymentReceipt(),
      logs: [
        { ...paymentReceipt().logs[0], topics: [...paymentReceipt().logs[0].topics, AUTH_NONCE] },
        { ...paymentReceipt().logs[1], topics: [...paymentReceipt().logs[1].topics, AUTH_NONCE] },
      ],
    },
  }));
  try {
    const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: extraTopic.url });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.amount, '2000');
  } finally {
    await extraTopic.close();
  }

  const huge = await startRpc((method, params) => {
    if (method === 'eth_getBlockByNumber' && params[0] === 'finalized') {
      return { number: '0x20000000000000', hash: FINAL_HASH, timestamp: '0x1' };
    }
    return liveHandler()(method, params);
  });
  try {
    const got = await chain.readFinalizedHead({ rpcUrl: huge.url });
    assert.equal(got.ok, false);
    assert.equal(got.reason, 'finalized_unreadable');
  } finally {
    await huge.close();
  }
});

test('offline live reader does not call the loopback RPC', async () => {
  let hits = 0;
  const rpc = await startRpc((method, params) => {
    hits += 1;
    return liveHandler()(method, params);
  });
  try {
    const got = await withOffline(true, () => chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: rpc.url }));
    assert.equal(got.ok, false);
    assert.equal(got.error, 'COULD_NOT_CHECK');
    assert.equal(hits, 0);
    const evaluated = await engine.evaluateBuyerAcceptanceOffline({ rows: [], rpcUrl: rpc.url });
    assert.equal(evaluated.exit_code, 0);
    assert.equal(hits, 0);
  } finally {
    await rpc.close();
  }
});
