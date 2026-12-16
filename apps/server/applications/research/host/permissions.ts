// Static server permissions. Never accepted from an application release.
export const permissions = {
  limits: {
    chatResults: {
      research_tasks_save: 'discoverySaved',
      research_tasks_get: 'discoveryTask',
      research_tasks_run: 'discoveryRun',
      research_runs_get: 'discoveryRun',
    },
    listQueries: ['research_tasks_list'],
    paged: ['research_tasks_get'],
    prepare: {
      research_tasks_save: {
        containers: ['input', 'patch'],
        fields: { name: 200 },
      },
    },
  },
  groups: {
    research: [
      'research_tasks_delete',
      'research_search_provider',
      'research_search_configure',
      'research_search',
      'research_channels_search',
      'research_open_page',
      'research_guidance_draft',
      'research_topic_plan',
      'research_tasks_list',
      'research_tasks_get',
      'research_tasks_save',
      'research_tasks_run',
      'research_runs_get',
      'research_runs_cancel',
      'research_candidates_save',
    ],
  },
};

export const errors = [
  {
    code: 'RESEARCH_REVISION_CONFLICT',
    message:
      'Use research_tasks_get and reconcile the current definition before retrying. Never overwrite using only the newest revision.',
    recoverable: true,
  },
  {
    code: 'RESEARCH_TASK_REFERENCED',
    message: 'Unlink the discovery task from all topics before deletion.',
    recoverable: true,
  },
  {
    code: 'RESEARCH_SEARCH_TOOL_INVALID',
    message:
      'Bind an existing tool explicitly declared read-only and not destructive.',
    recoverable: true,
  },
  {
    code: 'RESEARCH_SEARCH_ARGUMENT_INVALID',
    message:
      'Inspect research_search_provider and correct native tool arguments.',
    recoverable: true,
  },
  {
    code: 'RESEARCH_SEARCH_CONFIG_INVALID',
    message: 'Select and save a valid search binding.',
    recoverable: true,
  },
  {
    code: 'RESEARCH_SEARCH_RATE_LIMITED',
    message:
      'Wait for the recorded search connection cooldown; independent original-site routes remain available.',
    recoverable: true,
  },
];
