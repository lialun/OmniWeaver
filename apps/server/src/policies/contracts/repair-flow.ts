export type Input = {
  sourceId: string;
  automatic: boolean;
  sourceType: string;
  failureCode: string;
  importedAdapters: number;
  availableChecks: Array<'network' | 'proxy'>;
  availableTools: string[];
} & (
  | { stage: 'plan' }
  | { stage: 'proposal'; kind: 'collector' | 'adapter'; attempt: number }
  | {
      stage: 'rejected';
      kind: 'collector' | 'adapter' | 'unchanged';
      reason: string;
    }
);
export type Decision =
  | {
      checks: Array<'network' | 'proxy'>;
      history: boolean;
      lessons: boolean;
      tools: string[];
      investigate: boolean;
      /** Evidence passed in the initial request only. Tool access is independent. */
      recentItems?: number;
      recentRuns?: number;
      siteLessons?: number;
      /** A successful route preview may be held for owner approval. */
      proxyPreview?: 'verify' | 'hold';
      /** Maximum model proposals including the first, within the host deadline. */
      proposals?: 1 | 2;
    }
  | { action: 'verify' | 'hold' | 'revise' | 'stop' };
