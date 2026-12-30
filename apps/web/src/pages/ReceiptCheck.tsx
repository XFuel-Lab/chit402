import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import SeoHead from '../components/SeoHead';
import { getApiHost } from '../apiHost';
import {
  receiptCheckBody,
  receiptCheckIdFromSearch,
  receiptCheckQuerySync,
  receiptCheckView,
  receiptFeedbackBody,
  type ReceiptCheckView,
} from '../lib/receiptCheckCore.mjs';
import { checkContent } from '../content/checkContent.mjs';
import {
  checkPackFiles,
  copyPackFileList,
  packCheckView,
} from '../lib/accountantPackCheck.mjs';

function feedbackUrl() {
  return import.meta.env.DEV ? '/v1/receipts/feedback' : `${getApiHost()}/v1/receipts/feedback`;
}

function shortPackRef(ref: string) {
  const raw = String(ref || '').trim();
  if (!raw) return 'No reference';
  const match = raw.match(/^(chit:)([A-Za-z0-9._-]+):(none|[0-9a-f]{16})$/i);
  if (!match) return raw.length > 22 ? `${raw.slice(0, 13)}…${raw.slice(-6)}` : raw;
  const [, prefix, shortId, leaf] = match;
  if (leaf !== 'none' && shortId.length <= 8) return `${prefix}${shortId}…${leaf.slice(-6)}`;
  const full = `${prefix}${shortId}:${leaf}`;
  if (full.length <= 22) return raw;
  if (leaf === 'none') {
    return `${prefix}${shortId.slice(0, 6)}…${shortId.slice(-5)}:none`;
  }
  return `${prefix}${shortId.slice(0, 8)}…${leaf.slice(-6)}`;
}

function PackRef({ value }: { value: string }) {
  const full = String(value || '').trim();
  return (
    <button
      type="button"
      className="pack-check-ref"
      title={full || undefined}
      onClick={() => {
        if (full) void navigator.clipboard?.writeText(full);
      }}
    >
      {shortPackRef(full)}
    </button>
  );
}

function rewritePackReceiptUrl(url: string) {
  return url
    .replace('https://api.chit402.com/receipt/', '/pack-receipt/')
    .replace(/^https?:\/\/[^/]+\/receipt\//, '/pack-receipt/')
    .replace(/^\/receipt\//, '/pack-receipt/');
}

async function packReceiptFetch(input: RequestInfo | URL, init?: RequestInit) {
  const local = typeof window !== 'undefined' && window.location.protocol !== 'https:';
  const url = local ? rewritePackReceiptUrl(String(input)) : String(input);
  return fetch(url, init);
}

async function filesFromList(list: FileList | File[]) {
  const files = [];
  for (const file of Array.from(list)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    files.push({ name: file.name, bytes, text: new TextDecoder().decode(bytes) });
  }
  return files;
}

function CheckFeedback({ view, receipt }: { view: ReceiptCheckView; receipt: string }) {
  const [open, setOpen] = useState(false);
  const [expected, setExpected] = useState('');
  const [intent, setIntent] = useState('');
  const [note, setNote] = useState('');
  const [attach, setAttach] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');

  if (!view.feedbackEnabled) return null;

  async function onSend(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setMessage('');
    try {
      const res = await fetch(feedbackUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(receiptFeedbackBody({
          view,
          expected,
          intent,
          note,
          attach,
          receipt,
        })),
      });
      let payload: { message?: string } | null = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }
      if (res.status === 202) {
        setMessage(checkContent.sent);
        setOpen(false);
        return;
      }
      setMessage(payload && typeof payload.message === 'string' ? payload.message : checkContent.notFiled);
    } catch {
      setMessage(checkContent.notFiled);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="receipt-check-feedback">
      <p className="receipt-check-feedback-public">
        {checkContent.feedbackPublic}
      </p>
      {!open && (
        <button type="button" className="receipt-check-feedback-link" onClick={() => setOpen(true)}>
          {checkContent.feedbackOpen}
        </button>
      )}
      {open && (
        <form className="receipt-check-feedback-form" onSubmit={onSend}>
          <label>
            {checkContent.expectedLabel}
            <select value={expected} required onChange={(event) => setExpected(event.target.value)}>
              {checkContent.expectedOptions.map((option) => (
                <option key={option} value={option === 'Choose' ? '' : option}>
                  {option}
                </option>
              ))}
            </select>
          </label>
          <label>
            {checkContent.intentLabel}
            <input
              value={intent}
              required
              maxLength={200}
              onChange={(event) => setIntent(event.target.value)}
            />
          </label>
          <label>
            {checkContent.noteLabel}
            <textarea
              value={note}
              maxLength={1000}
              rows={4}
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          <label className="receipt-check-attach">
            <input
              type="checkbox"
              checked={attach}
              onChange={(event) => setAttach(event.target.checked)}
            />
            {checkContent.attachLabel}
          </label>
          <button className="receipt-check-button" type="submit" disabled={pending}>
            {pending ? checkContent.sending : checkContent.send}
          </button>
        </form>
      )}
      {message && <p className="receipt-check-feedback-status">{message}</p>}
    </div>
  );
}

export default function ReceiptCheck() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [input, setInput] = useState('');
  const [pending, setPending] = useState(false);
  const [view, setView] = useState<ReceiptCheckView | null>(null);
  const appliedQueryId = useRef('');
  const checkSeq = useRef(0);
  const dropSeq = useRef(0);
  const packSeq = useRef(0);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [packPending, setPackPending] = useState(false);
  const [packDrag, setPackDrag] = useState(false);
  const [packView, setPackView] = useState<ReturnType<typeof packCheckView> | null>(null);
  const lastPackFiles = useRef<FileList | File[] | null>(null);

  useEffect(() => {
    const meta = document.createElement('meta');
    meta.name = 'referrer';
    meta.content = 'no-referrer';
    document.head.appendChild(meta);
    const fonts = Array.from(document.querySelectorAll('link[href*="fonts.googleapis.com"], link[href*="fonts.gstatic.com"]'));
    for (const link of fonts) link.remove();
    const previousSans = document.documentElement.style.getPropertyValue('--font-sans');
    const previousMono = document.documentElement.style.getPropertyValue('--font-mono');
    document.documentElement.style.setProperty('--font-sans', 'ui-sans-serif, system-ui, sans-serif');
    document.documentElement.style.setProperty('--font-mono', 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace');
    return () => {
      meta.remove();
      if (previousSans) document.documentElement.style.setProperty('--font-sans', previousSans);
      else document.documentElement.style.removeProperty('--font-sans');
      if (previousMono) document.documentElement.style.setProperty('--font-mono', previousMono);
      else document.documentElement.style.removeProperty('--font-mono');
    };
  }, []);

  async function runPackCheck(list: FileList | File[]) {
    lastPackFiles.current = list;
    const seq = ++packSeq.current;
    setPackPending(true);
    setPackView(null);
    try {
      const files = await filesFromList(list);
      const result = await checkPackFiles(files, { fetchImpl: packReceiptFetch as typeof fetch });
      if (seq !== packSeq.current) return;
      setPackView(packCheckView(result));
    } catch {
      if (seq !== packSeq.current) return;
      setPackView(packCheckView({
        ok: false,
        error: 'This pack could not be read.',
        summary: '',
        rows: [],
        reconciliation: { notes: [] },
        completeness: '',
        totals: { spend: { USDC: '0', USD: '0' }, refunds: { USDC: '0', USD: '0' } },
      }));
    } finally {
      if (seq === packSeq.current) setPackPending(false);
    }
  }

  async function runCheck(pasted: string) {
    const value = pasted.trim();
    if (!value) return;
    const seq = ++checkSeq.current;
    setPending(true);
    setView(null);
    try {
      const checkUrl = import.meta.env.DEV ? '/v1/receipts/check' : `${getApiHost()}/v1/receipts/check`;
      const res = await fetch(checkUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(receiptCheckBody(value)),
      });
      let payload: unknown = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }
      if (seq !== checkSeq.current) return;
      setView(receiptCheckView(res.status, payload));
    } catch {
      if (seq !== checkSeq.current) return;
      setView({
        kind: 'verdict',
        overall: 'COULD_NOT_CHECK',
        lines: ['COULD_NOT_CHECK', checkContent.couldNot],
        error: checkContent.couldNot,
        hint: checkContent.tryAgain,
        accepted: null,
        example: null,
        feedbackEnabled: false,
        requestId: null,
        report: null,
      });
    } finally {
      if (seq === checkSeq.current) setPending(false);
    }
  }

  useEffect(() => {
    const id = receiptCheckIdFromSearch(searchParams.toString());
    const sync = receiptCheckQuerySync(appliedQueryId.current, id);
    appliedQueryId.current = id;
    if (sync.action === 'check') {
      setInput(sync.id);
      void runCheck(sync.id);
      return;
    }
    if (sync.action === 'reset') {
      setInput('');
      setView(null);
      setPending(false);
      checkSeq.current += 1;
      dropSeq.current += 1;
    }
    // Query id is the source of truth for landing, Try a real receipt, Back, and Forward.
    // Manual paste stays on submit and does not rewrite the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    await runCheck(input);
  }

  function tryRealReceipt() {
    const id = checkContent.tryReceiptId;
    const current = receiptCheckIdFromSearch(searchParams.toString());
    appliedQueryId.current = id;
    setInput(id);
    void runCheck(id);
    if (current !== id) setSearchParams({ id });
  }

  function onDrop(event: DragEvent<HTMLTextAreaElement>) {
    event.preventDefault();
    const file = event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) {
      const seq = ++dropSeq.current;
      const reader = new FileReader();
      reader.onload = () => {
        if (seq !== dropSeq.current) return;
        const text = typeof reader.result === 'string' ? reader.result : '';
        setInput(text);
        void runCheck(text);
      };
      reader.readAsText(file);
      return;
    }
    const text = event.dataTransfer.getData('text');
    if (text) {
      dropSeq.current += 1;
      setInput(text);
      void runCheck(text);
    }
  }

  const detailLines = view
    ? view.kind === 'input-error'
      ? view.lines.slice(1)
      : view.lines.slice(view.lines[0] === view.overall ? 1 : 0)
    : [];

  return (
    <div className="page receipt-check">
      <SeoHead
        title="Receipt check | Chit402"
        description={checkContent.description}
      />
      <div className="container receipt-check-wrap">
        <header className="page-header">
          <span className="docs-kicker">{checkContent.kicker}</span>
          <h1>{checkContent.h1}</h1>
          <p>{checkContent.intro}</p>
        </header>

        <form className="receipt-check-form" onSubmit={onSubmit}>
          <label className="receipt-check-label" htmlFor="receipt-check-input">
            {checkContent.fieldLabel}
          </label>
          <textarea
            id="receipt-check-input"
            className="receipt-check-input"
            value={input}
            onChange={(event) => {
              setInput(event.target.value);
              setView(null);
              checkSeq.current += 1;
              dropSeq.current += 1;
              setPending(false);
            }}
            placeholder={checkContent.placeholder}
            spellCheck={false}
            rows={8}
            onDragOver={(event) => event.preventDefault()}
            onDrop={onDrop}
          />
          <div className="receipt-check-actions">
            <button className="receipt-check-button" type="submit" disabled={pending || input.trim().length === 0}>
              {pending ? checkContent.pending : checkContent.submit}
            </button>
            <button
              className="receipt-check-try"
              type="button"
              onClick={tryRealReceipt}
              disabled={pending}
            >
              {checkContent.tryReceiptLabel}
            </button>
          </div>
        </form>

        {view && (
          <section
            className={view.kind === 'input-error'
              ? 'receipt-check-card receipt-check-card-input'
              : 'receipt-check-card'}
            aria-live="polite"
          >
            {view.kind === 'input-error' ? (
              <p className="receipt-check-input-title">{view.lines[0]}</p>
            ) : (
              <p className={`receipt-check-overall receipt-check-overall-${view.overall.toLowerCase()}`}>
                {view.overall}
              </p>
            )}
            {detailLines.map((line, index) => (
              <p key={`${index}:${line}`} className="receipt-check-line">{line}</p>
            ))}
            {view.hint && <p className="receipt-check-hint">{view.hint}</p>}
            {view.kind === 'input-error' && view.accepted && (
              <>
                <p className="receipt-check-accepted-label">{checkContent.acceptedHeading}</p>
                <ul className="receipt-check-accepted">
                  {view.accepted.map((item) => <li key={item}>{item}</li>)}
                </ul>
                {view.example && (
                  <p className="receipt-check-example-row">
                    <span>{checkContent.exampleLabel}</span>
                    <button
                      type="button"
                      className="receipt-check-example"
                      onClick={() => setInput(view.example || '')}
                    >
                      {view.example}
                    </button>
                  </p>
                )}
              </>
            )}
            <CheckFeedback key={view.requestId || 'local'} view={view} receipt={input} />
          </section>
        )}

        <section className="pack-check" aria-labelledby="pack-check-heading">
          <h2 id="pack-check-heading">Check an Accountant Pack</h2>
          <p>Drop the zip, or weekly-spend.csv, quickbooks.csv, xero.csv, and manifest.json. The files stay in this browser. Each row is checked against its public receipt.</p>
          <div
            className={packDrag ? 'pack-check-drop pack-check-drop-active' : 'pack-check-drop'}
            onDragOver={(event) => {
              event.preventDefault();
              setPackDrag(true);
            }}
            onDragLeave={() => setPackDrag(false)}
            onDrop={(event) => {
              event.preventDefault();
              setPackDrag(false);
              if (event.dataTransfer.files?.length) void runPackCheck(copyPackFileList(event.dataTransfer.files));
            }}
          >
            <p>Drop the pack here</p>
            <button
              type="button"
              className="pack-check-choose"
              onClick={() => fileInput.current?.click()}
              disabled={packPending}
            >
              {packPending ? 'Checking rows' : 'Choose files'}
            </button>
            <input
              ref={fileInput}
              className="pack-check-file"
              type="file"
              tabIndex={-1}
              multiple
              accept=".zip,.csv,.json,application/zip,text/csv,application/json"
              onChange={(event) => {
                const chosen = copyPackFileList(event.target.files);
                event.target.value = '';
                if (chosen.length) void runPackCheck(chosen);
              }}
            />
          </div>
          {packView && (
            <div className="pack-check-result" aria-live="polite">
              {packView.error && <p className="pack-check-note">{packView.error}</p>}
              {packView.summary && <p className="pack-check-summary">{packView.summary}</p>}
              {packView.sampleNote && <p className="pack-check-note">{packView.sampleNote}</p>}
              {packView.sampleClaim && <p className="pack-check-note">{packView.sampleClaim}</p>}
              {packView.spend && <p className="pack-check-total">Checked spend {packView.spend}</p>}
              {packView.refunds && <p className="pack-check-total">{packView.refunds}</p>}
              {packView.coverage && <p className="pack-check-note">{packView.coverage}</p>}
              {packView.excluded && <p className="pack-check-note">{packView.excluded}</p>}
              {packView.reconciliation.map((note) => (
                <p key={note} className="pack-check-note">{note}</p>
              ))}
              <p className="pack-check-note">{packView.completeness}</p>
              {packView.rows.length > 0 && (
                <ul className="pack-check-rows">
                  {packView.rows.map((row) => (
                    <li key={`${row.ref}:${row.amount}:${row.payee}:${row.status}`} className="pack-check-row">
                      <span className={`pack-check-status pack-check-status-${row.status === 'Verified' || row.status === 'Receipt verified, amount matches' ? 'ok' : row.status === 'Mismatch' ? 'mismatch' : 'muted'}`}>
                        {row.status}
                      </span>
                      <PackRef value={row.ref} />
                      <span className="pack-check-payee" title={row.payee || undefined}>{row.payee}</span>
                      <span className="pack-check-amount">{row.refund ? `Refund ${row.amount}` : row.amount}</span>
                      {row.note && (
                        <span className={row.status === 'Mismatch' ? 'pack-check-note pack-check-note-mismatch' : 'pack-check-note'}>
                          {row.note}
                        </span>
                      )}
                      {row.retry && (
                        <button
                          type="button"
                          className="pack-check-retry"
                          onClick={() => {
                            if (lastPackFiles.current) void runPackCheck(lastPackFiles.current);
                          }}
                        >
                          Retry
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>

        <p className="receipt-check-foot">
          <Link to={checkContent.verifyHref}>{checkContent.verifyLabel}</Link>
          {' · '}
          <Link to={checkContent.historyHref}>{checkContent.historyLabel}</Link>
        </p>
      </div>
    </div>
  );
}
