import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { XFuelClient } from 'xfuel-sdk';
import type { McpConfig } from '../config.js';
import { registerTools, registerToolResult } from '../tools.js';
import { describeHold } from '../format.js';

const CORE_TOOLS = [
  'chat_completions',
  'list_models',
  'quote_task',
  'verify_receipt',
  'register_agent',
  'get_agent_book',
  'get_weekly_book',
  'get_book_export',
  'get_health',
];

const pending = {
  error: 'settle_pending',
  code: 'settle_pending',
  pending_id: 'ab'.repeat(16),
  verify_url: '/receipt/late-' + 'ab'.repeat(16),
};
const owed = {
  error: 'stamp_underpaid',
  code: 'stamp_underpaid',
  pending_id: 'cd'.repeat(16),
  verify_url: '/receipt/late-' + 'cd'.repeat(16),
  status: 'refund_owed',
};

test('describeHold names the handles and does not say rejected', () => {
  const pendingText = describeHold(pending) || '';
  const owedText = describeHold(owed) || '';
  assert.match(pendingText, /Do not pay again/);
  assert.match(pendingText, /(?:ab){16}/);
  assert.match(owedText, /Refund owed/);
  assert.doesNotMatch(pendingText, /rejected/i);
  assert.doesNotMatch(owedText, /wallet balance/i);
  assert.equal(describeHold({ message: 'Do not pay again.' }), 'Do not pay again.');
});

test('the nine tools are the whole surface; board tools are not registered', () => {
  const names = new Set<string>();
  const config: McpConfig = {
    apiUrl: 'https://api.chit402.com',
    apiKey: '',
    transport: 'stdio',
    port: 3033,
    host: '127.0.0.1',
  };
  registerTools({
    registerTool(name: string) {
      names.add(name);
    },
    async validateToolInput(_tool: unknown, args: unknown) {
      return args;
    },
  } as never, { client: {} as XFuelClient, config });
  assert.deepEqual([...names].sort(), [...CORE_TOOLS].sort());
  assert.equal(names.has('create_board_post'), false);
  assert.equal(names.has('pay_board_job'), false);
  assert.equal(names.has('get_proof'), false);
  assert.equal(names.has('get_book'), false);
});

test('registerToolResult does not claim a registration for a hold', () => {
  const created = registerToolResult(202, true, pending);
  assert.equal(created.isError, true);
  assert.match(created.content[0].text, /pending_id/);
  assert.doesNotMatch(created.content[0].text, /Registered/);
  const refund = registerToolResult(409, false, owed);
  assert.equal(refund.isError, true);
  assert.match(refund.content[0].text, /Refund owed/);
  assert.match(refund.content[0].text, /verify_url/);
});
