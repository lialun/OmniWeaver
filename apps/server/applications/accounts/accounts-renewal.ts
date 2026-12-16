import type { Input, Decision } from '@omniweaver/policy';

// The host owns the endpoint, client authentication, token bytes and rotation.
export default function decide(input: Input): Decision {
  if (input.remainingSeconds > 60) return { action: 'reuse' };
  if (!input.hasRefreshToken)
    return input.remainingSeconds > 0
      ? { action: 'reuse' }
      : { action: 'reauthorize' };
  return { action: 'refresh', refreshField: 'refresh_token' };
}
