import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Outlet, NavLink, useLocation } from 'react-router-dom';
import { HOME_TITLE } from '../content/homeContent.mjs';
import { getHostConfig, isChitHost } from '../hostConfig';
import {
  SITE_NAV_ID,
  nextSiteMenuOpen,
  siteMenuAriaExpanded,
  siteMenuKeyResult,
  siteMenuOpenFocusIndex,
  siteMenuShouldLockScroll,
  siteMenuTrapTabIndex,
} from '../lib/siteMenu.mjs';
import SeoHead from './SeoHead';

type NavItem = { to: string; label: string; external?: boolean };

const xfuelNavLinks: NavItem[] = [
  { to: '/', label: 'Home' },
  { to: '/docs', label: 'Docs' },
  { to: '/doors', label: 'Doors' },
  { to: '/pricing', label: 'Pricing' },
  { to: '/security', label: 'Security' },
  { to: '/audit', label: 'Audit' },
];

const chitNavLinks: NavItem[] = [
  { to: '/book', label: 'Book' },
  { to: '/check', label: 'Check' },
  { to: '/audit', label: 'Audit' },
  { to: '/docs', label: 'Docs' },
  { to: '/pricing', label: 'Pricing' },
  { to: '/trust', label: 'Trust' },
];

export default function Layout() {
  const [menuOpen, setMenuOpen] = useState(false);
  const burgerRef = useRef<HTMLButtonElement | null>(null);
  const { pathname } = useLocation();
  const config = getHostConfig();
  const isChit = isChitHost();
  const homeSeoTitle = isChit && pathname === '/' ? HOME_TITLE : undefined;
  const navLinks: NavItem[] = isChit
    ? [...chitNavLinks, { to: config.githubUrl, label: 'GitHub', external: true }]
    : xfuelNavLinks;

  function closeMenu(action: string, restoreBurger = false) {
    setMenuOpen((open) => nextSiteMenuOpen(open, action));
    if (restoreBurger) burgerRef.current?.focus();
  }

  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 768px)');
    const onChange = () => {
      if (!media.matches) setMenuOpen((open) => nextSiteMenuOpen(open, 'resize'));
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (!siteMenuShouldLockScroll(menuOpen)) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const nav = document.getElementById(SITE_NAV_ID);
    const links = nav ? [...nav.querySelectorAll<HTMLElement>('a')] : [];
    const first = siteMenuOpenFocusIndex(links.length);
    if (first >= 0) links[first]?.focus();

    const onKey = (event: KeyboardEvent) => {
      const result = siteMenuKeyResult(true, event.key);
      if (result.restoreFocus) {
        event.preventDefault();
        setMenuOpen(result.open);
        burgerRef.current?.focus();
        return;
      }
      if (event.key !== 'Tab') return;
      const trap = [
        burgerRef.current,
        ...(document.getElementById(SITE_NAV_ID)?.querySelectorAll<HTMLElement>('a') || []),
      ].filter((node): node is HTMLElement => Boolean(node));
      if (!trap.length) return;
      const index = trap.indexOf(document.activeElement as HTMLElement);
      const next = siteMenuTrapTabIndex(index < 0 ? 0 : index, trap.length, event.shiftKey);
      if (next < 0) return;
      event.preventDefault();
      trap[next]?.focus();
    };

    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  const nav = (
    <nav
      id={SITE_NAV_ID}
      className={menuOpen ? 'site-nav is-open' : 'site-nav'}
      style={{ ...styles.nav, ...(menuOpen ? styles.navOpen : {}) }}
    >
      {navLinks.map(({ to, label, external }) => (
        external ? (
          <a
            key={label}
            href={to}
            target="_blank"
            rel="noreferrer"
            onClick={() => closeMenu('link')}
            style={{ ...styles.navLink, color: '#8a8a9a' }}
          >
            {label}
          </a>
        ) : (
          <NavLink
            key={to}
            to={to}
            end={to === '/'}
            onClick={() => closeMenu('link')}
            style={({ isActive }) => ({
              ...styles.navLink,
              color: isActive ? '#00d4ff' : '#8a8a9a',
            })}
          >
            {label}
          </NavLink>
        )
      ))}
    </nav>
  );

  return (
    <>
      <SeoHead title={homeSeoTitle} />
      <header style={{ ...styles.header, zIndex: menuOpen ? 220 : 100 }}>
        <div className="container" style={styles.headerInner}>
          <NavLink to="/" style={styles.logo}>
            <img
              src={config.navLogo}
              alt=""
              width={28}
              height={28}
              style={{ display: 'block', flexShrink: 0 }}
            />
            <span>{config.name}</span>
          </NavLink>

          {menuOpen ? null : nav}

          <button
            ref={burgerRef}
            className="header-burger"
            style={styles.hamburger}
            onClick={() => setMenuOpen((open) => nextSiteMenuOpen(open, 'toggle'))}
            aria-label="Toggle menu"
            aria-expanded={siteMenuAriaExpanded(menuOpen)}
            aria-controls={SITE_NAV_ID}
          >
            <span style={{ ...styles.hamburgerLine, ...(menuOpen ? { transform: 'rotate(45deg) translate(4px, 4px)' } : {}) }} />
            <span style={{ ...styles.hamburgerLine, ...(menuOpen ? { opacity: 0 } : {}) }} />
            <span style={{ ...styles.hamburgerLine, ...(menuOpen ? { transform: 'rotate(-45deg) translate(4px, -4px)' } : {}) }} />
          </button>
        </div>
      </header>

      {menuOpen && typeof document !== 'undefined'
        ? createPortal(
          <div className="site-nav-layer">
            <button
              type="button"
              className="site-nav-backdrop"
              aria-label="Close menu"
              onClick={() => closeMenu('backdrop', true)}
            />
            {nav}
          </div>,
          document.body,
        )
        : null}

      {!isChit && (
        <div
          style={{
            textAlign: 'center',
            fontSize: '0.8rem',
            color: '#fde68a',
            padding: '0.5rem 1rem',
            background: 'rgba(245,158,11,0.1)',
            borderBottom: '1px solid rgba(245,158,11,0.25)',
          }}
        >
          What did your agents pay for, and to whom? Every payment here gets a receipt.
          {' '}The API is <code style={{ fontFamily: 'var(--font-mono)', fontSize: '0.78em' }}>api.chit402.com</code>.
          {' '}Paying this host moves real mainnet USDC on Base and Solana. Do not send funds unless you mean to.
        </div>
      )}

      <main style={{ flex: 1 }}>
        <Outlet />
      </main>

      <footer style={styles.footer}>
        <div className="container" style={styles.footerInner}>
          <div style={styles.footerBrand}>
            <strong style={{ color: '#f0f0f5' }}>{config.name}</strong>
            <span style={{ color: '#55556a', fontSize: '0.85rem' }}>
              {isChit ? 'Treasury desk for agent spend.' : 'Your book: who paid, for what, and how much. Apache-2.0.'}
            </span>
            {isChit && (
              <span style={{ color: '#8a8a9a', fontSize: '0.85rem' }}>
                Chit402 is built by XFuel Lab.
              </span>
            )}
          </div>
          <div style={styles.footerLinks}>
            <a href={config.githubUrl} target="_blank" rel="noreferrer">GitHub</a>
            {isChit && (
              <>
                <a href="https://github.com/XFuel-Lab/chit402/blob/main/WHITEPAPER.md" target="_blank" rel="noreferrer">Whitepaper</a>
                <a href="https://www.npmjs.com/package/chit402-sdk" target="_blank" rel="noreferrer">chit402-sdk</a>
                <a href="https://www.npmjs.com/package/@xfuel/verify" target="_blank" rel="noreferrer">@xfuel/verify</a>
                <NavLink to="/trust">Trust</NavLink>
                <NavLink to="/register">Register</NavLink>
                <NavLink to="/activity">Activity</NavLink>
                <NavLink to="/board">Board</NavLink>
                <NavLink to="/products">Products</NavLink>
                <NavLink to="/doors">Doors</NavLink>
              </>
            )}
            <a href={`https://twitter.com/${config.twitterHandle.replace('@', '')}`} target="_blank" rel="noreferrer">Twitter</a>
            {!isChit && (
              <>
                <NavLink to="/docs">Docs</NavLink>
                <NavLink to="/security">Security</NavLink>
              </>
            )}
            <a href={`mailto:${config.publicContactEmail}`}>{config.publicContactEmail}</a>
          </div>
        </div>
      </footer>
    </>
  );
}

const styles: Record<string, React.CSSProperties> = {
  header: {
    position: 'sticky', top: 0, zIndex: 100,
    background: 'rgba(10, 10, 15, 0.85)',
    backdropFilter: 'blur(16px)',
    borderBottom: '1px solid rgba(255,255,255,0.06)',
  },
  headerInner: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    height: '64px',
  },
  logo: {
    display: 'flex', alignItems: 'center', gap: '0.5rem',
    fontSize: '1.25rem', fontWeight: 800, color: '#f0f0f5',
    textDecoration: 'none',
  },
  nav: {
    display: 'flex', alignItems: 'center', gap: '0.25rem',
  },
  navOpen: {
    display: 'flex',
    position: 'fixed' as const, top: '64px', left: 0, right: 0,
    flexDirection: 'column' as const,
    background: 'transparent',
    padding: '1.5rem',
    gap: '0.5rem',
    zIndex: 201,
  },
  navLink: {
    padding: '0.5rem 0.75rem',
    fontSize: '0.85rem', fontWeight: 500,
    borderRadius: '6px',
    transition: 'all 0.2s',
    textDecoration: 'none',
  },
  hamburger: {
    display: 'none',
    flexDirection: 'column' as const, gap: '4px',
    background: 'none', border: 'none', cursor: 'pointer', padding: '4px',
  },
  hamburgerLine: {
    display: 'block', width: '20px', height: '2px',
    background: '#8a8a9a', borderRadius: '2px',
    transition: 'all 0.2s',
  },
  footer: {
    borderTop: '1px solid rgba(255,255,255,0.06)',
    padding: '2rem 0',
    marginTop: '4rem',
  },
  footerInner: {
    display: 'flex', flexDirection: 'column' as const, alignItems: 'center', gap: '1rem',
    textAlign: 'center' as const,
  },
  footerBrand: {
    display: 'flex', flexDirection: 'column' as const, gap: '0.25rem',
  },
  footerLinks: {
    display: 'flex', gap: '1.5rem', fontSize: '0.9rem', flexWrap: 'wrap' as const, justifyContent: 'center',
  },
};
