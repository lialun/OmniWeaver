import type { AppContext, Json } from "@omniweaver/sdk";
import type { ClusterGranularity } from "./types.ts";
import { assign } from "./engine.ts";

export async function list_clusters(
  ctx: AppContext,
  input: { scope?: string; minMembers?: number; hours?: number; query?: string; limit?: number } = {},
) {
  const scope = String(input.scope || 'ingest_events').trim();
  const minMembers = Math.max(1, Number(input.minMembers ?? 1));
  const hours = Math.max(1, Math.min(8760, Number(input.hours ?? 168)));
  const limit = Math.max(1, Math.min(200, Number(input.limit ?? 50)));
  const needle = input.query?.trim();

  if (needle) {
    const res = await ctx.db.query(
      `SELECT cluster_id, scope, granularity, canonical_title, canonical_summary, focus_score, canonical_quality,
              lead_entity_type, lead_entity_id, member_count, source_count, entity_tokens, first_seen_at, last_active_at
       FROM clusters
       WHERE scope=$1
         AND member_count >= $2
         AND last_active_at >= now() - ($3::int || ' hours')::interval
         AND (canonical_title ILIKE $4 OR canonical_summary ILIKE $4)
       ORDER BY source_count DESC, member_count DESC, last_active_at DESC`,
      [scope, minMembers, hours, `%${needle}%`],
      limit,
    );
    return { scope, items: res.rows };
  }

  const res = await ctx.db.query(
    `SELECT cluster_id, scope, granularity, canonical_title, canonical_summary, focus_score, canonical_quality,
            lead_entity_type, lead_entity_id, member_count, source_count, entity_tokens, first_seen_at, last_active_at
     FROM clusters
     WHERE scope=$1
       AND member_count >= $2
       AND last_active_at >= now() - ($3::int || ' hours')::interval
     ORDER BY last_active_at DESC`,
    [scope, minMembers, hours],
    limit,
  );
  return { scope, items: res.rows };
}

export async function get_cluster(ctx: AppContext, input: { clusterId: string }) {
  const cluRes = await ctx.db.query(
    `SELECT cluster_id, scope, granularity, canonical_title, canonical_summary, focus_score, canonical_quality,
            lead_entity_type, lead_entity_id, member_count, source_count, source_keys, entity_tokens, facts_json,
            first_seen_at, last_active_at
     FROM clusters WHERE cluster_id=$1`,
    [input.clusterId],
    1,
  );
  const cluster = cluRes.rows[0];
  if (!cluster) throw new Error(ctx.localize({ en: `Cluster not found: ${input.clusterId}`, "zh-CN": `聚类簇不存在: ${input.clusterId}` }));

  const memRes = await ctx.db.query(
    `SELECT m.entity_type, m.entity_id, m.source_key,
            NULLIF(m.source_name, '') AS source_name,
            NULLIF(m.member_title, '') AS raw_title,
            NULLIF(m.member_title, '') AS translated_title,
            m.member_url AS url,
            m.relation, m.related_cluster_id,
            m.similarity, m.match_stage, m.reason, m.published_at
     FROM cluster_members m
     WHERE m.cluster_id=$1
     ORDER BY CASE WHEN m.relation='lead' THEN 0 ELSE 1 END, m.published_at ASC`,
    [input.clusterId],
    100,
  );

  const rows = memRes.rows.map((m) => {
    const rel =
      m.relation === 'lead'
        ? ctx.localize({ en: 'Lead report', 'zh-CN': '首发代表' })
        : m.relation === 'duplicate'
          ? ctx.localize({ en: 'Duplicate', 'zh-CN': '同文转载' })
          : ctx.localize({ en: 'Related', 'zh-CN': '同事件报道' });
    return {
      badge: String(m.source_name || m.source_key || ctx.localize({ en: 'Source', 'zh-CN': '来源' })),
      title: String(m.translated_title || m.raw_title || m.entity_id || ''),
      url: m.url ? String(m.url) : null,
      meta: rel,
      timestamp: m.published_at ?? null,
    };
  });

  return { cluster, members: memRes.rows, rows };
}

export async function lookup_members(
  ctx: AppContext,
  input: { scope?: string; entityType?: string; entityIds: string[] },
) {
  const scope = String(input.scope || 'ingest_events').trim();
  const entityType = String(input.entityType || 'ingest_item').trim();
  const ids = (Array.isArray(input.entityIds) ? input.entityIds : []).map(String).filter(Boolean).slice(0, 200);
  if (!ids.length) return { items: [] };

  const placeholders = ids.map((_, i) => `$${i + 3}`).join(',');
  const res = await ctx.db.query(
    `SELECT m.entity_id, m.cluster_id, m.relation, m.related_cluster_id, m.similarity, m.match_stage, m.reason,
            c.granularity, c.canonical_title, c.lead_entity_id, c.member_count, c.source_count
     FROM cluster_members m
     JOIN clusters c ON c.cluster_id = m.cluster_id
     WHERE m.scope=$1 AND m.entity_type=$2 AND m.entity_id IN (${placeholders})`,
    [scope, entityType, ...ids],
    200,
  );
  return { items: res.rows };
}

export async function run_node(
  ctx: AppContext,
  input: {
    items: Array<Record<string, Json>>;
    config?: Record<string, Json>;
    dryRun?: boolean;
    traceId?: string;
  },
) {
  const items = Array.isArray(input.items) ? input.items : [];
  const cfg = input.config ?? {};
  const dryRun = Boolean(input.dryRun);
  const emitMode: 'all' | 'lead_and_upgrades' | 'lead_only' =
    cfg.emitMode === 'all' || cfg.emitMode === 'lead_and_upgrades' || cfg.emitMode === 'lead_only'
      ? cfg.emitMode
      : cfg.onlyEmitLead === true
        ? 'lead_only'
        : 'lead_and_upgrades';
  const preferLocalJudge = Boolean(cfg.preferLocalJudge);
  const outItems: Array<Record<string, Json>> = [];

  for (const item of items) {
    const entityId = String(item.itemId || item.entityId || '').trim();
    if (!entityId) {
      outItems.push(item);
      continue;
    }
    const inlineTitle = typeof item.title === 'string' ? item.title : undefined;
    const inlineSummary = typeof item.summary === 'string' ? item.summary : undefined;
    const inlineBody =
      typeof item.contentText === 'string'
        ? item.contentText
        : typeof item.content === 'string'
          ? item.content
          : undefined;
    if (
      ('title' in item || 'summary' in item || 'contentText' in item || 'content' in item) &&
      !inlineTitle?.trim() &&
      !inlineSummary?.trim() &&
      !inlineBody?.trim()
    ) {
      outItems.push(item);
      continue;
    }

    const docKind: ClusterGranularity | undefined =
      item.docKind === 'digest' ? 'digest' : item.docKind === 'single_event' ? 'single_event' : undefined;
    const entities = Array.isArray(item.summaryEntities)
      ? item.summaryEntities.map((x) => String(x ?? ''))
      : undefined;

    const assigned = await assign(ctx, {
      scope: typeof cfg.scope === 'string' ? cfg.scope : 'ingest_events',
      entityType: typeof item.entityType === 'string' ? item.entityType : 'ingest_item',
      entityId,
      sourceKey:
        typeof item.sourceId === 'string'
          ? item.sourceId
          : typeof item.sourceKey === 'string'
            ? item.sourceKey
            : undefined,
      sourceName: typeof item.sourceName === 'string' ? item.sourceName : undefined,
      url: typeof item.url === 'string' ? item.url : undefined,
      title: inlineTitle,
      summary: inlineSummary,
      contentText: inlineBody,
      docKind,
      entities,
      publishedAt: typeof item.publishedAt === 'string' ? item.publishedAt : undefined,
      windowHours: typeof cfg.windowHours === 'number' ? cfg.windowHours : 72,
      strictness:
        cfg.strictness === 'strict_dedup' || cfg.strictness === 'broad_topic'
          ? cfg.strictness
          : 'same_event',
      preferLocalJudge,
      dryRun,
      traceId: input.traceId,
    });

    const enriched: Record<string, Json> = {
      ...item,
      clusterId: assigned.clusterId,
      clusterGranularity: assigned.granularity,
      isClusterLead: assigned.isClusterLead,
      isClusterUpgrade: assigned.isClusterUpgrade,
      clusterEmission: assigned.emission,
      clusterRelation: assigned.relation,
      clusterMemberCount: assigned.memberCount,
      clusterSourceCount: assigned.sourceCount,
      clusterMatchStage: assigned.matchStage,
      relatedClusterId: assigned.relatedClusterId,
    };

    const shouldEmit =
      emitMode === 'all' ||
      assigned.isClusterLead ||
      (emitMode === 'lead_and_upgrades' && assigned.isClusterUpgrade);
    if (shouldEmit) {
      outItems.push(enriched);
    }
  }

  return { items: outItems };
}


export async function item_card_blocks(
  ctx: AppContext,
  input: { itemIds?: string[]; scope?: string; entityType?: string } = {},
) {
  const ids = (Array.isArray(input.itemIds) ? input.itemIds : []).map(String).filter(Boolean).slice(0, 200);
  if (!ids.length) return { byItemId: {} };
  const found = await lookup_members(ctx, {
    scope: input.scope || 'ingest_events',
    entityType: input.entityType || 'ingest_item',
    entityIds: ids,
  });
  const byItemId: Record<string, Record<string, Json>> = {};
  for (const c of found.items) {
    const id = String(c.entity_id);
    byItemId[id] = {
      groupKey: String(c.cluster_id),
      drawers: [
        {
          id: `cluster_${String(c.cluster_id)}`,
          tone: 'ai',
          count: Number(c.member_count ?? 1),
          subCount: Number(c.source_count ?? 1),
          minCount: 2,
          labelTemplate: {
            en: '🔗 {count} reports (from {subCount} sources)',
            'zh-CN': '🔗 同事件共 {count} 篇报道（来自 {subCount} 个来源）',
          },
          detailAction: {
            action: 'op_cluster.get_cluster',
            input: { clusterId: c.cluster_id },
          },
        },
      ],
    };
  }
  return { byItemId };
}

export async function ai_consumer_meta(ctx: AppContext) {
  return {
    consumers: [
      {
        key: 'op_cluster',
        title: ctx.localize({ en: 'Cross-Source Incremental Event Clustering', 'zh-CN': '跨源增量事件聚类' }),
        description: ctx.localize({
          en: 'Grey-zone semantic verification and canonical headline extraction across multi-source events',
          'zh-CN': '多源新闻事件的灰区语义复核与代表性聚类标题提炼',
        }),
        defaultTier: 'fast',
        group: 'system',
        order: 30,
      },
    ],
  };
}
