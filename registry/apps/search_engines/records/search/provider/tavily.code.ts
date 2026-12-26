import type { AppContext } from '@omniweaver/sdk';
import { fetchWithProxy } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    badge: { en: 'AI Search API · Native Text', 'zh-CN': 'AI 搜索 API · 原生全文' },
    quotaHint: {
      en: 'Purpose-built search API for AI agents and RAG with cleaned full-text output. Plans: Researcher Free (1,000 credits/mo); Project ($30/mo, 4,000 credits), Bootstrap ($100/mo, 15k credits), and Pay-As-You-Go ($0.008/credit).',
      'zh-CN': '面向大模型与 RAG 的联网搜索接口，支持直接返回清洗后的网页正文。套餐：Researcher 免费版 1,000 Credits/月；付费版 Project $30/月（4,000 Credits）、Bootstrap $100/月（15,000 Credits）或按量 $0.008/Credit。',
    },
    requiresApiKey: true,
    supportsNativeContent: true,
    supportsQuotaCheck: true,
    capabilities: { browser: 'none' },
    settingsSchema: [],
  };
}

export async function checkQuota(
  ctx: AppContext,
  input: { useProxy: boolean; apiKey: string | null },
) {
  if (!input.apiKey) throw new Error('API_KEY_MISSING');
  const resp = await fetchWithProxy(
    ctx,
    'https://api.tavily.com/usage',
    {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${input.apiKey}`,
      },
      signal: AbortSignal.timeout(8000),
    },
    input.useProxy,
    0,
  );
  if (!resp.ok) throw new Error(`Tavily usage HTTP ${resp.status}`);
  const data = (await resp.json()) as {
    key?: { usage?: number | null; limit?: number | null };
    account?: { current_plan?: string; plan_usage?: number | null; plan_limit?: number | null };
  };
  const acc = data.account ?? {};
  const key = data.key ?? {};
  const accLim = typeof acc.plan_limit === 'number' && acc.plan_limit > 0 ? acc.plan_limit : null;
  const accUsed = typeof acc.plan_usage === 'number' ? acc.plan_usage : null;
  const keyLim = typeof key.limit === 'number' && key.limit > 0 ? key.limit : null;
  const keyUsed = typeof key.usage === 'number' ? key.usage : null;
  const useKeyCap = keyLim !== null && (accLim === null || keyLim < accLim);
  const limit = useKeyCap ? keyLim : accLim;
  const used = useKeyCap ? keyUsed : (accUsed ?? keyUsed);
  const remaining = limit !== null && used !== null ? Math.max(0, limit - used) : null;
  return {
    remaining,
    limit,
    used,
    unit: 'credits',
    plan: typeof acc.current_plan === 'string' && acc.current_plan ? acc.current_plan : null,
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
    includeContent: boolean;
    useProxy: boolean;
    apiKey: string | null;
  },
) {
  if (!input.apiKey) throw new Error('API_KEY_MISSING: Configure Tavily API key in Search settings.');
  const payload: Record<string, unknown> = {
    query: input.query,
    topic: input.topic === 'news' ? 'news' : 'general',
    max_results: input.limit,
    include_raw_content: input.includeContent,
  };
  if (input.timeRange !== 'any') payload.time_range = input.timeRange;

  const resp = await fetchWithProxy(
    ctx,
    'https://api.tavily.com/search',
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
  if (!resp.ok) throw new Error(`Tavily HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = (await resp.json()) as { results?: Array<Record<string, unknown>> };
  return {
    results: (data.results ?? []).map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.content ?? ''),
      publishedAt: typeof r.published_date === 'string' ? r.published_date : null,
      content: input.includeContent && typeof r.raw_content === 'string' ? r.raw_content.slice(0, 2400) : null,
    })),
  };
}
