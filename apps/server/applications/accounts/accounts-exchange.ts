import type { Input, Decision } from '@omniweaver/policy';

// Choose the provider's request format before the user starts authorization.
// The host inserts the actual code, client credentials and PKCE verifier.
export default function decide(input: Input): Decision {
  return {
    encoding: 'form',
    codeField: input.grant === 'device_code' ? 'device_code' : 'code',
  };
}
