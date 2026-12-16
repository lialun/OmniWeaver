// Return a subset in the desired verification order. Omitted entries stay
// available for a later pass. Selection never proves a candidate is valid.
import type { Input, VerificationPlan } from '@omniweaver/policy';

export default function decide(input: Input): VerificationPlan {
  // Set this to 2 to review channels with fewer than two observations
  // before they begin scheduled polling. Collection checks always run.
  const minimumEvidenceForPolling = 0;
  return input.candidates.map((entry) =>
    entry.evidenceCount < minimumEvidenceForPolling
      ? { id: entry.id, holdAfterVerification: true as const }
      : entry.id,
  );
}
