/**
 * Isolated operands for remaining delta mutants.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

await import('./dist-built.mjs');

const {
  locateTransferInstruction,
  parseTransferIx,
  paymentRefCluster,
  verifySolanaTransferIxOnline,
} = await import('../dist/solana-transfer-ix.js');
const {
  evaluateVoucherEvidence,
  evaluateVoucherEvidenceOffline,
  normalizeVoucherClaim,
  parseVoucherEvidenceText,
} = await import('../dist/voucher-evidence.js');

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_SETTLEMENT = '0x1111111111111111111111111111111111111111';
const CHANNELS = 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX';
const RECIPIENT_TOKEN = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
const SVM_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

function locator(patch = {}) {
  return { genesis: MAINNET, top: 0, inner: null, mint: MINT, dest: DEST, amount: '2000', ...patch };
}

function claim(patch = {}) {
  return {
    kind: 'voucher_claim',
    network: 'eip155:8453',
    channel_id: EVM_CHANNEL,
    signed_max_claimable: '5000',
    payer: EVM_PAYER,
    recipient: EVM_RECIPIENT,
    asset: EVM_ASSET,
    ...patch,
  };
}

function decodeBase58(value) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let zeros = 0;
  while (zeros < value.length && value[zeros] === '1') zeros += 1;
  const digits = [0];
  for (let i = zeros; i < value.length; i += 1) {
    let carry = alphabet.indexOf(value[i]);
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] * 58;
      digits[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      digits.push(carry & 0xff);
      carry >>= 8;
    }
  }
  return Buffer.concat([Buffer.alloc(zeros), Buffer.from(digits.reverse())]);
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

function rawTransferTx(extra = {}) {
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(2000n);
  return {
    meta: {
      err: null,
      preTokenBalances: extra.pre || [
        { accountIndex: 0, mint: MINT, owner: extra.destOwner || OWNER, uiTokenAmount: { amount: '0' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      ],
      postTokenBalances: extra.post || [
        { accountIndex: 0, mint: MINT, owner: extra.destOwner || OWNER, uiTokenAmount: { amount: '2000' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      ],
      innerInstructions: extra.inner,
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

test('isolated voucher operands reject one missing field at a time', () => {
  assert.equal(normalizeVoucherClaim(claim({ payer: undefined })).ok, true);
  const missingPayer = evaluateVoucherEvidenceOffline({ schema: 'chit402.voucher_evidence.v1', rows: [claim({ payer: undefined })] });
  assert.equal(missingPayer.reason, 'voucher_party_invalid');
  const missingRecipient = evaluateVoucherEvidenceOffline({ schema: 'chit402.voucher_evidence.v1', rows: [claim({ recipient: undefined })] });
  assert.equal(missingRecipient.reason, 'voucher_party_invalid');
  const missingAsset = evaluateVoucherEvidenceOffline({ schema: 'chit402.voucher_evidence.v1', rows: [claim({ asset: undefined })] });
  assert.equal(missingAsset.reason, 'voucher_party_invalid');

  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', channel_id: EVM_CHANNEL }).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', signed_max_claimable: '1' }).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim(claim({ network: 'eip155:8453' })).ok, true);
  assert.equal(normalizeVoucherClaim(claim({ network: '' })).reason, 'voucher_network_invalid');
  assert.equal(normalizeVoucherClaim(claim({ channel_id: '' })).ok, false);

  const onlyDelta = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim(), { kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL, settled_delta: '1', claimed_watermark_before: '0' }],
  });
  assert.equal(onlyDelta.reason, 'voucher_sweep_malformed');
  const onlyBefore = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim(), { kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL, settled_delta: '1', claimed_watermark_after: '1' }],
  });
  assert.equal(onlyBefore.reason, 'voucher_sweep_malformed');
  const noNetwork = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim(), { kind: 'channel_sweep', channel_id: EVM_CHANNEL, settled_delta: '1', claimed_watermark_before: '0', claimed_watermark_after: '1' }],
  });
  assert.equal(noNetwork.reason, 'voucher_sweep_malformed');
  const noChannel = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim(), { kind: 'channel_sweep', network: 'eip155:8453', settled_delta: '1', claimed_watermark_before: '0', claimed_watermark_after: '1' }],
  });
  assert.equal(noChannel.reason, 'voucher_sweep_malformed');

  const sweepParty = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim(), {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '1', claimed_watermark_before: '0', claimed_watermark_after: '1', payer: 'nope',
    }],
  });
  assert.equal(sweepParty.reason, 'voucher_party_invalid');

  assert.equal(parseVoucherEvidenceText('{"schema":"chit402.voucher_evidence.v1","schema":"chit402.voucher_evidence.v1","rows":[]}').reason, 'voucher_unreadable');
  assert.equal(normalizeVoucherClaim(claim({ reference: { type: 'voucher_commitment', value: 'nocolon' } })).reason, 'voucher_commitment_malformed');
  assert.equal(normalizeVoucherClaim(claim({ transaction: '' })).ok, true);
  assert.equal(normalizeVoucherClaim(claim({ transaction: 'x' })).reason, 'voucher_transaction_forbidden');
});

test('isolated solana operands keep parser and locator failures distinct', async () => {
  assert.equal(paymentRefCluster(12), null);
  assert.equal(paymentRefCluster(''), null);
  assert.equal(paymentRefCluster(`solana:${SIG}`).signature, SIG);
  assert.equal(parseTransferIx(locator({ top: 0, inner: 0 })).ok, true);
  const shortKeys = locator();
  delete shortKeys.dest;
  assert.equal(parseTransferIx(shortKeys).ok, false);
  assert.equal(parseTransferIx({ ...locator(), dest: DEST, extra: true }).ok, false);

  assert.equal(locateTransferInstruction(rawTransferTx(), locator()).ok, true);
  assert.equal(locateTransferInstruction(rawTransferTx({ programIdIndex: 4 }), locator()).ok, false);
  assert.equal(locateTransferInstruction(rawTransferTx({ programIdIndex: 3 }), locator()).transfer.dest, DEST);
  assert.equal(locateTransferInstruction(rawTransferTx({ accounts: [1, 0] }), locator()).ok, true);
  assert.equal(locateTransferInstruction(rawTransferTx({ accounts: [1] }), locator()).ok, false);
  assert.equal(locateTransferInstruction(rawTransferTx({
    pre: [
      { accountIndex: 0, mint: MINT, owner: '', uiTokenAmount: { amount: '0' } },
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
    ],
  }), locator()).ok, true);

  const innerMiss = locateTransferInstruction(rawTransferTx({ inner: [{ index: 1, instructions: [rawTransferTx().transaction.message.instructions[0]] }] }), locator({ inner: 0 }));
  assert.equal(innerMiss.ok, false);
  assert.equal(innerMiss.reason, 'transfer_ix_instruction_mismatch');

  const payeeByDest = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ dest: OWNER }),
    settledAmount: '2000',
    payee: OWNER,
    fetchTransaction: async () => rawTransferTx({
      pre: [{ accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } }],
      post: [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      ],
    }),
  });
  assert.equal(payeeByDest.exit, 0, payeeByDest.reason);

  const sourceOnlyAuth = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => rawTransferTx({
      instructions: [
        rawTransferTx().transaction.message.instructions[0],
        { programId: TOKEN, parsed: { type: 'setAuthority', info: { source: DEST } } },
      ],
    }),
  });
  assert.equal(sourceOnlyAuth.reason, 'transfer_ix_owner_changed');
  assert.equal(sourceOnlyAuth.valid, false);

  const accountOnlyAuth = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => rawTransferTx({
      instructions: [
        rawTransferTx().transaction.message.instructions[0],
        { programId: TOKEN, parsed: { type: 'setAuthority', info: { account: SOURCE } } },
      ],
    }),
  });
  assert.equal(accountOnlyAuth.reason, 'transfer_ix_owner_changed');
});

test('online voucher sweeps reject one bad operand', async () => {
  const doc = {
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      claim({ signed_max_claimable: '2000' }),
      {
        kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
        payout_tx: `0x${'22'.repeat(32)}`, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
      },
    ],
  };
  const receipt = {
    status: '0x1', blockNumber: '0x10', transactionIndex: '0x1',
    logs: [{
      address: EVM_ASSET,
      topics: [
        '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
        `0x${'0'.repeat(24)}${EVM_SETTLEMENT.slice(2)}`,
        `0x${'0'.repeat(24)}${EVM_RECIPIENT.slice(2)}`,
      ],
      data: `0x${(2000).toString(16).padStart(64, '0')}`,
    }],
  };
  const tx = {
    to: EVM_SETTLEMENT,
    input: `0x9db32a8f${EVM_RECIPIENT.slice(2).padStart(64, '0')}${EVM_ASSET.slice(2).padStart(64, '0')}`,
  };
  const claimLog = {
    address: EVM_SETTLEMENT,
    topics: ['0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd', EVM_CHANNEL, `0x${'0'.repeat(24)}${'11'.repeat(20)}`],
    data: `0x${(2000).toString(16).padStart(64, '0')}${(2000).toString(16).padStart(64, '0')}`,
    blockNumber: '0xf',
    transactionIndex: '0x0',
  };
  const base = {
    document: doc,
    offline: false,
    fetchEvmReceipt: async () => receipt,
    fetchEvmTransaction: async () => tx,
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [claimLog],
  };
  assert.equal((await evaluateVoucherEvidence(base)).exit_code, 0);

  const noReceipt = await evaluateVoucherEvidence({ ...base, fetchEvmReceipt: async () => null });
  assert.equal(noReceipt.exit_code, 2);
  assert.equal(noReceipt.reason, 'voucher_sweep_not_finalized');
  const noTx = await evaluateVoucherEvidence({ ...base, fetchEvmTransaction: async () => null });
  assert.equal(noTx.exit_code, 2);
  const badFinal = await evaluateVoucherEvidence({ ...base, fetchFinalizedBlock: async () => ({ number: 'nope' }) });
  assert.equal(badFinal.exit_code, 2);
  const badBlock = await evaluateVoucherEvidence({ ...base, fetchEvmReceipt: async () => ({ ...receipt, blockNumber: 'nope' }) });
  assert.equal(badBlock.exit_code, 2);

  const noRecipient = await evaluateVoucherEvidence({
    document: {
      schema: 'chit402.voucher_evidence.v1',
      rows: [claim({ signed_max_claimable: '2000' }), { ...doc.rows[1], recipient: undefined }],
    },
    offline: false,
    fetchEvmReceipt: async () => receipt,
    fetchEvmTransaction: async () => tx,
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [claimLog],
  });
  assert.equal(noRecipient.exit_code, 0, noRecipient.reason);

  const paddedTx = await evaluateVoucherEvidence({
    document: { ...doc, rows: [doc.rows[0], { ...doc.rows[1], payout_tx: `0x${'22'.repeat(32)} ` }] },
    offline: false,
  });
  assert.equal(paddedTx.reason, 'voucher_sweep_tx_invalid');

  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const share = Buffer.alloc(2);
  share.writeUInt16LE(1);
  const data = encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(OWNER), share]));
  const raw = Buffer.alloc(9);
  raw[0] = 3;
  raw.writeBigUInt64LE(2000n, 1);
  const svm = {
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }],
      postTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } }],
      innerInstructions: [{ index: 0, instructions: [{ programId: TOKEN, accounts: [DEST, RECIPIENT_TOKEN], data: encodeBase58(raw) }] }],
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: [RECIPIENT_TOKEN, PAYER, OWNER, DEST, MINT, DEST, TOKEN, CHANNELS],
        instructions: [{
          programId: CHANNELS,
          accounts: [DEST, PAYER, PAYER, DEST, PAYER, DEST, DEST, MINT, MINT, MINT, MINT, RECIPIENT_TOKEN],
          data,
        }],
      },
    },
  };
  const svmDoc = {
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      { kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${DEST}:2000` }, payer: PAYER, recipient: OWNER, asset: MINT, transaction: '' },
      { kind: 'channel_sweep', network: SVM_NETWORK, channel_id: DEST, settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000', payout_tx: SIG, recipient: OWNER, asset: MINT },
    ],
  };
  const svmOk = await evaluateVoucherEvidence({ document: svmDoc, offline: false, fetchSolanaTransaction: async () => svm });
  assert.equal(svmOk.exit_code, 0, svmOk.reason);

  const noTops = JSON.parse(JSON.stringify(svm));
  delete noTops.transaction.message.instructions;
  const topsMissing = await evaluateVoucherEvidence({ document: svmDoc, offline: false, fetchSolanaTransaction: async () => noTops });
  assert.equal(topsMissing.exit_code, 1);
  assert.equal(topsMissing.reason, 'voucher_sweep_not_settle');

  const shortDistribute = JSON.parse(JSON.stringify(svm));
  shortDistribute.transaction.message.instructions[0].data = encodeBase58(Buffer.from([7, 1, 0, 0]));
  const short = await evaluateVoucherEvidence({ document: svmDoc, offline: false, fetchSolanaTransaction: async () => shortDistribute });
  assert.equal(short.exit_code, 1);

  const countZero = Buffer.alloc(4);
  const zeroCount = JSON.parse(JSON.stringify(svm));
  zeroCount.transaction.message.instructions[0].data = encodeBase58(Buffer.concat([Buffer.from([7]), countZero]));
  const zero = await evaluateVoucherEvidence({ document: svmDoc, offline: false, fetchSolanaTransaction: async () => zeroCount });
  assert.equal(zero.exit_code, 1);

  const wrongSource = JSON.parse(JSON.stringify(svm));
  wrongSource.meta.innerInstructions[0].instructions[0].accounts = [RECIPIENT_TOKEN, RECIPIENT_TOKEN];
  const unrelated = await evaluateVoucherEvidence({ document: svmDoc, offline: false, fetchSolanaTransaction: async () => wrongSource });
  assert.equal(unrelated.exit_code, 1);
  assert.equal(unrelated.reason, 'voucher_sweep_mismatch');

  const missingDestAccount = JSON.parse(JSON.stringify(svm));
  missingDestAccount.meta.innerInstructions[0].instructions[0].accounts = [DEST];
  const noDest = await evaluateVoucherEvidence({ document: svmDoc, offline: false, fetchSolanaTransaction: async () => missingDestAccount });
  assert.equal(noDest.exit_code, 1);
});
