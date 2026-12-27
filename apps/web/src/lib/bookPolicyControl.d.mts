export function nextPolicyGeneration(current: number): number;
export function shouldApplyPolicyLoad(loadGen: number, responseGen: number): boolean;
export function shouldApplyPolicyRead(
  currentRead: number,
  startedRead: number,
  currentWrite: number,
  startedWrite: number,
): boolean;
export function killSwitchAfterPause(input: {
  previous: boolean;
  requested: boolean;
  ok: boolean;
}): boolean;
export function pauseFailureMessage(message?: string | null): string;
