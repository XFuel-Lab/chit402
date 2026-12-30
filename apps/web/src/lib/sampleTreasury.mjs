/**
 * Sample Treasury for /book. Interactive preview data, never live money.
 * Cap edits and pause toggles stay in the browser.
 */
import { BOOK_EVIDENCE, formatUsd, resolveRowEvidence } from './agentBookCore.mjs';

const LIVE_RECEIPT_TASK_ID = 'chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15';
const LIVE_RECEIPT_AMOUNT_ATOMIC = '2000';
const LIVE_RECEIPT_PAYMENT_REF = 'base:0x731e…116f';
/** inclusion.leaf_hash on the public receipt for LIVE_RECEIPT_TASK_ID. */
export const LIVE_RECEIPT_LEAF_HASH = 'dbb7229f29b2fafc9bd4699dea8c8dcdac226e26ddad948d9312a0d12d99a006';

export const SAMPLE_TREASURY_BANNER = 'Viewing sample treasury';
export const SAMPLE_TREASURY_NOTE = 'Sample treasury. Not live money.';
export const SAMPLE_PACK_NOTE = 'Sample Accountant Pack. Not live money.';
export { LIVE_RECEIPT_TASK_ID };

export const SAMPLE_ROOT_CAP_ATOMIC = '250000000';

/** Sample-only rows the /book pack generator ships. The checker matches these exactly. */
export const SHIPPED_SAMPLE_ROWS = [
  { id: 'sample-solana-standup-brief', packId: 'sample-solana-standup-brief', taskId: 'chit-sample-solana-standup-brief', seller: 'Research API', amountAtomic: '4200000' },
  { id: 'sample-solana-rpc-quote', packId: 'sample-solana-rpc-quote', taskId: 'chit-sample-solana-rpc-quote', seller: 'Solana RPC', amountAtomic: '1800000' },
  { id: 'sample-base-router-call', packId: 'sample-base-router-call', taskId: 'chit-sample-base-router-call', seller: 'Chit402', amountAtomic: '2000' },
  { id: 'sample-base-weekly-refund', packId: '', taskId: 'chit-sample-base-weekly-refund', seller: 'Chit402', amountAtomic: '0' },
  { id: 'sample-card-design-pack', packId: '', taskId: 'chit-sample-card-design-pack', seller: 'Design shop', amountAtomic: '12500000' },
  { id: 'sample-card-stock-icons', packId: '', taskId: 'chit-sample-card-stock-icons', seller: 'Icon shop', amountAtomic: '6400000' },
  { id: 'sample-base-eval-run', packId: '', taskId: 'chit-sample-base-eval-run', seller: 'Design shop', amountAtomic: '8600000' },
  { id: 'sample-solana-archive', packId: 'sample-solana-archive', taskId: 'chit-sample-solana-archive', seller: 'Archive search', amountAtomic: '9500000' },
  { id: 'sample-card-print-proof', packId: '', taskId: 'chit-sample-card-print-proof', seller: 'Print shop', amountAtomic: '7200000' },
];

export const SHIPPED_SAMPLE_LIVE_ROW = {
  id: '3155b7d8',
  packId: '3155b7d8',
  taskId: LIVE_RECEIPT_TASK_ID,
  seller: 'Chit402',
  amountAtomic: LIVE_RECEIPT_AMOUNT_ATOMIC,
  leaf: LIVE_RECEIPT_LEAF_HASH.slice(0, 16),
};

function shippedSample(id) {
  const row = SHIPPED_SAMPLE_ROWS.find((item) => item.id === id);
  if (!row) throw new Error(`missing shipped sample row ${id}`);
  return row;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const SAMPLE_AGENTS = [
  {
    id: 'agent-a',
    name: 'Coordinator',
    agentId: 'A',
    rail: 'base',
    capAtomic: '80000000',
    paused: false,
    parentId: null,
    role: 'coordinator',
  },
  {
    id: 'agent-b',
    name: 'Research specialist',
    agentId: 'B',
    rail: 'solana',
    capAtomic: '18000000',
    paused: false,
    parentId: 'agent-a',
    role: 'specialist',
  },
  {
    id: 'agent-c',
    name: 'Design buyer',
    agentId: 'C',
    rail: 'stripe',
    capAtomic: '40000000',
    paused: true,
    parentId: 'agent-a',
    role: 'specialist',
  },
];

function isoAgo(now, ms) {
  return new Date(now - ms).toISOString();
}

/**
 * Sample spend rows. One live public receipt id is included so Verify
 * can open a real receipt. Other ids are sample-only.
 */
export function sampleTreasuryEntries(now = Date.now()) {
  return [
    {
      task_id: SHIPPED_SAMPLE_LIVE_ROW.taskId,
      agent_id: 'agent-a',
      agent_name: 'Coordinator',
      parent_agent_id: null,
      what_bought: 'Paid Chit402 receipt for $0.002 USDC on Base',
      evidence: 'collected',
      collected: true,
      collected_at: isoAgo(now, 2 * HOUR),
      route: { hub: 'chit402', model: 'receipt' },
      payment: { rail: 'base', ref: LIVE_RECEIPT_PAYMENT_REF, amount: SHIPPED_SAMPLE_LIVE_ROW.amountAtomic },
      payee: SHIPPED_SAMPLE_LIVE_ROW.seller,
      row_hash: LIVE_RECEIPT_LEAF_HASH,
      lineage: [
        { agent_id: 'agent-a', name: 'Coordinator', amount: LIVE_RECEIPT_AMOUNT_ATOMIC, rail: 'base', verified: true },
      ],
    },
    {
      task_id: shippedSample('sample-solana-standup-brief').taskId,
      agent_id: 'agent-b',
      agent_name: 'Research specialist',
      parent_agent_id: 'agent-a',
      what_bought: 'Monday standup research brief',
      evidence: 'collected',
      collected: true,
      collected_at: isoAgo(now, 3 * HOUR),
      route: { hub: 'akash-network', model: 'llama' },
      payment: { rail: 'solana', ref: 'solana:sample-research-brief', amount: shippedSample('sample-solana-standup-brief').amountAtomic },
      payee: shippedSample('sample-solana-standup-brief').seller,
      lineage: [
        { agent_id: 'agent-a', name: 'Coordinator', amount: '4200000', rail: 'base', verified: true },
        { agent_id: 'agent-b', name: 'Research specialist', amount: '4200000', rail: 'solana', verified: true },
      ],
    },
    {
      task_id: shippedSample('sample-solana-rpc-quote').taskId,
      agent_id: 'agent-b',
      agent_name: 'Research specialist',
      parent_agent_id: 'agent-a',
      what_bought: 'Solana settlement quote check',
      evidence: 'collected',
      collected: true,
      collected_at: isoAgo(now, 8 * HOUR),
      route: { hub: 'solana-rpc', model: 'quote' },
      payment: { rail: 'solana', ref: 'solana:sample-rpc-quote', amount: shippedSample('sample-solana-rpc-quote').amountAtomic },
      payee: shippedSample('sample-solana-rpc-quote').seller,
      lineage: [
        { agent_id: 'agent-a', name: 'Coordinator', amount: '1800000', rail: 'base', verified: true },
        { agent_id: 'agent-b', name: 'Research specialist', amount: '1800000', rail: 'solana', verified: true },
      ],
    },
    {
      task_id: shippedSample('sample-base-router-call').taskId,
      agent_id: 'agent-a',
      agent_name: 'Coordinator',
      parent_agent_id: null,
      what_bought: 'Paid model call for the weekly plan',
      evidence: 'collected',
      collected: true,
      collected_at: isoAgo(now, 20 * HOUR),
      route: { hub: 'chit402', model: 'theta/qwen3_8_flash' },
      payment: { rail: 'base', ref: 'base:sample-weekly-plan', amount: shippedSample('sample-base-router-call').amountAtomic },
      payee: shippedSample('sample-base-router-call').seller,
      refund_status: 'owed',
      linked_refund_id: 'chit-sample-base-weekly-refund',
      refund: { refund_status: 'owed', amount: '2000', payment_ref: 'base:sample-weekly-plan' },
      lineage: [
        { agent_id: 'agent-a', name: 'Coordinator', amount: '2000', rail: 'base', verified: true },
      ],
    },
    {
      task_id: shippedSample('sample-base-weekly-refund').taskId,
      agent_id: 'agent-a',
      agent_name: 'Coordinator',
      parent_agent_id: null,
      parent_ref: 'chit-sample-base-router-call',
      act: 'refund',
      what_bought: 'Refund for the weekly plan call',
      evidence: 'refund_owed',
      collected: false,
      collected_at: isoAgo(now, 19 * HOUR),
      route: { hub: 'chit402', model: 'theta/qwen3_8_flash' },
      payment: { rail: 'base', ref: 'base:sample-weekly-refund', amount: shippedSample('sample-base-weekly-refund').amountAtomic },
      payee: shippedSample('sample-base-weekly-refund').seller,
      refund_status: 'owed',
      lineage: [
        { agent_id: 'agent-a', name: 'Coordinator', amount: '0', rail: 'base', verified: false },
      ],
    },
    {
      task_id: shippedSample('sample-card-design-pack').taskId,
      agent_id: 'agent-c',
      agent_name: 'Design buyer',
      parent_agent_id: 'agent-a',
      what_bought: 'Design asset pack for the launch page',
      evidence: 'collected',
      collected: true,
      collected_at: isoAgo(now, 2 * DAY),
      route: { hub: 'stripe', model: 'card-checkout' },
      payment: { rail: 'stripe', ref: 'stripe:sample-design-pack', amount: shippedSample('sample-card-design-pack').amountAtomic },
      payee: shippedSample('sample-card-design-pack').seller,
      lineage: [
        { agent_id: 'agent-a', name: 'Coordinator', amount: '12500000', rail: 'base', verified: true },
        { agent_id: 'agent-c', name: 'Design buyer', amount: '12500000', rail: 'stripe', verified: true },
      ],
    },
    {
      task_id: shippedSample('sample-card-stock-icons').taskId,
      agent_id: 'agent-c',
      agent_name: 'Design buyer',
      parent_agent_id: 'agent-a',
      what_bought: 'Icon set for the agent shop',
      evidence: 'UNVERIFIED',
      collected: false,
      collected_at: isoAgo(now, 3 * DAY),
      route: { hub: 'stripe', model: 'card-checkout' },
      payment: { rail: 'stripe', ref: 'stripe:sample-icons', amount: shippedSample('sample-card-stock-icons').amountAtomic },
      payee: shippedSample('sample-card-stock-icons').seller,
      lineage: [
        { agent_id: 'agent-a', name: 'Coordinator', amount: '6400000', rail: 'base', verified: false },
        { agent_id: 'agent-c', name: 'Design buyer', amount: '6400000', rail: 'stripe', verified: false },
      ],
    },
    {
      task_id: shippedSample('sample-base-eval-run').taskId,
      agent_id: 'agent-c',
      agent_name: 'Design buyer',
      parent_agent_id: 'agent-b',
      what_bought: 'Launch page check after research handoff',
      evidence: 'collected',
      collected: true,
      collected_at: isoAgo(now, 5 * DAY),
      route: { hub: 'chit402', model: 'eval' },
      payment: { rail: 'stripe', ref: 'stripe:sample-handoff-check', amount: shippedSample('sample-base-eval-run').amountAtomic },
      payee: shippedSample('sample-base-eval-run').seller,
      lineage: [
        { agent_id: 'agent-a', name: 'Coordinator', amount: '8600000', rail: 'base', verified: true },
        { agent_id: 'agent-b', name: 'Research specialist', amount: '8600000', rail: 'solana', verified: true },
        { agent_id: 'agent-c', name: 'Design buyer', amount: '8600000', rail: 'stripe', verified: true },
      ],
    },
    {
      task_id: shippedSample('sample-solana-archive').taskId,
      agent_id: 'agent-b',
      agent_name: 'Research specialist',
      parent_agent_id: 'agent-a',
      what_bought: 'Archive search for last quarter notes',
      evidence: 'collected',
      collected: true,
      collected_at: isoAgo(now, 12 * DAY),
      route: { hub: 'archive', model: 'search' },
      payment: { rail: 'solana', ref: 'solana:sample-archive', amount: shippedSample('sample-solana-archive').amountAtomic },
      payee: shippedSample('sample-solana-archive').seller,
      lineage: [
        { agent_id: 'agent-a', name: 'Coordinator', amount: '9500000', rail: 'base', verified: true },
        { agent_id: 'agent-b', name: 'Research specialist', amount: '9500000', rail: 'solana', verified: true },
      ],
    },
    {
      task_id: shippedSample('sample-card-print-proof').taskId,
      agent_id: 'agent-c',
      agent_name: 'Design buyer',
      parent_agent_id: 'agent-a',
      what_bought: 'Print proof for the investor one-pager',
      evidence: 'collected',
      collected: true,
      collected_at: isoAgo(now, 22 * DAY),
      route: { hub: 'stripe', model: 'card-checkout' },
      payment: { rail: 'stripe', ref: 'stripe:sample-print-proof', amount: shippedSample('sample-card-print-proof').amountAtomic },
      payee: shippedSample('sample-card-print-proof').seller,
      lineage: [
        { agent_id: 'agent-a', name: 'Coordinator', amount: '7200000', rail: 'base', verified: true },
        { agent_id: 'agent-c', name: 'Design buyer', amount: '7200000', rail: 'stripe', verified: true },
      ],
    },
  ].map((row) => ({ ...row, sample: true }));
}

export function railLabel(rail) {
  const key = String(rail || '').toLowerCase();
  if (key === 'base' || key === 'usdc' || key === 'eip155:8453') return 'Base';
  if (key === 'solana' || key === 'sol') return 'Solana';
  if (key === 'stripe' || key === 'card' || key === 'cards') return 'Stripe / Cards';
  if (key === 'nano') return 'Nano';
  if (!key) return 'Unknown rail';
  return String(rail);
}

export function periodPresetFromLabel(label) {
  const key = String(label || '').toLowerCase();
  if (key === 'today' || key === '24h') return '24h';
  if (key === '30d') return '30d';
  if (key === 'all') return 'all';
  return '7d';
}

export function periodWindow(preset, now = Date.now()) {
  if (preset === 'all') return { from: null, to: null, label: 'All time' };
  const ms = preset === '24h' ? DAY : preset === '30d' ? 30 * DAY : 7 * DAY;
  const label = preset === '24h' ? 'Today' : preset === '30d' ? 'Last 30 days' : 'Last 7 days';
  return { from: new Date(now - ms).toISOString(), to: null, label };
}

export function filterEntriesByPeriod(entries, preset, now = Date.now(), options = {}) {
  const rows = Array.isArray(entries) ? entries : [];
  const range = periodWindow(preset, now);
  if (!range.from) return rows.slice();
  const fromMs = Date.parse(range.from);
  const keepUndated = options.keepUndated === true;
  return rows.filter((row) => {
    const ts = Date.parse(row?.collected_at || '');
    if (!Number.isFinite(ts)) return keepUndated;
    return ts >= fromMs;
  });
}

export function payableAmount(row) {
  const amount = row?.payment?.amount ?? row?.amount ?? null;
  if (amount == null || String(amount).trim() === '') return 0n;
  try {
    return BigInt(String(amount).trim());
  } catch {
    return 0n;
  }
}

export function rowEvidence(row) {
  if (!row) return '';
  return resolveRowEvidence(row);
}

export function isVerifiedRow(row) {
  const evidence = rowEvidence(row);
  return evidence === 'collected' || evidence === 'foreign_ingest';
}

export function isPendingRow(row) {
  if (!row) return false;
  if (isVerifiedRow(row)) return false;
  const evidence = rowEvidence(row);
  return evidence === 'UNVERIFIED'
    || evidence === 'ARRIVAL_UNVERIFIED'
    || evidence === 'RECORDED_BY_SETTLE'
    || evidence === BOOK_EVIDENCE.INFLOW_CLAIMED
    || evidence === '';
}

export function spendStatusLabel(row) {
  if (rowEvidence(row) === BOOK_EVIDENCE.POLICY_BLOCKED) return 'Blocked';
  if (isVerifiedRow(row)) return 'Verified';
  return 'Pending';
}

export function rowHidesAmount(row) {
  const evidence = rowEvidence(row);
  return evidence === BOOK_EVIDENCE.POLICY_BLOCKED
    || evidence === BOOK_EVIDENCE.UNVERIFIED
    || evidence === BOOK_EVIDENCE.ARRIVAL_UNVERIFIED;
}

export function rowHidesReceipt(row) {
  return rowEvidence(row) === BOOK_EVIDENCE.POLICY_BLOCKED;
}

export function proofDetailsForRow(row) {
  if (!row || typeof row !== 'object') return row ?? null;
  if (!rowHidesAmount(row)) return row;
  const copy = { ...row };
  if (copy.payment && typeof copy.payment === 'object') {
    copy.payment = { ...copy.payment, amount: null };
  }
  if (Object.prototype.hasOwnProperty.call(copy, 'amount')) copy.amount = null;
  for (const field of ['lineage', 'hops', 'delegation']) {
    if (!Array.isArray(copy[field])) continue;
    copy[field] = copy[field].map((hop) => (
      hop && typeof hop === 'object' ? { ...hop, amount: null } : hop
    ));
  }
  return copy;
}

export function sumSpendAtomic(entries) {
  let total = 0n;
  for (const row of Array.isArray(entries) ? entries : []) {
    if (rowEvidence(row) === BOOK_EVIDENCE.POLICY_BLOCKED) continue;
    if (rowHidesAmount(row)) continue;
    total += payableAmount(row);
  }
  return total.toString();
}

export function verifiedCoverage(entries) {
  const rows = Array.isArray(entries) ? entries : [];
  const receipts = rows.length;
  const verified = rows.filter(isVerifiedRow).length;
  const percent = receipts === 0 ? 0 : Math.round((verified * 1000) / receipts) / 10;
  return { receipts, verified, percent };
}

export function agentStatus({ spentAtomic, capAtomic, paused }) {
  if (paused) return 'Paused';
  try {
    const spent = BigInt(String(spentAtomic || '0'));
    const cap = BigInt(String(capAtomic || '0'));
    if (cap > 0n && spent * 100n >= cap * 85n) return 'Near cap';
  } catch {
    /* ignore */
  }
  return 'Active';
}

export function spendPct(spentAtomic, capAtomic) {
  try {
    const spent = BigInt(String(spentAtomic || '0'));
    const cap = BigInt(String(capAtomic || '0'));
    if (cap <= 0n) return 0;
    const pct = Number((spent * 10000n) / cap) / 100;
    return Math.min(100, Math.max(0, pct));
  } catch {
    return 0;
  }
}

export function remainingAtomic(spentAtomic, capAtomic) {
  try {
    const spent = BigInt(String(spentAtomic || '0'));
    const cap = BigInt(String(capAtomic || '0'));
    const left = cap - spent;
    return (left < 0n ? 0n : left).toString();
  } catch {
    return '0';
  }
}

export function formatSpendUsd(atomic) {
  return formatUsd(atomic);
}

export function compactWhen(iso) {
  if (!iso) return 'Unknown time';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function compactCopyLabel(copied) {
  return copied ? 'Copied' : 'Copy link';
}

export function sparklineBuckets(entries, preset, now = Date.now(), buckets = 7) {
  const count = Math.max(1, buckets);
  const range = periodWindow(preset === 'all' ? '30d' : preset, now);
  const fromMs = range.from ? Date.parse(range.from) : now - 30 * DAY;
  const span = Math.max(1, now - fromMs);
  const values = Array.from({ length: count }, () => 0n);
  for (const row of Array.isArray(entries) ? entries : []) {
    if (rowHidesAmount(row)) continue;
    const ts = Date.parse(row?.collected_at || '');
    if (!Number.isFinite(ts) || ts < fromMs || ts > now) continue;
    const idx = Math.min(count - 1, Math.floor(((ts - fromMs) / span) * count));
    values[idx] += payableAmount(row);
  }
  const max = values.reduce((m, v) => (v > m ? v : m), 0n);
  return values.map((value) => ({
    atomic: value.toString(),
    height: max === 0n ? 0 : Number((value * 100n) / max),
  }));
}

export function applySampleAgentState(agents, patch) {
  const list = Array.isArray(agents) ? agents.map((agent) => ({ ...agent })) : [];
  if (!patch || !patch.id) return list;
  return list.map((agent) => {
    if (agent.id !== patch.id) return agent;
    const next = { ...agent };
    if (Object.prototype.hasOwnProperty.call(patch, 'paused')) next.paused = !!patch.paused;
    if (Object.prototype.hasOwnProperty.call(patch, 'capAtomic') && patch.capAtomic != null) {
      next.capAtomic = String(patch.capAtomic);
    }
    return next;
  });
}

export function sampleAgentRollup(agents, entries) {
  const rows = Array.isArray(entries) ? entries : [];
  return (Array.isArray(agents) ? agents : []).map((agent) => {
    const spentAtomic = sumSpendAtomic(rows.filter((row) => row.agent_id === agent.id));
    return {
      ...agent,
      spentAtomic,
      status: agentStatus({ spentAtomic, capAtomic: agent.capAtomic, paused: agent.paused }),
      pct: spendPct(spentAtomic, agent.capAtomic),
    };
  });
}

export function railsInEntries(entries) {
  const set = new Set();
  for (const row of Array.isArray(entries) ? entries : []) {
    const label = railLabel(row?.payment?.rail || row?.rail);
    if (label && label !== 'Unknown rail') set.add(label);
  }
  return [...set];
}

export function exceptionAlerts({ agents = [], entries = [] } = {}) {
  const alerts = [];
  for (const agent of agents) {
    if (agent.status === 'Paused' || agent.paused) {
      alerts.push(`${agent.name} is paused.`);
    } else if (agent.status === 'Near cap') {
      alerts.push(`${agent.name} is near its cap.`);
    }
  }
  const pending = (Array.isArray(entries) ? entries : []).filter(isPendingRow);
  if (pending.length === 1) alerts.push('1 receipt is still pending.');
  if (pending.length > 1) alerts.push(`${pending.length} receipts are still pending.`);
  return alerts;
}

export function withoutLiveSample(row) {
  if (!row || typeof row !== 'object') return row;
  if (!Object.prototype.hasOwnProperty.call(row, 'sample')) return row;
  const { sample, ...rest } = row;
  return rest;
}

function liveLabelText(value) {
  return value == null ? '' : String(value).trim();
}

function liveWhatBought(hub, model) {
  const hubText = liveLabelText(hub);
  const modelText = liveLabelText(model);
  if (!modelText) return hubText;
  if (!hubText) return modelText;
  if (modelText.toLowerCase() === hubText.toLowerCase()) return modelText;
  if (modelText.toLowerCase().startsWith(`${hubText.toLowerCase()}/`)) return modelText;
  return `${hubText} ${modelText}`;
}

export function liveEntriesToTreasuryRows(entries, agentId) {
  const id = agentId != null ? String(agentId) : 'live';
  return (Array.isArray(entries) ? entries : []).map((row) => {
    const live = withoutLiveSample(row);
    const hub = liveLabelText(live?.route?.hub) || liveLabelText(live?.payee) || 'Paid call';
    const model = liveLabelText(live?.route?.model);
    const what = live?.what_bought
      || liveWhatBought(hub, model);
    return {
      ...live,
      agent_id: live?.agent_id != null ? String(live.agent_id) : id,
      agent_name: live?.agent_name || live?.authority?.subject_handle || `Agent ${id}`,
      what_bought: what,
      evidence: rowEvidence(live),
      collected_at: live?.collected_at ?? null,
      payment: {
        ...(live?.payment && typeof live.payment === 'object' ? live.payment : {}),
        rail: live?.payment?.rail || 'usdc',
        ref: live?.payment?.ref || '',
        amount: live?.payment?.amount ?? null,
      },
    };
  });
}

export function sampleReceiptUrl(taskId, apiHost) {
  if (String(taskId) === LIVE_RECEIPT_TASK_ID) {
    const base = String(apiHost || 'https://api.chit402.com').replace(/\/$/, '');
    return `${base}/receipt/${encodeURIComponent(LIVE_RECEIPT_TASK_ID)}`;
  }
  return '';
}

export function sampleAccountantBook(entries, now = Date.now()) {
  const rows = Array.isArray(entries) ? entries : [];
  const spend = sumSpendAtomic(rows);
  const coverage = verifiedCoverage(rows);
  return {
    agent_id: 'sample',
    sample: true,
    entries: rows.map((row) => ({
      ...row,
      payee: row.payee || row.what_bought,
    })),
    summary: {
      from: rows.length ? rows[rows.length - 1].collected_at : new Date(now).toISOString(),
      to: new Date(now).toISOString(),
      spend_atomic: spend,
      payments: rows.length,
      vendors_paid: new Set(rows.map((row) => row.payee).filter(Boolean)).size,
      receipts: coverage.receipts,
      receipts_verified: coverage.verified,
      verified_percent: coverage.percent,
    },
    coverage: { complete: true, universe_count: rows.length, truncated: false },
  };
}
