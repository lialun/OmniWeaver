export type Input = {
  taskId: string;
  mode: 'find' | 'collect';
} & (
  | {
      stage: 'plan';
      previousRuns: number;
      newSourceBudget: number;
      availableReads?: string[];
    }
  | {
      stage: 'explored';
      complete: boolean;
      hasQualified: boolean;
      pending: boolean;
      remainingMs: number;
    }
  | {
      stage: 'author';
      candidates: Array<{
        id: string;
        host: string;
        name: string;
        rank: number | null;
        priority: 'high' | 'normal' | 'low';
        evidenceCount: number;
      }>;
    }
);
export type Decision =
  | {
      steps: Array<'verify' | 'discover'>;
      verifyOnReady: boolean;
      /** Choose a subset of availableReads. An empty list denies all optional evidence reads. */
      readTools?: string[];
      /** Keep newly verified sources paused even when automatic polling was requested. */
      holdAfterVerification?: boolean;
      explorationPercent: number;
      /** Share of the pass reserved for verification before discovery. */
      initialVerificationPercent?: number;
      /** Automatic samples only. Existing approved read operations are separate. */
      tableSampleRows?: number;
      sourceSamples?: number;
      itemsPerSource?: number;
      /** Descending priorities for original-article checks. Ties keep collection order. */
      reviewOrder?: Array<
        'textCharacters' | 'publishedAt' | 'managedResources'
      >;
    }
  | { resume: boolean }
  | { order: string[] };
