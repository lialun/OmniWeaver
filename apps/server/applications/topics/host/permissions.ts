// Static server permissions. Never accepted from an application release.
export const permissions = {
  limits: {
    listQueries: ['topics_list'],
    projectable: ['topics_get'],
    prepare: {
      topics_save: { containers: ['definition'], fields: { name: 120 } },
    },
  },
  groups: {
    topics: [
      'topics_directory',
      'topics_page_template',
      'topics_delete',
      'topics_list',
      'topics_get',
      'topics_save',
    ],
  },
};

export const errors = [
  {
    code: 'TOPIC_NOT_FOUND',
    message: 'Read topics_list and select an existing workbench topic.',
    recoverable: true,
  },
  {
    code: 'TOPIC_REVISION_CONFLICT',
    message: 'Read topics_get and merge changes against the current revision.',
    recoverable: true,
  },
  {
    code: 'TOPIC_REFERENCE_INVALID',
    message:
      'Check the referenced tables, processing tasks and discovery task.',
    recoverable: true,
  },
  {
    code: 'TOPIC_TASK_ASSIGNED',
    message: 'A processing task can be associated with one workbench topic.',
    recoverable: true,
  },
  {
    code: 'TOPIC_WORKFLOW_IN_USE',
    message: 'Unlink the workflow in the topic before deleting it.',
    recoverable: true,
  },
];
