/**
 * Phone header menu at 768px and below. Desktop nav stays in the header.
 * Open state, Escape, focus restore, and Tab wrap live here so the layout
 * can stay a thin view.
 */

export const SITE_NAV_ID = 'site-nav-menu';
export const SITE_MENU_MAX_PX = 768;
export const SITE_MENU_BURGER_FOCUS = 'burger';

export function siteMenuIsCompactWidth(width) {
  const n = Number(width);
  return Number.isFinite(n) && n > 0 && n <= SITE_MENU_MAX_PX;
}

export function siteMenuAriaExpanded(open) {
  return open === true ? 'true' : 'false';
}

export function nextSiteMenuOpen(open, action) {
  if (action === 'toggle') return open !== true;
  if (action === 'open') return true;
  if (action === 'close' || action === 'escape' || action === 'backdrop' || action === 'link' || action === 'resize') {
    return false;
  }
  return open === true;
}

export function siteMenuKeyResult(open, key) {
  if (open === true && key === 'Escape') {
    return { open: false, restoreFocus: SITE_MENU_BURGER_FOCUS };
  }
  return { open: open === true, restoreFocus: null };
}

export function siteMenuOpenFocusIndex(linkCount) {
  const n = Number(linkCount);
  if (!Number.isFinite(n) || n <= 0) return -1;
  return 0;
}

export function siteMenuTrapTabIndex(index, count, shiftKey) {
  const n = Number(count);
  if (!Number.isFinite(n) || n <= 0) return -1;
  const current = Number(index);
  const at = Number.isFinite(current) ? current : 0;
  if (shiftKey === true) return at <= 0 ? n - 1 : at - 1;
  return at >= n - 1 ? 0 : at + 1;
}

export function siteMenuShouldLockScroll(open) {
  return open === true;
}
