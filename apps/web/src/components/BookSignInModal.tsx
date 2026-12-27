import { type FormEvent } from 'react';

export default function BookSignInModal({
  open,
  agentId,
  bookKey,
  showKey,
  hint,
  error,
  loading,
  onAgentId,
  onBookKey,
  onToggleShow,
  onSubmit,
  onClose,
}: {
  open: boolean;
  agentId: string;
  bookKey: string;
  showKey: boolean;
  hint: string | null;
  error?: string | null;
  loading: boolean;
  onAgentId: (value: string) => void;
  onBookKey: (value: string) => void;
  onToggleShow: () => void;
  onSubmit: (event: FormEvent) => void;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <div className="book-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="book-modal card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="book-signin-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="book-drawer-head">
          <h2 id="book-signin-title">Connect your book</h2>
          <button type="button" className="book-ghost-action" aria-label="Close" onClick={onClose}>Close</button>
        </div>
        <p className="book-modal-copy">
          Enter your agent ID and book key from your first paid call.
        </p>
        <form onSubmit={onSubmit} className="book-access-form">
          <label className="book-field">
            <span className="book-field-label">Agent ID</span>
            <input
              className="input"
              type="number"
              min={1}
              step={1}
              placeholder="e.g. 7"
              value={agentId}
              onChange={(event) => onAgentId(event.target.value)}
              autoComplete="off"
            />
          </label>
          <label className="book-field">
            <span className="book-field-label">Book key</span>
            <div className="book-session-row">
              <input
                className="input"
                type={showKey ? 'text' : 'password'}
                placeholder="from your first paid call"
                value={bookKey}
                onChange={(event) => onBookKey(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
              <button type="button" className="btn btn-secondary btn-sm" onClick={onToggleShow}>
                {showKey ? 'Hide' : 'Show'}
              </button>
            </div>
          </label>
          {hint ? <p className="book-credential-hint" role="alert">{hint}</p> : null}
          {error ? <p className="book-credential-hint" role="alert">{error}</p> : null}
          <div className="book-access-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={loading}>
              {loading ? 'Loading' : 'Open my book'}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
