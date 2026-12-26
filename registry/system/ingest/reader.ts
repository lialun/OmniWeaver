import type { Json, AppContext } from '@omniweaver/sdk';
import { sanitizeDistinctSummary } from '@omniweaver/apps/ingest_sdk';

export function extractRowMediaFiles(
  attachmentsJson: unknown,
  extraJson?: unknown,
): Array<{ relPath: string; bytes: number }> {
  const out = new Map<string, number>();
  const addRel = (rp: unknown, bytes: unknown) => {
    if (typeof rp === 'string') {
      const clean = rp.trim().replace(/^\/+/, '');
      if (clean && clean.startsWith('sources/') && !clean.includes('..')) {
        out.set(clean, Math.max(0, Number(bytes) || 0));
      }
    }
  };
  if (Array.isArray(attachmentsJson)) {
    for (const raw of attachmentsJson) {
      if (raw && typeof raw === 'object') {
        const obj = raw as Record<string, unknown>;
        addRel(obj.relPath, obj.bytes);
      }
    }
  }
  if (extraJson && typeof extraJson === 'object' && !Array.isArray(extraJson)) {
    const view = (extraJson as Record<string, unknown>).view;
    if (view && typeof view === 'object' && !Array.isArray(view)) {
      const media = (view as Record<string, unknown>).media;
      if (Array.isArray(media)) {
        for (const m of media) {
          if (m && typeof m === 'object') {
            addRel((m as Record<string, unknown>).relPath, 0);
          }
        }
      }
    }
  }
  return [...out.entries()].map(([relPath, bytes]) => ({ relPath, bytes }));
}

export async function runs_list(ctx: AppContext, input: { sourceId?: string; limit?: number }) {
  const limit = Math.max(1, Math.min(100, Number(input.limit ?? 30)));
  const sql = input.sourceId
    ? 'SELECT r.*, s.name AS source_name FROM ingest_runs r LEFT JOIN ingest_sources s ON s.source_id=r.source_id WHERE r.source_id=$1 ORDER BY r.started_at DESC'
    : 'SELECT r.*, s.name AS source_name FROM ingest_runs r LEFT JOIN ingest_sources s ON s.source_id=r.source_id ORDER BY r.started_at DESC';
  const res = await ctx.db.query(sql, input.sourceId ? [input.sourceId] : [], limit);
  return { items: res.rows };
}

export async function items_lookup(
  ctx: AppContext,
  input: { sourceId: string; externalIds: string[] },
) {
  const ids = (input.externalIds ?? []).filter((x) => typeof x === 'string' && x.length > 0);
  if (!ids.length) return { items: [] };
  const rows: Array<Record<string, Json>> = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const res = await ctx.db.query(
      `SELECT item_id, external_id, enrich_status, enrich_attempts, enrich_error,
              title, summary, content_text, content_html, attachments_json, extra_json, published_at
       FROM ingest_items
       WHERE source_id=$1 AND external_id = ANY($2::text[]) AND deleted_at IS NULL`,
      [input.sourceId, chunk],
      chunk.length,
    );
    rows.push(...(res.rows as Array<Record<string, Json>>));
  }
  return { items: rows };
}

interface AggregatedCardExt {
  groupKey: string | null;
  badges: Array<Record<string, Json>>;
  callouts: Array<Record<string, Json>>;
  transforms: Array<Record<string, Json>>;
  drawers: Array<Record<string, Json>>;
  actions: Array<Record<string, Json>>;
}

function asObjArray(val: unknown): Array<Record<string, Json>> {
  if (!Array.isArray(val)) return [];
  return val.filter((x): x is Record<string, Json> => Boolean(x && typeof x === 'object' && !Array.isArray(x)));
}

export async function items_list(
  ctx: AppContext,
  input: {
    sourceId: string;
    itemId?: string;
    query?: string;
    enrichStatus?: 'ready' | 'listed' | 'failed' | 'all';
    limit?: number;
    offset?: number;
  },
) {
  const srcRes = await ctx.db.query('SELECT content_kind FROM ingest_sources WHERE source_id=$1', [input.sourceId], 1);
  const kind = String(srcRes.rows[0]?.content_kind ?? 'document');
  const singleItemId = input.itemId?.trim() || '';
  const limit = singleItemId ? 1 : Math.max(1, Math.min(200, Number(input.limit ?? 50)));
  const offset = singleItemId ? 0 : Math.max(0, Number(input.offset ?? 0));
  const statusFilter = input.enrichStatus ?? (singleItemId ? 'all' : 'ready');
  const params: Json[] = [input.sourceId];
  let extraWhere = '';
  if (singleItemId) {
    params.push(singleItemId);
    extraWhere += ` AND item_id = $${params.length}`;
  }
  if (statusFilter !== 'all') {
    params.push(statusFilter);
    extraWhere += ` AND enrich_status = $${params.length}`;
  }
  if (input.query?.trim()) {
    params.push(`%${input.query.trim().toLowerCase()}%`);
    const p = `$${params.length}`;
    extraWhere += ` AND (lower(coalesce(title,'')) LIKE ${p} OR lower(coalesce(content_text,'')) LIKE ${p} OR lower(coalesce(author,'')) LIKE ${p})`;
  }
  const order = kind === 'message'
    ? 'ORDER BY COALESCE(published_at, first_seen_at) ASC, first_seen_at ASC'
    : 'ORDER BY COALESCE(published_at, first_seen_at) DESC, first_seen_at DESC';
  const [res, filteredCntRes, countsRes] = await Promise.all([
    ctx.db.query(
      `SELECT item_id, source_id, external_id, content_kind, enrich_status, enrich_attempts, enrich_error,
              title, author, url, summary, content_text, content_html, attachments_json, extra_json,
              published_at, first_seen_at, last_seen_at
       FROM ingest_items
       WHERE source_id=$1 AND deleted_at IS NULL ${extraWhere}
       ${order}
       OFFSET ${offset}`,
      params,
      limit,
    ),
    ctx.db.query(
      `SELECT count(*)::int AS cnt
       FROM ingest_items
       WHERE source_id=$1 AND deleted_at IS NULL ${extraWhere}`,
      params,
      1,
    ),
    ctx.db.query(
      `SELECT count(*) FILTER (WHERE enrich_status = 'ready')::int AS ready_cnt,
              count(*) FILTER (WHERE enrich_status = 'listed')::int AS listed_cnt,
              count(*) FILTER (WHERE enrich_status = 'failed')::int AS failed_cnt
       FROM ingest_items
       WHERE source_id=$1 AND deleted_at IS NULL`,
      [input.sourceId],
      1,
    ),
  ]);
  const filteredTotal = Number(filteredCntRes.rows[0]?.cnt ?? res.rows.length);
  const statusCounts = {
    ready: Number(countsRes.rows[0]?.ready_cnt ?? 0),
    listed: Number(countsRes.rows[0]?.listed_cnt ?? 0),
    failed: Number(countsRes.rows[0]?.failed_cnt ?? 0),
  };
  const itemIds = res.rows.map((r) => String(r.item_id)).filter(Boolean);
  const itemMetas = res.rows.map((r) => ({
    itemId: String(r.item_id),
    title: String(r.title ?? ''),
    summary: String(r.summary ?? ''),
    contentText: String(r.content_text ?? '').slice(0, 600),
  }));
  const extContribs = itemIds.length > 0
    ? await ctx.extensions
        .blocks('ingest.item_card', {
          itemIds,
          items: itemMetas,
          entityType: 'ingest_item',
          locale: ctx.locale,
        })
        .catch(() => [])
    : [];

  const extByItemId = new Map<string, AggregatedCardExt>();
  const cardConfig: Record<string, Json> = {};
  const ensureExt = (id: string): AggregatedCardExt => {
    let cur = extByItemId.get(id);
    if (!cur) {
      cur = { groupKey: null, badges: [], callouts: [], transforms: [], drawers: [], actions: [] };
      extByItemId.set(id, cur);
    }
    return cur;
  };

  for (const contrib of extContribs) {
    const blkObj = contrib.blocks && typeof contrib.blocks === 'object' && !Array.isArray(contrib.blocks)
      ? (contrib.blocks as Record<string, Json>)
      : null;
    if (blkObj?.meta && typeof blkObj.meta === 'object' && !Array.isArray(blkObj.meta)) {
      Object.assign(cardConfig, blkObj.meta as Record<string, Json>);
    }
    const byId = blkObj?.byItemId && typeof blkObj.byItemId === 'object' && !Array.isArray(blkObj.byItemId)
      ? (blkObj.byItemId as Record<string, Record<string, Json>>)
      : null;
    if (!byId) continue;
    for (const [itemId, fields] of Object.entries(byId)) {
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) continue;
      const cur = ensureExt(itemId);
      if (typeof fields.groupKey === 'string' && fields.groupKey.trim() && !cur.groupKey) {
        cur.groupKey = fields.groupKey.trim();
      }
      cur.badges.push(...asObjArray(fields.badges));
      cur.callouts.push(...asObjArray(fields.callouts));
      cur.transforms.push(...asObjArray(fields.transforms));
      cur.drawers.push(...asObjArray(fields.drawers));
      cur.actions.push(...asObjArray(fields.actions));
    }
  }

  const enrichedRows = res.rows.map((r) => {
    const id = String(r.item_id);
    const cur = extByItemId.get(id) ?? {
      groupKey: null,
      badges: [],
      callouts: [],
      transforms: [],
      drawers: [],
      actions: [],
    };
    const rowTitle = typeof r.title === 'string' ? r.title : null;
    const rowBody = typeof r.content_text === 'string' ? r.content_text : null;
    const extraObj = r.extra_json && typeof r.extra_json === 'object' && !Array.isArray(r.extra_json)
      ? (r.extra_json as Record<string, unknown>)
      : null;
    const viewObj = extraObj?.view && typeof extraObj.view === 'object' && !Array.isArray(extraObj.view)
      ? (extraObj.view as Record<string, unknown>)
      : null;
    const hasViewSections = Array.isArray(viewObj?.sections) && viewObj.sections.length > 0;
    const bodyForDedup = hasViewSections ? null : rowBody;

    const sortedBadges = [...cur.badges].sort((a, b) => Number(b.priority ?? 0) - Number(a.priority ?? 0));
    const validCallouts: Array<Record<string, Json>> = [];
    for (const c of cur.callouts) {
      const hasBullets = Array.isArray(c.bullets) && c.bullets.length > 0;
      const cleanBody =
        typeof c.body === 'string' ? sanitizeDistinctSummary(rowTitle, c.body, bodyForDedup) : null;
      if (!cleanBody && !hasBullets) continue;
      validCallouts.push({ ...c, body: cleanBody ?? '' });
    }
    validCallouts.sort((a, b) => Number(b.priority ?? 0) - Number(a.priority ?? 0));

    const cleanTransforms = cur.transforms.map((tf) => {
      if (typeof tf.summary !== 'string') return tf;
      const tfTitle = typeof tf.title === 'string' ? tf.title : rowTitle;
      const tfBody = hasViewSections
        ? null
        : (typeof tf.body === 'string' ? tf.body : rowBody);
      return {
        ...tf,
        summary: sanitizeDistinctSummary(tfTitle, tf.summary, tfBody),
      };
    });

    const rawSum =
      typeof r.summary === 'string' ? sanitizeDistinctSummary(rowTitle, r.summary, bodyForDedup) : null;
    const firstCalloutBody = typeof validCallouts[0]?.body === 'string' && validCallouts[0].body.trim()
      ? String(validCallouts[0].body).trim()
      : null;

    return {
      ...r,
      raw_summary: rawSum,
      summary: firstCalloutBody || rawSum,
      ext: {
        groupKey: cur.groupKey,
        badges: sortedBadges,
        callouts: validCallouts,
        transforms: cleanTransforms,
        drawers: cur.drawers,
        actions: cur.actions,
      },
    };
  });

  return {
    sourceId: input.sourceId,
    contentKind: kind,
    enrichStatus: statusFilter,
    statusCounts,
    filteredTotal,
    hasMore: offset + res.rows.length < filteredTotal,
    platformLanguage: ctx.language,
    cardConfig,
    items: enrichedRows,
  };
}
