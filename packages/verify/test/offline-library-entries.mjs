/**
 * Library offline entries with the CLI pin off.
 * Spawned under offline-net-harness.mjs. Prints one JSON report.
 * Loopback only. The harness never calls the real network primitives.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { checkReceiptInput } from '../dist/check-input.js';
import { loadIssuerJwks, verifyNullifier, verifyReceipt } from '../dist/index.js';
import { setOffline } from '../dist/offline.js';
import { jwkThumbprint } from '../dist/jws.js';

const tracePath = process.env.CHIT402_NET_TRACE;
const reportPath = process.env.CHIT402_OFFLINE_REPORT;
const entry = process.argv[2];
const mode = process.argv[3];
const LOOPBACK = 'http://127.0.0.1:9';
const TX = `0x${'ab'.repeat(32)}`;
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const payer = `0x${'11'.repeat(20)}`;
const payee = `0x${'22'.repeat(20)}`;
const RECEIPT_URL = 'http://127.0.0.1:9/receipt/chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15';

function calls() {
  const text = readFileSync(tracePath, 'utf8');
  return text.split('\n').filter((line) => line.trim().length > 0).length;
}

function b64url(value) {
  const json = typeof value === 'string' ? value : JSON.stringify(value);
  return Buffer.from(json).toString('base64url');
}

function issuerKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const exported = publicKey.export({ format: 'jwk' });
  const kid = jwkThumbprint(exported);
  const publicJwk = { kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y, kid, alg: 'ES256', use: 'sig' };
  return { privateKey, kid, publicJwk };
}

function signClaims(claims, key) {
  const header = { alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid };
  const signingInput = `${b64url(header)}.${b64url(claims)}`;
  const signature = sign('sha256', Buffer.from(signingInput), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${signature.toString('base64url')}`;
}

function signedReceipt() {
  const key = issuerKey();
  const claims = {
    task_id: 'task-offline-library',
    iss: 'chit402',
    iat: 1_700_000_000,
    payload_version: 8,
    payment: {
      rail: 'usdc',
      ref: `base:${TX}`,
      gross_amount: '2000',
      settled_amount: '2000',
      payee,
      asset: USDC,
    },
    caller_binding: { payer_wallet: payer },
  };
  return {
    kid: key.kid,
    receipt: {
      ...claims,
      created_at: '2023-11-14T22:13:20.000Z',
      issuer_signature: {
        alg: 'ES256',
        kid: key.kid,
        jws: signClaims(claims, key),
        issuer_jwk: key.publicJwk,
        payload_version: 8,
      },
    },
  };
}

function project(name, value) {
  if (value && typeof value === 'object' && 'thrown' in value) return value;
  if (name === 'checkReceiptInput') {
    return {
      exit_code: value?.verdict?.exit_code ?? null,
      result: value?.verdict?.result ?? null,
      reason: value?.verdict?.reason ?? null,
    };
  }
  if (name === 'verifyNullifier') {
    return {
      verified: value?.verified ?? null,
      anchored: value?.anchored ?? null,
      reason: value?.reason ?? null,
    };
  }
  if (name === 'loadIssuerJwks') return { errors: value?.errors ?? null };
  return {
    payer_checked: value?.payer?.checked ?? null,
    payer_valid: value?.payer?.valid ?? null,
    payer_outcome: value?.payer?.outcome ?? null,
    payer_reason: value?.payer?.reason ?? null,
    errors: value?.errors ?? null,
  };
}

async function once(name, offline) {
  if (name === 'checkReceiptInput') return checkReceiptInput(RECEIPT_URL, { offline });
  if (name === 'verifyNullifier') {
    return verifyNullifier({ proof: { nullifier: TX } }, { offline, rpcUrl: LOOPBACK });
  }
  if (name === 'loadIssuerJwks') {
    return loadIssuerJwks({}, { offline, jwksUri: 'https://127.0.0.1/jwks.json' });
  }
  const { receipt, kid } = signedReceipt();
  return verifyReceipt(receipt, {
    offline,
    checkPayer: true,
    rpcUrl: LOOPBACK,
    trustedKids: [kid],
    skipIssuerHistory: true,
  });
}

async function bounded(name, offline) {
  let timer;
  try {
    return await Promise.race([
      once(name, offline),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('entry_timeout')), 2000);
      }),
    ]);
  } catch (err) {
    return { thrown: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  if (!tracePath || !reportPath) throw new Error('CHIT402_NET_TRACE and CHIT402_OFFLINE_REPORT are required');
  if (mode !== 'offline' && mode !== 'solo' && mode !== 'pair') {
    throw new Error(`unknown mode ${mode}`);
  }
  setOffline(false);
  writeFileSync(tracePath, '');
  let value;
  if (mode === 'pair') {
    const pending = bounded(entry, true);
    value = await bounded(entry, false);
    await pending;
  } else {
    value = await bounded(entry, mode === 'offline');
  }
  writeFileSync(reportPath, JSON.stringify({
    entry,
    mode,
    calls: calls(),
    result: project(entry, value),
  }));
  process.exit(0);
}

await main();
