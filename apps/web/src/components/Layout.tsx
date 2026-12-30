import { useEffect, useState } from 'react';
import { Outlet, NavLink, useLocation } from 'react-router-dom';
import { HOME_TITLE } from '../content/homeContent.mjs';
import { getHostConfig, isChitHost } from '../hostConfig';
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
  const { pathname } = useLocation();
  const config = getHostConfig();
  const isChit = isChitHost();
  const homeSeoTitle = isChit && pathname === '/' ? HOME_TITLE : undefined;
  const navLinks: NavItem[] = isChit
    ? [...chitNavLinks, { to: config.githubUrl, label: 'GitHub', external: true }]
    : xfuelNavLinks;

  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [menuOpen]);

  return (
    <>
      <SeoHead title={homeSeoTitle} />
      <header style={styles.header}>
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

          <nav
            id="header-nav"
            className={menuOpen ? 'header-nav header-nav-open' : 'header-nav'}
          >
            {navLinks.map(({ to, label, external }) => (
              external ? (
                <a
                  key={label}
                  href={to}
                  target="_blank"
                  rel="noreferrer"
                  onClick={() => setMenuOpen(false)}
                  style={{ ...styles.navLink, color: '#8a8a9a' }}
                >
                  {label}
                </a>
              ) : (
                <NavLink
                  key={to}
                  to={to}
                  end={to === '/'}
                  onClick={() => setMenuOpen(false)}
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

          <button
            type="button"
            className="header-burger"
            style={styles.hamburger}
            onClick={() => setMenuOpen(!menuOpen)}
            aria-label="Toggle menu"
            aria-expanded={menuOpen}
            aria-controls="header-nav"
          >
            <span style={{ ...styles.hamburgerLine, ...(menuOpen ? { transform: 'rotate(45deg) translate(4px, 4px)' } : {}) }} />
            <span style={{ ...styles.hamburgerLine, ...(menuOpen ? { opacity: 0 } : {}) }} />
            <span style={{ ...styles.hamburgerLine, ...(menuOpen ? { transform: 'rotate(-45deg) translate(4px, -4px)' } : {}) }} />
          </button>
        </div>
      </header>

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
