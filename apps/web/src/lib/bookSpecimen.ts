import type { BookEntry } from './agentBook';
import {
  LIVE_RECEIPT_AMOUNT_ATOMIC,
  LIVE_RECEIPT_COLLECTED_AT,
  LIVE_RECEIPT_PAYMENT_REF,
  LIVE_RECEIPT_TASK_ID,
} from './liveReceiptSpecimen';

export const BOOK_SPECIMEN_BANNER = 'Specimen — not live money';
export const BOOK_EXAMPLE_WEEK_BANNER = 'Example week';

/** Static last-N rows for first paint on /book — only row 0 is a live verify link. */
export const BOOK_SPECIMEN_ENTRIES: BookEntry[] = [
  {
    task_id: LIVE_RECEIPT_TASK_ID,
    evidence: 'collected',
    collected_at: LIVE_RECEIPT_COLLECTED_AT,
    payment: {
      rail: 'usdc',
      ref: LIVE_RECEIPT_PAYMENT_REF,
      amount: LIVE_RECEIPT_AMOUNT_ATOMIC,
    },
    collected: true,
  },
  {
    task_id: 'chit-specimen-02-policy-block',
    evidence: 'policy_blocked',
    event: 'policy_blocked',
    collected_at: '2026-09-04T09:22:00.000Z',
    route: { hub: 'openrouter', model: 'anthropic/claude-sonnet-4' },
    payment: { rail: 'usdc', ref: '—', amount: null },
    reason: 'daily_cap',
    policy_key: 'daily_cap',
  },
  {
    task_id: 'chit-specimen-03-inflow',
    evidence: 'inflow_claimed',
    collected_at: '2026-09-03T16:05:00.000Z',
    route: { hub: 'foreign-x402', model: 'gpt-4.1-mini' },
    payment: { rail: 'usdc', ref: 'patron grant', amount: '1250000' },
    bucket: 'patron',
  },
];

export const BOOK_SPECIMEN_STATS = {
  agentLabel: 'agent 42 (specimen)',
  /** $50 specimen ceiling. Not a live budget. */
  cap: '50000000',
  /**
   * Payable rows only: live collected receipt 2000 + inflow 1250000.
   * The policy-blocked row has no amount and is not in this sum.
   */
  spent: '1252000',
  /** cap - spent. */
  remaining: '48748000',
  window: 'specimen ceiling',
  rowCount: BOOK_SPECIMEN_ENTRIES.length,
};

/** Example week shown before sign-in. Checked spend stays apart from the self-reported inflow. */
export const WEEKLY_SPECIMEN_BOOK = {
  agent_id: 42,
  entries: [
    {
      ...BOOK_SPECIMEN_ENTRIES[0],
      payee: 'Chit402',
      route: { hub: 'akash-network', model: 'llama' },
    },
    {
      ...BOOK_SPECIMEN_ENTRIES[1],
      payee: 'openrouter',
    },
    {
      ...BOOK_SPECIMEN_ENTRIES[2],
      payee: 'patron',
    },
  ],
  summary: {
    from: '2026-10-12T02:23:00.000Z',
    to: '2026-10-19T02:23:00.000Z',
    spend_atomic: '2000',
    payments: 1,
    vendors_paid: 1,
    receipts: 3,
    receipts_verified: 1,
    verified_percent: 33.3,
    top_payees: [{ payee: 'Chit402', spend_atomic: '2000', payments: 1, nano_payments: 0 }],
    payees_distinct: 1,
    payees_unlabeled: 0,
    payees_new: 1,
    payees_repeat: 0,
    owed_count: 0,
    owed_atomic: '0',
    owed_amount_unavailable_count: 0,
    blocked_count: 1,
  },
  coverage: { complete: true, universe_count: 3, truncated: false },
};
