import type { AppContext } from '@omniweaver/sdk';
import { fetchWithProxy } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    badge: { en: 'Search & Scrape · Markdown', 'zh-CN': '搜索与抓取 API · Markdown' },
    quotaHint: {
      en: 'Combines web/news search (/v2/search) with anti-bot Markdown scraping in one call. Plans: Free tier (500–1,000 credits/mo); Hobby ($19/mo, 15k credits), Standard ($99/mo, 100k credits), and Growth ($399/mo, 500k credits).',
      'zh-CN': '融合网页检索与反爬正文解析的开发者接口（/v2/search），支持一步返回结构化 Markdown 正文。套餐：Free 免费版 500–1,000 Credits/月；Hobby $19/月（15,000 Credits）、Standard $99/月（100,000 Credits）、Growth $399/月。',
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
    'https://api.firecrawl.dev/v2/team/credit-usage',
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
  if (!resp.ok) throw new Error(`Firecrawl credit-usage HTTP ${resp.status}`);
  const raw = (await resp.json()) as { data?: Record<string, unknown> } & Record<string, unknown>;
  const d = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<string, unknown>;
  const remaining = typeof d.remainingCredits === 'number' ? Math.max(0, Math.trunc(d.remainingCredits)) : null;
  const limit = typeof d.planCredits === 'number' && d.planCredits > 0 ? Math.trunc(d.planCredits) : null;
  const used = limit !== null && remaining !== null ? Math.max(0, limit - remaining) : null;
  return {
    remaining,
    limit,
    used,
    unit: 'credits',
    resetAt: typeof d.billingPeriodEnd === 'string' ? d.billingPeriodEnd : null,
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
  if (!input.apiKey) throw new Error('API_KEY_MISSING: Configure Firecrawl API key in Search settings.');
  const tbsMap: Record<string, string> = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' };
  const payload: Record<string, unknown> = {
    query: input.query,
    limit: input.limit,
    sources: [input.topic === 'news' ? { type: 'news' } : { type: 'web' }],
  };
  if (tbsMap[input.timeRange]) payload.tbs = tbsMap[input.timeRange];
  if (input.includeContent) payload.scrapeOptions = { formats: ['markdown'], onlyMainContent: true };

  const resp = await fetchWithProxy(
    ctx,
    'https://api.firecrawl.dev/v2/search',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(22000),
    },
    input.useProxy,
    1,
  );
  if (!resp.ok) throw new Error(`Firecrawl HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const body = (await resp.json()) as {
    data?: Array<Record<string, unknown>> | { web?: Array<Record<string, unknown>>; news?: Array<Record<string, unknown>> };
  };
  const rows = Array.isArray(body.data)
    ? body.data
    : [...(body.data?.web ?? []), ...(body.data?.news ?? [])];
  return {
    results: rows.map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.description ?? r.snippet ?? ''),
      publishedAt: typeof r.date === 'string' ? r.date : null,
      content: input.includeContent && typeof r.markdown === 'string' ? r.markdown.slice(0, 2400) : null,
    })),
  };
}
