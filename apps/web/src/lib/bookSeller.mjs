/**
 * Unsigned seller, refund owner, cap vs final total, and double-charge
 * flags for /book. Derived in the UI from fields the book already has.
 * Nothing here is a signed receipt field.
 */
import { formatUsd, resolveRowEvidence } from './agentBookCore.mjs';
import {
  SIDECAR_SELLER_NOTE,
  isSidecarReportedRow,
  sidecarHostOf,
} from './bookSidecar.mjs';

export const HOUSE_SELLER_NAME = 'Chit402';
export const HOUSE_STAMP_ATOMIC = '2000';
export const HOUSE_PAYEE_ADDRESS = '0x23f713411c30bbd9a989c9cbc22eb0b55f7f7334';
export const REFUND_THROUGH_SELLER = 'Refunds go through the seller';
export const REFUND_THROUGH_OPENROUTER = 'Refunds go through OpenRouter under your account billing terms';
export const DOUBLE_CHARGE_FLAG = 'Possible double charge';
export const DOUBLE_CHARGE_WINDOW_MS = 90 * 1000;
export const SELLER_LABEL = 'Seller (from receipt data, not signed)';

const HOUSE_HUBS = new Set(['chit402', 'chit', 'xfuel', 'xfuel-lab']);
const HOUSE_PAYEES = new Set([
  'chit402',
  'chit',
  'xfuel',
  'xfuel-lab',
  'xfuel lab',
  'xfuel lab / chit402',
  HOUSE_PAYEE_ADDRESS,
]);
const HOUSE_PAID_EVIDENCE = new Set([
  'collected',
  'ingest_stamp',
  'board_stamp',
  'refund_owed',
  'RECORDED_BY_SETTLE',
]);
const HIDDEN_SELLER_EVIDENCE = new Set([
  'policy_blocked',
  'inflow_claimed',
  'inflow_correction',
  'a2a_escrow',
  'board_post',
  'board_comment',
  'board_ops',
  'board_bid',
  'board_pick',
  'board_close',
  'UNVERIFIED',
  'ARRIVAL_UNVERIFIED',
]);
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const NANO_ADDRESS = /^(nano|xrb)_[13][13-9a-km-uw-z]{59}$/;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)$/i;
const ATOMIC = /^(0|[1-9][0-9]*)$/;
const CHARGE_EVIDENCE = new Set(['collected', 'foreign_ingest']);

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

function lower(value) {
  return text(value).toLowerCase();
}

export function isPayeeAddress(value) {
  const raw = text(value);
  if (!raw) return false;
  if (EVM_ADDRESS.test(raw)) return true;
  if (NANO_ADDRESS.test(raw.toLowerCase())) return true;
  if (raw.startsWith('0x')) return false;
  return SOLANA_ADDRESS.test(raw) && /[0-9]/.test(raw) && /[A-Za-z]/.test(raw);
}

export function shortenPayeeAddress(value) {
  const raw = text(value);
  if (!raw) return '';
  if (raw.length <= 12) return raw;
  return `${raw.slice(0, 6)}...${raw.slice(-4)}`;
}

const PATH_ONLY_BASE = 'https://path-only.invalid';

function isCleanAsciiPath(raw) {
  if (!raw.startsWith('/') || raw.startsWith('//')) return false;
  if (raw.includes('\\')) return false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function isPathOnly(value) {
  const raw = text(value);
  if (!isCleanAsciiPath(raw)) return false;
  try {
    return new URL(raw, PATH_ONLY_BASE).hostname === 'path-only.invalid';
  } catch {
    return false;
  }
}

function hostFromUrl(value) {
  const raw = text(value);
  if (!raw || isPathOnly(raw)) return '';
  try {
    let url;
    if (raw.startsWith('//')) url = new URL(`https:${raw}`);
    else if (raw.includes('://')) url = new URL(raw);
    else if (raw.startsWith('/')) url = new URL(raw, PATH_ONLY_BASE);
    else url = new URL(`https://${raw}`);
    const host = url.hostname || '';
    return host === 'path-only.invalid' ? '' : host;
  } catch {
    return '';
  }
}

function stripOneTrailingDot(value) {
  const raw = text(value);
  return raw.endsWith('.') ? raw.slice(0, -1) : raw;
}

function domainOf(value) {
  const raw = stripOneTrailingDot(value);
  if (!raw) return '';
  if (DOMAIN.test(raw)) return raw.toLowerCase();
  const host = stripOneTrailingDot(hostFromUrl(value));
  if (host && DOMAIN.test(host)) return host.toLowerCase();
  return '';
}

function firstText(values) {
  for (const value of values) {
    const raw = text(value);
    if (raw) return raw;
  }
  return '';
}

function paymentOf(row) {
  return isPlainObject(row?.payment) ? row.payment : {};
}

function routeOf(row) {
  return isPlainObject(row?.route) ? row.route : {};
}

function payeeFieldsOf(row) {
  return [
    row?.payee,
    row?.pay_to,
    row?.payTo,
    paymentOf(row).payee,
    paymentOf(row).payTo,
    paymentOf(row).pay_to,
  ];
}

function isHouseHost(host) {
  const raw = lower(stripOneTrailingDot(host));
  return raw === 'chit402.com' || raw.endsWith('.chit402.com');
}

function isHouseLabel(value) {
  const raw = text(value);
  if (!raw) return false;
  const key = lower(raw);
  if (HOUSE_PAYEES.has(key) || key === lower(HOUSE_SELLER_NAME)) return true;
  if (isPayeeAddress(raw) && key === HOUSE_PAYEE_ADDRESS) return true;
  const host = domainOf(raw);
  return Boolean(host && isHouseHost(host));
}

function nameIdentityFieldsOf(row) {
  return [
    row?.merchant_name,
    row?.merchant,
    row?.seller_name,
    row?.seller,
    paymentOf(row).merchant_name,
    paymentOf(row).merchant,
  ];
}

function hubIdentityFieldsOf(row) {
  return [routeOf(row).hub, row?.hub];
}

function isReadableIdentityName(value) {
  const raw = text(value);
  return /^[A-Z][A-Za-z0-9]*(?: [A-Za-z0-9]+)*$/.test(raw);
}

function classifyIdentityValue(value, role) {
  const raw = text(value);
  if (!raw) return { status: 'absent', raw: '' };
  if (role === 'path' && isPathOnly(raw)) return { status: 'absent', raw: '' };
  if (isHouseLabel(raw)) {
    return {
      status: 'house',
      raw,
      host: domainOf(raw),
      address: isPayeeAddress(raw) ? raw : '',
    };
  }
  const host = domainOf(raw);
  if (host) return { status: 'third', form: 'host', raw, host };
  if (isPayeeAddress(raw)) return { status: 'third', form: 'address', raw };
  if ((role === 'host' || role === 'path') && !isReadableIdentityName(raw)) return { status: 'unparsed', raw };
  return { status: 'third', form: 'name', raw };
}

function classifyHubValue(value) {
  const raw = text(value);
  if (!raw) return { status: 'absent', raw: '' };
  if (HOUSE_HUBS.has(lower(raw)) || isHouseLabel(raw)) {
    return { status: 'house', raw, host: domainOf(raw), address: '' };
  }
  const host = domainOf(raw);
  if (host) return { status: 'third', form: 'host', raw, host };
  return { status: 'absent', raw: '' };
}

function identityEntriesOf(row, options = {}) {
  const entries = [];
  for (const value of nameIdentityFieldsOf(row)) {
    entries.push({ role: 'name', ...classifyIdentityValue(value, 'name') });
  }
  for (const value of [
    row?.merchant_domain,
    row?.domain,
    row?.endpoint_host,
    paymentOf(row).domain,
  ]) {
    entries.push({ role: 'host', ...classifyIdentityValue(value, 'host') });
  }
  if (options.includeHub !== false) {
    for (const value of hubIdentityFieldsOf(row)) {
      entries.push({ role: 'hub', ...classifyHubValue(value) });
    }
  }
  for (const value of [row?.endpoint, routeOf(row).resource, row?.resource]) {
    entries.push({ role: 'path', ...classifyIdentityValue(value, 'path') });
  }
  for (const value of payeeFieldsOf(row)) {
    entries.push({ role: 'payee', ...classifyIdentityValue(value, 'payee') });
  }
  return entries.filter((entry) => entry.status !== 'absent');
}

function explicitEvidenceOf(row) {
  return typeof row.evidence === 'string' ? row.evidence : '';
}

function isSampleTreasuryRow(row) {
  return row.sample === true;
}

export function sellerLineHidden(row) {
  if (!row || typeof row !== 'object') return false;
  if (isSampleTreasuryRow(row)) return false;
  return HIDDEN_SELLER_EVIDENCE.has(explicitEvidenceOf(row));
}

function thirdPartySellerOf(entries) {
  const merchant = entries.find((entry) => entry.status === 'third' && entry.form === 'name' && entry.role === 'name');
  if (merchant) {
    return {
      kind: 'merchant',
      name: merchant.raw,
      display: merchant.raw,
      full: merchant.raw,
      copyValue: merchant.raw,
      isAddress: false,
    };
  }
  const host = entries.find((entry) => entry.status === 'third' && entry.form === 'host');
  if (host) {
    return {
      kind: 'domain',
      name: host.host,
      display: host.host,
      full: host.host,
      copyValue: host.host,
      isAddress: false,
    };
  }
  const named = entries.find((entry) => entry.status === 'third' && entry.form === 'name');
  if (named) {
    return {
      kind: 'name',
      name: named.raw,
      display: named.raw,
      full: named.raw,
      copyValue: named.raw,
      isAddress: false,
    };
  }
  const address = entries.find((entry) => entry.status === 'third' && entry.form === 'address');
  if (!address) return null;
  return {
    kind: 'address',
    name: address.raw,
    display: shortenPayeeAddress(address.raw),
    full: address.raw,
    copyValue: address.raw,
    isAddress: true,
  };
}

export function isOpenRouterBroadcastRow(row) {
  if (!row || typeof row !== 'object') return false;
  const evidence = lower(row.evidence);
  const source = lower(row.source);
  const kind = lower(row.kind || row.job_kind);
  if (evidence === 'openrouter_reported') return true;
  if (source === 'openrouter_broadcast') return true;
  if (kind === 'openrouter_broadcast') return true;
  return false;
}

export function isHouseStampFee(row) {
  if (!row || typeof row !== 'object') return false;
  if (isOpenRouterBroadcastRow(row)) return false;
  const amount = text(paymentOf(row).amount ?? row.amount);
  if (amount !== HOUSE_STAMP_ATOMIC) return false;
  const entries = identityEntriesOf(row);
  if (entries.some((entry) => entry.status === 'third' || entry.status === 'unparsed')) return false;
  const payeeRaw = firstText(payeeFieldsOf(row));
  if (payeeRaw && isHouseLabel(payeeRaw)) return true;
  const hub = lower(routeOf(row).hub || row.hub);
  const model = lower(routeOf(row).model || row.model);
  if (HOUSE_HUBS.has(hub) && (!payeeRaw || isHouseLabel(payeeRaw))) return true;
  if (model === 'receipt' && (!hub || HOUSE_HUBS.has(hub)) && (!payeeRaw || isHouseLabel(payeeRaw))) return true;
  return false;
}

function houseSeller() {
  return {
    kind: 'house',
    name: HOUSE_SELLER_NAME,
    display: HOUSE_SELLER_NAME,
    full: HOUSE_SELLER_NAME,
    copyValue: HOUSE_SELLER_NAME,
    isAddress: false,
  };
}

function namedHubOf(row) {
  for (const value of [routeOf(row).hub, row?.hub]) {
    const raw = text(value);
    if (!raw) continue;
    if (isPayeeAddress(raw) || domainOf(raw) || HOUSE_HUBS.has(lower(raw)) || isHouseLabel(raw)) continue;
    return raw;
  }
  return '';
}

function sellerFromIdentity(row, options = {}) {
  const entries = identityEntriesOf(row, options);
  const third = thirdPartySellerOf(entries);
  if (third) return third;
  if (entries.some(function (entry) { return entry.status === 'unparsed'; })) return unknownSeller();
  if (options.housePaid === true) return houseSeller();
  if (entries.some(function (entry) { return entry.status === 'house'; })) return houseSeller();
  const hub = namedHubOf(row);
  if (hub) {
    return {
      kind: 'name',
      name: hub,
      display: hub,
      full: hub,
      copyValue: hub,
      isAddress: false,
    };
  }
  return unknownSeller();
}

function resolveForeignIngestSeller(row) {
  const hub = lower(routeOf(row).hub || row.hub);
  if (hub === 'nano') return unknownSeller();
  const seller = sellerFromIdentity(row);
  if (seller.kind === 'house') return unknownSeller();
  return seller;
}

function resolveHousePaidSeller(row) {
  return sellerFromIdentity(row, { includeHub: false, housePaid: true });
}

function unknownSeller() {
  return {
    kind: 'unknown',
    name: 'Unknown seller',
    display: 'Unknown seller',
    full: '',
    copyValue: '',
    isAddress: false,
  };
}

export function resolveSeller(row) {
  if (!row || typeof row !== 'object') return unknownSeller();
  if (isSidecarReportedRow(row)) {
    const host = sidecarHostOf(row);
    if (!host) return unknownSeller();
    return {
      kind: 'domain',
      name: host,
      display: host,
      full: host,
      copyValue: host,
      isAddress: false,
    };
  }
  if (isOpenRouterBroadcastRow(row)) {
    return {
      kind: 'openrouter',
      name: 'OpenRouter',
      display: 'OpenRouter',
      full: 'OpenRouter',
      copyValue: 'OpenRouter',
      isAddress: false,
    };
  }
  const evidence = explicitEvidenceOf(row);
  if (evidence === 'foreign_ingest') return resolveForeignIngestSeller(row);
  if (isHouseStampFee(row)) return houseSeller();
  if (HOUSE_PAID_EVIDENCE.has(evidence)) return resolveHousePaidSeller(row);
  return sellerFromIdentity(row);
}

export function sellerMatchKey(row) {
  const seller = resolveSeller(row);
  if (seller.kind === 'unknown') return '';
  if (seller.kind === 'address') return `addr:${seller.full.toLowerCase()}`;
  return `name:${seller.name.toLowerCase()}`;
}

export function refundOwnerLine(row) {
  if (sellerLineHidden(row)) return '';
  if (isSidecarReportedRow(row)) return '';
  if (isOpenRouterBroadcastRow(row)) return REFUND_THROUGH_OPENROUTER;
  return REFUND_THROUGH_SELLER;
}

export function sellerLineModel(row) {
  if (sellerLineHidden(row)) {
    return {
      hidden: true,
      label: '',
      seller: unknownSeller(),
      refundLine: '',
    };
  }
  const seller = resolveSeller(row);
  const model = {
    hidden: false,
    label: SELLER_LABEL,
    seller,
    refundLine: refundOwnerLine(row),
  };
  if (isSidecarReportedRow(row)) model.sidecarNote = SIDECAR_SELLER_NOTE;
  return model;
}

function atomicOf(value) {
  const raw = text(value);
  if (!raw || !ATOMIC.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

export function formatCapUsd(atomic) {
  const n = atomicOf(atomic);
  if (n == null) return '';
  if (n === 0n) return '$0.00';
  const whole = n / 1_000_000n;
  const frac = n % 1_000_000n;
  let fracStr = frac.toString().padStart(6, '0').replace(/0+$/, '');
  if (fracStr.length < 2) fracStr = fracStr.padEnd(2, '0');
  return `$${whole.toString()}.${fracStr}`;
}

function authorizedMaxOf(row) {
  return firstText([
    row?.max_amount,
    row?.authorized_max,
    row?.authorized_amount,
    paymentOf(row).max_amount,
    paymentOf(row).authorized_max,
  ]);
}

function dailyCapOf(caps) {
  if (!isPlainObject(caps)) return '';
  return firstText([
    caps.dailyCapAtomic,
    caps.daily_cap,
    isPlainObject(caps.daily_cap) ? caps.daily_cap.limit : '',
    caps.policy?.daily_cap?.limit,
  ]);
}

function hourlyCapOf(caps) {
  if (!isPlainObject(caps)) return '';
  return firstText([
    caps.hourlyCapAtomic,
    caps.hourly_cap,
    isPlainObject(caps.hourly_cap) ? caps.hourly_cap.limit : '',
    caps.policy?.hourly_cap?.limit,
  ]);
}

function spendCapOf(caps, row) {
  if (isPlainObject(caps)) {
    const agentId = text(row?.agent_id);
    if (agentId && isPlainObject(caps.agentCaps) && caps.agentCaps[agentId] != null) {
      const agentCap = text(caps.agentCaps[agentId]);
      if (agentCap) return agentCap;
    }
    const bookCap = firstText([caps.bookCapAtomic, caps.cap, caps.spendCapAtomic]);
    if (bookCap) return bookCap;
  }
  return firstText([row?.cap_atomic, row?.spend_cap]);
}

function amountHidden(row) {
  const evidence = resolveRowEvidence(row);
  return evidence === 'policy_blocked'
    || evidence === 'UNVERIFIED'
    || evidence === 'ARRIVAL_UNVERIFIED';
}

function capRelation(amountAtomic, capAtomic, withinLabel, aboveLabel) {
  const amount = atomicOf(amountAtomic);
  const cap = atomicOf(capAtomic);
  if (amount == null || cap == null || cap <= 0n) return '';
  return amount <= cap ? withinLabel : aboveLabel;
}

export function capVsFinalLine(row, caps = null, options = {}) {
  if (options.publicPage === true) return '';
  if (!row || typeof row !== 'object') return '';
  if (sellerLineHidden(row)) return '';
  if (amountHidden(row)) return '';
  const amount = text(paymentOf(row).amount ?? row.amount);
  if (!amount || atomicOf(amount) == null) return '';
  const finalTotal = formatUsd(amount);
  const authorized = authorizedMaxOf(row);
  if (authorized && atomicOf(authorized) != null && atomicOf(authorized) > 0n) {
    return capRelation(
      amount,
      authorized,
      `Final total: ${finalTotal} (authorized up to ${formatCapUsd(authorized)})`,
      `Final total: ${finalTotal} (above the ${formatCapUsd(authorized)} authorized max)`,
    );
  }
  const daily = dailyCapOf(caps);
  if (daily && atomicOf(daily) != null && atomicOf(daily) > 0n) {
    return capRelation(
      amount,
      daily,
      `Final total: ${finalTotal} (within your ${formatCapUsd(daily)} daily cap)`,
      `Final total: ${finalTotal} (above your ${formatCapUsd(daily)} daily cap)`,
    );
  }
  const hourly = hourlyCapOf(caps);
  if (hourly && atomicOf(hourly) != null && atomicOf(hourly) > 0n) {
    return capRelation(
      amount,
      hourly,
      `Final total: ${finalTotal} (within your ${formatCapUsd(hourly)} hourly cap)`,
      `Final total: ${finalTotal} (above your ${formatCapUsd(hourly)} hourly cap)`,
    );
  }
  const spend = spendCapOf(caps, row);
  if (spend && atomicOf(spend) != null && atomicOf(spend) > 0n) {
    return capRelation(
      amount,
      spend,
      `Final total: ${finalTotal} (within your ${formatCapUsd(spend)} cap)`,
      `Final total: ${finalTotal} (above your ${formatCapUsd(spend)} cap)`,
    );
  }
  return '';
}

export function publicReceiptOmitsPrivateMoney(markup) {
  const src = String(markup || '');
  if (/Final total:/.test(src)) return false;
  if (/authorized up to/.test(src)) return false;
  if (/daily cap/.test(src)) return false;
  if (/hourly cap/.test(src)) return false;
  if (/remaining budget/i.test(src)) return false;
  if (/\bpi_[A-Za-z0-9]+/.test(src)) return false;
  if (/dispute state/i.test(src)) return false;
  return true;
}

export function serializeBookMoneyView(row, caps = null, options = {}) {
  if (sellerLineHidden(row)) return '';
  const model = sellerLineModel(row);
  const capLine = isSidecarReportedRow(row) ? '' : capVsFinalLine(row, caps, options);
  return [model.label, model.seller.display, model.sidecarNote, model.refundLine, capLine].filter(Boolean).join('\n');
}

function normalizeToken(value) {
  let raw = lower(value);
  if (raw.startsWith('0x')) raw = raw.slice(2);
  return raw;
}

function nonceOf(row) {
  return normalizeToken(firstText([
    row?.nonce,
    row?.auth_nonce,
    row?.payment_nonce,
    paymentOf(row).nonce,
    paymentOf(row).auth_nonce,
    paymentOf(row).payment_nonce,
  ]));
}

function intentOf(row) {
  return normalizeToken(firstText([
    row?.intent_id,
    paymentOf(row).intent_id,
    row?.payment_intent,
    paymentOf(row).payment_intent,
  ]));
}

function paymentRefOf(row) {
  return normalizeToken(firstText([
    paymentOf(row).ref,
    row?.payment_ref,
    row?.tx,
    row?.tx_hash,
    paymentOf(row).tx,
    paymentOf(row).tx_hash,
  ]));
}

function chargeMatchKey(row) {
  const nonce = nonceOf(row);
  if (nonce) return `nonce:${nonce}`;
  const intent = intentOf(row);
  if (intent) return `intent:${intent}`;
  const ref = paymentRefOf(row);
  if (ref) return `ref:${ref}`;
  return '';
}

function rowTimeMs(row, clock) {
  const raw = text(row?.collected_at);
  if (raw) {
    const ts = Date.parse(raw);
    if (Number.isFinite(ts)) return ts;
  }
  if (typeof clock === 'function') {
    const ts = clock(row);
    return Number.isFinite(ts) ? ts : null;
  }
  return null;
}

function parentRefOf(row) {
  return text(row?.parent_ref || row?.parent_task_id);
}

function isDelegatedPair(left, right) {
  const leftId = text(left?.task_id);
  const rightId = text(right?.task_id);
  const leftParent = parentRefOf(left);
  const rightParent = parentRefOf(right);
  if (leftParent && rightId && leftParent === rightId) return true;
  if (rightParent && leftId && rightParent === leftId) return true;
  return false;
}

function isChargeRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.act === 'refund' || row.evidence === 'refund_owed' || row.event === 'refund_owed') return false;
  if (row.idempotent_replay === true || text(row.replay_of)) return false;
  const evidence = resolveRowEvidence(row);
  if (
    evidence === 'policy_blocked'
    || evidence === 'UNVERIFIED'
    || evidence === 'ARRIVAL_UNVERIFIED'
    || evidence === 'RECORDED_BY_SETTLE'
    || evidence === 'inflow_claimed'
    || evidence === 'openrouter_reported'
  ) {
    return false;
  }
  if (row.collected === false) return false;
  const rawEvidence = text(row.evidence);
  if (rawEvidence && !CHARGE_EVIDENCE.has(rawEvidence) && row.collected !== true) return false;
  const amount = text(paymentOf(row).amount ?? row.amount);
  return Boolean(amount && atomicOf(amount) != null && atomicOf(amount) > 0n);
}

export function doubleChargeIds(rows, windowMs = DOUBLE_CHARGE_WINDOW_MS, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const flagged = new Set();
  const span = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : DOUBLE_CHARGE_WINDOW_MS;
  const clock = typeof options?.clock === 'function' ? options.clock : null;
  const limit = list.length;
  const fallbackSteps = (limit * (limit + 1)) + 1;
  const maxSteps = Number.isFinite(options?.maxSteps) && options.maxSteps > 0
    ? options.maxSteps
    : fallbackSteps;
  const prepared = list.map((row) => {
    if (!isChargeRow(row) || !row.task_id) return null;
    return {
      row,
      key: sellerMatchKey(row),
      amount: text(paymentOf(row).amount ?? row.amount),
      match: chargeMatchKey(row),
      time: rowTimeMs(row, clock),
    };
  });
  let steps = 0;
  for (let i = 0; i < limit; i += 1) {
    steps += 1;
    if (steps > maxSteps) break;
    const left = prepared[i];
    if (!left || !left.key || !left.match || left.time == null) continue;
    for (let j = i + 1; j < limit; j += 1) {
      steps += 1;
      if (steps > maxSteps) break;
      const right = prepared[j];
      if (!right) continue;
      if (isDelegatedPair(left.row, right.row)) continue;
      if (!right.key || right.key !== left.key) continue;
      if (right.amount !== left.amount) continue;
      if (right.match !== left.match) continue;
      if (right.time == null) continue;
      if (Math.abs(right.time - left.time) > span) continue;
      flagged.add(String(left.row.task_id));
      flagged.add(String(right.row.task_id));
    }
  }
  return flagged;
}

export function rowHasDoubleChargeFlag(row, rows, windowMs = DOUBLE_CHARGE_WINDOW_MS) {
  if (!row?.task_id) return false;
  return doubleChargeIds(rows, windowMs).has(String(row.task_id));
}

export function doubleChargeAlerts(rows, windowMs = DOUBLE_CHARGE_WINDOW_MS) {
  const ids = doubleChargeIds(rows, windowMs);
  if (ids.size === 0) return [];
  if (ids.size === 2) return ['2 receipts look like a double charge.'];
  return [`${ids.size} receipts look like a double charge.`];
}
