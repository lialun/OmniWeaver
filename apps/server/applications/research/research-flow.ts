// Each decision runs against a bounded host snapshot. Verification consumes
// ready candidates only. Discovery is available once, never in parallel.
import type { Input, Decision } from '@omniweaver/policy';

export default function decide(input: Input): Decision {
  if (input.stage === 'plan') {
    return {
      steps:
        input.mode === 'find' ? ['discover'] : ['verify', 'discover', 'verify'],
      readTools: input.availableReads,
      verifyOnReady: input.mode === 'collect',
      holdAfterVerification: false,
      explorationPercent: 65,
      initialVerificationPercent: 25,
      tableSampleRows: 6,
      sourceSamples: 2,
      itemsPerSource: 2,
      // Empty keeps the first article. For media-heavy sites try ['managedResources', 'publishedAt'].
      reviewOrder: [],
    };
  }
  if (input.stage === 'explored') {
    return {
      resume:
        input.mode === 'collect' &&
        !input.complete &&
        !input.hasQualified &&
        input.pending &&
        input.remainingMs > 100000,
    };
  }
  const priority = { high: 0, normal: 1, low: 2 };
  return {
    order: input.candidates
      .slice()
      .sort(
        (a, b) =>
          (a.rank ?? 100) - (b.rank ?? 100) ||
          priority[a.priority] - priority[b.priority],
      )
      .map((entry) => entry.id),
  };
}
