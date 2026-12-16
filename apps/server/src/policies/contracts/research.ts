export type Input = {
  taskId: string;
  candidates: Array<{
    id: string;
    name: string;
    host: string;
    contentKind: string;
    evidenceCount: number;
    hasSource: boolean;
  }>;
};
/** Existing selectors and helpers can continue to use plain IDs. */
export type Decision = string[];
/**
 * Return unique candidates in verification order. A plain ID keeps the
 * requested schedule. A hold still verifies and stores the source but
 * leaves automatic polling off. Neither form can force activation.
 */
export type VerificationPlan = Array<
  string | { id: string; holdAfterVerification: true }
>;
