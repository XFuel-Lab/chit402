import { lineageForRow } from '../lib/agentTree.mjs';
import {
  compactWhen,
  formatSpendUsd,
  railLabel,
  proofDetailsForRow,
  rowHidesAmount,
  rowHidesReceipt,
  spendStatusLabel,
  type TreasuryRow,
} from '../lib/sampleTreasury.mjs';

export default function BookDetailDrawer({
  row,
  verifyHref,
  checkHref,
  sampleOnly = false,
  onClose,
}: {
  row: TreasuryRow | null;
  verifyHref: (taskId: string) => string;
  checkHref: (taskId: string) => string;
  sampleOnly?: boolean;
  onClose: () => void;
}) {
  if (!row) return null;
  const hops = lineageForRow(row);
  const status = spendStatusLabel(row);
  const hideAmount = rowHidesAmount(row);
  const hideReceipt = rowHidesReceipt(row);
  return (
    <div className="book-drawer-backdrop" role="presentation" onClick={onClose}>
      <aside
        className="book-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="book-drawer-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="book-drawer-head">
          <h2 id="book-drawer-title">Receipt summary</h2>
          <button type="button" className="book-ghost-action" aria-label="Close" onClick={onClose}>Close</button>
        </div>
        <dl className="book-drawer-summary">
          <div>
            <dt>Who spent</dt>
            <dd>{row.agent_name || row.agent_id || 'Agent'}</dd>
          </div>
          <div>
            <dt>What it bought</dt>
            <dd>{row.what_bought || 'Paid call'}</dd>
          </div>
          <div>
            <dt>Amount</dt>
            <dd>{hideAmount ? 'Hidden' : (row.payment?.amount ? formatSpendUsd(row.payment.amount) : 'Amount unavailable')}</dd>
          </div>
          <div>
            <dt>Rail</dt>
            <dd>{railLabel(row.payment?.rail)}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>
              <span className={`badge ${status === 'Verified' ? 'badge-green' : 'badge-orange'}`}>{status}</span>
            </dd>
          </div>
          <div>
            <dt>When</dt>
            <dd>{compactWhen(row.collected_at)}</dd>
          </div>
        </dl>
        {hideReceipt ? (
          <p className="book-muted">This hop was blocked by policy. No receipt was issued.</p>
        ) : sampleOnly ? (
          <p className="book-muted">Sample row. This preview receipt is not a live payment.</p>
        ) : (
          <p className="book-drawer-links">
            <a href={checkHref(row.task_id)}>Check receipt</a>
            {' '}
            <a href={verifyHref(row.task_id)} target="_blank" rel="noopener noreferrer">Open receipt</a>
          </p>
        )}

        <section className="book-drawer-tree">
          <h3>Spend lineage</h3>
          {hops.length ? (
            <ol className="book-lineage">
              {hops.map((hop, index) => (
                <li key={`${hop.id}-${index}`}>
                  <span>{hop.name}</span>
                  <span>{hideAmount ? 'Hidden' : (hop.amount ? formatSpendUsd(hop.amount) : '')}</span>
                  <span className="book-rail-chip">{railLabel(hop.rail)}</span>
                  <span className={`badge ${hop.verified ? 'badge-green' : 'badge-orange'}`}>
                    {hop.verified ? 'Verified' : 'Pending'}
                  </span>
                  {index < hops.length - 1 ? <span className="book-lineage-arrow" aria-hidden="true">then</span> : null}
                </li>
              ))}
            </ol>
          ) : (
            <p className="book-muted">This row has no delegation hops. It sits under its agent.</p>
          )}
        </section>

        <details className="book-proof-details">
          <summary>Proof details</summary>
          <p>Receipt ID: {row.task_id}</p>
          <p>Payment ref: {row.payment?.ref || 'None'}</p>
          <pre>{JSON.stringify(proofDetailsForRow(row), null, 2)}</pre>
        </details>
      </aside>
    </div>
  );
}
