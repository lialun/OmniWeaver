import type { AppContext } from '@omniweaver/sdk';
import { fetchWithProxy } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    badge: { en: 'Neural Search · Native Text', 'zh-CN': '语义搜索 API · 原生全文' },
    quotaHint: {
      en: 'Embedding-based neural search excelling at primary engineering blogs, papers, and research reports with native full text. Plans: Starter Free ($10 credit/mo); Developer Pay-As-You-Go ($4–$7 per 1k searches, +$1/1k content pages) and Enterprise.',
      'zh-CN': '基于向量语义的搜索引擎，擅长发掘一手技术博客、论文与深度研报，原生支持返回网页全文。套餐：Starter 免费版含 $10/月额度；Developer 按量付费约 $4–$7/千次检索（正文 $1/千页），另设企业定制版。',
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
    topic: 'general' | 'news';
    timeRange: 'any' | 'day' | 'week' | 'month' | 'year';
    limit: number;
    includeContent: boolean;
    useProxy: boolean;
    apiKey: string | null;
  },
) {
  if (!input.apiKey) throw new Error('API_KEY_MISSING: Configure Exa API key in Search settings.');
  const payload: Record<string, unknown> = {
    query: input.query,
    type: 'auto',
    numResults: input.limit,
  };
  if (input.topic === 'news') payload.category = 'news';
  if (input.timeRange !== 'any') {
    const msMap: Record<string, number> = { day: 86400e3, week: 7 * 86400e3, month: 30 * 86400e3, year: 365 * 86400e3 };
    if (msMap[input.timeRange]) payload.startPublishedDate = new Date(Date.now() - msMap[input.timeRange]).toISOString();
  }
  if (input.includeContent) {
    payload.contents = { text: { maxCharacters: 2400 } };
  }

  const resp = await fetchWithProxy(
    ctx,
    'https://api.exa.ai/search',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': input.apiKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(18000),
    },
    input.useProxy,
    1,
  );
  if (!resp.ok) throw new Error(`Exa HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = (await resp.json()) as { results?: Array<Record<string, unknown>> };
  return {
    results: (data.results ?? []).map((r) => {
      const text = typeof r.text === 'string' ? r.text : '';
      return {
        title: String(r.title ?? r.url ?? ''),
        url: String(r.url ?? ''),
        snippet: text ? text.slice(0, 280) : String(r.summary ?? ''),
        publishedAt: typeof r.publishedDate === 'string' ? r.publishedDate : null,
        content: input.includeContent && text ? text.slice(0, 2400) : null,
      };
    }),
  };
}
