import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Json, AppContext } from '@omniweaver/sdk';
import { extractRowMediaFiles } from './reader.ts';
import { loadSchedulerConfig } from './scheduler.ts';

const RETENTION_SIGN_KEY = 'ingest_retention_hmac_key';

function hashExternalId(extId: string): string {
  return createHash('sha256').update(extId).digest('hex').slice(0, 16);
}

async function getOrCreateRetentionHmacKey(ctx: AppContext): Promise<string> {
  const existing = await ctx.secrets.get(RETENTION_SIGN_KEY);
  if (existing && existing.length >= 32) return existing;
  const fresh = randomBytes(32).toString('hex');
  await ctx.secrets.set(RETENTION_SIGN_KEY, fresh);
  return fresh;
}

function issueStatelessRetentionToken(
  hmacKey: string,
  payload: { sourceId: string | null; overrideDays: number | null; defaultRetentionDays: number },
): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', hmacKey).update(encoded).digest('hex').slice(0, 32);
  return `ret_${encoded}.${sig}`;
}

function verifyStatelessRetentionToken(
  hmacKey: string,
  token: string,
  currentDefaultRetentionDays: number,
): { sourceId: string | null; overrideDays: number | null } | null {
  const m = /^ret_([A-Za-z0-9_-]+)\.([0-9a-f]{32})$/.exec(token.trim());
  if (!m) return null;
  const expectedSig = createHmac('sha256', hmacKey).update(m[1]!).digest('hex').slice(0, 32);
  if (!timingSafeEqual(Buffer.from(m[2]!, 'utf8'), Buffer.from(expectedSig, 'utf8'))) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8')) as {
      sourceId?: string | null;
      overrideDays?: number | null;
      defaultRetentionDays?: number;
    };
    if (
      (parsed.overrideDays === null || parsed.overrideDays === undefined) &&
      parsed.defaultRetentionDays !== currentDefaultRetentionDays
    ) {
      return null;
    }
    return {
      sourceId: typeof parsed.sourceId === 'string' && parsed.sourceId ? parsed.sourceId : null,
      overrideDays: typeof parsed.overrideDays === 'number' ? parsed.overrideDays : null,
    };
  } catch {
    return null;
  }
}

export async function retention_preview(
  ctx: AppContext,
  input: { sourceId?: string; overrideDays?: number } = {},
) {
  const cfg = await loadSchedulerConfig(ctx);
  const sourceId = input.sourceId?.trim() || null;
  const overrideDays =
    input.overrideDays !== undefined && input.overrideDays !== null
      ? Math.min(3650, Math.max(1, Math.trunc(Number(input.overrideDays))))
      : null;

  const params: Json[] = [overrideDays !== null ? overrideDays : cfg.defaultRetentionDays];
  let srcFilter = '';
  if (sourceId) {
    params.push(sourceId);
    srcFilter = `AND s.source_id = $${params.length}`;
  }
  const effExpr = overrideDays !== null ? '$1::int' : 'COALESCE(s.retention_days, $1::int)';

  const countRes = await ctx.db.query(
    `SELECT count(*)::int AS expired_cnt,
            count(DISTINCT i.source_id)::int AS src_cnt
     FROM ingest_items i
     JOIN ingest_sources s ON s.source_id = i.source_id
     WHERE (${effExpr}) > 0
       ${srcFilter}
       AND i.first_seen_at < clock_timestamp() - interval '1 hour'
       AND COALESCE(i.published_at, i.first_seen_at) < clock_timestamp() - make_interval(days => (${effExpr}))`,
    params,
    1,
  );

  const sampleRes = await ctx.db.query(
    `SELECT i.attachments_json, i.extra_json
     FROM ingest_items i
     JOIN ingest_sources s ON s.source_id = i.source_id
     WHERE (${effExpr}) > 0
       ${srcFilter}
       AND (i.attachments_json IS NOT NULL OR i.extra_json ? 'view')
       AND i.first_seen_at < clock_timestamp() - interval '1 hour'
       AND COALESCE(i.published_at, i.first_seen_at) < clock_timestamp() - make_interval(days => (${effExpr}))
     LIMIT 500`,
    params,
    500,
  );

  let estimatedMediaFiles = 0;
  let estimatedMediaBytes = 0;
  for (const r of sampleRes.rows) {
    for (const f of extractRowMediaFiles(r.attachments_json, r.extra_json)) {
      estimatedMediaFiles += 1;
      estimatedMediaBytes += f.bytes;
    }
  }

  const hmacKey = await getOrCreateRetentionHmacKey(ctx);
  const confirmToken = issueStatelessRetentionToken(hmacKey, {
    sourceId,
    overrideDays,
    defaultRetentionDays: cfg.defaultRetentionDays,
  });

  const expiredItemsCount = Number(countRes.rows[0]?.expired_cnt ?? 0);
  const canConfirm = expiredItemsCount > 0 || estimatedMediaFiles > 0;

  return {
    defaultRetentionDays: cfg.defaultRetentionDays,
    sourceId,
    overrideDays,
    expiredItemsCount,
    affectedSourcesCount: Number(countRes.rows[0]?.src_cnt ?? 0),
    candidateMediaFiles: estimatedMediaFiles,
    candidateMediaBytes: estimatedMediaBytes,
    inFlightSafetyBufferMinutes: 60,
    canConfirm,
    summary: ctx.t('retention_preview_summary', { items: expiredItemsCount, files: estimatedMediaFiles }),
    confirmToken,
  };
}

export async function executeRetentionCleanup(
  ctx: AppContext,
  options: { sourceId?: string | null; overrideDays?: number | null; maxBatches?: number } = {},
) {
  const cfg = await loadSchedulerConfig(ctx);
  const maxBatches = Math.min(10, Math.max(1, options.maxBatches ?? 1));
  let totalDeletedItems = 0;
  let totalDeletedFiles = 0;
  let totalFreedBytes = 0;
  const allAffectedSources = new Set<string>();

  for (let b = 0; b < maxBatches; b++) {
    const hasOverride = options.overrideDays !== undefined && options.overrideDays !== null;
    const params: Json[] = [
      hasOverride ? Math.min(3650, Math.max(1, Math.trunc(Number(options.overrideDays)))) : cfg.defaultRetentionDays,
    ];
    let srcFilter = '';
    if (options.sourceId) {
      params.push(options.sourceId);
      srcFilter = `AND s.source_id = $${params.length}`;
    }
    const effExpr = hasOverride ? '$1::int' : 'COALESCE(s.retention_days, $1::int)';

    const dueRes = await ctx.db.query(
      `SELECT i.item_id, i.source_id, i.external_id, i.attachments_json, i.extra_json
       FROM ingest_items i
       JOIN ingest_sources s ON s.source_id = i.source_id
       WHERE (${effExpr}) > 0
         ${srcFilter}
         AND i.first_seen_at < clock_timestamp() - interval '1 hour'
         AND COALESCE(i.published_at, i.first_seen_at) < clock_timestamp() - make_interval(days => (${effExpr}))
       ORDER BY COALESCE(i.published_at, i.first_seen_at) ASC
       LIMIT 500`,
      params,
      500,
    );

    if (!dueRes.rows.length) break;

    const itemIds: string[] = [];
    const hashesBySource = new Map<string, string[]>();
    const filesToDelete: Array<{ relPath: string; bytes: number }> = [];

    for (const r of dueRes.rows) {
      const itemId = String(r.item_id);
      const srcId = String(r.source_id);
      const extId = String(r.external_id || '');
      itemIds.push(itemId);
      allAffectedSources.add(srcId);
      if (extId) {
        const list = hashesBySource.get(srcId) ?? [];
        list.push(hashExternalId(extId));
        hashesBySource.set(srcId, list);
      }
      for (const f of extractRowMediaFiles(r.attachments_json, r.extra_json)) {
        filesToDelete.push(f);
      }
    }

    for (const [srcId, newHashes] of hashesBySource.entries()) {
      const stRes = await ctx.db.query('SELECT cursor_json FROM ingest_source_states WHERE source_id=$1', [srcId], 1);
      const curJson = (stRes.rows[0]?.cursor_json && typeof stRes.rows[0].cursor_json === 'object'
        ? { ...(stRes.rows[0].cursor_json as Record<string, Json>) }
        : {}) as Record<string, Json>;
      const prev = Array.isArray(curJson._purgedHashes) ? curJson._purgedHashes.map(String) : [];
      curJson._purgedHashes = [...new Set([...prev, ...newHashes])].slice(-500);
      await ctx.db.exec(
        `INSERT INTO ingest_source_states(source_id, cursor_json, updated_at)
         VALUES ($1, $2::jsonb, clock_timestamp())
         ON CONFLICT (source_id) DO UPDATE SET cursor_json = EXCLUDED.cursor_json, updated_at = clock_timestamp()`,
        [srcId, JSON.stringify(curJson)],
      );
    }

    await ctx.db.exec('DELETE FROM ingest_items WHERE item_id = ANY($1::text[])', [itemIds]);
    totalDeletedItems += itemIds.length;

    for (const f of filesToDelete) {
      await ctx.files.delete(f.relPath).catch(() => {});
      totalDeletedFiles += 1;
      totalFreedBytes += f.bytes;
    }

    if (dueRes.rows.length < 500) break;
  }

  if (totalDeletedItems > 0) {
    await ctx.events.publish('ingest.items.purged', {
      deletedItems: totalDeletedItems,
      deletedFiles: totalDeletedFiles,
      freedBytes: totalFreedBytes,
      affectedSources: [...allAffectedSources],
    }).catch(() => {});
  }

  return {
    deletedItems: totalDeletedItems,
    deletedFiles: totalDeletedFiles,
    freedBytes: totalFreedBytes,
  };
}

export async function retention_run(ctx: AppContext, input: { confirmToken: string }) {
  const tok = String(input.confirmToken || '').trim();
  const [hmacKey, cfg] = await Promise.all([getOrCreateRetentionHmacKey(ctx), loadSchedulerConfig(ctx)]);
  const entry = verifyStatelessRetentionToken(hmacKey, tok, cfg.defaultRetentionDays);
  if (!entry) {
    throw new Error('CONFIRM_STATE_CHANGED: ' + ctx.t('retention_token_invalid'));
  }
  return executeRetentionCleanup(ctx, {
    sourceId: entry.sourceId,
    overrideDays: entry.overrideDays,
    maxBatches: 5,
  });
}

export default async function runRetentionCron(ctx: AppContext) {
  return executeRetentionCleanup(ctx, { maxBatches: 1 });
}
