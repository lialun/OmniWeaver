import type { Input, Decision } from '@omniweaver/policy';

export default function decide(input: Input): Decision {
  // Set either limit to 1 to stop immediately on a failure in that stage.
  // Attempt counts cover the whole receipt. The host permits at most eight.
  const limits = { parse: 8, delivery: 8 };
  if (input.attempt >= limits[input.phase]) return 'stop';
  return Math.min(3600, 5 * 2 ** input.attempt);
}
