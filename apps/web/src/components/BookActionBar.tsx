import { useState } from 'react';

export default function BookActionBar({
  alerts,
  onDownload,
  shareUrl,
}: {
  alerts: string[];
  onDownload: () => void;
  shareUrl: string;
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
        <button type="button" className="btn btn-primary btn-sm" onClick={onDownload}>
          Download Accountant Pack
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            void navigator.clipboard.writeText(shareUrl).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1600);
            }).catch(() => {});
          }}
        >
          {copied ? 'Copied' : 'Share Read-Only Link'}
        </button>
      </div>
    </div>
  );
}
