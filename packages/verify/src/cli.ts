#!/usr/bin/env node
/**
 * chit402-verify — receipt verdict.
 *
 * Usage:
 *   chit402-verify <id|url|file|-> [--issuer-history <file>] [--released <file>] [--served-response <file>] [--served-salt <hex>] [--json] [--offline]
 *
 * Exit codes:
 *   0 = VERIFIED (every check passed, including the on-chain payer check)
 *   1 = INVALID
 *   2 = COULD_NOT_CHECK
 */

import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { checkReceiptInput, classifyReceiptInput, packageVersion, readCliStdin } from './check-input.js';
import { evaluateIdentity, identityTrustHistory } from './identity-rows.js';
import { evaluateLineage } from './lineage-rows.js';
import { evaluateMppEvidence, mppEvidenceLines, mppHoldReport, parseMppEvidenceText, type MppEvidenceReport } from './mpp-reference.js';
import { evaluateVoucherEvidence, parseVoucherEvidenceText, VOUCHER_OFFLINE_LABEL } from './voucher-evidence.js';
import { evaluateBuyerAcceptance, parseBuyerAcceptanceText, receiptRefFromJws, ACCEPTANCE_OFFLINE_LABEL, type BuyerAcceptanceReport } from './buyer-acceptance.js';
import {
  evaluateAcceptanceEvidencePacket,
  parseAcceptanceEvidencePacketText,
  sanitizePacketText,
  PACKET_OFFLINE_LABEL,
  type AcceptanceEvidencePacketReport,
} from './acceptance-evidence-packet.js';
import { historyPrefixExtends, loadBundledIssuerHistory, verifyIssuerHistoryDocument, type IssuerHistoryDocument } from './issuer-history.js';
import { setOffline } from './offline.js';
import { prepareExternalText, utf8WasReplaced } from './v13/json-keys.js';
import { attachIdentityVerdict, attachLineageVerdict, buildVerifyVerdict, humanVerdictLines, type VerifyVerdict } from './verdict.js';
import { formatSupportedReceiptVersions } from './receipt-version.js';
import { humanCliLines } from './cli-human.js';
import { trimReceiptTarget } from './receipt-target.js';

const HELP = `
chit402-verify: verify a Chit402 receipt

Usage:
  chit402-verify <id | url | file.json>
  chit402-verify - < receipt.json
  chit402-verify receipt.json --issuer-history <history.json>
  chit402-verify receipt.json --json
  chit402-verify receipt.json --offline

Examples:
  chit402-verify chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304
  chit402-verify https://www.chit402.com/r/chit-77976d36
  chit402-verify "https://www.chit402.com/check?id=chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304"
  chit402-verify https://api.chit402.com/receipt/chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304
  chit402-verify receipt.json

The on-chain payer check runs by default. Exit 0 is VERIFIED only when that
check ran and passed, with the signature, the key window, the log, and the
anchor. A payer, payee, or amount mismatch is exit 1 INVALID. An RPC that
does not answer or errors, a missing payer field, an unsigned public shell,
or an unsupported rail is exit 2 COULD_NOT_CHECK. --released without a file
is exit 2. In pair mode, a transaction that every RPC reports as null is
exit 1. A statement by itself does not ask an RPC.

Exit codes:
  0  VERIFIED           every check passed, including the payer
  1  INVALID            tamper, bad signature, revoked key, payer mismatch, NOT_IN_LOG
  2  COULD_NOT_CHECK    the log, the anchor, or the payer was not checked

Flags:
  --issuer-history <file>   History that prefix-extends the bundled snapshot
  --released <file>         Released v13 receipt beside a pending statement
  --served-response <file>  Saved response JSON for a served record
  --served-salt <hex>       64 hex characters from the served salt header
  --request-file <file>     Local request bytes for a sidecar digest check. Needs --request-salt.
  --request-salt <hex>      32-byte salt as 64 hex characters, used with --request-file.
  --response-file <file>    Local response bytes for a sidecar digest check. Needs --response-salt.
  --response-salt <hex>     32-byte salt as 64 hex characters, used with --response-file.
  --identity-rows <file>    Identity rows (JSON array or x402.identity_bundle.v1). Checked only when this flag or a bundle is passed.
  --identity-policy <file>  chit402.identity_policy.v1. Without it, rows are informational. With it, the policy is enforced.
  --lineage <file>          x402.lineage_bundle.v1. Checked only when this flag is passed. A receipt file, when given, must appear in the bundle.
  --signed-head <file>      Signed tree head used with --lineage when a receipt has no embedded head.
  --voucher-evidence <file> PayAI / x402 batch-settlement voucher-channel evidence. Checked only when this flag is passed.
  --acceptance-rows <file>  Buyer acceptance, dispute, resolution, and reversal rows. Checked only when this flag is passed.
  --acceptance-packet <file>  chit402.acceptance_evidence_packet.v1. Checked only when this flag is passed, alone or beside one receipt. A receipt keeps its own verdict.
  --mpp-evidence <file>     chit402.mpp_evidence.v1: a Tempo tx_hash or a Stripe psp_reference. Checked only when this flag is passed, alone or beside one receipt.
                            A Stripe reference is VERIFIED_DECLARED: the holder declared it, and it is not checked on chain or with the processor. A receipt keeps its own verdict.
  --tempo-rpc <url>         Tempo JSON-RPC used with --mpp-evidence. Default https://rpc.tempo.xyz
  --json                    Print the verdict JSON
  --offline                 Do not use the network. A check that needs it is not checked. An http or https URL or a receipt id exits 2.
                            A saved public receipt with inclusion.proof and inclusion.signed_head is checked locally. The on-chain transfer, the live log head, and the on-chain anchor are not checked offline.
                            A signed head with a null, empty, or stripped signature exits 2. A public shell without public_attestation exits 2.
  -h, --help
  -V, --version

${formatSupportedReceiptVersions()}
`;

const REMOVED_040: Record<string, string> = {
  '--strict': 'removed in 0.4: a skipped key window is no longer a separate result',
  '--no-issuer-history': 'removed in 0.4: the history check is always on',
  '--accept-no-key-window': 'removed in 0.4: VERIFIED_NO_KEY_WINDOW is retired',
  '--accept-shell': 'removed in 0.4: a shell is not a verified payment',
};

function removedFlagMessage(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      const rest = argv.slice(i + 1);
      if (rest.length === 0) return 'removed in 0.4: -- is not a verifier flag';
      return `removed in 0.4: arguments after -- are not accepted: ${rest.join(' ')}`;
    }
    if (!arg.startsWith('-') || arg === '-') continue;
    if (REMOVED_040[arg]) return REMOVED_040[arg];
    if (arg === '--issuer-history') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return 'removed in 0.4: --issuer-history needs a file';
      i += 1;
      continue;
    }
    if (arg === '--released') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return '--released needs a file';
      i += 1;
      continue;
    }
    if (arg === '--served-response') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return '--served-response needs a file';
      i += 1;
      continue;
    }
    if (arg === '--served-salt') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-') || !/^[0-9a-f]{64}$/.test(value)) {
        return '--served-salt needs 64 hex characters';
      }
      i += 1;
      continue;
    }
    if (arg === '--request-file' || arg === '--response-file') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return `${arg} needs a file`;
      i += 1;
      continue;
    }
    if (arg === '--request-salt' || arg === '--response-salt') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-') || !/^[0-9a-fA-F]{64}$/.test(value)) {
        return `${arg} needs 64 hex characters`;
      }
      i += 1;
      continue;
    }
    if (arg === '--identity-rows') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return '--identity-rows needs a file';
      i += 1;
      continue;
    }
    if (arg === '--identity-policy') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return '--identity-policy needs a file';
      i += 1;
      continue;
    }
    if (arg === '--lineage') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return '--lineage needs a file';
      i += 1;
      continue;
    }
    if (arg === '--signed-head') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return '--signed-head needs a file';
      i += 1;
      continue;
    }
    if (arg === '--voucher-evidence') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return '--voucher-evidence needs a file';
      i += 1;
      continue;
    }
    if (arg === '--acceptance-rows') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return '--acceptance-rows needs a file';
      i += 1;
      continue;
    }
    if (arg === '--acceptance-packet') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return '--acceptance-packet needs a file';
      i += 1;
      continue;
    }
    if (arg === '--mpp-evidence') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) return '--mpp-evidence needs a file';
      i += 1;
      continue;
    }
    if (arg === '--tempo-rpc') {
      const value = argv[i + 1];
      if (!value || !/^https?:\/\//i.test(value) || !URL.canParse(value)) return '--tempo-rpc needs an http or https URL';
      i += 1;
      continue;
    }
    if (arg === '--json' || arg === '--offline' || arg === '--help' || arg === '-h' || arg === '--version' || arg === '-V') continue;
    const name = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    return `removed in 0.4: ${name} is not a verifier flag`;
  }
  return null;
}

function parseLocked(argv: string[]): {
  json: boolean;
  help: boolean;
  version: boolean;
  offline: boolean;
  issuerHistoryFile: string | null;
  releasedFile: string | null;
  servedResponseFile: string | null;
  servedSalt: string | null;
  requestFile: string | null;
  requestSalt: string | null;
  responseFile: string | null;
  responseSalt: string | null;
  identityRowsFile: string | null;
  identityPolicyFile: string | null;
  lineageFile: string | null;
  signedHeadFile: string | null;
  voucherEvidenceFile: string | null;
  acceptanceRowsFile: string | null;
  acceptancePacketFile: string | null;
  mppEvidenceFile: string | null;
  tempoRpcUrl: string | null;
  positionals: string[];
} {
  const parsed = {
    json: false,
    help: false,
    version: false,
    offline: false,
    issuerHistoryFile: null as string | null,
    releasedFile: null as string | null,
    servedResponseFile: null as string | null,
    servedSalt: null as string | null,
    requestFile: null as string | null,
    requestSalt: null as string | null,
    responseFile: null as string | null,
    responseSalt: null as string | null,
    identityRowsFile: null as string | null,
    identityPolicyFile: null as string | null,
    lineageFile: null as string | null,
    signedHeadFile: null as string | null,
    voucherEvidenceFile: null as string | null,
    acceptanceRowsFile: null as string | null,
    acceptancePacketFile: null as string | null,
    mppEvidenceFile: null as string | null,
    tempoRpcUrl: null as string | null,
    positionals: [] as string[],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    if (arg === '--json') parsed.json = true;
    else if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--version' || arg === '-V') parsed.version = true;
    else if (arg === '--issuer-history' && argv[i + 1]) {
      parsed.issuerHistoryFile = argv[++i];
    } else if (arg === '--released' && argv[i + 1]) {
      parsed.releasedFile = argv[++i];
    } else if (arg === '--served-response' && argv[i + 1]) {
      parsed.servedResponseFile = argv[++i];
    } else if (arg === '--served-salt' && argv[i + 1]) {
      parsed.servedSalt = argv[++i];
    } else if (arg === '--request-file' && argv[i + 1]) {
      parsed.requestFile = argv[++i];
    } else if (arg === '--request-salt' && argv[i + 1]) {
      parsed.requestSalt = argv[++i];
    } else if (arg === '--response-file' && argv[i + 1]) {
      parsed.responseFile = argv[++i];
    } else if (arg === '--response-salt' && argv[i + 1]) {
      parsed.responseSalt = argv[++i];
    } else if (arg === '--identity-rows' && argv[i + 1]) {
      parsed.identityRowsFile = argv[++i];
    } else if (arg === '--identity-policy' && argv[i + 1]) {
      parsed.identityPolicyFile = argv[++i];
    } else if (arg === '--lineage' && argv[i + 1]) {
      parsed.lineageFile = argv[++i];
    } else if (arg === '--signed-head' && argv[i + 1]) {
      parsed.signedHeadFile = argv[++i];
    } else if (arg === '--voucher-evidence' && argv[i + 1]) {
      parsed.voucherEvidenceFile = argv[++i];
    } else if (arg === '--acceptance-rows' && argv[i + 1]) {
      parsed.acceptanceRowsFile = argv[++i];
    } else if (arg === '--acceptance-packet' && argv[i + 1]) {
      parsed.acceptancePacketFile = argv[++i];
    } else if (arg === '--mpp-evidence' && argv[i + 1]) {
      parsed.mppEvidenceFile = argv[++i];
    } else if (arg === '--tempo-rpc' && argv[i + 1]) {
      parsed.tempoRpcUrl = argv[++i];
    } else if (arg === '--offline') {
      parsed.offline = true;
    } else if (!arg.startsWith('-') || arg === '-') {
      parsed.positionals.push(arg);
    }
  }
  return parsed;
}

function loopbackHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

/** Two or more loopback URLs in BASE_RPC_URL. A single URL stays on the default list. */
function loopbackRpcList(raw: string | undefined): string[] | null {
  if (typeof raw !== 'string' || !raw.includes(',')) return null;
  const parts = raw.split(',').map((item) => item.trim()).filter((item) => item !== '');
  if (parts.length < 2 || !parts.every(loopbackHost)) return null;
  return parts;
}

function printLocked(verdict: VerifyVerdict, json: boolean, receipt?: unknown, receiptFailed = false): number {
  if (json) {
    console.log(JSON.stringify(verdict, null, 2));
    return verdict.exit_code;
  }
  if (receiptFailed && verdict.lineage?.result === 'verified') {
    for (const line of humanCliLines({ ...verdict, lineage: undefined }, receipt)) console.log(line);
    console.log('The lineage bundle passes on its own. The receipt file beside it does not.');
    return verdict.exit_code;
  }
  for (const line of humanCliLines(verdict, receipt)) console.log(line);
  return verdict.exit_code;
}

function lockedError(json: boolean, status: 1 | 2, message: string, reason: string): number {
  if (!json) {
    console.error(message);
    return status;
  }
  const failed = status === 1;
  const verdict = buildVerifyVerdict({
    version: packageVersion(),
    errors: failed ? [reason] : [],
    signatureChecked: failed,
    signatureValid: failed ? false : null,
    logInclusion: 'could_not_check',
    anchor: 'could_not_check',
  });
  console.log(JSON.stringify({
    ...verdict,
    result: failed ? 'invalid' : 'could_not_check',
    exit_code: status,
    reason,
    message,
    next_step: failed ? null : verdict.next_step,
  }, null, 2));
  return status;
}

/**
 * Node's fetch keeps its undici agent on this symbol after the first request.
 * There is no public handle for that pool. Closing it lets the loop drain.
 */
const UNDICI_GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

type FetchDispatcher = {
  close?: () => Promise<void> | void;
  destroy?: () => Promise<void> | void;
};

function fetchDispatcher(): FetchDispatcher | undefined {
  const bag = globalThis as unknown as Record<symbol, FetchDispatcher | undefined>;
  return bag[UNDICI_GLOBAL_DISPATCHER];
}

/**
 * process.exit() while a fetch keep-alive socket is already CLOSING aborts
 * on Windows: Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)
 * (src/win/async.c). Set the code and close the pool so the loop can drain.
 */
async function finish(code: number): Promise<void> {
  process.exitCode = code;
  const dispatcher = fetchDispatcher();
  if (!dispatcher) return;
  try {
    const closing = dispatcher.close?.();
    if (closing) await closing;
  } catch {
    try {
      await dispatcher.destroy?.();
    } catch {
      // The verification result is already the exit code.
    }
  }
}

export async function runCli(): Promise<number> {
  const argv = process.argv.slice(2);
  const jsonEarly = argv.includes('--json');
  const removed = removedFlagMessage(argv);
  if (removed === '--released needs a file') return lockedError(jsonEarly, 2, removed, 'could_not_check');
  if (removed === '--served-response needs a file') return lockedError(jsonEarly, 2, removed, 'could_not_check');
  if (removed === '--served-salt needs 64 hex characters') return lockedError(jsonEarly, 2, removed, 'could_not_check');
  if (removed === '--identity-rows needs a file' || removed === '--identity-policy needs a file'
    || removed === '--lineage needs a file' || removed === '--signed-head needs a file'
    || removed === '--voucher-evidence needs a file' || removed === '--acceptance-rows needs a file'
    || removed === '--acceptance-packet needs a file'
    || removed === '--mpp-evidence needs a file' || removed === '--tempo-rpc needs an http or https URL') {
    return lockedError(jsonEarly, 1, removed, 'unreadable');
  }
  if (removed) return lockedError(jsonEarly, 1, removed, 'removed_flag');

  const args = parseLocked(argv);
  if (args.offline) setOffline(true);
  if ((args.requestFile && !args.requestSalt) || (!args.requestFile && args.requestSalt)
    || (args.responseFile && !args.responseSalt) || (!args.responseFile && args.responseSalt)) {
    return lockedError(args.json, 1, 'A sidecar digest check needs both the file and the salt.', 'sidecar_digest_mismatch');
  }
  if (args.version) {
    console.log(`chit402-verify ${packageVersion()}`);
    console.log(formatSupportedReceiptVersions());
    return 0;
  }
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  if (args.signedHeadFile && !args.lineageFile) {
    return lockedError(args.json, 1, '--signed-head requires --lineage', 'signature_invalid');
  }
  if (args.tempoRpcUrl && !args.mppEvidenceFile) {
    return lockedError(args.json, 1, '--tempo-rpc requires --mpp-evidence', 'mpp_flags_invalid');
  }
  if (args.mppEvidenceFile && (args.lineageFile || args.voucherEvidenceFile || args.acceptanceRowsFile || args.acceptancePacketFile)) {
    return lockedError(args.json, 1, '--mpp-evidence is checked alone or beside one receipt', 'mpp_flags_invalid');
  }
  if (args.acceptancePacketFile && (args.lineageFile || args.voucherEvidenceFile || args.acceptanceRowsFile
    || args.identityRowsFile || args.identityPolicyFile || args.releasedFile || args.servedResponseFile || args.servedSalt)) {
    return lockedError(args.json, 1, '--acceptance-packet is checked alone or beside one receipt', 'packet_flags_invalid');
  }
  if (args.mppEvidenceFile && args.positionals.length === 0 && (args.identityRowsFile || args.identityPolicyFile
    || args.issuerHistoryFile || args.releasedFile || args.servedResponseFile || args.servedSalt)) {
    return lockedError(args.json, 1, 'Without a receipt, --mpp-evidence takes only --tempo-rpc, --offline, and --json', 'mpp_flags_invalid');
  }
  if (args.positionals.length === 0 && !args.lineageFile && !args.voucherEvidenceFile && !args.acceptanceRowsFile && !args.acceptancePacketFile && !args.mppEvidenceFile) {
    console.log(HELP);
    return 1;
  }
  if (args.positionals.length > 1) {
    return lockedError(args.json, 1, 'removed in 0.4: pass one receipt id, url, or file', 'removed_flag');
  }
  if (args.positionals.length === 1) args.positionals[0] = trimReceiptTarget(args.positionals[0]);
  if (args.positionals.length === 1 && args.offline) {
    const offlineKind = classifyReceiptInput(args.positionals[0]);
    if (offlineKind === 'url') {
      return lockedError(args.json, 2, 'An http or https URL is not read in offline mode.', 'offline_url_input');
    }
    if (offlineKind === 'id') {
      return lockedError(args.json, 2, 'A receipt id is not fetched in offline mode.', 'offline_url_input');
    }
  }

  let issuerHistoryBytes: string | null = null;
  if (args.issuerHistoryFile) {
    try {
      const historyBytes = readFileSync(args.issuerHistoryFile);
      if (utf8WasReplaced(historyBytes)) {
        return lockedError(args.json, 1, 'The issuer-history document is invalid.', 'issuer_history_invalid');
      }
      issuerHistoryBytes = prepareExternalText(historyBytes).text;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return lockedError(args.json, 1, `Error reading issuer history: ${message}`, 'unreadable');
    }
  }

  let servedResponseText: string | null = null;
  let servedResponseDefect = false;
  if (args.servedResponseFile) {
    try {
      const prepared = prepareExternalText(readFileSync(args.servedResponseFile));
      servedResponseText = prepared.text;
      servedResponseDefect = prepared.utf8Replaced;
    } catch {
      return lockedError(args.json, 2, 'The served response file could not be read.', 'could_not_check');
    }
  }

  let rowsText: string | null = null;
  let policyText: string | null = null;
  if (args.identityRowsFile) {
    const read = readCapped(args.identityRowsFile, 2 * 1024 * 1024);
    if (!read.ok) return lockedError(args.json, 1, read.message, read.reason);
    rowsText = read.text;
  }
  if (args.identityPolicyFile) {
    const read = readCapped(args.identityPolicyFile, 128 * 1024);
    if (!read.ok) return lockedError(args.json, 1, read.message, read.reason);
    policyText = read.text;
  }
  let voucherText: string | null = null;
  if (args.voucherEvidenceFile) {
    const read = readCapped(args.voucherEvidenceFile, 2 * 1024 * 1024, 'voucher');
    if (!read.ok) return lockedError(args.json, 1, read.message, read.reason);
    voucherText = read.text;
  }
  let acceptanceText: string | null = null;
  if (args.acceptanceRowsFile) {
    const read = readCapped(args.acceptanceRowsFile, 2 * 1024 * 1024, 'acceptance');
    if (!read.ok) return lockedError(args.json, 1, read.message, read.reason);
    acceptanceText = read.text;
  }
  let packetText: string | null = null;
  let packetReadError: { reason: string; message: string } | null = null;
  if (args.acceptancePacketFile) {
    const read = readCapped(args.acceptancePacketFile, 2 * 1024 * 1024, 'packet');
    if (!read.ok) {
      if (args.positionals.length === 1) packetReadError = { reason: read.reason, message: read.message };
      else return lockedError(args.json, 1, read.message, read.reason);
    } else {
      packetText = read.text;
    }
  }
  let mppText: string | null = null;
  if (args.mppEvidenceFile) {
    const read = readCapped(args.mppEvidenceFile, 256 * 1024, 'mpp');
    if (!read.ok) return lockedError(args.json, 1, read.message, read.reason);
    mppText = read.text;
  }
  let lineageText: string | null = null;
  let signedHeadText: string | null = null;
  if (args.lineageFile) {
    const read = readCapped(args.lineageFile, 2 * 1024 * 1024, 'lineage');
    if (!read.ok) return lockedError(args.json, 1, read.message, read.reason);
    lineageText = read.text;
  }
  if (args.signedHeadFile) {
    const read = readCapped(args.signedHeadFile, 128 * 1024, 'signed-head');
    if (!read.ok) return lockedError(args.json, 1, read.message, read.reason);
    signedHeadText = read.text;
  }
  const mppCheck = mppText == null ? null : { text: mppText, offline: args.offline, rpcUrl: args.tempoRpcUrl };
  if (args.positionals.length === 0 && packetText != null) {
    const packet = await runAcceptancePacket({
      json: args.json,
      offline: args.offline,
      packetText,
      issuerHistoryBytes,
    });
    return packet.exit_code;
  }
  if (args.positionals.length === 0 && mppCheck) {
    const report = await runMppEvidence(mppCheck);
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else for (const line of mppEvidenceLines(report)) console.log(line);
    return report.exit_code;
  }
  if (args.positionals.length === 0 && acceptanceText != null && voucherText == null && lineageText == null) {
    const acceptance = await runAcceptanceRows({
      json: args.json,
      offline: args.offline,
      acceptanceText,
      issuerHistoryBytes,
    });
    return acceptance.exit_code;
  }
  if (args.positionals.length === 0 && voucherText != null && lineageText == null && acceptanceText == null) {
    const voucher = await runVoucherEvidence({ json: args.json, offline: args.offline, voucherText });
    return voucher.exit_code;
  }
  if (args.positionals.length === 0 && voucherText != null && lineageText != null) {
    const voucher = await runVoucherEvidence({
      json: args.json,
      offline: args.offline,
      voucherText,
      silent: true,
    });
    if (voucher.exit_code !== 0 && acceptanceText == null) {
      if (args.json) {
        console.log(JSON.stringify({
          exit_code: voucher.report.exit_code,
          result: voucher.report.result,
          reason: voucher.report.reason,
          label: voucher.report.label,
          voucher_pending_total: voucher.report.voucher_pending_total,
          voucher_evidence: voucher.report,
        }, null, 2));
      } else {
        printVoucherReport(voucher.report);
      }
      return voucher.exit_code;
    }
    if (voucher.exit_code !== 0 && acceptanceText != null) {
      return finishLineageAcceptance({
        json: args.json,
        offline: args.offline,
        acceptanceText,
        issuerHistoryBytes,
        priorExit: voucher.exit_code,
        priorReason: voucher.report.reason,
        voucher: voucher.report,
      });
    }
    const lineageRun = await runStandaloneLineage({
      json: args.json && acceptanceText == null,
      offline: args.offline,
      lineageText,
      signedHeadText,
      issuerHistoryBytes,
      rowsText,
      policyText,
      voucher: voucher.report,
      silent: acceptanceText != null,
    });
    if (acceptanceText == null) return lineageRun.exit_code;
    return finishLineageAcceptance({
      json: args.json,
      offline: args.offline,
      acceptanceText,
      issuerHistoryBytes,
      priorExit: lineageRun.exit_code,
      priorReason: lineageRun.reason,
      lineage: lineageRun.lineage,
      voucher: voucher.report,
    });
  }
  if (args.positionals.length === 0 && lineageText != null) {
    const lineageRun = await runStandaloneLineage({
      json: args.json && acceptanceText == null,
      offline: args.offline,
      lineageText,
      signedHeadText,
      issuerHistoryBytes,
      rowsText,
      policyText,
      silent: acceptanceText != null,
    });
    if (acceptanceText == null) return lineageRun.exit_code;
    return finishLineageAcceptance({
      json: args.json,
      offline: args.offline,
      acceptanceText,
      issuerHistoryBytes,
      priorExit: lineageRun.exit_code,
      priorReason: lineageRun.reason,
      lineage: lineageRun.lineage,
    });
  }
  if (args.positionals.length === 0 && acceptanceText != null) {
    const acceptance = await runAcceptanceRows({
      json: args.json && voucherText == null,
      offline: args.offline,
      acceptanceText,
      issuerHistoryBytes,
      silent: voucherText != null,
    });
    if (voucherText == null) return acceptance.exit_code;
    const voucher = await runVoucherEvidence({ json: false, offline: args.offline, voucherText, silent: true });
    const combined = worseExit(voucher.exit_code, acceptance.exit_code);
    const reason = acceptance.exit_code === combined && acceptance.exit_code !== 0
      ? acceptance.report.reason
      : voucher.exit_code === combined && voucher.exit_code !== 0
        ? voucher.report.reason
        : null;
    if (args.json) {
      console.log(JSON.stringify({
        exit_code: combined,
        result: combined === 0 ? 'verified' : combined === 1 ? 'invalid' : 'could_not_check',
        reason,
        voucher_evidence: voucher.report,
        acceptance: acceptance.report,
      }, null, 2));
    } else {
      const headline = combined === 0 ? 'VERIFIED' : combined === 1 ? 'INVALID' : 'COULD_NOT_CHECK';
      console.log(headline);
      if (reason) console.log(reason);
      console.log(`Voucher: ${voucher.report.exit_code === 0 ? 'VERIFIED' : voucher.report.exit_code === 1 ? 'INVALID' : 'COULD_NOT_CHECK'}`);
      if (voucher.report.reason) console.log(voucher.report.reason);
      console.log(`Acceptance: ${acceptance.report.exit_code === 0 ? 'VERIFIED' : acceptance.report.exit_code === 1 ? 'INVALID' : 'COULD_NOT_CHECK'}`);
      if (acceptance.report.reason) console.log(acceptance.report.reason);
    }
    return combined;
  }
  const local = localReceipt(args.positionals[0]);
  if (!rowsText && local.bundleRows) rowsText = local.bundleRows;

  const loopback = loopbackRpcList(process.env.BASE_RPC_URL);
  const env = loopback
    ? { ...process.env, BASE_RPC_URL: loopback[0] }
    : process.env;
  let sidecarRequestBytes: Buffer | null = null;
  let sidecarResponseBytes: Buffer | null = null;
  if (args.requestFile) {
    try {
      sidecarRequestBytes = readSidecarDigestFile(args.requestFile);
    } catch (err) {
      return lockedError(args.json, 1, sidecarDigestFileError(err, 'The request file could not be read.'), 'sidecar_digest_mismatch');
    }
  }
  if (args.responseFile) {
    try {
      sidecarResponseBytes = readSidecarDigestFile(args.responseFile);
    } catch (err) {
      return lockedError(args.json, 1, sidecarDigestFileError(err, 'The response file could not be read.'), 'sidecar_digest_mismatch');
    }
  }
  const outcome = await checkReceiptInput(local.receiptArg, {
    issuerHistoryBytes,
    releasedPath: args.releasedFile,
    servedResponseText,
    servedResponseDefect,
    servedSalt: args.servedSalt,
    sidecarRequestBytes,
    sidecarRequestSalt: args.requestSalt,
    sidecarResponseBytes,
    sidecarResponseSalt: args.responseSalt,
    rpcUrls: loopback ?? undefined,
    env,
  });
  if (outcome.report === 'stderr') {
    return lockedError(args.json, 1, outcome.message || 'Error reading receipt', outcome.reason || 'unreadable');
  }
  if (rowsText == null && policyText == null && lineageText == null && voucherText == null && acceptanceText == null) {
    if (mppCheck) return printWithMpp(outcome.verdict, args.json, outcome.receipt ?? local.receipt, await runMppEvidence(mppCheck));
    if (packetText != null || packetReadError) {
      return printWithPacket(
        outcome.verdict,
        args.json,
        outcome.receipt ?? local.receipt,
        packetReadError
          ? packetReadFailure(packetReadError)
          : await runAcceptancePacket({
            json: false,
            offline: args.offline,
            packetText: packetText as string,
            issuerHistoryBytes,
            receiptJws: carriedReceiptJws(outcome.receipt ?? local.receipt),
            silent: true,
          }),
      );
    }
    return printLocked(outcome.verdict, args.json, outcome.receipt ?? local.receipt);
  }

  // This command does not pass settlement or settledPayer. Online wiring of those
  // two inputs is PR 3. evaluateIdentity already accepts both when a library caller supplies them.
  // An --issuer-history file is added to identity trust only after checkReceiptInput
  // accepted that file (source file and a passing key window). An unverified file adds no keys.
  let suppliedHistory: IssuerHistoryDocument | null = null;
  const historyFileAccepted = outcome.verdict.history.source === 'file' && outcome.verdict.checks.key_window === 'pass';
  if (issuerHistoryBytes && historyFileAccepted) {
    const preparedHistory = prepareExternalText(issuerHistoryBytes);
    if (!preparedHistory.scan.duplicate && !preparedHistory.scan.loneSurrogate && !preparedHistory.scan.unscannable) {
      try {
        const parsed = JSON.parse(preparedHistory.text) as IssuerHistoryDocument;
        if (parsed && Array.isArray(parsed.entries)) suppliedHistory = parsed;
      } catch {
        suppliedHistory = null;
      }
    }
  }
  const history = identityTrustHistory(loadBundledIssuerHistory().document, suppliedHistory);
  let verdict = outcome.verdict;
  let receiptFailed = false;
  if (rowsText != null || policyText != null) {
    const identity = evaluateIdentity({
      rowsText,
      policyText,
      receipt: local.receipt,
      history,
      offline: args.offline,
    });
    verdict = attachIdentityVerdict(verdict, identity);
  }
  if (lineageText != null) {
    const lineage = await evaluateLineage({
      bundleText: lineageText,
      signedHeadText,
      receipt: local.receipt,
      history,
      offline: args.offline,
    });
    verdict = attachLineageVerdict(verdict, lineage);
    receiptFailed = outcome.verdict.exit_code === 1;
  }
  if (voucherText != null) {
    const voucher = await runVoucherEvidence({ json: false, offline: args.offline, voucherText, silent: true });
    if (acceptanceText == null) {
      if (args.json) {
        const combined = voucher.exit_code === 1 || verdict.exit_code === 1
          ? 1
          : voucher.exit_code === 2 || verdict.exit_code === 2
            ? 2
            : 0;
        console.log(JSON.stringify({ ...verdict, exit_code: combined, voucher_evidence: voucher.report }, null, 2));
        return combined;
      }
      printLocked(verdict, false, local.receipt ?? outcome.receipt, receiptFailed);
      printVoucherReport(voucher.report);
      return voucher.exit_code === 1 || verdict.exit_code === 1
        ? 1
        : voucher.exit_code === 2 || verdict.exit_code === 2
          ? 2
          : 0;
    }
    verdict = { ...verdict, exit_code: worseExit(verdict.exit_code, voucher.exit_code) };
    if (!args.json) printVoucherReport(voucher.report);
    else verdict = { ...verdict, voucher_evidence: voucher.report } as VerifyVerdict;
  }
  if (acceptanceText != null) {
    const carried = carriedReceiptRef(local.receipt ?? outcome.receipt);
    const acceptance = await runAcceptanceRows({
      json: false,
      offline: args.offline,
      acceptanceText,
      issuerHistoryBytes,
      history,
      receiptRef: carried.ok ? carried.receipt_ref : null,
      receiptRequired: true,
      receiptMissing: !carried.ok,
      silent: true,
    });
    const combined = worseExit(verdict.exit_code, acceptance.exit_code);
    const result = combined === 1 ? 'invalid' : combined === 2 ? 'could_not_check' : verdict.result;
    if (args.json) {
      console.log(JSON.stringify({
        ...verdict,
        exit_code: combined,
        result,
        reason: acceptance.exit_code !== 0 && acceptance.exit_code === combined
          ? acceptance.report.reason
          : (verdict as { reason?: string | null }).reason ?? null,
        acceptance: acceptance.report,
      }, null, 2));
      return combined;
    }
    printLocked({
      ...verdict,
      exit_code: combined,
      result,
    }, false, local.receipt ?? outcome.receipt, receiptFailed);
    printAcceptanceReport(acceptance.report);
    return combined;
  }
  if (mppCheck) return printWithMpp(verdict, args.json, local.receipt ?? outcome.receipt, await runMppEvidence(mppCheck));
  if (packetText != null || packetReadError) {
    return printWithPacket(
      verdict,
      args.json,
      local.receipt ?? outcome.receipt,
      packetReadError
        ? packetReadFailure(packetReadError)
        : await runAcceptancePacket({
          json: false,
          offline: args.offline,
          packetText: packetText as string,
          issuerHistoryBytes,
          receiptJws: carriedReceiptJws(local.receipt ?? outcome.receipt),
          silent: true,
        }),
    );
  }
  return printLocked(verdict, args.json, local.receipt ?? outcome.receipt, receiptFailed);
}

async function runMppEvidence(input: { text: string; offline: boolean; rpcUrl: string | null }): Promise<MppEvidenceReport> {
  const parsed = parseMppEvidenceText(input.text);
  if (!parsed.ok) return mppHoldReport(parsed);
  return evaluateMppEvidence({
    document: parsed.document,
    offline: input.offline,
    rpcUrl: input.rpcUrl ?? undefined,
  });
}

function printedPacketField(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return sanitizePacketText(value);
}

function printPacketReport(report: AcceptanceEvidencePacketReport): void {
  const headline = report.exit_code === 0 ? 'VERIFIED' : report.exit_code === 1 ? 'INVALID' : 'COULD_NOT_CHECK';
  console.log(`Acceptance packet: ${headline}`);
  if (report.derived_state) console.log(`derived_state: ${printedPacketField(report.derived_state)}`);
  if (report.derived_label) console.log(printedPacketField(report.derived_label));
  console.log(`release_hint: ${printedPacketField(report.release_hint)}`);
  console.log(`trigger: ${printedPacketField(report.trigger.kind)}`);
  if (report.clock) console.log(`clock: ${printedPacketField(report.clock.source)}`);
  if (report.label) console.log(printedPacketField(report.label));
  if (report.reason) console.log(printedPacketField(report.reason));
}

function packetReadFailure(error: { reason: string; message: string }): { exit_code: 1; report: AcceptanceEvidencePacketReport } {
  return {
    exit_code: 1,
    report: {
      result: 'invalid',
      exit_code: 1,
      reason: error.reason === 'unreadable' ? 'packet_unreadable' : error.reason,
      label: null,
      schema: null,
      receipt_ref: null,
      derived_state: null,
      derived_label: null,
      release_hint: 'none',
      trigger: { kind: 'none', row_digest: null, block_number: null, block_hash: null },
      clock: null,
      terms_digest: null,
      row_count: 0,
      resolutions: [],
      acceptance_bytes_sha256: null,
      packet_digest: null,
      issuer_attests: null,
      rows_report: null,
    },
  };
}

async function runAcceptancePacket(input: {
  json: boolean;
  offline: boolean;
  packetText: string;
  issuerHistoryBytes: string | null;
  history?: IssuerHistoryDocument | null;
  receiptJws?: string | null;
  silent?: boolean;
}): Promise<{ exit_code: 0 | 1 | 2; report: AcceptanceEvidencePacketReport }> {
  const parsed = parseAcceptanceEvidencePacketText(input.packetText);
  const bundled = loadBundledIssuerHistory().document;
  let history: IssuerHistoryDocument | null = input.history ?? bundled;
  if (!input.history && input.issuerHistoryBytes) {
    const preparedHistory = prepareExternalText(input.issuerHistoryBytes);
    let accepted: IssuerHistoryDocument | null = null;
    if (!preparedHistory.utf8Replaced && !preparedHistory.scan.duplicate && !preparedHistory.scan.loneSurrogate && !preparedHistory.scan.unscannable) {
      try {
        const doc = JSON.parse(preparedHistory.text) as IssuerHistoryDocument;
        const signed = verifyIssuerHistoryDocument(doc);
        if (signed.valid && historyPrefixExtends(bundled, doc)) accepted = doc;
      } catch {
        accepted = null;
      }
    }
    if (!accepted) {
      const report: AcceptanceEvidencePacketReport = {
        result: 'invalid',
        exit_code: 1,
        reason: 'issuer_history_invalid',
        label: null,
        schema: null,
        receipt_ref: null,
        derived_state: null,
        derived_label: null,
        release_hint: 'none',
        trigger: { kind: 'none', row_digest: null, block_number: null, block_hash: null },
        clock: null,
        terms_digest: null,
        row_count: 0,
        resolutions: [],
        acceptance_bytes_sha256: null,
        packet_digest: null,
        issuer_attests: null,
        rows_report: null,
      };
      if (!input.silent) {
        if (input.json) {
          console.log(JSON.stringify({
            exit_code: 1,
            result: 'invalid',
            reason: report.reason,
            acceptance_packet: report,
          }, null, 2));
        } else {
          printPacketReport(report);
        }
      }
      return { exit_code: 1, report };
    }
    history = accepted;
  }
  const report = parsed.ok
    ? await evaluateAcceptanceEvidencePacket({
      document: parsed.document,
      history,
      offline: input.offline,
      receipt_jws: input.receiptJws ?? null,
    })
    : {
      result: 'invalid' as const,
      exit_code: 1 as const,
      reason: parsed.reason,
      label: null,
      schema: null,
      receipt_ref: null,
      derived_state: null,
      derived_label: null,
      release_hint: 'none' as const,
      trigger: { kind: 'none' as const, row_digest: null, block_number: null, block_hash: null },
      clock: null,
      terms_digest: null,
      row_count: 0,
      resolutions: [],
      acceptance_bytes_sha256: null,
      packet_digest: null,
      issuer_attests: null,
      rows_report: null,
    };
  if (!input.silent) {
    if (input.json) {
      console.log(JSON.stringify({
        exit_code: report.exit_code,
        result: report.result,
        reason: report.reason,
        label: report.label ?? (report.exit_code === 0 && input.offline ? PACKET_OFFLINE_LABEL : report.label),
        acceptance_packet: report,
      }, null, 2));
    } else {
      printPacketReport(report);
    }
  }
  return { exit_code: report.exit_code, report };
}

/** Receipt verdict and exit code stay unchanged. The packet is reported beside it. */
function printWithPacket(
  verdict: VerifyVerdict,
  json: boolean,
  receipt: unknown,
  packet: { exit_code: 0 | 1 | 2; report: AcceptanceEvidencePacketReport },
): number {
  if (json) {
    console.log(JSON.stringify({ ...verdict, acceptance_packet: packet.report }, null, 2));
    return verdict.exit_code;
  }
  printLocked(verdict, false, receipt);
  printPacketReport(packet.report);
  console.log('The acceptance packet is separate from the receipt. The receipt verdict is unchanged.');
  return verdict.exit_code;
}

function carriedReceiptJws(receipt: unknown): string | null {
  if (!receipt || typeof receipt !== 'object') return null;
  const jws = (receipt as { issuer_signature?: { jws?: unknown } }).issuer_signature?.jws;
  if (typeof jws === 'string' && jws.length > 0) return jws;
  const publicJws = (receipt as { public_attestation?: { jws?: unknown } }).public_attestation?.jws;
  return typeof publicJws === 'string' && publicJws.length > 0 ? publicJws : null;
}

/** The receipt verdict, unchanged, then the evidence. The two are not bound to each other. */
function printWithMpp(verdict: VerifyVerdict, json: boolean, receipt: unknown, report: MppEvidenceReport): number {
  const combined = worseExit(verdict.exit_code, report.exit_code);
  if (json) {
    console.log(JSON.stringify({ ...verdict, exit_code: combined, mpp_evidence: report }, null, 2));
    return combined;
  }
  printLocked(verdict, false, receipt);
  for (const line of mppEvidenceLines(report)) console.log(line);
  console.log('The MPP evidence is separate from the receipt. The receipt does not vouch for it.');
  return combined;
}

/** Local sidecar digest input. Symlinks, directories, and oversized files are refused. */
const SIDECAR_DIGEST_FILE_MAX = 8 * 1024 * 1024;

function sidecarDigestFileError(err: unknown, fallback: string): string {
  const message = err instanceof Error ? err.message : '';
  if (message === 'sidecar digest input must be a regular file' || message === 'sidecar digest input is too large') {
    return message;
  }
  return fallback;
}

function readSidecarDigestFile(file: string): Buffer {
  const stat = lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('sidecar digest input must be a regular file');
  }
  if (stat.size > SIDECAR_DIGEST_FILE_MAX) {
    throw new Error('sidecar digest input is too large');
  }
  const bytes = readFileSync(file);
  // A stable file is refused by the size above. A length that changed while
  // the file was read is not the file that was measured.
  if (bytes.length !== stat.size) {
    throw new Error('sidecar digest input must be a regular file');
  }
  return bytes;
}

function readCapped(path: string, max: number, kind: 'identity' | 'lineage' | 'signed-head' | 'voucher' | 'acceptance' | 'packet' | 'mpp' = 'identity'): { ok: true; text: string } | { ok: false; reason: string; message: string } {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const label = kind === 'identity' ? 'identity file' : kind === 'lineage' ? 'lineage file' : kind === 'voucher' ? 'voucher evidence file' : kind === 'acceptance' ? 'acceptance rows file' : kind === 'packet' ? 'acceptance packet file' : kind === 'mpp' ? 'MPP evidence file' : 'signed head file';
    return { ok: false, reason: 'unreadable', message: `Error reading ${label}: ${message}` };
  }
  if (bytes.length > max) {
    const reason = kind === 'identity' ? 'identity_input_limit_exceeded' : kind === 'voucher' ? 'voucher_input_limit_exceeded' : kind === 'acceptance' ? 'acceptance_input_limit_exceeded' : kind === 'packet' ? 'packet_input_limit_exceeded' : kind === 'mpp' ? 'mpp_input_limit_exceeded' : 'lineage_input_limit_exceeded';
    const message = kind === 'signed-head' ? 'The signed head file is too large.' : kind === 'lineage' ? 'The lineage input is too large.' : kind === 'voucher' ? 'The voucher evidence file is too large.' : kind === 'acceptance' ? 'The acceptance rows file is too large.' : kind === 'packet' ? 'The acceptance packet file is too large.' : kind === 'mpp' ? 'The MPP evidence file is too large.' : 'The identity input is too large.';
    return { ok: false, reason, message };
  }
  if (utf8WasReplaced(bytes)) {
    const reason = kind === 'signed-head' ? 'signature_invalid' : kind === 'lineage' ? 'invalid_lineage_bundle_schema' : kind === 'voucher' ? 'voucher_unreadable' : kind === 'acceptance' ? 'acceptance_unreadable' : kind === 'packet' ? 'packet_unreadable' : kind === 'mpp' ? 'mpp_unreadable' : 'invalid_row_schema';
    const message = kind === 'signed-head' ? 'The signed head file is invalid.' : kind === 'lineage' ? 'The lineage file is invalid.' : kind === 'voucher' ? 'The voucher evidence file is invalid.' : kind === 'acceptance' ? 'The acceptance rows file is invalid.' : kind === 'packet' ? 'The acceptance packet file is invalid.' : kind === 'mpp' ? 'The MPP evidence file is invalid.' : 'The identity file is invalid.';
    return { ok: false, reason, message };
  }
  return { ok: true, text: prepareExternalText(bytes).text };
}

function worseExit(a: 0 | 1 | 2, b: 0 | 1 | 2): 0 | 1 | 2 {
  if (a === 1 || b === 1) return 1;
  if (a === 2 || b === 2) return 2;
  return 0;
}

function printAcceptanceReport(report: BuyerAcceptanceReport): void {
  const headline = report.exit_code === 0 ? 'VERIFIED' : report.exit_code === 1 ? 'INVALID' : 'COULD_NOT_CHECK';
  console.log(headline);
  if (report.label) console.log(report.label);
  if (report.reason) console.log(report.reason);
}

async function runAcceptanceRows(input: {
  json: boolean;
  offline: boolean;
  acceptanceText: string;
  issuerHistoryBytes: string | null;
  history?: IssuerHistoryDocument | null;
  receiptRef?: string | null;
  receiptRequired?: boolean;
  receiptMissing?: boolean;
  silent?: boolean;
}): Promise<{ exit_code: 0 | 1 | 2; report: BuyerAcceptanceReport }> {
  const parsed = parseBuyerAcceptanceText(input.acceptanceText);
  const rowCount = parsed.ok ? acceptanceRowCount(parsed.document) : 0;
  if (input.receiptRequired && input.receiptMissing && rowCount > 0) {
    const report: BuyerAcceptanceReport = {
      result: 'invalid',
      exit_code: 1,
      reason: 'receipt_jws_required',
      label: null,
      row_count: rowCount,
      evaluations: [],
      remaining_owed: null,
      remaining_owed_mismatch: false,
      verified_reversal_sum: null,
    };
    if (!input.silent) {
      if (input.json) {
        console.log(JSON.stringify({
          exit_code: 1,
          result: 'invalid',
          reason: report.reason,
          label: null,
          acceptance: report,
        }, null, 2));
      } else {
        printAcceptanceReport(report);
      }
    }
    return { exit_code: 1, report };
  }
  const bundled = loadBundledIssuerHistory().document;
  let history: IssuerHistoryDocument | null = input.history ?? bundled;
  if (!input.history && input.issuerHistoryBytes) {
    const preparedHistory = prepareExternalText(input.issuerHistoryBytes);
    let accepted: IssuerHistoryDocument | null = null;
    if (!preparedHistory.utf8Replaced && !preparedHistory.scan.duplicate && !preparedHistory.scan.loneSurrogate && !preparedHistory.scan.unscannable) {
      try {
        const doc = JSON.parse(preparedHistory.text) as IssuerHistoryDocument;
        const signed = verifyIssuerHistoryDocument(doc);
        if (signed.valid && historyPrefixExtends(bundled, doc)) accepted = doc;
      } catch {
        accepted = null;
      }
    }
    if (!accepted) {
      const report: BuyerAcceptanceReport = {
        result: 'invalid',
        exit_code: 1,
        reason: 'issuer_history_invalid',
        label: null,
        row_count: 0,
        evaluations: [],
        remaining_owed: null,
        remaining_owed_mismatch: false,
        verified_reversal_sum: null,
      };
      if (!input.silent) {
        if (input.json) {
          console.log(JSON.stringify({
            exit_code: 1,
            result: 'invalid',
            reason: report.reason,
            label: null,
            acceptance: report,
          }, null, 2));
        } else {
          printAcceptanceReport(report);
        }
      }
      return { exit_code: 1, report };
    }
    history = accepted;
  }
  const report = parsed.ok
    ? await evaluateBuyerAcceptance({
      document: parsed.document,
      history,
      offline: input.offline,
      receipt_ref: input.receiptRef ?? null,
    })
    : {
      result: 'invalid' as const,
      exit_code: 1 as const,
      reason: parsed.reason,
      label: null,
      row_count: 0,
      evaluations: [],
      remaining_owed: null,
      remaining_owed_mismatch: false,
      verified_reversal_sum: null,
    };
  if (!input.silent) {
    if (input.json) {
      console.log(JSON.stringify({
        exit_code: report.exit_code,
        result: report.result,
        reason: report.reason,
        label: report.label ?? (report.exit_code === 0 && input.offline ? ACCEPTANCE_OFFLINE_LABEL : report.label),
        acceptance: report,
      }, null, 2));
    } else {
      printAcceptanceReport(report);
    }
  }
  return { exit_code: report.exit_code, report };
}

function printVoucherReport(report: Awaited<ReturnType<typeof evaluateVoucherEvidence>>): void {
  const headline = report.exit_code === 0 ? 'VERIFIED' : report.exit_code === 1 ? 'INVALID' : 'COULD_NOT_CHECK';
  console.log(headline);
  if (report.label) console.log(report.label);
  if (report.voucher_pending_total != null) console.log(`voucher_pending_total: ${report.voucher_pending_total}`);
  if (report.reason) console.log(report.reason);
}

async function runVoucherEvidence(input: {
  json: boolean;
  offline: boolean;
  voucherText: string;
  silent?: boolean;
}): Promise<{ exit_code: 0 | 1 | 2; report: Awaited<ReturnType<typeof evaluateVoucherEvidence>> }> {
  const parsed = parseVoucherEvidenceText(input.voucherText);
  const report = parsed.ok
    ? await evaluateVoucherEvidence({ document: parsed.document, offline: input.offline })
    : {
      result: 'invalid' as const,
      exit_code: 1 as const,
      reason: parsed.reason,
      label: null,
      voucher_pending_total: null,
      channels: [],
    };
  if (!input.silent) {
    if (input.json) {
      console.log(JSON.stringify({
        exit_code: report.exit_code,
        result: report.result,
        reason: report.reason,
        label: report.label ?? (report.exit_code === 0 && input.offline ? VOUCHER_OFFLINE_LABEL : report.label),
        voucher_pending_total: report.voucher_pending_total,
        voucher_evidence: report,
      }, null, 2));
    } else {
      printVoucherReport(report);
    }
  }
  return { exit_code: report.exit_code, report };
}

async function runStandaloneLineage(input: {
  json: boolean;
  offline: boolean;
  lineageText: string;
  signedHeadText: string | null;
  issuerHistoryBytes: string | null;
  rowsText: string | null;
  policyText: string | null;
  voucher?: Awaited<ReturnType<typeof evaluateVoucherEvidence>> | null;
  silent?: boolean;
}): Promise<{
  exit_code: 0 | 1 | 2;
  reason: string | null;
  lineage: Awaited<ReturnType<typeof evaluateLineage>> | null;
}> {
  const bundled = loadBundledIssuerHistory().document;
  let suppliedHistory: IssuerHistoryDocument | null = null;
  if (input.issuerHistoryBytes) {
    const preparedHistory = prepareExternalText(input.issuerHistoryBytes);
    if (preparedHistory.utf8Replaced || preparedHistory.scan.duplicate || preparedHistory.scan.loneSurrogate || preparedHistory.scan.unscannable) {
      return { exit_code: lockedError(input.json, 1, 'The issuer-history document is invalid.', 'issuer_history_invalid') as 1, reason: 'issuer_history_invalid', lineage: null };
    }
    let parsed: IssuerHistoryDocument;
    try {
      parsed = JSON.parse(preparedHistory.text) as IssuerHistoryDocument;
    } catch {
      return { exit_code: lockedError(input.json, 1, 'The issuer-history document is invalid.', 'issuer_history_invalid') as 1, reason: 'issuer_history_invalid', lineage: null };
    }
    const signed = verifyIssuerHistoryDocument(parsed);
    if (!signed.valid || !historyPrefixExtends(bundled, parsed)) {
      return { exit_code: lockedError(input.json, 1, 'The issuer-history document is invalid.', 'issuer_history_invalid') as 1, reason: 'issuer_history_invalid', lineage: null };
    }
    suppliedHistory = parsed;
  }
  const history = identityTrustHistory(bundled, suppliedHistory);
  const lineage = await evaluateLineage({
    bundleText: input.lineageText,
    signedHeadText: input.signedHeadText,
    history,
    offline: input.offline,
  });
  const identity = input.rowsText != null || input.policyText != null
    ? evaluateIdentity({
      rowsText: input.rowsText,
      policyText: input.policyText,
      receipt: null,
      history,
      offline: input.offline,
    })
    : null;
  const lineageExit = lineage.result === 'invalid' ? 1 : lineage.result === 'incomplete' ? 2 : 0;
  const identityExit = identity ? identity.exit_code : 0;
  const voucherExit = input.voucher?.exit_code ?? 0;
  const exit_code = lineageExit === 1 || identityExit === 1 || voucherExit === 1
    ? 1
    : lineageExit === 2 || identityExit === 2 || voucherExit === 2
      ? 2
      : 0;
  const reason = identityExit === 1 && lineageExit !== 1
    ? identity?.reason ?? lineage.reason
    : exit_code === 2 && lineageExit === 0
      ? identity?.reason ?? lineage.reason
      : lineage.reason;
  const outcome = { exit_code: exit_code as 0 | 1 | 2, reason: reason ?? null, lineage };
  if (input.silent) return outcome;
  if (input.json) {
    console.log(JSON.stringify({
      exit_code,
      result: exit_code === 0 ? 'verified' : exit_code === 1 ? 'invalid' : 'could_not_check',
      reason,
      lineage,
      ...(identity ? { identity } : {}),
      ...(input.voucher ? {
        label: input.voucher.label,
        voucher_pending_total: input.voucher.voucher_pending_total,
        voucher_evidence: input.voucher,
      } : {}),
    }, null, 2));
    return outcome;
  }
  const headline = exit_code === 0 ? 'VERIFIED' : exit_code === 1 ? 'INVALID' : 'COULD_NOT_CHECK';
  console.log(headline);
  if (identity) {
    if (identity.mode === 'informational') {
      if (identity.result === 'invalid') {
        console.log(`Identity rows: INVALID (${identity.reason})`);
      } else if (identity.result === 'not_checked' && identity.receipt_join === 'unavailable') {
        console.log('Identity rows: not checked (no receipt to join)');
      } else {
        console.log('Identity rows: informational only (signatures and bindings checked; no policy applied)');
      }
    }
    if (identity.not_checked_rows > 0) {
      console.log(`Identity rows not checked: ${identity.not_checked_rows} (unknown schema)`);
    }
    if (identity.policy_signed === false) {
      console.log('policy: unsigned (caller-supplied, not principal-pinned)');
    }
    console.log(`Identity assurance: ${identity.assurance}`);
    if (identity.result === 'invalid') console.log(`Identity row: INVALID (${identity.reason})`);
    else if (identity.mode === 'enforced') {
      console.log(`Identity: ${identity.result}${identity.reason ? ` (${identity.reason})` : ''}`);
    }
  }
  console.log(`Lineage: ${lineage.result}${lineage.reason ? ` (${lineage.reason})` : ''}`);
  console.log(`completeness: ${lineage.completeness}`);
  if (lineage.bound_later_edge_count !== 0) {
    console.log('Some lineage edges were bound after settlement.');
  }
  if (input.voucher) printVoucherReport(input.voucher);
  return outcome;
}

async function finishLineageAcceptance(input: {
  json: boolean;
  offline: boolean;
  acceptanceText: string;
  issuerHistoryBytes: string | null;
  priorExit: number;
  priorReason: string | null;
  lineage?: Awaited<ReturnType<typeof evaluateLineage>> | null;
  voucher?: Awaited<ReturnType<typeof evaluateVoucherEvidence>> | null;
}): Promise<number> {
  const acceptance = await runAcceptanceRows({
    json: false,
    offline: input.offline,
    acceptanceText: input.acceptanceText,
    issuerHistoryBytes: input.issuerHistoryBytes,
    silent: true,
  });
  const priorExit: 0 | 1 | 2 = input.priorExit === 1 || input.priorExit === 2 ? input.priorExit : 0;
  const combined = worseExit(priorExit, acceptance.exit_code);
  const reason = acceptance.exit_code === combined && acceptance.exit_code !== 0
    ? acceptance.report.reason
    : priorExit === combined && priorExit !== 0
      ? input.priorReason
      : null;
  if (input.json) {
    console.log(JSON.stringify({
      exit_code: combined,
      result: combined === 0 ? 'verified' : combined === 1 ? 'invalid' : 'could_not_check',
      reason,
      ...(input.lineage ? { lineage: input.lineage } : {}),
      ...(input.voucher ? { voucher_evidence: input.voucher } : {}),
      acceptance: acceptance.report,
    }, null, 2));
    return combined;
  }
  const headline = combined === 0 ? 'VERIFIED' : combined === 1 ? 'INVALID' : 'COULD_NOT_CHECK';
  console.log(headline);
  if (reason) console.log(reason);
  if (input.lineage) console.log(`Lineage: ${input.lineage.result}${input.lineage.reason ? ` (${input.lineage.reason})` : ''}`);
  if (input.voucher) printVoucherReport(input.voucher);
  console.log(`Acceptance: ${acceptance.report.exit_code === 0 ? 'VERIFIED' : acceptance.report.exit_code === 1 ? 'INVALID' : 'COULD_NOT_CHECK'}`);
  if (acceptance.report.reason) console.log(acceptance.report.reason);
  return combined;
}

function acceptanceRowCount(document: unknown): number {
  if (Array.isArray(document)) return document.length;
  if (!document || typeof document !== 'object') return 0;
  const body = document as { rows?: unknown; acceptance_rows?: unknown };
  if (Array.isArray(body.rows)) return body.rows.length;
  if (Array.isArray(body.acceptance_rows)) return body.acceptance_rows.length;
  return 0;
}

function carriedReceiptRef(receipt: unknown): { ok: true; receipt_ref: string } | { ok: false } {
  if (!receipt || typeof receipt !== 'object') return { ok: false };
  const jws = (receipt as { issuer_signature?: { jws?: unknown } }).issuer_signature?.jws;
  const receiptRef = receiptRefFromJws(jws);
  return receiptRef ? { ok: true, receipt_ref: receiptRef } : { ok: false };
}

function localReceipt(positional: string): { receiptArg: string; receipt: unknown | null; bundleRows: string | null } {
  positional = trimReceiptTarget(positional);
  const kind = classifyReceiptInput(positional);
  let text: string | null = null;
  if (kind === 'json') text = positional;
  else if (kind === 'stdin') {
    try {
      text = readCliStdin().toString('utf8');
    } catch {
      return { receiptArg: positional, receipt: null, bundleRows: null };
    }
  } else if (kind === 'other') {
    try {
      text = readFileSync(positional, 'utf8');
    } catch {
      return { receiptArg: positional, receipt: null, bundleRows: null };
    }
  } else {
    return { receiptArg: positional, receipt: null, bundleRows: null };
  }
  const prepared = prepareExternalText(text);
  if (prepared.utf8Replaced || prepared.scan.duplicate || prepared.scan.loneSurrogate || prepared.scan.unscannable) {
    return { receiptArg: positional, receipt: null, bundleRows: null };
  }
  try {
    const parsed = JSON.parse(prepared.text) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && (parsed as { schema?: unknown }).schema === 'x402.identity_bundle.v1'
      && (parsed as { receipt?: unknown }).receipt
      && typeof (parsed as { receipt?: unknown }).receipt === 'object') {
      const body = parsed as { receipt: unknown; rows?: unknown };
      return {
        receiptArg: JSON.stringify(body.receipt),
        receipt: body.receipt,
        bundleRows: Array.isArray(body.rows) ? JSON.stringify(body.rows) : null,
      };
    }
    return { receiptArg: positional, receipt: parsed, bundleRows: null };
  } catch {
    return { receiptArg: positional, receipt: null, bundleRows: null };
  }
}

function isDirectRun(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return realpathSync(__filename) === realpathSync(arg);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  runCli()
    .then((code) => finish(code))
    .catch((err) => {
      console.error('Unexpected error:', err);
      return finish(1);
    });
}
