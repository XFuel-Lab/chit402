import { useState } from 'react';

export default function BookActionBar({
  alerts,
  onDownload,
  shareUrl,
  shareLabel,
  shareHint,
  downloadDisabled = false,
}: {
  alerts: string[];
  onDownload: () => void;
  shareUrl: string;
  shareLabel: string;
  shareHint: string;
  downloadDisabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="book-action-wrap">
      {alerts.length > 0 ? (
        <div className="book-exception-banner" role="status">
          {alerts.map((alert) => (
            <p key={alert}>{alert}</p>
          ))}
        </div>
      ) : null}
      <div className="book-action-bar">
        <button type="button" className="btn btn-primary btn-sm" onClick={onDownload} disabled={downloadDisabled}>
          Download Accountant Pack
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          title={shareHint}
          onClick={() => {
            void navigator.clipboard.writeText(shareUrl).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1600);
            }).catch(() => {});
          }}
        >
          {copied ? 'Copied' : shareLabel}
        </button>
      </div>
      <p className="book-muted">{shareHint}</p>
    </div>
  );
}
