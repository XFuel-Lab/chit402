/**
 * VC: PayAI / x402 batch-settlement voucher-channel evidence.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

await import('./dist-built.mjs');

const {
  normalizeVoucherClaim,
  evaluateVoucherEvidence,
  evaluateVoucherEvidenceOffline,
  VOUCHER_OFFLINE_LABEL,
} = await import('../dist/voucher-evidence.js');

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const holderFixture = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));

const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const SVM_CHANNEL = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SVM_PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SVM_RECIPIENT = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const SVM_ASSET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function evmClaim(patch = {}) {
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

function svmClaim(patch = {}) {
  return {
    kind: 'voucher_claim',
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    extra: { commitmentId: `${SVM_CHANNEL}:5000` },
    payer: SVM_PAYER,
    recipient: SVM_RECIPIENT,
    asset: SVM_ASSET,
    transaction: '',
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

function distributeData(recipient, bps = 10000) {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const share = Buffer.alloc(2);
  share.writeUInt16LE(bps);
  return encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(recipient), share]));
}

function evidence(rows) {
  return { schema: 'chit402.voucher_evidence.v1', rows };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-vc-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 20000 });
}

test('VC-2: SVM extra.commitmentId normalizes to the canonical voucher key', () => {
  const got = normalizeVoucherClaim(svmClaim());
  assert.equal(got.ok, true, got.reason);
  assert.deepEqual(got.key, {
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    kind: 'voucher',
    channel_id: SVM_CHANNEL,
    signed_max_claimable: '5000',
  });
});

test('VC-3: EVM channelState.channelId and signedMaxClaimable normalize, including holder voucher', () => {
  const fromState = normalizeVoucherClaim({
    network: 'eip155:8453',
    channelState: { channelId: EVM_CHANNEL.toUpperCase().replace('0X', '0x'), signedMaxClaimable: '5000' },
  });
  assert.equal(fromState.ok, true, fromState.reason);
  assert.equal(fromState.key.channel_id, EVM_CHANNEL);
  assert.equal(fromState.key.signed_max_claimable, '5000');
  const fromVoucher = normalizeVoucherClaim({
    network: 'eip155:8453',
    channelState: { channelId: EVM_CHANNEL },
    voucher: { maxClaimableAmount: '7000' },
  });
  assert.equal(fromVoucher.ok, true, fromVoucher.reason);
  assert.equal(fromVoucher.key.signed_max_claimable, '7000');
});

test('VC-4: reference voucher_commitment agrees with other sources; disagreement fails closed', () => {
  const agree = normalizeVoucherClaim({
    network: 'eip155:8453',
    extra: { commitmentId: `${EVM_CHANNEL}:5000` },
    channelState: { channelId: EVM_CHANNEL, signedMaxClaimable: '5000' },
    reference: { type: 'voucher_commitment', value: `${EVM_CHANNEL}:5000`, scheme: 'batch-settlement' },
  });
  assert.equal(agree.ok, true, agree.reason);
  const disagree = normalizeVoucherClaim({
    network: 'eip155:8453',
    extra: { commitmentId: `${EVM_CHANNEL}:5000` },
    channelState: { channelId: EVM_CHANNEL, signedMaxClaimable: '6000' },
  });
  assert.equal(disagree.ok, false);
  assert.equal(disagree.reason, 'voucher_source_disagreement');
  const badScheme = normalizeVoucherClaim({
    network: 'eip155:8453',
    reference: { type: 'voucher_commitment', value: `${EVM_CHANNEL}:5000`, scheme: 'exact' },
  });
  assert.equal(badScheme.ok, false);
});

test('VC-6: rejects bare chargedCumulativeAmount, empty tx without commitment, non-empty tx, payment.ref and auth_nonce', () => {
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453',
    chargedCumulativeAmount: '5000',
  }).reason, 'voucher_charged_without_signed_max');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453',
    transaction: '',
  }).ok, false);
  assert.equal(normalizeVoucherClaim(evmClaim({ transaction: `0x${'11'.repeat(32)}` })).reason, 'voucher_transaction_forbidden');
  assert.equal(normalizeVoucherClaim(evmClaim({ payment: { ref: 'base:0xabc' } })).reason, 'voucher_payment_ref_forbidden');
  assert.equal(normalizeVoucherClaim(evmClaim({ auth_nonce: `0x${'11'.repeat(32)}` })).reason, 'voucher_auth_nonce_forbidden');
  assert.equal(normalizeVoucherClaim(evmClaim({ signed_max_claimable: '05000' })).ok, false);
});

test('VC-7: offline evidence file checks cumulative order, party consistency, idempotent duplicates, and pending totals', () => {
  const first = evmClaim({ signed_max_claimable: '2000' });
  const second = evmClaim({ signed_max_claimable: '5000' });
  const sweep = {
    kind: 'channel_sweep',
    network: 'eip155:8453',
    channel_id: EVM_CHANNEL,
    settled_delta: '2000',
    claimed_watermark_before: '0',
    claimed_watermark_after: '2000',
    payout_tx: `0x${'22'.repeat(32)}`,
    recipient: EVM_RECIPIENT,
    asset: EVM_ASSET,
  };
  const ok = evaluateVoucherEvidenceOffline(evidence([first, second, sweep]));
  assert.equal(ok.exit_code, 0, ok.reason);
  assert.equal(ok.label, VOUCHER_OFFLINE_LABEL);
  assert.equal(ok.voucher_pending_total, '3000');
  assert.equal(ok.channels[0].latest_cumulative, '5000');
  assert.equal(ok.channels[0].settled_delta, '2000');
  assert.notEqual(ok.label, 'VERIFIED_PUBLIC');

  const decreased = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000' }),
    evmClaim({ signed_max_claimable: '2000' }),
  ]));
  assert.equal(decreased.exit_code, 1);
  assert.equal(decreased.reason, 'voucher_cumulative_decreased');

  const party = evaluateVoucherEvidenceOffline(evidence([
    evmClaim(),
    evmClaim({ signed_max_claimable: '6000', payer: '0x1111111111111111111111111111111111111111' }),
  ]));
  assert.equal(party.reason, 'voucher_channel_party_conflict');

  const dupSame = evaluateVoucherEvidenceOffline(evidence([evmClaim(), evmClaim()]));
  assert.equal(dupSame.exit_code, 0, dupSame.reason);
  assert.equal(dupSame.voucher_pending_total, '5000');

  const dupConflict = evaluateVoucherEvidenceOffline(evidence([
    evmClaim(),
    evmClaim({ recipient: '0x1111111111111111111111111111111111111111' }),
  ]));
  assert.equal(dupConflict.exit_code, 1);
  assert.equal(dupConflict.reason, 'voucher_duplicate_conflict');

  const reconciled = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000' }),
    { ...sweep, settled_delta: '5000', claimed_watermark_after: '5000' },
  ]));
  assert.equal(reconciled.voucher_pending_total, '0');
});

test('VC-8: offline CLI never reports VERIFIED_PUBLIC and default receipt output stays unlabeled', () => {
  const file = writeTemp('evidence.json', evidence([evmClaim()]));
  const run = runCli(['--offline', '--json', '--voucher-evidence', file]);
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const body = JSON.parse(run.stdout);
  assert.equal(body.label, VOUCHER_OFFLINE_LABEL);
  assert.equal(JSON.stringify(body).includes('VERIFIED_PUBLIC'), false);
  assert.equal(body.voucher_pending_total, '5000');

  const plain = runCli([holderFixture, '--offline', '--json']);
  const withFlagAbsent = JSON.parse(plain.stdout);
  assert.equal(Object.prototype.hasOwnProperty.call(withFlagAbsent, 'voucher_evidence'), false);
  assert.equal(plain.stdout.includes(VOUCHER_OFFLINE_LABEL), false);
});

function padAddr(addr) {
  return addr.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

function settleInput(recipient = EVM_RECIPIENT, asset = EVM_ASSET) {
  return `0x9db32a8f${padAddr(recipient)}${padAddr(asset)}`;
}

const EVM_SETTLEMENT = '0x1111111111111111111111111111111111111111';

function transferLog(amount, recipient = EVM_RECIPIENT, asset = EVM_ASSET, from = EVM_SETTLEMENT) {
  return {
    address: asset,
    topics: [
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
      `0x${padAddr(from)}`,
      `0x${padAddr(recipient)}`,
    ],
    data: `0x${BigInt(amount).toString(16).padStart(64, '0')}`,
  };
}

const EVM_CLAIMED_TOPIC = '0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd';

function channelLog(channelId = EVM_CHANNEL, claimed = 2000, blockNumber = '0xf', transactionIndex = '0x0') {
  const word = (value) => BigInt(value).toString(16).padStart(64, '0');
  return {
    address: EVM_SETTLEMENT,
    topics: [EVM_CLAIMED_TOPIC, channelId, `0x${'0'.repeat(24)}${'11'.repeat(20)}`],
    data: `0x${word(claimed)}${word(claimed)}`,
    blockNumber,
    transactionIndex,
  };
}

function settleTx(input = settleInput()) {
  return { input, to: EVM_SETTLEMENT };
}

function settleReceipt(logs, blockNumber = '0x10') {
  return { status: '0x1', blockNumber, transactionIndex: '0x1', logs };
}

function priorClaim(channelId = EVM_CHANNEL, claimed = 2000) {
  return async () => [channelLog(channelId, claimed)];
}

function sweepDocument() {
  return evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    {
      kind: 'channel_sweep',
      network: 'eip155:8453',
      channel_id: EVM_CHANNEL,
      settled_delta: '2000',
      claimed_watermark_before: '0',
      claimed_watermark_after: '2000',
      payout_tx: `0x${'22'.repeat(32)}`,
      recipient: EVM_RECIPIENT,
      asset: EVM_ASSET,
    },
  ]);
}

test('VC-9: online sweep mismatch exits 1 and missing finality exits 2', async () => {
  const sweepDoc = evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    {
      kind: 'channel_sweep',
      network: 'eip155:8453',
      channel_id: EVM_CHANNEL,
      settled_delta: '2000',
      claimed_watermark_before: '0',
      claimed_watermark_after: '2000',
      payout_tx: `0x${'22'.repeat(32)}`,
      recipient: EVM_RECIPIENT,
      asset: EVM_ASSET,
    },
  ]);
  const offline = await evaluateVoucherEvidence({ document: sweepDoc, offline: true });
  assert.equal(offline.exit_code, 0);
  assert.equal(offline.label, VOUCHER_OFFLINE_LABEL);

  const missingTx = await evaluateVoucherEvidence({
    document: evidence([
      evmClaim({ signed_max_claimable: '2000' }),
      {
        kind: 'channel_sweep',
        network: 'eip155:8453',
        channel_id: EVM_CHANNEL,
        settled_delta: '2000',
        claimed_watermark_before: '0',
        claimed_watermark_after: '2000',
      },
    ]),
    offline: false,
  });
  assert.equal(missingTx.exit_code, 2);
  assert.equal(missingTx.reason, 'voucher_sweep_tx_missing');

  const paid = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([transferLog(2000)]),
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: priorClaim(),
  });
  assert.equal(paid.exit_code, 0, paid.reason);
  assert.equal(paid.label, null);

  const short = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([transferLog(1999)]),
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: priorClaim(),
  });
  assert.equal(short.exit_code, 1);
  assert.equal(short.reason, 'voucher_sweep_mismatch');

  const claimOnly = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([]),
    fetchEvmTransaction: async () => settleTx('0xeeb9dbea' + '00'.repeat(64)),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
  });
  assert.equal(claimOnly.exit_code, 1);
  assert.equal(claimOnly.reason, 'voucher_sweep_claim_only');

  const notFinal = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([transferLog(2000)], '0x11'),
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
  });
  assert.equal(notFinal.exit_code, 2);
  assert.equal(notFinal.reason, 'voucher_sweep_not_finalized');

  const rpcDown = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => { throw new Error('rpc'); },
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
  });
  assert.equal(rpcDown.exit_code, 2);
  assert.equal(rpcDown.reason, 'voucher_sweep_rpc_unavailable');

  const otherChannel = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([transferLog(2000)]),
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: priorClaim(`0x${'cd'.repeat(32)}`),
  });
  assert.equal(otherChannel.exit_code, 1);
  assert.equal(otherChannel.reason, 'voucher_sweep_channel_mismatch');

  const unrelated = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([
      transferLog(2000, EVM_RECIPIENT, EVM_ASSET, '0x2222222222222222222222222222222222222222'),
    ]),
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: priorClaim(),
  });
  assert.equal(unrelated.exit_code, 1);
  assert.equal(unrelated.reason, 'voucher_sweep_mismatch');
});

test('VC-9b: SVM distribute credits the recipient and claim-only exits 1', async () => {
  const sig = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
  const doc = evidence([
    svmClaim({ extra: { commitmentId: `${SVM_CHANNEL}:2000` } }),
    {
      kind: 'channel_sweep',
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      channel_id: SVM_CHANNEL,
      settled_delta: '2000',
      claimed_watermark_before: '0',
      claimed_watermark_after: '2000',
      payout_tx: sig,
      recipient: SVM_RECIPIENT,
      asset: SVM_ASSET,
    },
  ]);
  const payeeToken = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
  const recipientToken = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
  const distributeAccounts = [
    SVM_CHANNEL, SVM_PAYER, SVM_PAYER, payeeToken, SVM_PAYER, payeeToken, payeeToken, SVM_ASSET,
    SVM_ASSET, SVM_ASSET, SVM_ASSET, recipientToken,
  ];
  const paidTx = {
    meta: {
      err: null,
      logMessages: ['Program log: Instruction: Distribute'],
      preTokenBalances: [
        { accountIndex: 0, mint: SVM_ASSET, owner: SVM_RECIPIENT, uiTokenAmount: { amount: '0' } },
        { accountIndex: 5, mint: SVM_ASSET, owner: SVM_PAYER, uiTokenAmount: { amount: '0' } },
      ],
      postTokenBalances: [
        { accountIndex: 0, mint: SVM_ASSET, owner: SVM_RECIPIENT, uiTokenAmount: { amount: '2000' } },
        { accountIndex: 5, mint: SVM_ASSET, owner: SVM_PAYER, uiTokenAmount: { amount: '0' } },
      ],
      innerInstructions: [{
        index: 0,
        instructions: [{
          programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
          parsed: {
            type: 'transferChecked',
            info: {
              source: payeeToken,
              destination: recipientToken,
              mint: SVM_ASSET,
              tokenAmount: { amount: '2000' },
            },
          },
        }],
      }],
    },
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: [recipientToken, SVM_PAYER, SVM_RECIPIENT, SVM_CHANNEL, SVM_ASSET, payeeToken],
        instructions: [{
          programId: 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX',
          accounts: distributeAccounts,
          data: distributeData(SVM_RECIPIENT),
        }],
      },
    },
  };
  const paid = await evaluateVoucherEvidence({
    document: doc,
    offline: false,
    fetchSolanaTransaction: async () => paidTx,
  });
  assert.equal(paid.exit_code, 0, paid.reason);

  const otherChannelTx = {
    ...paidTx,
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: [recipientToken, SVM_PAYER, SVM_RECIPIENT, SVM_CHANNEL, SVM_ASSET, payeeToken],
        instructions: [{
          programId: 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX',
          accounts: [SVM_RECIPIENT, ...distributeAccounts.slice(1)],
          data: distributeData(SVM_RECIPIENT),
        }],
      },
    },
  };
  const otherChannel = await evaluateVoucherEvidence({
    document: doc,
    offline: false,
    fetchSolanaTransaction: async () => otherChannelTx,
  });
  assert.equal(otherChannel.exit_code, 1);
  assert.equal(otherChannel.reason, 'voucher_sweep_channel_mismatch');

  const claimTx = {
    ...paidTx,
    meta: { ...paidTx.meta, logMessages: ['Program log: Instruction: Distribute'] },
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: paidTx.transaction.message.accountKeys,
        instructions: [{
          programId: 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX',
          accounts: [SVM_CHANNEL, SVM_PAYER],
          data: '3',
        }],
      },
    },
  };
  const claimOnly = await evaluateVoucherEvidence({
    document: doc,
    offline: false,
    fetchSolanaTransaction: async () => claimTx,
  });
  assert.equal(claimOnly.exit_code, 1);
  assert.equal(claimOnly.reason, 'voucher_sweep_claim_only');
});

test('VC-10: 0.5.3 receipts and --lineage stay backward compatible without --voucher-evidence', () => {
  const before = runCli([holderFixture, '--offline', '--json']);
  const again = runCli([holderFixture, '--offline', '--json']);
  assert.equal(before.status, again.status);
  assert.equal(before.stdout, again.stdout);
  const body = JSON.parse(before.stdout);
  assert.equal(body.verifier.version, '0.5.3');
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'voucher_evidence'), false);

  const lineageMissing = runCli([holderFixture, '--offline', '--json', '--lineage']);
  assert.equal(lineageMissing.status, 1);

  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--voucher-evidence <file>/);
  assert.match(help.stdout, /--lineage <file>/);
});

test('canonical amounts compare as BigInt and EVM channel ids are lowercase 0x+64 hex', () => {
  const mixed = normalizeVoucherClaim(evmClaim({ channel_id: `0x${'AB'.repeat(32)}`, signed_max_claimable: '0' }));
  assert.equal(mixed.ok, true, mixed.reason);
  assert.equal(mixed.key.channel_id, `0x${'ab'.repeat(32)}`);
  assert.equal(mixed.key.signed_max_claimable, '0');
  const leading = normalizeVoucherClaim(evmClaim({ signed_max_claimable: '00' }));
  assert.equal(leading.ok, false);
});

test('SVM and EVM claims in one file keep separate pending totals', () => {
  const got = evaluateVoucherEvidenceOffline(evidence([svmClaim(), evmClaim()]));
  assert.equal(got.exit_code, 0, got.reason);
  assert.equal(got.channels.length, 2);
  assert.equal(got.voucher_pending_total, '10000');
});

test('CLI --voucher-evidence without a file exits 1', () => {
  const run = runCli(['--voucher-evidence']);
  assert.equal(run.status, 1);
});

test('duplicate keys in a voucher evidence file exit 1', () => {
  const file = writeTemp('dup.json', '{"schema":"chit402.voucher_evidence.v1","schema":"chit402.voucher_evidence.v1","rows":[]}');
  const run = runCli(['--offline', '--json', '--voucher-evidence', file]);
  assert.equal(run.status, 1);
});

test('oversized voucher evidence reports the voucher limit', () => {
  const file = writeTemp('big.json', 'x'.repeat(2 * 1024 * 1024 + 1));
  const run = runCli(['--offline', '--json', '--voucher-evidence', file]);
  assert.equal(run.status, 1);
  const body = JSON.parse(run.stdout);
  assert.equal(body.reason, 'voucher_input_limit_exceeded');
});

test('standalone lineage keeps a successful voucher result', () => {
  const voucher = writeTemp('good-voucher.json', evidence([evmClaim()]));
  const lineage = writeTemp('lineage.json', { schema: 'nope' });
  const run = runCli(['--offline', '--json', '--voucher-evidence', voucher, '--lineage', lineage]);
  assert.equal(run.status, 1);
  const body = JSON.parse(run.stdout);
  assert.equal(body.voucher_evidence.label, VOUCHER_OFFLINE_LABEL);
  assert.equal(body.voucher_pending_total, '5000');
  assert.equal(body.label, VOUCHER_OFFLINE_LABEL);
});

test('EVM channel bind ignores the Transfer topic and a padded recipient', async () => {
  const transferTopicChannel = `0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef`;
  const paddedRecipient = `0x${'0'.repeat(24)}${EVM_RECIPIENT.slice(2)}`;
  for (const channel of [transferTopicChannel, paddedRecipient]) {
    const doc = evidence([
      evmClaim({ channel_id: channel, signed_max_claimable: '2000' }),
      {
        kind: 'channel_sweep',
        network: 'eip155:8453',
        channel_id: channel,
        settled_delta: '2000',
        claimed_watermark_before: '0',
        claimed_watermark_after: '2000',
        payout_tx: `0x${'22'.repeat(32)}`,
        recipient: EVM_RECIPIENT,
        asset: EVM_ASSET,
      },
    ]);
    const got = await evaluateVoucherEvidence({
      document: doc,
      offline: false,
      fetchEvmReceipt: async () => settleReceipt([transferLog(2000)]),
      fetchEvmTransaction: async () => settleTx(),
      fetchFinalizedBlock: async () => ({ number: '0x10' }),
      fetchEvmLogs: async () => [],
    });
    assert.equal(got.exit_code, 1, channel);
    assert.equal(got.reason, 'voucher_sweep_channel_mismatch');
  }
});

test('EVM settle passes when the channel was claimed in an earlier transaction', async () => {
  const got = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([transferLog(2000)]),
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: priorClaim(),
  });
  assert.equal(got.exit_code, 0, got.reason);
});

test('EVM claim after the settle transaction does not bind the channel', async () => {
  const got = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([transferLog(2000)]),
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [channelLog(EVM_CHANNEL, 2000, '0x10', '0x2')],
  });
  assert.equal(got.exit_code, 1);
  assert.equal(got.reason, 'voucher_sweep_channel_mismatch');
});

test('EVM claim below the sweep watermark does not bind the channel', async () => {
  const got = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([transferLog(2000)]),
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: priorClaim(EVM_CHANNEL, 1999),
  });
  assert.equal(got.exit_code, 1);
  assert.equal(got.reason, 'voucher_sweep_channel_mismatch');
});

test('EVM claim log lookup failure exits 2', async () => {
  const got = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([transferLog(2000)]),
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => { throw new Error('rpc'); },
  });
  assert.equal(got.exit_code, 2);
  assert.equal(got.reason, 'voucher_sweep_rpc_unavailable');
});

test('standalone lineage still checks an invalid voucher file', () => {
  const voucher = writeTemp('bad-voucher.json', { schema: 'nope', rows: [] });
  const lineage = writeTemp('lineage.json', { schema: 'nope' });
  const run = runCli(['--offline', '--json', '--voucher-evidence', voucher, '--lineage', lineage]);
  assert.equal(run.status, 1);
  const body = JSON.parse(run.stdout);
  assert.equal(body.reason, 'voucher_schema_invalid');
});

test('EVM claim lookup walks eth_getLogs in spans of at most 500 blocks', async () => {
  const calls = [];
  const got = await evaluateVoucherEvidence({
    document: evidence([
      evmClaim({ signed_max_claimable: '2000' }),
      {
        kind: 'channel_sweep',
        network: 'eip155:8453',
        channel_id: EVM_CHANNEL,
        settled_delta: '2000',
        claimed_watermark_before: '0',
        claimed_watermark_after: '2000',
        payout_tx: `0x${'22'.repeat(32)}`,
        recipient: EVM_RECIPIENT,
        asset: EVM_ASSET,
      },
    ]),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([transferLog(2000)], '0x7d0'),
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: '0x7d0' }),
    fetchEvmLogs: async (filter) => {
      const from = BigInt(filter.fromBlock);
      const to = BigInt(filter.toBlock);
      calls.push({ from, to });
      if (to - from + 1n > 500n) throw new Error('eth_getLogs range too wide');
      if (from <= 100n && to >= 100n) return [channelLog(EVM_CHANNEL, 2000, '0x64', '0x0')];
      return [];
    },
  });
  assert.equal(got.exit_code, 0, got.reason);
  assert.equal(calls.length > 1, true);
  assert.equal(calls.every((call) => call.to - call.from + 1n <= 500n), true);
  assert.equal(calls.some((call) => call.from === 0n && call.to === 2000n), false);
});

test('EVM claim lookup stops after the lookback instead of scanning to genesis', async () => {
  const calls = [];
  const settleBlock = 1_000_000n;
  const got = await evaluateVoucherEvidence({
    document: sweepDocument(),
    offline: false,
    fetchEvmReceipt: async () => settleReceipt([transferLog(2000)], `0x${settleBlock.toString(16)}`),
    fetchEvmTransaction: async () => settleTx(),
    fetchFinalizedBlock: async () => ({ number: `0x${settleBlock.toString(16)}` }),
    fetchEvmLogs: async (filter) => {
      const from = BigInt(filter.fromBlock);
      const to = BigInt(filter.toBlock);
      calls.push({ from, to });
      if (to - from + 1n > 500n) throw new Error('eth_getLogs range too wide');
      return [];
    },
  });
  assert.equal(got.exit_code, 2);
  assert.equal(got.reason, 'voucher_sweep_not_finalized');
  assert.equal(calls.length > 0 && calls.length <= 101, true);
  assert.equal(calls.every((call) => call.to - call.from + 1n <= 500n), true);
  assert.equal(calls.some((call) => call.from === 0n), false);
  assert.equal(calls.at(-1).from >= settleBlock - 50_000n, true);
});

test('watermark mismatch on a sweep exits 1', () => {
  const got = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    {
      kind: 'channel_sweep',
      network: 'eip155:8453',
      channel_id: EVM_CHANNEL,
      settled_delta: '2000',
      claimed_watermark_before: '0',
      claimed_watermark_after: '1999',
    },
  ]));
  assert.equal(got.exit_code, 1);
  assert.equal(got.reason, 'voucher_sweep_watermark_mismatch');
});
