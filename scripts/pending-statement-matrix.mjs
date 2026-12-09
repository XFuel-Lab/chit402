/**
 * T6. Sign one statement with the real signer and a throwaway key, then run
 * every published verifier on the JSON envelope and on a bare compact JWS.
 * Network is used only to download npm tarballs. Each verifier runs in
 * unshare -rn. Exit 2 if any verifier exits 0.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.NODE_ENV = 'test';
process.env.ISSUER_HISTORY_TEST_ROTATION = 'true';
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_KEY_NOT_BEFORE = '2020-01-01T00:00:00.000Z';
process.env.PENDING_STATEMENT_ENABLED = 'true';
process.env.HUB_CATALOG_OFFLINE = 'true';

const root = new URL('..', import.meta.url).pathname;
const work = mkdtempSync(join(tmpdir(), 'ps-matrix-'));
chmodSync(work, 0o700);

function die(message) {
  console.error(message);
  process.exit(1);
}

async function mint() {
  const { encodeLine, LAYOUT } = await import('../packages/cs2-core/line/index.mjs');
  const { SAMPLE } = await import('../packages/cs2-core/line/sample.mjs');
  const { bookLeaf, openIntake, setHouseIntakeDir } = await import('../services/chit-store/intake.js');
  const { resetIssuerHistoryStore } = await import('../services/gateway/src/issuer-history.js');
  const { _resetIssuerKey } = await import('../services/gateway/src/issuer-key.js');
  const { _setIssuerSignerForTest } = await import('../services/gateway/src/issuer-signer.js');
  const { createPendingStatement, loadPendingStatementFlag } = await import('../services/gateway/src/pending-statement.js');
  const dir = join(work, 'intake');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(dir, { mode: 0o700 });
  setHouseIntakeDir(dir);
  const blockTime = 1700001000;
  const encoded = encodeLine({
    payment: {
      ...SAMPLE.payment,
      blockNumber: 1000,
      blockTime,
      value: '5000000',
      localLogIndex: 0,
      txHash: '71'.repeat(32),
      saltP: '51'.repeat(32),
    },
    content: { ...SAMPLE.content, sellerKeyId: '00'.repeat(32), saltC: '63'.repeat(32) },
    sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
  });
  if (!encoded.ok) die('line was not encoded');
  const line = new Uint8Array(encoded.line);
  line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
  const intake = openIntake(dir);
  const booked = bookLeaf(intake, {
    paymentRef: 'ab'.repeat(80),
    line: Buffer.from(line).toString('hex'),
    hourStart: Math.floor(blockTime / 3600) * 3600,
    txHash: '71'.repeat(32),
    caller: { bookId: 'aa'.repeat(32), token: 'matrix-book-token' },
  });
  if (!booked || booked.ok !== true || !booked.row) die('line was not booked');
  loadPendingStatementFlag(process.env);
  resetIssuerHistoryStore();
  _resetIssuerKey();
  _setIssuerSignerForTest(null);
  const url = `http://127.0.0.1/receipt/${booked.row.pendingId}`;
  const envelope = await createPendingStatement(booked.row, url);
  if (!envelope || typeof envelope.jws !== 'string') die('statement was not signed');
  const envelopePath = join(work, 'envelope.json');
  const barePath = join(work, 'bare.jws');
  writeFileSync(envelopePath, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });
  writeFileSync(barePath, `${envelope.jws}\n`, { mode: 0o600 });
  return { envelopePath, barePath };
}

function publishedVersions(name) {
  const result = spawnSync('npm', ['view', name, 'versions', '--json'], { encoding: 'utf8' });
  if (result.status !== 0) die(`could not list ${name}`);
  const parsed = JSON.parse(result.stdout);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function extract(tarball, dest) {
  const result = spawnSync('tar', ['-xzf', tarball, '-C', dest], { encoding: 'utf8' });
  if (result.status !== 0) die('tarball did not extract');
}

function cliOf(pkgDir) {
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  const bin = pkg.bin;
  const rel = typeof bin === 'string' ? bin : (bin && (bin['chit402-verify'] || bin['xfuel-verify'] || Object.values(bin)[0]));
  if (typeof rel !== 'string') die('package has no bin');
  return join(pkgDir, rel);
}

function installDeps(pkgDir) {
  const result = spawnSync('npm', [
    'install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund',
  ], {
    cwd: pkgDir,
    encoding: 'utf8',
    timeout: 180000,
  });
  return result.status === 0;
}

function runOne(cli, file) {
  const result = spawnSync('unshare', ['-rn', process.execPath, cli, file], {
    encoding: 'utf8',
    timeout: 20000,
  });
  const text = `${result.stderr || ''}\n${result.stdout || ''}`;
  if (result.error && result.error.code === 'ETIMEDOUT') return 'timeout';
  if (typeof result.status !== 'number') return 'not_loaded';
  if (/ERR_PACKAGE_PATH_NOT_EXPORTED/.test(text) && result.status !== 0) return 'ERR_PACKAGE_PATH_NOT_EXPORTED';
  if (/Cannot find module|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION/.test(text) && result.status !== 0) {
    return 'not_loaded';
  }
  return result.status;
}

const { envelopePath, barePath } = await mint();
const { mkdirSync } = await import('node:fs');
mkdirSync(join(work, 'packs'), { recursive: true });

const rows = [];
let stopped = false;
const names = ['chit402-verify', '@xfuel/verify'];
for (const name of names) {
  for (const version of publishedVersions(name)) {
    const unpacked = join(work, 'unpacked', `${name.replace(/[^a-z0-9]+/gi, '_')}-${version}`);
    mkdirSync(unpacked, { recursive: true });
    const tarball = spawnSync('npm', ['pack', `${name}@${version}`, '--ignore-scripts', '--pack-destination', join(work, 'packs')], {
      encoding: 'utf8',
    });
    if (tarball.status !== 0) die(`pack failed for ${name}@${version}`);
    const line = tarball.stdout.trim().split('\n').filter(Boolean).pop();
    const file = line.startsWith('/') ? line : join(work, 'packs', line);
    extract(file, unpacked);
    const pkgDir = join(unpacked, 'package');
    if (!installDeps(pkgDir)) die(`deps did not install for ${name}@${version}`);
    const cli = cliOf(pkgDir);
    const envelope = runOne(cli, envelopePath);
    const bare = runOne(cli, barePath);
    rows.push({ name, version, envelope, bare });
    if (envelope === 0 || bare === 0) stopped = true;
  }
}

const localCli = join(root, 'packages/verify/dist/cli.js');
const localEnvelope = runOne(localCli, envelopePath);
const localBare = runOne(localCli, barePath);
rows.push({ name: 'repo packages/verify', version: '0.5.0-pre.0', envelope: localEnvelope, bare: localBare });
if (localEnvelope === 0 || localBare === 0) stopped = true;

console.log('| package | version | json envelope | bare jws |');
console.log('| --- | --- | --- | --- |');
for (const row of rows) {
  console.log(`| ${row.name} | ${row.version} | ${row.envelope} | ${row.bare} |`);
}
console.log(`rows ${rows.length}`);
rmSync(work, { recursive: true, force: true });
if (stopped) {
  console.error('STOP: a verifier exited 0');
  process.exit(2);
}
