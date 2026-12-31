/**
 * Sidecar-reported receipts. The issuer signed a local proxy report.
 * That is not a payment, and this lane never returns VERIFIED.
 *
 * Optional digest check, local only:
 *   SHA-256(utf8(domain) || 0x00 || salt32 || bytes)
 * Domain is `chit402.sidecar.request.v1` or `chit402.sidecar.response.v1`.
 */

import { createHash } from 'node:crypto';
import type { VerifyVerdict } from './verdict.js';

export const SIDECAR_REQUEST_DOMAIN = 'chit402.sidecar.request.v1';
export const SIDECAR_RESPONSE_DOMAIN = 'chit402.sidecar.response.v1';
export const SIDECAR_REPORTED = 'sidecar_reported';
export const SIDECAR_DIGEST_MISMATCH = 'sidecar_digest_mismatch';

export const SIDECAR_MESSAGE =
  'This is a sidecar-reported call, not a payment. The issuer signed the receipt. Usage and model are as reported by the upstream provider. Nothing was collected.';

const HEX64 = /^[0-9a-fA-F]{64}$/;

export type SidecarDigestSide = 'match' | 'mismatch';

export interface SidecarDigestInput {
  requestBytes?: Buffer | null;
  requestSalt?: string | null;
  responseBytes?: Buffer | null;
  responseSalt?: string | null;
}

export interface SidecarDigestReport {
  request: SidecarDigestSide | null;
  response: SidecarDigestSide | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * Signed claims only. An outer sidecar label is not enough.
 * Signed `source === 'sidecar'` alone enters this lane, matching the gateway
 * predicate `kind === 'sidecar' || source === 'sidecar'`.
 */
export function signedClaimsAreSidecar(claims: Record<string, unknown> | null | undefined): boolean {
  if (!claims) return false;
  if (claims.source === 'sidecar' || claims.kind === 'sidecar') return true;
  if (claims.evidence === 'sidecar_reported') return true;
  const verification = asRecord(claims.verification);
  return verification?.reason === 'sidecar_reported';
}

export function sidecarSaltBytes(salt: string | null | undefined): Buffer | null {
  if (typeof salt !== 'string' || !HEX64.test(salt)) return null;
  const bytes = Buffer.from(salt, 'hex');
  return bytes.length === 32 ? bytes : null;
}

export function sidecarDigestHex(domain: string, salt: Buffer, bytes: Buffer): string {
  return createHash('sha256')
    .update(Buffer.from(domain, 'utf8'))
    .update(Buffer.from([0x00]))
    .update(salt)
    .update(bytes)
    .digest('hex');
}

function signedDigest(claims: Record<string, unknown>, field: 'request_digest' | 'response_bytes_digest'): string | null {
  const reported = asRecord(claims.reported);
  const value = reported?.[field];
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

/**
 * Compare local bytes to the signed sidecar digests.
 * A side that was not supplied stays null. A supplied side that cannot be
 * checked, or that disagrees, is a mismatch.
 */
export function checkSidecarDigests(
  claims: Record<string, unknown> | null | undefined,
  input: SidecarDigestInput | null | undefined,
): { report: SidecarDigestReport; mismatch: boolean; incomplete: boolean } {
  const report: SidecarDigestReport = { request: null, response: null };
  if (!input) return { report, mismatch: false, incomplete: false };
  const wantsRequest = input.requestBytes != null || (input.requestSalt != null && input.requestSalt !== '');
  const wantsResponse = input.responseBytes != null || (input.responseSalt != null && input.responseSalt !== '');
  if (!wantsRequest && !wantsResponse) return { report, mismatch: false, incomplete: false };
  if (!claims) return { report, mismatch: true, incomplete: true };

  let mismatch = false;
  let incomplete = false;

  if (wantsRequest) {
    const salt = sidecarSaltBytes(input.requestSalt);
    const expected = signedDigest(claims, 'request_digest');
    if (!salt || !Buffer.isBuffer(input.requestBytes) || !expected) {
      report.request = 'mismatch';
      mismatch = true;
      incomplete = !salt || !Buffer.isBuffer(input.requestBytes);
    } else {
      const got = sidecarDigestHex(SIDECAR_REQUEST_DOMAIN, salt, input.requestBytes);
      report.request = got === expected ? 'match' : 'mismatch';
      if (report.request === 'mismatch') mismatch = true;
    }
  }

  if (wantsResponse) {
    const salt = sidecarSaltBytes(input.responseSalt);
    const expected = signedDigest(claims, 'response_bytes_digest');
    if (!salt || !Buffer.isBuffer(input.responseBytes) || !expected) {
      report.response = 'mismatch';
      mismatch = true;
      incomplete = incomplete || !salt || !Buffer.isBuffer(input.responseBytes);
    } else {
      const got = sidecarDigestHex(SIDECAR_RESPONSE_DOMAIN, salt, input.responseBytes);
      report.response = got === expected ? 'match' : 'mismatch';
      if (report.response === 'mismatch') mismatch = true;
    }
  }

  return { report, mismatch, incomplete };
}

export function sidecarDigestLines(report: SidecarDigestReport | null | undefined): string[] {
  if (!report) return [];
  const lines: string[] = [];
  if (report.request) lines.push(`Request digest: ${report.request}.`);
  if (report.response) lines.push(`Response digest: ${report.response}.`);
  return lines;
}

/**
 * A sidecar receipt that passed the signature and key window is reported as
 * sidecar_reported, exit 2. Exit 1 stays exit 1. VERIFIED is never returned.
 */
export function applySidecarVerdict(
  verdict: VerifyVerdict,
  claims: Record<string, unknown> | null | undefined,
  digests: SidecarDigestReport | null,
  digestMismatch: boolean,
): VerifyVerdict {
  if (!signedClaimsAreSidecar(claims)) return verdict;
  // An earlier exit 1 stays the reported failure. A local digest mismatch
  // does not replace a bad signature, an untrusted key, or a claim mismatch.
  if (verdict.exit_code === 1) {
    return digests ? { ...verdict, sidecar_digests: digests } : verdict;
  }
  if (digestMismatch) {
    return {
      ...verdict,
      result: 'invalid',
      exit_code: 1,
      reason: SIDECAR_DIGEST_MISMATCH,
      message: 'A local sidecar digest does not match the signed digest.',
      next_step: null,
      sidecar_digests: digests ?? undefined,
    };
  }
  // A passing signature is enough to name the sidecar report. The key window
  // may still be unchecked offline. Exit 0 is rewritten so this lane never
  // returns VERIFIED.
  if (verdict.checks.signature !== 'pass' && verdict.exit_code !== 0) {
    return digests ? { ...verdict, sidecar_digests: digests } : verdict;
  }
  return {
    ...verdict,
    result: 'could_not_check',
    exit_code: 2,
    reason: SIDECAR_REPORTED,
    message: SIDECAR_MESSAGE,
    next_step: null,
    checks: {
      ...verdict.checks,
      payment_binding: 'could_not_check',
      log_inclusion: 'could_not_check',
      anchor: 'could_not_check',
    },
    sidecar_digests: digests ?? undefined,
  };
}
