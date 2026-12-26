import type { EventEnvelope, EventSubscriptionFilter, Json, AppContext } from '@omniweaver/sdk';
import {
  buildEffectiveSubscriptionFilter,
  executePipelineInternal,
  type PipelineItem,
  type PipelineRow,
} from './index.ts';

type ActiveLane = {
  signature: string;
  unsub: () => void;
};

function cloneItems(items: PipelineItem[]): PipelineItem[] {
  return items.map((it) => ({ ...it }));
}

export default async function runPipelineBusSupervisor(ctx: AppContext) {
  const lanes = new Map<string, ActiveLane>();
  let reconciling: Promise<void> | null = null;
  let pendingReconcile = false;

  async function reconcileNow() {
    const res = await ctx.db.query(
      `SELECT *
       FROM pipelines
       WHERE enabled = true
         AND trigger_kind IN ('event', 'pipeline')
       ORDER BY created_at ASC`,
      [],
      500,
    );
    const activeIds = new Set<string>();

    for (const raw of res.rows) {
      const p = raw as unknown as PipelineRow;
      const pid = String(p.pipeline_id);
      const filter: EventSubscriptionFilter = buildEffectiveSubscriptionFilter(p);
      if (!filter.type && !filter.app && !filter.record && !filter.origin) {
        continue;
      }
      const concurrency = Math.max(1, Math.min(512, Number(p.concurrency || 32)));
      const bufferSize = Math.max(16, Math.min(100_000, Number(p.buffer_size || 4096)));
      const signature = JSON.stringify({
        kind: p.trigger_kind,
        up: p.upstream_pipeline_id,
        filter,
        concurrency,
        bufferSize,
        appId: p.app_id || 'workspace',
      });

      activeIds.add(pid);
      const existing = lanes.get(pid);
      if (existing && existing.signature === signature) {
        continue;
      }
      if (existing) {
        existing.unsub();
        lanes.delete(pid);
      }

      const subscriberId = `pipeline:pipeline:${pid}`;
      const unsub = ctx.events.subscribe(
        filter,
        async (event: EventEnvelope) => {
          if (p.trigger_kind === 'pipeline') {
            const payloadObj =
              event.data && typeof event.data === 'object' && !Array.isArray(event.data)
                ? (event.data as Record<string, Json>)
                : {};
            const rawItems = Array.isArray(payloadObj.items) ? payloadObj.items : [];
            const baseItems = rawItems.filter(
              (x): x is PipelineItem => Boolean(x && typeof x === 'object' && !Array.isArray(x)),
            );
            if (!baseItems.length) return;
            const upstreamId = String(payloadObj.pipelineId || p.upstream_pipeline_id || '');
            const nextDepth = Number(payloadObj.chainDepth ?? 0) + 1;
            const rawInputKey =
              typeof payloadObj.inputKey === 'string' && payloadObj.inputKey ? payloadObj.inputKey : null;
            const downstreamInputKey = rawInputKey ? `up:${upstreamId}:${rawInputKey}` : null;
            const force = Boolean(payloadObj.force);

            await executePipelineInternal(ctx, {
              pipelineId: pid,
              initialItems: cloneItems(baseItems),
              triggerSource: 'pipeline',
              inputKey: downstreamInputKey,
              dryRun: false,
              force,
              chainDepth: nextDepth,
              parentEvent: event,
            });
            return;
          }

          // External Event -> Pipeline lane
          if (
            event.type.startsWith('pipeline.') ||
            event.type.startsWith('platform.') ||
            event.type.startsWith('agent.stream')
          ) {
            return;
          }
          const rawData = event.data;
          const baseItems: PipelineItem[] = Array.isArray(rawData)
            ? rawData.filter((x): x is PipelineItem => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
            : rawData && typeof rawData === 'object'
              ? [rawData as PipelineItem]
              : [{ value: rawData ?? null, eventType: event.type }];
          if (!baseItems.length) return;

          await executePipelineInternal(ctx, {
            pipelineId: pid,
            initialItems: cloneItems(baseItems),
            triggerSource: 'event',
            dryRun: false,
            parentEvent: event,
          });
        },
        {
          subscriberId,
          concurrency,
          bufferSize,
        },
      );

      lanes.set(pid, { signature, unsub });
    }

    for (const [pid, lane] of lanes.entries()) {
      if (!activeIds.has(pid)) {
        lane.unsub();
        lanes.delete(pid);
      }
    }
  }

  function scheduleReconcile() {
    if (reconciling) {
      pendingReconcile = true;
      return reconciling;
    }
    reconciling = (async () => {
      try {
        do {
          pendingReconcile = false;
          await reconcileNow();
        } while (pendingReconcile && !ctx.signal?.aborted);
      } finally {
        reconciling = null;
      }
    })();
    return reconciling;
  }

  await scheduleReconcile();

  const unsubMeta = ctx.events.subscribe(
    { type: ['pipeline.updated', 'pipeline.record_updated', 'pipeline.record_deleted'] },
    async () => {
      await scheduleReconcile();
    },
    { subscriberId: 'app:pipeline:topology_watcher', concurrency: 1, bufferSize: 128 },
  );

  await new Promise<void>((resolve) => {
    if (!ctx.signal || ctx.signal.aborted) {
      resolve();
      return;
    }
    ctx.signal.addEventListener('abort', () => resolve(), { once: true });
  });

  unsubMeta();
  for (const lane of lanes.values()) {
    lane.unsub();
  }
  lanes.clear();
}
