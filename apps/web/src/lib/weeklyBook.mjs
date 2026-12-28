/**
 * /book open copy and search params kept when the session is stripped from the URL.
 */

const BOOK_SEARCH_KEEP = ['from', 'to', 'limit'];

/** Keep view, agent_id, and window params. Drop the session secret. */
export function retainBookSearch(current) {
  const source = current instanceof URLSearchParams ? current : new URLSearchParams(String(current || ''));
  const next = new URLSearchParams();
  const agent = source.get('agent_id');
  if (agent) next.set('agent_id', agent);
  const view = source.get('view');
  if (view) next.set('view', view);
  for (const key of BOOK_SEARCH_KEEP) {
    const value = source.get(key);
    if (value) next.set(key, value);
  }
  return next;
}

export const BOOK_OPEN_COPY = 'Enter your agent ID and session token from your first paid call to open your own book.';
