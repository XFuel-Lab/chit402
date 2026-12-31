/**
 * Phone header menu: Escape, aria-expanded, focus restore, and contrast tokens.
 * Offline. Strict assertions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withChromePage } from './chromePage.mjs';
import {
  SITE_MENU_BURGER_FOCUS,
  SITE_MENU_MAX_PX,
  SITE_NAV_ID,
  nextSiteMenuOpen,
  siteMenuAriaExpanded,
  siteMenuIsCompactWidth,
  siteMenuKeyResult,
  siteMenuOpenFocusIndex,
  siteMenuShouldLockScroll,
  siteMenuTrapTabIndex,
} from '../src/lib/siteMenu.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function read(rel) {
  return readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

function lin(channel) {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(hex) {
  const n = hex.replace('#', '');
  const rgb = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16));
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

function contrast(fg, bg) {
  const a = luminance(fg);
  const b = luminance(bg);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

test('Escape closes the open menu and asks to restore focus to the burger', () => {
  assert.deepEqual(siteMenuKeyResult(true, 'Escape'), { open: false, restoreFocus: SITE_MENU_BURGER_FOCUS });
  assert.deepEqual(siteMenuKeyResult(true, 'Enter'), { open: true, restoreFocus: null });
  assert.deepEqual(siteMenuKeyResult(false, 'Escape'), { open: false, restoreFocus: null });
  assert.deepEqual(siteMenuKeyResult(true, 'Tab'), { open: true, restoreFocus: null });
  assert.equal(SITE_MENU_BURGER_FOCUS, 'burger');
});

test('aria-expanded toggles with the menu and compact widths stay at 768px', () => {
  assert.equal(siteMenuAriaExpanded(false), 'false');
  assert.equal(siteMenuAriaExpanded(true), 'true');
  assert.equal(siteMenuAriaExpanded(null), 'false');
  assert.equal(nextSiteMenuOpen(false, 'toggle'), true);
  assert.equal(nextSiteMenuOpen(true, 'toggle'), false);
  assert.equal(nextSiteMenuOpen(true, 'escape'), false);
  assert.equal(nextSiteMenuOpen(true, 'backdrop'), false);
  assert.equal(nextSiteMenuOpen(true, 'link'), false);
  assert.equal(nextSiteMenuOpen(true, 'close'), false);
  assert.equal(nextSiteMenuOpen(true, 'resize'), false);
  assert.equal(nextSiteMenuOpen(false, 'open'), true);
  assert.equal(nextSiteMenuOpen(true, 'noop'), true);
  assert.equal(SITE_NAV_ID, 'site-nav-menu');
  assert.equal(SITE_MENU_MAX_PX, 768);
  assert.equal(siteMenuIsCompactWidth(360), true);
  assert.equal(siteMenuIsCompactWidth(768), true);
  assert.equal(siteMenuIsCompactWidth(769), false);
  assert.equal(siteMenuIsCompactWidth(0), false);
  assert.equal(siteMenuShouldLockScroll(true), true);
  assert.equal(siteMenuShouldLockScroll(false), false);
});

test('opening the menu focuses the first link and Tab wraps inside the trap', () => {
  assert.equal(siteMenuOpenFocusIndex(6), 0);
  assert.equal(siteMenuOpenFocusIndex(0), -1);
  assert.equal(siteMenuOpenFocusIndex('nope'), -1);
  assert.equal(siteMenuTrapTabIndex(0, 4, false), 1);
  assert.equal(siteMenuTrapTabIndex(3, 4, false), 0);
  assert.equal(siteMenuTrapTabIndex(0, 4, true), 3);
  assert.equal(siteMenuTrapTabIndex(1, 4, true), 0);
  assert.equal(siteMenuTrapTabIndex(2, 4, true), 1);
  assert.equal(siteMenuTrapTabIndex(0, 0, false), -1);
});

test('Layout wires Escape, aria-expanded, aria-controls, portal, and focus restore', () => {
  const layout = read('src/components/Layout.tsx');
  assert.equal(layout.includes('createPortal'), true);
  assert.equal(layout.includes('document.body'), true);
  assert.equal(layout.includes('siteMenuKeyResult'), true);
  assert.equal(layout.includes('burgerRef.current?.focus()'), true);
  assert.equal(layout.includes('aria-expanded={siteMenuAriaExpanded(menuOpen)}'), true);
  assert.equal(layout.includes('aria-controls={SITE_NAV_ID}'), true);
  assert.equal(layout.includes('site-nav-backdrop'), true);
  assert.equal(layout.includes("closeMenu('link')"), true);
  assert.equal(layout.includes("document.body.style.overflow = 'hidden'"), true);
  assert.equal(layout.includes(SITE_NAV_ID) || layout.includes('SITE_NAV_ID'), true);
});

test('card time and seller label contrast tokens stay at least 4.5:1', () => {
  const css = read('src/index.css');
  assert.equal(css.includes('--text-secondary: #8a8a9a;'), true);
  assert.equal(css.includes('--text-muted: #55556a;'), true);
  const mobile = css.slice(css.indexOf('@media (max-width: 639px)'));
  assert.equal(mobile.includes('.book-spend-card-when {\n    flex: 0 0 auto;\n    color: var(--text-secondary);'), true);
  assert.equal(mobile.includes('.book-spend-card .book-seller-k {\n    color: var(--text-secondary);\n  }'), true);
  const cardBg = '#161616';
  assert.equal(contrast('#8a8a9a', cardBg) >= 4.5, true);
  assert.equal(contrast('#55556a', cardBg) < 4.5, true);
  assert.equal(Number(contrast('#8a8a9a', cardBg).toFixed(2)) >= 4.5, true);
  assert.equal(contrast('#f0f0f5', '#0a0a0f') >= 4.5, true);
  assert.equal(css.includes('font-size: 17px !important;'), true);
  assert.equal(css.includes('font-weight: 600 !important;'), true);
  assert.equal(css.includes('color: #f0f0f5 !important;'), true);
  assert.equal(css.includes('min-height: 52px;'), true);
  assert.equal(css.includes('border-bottom: 1px solid rgba(255, 255, 255, 0.08);'), true);
  assert.equal(css.includes('.site-nav.is-open a[aria-current="page"]'), true);
  assert.equal(css.includes('background: rgba(0, 212, 255, 0.12);'), true);
  assert.equal(css.includes('.site-nav.is-open a:focus,'), false);
  assert.equal(css.includes('.site-nav.is-open a:focus-visible'), true);
  assert.ok(/max-height:\s*calc\(100dvh - 64px\);/.test(css));
  assert.ok(/overflow-y:\s*auto;/.test(css));
});

test('a short phone viewport can scroll the open menu to the last link', async () => {
  const css = read('src/index.css');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    ${css}
    .header-burger { display: flex; min-width: 44px; min-height: 44px; }
  </style></head><body>
    <div class="site-nav-layer">
      <nav id="site-nav-menu" class="site-nav is-open" style="display:flex;position:fixed;top:64px;left:0;right:0;flex-direction:column;padding:1.5rem;gap:0.5rem;">
        <a href="#home">Home</a>
        <a href="#docs">Docs</a>
        <a href="#doors">Doors</a>
        <a href="#pricing">Pricing</a>
        <a href="#security">Security</a>
        <a href="#audit">Audit</a>
        <a href="#trust">Trust</a>
      </nav>
    </div>
  </body></html>`;

  const result = await withChromePage(html, { width: 390, height: 375 }, async (send) => {
    const evaluated = await send('Runtime.evaluate', {
      expression: `(() => {
        const nav = document.getElementById('site-nav-menu');
        const links = [...nav.querySelectorAll('a')];
        const last = links[links.length - 1];
        const before = last.getBoundingClientRect();
        nav.scrollTop = nav.scrollHeight;
        const after = last.getBoundingClientRect();
        return {
          overflowY: getComputedStyle(nav).overflowY,
          overscrollBehaviorY: getComputedStyle(nav).overscrollBehaviorY,
          scrollHeight: nav.scrollHeight,
          clientHeight: nav.clientHeight,
          lastBottomBefore: before.bottom,
          lastBottomAfter: after.bottom,
          innerHeight: window.innerHeight,
        };
      })()`,
      returnByValue: true,
    });
    return evaluated.result.result.value;
  });
  assert.equal(result.overflowY, 'auto');
  assert.equal(result.overscrollBehaviorY, 'contain');
  assert.equal(result.scrollHeight > result.clientHeight, true);
  assert.equal(result.lastBottomBefore > result.innerHeight, true);
  assert.equal(result.lastBottomAfter <= result.innerHeight, true);
  assert.equal(result.lastBottomAfter > 64, true);
});

async function firstLinkRing(send) {
  const evaluated = await send('Runtime.evaluate', {
    expression: `(() => {
      const link = document.querySelector('#site-nav-menu a');
      const cs = getComputedStyle(link);
      return {
        focused: document.activeElement === link,
        outlineStyle: cs.outlineStyle,
        outlineWidth: cs.outlineWidth,
        outlineColor: cs.outlineColor,
        focusVisible: link.matches(':focus-visible'),
      };
    })()`,
    returnByValue: true,
  });
  return evaluated.result.result.value;
}

test('a pointer open shows no ring and a keyboard open shows the first-link ring', async () => {
  const css = read('src/index.css');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    ${css}
    .header-burger { display: flex; min-width: 44px; min-height: 44px; }
  </style></head><body>
    <button type="button" class="header-burger" id="burger">Menu</button>
    <nav id="site-nav-menu" class="site-nav">
      <a href="#home">Home</a>
      <a href="#docs">Docs</a>
    </nav>
    <script>
      const burger = document.getElementById('burger');
      const nav = document.getElementById('site-nav-menu');
      function openMenu() {
        nav.classList.add('is-open');
        nav.querySelector('a').focus();
      }
      burger.addEventListener('click', openMenu);
      burger.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openMenu();
        }
      });
    </script>
  </body></html>`;

  const pointer = await withChromePage(html, { width: 390, height: 844 }, async (send) => {
    const burger = await send('Runtime.evaluate', {
      expression: `(() => { const r = document.getElementById('burger').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
      returnByValue: true,
    });
    const { x, y } = burger.result.result.value;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    return firstLinkRing(send);
  });
  assert.equal(pointer.focused, true);
  assert.equal(pointer.focusVisible, false);
  assert.equal(pointer.outlineStyle === 'none' || pointer.outlineWidth === '0px', true);

  const keyboard = await withChromePage(html, { width: 390, height: 844 }, async (send) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    return firstLinkRing(send);
  });
  assert.equal(keyboard.focused, true);
  assert.equal(keyboard.focusVisible, true);
  assert.equal(keyboard.outlineStyle, 'solid');
  assert.equal(keyboard.outlineWidth, '2px');
});
