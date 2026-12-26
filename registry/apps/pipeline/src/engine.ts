import { createHash, randomUUID } from "node:crypto";
import type { AppContext, EventEnvelope, EventSubscriptionFilter, Json } from "@omniweaver/sdk";
import type {
  NodeConflictPolicy,
  NodeTrace,
  PipelineItem,
  PipelineNodeRow,
  PipelineRow,
  SourceNodePolicyItem,
} from "./types.ts";
import { acquireNodeLocks, resolveNodeLockKeys } from "./locks.ts";

export const sourcePolicyCache = new Map<string, { at: number; items: SourceNodePolicyItem[] }>();
export const SOURCE_POLICY_CACHE_TTL_MS = 60_000;
export function invalidateSourcePolicyCache(sourceId?: string) {
  if (!sourceId) {
    sourcePolicyCache.clear();
    return;
  }
  for (const k of sourcePolicyCache.keys()) {
    if (k === sourceId || k.startsWith(`${sourceId}::`)) {
      sourcePolicyCache.delete(k);
    }
  }
}

export function buildEffectiveSubscriptionFilter(
  p: Pick<PipelineRow, 'trigger_kind' | 'upstream_pipeline_id' | 'trigger_topic' | 'subscription_json'>,
): EventSubscriptionFilter {
  const rawSub =
    p.subscription_json && typeof p.subscription_json === 'object' && !Array.isArray(p.subscription_json)
      ? (p.subscription_json as EventSubscriptionFilter)
      : {};
  if (p.trigger_kind === 'pipeline' && p.upstream_pipeline_id) {
    return {
      ...rawSub,
      type: 'pipeline.completed',
      record: `pipeline:pipeline:${p.upstream_pipeline_id}`,
    };
  }
  if (p.trigger_kind === 'event') {
    const typeVal = rawSub.type ?? (p.trigger_topic || undefined);
    return {
      ...rawSub,
      ...(typeVal ? { type: typeVal } : {}),
    };
  }
  return {};
}

export function sanitizeId(raw: string, label: string): string {
  const s = String(raw ?? '').trim();
  if (!/^[a-z][a-z0-9_]{1,62}$/.test(s)) {
    throw new Error(`${label} 必须以小写字母开头，仅含小写字母、数字和下划线（2~63 字符）: ${s}`);
  }
  return s;
}

function compactItemsForStorage(items: PipelineItem[], maxItems = 15): PipelineItem[] {
  return items.slice(0, maxItems).map((it) => {
    const copy: PipelineItem = {};
    for (const [k, v] of Object.entries(it)) {
      if (typeof v === 'string' && v.length > 800) {
        copy[k] = v.slice(0, 800) + `… (+${v.length - 800} chars)`;
      } else {
        copy[k] = v;
      }
    }
    return copy;
  });
}

function normalizeNodeReturn(ret: unknown, fallbackItems: PipelineItem[]): PipelineItem[] {
  if (ret === null || ret === undefined) return fallbackItems;
  if (Array.isArray(ret)) {
    return ret.filter((x): x is PipelineItem => Boolean(x && typeof x === 'object' && !Array.isArray(x)));
  }
  if (typeof ret === 'object') {
    const obj = ret as Record<string, unknown>;
    if (Array.isArray(obj.items)) {
      return obj.items.filter((x): x is PipelineItem => Boolean(x && typeof x === 'object' && !Array.isArray(x)));
    }
    return [obj as PipelineItem];
  }
  return fallbackItems;
}

export async function assertNoPipelineCycle(ctx: AppContext, pipelineId: string, upstreamId: string | null) {
  let cursor = upstreamId;
  let hops = 0;
  while (cursor) {
    if (cursor === pipelineId) {
      throw new Error(`检测到循环串联依赖：${pipelineId} 不能直接或间接以自身为上游`);
    }
    hops += 1;
    if (hops > 16) throw new Error('流水线串联层级过深（超过 16 级）');
    const r = await ctx.db.query(
      'SELECT trigger_kind, upstream_pipeline_id FROM pipelines WHERE pipeline_id=$1',
      [cursor],
      1,
    );
    const row = r.rows[0];
    if (!row) throw new Error(`指定的上游流水线不存在: ${cursor}`);
    cursor = row.trigger_kind === 'pipeline' && row.upstream_pipeline_id ? String(row.upstream_pipeline_id) : null;
  }
}

export async function syncPipelineRecord(ctx: AppContext, pipelineId: string, summary?: string) {
  const pRes = await ctx.db.query('SELECT app_id FROM pipelines WHERE pipeline_id=$1', [pipelineId], 1);
  if (!pRes.rows[0]) return;
  const appId = String(pRes.rows[0].app_id || 'workspace');
  const origin = appId === 'system' ? 'package' : 'local';
  await ctx.records.sync('pipeline', pipelineId, {
    appId,
    origin,
    summary: summary ?? `Sync pipeline ${pipelineId}`,
  });
}

function resolveTraceId(parentEvent: EventEnvelope | null | undefined, runId: string): string {
  if (parentEvent?.trace?.length) {
    const first = parentEvent.trace[0];
    return first.startsWith('trace:') ? first.slice(6) : first;
  }
  if (parentEvent?.id) return parentEvent.id;
  return runId;
}

export async function executePipelineInternal(
  ctx: AppContext,
  params: {
    pipelineId: string;
    initialItems: PipelineItem[];
    triggerSource: 'event' | 'pipeline' | 'cron' | 'manual' | 'dry_run';
    inputKey?: string | null;
    dryRun?: boolean;
    force?: boolean;
    chainDepth?: number;
    parentEvent?: EventEnvelope | null;
  },
) {
  const dryRun = Boolean(params.dryRun);
  const chainDepth = Number(params.chainDepth ?? 0);
  if (chainDepth > 10) {
    throw new Error('流水线串联层级超过安全上限 (10)，请检查串联配置');
  }

  const pRes = await ctx.db.query('SELECT * FROM pipelines WHERE pipeline_id=$1', [params.pipelineId], 1);
  const pipeline = pRes.rows[0] as unknown as PipelineRow | undefined;
  if (!pipeline) throw new Error(`流水线不存在: ${params.pipelineId}`);

  if (!dryRun && !params.force && params.inputKey) {
    const dupRes = await ctx.db.query(
      "SELECT run_id FROM pipeline_runs WHERE pipeline_id=$1 AND input_key=$2 AND dry_run=false AND status='succeeded'",
      [pipeline.pipeline_id, params.inputKey],
      1,
    );
    if (dupRes.rows[0]) {
      return {
        skippedDuplicate: true,
        existingRunId: String(dupRes.rows[0].run_id),
        pipelineId: pipeline.pipeline_id,
      };
    }
  }

  const nRes = await ctx.db.query(
    'SELECT * FROM pipeline_nodes WHERE pipeline_id=$1 ORDER BY step_order ASC, created_at ASC',
    [pipeline.pipeline_id],
    100,
  );
  const nodes = nRes.rows as unknown as PipelineNodeRow[];

  const runId = `prun_${randomUUID().replace(/-/g, '').slice(0, 18)}`;
  const traceId = resolveTraceId(params.parentEvent, runId);
  const startedAt = Date.now();
  const rawInputItems = Array.isArray(params.initialItems) ? params.initialItems : [];
  const recordId = `pipeline:pipeline:${pipeline.pipeline_id}`;
  const appId = String(pipeline.app_id || 'workspace');

  await ctx.db.exec(
    `INSERT INTO pipeline_runs(
       run_id, pipeline_id, trace_id, trigger_source, input_key, status, dry_run,
       input_count, output_count, input_items_json, started_at
     ) VALUES ($1,$2,$3,$4,$5,'running',$6,$7,0,$8::jsonb,clock_timestamp())`,
    [
      runId,
      pipeline.pipeline_id,
      traceId,
      dryRun ? 'dry_run' : params.triggerSource,
      params.inputKey ?? null,
      dryRun,
      rawInputItems.length,
      JSON.stringify(compactItemsForStorage(rawInputItems)),
    ],
  );

  let currentItems: PipelineItem[] = rawInputItems;
  const steps: Record<string, PipelineItem[]> = { $input: currentItems };
  const traces: NodeTrace[] = [];

  try {
    for (const node of nodes) {
      const nodeStart = Date.now();
      const inItems = currentItems;

      if (!node.enabled) {
        traces.push({
          nodeId: node.node_id,
          nodeKey: node.node_key,
          name: node.name,
          status: 'skipped',
          skipReason: 'disabled',
          durationMs: 0,
          inputCount: inItems.length,
          outputCount: inItems.length,
          inputSample: compactItemsForStorage(inItems, 3),
          outputSample: compactItemsForStorage(inItems, 3),
          error: null,
        });
        steps[node.node_key] = inItems;
        continue;
      }

      if (inItems.length === 0 && pipeline.trigger_kind !== 'cron') {
        traces.push({
          nodeId: node.node_id,
          nodeKey: node.node_key,
          name: node.name,
          status: 'skipped',
          skipReason: 'upstream_empty',
          durationMs: 0,
          inputCount: 0,
          outputCount: 0,
          inputSample: [],
          outputSample: [],
          error: null,
        });
        steps[node.node_key] = [];
        continue;
      }

      try {
        const cfgObj = node.config_json ?? {};
        const nodeTimeoutSec =
          typeof cfgObj.timeoutSeconds === 'number' && cfgObj.timeoutSeconds >= 5
            ? Math.min(600, cfgObj.timeoutSeconds)
            : 240;
        const lockLimit =
          node.concurrency_limit !== null && node.concurrency_limit !== undefined && Number(node.concurrency_limit) > 0
            ? Math.max(1, Math.min(512, Math.trunc(Number(node.concurrency_limit))))
            : 0;
        const lockConflict: NodeConflictPolicy =
          node.on_conflict === 'drop' || node.on_conflict === 'passthrough' ? node.on_conflict : 'queue';
        const lockKeys =
          lockLimit > 0 ? resolveNodeLockKeys(node, inItems, cfgObj, params.parentEvent) : [];
        const lockTicket = await acquireNodeLocks({
          keys: lockKeys,
          limit: lockLimit,
          onConflict: lockConflict,
          timeoutMs: nodeTimeoutSec * 1000,
          signal: ctx.signal,
        });

        if (!lockTicket.acquired) {
          const conflictItems = lockConflict === 'drop' ? [] : inItems;
          traces.push({
            nodeId: node.node_id,
            nodeKey: node.node_key,
            name: node.name,
            status: 'skipped',
            skipReason: lockConflict === 'drop' ? 'lock_busy_dropped' : 'lock_busy',
            durationMs: Date.now() - nodeStart,
            lockWaitMs: 0,
            inputCount: inItems.length,
            outputCount: conflictItems.length,
            inputSample: compactItemsForStorage(inItems, 3),
            outputSample: compactItemsForStorage(conflictItems, 3),
            error: null,
          });
          currentItems = conflictItems;
          steps[node.node_key] = conflictItems;
          continue;
        }

        let rawOut: unknown;
        try {
          const execSec = Math.max(5, nodeTimeoutSec - Math.floor(lockTicket.lockWaitMs / 1000));
          const codeHash = createHash('sha256').update(node.code).digest('hex').slice(0, 10);
          const execPromise = ctx.runtime.run(
            node.code,
            {
              items: inItems,
              steps,
              config: cfgObj,
              dryRun,
              pipelineId: pipeline.pipeline_id,
              nodeKey: node.node_key,
              traceId,
              event: params.parentEvent ? (params.parentEvent as unknown as Json) : null,
            },
            {
              cacheKey: `pnode_${node.node_id}_${codeHash}`,
              recordId,
              appId,
            },
          );
          let timerId: ReturnType<typeof setTimeout> | undefined;
          const timeoutPromise = new Promise<never>((_, reject) => {
            timerId = setTimeout(() => reject(new Error(`节点执行超时（>${nodeTimeoutSec}s）`)), execSec * 1000);
          });
          rawOut = await Promise.race([execPromise, timeoutPromise]).finally(() => {
            if (timerId) clearTimeout(timerId);
          });
        } finally {
          lockTicket.release();
        }

        const nextItems = normalizeNodeReturn(rawOut, inItems);
        const nodeDuration = Date.now() - nodeStart;
        traces.push({
          nodeId: node.node_id,
          nodeKey: node.node_key,
          name: node.name,
          status: 'succeeded',
          skipReason: null,
          durationMs: nodeDuration,
          lockWaitMs: lockTicket.lockWaitMs,
          inputCount: inItems.length,
          outputCount: nextItems.length,
          inputSample: compactItemsForStorage(inItems, 3),
          outputSample: compactItemsForStorage(nextItems, 3),
          error: null,
        });
        currentItems = nextItems;
        steps[node.node_key] = nextItems;
      } catch (nodeErr) {
        const msg = nodeErr instanceof Error ? nodeErr.message : String(nodeErr);
        const nodeDuration = Date.now() - nodeStart;
        traces.push({
          nodeId: node.node_id,
          nodeKey: node.node_key,
          name: node.name,
          status: 'failed',
          skipReason: null,
          durationMs: nodeDuration,
          inputCount: inItems.length,
          outputCount: node.on_error === 'continue' ? inItems.length : 0,
          inputSample: compactItemsForStorage(inItems, 3),
          outputSample: node.on_error === 'continue' ? compactItemsForStorage(inItems, 3) : [],
          error: msg.slice(0, 1000),
        });
        if (node.on_error === 'continue') {
          steps[node.node_key] = inItems;
          continue;
        }
        throw nodeErr;
      }
    }

    const finalOutputItems = currentItems;
    const durationMs = Date.now() - startedAt;

    await ctx.db.exec(
      `UPDATE pipeline_runs
       SET status='succeeded', output_count=$2, output_items_json=$3::jsonb,
           node_traces_json=$4::jsonb, duration_ms=$5, finished_at=clock_timestamp(), updated_at=clock_timestamp()
       WHERE run_id=$1`,
      [
        runId,
        finalOutputItems.length,
        JSON.stringify(compactItemsForStorage(finalOutputItems)),
        JSON.stringify(traces),
        durationMs,
      ],
    );

    if (!dryRun) {
      await ctx.db
        .exec(
          `INSERT INTO pipeline_states(pipeline_id, last_run_at, updated_at)
           VALUES ($1, clock_timestamp(), clock_timestamp())
           ON CONFLICT (pipeline_id) DO UPDATE SET last_run_at = clock_timestamp(), updated_at = clock_timestamp()`,
          [pipeline.pipeline_id],
        )
        .catch(() => {});
    }

    // Pipeline-to-pipeline chaining via 8-field standard Pub/Sub envelope (preserving origin & trace!)
    if (!dryRun && finalOutputItems.length > 0) {
      await ctx.events.publish(
        'pipeline.completed',
        {
          pipelineId: pipeline.pipeline_id,
          runId,
          traceId,
          outputCount: finalOutputItems.length,
          items: finalOutputItems,
          inputKey: params.inputKey ?? null,
          force: Boolean(params.force),
          chainDepth,
        },
        {
          record: recordId,
          parentEvent: params.parentEvent ?? null,
        },
      );
    }

    return {
      ok: true,
      runId,
      traceId,
      pipelineId: pipeline.pipeline_id,
      status: 'succeeded',
      dryRun,
      durationMs,
      inputItems: rawInputItems,
      outputItems: finalOutputItems,
      nodeTraces: traces,
    };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const durationMs = Date.now() - startedAt;
    await ctx.db.exec(
      `UPDATE pipeline_runs
       SET status='failed', node_traces_json=$2::jsonb, duration_ms=$3,
           error_message=$4, finished_at=clock_timestamp(), updated_at=clock_timestamp()
       WHERE run_id=$1`,
      [runId, JSON.stringify(traces), durationMs, errMsg.slice(0, 1500)],
    );
    throw error;
  }
}
