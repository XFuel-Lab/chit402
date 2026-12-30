/**
 * Post-build script to generate route-specific HTML files with unique titles,
 * meta descriptions, and crawler-visible H1 + lede content.
 * Per WHITEPAPER Section 3.5: crawlers that fetch without JS must see unique titles
 * and content (H1 + first ~150 words).
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STATIC_ROUTES, contentForRoute, indexHtmlForBuild, injectStatic, loadChitStaticEnv } from './static-html.mjs';
import { HOME_TITLE } from '../src/content/homeContent.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// CHIT_PRERENDER_DIST is for tests only and must never be set in Vercel env.
const distDir = process.env.CHIT_PRERENDER_DIST
  ? resolve(process.env.CHIT_PRERENDER_DIST)
  : join(__dirname, '..', 'dist');

export const ROUTE_CONTENT = {
  '/agent-shop': {
    title: 'The till for an agent shop | Chit',
    h1: 'Your SEO bot spent it. You hold the book.',
    lede: 'Chit is the till for an agent shop. Stamp receipts onto the possession book — pay HTTP 402 USDC on Base or Solana (a quoted price and a receipt for every call) via the /v1 wire or install doors. We are the till, not the Chief of SEO. Show the client the book, not a screenshot.',
  },
  '/docs': {
    title: HOME_TITLE,
    h1: 'Build on Chit402',
    lede: 'Possession book first — who paid which call; hold verify_url; export, policy, evidence. Install wires live on /doors. Public beta at api.chit402.com. USDC on Base and Solana.',
  },
  '/doors': {
    title: 'Install doors — wires into the book | Chit402',
    h1: 'Doors',
    lede:
      'Ways into the possession book. Start with TypeScript, MCP, or the sidecar. Keyless x402, or a partner API key. Who paid which call; hold verify_url.',
  },
  '/products': {
    title: 'Products — Stamp, Private Desk, Attest | Chit402',
    h1: 'Three seats on the possession book.',
    lede:
      'Book-first products: Stamp ($0.002 signed receipt every hop), Private Desk (vendor-blind routing cost + 1%), Private + Attest. Tier-2 settlement proofs are off while we upgrade the proving system; standard $0.002 receipts are unaffected. Who paid which call; hold verify_url and book rows.',
  },
  '/docs/chit-in-15-lines': {
    title: 'Chat /v1 wire | Chit402',
    h1: 'Chat /v1 wire',
    lede: 'Chit is the possession book after USDC settle. This page is the wire-compat install at https://api.chit402.com/v1 — paid x402 door only, no public demo key.',
  },
  '/docs/1f916-link': {
    title: '1F916 Agent Record link (draft v0) | Chit402',
    h1: '1F916 Agent Record link',
    lede: 'Draft v0, feedback welcome. Specimen 1 and Specimen 2 are stamped Chit402 listing payouts. Listing 55 has its receipt at https://api.chit402.com/receipt/foreign-x402-muq262x0-1467b076fc62 and listing 45 at https://api.chit402.com/receipt/foreign-x402-muq264r9-69896464bb19. Both public receipts are unsigned shells, so chit402-verify exits 2 COULD_NOT_CHECK on them. https://1f916.ai/post/7404',
  },
  '/docs/eliza': {
    title: 'Eliza plugin | Chit402',
    h1: 'Eliza plugin',
    lede: '@xfuel/plugin-elizaos routes Eliza TEXT_SMALL/LARGE through Chit402 with USDC budget caps and collected verify_url receipts.',
  },
  '/docs/framework-adapters': {
    title: 'LangChain + AI SDK | Chit402',
    h1: 'Framework adapters',
    lede: 'Swap compatible baseURL to api.chit402.com/v1, pay USDC on Base, hold verify_url. Thin helpers for LangChain and Vercel AI SDK adapters.',
  },
  '/docs/langchain': {
    title: 'LangChain adapter | Chit402',
    h1: 'LangChain adapter',
    lede: 'LangChain adapter pointed at api.chit402.com/v1 with partner or x402-paid key. Extract verify_url from xfuel extension or headers.',
  },
  '/docs/ai-sdk': {
    title: 'Vercel AI SDK adapter | Chit402',
    h1: 'AI SDK adapter',
    lede: 'createChit wrapper for Vercel AI SDK — same Chit baseURL, USDC budget, verify_url receipt.',
  },
  '/docs/cloudflare': {
    title: 'Cloudflare Agents | Chit402',
    h1: 'Cloudflare Agents',
    lede: 'Point Workers at api.chit402.com/v1 or run chit402-sidecar to stamp receipts from any upstream.',
  },
  '/docs/cloudflare-x402': {
    title: 'Cloudflare Monetization Gateway receipts | Chit402',
    h1: 'Cloudflare Monetization Gateway',
    lede: 'Pay an x402 v2 API settled by Coinbase on Base, POST PAYMENT-RESPONSE to Chit, and keep verify_url. Evidence is foreign_ingest. US-only closed beta. Base USDC only.',
  },
  '/docs/openclaw': {
    title: 'OpenClaw skill | Chit402',
    h1: 'OpenClaw',
    lede: 'Pasteable OpenClaw SKILL.md — baseURL swap, USDC caps, return verify_url to the principal.',
  },
  '/docs/acp': {
    title: 'Virtuals ACP | Chit402',
    h1: 'Virtuals ACP',
    lede: 'Keep ACP settle for agent commerce; send inference spend through Chit for hub, model, amount, verify_url.',
  },
  '/docs/swarm-platforms': {
    title: 'Olas + Theoriq | Chit402',
    h1: 'Swarm platforms',
    lede: 'Olas and Theoriq runners — same beachhead: chat-completions baseURL swap, USDC budget, hold verify_url.',
  },
  '/docs/olas': {
    title: 'Olas | Chit402',
    h1: 'Olas',
    lede: 'Point chat-completions clients at api.chit402.com/v1. Hold verify_url — no deep Olas fork.',
  },
  '/docs/theoriq': {
    title: 'Theoriq | Chit402',
    h1: 'Theoriq',
    lede: 'Swarm orchestration stays yours; Chit402 is the inference receipt book.',
  },
  '/docs/receipt-check': {
    title: 'Receipt check | Chit402',
    h1: 'Receipt check',
    lede: 'Recompute public receipt hashes from published preimages, and check the signed issuer key history.',
  },
  '/check': {
    title: 'Receipt check | Chit402',
    h1: 'Receipt check',
    lede: 'Paste a receipt, a receipt id, or a receipt URL. Free. The verdict matches chit402-verify. No account.',
  },
  '/docs/verify': {
    title: 'Verify | Chit402',
    h1: 'Verify',
    lede: 'Exit codes for chit402-verify and the reason each Details link names.',
  },
  '/docs/private-spend': {
    title: 'Private Spend | Chit402',
    h1: 'Private Spend',
    lede: 'vendor_blind mode for possession sessions. Providers see gateway traffic, not buyer topology. Gateway-trusted — not prompt encryption.',
  },
  '/trust': {
    title: 'Issuer trust | Chit402',
    h1: 'Issuer trust',
    lede:
      'Current ES256 issuer key for Chit402 receipts: the JWKS URL, the kid (RFC 7638 thumbprint), and how to run chit402-verify. The private key is never published.',
  },
  '/board': {
    title: 'Board — endpoint reports | Chit402',
    h1: 'Endpoint reports',
    lede: 'Public reports of endpoints agents actually paid. Each post cites a receipt on the poster\'s own book and costs the $0.002 stamp. Text is plain text. House, self, and foreign rows are labeled.',
  },
  '/audit': {
    title: 'Spend audit — Base and Solana USDC out | Chit402',
    h1: 'Spend audit',
    lede: 'Paste a Base or Solana wallet. This page reads USDC sent from that address in the last seven days and checks each transfer against the public Chit receipt. No signup. Your private book stays off this page.',
  },
  '/activity': {
    title: 'Activity — door receipts | Chit402',
    h1: 'Door traffic',
    lede: 'Public door traffic for Chit402: signed USDC x402 receipts, unique payers, and protocol fees. Counts only from GET /stats/door — not a chain explorer or vanity scoreboard.',
  },
  '/pricing': {
    title: 'Pricing — standard receipt $0.002 USDC | Chit402',
    h1: 'Pay for a collected hop.',
    lede:
      'POST /v1/chat/completions at api.chit402.com charges a quoted price and gives a receipt for every call, paid in USDC on Base and Solana. Standard signed receipt $0.002 USDC (amount 2000) every hop; provider routing cost + 1%. Signed receipt and verify_url included.',
  },
  '/book': {
    title: 'Principal book — spend dashboard | Chit',
    h1: 'Who paid which call — spend ledger for your agents.',
    lede: 'Specimen book on first visit (not live money), then possession-gated last-N rows from GET|POST /v1/agents/:agent_id/book for the treasury desk that funds agents.',
  },
  '/register': {
    title: 'Register agent — hold the book | Chit402',
    h1: 'Hold the book after a paid call',
    lede: 'Bind an agent wallet to a collected receipt via POST /v1/agents/register. Receive agent_id and possession session for GET|POST /v1/agents/:agent_id/book. Demo receipts do not qualify.',
  },
  '/book-bot': {
    title: 'Paste this. The shop gets a till | Chit',
    h1: 'Paste this. The shop gets a till.',
    lede: 'Paste this prompt into Grok, ChatGPT, or any agent. It interviews your stack once, then every job you run records agent / job / $Y / settled y/n by pointing a compatible chat baseURL at https://api.chit402.com/v1.',
  },
  '/v1': {
    title: 'Pay /v1/chat/completions | Chit',
    h1: 'Bot drop-in. Wallet pays. You hold the book.',
    lede: 'Possession book stamps spend from the public /v1 wire (baseURL https://api.chit402.com/v1). POST /v1/chat/completions charges a quoted price and gives a receipt for every call, paid in USDC on Base and Solana. Without payment or a partner key, the gateway returns HTTP 402.',
  },
};

function truncateDescription(text, maxLen = 155) {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3).replace(/\s+\S*$/, '') + '...';
}

/**
 * Every replacement is a function so "$&", "$'" or "$1" in a title or lede
 * is inserted literally, never read as a replace pattern (same rule as middleware.ts).
 */
export function transformHtml(html, route, { title, h1, lede }) {
  const description = truncateDescription(lede);
  const canonicalUrl = `https://www.chit402.com${route}`;
  const ogImage = 'https://www.chit402.com/og-image.png';
  
  let result = html
    .replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`)
    .replace(
      /<meta name="description" content="[^"]*" \/>/,
      () => `<meta name="description" content="${description}" />`
    )
    .replace(
      /<meta property="og:title" content="[^"]*" \/>/,
      () => `<meta property="og:title" content="${title}" />`
    )
    .replace(
      /<meta property="og:description" content="[^"]*" \/>/,
      () => `<meta property="og:description" content="${description}" />`
    )
    .replace(
      /<meta property="og:url" content="[^"]*" \/>/,
      () => `<meta property="og:url" content="${canonicalUrl}" />`
    )
    .replace(
      /<meta property="og:image" content="[^"]*" \/>/,
      () => `<meta property="og:image" content="${ogImage}" />`
    )
    .replace(
      /<meta name="twitter:title" content="[^"]*" \/>/,
      () => `<meta name="twitter:title" content="${title}" />`
    )
    .replace(
      /<meta name="twitter:description" content="[^"]*" \/>/,
      () => `<meta name="twitter:description" content="${description}" />`
    );

  const canonicalLink = `<link rel="canonical" href="${canonicalUrl}" />`;
  result = result.replace(/<\/head>/, () => `  ${canonicalLink}\n</head>`);

  const crawlerBlock = `
  <noscript>
    <article style="max-width:640px;margin:2rem auto;padding:1rem;font-family:system-ui,sans-serif;">
      <h1>${h1}</h1>
      <p>${lede}</p>
    </article>
  </noscript>`;

  result = result.replace(
    /<div id="root"><\/div>/,
    () => `<div id="root"></div>${crawlerBlock}`
  );

  return result;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const indexHtml = readFileSync(join(distDir, 'index.html'), 'utf8');
  const { env, verifyUrl } = loadChitStaticEnv();

  for (const [route, content] of Object.entries(ROUTE_CONTENT)) {
    const routeDir = join(distDir, route.slice(1));
    const routeHtml = join(routeDir, 'index.html');
    
    if (!existsSync(routeDir)) {
      mkdirSync(routeDir, { recursive: true });
    }
    
    let newHtml = transformHtml(indexHtml, route, content);
    if (route === '/check') {
      newHtml = newHtml
        .replace(/\s*<link rel="preconnect" href="https:\/\/fonts\.googleapis\.com" \/>/, '')
        .replace(/\s*<link rel="preconnect" href="https:\/\/fonts\.gstatic\.com" crossorigin \/>/, '')
        .replace(/\s*<link href="https:\/\/fonts\.googleapis\.com\/css2\?[^"]+" rel="stylesheet" \/>/, '')
        .replace('</head>', '  <meta name="referrer" content="no-referrer" />\n</head>');
    }
    if (STATIC_ROUTES.includes(route)) {
      const page = contentForRoute(route, env, verifyUrl);
      if (!page) throw new Error(`missing static page for ${route}`);
      newHtml = injectStatic(newHtml, page);
    }
    writeFileSync(routeHtml, newHtml);
    console.log(`✓ Generated ${route}/index.html`);
    console.log(`  Title: "${content.title}"`);
    console.log(`  H1: "${content.h1}"`);
  }

  writeFileSync(join(distDir, 'index.html'), indexHtmlForBuild(indexHtml));

  console.log(`\n✅ Prerender complete: ${Object.keys(ROUTE_CONTENT).length} route-specific HTML files with crawler content.`);
}
