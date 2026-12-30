import test from 'node:test';
import assert from 'node:assert/strict';
import {
  requestDigest,
  responseDigest,
  newSalt,
  validateRow,
  buildUploadRow,
  emptyUsage,
} from '../src/observe.js';

test('pinned digest vectors', () => {
  const salt1 = Buffer.alloc(32, 0x01);
  const salt2 = Buffer.alloc(32, 0x02);
  const body = Buffer.from('{"model":"demo"}');
  assert.equal(requestDigest(salt1, body), '2651c8cec0232c2b73c9521bd9017528cb92daefee3edf0ad05caa68f2483d0a');
  assert.equal(responseDigest(salt2, Buffer.alloc(0)), 'ca7ddaf5650f6aaece8d49bf5f70f11f82690d5de4199f41bf3877460a6f97f4');
  assert.equal(responseDigest(salt1, body), 'f4c8bfb80c55a2db6d4e1a66d59e400f9419627db988566d441eaab27bd202d4');
});

test('domains and salts change the digest', () => {
  const salt = Buffer.alloc(32, 0x01);
  const body = Buffer.from('{"model":"demo"}');
  const req = requestDigest(salt, body);
  const res = responseDigest(salt, body);
  assert.notEqual(req, res);
  const changed = Buffer.from(body);
  changed[changed.length - 2] ^= 1;
  assert.notEqual(responseDigest(salt, body), responseDigest(salt, changed));
  const a = newSalt();
  const b = newSalt();
  assert.equal(a.length, 32);
  assert.equal(b.length, 32);
  assert.notEqual(a.toString('hex'), b.toString('hex'));
});

test('local validator boundary values', () => {
  const base = buildUploadRow({
    sidecar_id: 'sc_abc',
    call_id: 'call_abc',
    attempt_index: 1,
    upstream_origin: 'https://example.com',
    path: '/v1/chat/completions',
    request_digest: 'a'.repeat(64),
    requested_model: 'demo',
    response_model_reported: null,
    stream: false,
    terminal: 'done',
    http_status: 200,
    finish_reason: null,
    usage_reported: emptyUsage(),
    upstream_gen_id: null,
    started_at: '2026-01-01T00:00:00.000Z',
    finished_at: '2026-01-01T00:00:01.000Z',
    response_bytes_digest: 'b'.repeat(64),
    response_bytes_len: 0,
  });
  assert.equal(validateRow(base).ok, true);

  const badDigest = { ...base, request_digest: 'A'.repeat(64) };
  assert.equal(validateRow(badDigest).ok, false);

  const unavailable = buildUploadRow({
    ...base,
    terminal: 'metadata_unavailable',
  });
  assert.equal(Object.prototype.hasOwnProperty.call(unavailable, 'response_bytes_digest'), false);
  assert.equal(unavailable.response_digest_salted, false);
  assert.equal(validateRow(unavailable).ok, true);

  const withDigest = { ...unavailable, response_bytes_digest: 'c'.repeat(64) };
  assert.equal(validateRow(withDigest).ok, false);

  const attempt = { ...base, attempt_index: 10000 };
  assert.equal(validateRow(attempt).ok, true);
  assert.equal(validateRow({ ...base, attempt_index: 10001 }).ok, false);
  assert.equal(validateRow({ ...base, http_status: 0 }).ok, true);
  assert.equal(validateRow({ ...base, http_status: 99 }).ok, false);
  assert.equal(validateRow({ ...base, extra: 1 }).ok, false);
  assert.equal(validateRow({ ...base, messages: [] }).ok, false);
});
