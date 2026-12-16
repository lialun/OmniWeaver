import type { Exposure } from '../../../src/ai/tools/exposure.ts';
import type { ArticleTranslations } from '../../../src/source/translation.ts';
export const articleTranslations = {
  guardTaskDeletion: {
    hostOnly:
      'Coordinate workflow deletion under the translation owner binding lock; the removal callback is trusted host code, never a guest capability.',
  },
  attach: { tools: ['items_list', 'items_get'] },
  configure: { tools: ['settings_translation_set'] },
  getSettings: { tools: ['settings_get'] },
  input: { tools: ['task_article_translation_input'] },
  status: { tools: ['items_translation_status'] },
  statuses: { tools: ['items_translation_statuses'] },
  save: { tools: ['task_article_translation_save'] },
  canSchedule: {
    hostOnly:
      'Apply the bound task, translation switch, and model configuration before automatic dispatch.',
  },
  collectionGate: {
    hostOnly:
      'Limit source access to the configured document subscription and validated manual selection.',
  },
} satisfies Record<keyof ArticleTranslations, Exposure>;
