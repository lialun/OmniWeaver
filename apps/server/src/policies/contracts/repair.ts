export type Input = {
  sourceId: string;
  sourceType: string;
  failureCode: string;
  consecutiveFailures: number;
  failingMinutes: number;
  /** Minutes since the most recent automatic attempt, if its code differed. */
  changedCodeMinutes?: number;
  retry?: {
    attempts: number;
    modelInterrupted: boolean;
    elapsedMinutes: number;
  };
};
/** false defers. true retains legacy backoff. Each delay applies only to its matching input. */
export type Decision =
  | boolean
  | { retryAfterMinutes: number; changedCodeAfterMinutes?: number }
  | { changedCodeAfterMinutes: number; retryAfterMinutes?: number };
