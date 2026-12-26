import type { AppContext } from '@omniweaver/sdk';
import { fetchWithProxy } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    badge: { en: 'Self-Hosted Metasearch', 'zh-CN': '私有化元搜索引擎' },
    quotaHint: {
      en: 'Open-source metasearch engine aggregating dozens of upstream search sources via JSON API. Open-source (AGPLv3) with no per-query quota limits on your own deployed instance.',
      'zh-CN': '开源可私有化部署的聚合元搜索引擎，可同时聚合数十个上游搜索源并输出 JSON 结果。开源免费（AGPLv3），接入自有或内网部署实例后无调用额度限制。',
    },
    requiresApiKey: false,
    supportsNativeContent: false,
    capabilities: { browser: 'none' },
    settingsSchema: [
      {
        key: 'baseUrl',
        kind: 'text',
        label: { en: 'SearXNG Base URL', 'zh-CN': 'SearXNG 实例地址' },
        placeholder: 'https://searx.example.com',
        defaultValue: '',
      },
    ],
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
  const rawBase = String(input.config?.baseUrl || '').trim();
  if (!rawBase) throw new Error('SEARXNG_URL_MISSING: Configure SearXNG Base URL in Search settings.');
  let parsedBase: URL;
  try {
    parsedBase = new URL(rawBase);
  } catch {
    throw new Error('SEARXNG_URL_INVALID: Base URL must be a valid http:// or https:// URL.');
  }
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new Error('SEARXNG_URL_PROTOCOL_FORBIDDEN: Only http:// and https:// schemes are allowed.');
  }
  if (parsedBase.username || parsedBase.password) {
    throw new Error('SEARXNG_URL_CREDENTIALS_FORBIDDEN: Use Vault API Key instead of embedding credentials in Base URL.');
  }
  const host = parsedBase.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (
    host === '169.254.169.254' ||
    host === [100, 100, 100, 200].join('.') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === 'fd00:ec2::254' ||
    host.startsWith('169.254.') ||
    host.endsWith('169.254.169.254')
  ) {
    throw new Error('SEARXNG_URL_SSRF_BLOCKED: Cloud metadata endpoints are forbidden.');
  }
  const target = new URL(parsedBase.pathname.replace(/\/+$/, '') + '/search', parsedBase.origin);
  target.searchParams.set('q', input.query);
  target.searchParams.set('format', 'json');
  target.searchParams.set('categories', input.topic === 'news' ? 'news' : 'general');
  if (input.timeRange !== 'any') target.searchParams.set('time_range', input.timeRange);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (input.apiKey) headers.authorization = `Bearer ${input.apiKey}`;

  const resp = await fetchWithProxy(
    ctx,
    target.toString(),
    { headers, redirect: 'error', signal: AbortSignal.timeout(15000) },
    input.useProxy,
    1,
  );
  if (!resp.ok) throw new Error(`SearXNG HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = (await resp.json()) as { results?: Array<Record<string, unknown>> };
  return {
    results: (data.results ?? []).slice(0, input.limit).map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.content ?? ''),
      publishedAt: typeof r.publishedDate === 'string' ? r.publishedDate : null,
      content: null,
    })),
  };
}
