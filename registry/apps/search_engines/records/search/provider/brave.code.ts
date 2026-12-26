import type { AppContext } from '@omniweaver/sdk';
import { fetchWithProxy } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    badge: { en: 'Independent Web Index', 'zh-CN': '独立网页与新闻索引' },
    quotaHint: {
      en: 'Commercial search API backed by Brave’s independent global web and news index with low latency. Plans: usage-based pricing at $5 per 1,000 web queries, including $5 recurring monthly credit (~1,000 standard searches/mo).',
      'zh-CN': '基于自建全球网页与新闻索引的商业搜索 API，响应快、无广告干扰。套餐：采用按量付费（Web Search $5/千次请求），账户每月固定享有 $5 免费抵扣额度（约合 1,000 次标准搜索）。',
    },
    requiresApiKey: true,
    supportsNativeContent: false,
    capabilities: { browser: 'none' },
    settingsSchema: [],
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
  },
) {
  if (!input.apiKey) throw new Error('API_KEY_MISSING: Configure Brave Search API key in Search settings.');
  const params = new URLSearchParams({
    q: input.query,
    count: String(Math.min(20, input.limit)),
  });
  const freshMap: Record<string, string> = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };
  if (freshMap[input.timeRange]) params.set('freshness', freshMap[input.timeRange]);
  const endpoint =
    input.topic === 'news'
      ? 'https://api.search.brave.com/res/v1/news/search?'
      : 'https://api.search.brave.com/res/v1/web/search?';

  const resp = await fetchWithProxy(
    ctx,
    endpoint + params.toString(),
    {
      headers: {
        accept: 'application/json',
        'x-subscription-token': input.apiKey,
      },
      signal: AbortSignal.timeout(15000),
    },
    input.useProxy,
    1,
  );
  if (!resp.ok) throw new Error(`Brave HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  let quota: Record<string, unknown> | null = null;
  const remHdr = resp.headers.get('x-ratelimit-remaining') || '';
  const limHdr = resp.headers.get('x-ratelimit-limit') || '';
  const remParts = remHdr.split(',').map((s) => Number(s.trim()));
  const limParts = limHdr.split(',').map((s) => Number(s.trim()));
  if (remParts.length >= 2 && Number.isFinite(remParts[1]) && remParts[1] >= 0) {
    const mRem = Math.trunc(remParts[1]);
    const mLim = limParts.length >= 2 && Number.isFinite(limParts[1]) && limParts[1] > 0 ? Math.trunc(limParts[1]) : null;
    if (mRem > 0 || mLim !== null) {
      quota = {
        remaining: mRem,
        limit: mLim,
        used: mLim !== null ? Math.max(0, mLim - mRem) : null,
        unit: 'requests',
        source: 'header',
      };
    }
  }
  const data = (await resp.json()) as { web?: { results?: Array<Record<string, unknown>> }; results?: Array<Record<string, unknown>> };
  const rows = data.web?.results ?? data.results ?? [];
  return {
    ...(quota ? { quota } : {}),
    results: rows.map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.description ?? ''),
      publishedAt: typeof r.page_age === 'string' ? r.page_age : null,
      content: null,
    })),
  };
}
