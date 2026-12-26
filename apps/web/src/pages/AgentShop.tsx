import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { getApiV1 } from '../apiHost';
import { getHostConfig } from '../hostConfig';

function getSnippet(apiV1: string) {
  return `curl -sS -D - ${apiV1}/chat/completions \\
  -H "Content-Type: application/json" \\
  -d '{}'
# → HTTP 402 — pay USDC, retry with X-PAYMENT`;
}

function getFetch(apiV1: string) {
  return `const res = await fetch('${apiV1}/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: 'xfuel/auto',
    messages: [{ role: 'user', content: 'Say hello in 5 words.' }],
  }),
});
// Use chit402-sdk or wallet payer to satisfy 402`;
}

export default function AgentShop() {
  const config = getHostConfig();
  const productName = config.name;
  const apiV1 = getApiV1();
  const SNIPPET = getSnippet(apiV1);
  const FETCH = getFetch(apiV1);

  useEffect(() => {
    document.title = `The till for an agent shop | ${productName}`;
  }, [productName]);

  return (
    <div className="page docs-page">
      <div className="container" style={{ maxWidth: 720 }}>
        <header className="page-header">
          <span className="docs-kicker">Agent Shop</span>
          <h1>Your SEO bot spent it. You hold the book.</h1>
          <p>
            {productName} is the till for an agent shop. POST to{' '}
            <a href={apiV1}>{apiV1}/chat/completions</a>, pay the HTTP 402 in USDC
            on Base or Solana (a quoted price and a receipt for every call), and you hold the book. We are the till, not the Chief of SEO.
            Show the client the book, not a screenshot. Every receipt is issuer-signed (ES256).
            The signature does not prove USDC moved.
            Book is possession-gated <code>GET|POST /v1/agents/:agent_id/book</code>.
          </p>
        </header>

        <section className="docs-section">
          <h2>How do I set up an agent shop till in four minutes?</h2>
          <ol style={{ color: '#8a8a9a', paddingLeft: '1.2rem', lineHeight: 1.8 }}>
            <li>POST to <code>{apiV1}/chat/completions</code>.</li>
            <li>Probe the 402 with <code>curl</code> (empty body) to read payment requirements.</li>
            <li>Pay the 402 in USDC on Base or Solana (SDK, Eliza, or wallet payer).</li>
            <li>Call <code>GET /v1/agents/:agent_id/book</code> to retrieve the spend log for your client.</li>
          </ol>
        </section>

        <section className="docs-section">
          <h2>What do I show the client instead of a screenshot?</h2>
          <p style={{ color: '#8a8a9a', lineHeight: 1.7 }}>
            The book. <code>GET|POST /v1/agents/:agent_id/book</code> returns hub, model, and amount
            for every collected receipt. The client sees exactly what the agent spent, not a
            dashboard screenshot you redacted. Possession-gated means only the session that paid
            can read the book.
          </p>
        </section>

        <section className="docs-section">
          <h2>Does {productName} replace my Grok Bot or Cursor loop?</h2>
          <p style={{ color: '#8a8a9a', lineHeight: 1.7 }}>
            No. {productName} is the till, not the agent. Keep your orchestration. Point it at
            <code> {apiV1}</code> instead of the provider directly. The receipt and the book
            are what you get—verifiable spend, not a replacement for your workflow.
          </p>
        </section>

        <section className="docs-section">
          <h2>Which model ids can the till stamp?</h2>
          <p style={{ color: '#8a8a9a', lineHeight: 1.7 }}>
            <code>GET /v1/models</code> lists the model ids this till can stamp on the <code>/v1</code> door.
            Theta, Akash, <code>xfuel/auto</code>, and <code>openrouter/…</code> (bring-your-own-key via{' '}
            <code>X-OpenRouter-Key</code>; Chit does not resell that inference). The receipt names hub, model, and amount.
          </p>
        </section>

        <section className="docs-section">
          <h2>How is the book different from a billing CSV?</h2>
          <p style={{ color: '#8a8a9a', lineHeight: 1.7 }}>
            A billing CSV is a report you export from your provider dashboard. The book is a
            possession-gated API endpoint that returns hub, model, and amount for every call your
            agent made. The receipt is issuer-signed (ES256). Confirm the USDC transfer separately.
            The book is held by the payer, not emailed by the vendor.
          </p>
        </section>

        <section className="docs-section">
          <h2>How do I probe the till?</h2>
          <p style={{ color: '#8a8a9a', lineHeight: 1.7, marginBottom: '1rem' }}>
            Windows: use <code>curl.exe</code>.
          </p>
          <pre className="docs-code"><code>{SNIPPET}</code></pre>
          <p style={{ color: '#8a8a9a', margin: '1.25rem 0 0.5rem' }}>Or any chat-completions client:</p>
          <pre className="docs-code"><code>{FETCH}</code></pre>
        </section>

        <nav style={{ marginTop: '2rem', display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
          <Link to="/book" className="btn btn-primary btn-sm">The book →</Link>
          <Link to="/book-bot" className="btn btn-secondary btn-sm">Book bot</Link>
          <Link to="/v1" className="btn btn-secondary btn-sm">/v1 gateway</Link>
          <Link to="/" className="btn btn-secondary btn-sm">Home</Link>
        </nav>
      </div>
    </div>
  );
}
