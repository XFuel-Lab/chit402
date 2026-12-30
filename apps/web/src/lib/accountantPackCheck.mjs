/**
 * Browser-side Accountant Pack checker.
 * File contents stay in the page. The only network calls are public receipt reads.
 */
import {
  addDecimalStrings,
  atomicToUsdcDecimal,
  readZipEntries,
} from './accountantPack.mjs';

export const PACK_CHECK_FILES = ['weekly-spend.csv', 'quickbooks.csv', 'xero.csv', 'manifest.json'];
export const COMPLETENESS_NOTE = 'Completeness is not checked. This proves the rows shown, not that nothing is missing.';
export const STATUS_CHECKED = 'Checked';
export const STATUS_COULD_NOT = 'Could not check';
export const STATUS_NO_RECEIPT = 'No public receipt';

const USDC_RAILS = new Set(['usdc', 'base', 'solana', 'sol', 'eip155:8453']);
const USD_RAILS = new Set(['stripe', 'card', 'cards']);
const REF_RE = /^chit:([A-Za-z0-9._-]+):(none|[0-9a-f]{16})$/;
const FULL_ID_RE = /(?:chit|xfuel)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const ATOMIC_RE = /^(0|[1-9][0-9]*)$/;
const DECIMAL_RE = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;

export function stripBom(text) {
  const raw = String(text ?? '');
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

export function parseCsv(text) {
  const source = stripBom(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === ',') {
      row.push(cell);
      cell = '';
      continue;
    }
    if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      continue;
    }
    cell += ch;
  }
  if (quoted) return { ok: false, error: 'This CSV has an unclosed quote.', rows: [] };
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return { ok: true, error: '', rows };
}

function textCell(value) {
  const raw = String(value ?? '');
  return raw.startsWith("'") ? raw.slice(1) : raw;
}

export function parsePackRef(value) {
  const raw = textCell(value).trim();
  const match = raw.match(REF_RE);
  if (!match) return null;
  return {
    ref: raw,
    shortId: match[1],
    leaf: match[2],
    missingHash: match[2] === 'none',
  };
}

export function refFromQuickbooksDescription(description) {
  const text = textCell(description);
  const wrapped = text.match(/\(Chit receipt (chit:[A-Za-z0-9._-]+:(?:none|[0-9a-f]{16}))\)\s*$/);
  if (wrapped) return parsePackRef(wrapped[1]);
  const bare = text.match(/(?:^|\s)(chit:[A-Za-z0-9._-]+:(?:none|[0-9a-f]{16}))\s*$/);
  return bare ? parsePackRef(bare[1]) : null;
}

export function receiptIdFromUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  const match = raw.match(FULL_ID_RE);
  if (match) return `chit-${match[1].toLowerCase()}`;
  const short = raw.match(/\/(?:r|receipt)\/((?:chit|xfuel)-[A-Za-z0-9._-]+)/i);
  return short ? short[1] : '';
}

function headerIndex(header, names) {
  const lowered = header.map((cell) => textCell(cell).trim().toLowerCase());
  for (const name of names) {
    const at = lowered.indexOf(name);
    if (at >= 0) return at;
  }
  return -1;
}

function dataRows(parsed) {
  return parsed.rows.filter((row) => row.some((cell) => String(cell).trim() !== '') && !String(row[0] || '').startsWith('#'));
}

export function parseWeeklySpendCsv(text) {
  const parsed = parseCsv(text);
  if (!parsed.ok) return { ok: false, error: parsed.error, rows: [] };
  const rows = dataRows(parsed);
  if (!rows.length) return { ok: false, error: 'weekly-spend.csv has no header.', rows: [] };
  const header = rows[0];
  const time = headerIndex(header, ['time']);
  const trust = headerIndex(header, ['trust']);
  const payee = headerIndex(header, ['payee']);
  const amount = headerIndex(header, ['amount']);
  const rail = headerIndex(header, ['rail']);
  const receipt = headerIndex(header, ['receipt_url']);
  if (time < 0 || amount < 0 || rail < 0) {
    return { ok: false, error: 'weekly-spend.csv is not an Accountant Pack spend file.', rows: [] };
  }
  const out = [];
  for (const row of rows.slice(1)) {
    out.push({
      source: 'weekly-spend.csv',
      time: textCell(row[time]),
      trust: trust >= 0 ? textCell(row[trust]) : '',
      payee: payee >= 0 ? textCell(row[payee]) : '',
      amountAtomic: textCell(row[amount]),
      amountDecimal: atomicToUsdcDecimal(textCell(row[amount])) || '',
      rail: rail >= 0 ? textCell(row[rail]).toLowerCase() : '',
      receiptUrl: receipt >= 0 ? textCell(row[receipt]) : '',
      receiptId: receiptIdFromUrl(receipt >= 0 ? textCell(row[receipt]) : ''),
      ref: '',
      refund: false,
    });
  }
  return { ok: true, error: '', rows: out };
}

export function parseQuickbooksCsv(text) {
  const parsed = parseCsv(text);
  if (!parsed.ok) return { ok: false, error: parsed.error, rows: [] };
  const rows = dataRows(parsed);
  if (!rows.length) return { ok: false, error: 'quickbooks.csv has no header.', rows: [] };
  const header = rows[0].map((cell) => textCell(cell).trim());
  if (header[0] !== 'Date' || header[1] !== 'Description' || header[2] !== 'Amount') {
    return { ok: false, error: 'quickbooks.csv is not an Accountant Pack QuickBooks file.', rows: [] };
  }
  const out = [];
  for (const row of rows.slice(1)) {
    const amount = textCell(row[2]);
    const parsedRef = refFromQuickbooksDescription(row[1]);
    out.push({
      source: 'quickbooks.csv',
      time: textCell(row[0]),
      trust: 'Checked',
      payee: '',
      amountDecimal: amount,
      amountAtomic: decimalToAtomic(amount),
      rail: 'usdc',
      receiptUrl: '',
      receiptId: '',
      ref: parsedRef ? parsedRef.ref : '',
      parsedRef,
      refund: amount !== '' && !amount.startsWith('-'),
    });
  }
  return { ok: true, error: '', rows: out };
}

export function parseXeroCsv(text) {
  const parsed = parseCsv(text);
  if (!parsed.ok) return { ok: false, error: parsed.error, rows: [] };
  const rows = dataRows(parsed);
  if (!rows.length) return { ok: false, error: 'xero.csv has no header.', rows: [] };
  const header = rows[0].map((cell) => textCell(cell).trim());
  if (header[0] !== '*Date' || header[1] !== '*Amount' || header[4] !== 'Reference') {
    return { ok: false, error: 'xero.csv is not an Accountant Pack Xero file.', rows: [] };
  }
  const out = [];
  for (const row of rows.slice(1)) {
    const amount = textCell(row[1]);
    const parsedRef = parsePackRef(row[4]);
    out.push({
      source: 'xero.csv',
      time: textCell(row[0]),
      trust: 'Checked',
      payee: textCell(row[2]),
      amountDecimal: amount,
      amountAtomic: decimalToAtomic(amount),
      rail: 'usdc',
      receiptUrl: '',
      receiptId: '',
      ref: parsedRef ? parsedRef.ref : '',
      parsedRef,
      refund: amount !== '' && !amount.startsWith('-'),
    });
  }
  return { ok: true, error: '', rows: out };
}

export function parseManifest(text) {
  let data;
  try {
    data = JSON.parse(stripBom(text));
  } catch {
    return { ok: false, error: 'manifest.json is not valid JSON.', manifest: null };
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.rows)) {
    return { ok: false, error: 'manifest.json is not an Accountant Pack manifest.', manifest: null };
  }
  return { ok: true, error: '', manifest: data };
}

export function decimalToAtomic(value) {
  const raw = String(value ?? '').trim().replace(/^-/, '');
  if (!DECIMAL_RE.test(String(value ?? '').trim()) && !DECIMAL_RE.test(raw)) return '';
  const [whole, frac = ''] = raw.split('.');
  if (frac.length > 6) return '';
  const atomic = `${whole}${frac.padEnd(6, '0')}`.replace(/^0+(?=\d)/, '');
  return ATOMIC_RE.test(atomic) ? atomic : '';
}

function fileKind(name, text, bytes) {
  const base = String(name || '').split('/').pop().toLowerCase();
  if (base.endsWith('.zip') || (bytes && bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && !base.endsWith('.csv') && !base.endsWith('.json'))) return 'zip';
  if (base === 'manifest.json') return 'manifest.json';
  if (base === 'weekly-spend.csv') return 'weekly-spend.csv';
  if (base === 'quickbooks.csv') return 'quickbooks.csv';
  if (base === 'xero.csv') return 'xero.csv';
  if (base && base !== 'pack' && (base.endsWith('.csv') || base.endsWith('.json') || base.endsWith('.txt') || base.endsWith('.html'))) return '';
  const sample = stripBom(text || '').trimStart();
  if (sample.startsWith('{') && sample.includes('chit402.finance_export')) return 'manifest.json';
  if (sample.startsWith('*Date,*Amount,Payee,Description,Reference')) return 'xero.csv';
  if (sample.startsWith('Date,Description,Amount')) return 'quickbooks.csv';
  if (sample.includes('time,trust,payee,call,amount,rail,receipt_url')) return 'weekly-spend.csv';
  return '';
}

export function readPackFiles(files) {
  const collected = {};
  const errors = [];
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return { ok: false, error: 'Choose a pack zip or the pack CSV and manifest files.', files: {}, errors };
  for (const file of list) {
    const name = file?.name || '';
    const bytes = file?.bytes instanceof Uint8Array ? file.bytes : null;
    const text = typeof file?.text === 'string' ? file.text : (bytes ? new TextDecoder().decode(bytes) : '');
    const kind = fileKind(name, text, bytes);
    if (kind === 'zip') {
      let entries;
      try {
        entries = readZipEntries(bytes || new Uint8Array());
      } catch {
        errors.push('This zip could not be read.');
        continue;
      }
      if (!entries.length) {
        errors.push('This zip could not be read.');
        continue;
      }
      for (const entry of entries) {
        const inner = fileKind(entry.name, entry.text, entry.data);
        if (PACK_CHECK_FILES.includes(inner)) collected[inner] = entry.text;
      }
      continue;
    }
    if (!kind) {
      errors.push(`${name || 'This file'} is not an Accountant Pack file.`);
      continue;
    }
    collected[kind] = text;
  }
  const present = PACK_CHECK_FILES.filter((name) => collected[name] != null);
  if (!present.length) {
    return { ok: false, error: errors[0] || 'Choose a pack zip or the pack CSV and manifest files.', files: collected, errors };
  }
  return { ok: true, error: errors[0] || '', files: collected, errors };
}

function assetForRail(rail) {
  const key = String(rail || '').toLowerCase();
  if (USD_RAILS.has(key)) return 'USD';
  if (USDC_RAILS.has(key) || key === '') return 'USDC';
  return '';
}

function moneyLabel(decimal, asset) {
  const raw = String(decimal || '0');
  const neg = raw.startsWith('-');
  const body = neg ? raw.slice(1) : raw;
  const [whole, frac = ''] = body.split('.');
  const cents = `${frac}00`.slice(0, Math.max(2, frac.length));
  const shown = frac.length > 2 ? `${whole}.${frac}` : `${whole}.${cents.slice(0, 2)}`;
  return `${neg ? '-' : ''}$${shown} ${asset}`;
}

export function checkedTotals(rows) {
  const spend = { USDC: '0', USD: '0' };
  const refunds = { USDC: '0', USD: '0' };
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.status !== STATUS_CHECKED) continue;
    const asset = row.asset || assetForRail(row.rail);
    if (asset !== 'USDC' && asset !== 'USD') continue;
    const amount = String(row.amountDecimal || '').replace(/^-/, '');
    if (!amount || amount === '0') continue;
    if (row.refund) refunds[asset] = addDecimalStrings(refunds[asset], amount);
    else spend[asset] = addDecimalStrings(spend[asset], amount);
  }
  return { spend, refunds };
}

export function reconcilePack(files) {
  const notes = [];
  let manifest = null;
  if (files['manifest.json'] != null) {
    const parsed = parseManifest(files['manifest.json']);
    if (!parsed.ok) return { ok: false, match: false, notes: [parsed.error], manifest: null };
    manifest = parsed.manifest;
  }
  const finance = files['xero.csv'] != null
    ? parseXeroCsv(files['xero.csv'])
    : (files['quickbooks.csv'] != null ? parseQuickbooksCsv(files['quickbooks.csv']) : null);
  if (finance && !finance.ok) return { ok: false, match: false, notes: [finance.error], manifest };
  const weekly = files['weekly-spend.csv'] != null ? parseWeeklySpendCsv(files['weekly-spend.csv']) : null;
  if (weekly && !weekly.ok) return { ok: false, match: false, notes: [weekly.error], manifest };

  if (manifest) {
    const excluded = manifest.excluded && typeof manifest.excluded === 'object' ? manifest.excluded : {};
    let excludedCount = 0;
    let excludedSum = '0';
    for (const bucket of Object.values(excluded)) {
      excludedCount += Number(bucket?.count || 0);
      excludedSum = addDecimalStrings(excludedSum, bucket?.sum || '0');
    }
    const recon = manifest.reconciliation || {};
    const included = String(recon.included_sum ?? manifest.sum ?? '0');
    const excludedManifest = String(recon.excluded_sum ?? excludedSum);
    const total = String(recon.total_book_outflow ?? addDecimalStrings(included, excludedManifest));
    const arithmetic = addDecimalStrings(included, excludedManifest) === total
      && excludedSum === excludedManifest
      && Number(manifest.row_count) === manifest.rows.length;
    if (!arithmetic) notes.push('The manifest excluded counts and sums do not match.');
    if (finance) {
      const financeSum = finance.rows.reduce((sum, row) => addDecimalStrings(sum, negateDecimal(row.amountDecimal)), '0');
      if (finance.rows.length !== manifest.rows.length || financeSum !== included) {
        notes.push('The bank rows do not match the manifest included sum.');
      }
      const refs = new Set(manifest.rows.map((row) => row.ref));
      if (finance.rows.some((row) => !refs.has(row.ref))) notes.push('A bank row reference is missing from the manifest.');
    }
    if (weekly) {
      const weeklySum = weekly.rows.reduce((sum, row) => {
        const decimal = row.amountDecimal || '0';
        return addDecimalStrings(sum, decimal);
      }, '0');
      if (weekly.rows.length !== manifest.rows.length + excludedCount || weeklySum !== total) {
        notes.push('weekly-spend.csv does not match the manifest excluded counts and sums.');
      }
    }
    if (!notes.length) notes.push('Excluded counts and sums match the manifest.');
    return { ok: true, match: notes.length === 1 && notes[0].startsWith('Excluded counts'), notes, manifest };
  }

  notes.push('Add manifest.json to check excluded counts and sums.');
  return { ok: true, match: false, notes, manifest: null };
}

function negateDecimal(value) {
  const raw = String(value || '0');
  if (raw === '0' || raw === '0.0') return '0';
  return raw.startsWith('-') ? raw.slice(1) : `-${raw}`;
}

export function collectCheckRows(files) {
  const rows = [];
  const manifest = files['manifest.json'] != null ? parseManifest(files['manifest.json']) : null;
  const xero = files['xero.csv'] != null ? parseXeroCsv(files['xero.csv']) : null;
  const qb = files['quickbooks.csv'] != null ? parseQuickbooksCsv(files['quickbooks.csv']) : null;
  const weekly = files['weekly-spend.csv'] != null ? parseWeeklySpendCsv(files['weekly-spend.csv']) : null;
  const finance = xero?.ok ? xero.rows : (qb?.ok ? qb.rows : []);
  const weeklyRows = weekly?.ok ? weekly.rows : [];

  if (finance.length) {
    for (const row of finance) {
      const weeklyHit = weeklyRows.find((item) => item.amountAtomic && item.amountAtomic === row.amountAtomic && (!row.payee || item.payee === row.payee));
      rows.push({
        ...row,
        receiptUrl: weeklyHit?.receiptUrl || '',
        receiptId: weeklyHit?.receiptId || '',
        rail: weeklyHit?.rail || row.rail,
        asset: assetForRail(weeklyHit?.rail || row.rail) || 'USDC',
      });
    }
    return rows;
  }

  if (manifest?.ok) {
    for (const item of manifest.manifest.rows) {
      const parsedRef = parsePackRef(item.ref);
      rows.push({
        source: 'manifest.json',
        time: '',
        trust: 'Checked',
        payee: '',
        amountDecimal: '',
        amountAtomic: '',
        rail: 'usdc',
        asset: 'USDC',
        receiptUrl: '',
        receiptId: '',
        ref: parsedRef ? parsedRef.ref : String(item.ref || ''),
        parsedRef,
        refund: false,
      });
    }
    return rows;
  }

  for (const row of weeklyRows) {
    const short = row.receiptId ? row.receiptId.replace(/^(?:chit|xfuel)-/i, '').slice(0, 8) : '';
    rows.push({
      ...row,
      asset: assetForRail(row.rail),
      ref: row.receiptId || '',
      parsedRef: short && row.receiptId
        ? { ref: row.receiptId, shortId: short, leaf: 'weekly', missingHash: false }
        : null,
      refund: false,
    });
  }
  return rows;
}

export function receiptAmountAtomic(receipt) {
  const value = receipt?.amount_settled ?? receipt?.amount_gross ?? '';
  const raw = String(value).trim();
  return ATOMIC_RE.test(raw) ? raw : '';
}

export function receiptMatchesRow(receipt, row) {
  if (!receipt || typeof receipt !== 'object') return false;
  const id = String(receipt.task_id || receipt.receipt_id || '');
  const short = row?.parsedRef?.shortId || '';
  if (short && !id.toLowerCase().includes(short.toLowerCase())) return false;
  if (row?.amountAtomic) {
    const got = receiptAmountAtomic(receipt);
    if (!got || got !== row.amountAtomic) return false;
  }
  return true;
}

export function publicReceiptUrl(shortId, apiHost) {
  const base = String(apiHost || 'https://api.chit402.com').replace(/\/$/, '');
  const id = String(shortId || '').replace(/^(?:chit|xfuel)-/i, '');
  return `${base}/receipt/${encodeURIComponent(`chit-${id}`)}`;
}

export async function fetchPublicReceipt(row, { fetchImpl = fetch, apiHost = 'https://api.chit402.com' } = {}) {
  const direct = row?.receiptId && FULL_ID_RE.test(row.receiptId) ? row.receiptId : '';
  const short = row?.parsedRef?.shortId || '';
  const startId = direct || (short ? `chit-${short}` : '');
  if (!startId) return { kind: 'missing', receipt: null };
  const base = String(apiHost || 'https://api.chit402.com').replace(/\/$/, '');
  try {
    const landing = await fetchImpl(`${base}/receipt/${encodeURIComponent(startId)}`, {
      method: 'GET',
      headers: { Accept: 'text/html' },
      redirect: 'follow',
      referrerPolicy: 'no-referrer',
    });
    if (landing.status === 404) return { kind: 'missing', receipt: null };
    if (!landing.ok && landing.status !== 200) return { kind: 'unavailable', receipt: null };
    const finalUrl = landing.url || `${base}/receipt/${encodeURIComponent(startId)}`;
    const jsonUrl = finalUrl.includes('?') ? `${finalUrl}&format=json` : `${finalUrl}?format=json`;
    const res = await fetchImpl(jsonUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'follow',
      referrerPolicy: 'no-referrer',
    });
    if (res.status === 404) return { kind: 'missing', receipt: null };
    if (!res.ok) return { kind: 'unavailable', receipt: null };
    const receipt = await res.json();
    return { kind: 'ok', receipt };
  } catch {
    return { kind: 'unavailable', receipt: null };
  }
}

export function classifyRow(row, fetchResult, { sample = false } = {}) {
  const parsed = row.parsedRef || parsePackRef(row.ref);
  if (sample || parsed?.missingHash || !parsed) {
    return {
      status: STATUS_NO_RECEIPT,
      note: sample || parsed?.missingHash
        ? 'No public receipt for this row.'
        : 'This row has no public receipt reference.',
    };
  }
  if (!fetchResult || fetchResult.kind === 'missing') {
    return { status: STATUS_NO_RECEIPT, note: 'No public receipt for this row.' };
  }
  if (fetchResult.kind !== 'ok' || !receiptMatchesRow(fetchResult.receipt, { ...row, parsedRef: parsed })) {
    return { status: STATUS_COULD_NOT, note: 'This row could not be checked against the public receipt.' };
  }
  return { status: STATUS_CHECKED, note: 'This row checks out against the public receipt.' };
}

export async function checkPackFiles(files, opts = {}) {
  const loaded = readPackFiles(files);
  if (!loaded.ok) {
    return {
      ok: false,
      error: loaded.error,
      summary: '',
      rows: [],
      reconciliation: { match: false, notes: [] },
      completeness: COMPLETENESS_NOTE,
      totals: checkedTotals([]),
    };
  }
  for (const name of PACK_CHECK_FILES) {
    if (loaded.files[name] == null) continue;
    if (name === 'manifest.json') {
      const parsed = parseManifest(loaded.files[name]);
      if (!parsed.ok) loaded.error = parsed.error;
    } else if (name === 'weekly-spend.csv') {
      const parsed = parseWeeklySpendCsv(loaded.files[name]);
      if (!parsed.ok) loaded.error = parsed.error;
    } else if (name === 'quickbooks.csv') {
      const parsed = parseQuickbooksCsv(loaded.files[name]);
      if (!parsed.ok) loaded.error = parsed.error;
    } else if (name === 'xero.csv') {
      const parsed = parseXeroCsv(loaded.files[name]);
      if (!parsed.ok) loaded.error = parsed.error;
    }
  }
  if (loaded.error && !PACK_CHECK_FILES.some((name) => loaded.files[name] != null && !loaded.error)) {
    // keep going only when at least one file parsed; otherwise surface the parse error
  }
  const parseError = firstParseError(loaded.files);
  if (parseError) {
    return {
      ok: false,
      error: parseError,
      summary: '',
      rows: [],
      reconciliation: { match: false, notes: [] },
      completeness: COMPLETENESS_NOTE,
      totals: checkedTotals([]),
    };
  }
  const reconciliation = reconcilePack(loaded.files);
  const sample = reconciliation.manifest?.sample === true;
  const sourceRows = collectCheckRows(loaded.files);
  const rows = [];
  for (const row of sourceRows) {
    const parsed = row.parsedRef || parsePackRef(row.ref);
    let fetched = null;
    if (!sample && parsed && !parsed.missingHash) {
      fetched = await fetchPublicReceipt({ ...row, parsedRef: parsed }, opts);
    }
    const verdict = classifyRow({ ...row, parsedRef: parsed }, fetched, { sample });
    rows.push({
      ref: parsed?.ref || row.ref || '',
      payee: row.payee || '',
      amount: row.amountDecimal || '',
      asset: row.asset || assetForRail(row.rail) || 'USDC',
      rail: row.rail || '',
      refund: !!row.refund,
      amountDecimal: row.amountDecimal || '',
      status: verdict.status,
      note: verdict.note,
    });
  }
  const checked = rows.filter((row) => row.status === STATUS_CHECKED).length;
  const totals = checkedTotals(rows);
  return {
    ok: true,
    error: loaded.error || '',
    summary: `${checked} of ${rows.length} rows check out`,
    rows,
    reconciliation,
    completeness: COMPLETENESS_NOTE,
    totals,
    sample,
  };
}

function firstParseError(files) {
  if (files['manifest.json'] != null) {
    const parsed = parseManifest(files['manifest.json']);
    if (!parsed.ok) return parsed.error;
  }
  if (files['weekly-spend.csv'] != null) {
    const parsed = parseWeeklySpendCsv(files['weekly-spend.csv']);
    if (!parsed.ok) return parsed.error;
  }
  if (files['quickbooks.csv'] != null) {
    const parsed = parseQuickbooksCsv(files['quickbooks.csv']);
    if (!parsed.ok) return parsed.error;
  }
  if (files['xero.csv'] != null) {
    const parsed = parseXeroCsv(files['xero.csv']);
    if (!parsed.ok) return parsed.error;
  }
  return '';
}

export function packCheckView(result) {
  const totals = result?.totals || checkedTotals([]);
  const spendParts = [];
  if (totals.spend.USDC !== '0' || (totals.spend.USD === '0' && totals.refunds.USDC === '0' && totals.refunds.USD === '0')) {
    spendParts.push(moneyLabel(totals.spend.USDC, 'USDC'));
  }
  if (totals.spend.USD !== '0' || totals.refunds.USD !== '0') spendParts.push(moneyLabel(totals.spend.USD, 'USD'));
  const refundParts = [];
  if (totals.refunds.USDC !== '0') refundParts.push(moneyLabel(totals.refunds.USDC, 'USDC'));
  if (totals.refunds.USD !== '0') refundParts.push(moneyLabel(totals.refunds.USD, 'USD'));
  return {
    summary: result?.summary || '',
    spend: spendParts.join(' · '),
    refunds: refundParts.length ? `Refunds ${refundParts.join(' · ')}` : '',
    completeness: result?.completeness || COMPLETENESS_NOTE,
    reconciliation: result?.reconciliation?.notes || [],
    rows: Array.isArray(result?.rows) ? result.rows : [],
    error: result?.error || '',
  };
}
