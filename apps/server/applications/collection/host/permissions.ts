// Static server permissions. Never accepted from an application release.
export const permissions = {
  limits: {
    chatResults: { sources_preview: 'preview', sources_run: 'collection' },
    sourceContextQueries: ['items_list', 'runs_list'],
    listQueries: ['sources_list'],
    projectable: ['sources_summary'],
    paged: ['runs_list', 'items_list', 'sources_list'],
    legacyShortcuts: [
      'sources_summary',
      'sources_list',
      'sources_get',
      'runs_list',
      'items_list',
    ],
    prepare: {
      sources_create: {
        containers: [],
        fields: { name: 200, description: 4000 },
      },
      sources_update: {
        containers: ['patch'],
        fields: { name: 200, description: 4000 },
      },
    },
  },
  groups: {
    sources: [
      'sources_storage_status',
      'sources_storage',
      'sources_storage_get',
      'sources_import_items',
      'sources_workspace_clear',
      'sources_metrics',
      'sources_attach_asset',
      'sources_summary',
      'sources_list',
      'sources_get',
      'sources_create',
      'sources_update',
      'sources_delete',
      'sources_preview',
      'sources_run',
    ],
    settings: [
      'storage_retention_get',
      'storage_retention_preview',
      'storage_retention_apply',
    ],
    'runs-items': [
      'runs_list',
      'runs_get',
      'items_list',
      'items_read_text',
      'items_media',
      'items_get',
      'items_delete_preview',
      'items_delete',
      'items_exclusions_list',
      'items_exclusions_remove',
    ],
    auth: ['secrets_list', 'secrets_set', 'secrets_delete'],
    adapters: [
      'platform_adapters_list',
      'platform_adapters_get',
      'platform_adapters_validate',
      'platform_adapters_save',
      'platform_adapters_delete',
    ],
  },
};
// Keep historical grants frozen when adding new workflow capabilities.
export const legacyWorkflowTools = [
  'items_list',
  'items_get',
  'items_read_text',
  'sources_list',
  'sources_get',
];
export const workflowTools = {
  items_list: { owner: 'collection' },
  items_get: { owner: 'collection' },
  items_read_text: { owner: 'collection' },
  sources_list: { owner: 'collection' },
  sources_get: { owner: 'collection' },
} as const;

export const errors = [
  {
    code: 'MEDIA_STORAGE_LOW',
    message:
      'Read sources_storage to check the media volume. Free space and retry the write.',
    recoverable: true,
  },
  {
    code: 'STORAGE_ITEM_PROTECTED',
    message: 'Keep the item while a workflow or topic relies on it.',
    recoverable: true,
  },
  {
    code: 'STORAGE_PREVIEW_CHANGED',
    message:
      'Read items_delete_preview again before asking to confirm the changed deletion.',
    recoverable: true,
  },
  {
    code: 'STORAGE_RETENTION_PREVIEW_REQUIRED',
    message:
      'Use storage_retention_preview followed by storage_retention_apply after the owner confirms permanent expiry.',
    recoverable: true,
  },
  {
    code: 'SOURCE_NOT_FOUND',
    message: 'Source does not exist; list sources first.',
    recoverable: true,
  },
  {
    code: 'SOURCE_BUSY',
    message: 'Source is running/updating; query status before retrying.',
    recoverable: true,
  },
];
