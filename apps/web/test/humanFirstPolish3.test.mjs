/**
 * Human-first polish PR 3. Offline source and copy invariants.
 * Each check is a strict node:assert/strict assertion (ERR_ASSERTION on failure).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homeContent, HOME_H1 } from '../src/content/homeContent.mjs';
import { checkContent, checkStaticModel } from '../src/content/checkContent.mjs';
import { receiptCheckIdFromSearch } from '../src/lib/receiptCheckCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, '..');
const repoRoot = join(webRoot, '..', '..');
const EM = '\u2014';
const TRY_ID = 'chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304';

function read(rel) {
  return readFileSync(join(webRoot, rel), 'utf8').replace(/\r\n/g, '\n');
}

function readRepo(rel) {
  return readFileSync(join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');
}

function walk(dir, files = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, files);
    else files.push(path);
  }
  return files;
}

const DEFENSIVE = /not a router|not a model shop|not a GPU shop|not a smart router|not a router shop|not a cheaper(?: inference| model)? router/i;

const SCRUBBED_WEB = [
  'src/pages/AcpDocs.tsx',
  'src/pages/AgentShop.tsx',
  'src/pages/GatewayV1.tsx',
  'src/pages/Book.tsx',
  'src/pages/Products.tsx',
  'src/pages/FrameworkAdapters.tsx',
  'src/content/pricingContent.mjs',
  'src/content/homeContent.mjs',
  'src/pages/ChitHome.tsx',
];

const SCRUBBED_DOCS = [
  'docs/POSITIONING.md',
  'docs/doors/later-adapters.md',
  'docs/doors/acp-stamp-path.md',
  'docs/product/intent-retry-grouping.md',
  'docs/product/policy-and-audit.md',
];

test('homepage two doors name /book and /check in plain English', () => {
  assert.equal(homeContent.h1, HOME_H1);
  assert.equal(HOME_H1, 'Your agents spent money this week. On what, and with whom?');
  assert.equal(
    homeContent.subhead,
    'A receipt for everyone, and a book for business. Open one page, know in five seconds what agents spent, and hand your accountant or boss proof that checks out without chasing logs. $0.002 per receipt.',
  );
  assert.equal(homeContent.bookHref, '/book');
  assert.equal(homeContent.checkHref, '/check');
  assert.equal(homeContent.bookLabel, 'See what your agents spent');
  assert.equal(homeContent.checkLabel, 'Verify any receipt');
  assert.equal(homeContent.bookDoorTitle, 'See what your agents spent');
  assert.equal(homeContent.bookDoorBody, 'Open the book and export an accountant-ready pack.');
  assert.equal(homeContent.checkDoorTitle, 'Verify any receipt');
  assert.equal(homeContent.checkDoorBody, 'Check any receipt in one click. No account needed.');
  assert.equal(homeContent.cards[0].heading, 'Spend you can see');
  assert.equal(homeContent.cards[1].heading, 'Proof you can hand over');
  assert.equal(homeContent.cards[2].heading, 'A book for the business');
  assert.equal(homeContent.subhead.includes(EM), false);
  assert.equal(homeContent.bookDoorBody.includes(EM), false);
  assert.equal(homeContent.checkDoorBody.includes(EM), false);
  for (const card of homeContent.cards) {
    assert.equal(card.body.includes(EM), false, card.heading);
    assert.equal(/hub, model|possession book|HTTP 402|USDC/i.test(card.body), false, card.heading);
  }

  const page = read('src/pages/ChitHome.tsx');
  assert.equal(page.includes('to={homeContent.bookHref}'), true);
  assert.equal(page.includes('to={homeContent.checkHref}'), true);
  assert.equal(page.includes('chit-two-doors'), true);
  assert.equal(page.includes('{homeContent.bookDoorTitle}'), true);
  assert.equal(page.includes('{homeContent.checkDoorTitle}'), true);
  assert.equal(page.includes('{homeContent.bookDoorBody}'), true);
  assert.equal(page.includes('{homeContent.checkDoorBody}'), true);
  assert.equal(page.includes('Open the book'), false);

  const hero = page.slice(page.indexOf('<section style={styles.hero}>'), page.indexOf('</section>'));
  assert.equal(hero.includes('DropInSamples'), false);
  assert.equal(hero.includes('chit-ninety-door'), false);
  assert.equal(page.indexOf('<DropInSamples') > page.indexOf('{homeContent.rowTitle}'), true);
  assert.equal(page.includes("model: 'xfuel/auto'") || read('src/content/homeContent.mjs').includes("model: 'xfuel/auto'"), true);
  assert.equal(read('src/content/homeContent.mjs').includes('paid.xfuel.verify_url'), true);
});

test('/check Try a real receipt loads the live public receipt id', () => {
  assert.equal(checkContent.tryReceiptLabel, 'Try a real receipt');
  assert.equal(checkContent.tryReceiptId, TRY_ID);
  assert.equal(checkContent.tryReceiptHref, `/check?id=${TRY_ID}`);
  assert.equal(receiptCheckIdFromSearch(`?id=${TRY_ID}`), TRY_ID);
  assert.equal(receiptCheckIdFromSearch(`id=${TRY_ID}`), TRY_ID);

  const page = read('src/pages/ReceiptCheck.tsx');
  assert.equal(page.includes('function tryRealReceipt()'), true);
  assert.equal(page.includes('const id = checkContent.tryReceiptId;'), true);
  assert.equal(page.includes('setSearchParams({ id })'), true);
  assert.equal(page.includes('setInput(id);'), true);
  assert.equal(page.includes('void runCheck(id);'), true);
  assert.equal(page.includes('onClick={tryRealReceipt}'), true);
  assert.equal(page.includes('{checkContent.tryReceiptLabel}'), true);
  assert.equal(page.includes('className="receipt-check-try"'), true);
  assert.equal(page.includes('useSearchParams()'), true);
  assert.equal(page.includes('receiptCheckQuerySync'), true);
  assert.equal(page.includes("sync.action === 'reset'"), true);
  assert.equal(page.includes('autoStarted'), false);

  const model = checkStaticModel();
  const links = model.sections.flatMap((section) => section.links || []);
  const tryLink = links.find((link) => link.label === 'Try a real receipt');
  assert.equal(tryLink && tryLink.href, `/check?id=${TRY_ID}`);
  assert.equal(JSON.stringify(model).includes(TRY_ID), true);
});

test('/audit uses Try a sample wallet and jargon-free intro copy', () => {
  const page = read('src/pages/Audit.tsx');
  assert.equal(page.includes('Try a sample wallet'), true);
  assert.equal(page.includes('Load a real public wallet to see how the spend audit looks.'), true);
  assert.equal(page.includes('Use the 1F916 specimen funder'), false);
  assert.equal(page.includes('possession book'), false);
  assert.equal(page.includes('transferWithAuthorization'), false);
  assert.equal(page.includes('Your private book stays off this page.'), true);
  assert.equal(
    page.includes('See USDC sent to each person or service, which sends have a public Chit receipt, and'),
    true,
  );
  assert.equal(page.includes('Spending limits stay on your'), true);
  assert.equal(page.includes('submit(SAMPLE_BASE_ADDRESS)'), true);
  assert.equal('Load a real public wallet to see how the spend audit looks.'.includes(EM), false);

  const prerender = read('scripts/prerender-titles.mjs');
  const auditBlock = prerender.slice(prerender.indexOf("'/audit':"), prerender.indexOf("'/activity':"));
  assert.equal(auditBlock.includes("'/audit':"), true);
  assert.equal(auditBlock.includes('possession book'), false);
  assert.equal(auditBlock.includes('Your private book stays off this page.'), true);
});

test('IssuerTrust drops the What we never publish block', () => {
  const page = read('src/pages/IssuerTrust.tsx');
  assert.equal(page.includes('What we never publish'), false);
  assert.equal(page.includes('The issuer <strong>private key</strong> is never in git'), false);
  assert.equal(page.includes('never in customer'), false);
  assert.equal(page.includes('JWKS'), true);
  assert.equal(page.includes('npx chit402-verify'), true);
  assert.equal(page.includes('Rotation policy'), true);
});

test('scrubbed pages and positioning docs drop defensive router and shop copy', () => {
  for (const rel of SCRUBBED_WEB) {
    const src = read(rel);
    assert.equal(DEFENSIVE.test(src), false, rel);
    assert.equal(/not a GPU shop/i.test(src), false, rel);
    assert.equal(/model shop/i.test(src), false, rel);
  }
  for (const rel of SCRUBBED_DOCS) {
    const src = readRepo(rel);
    assert.equal(DEFENSIVE.test(src), false, rel);
    assert.equal(/Not a smart router/.test(src), false, rel);
    assert.equal(/not a model shop/i.test(src), false, rel);
  }
  const positioning = readRepo('docs/POSITIONING.md');
  assert.equal(
    positioning.includes('A receipt for everyone, and a book for business. Open one page, know in five seconds what agents spent, and hand your accountant or boss proof that checks out without chasing logs.'),
    true,
  );
  assert.equal(read('src/pages/AgentShop.tsx').includes('lists the model ids this till can stamp'), true);
  assert.equal(read('src/pages/GatewayV1.tsx').includes('lists the model ids you can pass on this drop-in'), true);
  assert.equal(readRepo('docs/product/intent-retry-grouping.md').includes('The book is the product.'), true);
  assert.equal(readRepo('docs/product/policy-and-audit.md').includes('They sit beside the book.'), true);
  assert.equal(readRepo('docs/adr/0001-usdc-revenue-and-router-verifier-positioning.md').includes('not a router, not a model shop'), true);
});

test('apps/web/src customer copy has no remaining not-a-router or shop jargon', () => {
  const files = walk(join(webRoot, 'src')).filter((path) => /\.(?:tsx|ts|mjs|jsx|js)$/.test(path));
  assert.equal(files.length > 20, true);
  for (const abs of files) {
    const src = readFileSync(abs, 'utf8');
    const rel = abs.slice(webRoot.length + 1);
    assert.equal(/not a router/i.test(src), false, rel);
    assert.equal(/not a model shop/i.test(src), false, rel);
    assert.equal(/not a GPU shop/i.test(src), false, rel);
    assert.equal(/model shop/i.test(src), false, rel);
    assert.equal(/GPU shop/i.test(src), false, rel);
  }
});

test('Chit customer chrome keeps legal XFuel Lab attribution and drops stray product branding', () => {
  const layout = read('src/components/Layout.tsx');
  assert.equal(layout.includes('Chit402 is built by XFuel Lab.'), true);
  assert.equal(layout.includes('@xfuel/verify'), true);
  const stripped = layout
    .replaceAll('Chit402 is built by XFuel Lab.', '')
    .replaceAll('XFuel-Lab', '')
    .replaceAll('@xfuel/verify', '')
    .replaceAll('xfuelNavLinks', '');
  assert.equal(/\bXFuel\b/.test(stripped), false);

  const home = `${read('src/pages/ChitHome.tsx')}\n${read('src/content/homeContent.mjs')}`;
  assert.equal(/\bXFuel\b/.test(home), false);
  assert.equal(home.includes('xfuel/auto'), true);
  assert.equal(home.includes('paid.xfuel.verify_url'), true);

  const trust = read('src/pages/IssuerTrust.tsx');
  assert.equal(/\bXFuel\b/.test(trust.replaceAll('XFuel-Lab', '')), false);
});

test('edited customer-facing copy uses no em dashes', () => {
  const files = [
    'src/content/homeContent.mjs',
    'src/pages/ChitHome.tsx',
    'src/content/checkContent.mjs',
    'src/pages/Audit.tsx',
    'src/pages/IssuerTrust.tsx',
    'src/pages/AgentShop.tsx',
    'src/pages/AcpDocs.tsx',
    'src/pages/Products.tsx',
    'src/content/pricingContent.mjs',
  ];
  const editedNeedles = [
    [read('src/content/homeContent.mjs'), homeContent.subhead],
    [read('src/content/homeContent.mjs'), homeContent.bookDoorBody],
    [read('src/content/homeContent.mjs'), homeContent.checkDoorBody],
    [read('src/pages/Audit.tsx'), 'Try a sample wallet'],
    [read('src/pages/Audit.tsx'), 'Load a real public wallet to see how the spend audit looks.'],
    [read('src/content/checkContent.mjs'), 'Try a real receipt'],
    [readRepo('docs/POSITIONING.md'), 'A receipt for everyone, and a book for business.'],
  ];
  for (const [src, needle] of editedNeedles) {
    assert.equal(src.includes(needle), true, needle);
    assert.equal(needle.includes(EM), false, needle);
  }
  for (const rel of files) {
    const src = read(rel);
    if (rel === 'src/pages/Audit.tsx') {
      const intro = src.slice(src.indexOf('Paste a Base or Solana wallet'), src.indexOf('What you get') + 400);
      assert.equal(intro.includes(EM), false, rel);
    }
  }
  assert.equal(readRepo('docs/POSITIONING.md').split('## One line')[1].split('## Elevator')[0].includes(EM), false);
});
