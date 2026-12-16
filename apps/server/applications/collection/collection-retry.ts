import type { Input, Decision } from '@omniweaver/policy';

// Keep the source's normal interval for the first failure. Double subsequent
// waits up to an hour, never polling sooner than the source requested.
export default function decide(input: Input): Decision {
  const factor = 2 ** Math.min(input.attempt - 1, 12);
  const ceiling = Math.max(input.intervalSeconds, 3600);
  return Math.min(ceiling, input.intervalSeconds * factor);
}
