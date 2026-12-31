/**
 * Browser-side Accountant Pack checker.
 * File contents stay in the page. The only network calls are public receipt reads.
 */
import {
  addDecimalStrings,
  atomicToUsdcDecimal,
  formatReportUsd,
  readZipEntries,
} from './accountantPack.mjs';
import { receiptSeller, verifyPublicPackReceipt } from './packReceiptVerify.mjs';
import { SHIPPED_SAMPLE_LIVE_ROW, SHIPPED_SAMPLE_ROWS } from './sampleTreasury.mjs';

export const PACK_CHECK_FILES = ['weekly-spend.csv', 'quickbooks.csv', 'xero.csv', 'manifest.json'];
export const COMPLETENESS_NOTE = 'Completeness is not checked. This proves the rows shown, not that nothing is missing.';
export const SAMPLE_PACK_NOTE = 'This is the sample pack. Sample rows have no public receipts.';
export const SAMPLE_ROWS_NOTE = "Sample rows aren't checked.";
export const SAMPLE_CLAIM_NOTE = "This file says it's a sample pack.";
export const STATUS_CHECKED = 'Verified';
export const STATUS_VERIFIED_AMOUNT = 'Receipt verified, amount matches';
export const STATUS_MISMATCH = 'Mismatch';
export const STATUS_COULD_NOT = STATUS_MISMATCH;
export const STATUS_UNVERIFIED = STATUS_MISMATCH;
export const STATUS_UNKNOWN = 'Unknown';
export const STATUS_UNREADABLE = STATUS_UNKNOWN;
export const STATUS_UNREACHABLE = STATUS_UNKNOWN;
export const STATUS_NO_RECEIPT = STATUS_UNKNOWN;
export const STATUS_SAMPLE = 'Sample row, not checked';
export const VERIFY_FAIL_NOTE = "The signature or proof doesn't verify.";
export const SELLER_UNCHECKED_NOTE = "Seller name isn't on the receipt, not checked.";
export const SELLER_WALLET_UNCHECKED_NOTE = "Seller wallet isn't on the receipt, not checked.";
export const WEEKLY_ID_ONLY_NOTE = 'This reference has no leaf, so only the receipt id was matched.';
export const DUPLICATE_REF_NOTE = 'This reference appears more than once.';
export const EXCLUDED_ROW_NOTE = 'An excluded row is on weekly-spend.csv and left out of the bank files.';
export const RECEIPT_FETCH_TIMEOUT_MS = 10000;
const STATUS_ORDER = [
  STATUS_MISMATCH,
  STATUS_UNKNOWN,
  STATUS_VERIFIED_AMOUNT,
  STATUS_CHECKED,
  STATUS_SAMPLE,
];

const USDC_RAILS = new Set(['usdc', 'base', 'solana', 'sol', 'eip155:8453']);
const USD_RAILS = new Set(['stripe', 'card', 'cards']);
const REF_RE = /^chit:([A-Za-z0-9._-]+):(none|[0-9a-f]{16})$/i;
const REF_SHAPE_RE = /^chit:([A-Za-z0-9._-]+):([A-Za-z0-9]+)$/i;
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
  const leaf = match[2].toLowerCase();
  return {
    ref: raw,
    shortId: match[1],
    leaf,
    missingHash: leaf === 'none',
  };
}

export function packRefReadable(value) {
  const raw = textCell(value).trim();
  if (!raw) return true;
  if (parsePackRef(raw)) return true;
  return !REF_SHAPE_RE.test(raw);
}

export function refFromQuickbooksDescription(description) {
  const text = textCell(description);
  const wrapped = text.match(/\(Chit receipt (chit:[A-Za-z0-9._-]+:(?:none|[0-9a-f]{16}))\)\s*$/i);
  if (wrapped) return parsePackRef(wrapped[1]);
  const bare = text.match(/(?:^|\s)(chit:[A-Za-z0-9._-]+:(?:none|[0-9a-f]{16}))\s*$/i);
  return bare ? parsePackRef(bare[1]) : null;
}

function rawQuickbooksRef(description) {
  const text = textCell(description);
  const wrapped = text.match(/\(Chit receipt (chit:[^)]+)\)\s*$/i);
  if (wrapped) return wrapped[1].trim();
  const bare = text.match(/(?:^|\s)(chit:\S+)\s*$/i);
  return bare ? bare[1].trim() : '';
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
      ref: parsedRef ? parsedRef.ref : rawQuickbooksRef(row[1]),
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
      ref: parsedRef ? parsedRef.ref : textCell(row[4]).trim(),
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

export function formatPackAmount(atomic, asset) {
  const formatted = formatReportUsd(String(atomic ?? '').trim().replace(/^-/, ''));
  if (!formatted || !asset) return '';
  return `${formatted} ${asset}`;
}

function moneyLabel(decimal, asset) {
  const atomic = decimalToAtomic(String(decimal || '0').replace(/^-/, '') || '0');
  return formatPackAmount(atomic || '0', asset) || `$0.00 ${asset}`;
}

function isCardRail(rail) {
  return USD_RAILS.has(String(rail || '').toLowerCase());
}

export function normalizeSeller(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function sellersMatch(left, right) {
  const a = normalizeSeller(left);
  const b = normalizeSeller(right);
  if (!a || !b) return true;
  return a === b;
}

function walletId(value) {
  const raw = String(value || '').trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(raw)) return raw.toLowerCase();
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw)) return raw;
  return '';
}

export function receiptWallet(receipt) {
  return walletId(receipt?.pay_to || receipt?.payee || '');
}

export function sellerCheck(receipt, row) {
  const packWallet = walletId(row?.payee);
  const receiptPayee = receiptWallet(receipt);
  if (packWallet && receiptPayee) {
    return { checked: true, match: packWallet === receiptPayee, file: row.payee, receipt: receipt.pay_to || receipt.payee, kind: 'wallet' };
  }
  if (packWallet && !receiptPayee) {
    return { checked: false, match: true, file: row.payee, receipt: '', kind: 'wallet' };
  }
  const receiptName = receiptSeller(receipt);
  if (receiptName && row?.payee && !packWallet) {
    return { checked: true, match: sellersMatch(receiptName, row.payee), file: row.payee, receipt: receiptName };
  }
  return { checked: false, match: true, file: row?.payee || '', receipt: '' };
}

export function receiptLeafHash(receipt) {
  return String(receipt?.inclusion?.leaf_hash || receipt?.inclusion?.leaf || '').toLowerCase();
}

function rowWasChecked(status) {
  return status === STATUS_CHECKED || status === STATUS_VERIFIED_AMOUNT;
}

function rowSampleId(row, parsed) {
  if (parsed?.shortId) return String(parsed.shortId);
  const receiptId = String(row?.receiptId || '').trim();
  if (!receiptId) return '';
  const uuid = receiptId.match(/(?:chit|xfuel)-([0-9a-f]{8})/i);
  if (uuid) return uuid[1].toLowerCase();
  return receiptId.replace(/^chit-/i, '');
}

function shippedRowMatch(list, row, parsed, used) {
  const id = rowSampleId(row, parsed);
  const seller = String(row?.payee || '');
  const amount = String(row?.amountAtomic || '');
  const index = list.findIndex((item, itemIndex) => {
    if (used?.has(itemIndex)) return false;
    if (item.seller !== seller || item.amountAtomic !== amount) return false;
    if (item.packId) return id === item.packId;
    return !id;
  });
  if (index < 0) return null;
  used?.add(index);
  return list[index];
}

export function shippedSampleRow(row, used) {
  const parsed = row?.parsedRef || parsePackRef(row?.ref);
  return shippedRowMatch(SHIPPED_SAMPLE_ROWS, row, parsed, used);
}

function shippedLiveRow(row, parsed) {
  const id = rowSampleId(row, parsed);
  return id === SHIPPED_SAMPLE_LIVE_ROW.packId
    && String(row?.payee || '') === SHIPPED_SAMPLE_LIVE_ROW.seller
    && String(row?.amountAtomic || '') === SHIPPED_SAMPLE_LIVE_ROW.amountAtomic
    && !!parsed
    && !parsed.missingHash
    && String(parsed.leaf || '').toLowerCase() === SHIPPED_SAMPLE_LIVE_ROW.leaf;
}

function sampleRowSkipped(sample, row, parsed, shippedSample) {
  return sample === true && shippedSample === true && (!parsed || parsed.missingHash || row?.card || isCardRail(row?.rail));
}

export function checkedTotals(rows) {
  const spend = { USDC: '0', USD: '0' };
  const refunds = { USDC: '0', USD: '0' };
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!rowWasChecked(row.status)) continue;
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
      if (!bucket || bucket.sum == null || bucket.sum === '') {
        notes.push('A manifest bucket sum is missing.');
      }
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
      const refundRows = finance?.ok
        ? finance.rows.filter((row) => row.refund).map((row) => ({ amountAtomic: row.amountAtomic, payee: row.payee, used: false }))
        : [];
      const weeklySum = weekly.rows.reduce((sum, row) => {
        const decimal = row.amountDecimal || '0';
        const hit = refundRows.find((item) => (
          !item.used
          && item.amountAtomic
          && item.amountAtomic === row.amountAtomic
          && sellersMatch(item.payee, row.payee)
        ));
        if (hit) {
          hit.used = true;
          return addDecimalStrings(sum, negateDecimal(decimal));
        }
        if (String(decimal).startsWith('-')) return addDecimalStrings(sum, decimal);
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

  if (weeklyRows.length && finance.length) {
    const unused = finance.map((row, index) => ({ row, index, used: false }));
    for (const weekly of weeklyRows) {
      const hit = unused.find((item) => (
        !item.used
        && item.row.amountAtomic
        && item.row.amountAtomic === weekly.amountAtomic
        && sellersMatch(item.row.payee, weekly.payee)
      )) || unused.find((item, _index, list) => (
        !item.used
        && item.row.amountAtomic
        && item.row.amountAtomic === weekly.amountAtomic
        && list.filter((other) => !other.used && other.row.amountAtomic === weekly.amountAtomic).length === 1
      ));
      if (hit) hit.used = true;
      const financeRow = hit?.row;
      const rail = weekly.rail || financeRow?.rail || '';
      rows.push({
        ...(financeRow || weekly),
        source: weekly.source,
        time: weekly.time,
        trust: weekly.trust,
        payee: walletId(weekly.payee) ? weekly.payee : (weekly.payee || financeRow?.payee || ''),
        amountAtomic: weekly.amountAtomic || financeRow?.amountAtomic || '',
        amountDecimal: weekly.amountDecimal || financeRow?.amountDecimal || '',
        rail,
        asset: assetForRail(rail) || 'USDC',
        receiptUrl: weekly.receiptUrl || '',
        receiptId: weekly.receiptId || '',
        ref: financeRow?.ref || '',
        parsedRef: financeRow?.parsedRef || null,
        refund: !!financeRow?.refund,
        card: isCardRail(rail),
      });
    }
    return rows;
  }

  if (weeklyRows.length) {
    for (const row of weeklyRows) {
      const parsedRef = weeklyOnlyRef(row);
      rows.push({
        ...row,
        asset: assetForRail(row.rail) || 'USDC',
        ref: parsedRef ? parsedRef.ref : '',
        parsedRef,
        refund: false,
        card: isCardRail(row.rail),
      });
    }
    return rows;
  }

  if (finance.length) {
    for (const row of finance) {
      rows.push({
        ...row,
        receiptUrl: '',
        receiptId: '',
        rail: row.rail,
        asset: assetForRail(row.rail) || 'USDC',
        card: isCardRail(row.rail),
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

  return rows;
}

function weeklyOnlyRef(row) {
  const receiptId = String(row?.receiptId || '');
  const short = receiptId ? receiptId.replace(/^(?:chit|xfuel)-/i, '').slice(0, 8) : '';
  if (!short || !receiptId) return null;
  return { ref: receiptId, shortId: short, leaf: 'weekly', missingHash: false };
}

export function receiptAmountAtomic(receipt) {
  const value = receipt?.amount_settled ?? receipt?.amount_gross ?? '';
  const raw = String(value).trim();
  return ATOMIC_RE.test(raw) ? raw : '';
}

export function receiptMatchesRow(receipt, row) {
  return receiptBodyReadable(receipt) && receiptMismatches(receipt, row).length === 0;
}

export function copyPackFileList(list) {
  return Array.from(list || []);
}

export function receiptBodyReadable(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return false;
  return receipt.task_id != null
    || receipt.receipt_id != null
    || receipt.public_attestation != null
    || receipt.inclusion != null
    || receipt.amount_settled != null;
}

export function receiptMismatches(receipt, row) {
  const misses = [];
  if (!receiptBodyReadable(receipt)) return misses;
  const id = String(receipt.task_id || receipt.receipt_id || '');
  const short = row?.parsedRef?.shortId || '';
  if (short && !id.toLowerCase().includes(short.toLowerCase())) {
    misses.push({
      field: 'Receipt id',
      file: short,
      receipt: id || 'no receipt id',
    });
  }
  if (row?.amountAtomic) {
    const got = receiptAmountAtomic(receipt);
    if (!got || got !== row.amountAtomic) {
      misses.push({
        field: 'Amount',
        file: formatPackAmount(row.amountAtomic, row.asset || assetForRail(row.rail) || 'USDC') || row.amountAtomic,
        receipt: got
          ? (formatPackAmount(got, row.asset || assetForRail(row.rail) || 'USDC') || got)
          : 'no amount',
      });
    }
  }
  const leaf = String(row?.parsedRef?.leaf || '').toLowerCase();
  if (leaf && leaf !== 'none' && leaf !== 'weekly') {
    const got = receiptLeafHash(receipt);
    if (!got.startsWith(leaf)) {
      misses.push({ field: 'Leaf', file: leaf, receipt: got.slice(0, 16) || 'no leaf' });
    }
  }
  const seller = sellerCheck(receipt, row);
  if (seller.checked && !seller.match) {
    misses.push({ field: 'Seller', file: seller.file, receipt: seller.receipt });
  }
  return misses;
}

export function joinPackNotes(notes) {
  return (Array.isArray(notes) ? notes : [notes])
    .map((note) => String(note || '').trim())
    .filter(Boolean)
    .map((note) => (/[.!?]$/.test(note) ? note : `${note}.`))
    .join(' ');
}

export function mismatchNote(misses) {
  return (Array.isArray(misses) ? misses : []).map((miss) => {
    if (miss.field === 'Amount') return `Amount in file ${miss.file}, receipt says ${miss.receipt}.`;
    if (miss.field === 'Receipt id') return `Receipt id in file ${miss.file}, receipt says ${miss.receipt}.`;
    return `${miss.field} in file ${miss.file}, receipt says ${miss.receipt}.`;
  }).join(' ');
}

export function publicReceiptUrl(shortId, apiHost) {
  const base = String(apiHost || 'https://api.chit402.com').replace(/\/$/, '');
  const id = String(shortId || '').replace(/^(?:chit|xfuel)-/i, '');
  return `${base}/receipt/${encodeURIComponent(`chit-${id}`)}`;
}

function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(new Error('timeout'));
    }, timeoutMs);
  });
  timeout.catch(() => {});
  const pending = Promise.resolve().then(() => fetchImpl(url, { ...init, signal: controller?.signal }));
  pending.catch(() => {});
  return Promise.race([pending, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function fetchPublicReceipt(row, {
  fetchImpl = fetch,
  apiHost = 'https://api.chit402.com',
  timeoutMs = RECEIPT_FETCH_TIMEOUT_MS,
} = {}) {
  const direct = row?.receiptId && FULL_ID_RE.test(row.receiptId) ? row.receiptId : '';
  const short = row?.parsedRef?.shortId || '';
  const startId = direct || (short ? `chit-${short}` : '');
  if (!startId) return { kind: 'missing', receipt: null };
  const base = String(apiHost || 'https://api.chit402.com').replace(/\/$/, '');
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : RECEIPT_FETCH_TIMEOUT_MS;
  try {
    const landing = await fetchWithTimeout(fetchImpl, `${base}/receipt/${encodeURIComponent(startId)}`, {
      method: 'GET',
      headers: { Accept: 'text/html' },
      redirect: 'follow',
      referrerPolicy: 'no-referrer',
    }, limit);
    if (landing.status === 404) return { kind: 'missing', receipt: null };
    if (!landing.ok && landing.status !== 200) return { kind: 'unavailable', receipt: null };
    const finalUrl = landing.url || `${base}/receipt/${encodeURIComponent(startId)}`;
    const jsonUrl = finalUrl.includes('?') ? `${finalUrl}&format=json` : `${finalUrl}?format=json`;
    const res = await fetchWithTimeout(fetchImpl, jsonUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'follow',
      referrerPolicy: 'no-referrer',
    }, limit);
    if (res.status === 404) return { kind: 'missing', receipt: null };
    if (!res.ok) return { kind: 'unavailable', receipt: null };
    const receipt = await res.json();
    return { kind: 'ok', receipt };
  } catch {
    return { kind: 'unavailable', receipt: null };
  }
}

export function classifyRow(row, fetchResult, { sample = false, shippedSample = false } = {}) {
  const parsed = row.parsedRef || parsePackRef(row.ref);
  if (!parsed && row?.ref && !packRefReadable(row.ref)) {
    return { status: STATUS_UNKNOWN, note: 'Reference not readable.' };
  }
  if (fetchResult?.kind === 'ok' && receiptBodyReadable(fetchResult.receipt) && fetchResult.verified === false) {
    return { status: STATUS_MISMATCH, note: VERIFY_FAIL_NOTE };
  }
  if (sampleRowSkipped(sample, row, parsed, shippedSample)) {
    return { status: STATUS_SAMPLE, note: '' };
  }
  if (row?.card || isCardRail(row?.rail) || parsed?.missingHash || !parsed) {
    return { status: STATUS_NO_RECEIPT, note: 'No public receipt.' };
  }
  if (!fetchResult || fetchResult.kind === 'missing') {
    return { status: STATUS_NO_RECEIPT, note: 'No public receipt.' };
  }
  if (fetchResult.kind !== 'ok') {
    return { status: STATUS_UNREACHABLE, note: "Couldn't reach the receipt.", retry: true };
  }
  if (!receiptBodyReadable(fetchResult.receipt)) {
    return { status: STATUS_UNREADABLE, note: "Couldn't read the receipt." };
  }
  if (fetchResult.verified !== true) {
    return { status: STATUS_MISMATCH, note: VERIFY_FAIL_NOTE };
  }
  const misses = receiptMismatches(fetchResult.receipt, { ...row, parsedRef: parsed });
  if (misses.length) {
    return { status: STATUS_MISMATCH, note: mismatchNote(misses) };
  }
  const notes = [];
  if (parsed?.leaf === 'weekly') notes.push(WEEKLY_ID_ONLY_NOTE);
  const seller = sellerCheck(fetchResult.receipt, row);
  if (!seller.checked) {
    notes.push(seller.kind === 'wallet' ? SELLER_WALLET_UNCHECKED_NOTE : SELLER_UNCHECKED_NOTE);
    return { status: STATUS_VERIFIED_AMOUNT, note: joinPackNotes(notes) };
  }
  return { status: STATUS_CHECKED, note: joinPackNotes(notes) };
}

export function statusSummary(rows, { sample = false } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const count = (status) => list.filter((row) => row.status === status).length;
  const parts = [];
  const checked = count(STATUS_CHECKED);
  const amountOnly = count(STATUS_VERIFIED_AMOUNT);
  const mismatch = count(STATUS_MISMATCH);
  const unknown = count(STATUS_UNKNOWN);
  const sampleSkipped = count(STATUS_SAMPLE);
  if (mismatch) parts.push(`${mismatch} mismatch`);
  if (unknown) parts.push(`${unknown} unknown`);
  if (checked) parts.push(`${checked} verified`);
  if (amountOnly) parts.push(`${amountOnly} amount only`);
  if (sampleSkipped === 1) parts.push('1 sample row not checked');
  if (sampleSkipped > 1) parts.push(`${sampleSkipped} sample rows not checked`);
  if (parts.length) return parts.join(' · ');
  return sample ? SAMPLE_ROWS_NOTE : SAMPLE_PACK_NOTE;
}

export function orderPackRows(rows) {
  const list = Array.isArray(rows) ? rows.slice() : [];
  return list.sort((left, right) => {
    const a = STATUS_ORDER.indexOf(left?.status);
    const b = STATUS_ORDER.indexOf(right?.status);
    return (a === -1 ? STATUS_ORDER.length : a) - (b === -1 ? STATUS_ORDER.length : b);
  });
}

export function flagDuplicateRefs(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const counts = new Map();
  for (const row of list) {
    const ref = String(row?.ref || '');
    if (!ref) continue;
    counts.set(ref, (counts.get(ref) || 0) + 1);
  }
  for (const row of list) {
    const ref = String(row?.ref || '');
    if (ref && counts.get(ref) > 1) {
      row.duplicate = true;
      row.note = joinPackNotes([row.note, DUPLICATE_REF_NOTE]);
    }
  }
  return list;
}

export function packCoverageNote(files, rows) {
  const weekly = files?.['weekly-spend.csv'] != null ? parseWeeklySpendCsv(files['weekly-spend.csv']) : null;
  if (!weekly?.ok) return '';
  const cardCount = weekly.rows.filter((row) => isCardRail(row.rail)).length;
  const shown = Array.isArray(rows) ? rows.length : 0;
  if (shown !== weekly.rows.length) {
    return `${shown} of ${weekly.rows.length} weekly-spend.csv rows are listed.`;
  }
  const cardRows = (Array.isArray(rows) ? rows : []).filter((row) => row?.card || isCardRail(row?.rail));
  if (cardRows.length && cardRows.every((row) => row.status === STATUS_SAMPLE)) return '';
  if (cardCount === 1) return '1 card row has no onchain receipt.';
  if (cardCount > 1) return `${cardCount} card rows have no onchain receipt.`;
  return '';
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
      coverage: '',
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
      coverage: '',
      totals: checkedTotals([]),
    };
  }
  const reconciliation = reconcilePack(loaded.files);
  const sample = reconciliation.manifest?.sample === true;
  const sourceRows = collectCheckRows(loaded.files);
  const rows = [];
  const usedSamples = new Set();
  let unmatchedSampleClaim = false;
  for (const row of sourceRows) {
    const parsed = row.parsedRef || parsePackRef(row.ref);
    const card = !!row.card || isCardRail(row.rail);
    const shippedSample = !!shippedSampleRow({ ...row, parsedRef: parsed }, usedSamples);
    if (!shippedSample && !shippedLiveRow({ ...row, parsedRef: parsed }, parsed)) unmatchedSampleClaim = true;
    let fetched = null;
    if (!card && parsed && !parsed.missingHash) {
      fetched = await fetchPublicReceipt({ ...row, parsedRef: parsed }, opts);
      if (fetched?.kind === 'ok') {
        if (!receiptBodyReadable(fetched.receipt)) {
          fetched = { kind: 'ok', receipt: fetched.receipt, verified: false };
        } else {
          const verify = opts.verifyImpl || verifyPublicPackReceipt;
          let checked = null;
          try {
            checked = await verify(fetched.receipt);
          } catch {
            checked = { ok: false, verdict: 'INVALID' };
          }
          if (checked == null) checked = { ok: false, verdict: 'INVALID' };
          fetched = { kind: 'ok', receipt: fetched.receipt, verified: checked?.ok === true && (checked?.verdict === 'VERIFIED' || checked?.verdict === 'VERIFIED_PUBLIC') };
        }
      }
    }
    const verdict = classifyRow({ ...row, parsedRef: parsed, card }, fetched, { sample, shippedSample });
    const asset = row.asset || assetForRail(row.rail) || 'USDC';
    rows.push({
      ref: parsed?.ref || row.ref || '',
      payee: row.payee || '',
      amount: formatPackAmount(row.amountAtomic, asset),
      amountAtomic: row.amountAtomic || '',
      asset,
      rail: row.rail || '',
      refund: !!row.refund,
      amountDecimal: String(row.amountDecimal || '').replace(/^-/, ''),
      status: verdict.status,
      note: verdict.note,
      retry: !!verdict.retry,
    });
  }
  flagDuplicateRefs(rows);
  const ordered = orderPackRows(rows);
  const totals = checkedTotals(ordered);
  return {
    ok: true,
    error: loaded.error || '',
    summary: statusSummary(ordered, { sample }),
    coverage: packCoverageNote(loaded.files, ordered),
    excluded: EXCLUDED_ROW_NOTE,
    rows: ordered,
    reconciliation,
    completeness: COMPLETENESS_NOTE,
    totals,
    sample,
    sampleNote: ordered.some((row) => row.status === STATUS_SAMPLE) ? SAMPLE_ROWS_NOTE : '',
    sampleClaim: sample && unmatchedSampleClaim ? SAMPLE_CLAIM_NOTE : '',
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
    coverage: result?.coverage || '',
    sampleNote: result?.sampleNote || '',
    sampleClaim: result?.sampleClaim || '',
    excluded: result?.excluded || EXCLUDED_ROW_NOTE,
    reconciliation: result?.reconciliation?.notes || [],
    rows: Array.isArray(result?.rows) ? result.rows : [],
    error: result?.error || '',
  };
}
