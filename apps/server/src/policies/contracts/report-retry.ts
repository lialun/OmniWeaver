/** Only the failed stage and the current attempt are available to this rule. */
export type Input = {
  phase: 'parse' | 'delivery';
  attempt: number;
};
/**
 * Wait 10..3600 whole seconds, or stop automatic attempts for this receipt.
 * Stopping leaves the failed receipt available for a manual retry.
 */
export type Decision = number | 'stop';
