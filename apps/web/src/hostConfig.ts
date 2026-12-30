/**
 * Host-based configuration for dual-door deployment.
 * chit402.com → Chit branding
 * xfuel.app → XFuel branding (default)
 */

import { HOME_TITLE } from './content/homeContent.mjs';

export type HostBrand = 'chit' | 'xfuel';

export interface HostConfig {
  brand: HostBrand;
  name: string;
  tagline: string;
  domain: string;
  apiDomain: string;
  ogImage: string;
  /** Nav header mark (~28px) */
  navLogo: string;
  /** Browser tab / listing favicon */
  favicon: string;
  twitterHandle: string;
  githubUrl: string;
  /** Visitor-facing footer / contact mailto */
  publicContactEmail: string;
  seo: {
    title: string;
    description: string;
    ogTitle: string;
    ogDescription: string;
  };
}

const CHIT_CONFIG: HostConfig = {
  brand: 'chit',
  name: 'Chit402',
  tagline: 'The chit x402 doesn\'t leave you.',
  domain: 'www.chit402.com',
  apiDomain: 'api.chit402.com',
  ogImage: 'https://www.chit402.com/og-image.png',
  navLogo: '/chit402-mark.png',
  favicon: '/chit402-icon.png',
  twitterHandle: '@chit402',
  githubUrl: 'https://github.com/XFuel-Lab/chit402',
  publicContactEmail: 'hello@chit402.com',
  seo: {
    title: HOME_TITLE,
    description: 'Who paid which call. Export, policy, evidence. The book shows what every agent spent.',
    ogTitle: HOME_TITLE,
    ogDescription: 'Who paid which call. Export, policy, evidence. The book shows what every agent spent.',
  },
};

const XFUEL_CONFIG: HostConfig = {
  brand: 'xfuel',
  name: 'XFuel',
  tagline: 'XFuel is the book.',
  domain: 'xfuel.app',
  apiDomain: 'api.chit402.com',
  ogImage: 'https://www.xfuel.app/og-image.png',
  navLogo: '/xfuel-icon.svg',
  favicon: '/xfuel-icon.svg',
  twitterHandle: '@XFuelLab',
  githubUrl: 'https://github.com/XFuel-Lab/xfuel-protocol',
  publicContactEmail: 'security@xfuel.app',
  seo: {
    title: 'XFuel — the book. Hub, model, amount.',
    description: 'XFuel keeps your book: who paid, for what, and how much. Every paid call gets a signed receipt with a link (verify_url) to check it, at a price based on our cost. USDC on Base and Solana.',
    ogTitle: 'XFuel — the book. Hub, model, amount.',
    ogDescription: 'XFuel keeps your book: who paid, for what, and how much. Every paid call gets a signed receipt with a link (verify_url) to check it, at a price based on our cost. USDC on Base and Solana.',
  },
};

function detectBrand(): HostBrand {
  if (typeof window === 'undefined') return 'chit';
  const host = window.location.hostname.toLowerCase();
  if (host === 'chit402.com' || host === 'www.chit402.com' || host.endsWith('.chit402.com')) {
    return 'chit';
  }
  return 'xfuel';
}

let cachedConfig: HostConfig | null = null;

export function getHostConfig(): HostConfig {
  if (cachedConfig) return cachedConfig;
  const brand = detectBrand();
  cachedConfig = brand === 'chit' ? CHIT_CONFIG : XFUEL_CONFIG;
  return cachedConfig;
}

export function isChitHost(): boolean {
  return getHostConfig().brand === 'chit';
}

export function isXFuelHost(): boolean {
  return getHostConfig().brand === 'xfuel';
}

export function resetHostConfig(): void {
  cachedConfig = null;
}

export function setHostConfigForTest(brand: HostBrand): void {
  cachedConfig = brand === 'chit' ? CHIT_CONFIG : XFUEL_CONFIG;
}
