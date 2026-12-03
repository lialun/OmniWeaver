import { randomUUID, createHash } from 'node:crypto';
import { CollectionError, sourceAdapterKeys } from '@omniweaver/collector-engine';
import { itemAssetIds } from '@omniweaver/collector-sdk/host';
import type {
  CollectionStore,
  Source,
  CollectionRun,
  StoredItem,
  SourceSummary,
} from '@omniweaver/collector-engine';
import type {
  JsonValue,
  CollectedItem,
  HistoryItem,
} from '@omniweaver/collector-sdk/contracts';
import type { Database, SqlSession } from './database.ts';

type Row = Record<string, unknown>;
const date = (value: unknown) => new Date(value as string | Date).toISOString();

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
    browserProvider: (row.browser_provider ?? null) as Source['browserProvider'],
    enabled: Boolean(row.enabled),
    retentionDays: row.retention_days == null ? null : Number(row.retention_days),
    intervalSeconds: Number(row.interval_seconds),
    createdAt: date(row.created_at),
    updatedAt: date(row.updated_at),
    nextRunAt: date(row.next_run_at),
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

export function createCollectionStore(db: Database) {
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
      await excludedItemIds(tx, sourceId, items.map((item) => item.externalId)),
    );
    let count = 0;
    for (const item of items) {
      if (excluded.has(item.externalId)) continue;
      await upsertItem(tx, runId, sourceId, item);
      count++;
    }
    return count;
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
  async function upsertItem(tx: SqlSession, runId: string, sourceId: string, value: CollectedItem) {
    const hash = contentHash(value);
    await tx.query(
      `INSERT INTO collected_items(id,source_id,external_id,title,author,url,summary,content,content_html,published_at,source_updated_at,extra,content_hash,run_id,content_kind,message,attachments)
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
        run_id=excluded.run_id`,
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
      ],
    );
  }
  async function finish(
    tx: SqlSession,
    sourceId: string,
    runId: string,
    count: number,
    error: string | null,
    logs: string[] = [],
    imported = false,
  ) {
    const lines = [
      ...logs,
      error === null ? `${imported ? '导入' : '采集'}成功，写入 ${count} 条` : `${imported ? '导入' : '采集'}失败：${error}`,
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
    await tx.query(
      `UPDATE sources SET
         consecutive_failures = CASE WHEN $2 THEN consecutive_failures + 1 ELSE 0 END,
         failing_since = CASE WHEN $2
           THEN COALESCE(failing_since, clock_timestamp())
           ELSE NULL END,
         next_run_at = CASE WHEN $2
           THEN clock_timestamp() + LEAST(
             interval_seconds * POWER(2, consecutive_failures),
             GREATEST(interval_seconds, 3600)
           ) * interval '1 second'
           ELSE clock_timestamp() + interval_seconds * interval '1 second'
         END
       WHERE id=$1`,
      [sourceId, failed],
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
    async saveSource(input, hash, id) {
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
      return db.transaction(async (tx) => {
        const result = id
          ? await tx.query(
              `UPDATE sources SET name=$1,url=$2,type=$3,code=$4,code_hash=$5,config=$6::jsonb,
          auth_driver_key=$7,auth_connection_id=$8,use_proxy=$9,enabled=$10,interval_seconds=$11,updated_at=clock_timestamp(),
          next_run_at=CASE WHEN interval_seconds <> $11 THEN clock_timestamp()+$11 * interval '1 second' ELSE next_run_at END,
          description=$12,dependencies=$13::jsonb,report=$14::jsonb,content_kind=$15,browser_provider=$16,retention_days=$17
          WHERE id=$18 RETURNING *`,
              [...params, id],
            )
          : await tx.query(
              `INSERT INTO sources(name,url,type,code,code_hash,config,auth_driver_key,auth_connection_id,use_proxy,enabled,interval_seconds,description,dependencies,report,content_kind,browser_provider,retention_days,id)
          VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,$16,$17,$18) RETURNING *`,
              [...params, randomUUID()],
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
        return saved;
      });
    },
    async getSource(id) {
      const result = await db.query('SELECT * FROM sources WHERE id=$1', [id]);
      return result.rows[0] ? source(result.rows[0]) : undefined;
    },
    async listPlatformAdapters() {
      return (
        await db.query(
          `SELECT key,name,description,updated_at FROM platform_adapters ORDER BY key`,
        )
      ).rows.map((row) => ({
        key: String(row.key),
        name: String(row.name),
        description: String(row.description),
        updatedAt: date(row.updated_at),
      }));
    },
    async getPlatformAdapter(key) {
      const row = (
        await db.query(
          'SELECT key,name,description,code,auth_requirement FROM platform_adapters WHERE key=$1',
          [key],
        )
      ).rows[0];
      if (!row) return undefined;
      return {
        key: String(row.key),
        name: String(row.name),
        description: String(row.description),
        code: String(row.code),
        ...(row.auth_requirement
          ? { authRequirement: row.auth_requirement as { driverKey: string } }
          : {}),
      };
    },
    async savePlatformAdapter(key, value) {
      if (
        value.authRequirement &&
        (Object.keys(value.authRequirement).some(
          (key) => key !== 'driverKey',
        ) ||
          !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(value.authRequirement.driverKey))
      )
        throw new CollectionError('INVALID_ADAPTER');
      await db.query(
        `INSERT INTO platform_adapters(key,name,description,code,auth_requirement,updated_at)
         VALUES($1,$2,$3,$4,$5::jsonb,clock_timestamp())
         ON CONFLICT(key) DO UPDATE SET name=EXCLUDED.name,
         description=EXCLUDED.description,code=EXCLUDED.code,auth_requirement=EXCLUDED.auth_requirement,
         updated_at=clock_timestamp()`,
        [
          key,
          value.name,
          value.description,
          value.code,
          JSON.stringify(value.authRequirement ?? null),
        ],
      );
    },
    async publishPlatformAdapterRepair(key, originalCode, code, bindings) {
      return db.transaction(async (tx) => {
        // Keep the consumer set stable only during publication. Candidate
        // compilation and network checks never hold a database lock.
        await tx.query('LOCK TABLE sources IN SHARE MODE');
        const { rows } = await tx.query(
          "SELECT id,code,updated_at FROM sources WHERE type <> 'report'",
        );
        const matches = rows.filter((row) =>
          sourceAdapterKeys(String(row.code)).includes(key),
        );
        const expected = new Map(
          bindings.map((binding) => [binding.id, binding.updatedAt]),
        );
        if (
          matches.length !== expected.size ||
          matches.some(
            (row) => expected.get(String(row.id)) !== date(row.updated_at),
          )
        )
          return false;
        const result = await tx.query(
          'UPDATE platform_adapters SET code=$3,updated_at=clock_timestamp() WHERE key=$1 AND code=$2 RETURNING key',
          [key, originalCode, code],
        );
        return result.rows.length === 1;
      });
    },
    async deletePlatformAdapter(key) {
      const result = await db.query(
        'DELETE FROM platform_adapters WHERE key=$1 RETURNING key',
        [key],
      );
      return result.rows.length > 0;
    },
    async deleteSource(id) {
      return db.transaction(async (tx) => {
        await lockItems(tx, id);
        const found = await tx.query(
          'SELECT id FROM sources WHERE id=$1 FOR UPDATE',
          [id],
        );
        if (!found.rows.length) return false;
        await tx.query('DELETE FROM collected_items WHERE source_id=$1', [id]);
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
        await db.query('SELECT * FROM sources ORDER BY created_at,id')
      ).rows.map(source);
    },
    async listSourceSummaries() {
      const result =
        await db.query(`SELECT s.*,COALESCE(i.total,0)::int AS item_count,COALESCE(i.recent,0)::int AS recent_count,
        r.record AS last_run,ok.last_success_at FROM sources s
        LEFT JOIN LATERAL (SELECT count(*) AS total,count(*) FILTER (WHERE first_seen_at >= clock_timestamp()-interval '24 hours') AS recent
          FROM collected_items WHERE source_id=s.id) i ON true
        LEFT JOIN LATERAL (SELECT to_jsonb(cr) AS record FROM collection_runs cr WHERE cr.source_id=s.id ORDER BY started_at DESC,id DESC LIMIT 1) r ON true
        LEFT JOIN LATERAL (SELECT max(finished_at) AS last_success_at FROM collection_runs WHERE source_id=s.id AND status='succeeded') ok ON true
        ORDER BY s.created_at,s.id`);
      return result.rows.map((row): Omit<SourceSummary, 'running'> => {
        const { code, codeHash, ...metadata } = source(row);
        let lastRun: Omit<CollectionRun, 'logs'> | null = null;
        if (row.last_run) {
          const { logs: _logs, ...rest } = run(row.last_run as Row);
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
            Date.now() - new Date(failingSince!).valueOf() >=
              4 * 60 * 60 * 1000,
        };
      });
    },
    async listDue(limit, excludedIds) {
      return (
        await db.query(
          `SELECT id FROM sources WHERE enabled AND type <> 'report' AND next_run_at <= clock_timestamp()
        AND NOT(id=ANY($2::uuid[])) ORDER BY next_run_at,id LIMIT $1`,
          [limit, excludedIds],
        )
      ).rows.map((row) => String(row.id));
    },
    async startRun(source) {
      return run(
        (
          await db.query(
            `INSERT INTO collection_runs(id,source_id,code_hash,status,logs) VALUES ($1,$2,$3,'running','开始采集') RETURNING *`,
            [randomUUID(), source.id, source.codeHash],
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
      return db.transaction(async (tx) => {
        const committed = await activeRun(tx, sourceId, runId);
        return finish(
          tx,
          sourceId,
          runId,
          committed,
          error.slice(0, 1000),
          logs,
          imported,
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
    async listRuns(sourceId, limit) {
      return (
        await db.query(
          'SELECT * FROM collection_runs WHERE source_id=$1 ORDER BY started_at DESC,id DESC LIMIT $2',
          [sourceId, limit],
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
             OR EXISTS (SELECT 1 FROM processing_runs
                          WHERE status='running' AND collection_event @>
                            jsonb_build_object('changes',jsonb_build_array(jsonb_build_object('itemId',$2::text))))
             OR EXISTS (SELECT 1 FROM topics t
                          CROSS JOIN LATERAL jsonb_array_elements(t.views) v
                          JOIN data_rows r ON r.table_id=v->>'tableId'
                            AND r.value @> jsonb_build_object(coalesce(v->>'itemField',''),$2::text)
                          WHERE v->>'itemField' IS NOT NULL) AS protected`,
        [sourceId, id],
      );
      return Boolean(rows[0].protected);
    },
    async listSourceAssetReferences() {
      const { rows } = await db.query(
        `SELECT DISTINCT i.source_id, ref.asset_id FROM collected_items i
         CROSS JOIN LATERAL (${assetReferences}) ref
         WHERE ref.asset_id ~ '^[0-9a-f]{64}$'`,
      );
      return rows.map((row) => ({
        sourceId: String(row.source_id),
        assetId: String(row.asset_id),
      }));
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
    unreferencedSourceAssets(
      sourceId: string,
      ids: string[],
      exceptItemId?: string,
    ): Promise<string[]>;
    sourceDataBytes(sourceId: string): Promise<number>;
    sourceFileItems(
      sourceId: string,
      ids: string[],
    ): Promise<{ assetId: string; itemId: string; title: string | null }[]>;
    isStorageDeletionProtected(sourceId: string, id: string): Promise<boolean>;
    listSourceAssetReferences(): Promise<
      { sourceId: string; assetId: string }[]
    >;
  };
}
