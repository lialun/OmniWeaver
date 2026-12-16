import type { Applications } from '../applications/catalog.ts';
import type { LlmSettingsPublic } from '../ai/llm/settings.ts';
import type { Database } from '../persistence/database.ts';
import type { SettingsStore } from '../persistence/settings.ts';
import type { TaskStore } from '../persistence/task-store.ts';
import {
  createArticleTranslations,
  type ArticleTranslations,
} from './translation.ts';

export function installTranslation({
  applications,
  db,
  settingsStore,
  taskStore,
  llmSettings,
}: {
  applications: Pick<Applications, 'enabled'>;
  db: Database;
  settingsStore: SettingsStore;
  taskStore: Pick<TaskStore, 'get'>;
  llmSettings: {
    get(): Promise<
      Pick<
        LlmSettingsPublic,
        'backgroundEnabled' | 'enabled' | 'endpoint' | 'model'
      >
    >;
  };
}) {
  const active = () => applications.enabled('translation');
  const articleTranslations = createArticleTranslations({
    db,
    settings: settingsStore,
    getTask: taskStore.get,
    modelReady: async () => {
      if (!applications.enabled('models')) return false;
      const model = await llmSettings.get();
      return Boolean(
        (model.backgroundEnabled ?? model.enabled) &&
        model.endpoint &&
        model.model,
      );
    },
  });

  // Platform grants gate translation tools. These hooks affect only the
  // optional article projection and the bound workflow's intake policy.
  const attachTranslations: ArticleTranslations['attach'] = async (items) =>
    active() ? articleTranslations.attach(items) : items;
  const canSchedule: ArticleTranslations['canSchedule'] = async (task) =>
    active() ? articleTranslations.canSchedule(task) : true;
  const collectionGate: ArticleTranslations['collectionGate'] = async (
    task,
    input,
  ) => (active() ? articleTranslations.collectionGate(task, input) : undefined);

  return {
    articleTranslations,
    attachTranslations,
    canSchedule,
    collectionGate,
    // Deactivation preserves the binding. Its lock still protects deletion.
    guardDeletion: articleTranslations.guardTaskDeletion,
  };
}
