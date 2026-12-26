import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import type { Json, AppContext } from '@omniweaver/sdk';
import { archiveAsset } from './assets.ts';
import type { ArchivedAsset, CollectedItemInput } from './types.ts';

const ALLOWED_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'br', 'hr', 'ul', 'ol', 'li',
  'blockquote', 'pre', 'code',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'strong', 'b', 'em', 'i', 'del', 's', 'sub', 'sup',
  'a', 'img', 'figure', 'figcaption', 'video', 'audio', 'source',
  'div', 'span', 'section',
]);

export const STRIP_WITH_CONTENT =
  'script,style,noscript,iframe,svg,object,embed,form,button,input,select,textarea,nav,aside,footer';

function safeAbsoluteUrl(raw: string | undefined, baseUrl?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#') || /^javascript:|^vbscript:|^data:text\/html/i.test(trimmed)) return null;
  if (trimmed.startsWith('/files/apps/ingest/')) return trimmed;
  try {
    const abs = baseUrl ? new URL(trimmed, baseUrl).href : new URL(trimmed).href;
    return /^https?:/.test(abs) ? abs : null;
  } catch {
    return null;
  }
}

export function htmlToCleanText(html: string): string {
  if (!html) return '';
  const copy = cheerio.load(html, {}, false);
  copy('p,div,section,h1,h2,h3,h4,h5,h6,li,blockquote,pre,br,tr,hr').after('\n');
  return copy.root().text()
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function sanitizeRichHtmlSync(
  rawHtml: string,
  baseUrl?: string,
): { contentHtml: string; contentText: string } {
  if (!rawHtml || !rawHtml.trim()) return { contentHtml: '', contentText: '' };
  const $ = cheerio.load(rawHtml, {}, false);
  $(STRIP_WITH_CONTENT).remove();

  const all = $('*').toArray().reverse();
  for (const el of all) {
    if (el.type !== 'tag') continue;
    const tag = el.name.toLowerCase();
    const node = $(el);

    if (!ALLOWED_TAGS.has(tag)) {
      node.replaceWith(node.contents());
      continue;
    }

    const attrs = { ...(el.attribs || {}) };
    for (const k of Object.keys(attrs)) {
      node.removeAttr(k);
    }

    if (tag === 'a') {
      const href = safeAbsoluteUrl(attrs.href, baseUrl);
      if (href) {
        node.attr('href', href);
        node.attr('target', '_blank');
        node.attr('rel', 'noopener noreferrer');
      } else {
        node.replaceWith(node.contents());
      }
    } else if (tag === 'img') {
      const rawSrc = attrs['data-src'] || attrs['data-original'] || attrs['data-actualsrc'] || attrs.src;
      const abs = safeAbsoluteUrl(rawSrc, baseUrl);
      if (!abs) {
        node.remove();
        continue;
      }
      node.attr('src', abs);
      if (attrs.alt) node.attr('alt', attrs.alt.slice(0, 300));
    } else if (tag === 'video' || tag === 'audio') {
      const abs = safeAbsoluteUrl(attrs.src, baseUrl);
      if (abs) node.attr('src', abs);
      node.attr('controls', '');
      node.attr('preload', 'metadata');
    } else if (tag === 'source') {
      const abs = safeAbsoluteUrl(attrs.src, baseUrl);
      if (abs) node.attr('src', abs);
      if (attrs.type) node.attr('type', attrs.type);
    } else if (tag === 'td' || tag === 'th') {
      if (attrs.colspan && /^\d+$/.test(attrs.colspan)) node.attr('colspan', attrs.colspan);
      if (attrs.rowspan && /^\d+$/.test(attrs.rowspan)) node.attr('rowspan', attrs.rowspan);
    }
  }

  const contentHtml = ($.root().html() || '').trim();
  const contentText = htmlToCleanText(contentHtml);
  return { contentHtml, contentText };
}

export async function normalizeRichHtml(
  ctx: AppContext,
  input: {
    html: string;
    baseUrl?: string;
    sourceId?: string;
    publishedAt?: string;
    useProxy?: boolean;
    archiveImages?: boolean;
    maxImages?: number;
  },
): Promise<{
  contentHtml: string;
  contentText: string;
  attachments: Array<Record<string, Json>>;
}> {
  const $ = cheerio.load(input.html || '', {}, false);
  $(STRIP_WITH_CONTENT).remove();

  const attachments: Array<Record<string, Json>> = [];
  const maxImages = input.maxImages ?? 12;
  if (input.archiveImages !== false) {
    const imgs = $('img').toArray().slice(0, maxImages);
    const seen = new Map<string, ArchivedAsset>();
    for (const el of imgs) {
      const node = $(el);
      const raw = node.attr('data-src') || node.attr('data-original') || node.attr('data-actualsrc') || node.attr('src') || '';
      if (!raw || raw.startsWith('/files/apps/ingest/') || raw.startsWith('data:')) continue;
      const absUrl = safeAbsoluteUrl(raw, input.baseUrl);
      if (!absUrl) continue;
      const reused = seen.get(absUrl);
      if (reused) {
        node.attr('src', reused.url).removeAttr('data-src data-original data-actualsrc srcset data-srcset');
        continue;
      }
      try {
        const asset = await archiveAsset(ctx, {
          url: absUrl,
          headers: input.baseUrl ? { referer: input.baseUrl } : undefined,
          sourceId: input.sourceId,
          publishedAt: input.publishedAt,
          useProxy: input.useProxy,
          maxBytes: 12 * 1024 * 1024,
          timeoutMs: 10000,
        });
        if (asset.contentType.startsWith('image/')) {
          seen.set(absUrl, asset);
          node.attr('src', asset.url).removeAttr('data-src data-original data-actualsrc srcset data-srcset');
          const baseName = asset.relPath.split('/').pop() || 'image';
          attachments.push({ relPath: asset.relPath, url: asset.url, contentType: asset.contentType, bytes: asset.bytes, name: baseName });
        }
      } catch {
        // fallback: keep sanitized absolute URL
      }
    }
  }

  const sanitized = sanitizeRichHtmlSync($.root().html() || '', input.baseUrl);
  return { ...sanitized, attachments };
}

export async function normalizeMarkdown(
  ctx: AppContext,
  input: {
    markdown: string;
    baseUrl?: string;
    sourceId?: string;
    publishedAt?: string;
    useProxy?: boolean;
    archiveImages?: boolean;
    maxImages?: number;
  },
): Promise<{
  contentText: string;
  attachments: Array<Record<string, Json>>;
}> {
  let md = (input.markdown || '').replace(/\r\n/g, '\n').trim();
  const attachments: Array<Record<string, Json>> = [];
  if (input.archiveImages !== false && md) {
    const matches = [...md.matchAll(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].slice(0, input.maxImages ?? 12);
    const seen = new Map<string, string>();
    for (const m of matches) {
      const rawUrl = m[2];
      if (!rawUrl || rawUrl.startsWith('/files/apps/ingest/') || rawUrl.startsWith('data:')) continue;
      if (seen.has(rawUrl)) {
        md = md.split(m[0]).join(`![${m[1]}](${seen.get(rawUrl)})`);
        continue;
      }
      const absUrl = safeAbsoluteUrl(rawUrl, input.baseUrl);
      if (!absUrl) continue;
      try {
        const asset = await archiveAsset(ctx, {
          url: absUrl,
          headers: input.baseUrl ? { referer: input.baseUrl } : undefined,
          sourceId: input.sourceId,
          publishedAt: input.publishedAt,
          useProxy: input.useProxy,
          maxBytes: 12 * 1024 * 1024,
          timeoutMs: 10000,
        });
        if (asset.contentType.startsWith('image/')) {
          const localUrl = asset.url;
          seen.set(rawUrl, localUrl);
          const baseName = asset.relPath.split('/').pop() || 'image';
          attachments.push({ relPath: asset.relPath, url: asset.url, contentType: asset.contentType, bytes: asset.bytes, name: baseName });
          md = md.split(m[0]).join(`![${m[1]}](${localUrl})`);
        }
      } catch {
        // keep original URL
      }
    }
  }
  return { contentText: md, attachments };
}

const CJK_SYLLABIC_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const TAIL_TRUNCATION_PUNCT_RE =
  /(?:\.{2,}|…+|⋯+|。。。+|\[\s*(?:\.{2,}|…+)\s*\]|\(\s*(?:\.{2,}|…+)\s*\))\s*$/u;

function toCanonicalAlnumStream(value: string | null | undefined): string {
  return String(value ?? '')
    .replace(/&#x?[0-9a-f]+;|[&][a-z0-9]+;/gi, ' ')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function measureSemanticUnits(canonStr: string): number {
  let units = 0;
  for (const ch of canonStr) {
    units += CJK_SYLLABIC_SCRIPT_RE.test(ch) ? 2 : 1;
  }
  return units;
}

/**
 * 100% language-agnostic, information-theoretic summary validator (SSOT):
 * - Zero hardcoded natural-language words or per-language dictionaries.
 * - Uses Unicode character categories (`\p{L}`, `\p{N}`, `\p{Script=...}`), script-normalized semantic density,
 *   title subsumption, and body opening-window / leading-prefix subsumption to discard mechanical slices,
 *   ellipsis truncations, trailing CTA suffixes in any language, and low-information stubs.
 */
export function sanitizeDistinctSummary(
  title: string | null | undefined,
  summary: string | null | undefined,
  contentText: string | null | undefined,
): string | null {
  const rawTrim = typeof summary === 'string' ? summary.trim() : '';
  if (!rawTrim) return null;

  const s = toCanonicalAlnumStream(rawTrim);
  if (!s) return null;

  const t = toCanonicalAlnumStream(title);
  if (t && (s === t || t.includes(s))) return null;

  const sCore = t && s.startsWith(t) ? s.slice(t.length) : s;
  const sUnits = measureSemanticUnits(sCore);
  if (sUnits < 20) return null;

  const b = toCanonicalAlnumStream(contentText);
  if (!b) return rawTrim;

  const bUnits = measureSemanticUnits(b);
  if (bUnits >= 60 && sUnits < 24) return null;

  if (sCore === b || b.startsWith(sCore)) return null;

  const leadOffset = Math.min(b.length, 160);
  const posFull = b.indexOf(sCore);
  if (posFull >= 0 && posFull <= leadOffset) return null;

  const prefixLen = Math.floor(sCore.length * 0.8);
  const sLead = sCore.slice(0, prefixLen);
  if (measureSemanticUnits(sLead) >= 24) {
    const posLead = b.indexOf(sLead);
    if (posLead >= 0 && posLead <= leadOffset) return null;
  }

  if (TAIL_TRUNCATION_PUNCT_RE.test(rawTrim) && posFull >= 0) return null;

  return rawTrim;
}

export function parseRssOrAtom(xml: string, maxItems = 50): CollectedItemInput[] {
  const $ = cheerio.load(xml, { xmlMode: true });
  const items: CollectedItemInput[] = [];
  const unlimited = !Number.isFinite(maxItems) || maxItems <= 0;

  const rssItems = $('item');
  if (rssItems.length > 0) {
    (unlimited ? rssItems : rssItems.slice(0, maxItems)).each((_, el) => {
      const node = $(el);
      const link = node.find('link').first().text().trim();
      const guid = node.find('guid').first().text().trim();
      const title = node.find('title').first().text().trim();
      const desc = node.find('description').first().text().trim();
      const encoded = node.find('content\\:encoded').first().text().trim();
      const author = node.find('author, dc\\:creator').first().text().trim();
      const pubDate = node.find('pubDate, dc\\:date').first().text().trim();
      const rawHtml = encoded || desc;
      const clean = sanitizeRichHtmlSync(rawHtml, link || undefined);
      const descText = encoded && desc ? htmlToCleanText(desc).trim() : '';
      const distinctDesc = sanitizeDistinctSummary(title, descText, clean.contentText);
      const nativeSummary =
        distinctDesc &&
        distinctDesc.length >= 20 &&
        distinctDesc.length <= 600 &&
        distinctDesc.length < clean.contentText.length * 0.75
          ? distinctDesc
          : null;
      const externalId = guid || link || createHash('sha256').update(title + pubDate).digest('hex').slice(0, 24);
      const parsedDate = pubDate && !Number.isNaN(Date.parse(pubDate)) ? new Date(pubDate).toISOString() : null;
      items.push({
        externalId,
        contentKind: 'document',
        title: title || null,
        author: author || null,
        url: link || null,
        summary: nativeSummary,
        contentText: clean.contentText || null,
        contentHtml: clean.contentHtml || null,
        publishedAt: parsedDate,
      });
    });
    return items;
  }

  const entries = $('entry');
  (unlimited ? entries : entries.slice(0, maxItems)).each((_, el) => {
    const node = $(el);
    const id = node.find('id').first().text().trim();
    const link = node.find('link[rel="alternate"]').attr('href') || node.find('link').first().attr('href') || '';
    const title = node.find('title').first().text().trim();
    const summary = node.find('summary').first().text().trim();
    const content = node.find('content').first().text().trim();
    const author = node.find('author > name').first().text().trim();
    const updated = node.find('published, updated').first().text().trim();
    const rawHtml = content || summary;
    const clean = sanitizeRichHtmlSync(rawHtml, link || undefined);
    const summaryText = content && summary ? htmlToCleanText(summary).trim() : '';
    const distinctSum = sanitizeDistinctSummary(title, summaryText, clean.contentText);
    const nativeSummary =
      distinctSum &&
      distinctSum.length >= 20 &&
      distinctSum.length <= 600 &&
      distinctSum.length < clean.contentText.length * 0.75
        ? distinctSum
        : null;
    const externalId = id || link || createHash('sha256').update(title + updated).digest('hex').slice(0, 24);
    const parsedDate = updated && !Number.isNaN(Date.parse(updated)) ? new Date(updated).toISOString() : null;
    items.push({
      externalId,
      contentKind: 'document',
      title: title || null,
      author: author || null,
      url: link || null,
      summary: nativeSummary,
      contentText: clean.contentText || null,
      contentHtml: clean.contentHtml || null,
      publishedAt: parsedDate,
    });
  });

  return items;
}

