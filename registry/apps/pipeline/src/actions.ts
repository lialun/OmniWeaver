import { randomUUID } from "node:crypto";
import type { AppContext, EventSubscriptionFilter, Json } from "@omniweaver/sdk";
import type { NodeConflictPolicy, PipelineItem, PipelineNodeRow, PipelineRow } from "./types.ts";
import { nodeLockBuckets } from "./locks.ts";
import {
  assertNoPipelineCycle,
  buildEffectiveSubscriptionFilter,
  executePipelineInternal,
  invalidateSourcePolicyCache,
  sanitizeId,
  syncPipelineRecord,
} from "./engine.ts";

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
  if (!res.rows[0]) throw new Error(ctx.localize({ en: `Pipeline run not found: ${input.runId}`, "zh-CN": `运行记录不存在: ${input.runId}` }));
  return { run: res.rows[0] };
}
