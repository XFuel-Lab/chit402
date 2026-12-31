export const SITE_NAV_ID: string;
export const SITE_MENU_MAX_PX: number;
export const SITE_MENU_BURGER_FOCUS: string;

export function siteMenuIsCompactWidth(width: unknown): boolean;
export function siteMenuAriaExpanded(open: unknown): 'true' | 'false';
export function nextSiteMenuOpen(open: unknown, action: unknown): boolean;
export function siteMenuKeyResult(
  open: unknown,
  key: unknown,
): { open: boolean; restoreFocus: string | null };
export function siteMenuOpenFocusIndex(linkCount: unknown): number;
export function siteMenuTrapTabIndex(index: unknown, count: unknown, shiftKey: unknown): number;
export function siteMenuShouldLockScroll(open: unknown): boolean;
