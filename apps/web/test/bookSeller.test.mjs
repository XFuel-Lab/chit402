/**
 * Seller line, refund owner, cap vs final total, public-page omission,
 * and /book double-charge flags. Offline. Strict assertions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DOUBLE_CHARGE_FLAG,
  DOUBLE_CHARGE_WINDOW_MS,
  HOUSE_SELLER_NAME,
  HOUSE_STAMP_ATOMIC,
  REFUND_THROUGH_OPENROUTER,
  REFUND_THROUGH_SELLER,
  SELLER_LABEL,
  capVsFinalLine,
  doubleChargeAlerts,
  doubleChargeIds,
  formatCapUsd,
  isHouseStampFee,
  isOpenRouterBroadcastRow,
  isPayeeAddress,
  publicReceiptOmitsPrivateMoney,
  refundOwnerLine,
  resolveSeller,
  rowHasDoubleChargeFlag,
  sellerLineModel,
  sellerMatchKey,
  shortenPayeeAddress,
} from '../src/lib/bookSeller.mjs';
import { liveEntriesToTreasuryRows } from '../src/lib/sampleTreasury.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const EM = '\u2014';
const PAYEE = '0x23f713411c30bbd9a989c9cbc22eb0b55f7f7334';
const FOREIGN = '0x1111111111111111111111111111111111111111';
const SOLANA = 'SoLanaPayee1111111111111111111111111111111';

function read(rel) {
  return readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

function stampRow(over = {}) {
  return {
    task_id: 'stamp-1',
    payee: 'Chit402',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { rail: 'base', ref: 'base:stamp', amount: HOUSE_STAMP_ATOMIC },
    collected_at: '2026-12-28T12:00:00.000Z',
    ...over,
  };
}

test('house $0.002 stamp names XFuel Lab / Chit402 as seller', () => {
  assert.equal(HOUSE_SELLER_NAME, 'XFuel Lab / Chit402');
  assert.equal(HOUSE_STAMP_ATOMIC, '2000');
  assert.equal(isHouseStampFee(stampRow()), true);
  const seller = resolveSeller(stampRow());
  assert.equal(seller.kind, 'house');
  assert.equal(seller.name, 'XFuel Lab / Chit402');
  assert.equal(seller.display, 'XFuel Lab / Chit402');
  assert.equal(seller.isAddress, false);
  assert.equal(refundOwnerLine(stampRow()), 'Refunds go through the seller');
  assert.equal(sellerLineModel(stampRow()).label, 'Seller');
  assert.equal(SELLER_LABEL, 'Seller');
});

test('a $0.002 foreign merchant is not treated as the house stamp seller', () => {
  const row = {
    task_id: 'foreign-stamp-amount',
    evidence: 'foreign_ingest',
    payee: FOREIGN,
    route: { hub: 'api.shop.example', model: 'quote' },
    payment: { rail: 'base', ref: 'base:fx', amount: '2000', payTo: FOREIGN },
  };
  assert.equal(isHouseStampFee(row), false);
  const seller = resolveSeller(row);
  assert.equal(seller.kind, 'domain');
  assert.equal(seller.display, 'api.shop.example');
  assert.notEqual(seller.name, HOUSE_SELLER_NAME);
});

test('seller prefers merchant name, then domain, then shortened payee', () => {
  const named = resolveSeller({
    merchant_name: 'Design shop',
    payee: FOREIGN,
    route: { hub: 'api.shop.example' },
    payment: { amount: '40000', payTo: FOREIGN },
  });
  assert.equal(named.kind, 'merchant');
  assert.equal(named.display, 'Design shop');
  assert.equal(named.full, 'Design shop');

  const domain = resolveSeller({
    payee: FOREIGN,
    route: { hub: 'https://api.shop.example/v1/pay' },
    payment: { amount: '40000', payTo: FOREIGN },
  });
  assert.equal(domain.kind, 'domain');
  assert.equal(domain.display, 'api.shop.example');

  const address = resolveSeller({
    payee: FOREIGN,
    payment: { amount: '40000', rail: 'base' },
  });
  assert.equal(address.kind, 'address');
  assert.equal(address.display, '0x1111...1111');
  assert.equal(address.full, FOREIGN);
  assert.equal(address.copyValue, FOREIGN);
  assert.equal(address.isAddress, true);
  assert.equal(shortenPayeeAddress(FOREIGN), '0x1111...1111');
  assert.equal(isPayeeAddress(FOREIGN), true);
  assert.equal(isPayeeAddress('Design shop'), false);
});

test('solana and nano payees stay full on hover and shorten on the line', () => {
  const sol = resolveSeller({ payee: SOLANA, payment: { amount: '1800000', rail: 'solana' } });
  assert.equal(sol.kind, 'address');
  assert.equal(sol.full, SOLANA);
  assert.equal(sol.display, `${SOLANA.slice(0, 6)}...${SOLANA.slice(-4)}`);
  const nano = 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3';
  assert.equal(isPayeeAddress(nano), true);
  const nanoSeller = resolveSeller({ payee: nano, payment: { amount: '1', rail: 'nano' } });
  assert.equal(nanoSeller.kind, 'address');
  assert.equal(nanoSeller.full, nano);
});

test('refund sub-line is seller-owned except OpenRouter Broadcast', () => {
  assert.equal(REFUND_THROUGH_SELLER, 'Refunds go through the seller');
  assert.equal(REFUND_THROUGH_OPENROUTER, 'Refunds go through OpenRouter under your account billing terms');
  const shop = { payee: 'Design shop', payment: { amount: '12500000', rail: 'stripe' } };
  assert.equal(refundOwnerLine(shop), REFUND_THROUGH_SELLER);
  assert.equal(refundOwnerLine(shop).includes('Chit402'), false);
  assert.equal(refundOwnerLine(shop).includes('holds'), false);

  const reported = {
    evidence: 'openrouter_reported',
    source: 'openrouter_broadcast',
    route: { hub: 'openrouter', model: 'anthropic/claude-sonnet-4' },
    payment: { amount: '8000', rail: 'reported' },
  };
  assert.equal(isOpenRouterBroadcastRow(reported), true);
  assert.equal(resolveSeller(reported).display, 'OpenRouter');
  assert.equal(refundOwnerLine(reported), REFUND_THROUGH_OPENROUTER);

  const byok = {
    evidence: 'collected',
    route: { hub: 'openrouter', model: 'openai/gpt-4.1-mini' },
    payment: { amount: '8000', rail: 'base' },
  };
  assert.equal(isOpenRouterBroadcastRow(byok), false);
  assert.equal(refundOwnerLine(byok), REFUND_THROUGH_SELLER);
  assert.equal(resolveSeller(byok).display, 'openrouter');
});

test('cap vs final total uses authorized max, then daily cap, and omits when absent', () => {
  const row = { payment: { amount: '40000' } };
  assert.equal(
    capVsFinalLine({ ...row, max_amount: '100000' }),
    'Final total: $0.04 (authorized up to $0.10)',
  );
  assert.equal(
    capVsFinalLine({ payment: { amount: '2000' } }, { dailyCapAtomic: '5000000' }),
    'Final total: $0.002 (within your $5.00 daily cap)',
  );
  assert.equal(capVsFinalLine(row, null), '');
  assert.equal(capVsFinalLine(row, {}), '');
  assert.equal(capVsFinalLine(row, { dailyCapAtomic: '0' }), '');
  assert.equal(capVsFinalLine({ payment: { amount: null } }, { dailyCapAtomic: '5000000' }), '');
  assert.equal(
    capVsFinalLine({ payment: { amount: '40000' }, payment_max: true, max_amount: '100000' }, { dailyCapAtomic: '5000000' }),
    'Final total: $0.04 (authorized up to $0.10)',
  );
  assert.equal(
    capVsFinalLine(row, { hourlyCapAtomic: '2000000' }),
    'Final total: $0.04 (within your $2.00 hourly cap)',
  );
  assert.equal(
    capVsFinalLine({ ...row, agent_id: 'agent-c' }, { agentCaps: { 'agent-c': '40000000' } }),
    'Final total: $0.04 (within your $40.00 cap)',
  );
  assert.equal(formatCapUsd('100000'), '$0.10');
  assert.equal(formatCapUsd('5000000'), '$5.00');
  assert.equal(formatCapUsd('2000'), '$0.002');
  assert.equal(formatCapUsd('0'), '$0.00');
  assert.equal(
    capVsFinalLine({ evidence: 'UNVERIFIED', payment: { amount: '6400000' } }, { dailyCapAtomic: '5000000' }),
    '',
  );
  assert.equal(
    capVsFinalLine({ evidence: 'policy_blocked', payment: { amount: '40000' } }, { dailyCapAtomic: '5000000' }),
    '',
  );
  assert.equal(
    capVsFinalLine({ evidence: 'ARRIVAL_UNVERIFIED', payment: { amount: '40000' }, max_amount: '100000' }),
    '',
  );
  assert.equal(
    capVsFinalLine({ payment: { amount: '6000000' } }, { dailyCapAtomic: '5000000' }),
    'Final total: $6 (above your $5.00 daily cap)',
  );
  assert.equal(
    capVsFinalLine({ payment: { amount: '5000000' } }, { dailyCapAtomic: '5000000' }),
    'Final total: $5 (within your $5.00 daily cap)',
  );
  assert.equal(
    capVsFinalLine({ payment: { amount: '120000' }, max_amount: '100000' }),
    'Final total: $0.12 (above the $0.10 authorized max)',
  );
  assert.equal(
    capVsFinalLine({ payment: { amount: '3000000' } }, { hourlyCapAtomic: '2000000' }),
    'Final total: $3 (above your $2.00 hourly cap)',
  );
});

test('public receipt pages never render caps, remaining budget, Stripe ids, or dispute state', () => {
  const row = { payment: { amount: '40000' }, max_amount: '100000' };
  assert.equal(capVsFinalLine(row, { dailyCapAtomic: '5000000' }, { publicPage: true }), '');
  assert.equal(capVsFinalLine(row, { dailyCapAtomic: '5000000' }, { publicPage: false }).startsWith('Final total:'), true);

  const live = read('src/components/LiveReceiptCard.tsx');
  const check = read('src/pages/ReceiptCheck.tsx');
  const share = read('src/pages/ReceiptShareRedirect.tsx');
  const board = read('src/pages/Board.tsx');
  for (const src of [live, check, share, board]) {
    assert.equal(publicReceiptOmitsPrivateMoney(src), true);
    assert.equal(src.includes('authorized up to'), false);
    assert.equal(src.includes('daily cap'), false);
    assert.equal(src.includes('Final total:'), false);
    assert.equal(/\bpi_/.test(src), false);
    assert.equal(src.includes('showCap'), false);
  }
  assert.equal(live.includes('BookSellerLine'), true);
  assert.equal(check.includes('BookSellerLine'), false);
  assert.equal(publicReceiptOmitsPrivateMoney('Final total: $0.04 (authorized up to $0.10)'), false);
  assert.equal(publicReceiptOmitsPrivateMoney('within your $5.00 daily cap'), false);
  assert.equal(publicReceiptOmitsPrivateMoney('remaining budget'), false);
  assert.equal(publicReceiptOmitsPrivateMoney('pi_3Nabc'), false);
  assert.equal(publicReceiptOmitsPrivateMoney('Seller XFuel Lab / Chit402'), true);
});

test('double-charge flag needs the same seller, amount, and intent or nonce inside the window', () => {
  const t0 = '2026-12-28T12:00:00.000Z';
  const t1 = '2026-12-28T12:01:00.000Z';
  const tFar = '2026-12-28T12:03:00.000Z';
  const left = {
    task_id: 'a',
    payee: 'Design shop',
    intent_id: 'intent-9',
    collected_at: t0,
    payment: { amount: '40000' },
  };
  const right = { ...left, task_id: 'b', collected_at: t1 };
  const ids = doubleChargeIds([left, right]);
  assert.equal(ids.has('a'), true);
  assert.equal(ids.has('b'), true);
  assert.equal(ids.size, 2);
  assert.equal(rowHasDoubleChargeFlag(left, [left, right]), true);
  assert.deepEqual(doubleChargeAlerts([left, right]), ['2 receipts look like a double charge.']);
  assert.equal(DOUBLE_CHARGE_FLAG, 'Possible double charge');
  assert.equal(DOUBLE_CHARGE_WINDOW_MS, 90000);

  const otherSeller = { ...right, payee: 'Icon shop' };
  assert.equal(doubleChargeIds([left, otherSeller]).size, 0);
  const otherAmount = { ...right, payment: { amount: '41000' } };
  assert.equal(doubleChargeIds([left, otherAmount]).size, 0);
  const otherIntent = { ...right, intent_id: 'intent-8' };
  assert.equal(doubleChargeIds([left, otherIntent]).size, 0);
  const late = { ...right, collected_at: tFar };
  assert.equal(doubleChargeIds([left, late]).size, 0);
  const noIntent = { ...left, intent_id: undefined, task_id: 'c' };
  const noIntentB = { ...right, intent_id: undefined, task_id: 'd' };
  assert.equal(doubleChargeIds([noIntent, noIntentB]).size, 0);
  const nonceA = { ...noIntent, nonce: 'abc123', task_id: 'e' };
  const nonceB = { ...noIntentB, nonce: 'abc123', task_id: 'f' };
  assert.equal(doubleChargeIds([nonceA, nonceB]).size, 2);
  const refund = { ...right, act: 'refund', task_id: 'r' };
  assert.equal(doubleChargeIds([left, refund]).size, 0);
  const blocked = { ...left, task_id: 'blocked', evidence: 'policy_blocked', collected: false };
  const collected = { ...right, collected: true, evidence: 'collected' };
  assert.equal(doubleChargeIds([blocked, collected]).size, 0);
  const unverified = { ...left, task_id: 'pending', evidence: 'UNVERIFIED', collected: false };
  assert.equal(doubleChargeIds([unverified, collected]).size, 0);
  const replay = { ...right, task_id: 'replay', idempotent_replay: true, replay_of: 'a' };
  assert.equal(doubleChargeIds([{ ...left, collected: true, evidence: 'collected' }, replay]).size, 0);
  const paidA = { ...left, collected: true, evidence: 'collected' };
  const paidB = { ...right, collected: true, evidence: 'collected' };
  assert.equal(doubleChargeIds([paidA, paidB]).size, 2);
  assert.deepEqual(doubleChargeAlerts([left]), []);
  assert.equal(sellerMatchKey(left), 'name:design shop');
});

test('live book mapping keeps payTo and max_amount for seller and cap lines', () => {
  const mapped = liveEntriesToTreasuryRows([{
    task_id: 'live-1',
    payment: { rail: 'base', ref: 'base:tx', amount: '40000', payTo: FOREIGN, max_amount: '100000' },
    route: { hub: 'api.shop.example' },
  }], 7);
  assert.equal(mapped[0].payment.payTo, FOREIGN);
  assert.equal(mapped[0].payment.max_amount, '100000');
  assert.equal(resolveSeller(mapped[0]).display, 'api.shop.example');
  assert.equal(
    capVsFinalLine(mapped[0]),
    'Final total: $0.04 (authorized up to $0.10)',
  );
});

test('book UI shows seller, refund owner, reused dispute pack download, and no em dash', () => {
  const feed = read('src/components/BookSpendFeed.tsx');
  const drawer = read('src/components/BookDetailDrawer.tsx');
  const book = read('src/pages/Book.tsx');
  const line = read('src/components/BookSellerLine.tsx');
  const helper = read('src/lib/bookDisputePack.ts');
  const seller = read('src/lib/bookSeller.mjs');
  assert.equal(feed.includes('BookSellerLine'), true);
  assert.equal(feed.includes('Download Dispute Pack'), true);
  assert.equal(feed.includes('downloadDisputePackForReceipt'), true);
  assert.equal(drawer.includes('BookSellerLine'), true);
  assert.equal(drawer.includes('downloadDisputePackForReceipt'), true);
  assert.equal(drawer.includes('Download Dispute Pack'), true);
  assert.equal(book.includes('doubleChargeAlerts'), true);
  assert.equal(book.includes('BookSellerLine'), true);
  assert.equal(line.includes('Refunds go through'), false);
  assert.equal(line.includes('model.refundLine'), true);
  assert.equal(line.includes('seller.full'), true);
  assert.equal(helper.includes('fetchDisputePack'), true);
  assert.equal(helper.includes('downloadJsonFile'), true);
  assert.equal(seller.includes(HOUSE_SELLER_NAME), true);
  assert.equal(seller.includes(REFUND_THROUGH_SELLER), true);
  assert.equal(seller.includes(REFUND_THROUGH_OPENROUTER), true);
  for (const rel of [
    'src/lib/bookSeller.mjs',
    'src/lib/bookSeller.d.mts',
    'src/lib/bookDisputePack.ts',
    'src/components/BookSellerLine.tsx',
    'src/components/BookSpendFeed.tsx',
    'src/components/BookDetailDrawer.tsx',
    'src/components/LiveReceiptCard.tsx',
    'src/pages/Book.tsx',
    'test/bookSeller.test.mjs',
  ]) {
    const src = read(rel);
    assert.equal(src.includes(EM), false, rel);
  }
  for (const rel of [
    'src/lib/bookSeller.mjs',
    'src/components/BookSellerLine.tsx',
    'src/components/BookSpendFeed.tsx',
    'src/components/BookDetailDrawer.tsx',
    'src/components/LiveReceiptCard.tsx',
    'src/pages/Book.tsx',
  ]) {
    assert.equal(/revolutionary|game-changing|trustless|best-in-class/i.test(read(rel)), false, rel);
  }
});

test('house payee address and receipt model still resolve to the house seller', () => {
  const byPayee = resolveSeller({
    payee: PAYEE,
    payment: { amount: '2000', rail: 'base' },
  });
  assert.equal(byPayee.kind, 'house');
  assert.equal(byPayee.display, HOUSE_SELLER_NAME);
  const byModel = resolveSeller({
    route: { model: 'receipt' },
    payment: { amount: '2000' },
  });
  assert.equal(byModel.kind, 'house');
  const notStamp = resolveSeller({
    payee: PAYEE,
    payment: { amount: '40000', rail: 'base' },
  });
  assert.equal(notStamp.kind, 'address');
  assert.equal(notStamp.full, PAYEE);
});

test('unknown seller still names the refund owner without inventing a merchant', () => {
  const seller = resolveSeller({ payment: { amount: '1000' } });
  assert.equal(seller.kind, 'unknown');
  assert.equal(seller.display, 'Unknown seller');
  assert.equal(refundOwnerLine({ payment: { amount: '1000' } }), REFUND_THROUGH_SELLER);
  assert.equal(resolveSeller(null).display, 'Unknown seller');
});
