/**
 * Verdict-level assertions for receipt, check-input, and CLI mutants that
 * stay hidden when a later check rewrites the same exit code.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

await import('./dist-built.mjs');

const { verifyReceipt } = await import('../dist/index.js');
const { checkReceiptInput } = await import('../dist/check-input.js');
const { inspectReceiptTransferIx } = await import('../dist/solana-transfer-ix.js');

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const harness = fileURLToPath(new URL('./offline-net-harness.mjs', import.meta.url));

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

function locator(patch = {}) {
  return { genesis: MAINNET, top: 0, inner: null, mint: MINT, dest: DEST, amount: '2000', ...patch };
}

function signHeader(header, bytes, key) {
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r2g6-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function runCli(args) {
  const env = { ...process.env };
  delete env.BASE_RPC_URL;
  delete env.SOLANA_RPC_URL;
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--import', pathToFileURL(harness).href, cli, ...args], {
    encoding: 'utf8', timeout: 20000, env,
  });
}

function fixtureReceipt(paymentPatch = {}, receiptPatch = {}) {
  const source = JSON.parse(readFileSync(new URL('./fixtures/chit-5d775d12.v7.json', import.meta.url), 'utf8'));
  const payload = JSON.parse(Buffer.from(source.issuer_signature.jws.split('.')[1], 'base64url').toString('utf8'));
  const key = syntheticIssuerKey();
  const payment = {
    ...payload.payment,
    ref: `solana:${SIG}`,
    asset: MINT,
    payee: DEST,
    transfer_ix: locator(),
    ...paymentPatch,
  };
  const claims = { ...payload, payment };
  const receipt = JSON.parse(JSON.stringify(source));
  receipt.issuer_signature = {
    ...source.issuer_signature,
    jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(claims), key),
    kid: key.kid,
    issuer_jwk: key.publicJwk,
  };
  delete receipt.verify_url;
  if (receipt.verification) delete receipt.verification.jwks_uri;
  receipt.payment = { ...source.payment, ...payment };
  return { receipt: { ...receipt, ...receiptPatch }, key, payment };
}

test('fixture locator failures set the check-input reason and library verdict', async () => {
  const good = fixtureReceipt();
  const goodCheck = await checkReceiptInput(writeTemp('good.json', good.receipt), {
    offline: true, trustedKids: [good.key.kid], checkPayer: false,
  });
  assert.equal(goodCheck.verdict.checks.signature, 'pass');
  assert.equal(goodCheck.verdict.checks.payment_binding, 'pass');
  assert.equal(goodCheck.verdict.prints.includes('transfer_ix_signed_not_chain_checked'), true);
  assert.notEqual(goodCheck.verdict.reason, 'transfer_ix_mint_mismatch');

  const cases = [
    [{ transfer_ix: locator({ mint: DEST }) }, 'transfer_ix_mint_mismatch'],
    [{ transfer_ix: locator({ genesis: DEVNET }) }, 'transfer_ix_genesis_mismatch'],
    [{ transfer_ix: locator({ top: -1 }) }, 'transfer_ix_malformed'],
    [{ transfer_ix: locator({ inner: 65535 }) }, 'transfer_ix_malformed'],
    [{ ref: `base:0x${'11'.repeat(32)}`, asset: EVM_ASSET, payee: EVM_RECIPIENT, transfer_ix: locator() }, 'transfer_ix_not_solana'],
  ];
  for (const [patch, reason] of cases) {
    const built = fixtureReceipt(patch);
    const checked = await checkReceiptInput(writeTemp(`${reason}.json`, built.receipt), {
      offline: true, trustedKids: [built.key.kid], checkPayer: false,
    });
    assert.equal(checked.verdict.result, 'invalid', reason);
    assert.equal(checked.verdict.exit_code, 1, reason);
    assert.equal(checked.verdict.reason, reason);
    assert.equal(checked.verdict.checks.signature, 'pass', reason);
  }

  const bad = fixtureReceipt({ transfer_ix: locator({ mint: DEST }) });
  const verified = await verifyReceipt(bad.receipt, { trustedKids: [bad.key.kid], checkPayer: false, offline: true });
  assert.equal(verified.issuer_signature.valid, true);
  assert.deepEqual(verified.errors, ['transfer_ix_mint_mismatch']);
  assert.equal(verified.overall, 'failed');
  assert.equal(verified.verdict.exit_code, 1);
  assert.equal(verified.verdict.result, 'invalid');

  const unchecked = fixtureReceipt({ transfer_ix: locator({ mint: DEST }) });
  delete unchecked.receipt.issuer_signature.issuer_jwk;
  const uncheckedCheck = await checkReceiptInput(writeTemp('unchecked.json', unchecked.receipt), {
    offline: true, checkPayer: false,
  });
  assert.notEqual(uncheckedCheck.verdict.reason, 'transfer_ix_mint_mismatch');
  const uncheckedVerify = await verifyReceipt(unchecked.receipt, { checkPayer: false, offline: true });
  assert.equal(uncheckedVerify.issuer_signature.valid, false);
  assert.equal((uncheckedVerify.errors || []).some((err) => String(err).startsWith('transfer_ix_')), false);

  const badSig = fixtureReceipt();
  const parts = badSig.receipt.issuer_signature.jws.split('.');
  const sigBytes = Buffer.from(parts[2], 'base64url');
  sigBytes[0] ^= 0xff;
  badSig.receipt.issuer_signature.jws = `${parts[0]}.${parts[1]}.${sigBytes.toString('base64url')}`;
  const sigVerify = await verifyReceipt(badSig.receipt, { trustedKids: [badSig.key.kid], checkPayer: false, offline: true });
  assert.equal(sigVerify.issuer_signature.valid, false);
  assert.equal(sigVerify.overall, 'failed');
  assert.equal(sigVerify.verdict.exit_code, 1);
  assert.equal(sigVerify.verdict.reason, 'signature_invalid');
});

test('payer binding reasons stay exact on a passing payment fixture', async () => {
  const good = fixtureReceipt();
  const invalid = {
    ...good.receipt,
    payer_binding: { status: 'signed', binding: { nope: true }, payer_salt: '00' },
  };
  const failed = await checkReceiptInput(writeTemp('bind-bad.json', invalid), {
    offline: true, trustedKids: [good.key.kid], checkPayer: false,
  });
  assert.equal(failed.verdict.result, 'invalid');
  assert.equal(failed.verdict.exit_code, 1);
  assert.equal(failed.verdict.reason, 'payer_binding_invalid');
  assert.equal(failed.verdict.payer_binding.checked, true);
  assert.equal(failed.verdict.payer_binding.valid, false);
  assert.equal(failed.verdict.payer_binding.reason, 'schema');
  assert.equal(failed.verdict.checks.payment_binding, 'pass');

  const unknown = {
    ...good.receipt,
    payer_binding: { status: 'Signed', binding: { nope: true }, payer_salt: '00' },
  };
  const unchecked = await checkReceiptInput(writeTemp('bind-unknown.json', unknown), {
    offline: true, trustedKids: [good.key.kid], checkPayer: false,
  });
  assert.equal(unchecked.verdict.payer_binding.checked, false);
  assert.equal(unchecked.verdict.payer_binding.valid, false);
  assert.equal(unchecked.verdict.payer_binding.reason, 'status_unknown');
  assert.notEqual(unchecked.verdict.reason, 'payer_binding_invalid');

  const absent = await checkReceiptInput(writeTemp('bind-absent.json', good.receipt), {
    offline: true, trustedKids: [good.key.kid], checkPayer: false,
  });
  assert.equal(absent.verdict.payer_binding, undefined);
  assert.notEqual(absent.verdict.reason, 'payer_binding_invalid');
});

test('signed and outer locator fields must agree one field at a time', () => {
  const base = {
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator(),
    outerTransferIx: locator(),
  };
  const ok = inspectReceiptTransferIx(base);
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, 'transfer_ix_signed_not_chain_checked');
  assert.equal(ok.locator.amount, '2000');
  assert.equal(ok.signature, SIG);
  const diffs = [
    { genesis: DEVNET },
    { top: 1 },
    { inner: 0 },
    { mint: DEST },
    { dest: SOURCE },
    { amount: '2001' },
  ];
  for (const patch of diffs) {
    const inspected = inspectReceiptTransferIx({ ...base, outerTransferIx: locator(patch) });
    assert.equal(inspected.ok, false, JSON.stringify(patch));
    assert.equal(inspected.reason, 'transfer_ix_mismatch', JSON.stringify(patch));
    assert.equal(inspected.exit, 1);
    assert.equal(inspected.locator, null);
  }
  const outerOnly = inspectReceiptTransferIx({ ...base, signedTransferIx: undefined });
  assert.equal(outerOnly.reason, 'transfer_ix_unsigned');
  const publicShell = inspectReceiptTransferIx({ ...base, publicShell: true });
  assert.equal(publicShell.reason, 'transfer_ix_holder_only');
  assert.equal(publicShell.present, true);
});

test('standalone identity failure beats a passing voucher', () => {
  const lineage = writeTemp('lineage.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: '11'.repeat(32),
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [],
    edges: [],
    opaque_nodes: [],
  });
  const rows = writeTemp('rows.json', '[]');
  const policy = writeTemp('policy.json', { schema: 'nope' });
  const voucher = writeTemp('voucher.json', {
    schema: 'chit402.voucher_evidence.v1',
    rows: [{
      kind: 'voucher_claim',
      network: 'eip155:8453',
      channel_id: EVM_CHANNEL,
      signed_max_claimable: '5000',
      payer: EVM_PAYER,
      recipient: EVM_RECIPIENT,
      asset: EVM_ASSET,
    }],
  });
  const failed = runCli([
    '--offline', '--json', '--lineage', lineage, '--identity-rows', rows, '--identity-policy', policy, '--voucher-evidence', voucher,
  ]);
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  const body = JSON.parse(failed.stdout);
  assert.equal(body.exit_code, 1);
  assert.equal(body.voucher_evidence.exit_code, 0);
  assert.equal(body.identity.exit_code, 1);

  const lineageOnly = runCli(['--offline', '--json', '--lineage', lineage]);
  assert.equal(lineageOnly.status, 2, lineageOnly.stdout + lineageOnly.stderr);
  assert.equal(JSON.parse(lineageOnly.stdout).reason, 'lineage_incomplete');

  const voucherText = runCli(['--offline', '--voucher-evidence', voucher]);
  assert.equal(voucherText.status, 0, voucherText.stdout + voucherText.stderr);
  assert.match(voucherText.stdout, /VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED/);
  assert.match(voucherText.stdout, /voucher_pending_total: 5000/);
});
