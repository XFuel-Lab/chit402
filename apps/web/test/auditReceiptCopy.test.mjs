import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  ANCHORING_NOTE,
  ANCHORING_NOTE_CLEAR,
  ANCHORING_STATUS,
  BASE_UNRECEIPTED_COLUMN,
  NO_PUBLIC_RECEIPT,
  auditTransferChain,
  receiptMatchNote,
  receiptStatusLabel,
  unreceiptedColumnLabel,
} = await import('../src/lib/auditReceiptCopy.mjs');

const BASE_TX = '0x909d738d79ff4c9885cd9ed0755636565ee3ddf0406ef6f454e7fbf797990ce9';
const SOL_TX = '5'.repeat(64);
const NOTE = `The possession book is not read. ${ANCHORING_NOTE} It does not mean the book is empty.`;
const NOTE_CLEAR = `The possession book is not read. ${ANCHORING_NOTE_CLEAR} It does not mean the book is empty.`;

function row(extra) {
  return {
    receipt_status: ANCHORING_STATUS,
    explorer_url: null,
    settlement_method: null,
    counts_toward_total: true,
    amount_atomic: '2000',
    ...extra,
  };
}

function baseRow(extra) {
  return row({
    explorer_url: `https://basescan.org/tx/${BASE_TX}`,
    settlement_method: 'erc20_transfer',
    ...extra,
  });
}

function solanaRow(extra) {
  return row({
    explorer_url: `https://solscan.io/tx/${SOL_TX}`,
    settlement_method: 'spl_transfer',
    ...extra,
  });
}

function legacyRow(extra) {
  return row({
    receipt_status: 'unreceipted',
    ...extra,
  });
}

function report(kind, chain, transfers) {
  return {
    query: { kind },
    coverage: { chain },
    transfers,
  };
}

test('a Base row keeps the anchoring status', () => {
  const transfer = baseRow();
  const base = report('base', 'eip155:8453', [transfer]);
  assert.equal(auditTransferChain(transfer, base), 'base');
  assert.equal(receiptStatusLabel(transfer, base), ANCHORING_STATUS);

  const inherited = row();
  const fromReport = report('base', 'eip155:8453', [inherited]);
  assert.equal(auditTransferChain(inherited, fromReport), 'base');
  assert.equal(receiptStatusLabel(inherited, fromReport), ANCHORING_STATUS);

  const oldWord = baseRow({ receipt_status: 'unreceipted', explorer_url: null, settlement_method: 'eip3009' });
  assert.equal(receiptStatusLabel(oldWord, report('solana', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', [oldWord])), 'unreceipted');
  assert.equal(receiptStatusLabel(baseRow({ receipt_status: 'receipted' }), base), 'receipted');
  assert.equal(receiptStatusLabel(baseRow({ receipt_status: 'unavailable' }), base), 'unavailable');
});

test('a Solana row and a legacy row use the public 404 label', () => {
  const solana = solanaRow();
  const solanaOnly = report('solana', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', [solana]);
  assert.equal(auditTransferChain(solana, solanaOnly), 'solana');
  assert.equal(receiptStatusLabel(solana, solanaOnly), NO_PUBLIC_RECEIPT);

  const inherited = row({ settlement_method: 'spl_transfer_checked' });
  const fromRail = report('base', 'eip155:8453', [inherited]);
  assert.equal(auditTransferChain(inherited, fromRail), 'solana');
  assert.equal(receiptStatusLabel(inherited, fromRail), NO_PUBLIC_RECEIPT);

  const legacy = legacyRow();
  const legacyReport = report('agent', null, [legacy]);
  assert.equal(auditTransferChain(legacy, legacyReport), 'legacy');
  assert.equal(receiptStatusLabel(legacy, legacyReport), NO_PUBLIC_RECEIPT);

  const legacyAnchoring = legacyRow({ receipt_status: ANCHORING_STATUS });
  const anchoringReport = report('agent', null, [legacyAnchoring]);
  assert.equal(auditTransferChain(legacyAnchoring, anchoringReport), 'legacy');
  assert.equal(receiptStatusLabel(legacyAnchoring, anchoringReport), NO_PUBLIC_RECEIPT);
  assert.equal(receiptStatusLabel(solanaRow({ receipt_status: 'not_checked' }), solanaOnly), 'not_checked');
});

test('the receipt note follows Base, Solana, and mixed unreceipted rows', () => {
  const baseMiss = baseRow();
  const baseOnly = report('base', 'eip155:8453', [baseMiss]);
  assert.equal(receiptMatchNote(NOTE, baseOnly), NOTE);
  assert.equal(unreceiptedColumnLabel(baseOnly), BASE_UNRECEIPTED_COLUMN);

  const solanaMiss = solanaRow();
  const solanaOnly = report('solana', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', [solanaMiss]);
  assert.equal(receiptMatchNote(NOTE, solanaOnly), NOTE_CLEAR);
  assert.equal(unreceiptedColumnLabel(solanaOnly), NO_PUBLIC_RECEIPT);

  const legacyMiss = legacyRow();
  const legacyOnly = report('agent', null, [legacyMiss]);
  assert.equal(receiptMatchNote(NOTE, legacyOnly), NOTE_CLEAR);
  assert.equal(unreceiptedColumnLabel(legacyOnly), NO_PUBLIC_RECEIPT);

  const mixedBaseMiss = report('base', 'eip155:8453', [baseMiss, solanaMiss]);
  assert.equal(receiptMatchNote(NOTE, mixedBaseMiss), NOTE);
  assert.equal(unreceiptedColumnLabel(mixedBaseMiss), BASE_UNRECEIPTED_COLUMN);

  const baseReceipted = baseRow({ receipt_status: 'receipted' });
  const mixedSolanaMiss = report('base', 'eip155:8453', [baseReceipted, solanaMiss]);
  assert.equal(receiptMatchNote(NOTE, mixedSolanaMiss), NOTE_CLEAR);
  assert.equal(unreceiptedColumnLabel(mixedSolanaMiss), NO_PUBLIC_RECEIPT);

  const zeroBase = baseRow({ counts_toward_total: false, amount_atomic: '0' });
  const zeroDoesNotCount = report('base', 'eip155:8453', [zeroBase, solanaMiss]);
  assert.equal(receiptMatchNote(NOTE, zeroDoesNotCount), NOTE_CLEAR);

  const receiptedBase = report('base', 'eip155:8453', [baseRow({ receipt_status: 'receipted' })]);
  assert.equal(receiptMatchNote(NOTE, receiptedBase), NOTE_CLEAR);
  assert.equal(unreceiptedColumnLabel(receiptedBase), BASE_UNRECEIPTED_COLUMN);
});
