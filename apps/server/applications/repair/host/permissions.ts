// Static server permissions. Never accepted from an application release.
export const repairAction = {
  operation: 'sources_repair',
  view: 'source.repair',
  when: 'failed',
} as const;
export const permissions = {
  limits: { sourceContextQueries: ['repairs_list'], paged: ['repairs_list'] },
  groups: {
    repairs: ['repairs_list', 'repairs_get', repairAction.operation],
  },
};

export const errors = [
  {
    code: 'REPAIR_OUTPUT_INVALID',
    message: 'The model did not return a valid structured repair candidate.',
    recoverable: true,
  },
  {
    code: 'REPAIR_SCOPE_DENIED',
    message: 'Automatic repair cannot operate on that object.',
    recoverable: false,
  },
  {
    code: 'REPAIR_TOOL_NOT_ALLOWED',
    message: 'Automatic repair is restricted to its research tool set.',
    recoverable: false,
  },
  {
    code: 'REPAIR_RESULT_UNAVAILABLE',
    message: 'A running repair could not be recovered after restart.',
    recoverable: false,
  },
];
