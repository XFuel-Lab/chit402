/**
 * Every JSON.parse and readFileSync in src is either next to a scan
 * or named here with a reason. One check per site.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SCAN = /scanJson|prepareExternalText|suppliedJsonRejected|textRefused|strictTextRefuse/;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (name.endsWith('.ts')) out.push(path);
  }
  return out;
}

function sites() {
  const found = [];
  for (const path of walk(join(root, 'src'))) {
    const lines = readFileSync(path, 'utf8').split('\n');
    const rel = path.slice(root.length).replace(/\\/g, '/');
    lines.forEach((line, index) => {
      if (!/JSON\.parse\(|readFileSync\(/.test(line)) return;
      const start = Math.max(0, index - 20);
      const end = Math.min(lines.length, index + 20);
      found.push({
        rel,
        line: index + 1,
        text: line.trim(),
        near: lines.slice(start, end).join('\n'),
      });
    });
  }
  return found;
}

/** Sites whose nearby lines do not call the scanner. */
const EXEMPT = [
  ['src/anchor-trust.ts', 'return JSON.parse(Buffer.from(part', 'log JWS decoded after the receipt text was scanned'],
  ['src/check-input.ts', 'function kidFromJws', 'kid probe of a log head; a receipt JWS duplicate already exited'],
  ['src/check-input.ts', 'const value = JSON.parse(Buffer.from(part', 'signed tree-head payload after the compact JWS shape check'],
  ['src/check-input.ts', 'function epochRecordSignatureOk', 'epoch header kid probe; the receipt text was scanned first'],
  ['src/issuer-history.ts', 'function jwsHeaderKid', 'kid probe; a supplied history file is refused before resolveIssuerHistory'],
  ['src/issuer-history.ts', 'doc = JSON.parse(raw)', 'live history fetch; this build does not change that GET'],
  ['src/issuer-history.ts', 'readFileSync(require.resolve(file)', 'sha-pinned snapshot file; no scan'],
  ['src/issuer-history.ts', 'JSON.parse(bytes) as IssuerHistoryDocument', 'sha-pinned snapshot bytes; no scan'],
  ['src/issuer-history.ts', 'readFileSync(require.resolve(\'../issuer-history.snapshot.json\')', 'sha-pinned snapshot file; no scan'],
  ['src/issuer-history.ts', 'return { document: JSON.parse(bytes)', 'sha-pinned snapshot parse; no scan'],
  ['src/issuer-history.ts', 'const parsed = JSON.parse(Buffer.from(part', 'signed history payload after the file was accepted or refused'],
  ['src/issuer-history.ts', 'const doc = JSON.parse(bytes)', 'live history body; this build does not change that GET'],
  ['src/issuer-pin.ts', 'raw = JSON.parse(bytes)', 'issuer pin document, not a receipt'],
  ['src/legacy-defects.ts', 'JSON.parse(text)', 'parse probe after scanJson already ran on this text'],
  ['src/identity-rows.ts', 'const parsed = JSON.parse(Buffer.from(part', 'identity JWS header decode after the row text was scanned'],
  ['src/lineage-rows.ts', 'const parsed = JSON.parse(Buffer.from(part', 'lineage JWS header decode after the bundle text was scanned'],
  ['src/lineage-rows.ts', 'const parsed = JSON.parse(payloadGuess.toString', 'signed tree-head payload after the compact JWS shape check'],
  ['src/jws.ts', 'return JSON.parse(Buffer.from(headerB64', 'header decode; checkReceiptInput refuses a duplicate segment first'],
  ['src/jws.ts', 'header = JSON.parse(Buffer.from(headerB64', 'header decode during signature check after the receipt scan'],
  ['src/jws.ts', 'payload = JSON.parse(Buffer.from(payloadB64', 'payload decode during signature check after the receipt scan'],
  ['src/legacy-allowlist.ts', 'doc = JSON.parse(normalized)', 'sha-pinned allowlist; no scan'],
  ['src/legacy-allowlist.ts', 'readFileSync(require.resolve(\'../legacy-allowlist.json\')', 'sha-pinned allowlist file; no scan'],
  ['src/payer.ts', 'return JSON.parse(Buffer.from(parts[1]', 'payload decode after the receipt scan'],
  ['src/pending-statement.ts', 'const header = JSON.parse(Buffer.from(parts[0]', 'shape probe; the pending read scans the same segments'],
  ['src/pending-statement.ts', 'const payload = JSON.parse(Buffer.from(parts[1]', 'shape probe; the pending read scans the same segments'],
  ['src/pending-statement.ts', 'choiceFromResponse(JSON.parse(text))', 'served body is scanned in checkReceiptInput and a defect is not passed in'],
  ['src/pending-statement.ts', 'parsed = JSON.parse(responseText)', 'served body is scanned in checkReceiptInput and a defect is not passed in'],
  ['src/pending-statement.ts', 'const payload = JSON.parse(Buffer.from(parts[1]', 'payload decode after textRefused on the statement'],
  ['src/public-attestation.ts', 'header = JSON.parse(Buffer.from(headerB64', 'public attestation header; not a receipt member scan'],
  ['src/public-attestation.ts', 'claims = JSON.parse(body)', 'public attestation claims; the payload is a tagged string'],
  ['src/receipt-version.ts', 'parsed = JSON.parse(text)', 'claims decode after the receipt JWS was scanned'],
  ['src/session-coverage.ts', 'key = JSON.parse(text.slice', 'internal key decode inside the session duplicate-key scan'],
  ['src/shell.ts', 'return JSON.parse(Buffer.from(parts[1]', 'shell payload decode after the receipt scan'],
  ['src/shell.ts', 'const header = JSON.parse(Buffer.from(jws.split', 'shell header kid probe after the receipt scan'],
  ['src/v11-receipt.ts', 'const value = JSON.parse(text)', 'holder opening object for a commitment, not a receipt member'],
  ['src/v11-receipt.ts', 'readFileSync(file)', 'holder open-file bytes, not receipt JSON'],
  ['src/cli.ts', 'sidecarRequestBytes = readFileSync(args.requestFile)', 'sidecar request bytes hashed locally, not receipt JSON'],
  ['src/cli.ts', 'sidecarResponseBytes = readFileSync(args.responseFile)', 'sidecar response bytes hashed locally, not receipt JSON'],
  ['src/v13/json-keys.ts', 'value = JSON.parse(text.slice', 'unescape step of scanJson'],
  ['src/v13/verify.ts', 'const parsed = JSON.parse(Buffer.from(part', 'history payload after readExtension refused a bad file'],
  ['src/v13/verify.ts', 'readFileSync(file, \'utf8\')', 'local RPC URL file, not JSON'],
  ['src/version-windows.ts', 'header = JSON.parse(Buffer.from(parts[0]', 'sha-pinned version-windows signature'],
  ['src/version-windows.ts', 'payload = JSON.parse(Buffer.from(parts[1]', 'sha-pinned version-windows signature'],
  ['src/version-windows.ts', 'doc = JSON.parse(normalized)', 'sha-pinned version-windows document'],
  ['src/version-windows.ts', 'readFileSync(require.resolve(\'../issuer-history.snapshot.json\')', 'sha-pinned snapshot; no scan'],
  ['src/version-windows.ts', 'readFileSync(require.resolve(\'../version-windows.json\')', 'sha-pinned version-windows file; no scan'],
];

test('each external JSON.parse and readFileSync is scanned or exempt', () => {
  const found = sites();
  const used = new Set();
  for (const site of found) {
    const scanned = SCAN.test(site.near);
    if (scanned) {
      assert.equal(scanned, true, site.rel);
      continue;
    }
    const hit = EXEMPT.findIndex((row, index) => (
      !used.has(index)
      && row[0].replace(/\\/g, '/') === site.rel.replace(/\\/g, '/')
      && site.near.includes(row[1])
    ));
    assert.notEqual(hit, -1, `unclassified ${site.rel}:${site.line} ${site.text}`);
    used.add(hit);
    assert.equal(typeof EXEMPT[hit][2], 'string');
    assert.ok(EXEMPT[hit][2].length > 12, EXEMPT[hit][2]);
  }
  for (let i = 0; i < EXEMPT.length; i += 1) {
    assert.equal(used.has(i), true, `unused exemption ${EXEMPT[i][0]} ${EXEMPT[i][1]}`);
  }
});
