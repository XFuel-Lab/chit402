import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  receiptUuidHex,
  shortReceiptHexPrefix,
  uniqueReceiptIdForPrefix,
} from '../src/receipt-short-id.js';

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
