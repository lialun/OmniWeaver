import type { AppContext } from '@omniweaver/sdk';
import { fetchWithProxy } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    badge: { en: 'Hybrid RAG Search', 'zh-CN': '混合语义检索 · 长摘要' },
    quotaHint: {
      en: 'Hybrid keyword and semantic web search API with freshness filters and long-form page summaries. Plans: token-metered Free tier with daily refreshing TPD/RPS quotas, plus enterprise high-concurrency plans.',
      'zh-CN': '面向 AI 应用的混合关键词与语义搜索接口，支持时效过滤与网页长文本摘要返回。套餐：提供按日刷新 TPD/RPS 限额的免费套餐，以及面向高并发业务的企业商业接入。',
    },
    requiresApiKey: true,
    supportsNativeContent: true,
    capabilities: { browser: 'none' },
    settingsSchema: [],
  };
}

export async function search(
  ctx: AppContext,
  input: {
    query: string;
    timeRange: 'any' | 'day' | 'week' | 'month' | 'year';
    limit: number;
    includeContent: boolean;
    useProxy: boolean;
    apiKey: string | null;
  },
) {
  if (!input.apiKey) throw new Error('API_KEY_MISSING: Configure LangSearch API key in Search settings.');
  const freshMap: Record<string, string> = { day: 'oneDay', week: 'oneWeek', month: 'oneMonth', year: 'oneYear' };
  const payload: Record<string, unknown> = {
    query: input.query,
    count: Math.min(10, input.limit),
    summary: input.includeContent,
    freshness: freshMap[input.timeRange] || 'noLimit',
  };

  const resp = await fetchWithProxy(
    ctx,
    'https://api.langsearch.com/v1/web-search',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(18000),
    },
    input.useProxy,
    1,
  );
  if (!resp.ok) throw new Error(`LangSearch HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const raw = (await resp.json()) as { data?: { webPages?: { value?: Array<Record<string, unknown>> } }; webPages?: { value?: Array<Record<string, unknown>> } };
  const items = raw.data?.webPages?.value ?? raw.webPages?.value ?? [];
  return {
    results: items.map((r) => ({
      title: String(r.name ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.snippet ?? ''),
      publishedAt: typeof r.datePublished === 'string' ? r.datePublished : null,
      content: input.includeContent && typeof r.summary === 'string' ? r.summary.slice(0, 2400) : null,
    })),
  };
}
