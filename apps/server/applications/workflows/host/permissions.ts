// Static server permissions. Never accepted from an application release.
export const permissions = {
  limits: {
    chatResults: { tasks_save: 'workflow' },
    prepare: {
      tasks_save: {
        containers: ['definition'],
        fields: { name: 120, description: 4000 },
      },
    },
  },
  groups: {
    tasks: ['tasks_validate', 'tasks_save'],
  },
};

export const errors = [
  {
    code: 'TASK_CODE_INVALID',
    message:
      'Call tasks_validate for safe compiler diagnostics and correct the node code.',
    recoverable: true,
  },
];
