import type { AppContext, Json } from "@omniweaver/sdk";
import { complete, model_info } from "@omniweaver/apps/agent";
import type { DocKind, EnrichRecord, SummaryOutcome, TagsOutcome, TranslationOutcome } from "./types.ts";
import {
  detectLanguageLocal,
  estimateReadingSeconds,
  hasMultiItemListStructure,
  isMechanicalPrefixSlice,
  languageLabel,
  looksLikeUnnumberedDigest,
  normalizeLangCode,
  resolveTargetLang,
  sha256,
} from "./language.ts";

interface ModelWindowInfo {
  configured: boolean;
  modelId: string | null;
  contextTokens: number;
  maxOutputTokens: number;
}

async function queryFastModelWindow(ctx: AppContext): Promise<ModelWindowInfo> {
  try {
    const info = await model_info(ctx, { tier: 'fast', callerModule: 'op_enrich' });
    if (info && info.configured === false) {
      return { configured: false, modelId: null, contextTokens: 0, maxOutputTokens: 0 };
    }
    return {
      configured: true,
      modelId: info?.modelId ?? null,
      contextTokens: Number(info?.contextTokens || 128_000),
      maxOutputTokens: Number(info?.maxOutputTokens || 16_384),
    };
  } catch {
    return { configured: false, modelId: null, contextTokens: 0, maxOutputTokens: 0 };
  }
}

function computeAdaptiveBudgets(
  win: ModelWindowInfo,
  userMaxChars?: number,
  userChunkChars?: number,
): { maxTotalChars: number; chunkChars: number; summaryClipChars: number } {
  const ctxTokens = Math.max(8_000, win.contextTokens || 128_000);
  const outTokens = Math.max(2_048, win.maxOutputTokens || 16_384);

  const autoChunkChars = Math.max(2_500, Math.min(16_000, Math.floor(outTokens * 0.58)));
  const chunkChars =
    typeof userChunkChars === 'number' && userChunkChars >= 1_000
      ? Math.min(40_000, Math.round(userChunkChars))
      : autoChunkChars;

  const autoMaxTotal = Math.max(chunkChars * 2, Math.min(160_000, ctxTokens * 2));
  const maxTotalChars =
    typeof userMaxChars === 'number' && userMaxChars > 0
      ? Math.max(400, Math.min(300_000, Math.round(userMaxChars)))
      : autoMaxTotal;

  const summaryClipChars = Math.max(8_000, Math.min(180_000, Math.floor(ctxTokens * 0.6 * 1.5)));
  return { maxTotalChars, chunkChars, summaryClipChars };
}

function boundTotalText(
  original: { title: string; summary: string; content: string },
  maxTotalChars: number,
) {
  const fields = ['title', 'summary', 'content'] as const;
  const sourceChars = fields.reduce((acc, f) => acc + Array.from(original[f]).length, 0);
  let remaining = maxTotalChars;
  const selected = { title: '', summary: '', content: '' };

  for (const field of fields) {
    const chars = Array.from(original[field]);
    if (!chars.length || remaining <= 0) {
      selected[field] = '';
      continue;
    }
    let part = chars.slice(0, remaining).join('');
    if (chars.length > remaining && part.length > 120) {
      let cut = part.lastIndexOf('\n\n');
      for (const m of part.matchAll(/[.!?。！？](?:\s|$)/gu)) {
        if (m.index !== undefined) cut = Math.max(cut, m.index + 1);
      }
      if (cut >= part.length * 0.85) {
        part = part.slice(0, cut);
      }
    }
    selected[field] = part.trim();
    remaining -= Array.from(selected[field]).length;
  }

  const includedChars = fields.reduce((acc, f) => acc + Array.from(selected[f]).length, 0);
  return {
    text: selected,
    sourceChars,
    includedChars,
    truncated: includedChars < sourceChars,
  };
}

function splitMarkdownIntoChunks(content: string, chunkChars: number): string[] {
  const totalLen = Array.from(content).length;
  if (totalLen <= chunkChars) return [content];

  const lines = content.split('\n');
  const blocks: string[] = [];
  let curBlock: string[] = [];
  let inFence = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    }
    curBlock.push(line);
    if (!inFence && line.trim() === '' && curBlock.length > 0) {
      blocks.push(curBlock.join('\n'));
      curBlock = [];
    }
  }
  if (curBlock.length > 0) blocks.push(curBlock.join('\n'));

  const chunks: string[] = [];
  let acc = '';
  for (const blk of blocks) {
    const blkLen = Array.from(blk).length;
    const accLen = Array.from(acc).length;
    if (acc && accLen + blkLen > chunkChars) {
      chunks.push(acc.trim());
      acc = '';
    }
    if (blkLen > chunkChars) {
      if (acc.trim()) {
        chunks.push(acc.trim());
        acc = '';
      }
      const chars = Array.from(blk);
      for (let i = 0; i < chars.length; i += chunkChars) {
        chunks.push(chars.slice(i, i + chunkChars).join('').trim());
      }
    } else {
      acc += (acc ? '\n' : '') + blk;
    }
  }
  if (acc.trim()) chunks.push(acc.trim());
  return chunks.filter(Boolean);
}

function smartClipForWindow(content: string, maxChars: number): string {
  const chars = Array.from(content);
  if (chars.length <= maxChars) return content;
  const headLen = Math.floor(maxChars * 0.65);
  const midLen = Math.floor(maxChars * 0.15);
  const tailLen = maxChars - headLen - midLen;
  const midStart = Math.floor((chars.length - midLen) / 2);
  return [
    chars.slice(0, headLen).join(''),
    '\n\n[...]\n\n',
    chars.slice(midStart, midStart + midLen).join(''),
    '\n\n[...]\n\n',
    chars.slice(chars.length - tailLen).join(''),
  ].join('');
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const sub = JSON.parse(trimmed.slice(start, end + 1));
        if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
          return sub as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function isTranslationOutputValid(
  targetLang: string,
  source: { title: string; summary: string; content: string },
  out: { title: string; summary: string; content: string },
): boolean {
  const combinedSource = `${source.title}\n${source.summary}\n${source.content}`.trim();
  const combinedOut = `${out.title}\n${out.summary}\n${out.content}`.trim();
  if (!combinedOut) return false;
  if (source.title.trim() && !out.title.trim()) return false;
  if (source.content.trim() && Array.from(source.content.trim()).length >= 20 && !out.content.trim()) {
    return false;
  }
  if (targetLang === 'zh' || targetLang === 'zh-tw') {
    const latinWords = combinedSource.match(/[A-Za-z]{2,}/g)?.length ?? 0;
    const hanOut = combinedOut.match(/\p{Script=Han}/gu)?.length ?? 0;
    if (latinWords >= 8 && hanOut < 2) return false;
  } else if (targetLang === 'en') {
    const hanIn = combinedSource.match(/\p{Script=Han}/gu)?.length ?? 0;
    const latinOut = combinedOut.match(/[A-Za-z]{2,}/g)?.length ?? 0;
    if (hanIn >= 8 && latinOut < 2) return false;
  }
  return true;
}

function normalizeTagList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = String(item ?? '')
      .replace(/^[#＃]+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || Array.from(clean).length > 32) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

async function persistTranslationRow(
  ctx: AppContext,
  entityType: string,
  entityId: string | null,
  sourceHash: string,
  tr: TranslationOutcome,
  dryRun: boolean,
) {
  if (dryRun || !entityId || !tr.enabled) return;
  // Do not persist transient unconfigured skips so configuring an LLM later immediately enriches new/retried items cleanly
  if (tr.skipReason === 'llm_unconfigured') return;
  await ctx.db.exec(
    `INSERT INTO translations(
       entity_type, entity_id, target_lang, source_lang, source_hash, status, skip_reason,
       title, summary, content, content_format, truncated, source_chars, included_chars, model_id, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,clock_timestamp())
     ON CONFLICT (entity_type, entity_id, target_lang) DO UPDATE SET
       source_lang=EXCLUDED.source_lang,
       source_hash=EXCLUDED.source_hash,
       status=EXCLUDED.status,
       skip_reason=EXCLUDED.skip_reason,
       title=EXCLUDED.title,
       summary=EXCLUDED.summary,
       content=EXCLUDED.content,
       content_format=EXCLUDED.content_format,
       truncated=EXCLUDED.truncated,
       source_chars=EXCLUDED.source_chars,
       included_chars=EXCLUDED.included_chars,
       model_id=EXCLUDED.model_id,
       updated_at=clock_timestamp()`,
    [
      entityType,
      entityId,
      tr.targetLang,
      tr.sourceLang,
      sourceHash,
      tr.status,
      tr.skipReason,
      tr.title,
      tr.summary,
      tr.content,
      tr.contentFormat,
      tr.truncated,
      tr.sourceChars,
      tr.includedChars,
      tr.modelId,
    ],
  );
}

async function persistSummaryRow(
  ctx: AppContext,
  entityType: string,
  entityId: string | null,
  targetLang: string,
  sourceHash: string,
  sum: SummaryOutcome,
  dryRun: boolean,
) {
  if (dryRun || !entityId || !sum.enabled) return;
  if (sum.skipReason === 'llm_unconfigured') return;
  await ctx.db.exec(
    `INSERT INTO summaries(
       entity_type, entity_id, target_lang, source_hash, status, doc_kind,
       summary, key_points_json, entities_json, model_id, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,clock_timestamp())
     ON CONFLICT (entity_type, entity_id, target_lang) DO UPDATE SET
       source_hash=EXCLUDED.source_hash,
       status=EXCLUDED.status,
       doc_kind=EXCLUDED.doc_kind,
       summary=EXCLUDED.summary,
       key_points_json=EXCLUDED.key_points_json,
       entities_json=EXCLUDED.entities_json,
       model_id=EXCLUDED.model_id,
       updated_at=clock_timestamp()`,
    [
      entityType,
      entityId,
      targetLang,
      sourceHash,
      sum.status,
      sum.docKind,
      sum.summary,
      JSON.stringify(sum.keyPoints),
      JSON.stringify(sum.entities),
      sum.modelId,
    ],
  );
}

async function persistTagsRow(
  ctx: AppContext,
  entityType: string,
  entityId: string | null,
  targetLang: string,
  sourceHash: string,
  tg: TagsOutcome,
  dryRun: boolean,
) {
  if (dryRun || !entityId || !tg.enabled) return;
  if (tg.skipReason === 'llm_unconfigured') return;
  await ctx.db.exec(
    `INSERT INTO entity_tags(
       entity_type, entity_id, target_lang, source_hash, status, tags, category, model_id, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6::text[],$7,$8,clock_timestamp())
     ON CONFLICT (entity_type, entity_id, target_lang) DO UPDATE SET
       source_hash=EXCLUDED.source_hash,
       status=EXCLUDED.status,
       tags=EXCLUDED.tags,
       category=EXCLUDED.category,
       model_id=EXCLUDED.model_id,
       updated_at=clock_timestamp()`,
    [entityType, entityId, targetLang, sourceHash, tg.status, tg.tags, tg.category, tg.modelId],
  );
}

export async function enrich(
  ctx: AppContext,
  input: {
    entityType?: string;
    entityId?: string;
    title?: string;
    summary?: string;
    content?: string;
    contentFormat?: 'markdown' | 'text';
    targetLang?: string;
    enableTranslate?: boolean;
    enableSummarize?: boolean;
    enableTags?: boolean;
    alwaysExtractSummary?: boolean;
    alwaysExtractTags?: boolean;
    shortTextMaxReadSeconds?: number;
    maxChars?: number;
    chunkChars?: number;
    minChars?: number;
    force?: boolean;
    dryRun?: boolean;
    traceId?: string;
  } = {},
): Promise<EnrichRecord> {
  const entityType = String(input.entityType || 'ingest_item').trim();
  const entityId = input.entityId ? String(input.entityId).trim() : null;
  const targetLang = resolveTargetLang(ctx, input.targetLang);
  const enableTranslate = input.enableTranslate !== false;
  const enableSummarize = input.enableSummarize !== false;
  const enableTags = input.enableTags !== false;
  const alwaysExtractSummary = Boolean(input.alwaysExtractSummary);
  const alwaysExtractTags = Boolean(input.alwaysExtractTags);
  const rawThreshold = input.shortTextMaxReadSeconds;
  const shortTextMaxReadSeconds =
    typeof rawThreshold === 'number' && Number.isFinite(rawThreshold)
      ? Math.max(0, Math.min(600, Math.trunc(rawThreshold)))
      : 60;
  const minChars = Math.max(4, Math.min(500, Number(input.minChars ?? 10)));
  const contentFormat: 'markdown' | 'text' = input.contentFormat === 'text' ? 'text' : 'markdown';
  const dryRun = Boolean(input.dryRun);
  const force = Boolean(input.force);

  let rawTitle = String(input.title ?? '').trim();
  let rawSummary = String(input.summary ?? '').trim();
  let rawContent = String(input.content ?? '').trim();

  const baseHash = sha256(JSON.stringify([rawTitle, rawSummary, rawContent]));
  const sumHash =
    alwaysExtractSummary || shortTextMaxReadSeconds !== 60
      ? sha256(JSON.stringify([rawTitle, rawSummary, rawContent, alwaysExtractSummary, shortTextMaxReadSeconds]))
      : baseHash;

  const combined = [rawTitle, rawSummary, rawContent].filter(Boolean).join('\n');
  const detected = detectLanguageLocal(combined);
  const totalSourceChars =
    Array.from(rawTitle).length + Array.from(rawSummary).length + Array.from(rawContent).length;

  let trOut: TranslationOutcome | null = !enableTranslate
    ? {
        enabled: false,
        status: 'skipped',
        skipReason: 'disabled',
        sourceLang: detected.lang,
        targetLang,
        title: null,
        summary: null,
        content: null,
        contentFormat,
        truncated: false,
        sourceChars: totalSourceChars,
        includedChars: 0,
        chunksUsed: 0,
        modelId: null,
        cached: false,
      }
    : null;

  let sumOut: SummaryOutcome | null = !enableSummarize
    ? {
        enabled: false,
        status: 'skipped',
        skipReason: 'disabled',
        docKind: hasMultiItemListStructure(rawContent) ? 'digest' : 'single_event',
        summary: rawSummary || null,
        keyPoints: [],
        entities: [],
        modelId: null,
        cached: false,
      }
    : null;

  let tagOut: TagsOutcome | null = !enableTags
    ? {
        enabled: false,
        status: 'skipped',
        skipReason: 'disabled',
        category: '',
        tags: [],
        modelId: null,
        cached: false,
      }
    : null;

  // 1. Check DB caches for enabled capabilities
  if (!force) {
    const [trCache, sumCache, tagCache] = await Promise.all([
      !trOut
        ? (async () => {
            if (entityId) {
              const exact = await ctx.db.query(
                `SELECT * FROM translations
                 WHERE entity_type=$1 AND entity_id=$2 AND target_lang=$3 AND source_hash=$4 AND status IN ('translated','skipped')`,
                [entityType, entityId, targetLang, baseHash],
                1,
              );
              if (exact.rows[0]) return { row: exact.rows[0], persistCopy: false };
            }
            const byHash = await ctx.db.query(
              `SELECT * FROM translations
               WHERE source_hash=$1 AND target_lang=$2 AND status='translated'
               ORDER BY updated_at DESC`,
              [baseHash, targetLang],
              1,
            );
            return byHash.rows[0] ? { row: byHash.rows[0], persistCopy: true } : null;
          })()
        : Promise.resolve(null),
      !sumOut
        ? (async () => {
            if (entityId) {
              const exact = await ctx.db.query(
                `SELECT * FROM summaries
                 WHERE entity_type=$1 AND entity_id=$2 AND target_lang=$3 AND source_hash=$4 AND status IN ('extracted','skipped')`,
                [entityType, entityId, targetLang, sumHash],
                1,
              );
              if (exact.rows[0]) return { row: exact.rows[0], persistCopy: false };
            }
            const byHash = await ctx.db.query(
              `SELECT * FROM summaries
               WHERE source_hash=$1 AND target_lang=$2 AND status='extracted'
               ORDER BY updated_at DESC`,
              [sumHash, targetLang],
              1,
            );
            return byHash.rows[0] ? { row: byHash.rows[0], persistCopy: true } : null;
          })()
        : Promise.resolve(null),
      !tagOut
        ? (async () => {
            if (entityId) {
              const exact = await ctx.db.query(
                `SELECT * FROM entity_tags
                 WHERE entity_type=$1 AND entity_id=$2 AND target_lang=$3 AND source_hash=$4 AND status IN ('extracted','skipped')`,
                [entityType, entityId, targetLang, baseHash],
                1,
              );
              if (exact.rows[0]) return { row: exact.rows[0], persistCopy: false };
            }
            const byHash = await ctx.db.query(
              `SELECT * FROM entity_tags
               WHERE source_hash=$1 AND target_lang=$2 AND status='extracted'
               ORDER BY updated_at DESC`,
              [baseHash, targetLang],
              1,
            );
            return byHash.rows[0] ? { row: byHash.rows[0], persistCopy: true } : null;
          })()
        : Promise.resolve(null),
    ]);

    if (trCache) {
      const hit = trCache.row;
      trOut = {
        enabled: true,
        status: String(hit.status) as 'translated' | 'skipped',
        skipReason: hit.skip_reason ? String(hit.skip_reason) : null,
        sourceLang: String(hit.source_lang || detected.lang),
        targetLang,
        title: hit.title ? String(hit.title) : null,
        summary: hit.summary ? String(hit.summary) : null,
        content: hit.content ? String(hit.content) : null,
        contentFormat: hit.content_format === 'text' ? 'text' : 'markdown',
        truncated: Boolean(hit.truncated),
        sourceChars: Number(hit.source_chars ?? totalSourceChars),
        includedChars: Number(hit.included_chars ?? 0),
        chunksUsed: 0,
        modelId: hit.model_id ? String(hit.model_id) : null,
        cached: true,
      };
      if (trCache.persistCopy) {
        await persistTranslationRow(ctx, entityType, entityId, baseHash, trOut, dryRun);
      }
    }

    if (sumCache) {
      const hit = sumCache.row;
      sumOut = {
        enabled: true,
        status: String(hit.status) as 'extracted' | 'skipped',
        skipReason: null,
        docKind: hit.doc_kind === 'digest' ? 'digest' : 'single_event',
        summary: hit.status === 'extracted' && hit.summary ? String(hit.summary) : null,
        keyPoints: Array.isArray(hit.key_points_json) ? (hit.key_points_json as string[]) : [],
        entities: Array.isArray(hit.entities_json) ? (hit.entities_json as string[]) : [],
        modelId: hit.model_id ? String(hit.model_id) : null,
        cached: true,
      };
      if (sumCache.persistCopy) {
        await persistSummaryRow(ctx, entityType, entityId, targetLang, sumHash, sumOut, dryRun);
      }
    }

    if (tagCache) {
      const hit = tagCache.row;
      tagOut = {
        enabled: true,
        status: String(hit.status) as 'extracted' | 'skipped',
        skipReason: null,
        category: hit.category ? String(hit.category) : '',
        tags: Array.isArray(hit.tags) ? (hit.tags as string[]) : [],
        modelId: hit.model_id ? String(hit.model_id) : null,
        cached: true,
      };
      if (tagCache.persistCopy) {
        await persistTagsRow(ctx, entityType, entityId, targetLang, baseHash, tagOut, dryRun);
      }
    }
  }

  // 2. Zero-Token Local Pre-Checks (Language, Short-Flash & Genuine Native Target-Language Summary)
  const looksMultiList = hasMultiItemListStructure(rawContent);
  const looksUnnumberedRoundup = !looksMultiList && looksLikeUnnumberedDigest(rawTitle, rawContent);

  if (!combined.trim() || detected.meaningfulChars < minChars) {
    const reason = !combined.trim() ? 'no_text' : 'too_short';
    if (!trOut) {
      trOut = {
        enabled: true,
        status: 'skipped',
        skipReason: reason,
        sourceLang: detected.lang,
        targetLang,
        title: null,
        summary: null,
        content: null,
        contentFormat,
        truncated: false,
        sourceChars: totalSourceChars,
        includedChars: 0,
        chunksUsed: 0,
        modelId: null,
        cached: false,
      };
      await persistTranslationRow(ctx, entityType, entityId, baseHash, trOut, dryRun);
    }
    if (!sumOut) {
      sumOut = {
        enabled: true,
        status: 'skipped',
        skipReason: reason,
        docKind: 'single_event',
        summary: rawSummary || null,
        keyPoints: [],
        entities: [],
        modelId: null,
        cached: false,
      };
      await persistSummaryRow(ctx, entityType, entityId, targetLang, sumHash, sumOut, dryRun);
    }
    if (!tagOut) {
      tagOut = {
        enabled: true,
        status: 'skipped',
        skipReason: reason,
        category: '',
        tags: [],
        modelId: null,
        cached: false,
      };
      await persistTagsRow(ctx, entityType, entityId, targetLang, baseHash, tagOut, dryRun);
    }
    return {
      entityType,
      entityId,
      sourceLang: trOut.sourceLang,
      targetLang,
      llmCallsUsed: 0,
      modelId: null,
      translation: trOut,
      summary: sumOut,
      tags: tagOut,
    };
  }

  // Same-language 0-Token translation shortcut
  if (!trOut && detected.lang === targetLang && detected.confidence === 'high') {
    trOut = {
      enabled: true,
      status: 'skipped',
      skipReason: 'same_language',
      sourceLang: detected.lang,
      targetLang,
      title: null,
      summary: null,
      content: null,
      contentFormat,
      truncated: false,
      sourceChars: totalSourceChars,
      includedChars: 0,
      chunksUsed: 0,
      modelId: null,
      cached: false,
    };
    await persistTranslationRow(ctx, entityType, entityId, baseHash, trOut, dryRun);
  }

  const needTranslate = !trOut;

  // Zero-Token short-text & native-summary skip (reading-time threshold, language-agnostic, NEVER copies body text!)
  const bodyReadSeconds = estimateReadingSeconds(rawContent || rawSummary);
  const rawSummaryReadSeconds = estimateReadingSeconds(rawSummary);
  const hasGenuineNativeSummary =
    Boolean(rawSummary) &&
    rawSummaryReadSeconds >= 2.2 &&
    rawSummaryReadSeconds <= 90 &&
    !isMechanicalPrefixSlice(rawSummary, rawContent);

  if (!sumOut && !alwaysExtractSummary && !looksMultiList && !looksUnnumberedRoundup) {
    if (shortTextMaxReadSeconds > 0 && bodyReadSeconds > 0 && bodyReadSeconds <= shortTextMaxReadSeconds) {
      sumOut = {
        enabled: true,
        status: 'skipped',
        skipReason: 'short_text',
        docKind: 'single_event',
        summary: null,
        keyPoints: [],
        entities: [],
        modelId: null,
        cached: false,
      };
      await persistSummaryRow(ctx, entityType, entityId, targetLang, sumHash, sumOut, dryRun);
    } else if (hasGenuineNativeSummary) {
      sumOut = {
        enabled: true,
        status: 'skipped',
        skipReason: 'native_summary_exists',
        docKind: 'single_event',
        summary: null,
        keyPoints: [],
        entities: [],
        modelId: null,
        cached: false,
      };
      await persistSummaryRow(ctx, entityType, entityId, targetLang, sumHash, sumOut, dryRun);
    }
  }

  const needSummarize = !sumOut;

  // Piggyback-only tags policy: when both translation and summary are already satisfied locally (0-Token),
  // do not fire a standalone LLM request solely for tags unless force=true or alwaysExtractTags=true
  if (!tagOut && !needTranslate && !needSummarize && !force && !alwaysExtractTags) {
    tagOut = {
      enabled: true,
      status: 'skipped',
      skipReason: 'piggyback_only',
      category: '',
      tags: [],
      modelId: null,
      cached: false,
    };
  }

  const needTags = !tagOut;

  // 3. All active capabilities satisfied via cache or 0-Token local fast-path -> 0 LLM calls!
  if (!needTranslate && !needSummarize && !needTags) {
    return {
      entityType,
      entityId,
      sourceLang: trOut!.sourceLang,
      targetLang,
      llmCallsUsed: 0,
      modelId: trOut!.modelId || sumOut!.modelId || tagOut!.modelId || null,
      translation: trOut!,
      summary: sumOut!,
      tags: tagOut!,
    };
  }

  // 4. Check LLM availability before invoking agent.complete (graceful skip on zero-LLM deployments)
  const modelWin = await queryFastModelWindow(ctx);
  if (!modelWin.configured) {
    const fallbackDocKind: DocKind = looksMultiList || looksUnnumberedRoundup ? 'digest' : 'single_event';
    if (!trOut) {
      trOut = {
        enabled: true,
        status: 'skipped',
        skipReason: 'llm_unconfigured',
        sourceLang: detected.lang,
        targetLang,
        title: null,
        summary: null,
        content: null,
        contentFormat,
        truncated: false,
        sourceChars: totalSourceChars,
        includedChars: 0,
        chunksUsed: 0,
        modelId: null,
        cached: false,
      };
    }
    if (!sumOut) {
      sumOut = {
        enabled: true,
        status: 'skipped',
        skipReason: 'llm_unconfigured',
        docKind: fallbackDocKind,
        summary: hasGenuineNativeSummary ? rawSummary : null,
        keyPoints: [],
        entities: [],
        modelId: null,
        cached: false,
      };
    }
    if (!tagOut) {
      tagOut = {
        enabled: true,
        status: 'skipped',
        skipReason: 'llm_unconfigured',
        category: '',
        tags: [],
        modelId: null,
        cached: false,
      };
    }
    return {
      entityType,
      entityId,
      sourceLang: trOut.sourceLang,
      targetLang,
      llmCallsUsed: 0,
      modelId: null,
      translation: trOut,
      summary: sumOut,
      tags: tagOut,
    };
  }

  // 5. Build Unified Single-Call Prompt requesting ONLY the unfulfilled tasks
  const budgets = computeAdaptiveBudgets(modelWin, input.maxChars, input.chunkChars);
  const langName = languageLabel(targetLang);
  const bounded = boundTotalText(
    { title: rawTitle, summary: rawSummary, content: rawContent },
    budgets.maxTotalChars,
  );

  const contentChunks =
    needTranslate && bounded.text.content
      ? splitMarkdownIntoChunks(bounded.text.content, budgets.chunkChars)
      : [''];
  const firstChunk = contentChunks[0] ?? '';

  const promptSections: string[] = [
    `You are a high-precision multilingual content understanding and enrichment engine. Target output locale: ${langName} (code "${targetLang}").`,
    'Complete only the requested tasks in a SINGLE strictly valid JSON response with no prose outside the JSON object:',
    '1. Language detection: identify the primary ISO language code of the input and set "sourceLang" (e.g. "en", "ja", "ko", "fr", "de", "es", "ru", "zh").',
  ];

  const schemaFields: string[] = ['"sourceLang":"..."'];

  if (needTranslate) {
    promptSections.push(
      `2. Faithful translation: set boolean "sameLanguage" indicating whether the input is already in "${targetLang}":`,
      `   - If sameLanguage=true, set "translatedTitle", "translatedSummary", and "translatedContent" to "" (never echo original text).`,
      `   - If sameLanguage=false, translate title into ${langName} ("translatedTitle") and content faithfully into ${langName} ("translatedContent"), preserving Markdown headings, lists, links, paragraphs, and code blocks (do not translate code blocks, URLs, tickers, model IDs, or numeric values).`,
      rawSummary
        ? `   - Translate the provided source summary faithfully into ${langName} ("translatedSummary").`
        : '   - No source summary was provided; set "translatedSummary" to "" (never fabricate a source summary).',
    );
    schemaFields.push(
      '"sameLanguage":false',
      '"translatedTitle":"..."',
      '"translatedSummary":"..."',
      '"translatedContent":"..."',
    );
  }

  if (needSummarize) {
    promptSections.push(
      `3. Event granularity & factual summary (all output fields MUST be in ${langName}):`,
      '   - "docKind": "single_event" for one specific event/release/update; "digest" for multi-topic roundups or compilations of unrelated stories.',
      `   - "summaryText": dense, clickbait-free factual summary in ${langName} (who + what happened + key numbers/outcome, ~40–90 words or 80–180 CJK chars; no meta-intros like "This article discusses").`,
      `   - "keyPoints": 2–4 concise key takeaways in ${langName}.`,
      '   - "entities": 2–8 canonical proper-noun entities, product models, or numeric anchors.',
    );
    schemaFields.push(
      '"docKind":"single_event"|"digest"',
      '"summaryText":"..."',
      '"keyPoints":["..."]',
      '"entities":["..."]',
    );
  }

  if (needTags) {
    promptSections.push(
      `4. Category & topic tags (strictly in ${langName}):`,
      `   - "category": 1 concise top-level domain label in ${langName} (e.g. AI, Semiconductors, Open Source, Macro Finance, Clean Energy, Biotech, Consumer Tech).`,
      `   - "tags": 3–6 specific, normalized topic or entity tags without "#" in ${langName}.`,
    );
    schemaFields.push('"category":"..."', '"tags":["..."]');
  }

  promptSections.push(`Return ONLY valid JSON: {${schemaFields.join(',')}}`);

  const userPayload: Record<string, unknown> = needTranslate
    ? {
        title: bounded.text.title,
        ...(bounded.text.summary ? { summary: bounded.text.summary } : {}),
        content: firstChunk,
        ...(contentChunks.length > 1 && (needSummarize || needTags)
          ? {
              tailContextForSummaryAndTagsOnly: Array.from(bounded.text.content)
                .slice(-1600)
                .join(''),
            }
          : {}),
      }
    : {
        title: rawTitle,
        ...(hasGenuineNativeSummary ? { existingSummary: rawSummary } : {}),
        content: smartClipForWindow(rawContent || rawSummary, budgets.summaryClipChars),
      };

  let llmCallsUsed = 0;
  try {
    llmCallsUsed += 1;
    const headRes = await complete(ctx, {
      tier: 'fast',
      callerModule: 'op_enrich',
      traceId: input.traceId,
      temperature: 0.1,
      messages: [
        { role: 'system', content: promptSections.join('\n') },
        { role: 'user', content: JSON.stringify(userPayload) },
      ],
    });

    const parsed = parseJsonObject(headRes.content);
    const modelSourceLang =
      normalizeLangCode(typeof parsed?.sourceLang === 'string' ? parsed.sourceLang : '') ||
      detected.lang ||
      'unknown';

    // 5a. Finalize Translation Outcome
    if (needTranslate) {
      if (!parsed) {
        trOut = {
          enabled: true,
          status: 'failed',
          skipReason: 'invalid_output',
          sourceLang: detected.lang,
          targetLang,
          title: null,
          summary: null,
          content: null,
          contentFormat,
          truncated: bounded.truncated,
          sourceChars: bounded.sourceChars,
          includedChars: bounded.includedChars,
          chunksUsed: 1,
          modelId: headRes.modelId,
          cached: false,
        };
      } else if (parsed.sameLanguage === true || modelSourceLang === targetLang) {
        trOut = {
          enabled: true,
          status: 'skipped',
          skipReason: 'same_language',
          sourceLang: targetLang,
          targetLang,
          title: null,
          summary: null,
          content: null,
          contentFormat,
          truncated: false,
          sourceChars: bounded.sourceChars,
          includedChars: 0,
          chunksUsed: 1,
          modelId: headRes.modelId,
          cached: false,
        };
      } else {
        const translatedParts: string[] = [];
        const firstOutContent = String(parsed.translatedContent ?? parsed.content ?? '').trim();
        if (firstOutContent) translatedParts.push(firstOutContent);

        if (contentChunks.length > 1) {
          const contPrompt = [
            `You are a professional multilingual translation engine. Translate this continuation chunk accurately and fluently into ${langName}.`,
            'Preserve all Markdown headings, lists, links, line breaks, and code blocks verbatim (never translate code or URLs). Output ONLY the translated text with no extra commentary.',
          ].join('\n');

          for (let idx = 1; idx < contentChunks.length; idx++) {
            llmCallsUsed += 1;
            const segRes = await complete(ctx, {
              tier: 'fast',
              callerModule: 'op_enrich',
              traceId: input.traceId,
              temperature: 0.1,
              messages: [
                { role: 'system', content: contPrompt },
                { role: 'user', content: contentChunks[idx] },
              ],
            });
            const cleanSeg = String(segRes.content ?? '').trim();
            if (cleanSeg) translatedParts.push(cleanSeg);
          }
        }

        const outTitle = String(parsed.translatedTitle ?? parsed.title ?? '').trim();
        const outSummary = rawSummary
          ? String(parsed.translatedSummary ?? parsed.summary ?? '').trim()
          : '';
        const outContent = translatedParts.join('\n\n').trim();

        if (
          !isTranslationOutputValid(
            targetLang,
            { title: bounded.text.title, summary: bounded.text.summary, content: firstChunk },
            { title: outTitle, summary: outSummary, content: firstOutContent },
          )
        ) {
          trOut = {
            enabled: true,
            status: 'failed',
            skipReason: 'invalid_output',
            sourceLang: modelSourceLang,
            targetLang,
            title: null,
            summary: null,
            content: null,
            contentFormat,
            truncated: bounded.truncated,
            sourceChars: bounded.sourceChars,
            includedChars: bounded.includedChars,
            chunksUsed: contentChunks.length,
            modelId: headRes.modelId,
            cached: false,
          };
        } else {
          trOut = {
            enabled: true,
            status: 'translated',
            skipReason: null,
            sourceLang: modelSourceLang,
            targetLang,
            title: outTitle || null,
            summary: outSummary || null,
            content: outContent || null,
            contentFormat,
            truncated: bounded.truncated,
            sourceChars: bounded.sourceChars,
            includedChars: bounded.includedChars,
            chunksUsed: contentChunks.length,
            modelId: headRes.modelId,
            cached: false,
          };
        }
      }
      await persistTranslationRow(ctx, entityType, entityId, baseHash, trOut, dryRun);
    }

    // 5b. Finalize Summary Outcome
    if (needSummarize) {
      const extractedSummary = String(
        parsed?.summaryText ?? (enableSummarize ? parsed?.translatedSummary : '') ?? '',
      ).trim();
      const docKind: DocKind =
        parsed?.docKind === 'digest'
          ? 'digest'
          : parsed?.docKind === 'single_event'
            ? 'single_event'
            : looksMultiList || looksUnnumberedRoundup
              ? 'digest'
              : 'single_event';
      const keyPoints = Array.isArray(parsed?.keyPoints)
        ? parsed.keyPoints.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 6)
        : [];
      const entities = Array.isArray(parsed?.entities)
        ? parsed.entities.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 12)
        : [];

      if (!parsed || !extractedSummary) {
        sumOut = {
          enabled: true,
          status: 'failed',
          skipReason: 'invalid_output',
          docKind,
          summary: trOut?.summary || (hasGenuineNativeSummary ? rawSummary : null),
          keyPoints: [],
          entities: [],
          modelId: headRes.modelId,
          cached: false,
        };
      } else {
        sumOut = {
          enabled: true,
          status: 'extracted',
          skipReason: null,
          docKind,
          summary: extractedSummary,
          keyPoints,
          entities,
          modelId: headRes.modelId,
          cached: false,
        };
      }
      await persistSummaryRow(ctx, entityType, entityId, targetLang, sumHash, sumOut, dryRun);
    }

    // 5c. Finalize Tags Outcome
    if (needTags) {
      const tags = normalizeTagList(parsed?.tags);
      const category = typeof parsed?.category === 'string' ? parsed.category.trim().slice(0, 32) : '';
      tagOut = {
        enabled: true,
        status: tags.length > 0 || category ? 'extracted' : 'skipped',
        skipReason: tags.length > 0 || category ? null : 'empty_tags',
        category,
        tags,
        modelId: headRes.modelId,
        cached: false,
      };
      await persistTagsRow(ctx, entityType, entityId, targetLang, baseHash, tagOut, dryRun);
    }

    return {
      entityType,
      entityId,
      sourceLang: trOut!.sourceLang || modelSourceLang,
      targetLang,
      llmCallsUsed,
      modelId: headRes.modelId,
      translation: trOut!,
      summary: sumOut!,
      tags: tagOut!,
    };
  } catch {
    if (!trOut) {
      trOut = {
        enabled: true,
        status: 'failed',
        skipReason: 'model_error',
        sourceLang: detected.lang,
        targetLang,
        title: null,
        summary: null,
        content: null,
        contentFormat,
        truncated: bounded.truncated,
        sourceChars: bounded.sourceChars,
        includedChars: bounded.includedChars,
        chunksUsed: 0,
        modelId: null,
        cached: false,
      };
      await persistTranslationRow(ctx, entityType, entityId, baseHash, trOut, dryRun);
    }
    if (!sumOut) {
      sumOut = {
        enabled: true,
        status: 'failed',
        skipReason: 'model_error',
        docKind: looksMultiList || looksUnnumberedRoundup ? 'digest' : 'single_event',
        summary: hasGenuineNativeSummary ? rawSummary : null,
        keyPoints: [],
        entities: [],
        modelId: null,
        cached: false,
      };
      await persistSummaryRow(ctx, entityType, entityId, targetLang, sumHash, sumOut, dryRun);
    }
    if (!tagOut) {
      tagOut = {
        enabled: true,
        status: 'skipped',
        skipReason: 'model_error',
        category: '',
        tags: [],
        modelId: null,
        cached: false,
      };
    }
    return {
      entityType,
      entityId,
      sourceLang: trOut.sourceLang,
      targetLang,
      llmCallsUsed,
      modelId: null,
      translation: trOut,
      summary: sumOut,
      tags: tagOut,
    };
  }
}
