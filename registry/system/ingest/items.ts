import { createHash, randomUUID } from 'node:crypto';
import type { AppContext, Json } from '@omniweaver/sdk';
import { sanitizeDistinctSummary, type CollectedItemInput, type ContentKind, type EnrichStatus } from '@omniweaver/apps/ingest_sdk';
import { extractRowMediaFiles } from './reader.ts';
import { loadSchedulerConfig } from './scheduler.ts';

export const VOLATILE_EXTRA_KEYS = new Set<string>([
  'metrics',
  'digg',
  'diggCount',
  'comment',
  'comments',
  'commentCount',
  'likes',
  'likeCount',
  'retweets',
  'shares',
  'shareCount',
  'replies',
  'replyCount',
  'score',
  'upvotes',
  'downvotes',
  'hot',
  'heat',
  'info',
  'rank',
  'views',
  'viewCount',
  'play',
  'playCount',
  'readCount',
  'danmaku',
  'collectCount',
  'favorites',
  'stars',
  'forks',
  'watchers',
  'onlineCount',
  'history',
  'action',
  'fetchedAt',
  'scrapedAt',
  'crawlTime',
  'lastSeenAt',
]);

function hashExternalId(extId: string): string {
  return createHash('sha256').update(extId).digest('hex').slice(0, 16);
}

function isPlainRecord(v: unknown): v is Record<string, Json> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

export function normalizeIncomingExtra(
  extra: Record<string, Json> | null | undefined,
  metrics?: Record<string, Json> | null,
): Record<string, Json> {
  const base: Record<string, Json> = isPlainRecord(extra) ? { ...extra } : {};
  if (isPlainRecord(metrics) && Object.keys(metrics).length > 0) {
    const curMetrics = isPlainRecord(base.metrics) ? { ...base.metrics } : {};
    base.metrics = { ...curMetrics, ...metrics };
  }
  return base;
}

export function mergeVolatileExtraSnapshot(
  existingExtra: Record<string, Json>,
  incomingExtra: Record<string, Json> | null | undefined,
  incomingMetrics?: Record<string, Json> | null,
): { nextExtra: Record<string, Json>; changed: boolean } {
  const nextExtra: Record<string, Json> = { ...existingExtra };
  let changed = false;

  if (isPlainRecord(incomingMetrics)) {
    const curM = isPlainRecord(nextExtra.metrics) ? { ...nextExtra.metrics } : {};
    const mergedM = { ...curM, ...incomingMetrics };
    if (JSON.stringify(nextExtra.metrics) !== JSON.stringify(mergedM)) {
      nextExtra.metrics = mergedM;
      changed = true;
    }
  }

  if (isPlainRecord(incomingExtra)) {
    for (const [k, val] of Object.entries(incomingExtra)) {
      if (val === undefined) continue;
      if (k === 'view') {
        const incView = isPlainRecord(val) ? val : null;
        if (incView && Array.isArray(incView.metrics) && incView.metrics.length > 0) {
          const curView = isPlainRecord(nextExtra.view) ? { ...nextExtra.view } : {};
          if (JSON.stringify(curView.metrics) !== JSON.stringify(incView.metrics)) {
            curView.metrics = incView.metrics;
            nextExtra.view = curView;
            changed = true;
          }
        }
        continue;
      }
      if (!VOLATILE_EXTRA_KEYS.has(k)) continue;
      if (k === 'metrics' && isPlainRecord(val)) {
        const curM = isPlainRecord(nextExtra.metrics) ? { ...nextExtra.metrics } : {};
        const mergedM = { ...curM, ...val };
        if (JSON.stringify(nextExtra.metrics) !== JSON.stringify(mergedM)) {
          nextExtra.metrics = mergedM;
          changed = true;
        }
        continue;
      }
      if (JSON.stringify(nextExtra[k]) !== JSON.stringify(val)) {
        nextExtra[k] = val;
        changed = true;
      }
    }
  }

  return { nextExtra, changed };
}

function canonicalizeAttachments(attachments: unknown): string[] {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  return attachments.map((a) => {
    if (!isPlainRecord(a)) return JSON.stringify(a);
    return String(a.sha256 ?? a.relPath ?? a.url ?? JSON.stringify(a));
  });
}

function extractSemanticViewSignature(extra: Record<string, Json>): Record<string, Json> | null {
  const view = isPlainRecord(extra.view) ? extra.view : null;
  if (!view) return null;
  const out: Record<string, Json> = {};
  for (const k of ['reply', 'sections', 'media', 'fields'] as const) {
    if (view[k] !== undefined && view[k] !== null) {
      out[k] = view[k];
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function stripVolatileRecordExtra(extra: Record<string, Json>): Record<string, Json> {
  const clean: Record<string, Json> = {};
  for (const key of Object.keys(extra).sort()) {
    if (VOLATILE_EXTRA_KEYS.has(key)) continue;
    const val = extra[key];
    if (key === 'view' && isPlainRecord(val)) {
      const vCopy: Record<string, Json> = {};
      for (const vk of Object.keys(val).sort()) {
        if (vk === 'metrics') continue;
        vCopy[vk] = val[vk];
      }
      if (Object.keys(vCopy).length > 0) clean.view = vCopy;
      continue;
    }
    clean[key] = val;
  }
  return clean;
}

/**
 * Computes the Pure Semantic Content Hash of an item:
 * - Volatile engagement/ranking/transport telemetry (`metrics`, `view.metrics`, `likes`, `hot`, `rank`, `score`, `history`, etc.)
 *   NEVER alters the semantic hash, so metric refreshes silently update DB without re-triggering downstream AI pipelines.
 * - For `record` items, non-metric structured domain fields in `extra` ARE included so genuine record state updates trigger downstream subscribers.
 */
export function computeSemanticContentHash(
  kind: ContentKind,
  payload: {
    title: string | null;
    author: string | null;
    summary: string | null;
    contentText: string | null;
    contentHtml: string | null;
    attachments: unknown;
    extra: Record<string, Json>;
  },
): string {
  const attSig = canonicalizeAttachments(payload.attachments);
  const extraSig =
    kind === 'record'
      ? stripVolatileRecordExtra(payload.extra)
      : extractSemanticViewSignature(payload.extra);

  return createHash('sha256')
    .update(
      JSON.stringify([
        payload.title ?? '',
        payload.author ?? '',
        payload.summary ?? '',
        payload.contentText ?? '',
        payload.contentHtml ?? '',
        attSig,
        extraSig,
      ]),
    )
    .digest('hex')
    .slice(0, 32);
}

/**
 * Platform-level summary invariant:
 * - Never persist an empty/whitespace summary.
 * - Never persist a summary identical to (or near-identical prefix of) contentText or title.
 * - Never persist a mechanical prefix slice of contentText (e.g. content.slice(0, 220)).
 */
function sanitizePersistedSummary(
  title: string | null | undefined,
  summary: string | null | undefined,
  contentText: string | null | undefined,
): string | null {
  return sanitizeDistinctSummary(title, summary, contentText);
}

export interface UpsertIngestOptions {
  /** 'listed' writes newly discovered items pending enrichment (emits ingest.item.listed only). 'ready' writes complete items (emits both ingest.item.listed and ingest.item.ready for new rows). */
  stage?: 'listed' | 'ready';
  needsEnrich?: boolean;
}

export async function upsertIngestItems(
  ctx: AppContext,
  sourceId: string,
  runId: string,
  defaultKind: ContentKind,
  items: CollectedItemInput[],
  options: UpsertIngestOptions = {},
): Promise<{ fetched: number; inserted: number; updated: number; metricsUpdated?: number; skippedExpired?: number }> {
  const stage: 'listed' | 'ready' = options.stage === 'listed' ? 'listed' : 'ready';
  const needsEnrich = options.needsEnrich ?? (stage === 'listed');
  let inserted = 0;
  let updated = 0;
  let metricsUpdated = 0;
  let skippedExpired = 0;
  let sourceMetaLoaded = false;
  let sourceName = '';
  let sourceType = '';
  let effectiveRetentionDays = 0;
  let purgedIdHashes = new Set<string>();

  async function ensureSourceMeta() {
    if (sourceMetaLoaded) return;
    sourceMetaLoaded = true;
    const [sRes, cfg] = await Promise.all([
      ctx.db.query(
        `SELECT s.name, s.type, s.retention_days, COALESCE(st.cursor_json, '{}'::jsonb) AS cursor_json
         FROM ingest_sources s
         LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
         WHERE s.source_id=$1`,
        [sourceId],
        1,
      ),
      loadSchedulerConfig(ctx),
    ]);
    const sRow = sRes.rows[0];
    if (sRow) {
      sourceName = String(sRow.name ?? '');
      sourceType = String(sRow.type ?? '');
      const srcDays = sRow.retention_days === null || sRow.retention_days === undefined ? null : Number(sRow.retention_days);
      effectiveRetentionDays = srcDays === null ? cfg.defaultRetentionDays : Math.max(0, Math.trunc(srcDays));
      const cJson = (sRow.cursor_json && typeof sRow.cursor_json === 'object' ? sRow.cursor_json : {}) as Record<string, unknown>;
      if (Array.isArray(cJson._purgedHashes)) {
        purgedIdHashes = new Set(cJson._purgedHashes.map(String));
      }
    }
  }

  function toIsoOrNow(raw: string | null | undefined): string {
    if (raw) {
      const d = new Date(raw);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return new Date().toISOString();
  }

  if (items.length > 0) {
    await ensureSourceMeta();
  }
  const cutoffMs = effectiveRetentionDays > 0 ? Date.now() - effectiveRetentionDays * 86400_000 : 0;
  const sourceRecId = `ingest:source:${sourceId}`;

  for (const rawItem of items) {
    if (!rawItem.externalId) continue;

    const cleanContentText =
      typeof rawItem.contentText === 'string' && rawItem.contentText.trim() ? rawItem.contentText : null;
    const cleanSummary = sanitizePersistedSummary(rawItem.title, rawItem.summary, cleanContentText);
    const nextExtra = normalizeIncomingExtra(
      rawItem.extra,
      (rawItem as CollectedItemInput & { metrics?: Record<string, Json> | null }).metrics,
    );
    const item: CollectedItemInput = {
      ...rawItem,
      summary: cleanSummary,
      contentText: cleanContentText,
      extra: nextExtra,
    };

    // Pure retention guard: reject expired items regardless of enrich_status
    if (effectiveRetentionDays > 0) {
      if (item.publishedAt) {
        const pubMs = new Date(item.publishedAt).getTime();
        if (!Number.isNaN(pubMs) && pubMs < cutoffMs) {
          skippedExpired += 1;
          continue;
        }
      }
      if (purgedIdHashes.has(hashExternalId(item.externalId))) {
        skippedExpired += 1;
        continue;
      }
    }

    const existing = await ctx.db.query(
      `SELECT item_id, content_hash, content_kind, enrich_status, title, author, url, summary,
              content_text, content_html, attachments_json, extra_json, published_at, deleted_at
       FROM ingest_items
       WHERE source_id=$1 AND external_id=$2`,
      [sourceId, item.externalId],
      1,
    );

    if (existing.rows[0]) {
      const row = existing.rows[0];
      if (row.deleted_at) continue;
      const itemId = String(row.item_id);
      const prevStatus = String(row.enrich_status || 'ready') as EnrichStatus;
      const effectiveKind = item.contentKind ?? (row.content_kind as ContentKind | undefined) ?? defaultKind;
      const prevExtra = isPlainRecord(row.extra_json) ? row.extra_json : {};

      if (stage === 'listed') {
        if (prevStatus === 'ready') {
          // Never downgrade a ready item; only silently refresh volatile engagement metrics
          const merged = mergeVolatileExtraSnapshot(
            prevExtra,
            item.extra,
            (rawItem as CollectedItemInput & { metrics?: Record<string, Json> | null }).metrics,
          );
          if (merged.changed) {
            await ctx.db.exec(
              `UPDATE ingest_items SET extra_json=$2::jsonb, last_seen_at=clock_timestamp(), updated_at=clock_timestamp() WHERE item_id=$1`,
              [itemId, JSON.stringify(merged.nextExtra)],
            );
            metricsUpdated += 1;
          } else {
            await ctx.db.exec('UPDATE ingest_items SET last_seen_at=clock_timestamp() WHERE item_id=$1', [itemId]);
          }
          continue;
        }
        // Refresh list-phase metadata on existing listed/failed rows without emitting ready
        await ctx.db.exec(
          `UPDATE ingest_items
           SET title=COALESCE($2, title),
               author=COALESCE($3, author),
               url=COALESCE($4, url),
               summary=COALESCE($5, summary),
               content_text=COALESCE($6, content_text),
               extra_json=$7::jsonb,
               published_at=COALESCE($8::timestamptz, published_at),
               last_seen_at=clock_timestamp(),
               updated_at=clock_timestamp()
           WHERE item_id=$1`,
          [
            itemId,
            item.title ?? null,
            item.author ?? null,
            item.url ?? null,
            item.summary ?? null,
            item.contentText ?? null,
            JSON.stringify({ ...prevExtra, ...nextExtra }),
            item.publishedAt ?? null,
          ],
        );
        continue;
      }

      const semanticHash = computeSemanticContentHash(effectiveKind, {
        title: item.title ?? null,
        author: item.author ?? null,
        summary: item.summary ?? null,
        contentText: item.contentText ?? null,
        contentHtml: item.contentHtml ?? null,
        attachments: item.attachments ?? null,
        extra: nextExtra,
      });

      const transitioningToReady = prevStatus !== 'ready';
      let semanticChanged = transitioningToReady || String(row.content_hash) !== semanticHash;
      if (!transitioningToReady && semanticChanged) {
        const prevCleanSummary = sanitizePersistedSummary(
          typeof row.title === 'string' ? row.title : null,
          typeof row.summary === 'string' ? row.summary : null,
          typeof row.content_text === 'string' ? row.content_text : null,
        );
        const prevSemanticHash = computeSemanticContentHash(effectiveKind, {
          title: typeof row.title === 'string' ? row.title : null,
          author: typeof row.author === 'string' ? row.author : null,
          summary: prevCleanSummary,
          contentText: typeof row.content_text === 'string' && row.content_text.trim() ? row.content_text : null,
          contentHtml: typeof row.content_html === 'string' ? row.content_html : null,
          attachments: row.attachments_json,
          extra: prevExtra,
        });
        if (prevSemanticHash === semanticHash) {
          semanticChanged = false;
        }
      }

      if (semanticChanged) {
        const oldFiles = extractRowMediaFiles(row.attachments_json, row.extra_json);
        const newKeep = new Set(extractRowMediaFiles(item.attachments ?? null, nextExtra).map((f) => f.relPath));
        for (const oldF of oldFiles) {
          if (!newKeep.has(oldF.relPath)) {
            await ctx.files.delete(oldF.relPath).catch(() => {});
          }
        }
        await ctx.db.exec(
          `UPDATE ingest_items
           SET run_id=$2, content_hash=$3, enrich_status='ready', enrich_attempts=0, enrich_error=NULL,
               title=$4, author=$5, url=$6, summary=$7,
               content_text=$8, content_html=$9,
               attachments_json=$10::jsonb, extra_json=$11::jsonb,
               published_at=COALESCE($12::timestamptz, published_at),
               last_seen_at=clock_timestamp(), updated_at=clock_timestamp()
           WHERE item_id=$1`,
          [
            itemId,
            runId,
            semanticHash,
            item.title ?? null,
            item.author ?? null,
            item.url ?? null,
            item.summary ?? null,
            item.contentText ?? null,
            item.contentHtml ?? null,
            item.attachments ? JSON.stringify(item.attachments) : null,
            JSON.stringify(nextExtra),
            item.publishedAt ?? null,
          ],
        );
        if (transitioningToReady) inserted += 1;
        else updated += 1;
        await ctx.events.publish(
          'ingest.item.ready',
          {
            entityType: 'ingest_item',
            itemId,
            sourceId,
            sourceName,
            sourceType,
            runId,
            externalId: item.externalId,
            contentHash: semanticHash,
            contentKind: effectiveKind,
            title: item.title ?? null,
            author: item.author ?? null,
            url: item.url ?? null,
            summary: item.summary ?? null,
            contentText: item.contentText ?? null,
            contentHtml: item.contentHtml ?? null,
            attachments: item.attachments ?? null,
            extra: nextExtra,
            publishedAt: toIsoOrNow(
              item.publishedAt ??
                (row.published_at instanceof Date ? row.published_at.toISOString() : (row.published_at ? String(row.published_at) : null)),
            ),
            outcome: transitioningToReady ? 'inserted' : 'updated',
          },
          { record: sourceRecId, origin: sourceRecId },
        ).catch(() => {});
      } else {
        const prevExtraJson = JSON.stringify(prevExtra);
        const nextExtraJson = JSON.stringify(nextExtra);
        const prevSummary = typeof row.summary === 'string' ? row.summary : null;
        const nextSummary = item.summary ?? null;
        if (prevExtraJson !== nextExtraJson || String(row.content_hash) !== semanticHash || prevSummary !== nextSummary) {
          await ctx.db.exec(
            `UPDATE ingest_items
             SET content_hash=$2, extra_json=$3::jsonb, summary=$4, last_seen_at=clock_timestamp(), updated_at=clock_timestamp()
             WHERE item_id=$1`,
            [itemId, semanticHash, nextExtraJson, nextSummary],
          );
          metricsUpdated += 1;
        } else {
          await ctx.db.exec('UPDATE ingest_items SET last_seen_at=clock_timestamp() WHERE item_id=$1', [itemId]);
        }
      }
    } else {
      const newItemId = randomUUID();
      const effectiveKind = item.contentKind ?? defaultKind;
      const semanticHash = computeSemanticContentHash(effectiveKind, {
        title: item.title ?? null,
        author: item.author ?? null,
        summary: item.summary ?? null,
        contentText: item.contentText ?? null,
        contentHtml: item.contentHtml ?? null,
        attachments: item.attachments ?? null,
        extra: nextExtra,
      });
      await ctx.db.exec(
        `INSERT INTO ingest_items(
           item_id, source_id, run_id, external_id, content_hash, content_kind,
           enrich_status, enrich_attempts, enrich_error,
           title, author, url, summary, content_text, content_html,
           attachments_json, extra_json, published_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,0,NULL,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16::timestamptz)`,
        [
          newItemId,
          sourceId,
          runId,
          item.externalId,
          semanticHash,
          effectiveKind,
          stage,
          item.title ?? null,
          item.author ?? null,
          item.url ?? null,
          item.summary ?? null,
          item.contentText ?? null,
          item.contentHtml ?? null,
          item.attachments ? JSON.stringify(item.attachments) : null,
          JSON.stringify(nextExtra),
          item.publishedAt ?? null,
        ],
      );
      inserted += 1;
      const eventPayload = {
        entityType: 'ingest_item',
        itemId: newItemId,
        sourceId,
        sourceName,
        sourceType,
        runId,
        externalId: item.externalId,
        contentHash: semanticHash,
        contentKind: effectiveKind,
        title: item.title ?? null,
        author: item.author ?? null,
        url: item.url ?? null,
        summary: item.summary ?? null,
        contentText: item.contentText ?? null,
        contentHtml: item.contentHtml ?? null,
        attachments: item.attachments ?? null,
        extra: nextExtra,
        publishedAt: toIsoOrNow(item.publishedAt),
        outcome: 'inserted',
      };
      await ctx.events.publish(
        'ingest.item.listed',
        { ...eventPayload, needsEnrich },
        { record: sourceRecId, origin: sourceRecId },
      ).catch(() => {});
      if (stage === 'ready') {
        await ctx.events.publish(
          'ingest.item.ready',
          eventPayload,
          { record: sourceRecId, origin: sourceRecId },
        ).catch(() => {});
      }
    }
  }
  return { fetched: items.length, inserted, updated, metricsUpdated, skippedExpired };
}

export async function completeEnrichedItem(
  ctx: AppContext,
  sourceId: string,
  runId: string,
  defaultKind: ContentKind,
  itemId: string,
  rawItem: CollectedItemInput,
): Promise<'inserted' | 'updated' | 'unchanged'> {
  const [exRes, sRes] = await Promise.all([
    ctx.db.query(
      `SELECT item_id, content_hash, content_kind, enrich_status, title, author, summary,
              content_text, content_html, attachments_json, extra_json, published_at, deleted_at
       FROM ingest_items
       WHERE item_id=$1 AND source_id=$2`,
      [itemId, sourceId],
      1,
    ),
    ctx.db.query('SELECT name, type FROM ingest_sources WHERE source_id=$1', [sourceId], 1),
  ]);
  const row = exRes.rows[0];
  if (!row || row.deleted_at) return 'unchanged';

  const sourceName = String(sRes.rows[0]?.name ?? '');
  const sourceType = String(sRes.rows[0]?.type ?? '');
  const prevStatus = String(row.enrich_status || 'ready') as EnrichStatus;
  const effectiveKind = rawItem.contentKind ?? (row.content_kind as ContentKind | undefined) ?? defaultKind;
  const cleanContentText =
    typeof rawItem.contentText === 'string' && rawItem.contentText.trim() ? rawItem.contentText : null;
  const cleanSummary = sanitizePersistedSummary(rawItem.title, rawItem.summary, cleanContentText);
  const nextExtra = normalizeIncomingExtra(
    rawItem.extra,
    (rawItem as CollectedItemInput & { metrics?: Record<string, Json> | null }).metrics,
  );
  const semanticHash = computeSemanticContentHash(effectiveKind, {
    title: rawItem.title ?? null,
    author: rawItem.author ?? null,
    summary: cleanSummary,
    contentText: cleanContentText,
    contentHtml: rawItem.contentHtml ?? null,
    attachments: rawItem.attachments ?? null,
    extra: nextExtra,
  });

  const oldFiles = extractRowMediaFiles(row.attachments_json, row.extra_json);
  const newKeep = new Set(extractRowMediaFiles(rawItem.attachments ?? null, nextExtra).map((f) => f.relPath));
  for (const oldF of oldFiles) {
    if (!newKeep.has(oldF.relPath)) {
      await ctx.files.delete(oldF.relPath).catch(() => {});
    }
  }

  const transitioning = prevStatus !== 'ready';
  const changed = transitioning || String(row.content_hash) !== semanticHash;

  await ctx.db.exec(
    `UPDATE ingest_items
     SET run_id=$2, content_hash=$3, enrich_status='ready', enrich_attempts=0, enrich_error=NULL,
         title=$4, author=$5, url=$6, summary=$7, content_text=$8, content_html=$9,
         attachments_json=$10::jsonb, extra_json=$11::jsonb,
         published_at=COALESCE($12::timestamptz, published_at),
         last_seen_at=clock_timestamp(), updated_at=clock_timestamp()
     WHERE item_id=$1`,
    [
      itemId,
      runId,
      semanticHash,
      rawItem.title ?? null,
      rawItem.author ?? null,
      rawItem.url ?? null,
      cleanSummary,
      cleanContentText,
      rawItem.contentHtml ?? null,
      rawItem.attachments ? JSON.stringify(rawItem.attachments) : null,
      JSON.stringify(nextExtra),
      rawItem.publishedAt ?? null,
    ],
  );

  if (!changed) return 'unchanged';

  const pubRaw =
    rawItem.publishedAt ??
    (row.published_at instanceof Date ? row.published_at.toISOString() : (row.published_at ? String(row.published_at) : null));
  const pubDate = pubRaw ? new Date(pubRaw) : null;
  const publishedAt = pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate.toISOString() : new Date().toISOString();
  const sourceRecId = `ingest:source:${sourceId}`;
  const outcome: 'inserted' | 'updated' = transitioning ? 'inserted' : 'updated';

  await ctx.events.publish(
    'ingest.item.ready',
    {
      entityType: 'ingest_item',
      itemId,
      sourceId,
      sourceName,
      sourceType,
      runId,
      externalId: rawItem.externalId,
      contentHash: semanticHash,
      contentKind: effectiveKind,
      title: rawItem.title ?? null,
      author: rawItem.author ?? null,
      url: rawItem.url ?? null,
      summary: cleanSummary,
      contentText: cleanContentText,
      contentHtml: rawItem.contentHtml ?? null,
      attachments: rawItem.attachments ?? null,
      extra: nextExtra,
      publishedAt,
      outcome,
    },
    { record: sourceRecId, origin: sourceRecId },
  ).catch(() => {});
  return outcome;
}

export async function recordItemEnrichFailure(
  ctx: AppContext,
  itemId: string,
  reason: string,
  maxAttempts: number,
): Promise<{ status: EnrichStatus; attempts: number }> {
  const safeMax = Math.max(1, Math.trunc(maxAttempts) || 3);
  const res = await ctx.db.query(
    `UPDATE ingest_items
     SET enrich_attempts = enrich_attempts + 1,
         enrich_error = $2,
         enrich_status = CASE WHEN enrich_attempts + 1 >= $3 THEN 'failed' ELSE 'listed' END,
         updated_at = clock_timestamp()
     WHERE item_id = $1 AND enrich_status <> 'ready'
     RETURNING enrich_status, enrich_attempts`,
    [itemId, String(reason || 'ENRICH_FAILED').slice(0, 500), safeMax],
    1,
  );
  if (!res.rows[0]) return { status: 'ready', attempts: 0 };
  return {
    status: String(res.rows[0].enrich_status) as EnrichStatus,
    attempts: Number(res.rows[0].enrich_attempts ?? 0),
  };
}

export async function dropEnrichedItem(
  ctx: AppContext,
  sourceId: string,
  itemId: string,
  reason?: string,
): Promise<boolean> {
  const exRes = await ctx.db.query(
    'SELECT attachments_json, extra_json, deleted_at FROM ingest_items WHERE item_id=$1 AND source_id=$2',
    [itemId, sourceId],
    1,
  );
  const row = exRes.rows[0];
  if (!row || row.deleted_at) return false;

  const oldFiles = extractRowMediaFiles(row.attachments_json, row.extra_json);
  for (const f of oldFiles) {
    await ctx.files.delete(f.relPath).catch(() => {});
  }

  await ctx.db.exec(
    `UPDATE ingest_items
     SET deleted_at = clock_timestamp(),
         enrich_error = $2,
         summary = NULL,
         content_text = NULL,
         content_html = NULL,
         attachments_json = NULL,
         updated_at = clock_timestamp()
     WHERE item_id = $1`,
    [itemId, reason ? String(reason).slice(0, 500) : null],
  );
  return true;
}
