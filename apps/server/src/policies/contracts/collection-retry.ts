// No URLs, credentials, payloads, untrusted error messages or row data.
export type Input = {
  sourceId: string;
  sourceType: string;
  intervalSeconds: number;
  /** Consecutive failed polls, including this attempt. */
  attempt: number;
  failureCode: string;
};
/** Whole seconds, from intervalSeconds through max(intervalSeconds,86400). */
export type Decision = number;
