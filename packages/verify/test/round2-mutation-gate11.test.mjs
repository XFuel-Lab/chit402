/**
 * Failure returns must keep ok false, and a few branches the earlier gates
 * reached without asserting the boolean result.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

await import('./dist-built.mjs');

const {
  locateTransferInstruction,
  parseTransferIx,
} = await import('../dist/solana-transfer-ix.js');
const {
  evaluateVoucherEvidenceOffline,
  normalizeVoucherClaim,
  parseVoucherEvidenceText,
} = await import('../dist/voucher-evidence.js');

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

function locator(patch = {}) {
  return { genesis: MAINNET, top: 0, inner: null, mint: MINT, dest: DEST, amount: '2000', ...patch };
}

function claim(patch = {}) {
  return {
    kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL,
    signed_max_claimable: '5000', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET, ...patch,
  };
}

function tx(innerInstructions) {
  return {
    meta: {
      err: null,
      innerInstructions,
      preTokenBalances: [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      ],
      postTokenBalances: [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      ],
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: [DEST, SOURCE, PAYER, TOKEN],
        instructions: [{
          programId: TOKEN,
          parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } },
        }],
      },
    },
  };
}

test('locator and voucher failures keep ok false', () => {
  const badLocator = parseTransferIx({ ...locator(), top: 65536 });
  assert.equal(badLocator.ok, false);
  assert.equal(badLocator.reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx(locator({ top: 0 })).ok, true);
  assert.equal(parseTransferIx(locator({ top: 65535 })).ok, true);
  assert.equal(parseTransferIx(locator({ inner: 0 })).ok, true);
  assert.equal(parseTransferIx(locator({ inner: 65534 })).ok, true);
  assert.equal(parseTransferIx(locator({ inner: -1 })).ok, false);
  assert.equal(parseTransferIx(locator({ inner: 65535 })).ok, false);

  const notArray = locateTransferInstruction(tx({}), locator({ inner: 0 }));
  assert.equal(notArray.ok, false);
  assert.equal(notArray.exit, 1);
  assert.equal(notArray.reason, 'transfer_ix_instruction_mismatch');

  const missingIx = locateTransferInstruction(tx([{ index: 0, instructions: [null] }]), locator({ inner: 0 }));
  assert.equal(missingIx.ok, false);
  assert.equal(missingIx.exit, 1);
  assert.equal(missingIx.reason, 'transfer_ix_instruction_mismatch');

  const badRef = normalizeVoucherClaim({ ...claim(), reference: { type: 'voucher_commitment', value: 'nocolon' } });
  assert.equal(badRef.ok, false);
  assert.equal(badRef.reason, 'voucher_commitment_malformed');
  const badScheme = normalizeVoucherClaim({ ...claim(), reference: { type: 'voucher_commitment', scheme: 'other', value: `${EVM_CHANNEL}:5000` } });
  assert.equal(badScheme.ok, false);
  assert.equal(badScheme.reason, 'voucher_reference_malformed');
  const good = normalizeVoucherClaim(claim());
  assert.equal(good.ok, true);
  assert.equal(good.key.channel_id, EVM_CHANNEL);
  assert.equal(good.key.signed_max_claimable, '5000');
  assert.equal(good.charged_cumulative_amount, null);

  const unreadable = parseVoucherEvidenceText('01');
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.reason, 'voucher_unreadable');
  const parsed = parseVoucherEvidenceText('{"rows":[]}');
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.document, { rows: [] });

  const offline = evaluateVoucherEvidenceOffline({ schema: 'chit402.voucher_evidence.v1', rows: [claim()] });
  assert.equal(offline.exit_code, 0);
  assert.equal(offline.result, 'verified');
  assert.equal(offline.reason, null);
  assert.equal(offline.channels[0].pending, '5000');
  assert.equal(offline.voucher_pending_total, '5000');

  const incomplete = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim({ channel_id: undefined, signed_max_claimable: undefined })],
  });
  assert.equal(incomplete.exit_code, 1);
  assert.equal(incomplete.result, 'invalid');
  assert.equal(incomplete.reason, 'voucher_incomplete');
});
