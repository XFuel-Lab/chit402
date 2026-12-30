import { useCallback, useEffect, useState } from 'react';
import {
  bookWebhookErrorCopy,
  bookWebhookRequest,
  lastDeliveryCopy,
  webhookHostCopy,
} from '../lib/bookWebhookPanel.mjs';

type WebhookConfig = {
  url_host?: string | null;
  deliveries?: number;
  failures?: number;
  lastStatus?: number | null;
  lastError?: string | null;
};

type Props = {
  apiV1: string;
  agentId: number;
  session: string;
};

export default function BookWebhookPanel({ apiV1, agentId, session }: Props) {
  const [urlDraft, setUrlDraft] = useState('');
  const [webhook, setWebhook] = useState<WebhookConfig | null>(null);
  const [secretOnce, setSecretOnce] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadWebhook = useCallback(async () => {
    const req = bookWebhookRequest(apiV1, { agentId, session, method: 'GET' });
    let res: Response;
    try {
      res = await fetch(req.url, req.init);
    } catch {
      setMessage(bookWebhookErrorCopy(null));
      return;
    }
    if (!res.ok) {
      setMessage(bookWebhookErrorCopy(res.status));
      return;
    }
    try {
      const data = await res.json() as { webhook?: WebhookConfig | null };
      setWebhook(data.webhook || null);
      setMessage(null);
    } catch {
      setMessage(bookWebhookErrorCopy(null));
    }
  }, [agentId, apiV1, session]);

  useEffect(() => {
    void loadWebhook();
  }, [loadWebhook]);

  const connect = async () => {
    const url = urlDraft.trim();
    if (!url) {
      setMessage('Enter a webhook URL.');
      return;
    }
    setBusy(true);
    setMessage(null);
    const req = bookWebhookRequest(apiV1, { agentId, session, method: 'PUT', url });
    let res: Response;
    try {
      res = await fetch(req.url, req.init);
    } catch {
      setBusy(false);
      setMessage(bookWebhookErrorCopy(null));
      return;
    }
    let body: { webhook?: WebhookConfig | null; secret_once?: string; message?: string } = {};
    try {
      body = await res.json();
    } catch {
      body = {};
    }
    setBusy(false);
    if (!res.ok) {
      setMessage(bookWebhookErrorCopy(res.status, body.message));
      return;
    }
    setWebhook(body.webhook || null);
    setSecretOnce(typeof body.secret_once === 'string' ? body.secret_once : null);
    setCopied(false);
    setUrlDraft('');
  };

  const disconnect = async () => {
    setBusy(true);
    setMessage(null);
    const req = bookWebhookRequest(apiV1, { agentId, session, method: 'DELETE' });
    let res: Response;
    try {
      res = await fetch(req.url, req.init);
    } catch {
      setBusy(false);
      setMessage(bookWebhookErrorCopy(null));
      return;
    }
    setBusy(false);
    if (!res.ok) {
      setMessage(bookWebhookErrorCopy(res.status));
      return;
    }
    setWebhook(null);
    setSecretOnce(null);
    setCopied(false);
  };

  const copySecret = async () => {
    if (!secretOnce) return;
    try {
      await navigator.clipboard.writeText(secretOnce);
      setCopied(true);
    } catch {
      setMessage('Could not copy the signing secret. Copy it from the screen.');
    }
  };

  const host = webhookHostCopy(webhook);

  return (
    <section className="card book-webhook-panel" style={{ marginBottom: '1.25rem' }}>
      <h3 style={{ marginBottom: '0.5rem' }}>Send receipts to another tool</h3>
      <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', lineHeight: 1.55, marginBottom: '0.85rem' }}>
        This sends each paid receipt to a Zapier, Make, n8n or similar webhook URL.
      </p>
      {webhook && host ? (
        <div>
          <p style={{ marginBottom: '0.35rem' }}>
            Connected to <strong>{host}</strong>
          </p>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem', marginBottom: '0.75rem' }}>
            {lastDeliveryCopy(webhook)}
          </p>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void disconnect()}>
            Disconnect
          </button>
        </div>
      ) : (
        <div className="book-policy-form" style={{ display: 'grid', gap: '0.75rem' }}>
          <label style={{ display: 'grid', gap: '0.35rem', fontSize: '0.9rem' }}>
            Webhook URL
            <input
              type="url"
              value={urlDraft}
              onChange={(event) => setUrlDraft(event.target.value)}
              placeholder="https://"
              autoComplete="off"
            />
          </label>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void connect()}>
            Connect
          </button>
        </div>
      )}
      {secretOnce ? (
        <div style={{ marginTop: '0.85rem' }}>
          <p style={{ fontSize: '0.88rem', marginBottom: '0.35rem' }}>
            Copy this signing secret now. It is shown once. Check that each delivery has
            {' '}
            <code>X-Chit-Signature</code>
            {' '}
            equal to
            {' '}
            <code>sha256=</code>
            {' '}
            plus the HMAC-SHA256 of the raw body with this secret.
          </p>
          <code style={{ display: 'block', wordBreak: 'break-all', marginBottom: '0.5rem' }}>{secretOnce}</code>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copySecret()}>
            {copied ? 'Copied' : 'Copy secret'}
          </button>
        </div>
      ) : null}
      {message ? (
        <p className="book-empty-teach" role="alert" style={{ marginTop: '0.75rem' }}>{message}</p>
      ) : null}
    </section>
  );
}
