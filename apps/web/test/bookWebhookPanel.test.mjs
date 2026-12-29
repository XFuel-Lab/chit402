/**
 * /book receipt webhook panel: default-off switch, collected-only subscribe,
 * and no secret in storage, URLs, or logs.
 */
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOOK_WEBHOOK_PANEL,
  bookWebhookPanelEnabled,
  bookWebhookPanelSurface,
} from '../src/lib/bookWebhookSwitch.mjs';
import {
  BOOK_WEBHOOK_EVENTS,
  bookWebhookErrorCopy,
  bookWebhookRequest,
  lastDeliveryCopy,
  secretMustStayOffStorage,
  webhookHostCopy,
} from '../src/lib/bookWebhookPanel.mjs';
import { BOOK_REVIEW_CONTROLS } from '../src/lib/bookReviewSwitch.mjs';

const EM = '\u2014';

function read(rel) {
  return readFileSync(new URL(rel, import.meta.url), 'utf8');
}

test('webhook panel switch defaults off and review controls stay off', () => {
  assert.equal(BOOK_WEBHOOK_PANEL, false);
  assert.equal(bookWebhookPanelEnabled(), false);
  assert.equal(bookWebhookPanelEnabled(false), false);
  assert.equal(bookWebhookPanelEnabled(true), true);
  assert.equal(BOOK_REVIEW_CONTROLS, false);
});

test('panel stays hidden when the switch is off, in sample mode, or when the book is not live', () => {
  const offLive = bookWebhookPanelSurface({ enabled: false, live: true, sampleOnly: false });
  assert.equal(offLive.showPanel, false);
  assert.equal(offLive.fetchWebhook, false);

  const onSample = bookWebhookPanelSurface({ enabled: true, live: false, sampleOnly: true });
  assert.equal(onSample.showPanel, false);
  assert.equal(onSample.fetchWebhook, false);

  const onNotLive = bookWebhookPanelSurface({ enabled: true, live: false, sampleOnly: false });
  assert.equal(onNotLive.showPanel, false);

  const onLive = bookWebhookPanelSurface({ enabled: true, live: true, sampleOnly: false });
  assert.equal(onLive.showPanel, true);
  assert.equal(onLive.fetchWebhook, true);

  const defaultLive = bookWebhookPanelSurface({ live: true, sampleOnly: false });
  assert.equal(defaultLive.showPanel, false);
});

test('connect request uses the book session header and collected events only', () => {
  const req = bookWebhookRequest('https://api.chit402.com/v1', {
    agentId: 7,
    session: 'sess-live',
    method: 'PUT',
    url: 'https://hooks.example/chit',
  });
  assert.equal(req.url, 'https://api.chit402.com/v1/agents/7/book/webhook');
  assert.equal(req.init.method, 'PUT');
  assert.equal(req.init.headers['X-XFuel-Session'], 'sess-live');
  assert.equal(req.init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(req.init.body);
  assert.deepEqual(body.events, ['collected']);
  assert.deepEqual(BOOK_WEBHOOK_EVENTS, ['collected']);
  assert.equal(body.url, 'https://hooks.example/chit');
  assert.equal(body.session, 'sess-live');
  assert.equal(req.url.includes('sess-live'), false);
  assert.equal(req.url.includes('secret'), false);

  const get = bookWebhookRequest('https://api.chit402.com/v1/', {
    agentId: 7,
    session: 'sess-live',
    method: 'GET',
  });
  assert.equal(get.init.method, 'GET');
  assert.equal(get.init.body, undefined);
  assert.equal(get.init.headers['X-XFuel-Session'], 'sess-live');
});

test('plain language errors and last delivery copy', () => {
  assert.equal(bookWebhookErrorCopy(401), 'Open your book with the book key, then try again.');
  assert.equal(bookWebhookErrorCopy(403), 'Open your book with the book key, then try again.');
  assert.equal(bookWebhookErrorCopy(400, 'url must use https'), 'Use an https URL.');
  assert.equal(bookWebhookErrorCopy(400, 'url must not include credentials'), 'That URL cannot include a username or password.');
  assert.equal(bookWebhookErrorCopy(400, 'url host is not allowed'), 'That URL cannot be used. Use a public https address.');
  assert.equal(bookWebhookErrorCopy(400, 'localhost urls are not allowed'), 'That URL cannot be used. Use a public https address.');
  assert.equal(bookWebhookErrorCopy(400, ''), 'Could not save that webhook URL.');
  assert.equal(bookWebhookErrorCopy(400, 'bad event'), 'bad event');
  assert.equal(bookWebhookErrorCopy(503), 'Receipt sending is not available on this book yet.');
  assert.equal(bookWebhookErrorCopy(500), 'Could not reach the gateway. Try again when online.');
  assert.equal(lastDeliveryCopy(null), 'No receipt has been sent yet.');
  assert.equal(lastDeliveryCopy({ deliveries: 0, failures: 0, lastStatus: null, lastError: null }), 'No receipt has been sent yet.');
  assert.equal(lastDeliveryCopy({ deliveries: 1, failures: 0, lastStatus: 200, lastError: null }), 'The last receipt was sent.');
  assert.equal(lastDeliveryCopy({ deliveries: 0, failures: 1, lastStatus: 500, lastError: 'HTTP 500' }), 'The last receipt did not send.');
  assert.equal(lastDeliveryCopy({ deliveries: 0, failures: 1, lastStatus: null, lastError: 'timeout' }), 'The last receipt did not send.');
  assert.equal(webhookHostCopy({ url_host: 'hooks.example' }), 'hooks.example');
  assert.equal(webhookHostCopy({}), '');
});

test('Book page wires the panel behind the default-off switch and never stores the secret', () => {
  const book = read('../src/pages/Book.tsx');
  const panel = read('../src/components/BookWebhookPanel.tsx');
  const helpers = read('../src/lib/bookWebhookPanel.mjs');
  const sw = read('../src/lib/bookWebhookSwitch.mjs');
  assert.equal(sw.includes('BOOK_WEBHOOK_PANEL = false'), true);
  assert.equal(book.includes('bookWebhookPanelSurface'), true);
  assert.equal(book.includes('BookWebhookPanel'), true);
  assert.equal(book.includes('sampleMode'), true);
  assert.match(panel, /Send receipts to another tool/);
  assert.match(panel, /This sends each paid receipt to a Zapier, Make, n8n or similar webhook URL\./);
  assert.match(panel, /Connect/);
  assert.match(panel, /Disconnect/);
  assert.match(panel, /Copy secret/);
  assert.match(panel, /X-Chit-Signature/);
  assert.equal(panel.includes('localStorage'), false);
  assert.equal(panel.includes('sessionStorage'), false);
  assert.equal(panel.includes(EM), false);
  assert.equal(helpers.includes(EM), false);
  assert.equal(sw.includes(EM), false);
  assert.equal(secretMustStayOffStorage(panel), true);
  assert.equal(helpers.includes('localStorage.setItem'), false);
  assert.equal(helpers.includes('sessionStorage.setItem'), false);
  assert.equal(panel.includes('OAuth'), false);
  assert.equal(panel.includes('XFuel'), false);
  assert.match(read('../src/pages/CloudflareDocs.tsx'), /The sidecar package is not available on npm today\./);
  assert.equal(read('../src/pages/CloudflareDocs.tsx').includes('npm install chit402-sidecar'), false);
});
