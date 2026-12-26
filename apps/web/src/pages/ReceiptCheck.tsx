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

function feedbackUrl() {
  return import.meta.env.DEV ? '/v1/receipts/feedback' : `${getApiHost()}/v1/receipts/feedback`;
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

        <p className="receipt-check-foot">
          <Link to={checkContent.verifyHref}>{checkContent.verifyLabel}</Link>
          {' · '}
          <Link to={checkContent.historyHref}>{checkContent.historyLabel}</Link>
        </p>
      </div>
    </div>
  );
}
