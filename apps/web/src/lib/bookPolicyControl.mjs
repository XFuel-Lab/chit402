/**
 * Live pause and policy-load guards for /book.
 * A failed pause keeps the previous kill switch.
 * A late policy GET cannot overwrite a newer pause or save.
 */

export function nextPolicyGeneration(current) {
  const n = Number(current);
  return (Number.isFinite(n) ? n : 0) + 1;
}

export function shouldApplyPolicyLoad(loadGen, responseGen) {
  return Number(loadGen) === Number(responseGen);
}

export function killSwitchAfterPause({ previous, requested, ok }) {
  if (ok) return !!requested;
  return !!previous;
}

export function pauseFailureMessage(message) {
  const text = message == null ? '' : String(message).trim();
  return text || 'Could not update pause. The previous pause state is unchanged.';
}
