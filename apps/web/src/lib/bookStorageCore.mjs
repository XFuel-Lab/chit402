/** Pure credential resolution for /book (shared with unit tests). */
export function bookCredentialsReady(agentId, session) {
  const id = Number(String(agentId ?? '').trim());
  return Number.isInteger(id) && id >= 1 && Boolean(String(session ?? '').trim());
}

export function resolveBookCredentials(
  url,
  saved = { agentId: '', session: '' },
) {
  const agentId = (url.agentId ?? '').trim() || saved.agentId;
  const urlSession = (url.session ?? '').trim();
  const session = urlSession || saved.session;
  return { agentId, session, sessionFromUrl: Boolean(urlSession) };
}
