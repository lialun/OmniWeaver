import type { AppContext } from '@omniweaver/sdk';
import { fetchWithProxy } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    badge: { en: 'Multi-Engine SERP API', 'zh-CN': '多引擎 SERP 托管 API' },
    quotaHint: {
      en: 'Managed SERP proxy supporting Google, Baidu, and Bing with structured JSON output (only successful requests billed). Plans: Free (250 searches/mo); Starter ($25/mo, 1,000 searches), Developer ($75/mo, 5,000 searches), and Production ($150/mo).',
      'zh-CN': '成熟的搜索引擎结果页（SERP）商业托管服务，支持稳定获取 Google、Baidu、Bing 结果（仅成功请求计费）。套餐：Free 免费版 250 次/月；Starter $25/月（1,000 次）、Developer $75/月（5,000 次）、Production $150/月。',
    },
    requiresApiKey: true,
    supportsNativeContent: false,
    supportsQuotaCheck: true,
    capabilities: { browser: 'none' },
    settingsSchema: [
      {
        key: 'engine',
        kind: 'select',
        label: { en: 'Upstream Engine', 'zh-CN': '上游引擎' },
        defaultValue: 'google',
        options: [
          { value: 'google', label: { en: 'Google', 'zh-CN': 'Google' } },
          { value: 'baidu', label: { en: 'Baidu', 'zh-CN': '百度 (Baidu)' } },
          { value: 'bing', label: { en: 'Bing', 'zh-CN': 'Bing' } },
        ],
      },
    ],
  };
}

export async function checkQuota(
  ctx: AppContext,
  input: { useProxy: boolean; apiKey: string | null },
) {
  if (!input.apiKey) throw new Error('API_KEY_MISSING');
  const url = 'https://serpapi.com/account.json?api_key=' + encodeURIComponent(input.apiKey);
  const resp = await fetchWithProxy(ctx, url, { signal: AbortSignal.timeout(8000) }, input.useProxy, 0);
  if (!resp.ok) throw new Error(`SerpApi account HTTP ${resp.status}`);
  const d = (await resp.json()) as Record<string, unknown>;
  const baseLim = Number(d.searches_per_month ?? d.plan_searches_per_month ?? 0);
  const extra = Math.max(0, Number(d.extra_credits ?? 0));
  const limit = baseLim > 0 ? Math.trunc(baseLim + extra) : null;
  const used = typeof d.this_month_usage === 'number' ? Math.trunc(d.this_month_usage) : null;
  const rawLeft = d.total_searches_left ?? d.plan_searches_left ?? d.searches_left;
  const remaining =
    typeof rawLeft === 'number'
      ? Math.max(0, Math.trunc(rawLeft))
      : limit !== null && used !== null
        ? Math.max(0, limit - used)
        : null;
  return {
    remaining,
    limit,
    used,
    unit: 'searches',
    plan: typeof d.plan_name === 'string' && d.plan_name ? d.plan_name : null,
    source: 'api',
  };
}

export async function search(
  ctx: AppContext,
  input: {
    query: string;
    topic: 'general' | 'news';
    timeRange: 'any' | 'day' | 'week' | 'month' | 'year';
    limit: number;
    useProxy: boolean;
    apiKey: string | null;
    config: Record<string, unknown>;
  },
) {
  if (!input.apiKey) throw new Error('API_KEY_MISSING: Configure SerpApi key in Search settings.');
  const engine = typeof input.config?.engine === 'string' && input.config.engine ? input.config.engine : 'google';
  const params = new URLSearchParams({
    api_key: input.apiKey,
    engine,
    q: input.query,
    num: String(input.limit),
  });
  if (engine === 'google') {
    if (input.topic === 'news') params.set('tbm', 'nws');
    const tbsMap: Record<string, string> = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' };
    if (tbsMap[input.timeRange]) params.set('tbs', tbsMap[input.timeRange]);
  }

  const resp = await fetchWithProxy(
    ctx,
    'https://serpapi.com/search.json?' + params.toString(),
    { signal: AbortSignal.timeout(18000) },
    input.useProxy,
    1,
  );
  if (!resp.ok) throw new Error(`SerpApi HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = (await resp.json()) as { organic_results?: Array<Record<string, unknown>>; news_results?: Array<Record<string, unknown>> };
  const rows = data.organic_results ?? data.news_results ?? [];
  return {
    results: rows.slice(0, input.limit).map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.link ?? ''),
      snippet: String(r.snippet ?? ''),
      publishedAt: typeof r.date === 'string' ? r.date : null,
      content: null,
    })),
  };
}
