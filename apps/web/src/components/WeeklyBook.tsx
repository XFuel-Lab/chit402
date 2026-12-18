import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { getApiHost, getApiV1 } from '../apiHost';
import { getHostConfig } from '../hostConfig';
import { verifyUrlFor } from '../lib/agentBook';
import {
  clearBookCredentials,
  loadBookCredentials,
  resolveBookCredentials,
  saveBookCredentials,
} from '../lib/bookStorage';
import {
  bookErrorCopy,
  fetchWeeklyBook,
  fetchWeeklyExport,
  pinWeeklyWindow,
  weeklyScreenModel,
  WEEKLY_EMPTY_COPY,
  type WeeklyBookBody,
  type WeeklyFetchError,
  type WeeklyScreenModel,
} from '../lib/weeklyBook.mjs';

type LoadState = 'idle' | 'loading' | 'ready' | 'error';
type ExportFormat = 'csv' | 'json' | 'html';

const URL_KEEP = ['from', 'to', 'limit'] as const;

function allowedBookSearch(current: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams();
  const agent = current.get('agent_id');
  if (agent) next.set('agent_id', agent);
  next.set('view', 'weekly');
  for (const key of URL_KEEP) {
    const value = current.get(key);
    if (value) next.set(key, value);
  }
  return next;
}

export default function WeeklyBook() {
  const config = getHostConfig();
  const apiHost = getApiHost();
  const apiV1 = getApiV1();
  const [searchParams, setSearchParams] = useSearchParams();
  const sessionStrippedRef = useRef(false);
  const autoLoadKeyRef = useRef<string | null>(null);
  const loadGen = useRef(0);
  const [pin] = useState(() => pinWeeklyWindow(Date.now()));

  const [agentIdInput, setAgentIdInput] = useState('');
  const [sessionInput, setSessionInput] = useState('');
  const [showSession, setShowSession] = useState(false);
  const [showAccess, setShowAccess] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>('idle');
  const [credentialHint, setCredentialHint] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<WeeklyFetchError | null>(null);
  const [book, setBook] = useState<WeeklyBookBody | null>(null);
  const [exportMessage, setExportMessage] = useState<string | null>(null);

  useEffect(() => {
    document.title = `Weekly book | ${config.name}`;
  }, [config.name]);

  const runLoad = useCallback(async (agentId: number, session: string) => {
    const gen = ++loadGen.current;
    setLoadState('loading');
    setFetchError(null);
    setCredentialHint(null);
    setExportMessage(null);
    const result = await fetchWeeklyBook(apiV1, {
      agentId,
      session,
      from: pin.from,
      to: pin.to,
    });
    if (gen !== loadGen.current) return;
    if (!result.ok) {
      setBook(null);
      setFetchError(result.error);
      setLoadState('error');
      return;
    }
    setBook(result.data);
    setLoadState('ready');
    setShowAccess(false);
  }, [apiV1, pin.from, pin.to]);

  useEffect(() => {
    const saved = loadBookCredentials();
    const resolved = resolveBookCredentials(
      { agentId: searchParams.get('agent_id'), session: searchParams.get('session') },
      saved,
    );
    setAgentIdInput(resolved.agentId);
    setSessionInput(resolved.session);

    if (resolved.agentId.trim() && resolved.session.trim()) {
      saveBookCredentials({ agentId: resolved.agentId.trim(), session: resolved.session.trim() });
    }

    const next = allowedBookSearch(searchParams);
    if (!sessionStrippedRef.current && next.toString() !== searchParams.toString()) {
      sessionStrippedRef.current = true;
      setSearchParams(next, { replace: true });
    }

    const id = Number(resolved.agentId.trim());
    const session = resolved.session.trim();
    const loadKey = `${id}:${session}`;
    if (Number.isInteger(id) && id >= 1 && session && autoLoadKeyRef.current !== loadKey) {
      autoLoadKeyRef.current = loadKey;
      void runLoad(id, session);
    }
  }, [runLoad, searchParams, setSearchParams]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const agentId = Number(agentIdInput.trim());
    const session = sessionInput.trim();
    if (!Number.isInteger(agentId) || agentId < 1 || !session) {
      setLoadState('idle');
      setBook(null);
      setFetchError(null);
      if (!session) setCredentialHint('Paste the possession session from POST /v1/agents/register.');
      else setCredentialHint('Enter a valid agent_id (positive integer from register).');
      return;
    }
    saveBookCredentials({ agentId: String(agentId), session });
    autoLoadKeyRef.current = `${agentId}:${session}`;
    const next = allowedBookSearch(searchParams);
    next.set('agent_id', String(agentId));
    if (next.toString() !== searchParams.toString()) setSearchParams(next, { replace: true });
    void runLoad(agentId, session);
  };

  const handleExport = async (format: ExportFormat) => {
    const agentId = Number(agentIdInput.trim());
    const session = sessionInput.trim();
    if (!Number.isInteger(agentId) || agentId < 1 || !session) return;
    setExportMessage(null);
    const result = await fetchWeeklyExport(apiV1, {
      agentId,
      session,
      format,
      from: pin.from,
      to: pin.to,
    });
    if (!result.ok) {
      setExportMessage(bookErrorCopy(result.error).body);
      return;
    }
    if (format === 'html') {
      const text = await result.blob.text();
      const opened = window.open('', '_blank');
      if (opened) {
        opened.document.write(text);
        opened.document.close();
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

  const model = loadState === 'ready' && book ? weeklyScreenModel(book) : null;
  const access = (
    <form onSubmit={handleSubmit} className="weekly-access">
      <label className="weekly-field">
        <span className="weekly-field-label">agent_id</span>
        <input
          className="input"
          type="number"
          min={1}
          step={1}
          placeholder="e.g. 7"
          value={agentIdInput}
          onChange={(event) => {
            setAgentIdInput(event.target.value);
            setCredentialHint(null);
          }}
          autoComplete="off"
        />
      </label>
      <label className="weekly-field">
        <span className="weekly-field-label">session (possession)</span>
        <div className="weekly-session-row">
          <input
            className="input"
            type={showSession ? 'text' : 'password'}
            placeholder="from register response"
            value={sessionInput}
            onChange={(event) => {
              setSessionInput(event.target.value);
              setCredentialHint(null);
            }}
            autoComplete="off"
            spellCheck={false}
          />
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowSession((value) => !value)}>
            {showSession ? 'Hide' : 'Show'}
          </button>
        </div>
      </label>
      <div className="weekly-access-actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={loadState === 'loading'}>
          {loadState === 'loading' ? 'Loading' : 'Load book'}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            clearBookCredentials();
            setAgentIdInput('');
            setSessionInput('');
            setBook(null);
            setLoadState('idle');
            setFetchError(null);
            setCredentialHint(null);
            autoLoadKeyRef.current = null;
          }}
        >
          Clear
        </button>
      </div>
      {credentialHint && <p className="weekly-hint" role="alert">{credentialHint}</p>}
    </form>
  );

  return (
    <div className="weekly-book">
      <div className="weekly-frame">
        <WeeklyBookScreen
          agentId={book?.agent_id != null ? String(book.agent_id) : agentIdInput.trim()}
          model={model}
          loadState={loadState}
          error={fetchError}
          exportMessage={exportMessage}
          onExport={(format) => void handleExport(format)}
          receiptHref={(taskId) => verifyUrlFor(taskId, apiHost)}
          showAccess={loadState !== 'ready' || showAccess}
          onToggleAccess={() => setShowAccess((value) => !value)}
          access={access}
        />
      </div>
    </div>
  );
}

export function WeeklyBookScreen({
  agentId,
  model,
  loadState,
  error,
  exportMessage,
  onExport,
  receiptHref,
  showAccess = false,
  onToggleAccess,
  access,
}: {
  agentId: string;
  model: WeeklyScreenModel | null;
  loadState: LoadState;
  error: WeeklyFetchError | null;
  exportMessage: string | null;
  onExport: (format: ExportFormat) => void;
  receiptHref: (taskId: string) => string;
  showAccess?: boolean;
  onToggleAccess?: () => void;
  access?: ReactNode;
}) {
  const errorCopy = error ? bookErrorCopy(error) : null;
  const ready = loadState === 'ready' && model != null;

  return (
    <article className="weekly-stub">
      <header className="weekly-head">
        <div>
          <div className="weekly-wordmark">Chit402</div>
          <p className="weekly-tagline">who paid which call</p>
        </div>
        <div className="weekly-head-actions">
          {agentId ? <span className="weekly-agent">agent {agentId}</span> : null}
          {ready && (
            <>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => onExport('csv')}>
                Export CSV
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onExport('json')}>
                JSON
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onExport('html')}>
                HTML
              </button>
              {onToggleAccess && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onToggleAccess}>
                  {showAccess ? 'Hide session' : 'Change session'}
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {showAccess && access}

      {loadState === 'loading' && <p className="weekly-status">Loading the weekly book.</p>}

      {loadState === 'error' && errorCopy && (
        <section className="weekly-status" role="alert" data-testid="weekly-error">
          <h2>{errorCopy.title}</h2>
          <p>{errorCopy.body}</p>
        </section>
      )}

      {ready && model && (
        <div data-testid="weekly-ready">
          <p className="weekly-kicker">WEEKLY BOOK</p>
          <h1 className="weekly-title">Last 7 days</h1>
          <p className="weekly-bounds" data-testid="weekly-bounds">
            <span>{model.bounds.from}</span>
            <span className="weekly-bounds-sep">to</span>
            <span>{model.bounds.to}</span>
          </p>

          <div className="weekly-tiles">
            <section className="weekly-tile" data-testid="weekly-spend">
              <div className="weekly-tile-k">SPEND</div>
              <div className="weekly-tile-v">{model.spend}</div>
              <div className="weekly-tile-sub">Collected USDC</div>
            </section>
            <section className="weekly-tile" data-testid="weekly-paid">
              <div className="weekly-tile-k">PAID CALLS</div>
              <div className="weekly-tile-v">{model.paidCalls}</div>
            </section>
            <section className="weekly-tile" data-testid="weekly-payees">
              <div className="weekly-tile-k">PAYEES</div>
              <div className="weekly-tile-v">{model.payees.value}</div>
              {model.payees.detail ? <div className="weekly-tile-sub">{model.payees.detail}</div> : null}
              <div className="weekly-tile-sub">{model.payees.caption}</div>
            </section>
            <section className="weekly-tile" data-testid="weekly-receipts">
              <div className="weekly-tile-k">COLLECTED OR INGESTED RECEIPTS</div>
              <div className="weekly-tile-v">{model.receipts}</div>
            </section>
          </div>

          <p className="weekly-owed" data-testid="weekly-owed">{model.owed}</p>

          <div className="weekly-band">
            <section data-testid="weekly-top">
              <h2 className="weekly-section">TOP PAYEES</h2>
              {model.topPayees.unavailable ? (
                <p>unavailable</p>
              ) : (
                <ul className="weekly-top-list">
                  {model.topPayees.rows.map((row, index) => (
                    <li key={`${index}:${row.title}`}>
                      <span className="weekly-payee" title={row.title}>{row.display}</span>
                      <span>{row.spend}</span>
                      <span>{row.payments}</span>
                    </li>
                  ))}
                </ul>
              )}
              {model.topPayees.more ? <p className="weekly-more">{model.topPayees.more}</p> : null}
            </section>
            <section data-testid="weekly-coverage">
              <h2 className="weekly-section">THIS WEEK</h2>
              <p>{model.coverage}</p>
            </section>
          </div>

          {model.empty ? (
            <p className="weekly-empty" data-testid="weekly-empty">
              {WEEKLY_EMPTY_COPY}{' '}
              <Link to="/docs/chit-in-15-lines">Quickstart</Link>
            </p>
          ) : (
            <div className="weekly-table-wrap">
              <table className="weekly-table">
                <thead>
                  <tr>
                    <th>TIME</th>
                    <th>{model.column}</th>
                    <th>CALL</th>
                    <th>AMOUNT</th>
                    <th>RECEIPT</th>
                  </tr>
                </thead>
                <tbody>
                  {model.rows.map((row) => (
                    <tr key={row.key}>
                      <td data-label="TIME">{row.time}</td>
                      <td data-label={model.column}>
                        <span className="weekly-payee" title={row.payee.title}>{row.payee.display}</span>
                      </td>
                      <td data-label="CALL">{row.call}</td>
                      <td data-label="AMOUNT">{row.amount}</td>
                      <td data-label="RECEIPT">
                        {row.taskId ? (
                          <a href={receiptHref(row.taskId)} target="_blank" rel="noopener noreferrer">
                            verify
                          </a>
                        ) : (
                          'unavailable'
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <p className="weekly-caption" data-testid="weekly-stamps">{model.stamps}</p>
          {model.nano ? <p className="weekly-caption" data-testid="weekly-nano">{model.nano}</p> : null}
          {exportMessage ? <p className="weekly-status">{exportMessage}</p> : null}
        </div>
      )}
    </article>
  );
}
