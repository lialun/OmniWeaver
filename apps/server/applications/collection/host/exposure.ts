import type { Exposure } from '../../../src/ai/tools/exposure.ts';
import type { AdapterService } from '../../../src/source/adapters.ts';
export const adapters = {
  list: { tools: ['platform_adapters_list'] },
  get: { tools: ['platform_adapters_get'] },
  validate: { tools: ['platform_adapters_validate'] },
  save: { tools: ['platform_adapters_save'] },
  delete: { tools: ['platform_adapters_delete'] },
} satisfies Record<keyof AdapterService, Exposure>;
import type { SourceService } from '../../../src/source/service.ts';
export const sources = {
  list: { tools: ['sources_list'] },
  catalog: { tools: ['sources_list'] },
  metrics: { tools: ['sources_metrics'] },
  storageOverview: { tools: ['sources_storage'] },
  storageStatus: { tools: ['sources_storage_status'] },
  retentionSettings: { tools: ['storage_retention_get'] },
  retentionPreview: { tools: ['storage_retention_preview'] },
  retentionApply: { tools: ['storage_retention_apply'] },
  storageDetail: { tools: ['sources_storage_get'] },
  previewItemDeletion: { tools: ['items_delete_preview'] },
  get: { tools: ['sources_get'] },
  create: { tools: ['sources_create'] },
  update: { tools: ['sources_update'] },
  updateConfig: { tools: ['sources_update'] },
  delete: { tools: ['sources_delete'] },
  clearWorkspace: { tools: ['sources_workspace_clear'] },
  preview: { tools: ['sources_preview'] },
  listDue: {
    hostOnly:
      'The scheduler selects due sources within the shared collection capacity.',
  },
  run: { tools: ['sources_run'] },
  importItems: { tools: ['sources_import_items'] },
  uploadAsset: { tools: ['sources_attach_asset'] },
  runs: { tools: ['runs_list'] },
  getRun: { tools: ['runs_get'] },
  items: { tools: ['items_list'] },
  getItem: { tools: ['items_get', 'items_read_text', 'items_media'] },
  deleteItem: { tools: ['items_delete'] },
  listItemExclusions: { tools: ['items_exclusions_list'] },
  removeItemExclusion: { tools: ['items_exclusions_remove'] },
} satisfies Record<keyof SourceService, Exposure>;
