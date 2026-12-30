import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { getApiHost, getApiV1 } from '../apiHost';
import { getHostConfig } from '../hostConfig';
import {
  type AgentBookResponse,
  type BookFetchError,
  type BookPolicy,
  type BookWindowPreset,
  bookExportBounds,
  bookWindowQuery,
  computeBookSummary,
  computeBurnRate,
  computeModelMix,
  fetchAgentBook,
  fetchBookExport,
  fetchBookPolicy,
  formatUsdc,
  parseUsdcInput,
  setBookPolicy,
  summarizePaymentRef,
  verifyUrlFor,
  auditorVerifyUrlFor,
  formatPayerWallet,
  replayParentTaskId,
  resolveRowEvidence,
  BOOK_EVIDENCE,
  type ModelMixItem,
  type PolicyType,
} from '../lib/agentBook';
import BookKpiStrip from '../components/BookKpiStrip';
import BookEscrowPanel from '../components/BookEscrowPanel';
import BookA2AEscrowPanel from '../components/BookA2AEscrowPanel';
import BookInflowPanel from '../components/BookInflowPanel';
import BookEvidenceChip from '../components/BookEvidenceChip';
import PrivateSpendCallout from '../components/PrivateSpendCallout';
import BookStatusBar from '../components/BookStatusBar';
import BookSignInModal from '../components/BookSignInModal';
import BookAgentCards from '../components/BookAgentCards';
import BookSpendFeed from '../components/BookSpendFeed';
import BookDetailDrawer from '../components/BookDetailDrawer';
import BookAgentTree from '../components/BookAgentTree';
import BookActionBar from '../components/BookActionBar';
import {
  BOOK_SESSION_EVENT,
  clearBookCredentials,
  loadBookCredentials,
  resolveBookCredentials,
  saveBookCredentials,
} from '../lib/bookStorage';
import { bookCredentialsReady } from '../lib/bookStorageCore.mjs';
import { BOOK_OPEN_COPY } from '../lib/weeklyBook.mjs';
import { fetchAcceptanceView } from '../lib/bookPhase2.mjs';
import { bookReviewControlsEnabled } from '../lib/bookReviewSwitch.mjs';
import { bookWebhookPanelSurface } from '../lib/bookWebhookSwitch.mjs';
import BookWebhookPanel from '../components/BookWebhookPanel';
import { doubleChargeAlerts, doubleChargeIds, type BookCapContext } from '../lib/bookSeller.mjs';
import BookSellerLine from '../components/BookSellerLine';
import { buildAccountantPack, receiptShareUrl } from '../lib/accountantPack.mjs';
import { LIVE_RECEIPT_TASK_ID } from '../lib/liveReceiptSpecimen';
import { buildAgentTree, rowHasLineage } from '../lib/agentTree.mjs';
import {
  killSwitchAfterPause,
  nextPolicyGeneration,
  pauseFailureMessage,
  shouldApplyPolicyLoad,
  shouldApplyPolicyRead,
} from '../lib/bookPolicyControl.mjs';
import {
  SAMPLE_AGENTS,
  SAMPLE_PACK_NOTE,
  SAMPLE_ROOT_CAP_ATOMIC,
  SAMPLE_TREASURY_NOTE,
  sampleReceiptUrl,
  applySampleAgentState,
  compactWhen,
  exceptionAlerts,
  filterEntriesByPeriod,
  liveEntriesToTreasuryRows,
  railsInEntries,
  remainingAtomic,
  sampleAccountantBook,
  sampleAgentRollup,
  sampleTreasuryEntries,
  withoutLiveSample,
  sparklineBuckets,
  spendPct,
  sumSpendAtomic,
  verifiedCoverage,
  type SampleAgent,
  type TreasuryRow,
} from '../lib/sampleTreasury.mjs';
import { SIDECAR_UNAVAILABLE, isSidecarReportedRow, mergeLiveBookRows, reportedSidecarTotalLabel } from '../lib/bookSidecar.mjs';

type LoadState = 'idle' | 'loading' | 'ready' | 'error';
type TreasuryTab = 'overview' | 'rows' | 'tree';

const MODEL_COLORS = ['#00d4ff', '#8b5cf6', '#22c55e', '#f59e0b', '#ec4899', '#14b8a6'];

function errorCopy(error: BookFetchError): { title: string; body: string } {
  if (error === 'unauth') {
    return {
      title: 'Possession required',
      body: 'Add your agent session from POST /v1/agents/register. API keys and demo keys are not possession.',
    };
  }
  if (error === 'forbidden') {
    return {
      title: 'Wrong possession or unknown agent',
      body: 'The session does not match this agent_id, or the agent does not exist. There is no public index. Check both values from your register response.',
    };
  }
  return {
    title: 'Could not reach the gateway',
    body: 'Network or parse error talking to the book API. Retry when online.',
  };
}

function budgetPct(spent: string, cap: string | null): number {
  if (!cap) return 0;
  try {
    const s = BigInt(spent);
    const c = BigInt(cap);
    if (c <= 0n) return 0;
    const pct = Number((s * 10000n) / c) / 100;
    return Math.min(100, Math.max(0, pct));
  } catch {
    return 0;
  }
}

function CopyVerifyButton({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard blocked */
    }
  };

  return (
    <button type="button" className="btn btn-secondary btn-sm book-copy-verify" onClick={() => void handleCopy()}>
      {copied ? 'Copied!' : 'Copy link'}
    </button>
  );
}

function tabFromView(view: string | null): TreasuryTab {
  if (view === 'rows') return 'rows';
  if (view === 'tree') return 'tree';
  return 'overview';
}

function downloadZip(bytes: Uint8Array, filename: string) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function Book() {
  return <PrincipalBook active />;
}

function PrincipalBook({ active }: { active: boolean }) {
  const config = getHostConfig();
  const productName = config.name;
  const apiHost = getApiHost();
  const apiV1 = getApiV1();
  const [searchParams, setSearchParams] = useSearchParams();
  const sessionStrippedRef = useRef(false);
  const autoLoadKeyRef = useRef<string | null>(null);
  const policyReadyRef = useRef(false);
  const savedCredentialHintRef = useRef<string | null>(null);
  const sessionStripKeepsHintRef = useRef(false);
  const bookRef = useRef<AgentBookResponse | null>(null);

  const [agentIdInput, setAgentIdInput] = useState('');
  const [sessionInput, setSessionInput] = useState('');
  const [showSession, setShowSession] = useState(false);
  const [signInOpen, setSignInOpen] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>('idle');
  const [credentialHint, setCredentialHint] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<BookFetchError | null>(null);
  const [book, setBook] = useState<AgentBookResponse | null>(null);
  const [budgetDraft, setBudgetDraft] = useState('');
  const [budgetSaving, setBudgetSaving] = useState(false);
  const [budgetMessage, setBudgetMessage] = useState<string | null>(null);
  const [policy, setPolicy] = useState<BookPolicy | null>(null);
  const [policyMessage, setPolicyMessage] = useState<string | null>(null);
  const [policySaving, setPolicySaving] = useState(false);
  const [killSwitch, setKillSwitch] = useState(false);
  const [dailyCapDraft, setDailyCapDraft] = useState('');
  const [hourlyCapDraft, setHourlyCapDraft] = useState('');
  const [modelAllowlistDraft, setModelAllowlistDraft] = useState('');
  const [tier2AboveDraft, setTier2AboveDraft] = useState('');
  const [requirePaymentRef, setRequirePaymentRef] = useState(false);
  const [approvalTtlDraft, setApprovalTtlDraft] = useState('');
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [windowPreset, setWindowPreset] = useState<BookWindowPreset>('7d');
  const [loadedPreset, setLoadedPreset] = useState<BookWindowPreset | null>('7d');
  const [windowError, setWindowError] = useState<string | null>(null);
  const [sampleAgents, setSampleAgents] = useState<SampleAgent[]>(() => SAMPLE_AGENTS.map((agent) => ({ ...agent })));
  const [showSampleOnEmpty, setShowSampleOnEmpty] = useState(false);
  const [selectedRow, setSelectedRow] = useState<TreasuryRow | null>(null);
  const [acceptanceView, setAcceptanceView] = useState<{
    available: true;
    acceptance_summary: unknown;
    acceptance_rows: unknown[];
    finalized_block: unknown;
  } | null>(null);
  const [reviewUnavailable, setReviewUnavailable] = useState(false);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewSettled, setReviewSettled] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const acceptanceGen = useRef(0);
  const acceptanceKeyRef = useRef('');
  const windowPresetRef = useRef(windowPreset);
  windowPresetRef.current = windowPreset;
  const sampleNow = useMemo(() => Date.now(), []);
  const tab = tabFromView(searchParams.get('view'));
  const [sessionEpoch, setSessionEpoch] = useState(0);

  useEffect(() => {
    if (!active) return;
    document.title = `Principal book spend dashboard | ${productName}`;
  }, [active, productName]);

  useEffect(() => {
    const sync = () => setSessionEpoch((value) => value + 1);
    window.addEventListener(BOOK_SESSION_EVENT, sync);
    return () => window.removeEventListener(BOOK_SESSION_EVENT, sync);
  }, []);

  const policyReadGen = useRef(0);
  const policyWriteGen = useRef(0);
  const loadPolicy = useCallback(async (agentId: number, session: string) => {
    const readGen = nextPolicyGeneration(policyReadGen.current);
    policyReadGen.current = readGen;
    const writeGen = policyWriteGen.current;
    const result = await fetchBookPolicy(apiV1, { agentId, session });
    if (!shouldApplyPolicyRead(policyReadGen.current, readGen, policyWriteGen.current, writeGen)) return;
    if (!result.ok) return;
    const p = result.data.policy;
    setPolicy(p);
    setKillSwitch(!!p?.kill_switch);
    setDailyCapDraft(p?.daily_cap?.limit ? formatUsdc(p.daily_cap.limit) : '');
    setHourlyCapDraft(p?.hourly_cap?.limit ? formatUsdc(p.hourly_cap.limit) : '');
    setModelAllowlistDraft(p?.model_allowlist?.join(', ') || '');
    setTier2AboveDraft(p?.tier2_above?.threshold ? formatUsdc(p.tier2_above.threshold) : '');
    setRequirePaymentRef(!!p?.require_payment_ref);
    setApprovalTtlDraft(p?.approval_ttl?.seconds != null ? String(p.approval_ttl.seconds) : '');
  }, [apiV1]);

  useEffect(() => {
    const saved = loadBookCredentials();
    const resolved = resolveBookCredentials(
      { agentId: searchParams.get('agent_id'), session: searchParams.get('session') },
      saved,
    );
    setAgentIdInput(resolved.agentId);
    setSessionInput(resolved.session);

    if (resolved.sessionFromUrl && !sessionStrippedRef.current) {
      sessionStrippedRef.current = true;
      sessionStripKeepsHintRef.current = true;
      const next = new URLSearchParams(searchParams);
      next.delete('session');
      setSearchParams(next, { replace: true });
    }

    const id = Number(resolved.agentId.trim());
    const session = resolved.session.trim();
    const loadKey = `${id}:${session}`;
    if (!resolved.agentId.trim() || !session) {
      const keepHint = sessionStripKeepsHintRef.current && Boolean(savedCredentialHintRef.current);
      sessionStripKeepsHintRef.current = false;
      if (!keepHint) {
        savedCredentialHintRef.current = null;
        setCredentialHint(null);
      }
      if (autoLoadKeyRef.current) {
        autoLoadKeyRef.current = null;
        policyReadyRef.current = false;
        loadGen.current += 1;
        setBook(null);
        setLoadState('idle');
        setFetchError(null);
        setWindowError(null);
        setPolicy(null);
        setKillSwitch(false);
        setSelectedRow(null);
        setAgentIdInput('');
        setSessionInput('');
      }
      return;
    }
    if (!resolved.sessionFromUrl) {
      sessionStripKeepsHintRef.current = false;
    }
    if (!bookCredentialsReady(resolved.agentId, session)) {
      autoLoadKeyRef.current = null;
      setLoadState('idle');
      setBook(null);
      setFetchError(null);
      savedCredentialHintRef.current = 'Enter a valid agent ID from your first paid call.';
      setCredentialHint(savedCredentialHintRef.current);
      return;
    }
    if (autoLoadKeyRef.current !== loadKey) {
      autoLoadKeyRef.current = loadKey;
      policyReadyRef.current = false;
      savedCredentialHintRef.current = null;
      void (async () => {
        const gen = ++loadGen.current;
        setLoadState('loading');
        setFetchError(null);
        setCredentialHint(null);
        setPolicy(null);
        setKillSwitch(false);
        const range = bookWindowQuery(windowPresetRef.current);
        const result = await fetchAgentBook(apiV1, {
          agentId: id,
          session,
          limit: 50,
          from: range.from,
          to: range.to,
        });
        if (gen !== loadGen.current) return;
        if (!result.ok) {
          setBook(null);
          setFetchError(result.error);
          setLoadState('error');
          setSignInOpen(true);
          return;
        }
        saveBookCredentials({ agentId: String(id), session });
        setBook(result.data);
        setLoadedPreset(windowPresetRef.current);
        setLoadState('ready');
        setSignInOpen(false);
        if (result.data.cap != null) {
          setBudgetDraft(formatUsdc(result.data.cap));
        }
        policyReadyRef.current = true;
        void loadPolicy(id, session);
      })();
    }
  }, [apiV1, loadPolicy, searchParams, sessionEpoch, setSearchParams]);

  const loadGen = useRef(0);
  const loadBook = useCallback(async (opts?: { budget?: string | null; quiet?: boolean }) => {
    const agentId = Number(agentIdInput.trim());
    const session = sessionInput.trim();
    if (!Number.isInteger(agentId) || agentId < 1 || !session) {
      setLoadState('idle');
      setBook(null);
      setFetchError(null);
      if (!session.trim()) {
        setCredentialHint('Paste the book key from your first paid call.');
      } else if (!Number.isInteger(agentId) || agentId < 1) {
        setCredentialHint('Enter a valid agent ID from your first paid call.');
      } else {
        setCredentialHint('Enter your agent ID and book key to open the book.');
      }
      return;
    }

    setCredentialHint(null);
    savedCredentialHintRef.current = null;
    const gen = ++loadGen.current;
    if (!opts?.quiet) {
      setLoadState('loading');
      policyReadyRef.current = false;
      if (bookRef.current?.agent_id !== agentId) {
        setPolicy(null);
        setKillSwitch(false);
      }
    }
    setFetchError(null);
    if (!opts?.quiet) setBudgetMessage(null);

    const range = bookWindowQuery(windowPreset);
    const result = await fetchAgentBook(apiV1, {
      agentId,
      session,
      limit: 50,
      from: range.from,
      to: range.to,
      ...(opts && Object.prototype.hasOwnProperty.call(opts, 'budget') ? { budget: opts.budget } : {}),
    });

    if (gen !== loadGen.current) return;

    if (!result.ok) {
      if (opts?.quiet) {
        if (loadStateRef.current === 'loading') {
          setBook(null);
          setPolicy(null);
          setKillSwitch(false);
          setFetchError(result.error);
          setLoadState('error');
          setSignInOpen(true);
          return;
        }
        setWindowError(errorCopy(result.error).body);
        return;
      }
      setBook(null);
      setPolicy(null);
      setKillSwitch(false);
      setFetchError(result.error);
      setLoadState('error');
      setSignInOpen(true);
      return;
    }

    autoLoadKeyRef.current = `${agentId}:${session}`;
    saveBookCredentials({ agentId: String(agentId), session });
    setBook(result.data);
    setLoadedPreset(windowPreset);
    setWindowError(null);
    setLoadState('ready');
    setSignInOpen(false);
    if (opts?.quiet && policyReadyRef.current) return;
    if (result.data.cap != null) {
      setBudgetDraft(formatUsdc(result.data.cap));
    } else {
      setBudgetDraft('');
    }
    policyReadyRef.current = true;
    void loadPolicy(agentId, session);
  }, [agentIdInput, apiV1, loadPolicy, sessionInput, windowPreset]);

  const reloadBook = useCallback(() => {
    void loadBook();
  }, [loadBook]);

  const loadBookRef = useRef(loadBook);
  loadBookRef.current = loadBook;
  bookRef.current = book;
  const loadStateRef = useRef(loadState);
  loadStateRef.current = loadState;
  const skipWindowFetch = useRef(true);
  useEffect(() => {
    if (skipWindowFetch.current) {
      skipWindowFetch.current = false;
      return;
    }
    void loadBookRef.current({ quiet: true });
  }, [windowPreset]);

  const burnRate = useMemo(
    () => (book ? computeBurnRate(book.entries, 24) : null),
    [book],
  );
  const modelMix = useMemo(
    () => (book ? computeModelMix(book.entries) : []),
    [book],
  );
  const spentPct = book ? budgetPct(book.spent, book.cap) : 0;
  const windowRange = bookWindowQuery(windowPreset);
  const summaryCurrent = loadedPreset === windowPreset;
  const kpiSummary = book && summaryCurrent
    ? (book.summary ?? computeBookSummary(book.entries))
    : null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void loadBook();
  };

  const handleSetBudget = async (clear: boolean, atomic?: string) => {
    const agentId = Number(agentIdInput.trim());
    const session = sessionInput.trim();
    if (!Number.isInteger(agentId) || agentId < 1 || !session) return;

    let budget: string | null;
    if (clear) {
      budget = null;
    } else {
      const parsed = atomic ?? parseUsdcInput(budgetDraft);
      if (parsed == null) {
        setBudgetMessage('Enter a valid USDC amount (up to 6 decimals), or clear for unlimited.');
        return;
      }
      budget = parsed;
    }

    const gen = ++loadGen.current;
    setBudgetSaving(true);
    setBudgetMessage(null);
    const range = bookWindowQuery(windowPreset);
    const result = await fetchAgentBook(apiV1, {
      agentId,
      session,
      limit: 50,
      budget,
      from: range.from,
      to: range.to,
    });
    if (gen !== loadGen.current) {
      setBudgetSaving(false);
      return;
    }
    setBudgetSaving(false);

    if (!result.ok) {
      setBudgetMessage(errorCopy(result.error).body);
      return;
    }
    setBook(result.data);
    setLoadedPreset(windowPreset);
    setBudgetMessage(clear ? 'Budget cleared. Unlimited ceiling.' : 'Budget updated.');
    if (result.data.cap != null) {
      setBudgetDraft(formatUsdc(result.data.cap));
    } else {
      setBudgetDraft('');
    }
  };

  const handleSavePolicy = async () => {
    const agentId = Number(agentIdInput.trim());
    const session = sessionInput.trim();
    if (!Number.isInteger(agentId) || agentId < 1 || !session) return;

    setPolicySaving(true);
    setPolicyMessage(null);

    const updates: Array<{ type: PolicyType; value: unknown }> = [
      { type: 'kill_switch', value: killSwitch },
      { type: 'require_payment_ref', value: requirePaymentRef },
    ];

    const dailyParsed = dailyCapDraft.trim() ? parseUsdcInput(dailyCapDraft) : null;
    if (dailyCapDraft.trim() && dailyParsed == null) {
      setPolicySaving(false);
      setPolicyMessage('Daily cap: enter a valid USDC amount or leave empty to clear.');
      return;
    }
    updates.push({ type: 'daily_cap', value: dailyParsed });

    const hourlyParsed = hourlyCapDraft.trim() ? parseUsdcInput(hourlyCapDraft) : null;
    if (hourlyCapDraft.trim() && hourlyParsed == null) {
      setPolicySaving(false);
      setPolicyMessage('Hourly cap: enter a valid USDC amount or leave empty to clear.');
      return;
    }
    updates.push({ type: 'hourly_cap', value: hourlyParsed });

    const allowlist = modelAllowlistDraft.trim()
      ? modelAllowlistDraft.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean)
      : null;
    updates.push({ type: 'model_allowlist', value: allowlist });

    const tier2Parsed = tier2AboveDraft.trim() ? parseUsdcInput(tier2AboveDraft) : null;
    if (tier2AboveDraft.trim() && tier2Parsed == null) {
      setPolicySaving(false);
      setPolicyMessage('Tier-2 threshold: enter a valid USDC amount or leave empty to clear.');
      return;
    }
    updates.push({ type: 'tier2_above', value: tier2Parsed });

    const ttlTrim = approvalTtlDraft.trim();
    let approvalTtlValue: number | null = null;
    if (ttlTrim) {
      const parsed = Number(ttlTrim);
      if (!Number.isFinite(parsed) || parsed < 60 || parsed > 604800) {
        setPolicySaving(false);
        setPolicyMessage('Approval TTL: enter seconds between 60 and 604800, or leave empty to clear.');
        return;
      }
      approvalTtlValue = Math.floor(parsed);
    }
    updates.push({ type: 'approval_ttl', value: approvalTtlValue });

    for (const u of updates) {
      const result = await setBookPolicy(apiV1, { agentId, session, policyType: u.type, value: u.value });
      if (!result.ok) {
        setPolicySaving(false);
        setPolicyMessage(result.message || errorCopy(result.error).body);
        return;
      }
      setPolicy(result.data.policy);
      if (u.type === 'kill_switch') {
        policyWriteGen.current = nextPolicyGeneration(policyWriteGen.current);
        policyReadGen.current = nextPolicyGeneration(policyReadGen.current);
        setKillSwitch(!!result.data.policy?.kill_switch);
      }
    }

    setPolicySaving(false);
    setPolicyMessage('Policy saved.');
  };

  const handleExport = async (format: 'csv' | 'json' | 'html', windowed = false) => {
    const agentId = Number(agentIdInput.trim());
    const session = sessionInput.trim();
    if (!Number.isInteger(agentId) || agentId < 1 || !session) return;

    setExportMessage(null);
    const bounds = bookExportBounds(windowed, windowPreset);
    const result = await fetchBookExport(apiV1, {
      agentId,
      session,
      format,
      limit: 200,
      from: bounds.from,
      to: bounds.to,
    });
    if (!result.ok) {
      setExportMessage(errorCopy(result.error).body);
      return;
    }

    if (format === 'html') {
      const text = await result.blob.text();
      const w = window.open('', '_blank');
      if (w) {
        w.document.write(text);
        w.document.close();
      }
      setExportMessage('Audit pack opened. Use Print to PDF in your browser.');
      return;
    }

    const url = URL.createObjectURL(result.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = result.filename || `chit402-book-${agentId}.${format}`;
    a.click();
    URL.revokeObjectURL(url);
    setExportMessage(format === 'csv' ? 'CSV downloaded.' : 'JSON audit pack downloaded.');
  };

  const liveReady = loadState === 'ready' && book != null;
  const liveLoading = bookCredentialsReady(agentIdInput, sessionInput) && (loadState === 'loading' || loadState === 'idle');
  useEffect(() => {
    if (!liveReady) setLoadedPreset(windowPreset);
  }, [liveReady, windowPreset]);
  const liveSidecarCount = Array.isArray(book?.sidecar_rows) ? book.sidecar_rows.length : 0;
  const liveBookEmpty = liveReady
    && book.entries.length === 0
    && liveSidecarCount === 0
    && book.sidecar_status !== 'unavailable'
    && (book.coverage?.filtered_out_count ?? 0) === 0
    && (book.totals?.count ?? 0) === 0;
  const liveEmpty = liveReady
    && book.entries.length === 0
    && liveSidecarCount === 0
    && book.sidecar_status !== 'unavailable';
  const sampleMode = loadState !== 'error' && ((!liveReady && !liveLoading) || (liveBookEmpty && showSampleOnEmpty));
  const sampleRows = useMemo(() => sampleTreasuryEntries(sampleNow), [sampleNow]);
  const liveRows = useMemo(
    () => (book
      ? mergeLiveBookRows(
        liveEntriesToTreasuryRows(book.entries, book.agent_id),
        book.sidecar_rows,
        book.agent_id,
      ) as unknown as TreasuryRow[]
      : []),
    [book],
  );
  const reportedSidecarLabel = !sampleMode && book
    ? reportedSidecarTotalLabel(book.totals_by_trust?.reported_sidecar_total, book.sidecar_rows)
    : '';
  const sidecarUnavailable = !sampleMode && book?.sidecar_status === 'unavailable';
  const sourceRows = sampleMode ? sampleRows : liveRows;
  const visibleRows = useMemo(
    () => (sampleMode
      ? filterEntriesByPeriod(sourceRows, windowPreset, sampleNow)
      : sourceRows),
    [sourceRows, windowPreset, sampleMode, sampleNow],
  );
  const paymentRows = useMemo(
    () => (sampleMode ? visibleRows : visibleRows.filter((row) => !isSidecarReportedRow(row))),
    [sampleMode, visibleRows],
  );
  const sampleRollup = useMemo(
    () => sampleAgentRollup(sampleAgents, sampleRows),
    [sampleAgents, sampleRows],
  );
  const sampleSpend = sumSpendAtomic(visibleRows);
  const sampleCapSpend = sumSpendAtomic(sampleRows);
  const sampleCoverage = verifiedCoverage(visibleRows);
  const sampleSummary = {
    spend_atomic: sampleSpend,
    payments: visibleRows.length,
    vendors_paid: new Set(visibleRows.map((row) => row.payee || row.agent_id).filter(Boolean)).size,
    receipts: sampleCoverage.receipts,
    receipts_verified: sampleCoverage.verified,
    verified_percent: sampleCoverage.percent,
  };
  const liveAgentCards = book ? [{
    id: String(book.agent_id),
    name: `Agent ${book.agent_id}`,
    agentId: String(book.agent_id),
    rail: book.entries[0]?.payment?.rail || 'usdc',
    spentAtomic: book.spent,
    capAtomic: book.cap || '0',
    paused: !!policy?.kill_switch,
    status: policy?.kill_switch ? 'Paused' : spendPct(book.spent, book.cap) >= 85 ? 'Near cap' : 'Active',
    pct: spendPct(book.spent, book.cap),
  }] : [];
  const agentCards = sampleMode ? sampleRollup.map((agent) => ({
    id: agent.id,
    name: agent.name,
    agentId: agent.agentId,
    rail: agent.rail,
    spentAtomic: agent.spentAtomic,
    capAtomic: agent.capAtomic,
    paused: agent.paused,
    status: agent.status,
    pct: agent.pct,
  })) : liveAgentCards;
  const tree = useMemo(
    () => buildAgentTree(paymentRows, {
      rootName: 'Root Budget',
      rootCap: sampleMode ? SAMPLE_ROOT_CAP_ATOMIC : book?.cap || undefined,
      agentId: sampleMode ? null : book?.agent_id,
      forceFlat: !sampleMode && !paymentRows.some((row) => rowHasLineage(row)),
    }),
    [paymentRows, sampleMode, book],
  );
  const kpiSummaryShown = sampleMode ? sampleSummary : kpiSummary;
  const remainingShown = sampleMode
    ? remainingAtomic(sampleCapSpend, SAMPLE_ROOT_CAP_ATOMIC)
    : book?.remaining ?? null;
  const capShown = sampleMode ? SAMPLE_ROOT_CAP_ATOMIC : book?.cap ?? null;
  const remainingPctShown = sampleMode
    ? spendPct(remainingShown || '0', SAMPLE_ROOT_CAP_ATOMIC)
    : book?.cap
      ? spendPct(book.remaining || '0', book.cap)
      : 0;
  const spark = sparklineBuckets(paymentRows, windowPreset, sampleMode ? sampleNow : Date.now());
  const rails = railsInEntries(paymentRows);
  const chargeAlerts = useMemo(() => doubleChargeAlerts(visibleRows), [visibleRows]);
  const rawDoubleChargeIds = useMemo(
    () => doubleChargeIds(book?.entries),
    [book?.entries],
  );
  const alerts = [
    ...exceptionAlerts({
      agents: agentCards,
      entries: visibleRows,
    }),
    ...chargeAlerts,
  ];
  const capContext: BookCapContext = {
    dailyCapAtomic: sampleMode ? null : policy?.daily_cap?.limit || null,
    hourlyCapAtomic: sampleMode ? null : policy?.hourly_cap?.limit || null,
    bookCapAtomic: sampleMode ? SAMPLE_ROOT_CAP_ATOMIC : book?.cap ?? null,
    agentCaps: sampleMode
      ? Object.fromEntries(sampleAgents.map((agent) => [agent.id, agent.capAtomic]))
      : null,
  };
  const shareUrl = typeof window !== 'undefined'
    ? `${window.location.origin}/book${liveReady && book ? `?agent_id=${book.agent_id}` : ''}`
    : '/book';
  const shareLabel = sampleMode ? 'Copy sample link' : 'Copy book link';
  const shareHint = sampleMode
    ? 'Copies the sample treasury link. It does not open a private live book.'
    : 'Copies this book link. The recipient still needs the book key to open a live book.';

  const closeSignIn = () => {
    setSignInOpen(false);
    if (loadState === 'error') {
      clearBookCredentials();
      autoLoadKeyRef.current = null;
      policyReadyRef.current = false;
      savedCredentialHintRef.current = null;
      loadGen.current += 1;
      setFetchError(null);
      setWindowError(null);
      setCredentialHint(null);
      setPolicy(null);
      setKillSwitch(false);
      setLoadState('idle');
      setAgentIdInput('');
      setSessionInput('');
      return;
    }
    setCredentialHint(savedCredentialHintRef.current);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (selectedRow) setSelectedRow(null);
      else if (signInOpen) closeSignIn();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedRow, signInOpen, loadState]);

  const setTab = (next: TreasuryTab) => {
    const params = new URLSearchParams(searchParams);
    if (next === 'overview') params.delete('view');
    else params.set('view', next);
    setSearchParams(params, { replace: true });
  };

  const loadAcceptance = useCallback(async () => {
    const gen = ++acceptanceGen.current;
    const agentId = Number(agentIdInput.trim());
    const session = sessionInput.trim();
    const key = `${agentId}:${session}`;
    if (!bookReviewControlsEnabled()) {
      if (gen !== acceptanceGen.current) return;
      acceptanceKeyRef.current = '';
      setAcceptanceView(null);
      setReviewUnavailable(false);
      setReviewLoading(false);
      setReviewSettled(false);
      setReviewError(null);
      return;
    }
    if (!liveReady || !Number.isInteger(agentId) || agentId < 1 || !session) {
      if (gen !== acceptanceGen.current) return;
      acceptanceKeyRef.current = '';
      setAcceptanceView(null);
      setReviewUnavailable(false);
      setReviewLoading(false);
      setReviewSettled(false);
      setReviewError(null);
      return;
    }
    if (acceptanceKeyRef.current !== key) {
      acceptanceKeyRef.current = key;
      setAcceptanceView(null);
      setReviewUnavailable(false);
      setReviewSettled(false);
      setReviewError(null);
    }
    setReviewLoading(true);
    const result = await fetchAcceptanceView(apiV1, { agentId, session });
    if (gen !== acceptanceGen.current) return;
    if (!result.ok) {
      if (result.unavailable) {
        setAcceptanceView(null);
        setReviewUnavailable(true);
        setReviewError(null);
      } else {
        setReviewUnavailable(false);
        setReviewError(result.message);
      }
      setReviewSettled(true);
      setReviewLoading(false);
      return;
    }
    setAcceptanceView(result.data);
    setReviewUnavailable(false);
    setReviewError(null);
    setReviewSettled(true);
    setReviewLoading(false);
  }, [agentIdInput, apiV1, liveReady, sessionInput]);

  useEffect(() => {
    void loadAcceptance();
  }, [loadAcceptance]);

  const handleAccountantPack = () => {
    if (sampleMode) {
      if (liveLoading) return;
      const packBook = sampleAccountantBook(visibleRows, sampleNow);
      const zip = buildAccountantPack(packBook, {
        apiHost,
        summaryLine: SAMPLE_PACK_NOTE,
        receiptUrlFor: (taskId) => sampleReceiptUrl(taskId, apiHost),
      });
      downloadZip(zip, 'chit402-sample-accountant-pack.zip');
      setExportMessage('Sample Accountant Pack downloaded.');
      return;
    }
    if (!book) return;
    const zip = buildAccountantPack(book, {
      apiHost,
      summaryLine: 'Live book export.',
      forbiddenSecrets: [sessionInput.trim()],
    });
    downloadZip(zip, `chit402-accountant-pack-${book.agent_id}.zip`);
    setExportMessage('Accountant Pack downloaded.');
  };

  const openRowByTask = (taskId: string) => {
    const row = visibleRows.find((item) => item.task_id === taskId) || sourceRows.find((item) => item.task_id === taskId);
    if (row) setSelectedRow(row);
  };

  return (
    <div className="page docs-page book-dashboard book-treasury">
      <div className="container">
        <BookStatusBar
          sample={sampleMode}
          signedIn={liveReady}
          loading={liveLoading}
          agentId={book ? String(book.agent_id) : agentIdInput.trim()}
          onConnect={() => setSignInOpen(true)}
          onDisconnect={() => {
            clearBookCredentials();
            setAgentIdInput('');
            setSessionInput('');
            setBook(null);
            setLoadState('idle');
            setFetchError(null);
            setCredentialHint(null);
            setShowSampleOnEmpty(false);
            setSelectedRow(null);
            setPolicy(null);
            setKillSwitch(false);
            setDailyCapDraft('');
            setHourlyCapDraft('');
            setModelAllowlistDraft('');
            setTier2AboveDraft('');
            setRequirePaymentRef(false);
            setApprovalTtlDraft('');
            setBudgetDraft('');
            setPolicyMessage(null);
            policyWriteGen.current = nextPolicyGeneration(policyWriteGen.current);
            policyReadGen.current = nextPolicyGeneration(policyReadGen.current);
            autoLoadKeyRef.current = null;
            policyReadyRef.current = false;
            savedCredentialHintRef.current = null;
            setWindowError(null);
            loadGen.current += 1;
            acceptanceGen.current += 1;
            acceptanceKeyRef.current = '';
            setAcceptanceView(null);
            setReviewUnavailable(false);
            setReviewLoading(false);
            setReviewSettled(false);
            setReviewError(null);
          }}
          showSampleToggle={liveBookEmpty}
          sampleOn={showSampleOnEmpty}
          onToggleSample={() => setShowSampleOnEmpty((value) => !value)}
        />

        <BookSignInModal
          open={signInOpen}
          agentId={agentIdInput}
          bookKey={sessionInput}
          showKey={showSession}
          hint={credentialHint}
          error={fetchError ? `${errorCopy(fetchError).title}. ${errorCopy(fetchError).body}` : null}
          loading={loadState === 'loading'}
          onAgentId={(value) => {
            setAgentIdInput(value);
            savedCredentialHintRef.current = null;
            setCredentialHint(null);
            setFetchError(null);
          }}
          onBookKey={(value) => {
            setSessionInput(value);
            savedCredentialHintRef.current = null;
            setCredentialHint(null);
            setFetchError(null);
          }}
          onToggleShow={() => setShowSession((value) => !value)}
          onSubmit={handleSubmit}
          onClose={closeSignIn}
        />

        <header className="page-header">
          <span className="docs-kicker">Principal book</span>
          <h1>Who paid which call</h1>
          <p>
            {sampleMode ? SAMPLE_TREASURY_NOTE : BOOK_OPEN_COPY}{' '}
            Open a row for the receipt, the agent lineage, and proof details.
          </p>
        </header>

        <div className="book-view-tabs" role="tablist" aria-label="Book views">
          <button type="button" role="tab" aria-selected={tab === 'overview'} onClick={() => setTab('overview')}>Overview</button>
          <button type="button" role="tab" aria-selected={tab === 'rows'} onClick={() => setTab('rows')}>All spend</button>
          <button type="button" role="tab" aria-selected={tab === 'tree'} onClick={() => setTab('tree')}>Agent tree</button>
        </div>

        {loadState === 'error' && fetchError && !sampleMode && (
          <section className="card book-state-card">
            <span className="badge badge-orange">{fetchError === 'forbidden' ? '403' : fetchError === 'unauth' ? '401' : 'Error'}</span>
            <h3 style={{ marginTop: '0.75rem' }}>{errorCopy(fetchError).title}</h3>
            <p style={{ color: 'var(--text-secondary)', marginTop: '0.5rem', maxWidth: '36rem' }}>
              {errorCopy(fetchError).body}
            </p>
          </section>
        )}

        {credentialHint && !signInOpen ? (
          <p className="book-empty-teach" role="alert">{credentialHint}</p>
        ) : null}

        {loadState === 'loading' && (
          <p className="book-empty-teach">Loading your live book.</p>
        )}

        <BookActionBar
          alerts={alerts}
          onDownload={handleAccountantPack}
          shareUrl={shareUrl}
          shareLabel={shareLabel}
          shareHint={shareHint}
          downloadDisabled={liveLoading}
        />
        {exportMessage ? (
          <p className="book-empty-teach">{exportMessage}</p>
        ) : null}

        {bookWebhookPanelSurface({ live: liveReady && !sampleMode, sampleOnly: sampleMode }).showPanel && book ? (
          <BookWebhookPanel
            apiV1={apiV1}
            agentId={book.agent_id}
            session={sessionInput.trim()}
          />
        ) : null}

        <BookKpiStrip
          summary={kpiSummaryShown}
          pending={!summaryCurrent}
          windowLabel={windowPreset === '24h' ? 'Today' : windowRange.label}
          preset={windowPreset}
          onPreset={setWindowPreset}
          remainingAtomic={remainingShown}
          capAtomic={capShown}
          remainingPct={remainingPctShown}
          agentCount={agentCards.filter((agent) => agent.status !== 'Paused').length}
          rails={rails.length ? rails : (sampleMode ? ['Base', 'Solana', 'Stripe / Cards'] : [])}
          sparkline={spark}
        />
        {reportedSidecarLabel ? (
          <p className="book-sidecar-total" role="status">{reportedSidecarLabel}</p>
        ) : null}
        {sidecarUnavailable ? (
          <p className="book-sidecar-unavailable" role="status">{SIDECAR_UNAVAILABLE}</p>
        ) : null}
        {windowError && (
          <p className="book-empty-teach" role="alert">{windowError}</p>
        )}

        {(tab === 'overview' || tab === 'rows') && (
          <BookAgentCards
            agents={agentCards}
            interactive
            liveNote={sampleMode ? null : 'Live cap writes use the existing book budget. Pause writes the existing kill switch.'}
            onCap={(id, capAtomic) => {
              if (sampleMode) {
                setSampleAgents((agents) => applySampleAgentState(agents, { id, capAtomic }));
                return;
              }
              setBudgetDraft(formatUsdc(capAtomic));
              void handleSetBudget(false, capAtomic);
            }}
            onPause={(id, paused) => {
              if (sampleMode) {
                setSampleAgents((agents) => applySampleAgentState(agents, { id, paused }));
                return;
              }
              const agentId = Number(agentIdInput.trim());
              const session = sessionInput.trim();
              if (!Number.isInteger(agentId) || agentId < 1 || !session) return;
              const previous = killSwitch;
              const pauseGen = nextPolicyGeneration(policyWriteGen.current);
              policyWriteGen.current = pauseGen;
              policyReadGen.current = nextPolicyGeneration(policyReadGen.current);
              void setBookPolicy(apiV1, { agentId, session, policyType: 'kill_switch', value: paused }).then((result) => {
                if (!shouldApplyPolicyLoad(policyWriteGen.current, pauseGen)) return;
                const next = killSwitchAfterPause({ previous, requested: paused, ok: result.ok });
                setKillSwitch(next);
                if (!result.ok) {
                  setPolicyMessage(pauseFailureMessage(result.message));
                  return;
                }
                setPolicy(result.data.policy);
                setPolicyMessage(null);
                policyReadGen.current = nextPolicyGeneration(policyReadGen.current);
              }).catch(() => {
                if (!shouldApplyPolicyLoad(policyWriteGen.current, pauseGen)) return;
                setKillSwitch(previous);
                setPolicyMessage(pauseFailureMessage(''));
              });
            }}
          />
        )}
        {policyMessage && !sampleMode ? (
          <p className="book-empty-teach" role="alert">{policyMessage}</p>
        ) : null}

        {tab === 'tree' ? (
          <BookAgentTree tree={tree} onInspect={openRowByTask} />
        ) : (
          <section className="card book-feed-card">
            <div className="book-section-head">
              <h3>{tab === 'rows' ? 'All spend' : 'Recent spend'}</h3>
              {liveReady && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleExport('csv', true)}>
                  Export CSV
                </button>
              )}
            </div>
            {liveEmpty && !showSampleOnEmpty ? (
              (book?.coverage?.filtered_out_count ?? 0) > 0 ? (
                <p className="book-empty-teach">
                  No receipts in {windowRange.label.toLowerCase()}. Widen the window, or make a paid call. It shows up here with its receipt and a verify link.{' '}
                  <Link to="/docs/chit-in-15-lines">Quickstart</Link>
                </p>
              ) : (
                <p className="book-empty-teach">
                  Your first paid call shows up here with its receipt and a verify link.{' '}
                  <Link to="/docs/chit-in-15-lines">Quickstart</Link>
                </p>
              )
            ) : (
              <BookSpendFeed
                rows={visibleRows}
                verifyHref={(taskId) => verifyUrlFor(taskId, apiHost)}
                shareHref={(taskId) => (
                  !sampleMode || taskId === LIVE_RECEIPT_TASK_ID
                    ? receiptShareUrl(taskId, apiHost)
                    : `${window.location.origin}/book`
                )}
                canVerify={(taskId) => !sampleMode || taskId === LIVE_RECEIPT_TASK_ID}
                onOpen={setSelectedRow}
                onJumpToTask={openRowByTask}
                caps={capContext}
                live={liveReady && !sampleMode}
                sampleOnly={sampleMode}
                apiV1={apiV1}
                agentId={book?.agent_id || 0}
                session={sessionInput.trim()}
              />
            )}
          </section>
        )}

        {liveReady && book && (
          <>
            <section className="book-budget-strip" style={{ alignItems: 'center' }}>
              {book.private_spend?.enabled && (
                <div style={{ gridColumn: '1 / -1', marginBottom: '0.25rem' }}>
                  <PrivateSpendCallout compact />
                </div>
              )}
              <div className="card book-stat-card">
                <div className="stat-label">Budget Y (cap)</div>
                <div className="book-stat-value">{book.cap != null ? `$${formatUsdc(book.cap)}` : 'Unlimited'}</div>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.25rem' }}>{book.window}</div>
              </div>
              <div className="card book-stat-card">
                <div className="stat-label">Spent</div>
                <div className="book-stat-value">${formatUsdc(book.spent)}</div>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.25rem' }}>
                  {book.totals.count} rows in window
                </div>
              </div>
              <div className="card book-stat-card">
                <div className="stat-label">Remaining</div>
                <div className="book-stat-value">
                  {book.remaining != null ? `$${formatUsdc(book.remaining)}` : 'No cap'}
                </div>
                {book.allowance?.signature && (
                  <div style={{ color: 'var(--text-muted)', fontSize: '0.72rem', marginTop: '0.35rem', fontFamily: 'var(--font-mono)' }}>
                    allowance signed
                  </div>
                )}
              </div>
            </section>

            {book.sequence && (
              <section className="card" style={{ marginBottom: '1.5rem' }}>
                <h3 style={{ marginBottom: '0.5rem' }}>Append position</h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
                  {book.sequence.gapless
                    ? `seq is gapless through ${book.sequence.max_seq || 0}. Next append is ${book.sequence.next_seq}.`
                    : `Missing seq: ${book.sequence.gaps.join(', ') || 'unknown'}.`}
                </p>
                <p style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.5rem', maxWidth: '40rem' }}>
                  Proves each row's append position and the previous row's hash. A replay of the same payment does not take a new seq. A correction does. It does not prove the payment itself.
                </p>
              </section>
            )}

            {book.coverage && (
              <section className="card" style={{ marginBottom: '1.5rem' }}>
                <h3 style={{ marginBottom: '0.5rem' }}>Export coverage</h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', maxWidth: '40rem' }}>
                  This view commits to the set it covers. A complete set and an empty-by-policy
                  result both carry a universe hash. An empty-by-drain result does not. The scan
                  did not finish.
                </p>
                <div className="book-budget-strip" style={{ marginTop: '0.75rem' }}>
                  <div>
                    <div className="stat-label">Enumerated</div>
                    <div className="book-stat-value" style={{ fontSize: '1.25rem' }}>{book.coverage.enumerated_count}</div>
                  </div>
                  <div>
                    <div className="stat-label">Universe</div>
                    <div className="book-stat-value" style={{ fontSize: '1.25rem' }}>
                      {book.coverage.universe_count ?? 'Unknown'}
                    </div>
                  </div>
                  <div>
                    <div className="stat-label">Set</div>
                    <div className="book-stat-value" style={{ fontSize: '1.05rem' }}>
                      {book.coverage.empty_reason === 'empty_by_policy'
                        ? 'Empty by policy'
                        : book.coverage.empty_reason === 'empty_by_drain'
                          ? 'Empty by drain'
                          : book.coverage.complete
                            ? 'Complete'
                            : 'Truncated'}
                    </div>
                  </div>
                </div>
                <p style={{ fontFamily: 'var(--font-mono)', fontSize: '0.75rem', marginTop: '0.75rem', wordBreak: 'break-all' }}>
                  universe_hash {book.coverage.universe_hash || 'none'}
                </p>
                <p style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.5rem', maxWidth: '40rem' }}>
                  Proves the issuer scanned this book, time range, and filters and signed the ordered
                  row set. Does not prove each row was paid, and does not include rows appended after
                  this response.
                </p>
              </section>
            )}

            {book.cap != null && (
              <div className="card" style={{ marginBottom: '1.5rem', padding: '1rem 1.25rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', marginBottom: '0.5rem' }}>
                  <span style={{ color: 'var(--text-secondary)' }}>Ceiling used</span>
                  <span style={{ fontFamily: 'var(--font-mono)' }}>{spentPct.toFixed(1)}%</span>
                </div>
                <div className="progress-bar">
                  <div className="progress-bar-fill" style={{ width: `${spentPct}%` }} />
                </div>
              </div>
            )}

            <div className="grid grid-2" style={{ marginBottom: '1.5rem' }}>
              <section className="card">
                <h3 style={{ marginBottom: '0.75rem' }}>Burn rate (24h)</h3>
                {burnRate && burnRate.rowCount > 0 ? (
                  <>
                    <div style={{ fontFamily: 'var(--font-mono)', fontSize: '1.5rem', fontWeight: 700, color: 'var(--accent-cyan)' }}>
                      ${burnRate.perDay}<span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}> / day</span>
                    </div>
                    <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '0.5rem' }}>
                      ${burnRate.perHour}/hr from {burnRate.rowCount} row{burnRate.rowCount === 1 ? '' : 's'} in the last {burnRate.windowHours}h
                      ($${formatUsdc(burnRate.spentUnits)} total)
                    </p>
                  </>
                ) : (
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
                    No collected rows with timestamps in the last 24 hours.
                  </p>
                )}
              </section>

              <section className="card">
                <h3 style={{ marginBottom: '0.75rem' }}>Model mix</h3>
                {modelMix.length > 0 ? (
                  <div className="book-model-mix">
                    {modelMix.map((item: ModelMixItem, i: number) => (
                      <div key={`${item.hub}-${item.model}`} className="book-mix-row">
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', marginBottom: '0.3rem' }}>
                          <span>
                            <span style={{ color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', fontSize: '0.75rem' }}>{item.hub}</span>
                            {' · '}
                            {item.model}
                          </span>
                          <span style={{ fontFamily: 'var(--font-mono)' }}>{item.pct.toFixed(1)}%</span>
                        </div>
                        <div className="progress-bar" style={{ height: 6 }}>
                          <div
                            className="progress-bar-fill"
                            style={{
                              width: `${item.pct}%`,
                              background: MODEL_COLORS[i % MODEL_COLORS.length],
                            }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>No model data in this window.</p>
                )}
              </section>
            </div>

            <section className="card" style={{ marginBottom: '1.5rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
                <h3>Last {book.entries.length} book rows</h3>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleExport('csv', true)}>
                    Export CSV
                  </button>
                  <span className="badge badge-cyan">agent {book.agent_id}</span>
                </div>
              </div>
              {exportMessage && (
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '0.75rem' }}>{exportMessage}</p>
              )}

              {book.intents && Object.keys(book.intents).length > 0 && (
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                  {Object.keys(book.intents).length} intent group{Object.keys(book.intents).length === 1 ? '' : 's'}. Retries share one bill when intent_id is set.
                </p>
              )}

              {book.entries.length === 0 ? (
                (book.coverage?.filtered_out_count ?? 0) > 0 ? (
                  <p className="book-empty-teach">
                    No receipts in {windowRange.label.toLowerCase()}. Widen the window, or make a paid call. It shows up here with its receipt and a verify link.{' '}
                    <Link to="/docs/chit-in-15-lines">Quickstart</Link>
                  </p>
                ) : (
                  <p className="book-empty-teach">
                    Your first paid call shows up here with its receipt and a verify link.{' '}
                    <Link to="/docs/chit-in-15-lines">Quickstart</Link>
                  </p>
                )
              ) : (
                <div className="book-table-wrap">
                  <table className="book-table">
                    <thead>
                      <tr>
                        <th>Time</th>
                        <th>Evidence</th>
                        <th>Intent</th>
                        <th>Hub</th>
                        <th>Model</th>
                        <th>Amount</th>
                        <th>Payer and tx</th>
                        <th>Receipt</th>
                      </tr>
                    </thead>
                    <tbody>
                      {book.entries.map((row) => {
                        const verifyUrl = verifyUrlFor(row.task_id, apiHost);
                        const share = receiptShareUrl(row.task_id, apiHost);
                        const auditorUrl = auditorVerifyUrlFor(row.task_id, apiHost);
                        const evidence = resolveRowEvidence(row);
                        const amount = row.payment.amount;
                        const isBlocked = evidence === BOOK_EVIDENCE.POLICY_BLOCKED;
                        const hideAmount = isBlocked
                          || evidence === BOOK_EVIDENCE.UNVERIFIED
                          || evidence === BOOK_EVIDENCE.ARRIVAL_UNVERIFIED;
                        const isInflow = evidence === BOOK_EVIDENCE.INFLOW_CLAIMED;
                        const replayCount = row.replay_count ?? 0;
                        const isReplay = row.idempotent_replay === true || !!row.replay_of;
                        const parentTaskId = replayParentTaskId(row);
                        const parentVerifyUrl = parentTaskId ? verifyUrlFor(parentTaskId, apiHost) : verifyUrl;
                        const rowAnchor = `row-${row.task_id}`;
                        const payerShort = formatPayerWallet(row.payer_wallet);

                        return (
                          <tr key={row.task_id} id={rowAnchor} style={isBlocked ? { opacity: 0.85 } : undefined}>
                            <td data-label="Time">{compactWhen(row.collected_at)}</td>
                            <td data-label="Evidence">
                              <div className="book-evidence-cell">
                                <BookEvidenceChip row={row} />
                                {row.act && (
                                  <span className="badge badge-secondary book-policy-cap-badge">{row.act}</span>
                                )}
                                {row.authority?.subject_handle && (
                                  <span className="badge badge-secondary book-policy-cap-badge" title={`writer ${row.authority.writer || ''} · issuer ${row.authority.issuer || ''}`}>
                                    {row.authority.subject_handle}
                                  </span>
                                )}
                                {isBlocked && row.anchor && (
                                  <span className="badge badge-secondary book-policy-cap-badge" title={row.anchor.block_hash || row.anchor.reason || ''}>
                                    {row.anchor.status === 'observed'
                                      ? `Base #${row.anchor.block_number}`
                                      : 'anchor UNAVAILABLE'}
                                  </span>
                                )}
                                {isBlocked && row.policy_key && row.spent_atomic != null && row.cap_atomic != null && (
                                  <span
                                    className="badge badge-secondary book-policy-cap-badge"
                                    title={row.period_start ? `Period ${row.period_start}` : row.policy_key}
                                  >
                                    {row.policy_key}: {row.spent_atomic}/{row.cap_atomic}
                                  </span>
                                )}
                                {(replayCount > 0 || isReplay) && (
                                  <a
                                    href={parentVerifyUrl}
                                    className="badge badge-cyan book-replay-badge"
                                    title="Idempotent replay. Canonical row, not double-counted"
                                  >
                                    Replay{replayCount > 0 ? ` x${replayCount}` : ''}
                                  </a>
                                )}
                                {row.replay_of && row.replay_of !== row.task_id && (
                                  <a
                                    href={verifyUrlFor(row.replay_of, apiHost)}
                                    className="book-replay-parent"
                                    title="Parent canonical row"
                                  >
                                    {row.replay_of.slice(0, 10)}
                                  </a>
                                )}
                              </div>
                            </td>
                            <td data-label="Intent">
                              {row.intent_id ? (
                                <span className="badge badge-secondary" title={row.intent_id}>
                                  {row.intent_id.slice(0, 8)}
                                  {row.attempt_index != null ? ` #${row.attempt_index}` : ''}
                                </span>
                              ) : 'None'}
                            </td>
                            <td data-label="Hub">
                              {row.route?.hub ?? 'None'}
                              <BookSellerLine
                                row={withoutLiveSample(row)}
                                caps={capContext}
                                showCap
                                compact
                                doubleCharge={Boolean(row.task_id) && rawDoubleChargeIds.has(String(row.task_id))}
                              />
                            </td>
                            <td data-label="Model" style={{ fontFamily: 'var(--font-mono)', fontSize: '0.82rem' }}>
                              {row.route?.model ?? 'None'}
                            </td>
                            <td data-label="Amount" style={{ fontFamily: 'var(--font-mono)' }}>
                              {hideAmount ? 'Hidden' : (amount ? `$${formatUsdc(amount)}` : 'Amount unavailable')}
                              {isInflow && row.inflow_corrections?.length ? (
                                <span
                                  className="book-correction-hint"
                                  title={`${row.inflow_corrections.length} append-only correction(s)`}
                                >
                                  +{row.inflow_corrections.length}
                                </span>
                              ) : null}
                            </td>
                            <td data-label="Payer and tx" style={{ fontFamily: 'var(--font-mono)', fontSize: '0.78rem' }}>
                              {isBlocked ? row.reason ?? 'blocked' : (
                                <div className="book-payer-tx">
                                  {payerShort && (
                                    <span title={row.payer_wallet || undefined}>{payerShort}</span>
                                  )}
                                  <span className="book-tx-ref">
                                    {isInflow
                                      ? `${row.bucket || row.inflow_claim?.bucket || 'patron'} (inflow)`
                                      : summarizePaymentRef(row.payment.ref ?? 'none', row.payment.rail ?? 'none')}
                                  </span>
                                </div>
                              )}
                            </td>
                            <td data-label="Receipt">
                              {isBlocked ? 'None' : (
                                <div className="book-receipt-actions">
                                  <a href={verifyUrl} target="_blank" rel="noopener noreferrer">
                                    verify
                                  </a>
                                  <a href={auditorUrl} target="_blank" rel="noopener noreferrer" title="Offline auditor pack (?format=auditor)">
                                    offline
                                  </a>
                                  <CopyVerifyButton url={share} />
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="card" style={{ marginBottom: '1.5rem' }}>
              <h3 style={{ marginBottom: '0.75rem' }}>Set budget Y</h3>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem', marginBottom: '0.75rem' }}>
                POST with budget in USDC (6 dp). Raising Y lifts the prepaid ceiling; spent does not reset.
              </p>
              <div className="book-budget-form">
                <input
                  className="input"
                  type="text"
                  inputMode="decimal"
                  placeholder="USDC amount (empty = unlimited)"
                  value={budgetDraft}
                  onChange={(e) => setBudgetDraft(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={budgetSaving}
                  onClick={() => void handleSetBudget(false)}
                >
                  {budgetSaving ? 'Saving' : 'Set budget'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={budgetSaving}
                  onClick={() => void handleSetBudget(true)}
                >
                  Clear (unlimited)
                </button>
              </div>
              {budgetMessage && (
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '0.75rem' }}>{budgetMessage}</p>
              )}
            </section>

            <details className="book-treasury-advanced card" style={{ marginBottom: '1.5rem', padding: '1rem 1.25rem' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600, marginBottom: '0.5rem' }}>
                Treasury advanced: policy, export, escrow, A2A, inflow
              </summary>
              <div style={{ marginTop: '1rem', display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
                {book.private_spend?.enabled && <PrivateSpendCallout />}

                <BookEscrowPanel
                  apiV1={apiV1}
                  agentId={book.agent_id}
                  session={sessionInput.trim()}
                />

                <BookA2AEscrowPanel
                  apiV1={apiV1}
                  agentId={book.agent_id}
                  session={sessionInput.trim()}
                />

                <BookInflowPanel
                  apiV1={apiV1}
                  agentId={book.agent_id}
                  session={sessionInput.trim()}
                  onSuccess={reloadBook}
                />

            <section className="card" style={{ marginBottom: 0 }}>
              <h3 style={{ marginBottom: '0.75rem' }}>Book policy</h3>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem', marginBottom: '0.75rem' }}>
                Caps are limits set with the book session, enforced on spends made under that session, not signed, and changeable by the session holder. They sit beside the book, not inside the router. Possession-gated via{' '}
                <code>POST /v1/agents/:agent_id/book/policy</code>. Demo keys cannot write policy.
              </p>
              <div className="book-policy-form" style={{ display: 'grid', gap: '0.75rem' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.9rem' }}>
                  <input
                    type="checkbox"
                    checked={killSwitch}
                    onChange={(e) => setKillSwitch(e.target.checked)}
                  />
                  Kill switch. Block all metered spend
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.9rem' }}>
                  <input
                    type="checkbox"
                    checked={requirePaymentRef}
                    onChange={(e) => setRequirePaymentRef(e.target.checked)}
                  />
                  Require payment ref. Pause spend when ledger rows lack <code>payment.ref</code>
                </label>
                <label className="book-field">
                  <span className="book-field-label">Daily cap (USDC, UTC midnight reset)</span>
                  <input
                    className="input"
                    type="text"
                    inputMode="decimal"
                    placeholder="empty = no daily cap"
                    value={dailyCapDraft}
                    onChange={(e) => setDailyCapDraft(e.target.value)}
                  />
                </label>
                <label className="book-field">
                  <span className="book-field-label">Hourly cap (USDC, clock hour UTC)</span>
                  <input
                    className="input"
                    type="text"
                    inputMode="decimal"
                    placeholder="empty = no hourly cap"
                    value={hourlyCapDraft}
                    onChange={(e) => setHourlyCapDraft(e.target.value)}
                  />
                </label>
                <label className="book-field">
                  <span className="book-field-label">Model allowlist (comma-separated)</span>
                  <input
                    className="input"
                    type="text"
                    placeholder="e.g. theta/qwen3, akash/llama"
                    value={modelAllowlistDraft}
                    onChange={(e) => setModelAllowlistDraft(e.target.value)}
                  />
                </label>
                <details style={{ fontSize: '0.88rem' }}>
                  <summary style={{ cursor: 'pointer', color: 'var(--text-secondary)' }}>
                    Proof tier and SessionAct (beyond principal v1)
                  </summary>
                  <div style={{ marginTop: '0.75rem', display: 'grid', gap: '0.75rem' }}>
                    <label className="book-field">
                      <span className="book-field-label">Tier-2 above (USDC). Require <code>proof_tier</code> at/above. Tier-2 settlement proofs are off; leave empty.</span>
                      <input
                        className="input"
                        type="text"
                        inputMode="decimal"
                        placeholder="empty = no tier-2 floor"
                        value={tier2AboveDraft}
                        onChange={(e) => setTier2AboveDraft(e.target.value)}
                      />
                    </label>
                    <label className="book-field">
                      <span className="book-field-label">SessionAct approval TTL (seconds)</span>
                      <input
                        className="input"
                        type="text"
                        inputMode="numeric"
                        placeholder="empty = no re-challenge window"
                        value={approvalTtlDraft}
                        onChange={(e) => setApprovalTtlDraft(e.target.value)}
                      />
                    </label>
                    <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem', margin: 0 }}>
                      High-blast acts (<code>handoff</code>, <code>redeem</code>) need a fresh challenge after TTL.
                      Low-blast (<code>read_private</code>) is unaffected.
                    </p>
                  </div>
                </details>
                <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem', margin: 0 }}>
                  Blocked hops appear as <code>policy_blocked</code> on this book.
                </p>
              </div>
              <div style={{ marginTop: '0.75rem', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={policySaving}
                  onClick={() => void handleSavePolicy()}
                >
                  {policySaving ? 'Saving' : 'Save policy'}
                </button>
                {policy?.updated_at && (
                  <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem', alignSelf: 'center' }}>
                    last updated {compactWhen(policy.updated_at)}
                  </span>
                )}
              </div>
              {policyMessage && (
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '0.75rem' }}>{policyMessage}</p>
              )}
            </section>

            <section className="card" style={{ marginBottom: '1.5rem' }}>
              <h3 style={{ marginBottom: '0.75rem' }}>Accounting export</h3>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem', marginBottom: '0.75rem' }}>
                Download collected rows for funds, DAOs, or design partners. Each row links to{' '}
                <code>verify_url</code> and per-receipt <code>?format=auditor</code> selective disclosure.
                On-chain attestation = <code>payment.ref</code> + issuer JWS. Verify offline.
              </p>
              <details style={{ marginBottom: '0.75rem', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                <summary style={{ cursor: 'pointer', color: 'var(--text-secondary)' }}>Column legend (CSV)</summary>
                <ul style={{ marginTop: '0.5rem', paddingLeft: '1.25rem', lineHeight: 1.6 }}>
                  <li><code>evidence</code>: collected, RECORDED_BY_SETTLE, ARRIVAL_UNVERIFIED, inflow_claimed, UNVERIFIED, policy_blocked</li>
                  <li><code>amount</code>: USDC atomic (null when unverified / arrival omitted)</li>
                  <li><code>payment_ref</code> / <code>rail</code>: on-chain attestation</li>
                  <li><code>bucket</code>: inflow allocation bucket when no ref</li>
                  <li><code>replay_count</code>: idempotent resubmits (never double-counted)</li>
                  <li><code>verify_url</code>: third-party-verifiable receipt page</li>
                </ul>
              </details>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleExport('csv')}>
                  Download audit pack (CSV)
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleExport('json')}>
                  JSON audit pack
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleExport('html')}>
                  Print audit (HTML)
                </button>
              </div>
              {exportMessage && (
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '0.75rem' }}>{exportMessage}</p>
              )}
            </section>
              </div>
            </details>
          </>
        )}

        <details className="book-blurb" id="what-the-book-is" style={{ marginTop: '2rem' }}>
          <summary>What the book is, and isn&apos;t</summary>
          <div style={{ color: 'var(--text-secondary)', lineHeight: 1.7, marginTop: '0.75rem', maxWidth: '40rem' }}>
            <p>
              <strong>Collected vs client-attested.</strong> Only a collected USDC{' '}
              <code>payment.ref</code> writes the book. A stamp with no collected payment is
              client-attested. It stays off the book until that payment is ingested.
            </p>
            <p>
              <strong>What a receipt proves.</strong> {productName} signed the hub, the model, and
              the amount. The signature is ES256. The <code>kid</code> is the one listed on{' '}
              <Link to="/trust">/trust</Link>.
            </p>
            <p>
              <strong>What it does not prove.</strong> The issuer signature does not by itself prove
              the USDC transfer. Check a receipt with <code>npx chit402-verify</code> and its URL, for example{' '}
              <code>npx chit402-verify &quot;https://api.chit402.com/receipt/chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15&quot;</code>.
              The on-chain check is part of that command. On this receipt it prints VERIFIED_PUBLIC
              and exits 0. The payer is not claimed. It does not prove the model computed the answer.
              Tier-2 settlement proofs are off while we upgrade the proving system; standard $0.002 receipts are unaffected. A settlement proof covers settlement, not model correctness.
            </p>
            <p>
              <strong>Settled vs unsettled.</strong> Rolling settlement is on. Each call settles the
              previous call&apos;s measured bill. A charge can sit unsettled until the next paid call.
              The live flag is <code>GET /health</code> → <code>rolling_settlement</code>.
            </p>
            <p>
              <strong>Daily anchoring.</strong> The receipt root is published daily on Base and on
              Solana.{' '}
              <a href="https://api.chit402.com/v1/receipts/tree/head">Today&apos;s head</a> names both
              anchors. chit402-verify 0.4.11 checks that anchor inside{' '}
              <code>npx chit402-verify &quot;https://api.chit402.com/receipt/chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15&quot;</code>.
            </p>
            <p>
              <strong>Signed refusal.</strong> A blocked spend can come back as a signed refusal,
              schema <code>chit402.refusal.v1</code>, from the same ES256 key. It is not a payment
              receipt. chit402-verify 0.4.11 checks a signed refusal with <code>npx chit402-verify</code> and
              the refusal URL. The document is public at{' '}
              <code>GET /refusal/:id</code>.
            </p>
            <p>
              <strong>The book.</strong> {productName} keeps the last-N collected rows for the session that holds it. A live example that
              returns 200 is{' '}
              <a href="https://api.chit402.com/receipt/chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15">
                chit-3155b7d8
              </a>
              .
            </p>
          </div>
        </details>

        <nav style={{ marginTop: '2rem', display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
          <Link to="/v1" className="btn btn-primary btn-sm">/v1 gateway</Link>
          <Link to="/book-bot" className="btn btn-secondary btn-sm">Book bot</Link>
          <Link to="/agent-shop" className="btn btn-secondary btn-sm">Agent shop</Link>
          <Link to="/" className="btn btn-secondary btn-sm">Home</Link>
        </nav>
      </div>

      <BookDetailDrawer
        row={selectedRow}
        sampleOnly={Boolean(sampleMode && selectedRow && selectedRow.task_id !== LIVE_RECEIPT_TASK_ID)}
        live={liveReady && !sampleMode}
        apiV1={apiV1}
        agentId={book?.agent_id || 0}
        session={sessionInput.trim()}
        rows={visibleRows}
        acceptanceView={acceptanceView}
        reviewUnavailable={reviewUnavailable}
        reviewLoading={reviewLoading}
        reviewSettled={reviewSettled}
        reviewError={reviewError}
        onAcceptanceSaved={() => { void loadAcceptance(); }}
        onRetryReview={() => { void loadAcceptance(); }}
        onJumpToTask={openRowByTask}
        verifyHref={(taskId) => verifyUrlFor(taskId, apiHost)}
        checkHref={(taskId) => `/check?id=${encodeURIComponent(taskId)}`}
        onClose={() => setSelectedRow(null)}
        caps={capContext}
      />
    </div>
  );
}
