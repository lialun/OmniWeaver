import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Database } from '../persistence/database.ts';

export const usageModules = [
  'chat',
  'repair',
  'research',
  'task',
  'connection_test',
  'unclassified',
] as const;
export interface AiUsageContext {
  module: (typeof usageModules)[number];
  phase: string;
  operationId: string;
  parentOperationId?: string;
  rootOperationId?: string;
  conversationId?: string;
  taskId?: string;
  runId?: string;
  nodeId?: string;
  sourceId?: string;
  itemId?: string;
  itemIndex?: number | null;
  trigger?: string;
  profileId?: string;
  profileName?: string;
  logicalCallId?: string;
  reason?: string;
}
export interface AiUsageBinding {
  service: AiUsageService;
  context: AiUsageContext;
}
const runtime = new AsyncLocalStorage<{
  parentOperationId?: string;
  rootOperationId?: string;
  reason?: string;
}>();
export const usageRuntime = () => runtime.getStore();
export function withUsageRuntime<T>(
  context: {
    parentOperationId?: string;
    rootOperationId?: string;
    reason?: string;
  },
  work: () => T,
): T {
  return runtime.run(
    {
      ...runtime.getStore(),
      ...context,
      rootOperationId:
        runtime.getStore()?.rootOperationId ?? context.parentOperationId,
    },
    work,
  );
}
export function usageScope(
  settings: { telemetry?: AiUsageBinding },
  context: Partial<AiUsageContext>,
) {
  return settings.telemetry
    ? {
        telemetry: {
          service: settings.telemetry.service,
          context: { ...settings.telemetry.context, ...context },
        },
      }
    : {};
}
export const usageQuery = z
  .object({
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    module: z.enum(usageModules).optional(),
    phase: z.string().max(80).optional(),
    model: z.string().max(200).optional(),
    profileId: z.string().max(80).optional(),
    operationId: z.string().max(200).optional(),
    taskId: z.string().max(200).optional(),
    runId: z.string().max(200).optional(),
    nodeId: z.string().max(200).optional(),
    sourceId: z.string().max(200).optional(),
    usage: z.enum(['complete', 'partial', 'missing']).optional(),
    cache: z.enum(['hit', 'miss', 'unreported']).optional(),
    extra: z.literal('only').optional(),
    status: z
      .enum(['running', 'succeeded', 'failed', 'aborted', 'interrupted'])
      .optional(),
    groupBy: z
      .enum(['module', 'phase', 'model', 'operation', 'task', 'node', 'source'])
      .default('module'),
    bucket: z.enum(['hour', 'day']).default('day'),
    timezone: z
      .string()
      .max(80)
      .refine((value) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: value });
          return true;
        } catch {
          return false;
        }
      })
      .default('Asia/Shanghai'),
    sort: z.enum(['time', 'total', 'uncached', 'output']).default('time'),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  })
  .strict();
export interface UsageTokens {
  input: number | null;
  output: number | null;
  reportedTotal: number | null;
  uncached: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  text: number | null;
  details: Record<string, number>;
}
export interface UsageFinish {
  status: 'succeeded' | 'failed' | 'aborted';
  tokens: UsageTokens;
  actualModel?: string;
  finishReason?: string;
  requestId?: string;
  errorCode?: string;
  firstOutputMs?: number;
}
const aggregates = `count(*)::int AS requests, count(DISTINCT operation_id)::int AS operations,
  count(*) FILTER(WHERE status='succeeded')::int AS succeeded,
  count(*) FILTER(WHERE status='succeeded' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL)::int AS succeeded_complete_requests,
  count(*) FILTER(WHERE status='succeeded' AND (input_tokens IS NULL OR output_tokens IS NULL))::int AS succeeded_unknown_requests,
  count(*) FILTER(WHERE status='failed' AND (input_tokens IS NULL OR output_tokens IS NULL))::int AS unmetered_failed_requests,
  count(*) FILTER(WHERE status='failed' AND error_code='HTTP_429' AND (input_tokens IS NULL OR output_tokens IS NULL))::int AS unmetered_rate_limited_requests,
  count(*) FILTER(WHERE status IN ('aborted','interrupted') AND (input_tokens IS NULL OR output_tokens IS NULL))::int AS unmetered_interrupted_requests,
  count(*) FILTER(WHERE status='running' AND (input_tokens IS NULL OR output_tokens IS NULL))::int AS unmetered_running_requests,
  count(*) FILTER(WHERE status='failed')::int AS failed,
  count(*) FILTER(WHERE status IN ('aborted','interrupted'))::int AS interrupted,
  count(*) FILTER(WHERE status='running')::int AS running,
  count(*) FILTER(WHERE input_tokens IS NULL OR output_tokens IS NULL)::int AS unknown_requests,
  count(input_tokens)::int AS input_known_requests,
  count(output_tokens)::int AS output_known_requests,
  count(*) FILTER(WHERE input_tokens IS NOT NULL AND output_tokens IS NOT NULL)::int AS complete_requests,
  count(cache_read_tokens)::int AS cache_reported_requests,
  count(*) FILTER(WHERE cache_read_tokens IS NOT NULL AND input_tokens IS NOT NULL AND input_tokens>0)::int AS cache_known_requests,
  count(*) FILTER(WHERE cache_read_tokens>0 AND input_tokens>0)::int AS cache_hit_requests,
  coalesce(sum(input_tokens),0)::float8 AS input_tokens,
  coalesce(sum(output_tokens),0)::float8 AS output_tokens,
  coalesce(sum(coalesce(input_tokens,0)+coalesce(output_tokens,0)),0)::float8 AS total_tokens,
  coalesce(sum(uncached_tokens),0)::float8 AS uncached_tokens,
  coalesce(sum(cache_read_tokens),0)::float8 AS cache_read_tokens,
  coalesce(sum(cache_read_tokens) FILTER(WHERE input_tokens>0),0)::float8 AS cache_hit_tokens,
  coalesce(sum(cache_write_tokens),0)::float8 AS cache_write_tokens,
  coalesce(sum(reasoning_tokens),0)::float8 AS reasoning_tokens,
  coalesce(sum(reasoning_tokens) FILTER(WHERE output_tokens IS NOT NULL),0)::float8 AS reasoning_matched_tokens,
  coalesce(sum(output_tokens) FILTER(WHERE reasoning_tokens IS NOT NULL),0)::float8 AS reasoning_output_tokens,
  count(uncached_tokens)::int AS uncached_known_requests,
  count(cache_write_tokens)::int AS cache_write_known_requests,
  count(reasoning_tokens)::int AS reasoning_known_requests,
  coalesce(sum(input_tokens) FILTER(WHERE cache_read_tokens IS NOT NULL AND input_tokens>0),0)::float8 AS cache_input_tokens,
  count(*) FILTER(WHERE reason<>'initial')::int AS extra_requests,
  count(*) FILTER(WHERE reason<>'initial' AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL))::int AS extra_known_requests,
  count(*) FILTER(WHERE status<>'succeeded' AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL))::int AS failed_known_requests,
  coalesce(sum(coalesce(input_tokens,0)+coalesce(output_tokens,0)) FILTER(WHERE reason<>'initial'),0)::float8 AS extra_tokens,
  coalesce(sum(coalesce(input_tokens,0)+coalesce(output_tokens,0)) FILTER(WHERE status<>'succeeded'),0)::float8 AS failed_tokens,
  percentile_cont(0.5) WITHIN GROUP(ORDER BY duration_ms) AS latency_p50_ms,
  percentile_cont(0.95) WITHIN GROUP(ORDER BY duration_ms) AS latency_p95_ms`;

export function createAiUsageService(db: Database, apps?: import('../applications/catalog.ts').Applications) {
  // Shared validation for HTTP and MCP. Parameterized SQL only.
  function filter(input: unknown) {
    const parsed = usageQuery.safeParse(input ?? {});
    if (!parsed.success)
      throw new CollectionError('INVALID_ARGUMENT', 'AI 用量查询参数无效');
    const q = parsed.data;
    if (q.groupBy === 'node' && !q.taskId)
      throw new CollectionError('INVALID_ARGUMENT', '按节点统计时请选择任务');
    // PostgreSQL timestamps have microsecond precision; round the default upper bound up.
    const to = q.to ? new Date(q.to) : new Date(Date.now() + 1);
    const from = q.from
      ? new Date(q.from)
      : new Date(to.getTime() - 7 * 86400_000);
    if (from >= to || to.getTime() - from.getTime() > 366 * 86400_000)
      throw new CollectionError(
        'INVALID_ARGUMENT',
        '查询时间范围须大于零且不超过 366 天',
      );
    const values: unknown[] = [from.toISOString(), to.toISOString()];
    const parts = ['started_at >= $1', 'started_at < $2'];
    for (const [key, column] of Object.entries({
      module: 'module',
      phase: 'phase',
      model: 'requested_model',
      profileId: 'profile_id',
      operationId: 'operation_id',
      taskId: "context->>'taskId'",
      runId: "context->>'runId'",
      nodeId: "context->>'nodeId'",
      sourceId: "context->>'sourceId'",
      status: 'status',
    })) {
      const value = q[key as keyof typeof q];
      if (value !== undefined) {
        if (
          ['taskId', 'nodeId', 'sourceId'].includes(key) &&
          value === 'unassigned'
        ) {
          parts.push(`${column} IS NULL`);
          continue;
        }
        values.push(value);
        parts.push(
          key === 'operationId'
            ? `(operation_id=$${values.length} OR context->>'rootOperationId'=$${values.length})`
            : `${column}=$${values.length}`,
        );
      }
    }
    if (q.usage)
      parts.push(
        {
          complete: 'input_tokens IS NOT NULL AND output_tokens IS NOT NULL',
          partial: '(input_tokens IS NULL)<>(output_tokens IS NULL)',
          missing: 'input_tokens IS NULL AND output_tokens IS NULL',
        }[q.usage],
      );
    if (q.cache)
      parts.push(
        {
          hit: 'cache_read_tokens>0',
          miss: 'cache_read_tokens=0 AND input_tokens>0',
          unreported: 'cache_read_tokens IS NULL',
        }[q.cache],
      );
    if (q.extra) parts.push("reason<>'initial'");
    return {
      q,
      values,
      where: parts.join(' AND '),
      from: from.toISOString(),
      to: to.toISOString(),
    };
  }
  return {
    async start(
      context: AiUsageContext,
      request: {
        model: string;
        protocol: string;
        diagnostics: unknown;
        attempt: number;
        logicalCallId: string;
      },
    ) {
      const id = randomUUID();
      const started = performance.now();
      const {
        profileId,
        profileName,
        module,
        phase,
        operationId,
        reason,
        ...associations
      } = context;
      const parentOperationId =
        context.parentOperationId ?? usageRuntime()?.parentOperationId;
      try {
        await db.query(
          `INSERT INTO ai_model_calls(id,operation_id,module,phase,profile_id,profile_name,requested_model,protocol,logical_call_id,attempt,reason,context,diagnostics)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,(SELECT coalesce(max(attempt),0)+1 FROM ai_model_calls WHERE logical_call_id=$9),$10,$11::jsonb,$12::jsonb)`,
          [
            id,
            operationId,
            module,
            phase,
            profileId ?? null,
            profileName ?? '',
            request.model,
            request.protocol,
            request.logicalCallId,
            reason ?? 'initial',
            JSON.stringify({
              ...associations,
              ...(usageRuntime()?.rootOperationId && {
                rootOperationId: usageRuntime()!.rootOperationId,
              }),
              ...(parentOperationId &&
                parentOperationId !== operationId && { parentOperationId }),
            }),
            JSON.stringify(request.diagnostics),
          ],
        );
      } catch {
        throw new CollectionError(
          'AI_USAGE_WRITE_FAILED',
          '无法创建 AI 用量记录，本次没有发送模型请求。',
        );
      }
      let finishing: Promise<void> | undefined;
      return {
        finish(value: UsageFinish) {
          return (finishing ??= (async () => {
            const t = value.tokens;
            await db.query(
              `UPDATE ai_model_calls SET status=$2,finished_at=clock_timestamp(),duration_ms=$3,
            input_tokens=$4,output_tokens=$5,reported_total_tokens=$6,uncached_tokens=$7,cache_read_tokens=$8,cache_write_tokens=$9,
            reasoning_tokens=$10,text_tokens=$11,usage_details=$12::jsonb,actual_model=$13,finish_reason=$14,request_id=$15,error_code=$16,first_output_ms=$17
            WHERE id=$1 AND status='running'`,
              [
                id,
                value.status,
                Math.round(performance.now() - started),
                t.input,
                t.output,
                t.reportedTotal,
                t.uncached,
                t.cacheRead,
                t.cacheWrite,
                t.reasoning,
                t.text,
                JSON.stringify(t.details),
                value.actualModel ?? null,
                value.finishReason ?? null,
                value.requestId ?? null,
                value.errorCode ?? null,
                value.firstOutputMs ?? null,
              ],
            );
          })());
        },
      };
    },
    async recover() {
      await db.query(
        "UPDATE ai_model_calls SET status='interrupted',finished_at=clock_timestamp() WHERE status='running'",
      );
    },
    async summary(input: unknown = {}) {
      const { q, values, where, from, to } = filter(input);
      const group = {
        module: 'module',
        phase: "module || '.' || phase",
        model: 'requested_model',
        operation: 'operation_id',
        task: "coalesce(context->>'taskId','unassigned')",
        node: "coalesce(context->>'nodeId','unassigned')",
        source: "coalesce(context->>'sourceId','unassigned')",
      }[q.groupBy];
      // Names are resolved from host-owned business records; never require an owner to enter UUIDs.
      const taskName = `coalesce((SELECT definition->>'name' FROM processing_runs WHERE id::text=c.context->>'runId'),(SELECT definition->>'name' FROM processing_tasks WHERE id::text=c.context->>'taskId'),${apps?.enabled('research') === false ? "NULL" : "(SELECT definition->>'name' FROM research_tasks WHERE id::text=c.context->>'taskId')"},'')`;
      const label = {
        module: 'c.key',
        phase: 'c.key',
        model: 'c.key',
        task: taskName,
        source:
          apps?.enabled('collection') === false ? "''::text" : "coalesce((SELECT name FROM sources WHERE id::text=c.context->>'sourceId'),'')",
        node: `coalesce((SELECT node->>'name' FROM processing_runs r CROSS JOIN LATERAL jsonb_array_elements(r.definition->'nodes') node WHERE r.id::text=c.context->>'runId' AND node->>'id'=c.context->>'nodeId' LIMIT 1),(SELECT node->>'name' FROM processing_tasks t CROSS JOIN LATERAL jsonb_array_elements(t.definition->'nodes') node WHERE t.id::text=c.context->>'taskId' AND node->>'id'=c.context->>'nodeId' LIMIT 1),'')`,
        operation: `coalesce(nullif(${taskName},''),(SELECT title FROM agent_conversations WHERE id::text=c.context->>'conversationId'),'')`,
      }[q.groupBy];
      const totals = await db.query(
        `SELECT ${aggregates},count(DISTINCT(${group}))::int AS groups_total FROM ai_model_calls WHERE ${where}`,
        values,
      );
      const groups = await db.query(
        `WITH grouped AS (SELECT ${group} AS key,(array_agg(context ORDER BY started_at DESC))[1] AS context,max(started_at) AS latest_at,${aggregates} FROM ai_model_calls WHERE ${where} GROUP BY 1 ORDER BY total_tokens DESC,requests DESC,key LIMIT 100) SELECT c.*,${label} AS label FROM grouped c ORDER BY total_tokens DESC,requests DESC,key`,
        values,
      );
      const trend = await db.query(
        `SELECT date_trunc('${q.bucket}',started_at AT TIME ZONE $${values.length + 1})::text AS key,${aggregates} FROM ai_model_calls WHERE ${where} GROUP BY 1 ORDER BY 1`,
        [...values, q.timezone],
      );
      const integrity = await db.query(
        "SELECT count(*)::int AS unfinished FROM ai_model_calls WHERE status IN ('running','interrupted')",
      );
      const facets = await db.query(
        `SELECT DISTINCT requested_model AS model FROM ai_model_calls WHERE started_at >= $1 AND started_at < $2 ORDER BY model`,
        [from, to],
      );
      return {
        from,
        to,
        timezone: q.timezone,
        totals: totals.rows[0],
        groups: groups.rows.map(({ context: _context, ...row }) => row),
        groupCount: Number(totals.rows[0]?.groups_total ?? 0),
        models: facets.rows.map((row) => String(row.model)),
        trend: trend.rows,
        integrity: integrity.rows[0],
      };
    },
    async list(input: unknown = {}) {
      const { q, values, where } = filter(input);
      const order = {
        time: 'started_at',
        total: '(coalesce(input_tokens,0)+coalesce(output_tokens,0))',
        uncached: 'uncached_tokens',
        output: 'output_tokens',
      }[q.sort];
      const count = await db.query(
        `SELECT count(*)::int AS total FROM ai_model_calls WHERE ${where}`,
        values,
      );
      const rows = await db.query(
        `SELECT c.*, (SELECT jsonb_build_object('id',p.id,'diagnostics',p.diagnostics) FROM ai_model_calls p WHERE p.operation_id=c.operation_id AND (p.started_at,p.id)<(c.started_at,c.id) ORDER BY p.started_at DESC,p.id DESC LIMIT 1) AS previous_call FROM ai_model_calls c WHERE ${where} ORDER BY ${order} DESC NULLS LAST,started_at DESC,id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, q.limit, q.offset],
      );
      const calls: Array<Record<string, unknown>> = [];
      for (const row of rows.rows) {
        const p = row.previous_call as {
          id: string;
          diagnostics: Record<string, unknown>;
        } | null;
        delete row.previous_call;
        const d = row.diagnostics as Record<string, unknown>;
        const before = p?.diagnostics as Record<string, unknown> | undefined;
        let sharedMessages = 0;
        const messages = (d.messages ?? []) as Array<{ hash: string }>;
        const old = before?.messages as Array<{ hash: string }> | undefined;
        while (
          old &&
          sharedMessages < Math.min(old.length, messages.length) &&
          old[sharedMessages].hash === messages[sharedMessages].hash
        )
          sharedMessages++;
        const comparison = before
          ? {
              previousCallId: p!.id,
              sharedMessages,
              instructionsChanged:
                d.instructionsHash !== before.instructionsHash,
              toolsChanged: d.toolsHash !== before.toolsHash,
              settingsChanged: d.settingsHash !== before.settingsHash,
              affinityChanged: d.affinityHash !== before.affinityHash,
              note: 'Local input comparison only; actual provider cache reuse is reported by usage.',
            }
          : null;
        calls.push({
          ...Object.fromEntries(
            Object.entries(row).map(([key, value]) => [
              key,
              value !== null && (key.endsWith('_tokens') || key.endsWith('_ms'))
                ? Number(value)
                : value,
            ]),
          ),
          comparison,
        });
      }
      return {
        total: Number(count.rows[0]?.total ?? 0),
        limit: q.limit,
        offset: q.offset,
        calls,
      };
    },
  };
}
export type AiUsageService = ReturnType<typeof createAiUsageService>;
