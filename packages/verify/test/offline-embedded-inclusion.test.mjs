/**
 * --offline verifies a saved public receipt's embedded inclusion proof
 * against its embedded signed head. No socket. A bad proof or signed head
 * is exit 1. A missing proof or signed head stays exit 2.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './tmp-dirs.mjs';

await import('./dist-built.mjs');

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const harness = fileURLToPath(new URL('./offline-net-harness.mjs', import.meta.url));
const { PINNED_BASE_ANCHOR_WALLET } = await import('../dist/anchor-trust.js');
const { jwkThumbprint } = await import('../dist/jws.js');
const { jcsCanonicalize } = await import('../dist/jcs.js');
const { issuerHistoryEntryHash } = await import('../dist/issuer-history.js');
const { humanVerdictLines } = await import('../dist/verdict.js');
const { verifyPublicShell } = await import('../dist/check-input.js');
const { withOffline } = await import('../dist/offline.js');

const TAG = 'chit402.public_receipt.v1';
const TYP = 'chit402-public-receipt+jwt';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const TASK = 'xfuel-0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const PAYEE = '0x23f713411c30BBd9A989c9cbC22EB0b55F7f7334';
const PAYER = '0x1111111111111111111111111111111111111111';
const PAY_TX = `0x${'cd'.repeat(32)}`;
const ANCHOR_TX = `0x${'ab'.repeat(32)}`;
const SAVED_ID = 'xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15';

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const sha = (buf) => createHash('sha256').update(buf).digest();
const leafOf = (body) => sha(Buffer.concat([Buffer.from([0]), Buffer.from(body)]));
const node = (l, r) => sha(Buffer.concat([Buffer.from([1]), l, r]));
const topic = (addr) => `0x${'0'.repeat(24)}${addr.slice(2).toLowerCase()}`;
const amountHex = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;

function issuerKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const j = publicKey.export({ format: 'jwk' });
  const kid = jwkThumbprint(j);
  return { privateKey, kid, publicJwk: { kty: 'EC', crv: 'P-256', x: j.x, y: j.y, kid, alg: 'ES256', use: 'sig' } };
}

function signRaw(key, header, payloadText) {
  const input = `${b64(header)}.${b64(payloadText)}`;
  const s = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${s.toString('base64url')}`;
}

function sealHead(head, key) {
  const claims = JSON.parse(JSON.stringify(head));
  const header = { alg: 'ES256', typ: 'chit402-tree-head+jwt', kid: key.kid };
  return signRaw(key, header, JSON.stringify(claims));
}

function historyDoc(key, { notAfter = null, notBefore = '2020-01-01T00:00:00.000Z' } = {}) {
  const body = {
    kid: key.kid, jwk: key.publicJwk, alg: 'ES256', not_before: notBefore, not_after: notAfter,
    status: 'active', revoked_at: null, reason: null, custody: 'test custody', prev_hash: null,
  };
  const entry = { ...body, entry_hash: issuerHistoryEntryHash(body) };
  const claims = {
    schema: 'chit402.issuer_history.v1', payload_version: 1, entry_count: 1,
    head_hash: entry.entry_hash, version: 1, seq: 1,
  };
  const header = { alg: 'ES256', typ: 'chit402-issuer-history+jwt', kid: key.kid };
  return {
    schema: 'chit402.issuer_history.v1', payload_version: 1, version: 1, seq: 1, entries: [entry], head_hash: entry.entry_hash,
    issuer_signature: {
      alg: 'ES256', typ: 'chit402-issuer-history+jwt', payload_version: 1,
      jws: signRaw(key, header, JSON.stringify(claims)), kid: key.kid, issuer_jwk: key.publicJwk,
    },
  };
}

function attest(key, claims) {
  const header = { alg: 'ES256', typ: TYP, kid: key.kid };
  return signRaw(key, header, `${TAG}\n${jcsCanonicalize(claims)}`);
}

const key = issuerKey();
const untrustedKey = issuerKey();
const leaf = leafOf(`${TASK}|row-offline-embedded`);
const sibling = leafOf('genesis');
const root = node(sibling, leaf).toString('hex');
const proof = [{ hash: sibling.toString('hex'), position: 'left' }];
const headClaims = {
  schema: 'chit402.tree_head.v1',
  payload_version: 1,
  root,
  tree_size: 2,
  epoch: 1,
  published_at: '2026-10-17T18:29:00.000Z',
};
const embeddedJws = sealHead(headClaims, key);
const headWithoutEpoch = (() => {
  const claims = { ...headClaims };
  delete claims.epoch;
  return sealHead(claims, key);
})();
const headEpochNine = sealHead({ ...headClaims, epoch: 9 }, key);
const OFFLINE_MESSAGE = 'The embedded inclusion proof verified offline. The on-chain transfer, the live log head, and the on-chain anchor were not checked.';
const ONLINE_MESSAGE = 'The public attestation verified: settled amount, payee, tx, and log position. The link from this id to the log leaf rests on the issuer signature. The payer and fulfillment are not claimed.';
const serverHead = JSON.parse(Buffer.from(sealHead({
  schema: 'chit402.tree_head.v1',
  payload_version: 1,
  root,
  tree_size: 2,
  anchors: {
    base: { status: 'anchored', tx: ANCHOR_TX, calldata: `0x${root}`, chain_id: 8453, from: PINNED_BASE_ANCHOR_WALLET },
    solana: { status: 'pending' },
  },
}, key).split('.')[1], 'base64url').toString('utf8'));
serverHead.issuer_signature = {
  alg: 'ES256', typ: 'chit402-tree-head+jwt',
  jws: sealHead({
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root,
    tree_size: 2,
    anchors: {
      base: { status: 'anchored', tx: ANCHOR_TX, calldata: `0x${root}`, chain_id: 8453, from: PINNED_BASE_ANCHOR_WALLET },
      solana: { status: 'pending' },
    },
  }, key),
  kid: key.kid,
  issuer_jwk: key.publicJwk,
};

function claims(over = {}) {
  return {
    attested_at: '2026-10-17T18:30:00.000Z',
    iss: 'chit402',
    issued_at: '2026-10-17T18:29:00.000Z',
    log: { epoch: 1, leaf_hash: leaf.toString('hex'), leaf_index: 1 },
    payment: {
      asset: USDC, gross_amount: '2000', payee: PAYEE, rail: 'usdc',
      ref: `base:${PAY_TX}`, settled_amount: '2000',
    },
    task_id: TASK,
    ...over,
  };
}

function shellFor(jws, inclusionOver = {}, claimOver = {}) {
  return {
    schema: 'chit402.receipt_shell.v1',
    unsigned: true,
    receipt_id: TASK,
    task_id: TASK,
    payload_version: 11,
    asset: USDC,
    chain: 'base',
    pay_to: PAYEE,
    amount_gross: '2000',
    amount_settled: '2000',
    payment_tx: PAY_TX,
    issued_at: '2026-10-17T18:29:00.000Z',
    inclusion: {
      leaf_hash: leaf.toString('hex'),
      proof,
      signed_head: { root, tree_size: 2, signature: embeddedJws },
      ...inclusionOver,
    },
    public_attestation: { jws },
    ...claimOver,
  };
}

const honestClaims = claims();
const honestJws = attest(key, honestClaims);
const honest = () => shellFor(honestJws);

let server;
let origin;
before(async () => {
  server = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        let result = null;
        const hash = msg.params?.[0];
        if (msg.method === 'eth_chainId') result = '0x2105';
        else if (msg.method === 'eth_blockNumber') result = '0x80';
        else if (msg.method === 'eth_getTransactionByHash' && hash === ANCHOR_TX) {
          result = { hash: ANCHOR_TX, input: `0x${root}`, from: PINNED_BASE_ANCHOR_WALLET.toLowerCase(), blockNumber: '0x64', chainId: '0x2105' };
        } else if (msg.method === 'eth_getTransactionReceipt' && hash === ANCHOR_TX) {
          result = { transactionHash: ANCHOR_TX, status: '0x1', blockNumber: '0x64', from: PINNED_BASE_ANCHOR_WALLET.toLowerCase() };
        } else if (msg.method === 'eth_getTransactionReceipt' && hash === PAY_TX) {
          result = {
            transactionHash: PAY_TX, status: '0x1', blockNumber: '0x64',
            logs: [{ address: USDC, topics: [TRANSFER, topic(PAYER), topic(PAYEE)], data: amountHex(2000) }],
          };
        }
        send(200, { jsonrpc: '2.0', id: msg.id, result });
      });
      return;
    }
    if (req.url.startsWith(`/v1/receipts/${TASK}/inclusion`)) {
      return send(200, {
        task_id: TASK, epoch: 1, leaf_index: 1, tree_size: 2, root,
        leaf: leaf.toString('hex'), proof,
      });
    }
    if (req.url.startsWith('/v1/receipts/tree/head')) return send(200, serverHead);
    return send(404, { error: 'not_found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

function shellOpts(over = {}) {
  return {
    history: historyDoc(key),
    historySource: 'file',
    requestedId: TASK,
    origin,
    publicInput: false,
    rpcUrl: `${origin}/rpc`,
    trustedKids: [key.kid],
    ...over,
  };
}

async function withFetchCount(run) {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push(String(input));
    return prev(input, init);
  };
  try {
    const value = await run();
    return { value, calls };
  } finally {
    globalThis.fetch = prev;
  }
}

function runOfflineCli(file) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-offline-emb-'));
  const trace = path.join(dir, 'trace.jsonl');
  writeFileSync(trace, '');
  const env = { ...process.env, CHIT402_NET_TRACE: trace };
  delete env.BASE_RPC_URL;
  delete env.SOLANA_RPC_URL;
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(harness).href, cli, '--offline', '--json', file], {
    encoding: 'utf8',
    env,
    timeout: 20000,
  });
  const calls = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, calls };
}

function writeShell(name, body) {
  const file = path.join(tempDir('chit-offline-emb-'), name);
  writeFileSync(file, JSON.stringify(body));
  return file;
}

function savedShell() {
  const tape = JSON.parse(readFileSync(new URL('./corpus/tapes/public.json', import.meta.url), 'utf8'));
  const entry = tape.entries[`GET https://api.chit402.com/receipt/${SAVED_ID}?format=json`];
  return JSON.parse(entry.body);
}

test('online public inclusion still fetches the log and confirms the anchor', async () => {
  const prevBase = process.env.BASE_RPC_URL;
  const prevSol = process.env.SOLANA_RPC_URL;
  process.env.BASE_RPC_URL = `${origin}/rpc`;
  process.env.SOLANA_RPC_URL = `${origin}/rpc`;
  process.env.CHIT402_RPC_BACKOFF_MS = '0';
  try {
    const { value, calls } = await withFetchCount(() => verifyPublicShell(honest(), shellOpts()));
    assert.equal(value.exit_code, 0, JSON.stringify(value));
    assert.equal(value.result, 'verified_public');
    assert.equal(value.checks.log_inclusion, 'pass');
    assert.equal(value.checks.anchor, 'pass');
    assert.equal(value.checks.payment_binding, 'pass');
    assert.equal(value.message, ONLINE_MESSAGE);
    assert.equal(value.offline, undefined);
    assert.ok(calls.length > 0, 'online still reads the log');
    assert.equal(calls.some((url) => url.includes('api.chit402.com')), false);
    assert.equal(value.log?.not_checked_offline, undefined);
  } finally {
    if (prevBase === undefined) delete process.env.BASE_RPC_URL;
    else process.env.BASE_RPC_URL = prevBase;
    if (prevSol === undefined) delete process.env.SOLANA_RPC_URL;
    else process.env.SOLANA_RPC_URL = prevSol;
    delete process.env.CHIT402_RPC_BACKOFF_MS;
  }
});

test('offline embedded inclusion verifies with no fetch and labels the anchor', async () => {
  const { value, calls } = await withFetchCount(() => withOffline(true, () => verifyPublicShell(honest(), shellOpts())));
  assert.equal(calls.length, 0, calls.join(' '));
  assert.equal(value.exit_code, 0, JSON.stringify(value));
  assert.equal(value.result, 'verified_public');
  assert.equal(value.reason, null);
  assert.equal(value.offline, true);
  assert.equal(value.message, OFFLINE_MESSAGE);
  assert.equal(value.log?.fixed_head, undefined);
  assert.equal(value.checks.signature, 'pass');
  assert.equal(value.checks.key_window, 'pass');
  assert.equal(value.checks.shape, 'pass');
  assert.equal(value.checks.log_inclusion, 'pass');
  assert.equal(value.checks.anchor, 'could_not_check');
  assert.equal(value.checks.payment_binding, 'could_not_check');
  assert.equal(value.log?.not_checked_offline?.anchor, 'not_checked');
  assert.equal(value.log?.not_checked_offline?.live_log_head, 'not_checked');
  assert.equal(value.log?.not_checked_offline?.transfer, 'not_checked');
  assert.equal(value.log?.root, root);
  assert.equal(value.log?.tree_size, 2);
  const lines = humanVerdictLines(value);
  assert.equal(lines[0], 'VERIFIED_PUBLIC');
  assert.equal(lines[1], OFFLINE_MESSAGE);
  assert.equal(lines.includes(ONLINE_MESSAGE), false);
  assert.ok(lines.includes('On-chain anchor: not checked offline.'));
  assert.ok(lines.includes('Live log head: not checked offline.'));
  assert.ok(lines.includes('On-chain transfer: not checked offline.'));
  assert.equal(/invalid/i.test(lines.join('\n')), false);
});

test('tampered embedded proof or signed head is exit 1 offline and does not fetch', async () => {
  const cases = [
    ['proof', () => {
      const shell = honest();
      shell.inclusion.proof = [{ hash: 'ab'.repeat(32), position: 'left' }];
      return shell;
    }, 'inclusion_failed', 'fail', 'could_not_check'],
    ['root', () => {
      const shell = honest();
      shell.inclusion.signed_head.root = 'ab'.repeat(32);
      return shell;
    }, 'root_mismatch', 'fail', 'could_not_check'],
    ['tree_size', () => {
      const shell = honest();
      shell.inclusion.signed_head.tree_size = 9;
      return shell;
    }, 'tree_size_mismatch', 'fail', 'could_not_check'],
    ['leaf', () => {
      const shell = honest();
      shell.inclusion.leaf = 'cd'.repeat(32);
      return shell;
    }, 'leaf_not_bound', 'fail', 'could_not_check'],
    ['signature', () => {
      const shell = honest();
      const payload = JSON.parse(Buffer.from(embeddedJws.split('.')[1], 'base64url').toString('utf8'));
      const header = { alg: 'ES256', typ: 'chit402-tree-head+jwt', kid: key.kid };
      shell.inclusion.signed_head.signature = signRaw(untrustedKey, header, JSON.stringify(payload));
      return shell;
    }, 'head_signature_invalid', 'could_not_check', 'fail'],
    ['unknown kid', () => {
      const shell = honest();
      const payload = JSON.parse(Buffer.from(embeddedJws.split('.')[1], 'base64url').toString('utf8'));
      shell.inclusion.signed_head.signature = sealHead(payload, untrustedKey);
      return shell;
    }, 'head_key_untrusted', 'could_not_check', 'fail'],
    ['fixed head', () => {
      const shell = honest();
      shell.inclusion.signed_head.fixed_head = { schema: 'not-a-fixed-head' };
      return shell;
    }, 'fixed_head_invalid', 'could_not_check', 'fail'],
  ];
  for (const [name, build, reason, logInclusion, anchor] of cases) {
    const { value, calls } = await withFetchCount(() => withOffline(true, () => verifyPublicShell(build(), shellOpts())));
    assert.equal(calls.length, 0, name);
    assert.equal(value.exit_code, 1, `${name} ${value.reason} ${JSON.stringify(value.checks)}`);
    assert.equal(value.result, 'invalid', name);
    assert.equal(value.reason, reason, name);
    assert.equal(value.checks.log_inclusion, logInclusion, name);
    assert.equal(value.checks.anchor, anchor, name);
    assert.notEqual(value.reason, 'log_unreachable', name);
  }
});

test('a signed head outside the key window is exit 1 offline', async () => {
  const narrow = historyDoc(key, { notAfter: '2026-06-01T00:00:00.000Z' });
  const early = claims({
    attested_at: '2026-05-17T18:30:00.000Z',
    issued_at: '2026-05-17T18:29:00.000Z',
  });
  const shell = shellFor(attest(key, early), {}, {
    issued_at: '2026-05-17T18:29:00.000Z',
  });
  const { value, calls } = await withFetchCount(() => withOffline(true, () => verifyPublicShell(shell, shellOpts({ history: narrow }))));
  assert.equal(calls.length, 0);
  assert.equal(value.exit_code, 1, JSON.stringify(value));
  assert.equal(value.reason, 'head_kid_window');
  assert.equal(value.checks.log_inclusion, 'could_not_check');
  assert.equal(value.checks.anchor, 'fail');
});

test('a saved receipt without an embedded proof or signed head stays exit 2 offline', async () => {
  const cases = [
    ['no proof', () => {
      const shell = honest();
      shell.inclusion.proof = null;
      return shell;
    }],
    ['no signed head', () => {
      const shell = honest();
      shell.inclusion.signed_head = null;
      return shell;
    }],
    ['null signature', () => {
      const shell = honest();
      shell.inclusion.signed_head = { root, tree_size: 2, signature: null };
      return shell;
    }],
    ['empty signature', () => {
      const shell = honest();
      shell.inclusion.signed_head = { root, tree_size: 2, signature: '' };
      return shell;
    }],
    ['stripped signature', () => {
      const shell = honest();
      delete shell.inclusion.signed_head.signature;
      return shell;
    }],
    ['signed head key absent', () => {
      const shell = honest();
      delete shell.inclusion.signed_head;
      return shell;
    }],
  ];
  for (const [name, build] of cases) {
    const { value, calls } = await withFetchCount(() => withOffline(true, () => verifyPublicShell(build(), shellOpts())));
    assert.equal(calls.length, 0, name);
    assert.equal(value.exit_code, 2, `${name} ${value.reason}`);
    assert.equal(value.result, 'could_not_check', name);
    assert.equal(value.reason, 'log_unreachable', name);
    assert.equal(value.checks.log_inclusion, 'could_not_check', name);
    assert.equal(value.checks.anchor, 'could_not_check', name);
  }
});

test('unsigned outer fields that disagree with the signed head are exit 1 offline', async () => {
  const cases = [
    ['inclusion.root', () => {
      const shell = honest();
      shell.inclusion.root = 'ab'.repeat(32);
      return shell;
    }, 'root_mismatch'],
    ['inclusion.tree_size', () => {
      const shell = honest();
      shell.inclusion.tree_size = 9;
      return shell;
    }, 'tree_size_mismatch'],
    ['inclusion.epoch', () => {
      const shell = honest();
      shell.inclusion.epoch = 4;
      return shell;
    }, 'log_epoch_mismatch'],
    ['inclusion.leaf_index', () => {
      const shell = honest();
      shell.inclusion.leaf_index = 0;
      return shell;
    }, 'leaf_index_mismatch'],
    ['signed_head.epoch', () => {
      const shell = honest();
      shell.inclusion.signed_head.epoch = 4;
      return shell;
    }, 'log_epoch_mismatch'],
    ['outer epoch with no signed epoch', () => {
      const shell = honest();
      shell.inclusion.signed_head.signature = headWithoutEpoch;
      shell.inclusion.epoch = 1;
      return shell;
    }, 'log_epoch_mismatch'],
    ['summary epoch with no signed epoch', () => {
      const shell = honest();
      shell.inclusion.signed_head.signature = headWithoutEpoch;
      shell.inclusion.signed_head.epoch = 1;
      return shell;
    }, 'log_epoch_mismatch'],
    ['leading zero tree_size', () => {
      const shell = honest();
      shell.inclusion.tree_size = '02';
      return shell;
    }, 'tree_size_mismatch'],
    ['leading zero 0148', () => {
      const shell = honest();
      shell.inclusion.tree_size = '0148';
      return shell;
    }, 'tree_size_mismatch'],
  ];
  for (const [name, build, reason] of cases) {
    const { value, calls } = await withFetchCount(() => withOffline(true, () => verifyPublicShell(build(), shellOpts())));
    assert.equal(calls.length, 0, name);
    assert.equal(value.exit_code, 1, `${name} ${value.reason}`);
    assert.equal(value.reason, reason, name);
    assert.equal(value.checks.log_inclusion, 'fail', name);
    assert.equal(value.checks.anchor, 'could_not_check', name);
  }
});

test('a string or array signed_head is exit 1 offline', async () => {
  for (const signedHead of ['head', []]) {
    const shell = honest();
    shell.inclusion.signed_head = signedHead;
    const { value, calls } = await withFetchCount(() => withOffline(true, () => verifyPublicShell(shell, shellOpts())));
    assert.equal(calls.length, 0);
    assert.equal(value.exit_code, 1, JSON.stringify(value));
    assert.equal(value.reason, 'head_signature_invalid');
    assert.equal(value.checks.log_inclusion, 'could_not_check');
    assert.equal(value.checks.anchor, 'fail');
  }
});

test('a signed head that omits the outer root still verifies offline', async () => {
  const shell = honest();
  delete shell.inclusion.signed_head.root;
  const { value, calls } = await withFetchCount(() => withOffline(true, () => verifyPublicShell(shell, shellOpts())));
  assert.equal(calls.length, 0);
  assert.equal(value.exit_code, 0, JSON.stringify(value));
  assert.equal(value.result, 'verified_public');
  assert.equal(value.log?.root, root);
  assert.equal(value.log?.fixed_head, undefined);
  assert.equal(value.offline, true);
});

test('a validly signed head with a missing or different epoch is exit 2 offline', async () => {
  const cases = [
    ['missing signed epoch', () => {
      const shell = honest();
      shell.inclusion.signed_head.signature = headWithoutEpoch;
      return shell;
    }],
    ['signed epoch differs from the receipt', () => {
      const shell = honest();
      shell.inclusion.signed_head.signature = headEpochNine;
      return shell;
    }],
    ['receipt epoch differs from the signed head', () => shellFor(attest(key, claims({
      log: { epoch: 9, leaf_hash: leaf.toString('hex'), leaf_index: 1 },
    })))],
  ];
  for (const [name, build] of cases) {
    const { value, calls } = await withFetchCount(() => withOffline(true, () => verifyPublicShell(build(), shellOpts())));
    assert.equal(calls.length, 0, name);
    assert.equal(value.exit_code, 2, `${name} ${value.reason} ${value.exit_code}`);
    assert.equal(value.result, 'could_not_check', name);
    assert.equal(value.reason, 'log_epoch_mismatch', name);
    assert.equal(value.checks.log_inclusion, 'could_not_check', name);
    assert.equal(value.checks.anchor, 'could_not_check', name);
    assert.equal(value.offline, undefined, name);
  }
});

test('CLI --offline verifies a saved public receipt from the corpus tape with no network call', () => {
  const file = writeShell('saved.json', savedShell());
  const run = runOfflineCli(file);
  assert.equal(run.calls.length, 0, JSON.stringify(run.calls));
  assert.equal(run.calls.some((call) => String(call.detail).includes('api.chit402.com')), false);
  const body = JSON.parse(run.stdout);
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
  assert.equal(body.exit_code, 0);
  assert.equal(body.result, 'verified_public');
  assert.equal(body.checks.log_inclusion, 'pass');
  assert.equal(body.checks.signature, 'pass');
  assert.equal(body.checks.key_window, 'pass');
  assert.equal(body.checks.payment_binding, 'could_not_check');
  assert.equal(body.offline, true);
  assert.equal(body.message, OFFLINE_MESSAGE);
  assert.equal(body.log.fixed_head, undefined);
  assert.equal(body.log.not_checked_offline.anchor, 'not_checked');
  assert.equal(body.log.not_checked_offline.live_log_head, 'not_checked');
  assert.ok(body.prints.includes('On-chain anchor: not checked offline.'));
  assert.ok(body.prints.includes('Live log head: not checked offline.'));
});

test('CLI --offline rejects a tampered saved proof or signed head and does not fetch', () => {
  const saved = savedShell();
  const prodKid = 'IvFpmC-vPhkY_v0vidsrWVT9uzlE5XWKZgAEOeJTq1Q';
  const payload = JSON.parse(Buffer.from(saved.inclusion.signed_head.signature.split('.')[1], 'base64url').toString('utf8'));
  const cases = [
    ['proof', () => {
      const copy = structuredClone(saved);
      copy.inclusion.proof[0].hash = 'ab'.repeat(32);
      return copy;
    }, 'inclusion_failed'],
    ['leaf', () => {
      const copy = structuredClone(saved);
      copy.inclusion.leaf_hash = 'cd'.repeat(32);
      return copy;
    }, 'leaf_not_bound'],
    ['root', () => {
      const copy = structuredClone(saved);
      copy.inclusion.signed_head.root = '11'.repeat(32);
      return copy;
    }, 'root_mismatch'],
    ['tree_size', () => {
      const copy = structuredClone(saved);
      copy.inclusion.signed_head.tree_size = 1;
      return copy;
    }, 'tree_size_mismatch'],
    ['signature', () => {
      const copy = structuredClone(saved);
      copy.inclusion.signed_head.signature = signRaw(untrustedKey, { alg: 'ES256', typ: 'chit402-tree-head+jwt', kid: prodKid }, JSON.stringify(payload));
      return copy;
    }, 'head_signature_invalid'],
    ['unknown kid', () => {
      const copy = structuredClone(saved);
      copy.inclusion.signed_head.signature = sealHead(payload, untrustedKey);
      return copy;
    }, 'head_key_untrusted'],
  ];
  for (const [name, build, reason] of cases) {
    const run = runOfflineCli(writeShell(`${name}.json`, build()));
    assert.equal(run.calls.length, 0, name);
    const body = JSON.parse(run.stdout);
    assert.equal(run.status, 1, `${name} ${run.stdout}`);
    assert.equal(body.exit_code, 1, name);
    assert.equal(body.reason, reason, name);
  }
});

test('CLI --offline stays exit 2 when the saved receipt has no embedded proof or signed head', () => {
  const saved = savedShell();
  const cases = [
    ['no proof', () => {
      const copy = structuredClone(saved);
      copy.inclusion.proof = null;
      return copy;
    }],
    ['no signed head', () => {
      const copy = structuredClone(saved);
      copy.inclusion.signed_head = null;
      return copy;
    }],
  ];
  for (const [name, build] of cases) {
    const run = runOfflineCli(writeShell(`${name}.json`, build()));
    assert.equal(run.calls.length, 0, name);
    const body = JSON.parse(run.stdout);
    assert.equal(run.status, 2, `${name} ${run.stdout}`);
    assert.equal(body.reason, 'log_unreachable', name);
    assert.equal(body.exit_code, 2, name);
  }
});
