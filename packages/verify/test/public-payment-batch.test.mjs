/**
 * Online Base payment verification for batched EIP-3009 settlements.
 * Local JSON-RPC only. No production host.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

await import('./dist-built.mjs');
const { verifyPublicBasePayment, EIP3009_AUTHORIZATION_USED_TOPIC } = await import('../dist/public-payment.js');

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const PAYEE = '0x23f713411c30BBd9A989c9cbC22EB0b55F7f7334';
const PAYER = '0x1111111111111111111111111111111111111111';
const PAYER_B = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';
const ROUTER = '0x4444444444444444444444444444444444444444';
const PAY_TX = `0x${'cd'.repeat(32)}`;
const NONCE_A = `0x${'aa'.repeat(32)}`;
const NONCE_B = `0x${'bb'.repeat(32)}`;
const NONCE_C = `0x${'cc'.repeat(32)}`;

const topic = (addr) => `0x${'0'.repeat(24)}${addr.slice(2).toLowerCase()}`;
const amountHex = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;

const transfer = (from, to, amount, over = {}) => ({
  address: USDC,
  topics: [TRANSFER, topic(from), topic(to)],
  data: amountHex(amount),
  ...over,
});
const authUsed = (authorizer, nonce, over = {}) => ({
  address: USDC,
  topics: [EIP3009_AUTHORIZATION_USED_TOPIC, topic(authorizer), nonce],
  data: '0x',
  ...over,
});
const nonAssetLog = {
  address: ROUTER,
  topics: [TRANSFER, topic(PAYER), topic(PAYEE)],
  data: amountHex(1),
};
const approval = (owner, spender, amount) => ({
  address: USDC,
  topics: [APPROVAL, topic(owner), topic(spender)],
  data: amountHex(amount),
});

const world = {
  payReceipt: null,
  chainId: '0x2105',
  tip: '0x80',
};

function resetWorld(logs) {
  world.payReceipt = {
    transactionHash: PAY_TX,
    status: '0x1',
    blockNumber: '0x64',
    logs,
  };
  world.chainId = '0x2105';
  world.tip = '0x80';
}

let server;
let rpcUrl;
before(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      let result = null;
      if (msg.method === 'eth_chainId') result = world.chainId;
      else if (msg.method === 'eth_blockNumber') result = world.tip;
      else if (msg.method === 'eth_getTransactionReceipt') result = world.payReceipt;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  rpcUrl = `http://127.0.0.1:${server.address().port}/rpc`;
});
after(() => server?.close());

function payment(over = {}) {
  return {
    ref: `base:${PAY_TX}`,
    asset: USDC,
    payee: PAYEE,
    settledAmount: '2000',
    rpcUrl,
    ...over,
  };
}

const fail = { state: 'fail', reason: 'transfer_mismatch', from: null };
const unchecked = { state: 'could_not_check', reason: 'payer_unchecked', from: null };

test('AuthorizationUsed topic is the EIP-3009 keccak', () => {
  assert.equal(
    EIP3009_AUTHORIZATION_USED_TOPIC,
    '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5',
  );
});

test('single transfer without authNonce still passes', async () => {
  resetWorld([transfer(PAYER, PAYEE, 2000)]);
  assert.deepEqual(await verifyPublicBasePayment(payment()), {
    state: 'pass', reason: null, from: PAYER.toLowerCase(),
  });
});

test('batched tx without authNonce still fails the single-transfer check', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A), transfer(PAYER, PAYEE, 2000),
    authUsed(PAYER_B, NONCE_B), transfer(PAYER_B, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment()), fail);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: null })), fail);
});

test('batched tx with authNonce across multiple payers passes for that nonce', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A), transfer(PAYER, PAYEE, 2000),
    authUsed(PAYER_B, NONCE_B), transfer(PAYER_B, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), {
    state: 'pass', reason: null, from: PAYER.toLowerCase(),
  });
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_B })), {
    state: 'pass', reason: null, from: PAYER_B.toLowerCase(),
  });
});

test('same payer, same amount, two nonces: each receipt matches its own window', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A), transfer(PAYER, PAYEE, 2000),
    authUsed(PAYER, NONCE_B), transfer(PAYER, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), {
    state: 'pass', reason: null, from: PAYER.toLowerCase(),
  });
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_B })), {
    state: 'pass', reason: null, from: PAYER.toLowerCase(),
  });
});

test('single-transfer tx with authNonce passes', async () => {
  resetWorld([authUsed(PAYER, NONCE_A), transfer(PAYER, PAYEE, 2000)]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), {
    state: 'pass', reason: null, from: PAYER.toLowerCase(),
  });
});

test('wrong or missing AuthorizationUsed nonce fails', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A), transfer(PAYER, PAYEE, 2000),
    authUsed(PAYER_B, NONCE_B), transfer(PAYER_B, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_C })), fail);
  resetWorld([transfer(PAYER, PAYEE, 2000)]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);
});

test('wrong amount, wrong payee, or wrong asset fails under authNonce', async () => {
  resetWorld([authUsed(PAYER, NONCE_A), transfer(PAYER, PAYEE, 1999)]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);

  resetWorld([authUsed(PAYER, NONCE_A), transfer(PAYER, OTHER, 2000)]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);

  resetWorld([
    authUsed(PAYER, NONCE_A, { address: OTHER }),
    transfer(PAYER, PAYEE, 2000, { address: OTHER }),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);
});

test('duplicate AuthorizationUsed for the same nonce fails', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A), transfer(PAYER, PAYEE, 2000),
    authUsed(PAYER, NONCE_A), transfer(PAYER, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);
});

test('removed log in a batched tx is could_not_check', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A), transfer(PAYER, PAYEE, 2000),
    authUsed(PAYER_B, NONCE_B, { removed: true }), transfer(PAYER_B, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), unchecked);
});

test('malformed authNonce fails transfer_mismatch', async () => {
  resetWorld([authUsed(PAYER, NONCE_A), transfer(PAYER, PAYEE, 2000)]);
  for (const authNonce of [
    '',
    'aa'.repeat(32),
    `0x${'AA'.repeat(32)}`,
    `0x${'aa'.repeat(31)}`,
    `0x${'aa'.repeat(32)}00`,
    '0x1234',
  ]) {
    assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce })), fail, authNonce);
  }
});

test('a fee-split Transfer in the authorization window is ignored', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A),
    transfer(PAYER, PAYEE, 2000),
    transfer(PAYER, OTHER, 10),
    authUsed(PAYER_B, NONCE_B),
    transfer(PAYER_B, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), {
    state: 'pass', reason: null, from: PAYER.toLowerCase(),
  });
});

test('MF-1 an intervening asset Transfer is not skipped for a later payee Transfer', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A),
    transfer(PAYER, OTHER, 1),
    transfer(PAYER, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);
});

test('MF-1 a non-asset router log may sit between AuthorizationUsed and the paired Transfer', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A),
    nonAssetLog,
    transfer(PAYER, PAYEE, 2000),
    transfer(PAYER, OTHER, 10),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), {
    state: 'pass', reason: null, from: PAYER.toLowerCase(),
  });
});

test('cluster 1 Transfer from a different sender or a two-hop router fails', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A),
    transfer(OTHER, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);

  resetWorld([
    authUsed(PAYER, NONCE_A),
    transfer(ROUTER, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);
});

test('cluster 2 a non-Transfer asset event immediately after AuthorizationUsed fails', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A),
    approval(PAYER, PAYEE, 2000),
    transfer(PAYER, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);
});

test('cluster 3 foreign AuthorizationUsed is ignored and a foreign Transfer does not settle', async () => {
  resetWorld([
    authUsed(PAYER, NONCE_A, { address: OTHER }),
    transfer(PAYER, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);

  resetWorld([
    authUsed(PAYER, NONCE_A, { address: OTHER }),
    authUsed(PAYER, NONCE_A),
    transfer(PAYER, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), {
    state: 'pass', reason: null, from: PAYER.toLowerCase(),
  });

  resetWorld([
    authUsed(PAYER, NONCE_A),
    transfer(PAYER, PAYEE, 2000, { address: OTHER }),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);
});

test('cluster 4 AuthorizationUsed at an odd receipt index still pairs with the next asset Transfer', async () => {
  resetWorld([
    nonAssetLog,
    authUsed(PAYER, NONCE_A),
    transfer(PAYER, PAYEE, 2000),
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), {
    state: 'pass', reason: null, from: PAYER.toLowerCase(),
  });
});

test('cluster 5 uppercase RPC topics match a canonical lowercase authNonce', async () => {
  resetWorld([
    {
      address: USDC,
      topics: [
        EIP3009_AUTHORIZATION_USED_TOPIC.toUpperCase().replace('0X', '0x'),
        topic(PAYER).toUpperCase().replace('0X', '0x'),
        NONCE_A.toUpperCase().replace('0X', '0x'),
      ],
      data: '0x',
    },
    {
      address: USDC,
      topics: [
        TRANSFER.toUpperCase().replace('0X', '0x'),
        topic(PAYER).toUpperCase().replace('0X', '0x'),
        topic(PAYEE).toUpperCase().replace('0X', '0x'),
      ],
      data: amountHex(2000),
    },
  ]);
  assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), {
    state: 'pass', reason: null, from: PAYER.toLowerCase(),
  });
});

test('cluster 6 malformed log shapes fail without throwing', async () => {
  const cases = [
    [{ topics: [EIP3009_AUTHORIZATION_USED_TOPIC, topic(PAYER), NONCE_A], data: '0x' }, transfer(PAYER, PAYEE, 2000)],
    [{ address: USDC, data: '0x' }, transfer(PAYER, PAYEE, 2000)],
    [authUsed(PAYER, NONCE_A), { address: USDC, data: amountHex(2000) }],
    [{ address: USDC, topics: [EIP3009_AUTHORIZATION_USED_TOPIC, topic(PAYER), NONCE_A, '0x00'], data: '0x' }, transfer(PAYER, PAYEE, 2000)],
    [authUsed(PAYER, NONCE_A), { address: USDC, topics: [TRANSFER, topic(PAYER), topic(PAYEE), '0x00'], data: amountHex(2000) }],
    [{ address: USDC, topics: [EIP3009_AUTHORIZATION_USED_TOPIC, '0x1234', NONCE_A], data: '0x' }, transfer(PAYER, PAYEE, 2000)],
    [authUsed(PAYER, NONCE_A), { address: USDC, topics: [TRANSFER, '0x1234', topic(PAYEE)], data: amountHex(2000) }],
    [authUsed(PAYER, NONCE_A), { address: USDC, topics: [TRANSFER, topic(PAYER), topic(PAYEE)], data: '0x' }],
  ];
  for (const logs of cases) {
    resetWorld(logs);
    await assert.doesNotReject(() => verifyPublicBasePayment(payment({ authNonce: NONCE_A })));
    assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce: NONCE_A })), fail);
  }
});

test('cluster 7 malformed authNonce fails even when AuthorizationUsed topics[2] repeats it', async () => {
  for (const authNonce of [
    '',
    'aa'.repeat(32),
    `0x${'AA'.repeat(32)}`,
    `0x${'aa'.repeat(31)}`,
    `0x${'aa'.repeat(32)}00`,
    '0x1234',
  ]) {
    resetWorld([authUsed(PAYER, authNonce), transfer(PAYER, PAYEE, 2000)]);
    assert.deepEqual(await verifyPublicBasePayment(payment({ authNonce })), fail, authNonce);
  }
});
