/**
 * Weekly book view (`/book?view=weekly`).
 *
 * Gateway PR 2 (`view=weekly`) adds summary.top_payees (each with
 * nano_payments), payees_distinct, payees_new, payees_repeat,
 * payees_unlabeled, owed_count, owed_atomic, owed_amount_unavailable_count,
 * and blocked_count. Rows gain `payee`. This module only displays those
 * fields. It does not count payees or weekly totals from entries.
 */
import { formatUsd } from './agentBookCore.mjs';
import { bookWeekIsPartial, humanTrustLabel } from './accountantPack.mjs';

export const WEEKLY_LIMIT = 200;
export const PAYEE_LABEL_CAP = 24;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const WEEKLY_SUMMARY_KEYS = [
  'top_payees',
  'payees_distinct',
  'payees_unlabeled',
  'payees_new',
  'payees_repeat',
  'owed_count',
  'owed_atomic',
  'owed_amount_unavailable_count',
  'blocked_count',
];

const STAMPS_CAPTION = 'Spend is collected calls. $0.002 stamps are listed as rows but not counted in spend.';
const PAYEES_CAPTION = 'new = no earlier row for this payee in this book';
const EXPORT_LIMIT_COPY = 'CSV, JSON and HTML export hold up to the newest 200 rows of this window.';
const EMPTY_WEEK = 'No paid calls in the last 7 days.';

export function isWeeklyBookView(view) {
  return view !== 'rows';
}

const BOOK_SEARCH_KEEP = ['from', 'to', 'limit'];

/** Keep view, agent_id, and window params. Drop the session secret. */
export function retainBookSearch(current) {
  const source = current instanceof URLSearchParams ? current : new URLSearchParams(String(current || ''));
  const next = new URLSearchParams();
  const agent = source.get('agent_id');
  if (agent) next.set('agent_id', agent);
  const view = source.get('view');
  if (view) next.set('view', view);
  for (const key of BOOK_SEARCH_KEEP) {
    const value = source.get(key);
    if (value) next.set(key, value);
  }
  return next;
}

export const BOOK_OPEN_COPY = 'Enter your agent ID and session token from your first paid call to open your own book.';
export const EXAMPLE_WEEK_LABEL = 'Example week';

/** Pinned rolling last-7-days window. Both instants are UTC and end in Z. */
export function pinWeeklyWindow(now = Date.now()) {
  const toMs = typeof now === 'number' ? now : Date.parse(String(now));
  const to = new Date(toMs).toISOString();
  const from = new Date(toMs - WEEK_MS).toISOString();
  return { from, to };
}

function bookUrl(apiV1, agentId, suffix, query) {
  const base = `${String(apiV1).replace(/\/$/, '')}/agents/${agentId}/book${suffix}`;
  return `${base}?${query}`;
}

/**
 * POST /v1/agents/:agent_id/book
 * Query view=weekly matches body view. from, to, and limit match too.
 * limit is 200. budget, cap, and Y are omitted.
 */
export function weeklyBookReadRequest(apiV1, params) {
  const qs = new URLSearchParams();
  qs.set('view', 'weekly');
  qs.set('from', params.from);
  qs.set('to', params.to);
  qs.set('limit', String(WEEKLY_LIMIT));
  const body = {
    session: params.session,
    view: 'weekly',
    limit: WEEKLY_LIMIT,
    from: params.from,
    to: params.to,
  };
  return {
    url: bookUrl(apiV1, params.agentId, '', qs),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-XFuel-Session': params.session,
    },
    body,
  };
}

/** GET /book/export with the same pinned from, to, and limit. Session is a header. */
export function weeklyBookExportRequest(apiV1, params) {
  const qs = new URLSearchParams();
  qs.set('format', params.format || 'csv');
  qs.set('limit', String(WEEKLY_LIMIT));
  qs.set('from', params.from);
  qs.set('to', params.to);
  return {
    url: bookUrl(apiV1, params.agentId, '/export', qs),
    method: 'GET',
    headers: {
      'X-XFuel-Session': params.session,
    },
  };
}

export function bookErrorCopy(error) {
  if (error === 'unauth') {
    return {
      title: 'Possession required',
      body: 'Add your agent session from POST /v1/agents/register. API keys and demo keys are not possession.',
    };
  }
  if (error === 'forbidden') {
    return {
      title: 'Wrong possession or unknown agent',
      body: 'The session does not match this agent_id, or the agent does not exist. There is no public index. Check both values from your register response.',
    };
  }
  return {
    title: 'Could not reach the gateway',
    body: 'Network or parse error talking to the book API. Retry when online.',
  };
}

function readCount(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  return null;
}

function atomicText(value) {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return null;
  return formatUsd(value);
}

export function hasWeeklySummary(summary) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return false;
  return WEEKLY_SUMMARY_KEYS.some((key) => Object.prototype.hasOwnProperty.call(summary, key));
}

export function capPayeeLabel(value) {
  const full = String(value);
  if (full.length <= PAYEE_LABEL_CAP) return { display: full, title: full };
  return { display: full.slice(0, PAYEE_LABEL_CAP), title: full };
}

function labelOrUnlabeled(value) {
  if (value == null) return { display: 'unlabeled', title: 'unlabeled' };
  const raw = String(value);
  if (raw.trim() === '') return { display: 'unlabeled', title: 'unlabeled' };
  return capPayeeLabel(raw);
}

/**
 * Weekly column is PAYEE. A present null or blank payee is unlabeled
 * (no hub fallback). A missing payee key uses route.hub, else unlabeled.
 * Without weekly summary fields the column is HUB and shows route.hub.
 */
export function weeklyPayeeCell(entry, weekly) {
  const record = entry && typeof entry === 'object' ? entry : {};
  if (!weekly) return labelOrUnlabeled(record.route?.hub);
  if (!Object.prototype.hasOwnProperty.call(record, 'payee')) {
    return labelOrUnlabeled(record.route?.hub);
  }
  return labelOrUnlabeled(record.payee);
}

export function weeklyCallLabel(entry) {
  const model = entry?.route?.model;
  if (model != null && String(model).trim() !== '') return String(model);
  if (entry?.task_id != null && String(entry.task_id).trim() !== '') return String(entry.task_id);
  return 'unlabeled';
}

export function weeklyAmountLabel(entry) {
  const amount = entry?.payment?.amount;
  if (amount == null || String(amount).trim() === '') return 'unavailable';
  const raw = String(amount).trim();
  if (!/^[0-9]+$/.test(raw)) return 'unavailable';
  const rail = String(entry?.payment?.rail || 'usdc').toLowerCase();
  if (rail === 'nano') return `${raw} nano`;
  return formatUsd(raw);
}

export function weeklyTimeLabel(iso) {
  if (iso == null || iso === '') return 'unavailable';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const h = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${h}:${min} UTC`;
}

export function weeklySpendLabel(summary) {
  const text = atomicText(summary?.spend_atomic);
  return text == null ? 'unavailable' : text;
}

export function weeklyPaidCallsLabel(summary) {
  const n = readCount(summary?.payments);
  return n == null ? 'unavailable' : String(n);
}

export function weeklyPayeesTile(summary) {
  if (!hasWeeklySummary(summary)) {
    return { value: 'unavailable', detail: 'unavailable', caption: PAYEES_CAPTION };
  }
  const distinct = readCount(summary.payees_distinct);
  const value = distinct == null ? 'unavailable' : String(distinct);
  const parts = [];
  const created = readCount(summary.payees_new);
  const repeat = readCount(summary.payees_repeat);
  if (created != null && repeat != null) parts.push(`(${created} new, ${repeat} repeat)`);
  const unlabeled = readCount(summary.payees_unlabeled);
  if (unlabeled != null && unlabeled > 0) parts.push('includes unlabeled');
  return { value, detail: parts.join(' '), caption: PAYEES_CAPTION };
}

export function weeklyReceiptsLabel(summary) {
  const verified = readCount(summary?.receipts_verified);
  const receipts = readCount(summary?.receipts);
  if (verified == null || receipts == null) return 'unavailable';
  return `${verified} of ${receipts} receipts`;
}

export function weeklyOwedLine(summary) {
  if (!hasWeeklySummary(summary)) {
    return 'Owed back: unavailable. Blocked by cap: unavailable.';
  }
  const owed = readCount(summary.owed_count);
  const blocked = readCount(summary.blocked_count);
  const blockedText = blocked == null ? 'unavailable' : String(blocked);
  if (owed == null) return `Owed back: unavailable. Blocked by cap: ${blockedText}.`;
  const rows = owed === 1 ? '1 row' : `${owed} rows`;
  const missing = readCount(summary.owed_amount_unavailable_count);
  const money = atomicText(summary.owed_atomic);
  const amountUnavailable = money == null || (owed > 0 && (missing == null || missing >= owed));
  if (amountUnavailable) {
    return `Owed back: ${rows}, amount unavailable. Blocked by cap: ${blockedText}.`;
  }
  if (owed > 0 && missing > 0) {
    return `Owed back: ${rows}, ${money} (partial, ${missing} owed amounts unavailable). Blocked by cap: ${blockedText}.`;
  }
  return `Owed back: ${rows}, ${money}. Blocked by cap: ${blockedText}.`;
}

export function weeklyTopPayees(summary) {
  if (!hasWeeklySummary(summary) || !Array.isArray(summary.top_payees)) {
    return { unavailable: true, rows: [], more: null };
  }
  const rows = summary.top_payees.slice(0, 5).map((row) => {
    const label = labelOrUnlabeled(row?.payee);
    const spend = atomicText(row?.spend_atomic);
    const payments = readCount(row?.payments);
    return {
      display: label.display,
      title: label.title,
      spend: spend == null ? 'unavailable' : spend,
      payments: payments == null ? 'unavailable' : String(payments),
    };
  });
  const distinct = readCount(summary.payees_distinct);
  let more = null;
  if (distinct != null && distinct > rows.length) {
    const extra = distinct - rows.length;
    more = extra === 1 ? 'and 1 more payee' : `and ${extra} more payees`;
  }
  return { unavailable: false, rows, more };
}

/**
 * Nano count is the larger of summary.top_payees[].nano_payments and
 * totals.by_rail.nano.count when both are valid non-negative integers.
 * Negative and fractional nano_payments are ignored, so a Nano row outside
 * the top five is not undercounted. Entries are not scanned. Without weekly
 * summary fields the count is 0.
 */
function nonNegInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function weeklyNanoCount(book) {
  const summary = book?.summary;
  if (!hasWeeklySummary(summary)) return 0;
  let topSum = 0;
  let sawTop = false;
  if (Array.isArray(summary.top_payees)) {
    for (const row of summary.top_payees) {
      if (!row || typeof row !== 'object') continue;
      if (!Object.prototype.hasOwnProperty.call(row, 'nano_payments')) continue;
      const n = row.nano_payments;
      if (!nonNegInt(n)) continue;
      sawTop = true;
      topSum += n;
    }
  }
  const railCount = book?.totals?.by_rail?.nano?.count;
  const pageNano = nonNegInt(railCount) ? railCount : null;
  if (sawTop && pageNano != null) return Math.max(topSum, pageNano);
  if (sawTop) return topSum;
  if (pageNano != null && pageNano > 0) return pageNano;
  return 0;
}

export function weeklyNanoCaption(book) {
  const n = weeklyNanoCount(book);
  if (n <= 0) return null;
  const label = n === 1 ? 'Nano payment' : 'Nano payments';
  return `Includes ${n} ${label}, not in USDC spend.`;
}

export function weeklyCoverageCopy(coverage, shownCount) {
  const shown = readCount(shownCount) ?? 0;
  const hasUniverse = coverage != null
    && typeof coverage === 'object'
    && Object.prototype.hasOwnProperty.call(coverage, 'universe_count')
    && coverage.universe_count != null;
  const universe = hasUniverse ? readCount(coverage.universe_count) : null;
  const truncatedFlag = coverage?.truncated === true;
  if (universe == null) {
    if (truncatedFlag) return `count unavailable. ${EXPORT_LIMIT_COPY}`;
    return 'count unavailable';
  }
  const truncated = truncatedFlag || universe > WEEKLY_LIMIT;
  let text;
  if (truncated) {
    const listed = universe > WEEKLY_LIMIT ? WEEKLY_LIMIT : Math.min(shown, universe);
    text = `Showing ${listed} of ${universe} rows. ${EXPORT_LIMIT_COPY}`;
  } else {
    text = `Showing ${shown} of ${universe} rows`;
  }
  if (coverage?.complete === true) text = `${text}. Coverage: complete`;
  return text;
}

export function weeklyBoundsLabel(summary) {
  const from = typeof summary?.from === 'string' && summary.from ? summary.from : 'unavailable';
  const to = typeof summary?.to === 'string' && summary.to ? summary.to : 'unavailable';
  return { from, to };
}

function evidenceOfEntry(entry) {
  if (entry?.evidence) return String(entry.evidence);
  if (entry?.event === 'policy_blocked') return 'policy_blocked';
  if (entry?.inflow_claim) return 'inflow_claimed';
  return '';
}

function plural(n, one, many) {
  return n === 1 ? one : many;
}

/**
 * Plain-English weekly line. Checked spend stays in USDC. Self-reported
 * amounts and Nano stay in their own clauses. Trust tiers are never added.
 */
export function weeklyHumanSummary(book) {
  const summary = book?.summary;
  const entries = Array.isArray(book?.entries) ? book.entries : [];
  let checked = 0;
  let selfReported = 0;
  let couldNotCheck = 0;
  let recorded = 0;
  let sawEvidence = false;
  const rails = new Set();
  const truncated = bookWeekIsPartial(book);
  for (const entry of entries) {
    const evidence = evidenceOfEntry(entry);
    if (evidence) sawEvidence = true;
    if (evidence === 'inflow_claimed') selfReported += 1;
    else if (evidence === 'collected' || evidence === 'foreign_ingest' || (!evidence && entry?.payment?.amount)) checked += 1;
    else if (evidence === 'RECORDED_BY_SETTLE') recorded += 1;
    else if (evidence) couldNotCheck += 1;
    const rail = String(entry?.payment?.rail || 'usdc').toLowerCase();
    if (rail) rails.add(rail);
  }
  if (!sawEvidence || truncated) {
    const verified = readCount(summary?.receipts_verified);
    if (verified != null) checked = verified;
  }
  const payments = readCount(summary?.payments);
  const vendors = hasWeeklySummary(summary)
    ? readCount(summary.payees_distinct)
    : readCount(summary?.vendors_paid);
  const spend = weeklySpendLabel(summary);
  const callCount = payments == null ? entries.length : payments;
  const vendorCount = vendors == null ? 0 : vendors;
  const callWord = plural(callCount, 'call', 'calls');
  const vendorWord = plural(vendorCount, 'vendor', 'vendors');
  let line = `This week: ${spend} across ${callCount} ${callWord} to ${vendorCount} ${vendorWord}. ${checked} checked`;
  if (!truncated && selfReported > 0) line += `, ${selfReported} self-reported`;
  line += '.';
  if (!truncated && recorded > 0) {
    line += ` ${recorded} recorded.`;
  }
  if (!truncated && couldNotCheck > 0) {
    line += ` ${couldNotCheck} could not check.`;
  }
  if (truncated) {
    line += ' Listed rows are a partial page of this week.';
  }
  if (rails.has('nano') && rails.has('usdc')) {
    line += ' Nano payments are listed separately and are not added to USDC spend.';
  } else if (rails.size > 1) {
    line += ' Amounts in different currencies are listed separately.';
  }
  return line;
}

export function weeklyScreenModel(book) {
  const summary = book?.summary;
  const weekly = hasWeeklySummary(summary);
  const entries = Array.isArray(book?.entries) ? book.entries : [];
  return {
    weekly,
    column: weekly ? 'PAYEE' : 'HUB',
    spend: weeklySpendLabel(summary),
    paidCalls: weeklyPaidCallsLabel(summary),
    payees: weeklyPayeesTile(summary),
    receipts: weeklyReceiptsLabel(summary),
    owed: weeklyOwedLine(summary),
    topPayees: weeklyTopPayees(summary),
    coverage: weeklyCoverageCopy(book?.coverage, entries.length),
    nano: weeklyNanoCaption(book),
    stamps: STAMPS_CAPTION,
    bounds: weeklyBoundsLabel(summary),
    humanSummary: weeklyHumanSummary(book),
    empty: Array.isArray(book?.entries) && book.entries.length === 0,
    rows: entries.map((entry, index) => ({
      key: entry?.task_id != null ? String(entry.task_id) : `row-${index}`,
      taskId: entry?.task_id != null ? String(entry.task_id) : '',
      time: weeklyTimeLabel(entry?.collected_at),
      payee: weeklyPayeeCell(entry, weekly),
      call: weeklyCallLabel(entry),
      amount: weeklyAmountLabel(entry),
      trust: humanTrustLabel(evidenceOfEntry(entry) || (entry?.payment?.amount ? 'collected' : 'UNVERIFIED')),
    })),
  };
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export async function fetchWeeklyBook(apiV1, params, fetchImpl = globalThis.fetch) {
  const req = weeklyBookReadRequest(apiV1, params);
  let res;
  try {
    res = await fetchImpl(req.url, {
      method: req.method,
      headers: req.headers,
      body: JSON.stringify(req.body),
    });
  } catch {
    return { ok: false, error: 'network' };
  }
  if (res.status === 401) return { ok: false, error: 'unauth', status: 401 };
  if (res.status === 403) return { ok: false, error: 'forbidden', status: 403 };
  if (!res.ok) return { ok: false, error: 'network', status: res.status };
  const data = await readJson(res);
  if (!data || typeof data !== 'object') return { ok: false, error: 'parse', status: res.status };
  return { ok: true, data };
}

export async function fetchWeeklyExport(apiV1, params, fetchImpl = globalThis.fetch) {
  const req = weeklyBookExportRequest(apiV1, params);
  let res;
  try {
    res = await fetchImpl(req.url, {
      method: req.method,
      headers: req.headers,
    });
  } catch {
    return { ok: false, error: 'network' };
  }
  if (res.status === 401) return { ok: false, error: 'unauth', status: 401 };
  if (res.status === 403) return { ok: false, error: 'forbidden', status: 403 };
  if (!res.ok) return { ok: false, error: 'network', status: res.status };
  const blob = await res.blob();
  const disposition = res.headers?.get?.('Content-Disposition') || '';
  const match = disposition.match(/filename="([^"]+)"/);
  return { ok: true, blob, filename: match?.[1] };
}

export const WEEKLY_EMPTY_COPY = EMPTY_WEEK;
export const WEEKLY_STAMPS_CAPTION = STAMPS_CAPTION;
export const WEEKLY_EXPORT_LIMIT_COPY = EXPORT_LIMIT_COPY;
