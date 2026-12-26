import { createHash, randomUUID } from 'node:crypto';
import type { EventEnvelope, EventSubscriptionFilter, Json, AppContext } from '@omniweaver/sdk';

export type PipelineItem = Record<string, Json>;

export interface PipelineRow {
  pipeline_id: string;
  name: string;
  description: string;
  enabled: boolean;
  trigger_kind: 'event' | 'pipeline' | 'cron' | 'manual';
  upstream_pipeline_id: string | null;
  trigger_topic: string | null;
  subscription_json: EventSubscriptionFilter;
  cron_seconds: number | null;
  concurrency: number;
  buffer_size: number;
  app_id: string;
  created_at?: string;
  updated_at?: string;
}

export type NodeConflictPolicy = 'queue' | 'drop' | 'passthrough';

export interface PipelineNodeRow {
  node_id: string;
  pipeline_id: string;
  node_key: string;
  step_order: number;
  name: string;
  description: string;
  enabled: boolean;
  config_schema_json: Record<string, Json>;
  config_json: Record<string, Json>;
  code: string;
  on_error: 'stop' | 'continue';
  concurrency_key?: string | null;
  concurrency_limit?: number | null;
  on_conflict?: NodeConflictPolicy | null;
  created_at?: string;
  updated_at?: string;
}

export interface NodeTrace {
  nodeId: string;
  nodeKey: string;
  name: string;
  status: 'succeeded' | 'skipped' | 'failed';
  skipReason: string | null;
  durationMs: number;
  lockWaitMs?: number;
  inputCount: number;
  outputCount: number;
  inputSample: PipelineItem[];
  outputSample: PipelineItem[];
  error: string | null;
}

// ==================== Zero-Leak Partitioned Node Semaphore / Lock Engine ====================

type NodeLockWaiter = {
  grant: () => void;
  cancel: (err: Error) => void;
};

type NodeLockBucket = {
  limit: number;
  active: number;
  waiters: NodeLockWaiter[];
};

const nodeLockBuckets = new Map<string, NodeLockBucket>();

function readNestedField(obj: unknown, dotPath: string): string {
  if (!obj || typeof obj !== 'object') return '';
  const parts = dotPath.split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || Array.isArray(cur)) return '';
    cur = (cur as Record<string, unknown>)[p];
  }
  if (cur === null || cur === undefined) return '';
  if (typeof cur === 'string' || typeof cur === 'number' || typeof cur === 'boolean') {
    return String(cur).trim();
  }
  return '';
}

function resolveSinglePartForItem(
  exprPart: string,
  item: PipelineItem | null,
  config: Record<string, Json>,
  parentEvent: EventEnvelope | null | undefined,
): string {
  const token = exprPart.trim();
  if (!token || token === 'global') return 'global';
  if (token === 'origin') {
    if (parentEvent?.origin) return parentEvent.origin;
    const sid = item ? readNestedField(item, 'sourceId') || readNestedField(item, 'sourceKey') : '';
    return sid ? `ingest:source:${sid}` : 'global';
  }
  if (token === 'app') return parentEvent?.app || 'global';
  if (token === 'type') return parentEvent?.type || 'global';
  if (token === 'record') return parentEvent?.record || 'global';
  if (token.startsWith('config.')) {
    return readNestedField(config, token.slice(7)) || 'default';
  }
  if (token.startsWith('event.')) {
    return readNestedField(parentEvent, token.slice(6)) || 'default';
  }
  const itemPath = token.startsWith('item.') ? token.slice(5) : token;
  return (item ? readNestedField(item, itemPath) : '') || 'default';
}

export function resolveNodeLockKeys(
  node: Pick<PipelineNodeRow, 'node_id' | 'concurrency_key' | 'concurrency_limit'>,
  items: PipelineItem[],
  config: Record<string, Json>,
  parentEvent: EventEnvelope | null | undefined,
): string[] {
  const limit = Number(node.concurrency_limit ?? 0);
  const rawExpr = String(node.concurrency_key ?? 'none').trim();
  if (!Number.isFinite(limit) || limit <= 0 || !rawExpr || rawExpr === 'none') {
    return [];
  }
  const parts = rawExpr.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return [];

  const keySet = new Set<string>();
  const sampleItems: Array<PipelineItem | null> = items.length > 0 ? items : [null];
  for (const it of sampleItems) {
    const resolved = parts.map((p) => resolveSinglePartForItem(p, it, config, parentEvent)).join('|');
    keySet.add(`${node.node_id}::${resolved}`);
  }
  // Lexicographical lock ordering eliminates cross-batch deadlocks mathematically
  return [...keySet].sort();
}

function releaseSingleBucketKey(bucketKey: string) {
  const b = nodeLockBuckets.get(bucketKey);
  if (!b) return;
  while (b.waiters.length > 0) {
    const next = b.waiters.shift()!;
    next.grant();
    return;
  }
  b.active = Math.max(0, b.active - 1);
  if (b.active === 0 && b.waiters.length === 0) {
    nodeLockBuckets.delete(bucketKey);
  }
}

async function acquireSingleBucketKey(
  bucketKey: string,
  limit: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new Error('节点排队等待锁期间运行已中止');
  }
  let b = nodeLockBuckets.get(bucketKey);
  if (!b) {
    b = { limit, active: 0, waiters: [] };
    nodeLockBuckets.set(bucketKey, b);
  } else {
    b.limit = limit;
  }
  if (b.active < limit && b.waiters.length === 0) {
    b.active += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      detachWaiter();
      reject(new Error('节点排队等待锁期间收到中止信号'));
    };
    const waiter: NodeLockWaiter = {
      grant: () => {
        if (settled) {
          releaseSingleBucketKey(bucketKey);
          return;
        }
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      cancel: (err: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
    };
    const detachWaiter = () => {
      const cur = nodeLockBuckets.get(bucketKey);
      if (!cur) return;
      const idx = cur.waiters.indexOf(waiter);
      if (idx >= 0) cur.waiters.splice(idx, 1);
      if (cur.active === 0 && cur.waiters.length === 0) {
        nodeLockBuckets.delete(bucketKey);
      }
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      detachWaiter();
      reject(new Error(`节点等待分区锁超时（>${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    b!.waiters.push(waiter);
  });
}

async function acquireNodeLocks(params: {
  keys: string[];
  limit: number;
  onConflict: NodeConflictPolicy;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ acquired: boolean; lockWaitMs: number; release: () => void }> {
  const { keys, limit, onConflict, timeoutMs, signal } = params;
  if (!keys.length || limit <= 0) {
    return { acquired: true, lockWaitMs: 0, release: () => {} };
  }

  if (onConflict === 'drop' || onConflict === 'passthrough') {
    for (const k of keys) {
      const b = nodeLockBuckets.get(k);
      if (b && (b.active >= limit || b.waiters.length > 0)) {
        return { acquired: false, lockWaitMs: 0, release: () => {} };
      }
    }
    for (const k of keys) {
      let b = nodeLockBuckets.get(k);
      if (!b) {
        b = { limit, active: 1, waiters: [] };
        nodeLockBuckets.set(k, b);
      } else {
        b.limit = limit;
        b.active += 1;
      }
    }
    let released = false;
    return {
      acquired: true,
      lockWaitMs: 0,
      release: () => {
        if (released) return;
        released = true;
        for (let i = keys.length - 1; i >= 0; i--) {
          releaseSingleBucketKey(keys[i]);
        }
      },
    };
  }

  const waitStart = Date.now();
  const acquiredKeys: string[] = [];
  try {
    for (const k of keys) {
      const elapsed = Date.now() - waitStart;
      const remMs = Math.max(250, timeoutMs - elapsed);
      await acquireSingleBucketKey(k, limit, remMs, signal);
      acquiredKeys.push(k);
    }
  } catch (err) {
    for (let i = acquiredKeys.length - 1; i >= 0; i--) {
      releaseSingleBucketKey(acquiredKeys[i]);
    }
    throw err;
  }

  let released = false;
  return {
    acquired: true,
    lockWaitMs: Date.now() - waitStart,
    release: () => {
      if (released) return;
      released = true;
      for (let i = acquiredKeys.length - 1; i >= 0; i--) {
        releaseSingleBucketKey(acquiredKeys[i]);
      }
    },
  };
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

function sanitizeId(raw: string, label: string): string {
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

async function assertNoPipelineCycle(ctx: AppContext, pipelineId: string, upstreamId: string | null) {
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

async function syncPipelineRecord(ctx: AppContext, pipelineId: string, summary?: string) {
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

// ==================== Pure Generic Public Actions ====================

export async function lanes_status(ctx: AppContext) {
  const nodeLocks: Array<Record<string, Json>> = [];
  for (const [bucketKey, b] of nodeLockBuckets.entries()) {
    nodeLocks.push({
      bucketKey,
      limit: b.limit,
      active: b.active,
      queued: b.waiters.length,
    });
  }
  return {
    items: ctx.events.subscriptions('pipeline:pipeline:'),
    activeNodeLocks: nodeLocks,
  };
}

export async function list(ctx: AppContext, input: { enabledOnly?: boolean } = {}) {
  const pSql = input.enabledOnly
    ? 'SELECT * FROM pipelines WHERE enabled=true ORDER BY created_at ASC'
    : 'SELECT * FROM pipelines ORDER BY created_at ASC';

  const [pRes, nRes, rRes] = await Promise.all([
    ctx.db.query(pSql, [], 100),
    ctx.db.query(
      'SELECT node_id, pipeline_id, node_key, step_order, name, description, enabled, concurrency_key, concurrency_limit, on_conflict FROM pipeline_nodes ORDER BY step_order ASC, created_at ASC',
      [],
      500,
    ),
    ctx.db.query(
      `SELECT pipeline_id,
              count(*) FILTER (WHERE dry_run=false)::int AS total_runs,
              count(*) FILTER (WHERE dry_run=false AND status='succeeded')::int AS ok_runs,
              count(*) FILTER (WHERE dry_run=false AND status='failed')::int AS failed_runs,
              max(started_at) FILTER (WHERE dry_run=false) AS last_run_at
       FROM pipeline_runs
       GROUP BY pipeline_id`,
      [],
      100,
    ),
  ]);

  const laneBySubId = new Map(
    ctx.events.subscriptions('pipeline:pipeline:').map((l) => [l.subscriberId, l]),
  );

  const nodesByPipe = new Map<string, Array<Record<string, Json>>>();
  for (const n of nRes.rows) {
    const pid = String(n.pipeline_id);
    const arr = nodesByPipe.get(pid) ?? [];
    arr.push(n);
    nodesByPipe.set(pid, arr);
  }
  const statsByPipe = new Map(rRes.rows.map((r) => [String(r.pipeline_id), r]));

  const pipeById = new Map(pRes.rows.map((p) => [String(p.pipeline_id), p]));
  function computeDepth(pid: string, seen = new Set<string>()): number {
    if (seen.has(pid)) return 0;
    seen.add(pid);
    const row = pipeById.get(pid);
    if (!row || row.trigger_kind !== 'pipeline' || !row.upstream_pipeline_id) return 0;
    const up = String(row.upstream_pipeline_id);
    if (!pipeById.has(up)) return 0;
    return 1 + computeDepth(up, seen);
  }

  const edges: Array<{ from: string; to: string; kind: 'trigger' | 'pipeline'; label: string }> = [];
  const triggersMap = new Map<string, { id: string; kind: string; title: string; subtitle: string }>();

  let totalRuns = 0;
  let totalOkRuns = 0;

  const items = pRes.rows.map((p) => {
    const pid = String(p.pipeline_id);
    const depth = computeDepth(pid);
    const st = statsByPipe.get(pid) ?? { total_runs: 0, ok_runs: 0, failed_runs: 0, last_run_at: null };
    const lane = laneBySubId.get(`pipeline:pipeline:${pid}`) ?? null;
    totalRuns += Number(st.total_runs ?? 0);
    totalOkRuns += Number(st.ok_runs ?? 0);

    const subObj =
      p.subscription_json && typeof p.subscription_json === 'object' && !Array.isArray(p.subscription_json)
        ? (p.subscription_json as Record<string, Json>)
        : {};
    const eventLabel = p.trigger_topic
      ? String(p.trigger_topic)
      : Array.isArray(subObj.type)
        ? subObj.type.join(', ')
        : typeof subObj.type === 'string'
          ? subObj.type
          : 'custom_filter';

    if (p.trigger_kind === 'pipeline' && p.upstream_pipeline_id) {
      edges.push({
        from: `pipeline:${String(p.upstream_pipeline_id)}`,
        to: `pipeline:${pid}`,
        kind: 'pipeline',
        label: 'items[] 接力',
      });
    } else if (p.trigger_kind === 'event') {
      const tid = `trigger:event:${eventLabel}`;
      if (!triggersMap.has(tid)) {
        triggersMap.set(tid, {
          id: tid,
          kind: 'event',
          title: eventLabel,
          subtitle: '8字段事件总线实时并发触发',
        });
      }
      edges.push({ from: tid, to: `pipeline:${pid}`, kind: 'trigger', label: eventLabel });
    } else if (p.trigger_kind === 'cron') {
      const tid = `trigger:cron:${pid}`;
      triggersMap.set(tid, {
        id: tid,
        kind: 'cron',
        title: `每 ${p.cron_seconds ?? 3600} 秒`,
        subtitle: '定时调度触发源',
      });
      edges.push({ from: tid, to: `pipeline:${pid}`, kind: 'trigger', label: 'cron' });
    } else {
      const tid = 'trigger:manual';
      if (!triggersMap.has(tid)) {
        triggersMap.set(tid, {
          id: tid,
          kind: 'manual',
          title: '手动 / API 调用',
          subtitle: '按需传入 items[] 执行',
        });
      }
      edges.push({ from: tid, to: `pipeline:${pid}`, kind: 'trigger', label: 'manual' });
    }

    return {
      ...p,
      depth,
      nodes: nodesByPipe.get(pid) ?? [],
      stats: st,
      lane: lane ? (lane as unknown as Json) : null,
    };
  });

  return {
    summary: {
      totalPipelines: items.length,
      enabledPipelines: items.filter((p) => Boolean((p as Record<string, Json>).enabled)).length,
      totalNodes: nRes.rows.length,
      totalRuns,
      totalOkRuns,
    },
    triggers: [...triggersMap.values()],
    items,
    edges,
  };
}

export async function get(ctx: AppContext, input: { pipelineId: string }) {
  const pRes = await ctx.db.query(
    `SELECT p.*, st.cursor_json, st.last_run_at AS state_last_run_at, st.next_run_at
     FROM pipelines p
     LEFT JOIN pipeline_states st ON st.pipeline_id = p.pipeline_id
     WHERE p.pipeline_id=$1`,
    [input.pipelineId],
    1,
  );
  const pipeline = pRes.rows[0];
  if (!pipeline) throw new Error(`流水线不存在: ${input.pipelineId}`);

  const [nRes, downRes, recentRuns] = await Promise.all([
    ctx.db.query(
      'SELECT * FROM pipeline_nodes WHERE pipeline_id=$1 ORDER BY step_order ASC, created_at ASC',
      [input.pipelineId],
      100,
    ),
    ctx.db.query(
      "SELECT pipeline_id, name, description, enabled, concurrency, buffer_size, app_id FROM pipelines WHERE trigger_kind='pipeline' AND upstream_pipeline_id=$1 ORDER BY created_at ASC",
      [input.pipelineId],
      50,
    ),
    ctx.db.query(
      'SELECT run_id, trace_id, trigger_source, status, dry_run, input_count, output_count, duration_ms, error_message, started_at FROM pipeline_runs WHERE pipeline_id=$1 ORDER BY started_at DESC',
      [input.pipelineId],
      20,
    ),
  ]);

  const lane =
    ctx.events
      .subscriptions(`pipeline:pipeline:${input.pipelineId}`)
      .find((l) => l.subscriberId === `pipeline:pipeline:${input.pipelineId}`) ?? null;

  return {
    pipeline,
    lane,
    nodes: nRes.rows,
    downstreamPipelines: downRes.rows,
    recentRuns: recentRuns.rows,
  };
}

export async function pipeline_toggle(ctx: AppContext, input: { pipelineId: string; enabled: boolean }) {
  const en = Boolean(input.enabled);
  await ctx.db.exec('UPDATE pipelines SET enabled=$2, updated_at=clock_timestamp() WHERE pipeline_id=$1', [
    input.pipelineId,
    en,
  ]);
  await syncPipelineRecord(ctx, input.pipelineId, `Toggle pipeline ${input.pipelineId} enabled=${en}`);
  await ctx.events.publish('pipeline.updated', { pipelineId: input.pipelineId, enabled: en });
  return { ok: true, pipelineId: input.pipelineId, enabled: en };
}

export async function node_toggle(
  ctx: AppContext,
  input: { nodeId?: string; pipelineId?: string; nodeKey?: string; enabled: boolean },
) {
  let targetId = input.nodeId ? String(input.nodeId).trim() : '';
  let pipelineId = input.pipelineId ? String(input.pipelineId).trim() : '';

  if (!targetId && pipelineId && input.nodeKey) {
    const r = await ctx.db.query(
      'SELECT node_id FROM pipeline_nodes WHERE pipeline_id=$1 AND node_key=$2',
      [pipelineId, input.nodeKey],
      1,
    );
    if (r.rows[0]) targetId = String(r.rows[0].node_id);
  } else if (targetId && !pipelineId) {
    const r = await ctx.db.query('SELECT pipeline_id FROM pipeline_nodes WHERE node_id=$1', [targetId], 1);
    if (r.rows[0]) pipelineId = String(r.rows[0].pipeline_id);
  }

  if (!targetId) throw new Error('未找到目标节点（请提供有效的 nodeId 或 pipelineId + nodeKey）');

  const en = Boolean(input.enabled);
  await ctx.db.exec('UPDATE pipeline_nodes SET enabled=$2, updated_at=clock_timestamp() WHERE node_id=$1', [
    targetId,
    en,
  ]);
  invalidateSourcePolicyCache();
  if (pipelineId) {
    await syncPipelineRecord(ctx, pipelineId, `Toggle node ${targetId} enabled=${en}`);
  }
  await ctx.events.publish('pipeline.node_toggled', {
    pipelineId,
    nodeId: targetId,
    enabled: en,
  });
  return { ok: true, pipelineId, nodeId: targetId, enabled: en };
}

export async function node_config_set(
  ctx: AppContext,
  input: { nodeId: string; key: string; value: Json },
) {
  const nodeId = String(input.nodeId || '').trim();
  const key = String(input.key || '').trim();
  if (!nodeId || !key) throw new Error('必须提供 nodeId 与 key');

  const res = await ctx.db.query(
    'SELECT pipeline_id, config_json, config_schema_json FROM pipeline_nodes WHERE node_id=$1',
    [nodeId],
    1,
  );
  const row = res.rows[0];
  if (!row) throw new Error(`未找到目标节点: ${nodeId}`);

  const pipelineId = String(row.pipeline_id || '');
  const curCfg =
    row.config_json && typeof row.config_json === 'object' && !Array.isArray(row.config_json)
      ? { ...(row.config_json as Record<string, Json>) }
      : {};
  const schema =
    row.config_schema_json && typeof row.config_schema_json === 'object' && !Array.isArray(row.config_schema_json)
      ? (row.config_schema_json as Record<string, unknown>)
      : {};
  const props =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : {};
  const spec = props[key];

  let nextVal: Json = input.value;
  if (spec) {
    if (spec.type === 'integer' || spec.type === 'number') {
      const n = Number(input.value);
      if (!Number.isFinite(n)) throw new Error(`参数 ${key} 必须为有效数字`);
      let v = spec.type === 'integer' ? Math.round(n) : n;
      if (typeof spec.minimum === 'number') v = Math.max(spec.minimum, v);
      if (typeof spec.maximum === 'number') v = Math.min(spec.maximum, v);
      nextVal = v;
    } else if (spec.type === 'boolean') {
      nextVal = Boolean(input.value);
    } else if (spec.type === 'string') {
      nextVal = String(input.value ?? '');
    }
  }

  curCfg[key] = nextVal;
  await ctx.db.exec(
    'UPDATE pipeline_nodes SET config_json=$2::jsonb, updated_at=clock_timestamp() WHERE node_id=$1',
    [nodeId, JSON.stringify(curCfg)],
  );
  if (pipelineId) {
    await syncPipelineRecord(ctx, pipelineId, `Update node ${nodeId} config.${key}`);
  }
  await ctx.events.publish('pipeline.updated', { pipelineId, nodeId, key });
  return { ok: true, pipelineId, nodeId, key, value: nextVal };
}

export async function save(
  ctx: AppContext,
  input: {
    pipelineId: string;
    name: string;
    description?: string;
    enabled?: boolean;
    triggerKind?: 'pipeline' | 'event' | 'cron' | 'manual';
    upstreamPipelineId?: string;
    triggerTopic?: string;
    subscription?: EventSubscriptionFilter;
    cronSeconds?: number;
    concurrency?: number;
    bufferSize?: number;
    appId?: string;
  },
) {
  const pipelineId = sanitizeId(input.pipelineId, 'pipelineId');
  const name = String(input.name ?? '').trim();
  if (!name) throw new Error('流水线名称不能为空');

  const existingRes = await ctx.db.query('SELECT * FROM pipelines WHERE pipeline_id=$1', [pipelineId], 1);
  const existing = existingRes.rows[0] as Record<string, Json> | undefined;

  const triggerKind = input.triggerKind ?? ((existing?.trigger_kind as PipelineRow['trigger_kind']) || 'pipeline');
  let upstreamPipelineId: string | null = null;
  let triggerTopic: string | null = null;
  let cronSeconds: number | null = null;
  let subscriptionJson: EventSubscriptionFilter = {};

  const customSub =
    input.subscription && typeof input.subscription === 'object' && !Array.isArray(input.subscription)
      ? input.subscription
      : undefined;

  if (triggerKind === 'pipeline') {
    upstreamPipelineId = String(input.upstreamPipelineId ?? existing?.upstream_pipeline_id ?? '').trim();
    if (!upstreamPipelineId) {
      throw new Error('triggerKind 为 pipeline 时必须指定 upstreamPipelineId');
    }
    await assertNoPipelineCycle(ctx, pipelineId, upstreamPipelineId);
    subscriptionJson = {
      ...(customSub ?? {}),
      type: 'pipeline.completed',
      record: `pipeline:pipeline:${upstreamPipelineId}`,
    };
  } else if (triggerKind === 'event') {
    const rawTopic =
      input.triggerTopic !== undefined
        ? String(input.triggerTopic ?? '').trim()
        : typeof customSub?.type === 'string'
          ? customSub.type.trim()
          : String(existing?.trigger_topic ?? '').trim();
    const effectiveType = customSub?.type ?? (rawTopic || undefined);
    if (!effectiveType && !customSub?.app && !customSub?.record && !customSub?.origin) {
      throw new Error('triggerKind 为 event 时必须指定 triggerTopic 或 subscription 过滤条件');
    }
    const typeList = Array.isArray(effectiveType) ? effectiveType : effectiveType ? [effectiveType] : [];
    for (const t of typeList) {
      if (t === '*' || t.startsWith('pipeline.')) {
        throw new Error("订阅上游流水线输出请使用 triggerKind: 'pipeline' 并指定 upstreamPipelineId；外部事件类型不可为 '*' 或 'pipeline.*'");
      }
    }
    triggerTopic = rawTopic || (typeof effectiveType === 'string' ? effectiveType : null);
    subscriptionJson = {
      ...(customSub ?? (existing?.subscription_json as EventSubscriptionFilter | undefined) ?? {}),
      ...(effectiveType ? { type: effectiveType } : {}),
    };
  } else if (triggerKind === 'cron') {
    cronSeconds = Math.max(60, Math.round(Number(input.cronSeconds ?? existing?.cron_seconds ?? 3600)));
    subscriptionJson = {};
  }

  const concurrency = Math.max(
    1,
    Math.min(512, Math.round(Number(input.concurrency ?? existing?.concurrency ?? 32))),
  );
  const bufferSize = Math.max(
    16,
    Math.min(100_000, Math.round(Number(input.bufferSize ?? existing?.buffer_size ?? 4096))),
  );
  const appId = String(input.appId ?? existing?.app_id ?? 'workspace').trim() || 'workspace';
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing ? Boolean(existing.enabled) : true;
  const description =
    input.description !== undefined ? String(input.description) : String(existing?.description ?? '');

  await ctx.db.exec(
    `INSERT INTO pipelines(
       pipeline_id, name, description, enabled, trigger_kind, upstream_pipeline_id,
       trigger_topic, subscription_json, cron_seconds, concurrency, buffer_size, app_id, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,clock_timestamp())
     ON CONFLICT (pipeline_id) DO UPDATE SET
       name=EXCLUDED.name,
       description=EXCLUDED.description,
       enabled=EXCLUDED.enabled,
       trigger_kind=EXCLUDED.trigger_kind,
       upstream_pipeline_id=EXCLUDED.upstream_pipeline_id,
       trigger_topic=EXCLUDED.trigger_topic,
       subscription_json=EXCLUDED.subscription_json,
       cron_seconds=EXCLUDED.cron_seconds,
       concurrency=EXCLUDED.concurrency,
       buffer_size=EXCLUDED.buffer_size,
       app_id=EXCLUDED.app_id,
       updated_at=clock_timestamp()`,
    [
      pipelineId,
      name,
      description,
      enabled,
      triggerKind,
      upstreamPipelineId,
      triggerTopic,
      JSON.stringify(subscriptionJson),
      cronSeconds,
      concurrency,
      bufferSize,
      appId,
    ],
  );

  await ctx.db.exec(
    `INSERT INTO pipeline_states(pipeline_id, updated_at)
     VALUES ($1, clock_timestamp())
     ON CONFLICT (pipeline_id) DO NOTHING`,
    [pipelineId],
  );

  await syncPipelineRecord(ctx, pipelineId, `Save pipeline "${name}" (${pipelineId})`);
  await ctx.events.publish('pipeline.updated', { pipelineId });
  return get(ctx, { pipelineId });
}

export async function delete_pipeline(ctx: AppContext, input: { pipelineId: string }) {
  const down = await ctx.db.query(
    "SELECT pipeline_id, name FROM pipelines WHERE trigger_kind='pipeline' AND upstream_pipeline_id=$1",
    [input.pipelineId],
    10,
  );
  if (down.rows.length > 0) {
    const names = down.rows.map((r) => `${r.name}(${r.pipeline_id})`).join('、');
    throw new Error(`仍有下游流水线接在此流水线之后（${names}），请先调整或删除下游流水线。`);
  }
  await ctx.records.delete('pipeline', input.pipelineId, { forceInternal: true });
  await ctx.db.exec('DELETE FROM pipeline_states WHERE pipeline_id=$1', [input.pipelineId]);
  await ctx.db.exec('DELETE FROM pipeline_runs WHERE pipeline_id=$1', [input.pipelineId]);
  await ctx.events.publish('pipeline.updated', { pipelineId: input.pipelineId, deleted: true });
  return { deleted: true, pipelineId: input.pipelineId };
}

export async function node_save(
  ctx: AppContext,
  input: {
    pipelineId: string;
    nodeKey: string;
    name: string;
    description?: string;
    stepOrder?: number;
    enabled?: boolean;
    configSchema?: Record<string, Json>;
    config?: Record<string, Json>;
    code: string;
    onError?: 'stop' | 'continue';
    concurrencyKey?: string;
    concurrencyLimit?: number | null;
    onConflict?: NodeConflictPolicy;
  },
) {
  const pipelineId = sanitizeId(input.pipelineId, 'pipelineId');
  const nodeKey = sanitizeId(input.nodeKey, 'nodeKey');
  const pCheck = await ctx.db.query('SELECT pipeline_id FROM pipelines WHERE pipeline_id=$1', [pipelineId], 1);
  if (!pCheck.rows[0]) throw new Error(`所属流水线不存在: ${pipelineId}`);

  const code = String(input.code ?? '');
  if (!code.trim()) {
    throw new Error('节点必须提供非空 TypeScript 代码 (code)');
  }
  const check = await ctx.runtime.check(code);
  if (!check.ok) {
    throw new Error(`节点 TypeScript 编译校验未通过：\n${check.diagnostics.join('\n')}`);
  }

  const existingRes = await ctx.db.query(
    'SELECT node_id, step_order, enabled, config_schema_json, config_json, concurrency_key, concurrency_limit, on_conflict FROM pipeline_nodes WHERE pipeline_id=$1 AND node_key=$2',
    [pipelineId, nodeKey],
    1,
  );
  const existing = existingRes.rows[0];

  let stepOrder = typeof input.stepOrder === 'number' ? Math.round(input.stepOrder) : null;
  if (stepOrder === null) {
    if (existing) {
      stepOrder = Number(existing.step_order);
    } else {
      const maxRes = await ctx.db.query(
        'SELECT coalesce(max(step_order), 0)::int AS max_order FROM pipeline_nodes WHERE pipeline_id=$1',
        [pipelineId],
        1,
      );
      stepOrder = Number(maxRes.rows[0]?.max_order ?? 0) + 10;
    }
  }

  const nodeId = existing ? String(existing.node_id) : `node_${pipelineId}_${nodeKey}`;
  const finalSchema =
    input.configSchema !== undefined
      ? input.configSchema
      : ((existing?.config_schema_json as Record<string, Json> | undefined) ?? {});
  const finalConfig =
    input.config !== undefined
      ? input.config
      : ((existing?.config_json as Record<string, Json> | undefined) ?? {});
  const finalEnabled =
    input.enabled !== undefined ? Boolean(input.enabled) : existing ? Boolean(existing.enabled) : true;

  const rawConcKey =
    input.concurrencyKey !== undefined
      ? String(input.concurrencyKey ?? '').trim()
      : String(existing?.concurrency_key ?? 'none').trim();
  const finalConcKey = rawConcKey || 'none';

  let finalConcLimit: number | null;
  if (input.concurrencyLimit !== undefined) {
    const n = Number(input.concurrencyLimit);
    finalConcLimit =
      input.concurrencyLimit === null || !Number.isFinite(n) || n <= 0
        ? null
        : Math.max(1, Math.min(512, Math.trunc(n)));
  } else {
    finalConcLimit =
      existing?.concurrency_limit !== null && existing?.concurrency_limit !== undefined
        ? Number(existing.concurrency_limit)
        : null;
  }
  if (finalConcKey === 'none') {
    finalConcLimit = null;
  } else if (finalConcLimit === null) {
    finalConcLimit = 1;
  }

  const rawConflict = input.onConflict ?? (existing?.on_conflict as string | undefined) ?? 'queue';
  const finalConflict: NodeConflictPolicy =
    rawConflict === 'drop' || rawConflict === 'passthrough' ? rawConflict : 'queue';

  await ctx.db.exec(
    `INSERT INTO pipeline_nodes(
       node_id, pipeline_id, node_key, step_order, name, description, enabled,
       config_schema_json, config_json, code, on_error,
       concurrency_key, concurrency_limit, on_conflict, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14,clock_timestamp())
     ON CONFLICT (pipeline_id, node_key) DO UPDATE SET
       step_order=EXCLUDED.step_order,
       name=EXCLUDED.name,
       description=EXCLUDED.description,
       enabled=EXCLUDED.enabled,
       config_schema_json=EXCLUDED.config_schema_json,
       config_json=EXCLUDED.config_json,
       code=EXCLUDED.code,
       on_error=EXCLUDED.on_error,
       concurrency_key=EXCLUDED.concurrency_key,
       concurrency_limit=EXCLUDED.concurrency_limit,
       on_conflict=EXCLUDED.on_conflict,
       updated_at=clock_timestamp()`,
    [
      nodeId,
      pipelineId,
      nodeKey,
      stepOrder,
      input.name.trim(),
      String(input.description ?? '').trim(),
      finalEnabled,
      JSON.stringify(finalSchema),
      JSON.stringify(finalConfig),
      code,
      input.onError === 'continue' ? 'continue' : 'stop',
      finalConcKey,
      finalConcLimit,
      finalConflict,
    ],
  );
  invalidateSourcePolicyCache();

  await syncPipelineRecord(ctx, pipelineId, `Save node ${nodeKey} on ${pipelineId}`);
  await ctx.events.publish('pipeline.updated', { pipelineId, nodeKey });
  return { ok: true, nodeId, pipelineId, nodeKey, stepOrder };
}

export async function node_reorder(ctx: AppContext, input: { pipelineId: string; nodeKeys: string[] }) {
  const keys = Array.isArray(input.nodeKeys) ? input.nodeKeys.map(String) : [];
  for (let i = 0; i < keys.length; i++) {
    await ctx.db.exec(
      'UPDATE pipeline_nodes SET step_order=$3, updated_at=clock_timestamp() WHERE pipeline_id=$1 AND node_key=$2',
      [input.pipelineId, keys[i], (i + 1) * 10],
    );
  }
  await syncPipelineRecord(ctx, input.pipelineId, `Reorder nodes on ${input.pipelineId}`);
  await ctx.events.publish('pipeline.updated', { pipelineId: input.pipelineId });
  return { ok: true, pipelineId: input.pipelineId, order: keys };
}

export async function node_delete(
  ctx: AppContext,
  input: { nodeId?: string; pipelineId?: string; nodeKey?: string },
) {
  if (input.nodeId) {
    const r = await ctx.db.query('SELECT pipeline_id FROM pipeline_nodes WHERE node_id=$1', [input.nodeId], 1);
    const pid = r.rows[0]?.pipeline_id ? String(r.rows[0].pipeline_id) : '';
    await ctx.db.exec('DELETE FROM pipeline_source_policies WHERE node_id=$1', [input.nodeId]);
    await ctx.db.exec('DELETE FROM pipeline_nodes WHERE node_id=$1', [input.nodeId]);
    invalidateSourcePolicyCache();
    if (pid) await syncPipelineRecord(ctx, pid, `Delete node ${input.nodeId}`);
    await ctx.events.publish('pipeline.updated', { nodeId: input.nodeId, pipelineId: pid });
    return { deleted: true, nodeId: input.nodeId };
  }
  if (input.pipelineId && input.nodeKey) {
    const r = await ctx.db.query(
      'SELECT node_id FROM pipeline_nodes WHERE pipeline_id=$1 AND node_key=$2',
      [input.pipelineId, input.nodeKey],
      1,
    );
    if (r.rows[0]?.node_id) {
      await ctx.db.exec('DELETE FROM pipeline_source_policies WHERE node_id=$1', [String(r.rows[0].node_id)]);
    }
    await ctx.db.exec('DELETE FROM pipeline_nodes WHERE pipeline_id=$1 AND node_key=$2', [
      input.pipelineId,
      input.nodeKey,
    ]);
    invalidateSourcePolicyCache();
    await syncPipelineRecord(ctx, input.pipelineId, `Delete node ${input.nodeKey} on ${input.pipelineId}`);
    await ctx.events.publish('pipeline.updated', { pipelineId: input.pipelineId, nodeKey: input.nodeKey });
    return { deleted: true, pipelineId: input.pipelineId, nodeKey: input.nodeKey };
  }
  throw new Error('必须提供 nodeId 或 pipelineId + nodeKey');
}

async function resolveGenericInitialItems(
  ctx: AppContext,
  pipelineId: string,
  explicitItems?: PipelineItem[],
  depth = 0,
): Promise<PipelineItem[]> {
  if (Array.isArray(explicitItems) && explicitItems.length > 0) {
    return explicitItems;
  }
  if (depth > 8) return [];

  const pRes = await ctx.db.query(
    'SELECT trigger_kind, upstream_pipeline_id, trigger_topic, subscription_json FROM pipelines WHERE pipeline_id=$1',
    [pipelineId],
    1,
  );
  const p = pRes.rows[0];
  if (!p) return [];

  const subObj =
    p.subscription_json && typeof p.subscription_json === 'object' && !Array.isArray(p.subscription_json)
      ? (p.subscription_json as EventSubscriptionFilter)
      : {};
  const eventType =
    typeof subObj.type === 'string'
      ? subObj.type
      : Array.isArray(subObj.type) && subObj.type[0]
        ? subObj.type[0]
        : p.trigger_topic
          ? String(p.trigger_topic)
          : '';

  if (p.trigger_kind === 'event' && eventType) {
    const prefix = eventType.replace(/\*$/, '');
    const recentEv = await ctx.events.recent(prefix, 8);
    const matched = recentEv
      .filter((ev) => !subObj.record || ev.record === subObj.record)
      .at(-1);
    if (matched && matched.data && typeof matched.data === 'object' && !Array.isArray(matched.data)) {
      return [matched.data as PipelineItem];
    }
  }

  if (p.trigger_kind === 'pipeline' && p.upstream_pipeline_id) {
    const upId = String(p.upstream_pipeline_id);
    const recentUp = await ctx.events.recent('pipeline.completed', 12);
    const lastUp = recentUp
      .filter((ev) => ev.record === `pipeline:pipeline:${upId}`)
      .at(-1);
    if (lastUp && lastUp.data && typeof lastUp.data === 'object' && !Array.isArray(lastUp.data)) {
      const upItems = (lastUp.data as Record<string, unknown>).items;
      if (Array.isArray(upItems) && upItems.length > 0) {
        return upItems as PipelineItem[];
      }
    }
  }

  const prevRun = await ctx.db.query(
    'SELECT input_items_json FROM pipeline_runs WHERE pipeline_id=$1 AND input_count > 0 ORDER BY started_at DESC',
    [pipelineId],
    1,
  );
  const prevItems = prevRun.rows[0]?.input_items_json;
  if (Array.isArray(prevItems) && prevItems.length > 0) {
    return prevItems as PipelineItem[];
  }

  if (p.trigger_kind === 'pipeline' && p.upstream_pipeline_id) {
    const upId = String(p.upstream_pipeline_id);
    const upRun = await ctx.db.query(
      "SELECT output_items_json FROM pipeline_runs WHERE pipeline_id=$1 AND status='succeeded' AND output_count > 0 ORDER BY started_at DESC",
      [upId],
      1,
    );
    const upOut = upRun.rows[0]?.output_items_json;
    if (Array.isArray(upOut) && upOut.length > 0) {
      return upOut as PipelineItem[];
    }
    const upSeed = await resolveGenericInitialItems(ctx, upId, undefined, depth + 1);
    if (upSeed.length > 0) {
      const sim = await executePipelineInternal(ctx, {
        pipelineId: upId,
        initialItems: upSeed,
        triggerSource: 'dry_run',
        dryRun: true,
        chainDepth: depth + 1,
      });
      if ('outputItems' in sim && Array.isArray(sim.outputItems) && sim.outputItems.length > 0) {
        return sim.outputItems;
      }
    }
  }

  if (p.trigger_kind === 'cron') {
    return [{ trigger: 'cron', timestamp: new Date().toISOString() }];
  }

  return [];
}

export async function dry_run(
  ctx: AppContext,
  input: { pipelineId: string; items?: PipelineItem[] },
) {
  const initialItems = await resolveGenericInitialItems(ctx, input.pipelineId, input.items);
  return executePipelineInternal(ctx, {
    pipelineId: input.pipelineId,
    initialItems,
    triggerSource: 'dry_run',
    dryRun: true,
  });
}

export async function run(
  ctx: AppContext,
  input: { pipelineId: string; items?: PipelineItem[]; inputKey?: string; force?: boolean },
) {
  const initialItems = await resolveGenericInitialItems(ctx, input.pipelineId, input.items);
  return executePipelineInternal(ctx, {
    pipelineId: input.pipelineId,
    initialItems,
    triggerSource: 'manual',
    inputKey: input.inputKey ?? null,
    dryRun: false,
    force: input.force !== false,
  });
}

export async function runs_list(
  ctx: AppContext,
  input: { pipelineId?: string; status?: string; includeDryRun?: boolean; limit?: number } = {},
) {
  const limit = Math.max(1, Math.min(100, Number(input.limit ?? 30)));
  const clauses: string[] = [];
  const params: Json[] = [];

  if (input.pipelineId) {
    params.push(input.pipelineId);
    clauses.push(`r.pipeline_id = $${params.length}`);
  }
  if (input.status) {
    params.push(input.status);
    clauses.push(`r.status = $${params.length}`);
  }
  if (input.includeDryRun === false) {
    clauses.push('r.dry_run = false');
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await ctx.db.query(
    `SELECT r.run_id, r.trace_id, r.pipeline_id, p.name AS pipeline_name, r.trigger_source, r.status,
            r.dry_run, r.input_count, r.output_count, r.duration_ms, r.error_message, r.started_at, r.finished_at
     FROM pipeline_runs r
     LEFT JOIN pipelines p ON p.pipeline_id = r.pipeline_id
     ${whereSql}
     ORDER BY r.started_at DESC`,
    params,
    limit,
  );
  return { items: res.rows };
}

export async function run_get(ctx: AppContext, input: { runId: string }) {
  const res = await ctx.db.query(
    `SELECT r.*, p.name AS pipeline_name
     FROM pipeline_runs r
     LEFT JOIN pipelines p ON p.pipeline_id = r.pipeline_id
     WHERE r.run_id=$1`,
    [input.runId],
    1,
  );
  if (!res.rows[0]) throw new Error(`运行记录不存在: ${input.runId}`);
  return { run: res.rows[0] };
}


async function loadDeclarativeProcessingRows(ctx: AppContext) {
  const res = await ctx.db.query(
    `SELECT n.node_id, n.name, n.enabled, n.config_json, n.config_schema_json
     FROM pipeline_nodes n
     INNER JOIN pipelines p ON p.pipeline_id = n.pipeline_id
     WHERE p.enabled = true
       AND COALESCE(n.config_json->>'settingsLabel', '') <> ''
     ORDER BY p.created_at ASC, n.step_order ASC, n.created_at ASC`,
    [],
    20,
  );
  const rows: Array<Record<string, unknown>> = [];
  for (const r of res.rows) {
    const nodeId = String(r.node_id);
    const cfg = r.config_json && typeof r.config_json === 'object' ? (r.config_json as Record<string, Json>) : {};
    const schema =
      r.config_schema_json && typeof r.config_schema_json === 'object' && !Array.isArray(r.config_schema_json)
        ? (r.config_schema_json as Record<string, unknown>)
        : {};
    const label = String(cfg.settingsLabel || r.name).trim();
    const description = typeof cfg.settingsDescription === 'string' && cfg.settingsDescription.trim()
      ? cfg.settingsDescription.trim()
      : `全局生效：${String(r.name)}`;
    rows.push({
      id: nodeId,
      kind: 'toggle',
      label,
      description,
      value: Boolean(r.enabled),
      action: 'pipeline.node_toggle',
      input: { nodeId },
      valueParam: 'enabled',
    });

    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    for (const [propKey, spec] of Object.entries(props)) {
      if (!spec || spec.exposeInSettings !== true) continue;
      const curVal = cfg[propKey] !== undefined ? cfg[propKey] : (spec.default as Json);
      const baseRow: Record<string, unknown> = {
        id: `${nodeId}:${propKey}`,
        label: String(spec.title || propKey),
        description: typeof spec.description === 'string' ? spec.description : undefined,
        value: curVal,
        action: 'pipeline.node_config_set',
        input: { nodeId, key: propKey },
        valueParam: 'value',
        visibleWhen: { field: nodeId, equals: true },
      };
      if (spec.type === 'integer' || spec.type === 'number') {
        rows.push({
          ...baseRow,
          kind: 'number',
          min: typeof spec.minimum === 'number' ? spec.minimum : undefined,
          max: typeof spec.maximum === 'number' ? spec.maximum : undefined,
          step: typeof spec.step === 'number' ? spec.step : (spec.type === 'integer' ? 1 : undefined),
          unit: typeof spec.unit === 'string' ? spec.unit : undefined,
          presets: Array.isArray(spec.presets) ? spec.presets : undefined,
          equivalents: spec.equivalents && typeof spec.equivalents === 'object' ? spec.equivalents : undefined,
          detailsTitle: typeof spec.detailsTitle === 'string' ? spec.detailsTitle : undefined,
          details: typeof spec.details === 'string' ? spec.details : undefined,
        });
      } else if (spec.type === 'boolean') {
        rows.push({ ...baseRow, kind: 'toggle', value: Boolean(curVal) });
      } else if (Array.isArray(spec.enum) && spec.enum.length > 0) {
        const enumLabels =
          spec.enumLabels && typeof spec.enumLabels === 'object' ? (spec.enumLabels as Record<string, string>) : {};
        rows.push({
          ...baseRow,
          kind: 'select',
          options: spec.enum.map((opt) => ({
            value: String(opt),
            label: enumLabels[String(opt)] || String(opt),
          })),
        });
      } else {
        rows.push({ ...baseRow, kind: 'text' });
      }
    }
  }
  return rows;
}

export async function ingest_item_card_config(ctx: AppContext) {
  const res = await ctx.db.query(
    `SELECT n.config_json, n.config_schema_json
     FROM pipeline_nodes n
     INNER JOIN pipelines p ON p.pipeline_id = n.pipeline_id
     WHERE p.enabled = true AND n.enabled = true
     ORDER BY p.created_at ASC, n.step_order ASC`,
    [],
    50,
  );
  const meta: Record<string, Json> = {};
  for (const r of res.rows) {
    const cfg = r.config_json && typeof r.config_json === 'object' ? (r.config_json as Record<string, Json>) : {};
    const schema =
      r.config_schema_json && typeof r.config_schema_json === 'object' && !Array.isArray(r.config_schema_json)
        ? (r.config_schema_json as Record<string, unknown>)
        : {};
    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    for (const [propKey, spec] of Object.entries(props)) {
      if (!spec || spec.exposeCardConfig !== true) continue;
      const val = cfg[propKey] !== undefined ? cfg[propKey] : (spec.default as Json);
      if (val !== undefined) meta[propKey] = val;
    }
  }
  return { byItemId: {}, meta };
}

export interface SourceNodePolicyItem {
  nodeId: string;
  pipelineId: string;
  nodeKey: string;
  name: string;
  label: string;
  description: string;
  globalEnabled: boolean;
  sourceEnabled: boolean | null;
  effectiveEnabled: boolean;
  decidedBy: 'pending' | 'ai' | 'manual';
  reason: string;
}

const sourcePolicyCache = new Map<string, { at: number; items: SourceNodePolicyItem[] }>();
const SOURCE_POLICY_CACHE_TTL_MS = 60_000;

function invalidateSourcePolicyCache(sourceId?: string) {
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

export async function source_policy_get(
  ctx: AppContext,
  input: { sourceId: string; pipelineId?: string },
): Promise<{ sourceId: string; nodes: SourceNodePolicyItem[] }> {
  const sourceId = String(input?.sourceId ?? '').trim();
  if (!sourceId) throw new Error('sourceId 不能为空');
  const filterPid = input?.pipelineId ? String(input.pipelineId).trim() : '';
  const cacheKey = filterPid ? `${sourceId}::${filterPid}` : sourceId;
  const cached = sourcePolicyCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SOURCE_POLICY_CACHE_TTL_MS) {
    return { sourceId, nodes: cached.items };
  }

  const params: Json[] = [sourceId];
  let pidClause = '';
  if (filterPid) {
    params.push(filterPid);
    pidClause = `AND p.pipeline_id = $2`;
  }

  const res = await ctx.db.query(
    `SELECT n.node_id, n.pipeline_id, n.node_key, n.name, n.enabled AS global_enabled, n.config_json,
            sp.enabled AS source_enabled, sp.decided_by, sp.reason
     FROM pipeline_nodes n
     INNER JOIN pipelines p ON p.pipeline_id = n.pipeline_id
     LEFT JOIN pipeline_source_policies sp
       ON sp.node_id = n.node_id AND sp.source_id = $1
     WHERE p.enabled = true
       ${pidClause}
       AND COALESCE(n.config_json->>'settingsLabel', '') <> ''
     ORDER BY p.created_at ASC, n.step_order ASC, n.created_at ASC`,
    params,
    30,
  );

  const items: SourceNodePolicyItem[] = res.rows.map((r) => {
    const cfg = r.config_json && typeof r.config_json === 'object' ? (r.config_json as Record<string, Json>) : {};
    const globalEnabled = Boolean(r.global_enabled);
    const sourceEnabled =
      r.source_enabled === null || r.source_enabled === undefined ? null : Boolean(r.source_enabled);
    const decidedByRaw = String(r.decided_by ?? 'pending');
    const decidedBy: 'pending' | 'ai' | 'manual' =
      decidedByRaw === 'ai' || decidedByRaw === 'manual' ? decidedByRaw : 'pending';
    return {
      nodeId: String(r.node_id),
      pipelineId: String(r.pipeline_id),
      nodeKey: String(r.node_key),
      name: String(r.name),
      label: String(cfg.settingsLabel || r.name).trim(),
      description:
        typeof cfg.settingsDescription === 'string' && cfg.settingsDescription.trim()
          ? cfg.settingsDescription.trim()
          : String(r.name),
      globalEnabled,
      sourceEnabled,
      // When null (undecided), default behavior is closed (false) until sample judgment assigns true/false
      effectiveEnabled: globalEnabled && sourceEnabled === true,
      decidedBy: sourceEnabled === null ? 'pending' : decidedBy,
      reason: r.reason ? String(r.reason) : '',
    };
  });

  sourcePolicyCache.set(cacheKey, { at: Date.now(), items });
  return { sourceId, nodes: items };
}

export async function source_policy_set(
  ctx: AppContext,
  input: {
    sourceId: string;
    nodeId: string;
    value: boolean | null | 'true' | 'false' | 'null';
    decidedBy?: 'ai' | 'manual';
    reason?: string;
  },
) {
  const sourceId = String(input?.sourceId ?? '').trim();
  const nodeId = String(input?.nodeId ?? '').trim();
  if (!sourceId || !nodeId) throw new Error('必须提供 sourceId 与 nodeId');

  const nChk = await ctx.db.query('SELECT node_id FROM pipeline_nodes WHERE node_id=$1', [nodeId], 1);
  if (!nChk.rows[0]) throw new Error(`目标节点不存在: ${nodeId}`);

  let parsedVal: boolean | null;
  if (input.value === null || input.value === 'null' || input.value === undefined) {
    parsedVal = null;
  } else if (input.value === true || input.value === 'true') {
    parsedVal = true;
  } else if (input.value === false || input.value === 'false') {
    parsedVal = false;
  } else {
    throw new Error(`无效的开关值: ${String(input.value)}（仅支持 true / false / null）`);
  }

  if (parsedVal === null) {
    await ctx.db.exec(
      'DELETE FROM pipeline_source_policies WHERE source_id=$1 AND node_id=$2',
      [sourceId, nodeId],
    );
    invalidateSourcePolicyCache(sourceId);
    return { ok: true, sourceId, nodeId, enabled: null, decidedBy: 'pending', reason: '' };
  }

  const decidedBy: 'ai' | 'manual' = input.decidedBy === 'ai' ? 'ai' : 'manual';
  const reason =
    typeof input.reason === 'string' && input.reason.trim()
      ? input.reason.trim().slice(0, 200)
      : decidedBy === 'manual'
        ? (parsedVal ? '手动开启此信源处理' : '手动关闭此信源处理')
        : '';

  await ctx.db.exec(
    `INSERT INTO pipeline_source_policies(source_id, node_id, enabled, decided_by, reason, updated_at)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp())
     ON CONFLICT (source_id, node_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       decided_by = EXCLUDED.decided_by,
       reason = EXCLUDED.reason,
       updated_at = clock_timestamp()`,
    [sourceId, nodeId, parsedVal, decidedBy, reason],
  );
  invalidateSourcePolicyCache(sourceId);
  return { ok: true, sourceId, nodeId, enabled: parsedVal, decidedBy, reason };
}

export async function settings_schema(ctx: AppContext) {
  const rows = await loadDeclarativeProcessingRows(ctx);
  if (!rows.length) return { sections: [] };
  return {
    sections: [
      {
        id: 'pipeline_content_processing',
        sectionTitle: '内容智能处理（全局总开关）',
        sectionDescription: '控制全平台内容增强能力总开关（关闭后所有信源均跳过该能力；单个信源可在自身设置中独立控制或自动判定）。',
        sectionLink: { label: '管理数据流水线 →', route: 'app:pipeline:workbench', params: {} },
        order: 25,
        rows,
      },
    ],
  };
}

export async function ingest_source_settings(ctx: AppContext, input: { sourceId?: string } = {}) {
  const sourceId = typeof input?.sourceId === 'string' ? input.sourceId.trim() : '';
  if (!sourceId) {
    const rows = await loadDeclarativeProcessingRows(ctx);
    return {
      sectionTitle: '内容智能处理（全局）',
      slot: 'processing',
      order: 10,
      sectionLink: { label: '管理数据流水线 →', route: 'app:pipeline:workbench', params: {} },
      rows,
    };
  }

  const policy = await source_policy_get(ctx, { sourceId });
  if (!policy.nodes.length) {
    return { sectionTitle: '内容智能处理', slot: 'processing', order: 10, rows: [] };
  }

  const rows = policy.nodes.map((n) => {
    const segVal = n.sourceEnabled === null ? 'null' : n.sourceEnabled ? 'true' : 'false';
    let desc: string;
    if (!n.globalEnabled) {
      desc = '全局总开关当前已关闭（如需启用请前往「系统设置 → 数据采集调度」开启总开关）';
    } else if (n.sourceEnabled === null) {
      desc = '尚未判定（默认关闭不执行；待采集样本满足决策条件后自动赋值为开启或关闭）';
    } else if (n.decidedBy === 'ai') {
      desc = `AI 自动判定：${n.reason || (n.sourceEnabled ? '已开启处理' : '已跳过处理')}（可随时手动修改）`;
    } else {
      desc = n.reason || (n.sourceEnabled ? '已手动开启此信源处理' : '已手动关闭此信源处理');
    }

    return {
      id: `src_policy_${n.nodeId}`,
      kind: 'segmented',
      label: n.label,
      description: desc,
      value: segVal,
      options: [
        { value: 'null', label: '待自动判定' },
        { value: 'true', label: '开启' },
        { value: 'false', label: '关闭' },
      ],
      action: 'pipeline.source_policy_set',
      input: { sourceId, nodeId: n.nodeId, decidedBy: 'manual' },
      valueParam: 'value',
      reloadSource: true,
    };
  });

  return {
    sectionTitle: '内容智能处理（当前数据源）',
    slot: 'processing',
    order: 10,
    sectionLink: { label: '管理数据流水线 →', route: 'app:pipeline:workbench', params: {} },
    rows,
  };
}


export async function ai_consumers_meta(ctx: AppContext) {
  const res = await ctx.db.query(
    `SELECT p.pipeline_id, p.name, p.description, n.config_json->>'tier' AS cfg_tier
     FROM pipelines p
     JOIN pipeline_nodes n ON n.pipeline_id = p.pipeline_id
     WHERE n.config_json ? 'tier'
     ORDER BY p.pipeline_id ASC, n.step_order ASC`,
    [],
    200,
  );
  const byPipeline = new Map<string, {
    key: string;
    appId: string;
    title: string;
    description: string;
    defaultTier: 'fast' | 'smart';
    group: 'pipeline';
    order: number;
  }>();
  let order = 200;
  for (const row of res.rows) {
    const pid = String(row.pipeline_id || '').trim();
    if (!pid) continue;
    const tier: 'fast' | 'smart' = row.cfg_tier === 'fast' ? 'fast' : 'smart';
    const existing = byPipeline.get(pid);
    if (!existing) {
      byPipeline.set(pid, {
        key: `pipeline:${pid}`,
        appId: 'pipeline',
        title: String(row.name || pid),
        description: String(row.description || 'AI 驱动的业务数据流水线'),
        defaultTier: tier,
        group: 'pipeline',
        order: order++,
      });
    } else if (tier === 'smart') {
      existing.defaultTier = 'smart';
    }
  }
  return { consumers: [...byPipeline.values()] };
}
