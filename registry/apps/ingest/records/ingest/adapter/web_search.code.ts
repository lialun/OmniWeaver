import type { AppContext } from '@omniweaver/sdk';
import { query as searchQuery } from '@omniweaver/apps/search';
import {
  fetchFullArticle,
  type CollectedItemInput,
  type EnrichResult,
  type IngestSourceConfig,
  type ListResult,
} from '@omniweaver/apps/ingest_sdk';

export async function list(ctx: AppContext, input: { source: IngestSourceConfig }): Promise<ListResult> {
  const s = input.source;
  const cfg = (s.config_json && typeof s.config_json === 'object' ? s.config_json : {}) as Record<string, unknown>;
  const q = String(cfg.query || s.url || '').replace(/^search:\/\//i, '').trim();
  if (!q) {
    throw new Error('SOURCE_CONFIG_INVALID: Configure search query keywords in preferences or source URL.');
  }
  const topic = cfg.topic === 'news' ? 'news' : 'general';
  const timeRange =
    cfg.timeRange === 'any' ||
    cfg.timeRange === 'day' ||
    cfg.timeRange === 'week' ||
    cfg.timeRange === 'month' ||
    cfg.timeRange === 'year'
      ? cfg.timeRange
      : 'week';
  const rawMax = cfg.maxItems !== undefined ? Math.trunc(Number(cfg.maxItems)) : 10;
  const limit = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(20, rawMax) : 10;
  const provider = typeof cfg.provider === 'string' && cfg.provider.trim() ? cfg.provider.trim() : undefined;

  const res = await searchQuery(ctx, {
    query: q,
    topic,
    timeRange,
    limit,
    includeContent: false,
    ...(provider ? { provider } : {}),
  });

  const items: CollectedItemInput[] = (res.results ?? []).map((hit) => ({
    externalId: hit.url,
    url: hit.url,
    title: hit.title,
    summary: hit.snippet || null,
    publishedAt: hit.publishedAt || undefined,
    extra: {
      searchProvider: res.providerUsed,
      domain: hit.domain,
    },
  }));

  return { items, hasMore: false };
}

export async function enrich(
  ctx: AppContext,
  input: { source: IngestSourceConfig; item: CollectedItemInput },
): Promise<EnrichResult> {
  const { source: s, item } = input;
  if (!item.url) return { item: {}, complete: true };
  const full = await fetchFullArticle(ctx, {
    url: item.url,
    sourceId: s.source_id,
    useProxy: Boolean(s.use_proxy || ctx.proxyUrl),
    archiveImages: false,
    timeoutMs: 12000,
  });
  if (full && full.contentText.length >= 80) {
    return {
      complete: true,
      item: {
        contentText: full.contentText,
        contentHtml: full.contentHtml,
        ...(full.author ? { author: full.author } : {}),
        ...(full.publishedAt && !item.publishedAt ? { publishedAt: full.publishedAt } : {}),
      },
    };
  }
  return { item: {}, complete: true };
}

export function describe(ctx?: AppContext) {
  const loc = (dict: Record<string, string>) => (ctx ? ctx.localize(dict, dict.en) : dict.en);
  return {
    capabilities: {
      browser: 'none',
      pagination: 'none',
    },
    settingsSchema: [
      {
        key: 'query',
        kind: 'text',
        label: loc({ en: 'Search Query', 'zh-CN': '搜索关键词 / 表达式' }),
        description: loc({
          en: 'Keywords, exact phrases, or site:domain filters',
          'zh-CN': '支持关键词组合、引号精确匹配与 site:域名 限定',
        }),
        defaultValue: '',
      },
      {
        key: 'topic',
        kind: 'select',
        label: loc({ en: 'Search Topic', 'zh-CN': '检索类别' }),
        defaultValue: 'general',
        options: [
          { value: 'general', label: loc({ en: 'General Web', 'zh-CN': '综合网页 (general)' }) },
          { value: 'news', label: loc({ en: 'News', 'zh-CN': '新闻资讯 (news)' }) },
        ],
      },
      {
        key: 'timeRange',
        kind: 'select',
        label: loc({ en: 'Freshness Window', 'zh-CN': '时间范围' }),
        defaultValue: 'week',
        options: [
          { value: 'day', label: loc({ en: 'Past 24h', 'zh-CN': '过去 24 小时' }) },
          { value: 'week', label: loc({ en: 'Past 7 days', 'zh-CN': '过去 7 天' }) },
          { value: 'month', label: loc({ en: 'Past 30 days', 'zh-CN': '过去 30 天' }) },
          { value: 'year', label: loc({ en: 'Past year', 'zh-CN': '过去 1 年' }) },
          { value: 'any', label: loc({ en: 'Any time', 'zh-CN': '不限时间' }) },
        ],
      },
      {
        key: 'provider',
        kind: 'text',
        label: loc({ en: 'Pin Provider (optional)', 'zh-CN': '指定搜索引擎（可选）' }),
        description: loc({
          en: 'Leave blank for auto priority failover, or enter google / baidu / bing / tavily',
          'zh-CN': '留空按全局优先级自动降级；或填写 google / baidu / bing / tavily 等',
        }),
        defaultValue: '',
      },
      {
        key: 'maxItems',
        kind: 'number',
        label: loc({ en: 'Max Items per Poll', 'zh-CN': '单轮拉取上限' }),
        min: 1,
        max: 20,
        unit: loc({ en: 'items', 'zh-CN': '条' }),
        defaultValue: 10,
      },
    ],
  };
}
