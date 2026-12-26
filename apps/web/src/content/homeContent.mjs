/** Chit home copy. ChitHome.tsx and the static HTML generator both read this. */

export const HOME_SNIPPET_API = 'https://api.chit402.com/v1';

export const dropInSnippet = `import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import { privateKeyToAccount } from 'viem/accounts';

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.EVM_PRIVATE_KEY) });
const fetchWithPayment = wrapFetchWithPayment(fetch, client);

const res = await fetchWithPayment('${HOME_SNIPPET_API}/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'xfuel/auto', messages: [{ role: 'user', content: 'Say hello in five words.' }] }),
});
const paid = await res.json();
console.log(paid.xfuel.verify_url); // signed receipt`;

export const partnerKeySnippet = `const res = await fetch('${HOME_SNIPPET_API}/chat/completions', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-API-Key': process.env.CHIT402_API_KEY,
  },
  body: JSON.stringify({
    model: 'xfuel/auto',
    messages: [{ role: 'user', content: 'Say hello in five words.' }],
  }),
});
const paid = await res.json();
console.log(paid.xfuel.verify_url); // signed receipt`;

// One-line swap: 'Your agents spent this week. On what, and with whom?'
export const HOME_H1 = 'Your agents spent money this week. On what, and with whom?';

export const HOME_TITLE = 'Chit402: receipts for what your agents spend';

export const homeContent = {
  h1: HOME_H1,
  subhead:
    'A receipt for everyone, and a book for business. Open one page, know in five seconds what agents spent, and hand your accountant or boss proof that checks out without chasing logs. $0.002 per receipt.',
  pricingHref: '/pricing',
  pricingLabel: '$0.002 per receipt',
  bookHref: '/book',
  bookLabel: 'See what your agents spent',
  checkHref: '/check',
  checkLabel: 'Verify any receipt',
  bookDoorTitle: 'See what your agents spent',
  bookDoorBody: 'Open the book and export an accountant-ready pack.',
  checkDoorTitle: 'Verify any receipt',
  checkDoorBody: 'Check any receipt in one click. No account needed.',
  verifyLabel: 'Verify live receipt',
  dropInDocsHref: '/docs/chit-in-15-lines',
  dropInDocsLabel: 'Drop-in docs',
  checkYourself: 'Check it yourself:',
  checkLinks: [
    { href: '/check', label: 'Check a receipt', internal: true },
    { href: '/audit', label: 'Audit a wallet', internal: true },
    {
      href: 'https://api.chit402.com/v1/receipts/tree/head',
      label: "Today's receipt root, published on Base and Solana",
      internal: false,
    },
    { href: '/trust', label: 'Pin our issuer key', internal: true },
  ],
  ninetyTitle: '90-second drop-in',
  payPerCall: 'Pay per call (x402)',
  partnerKey: 'Partner API key',
  alsoWorksTitle: 'Also works',
  alsoWorksBody: 'The same book works with secondary adapters and orchestration stacks.',
  adapters: [
    { href: '/docs/eliza', label: 'Eliza plugin' },
    { href: '/docs/cloudflare', label: 'Cloudflare' },
    { href: '/docs/acp', label: 'Virtuals ACP' },
    { href: '/docs/openclaw', label: 'OpenClaw' },
    { href: '/docs/swarm-platforms', label: 'Olas + Theoriq' },
    { href: '/docs/framework-adapters', label: 'Framework adapters' },
  ],
  rowTitle: 'What you get',
  cards: [
    {
      heading: 'Spend you can see',
      body: 'Open one page and know in five seconds what your agents spent.',
    },
    {
      heading: 'Proof you can hand over',
      body: 'Give your accountant or boss a receipt that checks out without chasing logs.',
    },
    {
      heading: 'A book for the business',
      body: 'Keep the week of spend in one place and export a pack the books can use.',
    },
  ],
  doorsHref: '/doors',
  doorsLabel: '/doors',
  publicVerifyLabel: 'public verify',
  footerLinks: [
    { href: '/trust', label: 'Trust', internal: true },
    { href: '/activity', label: 'Activity', internal: true },
    { href: '/audit', label: 'Audit', internal: true },
  ],
  githubLabel: 'GitHub',
};

export function ninetyLead(verifyUrl) {
  return [
    'Developers can add Chit to a chat client in about 90 seconds. Pay per call over x402 (HTTP 402, USDC on Base and Solana), or use a partner API key. Either path returns a signed receipt you can ',
    { link: { href: verifyUrl, label: homeContent.publicVerifyLabel, blank: true } },
    '. Install guides for chat clients, Eliza, ACP, MCP, and peers: ',
    { link: { href: homeContent.doorsHref, label: homeContent.doorsLabel, internal: true } },
    '.',
  ];
}

export function homeStaticModel({ verifyUrl, githubUrl }) {
  return {
    h1: homeContent.h1,
    sections: [
      {
        paragraphs: [homeContent.subhead, homeContent.checkYourself],
        links: [
          { href: homeContent.pricingHref, label: homeContent.pricingLabel },
          { href: homeContent.bookHref, label: homeContent.bookLabel },
          { href: homeContent.checkHref, label: homeContent.checkLabel },
          { href: verifyUrl, label: homeContent.verifyLabel, blank: true },
          { href: homeContent.dropInDocsHref, label: homeContent.dropInDocsLabel },
          ...homeContent.checkLinks,
        ],
        cards: [
          { heading: homeContent.bookDoorTitle, body: homeContent.bookDoorBody },
          { heading: homeContent.checkDoorTitle, body: homeContent.checkDoorBody },
        ],
      },
      {
        heading: homeContent.ninetyTitle,
        paragraphs: [ninetyLead(verifyUrl)],
        cards: [
          { heading: homeContent.payPerCall, pre: [dropInSnippet] },
          { heading: homeContent.partnerKey, pre: [partnerKeySnippet] },
        ],
      },
      {
        heading: homeContent.alsoWorksTitle,
        paragraphs: [homeContent.alsoWorksBody],
        links: homeContent.adapters,
      },
      {
        heading: homeContent.rowTitle,
        cards: homeContent.cards,
      },
      {
        links: [
          { href: githubUrl, label: homeContent.githubLabel, blank: true },
          ...homeContent.footerLinks,
        ],
      },
    ],
  };
}
