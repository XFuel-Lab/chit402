import { useState } from 'react';
import {
  compactCopyLabel,
  compactWhen,
  formatSpendUsd,
  railLabel,
  rowHidesAmount,
  rowHidesReceipt,
  spendStatusLabel,
  type TreasuryRow,
} from '../lib/sampleTreasury.mjs';
import { linkedRefundInfo } from '../lib/bookPhase2.mjs';

function CompactCopy({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="book-ghost-action"
      onClick={(event) => {
        event.stopPropagation();
        void navigator.clipboard.writeText(url).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1600);
        }).catch(() => {});
      }}
    >
      {copied ? '✓' : compactCopyLabel(false)}
    </button>
  );
}

export default function BookSpendFeed({
  rows,
  verifyHref,
  shareHref,
  canVerify,
  onOpen,
  onJumpToTask,
}: {
  rows: TreasuryRow[];
  verifyHref: (taskId: string) => string;
  shareHref: (taskId: string) => string;
  canVerify?: (taskId: string) => boolean;
  onOpen: (row: TreasuryRow) => void;
  onJumpToTask?: (taskId: string) => void;
}) {
  if (!rows.length) {
    return <p className="book-empty-teach">No spend in this period. Widen the window to see earlier calls.</p>;
  }
  return (
    <div className="book-table-wrap">
      <table className="book-table book-spend-feed">
        <thead>
          <tr>
            <th>Agent</th>
            <th>What it bought</th>
            <th>Amount & rail</th>
            <th>Status</th>
            <th>When</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const status = spendStatusLabel(row);
            const verified = status === 'Verified';
            const hideAmount = rowHidesAmount(row);
            const hideReceipt = rowHidesReceipt(row);
            const refund = linkedRefundInfo(row, rows);
            return (
              <tr
                key={row.task_id}
                className="book-spend-row"
                onClick={() => onOpen(row)}
              >
                <td data-label="Agent">{row.agent_name || row.agent_id || 'Agent'}</td>
                <td data-label="What it bought">
                  {row.what_bought || 'Paid call'}
                  {refund.kind !== 'none' ? (
                    <div className="book-refund-chip">
                      <span>{refund.label}</span>
                      {refund.kind === 'charge' && refund.refundId && onJumpToTask ? (
                        <button
                          type="button"
                          className="book-ghost-action"
                          onClick={(event) => {
                            event.stopPropagation();
                            onJumpToTask(refund.refundId as string);
                          }}
                        >
                          Open refund
                        </button>
                      ) : null}
                      {refund.kind === 'refund' && refund.originalId && onJumpToTask ? (
                        <button
                          type="button"
                          className="book-ghost-action"
                          onClick={(event) => {
                            event.stopPropagation();
                            onJumpToTask(refund.originalId as string);
                          }}
                        >
                          Open original charge
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </td>
                <td data-label="Amount & rail">
                  {hideAmount ? 'Hidden' : (row.payment?.amount ? formatSpendUsd(row.payment.amount) : 'Amount unavailable')}
                  {' '}
                  <span className="book-rail-chip">{railLabel(row.payment?.rail)}</span>
                </td>
                <td data-label="Status">
                  <span className={`badge ${verified ? 'badge-green' : 'badge-orange'}`}>{status}</span>
                </td>
                <td data-label="When">{compactWhen(row.collected_at)}</td>
                <td data-label="Actions">
                  <div className="book-row-actions">
                    {hideReceipt ? (
                      <span className="book-muted">No receipt</span>
                    ) : (!canVerify || canVerify(row.task_id)) ? (
                      <a
                        className="book-ghost-action"
                        href={verifyHref(row.task_id)}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(event) => event.stopPropagation()}
                      >
                        Verify
                      </a>
                    ) : (
                      <span className="book-muted">Sample row</span>
                    )}
                    {!hideReceipt ? <CompactCopy url={shareHref(row.task_id)} /> : null}
                    <button
                      type="button"
                      className="book-ghost-action"
                      onClick={(event) => {
                        event.stopPropagation();
                        onOpen(row);
                      }}
                    >
                      Details
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
