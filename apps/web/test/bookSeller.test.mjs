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
  HOUSE_PAYEE_ADDRESS,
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
  sellerLineHidden,
  sellerLineModel,
  sellerMatchKey,
  serializeBookMoneyView,
  shortenPayeeAddress,
} from '../src/lib/bookSeller.mjs';
import { liveEntriesToTreasuryRows, sampleTreasuryEntries, withoutLiveSample } from '../src/lib/sampleTreasury.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const EM = '\u2014';
const PAYEE = '0x23f713411c30bbd9a989c9cbc22eb0b55f7f7334';
const FOREIGN = '0x1111111111111111111111111111111111111111';
const SOLANA = 'SoLanaPayee1111111111111111111111111111111';
const NANO = 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3';

function read(rel) {
  return readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

function callSafe(fn) {
  try {
    return { threw: false, value: fn() };
  } catch (error) {
    return { threw: true, error };
  }
}

function must(fn) {
  const result = callSafe(fn);
  assert.strictEqual(result.threw, false);
  return result.value;
}

function idsOf(set) {
  return [...set].map(String).sort();
}

function namedSeller(kind, name) {
  return {
    kind,
    name,
    display: name,
    full: name,
    copyValue: name,
    isAddress: false,
  };
}

function addressSeller(full) {
  return {
    kind: 'address',
    name: full,
    display: full.length <= 12 ? full : `${full.slice(0, 6)}...${full.slice(-4)}`,
    full,
    copyValue: full,
    isAddress: true,
  };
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

function chargeRow(over = {}) {
  return {
    task_id: 'a',
    payee: 'Design shop',
    intent_id: 'intent-9',
    evidence: 'collected',
    collected: true,
    collected_at: '2026-12-28T12:00:00.000Z',
    payment: { amount: '40000' },
    ...over,
  };
}

test('house stamp seller name, label, and constants are exact', () => {
  assert.strictEqual(must(() => HOUSE_SELLER_NAME), 'Chit402');
  assert.strictEqual(must(() => HOUSE_STAMP_ATOMIC), '2000');
  assert.strictEqual(must(() => HOUSE_PAYEE_ADDRESS), PAYEE);
  assert.strictEqual(must(() => SELLER_LABEL), 'Seller (from receipt data, not signed)');
  assert.strictEqual(must(() => REFUND_THROUGH_SELLER), 'Refunds go through the seller');
  assert.strictEqual(must(() => REFUND_THROUGH_OPENROUTER), 'Refunds go through OpenRouter under your account billing terms');
  assert.strictEqual(must(() => DOUBLE_CHARGE_FLAG), 'Possible double charge');
  assert.strictEqual(must(() => DOUBLE_CHARGE_WINDOW_MS), 90000);
});

test('payee address detection and shortening use exact values', () => {
  assert.strictEqual(must(() => isPayeeAddress(PAYEE)), true);
  assert.strictEqual(must(() => isPayeeAddress(FOREIGN)), true);
  assert.strictEqual(must(() => isPayeeAddress(SOLANA)), true);
  assert.strictEqual(must(() => isPayeeAddress(NANO)), true);
  assert.strictEqual(must(() => isPayeeAddress(`xrb_${NANO.slice(5)}`)), true);
  assert.strictEqual(must(() => isPayeeAddress('0x111111111111111111111111111111111111111')), false);
  assert.strictEqual(must(() => isPayeeAddress('0x11111111111111111111111111111111111111111')), false);
  assert.strictEqual(must(() => isPayeeAddress('0xnotanaddress')), false);
  assert.strictEqual(must(() => isPayeeAddress('Design shop')), false);
  assert.strictEqual(must(() => isPayeeAddress('')), false);
  assert.strictEqual(must(() => isPayeeAddress(null)), false);
  assert.strictEqual(must(() => isPayeeAddress('abcdefghij')), false);
  assert.strictEqual(must(() => isPayeeAddress('ABCDEFGHIJKLMNOPQRSTUVWXYZ123456')), false);
  assert.strictEqual(must(() => isPayeeAddress('11111111111111111111111111111111')), false);
  const sol32 = 'So111111111111111111111111111111';
  const sol31 = 'So11111111111111111111111111111';
  const sol44 = 'So111111111111111111111111111111111111111111';
  const sol45 = 'So1111111111111111111111111111111111111111111';
  assert.strictEqual(sol32.length, 32);
  assert.strictEqual(sol44.length, 44);
  assert.strictEqual(must(() => isPayeeAddress(sol32)), true);
  assert.strictEqual(must(() => isPayeeAddress(sol31)), false);
  assert.strictEqual(must(() => isPayeeAddress(sol44)), true);
  assert.strictEqual(must(() => isPayeeAddress(sol45)), false);
  assert.strictEqual(must(() => isPayeeAddress('SoLanaPayee9999999999999999999999999999999')), true);
  assert.strictEqual(must(() => isPayeeAddress(`${NANO}a`)), false);
  assert.strictEqual(must(() => isPayeeAddress(NANO.slice(0, -1))), false);
  const nano1 = `nano_1${NANO.slice(6)}`;
  const nano2 = `nano_2${NANO.slice(6)}`;
  const nanoBody1 = `nano_3${NANO.slice(6).replace('t', '1')}`;
  const nanoBody2 = `nano_3${NANO.slice(6).replace('t', '2')}`;
  const nanoBody0 = `nano_3${NANO.slice(6).replace('t', '0')}`;
  assert.strictEqual(must(() => isPayeeAddress(nano1)), true);
  assert.strictEqual(must(() => isPayeeAddress(nano2)), false);
  assert.strictEqual(must(() => isPayeeAddress(nanoBody1)), true);
  assert.strictEqual(must(() => isPayeeAddress(nanoBody2)), false);
  assert.strictEqual(must(() => isPayeeAddress(nanoBody0)), false);
  assert.strictEqual(must(() => isPayeeAddress(`0${sol32.slice(1)}`)), false);
  assert.strictEqual(must(() => shortenPayeeAddress(FOREIGN)), '0x1111...1111');
  assert.strictEqual(must(() => shortenPayeeAddress('abcdefghijkl')), 'abcdefghijkl');
  assert.strictEqual(must(() => shortenPayeeAddress('abcdefghijklm')), 'abcdef...jklm');
  assert.strictEqual(must(() => shortenPayeeAddress('')), '');
  assert.strictEqual(must(() => shortenPayeeAddress(null)), '');
});

test('house $0.002 stamp names Chit402 only for the house payee', () => {
  assert.strictEqual(must(() => isHouseStampFee(stampRow())), true);
  assert.deepStrictEqual(must(() => resolveSeller(stampRow())), namedSeller('house', 'Chit402'));
  assert.strictEqual(must(() => refundOwnerLine(stampRow())), 'Refunds go through the seller');
  assert.deepStrictEqual(must(() => sellerLineModel(stampRow())), {
    hidden: false,
    label: 'Seller (from receipt data, not signed)',
    seller: namedSeller('house', 'Chit402'),
    refundLine: 'Refunds go through the seller',
  });
  assert.strictEqual(must(() => isHouseStampFee(stampRow({
    payee: PAYEE,
    payment: { rail: 'base', amount: '2000', payTo: PAYEE },
  }))), true);
  assert.strictEqual(must(() => isHouseStampFee(stampRow({
    payee: PAYEE.toUpperCase(),
    payment: { amount: '2000', payTo: PAYEE.toUpperCase() },
  }))), true);
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000' },
  })), true);
  assert.strictEqual(must(() => isHouseStampFee({
    route: { model: 'receipt' },
    payment: { amount: '2000' },
  })), true);
  assert.strictEqual(must(() => isHouseStampFee({
    hub: 'xfuel',
    payment: { amount: '2000' },
  })), true);
  assert.strictEqual(must(() => isHouseStampFee(null)), false);
  assert.strictEqual(must(() => isHouseStampFee('stamp')), false);
  assert.strictEqual(must(() => isHouseStampFee(stampRow({ payment: { amount: '2001' } }))), false);
  assert.strictEqual(must(() => isHouseStampFee(stampRow({ payment: { amount: '1999' } }))), false);
  assert.strictEqual(must(() => isHouseStampFee({
    evidence: 'openrouter_reported',
    payee: 'Chit402',
    route: { hub: 'chit402' },
    payment: { amount: '2000' },
  })), false);
});

test('a $0.002 chit402 hub row with a third-party payTo is not the house seller', () => {
  const row = {
    task_id: 'third-party-stamp',
    payee: FOREIGN,
    route: { hub: 'chit402', model: 'receipt' },
    payment: { rail: 'base', amount: '2000', payTo: FOREIGN },
  };
  assert.strictEqual(must(() => isHouseStampFee(row)), false);
  assert.deepStrictEqual(must(() => resolveSeller(row)), addressSeller(FOREIGN));
  const named = {
    task_id: 'named-third-party',
    payee: 'Design shop',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000' },
  };
  assert.strictEqual(must(() => isHouseStampFee(named)), false);
  assert.deepStrictEqual(must(() => resolveSeller(named)), namedSeller('name', 'Design shop'));
  const laterDomain = {
    payee: 'Chit402',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: 'shop.example' },
  };
  assert.strictEqual(must(() => isHouseStampFee(laterDomain)), false);
  assert.deepStrictEqual(must(() => resolveSeller(laterDomain)), namedSeller('domain', 'shop.example'));
  const laterUrl = {
    payee: PAYEE,
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: 'https://checkout.shop.example/pay' },
  };
  assert.strictEqual(must(() => isHouseStampFee(laterUrl)), false);
  assert.deepStrictEqual(must(() => resolveSeller(laterUrl)), namedSeller('domain', 'checkout.shop.example'));
  const laterName = {
    payee: 'Chit402',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: 'Design shop' },
  };
  assert.strictEqual(must(() => isHouseStampFee(laterName)), false);
  assert.deepStrictEqual(must(() => resolveSeller(laterName)), namedSeller('name', 'Design shop'));
  const laterAddress = {
    payee: PAYEE,
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: FOREIGN },
  };
  assert.strictEqual(must(() => isHouseStampFee(laterAddress)), false);
  assert.deepStrictEqual(must(() => resolveSeller(laterAddress)), addressSeller(FOREIGN));
  assert.strictEqual(must(() => isHouseStampFee({
    payee: 'Chit402',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: PAYEE },
  })), true);
  const laterHouseHost = {
    payee: PAYEE,
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: 'api.chit402.com' },
  };
  assert.strictEqual(must(() => isHouseStampFee(laterHouseHost)), true);
  assert.deepStrictEqual(must(() => resolveSeller(laterHouseHost)), namedSeller('house', 'Chit402'));
  assert.strictEqual(must(() => isHouseStampFee({
    payee: PAYEE,
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: 'https://api.chit402.com/v1/pay' },
  })), true);
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: PAYEE,
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: 'api.chit402.com.' },
  })), namedSeller('house', 'Chit402'));
  const hostThenAddress = {
    payee: 'api.chit402.com',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: PAYEE },
  };
  assert.strictEqual(must(() => isHouseStampFee(hostThenAddress)), true);
  assert.deepStrictEqual(must(() => resolveSeller(hostThenAddress)), namedSeller('house', 'Chit402'));
  const hostThenName = {
    payee: 'chit402.com',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: 'Chit402' },
  };
  assert.strictEqual(must(() => isHouseStampFee(hostThenName)), true);
  assert.deepStrictEqual(must(() => resolveSeller(hostThenName)), namedSeller('house', 'Chit402'));
  assert.strictEqual(must(() => isHouseStampFee({
    payee: 'https://api.chit402.com/v1/pay',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: PAYEE },
  })), true);
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: 'api.chit402.com.',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: PAYEE },
  })), namedSeller('house', 'Chit402'));
  assert.strictEqual(must(() => isHouseStampFee({
    payee: 'api.chit402.com',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000', payTo: 'shop.example' },
  })), false);
});

test('a $0.002 foreign merchant is not treated as the house stamp seller', () => {
  const row = {
    task_id: 'foreign-stamp-amount',
    evidence: 'foreign_ingest',
    payee: FOREIGN,
    route: { hub: 'api.shop.example', model: 'quote' },
    payment: { rail: 'base', ref: 'base:fx', amount: '2000', payTo: FOREIGN },
  };
  assert.strictEqual(must(() => isHouseStampFee(row)), false);
  assert.deepStrictEqual(must(() => resolveSeller(row)), namedSeller('domain', 'api.shop.example'));
});

test('seller prefers merchant name, then domain, then shortened payee', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'Design shop',
    payee: FOREIGN,
    route: { hub: 'api.shop.example' },
    payment: { amount: '40000', payTo: FOREIGN },
  })), namedSeller('merchant', 'Design shop'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant: 'Icon shop',
    payment: { amount: '40000' },
  })), namedSeller('merchant', 'Icon shop'));
  assert.deepStrictEqual(must(() => resolveSeller({
    seller_name: 'Print shop',
    payment: { amount: '40000' },
  })), namedSeller('merchant', 'Print shop'));
  assert.deepStrictEqual(must(() => resolveSeller({
    seller: 'Paper shop',
    payment: { amount: '40000' },
  })), namedSeller('merchant', 'Paper shop'));
  assert.deepStrictEqual(must(() => resolveSeller({
    payment: { amount: '40000', merchant_name: 'Pay merchant' },
  })), namedSeller('merchant', 'Pay merchant'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: FOREIGN,
    payee: FOREIGN,
    payment: { amount: '40000', payTo: FOREIGN },
  })), addressSeller(FOREIGN));
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: FOREIGN,
    route: { hub: 'https://api.shop.example/v1/pay' },
    payment: { amount: '40000', payTo: FOREIGN },
  })), namedSeller('domain', 'api.shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 'Shop.Example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    domain: 'https://pay.shop.example/x',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'pay.shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    endpoint: 'https://api.tools.example/run',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'api.tools.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: 'Local desk',
    payment: { amount: '40000' },
  })), namedSeller('name', 'Local desk'));
  assert.deepStrictEqual(must(() => resolveSeller({
    hub: 'local-hub',
    payment: { amount: '40000' },
  })), namedSeller('name', 'local-hub'));
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: FOREIGN,
    payment: { amount: '40000', rail: 'base' },
  })), addressSeller(FOREIGN));
  assert.deepStrictEqual(must(() => resolveSeller({
    endpoint: FOREIGN,
    payment: { amount: '40000' },
  })), addressSeller(FOREIGN));
  assert.deepStrictEqual(must(() => resolveSeller({ payment: { amount: '1000' } })), {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  });
  assert.deepStrictEqual(must(() => resolveSeller(null)), {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  });
  assert.deepStrictEqual(must(() => resolveSeller('row')), {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  });
  assert.deepStrictEqual(must(() => resolveSeller(5)), {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  });
  assert.deepStrictEqual(must(() => resolveSeller([])), {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  });
  assert.deepStrictEqual(must(() => resolveSeller({
    endpoint_host: 'a.bc',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'a.bc'));
  assert.deepStrictEqual(must(() => resolveSeller({
    endpoint_host: 'a.b',
    payment: { amount: '40000' },
  })), {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  });
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 'shop.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 'shop1.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop1.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 'shop9.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop9.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: '9shop.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', '9shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 's9hop.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 's9hop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 'shop0.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop0.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 'ab.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'ab.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 'shop-1.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop-1.example'));
  const label63 = `${'a'.repeat(63)}.example`;
  const label64 = `${'a'.repeat(64)}.example`;
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: label63,
    payment: { amount: '40000' },
  })), namedSeller('domain', label63));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: label64,
    payment: { amount: '40000' },
  })), {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  });
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 'shop.ex4mple',
    payment: { amount: '40000' },
  })), {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  });
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { resource: 'https://pay.example.com/v1' },
    payment: { amount: '40000' },
  })), namedSeller('domain', 'pay.example.com'));
  assert.deepStrictEqual(must(() => resolveSeller({
    resource: 'https://tools.example.com/run',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'tools.example.com'));
  assert.strictEqual(must(() => sellerMatchKey({ payee: 'Design shop' })), 'name:design shop');
  assert.strictEqual(must(() => sellerMatchKey({ payee: FOREIGN })), `addr:${FOREIGN}`);
});

test('solana and nano payees stay full on hover and shorten on the line', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: SOLANA,
    payment: { amount: '1800000', rail: 'solana' },
  })), addressSeller(SOLANA));
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: NANO,
    payment: { amount: '1', rail: 'nano' },
  })), addressSeller(NANO));
});

test('openrouter broadcast detection and refund sub-line are exact', () => {
  assert.strictEqual(must(() => isOpenRouterBroadcastRow(null)), false);
  assert.strictEqual(must(() => isOpenRouterBroadcastRow('row')), false);
  assert.strictEqual(must(() => isOpenRouterBroadcastRow({ evidence: 'openrouter_reported' })), true);
  assert.strictEqual(must(() => isOpenRouterBroadcastRow({ source: 'openrouter_broadcast' })), true);
  assert.strictEqual(must(() => isOpenRouterBroadcastRow({ kind: 'openrouter_broadcast' })), true);
  assert.strictEqual(must(() => isOpenRouterBroadcastRow({ job_kind: 'openrouter_broadcast' })), true);
  assert.strictEqual(must(() => isOpenRouterBroadcastRow({ evidence: 'collected', source: 'book' })), false);
  const shop = { payee: 'Design shop', payment: { amount: '12500000', rail: 'stripe' } };
  assert.strictEqual(must(() => refundOwnerLine(shop)), REFUND_THROUGH_SELLER);
  assert.strictEqual(must(() => refundOwnerLine(shop).includes('Chit402')), false);
  const reported = {
    evidence: 'openrouter_reported',
    source: 'openrouter_broadcast',
    route: { hub: 'openrouter', model: 'anthropic/claude-sonnet-4' },
    payment: { amount: '8000', rail: 'reported' },
  };
  assert.deepStrictEqual(must(() => resolveSeller(reported)), namedSeller('openrouter', 'OpenRouter'));
  assert.strictEqual(must(() => refundOwnerLine(reported)), REFUND_THROUGH_OPENROUTER);
  const byok = {
    evidence: 'collected',
    route: { hub: 'openrouter', model: 'openai/gpt-4.1-mini' },
    payment: { amount: '8000', rail: 'base' },
  };
  assert.strictEqual(must(() => isOpenRouterBroadcastRow(byok)), false);
  assert.strictEqual(must(() => refundOwnerLine(byok)), REFUND_THROUGH_SELLER);
  assert.deepStrictEqual(must(() => resolveSeller(byok)), namedSeller('house', 'Chit402'));
});

test('formatCapUsd returns exact strings at amount boundaries', () => {
  assert.strictEqual(must(() => formatCapUsd('0')), '$0.00');
  assert.strictEqual(must(() => formatCapUsd('1')), '$0.000001');
  assert.strictEqual(must(() => formatCapUsd('9')), '$0.000009');
  assert.strictEqual(must(() => formatCapUsd('90')), '$0.00009');
  assert.strictEqual(must(() => formatCapUsd('19')), '$0.000019');
  assert.strictEqual(must(() => formatCapUsd('10')), '$0.00001');
  assert.strictEqual(must(() => formatCapUsd('100')), '$0.0001');
  assert.strictEqual(must(() => formatCapUsd('1000')), '$0.001');
  assert.strictEqual(must(() => formatCapUsd('2000')), '$0.002');
  assert.strictEqual(must(() => formatCapUsd('10000')), '$0.01');
  assert.strictEqual(must(() => formatCapUsd('100000')), '$0.10');
  assert.strictEqual(must(() => formatCapUsd('1000000')), '$1.00');
  assert.strictEqual(must(() => formatCapUsd('5000000')), '$5.00');
  assert.strictEqual(must(() => formatCapUsd('1230000')), '$1.23');
  assert.strictEqual(must(() => formatCapUsd(2000)), '$0.002');
  assert.strictEqual(must(() => formatCapUsd('')), '');
  assert.strictEqual(must(() => formatCapUsd(null)), '');
  assert.strictEqual(must(() => formatCapUsd('01')), '');
  assert.strictEqual(must(() => formatCapUsd('-1')), '');
  assert.strictEqual(must(() => formatCapUsd('1.5')), '');
  assert.strictEqual(must(() => formatCapUsd('abc')), '');
});

test('cap vs final total uses authorized max, then daily cap, and omits when absent', () => {
  const row = { payment: { amount: '40000' } };
  assert.strictEqual(
    must(() => capVsFinalLine({ ...row, max_amount: '100000' })),
    'Final total: $0.04 (authorized up to $0.10)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ ...row, authorized_max: '100000' })),
    'Final total: $0.04 (authorized up to $0.10)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ ...row, authorized_amount: '100000' })),
    'Final total: $0.04 (authorized up to $0.10)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '40000', max_amount: '100000' } })),
    'Final total: $0.04 (authorized up to $0.10)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '40000', authorized_max: '100000' } })),
    'Final total: $0.04 (authorized up to $0.10)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '2000' } }, { dailyCapAtomic: '5000000' })),
    'Final total: $0.002 (within your $5.00 daily cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '2000' } }, { daily_cap: '5000000' })),
    'Final total: $0.002 (within your $5.00 daily cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '2000' } }, { daily_cap: { limit: '5000000' } })),
    'Final total: $0.002 (within your $5.00 daily cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '2000' } }, { policy: { daily_cap: { limit: '5000000' } } })),
    'Final total: $0.002 (within your $5.00 daily cap)',
  );
  assert.strictEqual(must(() => capVsFinalLine(row, null)), '');
  assert.strictEqual(must(() => capVsFinalLine(row, {})), '');
  assert.strictEqual(must(() => capVsFinalLine(row, { dailyCapAtomic: '0' })), '');
  assert.strictEqual(must(() => capVsFinalLine({ payment: { amount: null } }, { dailyCapAtomic: '5000000' })), '');
  assert.strictEqual(must(() => capVsFinalLine({ amount: '40000' }, { dailyCapAtomic: '5000000' })), 'Final total: $0.04 (within your $5.00 daily cap)');
  assert.strictEqual(must(() => capVsFinalLine(null, { dailyCapAtomic: '5000000' })), '');
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '40000' }, payment_max: true, max_amount: '100000' }, { dailyCapAtomic: '5000000' })),
    'Final total: $0.04 (authorized up to $0.10)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { hourlyCapAtomic: '2000000' })),
    'Final total: $0.04 (within your $2.00 hourly cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { hourly_cap: '2000000' })),
    'Final total: $0.04 (within your $2.00 hourly cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { hourly_cap: { limit: '2000000' } })),
    'Final total: $0.04 (within your $2.00 hourly cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { policy: { hourly_cap: { limit: '2000000' } } })),
    'Final total: $0.04 (within your $2.00 hourly cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ ...row, agent_id: 'agent-c' }, { agentCaps: { 'agent-c': '40000000' } })),
    'Final total: $0.04 (within your $40.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { bookCapAtomic: '40000000' })),
    'Final total: $0.04 (within your $40.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { cap: '40000000' })),
    'Final total: $0.04 (within your $40.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { spendCapAtomic: '40000000' })),
    'Final total: $0.04 (within your $40.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ ...row, cap_atomic: '40000000' })),
    'Final total: $0.04 (within your $40.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ ...row, spend_cap: '40000000' })),
    'Final total: $0.04 (within your $40.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ evidence: 'UNVERIFIED', payment: { amount: '6400000' } }, { dailyCapAtomic: '5000000' })),
    '',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ evidence: 'policy_blocked', payment: { amount: '40000' } }, { dailyCapAtomic: '5000000' })),
    '',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ evidence: 'ARRIVAL_UNVERIFIED', payment: { amount: '40000' }, max_amount: '100000' })),
    '',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '6000000' } }, { dailyCapAtomic: '5000000' })),
    'Final total: $6 (above your $5.00 daily cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '5000000' } }, { dailyCapAtomic: '5000000' })),
    'Final total: $5 (within your $5.00 daily cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '120000' }, max_amount: '100000' })),
    'Final total: $0.12 (above the $0.10 authorized max)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '100000' }, max_amount: '100000' })),
    'Final total: $0.1 (authorized up to $0.10)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '3000000' } }, { hourlyCapAtomic: '2000000' })),
    'Final total: $3 (above your $2.00 hourly cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '2000000' } }, { hourlyCapAtomic: '2000000' })),
    'Final total: $2 (within your $2.00 hourly cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '50000000' }, agent_id: 'agent-c' }, { agentCaps: { 'agent-c': '40000000' } })),
    'Final total: $50 (above your $40.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '40000' }, max_amount: '0' }, { dailyCapAtomic: '5000000' })),
    'Final total: $0.04 (within your $5.00 daily cap)',
  );
});

test('public receipt pages never render caps, remaining budget, Stripe ids, or dispute state', () => {
  const row = { payment: { amount: '40000' }, max_amount: '100000' };
  assert.strictEqual(must(() => capVsFinalLine(row, { dailyCapAtomic: '5000000' }, { publicPage: true })), '');
  assert.strictEqual(must(() => capVsFinalLine(row, { dailyCapAtomic: '5000000' }, { publicPage: false })), 'Final total: $0.04 (authorized up to $0.10)');
  assert.strictEqual(must(() => capVsFinalLine(row, { dailyCapAtomic: '5000000' }, {})), 'Final total: $0.04 (authorized up to $0.10)');

  const live = read('src/components/LiveReceiptCard.tsx');
  const check = read('src/pages/ReceiptCheck.tsx');
  const share = read('src/pages/ReceiptShareRedirect.tsx');
  const board = read('src/pages/Board.tsx');
  const home = read('src/pages/ChitHome.tsx');
  for (const src of [live, check, share, board, home]) {
    assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney(src)), true);
    assert.strictEqual(src.includes('authorized up to'), false);
    assert.strictEqual(src.includes('daily cap'), false);
    assert.strictEqual(src.includes('Final total:'), false);
    assert.strictEqual(/\bpi_/.test(src), false);
    assert.strictEqual(src.includes('showCap'), false);
    assert.strictEqual(src.includes('BookSellerLine'), false);
    assert.strictEqual(src.includes('Seller (from receipt data, not signed)'), false);
  }
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('Final total: $0.04 (authorized up to $0.10)')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('authorized up to $0.10')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('within your $5.00 daily cap')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('within your $2.00 hourly cap')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('remaining budget')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('Remaining Budget')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('pi_3Nabc')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('dispute state')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('Dispute State')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('Seller Chit402')), true);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('')), true);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney(null)), true);
});

test('double-charge flag needs the same seller, amount, and intent or nonce inside the window', () => {
  const t0 = '2026-12-28T12:00:00.000Z';
  const t1 = '2026-12-28T12:01:00.000Z';
  const tEdge = '2026-12-28T12:01:30.000Z';
  const tPast = '2026-12-28T12:01:30.001Z';
  const tFar = '2026-12-28T12:03:00.000Z';
  const left = chargeRow({ collected_at: t0 });
  const right = chargeRow({ task_id: 'b', collected_at: t1 });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, right]))), ['a', 'b']);
  assert.strictEqual(must(() => rowHasDoubleChargeFlag(left, [left, right])), true);
  assert.strictEqual(must(() => rowHasDoubleChargeFlag({ task_id: 'z' }, [left, right])), false);
  assert.strictEqual(must(() => rowHasDoubleChargeFlag(null, [left, right])), false);
  assert.deepStrictEqual(must(() => doubleChargeAlerts([left, right])), ['2 receipts look like a double charge.']);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, chargeRow({ task_id: 'edge', collected_at: tEdge })]))), ['a', 'edge']);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, chargeRow({ task_id: 'past', collected_at: tPast })]))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, { ...right, payee: 'Icon shop' }]))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, { ...right, payment: { amount: '41000' } }]))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, { ...right, intent_id: 'intent-8' }]))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, { ...right, collected_at: tFar }]))), []);
  const noIntent = chargeRow({ intent_id: undefined, task_id: 'c', collected_at: t0 });
  const noIntentB = chargeRow({ intent_id: undefined, task_id: 'd', collected_at: t1 });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([noIntent, noIntentB]))), []);
  const nonceA = chargeRow({ intent_id: undefined, nonce: 'abc123', task_id: 'e', collected_at: t0 });
  const nonceB = chargeRow({ intent_id: undefined, nonce: 'abc123', task_id: 'f', collected_at: t1 });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([nonceA, nonceB]))), ['e', 'f']);
  const refund = chargeRow({ act: 'refund', task_id: 'r', collected_at: t1 });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, refund]))), []);
  const blocked = chargeRow({ task_id: 'blocked', evidence: 'policy_blocked', collected: false });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([blocked, right]))), []);
  const unverified = chargeRow({ task_id: 'pending-unverified', evidence: 'UNVERIFIED', collected: false });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([unverified, right]))), []);
  const replay = chargeRow({ task_id: 'replay', idempotent_replay: true, replay_of: 'a', collected_at: t1 });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, replay]))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, chargeRow({ task_id: 'replay2', replay_of: 'a', collected_at: t1 })]))), []);
  assert.deepStrictEqual(must(() => doubleChargeAlerts([left])), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds(null))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds('rows'))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, { ...right, collected_at: 'not-a-date' }]))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([{ ...left, task_id: '' }, right]))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, right], 0))), ['a', 'b']);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, right], -1))), ['a', 'b']);
  const third = chargeRow({ task_id: 'c3', collected_at: t1 });
  assert.deepStrictEqual(must(() => doubleChargeAlerts([left, right, third])), ['3 receipts look like a double charge.']);
});

test('same nonce matches across intent ids and ignores 0x case', () => {
  const left = chargeRow({
    intent_id: 'intent-a',
    nonce: '0xABC123',
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  const right = chargeRow({
    task_id: 'b',
    intent_id: 'intent-b',
    nonce: 'abc123',
    collected_at: '2026-12-28T12:00:30.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, right]))), ['a', 'b']);
  const otherNonce = chargeRow({
    task_id: 'c',
    intent_id: 'intent-a',
    nonce: 'fff000',
    collected_at: '2026-12-28T12:00:30.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, otherNonce]))), []);
  const authA = chargeRow({ intent_id: undefined, auth_nonce: '0xDEAD', task_id: 'n1' });
  const authB = chargeRow({ intent_id: undefined, payment: { amount: '40000', auth_nonce: 'dead' }, task_id: 'n2', collected_at: '2026-12-28T12:00:20.000Z' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([authA, authB]))), ['n1', 'n2']);
});

test('rows without intent or nonce fall back to the same payment ref inside the window', () => {
  const left = chargeRow({
    intent_id: undefined,
    payment: { amount: '40000', ref: 'base:0xabc' },
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  const right = chargeRow({
    task_id: 'b',
    intent_id: undefined,
    payment: { amount: '40000', ref: 'BASE:0xABC' },
    collected_at: '2026-12-28T12:00:40.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, right]))), ['a', 'b']);
  const otherRef = chargeRow({
    task_id: 'c',
    intent_id: undefined,
    payment: { amount: '40000', ref: 'base:0xdef' },
    collected_at: '2026-12-28T12:00:40.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, otherRef]))), []);
  const txA = chargeRow({ intent_id: undefined, payment: { amount: '40000' }, payment_ref: 'tx-1', task_id: 't1' });
  const txB = chargeRow({ intent_id: undefined, payment: { amount: '40000' }, payment_ref: 'tx-1', task_id: 't2', collected_at: '2026-12-28T12:00:10.000Z' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([txA, txB]))), ['t1', 't2']);
});

test('a delegated child row is not a double charge of its parent', () => {
  const parent = chargeRow({ task_id: 'parent', collected_at: '2026-12-28T12:00:00.000Z' });
  const child = chargeRow({
    task_id: 'child',
    parent_ref: 'parent',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([parent, child]))), []);
  const childTask = chargeRow({
    task_id: 'child-2',
    parent_task_id: 'parent',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([parent, childTask]))), []);
  const unrelated = chargeRow({
    task_id: 'other',
    parent_ref: 'someone-else',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([parent, unrelated]))), ['other', 'parent']);
});

test('unknown evidence like pending without collected is not a charge', () => {
  const pending = chargeRow({
    task_id: 'pending',
    evidence: 'pending',
    collected: undefined,
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  const collected = chargeRow({ task_id: 'paid', collected_at: '2026-12-28T12:00:20.000Z' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([pending, collected]))), []);
  const pendingCollected = chargeRow({
    task_id: 'pending-paid',
    evidence: 'pending',
    collected: true,
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([collected, pendingCollected]))), ['paid', 'pending-paid']);
  const missingEvidence = {
    task_id: 'legacy',
    payee: 'Design shop',
    intent_id: 'intent-9',
    collected_at: '2026-12-28T12:00:00.000Z',
    payment: { amount: '40000' },
  };
  const missingEvidenceB = { ...missingEvidence, task_id: 'legacy-b', collected_at: '2026-12-28T12:00:20.000Z' };
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([missingEvidence, missingEvidenceB]))), ['legacy', 'legacy-b']);
  const zero = chargeRow({ payment: { amount: '0' }, task_id: 'zero' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([collected, zero]))), []);
  const uncollected = chargeRow({ collected: false, task_id: 'open' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([collected, uncollected]))), []);
  const arrival = chargeRow({ evidence: 'ARRIVAL_UNVERIFIED', collected: false, task_id: 'arr' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([collected, arrival]))), []);
  const recorded = chargeRow({ evidence: 'RECORDED_BY_SETTLE', task_id: 'rec' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([collected, recorded]))), []);
  const inflow = chargeRow({ evidence: 'inflow_claimed', task_id: 'in' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([collected, inflow]))), []);
  const reported = chargeRow({ evidence: 'openrouter_reported', task_id: 'or' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([collected, reported]))), []);
  const refundOwed = chargeRow({ evidence: 'refund_owed', task_id: 'ro' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([collected, refundOwed]))), []);
  const eventRefund = chargeRow({ event: 'refund_owed', task_id: 'er' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([collected, eventRefund]))), []);
  const foreign = chargeRow({ evidence: 'foreign_ingest', task_id: 'fi', collected_at: '2026-12-28T12:00:20.000Z' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([collected, foreign]))), ['fi', 'paid']);
});

test('live book mapping keeps payTo and max_amount for seller and cap lines', () => {
  const mapped = must(() => liveEntriesToTreasuryRows([{
    task_id: 'live-1',
    payment: { rail: 'base', ref: 'base:tx', amount: '40000', payTo: FOREIGN, max_amount: '100000' },
    route: { hub: 'api.shop.example' },
  }], 7));
  assert.strictEqual(mapped[0].payment.payTo, FOREIGN);
  assert.strictEqual(mapped[0].payment.max_amount, '100000');
  assert.deepStrictEqual(must(() => resolveSeller(mapped[0])), addressSeller(FOREIGN));
  assert.strictEqual(
    must(() => capVsFinalLine(mapped[0])),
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
  const live = read('src/components/LiveReceiptCard.tsx');
  assert.strictEqual(feed.includes('BookSellerLine'), true);
  assert.strictEqual(feed.includes('Download Dispute Pack'), true);
  assert.strictEqual(feed.includes('downloadDisputePackForReceipt'), true);
  assert.strictEqual(feed.includes('actionGen'), true);
  assert.strictEqual(feed.includes('PACK_UNAVAILABLE'), true);
  assert.strictEqual(feed.includes('Dispute pack unavailable.'), false);
  assert.strictEqual(drawer.includes('BookSellerLine'), true);
  assert.strictEqual(drawer.includes('downloadDisputePackForReceipt'), true);
  assert.strictEqual(drawer.includes('Download Dispute Pack'), true);
  assert.strictEqual(book.includes('doubleChargeAlerts'), true);
  assert.strictEqual(book.includes('BookSellerLine'), true);
  assert.strictEqual(book.includes('rows={visibleRows}'), true);
  assert.strictEqual(book.includes('rows={sourceRows}'), false);
  assert.strictEqual(line.includes('Refunds go through'), false);
  assert.strictEqual(line.includes('model.refundLine'), true);
  assert.strictEqual(line.includes('model.label'), true);
  assert.strictEqual(line.includes('seller.full'), true);
  assert.strictEqual(helper.includes('fetchDisputePack'), true);
  assert.strictEqual(helper.includes('downloadJsonFile'), true);
  assert.strictEqual(seller.includes(HOUSE_SELLER_NAME), true);
  assert.strictEqual(seller.includes(SELLER_LABEL), true);
  assert.strictEqual(seller.includes(REFUND_THROUGH_SELLER), true);
  assert.strictEqual(seller.includes(REFUND_THROUGH_OPENROUTER), true);
  assert.strictEqual(seller.includes('XFuel Lab / Chit402'), false);
  assert.strictEqual(live.includes('BookSellerLine'), false);
  assert.strictEqual(live.includes('Seller'), false);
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
    assert.strictEqual(src.includes(EM), false, rel);
  }
  for (const rel of [
    'src/lib/bookSeller.mjs',
    'src/components/BookSellerLine.tsx',
    'src/components/BookSpendFeed.tsx',
    'src/components/BookDetailDrawer.tsx',
    'src/components/LiveReceiptCard.tsx',
    'src/pages/Book.tsx',
  ]) {
    assert.strictEqual(/revolutionary|game-changing|trustless|best-in-class/i.test(read(rel)), false, rel);
  }
});

test('house payee address and receipt model still resolve to the house seller', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: PAYEE,
    payment: { amount: '2000', rail: 'base' },
  })), namedSeller('house', 'Chit402'));
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { model: 'receipt' },
    payment: { amount: '2000' },
  })), namedSeller('house', 'Chit402'));
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: PAYEE,
    payment: { amount: '40000', rail: 'base' },
  })), namedSeller('house', 'Chit402'));
});

test('boundary cases pin house stamp, caps, charges, and regex edges', () => {
  assert.strictEqual(must(() => isHouseStampFee({ payment: { amount: '2000' } })), false);
  assert.strictEqual(must(() => isHouseStampFee({
    route: { model: 'receipt', hub: 'other-hub' },
    payment: { amount: '2000' },
  })), false);
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'xfuel-lab' },
    payment: { amount: '2000' },
  })), true);
  assert.strictEqual(must(() => isHouseStampFee({
    route: { model: 'receipt' },
    payee: PAYEE,
    payment: { amount: '2000', payTo: PAYEE },
  })), true);
  assert.strictEqual(must(() => capVsFinalLine({ payment: { amount: 'abc' } }, { dailyCapAtomic: '5000000' })), '');
  assert.strictEqual(must(() => capVsFinalLine({ payment: { amount: '9' } }, { dailyCapAtomic: '5000000' })), 'Final total: $0.000009 (within your $5.00 daily cap)');
  assert.strictEqual(must(() => capVsFinalLine({ payment: { amount: '0' } }, { dailyCapAtomic: '0' })), '');
  assert.strictEqual(must(() => capVsFinalLine({ payment: { amount: '40000' } }, { hourlyCapAtomic: '0' })), '');
  assert.strictEqual(must(() => capVsFinalLine({ payment: { amount: '40000' } }, { bookCapAtomic: '0' })), '');
  assert.strictEqual(must(() => capVsFinalLine({ payment: { amount: '40000' }, max_amount: '0' })), '');
  assert.strictEqual(
    must(() => capVsFinalLine(
      { payment: { amount: '40000' }, agent_id: 'agent-z' },
      { agentCaps: { 'agent-c': '40000000' }, bookCapAtomic: '5000000' },
    )),
    'Final total: $0.04 (within your $5.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '40000' }, agent_id: 'agent-c' }, { agentCaps: null, bookCapAtomic: '5000000' })),
    'Final total: $0.04 (within your $5.00 cap)',
  );
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('pi_9abc')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('pi_')), true);

  const collected = chargeRow({ task_id: 'paid', collected_at: '2026-12-28T12:00:20.000Z' });
  const unverifiedOpen = chargeRow({
    task_id: 'uv',
    evidence: 'UNVERIFIED',
    collected: true,
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([unverifiedOpen, collected]))), []);
  const arrivalOpen = chargeRow({
    task_id: 'ar2',
    evidence: 'ARRIVAL_UNVERIFIED',
    collected: true,
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([arrivalOpen, collected]))), []);
  const blockedOpen = chargeRow({
    task_id: 'pb2',
    evidence: 'policy_blocked',
    collected: true,
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([blockedOpen, collected]))), []);
  const reportedA = {
    task_id: 'or-a',
    evidence: 'openrouter_reported',
    collected: true,
    payee: 'OpenRouter',
    intent_id: 'intent-9',
    collected_at: '2026-12-28T12:00:00.000Z',
    payment: { amount: '40000' },
  };
  const reportedB = { ...reportedA, task_id: 'or-b', collected_at: '2026-12-28T12:00:20.000Z' };
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([reportedA, reportedB]))), []);
  const evidenceOnlyA = {
    task_id: 'ev-a',
    evidence: 'collected',
    payee: 'Design shop',
    intent_id: 'intent-9',
    collected_at: '2026-12-28T12:00:00.000Z',
    payment: { amount: '40000' },
  };
  const evidenceOnlyB = { ...evidenceOnlyA, task_id: 'ev-b', collected_at: '2026-12-28T12:00:20.000Z' };
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([evidenceOnlyA, evidenceOnlyB]))), ['ev-a', 'ev-b']);
  const ingestA = { ...evidenceOnlyA, task_id: 'in-a', evidence: 'foreign_ingest' };
  const ingestB = { ...evidenceOnlyB, task_id: 'in-b', evidence: 'foreign_ingest' };
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([ingestA, ingestB]))), ['in-a', 'in-b']);
  const replayFlag = chargeRow({
    task_id: 'replay-flag',
    idempotent_replay: true,
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([replayFlag, collected]))), []);
  const zeroA = chargeRow({ task_id: 'z1', payment: { amount: '0' }, collected_at: '2026-12-28T12:00:00.000Z' });
  const zeroB = chargeRow({ task_id: 'z2', payment: { amount: '0' }, collected_at: '2026-12-28T12:00:20.000Z' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([zeroA, zeroB]))), []);
  const badA = chargeRow({ task_id: 'bad1', payment: { amount: 'abc' }, collected_at: '2026-12-28T12:00:00.000Z' });
  const badB = chargeRow({ task_id: 'bad2', payment: { amount: 'abc' }, collected_at: '2026-12-28T12:00:20.000Z' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([badA, badB]))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([null, collected, chargeRow({ task_id: 'paid-2', collected_at: '2026-12-28T12:00:40.000Z' })]))), ['paid', 'paid-2']);
  const parent = chargeRow({ task_id: 'parent', collected_at: '2026-12-28T12:00:20.000Z' });
  const child = chargeRow({ task_id: 'child', parent_ref: 'parent', collected_at: '2026-12-28T12:00:00.000Z' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([child, parent]))), []);
  const midA = chargeRow({ task_id: 'm1', collected_at: '2026-12-28T12:00:10.000Z' });
  const midB = chargeRow({ task_id: 'm2', collected_at: '2026-12-28T12:00:20.000Z' });
  const other = chargeRow({ task_id: 'skip', payee: 'Icon shop', collected_at: '2026-12-28T12:00:00.000Z' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([other, midA, midB]))), ['m1', 'm2']);
  const skipMid = chargeRow({ task_id: 'skip-mid', payee: 'Icon shop', collected_at: '2026-12-28T12:00:10.000Z' });
  const endMatch = chargeRow({ task_id: 'end-match', collected_at: '2026-12-28T12:00:20.000Z' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([midA, skipMid, endMatch]))), ['end-match', 'm1']);
  const nearA = chargeRow({ task_id: 'n1', collected_at: '2026-12-28T12:00:00.000Z' });
  const nearB = chargeRow({ task_id: 'n2', collected_at: '2026-12-28T12:00:00.002Z' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([nearA, nearB], 1))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([nearA, nearB], 2))), ['n1', 'n2']);
  assert.deepStrictEqual(must(() => doubleChargeAlerts([nearA, nearB], 2)), ['2 receipts look like a double charge.']);
  assert.deepStrictEqual(must(() => doubleChargeAlerts([nearA])), []);
});

test('unknown seller still names the refund owner without inventing a merchant', () => {
  assert.deepStrictEqual(must(() => resolveSeller({ payment: { amount: '1000' } })), {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  });
  assert.strictEqual(must(() => refundOwnerLine({ payment: { amount: '1000' } })), REFUND_THROUGH_SELLER);
  assert.strictEqual(must(() => resolveSeller(null).display), 'Unknown seller');
});

test('trim and lowercase keep padded mixed-case addresses and names matching', () => {
  const paddedPayee = `  0x${PAYEE.slice(2).toUpperCase()}  `;
  const mixedPayee = `0x${PAYEE.slice(2).toUpperCase()}`;
  const paddedNano = `  ${NANO.toUpperCase()}  `;
  const paddedName = '  Design Shop  ';
  assert.strictEqual(must(() => isPayeeAddress(paddedPayee)), true);
  assert.strictEqual(must(() => isPayeeAddress(mixedPayee)), true);
  assert.strictEqual(must(() => isPayeeAddress(paddedNano)), true);
  assert.strictEqual(must(() => isPayeeAddress(` ${NANO} `)), true);
  assert.strictEqual(must(() => isPayeeAddress(NANO.toUpperCase())), true);
  assert.strictEqual(must(() => isHouseStampFee(stampRow({
    payee: paddedPayee,
    payment: { amount: '  2000  ', payTo: paddedPayee },
  }))), true);
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: paddedPayee,
    payment: { amount: '40000', payTo: paddedPayee },
  })), namedSeller('house', 'Chit402'));
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: paddedNano,
    payment: { amount: '1', rail: 'nano' },
  })), addressSeller(NANO.toUpperCase()));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: paddedName,
    payment: { amount: '40000' },
  })), namedSeller('merchant', 'Design Shop'));
  assert.strictEqual(must(() => sellerMatchKey({ payee: paddedName })), 'name:design shop');
  assert.strictEqual(must(() => sellerMatchKey({ payee: 'Design Shop' })), 'name:design shop');
  assert.strictEqual(
    must(() => sellerMatchKey({ payee: paddedPayee })),
    'name:chit402',
  );
  assert.strictEqual(
    must(() => sellerMatchKey({ payee: mixedPayee })),
    'name:chit402',
  );
  const left = chargeRow({
    payee: '  Design Shop  ',
    intent_id: '  Intent-9  ',
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  const right = chargeRow({
    task_id: 'b',
    payee: 'design shop',
    intent_id: 'intent-9',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, right]))), ['a', 'b']);
});

test('empty-string amounts stay distinct from undefined and zero', () => {
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    amount: '2000',
    payment: { amount: '' },
  })), false);
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    amount: '2000',
    payment: {},
  })), true);
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    amount: '2000',
    payment: { amount: undefined },
  })), true);
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '0' },
  })), false);
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000' },
  })), true);

  assert.strictEqual(
    must(() => capVsFinalLine({ amount: '40000', payment: { amount: '' } }, { dailyCapAtomic: '5000000' })),
    '',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ amount: '40000', payment: {} }, { dailyCapAtomic: '5000000' })),
    'Final total: $0.04 (within your $5.00 daily cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ amount: '40000', payment: { amount: undefined } }, { dailyCapAtomic: '5000000' })),
    'Final total: $0.04 (within your $5.00 daily cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '0' } }, { dailyCapAtomic: '5000000' })),
    'Final total: $0.00 (within your $5.00 daily cap)',
  );

  const collected = chargeRow({ task_id: 'paid', collected_at: '2026-12-28T12:00:20.000Z' });
  const emptyPay = chargeRow({
    task_id: 'empty-pay',
    amount: '40000',
    payment: { amount: '' },
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([emptyPay, collected]))), []);
  const missingPay = chargeRow({
    task_id: 'missing-pay',
    amount: '40000',
    payment: {},
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([missingPay, collected]))), ['missing-pay', 'paid']);
  const zeroPay = chargeRow({
    task_id: 'zero-pay',
    amount: '40000',
    payment: { amount: '0' },
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([zeroPay, collected]))), []);
  const emptyMatchA = chargeRow({
    task_id: 'ea',
    amount: '40000',
    payment: { amount: '' },
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  const emptyMatchB = chargeRow({
    task_id: 'eb',
    amount: '40000',
    payment: { amount: '' },
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([emptyMatchA, emptyMatchB]))), []);
});

test('agent cap and book cap branches stay distinct and fall through when empty', () => {
  const row = { payment: { amount: '40000' }, agent_id: 'agent-c' };
  assert.strictEqual(
    must(() => capVsFinalLine(row, { agentCaps: { 'agent-c': '40000000' }, bookCapAtomic: '5000000' })),
    'Final total: $0.04 (within your $40.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { agentCaps: { 'agent-c': '' }, bookCapAtomic: '5000000' })),
    'Final total: $0.04 (within your $5.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { agentCaps: { 'agent-c': '   ' }, bookCapAtomic: '5000000' })),
    'Final total: $0.04 (within your $5.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { agentCaps: { 'agent-other': '40000000' }, bookCapAtomic: '5000000' })),
    'Final total: $0.04 (within your $5.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '40000' } }, { agentCaps: { 'agent-c': '40000000' }, bookCapAtomic: '5000000' })),
    'Final total: $0.04 (within your $5.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { bookCapAtomic: '', cap: '5000000' })),
    'Final total: $0.04 (within your $5.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { bookCapAtomic: '   ', spendCapAtomic: '5000000' })),
    'Final total: $0.04 (within your $5.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ ...row, cap_atomic: '7000000' }, { bookCapAtomic: '' })),
    'Final total: $0.04 (within your $7.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '40000' }, spend_cap: '8000000' }, {})),
    'Final total: $0.04 (within your $8.00 cap)',
  );
});

test('one-atomic-unit cap boundaries distinguish at cap, cap minus one, and cap plus one', () => {
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '1' }, max_amount: '1' })),
    'Final total: $0.000001 (authorized up to $0.000001)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '2' }, max_amount: '1' })),
    'Final total: $0.000002 (above the $0.000001 authorized max)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '1' }, max_amount: '2' })),
    'Final total: $0.000001 (authorized up to $0.000002)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '1' } }, { dailyCapAtomic: '1' })),
    'Final total: $0.000001 (within your $0.000001 daily cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '2' } }, { dailyCapAtomic: '1' })),
    'Final total: $0.000002 (above your $0.000001 daily cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '1' } }, { dailyCapAtomic: '2' })),
    'Final total: $0.000001 (within your $0.000002 daily cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '1' } }, { hourlyCapAtomic: '1' })),
    'Final total: $0.000001 (within your $0.000001 hourly cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '2' } }, { hourlyCapAtomic: '1' })),
    'Final total: $0.000002 (above your $0.000001 hourly cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '1' } }, { hourlyCapAtomic: '2' })),
    'Final total: $0.000001 (within your $0.000002 hourly cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '1' } }, { bookCapAtomic: '1' })),
    'Final total: $0.000001 (within your $0.000001 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '2' } }, { bookCapAtomic: '1' })),
    'Final total: $0.000002 (above your $0.000001 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '1' } }, { bookCapAtomic: '2' })),
    'Final total: $0.000001 (within your $0.000002 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine({ payment: { amount: '1' }, max_amount: '0' }, { dailyCapAtomic: '1' })),
    'Final total: $0.000001 (within your $0.000001 daily cap)',
  );
  assert.strictEqual(must(() => capVsFinalLine({ payment: { amount: '1' } }, { dailyCapAtomic: '0' })), '');
});

test('delegated pairs need both the parent field and the matching task id', () => {
  const parent = chargeRow({ task_id: 'parent', collected_at: '2026-12-28T12:00:00.000Z' });
  const childRef = chargeRow({
    task_id: 'child-ref',
    parent_ref: 'parent',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  const childTask = chargeRow({
    task_id: 'child-task',
    parent_task_id: 'parent',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([parent, childRef]))), []);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([parent, childTask]))), []);
  const onlyParentField = chargeRow({
    task_id: 'only-parent',
    parent_ref: 'someone-else',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([parent, onlyParentField]))), ['only-parent', 'parent']);
  const blankParent = chargeRow({
    task_id: 'blank-parent',
    parent_ref: '   ',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([parent, blankParent]))), ['blank-parent', 'parent']);
  const noTaskParent = chargeRow({
    task_id: '',
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  const childOfBlank = chargeRow({
    task_id: 'child-blank',
    parent_ref: 'parent',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([noTaskParent, childOfBlank]))), []);
  const parentAsChild = chargeRow({
    task_id: 'parent',
    parent_ref: 'child-ref',
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([parentAsChild, childRef]))), []);
});

test('public page serialization omits caps, remaining budget, and dispute text', () => {
  const row = {
    payment: { amount: '40000' },
    max_amount: '100000',
    payee: 'Design shop',
  };
  const caps = { dailyCapAtomic: '5000000' };
  const publicView = must(() => serializeBookMoneyView(row, caps, { publicPage: true }));
  const privateView = must(() => serializeBookMoneyView(row, caps, { publicPage: false }));
  assert.strictEqual(must(() => capVsFinalLine(row, caps, { publicPage: true })), '');
  assert.strictEqual(publicView.includes('Final total:'), false);
  assert.strictEqual(publicView.includes('authorized up to'), false);
  assert.strictEqual(publicView.includes('daily cap'), false);
  assert.strictEqual(publicView.includes('hourly cap'), false);
  assert.strictEqual(/remaining budget/i.test(publicView), false);
  assert.strictEqual(/dispute state/i.test(publicView), false);
  assert.strictEqual(/\bpi_[A-Za-z0-9]+/.test(publicView), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney(publicView)), true);
  assert.strictEqual(privateView.includes('Final total: $0.04 (authorized up to $0.10)'), true);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney(privateView)), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('Final total: $0.04')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('final total: $0.04')), true);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('authorized up to $0.10')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('AUTHORIZED UP TO $0.10')), true);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('within your $5.00 daily cap')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('WITHIN YOUR $5.00 DAILY CAP')), true);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('within your $2.00 hourly cap')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('WITHIN YOUR $2.00 HOURLY CAP')), true);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('remaining budget')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('Remaining Budget')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('pi_3NabcXYZ')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('xxpi_3NabcXYZ')), true);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('pi_')), true);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('PI_3NabcXYZ')), true);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('dispute state')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('Dispute State')), false);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('Seller Chit402')), true);
});

test('double-charge scan stays bounded and can take an injected clock', () => {
  const left = chargeRow({
    collected_at: '',
    intent_id: 'intent-9',
  });
  const right = chargeRow({
    task_id: 'b',
    collected_at: '',
    intent_id: 'intent-9',
  });
  const clock = (row) => (row.task_id === 'a' ? 1_000 : 1_020);
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, right]))), []);
  assert.deepStrictEqual(
    idsOf(must(() => doubleChargeIds([left, right], 90_000, { clock }))),
    ['a', 'b'],
  );
  const timed = chargeRow({ collected_at: '2026-12-28T12:00:00.000Z' });
  const timedB = chargeRow({ task_id: 'b', collected_at: '2026-12-28T12:00:20.000Z' });
  assert.deepStrictEqual(
    idsOf(must(() => doubleChargeIds([timed, timedB], 90_000, { maxSteps: 8 }))),
    ['a', 'b'],
  );
  assert.deepStrictEqual(
    idsOf(must(() => doubleChargeIds([timed, timedB], 90_000, { maxSteps: 1 }))),
    [],
  );
  const started = Date.now();
  const ids = must(() => doubleChargeIds([timed, timedB]));
  assert.deepStrictEqual(idsOf(ids), ['a', 'b']);
  assert.strictEqual(Date.now() - started < 1000, true);
});

test('a chit402 hub $0.002 row naming a third party in merchant, seller, or endpoint is not Chit402', () => {
  const merchant = {
    route: { hub: 'chit402', model: 'receipt' },
    merchant_name: 'Design shop',
    payment: { amount: '2000' },
  };
  assert.strictEqual(must(() => isHouseStampFee(merchant)), false);
  assert.deepStrictEqual(must(() => resolveSeller(merchant)), namedSeller('merchant', 'Design shop'));

  const sellerName = {
    route: { hub: 'chit402', model: 'receipt' },
    seller_name: 'Print shop',
    payment: { amount: '2000' },
  };
  assert.strictEqual(must(() => isHouseStampFee(sellerName)), false);
  assert.deepStrictEqual(must(() => resolveSeller(sellerName)), namedSeller('merchant', 'Print shop'));

  const endpointHost = {
    route: { hub: 'chit402', model: 'receipt' },
    endpoint: 'https://api.shop.example/pay',
    payment: { amount: '2000' },
  };
  assert.strictEqual(must(() => isHouseStampFee(endpointHost)), false);
  assert.deepStrictEqual(must(() => resolveSeller(endpointHost)), namedSeller('domain', 'api.shop.example'));

  const endpointPayee = {
    route: { hub: 'chit402', model: 'receipt' },
    endpoint: FOREIGN,
    payment: { amount: '2000' },
  };
  assert.strictEqual(must(() => isHouseStampFee(endpointPayee)), false);
  assert.deepStrictEqual(must(() => resolveSeller(endpointPayee)), addressSeller(FOREIGN));

  const houseMerchant = {
    route: { hub: 'chit402', model: 'receipt' },
    merchant_name: 'Chit402',
    payment: { amount: '2000' },
  };
  assert.strictEqual(must(() => isHouseStampFee(houseMerchant)), true);
  assert.deepStrictEqual(must(() => resolveSeller(houseMerchant)), namedSeller('house', 'Chit402'));

  const houseEndpoint = {
    route: { hub: 'chit402', model: 'receipt' },
    endpoint: 'https://api.chit402.com/v1/pay',
    payment: { amount: '2000' },
  };
  assert.strictEqual(must(() => isHouseStampFee(houseEndpoint)), true);
  assert.deepStrictEqual(must(() => resolveSeller(houseEndpoint)), namedSeller('house', 'Chit402'));
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    merchant_name: 'XFuel',
    payment: { amount: '2000' },
  })), true);
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    merchant_name: PAYEE,
    payment: { amount: '2000' },
  })), true);
  assert.strictEqual(must(() => isHouseStampFee({
    payee: 'XFuel Lab',
    payment: { amount: '2000' },
  })), true);
  assert.strictEqual(must(() => isHouseStampFee({
    payee: 'XFuel Lab / Chit402',
    payment: { amount: '2000' },
  })), true);
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: 'XFuel Lab',
    payment: { amount: '2000' },
  })), namedSeller('house', 'Chit402'));
  assert.strictEqual(must(() => isHouseStampFee({
    endpoint: 'https://chit402.com/pay',
    payment: { amount: '2000' },
    route: { model: 'receipt' },
  })), true);
});

test('a chit402 hub $0.002 row naming a third party only in a domain field is not Chit402', () => {
  const stamp = (extra) => {
    const { route, payment, ...rest } = extra;
    return {
      route: { hub: 'chit402', model: 'receipt', ...(route || {}) },
      payment: { amount: '2000', ...(payment || {}) },
      ...rest,
    };
  };
  const cases = [
    [{ merchant_domain: 'Shop.Example' }, 'shop.example'],
    [{ domain: '  pay.shop.example  ' }, 'pay.shop.example'],
    [{ endpoint_host: 'API.shop.example' }, 'api.shop.example'],
    [{ payment: { domain: 'checkout.shop.example' } }, 'checkout.shop.example'],
    [{ route: { resource: 'https://pay.shop.example/v1' } }, 'pay.shop.example'],
    [{ resource: 'https://tools.example.com/run' }, 'tools.example.com'],
  ];
  for (const [extra, host] of cases) {
    const row = stamp(extra);
    assert.strictEqual(must(() => isHouseStampFee(row)), false);
    assert.deepStrictEqual(must(() => resolveSeller(row)), namedSeller('domain', host));
  }
  assert.strictEqual(must(() => isHouseStampFee(stamp({ merchant_domain: 'api.chit402.com' }))), true);
  assert.deepStrictEqual(
    must(() => resolveSeller(stamp({ merchant_domain: 'api.chit402.com' }))),
    namedSeller('house', 'Chit402'),
  );
  assert.strictEqual(must(() => isHouseStampFee(stamp({ domain: 'chit402.com' }))), true);
  assert.strictEqual(must(() => isHouseStampFee(stamp({ endpoint_host: 'www.chit402.com' }))), true);
  assert.strictEqual(must(() => isHouseStampFee(stamp({ payment: { domain: 'pay.chit402.com' } }))), true);
  assert.strictEqual(must(() => isHouseStampFee(stamp({
    route: { resource: 'https://api.chit402.com/v1/pay' },
  }))), true);
  assert.strictEqual(must(() => isHouseStampFee(stamp({ resource: 'https://chit402.com/pay' }))), true);
  assert.strictEqual(must(() => isHouseStampFee(stamp({ merchant_domain: '' , domain: 'shop.example' }))), false);
  assert.deepStrictEqual(
    must(() => resolveSeller(stamp({ merchant_domain: '', domain: 'shop.example' }))),
    namedSeller('domain', 'shop.example'),
  );
  assert.strictEqual(must(() => isHouseStampFee(stamp({ resource: 'not-a-domain' }))), false);
  assert.strictEqual(must(() => resolveSeller(stamp({ resource: 'not-a-domain' }))).display === 'Chit402', false);
});

test('trailing-dot and punycode third-party hosts are never labeled Chit402', () => {
  const examples = [
    [{ merchant_domain: 'shop.example.' }, 'shop.example'],
    [{ merchant_domain: 'https://shop.example./v1' }, 'shop.example'],
    [{ merchant_domain: 'api.chit402.com.evil.com.' }, 'api.chit402.com.evil.com'],
    [{ resource: 'shop.example.' }, 'shop.example'],
    [{ merchant_domain: 'xn--e1afmkfd.xn--p1ai' }, 'xn--e1afmkfd.xn--p1ai'],
  ];
  for (const hub of ['chit402', 'xfuel', 'xfuel-lab']) {
    for (const [extra, host] of examples) {
      const row = {
        route: { hub, model: 'receipt' },
        payment: { amount: '2000' },
        ...extra,
      };
      assert.strictEqual(must(() => isHouseStampFee(row)), false);
      assert.deepStrictEqual(must(() => resolveSeller(row)), namedSeller('domain', host));
      assert.strictEqual(must(() => resolveSeller(row)).display === 'Chit402', false);
    }
    const houseDot = {
      route: { hub, model: 'receipt' },
      merchant_domain: 'api.chit402.com.',
      payment: { amount: '2000' },
    };
    assert.strictEqual(must(() => isHouseStampFee(houseDot)), true);
    assert.deepStrictEqual(must(() => resolveSeller(houseDot)), namedSeller('house', 'Chit402'));
    const unparsed = {
      route: { hub, model: 'receipt' },
      merchant_domain: 'shop.ex4mple',
      payment: { amount: '2000' },
    };
    assert.strictEqual(must(() => isHouseStampFee(unparsed)), false);
    assert.strictEqual(must(() => resolveSeller(unparsed)).display === 'Chit402', false);
    assert.deepStrictEqual(must(() => resolveSeller(unparsed)), {
      kind: 'unknown',
      name: 'Unknown seller',
      display: 'Unknown seller',
      full: '',
      copyValue: '',
      isAddress: false,
    });
  }
});

test('a third-party host wins when house and third-party domain fields disagree', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: 'chit402', model: 'receipt' },
    endpoint: 'https://shop.example/api',
    merchant_domain: 'api.chit402.com',
    payment: { amount: '2000' },
  })), namedSeller('domain', 'shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: 'chit402', model: 'receipt' },
    merchant_domain: 'api.chit402.com',
    domain: 'shop.example',
    payment: { amount: '2000' },
  })), namedSeller('domain', 'shop.example'));
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    endpoint: 'https://shop.example/api',
    merchant_domain: 'api.chit402.com',
    payment: { amount: '2000' },
  })), false);
});

test('a house merchant name yields to a third-party domain on a non-house row', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'Chit402',
    merchant_domain: 'shop.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
});

test('house domain labels stay house, and a parsed third-party host beats an unparsed sibling field', () => {
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    merchant_domain: 'chit402',
    payment: { amount: '2000' },
  })), true);
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: 'chit402', model: 'receipt' },
    merchant_domain: 'chit402',
    payment: { amount: '2000' },
  })), namedSeller('house', 'Chit402'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 'api.chit402.com',
    payment: { amount: '40000' },
  })), namedSeller('house', 'Chit402'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 'shop.example',
    resource: 'not-a-domain',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: 'shop.example', resource: 'https://other.example/v1' },
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
});

test('empty-string fields fall through to the next alias', () => {
  assert.strictEqual(must(() => isOpenRouterBroadcastRow({
    kind: '',
    job_kind: 'openrouter_broadcast',
  })), true);
  assert.strictEqual(must(() => isOpenRouterBroadcastRow({
    kind: 'openrouter_broadcast',
    job_kind: '',
  })), true);
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: '',
    domain: 'pay.shop.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'pay.shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: '' },
    hub: 'local-hub',
    payment: { amount: '40000' },
  })), namedSeller('name', 'local-hub'));
  assert.deepStrictEqual(must(() => resolveSeller({
    endpoint: '',
    resource: 'https://tools.example.com/run',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'tools.example.com'));
  assert.deepStrictEqual(must(() => resolveSeller({
    endpoint: '',
    route: { resource: 'https://pay.example.com/v1' },
    payment: { amount: '40000' },
  })), namedSeller('domain', 'pay.example.com'));
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: '', model: '' },
    hub: 'chit402',
    model: 'receipt',
    payment: { amount: '2000' },
  })), true);
  const parent = chargeRow({ task_id: 'parent', collected_at: '2026-12-28T12:00:00.000Z' });
  const child = chargeRow({
    task_id: 'child',
    parent_ref: '',
    parent_task_id: 'parent',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([parent, child]))), []);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney('')), true);
  assert.strictEqual(must(() => publicReceiptOmitsPrivateMoney(undefined)), true);
});

test('zero caps fall through to the next cap, and policy objects may omit nested limits', () => {
  const row = { payment: { amount: '40000' } };
  assert.strictEqual(
    must(() => capVsFinalLine({ ...row, max_amount: '0' }, { dailyCapAtomic: '0', hourlyCapAtomic: '2000000' })),
    'Final total: $0.04 (within your $2.00 hourly cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { dailyCapAtomic: '0', hourlyCapAtomic: '2000000' })),
    'Final total: $0.04 (within your $2.00 hourly cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { dailyCapAtomic: '0', hourlyCapAtomic: '0', bookCapAtomic: '40000000' })),
    'Final total: $0.04 (within your $40.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { policy: { daily_cap: { limit: '5000000' } } })),
    'Final total: $0.04 (within your $5.00 daily cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { policy: {} })),
    '',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { policy: { daily_cap: {} } })),
    '',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { policy: { hourly_cap: {} }, bookCapAtomic: '40000000' })),
    'Final total: $0.04 (within your $40.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { hourlyCapAtomic: '0', bookCapAtomic: '40000000' })),
    'Final total: $0.04 (within your $40.00 cap)',
  );
  assert.strictEqual(
    must(() => capVsFinalLine(row, { policy: { hourly_cap: { limit: '2000000' } } })),
    'Final total: $0.04 (within your $2.00 hourly cap)',
  );
});

test('delegated mismatch is detected when the child row is scanned first', () => {
  const parent = chargeRow({ task_id: 'parent', collected_at: '2026-12-28T12:00:20.000Z' });
  const unrelated = chargeRow({
    task_id: 'other',
    parent_ref: 'someone-else',
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([unrelated, parent]))), ['other', 'parent']);
  const onlyRightParent = chargeRow({
    task_id: 'parent-2',
    parent_task_id: 'someone-else',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  const left = chargeRow({ task_id: 'left-2', collected_at: '2026-12-28T12:00:00.000Z' });
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, onlyRightParent]))), ['left-2', 'parent-2']);
});

test('address and domain regexes stay case-sensitive where the alphabet requires it', () => {
  const withEll = 'So11111111111111111111111111111l';
  assert.strictEqual(withEll.length, 32);
  assert.strictEqual(must(() => isPayeeAddress(withEll)), false);
  const withOh = 'So11111111111111111111111111111O';
  assert.strictEqual(must(() => isPayeeAddress(withOh)), false);
  const nanoUpper = NANO.toUpperCase();
  assert.strictEqual(must(() => isPayeeAddress(nanoUpper)), true);
  assert.strictEqual(must(() => isPayeeAddress(`0x${'A1b2C3d4E5f6789012345678901234567890abcd'}`)), true);
  assert.strictEqual(must(() => isPayeeAddress(`0X${'A1b2C3d4E5f6789012345678901234567890abcd'}`)), false);
  const fake0x = `0x${'A'.repeat(38)}`;
  assert.strictEqual(fake0x.length, 40);
  assert.strictEqual(must(() => isPayeeAddress(fake0x)), false);
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_domain: 'Shop.Example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
  assert.strictEqual(must(() => formatCapUsd('1000000')), '$1.00');
  assert.strictEqual(must(() => formatCapUsd('1100000')), '$1.10');
  assert.strictEqual(must(() => formatCapUsd('1010000')), '$1.01');
});

test('double-charge default step bound still reaches a late matching pair', () => {
  const rows = [];
  for (let i = 0; i < 8; i += 1) {
    rows.push(chargeRow({
      task_id: `skip-${i}`,
      payee: `Shop ${i}`,
      intent_id: `intent-${i}`,
      collected_at: '2026-12-28T12:00:00.000Z',
    }));
  }
  rows.push(chargeRow({ task_id: 'late-a', collected_at: '2026-12-28T12:00:10.000Z' }));
  rows.push(chargeRow({ task_id: 'late-b', collected_at: '2026-12-28T12:00:20.000Z' }));
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds(rows))), ['late-a', 'late-b']);
  assert.deepStrictEqual(
    idsOf(must(() => doubleChargeIds(rows, 90_000, { maxSteps: 0 }))),
    ['late-a', 'late-b'],
  );
  const pairA = chargeRow({ task_id: 'pair-a', collected_at: '2026-12-28T12:00:00.000Z' });
  const pairB = chargeRow({ task_id: 'pair-b', collected_at: '2026-12-28T12:00:20.000Z' });
  assert.deepStrictEqual(
    idsOf(must(() => doubleChargeIds([pairA, pairB], 90_000, { maxSteps: 2 }))),
    ['pair-a', 'pair-b'],
  );
  const view = must(() => serializeBookMoneyView(
    { payee: 'Design shop', payment: { amount: '40000' }, max_amount: '100000' },
    null,
    { publicPage: false },
  ));
  assert.strictEqual(view.includes('\n'), true);
  assert.strictEqual(view.split('\n').length, 4);
});

test('a path-only resource or endpoint does not hide a readable payee', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: 'Shop',
    resource: '/v1/chat/completions',
    payment: { amount: '40000' },
  })), namedSeller('name', 'Shop'));
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: 'Shop',
    endpoint: '/api',
    payment: { amount: '40000' },
  })), namedSeller('name', 'Shop'));
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: 'Shop',
    route: { resource: '/v1/chat/completions' },
    payment: { amount: '40000' },
  })), namedSeller('name', 'Shop'));
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    resource: '/v1/chat/completions',
    payment: { amount: '2000' },
  })), true);
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: 'chit402', model: 'receipt' },
    resource: '/v1/chat/completions',
    payment: { amount: '2000' },
  })), namedSeller('house', 'Chit402'));
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt', resource: '/v1/chat/completions' },
    endpoint: '/api',
    payment: { amount: '2000' },
  })), true);
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: 'chit402', model: 'receipt', resource: '/v1/chat/completions' },
    endpoint: '/api',
    payment: { amount: '2000' },
  })), namedSeller('house', 'Chit402'));
});

test('a protocol-relative resource is parsed as a host', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: 'chit402', model: 'receipt' },
    resource: '//shop.example/v1/chat/completions',
    payment: { amount: '2000' },
  })), namedSeller('domain', 'shop.example'));
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    resource: '//shop.example/v1/chat/completions',
    payment: { amount: '2000' },
  })), false);
  assert.deepStrictEqual(must(() => resolveSeller({
    endpoint: '//pay.shop.example/api',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'pay.shop.example'));
});

test('an unparsed domain field falls through to a payee address', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: FOREIGN,
    resource: 'not-a-domain',
    payment: { amount: '40000', payTo: FOREIGN },
  })), addressSeller(FOREIGN));
  assert.strictEqual(must(() => sellerMatchKey({
    payee: FOREIGN,
    resource: 'not-a-domain',
    payment: { amount: '40000' },
  })), `addr:${FOREIGN}`);
});

test('an unparsed domain field does not hide a readable payee name', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: 'Shop',
    resource: 'not-a-domain',
    payment: { amount: '40000' },
  })), namedSeller('name', 'Shop'));
  assert.strictEqual(must(() => sellerMatchKey({
    payee: 'Shop',
    resource: 'junk',
    payment: { amount: '40000' },
  })), 'name:shop');
  const stampPayee = {
    route: { hub: 'chit402', model: 'receipt' },
    resource: 'not-a-domain',
    payee: 'Shop',
    payment: { amount: '2000' },
  };
  assert.strictEqual(must(() => isHouseStampFee(stampPayee)), false);
  assert.deepStrictEqual(must(() => resolveSeller(stampPayee)), namedSeller('name', 'Shop'));
});

test('junk resource values do not collapse different payees into one double-charge key', () => {
  const left = chargeRow({
    task_id: 'junk-a',
    payee: 'Shop A',
    resource: 'junk',
    intent_id: 'same-junk',
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  const right = chargeRow({
    task_id: 'junk-b',
    payee: 'Shop B',
    resource: 'junk',
    intent_id: 'same-junk',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.deepStrictEqual(must(() => resolveSeller(left)), namedSeller('name', 'Shop A'));
  assert.deepStrictEqual(must(() => resolveSeller(right)), namedSeller('name', 'Shop B'));
  assert.strictEqual(must(() => sellerMatchKey(left)), 'name:shop a');
  assert.strictEqual(must(() => sellerMatchKey(right)), 'name:shop b');
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, right]))), []);
});

test('unknown sellers are never matched as double charges', () => {
  const left = chargeRow({
    task_id: 'unk-a',
    payee: '',
    resource: 'junk',
    intent_id: 'same-unknown',
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  const right = chargeRow({
    task_id: 'unk-b',
    payee: '',
    resource: 'junk',
    intent_id: 'same-unknown',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.strictEqual(must(() => resolveSeller(left)).display, 'Unknown seller');
  assert.strictEqual(must(() => resolveSeller(right)).display, 'Unknown seller');
  assert.strictEqual(must(() => sellerMatchKey(left)), '');
  assert.strictEqual(must(() => sellerMatchKey(right)), '');
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([left, right]))), []);
  const bareLeft = chargeRow({
    task_id: 'bare-a',
    payee: '',
    intent_id: 'same-bare',
    collected_at: '2026-12-28T12:00:00.000Z',
  });
  const bareRight = chargeRow({
    task_id: 'bare-b',
    payee: '',
    intent_id: 'same-bare',
    collected_at: '2026-12-28T12:00:20.000Z',
  });
  assert.strictEqual(must(() => sellerMatchKey(bareLeft)), 'name:chit402');
  assert.deepStrictEqual(must(() => resolveSeller(bareLeft)), namedSeller('house', 'Chit402'));
  assert.deepStrictEqual(idsOf(must(() => doubleChargeIds([bareLeft, bareRight]))), ['bare-a', 'bare-b']);
});

test('an unparseable non-path domain still blocks the house label', () => {
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    resource: 'not-a-domain',
    payment: { amount: '2000' },
  })), false);
  assert.strictEqual(must(() => resolveSeller({
    route: { hub: 'chit402', model: 'receipt' },
    resource: 'not-a-domain',
    payment: { amount: '2000' },
  })).display === 'Chit402', false);
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: 'chit402', model: 'receipt' },
    resource: 'shop.ex4mple',
    payment: { amount: '2000' },
  })), {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  });
});

test('a lone house merchant name displays as Chit402', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'Chit402',
    payment: { amount: '40000' },
  })), namedSeller('house', 'Chit402'));
  assert.strictEqual(must(() => resolveSeller({
    merchant_name: 'Chit402',
    payment: { amount: '40000' },
  })).display, 'Chit402');
});

test('a house XFuel merchant name does not yield to hub stripe', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'XFuel',
    hub: 'stripe',
    payment: { amount: '40000' },
  })), namedSeller('house', 'Chit402'));
  assert.strictEqual(must(() => resolveSeller({
    merchant_name: 'XFuel',
    hub: 'stripe',
    payment: { amount: '40000' },
  })).display === 'stripe', false);
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'XFuel',
    payment: { amount: '40000' },
  })), namedSeller('house', 'Chit402'));
  assert.strictEqual(must(() => sellerLineModel({
    merchant_name: 'XFuel',
    hub: 'stripe',
    payment: { amount: '40000' },
  })).seller.display, 'Chit402');
});

test('a house merchant name still yields when a third-party host or payee is present', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'Chit402',
    merchant_domain: 'shop.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'XFuel',
    payee: 'Shop',
    payment: { amount: '40000' },
  })), namedSeller('name', 'Shop'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'XFuel',
    merchant_domain: 'shop.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
});

test('a host with a path and no scheme still resolves to that host', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    resource: 'shop.example/v1',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    endpoint: 'tools.example.com/run',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'tools.example.com'));
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { resource: 'pay.shop.example/v1' },
    payment: { amount: '40000' },
  })), namedSeller('domain', 'pay.shop.example'));
});

test('a domain-shaped payee shows that host and beats a house merchant name', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: 'shop.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
  assert.strictEqual(must(() => sellerMatchKey({
    payee: 'shop.example',
    payment: { amount: '40000' },
  })), 'name:shop.example');
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'Chit402',
    payee: 'shop.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'XFuel',
    payment: { amount: '40000', payTo: 'https://checkout.shop.example/pay' },
  })), namedSeller('domain', 'checkout.shop.example'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'Chit402',
    payee: 'api.chit402.com',
    payment: { amount: '40000' },
  })), namedSeller('house', 'Chit402'));
  assert.deepStrictEqual(must(() => resolveSeller({
    merchant_name: 'Design shop',
    payee: 'other.example',
    payment: { amount: '40000' },
  })), namedSeller('merchant', 'Design shop'));
});

const SELLER_IDENTITY_FIELDS = [
  ['merchant_name'],
  ['merchant'],
  ['seller_name'],
  ['seller'],
  ['payment', 'merchant_name'],
  ['payment', 'merchant'],
  ['merchant_domain'],
  ['domain'],
  ['endpoint_host'],
  ['payment', 'domain'],
  ['route', 'resource'],
  ['resource'],
  ['endpoint'],
  ['payee'],
  ['pay_to'],
  ['payment', 'payee'],
  ['payTo'],
  ['payment', 'payTo'],
  ['payment', 'pay_to'],
];

const HOUSE_IDENTITY_VALUES = {
  name: 'Chit402',
  address: PAYEE,
  host: 'api.chit402.com',
  url: 'https://api.chit402.com/v1/pay',
};

const THIRD_IDENTITY_VALUES = {
  name: { value: 'Shop', display: 'Shop' },
  address: { value: FOREIGN, display: shortenPayeeAddress(FOREIGN) },
  host: { value: 'shop.example', display: 'shop.example' },
  url: { value: 'https://checkout.shop.example/pay', display: 'checkout.shop.example' },
};

function setIdentityField(row, path, value) {
  let cursor = row;
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i];
    if (!cursor[key] || typeof cursor[key] !== 'object') cursor[key] = {};
    cursor = cursor[key];
  }
  cursor[path[path.length - 1]] = value;
}

function identityRow(amount, hub) {
  return {
    route: { hub, model: 'receipt' },
    payment: { amount },
  };
}

function showsThirdParty(seller, third) {
  if (seller.display === 'Chit402' || seller.display === 'Unknown seller') return false;
  return seller.display === third.display
    || seller.display === third.value
    || seller.name === third.display
    || seller.name === third.value
    || seller.full === third.value;
}

test('a third-party identity wins over a house identity in every field pair and order', () => {
  const forms = ['name', 'address', 'host', 'url'];
  const failures = [];
  for (const amount of ['2000', '40000']) {
    for (let i = 0; i < SELLER_IDENTITY_FIELDS.length; i += 1) {
      for (let j = 0; j < SELLER_IDENTITY_FIELDS.length; j += 1) {
        if (i === j) continue;
        for (const houseForm of forms) {
          for (const thirdForm of forms) {
            const third = THIRD_IDENTITY_VALUES[thirdForm];
            const row = identityRow(amount, 'chit402');
            setIdentityField(row, SELLER_IDENTITY_FIELDS[i], HOUSE_IDENTITY_VALUES[houseForm]);
            setIdentityField(row, SELLER_IDENTITY_FIELDS[j], third.value);
            const seller = must(() => resolveSeller(row));
            if (!showsThirdParty(seller, third)) {
              failures.push(`${amount} ${SELLER_IDENTITY_FIELDS[i].join('.')} = ${houseForm} / ${SELLER_IDENTITY_FIELDS[j].join('.')} = ${thirdForm} -> ${seller.display}`);
            }
          }
        }
      }
    }
  }
  assert.deepStrictEqual(failures, []);
});

test('rows whose identity fields are all house values show Chit402 in every order', () => {
  const forms = ['name', 'address', 'host', 'url'];
  const failures = [];
  for (const amount of ['2000', '40000']) {
    for (const houseForm of forms) {
      for (const reverse of [false, true]) {
        const row = identityRow(amount, 'chit402');
        const fields = reverse ? [...SELLER_IDENTITY_FIELDS].reverse() : SELLER_IDENTITY_FIELDS;
        for (const path of fields) setIdentityField(row, path, HOUSE_IDENTITY_VALUES[houseForm]);
        const seller = must(() => resolveSeller(row));
        if (seller.display !== 'Chit402' || seller.kind !== 'house') {
          failures.push(`${amount} all ${houseForm} reverse=${reverse} -> ${seller.kind} ${seller.display}`);
        }
      }
    }
    for (let shift = 0; shift < forms.length; shift += 1) {
      const row = identityRow(amount, 'chit402');
      SELLER_IDENTITY_FIELDS.forEach((path, index) => {
        setIdentityField(row, path, HOUSE_IDENTITY_VALUES[forms[(index + shift) % forms.length]]);
      });
      const seller = must(() => resolveSeller(row));
      if (seller.display !== 'Chit402' || seller.kind !== 'house') {
        failures.push(`${amount} rotated house forms shift=${shift} -> ${seller.kind} ${seller.display}`);
      }
    }
  }
  assert.deepStrictEqual(failures, []);
});

test('smuggled path values name the parsed host on every house hub', () => {
  const forms = [
    '/\\evil.com',
    '/\\\\evil.com',
    '/\t/evil.com',
    '/\n/evil.com',
    '/\r/evil.com',
  ];
  for (const hub of ['chit402', 'xfuel', 'xfuel-lab']) {
    for (const resource of forms) {
      const row = {
        route: { hub, model: 'receipt' },
        resource,
        payment: { amount: '2000' },
      };
      assert.strictEqual(must(() => isHouseStampFee(row)), false);
      assert.deepStrictEqual(must(() => resolveSeller(row)), namedSeller('domain', 'evil.com'));
    }
  }
});

test('path-only handling stays on resource and endpoint fields', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: 'chit402', model: 'receipt' },
    resource: '/v1/chat/completions',
    payment: { amount: '2000' },
  })), namedSeller('house', 'Chit402'));
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: 'chit402', model: 'receipt' },
    endpoint: '/v1/chat/completions',
    payment: { amount: '2000' },
  })), namedSeller('house', 'Chit402'));
  assert.deepStrictEqual(must(() => resolveSeller({
    route: { hub: 'chit402', model: 'receipt', resource: '/v1/chat/completions' },
    payment: { amount: '2000' },
  })), namedSeller('house', 'Chit402'));
  for (const row of [
    { merchant_domain: '/v1/chat/completions', route: { hub: 'chit402', model: 'receipt' }, payment: { amount: '2000' } },
    { domain: '/v1/chat/completions', payment: { amount: '40000' } },
    { endpoint_host: '/v1/chat/completions', payment: { amount: '40000' } },
    { payment: { amount: '40000', domain: '/v1/chat/completions' } },
  ]) {
    const seller = must(() => resolveSeller(row));
    assert.strictEqual(seller.display === 'Chit402', false);
    assert.strictEqual(seller.kind, 'unknown');
  }
});

test('a house identity always displays Chit402', () => {
  for (const row of [
    { merchant_domain: 'api.chit402.com', payment: { amount: '40000' } },
    { payee: PAYEE, payment: { amount: '40000' } },
    { hub: 'xfuel', payment: { amount: '40000' } },
    { route: { hub: 'xfuel-lab' }, payment: { amount: '40000' } },
    { hub: 'chit', payment: { amount: '40000' } },
    { hub: 'xfuel-lab', payment: { amount: '40000' } },
    { merchant_name: 'XFuel', payment: { amount: '40000' } },
    { merchant_name: 'xfuel-lab', payment: { amount: '40000' } },
    { merchant_name: 'chit', payment: { amount: '40000' } },
    { merchant: 'chit', payment: { amount: '40000' } },
    { seller_name: 'xfuel-lab', payment: { amount: '40000' } },
    { payee: 'XFuel Lab', payment: { amount: '40000' } },
    { payee: 'xfuel-lab', payment: { amount: '40000' } },
    { payee: 'chit', payment: { amount: '40000' } },
  ]) {
    const seller = must(() => resolveSeller(row));
    assert.strictEqual(seller.display, 'Chit402');
    assert.strictEqual(seller.kind, 'house');
    assert.strictEqual(/xfuel/i.test(seller.display), false);
  }
});

test('a top-level payTo is read like the other payee fields', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    payTo: 'shop.example',
    payment: { amount: '40000' },
  })), namedSeller('domain', 'shop.example'));
  assert.strictEqual(must(() => isHouseStampFee({
    route: { hub: 'chit402', model: 'receipt' },
    payee: PAYEE,
    payTo: 'shop.example',
    payment: { amount: '2000' },
  })), false);
});

test('a path-shaped resource does not replace a readable payee name', () => {
  assert.deepStrictEqual(must(() => resolveSeller({
    payee: 'Shop',
    resource: '/shop.example/x',
    payment: { amount: '40000' },
  })), namedSeller('name', 'Shop'));
});

test('formatCapUsd pads a short fractional dollar string to two places', () => {
  assert.strictEqual(must(() => formatCapUsd('1000000')), '$1.00');
  assert.strictEqual(must(() => formatCapUsd('2000000')), '$2.00');
  assert.strictEqual(must(() => formatCapUsd('1100000')), '$1.10');
  assert.strictEqual(must(() => formatCapUsd('10000')), '$0.01');
  assert.strictEqual(must(() => formatCapUsd('0')), '$0.00');
});

test('hub and route.hub pair with other identity fields using exact displays', () => {
  const cases = [
    [{ hub: 'chit402', merchant_name: 'Shop', payment: { amount: '40000' } }, namedSeller('merchant', 'Shop')],
    [{ route: { hub: 'chit402' }, payee: 'Shop', payment: { amount: '40000' } }, namedSeller('name', 'Shop')],
    [{ hub: 'shop.example', merchant_name: 'Chit402', payment: { amount: '40000' } }, namedSeller('domain', 'shop.example')],
    [{ route: { hub: 'shop.example' }, payee: PAYEE, payment: { amount: '40000' } }, namedSeller('domain', 'shop.example')],
    [{ hub: 'openrouter', payment: { amount: '40000' } }, namedSeller('name', 'openrouter')],
    [{ route: { hub: 'theta' }, payment: { amount: '40000' } }, namedSeller('name', 'theta')],
    [{ hub: 'chit', payment: { amount: '40000' } }, namedSeller('house', 'Chit402')],
    [{ route: { hub: 'xfuel-lab' }, payment: { amount: '40000' } }, namedSeller('house', 'Chit402')],
    [{ hub: 'openrouter', merchant_name: 'Chit402', payment: { amount: '40000' } }, namedSeller('house', 'Chit402')],
    [{ evidence: 'collected', hub: 'openrouter', payment: { amount: '40000' } }, namedSeller('house', 'Chit402')],
    [{ evidence: 'collected', route: { hub: 'theta' }, payment: { amount: '40000' } }, namedSeller('house', 'Chit402')],
    [{ evidence: 'collected', hub: 'openrouter', payee: 'Shop', payment: { amount: '40000' } }, namedSeller('name', 'Shop')],
    [{ evidence: 'collected', route: { hub: 'akash' }, merchant_domain: 'shop.example', payment: { amount: '40000' } }, namedSeller('domain', 'shop.example')],
    [{ evidence: 'collected', hub: 'theta', merchant_name: 'xfuel-lab', payment: { amount: '40000' } }, namedSeller('house', 'Chit402')],
    [{ evidence: 'collected', route: { hub: 'akash' }, payee: 'chit', payment: { amount: '40000' } }, namedSeller('house', 'Chit402')],
    [{ evidence: 'foreign_ingest', hub: 'shop.example', payment: { amount: '40000' } }, namedSeller('domain', 'shop.example')],
    [{ evidence: 'foreign_ingest', route: { hub: 'pay.shop.example' }, payment: { amount: '40000' } }, namedSeller('domain', 'pay.shop.example')],
  ];
  for (const [row, expected] of cases) {
    assert.deepStrictEqual(must(() => resolveSeller(row)), expected);
  }
});

test('control characters in path values are not treated as path-only', () => {
  const house = {
    route: { hub: 'chit402', model: 'receipt' },
    payment: { amount: '2000' },
  };
  const unknown = {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  };
  assert.strictEqual('/v\t/evil.com'.indexOf('\t') % 2, 0);
  assert.strictEqual('/\u0001v/evil.com'.indexOf('\u0001') % 2, 1);
  assert.deepStrictEqual(must(() => resolveSeller({
    ...house,
    resource: '/v\t/evil.com',
  })), unknown);
  assert.deepStrictEqual(must(() => resolveSeller({
    ...house,
    resource: '/v1\u0001/evil.com',
  })), unknown);
  assert.deepStrictEqual(must(() => resolveSeller({
    ...house,
    resource: '/\u0001v/evil.com',
  })), unknown);
  assert.deepStrictEqual(must(() => resolveSeller({
    ...house,
    endpoint: '/v\u0001/evil.com',
  })), unknown);
  assert.deepStrictEqual(must(() => resolveSeller({
    ...house,
    resource: '/\t\\evil.com',
  })), namedSeller('domain', 'evil.com'));
  assert.deepStrictEqual(must(() => resolveSeller({
    ...house,
    resource: '/\\\tevil.com',
  })), namedSeller('domain', 'evil.com'));
  assert.strictEqual(must(() => isHouseStampFee({
    ...house,
    resource: '/\\\tevil.com',
  })), false);
});

function liveBookRow(evidence, over = {}) {
  const hideAmount = evidence === 'UNVERIFIED' || evidence === 'ARRIVAL_UNVERIFIED';
  const row = {
    task_id: over.task_id || `live-${evidence || 'none'}`,
    evidence,
    payment: {
      ref: 'base:0xabc',
      rail: 'usdc',
      amount: hideAmount ? null : (over.amount || '40000'),
    },
    collected_at: '2026-12-29T12:00:00.000Z',
    collected: evidence === 'collected' || evidence === 'foreign_ingest',
  };
  if (over.hub || over.model) {
    row.route = {};
    if (over.hub) row.route.hub = over.hub;
    if (over.model) row.route.model = over.model;
  }
  if (over.payee) row.payee = over.payee;
  if (over.sample) row.sample = true;
  if (evidence === 'openrouter_reported') row.source = 'openrouter_broadcast';
  if (evidence === 'RECORDED_BY_SETTLE') {
    row.recorded_by = 'settle';
    row.arrival_status = 'pending';
    row.collected = false;
  }
  if (evidence === 'refund_owed') {
    row.refund_status = 'owed';
    row.collected = false;
  }
  if (evidence === 'ingest_stamp' || evidence === 'board_stamp') row.collected = evidence === 'board_stamp';
  return row;
}

function assertLiveSeller(row, expected) {
  const mapped = must(() => liveEntriesToTreasuryRows([row], 7))[0];
  for (const candidate of [row, mapped]) {
    if (expected.hidden) {
      assert.strictEqual(must(() => sellerLineHidden(candidate)), true);
      assert.deepStrictEqual(must(() => sellerLineModel(candidate)), {
        hidden: true,
        label: '',
        seller: {
          kind: 'unknown',
          name: 'Unknown seller',
          display: 'Unknown seller',
          full: '',
          copyValue: '',
          isAddress: false,
        },
        refundLine: '',
      });
      assert.strictEqual(must(() => refundOwnerLine(candidate)), '');
      assert.strictEqual(must(() => capVsFinalLine(candidate, { dailyCapAtomic: '5000000' })), '');
      assert.strictEqual(must(() => serializeBookMoneyView(candidate, { dailyCapAtomic: '5000000' })), '');
    } else {
      assert.strictEqual(must(() => sellerLineHidden(candidate)), false);
      assert.deepStrictEqual(must(() => resolveSeller(candidate)), expected.seller);
      assert.strictEqual(must(() => sellerLineModel(candidate).hidden), false);
      assert.strictEqual(must(() => sellerLineModel(candidate).label), SELLER_LABEL);
      assert.strictEqual(must(() => sellerLineModel(candidate).seller.display), expected.seller.display);
      assert.strictEqual(must(() => sellerLineModel(candidate).refundLine), expected.refund);
      assert.strictEqual(must(() => refundOwnerLine(candidate)), expected.refund);
      const amount = candidate.payment?.amount;
      const capLine = amount === '2000'
        ? 'Final total: $0.002 (within your $5.00 daily cap)'
        : 'Final total: $0.04 (within your $5.00 daily cap)';
      assert.strictEqual(must(() => capVsFinalLine(candidate, { dailyCapAtomic: '5000000' })), capLine);
      assert.strictEqual(
        must(() => serializeBookMoneyView(candidate, { dailyCapAtomic: '5000000' })),
        [SELLER_LABEL, expected.seller.display, expected.refund, capLine].join('\n'),
      );
    }
  }
}

test('live rowOf-shaped rows resolve the same seller before and after book mapping', () => {
  const house = namedSeller('house', 'Chit402');
  const unknown = {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  };
  const visibleHouse = { seller: house, refund: REFUND_THROUGH_SELLER };
  const cases = [
    [liveBookRow('collected'), visibleHouse],
    [liveBookRow('collected', { hub: 'chit', model: 'chit402/register' }), visibleHouse],
    [liveBookRow('collected', { hub: 'openrouter', model: 'openai/gpt-4.1-mini' }), visibleHouse],
    [liveBookRow('collected', { hub: 'theta', model: 'qwen' }), visibleHouse],
    [liveBookRow('collected', { hub: 'akash', model: 'llama' }), visibleHouse],
    [liveBookRow('collected', { hub: 'openrouter', payee: 'Shop' }), { seller: namedSeller('name', 'Shop'), refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('ingest_stamp', { amount: '2000' }), visibleHouse],
    [liveBookRow('ingest_stamp', { amount: '2000', hub: 'openrouter' }), visibleHouse],
    [liveBookRow('board_stamp', { amount: '2000' }), visibleHouse],
    [liveBookRow('board_stamp', { amount: '2000', hub: 'theta' }), visibleHouse],
    [liveBookRow('refund_owed', { amount: '40000', hub: 'openrouter' }), visibleHouse],
    [liveBookRow('refund_owed', { amount: '2000', hub: 'chit402' }), visibleHouse],
    [liveBookRow('RECORDED_BY_SETTLE', { hub: 'openrouter', model: 'gpt' }), visibleHouse],
    [liveBookRow('collected', { hub: 'openrouter', payee: 'chit' }), visibleHouse],
    [liveBookRow('collected', { hub: 'theta', payee: 'xfuel-lab' }), visibleHouse],
    [liveBookRow('foreign_ingest', { hub: 'api.shop.example', model: 'quote' }), { seller: namedSeller('domain', 'api.shop.example'), refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('foreign_ingest'), { seller: unknown, refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('foreign_ingest', { hub: 'nano' }), { seller: unknown, refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('foreign_ingest', { hub: 'nano', payee: 'Shop' }), { seller: unknown, refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('foreign_ingest', { hub: 'chit402' }), { seller: unknown, refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('foreign_ingest', { hub: 'chit' }), { seller: unknown, refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('foreign_ingest', { payee: 'chit' }), { seller: unknown, refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('foreign_ingest', { payee: 'Shop' }), { seller: namedSeller('name', 'Shop'), refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('openrouter_reported', { hub: 'openrouter', model: 'anthropic/claude-sonnet-4' }), { seller: namedSeller('openrouter', 'OpenRouter'), refund: REFUND_THROUGH_OPENROUTER }],
    [liveBookRow('voucher_channel_unsettled', { hub: 'openrouter' }), { seller: namedSeller('name', 'openrouter'), refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('voucher_channel_swept', { hub: 'theta' }), { seller: namedSeller('name', 'theta'), refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('mpp_tempo_unchecked', { hub: 'akash' }), { seller: namedSeller('name', 'akash'), refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('mpp_tempo_chain_checked', { hub: 'akash' }), { seller: namedSeller('name', 'akash'), refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('mpp_psp_reported', { hub: 'stripe' }), { seller: namedSeller('name', 'stripe'), refund: REFUND_THROUGH_SELLER }],
    [liveBookRow('policy_blocked', { hub: 'chit402' }), { hidden: true }],
    [liveBookRow('inflow_claimed'), { hidden: true }],
    [liveBookRow('inflow_correction'), { hidden: true }],
    [liveBookRow('a2a_escrow'), { hidden: true }],
    [liveBookRow('board_post'), { hidden: true }],
    [liveBookRow('board_comment'), { hidden: true }],
    [liveBookRow('board_ops'), { hidden: true }],
    [liveBookRow('board_bid'), { hidden: true }],
    [liveBookRow('board_pick'), { hidden: true }],
    [liveBookRow('board_close'), { hidden: true }],
    [liveBookRow('UNVERIFIED', { hub: 'stripe', payee: 'Icon shop' }), { hidden: true }],
    [liveBookRow('ARRIVAL_UNVERIFIED', { hub: 'openrouter' }), { hidden: true }],
  ];
  for (const [row, expected] of cases) {
    assertLiveSeller(row, expected);
  }
  const noEvidence = {
    task_id: 'legacy',
    route: { hub: 'openrouter' },
    payment: { amount: '40000' },
  };
  assert.deepStrictEqual(must(() => resolveSeller(noEvidence)), namedSeller('name', 'openrouter'));
  assert.strictEqual(must(() => sellerLineHidden(noEvidence)), false);
  const numericEvidence = {
    task_id: 'numeric',
    evidence: 1,
    route: { hub: 'openrouter' },
    payment: { amount: '40000' },
  };
  assert.deepStrictEqual(must(() => resolveSeller(numericEvidence)), namedSeller('name', 'openrouter'));
  assert.strictEqual(must(() => sellerLineHidden(numericEvidence)), false);
  assert.strictEqual(must(() => sellerLineHidden(null)), false);
  assert.strictEqual(must(() => sellerLineHidden(undefined)), false);
  assert.strictEqual(must(() => sellerLineHidden('policy_blocked')), false);
  assert.strictEqual(must(() => sellerLineHidden({ evidence: 'UNVERIFIED', sample: false, payee: 'Icon shop' })), true);
  assert.deepStrictEqual(must(() => resolveSeller({
    evidence: 'collected',
    merchant_domain: 'shop.ex4mple',
    route: { hub: 'openrouter' },
    payment: { amount: '40000' },
  })), unknown);
  assert.deepStrictEqual(must(() => resolveSeller({
    evidence: 'collected',
    source: 'openrouter_broadcast',
    route: { hub: 'openrouter' },
    payment: { amount: '40000' },
  })), namedSeller('openrouter', 'OpenRouter'));
  assert.strictEqual(must(() => isHouseStampFee({
    hub: 'chit',
    payment: { amount: '2000' },
  })), true);
});

test('sample treasury rows keep their current seller displays', () => {
  const expected = {
    'chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15': 'Chit402',
    'chit-sample-solana-standup-brief': 'Research API',
    'chit-sample-solana-rpc-quote': 'Solana RPC',
    'chit-sample-base-router-call': 'Chit402',
    'chit-sample-base-weekly-refund': 'Chit402',
    'chit-sample-card-design-pack': 'Design shop',
    'chit-sample-card-stock-icons': 'Icon shop',
    'chit-sample-base-eval-run': 'Design shop',
    'chit-sample-solana-archive': 'Archive search',
    'chit-sample-card-print-proof': 'Print shop',
  };
  const rows = must(() => sampleTreasuryEntries(Date.parse('2026-12-29T12:00:00.000Z')));
  assert.strictEqual(rows.length, 10);
  for (const row of rows) {
    assert.strictEqual(row.sample, true);
    assert.strictEqual(must(() => sellerLineHidden(row)), false);
    assert.strictEqual(must(() => resolveSeller(row)).display, expected[row.task_id]);
    assert.strictEqual(must(() => sellerLineModel(row)).hidden, false);
    assert.strictEqual(must(() => refundOwnerLine(row)), REFUND_THROUGH_SELLER);
  }
  const icons = rows.find((row) => row.task_id === 'chit-sample-card-stock-icons');
  assert.strictEqual(icons.evidence, 'UNVERIFIED');
  assert.strictEqual(icons.payee, 'Icon shop');
  assert.strictEqual(must(() => serializeBookMoneyView(icons)).includes('Icon shop'), true);
});

test('a once-computed double-charge lookup flags the same rows as the per-row scan', () => {
  const mixed = [
    chargeRow({ task_id: 'pair-a', collected_at: '2026-12-28T12:00:00.000Z' }),
    chargeRow({ task_id: 'pair-b', collected_at: '2026-12-28T12:00:20.000Z' }),
    chargeRow({ task_id: 'other-seller', payee: 'Icon shop', collected_at: '2026-12-28T12:00:10.000Z' }),
    chargeRow({ task_id: '', collected_at: '2026-12-28T12:00:05.000Z' }),
    { ...chargeRow({ collected_at: '2026-12-28T12:00:08.000Z' }), task_id: undefined },
    chargeRow({ task_id: 'refund', act: 'refund', collected_at: '2026-12-28T12:00:12.000Z' }),
    chargeRow({ task_id: 'late', collected_at: '2026-12-28T12:03:00.000Z' }),
  ];
  const flagged = must(() => doubleChargeIds(mixed));
  const lookedUp = mixed
    .filter((row) => Boolean(row.task_id) && flagged.has(String(row.task_id)))
    .map((row) => String(row.task_id))
    .sort();
  const scanned = mixed
    .filter((row) => must(() => rowHasDoubleChargeFlag(row, mixed)))
    .map((row) => String(row.task_id))
    .sort();
  assert.deepStrictEqual(lookedUp, ['pair-a', 'pair-b']);
  assert.deepStrictEqual(scanned, lookedUp);
  assert.strictEqual(must(() => rowHasDoubleChargeFlag({ task_id: '' }, mixed)), false);
  assert.strictEqual(must(() => rowHasDoubleChargeFlag({ payee: 'Design shop' }, mixed)), false);
  assert.deepStrictEqual(
    idsOf(must(() => doubleChargeIds(mixed, DOUBLE_CHARGE_WINDOW_MS, { maxSteps: 1 }))),
    [],
  );
  const clockRows = [
    chargeRow({ task_id: 'clock-a', collected_at: null }),
    chargeRow({ task_id: 'clock-b', collected_at: null }),
  ];
  const clock = (row) => (row.task_id === 'clock-a' ? 1_000 : 1_500);
  assert.deepStrictEqual(
    idsOf(must(() => doubleChargeIds(clockRows, DOUBLE_CHARGE_WINDOW_MS, { clock }))),
    ['clock-a', 'clock-b'],
  );
  const feed = read('src/components/BookSpendFeed.tsx');
  const drawer = read('src/components/BookDetailDrawer.tsx');
  const book = read('src/pages/Book.tsx');
  assert.strictEqual(feed.includes('useMemo(() => doubleChargeIds(rows), [rows])'), true);
  assert.strictEqual(drawer.includes('useMemo(() => doubleChargeIds(rows), [rows])'), true);
  assert.strictEqual(book.includes('useMemo(() => doubleChargeAlerts(visibleRows), [visibleRows])'), true);
  assert.strictEqual(book.includes('doubleChargeIds(book?.entries)'), true);
  assert.strictEqual(feed.includes('rowHasDoubleChargeFlag'), false);
  assert.strictEqual(drawer.includes('rowHasDoubleChargeFlag'), false);
  assert.strictEqual(book.includes('rowHasDoubleChargeFlag'), false);
});

test('a live UNVERIFIED row with sample true still hides the seller line', () => {
  const live = {
    task_id: 'live-unverified-sample',
    evidence: 'UNVERIFIED',
    sample: true,
    payee: 'Icon shop',
    route: { hub: 'stripe', model: 'card-checkout' },
    payment: { rail: 'stripe', ref: 'stripe:live-icons', amount: null },
    collected: false,
  };
  const mapped = must(() => liveEntriesToTreasuryRows([live], 7))[0];
  const raw = must(() => withoutLiveSample(live));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(mapped, 'sample'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(raw, 'sample'), false);
  assert.strictEqual(must(() => sellerLineHidden(mapped)), true);
  assert.strictEqual(must(() => sellerLineHidden(raw)), true);
  assert.strictEqual(must(() => sellerLineModel(mapped)).hidden, true);
  assert.strictEqual(must(() => sellerLineModel(raw)).hidden, true);
  assert.strictEqual(must(() => refundOwnerLine(mapped)), '');
  assert.strictEqual(must(() => refundOwnerLine(raw)), '');
  assert.strictEqual(must(() => serializeBookMoneyView(mapped)), '');
  assert.strictEqual(must(() => serializeBookMoneyView(raw)), '');
  const book = read('src/pages/Book.tsx');
  assert.strictEqual(book.includes('row={withoutLiveSample(row)}'), true);
  const sampleIcons = must(() => sampleTreasuryEntries(Date.parse('2026-12-29T12:00:00.000Z')))
    .find((row) => row.task_id === 'chit-sample-card-stock-icons');
  assert.strictEqual(sampleIcons.sample, true);
  assert.strictEqual(must(() => sellerLineHidden(sampleIcons)), false);
  assert.strictEqual(must(() => resolveSeller(sampleIcons)).display, 'Icon shop');
});

test('book seller line hides when the model is hidden', () => {
  const line = read('src/components/BookSellerLine.tsx');
  assert.strictEqual(line.includes('if (model.hidden) return null;'), true);
  const feed = read('src/components/BookSpendFeed.tsx');
  const drawer = read('src/components/BookDetailDrawer.tsx');
  const book = read('src/pages/Book.tsx');
  assert.strictEqual(feed.includes('BookSellerLine'), true);
  assert.strictEqual(drawer.includes('BookSellerLine'), true);
  assert.strictEqual(book.includes('BookSellerLine'), true);
  assert.strictEqual(book.includes('book.entries.map'), true);
});
