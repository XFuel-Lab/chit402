#!/usr/bin/env node
/**
 * Smoke check for chit402-mcp / xfuel-mcp. No live API required.
 *
 * Usage: npm run smoke --prefix packages/mcp
 */
import assert from 'node:assert/strict';
import { parseArgs } from '../src/config.js';
import { registerTools } from '../src/tools.js';
import { withReceiptFields } from '../src/receipt-fields.js';

const REQUIRED = [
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

const REMOVED = [
  'submit_inference',
  'get_book',
  'get_task_status',
  'get_proof',
  'verify_proof',
  'verify_model_commitment',
  'get_validation_status',
  'get_provider_stake',
  'get_verified_quote',
  'get_my_stats',
  'list_board_posts',
  'create_board_post',
  'pay_board_job',
  'reveal_board_job',
];

const handlers = new Map();
const defs = new Map();
const fakeServer = {
  registerTool(name, def, handler) {
    handlers.set(name, handler);
    defs.set(name, def);
  },
  async validateToolInput(_tool, args) {
    return args;
  },
};

const { config } = parseArgs([]);
registerTools(fakeServer, {
  client: {
    chatCompletions: async () => ({
      model: 'xfuel/auto',
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      xfuel: { task_id: 'smoke-1', verify_url: `${config.apiUrl}/receipt/smoke-1` },
    }),
    getReceipt: async () => ({
      task_id: 'smoke-1',
      status: 'completed',
      binding: { expected_commitment: '0x' + 'aa'.repeat(32), matches: true },
    }),
  },
  config,
});

for (const name of REQUIRED) {
  assert.ok(handlers.has(name), `missing tool: ${name}`);
}
for (const name of REMOVED) {
  assert.equal(handlers.has(name), false, `removed tool still registered: ${name}`);
}
assert.equal(handlers.size, REQUIRED.length);
assert.equal(handlers.has('pay_with_usdc'), false, 'MCP must not expose payer private keys');

const book = defs.get('get_agent_book');
assert.equal(book.inputSchema.budget, undefined, 'get_agent_book must not accept budget');
assert.equal(book.annotations.readOnlyHint, true);
assert.doesNotMatch(book.description, /\$0\.01/);

const chat = defs.get('chat_completions');
assert.match(chat.description, /\$0\.002/);
assert.doesNotMatch(chat.description, /unmetered/i);
assert.doesNotMatch(chat.description, /does not spend USDC/i);

const sample = withReceiptFields(
  { xfuel: { task_id: 'smoke-1', verify_url: `${config.apiUrl}/receipt/smoke-1` } },
  config.apiUrl,
);
assert.ok(sample.verify_url, 'structuredContent must carry verify_url');

console.log(`smoke ok: ${handlers.size} tools registered, verify_url preserved`);
