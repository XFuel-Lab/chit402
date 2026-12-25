/**
 * Solana locator cases that isolate one parser or balance operand.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

await import('./dist-built.mjs');

const {
  locateTransferInstruction,
  paymentRefCluster,
  verifySolanaTransferIxOnline,
} = await import('../dist/solana-transfer-ix.js');

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';

function locator(patch = {}) {
  return { genesis: MAINNET, top: 0, inner: null, mint: MINT, dest: DEST, amount: '2000', ...patch };
}

function encodeBase58(bytes) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  const digits = [0];
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  return `${'1'.repeat(zeros)}${digits.reverse().map((digit) => alphabet[digit]).join('')}`;
}

function rawTx(extra = {}) {
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(2000n);
  return {
    meta: {
      err: null,
      preTokenBalances: extra.pre || [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      ],
      postTokenBalances: extra.post || [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      ],
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: extra.keys || [DEST, SOURCE, PAYER, TOKEN],
        instructions: extra.instructions || [{
          programIdIndex: extra.programIdIndex ?? 3,
          accounts: extra.accounts || [1, 0, 2],
          data: extra.data || encodeBase58(Buffer.concat([Buffer.from([3]), amount])),
        }],
      },
    },
  };
}

test('payment ref and raw locator reject one bad operand', () => {
  assert.equal(paymentRefCluster(` solana:${SIG}`), null);
  assert.equal(paymentRefCluster(`solana:${SIG} `), null);
  assert.equal(paymentRefCluster(`solana: ${SIG}`), null);
  assert.equal(paymentRefCluster(`solana-devnet:${SIG}`).cluster, 'devnet');
  assert.equal(paymentRefCluster('solana:'), null);
  assert.equal(paymentRefCluster('solana-devnet:'), null);

  assert.equal(locateTransferInstruction(rawTx(), locator()).ok, true);
  assert.equal(locateTransferInstruction(rawTx({ programIdIndex: 3.5 }), locator()).ok, false);
  assert.equal(locateTransferInstruction(rawTx({ programIdIndex: -1 }), locator()).ok, false);
  assert.equal(locateTransferInstruction(rawTx({ programIdIndex: 4 }), locator()).reason, 'transfer_ix_instruction_mismatch');
  assert.equal(locateTransferInstruction(rawTx({ accounts: [1, 0, 2] }), locator()).transfer.authority, PAYER);
  assert.equal(locateTransferInstruction(rawTx({ accounts: ['', SOURCE, DEST] }), locator()).ok, false);
  assert.equal(locateTransferInstruction(rawTx({ accounts: [1, '', 2] }), locator()).ok, false);
  assert.equal(locateTransferInstruction(rawTx({ accounts: [1.5, 0, 2] }), locator()).ok, false);
  assert.equal(locateTransferInstruction(rawTx({ accounts: [-1, 0, 2] }), locator()).ok, false);
  assert.equal(locateTransferInstruction(rawTx({ accounts: [9, 0, 2] }), locator()).ok, false);

  const missingDest = locateTransferInstruction(rawTx({
    keys: [SOURCE, PAYER, TOKEN],
    accounts: [0, 1, 1],
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } },
    }],
    pre: [{ accountIndex: 0, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } }],
    post: [{ accountIndex: 0, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } }],
  }), locator());
  assert.equal(missingDest.ok, false);
  assert.equal(missingDest.reason, 'transfer_ix_instruction_mismatch');

  const nullRow = rawTx({
    pre: [
      null,
      { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
    ],
  });
  assert.equal(locateTransferInstruction(nullRow, locator()).ok, true);

  const otherMint = rawTx({
    pre: [
      { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      { accountIndex: 2, mint: DEST, owner: PAYER, uiTokenAmount: { amount: '1' } },
    ],
  });
  assert.equal(locateTransferInstruction(otherMint, locator()).ok, true);

  const wrongMint = rawTx({
    pre: [
      { accountIndex: 0, mint: DEST, owner: OWNER, uiTokenAmount: { amount: '0' } },
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
    ],
    post: [
      { accountIndex: 0, mint: DEST, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
    ],
  });
  assert.equal(locateTransferInstruction(wrongMint, locator()).ok, false);
});

test('parsed transfer amount falls back when tokenAmount is absent', async () => {
  const parsed = rawTx({
    instructions: [{
      programId: TOKEN,
      parsed: {
        type: 'transferChecked',
        info: { source: SOURCE, destination: DEST, mint: MINT, authority: PAYER, tokenAmount: null, amount: '2000' },
      },
    }],
  });
  const located = locateTransferInstruction(parsed, locator());
  assert.equal(located.ok, true, located.reason);
  assert.equal(located.transfer.amount, '2000');
  assert.equal(located.transfer.mint, MINT);

  const objectAmount = rawTx({
    instructions: [{
      programId: TOKEN,
      parsed: {
        type: 'transferChecked',
        info: { source: SOURCE, destination: DEST, mint: MINT, authority: PAYER, tokenAmount: { amount: '2000' } },
      },
    }],
  });
  assert.equal(locateTransferInstruction(objectAmount, locator()).transfer.amount, '2000');

  const noMeta = rawTx();
  noMeta.meta = null;
  const online = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => noMeta,
  });
  assert.equal(online.checked, false);
  assert.equal(online.valid, false);
  assert.equal(online.exit, 2);
  assert.equal(online.reason, 'payer_unchecked');
});
