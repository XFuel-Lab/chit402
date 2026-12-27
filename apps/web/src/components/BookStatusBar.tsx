export default function BookStatusBar({
  sample,
  signedIn,
  loading = false,
  agentId,
  onConnect,
  onDisconnect,
  showSampleToggle = false,
  sampleOn = false,
  onToggleSample,
}: {
  sample: boolean;
  signedIn: boolean;
  loading?: boolean;
  agentId?: string;
  onConnect: () => void;
  onDisconnect?: () => void;
  showSampleToggle?: boolean;
  sampleOn?: boolean;
  onToggleSample?: () => void;
}) {
  return (
    <div className="book-status-bar" role="status">
      <div className="book-status-copy">
        {loading ? (
          <span>Loading your live book</span>
        ) : sample ? (
          <span>Viewing sample treasury</span>
        ) : signedIn ? (
          <span>Live book{agentId ? ` for agent ${agentId}` : ''}</span>
        ) : (
          <span>Viewing sample treasury</span>
        )}
      </div>
      <div className="book-status-actions">
        {showSampleToggle && onToggleSample ? (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onToggleSample}>
            {sampleOn ? 'Hide sample data' : 'Show sample data'}
          </button>
        ) : null}
        {signedIn && onDisconnect ? (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onDisconnect}>
            Sign out
          </button>
        ) : (
          <button type="button" className="btn btn-primary btn-sm" onClick={onConnect}>
            Connect your book
          </button>
        )}
      </div>
    </div>
  );
}
