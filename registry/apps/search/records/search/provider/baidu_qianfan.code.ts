import type { AppContext } from '@omniweaver/sdk';
import { fetchWithProxy } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    badge: { en: 'Chinese Official API', 'zh-CN': '百度智能云官方 API' },
    quotaHint: {
      en: 'Baidu Cloud Qianfan web search service covering domestic Chinese web and news ecosystems. Plans: includes recurring daily/monthly complimentary call quota, with pay-as-you-go billing and prepaid resource packs on Baidu Cloud.',
      'zh-CN': '百度智能云千帆联网搜索接口，覆盖国内中文网页与资讯生态。套餐：提供平台周期免费调用额度（按日/月配额抵扣），超出后支持百度智能云按量后付费或购买调用资源包。',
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
    timeRange: 'any' | 'day' | 'week' | 'month' | 'year';
    limit: number;
    useProxy: boolean;
    apiKey: string | null;
  },
) {
  if (!input.apiKey) throw new Error('API_KEY_MISSING: Configure Baidu Qianfan Bearer API key in Search settings.');
  const recencyMap: Record<string, string> = { week: 'week', month: 'month', year: 'year', day: 'week' };
  const payload: Record<string, unknown> = {
    messages: [{ role: 'user', content: input.query }],
    search_source: 'baidu_search_v2',
    resource_type_filter: [{ type: 'web', top_k: Math.min(20, input.limit) }],
  };
  if (recencyMap[input.timeRange]) payload.search_recency_filter = recencyMap[input.timeRange];

  const resp = await fetchWithProxy(
    ctx,
    'https://qianfan.baidubce.com/v2/ai_search/web_search',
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
  if (!resp.ok) throw new Error(`Qianfan HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = (await resp.json()) as { references?: Array<Record<string, unknown>> };
  return {
    results: (data.references ?? []).map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.content ?? ''),
      publishedAt: typeof r.date === 'string' ? r.date : null,
      content: null,
    })),
  };
}
