import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  receiptUuidHex,
  shortReceiptHexPrefix,
  uniqueReceiptIdForPrefix,
} from '../src/receipt-short-id.js';
import {
  canonicalShortReceiptId,
  receiptShareCopyUrl,
} from '../src/receipt-copy.js';

const FULL = 'xfuel-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

test('full UUID ids are not short prefixes', () => {
  assert.equal(shortReceiptHexPrefix(FULL), null);
  assert.equal(shortReceiptHexPrefix('chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'), null);
  assert.equal(receiptUuidHex(FULL), 'aaaaaaaabbbb4ccc8dddeeeeeeeeeeee');
});

test('short ids expose the hex prefix', () => {
  assert.equal(shortReceiptHexPrefix('chit-aaaaaaaa'), 'aaaaaaaa');
  assert.equal(shortReceiptHexPrefix('xfuel-77976d36'), '77976d36');
  assert.equal(shortReceiptHexPrefix('chit-39af100b'), '39af100b');
  assert.equal(shortReceiptHexPrefix('openrouter-abcd'), null);
  assert.equal(shortReceiptHexPrefix('chit-aaa'), null);
});

test('a unique prefix resolves to one receipt and aliases count once', () => {
  const ids = [FULL, 'chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'xfuel-bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'];
  assert.deepEqual(uniqueReceiptIdForPrefix('aaaaaaaa', ids), { kind: 'one', id: FULL });
  assert.deepEqual(uniqueReceiptIdForPrefix('bbbbbbbb', ids), {
    kind: 'one',
    id: 'xfuel-bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
  });
  assert.deepEqual(uniqueReceiptIdForPrefix('cccccccc', ids), { kind: 'none' });
});

test('two receipts with the same prefix are ambiguous', () => {
  const ids = [
    'xfuel-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    'xfuel-aaaaaaaa-cccc-4ddd-8eee-ffffffffffff',
  ];
  assert.deepEqual(uniqueReceiptIdForPrefix('aaaaaaaa', ids), { kind: 'many' });
});

test('uppercase short ids and stored UUIDs still resolve', () => {
  assert.equal(shortReceiptHexPrefix('CHIT-AAAAAAAA'), 'aaaaaaaa');
  assert.equal(shortReceiptHexPrefix('XFUEL-77976D36'), '77976d36');
  assert.equal(receiptUuidHex('CHIT-AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'), 'aaaaaaaabbbb4ccc8dddeeeeeeeeeeee');
  assert.deepEqual(
    uniqueReceiptIdForPrefix('aaaaaaaa', ['CHIT-AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE']),
    { kind: 'one', id: 'CHIT-AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE' },
  );
});

test('non chit or xfuel prefixes and leading junk are not short ids', () => {
  assert.equal(shortReceiptHexPrefix('late-aaaaaaaa'), null);
  assert.equal(shortReceiptHexPrefix('zzchit-aaaaaaaa'), null);
  assert.equal(shortReceiptHexPrefix('chit-aaaaaaaa-extra'), null);
});

test('non-UUID chit and xfuel ids are ignored by the matcher', () => {
  assert.equal(receiptUuidHex('chit-not-a-uuid'), null);
  assert.equal(receiptUuidHex('xfuel-not-a-uuid'), null);
  assert.deepEqual(
    uniqueReceiptIdForPrefix('aaaaaaaa', ['chit-not-a-uuid', 'xfuel-not-a-uuid', FULL]),
    { kind: 'one', id: FULL },
  );
  assert.deepEqual(
    uniqueReceiptIdForPrefix('aaaaaaaa', ['chit-not-a-uuid']),
    { kind: 'none' },
  );
});

test('a prefix inside the UUID does not match unless it starts the hex', () => {
  assert.equal(receiptUuidHex(FULL), 'aaaaaaaabbbb4ccc8dddeeeeeeeeeeee');
  assert.deepEqual(uniqueReceiptIdForPrefix('bbbb4ccc', [FULL]), { kind: 'none' });
  assert.deepEqual(uniqueReceiptIdForPrefix('aaaaaaaa', [FULL]), { kind: 'one', id: FULL });
});

test('share URLs shorten UUID receipts and fall back for every other id', () => {
  assert.equal(canonicalShortReceiptId(FULL), 'chit-aaaaaaaa');
  assert.equal(
    receiptShareCopyUrl('chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'https://api.chit402.com/receipt/full'),
    'https://www.chit402.com/r/chit-aaaaaaaa',
  );
  assert.equal(
    receiptShareCopyUrl('CHIT-AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE', 'https://api.chit402.com/receipt/full'),
    'https://www.chit402.com/r/chit-aaaaaaaa',
  );
  assert.equal(canonicalShortReceiptId('chit-not-a-uuid'), null);
  assert.equal(
    receiptShareCopyUrl('chit-not-a-uuid', 'https://api.chit402.com/receipt/chit-not-a-uuid'),
    'https://api.chit402.com/receipt/chit-not-a-uuid',
  );
  assert.equal(
    receiptShareCopyUrl('openrouter-abcdef', 'https://api.chit402.com/receipt/openrouter-abcdef'),
    'https://api.chit402.com/receipt/openrouter-abcdef',
  );
});
