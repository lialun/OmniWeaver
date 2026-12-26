import { createHash } from "node:crypto";
import type { AppContext } from "@omniweaver/sdk";
import { model_info } from "@omniweaver/apps/agent";
import {
  clamp,
  DEFAULT_QWEN_CALIBRATION,
  type ClusterGranularity,
  type EmbeddingCalibration,
  type ThresholdProfile,
} from "./types.ts";

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });

// 32 deterministic odd multipliers & additive constants for 32-Hash MinHash (8 bands x 4 hashes)
const MINHASH_SEEDS: ReadonlyArray<readonly [number, number]> = Array.from({ length: 32 }, (_, k) => [
  (Math.imul(k + 1, 0x9e3779b1) | 1) >>> 0,
  Math.imul(k + 7, 0x85ebca6b) >>> 0,
]);

// Compact Latin-script function-word signatures so cross-Latin pairs (e.g. EN <-> FR / DE / ES) are recognized as cross-lingual
const LATIN_FUNCTION_SETS: ReadonlyArray<{ lang: string; words: ReadonlySet<string> }> = [
  { lang: 'en', words: new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'are', 'was', 'will', 'its', 'over', 'into']) },
  { lang: 'fr', words: new Set(['les', 'des', 'une', 'dans', 'pour', 'sur', 'avec', 'plus', 'sont', 'aux', 'cette', 'mais', 'depuis']) },
  { lang: 'de', words: new Set(['der', 'die', 'das', 'und', 'den', 'von', 'mit', 'auf', 'für', 'nicht', 'ist', 'werden', 'nach', 'wird']) },
  { lang: 'es', words: new Set(['los', 'las', 'del', 'por', 'con', 'una', 'para', 'como', 'más', 'pero', 'sobre', 'entre', 'desde']) },
  { lang: 'pt', words: new Set(['para', 'com', 'uma', 'dos', 'das', 'não', 'mais', 'como', 'foi', 'são', 'pelo', 'pela', 'após']) },
  { lang: 'it', words: new Set(['che', 'per', 'con', 'una', 'della', 'delle', 'gli', 'sono', 'nella', 'più', 'questo', 'dopo']) },
  { lang: 'nl', words: new Set(['het', 'een', 'van', 'dat', 'met', 'voor', 'zijn', 'niet', 'wordt', 'door', 'naar', 'deze']) },
  { lang: 'pl', words: new Set(['nie', 'się', 'jest', 'dla', 'oraz', 'przez', 'tylko', 'który', 'tego', 'będzie']) },
  { lang: 'tr', words: new Set(['bir', 'için', 'ile', 'olan', 'olarak', 'gibi', 'daha', 'çok', 'sonra', 'tarafından']) },
  { lang: 'vi', words: new Set(['của', 'và', 'các', 'trong', 'cho', 'được', 'với', 'không', 'những', 'một', 'người']) },
  { lang: 'id', words: new Set(['yang', 'dan', 'untuk', 'dari', 'dengan', 'dalam', 'tidak', 'ini', 'pada', 'akan', 'oleh']) },
];

export type ScriptFamily =
  | 'han'
  | 'kana'
  | 'hangul'
  | 'cyrillic'
  | 'arabic'
  | 'devanagari'
  | 'thai'
  | 'hebrew'
  | 'greek'
  | 'latin'
  | 'other';

export interface LangScriptSignature {
  script: ScriptFamily;
  lang: string;
  confident: boolean;
}

export function detectLangAndScript(text: string): LangScriptSignature {
  const norm = text.normalize('NFKC').replace(/https?:\/\/\S+/gi, ' ');
  const meaningful = norm.replace(/[\s\p{P}\p{S}\d]+/gu, '');
  const total = Array.from(meaningful).length;
  if (total === 0) return { script: 'other', lang: 'unknown', confident: false };

  let han = 0;
  let kana = 0;
  let hangul = 0;
  let cyrillic = 0;
  let arabic = 0;
  let devanagari = 0;
  let thai = 0;
  let hebrew = 0;
  let greek = 0;
  let latin = 0;
  let accented = 0;

  for (const ch of meaningful) {
    if (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(ch)) kana += 1;
    else if (/\p{Script=Han}/u.test(ch)) han += 1;
    else if (/\p{Script=Hangul}/u.test(ch)) hangul += 1;
    else if (/\p{Script=Cyrillic}/u.test(ch)) cyrillic += 1;
    else if (/\p{Script=Arabic}/u.test(ch)) arabic += 1;
    else if (/\p{Script=Devanagari}/u.test(ch)) devanagari += 1;
    else if (/\p{Script=Thai}/u.test(ch)) thai += 1;
    else if (/\p{Script=Hebrew}/u.test(ch)) hebrew += 1;
    else if (/\p{Script=Greek}/u.test(ch)) greek += 1;
    else if (/\p{Script=Latin}/u.test(ch)) {
      latin += 1;
      if (/[à-ÿÀ-ßā-žơưƠƯả-ỹẢ-Ỹ]/u.test(ch)) accented += 1;
    }
  }

  if (kana >= 2 && (kana / total >= 0.035 || kana / Math.max(1, han + kana) >= 0.08)) {
    return { script: 'kana', lang: 'ja', confident: true };
  }
  if (hangul >= 2 && hangul / total >= 0.14) {
    return { script: 'hangul', lang: 'ko', confident: true };
  }
  if (cyrillic >= 3 && cyrillic / total >= 0.28) {
    const uk = (norm.match(/[іїєґІЇЄҐ]/g) ?? []).length >= 2;
    return { script: 'cyrillic', lang: uk ? 'uk' : 'ru', confident: cyrillic >= 6 };
  }
  if (arabic >= 3 && arabic / total >= 0.28) return { script: 'arabic', lang: 'ar', confident: arabic >= 6 };
  if (devanagari >= 3 && devanagari / total >= 0.28) return { script: 'devanagari', lang: 'hi', confident: devanagari >= 6 };
  if (thai >= 3 && thai / total >= 0.28) return { script: 'thai', lang: 'th', confident: thai >= 6 };
  if (hebrew >= 3 && hebrew / total >= 0.28) return { script: 'hebrew', lang: 'he', confident: hebrew >= 6 };
  if (greek >= 3 && greek / total >= 0.28) return { script: 'greek', lang: 'el', confident: greek >= 6 };
  if (han >= 3 && han * 2 >= latin) {
    return { script: 'han', lang: 'zh', confident: han >= 5 };
  }
  if (latin >= 4 && latin / total >= 0.65) {
    const words: string[] = [];
    for (const seg of wordSegmenter.segment(norm.toLowerCase())) {
      if (seg.isWordLike) words.push(seg.segment);
    }
    const ranked = LATIN_FUNCTION_SETS.map((p) => {
      let s = 0;
      for (const w of words) if (p.words.has(w)) s += 1;
      return { lang: p.lang, s };
    }).sort((a, b) => b.s - a.s);
    const top = ranked[0];
    const runner = ranked[1] ?? { lang: 'unknown', s: 0 };
    if (top && top.s >= 2 && top.s > runner.s) {
      return { script: 'latin', lang: top.lang, confident: true };
    }
    if (top?.lang === 'en' && top.s >= 1 && accented === 0) {
      return { script: 'latin', lang: 'en', confident: true };
    }
    return { script: 'latin', lang: accented > 0 ? 'latin_accented' : 'latin', confident: false };
  }
  return { script: 'other', lang: 'mixed', confident: false };
}

export function isCrossLingualPair(a: LangScriptSignature, b: LangScriptSignature): boolean {
  if (a.script !== 'other' && b.script !== 'other' && a.script !== b.script) {
    return true;
  }
  if (a.script === 'latin' && b.script === 'latin' && a.confident && b.confident && a.lang !== b.lang) {
    return true;
  }
  return false;
}

/** Standalone language-agnostic structural check for multi-bullet/numbered roundup lists. */
export function hasMultiItemListStructure(text: string): boolean {
  if (!text || text.length < 160) return false;
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  let numberedCount = 0;
  let bracketLeadCount = 0;
  for (const line of lines) {
    if (/^(?:\d{1,2}[.、)）]|[①②③④⑤⑥⑦⑧⑨⑩]|[-*•]\s+\S{6,})/.test(line)) {
      numberedCount += 1;
    }
    if (/^[【\[][^\]】]{4,40}[】\]]\S{8,}/.test(line)) {
      bracketLeadCount += 1;
    }
  }
  return numberedCount >= 4 || bracketLeadCount >= 3;
}

export type ScopeIdfState = {
  fetchedAt: number;
  docCount: number;
  df: Map<string, number>;
};
const scopeIdfCache = new Map<string, ScopeIdfState>();

let fastModelStatusCache: { checkedAt: number; configured: boolean } | null = null;

export async function isFastLlmConfigured(ctx: AppContext): Promise<boolean> {
  const now = Date.now();
  if (fastModelStatusCache && now - fastModelStatusCache.checkedAt < 20_000) {
    return fastModelStatusCache.configured;
  }
  try {
    const info = await model_info(ctx, { tier: 'fast', callerModule: 'op_cluster' });
    const configured = Boolean(info?.configured);
    fastModelStatusCache = { checkedAt: now, configured };
    return configured;
  } catch {
    fastModelStatusCache = { checkedAt: now, configured: false };
    return false;
  }
}

export async function getScopeIdfState(ctx: AppContext, scope: string, windowHours: number): Promise<ScopeIdfState> {
  const now = Date.now();
  const cached = scopeIdfCache.get(scope);
  if (cached && now - cached.fetchedAt < 45_000) {
    return cached;
  }
  const res = await ctx.db.query(
    `SELECT entity_tokens
     FROM clusters
     WHERE scope = $1
       AND last_active_at >= now() - ($2::int || ' hours')::interval
     ORDER BY last_active_at DESC`,
    [scope, windowHours],
    500,
  );
  const df = new Map<string, number>();
  for (const r of res.rows) {
    const toks = Array.isArray(r.entity_tokens) ? (r.entity_tokens as string[]) : [];
    const seen = new Set<string>();
    for (const raw of toks) {
      const t = String(raw ?? '').trim().toLowerCase();
      if (t && !seen.has(t)) {
        seen.add(t);
        df.set(t, (df.get(t) ?? 0) + 1);
      }
    }
  }
  const state: ScopeIdfState = {
    fetchedAt: now,
    docCount: res.rows.length,
    df,
  };
  scopeIdfCache.set(scope, state);
  return state;
}

const SPECIFIC_ANCHOR_PREFIX = '§';

export function isSpecificAnchorToken(tok: string, isOovOrQuoted = false): boolean {
  if (isOovOrQuoted) return true;
  if (/^[a-z][a-z0-9._-]{2,24}$/i.test(tok) && /[0-9._-]/.test(tok)) return true;
  if (/\d/.test(tok) && /[^\d.]/.test(tok)) return true;
  return false;
}

export function computeTokenIdf(token: string, idfState: ScopeIdfState, isAnchor = false): number {
  const N = Math.max(idfState.docCount, 36);
  const df = idfState.df.get(token) ?? 0;
  const baseIdf = Math.max(0.08, Math.log(1 + (N - df + 2.5) / (df + 2.5)));
  const mult = isAnchor || isSpecificAnchorToken(token) ? 1.48 : 1.0;
  return baseIdf * mult;
}

export function recordClusterTokensIntoIdfCache(scope: string, tokens: string[]): void {
  const state = scopeIdfCache.get(scope);
  if (!state) return;
  state.docCount += 1;
  for (const t of new Set(tokens)) {
    state.df.set(t, (state.df.get(t) ?? 0) + 1);
  }
}

export function sha256Short(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

export function toIsoTimestamp(val: unknown): string {
  if (!val) return new Date().toISOString();
  const d = val instanceof Date ? val : new Date(String(val));
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function fnv1a32(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Extracts language-agnostic ICU word units for shingling across all scripts:
 * Alphabetic/spaced scripts yield full word tokens (avoiding 26-letter bigram collisions),
 * while CJK single-char sequences yield CJK character 2-grams + segmented words.
 */
function extractMultilingualShingleUnits(text: string): string[] {
  const norm = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ');
  const units: string[] = [];
  let cjkRun: string[] = [];
  const flushCjk = () => {
    if (cjkRun.length === 1) {
      units.push(cjkRun[0]);
    } else if (cjkRun.length >= 2) {
      for (let i = 0; i < cjkRun.length - 1; i++) {
        units.push(cjkRun[i] + cjkRun[i + 1]);
      }
    }
    cjkRun = [];
  };

  for (const seg of wordSegmenter.segment(norm)) {
    if (!seg.isWordLike) {
      flushCjk();
      continue;
    }
    const w = seg.segment.trim();
    if (!w) continue;
    const chars = Array.from(w);
    if (chars.length === 1 && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(w)) {
      cjkRun.push(w);
      continue;
    }
    flushCjk();
    if (chars.length >= 2 && /[\p{Script=Han}]/u.test(w)) {
      units.push(w);
      for (let i = 0; i < chars.length - 1; i++) {
        units.push(chars[i] + chars[i + 1]);
      }
    } else {
      units.push(w);
    }
  }
  flushCjk();
  return units;
}

export interface MinHashProfile {
  tier: 'body' | 'short';
  minhashHex: string;
  minhashBands: string[];
  fingerprint: string;
}

/**
 * Word-Shingle 32-Hash MinHash + 8-Band LSH GIN Indexer:
 * Consistent across 100+ languages (no Latin character-bigram inflation).
 * When body has >= 36 word/CJK units, shingles ONLY the body so cross-site reposts match
 * regardless of missing <meta> summary or rewritten headline prefix.
 */
export function computeMinHashProfile(
  scope: string,
  title: string,
  summary: string,
  contentText: string,
): MinHashProfile {
  const bodyUnits = extractMultilingualShingleUnits(contentText);
  const titleUnits = extractMultilingualShingleUnits(title);
  const sumUnits = extractMultilingualShingleUnits(summary);

  const tier: 'body' | 'short' = bodyUnits.length >= 36 ? 'body' : 'short';
  const units = tier === 'body' ? bodyUnits : [...titleUnits, ...(bodyUnits.length ? bodyUnits : sumUnits)];
  const kSize = tier === 'body' ? 3 : 2;

  const fingerprint = sha256Short(units.slice(0, 80).join('|') || title.trim() || 'empty');
  if (units.length < kSize) {
    return { tier, minhashHex: '', minhashBands: [], fingerprint };
  }

  const mins = new Uint32Array(32);
  mins.fill(0xffffffff);

  const shingleCount = Math.min(units.length - kSize + 1, 5000);
  for (let i = 0; i < shingleCount; i++) {
    const shingle = units.slice(i, i + kSize).join('\u0001');
    const base = fnv1a32(shingle);
    for (let h = 0; h < 32; h++) {
      const [a, b] = MINHASH_SEEDS[h];
      const val = (Math.imul(base, a) + b) >>> 0;
      if (val < mins[h]) mins[h] = val;
    }
  }

  let hex = '';
  for (let h = 0; h < 32; h++) {
    hex += mins[h].toString(16).padStart(8, '0');
  }

  const bands: string[] = [];
  for (let band = 0; band < 8; band++) {
    const slice = hex.slice(band * 32, (band + 1) * 32);
    bands.push(`${scope}:w2:${tier}:b${band}:${slice}`);
  }

  return { tier, minhashHex: hex, minhashBands: bands, fingerprint };
}

export function estimateMinHashJaccard(hexA: string, hexB: string): number {
  if (hexA.length !== 256 || hexB.length !== 256) return 0;
  let eq = 0;
  for (let i = 0; i < 256; i += 8) {
    if (hexA.slice(i, i + 8) === hexB.slice(i, i + 8)) eq += 1;
  }
  return eq / 32;
}

/** Multilingual word + word-2gram / CJK-2gram Jaccard similarity (zero Latin character-bigram inflation). */
export function jaccardSimilarity(a: string, b: string): number {
  const buildSet = (s: string) => {
    const units = extractMultilingualShingleUnits(s);
    const set = new Set<string>();
    for (let i = 0; i < units.length; i++) {
      if (Array.from(units[i]).length >= 2 || /\d/.test(units[i])) {
        set.add(units[i]);
      }
      if (i + 1 < units.length) {
        set.add(`${units[i]}\u0001${units[i + 1]}`);
      }
    }
    return set;
  };
  const sa = buildSet(a);
  const sb = buildSet(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter += 1;
  }
  return inter / (sa.size + sb.size - inter);
}

/**
 * Zero-dictionary, language-agnostic ICU word + CJK OOV n-gram + adjacent number-context segmentation.
 */
export function segmentMeaningfulTokens(text: string, markAnchors = false): string[] {
  const norm = text.normalize('NFKC').replace(/https?:\/\/\S+/gi, ' ');
  const out: string[] = [];
  const emit = (tok: string, anchor: boolean) => {
    out.push(markAnchors && anchor ? SPECIFIC_ANCHOR_PREFIX + tok : tok);
  };

  for (const m of norm.matchAll(/[《「『“"«]([^》」』”"»\n]{2,20})[》」』”"»]/gu)) {
    const clean = m[1].trim().toLowerCase();
    if (Array.from(clean).length >= 2 && !/\s.*\s.*\s/.test(clean)) {
      emit(clean, true);
    }
  }

  let singleCharRun: string[] = [];
  let prevNumToken: string | null = null;
  const flushRun = () => {
    const n = singleCharRun.length;
    if (n === 2 || n === 3) {
      emit(singleCharRun.join(''), false);
    }
    if (n >= 3) {
      for (let i = 0; i <= n - 2; i++) {
        emit(singleCharRun.slice(i, i + 2).join(''), false);
      }
    }
    if (n >= 4) {
      for (let i = 0; i <= n - 3; i++) {
        emit(singleCharRun.slice(i, i + 3).join(''), false);
      }
    }
    singleCharRun = [];
  };

  for (const seg of wordSegmenter.segment(norm)) {
    if (!seg.isWordLike) {
      const sym = seg.segment.trim();
      if (prevNumToken && (sym === '%' || sym === '‰')) {
        emit(`${prevNumToken}${sym}`, true);
      }
      prevNumToken = null;
      flushRun();
      continue;
    }
    const rawSeg = seg.segment.trim();
    const w = rawSeg.toLowerCase();
    const chars = Array.from(w);

    if (/^\d+(?:[.,]\d+)*$/.test(w)) {
      flushRun();
      const cleanNum = w.replace(/,/g, '');
      prevNumToken = cleanNum;
      if (cleanNum.length >= 3 || cleanNum.includes('.')) {
        emit(cleanNum, false);
      }
      continue;
    }

    if (prevNumToken && chars.length <= 8) {
      emit(`${prevNumToken}${w}`, true);
      prevNumToken = null;
    } else {
      prevNumToken = null;
    }

    if (chars.length === 1 && /[\p{Script=Han}\p{Script=Katakana}]/u.test(w)) {
      singleCharRun.push(w);
      continue;
    }
    flushRun();
    if (chars.length < 2 || chars.length > 28) continue;
    const isProperIdent =
      chars.length >= 3 &&
      ((/^[a-z][a-z0-9._-]{2,26}$/i.test(w) && (/[0-9._-]/.test(w) || /[A-Z]/.test(rawSeg))) ||
        (/^\p{Lu}/u.test(rawSeg) && chars.length >= 4));
    emit(w, isProperIdent);
  }
  flushRun();

  return out;
}

function splitCleanSentences(text: string): string[] {
  const norm = text.normalize('NFKC').replace(/\r\n/g, '\n');
  const out: string[] = [];
  for (const line of norm.split(/\n+/)) {
    const trimmedLine = line.replace(/^#+\s*/, '').replace(/!\[[^\]]*]\([^)]*\)/g, '').trim();
    if (!trimmedLine) continue;
    for (const seg of sentenceSegmenter.segment(trimmedLine)) {
      const s = seg.segment.replace(/\s+/g, ' ').trim();
      if (Array.from(s).length >= 12) {
        out.push(s);
      }
    }
  }
  return out;
}

function splitSubstantialParagraphs(text: string): string[] {
  return text
    .normalize('NFKC')
    .replace(/\r\n/g, '\n')
    .split(/\n+/)
    .map((p) => p.replace(/^#+\s*/, '').replace(/!\[[^\]]*]\([^)]*\)/g, '').replace(/\s+/g, ' ').trim())
    .filter((p) => Array.from(p).length >= 24);
}

/** Evenly samples up to maxItems elements across an array so head, middle, and tail of long texts are all represented. */
function sampleEvenly<T>(arr: readonly T[], maxItems: number): T[] {
  if (arr.length <= maxItems) return [...arr];
  const out: T[] = [];
  const step = (arr.length - 1) / (maxItems - 1);
  for (let i = 0; i < maxItems; i++) {
    out.push(arr[Math.round(i * step)]);
  }
  return out;
}

export interface UnifiedDocumentProfile {
  salientText: string;
  embedPassage: string;
  sampledParagraphs: string[];
  entityTokens: string[];
  protagonistWeights: Map<string, number>;
  allNumbers: string[];
  lexicalFocusScore: number;
  focusScore: number;
  paragraphs: string[];
  structureOutline: string;
  canonicalQuality: number;
  infoRichness: number;
  substantiveChars: number;
  langSig: LangScriptSignature;
}

/**
 * Dual-Layer Summary (Macro) + Full-Body (Micro) Document Profile Extractor:
 * 1. Validates native summary coherence against title & body (automatically stripping noisy <meta> promotional boilerplate);
 * 2. Samples sentences across the ENTIRE full body (zero 48-sentence cutoff!) to extract high-IDF TextRank + MMR facts;
 * 3. Builds a rich dual-layer embedding passage (~720 chars) exploiting Qwen3-Embedding-0.6B's long context window
 *    so summary-only, full-body-only, and summary+body articles converge onto the same event representation.
 */
export function buildUnifiedDocumentProfile(
  title: string,
  summary: string,
  contentText: string,
  idfState: ScopeIdfState,
  targetLang: string,
  upstreamEntities?: string[],
): UnifiedDocumentProfile {
  const normTitle = String(title ?? '').trim();
  let normSum = String(summary ?? '').trim();
  const normBody = String(contentText ?? '').trim();

  // 1. Summary-to-Body Coherence Guard: drop non-coherent promotional <meta> summaries when real body exists
  if (normSum && Array.from(normBody).length >= 240 && !normBody.includes(normSum.slice(0, 40))) {
    const sumToks = new Set(segmentMeaningfulTokens(normSum, false));
    const refToks = new Set(segmentMeaningfulTokens(`${normTitle}\n${normBody.slice(0, 3000)}`, false));
    if (sumToks.size >= 4 && refToks.size >= 8) {
      let sharedIdf = 0;
      let totalSumIdf = 0;
      for (const t of sumToks) {
        const w = computeTokenIdf(t, idfState);
        totalSumIdf += w;
        if (refToks.has(t)) sharedIdf += w;
      }
      if (totalSumIdf > 0 && sharedIdf / totalSumIdf < 0.08) {
        normSum = '';
      }
    }
  }

  const poolParts: string[] = [];
  if (normSum && !normBody.includes(normSum)) {
    poolParts.push(normSum);
  }
  if (normBody) {
    poolParts.push(normBody);
  }
  const unifiedText = poolParts.join('\n').trim();
  const paragraphs = splitSubstantialParagraphs(normBody || normSum);
  const sampledParagraphs = sampleEvenly(paragraphs, 6);

  // 2. Global TF-IDF across Title + evenly sampled full-article paragraphs
  const tf = new Map<string, number>();
  const anchorSet = new Set<string>();
  const paraPresence = new Map<string, number>();
  const ingestMarked = (rawToks: string[], addWeight: number, trackPara: Set<string> | null) => {
    for (const raw of rawToks) {
      const isAnc = raw.startsWith(SPECIFIC_ANCHOR_PREFIX);
      const t = isAnc ? raw.slice(1) : raw;
      if (isAnc) anchorSet.add(t);
      tf.set(t, (tf.get(t) ?? 0) + addWeight);
      if (trackPara && !trackPara.has(t)) {
        trackPara.add(t);
        paraPresence.set(t, (paraPresence.get(t) ?? 0) + 1);
      }
    }
  };

  ingestMarked(segmentMeaningfulTokens(normTitle, true), 1.4, null);
  if (normSum) {
    ingestMarked(segmentMeaningfulTokens(normSum, true), 1.15, null);
  }
  const titleTokenSet = new Set(segmentMeaningfulTokens(normTitle, false));

  const paraSlices = paragraphs.length > 0 ? sampleEvenly(paragraphs, 20) : [unifiedText.slice(0, 12_000)];
  const paraAnchorSets: Array<Set<string>> = [];
  const paraWordSets: Array<Set<string>> = [];
  for (const p of paraSlices) {
    const marked = segmentMeaningfulTokens(p, true);
    const seenInPara = new Set<string>();
    const pAnchors = new Set<string>();
    for (const raw of marked) {
      if (raw.startsWith(SPECIFIC_ANCHOR_PREFIX)) pAnchors.add(raw.slice(1));
    }
    ingestMarked(marked, 1.0, seenInPara);
    paraAnchorSets.push(pAnchors);
    paraWordSets.push(seenInPara);
  }

  if (Array.isArray(upstreamEntities)) {
    for (const raw of upstreamEntities) {
      const clean = String(raw ?? '').normalize('NFKC').trim().toLowerCase();
      if (Array.from(clean).length >= 2 && Array.from(clean).length <= 28) {
        anchorSet.add(clean);
        tf.set(clean, (tf.get(clean) ?? 0) + 3.0);
      }
    }
  }

  const weightedTerms = [...tf.entries()]
    .map(([tok, count]) => {
      const isAnc = anchorSet.has(tok);
      const idf = computeTokenIdf(tok, idfState, isAnc);
      const pHits = paraPresence.get(tok) ?? 0;
      const recurrenceMult = pHits >= 2 ? 1.28 : 1.0;
      const weight = (1 + Math.log(Math.max(1, count))) * idf * recurrenceMult;
      return { tok, weight, idf, count, pHits, isAnc };
    })
    .sort((a, b) => b.weight - a.weight);

  const entityTokens = weightedTerms.slice(0, 18).map((x) => x.tok);
  const protagonistWeights = new Map<string, number>();
  for (const item of weightedTerms.slice(0, 12)) {
    protagonistWeights.set(item.tok, Number(item.weight.toFixed(3)));
  }

  // 3. Full-Document Salient Extraction (samples up to 96 sentences across entire body — zero mid/tail cutoff!)
  const salientTargetChars = 320;
  const embedTargetChars = 760;
  let salientText = unifiedText;
  let embedPassage = unifiedText;

  if (Array.from(unifiedText).length > salientTargetChars) {
    const allSents = splitCleanSentences(unifiedText);
    const sents = sampleEvenly(allSents, 96);
    if (sents.length === 0) {
      salientText = Array.from(unifiedText).slice(0, salientTargetChars).join('');
      embedPassage = Array.from(unifiedText).slice(0, embedTargetChars).join('');
    } else {
      const sentTokenSets = sents.map((s) => new Set(segmentMeaningfulTokens(s)));
      const sentIdfSums = sentTokenSets.map((set) => {
        let sum = 0;
        for (const t of set) sum += computeTokenIdf(t, idfState);
        return sum || 1;
      });
      let titleIdfSum = 0;
      for (const t of titleTokenSet) titleIdfSum += computeTokenIdf(t, idfState);
      titleIdfSum = titleIdfSum || 1;

      const idfJaccard = (setA: Set<string>, sumA: number, setB: Set<string>, sumB: number): number => {
        let inter = 0;
        for (const t of setA) {
          if (setB.has(t)) inter += computeTokenIdf(t, idfState);
        }
        const denom = sumA + sumB - inter;
        return denom > 0 ? inter / denom : 0;
      };

      const n = sents.length;
      const scored = sents.map((s, i) => {
        let centrality = 0;
        for (let j = 0; j < n; j++) {
          if (i !== j) {
            centrality += idfJaccard(sentTokenSets[i], sentIdfSums[i], sentTokenSets[j], sentIdfSums[j]);
          }
        }
        centrality = n > 1 ? centrality / (n - 1) : 0;
        const titleEcho = idfJaccard(sentTokenSets[i], sentIdfSums[i], titleTokenSet, titleIdfSum);
        const leadBonus = i === 0 ? 0.08 : i <= 2 ? 0.04 : 0;
        const density = Math.min(0.18, (sentIdfSums[i] / Math.max(18, Array.from(s).length)) * 0.48);
        const rhetoricalPenalty = /[?？]$/.test(s) ? 0.12 : 0;
        return { s, i, score: centrality * 2.3 + titleEcho * 0.9 + leadBonus + density - rhetoricalPenalty };
      });

      const pickMmr = (budgetChars: number, seedText?: string) => {
        const picked: typeof scored = [];
        let totalChars = seedText ? Array.from(seedText).length : 0;
        const seedSet = seedText ? new Set(segmentMeaningfulTokens(seedText)) : null;
        let seedIdf = 0;
        if (seedSet) {
          for (const t of seedSet) seedIdf += computeTokenIdf(t, idfState);
        }
        const pool = [...scored];
        while (pool.length > 0 && totalChars < budgetChars) {
          pool.sort((a, b) => {
            const redToSeedA =
              seedSet && seedIdf > 0 ? idfJaccard(sentTokenSets[a.i], sentIdfSums[a.i], seedSet, seedIdf) : 0;
            const redToSeedB =
              seedSet && seedIdf > 0 ? idfJaccard(sentTokenSets[b.i], sentIdfSums[b.i], seedSet, seedIdf) : 0;
            const redA = picked.length
              ? Math.max(
                  redToSeedA,
                  ...picked.map((p) =>
                    idfJaccard(sentTokenSets[a.i], sentIdfSums[a.i], sentTokenSets[p.i], sentIdfSums[p.i]),
                  ),
                )
              : redToSeedA;
            const redB = picked.length
              ? Math.max(
                  redToSeedB,
                  ...picked.map((p) =>
                    idfJaccard(sentTokenSets[b.i], sentIdfSums[b.i], sentTokenSets[p.i], sentIdfSums[p.i]),
                  ),
                )
              : redToSeedB;
            return b.score - redB * 0.58 - (a.score - redA * 0.58);
          });
          const best = pool.shift()!;
          const sLen = Array.from(best.s).length;
          if (totalChars + sLen > budgetChars + 60 && (picked.length > 0 || Boolean(seedText))) continue;
          picked.push(best);
          totalChars += sLen;
        }
        picked.sort((a, b) => a.i - b.i);
        const joined = [seedText, ...picked.map((p) => p.s)].filter(Boolean).join(' ');
        return Array.from(joined).slice(0, budgetChars).join('').trim();
      };

      salientText = normSum && Array.from(normSum).length >= 40
        ? Array.from(normSum).slice(0, salientTargetChars).join('').trim()
        : pickMmr(salientTargetChars);

      // Dual-Layer Embed Passage: combines coherent Macro Summary (if available) + non-redundant Micro Body Facts
      embedPassage = pickMmr(embedTargetChars, normSum && Array.from(normSum).length <= 380 ? normSum : undefined);
    }
  }

  // 4. Lexical Paragraph Topic Focus Score (later fused with Neural Passage Vector Dispersion)
  let lexicalFocusScore = 1.0;
  if (paragraphs.length >= 3 && Array.from(unifiedText).length >= 240) {
    const nParas = Math.min(paraWordSets.length, 12);
    const pWords = paraWordSets.slice(0, nParas);
    const pAnchs = paraAnchorSets.slice(0, nParas);
    const topThemeWords = weightedTerms.slice(0, 6).map((x) => x.tok);

    let connectedParas = 0;
    for (const ws of pWords) {
      if (topThemeWords.some((t) => ws.has(t))) connectedParas += 1;
    }
    const themeContinuity = connectedParas / nParas;

    let anchorBearingParas = 0;
    let isolatedAnchorIslands = 0;
    for (let i = 0; i < nParas; i++) {
      const ancs = [...pAnchs[i]];
      if (ancs.length === 0) continue;
      anchorBearingParas += 1;
      const recursElsewhere = ancs.some(
        (a) => titleTokenSet.has(a) || pWords.some((other, idx) => idx !== i && other.has(a)),
      );
      if (!recursElsewhere) {
        isolatedAnchorIslands += 1;
      }
    }
    const islandRatio = anchorBearingParas >= 2 ? isolatedAnchorIslands / nParas : 0;
    const rawFocus = 0.48 + themeContinuity * 0.52 - islandRatio * 0.52;
    lexicalFocusScore = Number(clamp(rawFocus, 0.36, 1.0).toFixed(3));
  }

  const structureOutline =
    sampledParagraphs.length >= 2
      ? sampledParagraphs
          .map((p, idx) => `[P${idx + 1}] ${Array.from(p).slice(0, 64).join('')}`)
          .join(' | ')
      : Array.from(salientText || normTitle)
          .slice(0, 260)
          .join('');

  const langSig = detectLangAndScript(`${normTitle}\n${salientText.slice(0, 200)}`);
  const canonicalQuality = computeCanonicalQuality(
    normTitle,
    normSum || salientText,
    weightedTerms.slice(0, 5).map((x) => x.tok),
    targetLang,
  );
  const allNumbers = extractDistinctNumbers(`${normTitle}\n${unifiedText.slice(0, 12_000)}`).slice(0, 48);
  const substantiveChars = Math.max(Array.from(normBody).length, Array.from(normSum).length, Array.from(normTitle).length);
  const charScore = clamp(substantiveChars / (substantiveChars + 260), 0, 1);
  const infoRichness = Number(
    clamp(
      charScore * 0.72 +
        Math.min(0.16, Math.max(0, paragraphs.length - 1) * 0.06) +
        Math.min(0.12, allNumbers.length * 0.025),
      0.05,
      1.0,
    ).toFixed(3),
  );

  return {
    salientText,
    embedPassage,
    sampledParagraphs,
    entityTokens,
    protagonistWeights,
    allNumbers,
    lexicalFocusScore,
    focusScore: lexicalFocusScore,
    paragraphs,
    structureOutline,
    canonicalQuality,
    infoRichness,
    substantiveChars,
    langSig,
  };
}

export function matchesTargetLanguageHeuristic(text: string, targetLang: string): boolean {
  const sig = detectLangAndScript(text);
  const target = (targetLang || 'zh').toLowerCase().split(/[-_]/)[0];
  if (sig.lang === 'unknown') return true;
  if (target === 'zh') return sig.script === 'han';
  return sig.lang === target;
}

export function computeCanonicalQuality(
  title: string,
  summaryText: string,
  topProtagonists: string[],
  targetLang: string,
): number {
  const tLen = Array.from(title.trim()).length;
  const sLen = Array.from(summaryText.trim()).length;
  let q = 0.2;
  if (tLen >= 12 && tLen <= 72) q += 0.26;
  else if (tLen >= 6) q += 0.12;

  const lowerTitle = title.normalize('NFKC').toLowerCase();
  const hits = topProtagonists.filter((p) => lowerTitle.includes(p)).length;
  q += Math.min(0.28, hits * 0.1);

  const noisyPunctCount = (title.match(/[!！?？]/g) ?? []).length;
  q -= Math.min(0.32, noisyPunctCount * 0.09);

  if (sLen >= 36 && sLen <= 360) q += 0.14;
  if (matchesTargetLanguageHeuristic(title, targetLang)) q += 0.16;

  return Number(clamp(q, 0.05, 1.0).toFixed(3));
}

export function computeIdfEntityOverlap(
  docWeights: Map<string, number>,
  clusterTokens: string[],
  idfState: ScopeIdfState,
): { overlapRatio: number; sharedHighIdfCount: number } {
  if (!docWeights.size || !clusterTokens.length) {
    return { overlapRatio: 0, sharedHighIdfCount: 0 };
  }
  const cluSet = new Set(clusterTokens.map((t) => String(t).toLowerCase()));
  let sharedWeight = 0;
  let totalDocWeight = 0;
  let sharedHighIdfCount = 0;
  for (const [tok, w] of docWeights.entries()) {
    totalDocWeight += w;
    if (cluSet.has(tok)) {
      sharedWeight += w;
      if (computeTokenIdf(tok, idfState) >= 1.6) {
        sharedHighIdfCount += 1;
      }
    }
  }
  let extraCluWeight = 0;
  for (const tok of [...cluSet].slice(0, 10)) {
    if (!docWeights.has(tok)) {
      extraCluWeight += computeTokenIdf(tok, idfState);
    }
  }
  const denom = totalDocWeight + extraCluWeight * 0.5;
  return {
    overlapRatio: denom > 0 ? sharedWeight / denom : 0,
    sharedHighIdfCount,
  };
}

export function extractDistinctNumbers(text: string): string[] {
  const set = new Set<string>();
  for (const m of text.normalize('NFKC').matchAll(/\d+(?:[.,]\d+)*/g)) {
    const clean = m[0].replace(/,/g, '');
    if (clean.length <= 10 && /^\d+(?:\.\d+)?$/.test(clean)) set.add(clean);
  }
  return [...set];
}

export function isNumberCorroboratedInPool(rawNum: string, poolNumbers: ReadonlySet<string>): boolean {
  if (poolNumbers.has(rawNum)) return true;
  const target = Number(rawNum);
  if (!Number.isFinite(target) || target === 0) return false;
  for (const p of poolNumbers) {
    const pv = Number(p);
    if (Number.isFinite(pv) && Math.abs(pv - target) / Math.max(1, Math.abs(target)) <= 0.025) {
      return true;
    }
  }
  return false;
}

/**
 * Pure Language-Agnostic Template Slot-Substitution Guard (zero hardcoded units or language rules):
 * Detects periodic bulletins filling different numbers into an almost identical headline frame (>=78% word-shingle skeleton match)
 * where neither side's full text mentions the other's slot values.
 */
export function isTemplateSlotSubstitution(
  titleA: string,
  titleB: string,
  fullPoolA?: Iterable<string>,
  fullPoolB?: Iterable<string>,
): boolean {
  const numsA = extractDistinctNumbers(titleA);
  const numsB = extractDistinctNumbers(titleB);
  if (!numsA.length || !numsB.length) return false;

  const skelA = titleA.normalize('NFKC').replace(/\d+(?:[.,]\d+)*/g, '#');
  const skelB = titleB.normalize('NFKC').replace(/\d+(?:[.,]\d+)*/g, '#');
  if (jaccardSimilarity(skelA, skelB) < 0.76) {
    return false;
  }

  const poolA = new Set<string>(fullPoolA ?? numsA);
  const poolB = new Set<string>(fullPoolB ?? numsB);
  for (const n of numsA) poolA.add(n);
  for (const n of numsB) poolB.add(n);

  const aUnmatched = numsA.some((n) => !isNumberCorroboratedInPool(n, poolB));
  const bUnmatched = numsB.some((n) => !isNumberCorroboratedInPool(n, poolA));
  return aUnmatched && bUnmatched;
}

/**
 * Same-Language Statistical Protagonist Grounding:
 * Only runs when BOTH headlines are confidently in the SAME language (never runs on EN<->FR or EN<->ZH cross-lingual pairs!).
 */
export function hasSameLanguageSubjectClash(
  titleA: string,
  sigA: LangScriptSignature,
  docTokensA: ReadonlySet<string>,
  titleB: string,
  cluTokensB: ReadonlySet<string>,
  cluNumbersB: ReadonlySet<string>,
  idfState: ScopeIdfState,
): boolean {
  const sigB = detectLangAndScript(titleB);
  if (sigA.script === 'other' || sigB.script === 'other') return false;
  if (isCrossLingualPair(sigA, sigB)) return false;
  if (sigA.lang !== sigB.lang) return false;
  if (jaccardSimilarity(titleA, titleB) >= 0.14) return false;

  const maxDf = Math.max(3, Math.floor(Math.max(idfState.docCount, 12) * 0.25));
  const nonUbiquitous = (h: string) =>
    [...new Set(segmentMeaningfulTokens(h, false))].filter(
      (t) => Array.from(t).length >= 2 && (idfState.df.get(t) ?? 0) <= maxDf,
    );

  const wordsA = nonUbiquitous(titleA);
  const numsA = extractDistinctNumbers(titleA);
  if (wordsA.length < 3) return false;

  const anyWordGrounded = wordsA.some((t) => cluTokensB.has(t));
  const anyNumGrounded = numsA.some((n) => cluNumbersB.has(n));
  if (anyWordGrounded || anyNumGrounded) return false;

  const wordsB = nonUbiquitous(titleB);
  const anyReverseGrounded = wordsB.length > 0 && wordsB.filter((t) => docTokensA.has(t)).length >= 2;
  return !anyReverseGrounded;
}

export function formatPgVector(vec: number[]): string {
  return '[' + vec.map((v) => (Number.isFinite(v) ? Number(v.toFixed(6)) : 0)).join(',') + ']';
}

export function parsePgVector(raw: unknown): number[] | null {
  if (typeof raw !== 'string' || !raw.startsWith('[')) return null;
  const parts = raw.slice(1, -1).split(',').map(Number);
  return parts.length >= 8 && parts.every(Number.isFinite) ? parts : null;
}

export function cosineVectors(a: number[] | null, b: number[] | null): number {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

/**
 * Computes Neural Passage Cohesion from batch-embedded body paragraph vectors,
 * calibrated directly against the active model's [noiseMean, sameEventMean] ruler.
 */
export function computeNeuralPassageCohesion(
  passageVecs: number[][],
  cal: EmbeddingCalibration | null,
): { cohesion: number; meanPairCos: number; minPairCos: number } | null {
  if (passageVecs.length < 3) return null;
  const c = cal ?? DEFAULT_QWEN_CALIBRATION;
  let sum = 0;
  let count = 0;
  let minCos = 1;
  for (let i = 0; i < passageVecs.length; i++) {
    for (let j = i + 1; j < passageVecs.length; j++) {
      const sim = cosineVectors(passageVecs[i], passageVecs[j]);
      sum += sim;
      count += 1;
      if (sim < minCos) minCos = sim;
    }
  }
  const meanPairCos = count > 0 ? sum / count : 1;
  // Normalize mean pairwise paragraph cosine: at noiseMean => ~0.35, at hardNegMean => ~0.78, above => 1.0
  const denom = Math.max(0.12, c.hardNegMean + 0.12 - c.noiseMean);
  const norm = clamp((meanPairCos - c.noiseMean) / denom, 0, 1);
  const cohesion = Number(clamp(0.38 + norm * 0.62, 0.38, 1.0).toFixed(3));
  return { cohesion, meanPairCos, minPairCos: minCos };
}

/**
 * Checks whether a multi-paragraph document's passage vectors only hit a candidate cluster in 1 isolated paragraph
 * while >=60% of its paragraphs sit down in unrelated semantic space (geometric multi-story roundup proof).
 */
export function isGeometricSingleParagraphDigestHit(
  passageVecs: number[][],
  candVec: number[] | null,
  thresholds: ThresholdProfile,
  docFocusScore: number,
): boolean {
  if (passageVecs.length < 3 || !candVec || docFocusScore >= 0.78) return false;
  const pSims = passageVecs.map((pv) => cosineVectors(pv, candVec));
  const maxSim = Math.max(...pSims);
  if (maxSim < thresholds.lowVec + 0.08 * thresholds.span) return false;
  const dropMargin = Math.max(0.065, 0.52 * thresholds.span);
  const unrelatedCount = pSims.filter(
    (s) => s < thresholds.lowVec && maxSim - s >= dropMargin,
  ).length;
  return unrelatedCount >= Math.ceil(pSims.length * 0.6);
}

export function blendAnchorPinnedCentroid(
  anchorVec: number[] | null,
  oldCentroid: number[] | null,
  newVec: number[] | null,
  oldCount: number,
): number[] | null {
  if (!newVec) return oldCentroid ?? anchorVec;
  const base = oldCentroid && oldCentroid.length === newVec.length ? oldCentroid : newVec;
  const anchor = anchorVec && anchorVec.length === newVec.length ? anchorVec : base;
  const wOld = Math.min(oldCount, 10);
  const out = new Array<number>(newVec.length);
  let normSq = 0;
  for (let i = 0; i < newVec.length; i++) {
    const moving = (base[i] * wOld + newVec[i]) / (wOld + 1);
    const pinned = anchor[i] * 0.35 + moving * 0.65;
    out[i] = pinned;
    normSq += pinned * pinned;
  }
  const norm = Math.sqrt(normSq) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}

export function computeTimeDecayWeight(itemIso: string, clusterActiveIso: unknown, windowHours: number): number {
  const tItem = Date.parse(itemIso);
  const tClu = clusterActiveIso ? Date.parse(String(clusterActiveIso)) : tItem;
  if (Number.isNaN(tItem) || Number.isNaN(tClu)) return 1;
  const deltaHours = Math.abs(tItem - tClu) / 3_600_000;
  const ratio = Math.min(2, deltaHours / Math.max(1, windowHours));
  return Math.exp(-0.08 * ratio);
}

export function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    const p = JSON.parse(trimmed);
    return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
  } catch {
    const s = trimmed.indexOf('{');
    const e = trimmed.lastIndexOf('}');
    if (s >= 0 && e > s) {
      try {
        const p = JSON.parse(trimmed.slice(s, e + 1));
        return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}
