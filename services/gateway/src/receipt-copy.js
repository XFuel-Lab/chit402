/**
 * Public receipt copy-link helper. The HTML page loads this file from
 * GET /assets/receipt-copy.js. No inline script, no receipt facts.
 */

const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const RECEIPT_COPY_SCRIPT_PATH = '/assets/receipt-copy.js';

export const RECEIPT_COPY_JS = `(function () {
  var RESET_MS = 2000;
  function fallbackCopy(url) {
    var ta = document.createElement('textarea');
    ta.value = url;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    var copied = false;
    try { copied = document.execCommand('copy') === true; } catch (e) { copied = false; }
    document.body.removeChild(ta);
    return copied;
  }
  function markCopied(btn) {
    btn.textContent = 'Copied!';
    btn.setAttribute('data-copied', 'true');
    window.setTimeout(function () {
      btn.textContent = 'Copy link';
      btn.removeAttribute('data-copied');
    }, RESET_MS);
  }
  function copyUrl(btn, url) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () {
        markCopied(btn);
      }, function () {
        if (fallbackCopy(url)) markCopied(btn);
      });
      return;
    }
    if (fallbackCopy(url)) markCopied(btn);
  }
  document.addEventListener('click', function (event) {
    var btn = event.target && event.target.closest ? event.target.closest('[data-copy-url]') : null;
    if (!btn) return;
    var url = btn.getAttribute('data-copy-url');
    if (!url) return;
    event.preventDefault();
    copyUrl(btn, url);
  });
})();
`;

/** Canonical `chit-<8hex>` short id, or null when the receipt id is not a UUID form. */
export function canonicalShortReceiptId(taskId) {
  if (typeof taskId !== 'string' || taskId === '') return null;
  const display = taskId.startsWith('xfuel-') ? `chit-${taskId.slice(6)}` : taskId;
  const match = display.match(/^chit-(.+)$/i);
  if (!match || !FULL_UUID_RE.test(match[1])) return null;
  return `chit-${match[1].slice(0, 8).toLowerCase()}`;
}

/**
 * Share URL copied by the receipt page. Uses https://www.chit402.com/r/<shortId>
 * when a canonical short id exists; otherwise the canonical full receipt URL.
 */
export function receiptShareCopyUrl(taskId, canonicalFullUrl) {
  const shortId = canonicalShortReceiptId(taskId);
  if (shortId) return `https://www.chit402.com/r/${shortId}`;
  return String(canonicalFullUrl || '');
}
