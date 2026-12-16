import {
  startScheduler,
  type CollectorEngine,
} from '@omniweaver/collector-engine';
import type { PolicyService } from '../policies/service.ts';
import { repeat } from '../applications/automation.ts';
import type { Applications } from '../applications/catalog.ts';
import type { applicationLifecycle } from '../applications/lifecycle.ts';
import type { createCollectionStore } from '../persistence/collection-store.ts';
import type { Retention } from './retention.ts';
import type { SourceService } from './service.ts';

export function collectionRetry(
  applications: Pick<Applications, 'list'>,
  policies: () => Pick<PolicyService, 'snapshot'>,
  signal?: AbortSignal,
): NonNullable<Parameters<typeof createCollectionStore>[2]> {
  return async (facts) => {
    // Older installed releases have no custom retry hook.
    if (
      !applications
        .list()
        .items.some((item) => item.policies.includes('collection-retry'))
    )
      return;
    const decide = await policies().snapshot('collection-retry');
    return decide(facts, signal);
  };
}

export function installCollection({
  lifecycle,
  applications,
  store,
  engine,
  signal,
  collectionConcurrency,
  scheduledAllowance,
  sourceService,
  retention,
  stopping,
}: {
  lifecycle: ReturnType<typeof applicationLifecycle>;
  applications: Pick<Applications, 'enabled' | 'automationFor'>;
  store: Pick<
    ReturnType<typeof createCollectionStore>,
    'assignMissingScheduleGroups'
  >;
  engine: Pick<CollectorEngine, 'initialize'>;
  signal?: AbortSignal;
  collectionConcurrency: number;
  scheduledAllowance: (capacity: number) => Promise<number>;
  sourceService: Pick<SourceService, 'listDue' | 'run'>;
  retention: Pick<Retention, 'tick'>;
  stopping: () => boolean;
}) {
  lifecycle.recovery.set('collection', async () => {
    await store.assignMissingScheduleGroups();
    signal?.throwIfAborted();
    await engine.initialize();
  });

  // Pausing polls leaves retention active while collection is installed and enabled.
  lifecycle.background.set('collection', () =>
    repeat(
      60_000,
      () => retention.tick(),
      'Storage retention could not complete',
    ),
  );

  const polling = () =>
    applications.automationFor('collection')?.operation === 'pollSources';
  lifecycle.register('pollSources', ({ intervalSeconds }, lifetime) => {
    const scheduler = startScheduler(
      {
        listDue: async (remaining) => {
          if (!polling()) return [];
          const admitted = collectionConcurrency - remaining;
          const limit =
            (await scheduledAllowance(collectionConcurrency)) - admitted;
          return limit > 0 && polling() ? sourceService.listDue(limit) : [];
        },
        runSource: async (id, runSignal) => {
          if (polling() && !lifetime.aborted)
            return sourceService.run(
              id,
              runSignal ? AbortSignal.any([lifetime, runSignal]) : lifetime,
              'scheduled',
            );
        },
      },
      {
        concurrency: collectionConcurrency,
        pollMs: intervalSeconds * 1000,
        onError: () => console.error('Scheduled collection could not start'),
      },
    );
    // A pause or interval edit drains existing work. Deactivation and shutdown cancel it.
    return () =>
      scheduler.stop(!applications.enabled('collection') || stopping());
  });
}
