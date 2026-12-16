export type ExecutionMemory = {
  currentBytes: number;
  workingSetBytes: number;
  anonymousBytes: number;
  limitBytes: number | null;
  oomKills: number;
};
export function executionMemory(): Promise<ExecutionMemory | null>;
