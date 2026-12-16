// Editable automatic-repair timing. Only non-sensitive facts are provided.
// The host separately checks sign-in, retries, cooldowns and owner consent.
import type { Input, Decision } from '@omniweaver/policy';

export default function decide(input: Input): Decision {
  if (!(input.consecutiveFailures >= 2 && input.failingMinutes >= 240))
    return false;
  const changed =
    input.changedCodeMinutes !== undefined
      ? { changedCodeAfterMinutes: 6 * 60 }
      : undefined;
  if (!input.retry) return changed ?? true;
  const delays = [12 * 60, 3 * 1440, 7 * 1440, 30 * 1440];
  return {
    ...changed,
    retryAfterMinutes: input.retry.modelInterrupted
      ? 60
      : delays[input.retry.attempts - 1],
  };
}
