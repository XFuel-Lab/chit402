import { useEffect, useMemo, useRef, useState } from 'react';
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
import { linkedRefundInfo, PACK_UNAVAILABLE } from '../lib/bookPhase2.mjs';
import { downloadDisputePackForReceipt } from '../lib/bookDisputePack';
import { doubleChargeIds, type BookCapContext } from '../lib/bookSeller.mjs';
import { bookReviewControlsEnabled, bookReviewSurface } from '../lib/bookReviewSwitch.mjs';
import {
  formatSpendCardUsd,
  nextSpendCardExpandedId,
  spendCardAgentName,
  spendCardAmountText,
  spendCardIsExpanded,
  spendCardIsSample,
  spendCardPanelId,
  spendCardToggleLabel,
  spendCardWhatBought,
  spendCardWhen,
  spendCardRewriteUsd,
} from '../lib/bookSpendCards.mjs';
import {
  isSidecarReportedRow,
  sidecarCostLabel,
  sidecarStatusPresentation,
} from '../lib/bookSidecar.mjs';
import BookSellerLine from './BookSellerLine';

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
  caps = null,
  live = false,
  sampleOnly = false,
  apiV1 = '',
  agentId = 0,
  session = '',
}: {
  rows: TreasuryRow[];
  verifyHref: (taskId: string) => string;
  shareHref: (taskId: string) => string;
  canVerify?: (taskId: string) => boolean;
  onOpen: (row: TreasuryRow) => void;
  onJumpToTask?: (taskId: string) => void;
  caps?: BookCapContext | null;
  live?: boolean;
  sampleOnly?: boolean;
  apiV1?: string;
  agentId?: number;
  session?: string;
}) {
  const [packBusyId, setPackBusyId] = useState<string | null>(null);
  const [packMessage, setPackMessage] = useState<string | null>(null);
  const [expandedCardId, setExpandedCardId] = useState<string | null>(null);
  const actionGen = useRef(0);
  const flaggedIds = useMemo(() => doubleChargeIds(rows), [rows]);

  useEffect(() => {
    actionGen.current += 1;
    setPackBusyId(null);
    setPackMessage(null);
    setExpandedCardId(null);
  }, [rows]);

  async function handleDownloadPack(row: TreasuryRow) {
    const hideReceipt = rowHidesReceipt(row);
    const reviewUi = bookReviewSurface({
      enabled: bookReviewControlsEnabled(),
      sampleOnly,
      live,
      hideReceipt,
    });
    const canAct = reviewUi.showDisputePack && agentId > 0 && Boolean(session);
    if (!canAct || packBusyId) return;
    const gen = actionGen.current;
    setPackBusyId(row.task_id);
    setPackMessage(null);
    try {
      const packed = await downloadDisputePackForReceipt({
        apiV1,
        agentId,
        session,
        receiptId: row.task_id,
      });
      if (gen !== actionGen.current) return;
      setPackMessage(packed.ok ? 'Dispute pack downloaded.' : packed.message);
    } catch {
      if (gen === actionGen.current) setPackMessage(PACK_UNAVAILABLE);
    } finally {
      if (gen === actionGen.current) setPackBusyId(null);
    }
  }
  if (!rows.length) {
    return <p className="book-empty-teach">No spend in this period. Widen the window to see earlier calls.</p>;
  }
  return (
    <div className="book-table-wrap book-spend-feed-wrap">
      {packMessage ? <p className="book-empty-teach" role="status">{packMessage}</p> : null}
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
            const sidecar = isSidecarReportedRow(row);
            const sidecarStatus = sidecar ? sidecarStatusPresentation(row) : null;
            const status = sidecarStatus ? sidecarStatus.label : spendStatusLabel(row);
            const verified = status === 'Verified';
            const hideAmount = rowHidesAmount(row);
            const hideReceipt = sidecar || rowHidesReceipt(row);
            const refund = sidecar ? { kind: 'none' as const, label: '' } : linkedRefundInfo(row, rows);
            return (
              <tr
                key={row.task_id}
                className={sidecar ? 'book-spend-row book-spend-row-sidecar' : 'book-spend-row'}
                onClick={() => onOpen(row)}
              >
                <td data-label="Agent">{row.agent_name || row.agent_id || 'Agent'}</td>
                <td data-label="What it bought">
                  {row.what_bought || 'Paid call'}
                  <BookSellerLine
                    row={row}
                    caps={caps}
                    showCap
                    compact
                    doubleCharge={Boolean(row.task_id) && flaggedIds.has(String(row.task_id))}
                  />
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
                  {sidecar
                    ? sidecarCostLabel(row.cost_reported)
                    : (hideAmount ? 'Hidden' : (row.payment?.amount ? formatSpendUsd(row.payment.amount) : 'Amount unavailable'))}
                  {sidecar ? null : (
                    <>
                      {' '}
                      <span className="book-rail-chip">{railLabel(row.payment?.rail)}</span>
                    </>
                  )}
                </td>
                <td data-label="Status">
                  <span className={sidecarStatus ? sidecarStatus.className : `badge ${verified ? 'badge-green' : 'badge-orange'}`}>{status}</span>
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
                    {bookReviewSurface({
                      enabled: bookReviewControlsEnabled(),
                      sampleOnly,
                      live,
                      hideReceipt,
                    }).showDisputePack && agentId > 0 && session ? (
                      <button
                        type="button"
                        className="book-ghost-action"
                        disabled={Boolean(packBusyId)}
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleDownloadPack(row);
                        }}
                      >
                        {packBusyId === row.task_id ? 'Preparing' : 'Download Dispute Pack'}
                      </button>
                    ) : null}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="book-spend-cards" role="list">
        {rows.map((row) => {
          const sidecar = isSidecarReportedRow(row);
          const sidecarStatus = sidecar ? sidecarStatusPresentation(row) : null;
          const status = sidecarStatus ? sidecarStatus.label : spendStatusLabel(row);
          const verified = status === 'Verified';
          const hideAmount = rowHidesAmount(row);
          const hideReceipt = sidecar || rowHidesReceipt(row);
          const refund = sidecar ? { kind: 'none' as const, label: '' } : linkedRefundInfo(row, rows);
          const expanded = spendCardIsExpanded(expandedCardId, row.task_id);
          const panelId = spendCardPanelId(row.task_id);
          const sample = sidecar ? false : spendCardIsSample(row, canVerify);
          const amountText = sidecar
            ? sidecarCostLabel(row.cost_reported)
            : spendCardAmountText(row, hideAmount, formatSpendCardUsd);
          return (
            <article
              key={`card-${row.task_id}`}
              className={`book-spend-card${expanded ? ' is-open' : ''}${refund.kind === 'refund' ? ' is-refund' : ''}`}
              role="listitem"
            >
              <button
                type="button"
                className="book-spend-card-toggle"
                aria-expanded={expanded}
                aria-controls={panelId}
                aria-label={spendCardToggleLabel(row, expanded, {
                  amount: amountText,
                  status,
                  when: spendCardWhen(row.collected_at),
                  rail: sidecar ? '' : railLabel(row.payment?.rail),
                  sample,
                })}
                onClick={() => setExpandedCardId((current) => nextSpendCardExpandedId(current, row.task_id))}
              >
                <span className="book-spend-card-line1">
                  <span className="book-spend-card-agent">{spendCardAgentName(row)}</span>
                  <span className={`book-spend-card-amount${!sidecar && hideAmount ? ' is-hidden' : ''}`}>{amountText}</span>
                </span>
                <span className="book-spend-card-what">{spendCardWhatBought(row)}</span>
                <span className="book-spend-card-line3">
                  <span className={sidecarStatus ? sidecarStatus.className : `badge ${verified ? 'badge-green' : 'badge-orange'}`}>{status}</span>
                  <span className="book-spend-card-when">{spendCardWhen(row.collected_at)}</span>
                  {sidecar ? null : <span className="book-rail-chip">{railLabel(row.payment?.rail)}</span>}
                  {sample ? <span className="book-spend-card-sample">Sample</span> : null}
                  <span className="book-spend-card-chevron" aria-hidden="true" />
                </span>
              </button>
              <div
                id={panelId}
                className="book-spend-card-panel"
                aria-hidden={!expanded}
                inert={!expanded}
              >
                <div className="book-spend-card-panel-inner">
                  <BookSellerLine
                    row={row}
                    caps={caps}
                    showCap
                    compact
                    rewriteCapLine={spendCardRewriteUsd}
                    doubleCharge={Boolean(row.task_id) && flaggedIds.has(String(row.task_id))}
                  />
                  {refund.kind !== 'none' ? (
                    <div className="book-refund-chip">
                      <span>{refund.label}</span>
                    </div>
                  ) : null}
                  {hideReceipt ? (
                    <p className="book-muted book-spend-card-note">No receipt</p>
                  ) : (canVerify && !canVerify(row.task_id)) ? (
                    <p className="book-muted book-spend-card-note">Sample row</p>
                  ) : null}
                  <div className="book-row-actions book-spend-card-actions">
                    {refund.kind === 'refund' && refund.originalId ? (
                      <a
                        className="book-ghost-action"
                        href={verifyHref(refund.originalId as string)}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (onJumpToTask) {
                            event.preventDefault();
                            onJumpToTask(refund.originalId as string);
                          }
                        }}
                      >
                        Original charge
                      </a>
                    ) : null}
                    {refund.kind === 'charge' && refund.refundId ? (
                      <a
                        className="book-ghost-action"
                        href={verifyHref(refund.refundId as string)}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (onJumpToTask) {
                            event.preventDefault();
                            onJumpToTask(refund.refundId as string);
                          }
                        }}
                      >
                        Refund
                      </a>
                    ) : null}
                    {!hideReceipt && (!canVerify || canVerify(row.task_id)) ? (
                      <a
                        className="book-ghost-action"
                        href={verifyHref(row.task_id)}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(event) => event.stopPropagation()}
                      >
                        Verify
                      </a>
                    ) : null}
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
                    {bookReviewSurface({
                      enabled: bookReviewControlsEnabled(),
                      sampleOnly,
                      live,
                      hideReceipt,
                    }).showDisputePack && agentId > 0 && session ? (
                      <button
                        type="button"
                        className="book-ghost-action"
                        disabled={Boolean(packBusyId)}
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleDownloadPack(row);
                        }}
                      >
                        {packBusyId === row.task_id ? 'Preparing' : 'Download Dispute Pack'}
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
