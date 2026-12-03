import { randomUUID } from 'node:crypto';
import { CollectionError } from '@omniweaver/collector-engine';
import type {
  RetentionSettings,
  RetentionPreview,
} from '@omniweaver/collector-engine/contracts';
import {
  itemAssetIds,
  type createFileAssetStore,
} from '@omniweaver/collector-sdk/host';
import type { Database, SqlSession } from '../persistence/database.ts';
import type { createCollectionStore } from '../persistence/collection-store.ts';
import type { LockManager } from '../persistence/locks.ts';

// The same protection is evaluated in the preview and in each deleting statement.
const protectedItem = `EXISTS(SELECT 1 FROM collection_changes c WHERE c.item_id=i.id)
 OR EXISTS(SELECT 1 FROM processing_runs r WHERE r.status='running')
 OR EXISTS(SELECT 1 FROM processing_runs r, jsonb_array_elements(coalesce(r.collection_event->'changes','[]')) event
   JOIN processing_tasks t ON true
   WHERE r.task_id=t.id AND event->>'itemId'=i.id::text
     AND r.status IN ('failed','interrupted') AND t.collection_cursor < (event->>'sequence')::bigint)
 OR EXISTS(SELECT 1 FROM topics t CROSS JOIN LATERAL jsonb_array_elements(t.views) v
   JOIN data_rows dr ON dr.table_id=v->>'tableId'
    AND dr.value @> jsonb_build_object(coalesce(v->>'itemField',''),i.id::text)
   WHERE v->>'itemField' IS NOT NULL)`;
const activeDays = 'coalesce(s.retention_days,p.days)';
const due = `${activeDays}>0 AND i.first_seen_at<clock_timestamp()-(${activeDays}*interval '1 day')`;

export function createRetention(options: {
  db: Database;
  store: ReturnType<typeof createCollectionStore>;
  assets: ReturnType<typeof createFileAssetStore>;
  locks: LockManager;
  invalidate(id: string): void;
  mediaBusy?: () => boolean;
}) {
  const { db, store, assets, locks } = options;
  const previews = new Map<
    string,
    {
      sourceId?: string;
      days: number | null;
      revision: number;
      expires: number;
      fingerprint: string;
    }
  >();
  let work: Promise<void> | undefined;
  let closing = false;
  let afterSource = '';

  async function settings(
    sourceId?: string,
    tx: SqlSession = db,
  ): Promise<RetentionSettings> {
    const { rows } = await tx.query(
      'SELECT * FROM storage_retention WHERE id=1',
    );
    const row = rows[0];
    const source = sourceId
      ? (
          await tx.query('SELECT retention_days FROM sources WHERE id=$1', [
            sourceId,
          ])
        ).rows[0]
      : undefined;
    if (sourceId && !source) throw new CollectionError('SOURCE_NOT_FOUND');
    const days = sourceId
      ? source?.retention_days == null
        ? null
        : Number(source.retention_days)
      : Number(row.days);
    const pending = await tx.query(
      'SELECT count(*) AS count FROM media_cleanup WHERE ($1::uuid IS NULL OR source_id=$1)',
      [sourceId ?? null],
    );
    return {
      days,
      defaultDays: Number(row.days),
      effectiveDays: days ?? Number(row.days),
      revision: Number(row.revision),
      lastRunAt: row.last_run_at
        ? new Date(String(row.last_run_at)).toISOString()
        : null,
      lastDeleted: Number(row.last_deleted),
      pendingMediaCount: Number(pending.rows[0].count),
    };
  }

  function validate(days: number | null, sourceId?: string) {
    if (
      (days === null && !sourceId) ||
      (days !== null && (!Number.isInteger(days) || days < 0 || days > 36500))
    )
      throw new CollectionError('INVALID_ARGUMENT');
  }

  async function impact(sourceId: string | undefined, days: number | null) {
    const effective = sourceId ? 'coalesce($2::integer,p.days)' : '$2::integer';
    const scope = sourceId
      ? 's.id=$1::uuid'
      : '(s.retention_days IS NULL AND $1::uuid IS NULL)';
    const { rows } = await db.query(
      `SELECT count(*)::integer AS count,
      count(*) FILTER(WHERE ${protectedItem})::integer AS protected,
      coalesce(bit_xor(hashtextextended(i.id::text||i.content_hash,0)),0)::text AS fingerprint
      FROM collected_items i JOIN sources s ON s.id=i.source_id CROSS JOIN storage_retention p
      WHERE p.id=1 AND (${scope}) AND ${effective}>0
        AND i.first_seen_at<clock_timestamp()-(${effective}*interval '1 day')`,
      [sourceId ?? null, days],
    );
    const count = Number(rows[0].count),
      protectedCount = Number(rows[0].protected);
    const sources = await db.query(
      `SELECT count(*)::integer AS count FROM sources s WHERE ${scope}`,
      [sourceId ?? null],
    );
    return {
      sourceCount: Number(sources.rows[0].count),
      itemCount: count - protectedCount,
      protectedCount,
      mediaBytes: count ? null : 0,
      fingerprint: String(rows[0].fingerprint) + ':' + protectedCount,
    };
  }

  async function clean(sourceId: string, ids: string[]) {
    const unused = new Set(await store.unreferencedSourceAssets(sourceId, ids));
    let completed = true;
    for (const assetId of ids) {
      try {
        if (unused.has(assetId)) {
          // A report receipt may still replay the normalized item after its source row was removed.
          const held = (
            await db.query(
              `SELECT EXISTS(SELECT 1 FROM report_receipts r
            WHERE r.normalized::text LIKE '%'||$1||'%') OR
            EXISTS(SELECT 1 FROM report_receipts WHERE status='processing') OR
            EXISTS(SELECT 1 FROM collected_items i WHERE i.source_id<>$2 AND
              (i.attachments::text LIKE '%'||$1||'%' OR i.extra::text LIKE '%'||$1||'%'
               OR i.content_html LIKE '%'||$1||'%' OR i.message::text LIKE '%'||$1||'%')) OR
            EXISTS(SELECT 1 FROM agent_messages WHERE content::text LIKE '%'||$1||'%') AS held`,
              [assetId, sourceId],
            )
          ).rows[0].held;
          const unscoped = !(await assets.metadata(assetId))?.scoped;
          const queued = Boolean(
            (
              await db.query(
                'SELECT 1 FROM media_cleanup WHERE source_id=$1 AND asset_id=$2',
                [sourceId, assetId],
              )
            ).rows.length,
          );
          const active =
            Boolean(options.mediaBusy?.()) ||
            (unscoped &&
              Boolean(
                (
                  await db.query(
                    "SELECT EXISTS(SELECT 1 FROM collection_runs WHERE status='running') AS active",
                  )
                ).rows[0].active,
              ));
          await assets.release(
            sourceId,
            assetId,
            Boolean(held || active),
            queued,
          );
          if (held || active) {
            completed = false;
            await db.query(
              "UPDATE media_cleanup SET retry_at=clock_timestamp()+interval '1 minute' WHERE source_id=$1 AND asset_id=$2",
              [sourceId, assetId],
            );
            continue;
          }
        }
        await db.query(
          'DELETE FROM media_cleanup WHERE source_id=$1 AND asset_id=$2',
          [sourceId, assetId],
        );
      } catch {
        completed = false;
        await db.query(
          `INSERT INTO media_cleanup(source_id,asset_id,attempts,retry_at)
          VALUES($1,$2,1,clock_timestamp()+interval '1 minute')
          ON CONFLICT(source_id,asset_id) DO UPDATE SET attempts=media_cleanup.attempts+1,
          retry_at=clock_timestamp()+interval '1 minute'`,
          [sourceId, assetId],
        );
      }
    }
    return completed;
  }

  async function tick() {
    if (work || closing) return;
    work = (async () => {
      await db.query(
        'DELETE FROM collected_item_exclusions WHERE expires_at<=clock_timestamp()',
      );
      const pending = await db.query(
        'SELECT source_id,asset_id FROM media_cleanup WHERE retry_at<=clock_timestamp() ORDER BY retry_at LIMIT 100',
      );
      for (const row of pending.rows) {
        const sourceId = String(row.source_id);
        if (locks.has(`source:${sourceId}`)) continue;
        const lock = locks.acquire(`source:${sourceId}`, 'media-cleanup');
        try {
          await clean(sourceId, [String(row.asset_id)]);
        } finally {
          lock.release();
        }
      }
      const candidates = await db.query(
        `SELECT s.id FROM sources s CROSS JOIN storage_retention p
        WHERE p.id=1 AND ${activeDays}>0 AND s.id::text>$1 ORDER BY s.id LIMIT 10`,
        [afterSource],
      );
      afterSource = candidates.rows.length
        ? String(candidates.rows.at(-1)!.id)
        : '';
      let deleted = 0;
      for (const row of candidates.rows) {
        const sourceId = String(row.id);
        if (locks.has(`source:${sourceId}`)) continue;
        const lock = locks.acquire(`source:${sourceId}`, 'retention');
        try {
          const removed = await db.transaction(async (tx) => {
            // Policy edits serialize against a batch so switching to keep-all takes effect at the next batch.
            await tx.query(
              'SELECT id FROM storage_retention WHERE id=1 FOR UPDATE',
            );
            await tx.query(
              "SELECT pg_advisory_xact_lock(hashtext('workflow-bindings'))",
            );
            await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
              `collected-items:${sourceId}`,
            ]);
            const result = await tx.query(
              `DELETE FROM collected_items WHERE id IN (
              SELECT i.id FROM collected_items i JOIN sources s ON s.id=i.source_id CROSS JOIN storage_retention p
              WHERE p.id=1 AND s.id=$1 AND ${due} AND NOT (${protectedItem})
              ORDER BY i.first_seen_at,i.id LIMIT 100) RETURNING *`,
              [sourceId],
            );
            for (const item of result.rows) {
              await tx.query(
                `INSERT INTO collected_item_exclusions(source_id,external_id,expires_at)
                VALUES($1,$2,clock_timestamp()+interval '30 days')
                ON CONFLICT(source_id,external_id) DO UPDATE SET expires_at=CASE
                  WHEN collected_item_exclusions.expires_at IS NULL THEN NULL ELSE excluded.expires_at END`,
                [sourceId, item.external_id],
              );
              const references = {
                extra: item.extra,
                attachments: item.attachments,
                message: item.message,
                contentHtml: item.content_html,
              } as Parameters<typeof itemAssetIds>[0];
              for (const assetId of itemAssetIds(references, true))
                await tx.query(
                  'INSERT INTO media_cleanup(source_id,asset_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
                  [sourceId, assetId],
                );
            }
            return result.rows.length;
          });
          deleted += removed;
          if (removed) options.invalidate(sourceId);
        } finally {
          lock.release();
        }
      }
      await db.query(
        'UPDATE storage_retention SET last_run_at=clock_timestamp(),last_deleted=$1 WHERE id=1',
        [deleted],
      );
    })().finally(() => {
      work = undefined;
    });
    await work;
  }

  return {
    settings,
    async preview(
      sourceId: string | undefined,
      days: number | null,
    ): Promise<RetentionPreview> {
      validate(days, sourceId);
      for (const [id, preview] of previews)
        if (preview.expires <= Date.now()) previews.delete(id);
      if (previews.size >= 100) previews.delete(previews.keys().next().value!);
      const policy = await settings(sourceId);
      const result = await impact(sourceId, days);
      const token = randomUUID();
      previews.set(token, {
        sourceId,
        days,
        revision: policy.revision,
        expires: Date.now() + 600_000,
        fingerprint: result.fingerprint,
      });
      const { fingerprint, ...summary } = result;
      return { token, ...summary };
    },
    async apply(token: string) {
      const preview = previews.get(token);
      if (!preview || preview.expires <= Date.now())
        throw new CollectionError('STORAGE_PREVIEW_CHANGED');
      const result = await impact(preview.sourceId, preview.days);
      if (result.fingerprint !== preview.fingerprint)
        throw new CollectionError('STORAGE_PREVIEW_CHANGED');
      await db.transaction(async (tx) => {
        const current = (
          await tx.query(
            'SELECT revision FROM storage_retention WHERE id=1 FOR UPDATE',
          )
        ).rows[0];
        if (Number(current.revision) !== preview.revision)
          throw new CollectionError('STORAGE_PREVIEW_CHANGED');
        if (preview.sourceId) {
          const found = await tx.query(
            'UPDATE sources SET retention_days=$2 WHERE id=$1 RETURNING id',
            [preview.sourceId, preview.days],
          );
          if (!found.rows.length) throw new CollectionError('SOURCE_NOT_FOUND');
        } else
          await tx.query('UPDATE storage_retention SET days=$1 WHERE id=1', [
            preview.days,
          ]);
        await tx.query(
          'UPDATE storage_retention SET revision=revision+1 WHERE id=1',
        );
      });
      previews.delete(token);
      return settings(preview.sourceId);
    },
    clean,
    tick,
    async close() {
      closing = true;
      await work;
    },
  };
}
export type Retention = ReturnType<typeof createRetention>;
