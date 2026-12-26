import type { Json, AppContext } from '@omniweaver/sdk';
import { fetch_page } from '@omniweaver/apps/browser';
import {
  fetchFullArticle,
  fetchWithProxy,
  parseRssOrAtom,
  type CollectedItemInput,
  type EnrichResult,
  type IngestSourceConfig,
  type ListResult,
} from '@omniweaver/apps/ingest_sdk';

function parseFeedTtlSeconds(xmlHead: string): number | null {
  const ttlMatch = /<ttl>\s*(\d+)\s*<\/ttl>/i.exec(xmlHead);
  if (ttlMatch) {
    const mins = Number(ttlMatch[1]);
    if (mins >= 1 && mins <= 10080) return mins * 60;
  }
  const periodMatch = /<sy:updatePeriod>\s*(hourly|daily|weekly|monthly)\s*<\/sy:updatePeriod>/i.exec(xmlHead);
  if (periodMatch) {
    const freqMatch = /<sy:updateFrequency>\s*(\d+)\s*<\/sy:updateFrequency>/i.exec(xmlHead);
    const freq = Math.max(1, Number(freqMatch?.[1] || 1));
    const p = periodMatch[1]!.toLowerCase();
    const baseSec = p === 'hourly' ? 3600 : p === 'daily' ? 86400 : p === 'weekly' ? 604800 : 2592000;
    return Math.max(60, Math.min(86400, Math.round(baseSec / freq)));
  }
  return null;
}

export async function list(
  ctx: AppContext,
  input: { source: IngestSourceConfig; cursor?: Record<string, Json> },
): Promise<ListResult> {
  const s = input.source;
  const targetUrl = String(s.config_json?.url || s.url || '').trim();
  if (!targetUrl) {
    throw new Error('SOURCE_URL_REQUIRED: Configure a valid RSS or Atom feed URL.');
  }

  const prevCursor = input.cursor && typeof input.cursor === 'object' ? input.cursor : (s.cursor_json ?? {});
  const condHeaders: Record<string, string> = {};
  if (typeof prevCursor.httpEtag === 'string' && prevCursor.httpEtag) {
    condHeaders['if-none-match'] = prevCursor.httpEtag;
  }
  if (typeof prevCursor.httpLastModified === 'string' && prevCursor.httpLastModified) {
    condHeaders['if-modified-since'] = prevCursor.httpLastModified;
  }

  const rawMax = s.config_json?.maxItems !== undefined ? Math.trunc(Number(s.config_json.maxItems)) : 30;
  const maxItems = Number.isFinite(rawMax) ? rawMax : 30;
  if (s.browser_provider) {
    const provider = s.browser_provider as 'chrome' | 'obscura' | 'cdp';
    const page = await fetch_page(ctx, { provider, url: targetUrl, useProxy: Boolean(s.use_proxy) });
    if (page.status !== 200) throw new Error(`RSS HTTP ${page.status}`);
    const xml = String(page.text || '');
    const nextCursor: Record<string, Json> = { ...prevCursor };
    const ttlSec = parseFeedTtlSeconds(xml.slice(0, 4000));
    if (ttlSec) nextCursor.feedTtlSeconds = ttlSec;
    return { items: parseRssOrAtom(xml, maxItems), cursor: nextCursor, hasMore: false };
  }

  const resp = await fetchWithProxy(ctx, targetUrl, { headers: condHeaders }, Boolean(s.use_proxy), 2, s.auth_connection_id);
  if (resp.status === 304) {
    return {
      items: [],
      cursor: { ...prevCursor, lastNotModifiedAt: new Date().toISOString() },
      hasMore: false,
    };
  }
  if (!resp.ok) throw new Error(`RSS HTTP ${resp.status}`);

  const xml = await resp.text();
  const nextCursor: Record<string, Json> = { ...prevCursor };
  const etag = resp.headers.get('etag');
  const lastMod = resp.headers.get('last-modified');
  if (etag) nextCursor.httpEtag = etag;
  if (lastMod) nextCursor.httpLastModified = lastMod;
  const ttlSec = parseFeedTtlSeconds(xml.slice(0, 4000));
  if (ttlSec) nextCursor.feedTtlSeconds = ttlSec;
  return { items: parseRssOrAtom(xml, maxItems), cursor: nextCursor, hasMore: false };
}

export async function enrich(
  ctx: AppContext,
  input: { source: IngestSourceConfig; item: CollectedItemInput; force?: boolean },
): Promise<EnrichResult> {
  const { source: s, item } = input;
  const currentLen = (item.contentText || '').trim().length;
  if (!item.url || (!input.force && currentLen >= 600 && item.contentHtml)) {
    return { item: {}, complete: true };
  }
  const full = await fetchFullArticle(ctx, {
    url: item.url,
    sourceId: s.source_id,
    useProxy: Boolean(s.use_proxy),
    renderMode: s.browser_provider ? 'auto' : 'http',
    browserProvider: s.browser_provider,
    archiveImages: true,
    maxImages: 10,
  });
  if (full && full.contentText.length > currentLen) {
    return {
      complete: true,
      item: {
        contentText: full.contentText,
        contentHtml: full.contentHtml,
        summary: item.summary || full.summary || null,
        ...(full.attachments.length ? { attachments: full.attachments } : {}),
      },
    };
  }
  return { item: {}, complete: true };
}

export function describe(ctx?: AppContext) {
  const loc = (dict: Record<string, string>) => (ctx ? ctx.localize(dict, dict.en) : dict.en);
  return {
    capabilities: { browser: 'optional', pagination: 'none' },
    settingsSchema: [
      {
        key: 'maxItems',
        kind: 'number',
        label: loc({ en: 'Max Entries per Poll', 'zh-CN': '单次读取条数上限' }),
        description: loc({
          en: 'Maximum feed entries inspected per poll (-1 or 0 for unlimited)',
          'zh-CN': '每次拉取订阅源时检查的最大文章数量（填 -1 或 0 表示不限）',
        }),
        min: -1,
        unit: loc({ en: 'items', 'zh-CN': '篇' }),
        defaultValue: 30,
      },
    ],
  } as const;
}
