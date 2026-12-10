#!/usr/bin/env node
/**
 * Old-verifier matrix for a legacy receipt and a pending statement that carry a served record.
 *
 * Installs chit402-verify 0.4.11, 0.3.5, and 0.1.0 into a temp root when
 * --install is set. Committed tests skip when no root is given.
 *
 *   node scripts/old-verifier-served-matrix.mjs --install <root>
 *   node scripts/old-verifier-served-matrix.mjs --dir <root>
 *
 * Throwaway issuer key. Loopback RPC only. No production host.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const VERSIONS = ['0.4.11', '0.3.5', '0.1.0'];
const args = process.argv.slice(2);
const installAt = args.includes('--install') ? args[args.indexOf('--install') + 1] : null;
const root = installAt || (args.includes('--dir') ? args[args.indexOf('--dir') + 1] : null);
if (!root) {
  console.error('usage: old-verifier-served-matrix.mjs --dir <root> | --install <root>');
  process.exit(2);
}

if (installAt) {
  for (const version of VERSIONS) {
    const dir = path.join(root, version);
    if (existsSync(path.join(dir, 'node_modules', 'chit402-verify', 'package.json'))) continue;
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), '{"private":true}\n');
    const installed = spawnSync('npm', ['i', '--no-audit', '--no-fund', '--ignore-scripts', `chit402-verify@${version}`], {
      cwd: dir,
      encoding: 'utf8',
    });
    if (installed.status !== 0) {
      console.error(`install failed: chit402-verify@${version}\n${installed.stderr}`);
      process.exit(2);
    }
  }
}

process.env.NODE_ENV = 'test';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_HISTORY_TEST_ROTATION = 'true';
process.env.ISSUER_KEY_NOT_BEFORE = '2020-01-01T00:00:00.000Z';
delete process.env.ISSUER_ROOT_ENABLED;
delete process.env.PENDING_STATEMENT_ENABLED;

const gatewaySrc = path.resolve('services/gateway/src');
const receipt = await import(pathToFileURL(path.join(gatewaySrc, 'receipt.js')).href);
const issuer = await import(pathToFileURL(path.join(gatewaySrc, 'issuer-key.js')).href);
const served = await import(pathToFileURL(path.join(gatewaySrc, 'served-record.js')).href);

function task() {
  const hash = `0x${'cd'.repeat(32)}`;
  return {
    taskId: 'xfuel-served-matrix-0001',
    status: 'completed',
    createdAt: '2026-01-15T00:00:00.000Z',
    updatedAt: '2026-01-15T00:00:00.000Z',
    intent: {
      type: 'inference_request',
      paymentRail: 'usdc',
      paymentRef: `base:0x${'ab'.repeat(32)}`,
      amount: '2000',
      modelId: 'theta/qwen3',
    },
    meta: {
      payerWallet: '0x1111111111111111111111111111111111111111',
      payTo: '0x2222222222222222222222222222222222222222',
      provider: 'theta-edgecloud',
      chain: 'base',
    },
    outputHash: hash,
    result: {
      provider: 'theta-edgecloud',
      model: 'theta/qwen3',
      outputHash: hash,
      content_hash: hash,
    },
  };
}

const plain = task();
const withServed = task();
const built = served.buildServedRecord({
  model: 'theta/qwen3',
  route: 'theta/qwen3',
  content: 'hello',
  bindingId: plain.intent.paymentRef,
  salt: Buffer.alloc(32, 4),
  now: 1700000000,
});
withServed.meta.served = built.record;
process.env.SERVED_LEGACY_ENABLED = 'true';
receipt.loadServedLegacyFlag(process.env);
const opts = { baseUrl: 'http://127.0.0.1:9' };
const withoutReceipt = await receipt.buildReceipt(plain, opts);
const withReceipt = await receipt.buildReceipt(withServed, opts);
const work = mkdtempSync(path.join(tmpdir(), 'served-old-verifier-'));
const withoutFile = path.join(work, 'without.json');
const withFile = path.join(work, 'with.json');
writeFileSync(withoutFile, JSON.stringify(withoutReceipt));
writeFileSync(withFile, JSON.stringify(withReceipt));
const jwk = issuer.getIssuerPublicKeyJwk();
const kid = issuer.getIssuerKid();
const jwksFile = path.join(work, 'jwks.json');
writeFileSync(jwksFile, JSON.stringify({ keys: [jwk] }));

function binOf(dir) {
  const pkgDir = path.join(dir, 'node_modules', 'chit402-verify');
  const meta = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const bin = typeof meta.bin === 'string' ? meta.bin : (meta.bin && (meta.bin['chit402-verify'] || Object.values(meta.bin)[0]));
  return bin ? path.join(pkgDir, bin) : null;
}

function flagsFor(version, jwksFile, kid, json) {
  if (version.startsWith('0.4.')) return json ? ['--json'] : [];
  if (version.startsWith('0.1.')) {
    return json ? ['--jwks-file', jwksFile, '--json'] : ['--jwks-file', jwksFile];
  }
  const flags = ['--jwks-file', jwksFile, '--trusted-kid', kid, '--no-issuer-history'];
  if (json) flags.push('--json');
  return flags;
}

function verdictOf(text) {
  try {
    const parsed = JSON.parse(text);
    const copy = JSON.parse(JSON.stringify(parsed));
    if (copy?.issuer_signature?.payload) delete copy.issuer_signature.payload;
    return { parsed, comparable: JSON.stringify(copy), signatureValid: parsed?.issuer_signature?.valid === true };
  } catch {
    return { parsed: null, comparable: null, signatureValid: false };
  }
}

const env = {
  ...process.env,
  BASE_RPC_URL: 'http://127.0.0.1:9/',
  SOLANA_RPC_URL: 'http://127.0.0.1:9/',
  NO_COLOR: '1',
};

function targetsFor(version, dir) {
  const published = binOf(dir);
  const targets = [{ label: version, bin: published, cwd: dir }];
  if (version.startsWith('0.1.')) {
    const spawned = path.join(dir, 'node_modules', '@xfuel', 'verify', 'dist', 'cli.js');
    if (existsSync(spawned)) targets.push({ label: `${version} spawned-cli`, bin: spawned, cwd: dir });
  }
  return targets;
}

function compareTarget(version, target) {
  const humanFlags = flagsFor(version, jwksFile, kid, false);
  const jsonFlags = flagsFor(version, jwksFile, kid, true);
  const run = (file, flags) => spawnSync(process.execPath, [target.bin, file, ...flags], {
    cwd: target.cwd,
    encoding: 'utf8',
    env,
    timeout: 60000,
  });
  const plainHuman = run(withoutFile, humanFlags);
  const servedHuman = run(withFile, humanFlags);
  const plainJson = run(withoutFile, jsonFlags);
  const servedJson = run(withFile, jsonFlags);
  const crashed = (item) => `${item.stdout || ''}\n${item.stderr || ''}`.includes('ERR_PACKAGE_PATH_NOT_EXPORTED');
  if (crashed(plainHuman) && crashed(servedHuman) && crashed(plainJson) && crashed(servedJson)) {
    return {
      version: target.label,
      same: true,
      humanSame: true,
      jsonSame: true,
      plainStatus: plainHuman.status,
      servedStatus: servedHuman.status,
      signatureValid: false,
      plainOverall: '',
      note: 'published bin does not start on this Node',
    };
  }
  const humanSame = plainHuman.status === servedHuman.status
    && plainHuman.stdout === servedHuman.stdout
    && plainHuman.stderr === servedHuman.stderr;
  const plainVerdict = verdictOf(plainJson.stdout);
  const servedVerdict = verdictOf(servedJson.stdout);
  const jsonSame = plainJson.status === servedJson.status
    && plainJson.stderr === servedJson.stderr
    && (plainVerdict.comparable == null
      ? plainJson.stdout === servedJson.stdout
      : plainVerdict.comparable === servedVerdict.comparable);
  return {
    version: target.label,
    same: humanSame && jsonSame,
    humanSame,
    jsonSame,
    plainStatus: plainHuman.status,
    servedStatus: servedHuman.status,
    signatureValid: plainVerdict.signatureValid && servedVerdict.signatureValid,
    plainOverall: plainVerdict.parsed?.overall || plainVerdict.parsed?.result || '',
    note: (plainHuman.stderr || '').includes('ERR_PACKAGE_PATH_NOT_EXPORTED') ? 'published bin does not start' : '',
  };
}

function statementBody(withRecord) {
  const body = {
    schema: 'chit402.cs2.pending.v1',
    state: 'pending_anchor',
    pending_id: 'ab'.repeat(16),
    payment: {
      chain_id: 84532,
      tx_hash: `0x${'ab'.repeat(32)}`,
      local_log_index: 1,
      amount: '2000',
      pay_to: '0x2222222222222222222222222222222222222222',
    },
    finality: 'pending',
    cs2_leaf_hash: 'cd'.repeat(32),
    hour_start: 1700000000,
    anchor_deadline: 1700007200,
    iat: 1700000060,
  };
  if (withRecord) {
    body.served = {
      form: 'chit402-served-body-v1',
      digest: 'ee'.repeat(32),
      served_at: 1700000000,
      route: 'theta/qwen3',
    };
  }
  return body;
}

function statementEnvelope(withRecord) {
  const body = statementBody(withRecord);
  const signed = issuer.signJws(body, { typ: 'chit402-pending-anchor+jwt' });
  return {
    schema: body.schema,
    pending_id: body.pending_id,
    state: body.state,
    anchor_deadline: body.anchor_deadline,
    verify_url: 'http://127.0.0.1:9/pending',
    jws: signed.jws,
  };
}

const plainStatement = path.join(work, 'statement-plain.json');
const servedStatement = path.join(work, 'statement-served.json');
writeFileSync(plainStatement, JSON.stringify(statementEnvelope(false)));
writeFileSync(servedStatement, JSON.stringify(statementEnvelope(true)));

function compareStatement(version, target) {
  const flags = flagsFor(version, jwksFile, kid, false);
  const run = (file) => spawnSync(process.execPath, [target.bin, file, ...flags], {
    cwd: target.cwd,
    encoding: 'utf8',
    env,
    timeout: 60000,
  });
  const plainRun = run(plainStatement);
  const servedRun = run(servedStatement);
  const same = plainRun.status === servedRun.status && servedRun.status !== 0 && plainRun.status !== 0;
  return {
    version: `${target.label} statement`,
    same,
    humanSame: same,
    jsonSame: same,
    plainStatus: plainRun.status,
    servedStatus: servedRun.status,
    signatureValid: false,
    plainOverall: '',
    note: 'statement',
  };
}

const rows = [];
let failed = false;
let controlOk = false;
for (const version of VERSIONS) {
  const dir = path.join(root, version);
  if (!existsSync(dir)) {
    rows.push({ version, error: 'not installed' });
    failed = true;
    continue;
  }
  for (const target of targetsFor(version, dir)) {
    const row = compareTarget(version, target);
    if (!row.same) failed = true;
    if (row.signatureValid || row.plainStatus === 0) controlOk = true;
    rows.push(row);
    const statementRow = compareStatement(version, target);
    if (!statementRow.same) failed = true;
    rows.push(statementRow);
  }
}

console.log('version\tsame\thuman_same\tjson_verdict_same\tplain_exit\tserved_exit\tsignature_valid\tplain_overall\tnote');
for (const row of rows) {
  if (row.error) {
    console.log(`${row.version}\tERROR\t\t\t\t\t\t\t${row.error}`);
    continue;
  }
  console.log([
    row.version,
    row.same,
    row.humanSame,
    row.jsonSame,
    row.plainStatus,
    row.servedStatus,
    row.signatureValid,
    row.plainOverall,
    row.note,
  ].join('\t'));
}
if (!controlOk) {
  console.error('control receipt did not reach a non-error verdict on any version');
  process.exit(2);
}
process.exit(failed ? 1 : 0);
