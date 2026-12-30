import { useEffect, useMemo, useRef, useState } from 'react';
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
import {
  FLAG_NOTE_HASH_HINT,
  FLAG_REASONS,
  PACK_UNAVAILABLE,
  REVIEW_NEEDS_DETAILS,
  REVIEW_SAMPLE,
  REVIEW_UNAVAILABLE,
  acceptanceTypedData,
  approveBody,
  disputeTypedData,
  fetchDisputePack,
  flagBody,
  linkedRefundInfo,
  paymentRefFromPacket,
  pointsToForFlag,
  proofStripState,
  randomNonceHex,
  receiptJwsFromPacket,
  saveAcceptanceReview,
  sha256HexUtf8,
} from '../lib/bookPhase2.mjs';
import { downloadDisputePackForReceipt } from '../lib/bookDisputePack';
import { doubleChargeIds, type BookCapContext } from '../lib/bookSeller.mjs';
import { bookReviewControlsEnabled, bookReviewSurface } from '../lib/bookReviewSwitch.mjs';
import { signBuyerTypedData } from '../lib/bookAcceptanceSign';
import {
  SIDECAR_DRAWER_NOTE,
  SIDECAR_OPENROUTER_NOTE,
  isSidecarReportedRow,
  sidecarAlsoReportedViaOpenRouter,
  sidecarCostLabel,
  sidecarStatusPresentation,
  sidecarTokenLabel,
} from '../lib/bookSidecar.mjs';
import BookSellerLine from './BookSellerLine';

type AcceptanceView = {
  available?: boolean;
  acceptance_summary?: unknown;
  acceptance_rows?: unknown[];
} | null;

export default function BookDetailDrawer({
  row,
  verifyHref,
  checkHref,
  sampleOnly = false,
  live = false,
  apiV1 = '',
  agentId = 0,
  session = '',
  rows = [],
  acceptanceView = null,
  reviewUnavailable = false,
  reviewSettled = false,
  reviewError = null,
  onAcceptanceSaved,
  onRetryReview,
  onJumpToTask,
  onClose,
  caps = null,
}: {
  row: TreasuryRow | null;
  verifyHref: (taskId: string) => string;
  checkHref: (taskId: string) => string;
  sampleOnly?: boolean;
  live?: boolean;
  apiV1?: string;
  agentId?: number;
  session?: string;
  rows?: TreasuryRow[];
  acceptanceView?: AcceptanceView;
  reviewUnavailable?: boolean;
  reviewLoading?: boolean;
  reviewSettled?: boolean;
  reviewError?: string | null;
  onAcceptanceSaved?: () => void;
  onRetryReview?: () => void;
  onJumpToTask?: (taskId: string) => void;
  onClose: () => void;
  caps?: BookCapContext | null;
}) {
  const [flagOpen, setFlagOpen] = useState(false);
  const [flagReason, setFlagReason] = useState(FLAG_REASONS[0].id);
  const [flagNote, setFlagNote] = useState('');
  const [busy, setBusy] = useState<'approve' | 'flag' | 'pack' | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const actionGen = useRef(0);

  useEffect(() => {
    actionGen.current += 1;
    setFlagOpen(false);
    setFlagReason(FLAG_REASONS[0].id);
    setFlagNote('');
    setBusy(null);
    setMessage(null);
  }, [row?.task_id]);

  const reviewPending = live && !sampleOnly && !reviewUnavailable && !reviewSettled;
  const reviewBlocked = reviewPending || Boolean(reviewError && !acceptanceView);
  const strip = useMemo(
    () => (row ? proofStripState(
      row,
      reviewUnavailable
        ? { available: false }
        : reviewPending
          ? { available: true, loading: true, acceptance_rows: acceptanceView?.acceptance_rows || [] }
          : reviewError && !acceptanceView
            ? { available: true, error: true, acceptance_rows: [] }
            : acceptanceView,
      rows,
    ) : null),
    [row, acceptanceView, reviewUnavailable, reviewPending, reviewError, rows],
  );
  const refund = useMemo(() => (row ? linkedRefundInfo(row, rows) : null), [row, rows]);
  const flaggedIds = useMemo(() => doubleChargeIds(rows), [rows]);

  if (!row || !strip) return null;
  const sidecar = isSidecarReportedRow(row);
  const receiptId = row.task_id;
  const hops = lineageForRow(row);
  const sidecarStatus = sidecar ? sidecarStatusPresentation(row) : null;
  const status = sidecarStatus ? sidecarStatus.label : spendStatusLabel(row);
  const hideAmount = rowHidesAmount(row);
  const hideReceipt = sidecar || rowHidesReceipt(row);
  const openRouterDup = sidecar && sidecarAlsoReportedViaOpenRouter(row, rows);
  const canAct = live && !sampleOnly && !hideReceipt && agentId > 0 && Boolean(session);
  const reviewReady = !reviewBlocked && !reviewUnavailable;
  const acceptedKey = strip.accepted.key;
  const reviewUi = bookReviewSurface({
    enabled: bookReviewControlsEnabled(),
    sampleOnly,
    live,
    hideReceipt,
    reviewUnavailable,
    reviewError,
  });

  async function loadPacket() {
    if (!reviewUi.fetchPacket) {
      return { ok: false as const, unavailable: true, message: REVIEW_UNAVAILABLE };
    }
    return fetchDisputePack(apiV1, { agentId, session, receiptId });
  }

  async function prepareSignedWrite(kind: 'approve' | 'flag') {
    const packed = await loadPacket();
    if (!packed.ok) {
      return { ok: false as const, message: packed.unavailable ? REVIEW_UNAVAILABLE : packed.message };
    }
    const receiptJws = receiptJwsFromPacket(packed.packet);
    const paymentRef = paymentRefFromPacket(packed.packet);
    if (!receiptJws || !paymentRef) {
      return { ok: false as const, message: REVIEW_NEEDS_DETAILS };
    }
    const receiptRef = await sha256HexUtf8(receiptJws);
    const rowNonce = randomNonceHex();
    if (kind === 'approve') {
      const signedAt = Math.floor(Date.now() / 1000);
      const receivedDigest = await sha256HexUtf8(`received:${receiptRef}`);
      const typed = acceptanceTypedData({
        receiptRef,
        paymentRef,
        receivedDigest,
        windowS: packed.packet.offer_window_s ?? null,
        signedAt,
        rowNonce,
      });
      const signed = await signBuyerTypedData(typed as {
        domain: Record<string, unknown>;
        types: Record<string, unknown>;
        primaryType: string;
        message: Record<string, unknown>;
      });
      if (!signed.ok) return { ok: false as const, message: signed.message };
      return {
        ok: true as const,
        body: approveBody({
          receiptRef,
          receiptJws,
          paymentRef,
          receivedDigest,
          windowS: packed.packet.offer_window_s ?? null,
          signedAt,
          rowNonce,
          buyerSig: signed.signature,
        }),
      };
    }
    const note = flagNote.trim();
    const evidenceDigest = note ? await sha256HexUtf8(note) : null;
    const pointsTo = pointsToForFlag(row, acceptanceView, receiptRef, rows);
    const typed = disputeTypedData({
      receiptRef,
      paymentRef,
      pointsTo,
      reason: flagReason,
      evidenceDigest,
      rowNonce,
    });
    const signed = await signBuyerTypedData(typed as {
      domain: Record<string, unknown>;
      types: Record<string, unknown>;
      primaryType: string;
      message: Record<string, unknown>;
    });
    if (!signed.ok) return { ok: false as const, message: signed.message };
    return {
      ok: true as const,
      body: flagBody({
        receiptRef,
        receiptJws,
        paymentRef,
        pointsTo,
        reason: flagReason,
        evidenceDigest,
        rowNonce,
        buyerSig: signed.signature,
      }),
    };
  }

  async function handleApprove() {
    if (!reviewUi.showApprove || !canAct || !reviewReady || busy || acceptedKey === 'flagged' || acceptedKey === 'approved' || acceptedKey === 'reversed') return;
    const gen = actionGen.current;
    setBusy('approve');
    setMessage(null);
    try {
      const prepared = await prepareSignedWrite('approve');
      if (gen !== actionGen.current) return;
      if (!prepared.ok) {
        setMessage(prepared.message);
        return;
      }
      const saved = await saveAcceptanceReview(apiV1, {
        agentId,
        session,
        kind: 'approve',
        body: prepared.body,
      });
      if (gen !== actionGen.current) return;
      if (!saved.ok) {
        setMessage(saved.message);
        return;
      }
      setMessage('Approved. This receipt is marked as accepted.');
      onAcceptanceSaved?.();
    } catch {
      if (gen === actionGen.current) setMessage(REVIEW_UNAVAILABLE);
    } finally {
      if (gen === actionGen.current) setBusy(null);
    }
  }

  async function handleFlag() {
    if (!reviewUi.showFlag || !canAct || !reviewReady || busy) return;
    if (!flagOpen) {
      setFlagOpen(true);
      setMessage(null);
      return;
    }
    const gen = actionGen.current;
    setBusy('flag');
    setMessage(null);
    try {
      const prepared = await prepareSignedWrite('flag');
      if (gen !== actionGen.current) return;
      if (!prepared.ok) {
        setMessage(prepared.message);
        return;
      }
      const saved = await saveAcceptanceReview(apiV1, {
        agentId,
        session,
        kind: 'flag',
        body: prepared.body,
      });
      if (gen !== actionGen.current) return;
      if (!saved.ok) {
        setMessage(saved.message);
        return;
      }
      setFlagOpen(false);
      setMessage('Flagged. This receipt is marked with an issue.');
      onAcceptanceSaved?.();
    } catch {
      if (gen === actionGen.current) setMessage(REVIEW_UNAVAILABLE);
    } finally {
      if (gen === actionGen.current) setBusy(null);
    }
  }

  async function handleDownloadPack() {
    if (!reviewUi.showDisputePack || !canAct || busy) return;
    const gen = actionGen.current;
    setBusy('pack');
    setMessage(null);
    try {
      const packed = await downloadDisputePackForReceipt({ apiV1, agentId, session, receiptId });
      if (gen !== actionGen.current) return;
      if (!packed.ok) {
        setMessage(packed.message);
        return;
      }
      setMessage('Dispute pack downloaded.');
    } catch {
      if (gen === actionGen.current) setMessage(PACK_UNAVAILABLE);
    } finally {
      if (gen === actionGen.current) setBusy(null);
    }
  }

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
          <h2 id="book-drawer-title">{sidecar ? 'Reported call' : 'Receipt summary'}</h2>
          <button type="button" className="book-ghost-action" aria-label="Close" onClick={onClose}>Close</button>
        </div>

        {sidecar ? (
          <section className="book-sidecar-drawer" aria-label="Reported sidecar call">
            <p className="book-sidecar-note">{SIDECAR_DRAWER_NOTE}</p>
            {openRouterDup ? <p className="book-sidecar-dup">{SIDECAR_OPENROUTER_NOTE}</p> : null}
            <dl className="book-drawer-summary">
              <div>
                <dt>Requested model</dt>
                <dd>{row.requested_model || 'Unknown'}</dd>
              </div>
              <div>
                <dt>Reported model</dt>
                <dd>{row.response_model_reported || 'Unknown'}</dd>
              </div>
              <div>
                <dt>Status</dt>
                <dd>
                  <span className={sidecarStatus?.className}>{sidecarStatus?.label}</span>
                  {row.http_status != null ? ` ${row.http_status}` : ''}
                </dd>
              </div>
              <div>
                <dt>Terminal state</dt>
                <dd>{row.terminal || 'Unknown'}</dd>
              </div>
              <div>
                <dt>Prompt tokens</dt>
                <dd>{sidecarTokenLabel(row.usage_reported?.prompt_tokens)}</dd>
              </div>
              <div>
                <dt>Completion tokens</dt>
                <dd>{sidecarTokenLabel(row.usage_reported?.completion_tokens)}</dd>
              </div>
              <div>
                <dt>Total tokens</dt>
                <dd>{sidecarTokenLabel(row.usage_reported?.total_tokens)}</dd>
              </div>
              <div>
                <dt>Reported cost</dt>
                <dd>{sidecarCostLabel(row.cost_reported)}</dd>
              </div>
            </dl>
          </section>
        ) : (
        <section className={reviewUi.twoChecks ? 'book-proof-strip book-proof-strip-two' : 'book-proof-strip'} aria-label="Receipt checks">
          <div className="book-proof-checks">
            <div className="book-proof-check">
              <span className="book-proof-k">Paid once</span>
              <strong>{strip.paidOnce.label}</strong>
            </div>
            <div className="book-proof-check">
              <span className="book-proof-k">Verified offline</span>
              <strong>{strip.verifiedOffline.label}</strong>
              {reviewUi.showCheckLink ? (
                <a href={checkHref(row.task_id)}>Check this receipt</a>
              ) : null}
            </div>
            {reviewUi.showAcceptedCheck ? (
              <div className="book-proof-check">
                <span className="book-proof-k">Accepted / Flagged</span>
                <strong>{strip.accepted.label}</strong>
              </div>
            ) : null}
          </div>
          {reviewUi.showPolicyNotice ? (
            <p className="book-muted">This hop was blocked by policy. No receipt was issued.</p>
          ) : reviewUi.showSampleNotice ? (
            <p className="book-muted">{REVIEW_SAMPLE}</p>
          ) : reviewUi.showApprove || reviewUi.showDisputePack ? (
            <>
              {reviewUi.showUnavailableNotice ? (
                <p className="book-muted">{REVIEW_UNAVAILABLE}</p>
              ) : reviewUi.showReviewError ? (
                <p className="book-muted" role="status">
                  {reviewError}
                  {reviewUi.showRetry && onRetryReview ? (
                    <>
                      {' '}
                      <button type="button" className="book-ghost-action" onClick={() => onRetryReview()}>
                        Retry
                      </button>
                    </>
                  ) : null}
                </p>
              ) : null}
              <div className="book-proof-actions">
                {reviewUi.showApprove ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={Boolean(busy) || reviewBlocked || strip.accepted.key === 'approved' || strip.accepted.key === 'flagged' || strip.accepted.key === 'reversed' || strip.accepted.key === 'loading' || strip.accepted.key === 'error'}
                      onClick={() => void handleApprove()}
                    >
                      {busy === 'approve' ? 'Saving' : 'Approve'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={Boolean(busy) || reviewBlocked || strip.accepted.key === 'flagged' || strip.accepted.key === 'loading' || strip.accepted.key === 'error'}
                      onClick={() => void handleFlag()}
                    >
                      {busy === 'flag' ? 'Saving' : 'Flag issue'}
                    </button>
                  </>
                ) : null}
                {reviewUi.showDisputePack ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={Boolean(busy)}
                    onClick={() => void handleDownloadPack()}
                  >
                    {busy === 'pack' ? 'Preparing' : 'Download Dispute Pack'}
                  </button>
                ) : null}
              </div>
            </>
          ) : null}
          {reviewUi.showFlagForm && flagOpen && canAct && reviewReady ? (
            <div className="book-flag-form">
              <label className="book-field">
                <span className="book-field-label">What went wrong</span>
                <select
                  className="input"
                  value={flagReason}
                  onChange={(event) => setFlagReason(event.target.value)}
                >
                  {FLAG_REASONS.map((item) => (
                    <option key={item.id} value={item.id}>{item.label}</option>
                  ))}
                </select>
              </label>
              <label className="book-field">
                <span className="book-field-label">Short note (optional)</span>
                <input
                  className="input"
                  type="text"
                  maxLength={140}
                  value={flagNote}
                  onChange={(event) => setFlagNote(event.target.value)}
                  placeholder="Add a short note"
                />
                <span className="book-muted">{FLAG_NOTE_HASH_HINT}</span>
              </label>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={Boolean(busy)}
                onClick={() => void handleFlag()}
              >
                Save flag
              </button>
            </div>
          ) : null}
          {message ? <p className="book-empty-teach" role="status">{message}</p> : null}
        </section>
        )}

        {refund && refund.kind !== 'none' ? (
          <p className="book-refund-link">
            {refund.label}
            {refund.kind === 'charge' && refund.refundId && onJumpToTask ? (
              <>
                {' '}
                <button type="button" className="book-ghost-action" onClick={() => onJumpToTask(refund.refundId as string)}>
                  Open refund
                </button>
              </>
            ) : null}
            {refund.kind === 'refund' && refund.originalId && onJumpToTask ? (
              <>
                {' '}
                <button type="button" className="book-ghost-action" onClick={() => onJumpToTask(refund.originalId as string)}>
                  Open original charge
                </button>
              </>
            ) : null}
          </p>
        ) : null}

        <BookSellerLine
          row={row}
          caps={caps}
          showCap
          doubleCharge={Boolean(row.task_id) && flaggedIds.has(String(row.task_id))}
        />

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
            <dd>
              {sidecar ? sidecarCostLabel(row.cost_reported) : (hideAmount ? 'Hidden' : (row.payment?.amount ? formatSpendUsd(row.payment.amount) : 'Amount unavailable'))}
              {sidecarStatus ? (
                <>
                  {' '}
                  <span className={sidecarStatus.className}>{sidecarStatus.label}</span>
                </>
              ) : null}
            </dd>
          </div>
          {sidecar ? null : (
          <div>
            <dt>Rail</dt>
            <dd>{railLabel(row.payment?.rail)}</dd>
          </div>
          )}
          <div>
            <dt>Status</dt>
            <dd>
              <span className={sidecarStatus ? sidecarStatus.className : `badge ${status === 'Verified' ? 'badge-green' : 'badge-orange'}`}>{status}</span>
            </dd>
          </div>
          <div>
            <dt>When</dt>
            <dd>{compactWhen(row.collected_at)}</dd>
          </div>
        </dl>
        {sidecar ? null : hideReceipt ? (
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

        {sidecar ? null : (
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
        )}

        {sidecar ? null : (
        <details className="book-proof-details">
          <summary>Proof details</summary>
          <p>Receipt ID: {row.task_id}</p>
          <p>Payment ref: {row.payment?.ref || 'None'}</p>
          <pre>{JSON.stringify(proofDetailsForRow(row), null, 2)}</pre>
        </details>
        )}
      </aside>
    </div>
  );
}
