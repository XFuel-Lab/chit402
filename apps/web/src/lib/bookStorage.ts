const AGENT_KEY = 'chit402-book-agent-id';
const SESSION_KEY = 'chit402-book-session';
export const BOOK_SESSION_EVENT = 'chit402-book-session';

export interface BookCredentials {
  agentId: string;
  session: string;
}

let memoryCredentials: BookCredentials = { agentId: '', session: '' };

function notifyBookSession(): void {
  try {
    window.dispatchEvent(new Event(BOOK_SESSION_EVENT));
  } catch {
    /* non-browser */
  }
}

import { resolveBookCredentials as resolveBookCredentialsCore } from './bookStorageCore.mjs';

/** Prefer URL query params over sessionStorage (possession links use ?agent_id=&session=). */
export function resolveBookCredentials(
  url: { agentId: string | null; session: string | null },
  saved: BookCredentials = { agentId: '', session: '' },
): BookCredentials & { sessionFromUrl: boolean } {
  return resolveBookCredentialsCore(url, saved);
}

export function loadBookCredentials(): BookCredentials {
  try {
    const stored = {
      agentId: sessionStorage.getItem(AGENT_KEY) ?? '',
      session: sessionStorage.getItem(SESSION_KEY) ?? '',
    };
    if (stored.agentId || stored.session) {
      memoryCredentials = stored;
      return stored;
    }
    return { ...memoryCredentials };
  } catch {
    return { ...memoryCredentials };
  }
}

export function saveBookCredentials(creds: BookCredentials): boolean {
  memoryCredentials = { agentId: creds.agentId, session: creds.session };
  try {
    sessionStorage.setItem(AGENT_KEY, creds.agentId);
    sessionStorage.setItem(SESSION_KEY, creds.session);
  } catch {
    /* private mode / quota */
    return false;
  }
  notifyBookSession();
  return true;
}

export function clearBookCredentials(): void {
  memoryCredentials = { agentId: '', session: '' };
  try {
    sessionStorage.removeItem(AGENT_KEY);
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* ignore */
  }
  notifyBookSession();
}
