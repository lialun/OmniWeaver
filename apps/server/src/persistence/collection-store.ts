import { textPrefix } from '@omniweaver/runtime';
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  CollectionError,
  failureCodeOf,
  sourceAdapterKeys,
} from '@omniweaver/collector-engine';
import { itemAssetIds } from '@omniweaver/collector-sdk/host';
import type {
  CollectionStore,
  Source,
  CollectionRun,
  StoredItem,
  SourceSummary,
  PlatformAdapter,
  AdapterPublication,
} from '@omniweaver/collector-engine';
import type {
  JsonValue,
  CollectedItem,
  HistoryItem,
} from '@omniweaver/collector-sdk/contracts';
import type { Database, SqlSession } from './database.ts';
import type { Input as RetryFacts } from '../policies/contracts/collection-retry.ts';

type Row = Record<string, unknown>;
const date = (value: unknown) => (value instanceof Date ? value : new Date(value as string)).toISOString();

/** Shared by deletion previews and automatic retention. A committed run owns
 * its input even after admission advances the task's automatic cursor. */
export const retryableStorageInput = `EXISTS(
  SELECT 1 FROM processing_runs r
  JOIN processing_tasks t ON t.id=r.task_id
  CROSS JOIN LATERAL jsonb_array_elements(coalesce(r.collection_event->'changes','[]')) event
  WHERE event->>'itemId'=i.id::text
    AND r.status IN ('failed','cancelled','interrupted')
    AND (r.retry_at IS NOT NULL OR t.collection_cursor < (event->>'sequence')::bigint)
)`;

function scheduleHostname(url: string): string | undefined {
  return URL.parse(url)
    ?.hostname.replace(/\.$/, '')
    .replace(/^www\./, '');
}

async function configuredScheduleGroups(
  tx: SqlSession,
  excludingSourceId?: string,
) {
  const { rows } = await tx.query(
    `SELECT DISTINCT url, schedule_group FROM sources
    WHERE type <> 'report' AND schedule_group IS NOT NULL AND id IS DISTINCT FROM $1::uuid`,
    [excludingSourceId ?? null],
  );
  const hosts = new Map<string, Set<string>>();
  for (const row of rows) {
    const hostname = scheduleHostname(String(row.url));
    if (!hostname) continue;
    const groups = hosts.get(hostname) ?? new Set<string>();
    groups.add(String(row.schedule_group));
    hosts.set(hostname, groups);
  }
  return hosts;
}

function defaultScheduleGroup(
  url: string,
  hosts: Map<string, Set<string>>,
): string {
  const hostname = scheduleHostname(url) ?? '';
  const groups = hosts.get(hostname);
  if (groups?.size === 1) return [...groups][0]!;
  if (hostname && hostname.length <= 80) return hostname;
  return `host:${createHash('sha256')
    .update(hostname || url)
    .digest('hex')}`;
}

// Plan one start per group slot. The running maximum carries a late member's
// eligibility forward, so the plan cannot bunch members around that time.
function groupClock(single: boolean) {
  const filter = single
    ? 'AND schedule_group=(SELECT schedule_group FROM sources WHERE id=$1)'
    : '';
  return `WITH group_clock AS (
  SELECT schedule_group, max(last_poll_started_at) AS last_start,
    greatest(1, min(interval_seconds) FILTER (WHERE enabled)::double precision
      / nullif(count(*) FILTER (WHERE enabled), 0)) * interval '1 second' AS spacing
  FROM sources WHERE schedule_group IS NOT NULL AND type <> 'report' ${filter}
  GROUP BY schedule_group
)`;
}
function scheduleSql(single: boolean) {
  return `${groupClock(single)}, group_slots AS (
  SELECT s.id, s.schedule_group, s.next_run_at, g.spacing,
    greatest(s.next_run_at, statement_timestamp(), g.last_start + g.spacing) AS earliest,
    row_number() OVER (PARTITION BY s.schedule_group ORDER BY s.next_run_at, s.id) - 1 AS slot
  FROM sources s JOIN group_clock g USING (schedule_group) WHERE s.enabled AND s.type <> 'report'
), group_schedule AS (
  SELECT id, slot, spacing * slot + max(earliest - spacing * slot) OVER (
    PARTITION BY schedule_group ORDER BY slot ROWS UNBOUNDED PRECEDING
  ) AS planned_at
  FROM group_slots
)`;
}
const sourceSchedule = scheduleSql(false);
const singleSourceSchedule = scheduleSql(true);

/** Stable JSON value: object keys sorted recursively, arrays keep order. */
function canonicalJson(value: JsonValue | undefined): JsonValue {
  if (Array.isArray(value)) return value.map((item) => canonicalJson(item));
  if (value && typeof value === 'object') {
    const result: Record<string, JsonValue> = {};
    for (const key of Object.keys(value).sort())
      result[key] = canonicalJson(value[key]);
    return result;
  }
  return value ?? null;
}

/**
 * Revision hash over collected fields, not source identity. externalId is
 * intentionally excluded: changing identity must create a separate row.
 */
function contentHash(value: CollectedItem): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        value.contentKind ?? null,
        canonicalJson(value.message as JsonValue),
        canonicalJson(
          value.attachments?.map((a) => ({ ...a })) as JsonValue | undefined,
        ),
        value.title ?? null,
        value.author ?? null,
        value.url ?? null,
        value.summary ?? null,
        value.content ?? null,
        value.contentHtml ?? null,
        value.publishedAt ?? null,
        value.updatedAt ?? null,
        canonicalJson(value.extra ?? {}),
      ]),
    )
    .digest('hex');
}
function source(row: Row): Source {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    contentKind: (row.content_kind ?? 'document') as Source['contentKind'],
    dependencies: (row.dependencies ?? {}) as Source['dependencies'],
    report: (row.report ?? null) as Source['report'],
    url: String(row.url),
    type: row.type as Source['type'],
    code: String(row.code),
    codeHash: String(row.code_hash),
    config: row.config as Source['config'],
    ...(row.auth_driver_key
      ? {
          auth: {
            driverKey: String(row.auth_driver_key),
            connectionId:
              row.auth_connection_id == null
                ? null
                : String(row.auth_connection_id),
          },
        }
      : {}),
    useProxy: Boolean(row.use_proxy),
    browserProvider: (row.browser_provider ??
      null) as Source['browserProvider'],
    enabled: Boolean(row.enabled),
    scheduleGroup:
      row.schedule_group == null ? null : String(row.schedule_group),
    retentionDays:
      row.retention_days == null ? null : Number(row.retention_days),
    intervalSeconds: Number(row.interval_seconds),
    createdAt: date(row.created_at),
    updatedAt: date(row.updated_at),
    nextRunAt: date(row.planned_at ?? row.next_run_at),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    failingSince: row.failing_since ? date(row.failing_since) : null,
  };
}
function run(row: Row): CollectionRun {
  return {
    id: String(row.id),
    sourceId: String(row.source_id),
    codeHash: String(row.code_hash),
    status: row.status as CollectionRun['status'],
    startedAt: date(row.started_at),
    finishedAt: row.finished_at ? date(row.finished_at) : null,
    itemCount: Number(row.item_count),
    error: row.error === null ? null : String(row.error),
    logs: row.logs === null || row.logs === undefined ? '' : String(row.logs),
  };
}
function item(row: Row): CollectedItem {
  return {
    ...(row.content_kind
      ? { contentKind: row.content_kind as CollectedItem['contentKind'] }
      : {}),
    ...(row.message
      ? { message: row.message as CollectedItem['message'] }
      : {}),
    ...(row.attachments
      ? { attachments: row.attachments as CollectedItem['attachments'] }
      : {}),
    externalId: String(row.external_id),
    ...(row.title === null ? {} : { title: String(row.title) }),
    ...(row.author === null ? {} : { author: String(row.author) }),
    ...(row.url === null ? {} : { url: String(row.url) }),
    ...(row.summary === null ? {} : { summary: String(row.summary) }),
    ...(row.content === null ? {} : { content: String(row.content) }),
    ...(row.content_html === null
      ? {}
      : { contentHtml: String(row.content_html) }),
    ...(row.published_at === null
      ? {}
      : { publishedAt: date(row.published_at) }),
    ...(row.source_updated_at === null
      ? {}
      : { updatedAt: date(row.source_updated_at) }),
    extra: row.extra as Record<string, JsonValue>,
  };
}
const historyColumns =
  'content_kind,message,attachments,external_id,title,author,url,summary,content,content_html,published_at,source_updated_at,extra,first_seen_at,last_seen_at,content_hash';
function historyItem(row: Row): HistoryItem {
  return {
    ...item(row),
    firstSeenAt: date(row.first_seen_at),
    lastSeenAt: date(row.last_seen_at),
    contentHash: String(row.content_hash),
  };
}

const assetReferences = `
  SELECT a->>'assetId' AS asset_id FROM jsonb_array_elements(COALESCE(i.attachments, '[]')) a
  UNION ALL SELECT i.message->>'avatarAssetId'
  UNION ALL SELECT m[1] FROM regexp_matches(i.content_html, 'data-asset-id\\s*=\\s*["'']?([0-9a-f]{64})', 'g') m
  UNION ALL SELECT asset #>> '{}' FROM jsonb_path_query(i.extra, '$.**.assetId') asset
`;

export function createCollectionStore(
  db: Database,
  accountsEnabled = () => true,
  retryDelay?: (facts: RetryFacts) => Promise<number | undefined>,
) {
  const lockAdapterBindings = (tx: SqlSession) =>
    tx.query("SELECT pg_advisory_xact_lock(hashtext('source-adapter-bindings'))");
  const adapterVersion = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  const adapterValue = (row: Row): PlatformAdapter => ({
    updatedAt: String(row.version),
    key: String(row.key),
    name: String(row.name),
    description: String(row.description),
    code: String(row.code),
    ...(row.auth_requirement
      ? { authRequirement: row.auth_requirement as { driverKey: string } }
      : {}),
  });
  const bindingValue = (value: Source) => [
    value.code, value.url, value.type, value.config, value.dependencies,
    value.auth ?? null, value.useProxy, value.browserProvider ?? null, value.contentKind,
  ];
  async function consumersMatch(tx: SqlSession, key: string, expected: Source[]) {
    const { rows } = await tx.query("SELECT * FROM sources WHERE type <> 'report'");
    const current: Source[] = [];
    for (const row of rows)
      if ((await sourceAdapterKeys(String(row.code))).includes(key)) current.push(source(row));
    const byId = new Map(expected.map((binding) => [binding.id, binding]));
    return current.length === byId.size && current.every((binding) => {
      const previous = byId.get(binding.id);
      return previous && previous.updatedAt === binding.updatedAt &&
        isDeepStrictEqual(bindingValue(previous), bindingValue(binding));
    });
  }
  function lockItems(tx: SqlSession, sourceId: string) {
    return tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `collected-items:${sourceId}`,
    ]);
  }
  async function excludedItemIds(
    tx: SqlSession,
    sourceId: string,
    externalIds: string[],
  ) {
    if (!externalIds.length) return [];
    const { rows } = await tx.query(
      `SELECT external_id FROM collected_item_exclusions
       WHERE source_id=$1 AND external_id=ANY($2::text[])
         AND (expires_at IS NULL OR expires_at > clock_timestamp())`,
      [sourceId, externalIds],
    );
    return rows.map((row) => String(row.external_id));
  }
  async function upsertItems(
    tx: SqlSession,
    runId: string,
    sourceId: string,
    items: CollectedItem[],
  ) {
    const excluded = new Set(
      await excludedItemIds(
        tx,
        sourceId,
        items.map((item) => item.externalId),
      ),
    );
    let count = 0;
    for (const item of items) {
      if (excluded.has(item.externalId)) continue;
      await upsertItem(tx, runId, sourceId, item);
      count++;
    }
    return count;
  }
  async function readSourceSummaries(sourceIds?: string[], counts = true) {
    const result = await db.query(
      `${sourceSchedule}
        SELECT s.id,s.name,s.description,s.content_kind,s.dependencies,s.report,s.url,s.type,s.config,
          s.auth_driver_key,s.auth_connection_id,s.use_proxy,s.browser_provider,s.enabled,s.schedule_group,
          s.retention_days,s.interval_seconds,s.created_at,s.updated_at,s.next_run_at,s.consecutive_failures,s.failing_since,
          g.planned_at,COALESCE(i.total,0)::int AS item_count,COALESCE(i.recent,0)::int AS recent_count,
        r.id AS run_id,r.code_hash AS run_hash,r.status AS run_status,
        r.started_at AS run_start,r.finished_at AS run_finish,r.item_count AS run_count,
        r.error AS run_error,ok.last_success_at FROM sources s
        LEFT JOIN group_schedule g ON g.id=s.id
        ${counts ? `LEFT JOIN LATERAL (SELECT count(*) AS total,count(*) FILTER (WHERE first_seen_at >= statement_timestamp()-interval '24 hours') AS recent FROM collected_items WHERE source_id=s.id) i ON true` : 'LEFT JOIN LATERAL (SELECT 0 AS total,0 AS recent) i ON true'}
        LEFT JOIN LATERAL (
          SELECT id,code_hash,status,started_at,finished_at,item_count,error
          FROM collection_runs WHERE source_id=s.id
          ORDER BY started_at DESC,id DESC LIMIT 1
        ) r ON true
        LEFT JOIN LATERAL (
          SELECT finished_at AS last_success_at FROM collection_runs
          WHERE source_id=s.id AND status='succeeded' AND finished_at IS NOT NULL
          ORDER BY finished_at DESC LIMIT 1
        ) ok ON true
        WHERE ($1::uuid[] IS NULL OR s.id=ANY($1::uuid[])) ORDER BY s.created_at,s.id`,
      [sourceIds ?? null],
    );
    return result.rows.map((row): Omit<SourceSummary, 'running'> => {
      const { code, codeHash, ...metadata } = source({
        ...row,
        code: '',
        code_hash: '',
      });
      let lastRun: Omit<CollectionRun, 'logs'> | null = null;
      if (row.run_id) {
        const { logs: _logs, ...rest } = run({
          id: row.run_id, source_id: row.id, code_hash: row.run_hash,
          status: row.run_status, started_at: row.run_start,
          finished_at: row.run_finish, item_count: row.run_count, error: row.run_error,
        });
        lastRun = rest;
      }
      const failingSince = metadata.failingSince;
      return {
        ...metadata,
        itemCount: Number(row.item_count),
        recentItemCount: Number(row.recent_count),
        lastSuccessAt: row.last_success_at ? date(row.last_success_at) : null,
        lastRun,
        persistentFailure:
          lastRun?.status === 'failed' &&
          metadata.consecutiveFailures >= 2 &&
          Boolean(failingSince) &&
          Date.now() - new Date(failingSince!).valueOf() >= 4 * 60 * 60 * 1000,
      };
    });
  }

  function storedItem(row: Row): StoredItem {
    return {
      ...historyItem(row),
      id: String(row.id),
      sourceId: String(row.source_id),
      runId: String(row.run_id),
    };
  }
  // Protect transaction completion from stale/repeated calls, not a source execution lease.
  async function activeRun(tx: SqlSession, sourceId: string, runId: string) {
    const result = await tx.query(
      "SELECT item_count FROM collection_runs WHERE id=$1 AND source_id=$2 AND status='running' FOR UPDATE",
      [runId, sourceId],
    );
    if (!result.rows.length) throw new CollectionError('RUN_NOT_ACTIVE');
    return Number(result.rows[0].item_count);
  }
  async function upsertItem(
    tx: SqlSession,
    runId: string,
    sourceId: string,
    value: CollectedItem,
  ) {
    const hash = contentHash(value);
    // The old revision and the saved row share one statement snapshot. Retired
    // IDs exclude retained IDs, so the two journal writes never touch one row.
    await tx.query(
      `WITH prior AS MATERIALIZED (
        SELECT extra,attachments,message,content_html FROM collected_items
        WHERE source_id=$2 AND external_id=$3
      ), saved AS (INSERT INTO collected_items(id,source_id,external_id,title,author,url,summary,content,content_html,published_at,source_updated_at,extra,content_hash,run_id,content_kind,message,attachments)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16::jsonb,$17::jsonb)
      ON CONFLICT(source_id,external_id) DO UPDATE SET
        title=CASE WHEN collected_items.content_hash IS DISTINCT FROM excluded.content_hash THEN excluded.title ELSE collected_items.title END,
        author=CASE WHEN collected_items.content_hash IS DISTINCT FROM excluded.content_hash THEN excluded.author ELSE collected_items.author END,
        url=CASE WHEN collected_items.content_hash IS DISTINCT FROM excluded.content_hash THEN excluded.url ELSE collected_items.url END,
        summary=CASE WHEN collected_items.content_hash IS DISTINCT FROM excluded.content_hash THEN excluded.summary ELSE collected_items.summary END,
        content=CASE WHEN collected_items.content_hash IS DISTINCT FROM excluded.content_hash THEN excluded.content ELSE collected_items.content END,
        content_html=CASE WHEN collected_items.content_hash IS DISTINCT FROM excluded.content_hash THEN excluded.content_html ELSE collected_items.content_html END,
        published_at=CASE WHEN collected_items.content_hash IS DISTINCT FROM excluded.content_hash THEN excluded.published_at ELSE collected_items.published_at END,
        source_updated_at=CASE WHEN collected_items.content_hash IS DISTINCT FROM excluded.content_hash THEN excluded.source_updated_at ELSE collected_items.source_updated_at END,
        extra=CASE WHEN collected_items.content_hash IS DISTINCT FROM excluded.content_hash THEN excluded.extra ELSE collected_items.extra END,
        content_kind=excluded.content_kind,
        message=excluded.message,
        attachments=excluded.attachments,
        content_hash=excluded.content_hash,
        last_seen_at=clock_timestamp(),
        run_id=excluded.run_id RETURNING id), retired AS (
        INSERT INTO media_cleanup(source_id,asset_id)
        SELECT $2, ref.asset_id FROM prior i CROSS JOIN LATERAL (${assetReferences}) ref
        WHERE ref.asset_id ~ '^[0-9a-f]{64}$' AND ref.asset_id<>ALL($18::text[])
        ON CONFLICT DO NOTHING RETURNING asset_id
      )
      DELETE FROM media_cleanup WHERE source_id=$2 AND asset_id=ANY($18::text[])
        AND EXISTS(SELECT 1 FROM saved)`,
      [
        randomUUID(),
        sourceId,
        value.externalId,
        value.title ?? null,
        value.author ?? null,
        value.url ?? null,
        value.summary ?? null,
        value.content ?? null,
        value.contentHtml ?? null,
        value.publishedAt ?? null,
        value.updatedAt ?? null,
        JSON.stringify(value.extra ?? {}),
        hash,
        runId,
        value.contentKind ?? null,
        value.message ? JSON.stringify(value.message) : null,
        value.attachments ? JSON.stringify(value.attachments) : null,
        itemAssetIds(value, true),
      ],
    );
  }
  // Only a poll sets last_poll_started_at. Read one small snapshot on the
  // failure path, never run an application rule under the run's row lock.
  async function retryPlan(runId: string, sourceId: string, error: string) {
    if (!retryDelay) return;
    const [snapshot] = (
      await db.query(
        `SELECT s.type, s.interval_seconds, s.consecutive_failures,
                s.updated_at::text AS revision, r.started_at::text AS started
         FROM collection_runs r JOIN sources s ON s.id=r.source_id
         WHERE r.id=$1 AND r.source_id=$2 AND r.status='running'
           AND s.type<>'report' AND s.last_poll_started_at=r.started_at`,
        [runId, sourceId],
      )
    ).rows;
    if (!snapshot) return;
    const intervalSeconds = Number(snapshot.interval_seconds);
    const streak = Number(snapshot.consecutive_failures);
    const code = failureCodeOf(error);
    const delay = await retryDelay({
      sourceId,
      sourceType: String(snapshot.type),
      intervalSeconds,
      attempt: streak + 1,
      failureCode: code && code.length <= 200 ? code : 'COLLECTION_FAILED',
    });
    if (
      delay === undefined ||
      !Number.isSafeInteger(delay) ||
      delay < intervalSeconds ||
      delay > Math.max(intervalSeconds, 86400)
    ) return;
    return {
      delay,
      streak,
      revision: snapshot.revision,
      started: snapshot.started,
    };
  }
  async function finish(
    tx: SqlSession,
    sourceId: string,
    runId: string,
    count: number,
    error: string | null,
    logs: string[] = [],
    imported = false,
    retry?: Awaited<ReturnType<typeof retryPlan>>,
  ) {
    const lines = [
      ...logs,
      error === null
        ? `${imported ? '导入' : '采集'}成功，写入 ${count} 条`
        : `${imported ? '导入' : '采集'}失败：${error}`,
    ];
    const result = await tx.query(
      `UPDATE collection_runs SET status=$2,finished_at=clock_timestamp(),item_count=$3,error=$4,
      logs=CASE WHEN logs='' THEN $5 ELSE logs || E'\n' || $5 END
      WHERE id=$1 RETURNING *`,
      [
        runId,
        error === null ? 'succeeded' : 'failed',
        count,
        error,
        lines.join('\n'),
      ],
    );
    if (imported) return run(result.rows[0]);
    const failed = error !== null;
    // Even a 1-second interval reaches the 1-hour ceiling by 2^12.
    // Bound exponentiation without truncating the persisted failure streak.
    await tx.query(
      `UPDATE sources SET
         consecutive_failures = CASE WHEN $2 THEN consecutive_failures + 1 ELSE 0 END,
         failing_since = CASE WHEN $2
           THEN COALESCE(failing_since, clock_timestamp())
           ELSE NULL END,
         next_run_at = CASE
           WHEN $2 AND $3::integer IS NOT NULL AND consecutive_failures=$4
             AND updated_at=$5::timestamptz AND last_poll_started_at=$6::timestamptz
             AND $3 BETWEEN interval_seconds AND GREATEST(interval_seconds,86400)
           THEN clock_timestamp() + $3 * interval '1 second'
           WHEN $2 THEN clock_timestamp() + LEAST(
             interval_seconds * POWER(2, LEAST(consecutive_failures, 12)),
             GREATEST(interval_seconds, 3600)
           ) * interval '1 second'
           ELSE clock_timestamp() + interval_seconds * interval '1 second'
         END
       WHERE id=$1`,
      [
        sourceId,
        failed,
        retry?.delay ?? null,
        retry?.streak ?? null,
        retry?.revision ?? null,
        retry?.started ?? null,
      ],
    );
    return run(result.rows[0]);
  }
  return {
    async lookupHistory(sourceId, externalIds) {
      const ids = [...new Set(externalIds)];
      if (!ids.length) return [];
      return (
        await db.query(
          `SELECT ${historyColumns} FROM collected_items WHERE source_id=$1 AND external_id=ANY($2::text[])
        ORDER BY array_position($2::text[],external_id)`,
          [sourceId, ids],
        )
      ).rows.map(historyItem);
    },
    async recentHistory(sourceId, limit) {
      return (
        await db.query(
          `SELECT ${historyColumns} FROM collected_items WHERE source_id=$1 ORDER BY first_seen_at DESC,id DESC LIMIT $2`,
          [sourceId, limit],
        )
      ).rows.map(historyItem);
    },
    async assignMissingScheduleGroups() {
      return db.transaction(async (tx) => {
        const { rows } = await tx.query(
          `SELECT id, url FROM sources WHERE type <> 'report' AND schedule_group IS NULL`,
        );
        if (!rows.length) return 0;
        const hosts = await configuredScheduleGroups(tx);
        const result = await tx.query(
          `UPDATE sources s SET schedule_group=defaults.group_name
          FROM unnest($1::uuid[], $2::text[]) AS defaults(id, group_name)
          WHERE s.id=defaults.id AND s.type <> 'report' AND s.schedule_group IS NULL RETURNING s.id`,
          [
            rows.map((row) => String(row.id)),
            rows.map((row) => defaultScheduleGroup(String(row.url), hosts)),
          ],
        );
        return result.rows.length;
      });
    },
    async saveSource(
      input, hash, id?: string, adapterCodes?: Record<string, string>,
    ) {
      const params = [
        input.name,
        input.url,
        input.type,
        input.code,
        hash,
        JSON.stringify(input.config),
        input.auth?.driverKey ?? null,
        input.auth?.connectionId ?? null,
        input.useProxy,
        input.enabled,
        input.intervalSeconds,
        input.description,
        JSON.stringify(input.dependencies),
        input.report ? JSON.stringify(input.report) : null,
        input.contentKind ?? 'document',
        input.browserProvider ?? null,
        input.retentionDays ?? null,
      ];
      const keys = input.type === 'report' ? [] : await sourceAdapterKeys(input.code);
      return db.transaction(async (tx) => {
        await lockAdapterBindings(tx);
        if (input.type !== 'report') {
          for (const key of new Set(keys)) {
            const adapter = (await tx.query(
              'SELECT code FROM platform_adapters WHERE key=$1', [key],
            )).rows[0];
            if (!adapter)
              throw new CollectionError('ADAPTER_NOT_FOUND', '来源引用的适配器不存在');
            if (adapterCodes && adapterCodes[key] !== adapter.code)
              throw new CollectionError('ADAPTER_CHANGED', '适配器在来源校验期间已变化，请重新读取并验证。');
          }
        }
        const scheduleGroup =
          input.type === 'report'
            ? null
            : (input.scheduleGroup ??
              defaultScheduleGroup(
                input.url,
                await configuredScheduleGroups(tx, id),
              ));
        const result = id
          ? await tx.query(
              `UPDATE sources SET name=$1,url=$2,type=$3,code=$4,code_hash=$5,config=$6::jsonb,
          auth_driver_key=$7,auth_connection_id=$8,use_proxy=$9,enabled=$10,interval_seconds=$11,updated_at=GREATEST(clock_timestamp(),updated_at + interval '1 millisecond'),
          next_run_at=CASE WHEN interval_seconds <> $11 THEN clock_timestamp()+$11 * interval '1 second' ELSE next_run_at END,
          description=$12,dependencies=$13::jsonb,report=$14::jsonb,content_kind=$15,browser_provider=$16,retention_days=$17,schedule_group=$18
          WHERE id=$19 RETURNING *`,
              [...params, scheduleGroup, id],
            )
          : await tx.query(
              `INSERT INTO sources(name,url,type,code,code_hash,config,auth_driver_key,auth_connection_id,use_proxy,enabled,interval_seconds,description,dependencies,report,content_kind,browser_provider,retention_days,schedule_group,id)
          VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,$16,$17,$18,$19) RETURNING *`,
              [...params, scheduleGroup, randomUUID()],
            );
        if (!result.rows[0]) throw new CollectionError('SOURCE_NOT_FOUND');
        const saved = source(result.rows[0]);
        if (saved.auth?.connectionId) {
          // Remove only credentials owned by the selected connection, atomically
          // with binding. Unrelated source secrets remain independent.
          await tx.query(
            `DELETE FROM source_secrets ss USING auth_connections c
           WHERE ss.source_id=$1 AND c.id=$2 AND EXISTS (
             SELECT 1 FROM jsonb_array_elements(c.config->'credentialTargets') target
             WHERE target->>'secretName'=ss.name
           )`,
            [saved.id, saved.auth.connectionId],
          );
        }
        if (!saved.scheduleGroup || !saved.enabled) return saved;
        const plan = await tx.query(
          `${singleSourceSchedule} SELECT planned_at FROM group_schedule WHERE id=$1`,
          [saved.id],
        );
        return { ...saved, nextRunAt: date(plan.rows[0].planned_at) };
      });
    },
    async getSource(id) {
      const result = await db.query(
        `${singleSourceSchedule}
        SELECT s.*, g.planned_at FROM sources s LEFT JOIN group_schedule g ON g.id=s.id WHERE s.id=$1`,
        [id],
      );
      return result.rows[0] ? source(result.rows[0]) : undefined;
    },
    async listPlatformAdapters() {
      return (
        await db.query(
          `SELECT key,name,description,${adapterVersion} AS version FROM platform_adapters ORDER BY key`,
        )
      ).rows.map((row) => ({
        key: String(row.key),
        name: String(row.name),
        description: String(row.description),
        updatedAt: String(row.version),
      }));
    },
    async getPlatformAdapter(key) {
      const row = (
        await db.query(
          `SELECT key,name,description,code,auth_requirement,${adapterVersion} AS version FROM platform_adapters WHERE key=$1`,
          [key],
        )
      ).rows[0];
      if (!row) return undefined;
      return adapterValue(row);
    },
    async savePlatformAdapter(key, value, publication?: AdapterPublication) {
      if (
        value.authRequirement &&
        (Object.keys(value.authRequirement).some(
          (key) => key !== 'driverKey',
        ) ||
          !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(value.authRequirement.driverKey))
      )
        throw new CollectionError('INVALID_ADAPTER');
      return db.transaction(async (tx) => {
      await lockAdapterBindings(tx);
      if (publication) {
        const current = (await tx.query(`SELECT *,${adapterVersion} AS version FROM platform_adapters WHERE key=$1`, [key])).rows[0];
        if (!isDeepStrictEqual(current ? adapterValue(current) : undefined, publication.previous) ||
            !(await consumersMatch(tx, key, publication.consumers)))
          throw new CollectionError('ADAPTER_CHANGED', '适配器或引用来源在校验期间已变化，请重新读取并验证。');
      }
      const result = await tx.query(
        `INSERT INTO platform_adapters(key,name,description,code,auth_requirement,updated_at)
         VALUES($1,$2,$3,$4,$5::jsonb,clock_timestamp())
         ON CONFLICT(key) DO UPDATE SET name=EXCLUDED.name,
         description=EXCLUDED.description,code=EXCLUDED.code,auth_requirement=EXCLUDED.auth_requirement,
         updated_at=GREATEST(clock_timestamp(),platform_adapters.updated_at + interval '1 microsecond') RETURNING ${adapterVersion} AS version`,
        [
          key,
          value.name,
          value.description,
          value.code,
          JSON.stringify(value.authRequirement ?? null),
        ],
      );
      return String(result.rows[0].version);
      });
    },
    async publishPlatformAdapterRepair(key, originalCode, code, bindings) {
      return db.transaction(async (tx) => {
        // Keep the consumer set stable only during publication. Candidate
        // compilation and network checks never hold a database lock.
        await lockAdapterBindings(tx);
        await tx.query('LOCK TABLE sources IN SHARE MODE');
        if (!(await consumersMatch(tx, key, bindings))) return false;
        const result = await tx.query(
          "UPDATE platform_adapters SET code=$3,updated_at=GREATEST(clock_timestamp(),updated_at+interval '1 microsecond') WHERE key=$1 AND code=$2 RETURNING key",
          [key, originalCode, code],
        );
        return result.rows.length === 1;
      });
    },
    async deletePlatformAdapter(key, expectedUpdatedAt) {
      return db.transaction(async (tx) => {
      await lockAdapterBindings(tx);
      const { rows } = await tx.query("SELECT code FROM sources WHERE type <> 'report'");
      for (const row of rows)
        if ((await sourceAdapterKeys(String(row.code))).includes(key))
          throw new CollectionError('ADAPTER_IN_USE', '来源仍引用该适配器，请先迁移来源代码。');
      const result = await tx.query(
        'DELETE FROM platform_adapters WHERE key=$1 AND ($2::timestamptz IS NULL OR updated_at=$2) RETURNING key',
        [key,expectedUpdatedAt ?? null],
      );
      if (!result.rows.length && (await tx.query('SELECT key FROM platform_adapters WHERE key=$1',[key])).rows.length)
        throw new CollectionError('ADAPTER_CHANGED','适配器已修改，请重新读取。');
      return result.rows.length > 0;
      });
    },
    async deleteSource(id, uploadedAssetIds = []) {
      return db.transaction(async (tx) => {
        await lockItems(tx, id);
        const found = await tx.query(
          'SELECT id FROM sources WHERE id=$1 FOR UPDATE',
          [id],
        );
        if (!found.rows.length) return false;
        await tx.query(
          `WITH deleted AS (
             DELETE FROM collected_items WHERE source_id=$1
             RETURNING attachments,message,content_html,extra
           )
           INSERT INTO media_cleanup(source_id,asset_id)
           SELECT $1, asset_id FROM (
             SELECT ref.asset_id FROM deleted i
             CROSS JOIN LATERAL (${assetReferences}) ref
             UNION
             SELECT unnest($2::text[])
           ) candidates
           WHERE asset_id ~ '^[0-9a-f]{64}$'
           ON CONFLICT DO NOTHING`,
          [id, uploadedAssetIds],
        );
        await tx.query('DELETE FROM collection_runs WHERE source_id=$1', [id]);
        await tx.query('DELETE FROM source_secrets WHERE source_id=$1', [id]);
        await tx.query(
          "DELETE FROM agent_conversations WHERE source_id=$1 AND kind='auto_repair'",
          [id],
        );
        await tx.query('DELETE FROM sources WHERE id=$1', [id]);
        return true;
      });
    },
    async listSources() {
      return (
        await db.query(`${sourceSchedule}
          SELECT s.*, g.planned_at FROM sources s LEFT JOIN group_schedule g ON g.id=s.id ORDER BY s.created_at,s.id`)
      ).rows.map(source);
    },
    listSourceSummaries: (sourceIds?: string[]) =>
      readSourceSummaries(sourceIds),
    async listSourceCatalog() {
      return (await readSourceSummaries(undefined, false)).map(
        ({ itemCount: _total, recentItemCount: _recent, ...entry }) => entry,
      );
    },
    async sourceMetrics(sourceIds: string[]) {
      const { rows } = await db.query(
        `SELECT s.id, count(i.id)::integer AS total,
        count(i.id) FILTER(WHERE i.first_seen_at >= statement_timestamp()-interval '24 hours')::integer AS recent
        FROM sources s LEFT JOIN collected_items i ON i.source_id=s.id
        WHERE s.id=ANY($1::uuid[]) GROUP BY s.id`,
        [sourceIds],
      );
      return rows.map((row) => ({
        id: String(row.id),
        itemCount: Number(row.total),
        recentItemCount: Number(row.recent),
      }));
    },
    async listDue(limit, excludedIds) {
      // Filter before choosing group heads. An unavailable binding cannot
      // consume a slot, postpone public siblings or create a failure record.
      const scope = accountsEnabled() ? '' : 'AND auth_driver_key IS NULL';
      return (
        await db.query(
          // Only the first eligible member of a group may start. Rank
          // before excluding locks so a busy head cannot be leapfrogged.
          `${groupClock(false)}, heads AS (
            SELECT DISTINCT ON (schedule_group) id,schedule_group,next_run_at
            FROM sources WHERE enabled AND type <> 'report' ${scope} AND schedule_group IS NOT NULL
              AND next_run_at <= statement_timestamp()
            ORDER BY schedule_group,next_run_at,id
          ), eligible AS (
            SELECT h.id,h.next_run_at FROM heads h JOIN group_clock g USING(schedule_group)
            WHERE (g.last_start IS NULL OR g.last_start + g.spacing <= statement_timestamp())
              AND NOT EXISTS (SELECT 1 FROM sources active
                WHERE active.id=ANY($2::uuid[]) AND active.schedule_group=h.schedule_group)
            UNION ALL
            SELECT id,next_run_at FROM sources WHERE enabled AND type <> 'report' ${scope}
              AND schedule_group IS NULL AND next_run_at <= statement_timestamp()
          )
          SELECT id FROM eligible WHERE NOT(id=ANY($2::uuid[]))
          ORDER BY next_run_at,id LIMIT $1`,
          [limit, excludedIds],
        )
      ).rows.map((row) => String(row.id));
    },
    async recordPreparedCode(runId, sourceId, codeHash) {
      const result = await db.query("UPDATE collection_runs SET code_hash=$3 WHERE id=$1 AND source_id=$2 AND status='running' AND item_count=0 RETURNING id", [runId, sourceId, codeHash]);
      if (!result.rows.length) throw new CollectionError('RUN_NOT_ACTIVE');
    },
    async startRun(source, kind = 'poll') {
      return run(
        (
          await db.query(
            `WITH started AS (
              INSERT INTO collection_runs(id,source_id,code_hash,status,logs)
              VALUES ($1,$2,$3,'running','开始采集') RETURNING *
            ), recorded AS (
              UPDATE sources SET last_poll_started_at=started.started_at FROM started
              WHERE sources.id=started.source_id AND $4::boolean
            ) SELECT * FROM started`,
            [randomUUID(), source.id, source.codeHash, kind === 'poll'],
          )
        ).rows[0],
      );
    },
    async interruptRunning() {
      await db.query(
        `UPDATE collection_runs SET status='interrupted',finished_at=clock_timestamp(),error='SERVICE_RESTARTED',
        logs=CASE WHEN logs='' THEN '服务重启，运行中断' ELSE logs || E'\n服务重启，运行中断' END
        WHERE status='running'`,
      );
    },
    async commitItem(runId, sourceId, value) {
      await db.transaction(async (tx) => {
        await lockItems(tx, sourceId);
        await activeRun(tx, sourceId, runId);
        if ((await excludedItemIds(tx, sourceId, [value.externalId])).length)
          return;
        const prior = await tx.query(
          'SELECT run_id FROM collected_items WHERE source_id=$1 AND external_id=$2',
          [sourceId, value.externalId],
        );
        await upsertItem(tx, runId, sourceId, value);
        if (prior.rows[0]?.run_id !== runId) {
          await tx.query(
            'UPDATE collection_runs SET item_count=item_count+1 WHERE id=$1',
            [runId],
          );
        }
      });
    },
    async completeImport(runId, sourceId, items) {
      return db.transaction(async (tx) => {
        await lockItems(tx, sourceId);
        await activeRun(tx, sourceId, runId);
        await tx.query(
          "SELECT set_config('omniweaver.historical_import', 'on', true)",
        );
        const count = await upsertItems(tx, runId, sourceId, items);
        return finish(tx, sourceId, runId, count, null, ['导入历史内容'], true);
      });
    },
    async complete(
      runId,
      sourceId,
      items,
      logs = [],
      reportReceiptId?: string,
    ) {
      return db.transaction(async (tx) => {
        await lockItems(tx, sourceId);
        const committed = await activeRun(tx, sourceId, runId);
        const count = await upsertItems(tx, runId, sourceId, items);
        const completed = await finish(
          tx,
          sourceId,
          runId,
          committed + count,
          null,
          logs,
        );
        if (reportReceiptId) {
          const delivery = await tx.query(
            `UPDATE report_deliveries SET status='succeeded',error=NULL,item_count=$3
             WHERE receipt_id=$1 AND source_id=$2 AND status IN ('pending','failed') RETURNING receipt_id`,
            [reportReceiptId, sourceId, completed.itemCount],
          );
          if (!delivery.rows.length)
            throw new CollectionError('REPORT_DELIVERY_NOT_ACTIVE');
        }
        return completed;
      });
    },
    async fail(runId, sourceId, error, logs = [], imported = false) {
      // Optional policy failures never replace the original failure evidence.
      const retry = imported || !retryDelay
        ? undefined
        : await retryPlan(runId, sourceId, error).catch(() => undefined);
      return db.transaction(async (tx) => {
        const committed = await activeRun(tx, sourceId, runId);
        return finish(
          tx,
          sourceId,
          runId,
          committed,
          textPrefix(error, 1000),
          logs,
          imported,
          retry,
        );
      });
    },
    async lastSuccessAt(sourceId) {
      const result = await db.query(
        "SELECT max(finished_at) AS at FROM collection_runs WHERE source_id=$1 AND status='succeeded'",
        [sourceId],
      );
      return result.rows[0]?.at ? date(result.rows[0].at) : null;
    },
    async listRuns(sourceId, limit, offset = 0) {
      return (
        await db.query(
          'SELECT * FROM collection_runs WHERE source_id=$1 ORDER BY started_at DESC,id DESC LIMIT $2 OFFSET $3',
          [sourceId, limit, offset],
        )
      ).rows.map(run);
    },
    async getRun(id) {
      const row = (
        await db.query('SELECT * FROM collection_runs WHERE id=$1', [id])
      ).rows[0];
      return row ? run(row) : undefined;
    },
    async getItem(id) {
      const row = (
        await db.query('SELECT * FROM collected_items WHERE id=$1', [id])
      ).rows[0];
      return row ? storedItem(row) : undefined;
    },
    async deleteItem(sourceId, id) {
      return db.transaction(async (tx) => {
        await lockItems(tx, sourceId);
        const { rows } = await tx.query(
          'DELETE FROM collected_items WHERE source_id=$1 AND id=$2 RETURNING *',
          [sourceId, id],
        );
        if (!rows.length) return undefined;
        for (const assetId of itemAssetIds(item(rows[0]), true))
          await tx.query(
            'INSERT INTO media_cleanup(source_id,asset_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
            [sourceId, assetId],
          );
        await tx.query(
          `INSERT INTO collected_item_exclusions(source_id,external_id)
           VALUES($1,$2) ON CONFLICT(source_id,external_id) DO UPDATE SET expires_at=NULL`,
          [sourceId, rows[0].external_id],
        );
        return storedItem(rows[0]);
      });
    },
    excludedItemIds(sourceId, externalIds) {
      return excludedItemIds(db, sourceId, externalIds);
    },
    async listItemExclusions(sourceId, limit, offset) {
      const { rows } = await db.query(
        `SELECT external_id, deleted_at FROM collected_item_exclusions
         WHERE source_id=$1 AND expires_at IS NULL ORDER BY deleted_at DESC, external_id LIMIT $2 OFFSET $3`,
        [sourceId, limit, offset],
      );
      return rows.map((row) => ({
        externalId: String(row.external_id),
        deletedAt: date(row.deleted_at),
      }));
    },
    async removeItemExclusion(sourceId, externalId) {
      return db.transaction(async (tx) => {
        await lockItems(tx, sourceId);
        const { rows } = await tx.query(
          `DELETE FROM collected_item_exclusions
           WHERE source_id=$1 AND external_id=$2 RETURNING external_id`,
          [sourceId, externalId],
        );
        return rows.length > 0;
      });
    },
    async unreferencedSourceAssets(
      sourceId: string,
      ids: string[],
      exceptItemId?: string,
    ) {
      if (!ids.length) return [];
      const { rows } = await db.query(
        `SELECT DISTINCT ref.asset_id FROM collected_items i
         CROSS JOIN LATERAL (${assetReferences}) ref
         WHERE i.source_id=$1 AND ref.asset_id=ANY($2::text[])
           AND ($3::uuid IS NULL OR i.id<>$3::uuid)`,
        [sourceId, ids, exceptItemId ?? null],
      );
      const referenced = new Set(rows.map((row) => row.asset_id));
      return ids.filter((id) => !referenced.has(id));
    },
    async isAssetHeldOutsideSource(assetId: string, sourceId?: string) {
      // A receipt may replay a normalized item after its source was removed.
      const { rows } = await db.query(
        `SELECT EXISTS(SELECT 1 FROM report_receipts r
            WHERE r.normalized::text LIKE '%'||$1||'%') OR
          EXISTS(SELECT 1 FROM report_receipts WHERE status='processing') OR
          EXISTS(SELECT 1 FROM processing_runs WHERE status='running') OR
          EXISTS(SELECT 1 FROM collected_items i WHERE ($2::uuid IS NULL OR i.source_id<>$2) AND
            (i.attachments::text LIKE '%'||$1||'%' OR i.extra::text LIKE '%'||$1||'%'
             OR i.content_html LIKE '%'||$1||'%' OR i.message::text LIKE '%'||$1||'%')) OR
          EXISTS(SELECT 1 FROM agent_messages WHERE content::text LIKE '%'||$1||'%') OR
          EXISTS(SELECT 1 FROM data_rows WHERE value::text LIKE '%'||$1||'%') OR
          EXISTS(SELECT 1 FROM data_changes WHERE value::text LIKE '%'||$1||'%') OR
          EXISTS(SELECT 1 FROM processing_data WHERE value::text LIKE '%'||$1||'%') OR
          EXISTS(SELECT 1 FROM processing_results WHERE content::text LIKE '%'||$1||'%') OR
          EXISTS(SELECT 1 FROM processing_runs WHERE input::text LIKE '%'||$1||'%' OR steps::text LIKE '%'||$1||'%' OR table_event::text LIKE '%'||$1||'%') OR
          EXISTS(SELECT 1 FROM task_questions WHERE asset_ids::text LIKE '%'||$1||'%' OR context::text LIKE '%'||$1||'%' OR question LIKE '%'||$1||'%' OR evidence LIKE '%'||$1||'%' OR answer_text LIKE '%'||$1||'%') AS held`,
        [assetId, sourceId ?? null],
      );
      return Boolean(rows[0].held);
    },
    async sourceDataBytes(sourceId: string) {
      const fields = [
        'external_id',
        'title',
        'author',
        'url',
        'summary',
        'content',
        'content_html',
        'extra',
        'message',
        'attachments',
      ];
      const values = fields
        .map((field) => `coalesce(pg_column_size(${field}),0)`)
        .join('+');
      const { rows } = await db.transaction(async (tx) => {
        await tx.exec("SET LOCAL statement_timeout = '5s'");
        return tx.query(
          `SELECT (SELECT coalesce(sum((${values})::bigint),0)
                     FROM collected_items WHERE source_id=$1)
                  + (SELECT coalesce(sum(pg_column_size(t.translation)::bigint),0)
                     FROM item_translations t JOIN collected_items i ON i.id=t.item_id
                     WHERE i.source_id=$1) AS bytes`,
          [sourceId],
        );
      });
      return Number(rows[0].bytes);
    },
    async *sourceReferencedAssetIds(sourceId: string) {
      let cursor: { time: string; id: string } | undefined;
      const pageSize = 256;
      for (;;) {
        const { rows } = await db.query(
          `WITH page AS MATERIALIZED (
             SELECT id, first_seen_at, attachments, message, content_html, extra
             FROM collected_items WHERE source_id=$1
               ${cursor ? 'AND (first_seen_at,id)<($3::timestamptz,$4::uuid)' : ''}
             ORDER BY first_seen_at DESC,id DESC LIMIT $2
           )
           SELECT id, first_seen_at::text AS cursor_time,
                  (SELECT count(*)::int FROM page) AS page_count,
                  ARRAY(SELECT DISTINCT ref.asset_id FROM page i
                        CROSS JOIN LATERAL (${assetReferences}) ref
                        WHERE ref.asset_id ~ '^[0-9a-f]{64}$') AS asset_ids
           FROM page ORDER BY first_seen_at,id LIMIT 1`,
          cursor
            ? [sourceId, pageSize, cursor.time, cursor.id]
            : [sourceId, pageSize],
        );
        const page = rows[0];
        if (!page) return;
        yield* page.asset_ids as string[];
        if (Number(page.page_count) < pageSize) return;
        cursor = { time: String(page.cursor_time), id: String(page.id) };
      }
    },
    async sourceFileItems(sourceId: string, ids: string[]) {
      if (!ids.length) return [];
      const { rows } = await db.query(
        `SELECT DISTINCT ON (ref.asset_id) ref.asset_id, i.id,
                left(coalesce(nullif(i.title,''),nullif(i.summary,''),i.author),160) AS title
           FROM collected_items i
          CROSS JOIN LATERAL (${assetReferences}) ref
          WHERE i.source_id=$1 AND ref.asset_id=ANY($2::text[])
          ORDER BY ref.asset_id, i.first_seen_at DESC, i.id`,
        [sourceId, ids],
      );
      return rows.map((row) => ({
        assetId: String(row.asset_id),
        itemId: String(row.id),
        title: row.title === null ? null : String(row.title),
      }));
    },
    async isStorageDeletionProtected(sourceId: string, id: string) {
      const { rows } = await db.query(
        `SELECT EXISTS (SELECT 1 FROM collection_changes WHERE source_id=$1 AND item_id=$2)
             OR ${retryableStorageInput}
             OR EXISTS (SELECT 1 FROM processing_runs
                          WHERE status='running' AND collection_event @>
                            jsonb_build_object('changes',jsonb_build_array(jsonb_build_object('itemId',$2::text))))
             OR EXISTS (SELECT 1 FROM topics t
                          CROSS JOIN LATERAL jsonb_array_elements(t.views) v
                          JOIN data_rows r ON r.table_id=v->>'tableId'
                            AND r.value @> jsonb_build_object(coalesce(v->>'itemField',''),$2::text)
                          WHERE v->>'itemField' IS NOT NULL) AS protected
           FROM (SELECT $2::uuid AS id) i`,
        [sourceId, id],
      );
      return Boolean(rows[0].protected);
    },
    async listItems(sourceId, limit, offset) {
      return (
        await db.query(
          `SELECT * FROM collected_items WHERE source_id=$1 ORDER BY COALESCE(published_at,first_seen_at) DESC,first_seen_at DESC,id DESC LIMIT $2 OFFSET $3`,
          [sourceId, limit, offset],
        )
      ).rows.map(storedItem);
    },
  } satisfies CollectionStore & {
    assignMissingScheduleGroups(): Promise<number>;
    unreferencedSourceAssets(
      sourceId: string,
      ids: string[],
      exceptItemId?: string,
    ): Promise<string[]>;
    isAssetHeldOutsideSource(
      assetId: string,
      sourceId: string,
    ): Promise<boolean>;
    sourceDataBytes(sourceId: string): Promise<number>;
    sourceReferencedAssetIds(sourceId: string): AsyncIterable<string>;
    sourceFileItems(
      sourceId: string,
      ids: string[],
    ): Promise<{ assetId: string; itemId: string; title: string | null }[]>;
    isStorageDeletionProtected(sourceId: string, id: string): Promise<boolean>;
  };
}
