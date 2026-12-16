// Only facts about the approved connection are visible. Credentials are never passed to this rule.
export type Input = {
  tokenHost: string;
  profileId: string;
  remainingSeconds: number;
  hasRefreshToken: boolean;
};
export type Decision =
  | { action: 'reuse' }
  | { action: 'reauthorize' }
  | { action: 'refresh'; refreshField: string; encoding?: 'json' | 'form' };
