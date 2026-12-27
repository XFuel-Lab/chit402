/**
 * Live pause and policy-load guards for /book.
 * A failed pause keeps the previous kill switch.
 * A policy GET snapshots the generation and does not bump it.
 * A late policy GET cannot overwrite a newer pause or save.
 * A pause result still applies when a later GET started during the write.
 */

export function nextPolicyGeneration(current) {
  const n = Number(current);
  return (Number.isFinite(n) ? n : 0) + 1;
}

export function shouldApplyPolicyLoad(loadGen, responseGen) {
  return Number(loadGen) === Number(responseGen);
}

export function shouldApplyPolicyRead(currentRead, startedRead, currentWrite, startedWrite) {
  return Number(currentRead) === Number(startedRead) && Number(currentWrite) === Number(startedWrite);
}

export function killSwitchAfterPause({ previous, requested, ok }) {
  if (ok) return !!requested;
  return !!previous;
}

export function pauseFailureMessage(message) {
  const text = message == null ? '' : String(message).trim();
  return text || 'Could not update pause. The previous pause state is unchanged.';
}
