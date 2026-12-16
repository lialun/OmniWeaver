import type { CollectionRun } from '@omniweaver/collector-engine';
import type { applicationLifecycle } from '../applications/lifecycle.ts';
import type { Applications } from '../applications/catalog.ts';
import type { LlmSettingsPublic } from '../ai/llm/settings.ts';
import type { ConversationStore } from '../persistence/conversation-store.ts';
import type { createRepairStore } from '../persistence/repair-store.ts';
import type { RepairService } from './host.ts';

export function installRepair({
  lifecycle,
  applications,
  conversations,
  repairStore,
  repairService,
  llmSettings,
}: {
  lifecycle: ReturnType<typeof applicationLifecycle>;
  applications: Pick<Applications, 'enabled' | 'automationFor'>;
  conversations: Pick<ConversationStore, 'interruptRepairs'>;
  repairStore: Pick<ReturnType<typeof createRepairStore>, 'pruneAutomatic'>;
  repairService: () => Pick<
    RepairService,
    'pruneExpiredSnapshots' | 'maybeRepair'
  >;
  llmSettings: {
    get(): Promise<Pick<LlmSettingsPublic, 'repairRetentionDays'>>;
  };
}) {
  lifecycle.recovery.set('repair', () => conversations.interruptRepairs());

  // Retention belongs to the installation, including manual-only operation.
  lifecycle.background.set('repair', () => {
    let pending: Promise<void> | undefined;
    async function prune() {
      // Keep the same activation while database pruning drains.
      const active = repairService();
      const { repairRetentionDays: days } = await llmSettings.get();
      await repairStore.pruneAutomatic(days);
      active.pruneExpiredSnapshots(days);
    }
    function tick() {
      if (!applications.enabled('repair') || pending) return;
      pending = prune()
        .catch(() =>
          console.error('Automatic repair retention could not complete'),
        )
        .finally(() => {
          pending = undefined;
        });
    }
    tick();
    const timer = setInterval(tick, 4 * 60 * 60 * 1000);
    timer.unref();
    return async () => {
      clearInterval(timer);
      await pending;
    };
  });

  let observing = false;
  lifecycle.register('observeFailure', () => {
    observing = true;
    return () => {
      observing = false;
    };
  });
  return {
    async onFailure(sourceId: string, run: Pick<CollectionRun, 'id'>) {
      if (
        observing &&
        applications.automationFor('repair')?.operation === 'observeFailure'
      )
        await repairService().maybeRepair(sourceId, run.id);
    },
  };
}
