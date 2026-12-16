// All possible combinations, not a list of the instance's sources.
// The index of each flag in the decision must match the input state.
export type State = {
  status: 'never' | 'running' | 'succeeded' | 'failed' | 'interrupted';
  enabled: boolean;
  persistentFailure: boolean;
  repairing: boolean;
  running: boolean;
};
export type Input = { states: State[] };
export type Decision = {
  failing: boolean[];
  searchFields: (
    'name' | 'url' | 'description' | 'type' | 'contentKind' | 'scheduleGroup'
  )[];
  order: 'stored' | 'name' | 'failures';
};
