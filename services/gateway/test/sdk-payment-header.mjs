/**
 * Payment headers for board stamp tests.
 * EVM headers are built by the repo SDK (`createMockPayer`) with its dummy
 * signature. Solana headers follow the exact scheme's partially signed
 * transaction shape and carry no settled signature.
 */
import { readFileSync } from 'node:fs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const sdkSource = join(dirname(fileURLToPath(import.meta.url)), '../../../packages/sdk/src/x402.ts');

function stripSdkTypes(source) {
  let text = source.replace(/\/\*[\s\S]*?\*\//g, '');
  text = text.replace(/export interface [A-Za-z0-9_]+ \{[\s\S]*?\n\}\n/g, '');
  text = text.replace(/export type [\s\S]*?;\n/g, '');
  text = text.replace(/\(globalThis as \{[\s\S]*?\}\)/g, 'globalThis');
  const signatures = [
    ['function encodePaymentHeader(obj: unknown): string {', 'function encodePaymentHeader(obj) {'],
    ['export function selectAccept(challenge: X402Challenge): X402Accept {', 'export function selectAccept(challenge) {'],
    ['export function acceptAmount(accept: X402Accept): string {', 'export function acceptAmount(accept) {'],
    ['export function challengeResourceUrl(challenge: X402Challenge, accept?: X402Accept): string | undefined {', 'export function challengeResourceUrl(challenge, accept) {'],
    ['function catalogEcho(challenge: X402Challenge, accept: X402Accept): Record<string, unknown> {', 'function catalogEcho(challenge, accept) {'],
    ['  const out: Record<string, unknown> = {};', '  const out = {};'],
    ['export function createMockPayer(opts: { from?: string } = {}): X402Payer {', 'export function createMockPayer(opts = {}) {'],
    ['function randomBytes32Hex(): string {', 'function randomBytes32Hex() {'],
    ['export function createSignerPayer(\n  signAuthorization: (accept: X402Accept) => Promise<Record<string, unknown>>,\n): X402Payer {', 'export function createSignerPayer(signAuthorization) {'],
  ];
  for (const [from, to] of signatures) {
    if (!text.includes(from)) throw new Error(`SDK payer source is missing ${from.split('(')[0]}`);
    text = text.replace(from, to);
  }
  return text;
}

async function loadSdkPayer() {
  try {
    return await import(pathToFileURL(sdkSource).href);
  } catch {
    const dir = mkdtempSync(join(tmpdir(), 'sdk-payer-'));
    const file = join(dir, 'x402.mjs');
    writeFileSync(file, stripSdkTypes(readFileSync(sdkSource, 'utf8')));
    return import(pathToFileURL(file).href);
  }
}

const sdk = await loadSdkPayer();
const { createMockPayer } = sdk;
if (typeof createMockPayer !== 'function') throw new Error('repo SDK createMockPayer did not load');

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const HOUSE = `0x${'11'.repeat(20)}`;

/** EIP-3009 authorization header from the SDK dummy payer. No transaction field. */
export async function evmAuthorizationHeader(amount = '5000') {
  const payer = createMockPayer();
  const { header } = await payer({
    x402Version: 1,
    accepts: [{
      scheme: 'exact',
      network: 'eip155:8453',
      asset: USDC,
      amount: String(amount),
      payTo: HOUSE,
      extra: { nonce: 'board-stamp-nonce' },
    }],
  });
  const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  if (!decoded.authorization?.message?.from || decoded.transaction || decoded.payload?.transaction) {
    throw new Error('SDK header is not an EIP-3009 authorization');
  }
  return header;
}

/** Solana exact header: a partially signed transaction, not a settled signature. */
export function solanaAuthorizationHeader(amount = '5000') {
  const tx = Buffer.from('solana-partial-tx-dummy-key').toString('base64');
  return Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: {
      scheme: 'exact',
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      amount: String(amount),
      asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      payTo: '11111111111111111111111111111111',
      extra: { feePayer: '11111111111111111111111111111111' },
    },
    payload: { transaction: tx },
  })).toString('base64');
}
