import type { AppContext, Json } from "@omniweaver/sdk";
import { detectLanguageLocal, resolveTargetLang } from "./language.ts";
import { enrich } from "./engine.ts";

export async function get_enrichment(
  ctx: AppContext,
  input: { entityType?: string; entityIds: string[]; targetLang?: string },
) {
  const entityType = String(input.entityType || 'ingest_item').trim();
  const targetLang = resolveTargetLang(ctx, input.targetLang);
  const ids = (Array.isArray(input.entityIds) ? input.entityIds : []).map(String).filter(Boolean).slice(0, 200);
  if (!ids.length) {
    return { targetLang, translations: [], summaries: [], tags: [] };
  }

  const [trRes, sumRes, tagRes] = await Promise.all([
    ctx.db.query(
      `SELECT entity_id, target_lang, source_lang, status, skip_reason, title, summary, content,
              content_format, truncated, source_chars, included_chars, model_id, updated_at
       FROM translations
       WHERE entity_type=$1 AND target_lang=$2 AND entity_id = ANY($3::text[])`,
      [entityType, targetLang, ids],
      200,
    ),
    ctx.db.query(
      `SELECT entity_id, target_lang, status, doc_kind, summary, key_points_json, entities_json, model_id, updated_at
       FROM summaries
       WHERE entity_type=$1 AND target_lang=$2 AND entity_id = ANY($3::text[])`,
      [entityType, targetLang, ids],
      200,
    ),
    ctx.db.query(
      `SELECT entity_id, target_lang, status, category, tags, model_id, updated_at
       FROM entity_tags
       WHERE entity_type=$1 AND target_lang=$2 AND entity_id = ANY($3::text[])`,
      [entityType, targetLang, ids],
      200,
    ),
  ]);

  return {
    targetLang,
    translations: trRes.rows,
    summaries: sumRes.rows,
    tags: tagRes.rows,
  };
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
  const outItems: Array<Record<string, Json>> = [];

  for (const item of items) {
    const entityType = String(item.entityType || 'ingest_item');
    const entityId = String(item.itemId || item.entityId || '').trim() || undefined;
    const hasInline = 'title' in item || 'summary' in item || 'contentText' in item || 'content' in item;
    const origTitle = typeof item.title === 'string' ? item.title : '';
    const origSummary = typeof item.summary === 'string' ? item.summary : '';
    const origContent =
      typeof item.contentText === 'string'
        ? item.contentText
        : typeof item.content === 'string'
          ? item.content
          : '';

    const rec = await enrich(ctx, {
      entityType,
      entityId,
      ...(hasInline ? { title: origTitle, summary: origSummary, content: origContent } : {}),
      targetLang: typeof cfg.targetLang === 'string' ? cfg.targetLang : 'platform',
      enableTranslate: cfg.enableTranslate !== false,
      enableSummarize: cfg.enableSummarize !== false,
      enableTags: cfg.enableTags !== false,
      alwaysExtractSummary: Boolean(cfg.alwaysExtractSummary),
      alwaysExtractTags: Boolean(cfg.alwaysExtractTags),
      shortTextMaxReadSeconds: typeof cfg.shortTextMaxReadSeconds === 'number' ? cfg.shortTextMaxReadSeconds : 60,
      maxChars: typeof cfg.maxChars === 'number' ? cfg.maxChars : 0,
      chunkChars: typeof cfg.chunkChars === 'number' ? cfg.chunkChars : 0,
      minChars: typeof cfg.minChars === 'number' ? cfg.minChars : 10,
      dryRun,
      traceId: input.traceId,
    });

    const tr = rec.translation;
    const sum = rec.summary;
    const tg = rec.tags;
    const isTranslated = tr.status === 'translated';
    const nextSummary =
      (sum.enabled && sum.summary) ||
      (isTranslated && tr.summary) ||
      origSummary ||
      null;

    outItems.push({
      ...item,
      sourceLang: rec.sourceLang,
      targetLang: rec.targetLang,
      enrichLlmCalls: rec.llmCallsUsed,
      translated: isTranslated,
      translationStatus: tr.status,
      translationSkipReason: tr.skipReason,
      translationTruncated: tr.truncated,
      ...(isTranslated && origTitle ? { originalTitle: origTitle } : {}),
      ...(isTranslated && origSummary ? { originalSummary: origSummary } : {}),
      ...(isTranslated && origContent ? { originalContentText: origContent } : {}),
      ...(isTranslated && tr.title ? { title: tr.title } : {}),
      ...(isTranslated && tr.content ? { contentText: tr.content } : {}),
      ...(nextSummary ? { summary: nextSummary } : {}),
      ...(sum.enabled
        ? {
            docKind: sum.docKind,
            summaryStatus: sum.status,
            ...(sum.keyPoints.length ? { summaryKeyPoints: sum.keyPoints } : {}),
            ...(sum.entities.length ? { summaryEntities: sum.entities } : {}),
          }
        : {}),
      ...(tg.enabled
        ? {
            tagsStatus: tg.status,
            ...(tg.category ? { category: tg.category } : {}),
            ...(tg.tags.length ? { tags: tg.tags } : {}),
          }
        : {}),
    });
  }

  return { items: outItems };
}


export async function item_card_blocks(
  ctx: AppContext,
  input: {
    itemIds?: string[];
    items?: Array<{ itemId?: string; title?: string; summary?: string; contentText?: string }>;
    entityType?: string;
    targetLang?: string;
  } = {},
) {
  const ids = (Array.isArray(input.itemIds) ? input.itemIds : []).map(String).filter(Boolean).slice(0, 200);
  if (!ids.length) return { byItemId: {} };
  const entityType = input.entityType || 'ingest_item';
  const enr = await get_enrichment(ctx, {
    entityType,
    entityIds: ids,
    targetLang: input.targetLang,
  });
  const byItemId: Record<string, Record<string, Json>> = {};
  const ensure = (id: string) => {
    if (!byItemId[id]) byItemId[id] = {};
    return byItemId[id];
  };
  const translatedIds = new Set<string>();
  for (const t of enr.translations) {
    if (t.status !== 'translated') continue;
    const id = String(t.entity_id);
    translatedIds.add(id);
    const srcCode = String(t.source_lang || '').trim().toUpperCase();
    ensure(id).transforms = [
      {
        id: 'tr',
        shortLabel: { en: 'Trans', 'zh-CN': '译' },
        bilingual: true,
        defaultActive: true,
        sourceBadge: srcCode
          ? { en: `From ${srcCode}`, 'zh-CN': `译自 ${srcCode}` }
          : { en: 'Translated', 'zh-CN': '译文' },
        ...(t.truncated
          ? { noticeBadge: { en: 'Excerpt translation', 'zh-CN': '节选译文' } }
          : {}),
        title: t.title ?? null,
        summary: t.summary ?? null,
        body: t.content ?? null,
        format: t.content_format === 'text' ? 'text' : 'markdown',
      },
    ];
  }
  for (const s of enr.summaries) {
    if (s.status !== 'extracted') continue;
    const id = String(s.entity_id);
    const sumBody = typeof s.summary === 'string' ? s.summary.trim() : '';
    const bullets = Array.isArray(s.key_points_json)
      ? (s.key_points_json as unknown[]).map((x) => String(x ?? '').trim()).filter(Boolean)
      : [];
    if (!sumBody && !bullets.length) continue;
    ensure(id).callouts = [
      {
        id: 'ai_summary',
        badge: { en: 'AI Summary', 'zh-CN': 'AI 摘要' },
        tone: 'ai',
        body: sumBody,
        bullets,
        priority: 50,
      },
    ];
  }
  for (const tg of enr.tags) {
    if (tg.status !== 'extracted') continue;
    const id = String(tg.entity_id);
    const badges: Array<Record<string, Json>> = [];
    const cat = tg.category ? String(tg.category).trim() : '';
    if (cat) {
      badges.push({
        id: 'category',
        label: cat,
        tone: 'accent',
        priority: 70,
      });
    }
    if (Array.isArray(tg.tags)) {
      for (const [idx, rawT] of tg.tags.entries()) {
        const clean = String(rawT ?? '').trim();
        if (!clean) continue;
        badges.push({
          id: `tag_${idx}`,
          label: clean,
          tone: 'neutral',
          priority: Math.max(10, 40 - idx),
        });
      }
    }
    if (badges.length) {
      ensure(id).badges = badges;
    }
  }
  const targetLang = resolveTargetLang(ctx, input.targetLang);
  if (Array.isArray(input.items)) {
    for (const meta of input.items) {
      const id = String(meta?.itemId || '').trim();
      if (!id || translatedIds.has(id)) continue;
      const sample = `${meta.title || ''}\n${meta.contentText || ''}`.trim();
      const det = detectLanguageLocal(sample);
      if (det.meaningfulChars >= 10 && det.lang !== 'unknown' && det.lang !== targetLang) {
        const slot = ensure(id);
        slot.actions = [
          {
            id: 'translate',
            label: { en: '🌐 Translate', 'zh-CN': '🌐 翻译' },
            pendingLabel: { en: 'Translating…', 'zh-CN': '翻译中…' },
            primary: true,
            action: 'op_enrich.enrich',
            input: {
              entityType,
              entityId: id,
              title: String(meta.title || ''),
              summary: String(meta.summary || ''),
              content: String(meta.contentText || ''),
              force: true,
            },
            reload: 'item',
          },
        ];
      }
    }
  }
  return { byItemId };
}



export async function ai_consumer_meta(ctx: AppContext) {
  return {
    consumers: [
      {
        key: 'op_enrich',
        title: ctx.localize({ en: 'AI Translation & Content Enrichment', 'zh-CN': '智能翻译与内容概要' }),
        description: ctx.localize({
          en: 'Background multilingual translation, executive summary & key-point extraction, and topic tagging',
          'zh-CN': '后台自动翻译外文内容、提炼核心概要与提取主题标签',
        }),
        defaultTier: 'fast',
        group: 'system',
        order: 20,
      },
    ],
  };
}
