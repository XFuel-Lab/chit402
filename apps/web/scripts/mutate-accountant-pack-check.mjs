#!/usr/bin/env node
/**
 * Accountant Pack checker mutation runner.
 * A mutant is killed only when a named test fails with ERR_ASSERTION.
 * Source-scan tests are not run, so they cannot kill a mutant.
 *
 * From the repo root:
 *   node apps/web/scripts/mutate-accountant-pack-check.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');
const repoRoot = resolve(webRoot, '../..');
const checker = resolve(webRoot, 'src/lib/accountantPackCheck.mjs');
const verifier = resolve(webRoot, 'src/lib/packReceiptVerify.mjs');
const lockPath = '/workspace/tmp/mutant.lock';
const MUTANT_TIMEOUT_MS = 180000;

if (!process.env.ACCOUNTANT_PACK_MUTATE_LOCKED) {
  const locked = spawnSync(
    'flock',
    ['-x', lockPath, process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: 'inherit', env: { ...process.env, ACCOUNTANT_PACK_MUTATE_LOCKED: '1' } },
  );
  process.exit(locked.status ?? 1);
}

const pristineDir = mkdtempSync(resolve(tmpdir(), 'accountant-pack-check-pristine-'));
const pristineChecker = resolve(pristineDir, 'accountantPackCheck.mjs');
const pristineVerifier = resolve(pristineDir, 'packReceiptVerify.mjs');
copyFileSync(checker, pristineChecker);
copyFileSync(verifier, pristineVerifier);
const originalChecker = readFileSync(pristineChecker, 'utf8');
const originalVerifier = readFileSync(pristineVerifier, 'utf8');
const treeBefore = gitStatus();

const mutants = [
  { id: 'C01', file: 'checker', find: 'return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;', replace: 'return raw;', note: 'BOM stays on the first header' },
  { id: 'C02', file: 'checker', find: "const source = stripBom(text).replace(/\\r\\n/g, '\\n').replace(/\\r/g, '\\n');", replace: 'const source = stripBom(text);', note: 'CRLF stays inside CSV cells' },
  { id: 'C03', file: 'checker', find: "if (quoted) return { ok: false, error: 'This CSV has an unclosed quote.', rows: [] };", replace: 'if (false) return { ok: false, error: \'This CSV has an unclosed quote.\', rows: [] };', note: 'unclosed quote still parses' },
  { id: 'C04', file: 'checker', find: 'const REF_RE = /^chit:([A-Za-z0-9._-]+):(none|[0-9a-f]{16})$/i;', replace: 'const REF_RE = /^chit:([A-Za-z0-9._-]+):(none|[0-9a-f]{15})$/i;', note: 'leaf hash accepts 15 hex characters' },
  { id: 'C05', file: 'checker', find: 'missingHash: leaf === \'none\',', replace: 'missingHash: false,', note: 'none leaf is treated as a public hash' },
  { id: 'C06', file: 'checker', find: "if (header[0] !== 'Date' || header[1] !== 'Description' || header[2] !== 'Amount') {", replace: "if (header[0] !== 'Date' || header[1] !== 'Description') {", note: 'QuickBooks amount header is ignored' },
  { id: 'C07', file: 'checker', find: "if (header[0] !== '*Date' || header[1] !== '*Amount' || header[4] !== 'Reference') {", replace: "if (header[0] !== '*Date' || header[1] !== '*Amount') {", note: 'Xero reference header is ignored' },
  { id: 'C08', file: 'checker', find: "if (time < 0 || amount < 0 || rail < 0) {", replace: 'if (time < 0 || amount < 0) {', note: 'weekly rail column is optional' },
  { id: 'C09', file: 'checker', find: "if (!data || typeof data !== 'object' || !Array.isArray(data.rows)) {", replace: "if (!data || typeof data !== 'object') {", note: 'manifest without rows still parses' },
  { id: 'C10', file: 'checker', find: "if (base === 'manifest.json') return 'manifest.json';", replace: "if (base === 'manifest.json' || base === 'book-audit.json') return 'manifest.json';", note: 'book audit is read as the manifest' },
  { id: 'C11', file: 'checker', find: "if (!kind) {", replace: 'if (false) {', note: 'a wrong file is accepted' },
  { id: 'C12', file: 'checker', find: "if (!entries.length) {", replace: 'if (false) {', note: 'an empty zip is accepted' },
  { id: 'C13', file: 'checker', find: 'if (frac.length > 6) return \'\';', replace: 'if (frac.length > 8) return \'\';', note: 'seven decimal places still become atomic units' },
  { id: 'C14', file: 'checker', find: "if (row.refund) refunds[asset] = addDecimalStrings(refunds[asset], amount);", replace: "if (row.refund) spend[asset] = addDecimalStrings(spend[asset], amount);", note: 'refunds count as spend' },
  { id: 'C15', file: 'checker', find: "if (asset !== 'USDC' && asset !== 'USD') continue;", replace: "if (asset !== 'USDC') continue;", note: 'USD checked spend is dropped' },
  { id: 'C16', file: 'checker', find: '&& Number(manifest.row_count) === manifest.rows.length;', replace: '&& Number(manifest.row_count) !== manifest.rows.length;', note: 'manifest row count match is inverted' },
  { id: 'C17', file: 'checker', find: 'if (finance.rows.length !== manifest.rows.length || financeSum !== included) {', replace: 'if (finance.rows.length !== manifest.rows.length) {', note: 'bank sum mismatch is ignored' },
  { id: 'C18', file: 'checker', find: 'if (weekly.rows.length !== manifest.rows.length + excludedCount || weeklySum !== total) {', replace: 'if (weekly.rows.length !== manifest.rows.length + excludedCount) {', note: 'weekly sum mismatch is ignored' },
  { id: 'C19', file: 'checker', find: 'if (row?.card || isCardRail(row?.rail) || parsed?.missingHash || !parsed) {', replace: 'if (row?.card || isCardRail(row?.rail) || !parsed) {', note: 'missing hash still fetches a public receipt' },
  { id: 'C20', file: 'checker', find: "if (!fetchResult || fetchResult.kind === 'missing') {", replace: "if (!fetchResult) {", note: 'a missing public receipt is not a calm no-receipt result' },
  { id: 'C21', file: 'checker', find: "if (!got || got !== row.amountAtomic) {", replace: 'if (!got) {', note: 'receipt amount mismatch still checks out' },
  { id: 'C22', file: 'checker', find: 'if (short && !id.toLowerCase().includes(short.toLowerCase())) {', replace: 'if (false) {', note: 'receipt id mismatch still checks out' },
  { id: 'C23', file: 'checker', find: "if (landing.status === 404) return { kind: 'missing', receipt: null };", replace: "if (landing.status === 404) return { kind: 'ok', receipt: {} };", note: 'a missing receipt is treated as fetched' },
  { id: 'C24', file: 'checker', find: "export const COMPLETENESS_NOTE = 'Completeness is not checked. This proves the rows shown, not that nothing is missing.';", replace: "export const COMPLETENESS_NOTE = 'All rows are complete.';", note: 'completeness note claims nothing is missing' },
  { id: 'C25', file: 'checker', find: "if (checked) parts.push(`${checked} verified`);", replace: "if (checked) parts.push(`${checked + 1} verified`);", note: 'summary counts every row as checked' },
  { id: 'C26', file: 'checker', find: "if (totals.spend.USD !== '0' || totals.refunds.USD !== '0') spendParts.push(moneyLabel(totals.spend.USD, 'USD'));", replace: "if (totals.spend.USD !== '0') spendParts.push(moneyLabel(totals.spend.USD, 'USDC'));", note: 'USD spend is labeled USDC' },
  { id: 'C27', file: 'checker', find: "refund: amount !== '' && !amount.startsWith('-'),", replace: "refund: amount !== '' && amount.startsWith('-'),", note: 'spend rows are treated as refunds' },
  { id: 'C28', file: 'checker', find: "if (USD_RAILS.has(key)) return 'USD';", replace: "if (USD_RAILS.has(key)) return 'USDC';", note: 'card rails are labeled USDC' },
  { id: 'C29', file: 'checker', find: "const wrapped = text.match(/\\(Chit receipt (chit:[A-Za-z0-9._-]+:(?:none|[0-9a-f]{16}))\\)\\s*$/i);", replace: "const wrapped = text.match(/\\(Chit receipt (chit:[A-Za-z0-9._-]+:(?:none|[0-9a-f]{16}))\\)/i);", note: 'QuickBooks ref can sit anywhere in the description' },
  { id: 'C30', file: 'checker', find: "return raw.startsWith(\"'\") ? raw.slice(1) : raw;", replace: 'return raw;', note: 'formula apostrophe stays on the cell' },
  { id: 'C31', file: 'checker', find: "export const SAMPLE_PACK_NOTE = 'This is the sample pack. Sample rows have no public receipts.';", replace: "export const SAMPLE_PACK_NOTE = '0 of 5 rows check out';", note: 'sample pack still says zero rows check out' },
  { id: 'C32', file: 'checker', find: "if (miss.field === 'Amount') return `Amount in file ${miss.file}, receipt says ${miss.receipt}.`;", replace: "if (miss.field === 'Amount') return 'This row could not be checked against the public receipt.';", note: 'amount mismatch hides the file and receipt values' },
  { id: 'C33', file: 'checker', find: "return `${formatted} ${asset}`;", replace: "return `-${formatted} ${asset}`;", note: 'spend amounts keep a minus sign' },
  { id: 'C34', file: 'checker', find: 'if (weeklyRows.length) {', replace: 'if (false) {', note: 'weekly card and excluded rows are dropped from the list' },
  { id: 'C35', file: 'checker', find: "if (fetchResult.kind !== 'ok') {", replace: "if (false) {", note: 'a lookup failure is treated as a match' },
  { id: 'C36', file: 'checker', find: "export const STATUS_CHECKED = 'Verified';", replace: "export const STATUS_CHECKED = 'Checked';", note: 'checked status stays the old label' },
  { id: 'C37', file: 'checker', find: "if (cardCount > 1) return `${cardCount} card rows have no onchain receipt.`;", replace: "if (cardCount > 1) return '';", note: 'card row count is omitted from the coverage line' },

  { id: 'V03', file: 'checker', find: 'if (fetchResult.verified !== true) {', replace: 'if (false) {', note: 'an unverified receipt can still check out' },
  { id: 'V05', file: 'checker', find: 'if (!receiptBodyReadable(fetchResult.receipt)) {', replace: 'if (false) {', note: 'an unreadable receipt body is not rejected' },
  { id: 'V07', file: 'checker', find: 'return { status: STATUS_MISMATCH, note: VERIFY_FAIL_NOTE };', replace: 'return { status: STATUS_CHECKED, note: \'\' };', note: 'a failed verification is labeled verified' },
  { id: 'V08', file: 'checker', find: "fetched = { kind: 'ok', receipt: fetched.receipt, verified: checked?.ok === true && (checked?.verdict === 'VERIFIED' || checked?.verdict === 'VERIFIED_PUBLIC') };", replace: "fetched = { kind: 'ok', receipt: fetched.receipt, verified: true };", note: 'every fetched receipt is treated as verified' },
  { id: 'V09', file: 'verifier', find: 'if (leaf !== claims.log.leaf_hash) return fail(\'leaf_not_bound\');', replace: 'if (false) return fail(\'leaf_not_bound\');', note: 'a tampered leaf hash still verifies' },
  { id: 'V13', file: 'verifier', find: "if (!plain(attestation) || typeof attestation.jws !== 'string' || attestation.jws === '') {", replace: "if (!plain(attestation) || typeof attestation.jws !== 'string' || attestation.jws === '') return { ok: true, verdict: 'VERIFIED_PUBLIC', reason: null }; if (false) {", note: 'a missing attestation still verifies' },
  { id: 'V15', file: 'verifier', find: 'if (!plain(inclusion) || inclusion.proof == null || inclusion.signed_head == null) return fail(\'missing_proof\');', replace: "if (!plain(inclusion) || inclusion.proof == null || inclusion.signed_head == null) return { ok: true, verdict: 'VERIFIED_PUBLIC', reason: null };", note: 'a missing inclusion proof still verifies' },
  { id: 'V16', file: 'verifier', find: 'if (!signed) return fail(\'bad_jws\');', replace: 'if (false) return fail(\'bad_jws\');', note: 'a bad attestation signature still verifies' },
  { id: 'V19', file: 'checker', find: 'if (misses.length) {', replace: 'if (false) {', note: 'an amount or id mismatch still checks out' },
  { id: 'V20', file: 'checker', find: "checked?.ok === true && (checked?.verdict === 'VERIFIED' || checked?.verdict === 'VERIFIED_PUBLIC')", replace: 'checked?.ok !== true', note: 'a failed verifier result is treated as verified' },

  { id: 'R05', file: 'checker', find: 'finance.rows.filter((row) => row.refund)', replace: 'finance.rows.filter((row) => !row.refund)', note: 'spend rows are netted as refunds' },
  { id: 'R06', file: 'checker', find: 'return addDecimalStrings(sum, negateDecimal(decimal));', replace: 'return addDecimalStrings(sum, decimal);', note: 'a paired refund stays a positive weekly amount' },
  { id: 'R07', file: 'checker', find: '&& item.amountAtomic === row.amountAtomic', replace: '&& item.amountAtomic !== row.amountAtomic', note: 'refund pairing ignores the amount' },
  { id: 'R10', file: 'checker', find: 'if (hit) {', replace: 'if (false) {', note: 'a paired refund is not subtracted from the weekly sum' },

  { id: 'N01', file: 'checker', find: 'return String(value || \'\').trim().replace(/\\s+/g, \' \').toLowerCase();', replace: 'return String(value || \'\');', note: 'seller pairing keeps case and extra spaces' },
  { id: 'N02', file: 'checker', find: 'const parsedRef = weeklyOnlyRef(row);', replace: 'const parsedRef = null;', note: 'a lone weekly file never builds a receipt ref' },
  { id: 'N03', file: 'checker', find: 'return Promise.race([pending, timeout]).finally(() => {', replace: 'return pending.finally(() => {', note: 'a hung receipt fetch is not timed out' },
  { id: 'N04', file: 'checker', find: 'return { status: STATUS_UNREADABLE, note: "Couldn\'t read the receipt." };', replace: 'return { status: STATUS_CHECKED, note: "Couldn\'t read the receipt." };', note: 'an unreadable body is labeled as verified' },
  { id: 'G02', file: 'checker', find: 'if (seller.checked && !seller.match) {', replace: 'if (false) {', note: 'a seller or wallet mismatch still verifies' },
  { id: 'G04', file: 'checker', find: 'checked = { ok: false, verdict: \'INVALID\' };', replace: 'checked = { ok: true, verdict: \'VERIFIED_PUBLIC\' };', note: 'a verify throw is treated as verified' },
  { id: 'L01', file: 'checker', find: 'if (!got.startsWith(leaf)) {', replace: 'if (false) {', note: 'a pack ref leaf is not compared with the receipt leaf' },
  { id: 'K01', file: 'verifier', find: 'parsed.header.kid !== ISSUER_KID', replace: 'false', note: 'a wrong attestation kid still verifies' },
  { id: 'N05', file: 'checker', find: 'row.note = joinPackNotes([row.note, DUPLICATE_REF_NOTE]);', replace: 'row.note = row.note;', note: 'duplicate refs are not flagged' },
  { id: 'N06', file: 'checker', find: 'return (a === -1 ? STATUS_ORDER.length : a) - (b === -1 ? STATUS_ORDER.length : b);', replace: 'return 0;', note: 'exception rows are not listed first' },
  { id: 'N07', file: 'verifier', find: 'if (folded !== root) return fail(\'inclusion_failed\');', replace: 'if (false) return fail(\'inclusion_failed\');', note: 'a broken inclusion proof still verifies' },
  { id: 'N08', file: 'verifier', find: 'if (!headOk) return fail(\'head_signature_invalid\');', replace: 'if (false) return fail(\'head_signature_invalid\');', note: 'a bad signed head still verifies' },
  { id: 'N09', file: 'checker', find: 'const refundRows = finance?.ok', replace: 'const refundRows = false && finance?.ok', note: 'refund rows are not collected for weekly netting' },
  { id: 'N10', file: 'checker', find: 'const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : RECEIPT_FETCH_TIMEOUT_MS;', replace: 'const limit = 60000;', note: 'the per-fetch timeout is ignored' },

  { id: 'B01', file: 'checker', find: 'if (short && !id.toLowerCase().includes(short.toLowerCase())) {', replace: 'if (short && !id.includes(short)) {', note: 'receipt id compare is case-sensitive' },
  { id: 'B02', file: 'checker', find: 'const value = receipt?.amount_settled ?? receipt?.amount_gross ?? \'\';', replace: 'const value = receipt?.amount_gross ?? receipt?.amount_settled ?? \'\';', note: 'gross amount is preferred over settled' },
  { id: 'B03', file: 'checker', find: "if (res.status === 404) return { kind: 'missing', receipt: null };", replace: "if (res.status === 404) return { kind: 'unavailable', receipt: null };", note: 'a JSON 404 is treated as unreachable' },
  { id: 'B04', file: 'checker', find: "if (!res.ok) return { kind: 'unavailable', receipt: null };", replace: "if (!res.ok) return { kind: 'missing', receipt: null };", note: 'a JSON 5xx is treated as no public receipt' },
  { id: 'B05', file: 'checker', find: "if (!landing.ok && landing.status !== 200) return { kind: 'unavailable', receipt: null };", replace: "if (!landing.ok && landing.status !== 200) return { kind: 'missing', receipt: null };", note: 'a landing-page 5xx is treated as no public receipt' },
  { id: 'B06', file: 'checker', find: 'if (!card && parsed && !parsed.missingHash) {', replace: 'if (!sample && !card && parsed && !parsed.missingHash) {', note: 'a sample row with a real leaf is not fetched' },
  { id: 'S01', file: 'checker', find: "return sample === true && shippedSample === true && (!parsed || parsed.missingHash || row?.card || isCardRail(row?.rail));", replace: 'return false;', note: 'a sample row without a leaf is not marked sample-not-checked' },
  { id: 'S06', file: 'checker', find: 'const sample = reconciliation.manifest?.sample === true;', replace: 'const sample = !!reconciliation.manifest?.sample;', note: 'any truthy sample value counts' },
  { id: 'S07', file: 'checker', find: 'const sample = reconciliation.manifest?.sample === true;', replace: "const sample = reconciliation.manifest?.sample === true || reconciliation.manifest?.sample === 'true';", note: 'the string true is accepted as a sample flag' },
  { id: 'S08', file: 'checker', find: "if (fetchResult?.kind === 'ok' && receiptBodyReadable(fetchResult.receipt) && fetchResult.verified === false) {\n    return { status: STATUS_MISMATCH, note: VERIFY_FAIL_NOTE };\n  }", replace: "if (fetchResult?.kind === 'ok' && receiptBodyReadable(fetchResult.receipt) && fetchResult.verified === false) {\n    return sample ? { status: STATUS_SAMPLE, note: '' } : { status: STATUS_MISMATCH, note: VERIFY_FAIL_NOTE };\n  }", note: 'a failed verify in a sample pack becomes sample' },
  { id: 'S09', file: 'checker', find: "if (!parsed && row?.ref && !packRefReadable(row.ref)) {\n    return { status: STATUS_UNKNOWN, note: 'Reference not readable.' };\n  }", replace: "if (!parsed && row?.ref && !packRefReadable(row.ref)) {\n    return sample ? { status: STATUS_SAMPLE, note: '' } : { status: STATUS_UNKNOWN, note: 'Reference not readable.' };\n  }", note: 'an unreadable ref in a sample pack becomes sample' },
  { id: 'S10', file: 'checker', find: "return sample === true && shippedSample === true && (!parsed || parsed.missingHash || row?.card || isCardRail(row?.rail));", replace: "return sample === true && (!parsed || parsed.missingHash || row?.card || isCardRail(row?.rail));", note: 'a sample pack marks every no-ref or none-leaf row as sample' },
  { id: 'S11', file: 'checker', find: "if (item.seller !== seller || item.amountAtomic !== amount) return false;", replace: 'if (item.amountAtomic !== amount) return false;', note: 'a sample id matches without the seller and amount' },
  { id: 'S12', file: 'checker', find: "if (item.seller !== seller || item.amountAtomic !== amount) return false;", replace: "if (item.seller.toLowerCase() !== seller.toLowerCase() || item.amountAtomic !== amount) return false;", note: 'sample seller matching ignores case' },
  { id: 'S13', file: 'checker', find: "return sample === true && shippedSample === true && (!parsed || parsed.missingHash || row?.card || isCardRail(row?.rail));", replace: 'return sample === true && shippedSample === true;', note: 'a sample-matching row with a real leaf is treated as sample' },
  { id: 'S14', file: 'checker', find: "return sample === true && shippedSample === true && (!parsed || parsed.missingHash || row?.card || isCardRail(row?.rail));", replace: "return shippedSample === true && (!parsed || parsed.missingHash || row?.card || isCardRail(row?.rail));", note: 'the sample flag is not required' },
  { id: 'S15', file: 'checker', find: "if (item.packId) return id === item.packId;\n    return !id;", replace: "if (item.packId) return !id || id === item.packId;\n    return !id;", note: 'a no-id row matches a shipped sample on seller and amount alone' },
  { id: 'S16', file: 'checker', find: 'if (used?.has(itemIndex)) return false;', replace: 'if (false) return false;', note: 'a shipped sample row can be matched more than once' },
  { id: 'S02', file: 'checker', find: "return { status: STATUS_SAMPLE, note: '' };", replace: "return { status: STATUS_NO_RECEIPT, note: 'No public receipt.' };", note: 'a skipped sample row is shown as no public receipt' },
  { id: 'S05', file: 'checker', find: "return { status: STATUS_SAMPLE, note: '' };", replace: "return { status: STATUS_SAMPLE, note: 'Sample row, not checked.' };", note: 'a sample row repeats the badge as a detail line' },
  { id: 'S03', file: 'checker', find: "if (sampleSkipped > 1) parts.push(`${sampleSkipped} sample rows not checked`);", replace: "if (sampleSkipped > 1) parts.push(`${sampleSkipped} verified`);", note: 'sample rows not checked are counted as verified' },
  { id: 'S04', file: 'checker', find: 'function rowWasChecked(status) {\n  return status === STATUS_CHECKED || status === STATUS_VERIFIED_AMOUNT;\n}', replace: 'function rowWasChecked(status) {\n  return status === STATUS_CHECKED || status === STATUS_VERIFIED_AMOUNT || status === STATUS_SAMPLE;\n}', note: 'sample rows not checked are included in checked spend' },
  { id: 'B07', file: 'checker', find: "const direct = row?.receiptId && FULL_ID_RE.test(row.receiptId) ? row.receiptId : '';", replace: "const direct = '';", note: 'the full receipt id is ignored' },
  { id: 'B08', file: 'checker', find: "const startId = direct || (short ? `chit-${short}` : '');", replace: "const startId = direct || short;", note: 'the chit- prefix is dropped from the receipt id' },
  { id: 'B09', file: 'checker', find: 'if (finance.rows.length !== manifest.rows.length || financeSum !== included) {', replace: 'if (financeSum !== included) {', note: 'bank row count is ignored' },
  { id: 'B10', file: 'checker', find: "if (finance.rows.some((row) => !refs.has(row.ref))) notes.push('A bank row reference is missing from the manifest.');", replace: "if (false) notes.push('A bank row reference is missing from the manifest.');", note: 'a missing bank ref is ignored' },
  { id: 'B11', file: 'checker', find: 'if (weekly.rows.length !== manifest.rows.length + excludedCount || weeklySum !== total) {', replace: 'if (weeklySum !== total) {', note: 'weekly row count is ignored' },
  { id: 'B12', file: 'checker', find: "if (!bucket || bucket.sum == null || bucket.sum === '') {\n        notes.push('A manifest bucket sum is missing.');\n      }\n      excludedSum = addDecimalStrings(excludedSum, bucket?.sum || '0');", replace: "excludedSum = addDecimalStrings(excludedSum, bucket?.sum || '1');", note: 'a missing bucket sum is counted as 1' },
  { id: 'B13', file: 'checker', find: "excludedSum = addDecimalStrings(excludedSum, bucket?.sum || '0');", replace: "excludedSum = addDecimalStrings(excludedSum, '1');", note: 'every bucket sum is replaced with 1' },
];

function sourceFor(mut) {
  return mut.file === 'verifier' ? originalVerifier : originalChecker;
}

function targetFor(mut) {
  return mut.file === 'verifier' ? verifier : checker;
}

function applyMutant(mut) {
  const original = sourceFor(mut);
  if (!original.includes(mut.find)) return null;
  return original.replace(mut.find, mut.replace);
}

function assertionKillers(out) {
  const names = [];
  const re = /^not ok \d+ - (.+)$/gm;
  let hit;
  while ((hit = re.exec(out))) {
    const name = hit[1].trim();
    if (name.startsWith('/check drops Google Fonts')) continue;
    const rest = out.slice(hit.index + hit[0].length);
    const end = rest.search(/\n(?:ok |not ok |1\.\.)/);
    const block = end === -1 ? rest : rest.slice(0, end);
    if (/ERR_ASSERTION/.test(block) && !names.includes(name)) names.push(name);
  }
  return names;
}

function gitStatus() {
  const ran = spawnSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' });
  if (ran.status !== 0) {
    console.error('GIT STATUS FAIL');
    console.error(ran.stderr || ran.stdout || '');
    process.exit(3);
  }
  return ran.stdout;
}

function restorePristine() {
  copyFileSync(pristineChecker, checker);
  copyFileSync(pristineVerifier, verifier);
}

function syntaxCheck(file) {
  const ran = spawnSync('node', ['--check', file], { encoding: 'utf8' });
  return { status: ran.status, out: `${ran.stdout || ''}\n${ran.stderr || ''}` };
}

function runTests() {
  return new Promise((resolvePromise) => {
    const child = spawn(
      'node',
      [
        '--test',
        '--test-reporter=tap',
        '--test-skip-pattern=/check drops Google Fonts',
        'test/accountantPackCheck.test.mjs',
      ],
      { cwd: webRoot, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }, MUTANT_TIMEOUT_MS);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolvePromise({ status: status ?? (signal ? 1 : 0), out, timedOut: signal === 'SIGKILL' });
    });
  });
}

const baseline = await runTests();
if (baseline.status !== 0) {
  console.error('BASELINE FAIL');
  console.error(baseline.out.slice(-4000));
  process.exit(3);
}
console.log('BASELINE PASS');
console.log(`MUTANTS ${mutants.length}`);

const results = [];
try {
  for (const mut of mutants) {
    const mutated = applyMutant(mut);
    if (mutated == null || mutated === sourceFor(mut)) {
      results.push({ ...mut, result: 'NOT_APPLIED', killers: [] });
      console.log(`MUT ${mut.id} NOT_APPLIED ${mut.note}`);
      continue;
    }
    writeFileSync(targetFor(mut), mutated);
    const checked = syntaxCheck(targetFor(mut));
    if (checked.status !== 0) {
      restorePristine();
      results.push({ ...mut, result: 'ERROR', killers: [] });
      console.log(`MUT ${mut.id} ERROR ${mut.note} :: node --check failed`);
      console.log(checked.out.slice(-800));
      continue;
    }
    const ran = await runTests();
    restorePristine();
    if (ran.timedOut) {
      results.push({ ...mut, result: 'ERROR', killers: [] });
      console.log(`MUT ${mut.id} ERROR ${mut.note} :: timed out`);
    } else if (ran.status === 0) {
      results.push({ ...mut, result: 'SURVIVED', killers: [] });
      console.log(`MUT ${mut.id} SURVIVED ${mut.note}`);
    } else {
      const killers = assertionKillers(ran.out);
      if (killers.length) {
        results.push({ ...mut, result: 'KILLED', killers });
        console.log(`MUT ${mut.id} KILLED ${mut.note} :: ${killers[0]}`);
      } else {
        results.push({ ...mut, result: 'ERROR', killers: [] });
        console.log(`MUT ${mut.id} ERROR ${mut.note}`);
        console.log(ran.out.slice(-800));
      }
    }
  }
} finally {
  restorePristine();
  rmSync(pristineDir, { recursive: true, force: true });
}

const restoredChecker = readFileSync(checker, 'utf8');
const restoredVerifier = readFileSync(verifier, 'utf8');
const treeAfter = gitStatus();
if (restoredChecker !== originalChecker || restoredVerifier !== originalVerifier || treeAfter !== treeBefore) {
  console.error('DIRTY TREE');
  if (restoredChecker !== originalChecker) console.error('accountantPackCheck.mjs does not match the pristine copy');
  if (restoredVerifier !== originalVerifier) console.error('packReceiptVerify.mjs does not match the pristine copy');
  if (treeAfter !== treeBefore) {
    console.error('git status changed during the mutation run');
    console.error(treeAfter);
  }
  process.exit(4);
}

const applied = results.filter((row) => row.result !== 'NOT_APPLIED');
const killed = applied.filter((row) => row.result === 'KILLED');
const survived = applied.filter((row) => row.result === 'SURVIVED');
const errors = applied.filter((row) => row.result === 'ERROR');
const score = applied.length ? killed.length / applied.length : 0;
console.log('\nTABLE');
console.log('id\tresult\tnote\tkiller');
for (const row of results) {
  console.log(`${row.id}\t${row.result}\t${row.note}\t${(row.killers || [])[0] || ''}`);
}
console.log(`\nSCORE ${killed.length}/${applied.length} = ${(score * 100).toFixed(1)}% killed; survived=${survived.length} error=${errors.length} not_applied=${results.filter((row) => row.result === 'NOT_APPLIED').length}`);
process.exit(score >= 0.9 && errors.length === 0 ? 0 : 1);
