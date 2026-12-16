// The host always rechecks a newer artifact first, enforces access and
// independently verifies any change. A policy can narrow those choices.
import type { Input, Decision } from '@omniweaver/policy';

export default function decide(input: Input): Decision {
  if (input.stage === 'proposal') return { action: 'verify' };
  if (input.stage === 'rejected') return { action: 'revise' };
  return {
    checks: input.availableChecks,
    history: true,
    lessons: true,
    tools: input.availableTools,
    investigate: true,
    recentItems: 5,
    recentRuns: 3,
    siteLessons: 4,
    proxyPreview: 'verify',
    proposals: 2,
  };
}
