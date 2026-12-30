import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../src/log.js';

test('redacts credential headers in any letter case and nested values', () => {
  const log = createLogger({
    stdout: { write() { return true; } },
    stderr: { write() { return true; } },
    secrets: [],
  });
  const samples = [
    ['Authorization: Bearer FAKE_AUTH_VALUE_111', 'FAKE_AUTH_VALUE_111'],
    ['API-KEY: FAKE_API_KEY_VALUE_222', 'FAKE_API_KEY_VALUE_222'],
    ['X-Api-Key: FAKE_X_API_KEY_VALUE_333', 'FAKE_X_API_KEY_VALUE_333'],
    ['X-Goog-Api-Key: FAKE_GOOG_KEY_VALUE_444', 'FAKE_GOOG_KEY_VALUE_444'],
    ['X-Chit-Sidecar-Key: FAKE_SIDECAR_VALUE_555', 'FAKE_SIDECAR_VALUE_555'],
  ];
  for (const [sample, secret] of samples) {
    const redacted = log.redactString(`upstream failed ${sample} boom`);
    assert.equal(redacted.includes(secret), false, sample);
    assert.match(redacted, /\[redacted\]/);
  }
  const nested = log.redact({
    Authorization: 'Bearer FAKE_AUTH_VALUE_111',
    'api-key': 'FAKE_API_KEY_VALUE_222',
    'x-api-key': 'FAKE_X_API_KEY_VALUE_333',
    'x-goog-api-key': 'FAKE_GOOG_KEY_VALUE_444',
    'x-chit-sidecar-key': 'FAKE_SIDECAR_VALUE_555',
  });
  const nestedText = JSON.stringify(nested);
  assert.equal(nestedText.includes('FAKE_AUTH_VALUE_111'), false);
  assert.equal(nestedText.includes('FAKE_API_KEY_VALUE_222'), false);
  assert.equal(nestedText.includes('FAKE_X_API_KEY_VALUE_333'), false);
  assert.equal(nestedText.includes('FAKE_GOOG_KEY_VALUE_444'), false);
  assert.equal(nestedText.includes('FAKE_SIDECAR_VALUE_555'), false);
});

test('secret tracking keeps pinned keys and at most 64 recent secrets', () => {
  const log = createLogger({
    stdout: { write() { return true; } },
    stderr: { write() { return true; } },
    secrets: ['chit_sc_DUMMY_SIDECAR_KEY_xyz'],
  });
  log.setProviderSecrets(['Bearer DUMMY_PROVIDER_KEY_abc', 'DUMMY_PROVIDER_KEY_abc']);
  for (let i = 0; i < 70; i += 1) log.addSecret(`DUMMY_RECENT_SECRET_${String(i).padStart(3, '0')}`);
  const kept = log.redactString('chit_sc_DUMMY_SIDECAR_KEY_xyz DUMMY_PROVIDER_KEY_abc DUMMY_RECENT_SECRET_069');
  assert.equal(kept.includes('chit_sc_DUMMY_SIDECAR_KEY_xyz'), false);
  assert.equal(kept.includes('DUMMY_PROVIDER_KEY_abc'), false);
  assert.equal(kept.includes('DUMMY_RECENT_SECRET_069'), false);
  const evicted = log.redactString('DUMMY_RECENT_SECRET_000');
  assert.equal(evicted.includes('DUMMY_RECENT_SECRET_000'), true);
});
