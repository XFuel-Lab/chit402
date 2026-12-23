/**
 * HTTP book source for the read-only weekly book and JSON export tools.
 *
 * The possession session is sent only as the X-XFuel-Session header.
 * It is never placed in the body or the query string.
 */
import type { McpConfig } from './config.js';
import { withCredentialRedirect } from './config.js';
import type { BookExportInput, WeeklyBookInput } from './book-read-shared.js';

export interface BookReadResult {
  status: number;
  body: Record<string, unknown> | null;
}

export interface BookSource {
  readWeekly(params: WeeklyBookInput): Promise<BookReadResult>;
  exportJson(params: BookExportInput): Promise<BookReadResult>;
}

function apiBase(config: McpConfig): string {
  return config.apiUrl.replace(/\/$/, '');
}

function sessionHeaders(config: McpConfig, session: string): Record<string, string> {
  return {
    'X-XFuel-Session': session,
    ...(config.apiKey ? { 'X-API-Key': config.apiKey } : {}),
  };
}

async function readJsonBody(res: Response): Promise<Record<string, unknown> | null> {
  const text = await res.text();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export class HttpBookSource implements BookSource {
  constructor(
    private readonly config: McpConfig,
    private readonly getSession: () => string = () => '',
  ) {}

  private session(): string {
    return this.getSession();
  }

  async readWeekly(params: WeeklyBookInput): Promise<BookReadResult> {
    const session = this.session();
    if (!bookTokenHeaderSafe(session)) {
      throw new Error(BOOK_TOKEN_INVALID);
    }
    const query = new URLSearchParams({
      view: 'weekly',
      from: params.from,
      to: params.to,
      limit: String(params.limit),
    });
    const url = `${apiBase(this.config)}/v1/agents/${params.agent_id}/book?${query.toString()}`;
    const res = await fetch(url, withCredentialRedirect(this.config, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...sessionHeaders(this.config, session),
      },
      body: JSON.stringify({ view: 'weekly' }),
    }, { session }));
    return { status: res.status, body: await readJsonBody(res) };
  }

  async exportJson(params: BookExportInput): Promise<BookReadResult> {
    const session = this.session();
    if (!bookTokenHeaderSafe(session)) {
      throw new Error(BOOK_TOKEN_INVALID);
    }
    const query = new URLSearchParams({
      format: 'json',
      from: params.from,
      to: params.to,
      limit: String(params.limit),
    });
    if (params.evidence) query.set('evidence', params.evidence);
    const url = `${apiBase(this.config)}/v1/agents/${params.agent_id}/book/export?${query.toString()}`;
    const res = await fetch(url, withCredentialRedirect(this.config, {
      method: 'GET',
      headers: sessionHeaders(this.config, session),
    }, { session }));
    return { status: res.status, body: await readJsonBody(res) };
  }
}

export function bookSessionPresent(session: string | undefined = ''): boolean {
  return typeof session === 'string' && session.trim() !== '';
}

/**
 * Fetch header values must be Latin-1 with no CR, LF, NUL, or other controls.
 * A token that fails this check must never be passed to Headers or fetch.
 */
export function bookTokenHeaderSafe(session: string): boolean {
  if (typeof session !== 'string' || session === '') return false;
  for (let i = 0; i < session.length; i++) {
    const code = session.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
    if (code >= 0x80 && code <= 0x9f) return false;
    if (code > 0xff) return false;
  }
  return true;
}

export const BOOK_TOKEN_INVALID =
  'book_token_invalid: CHIT402_BOOK_TOKEN is not a valid header value';
