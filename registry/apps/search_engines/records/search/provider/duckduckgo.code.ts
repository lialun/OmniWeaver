import type { AppContext } from '@omniweaver/sdk';
import { isBrowserProvider, withBrowserPage } from '@omniweaver/apps/browser';

export function describe() {
  return {
    badge: { en: 'Built-in · Privacy Web', 'zh-CN': '内置引擎 · 国际综合' },
    quotaHint: {
      en: 'Privacy-focused web search with solid recall on developer and open-source communities; runs via browser rendering without an API key.',
      'zh-CN': '无追踪综合网页搜索，对海外技术社区与开源项目命中率良好；通过本地浏览器渲染访问，无需配置 API Key。',
    },
    requiresApiKey: false,
    supportsNativeContent: false,
    capabilities: { browser: 'required' },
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
    browserProvider: string | null;
  },
) {
  const provider = isBrowserProvider(input.browserProvider) ? input.browserProvider : 'chrome';
  const params = new URLSearchParams({
    q: input.query,
    ia: input.topic === 'news' ? 'news' : 'web',
  });
  const dfMap: Record<string, string> = { day: 'd', week: 'w', month: 'm', year: 'y' };
  if (dfMap[input.timeRange]) params.set('df', dfMap[input.timeRange]);
  const targetUrl = 'https://duckduckgo.com/?' + params.toString();

  return await withBrowserPage(
    ctx,
    { provider, useProxy: Boolean(input.useProxy && ctx.proxyUrl), timeoutMs: 25000 },
    async (page) => {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      await page
        .waitForSelector('article[data-testid="result"], a[data-testid="result-title-a"], .anomaly-modal__modal', {
          timeout: 10000,
        })
        .catch(() => {});

      const extracted = await page.evaluate((maxItems: number) => {
        if (document.querySelector('.anomaly-modal__modal')) {
          return { challenge: true, items: [] };
        }
        const cards = Array.from(document.querySelectorAll('article[data-testid="result"], li[data-layout="organic"]'));
        const items: Array<{ title: string; url: string; snippet: string }> = [];
        const seen = new Set<string>();

        for (const card of cards) {
          const a = (card.querySelector('a[data-testid="result-title-a"]') ||
            card.querySelector('h2 a[href]')) as HTMLAnchorElement | null;
          if (!a) continue;
          const href = a.href || a.getAttribute('href') || '';
          if (!href.startsWith('http://') && !href.startsWith('https://')) continue;
          if (href.includes('duckduckgo.com')) continue;
          const title = (a.textContent || '').replace(/\s+/g, ' ').trim();
          if (!title || seen.has(href)) continue;
          seen.add(href);
          const sn = card.querySelector('[data-result="snippet"], [data-testid="result-extras-url-link"] ~ div');
          const snippet = (sn?.textContent || '').replace(/\s+/g, ' ').trim();
          items.push({ title, url: href, snippet });
          if (items.length >= maxItems) break;
        }
        return { challenge: false, items };
      }, input.limit);

      if (extracted.challenge) {
        throw new Error('SEARCH_CHALLENGE: DuckDuckGo anomaly challenge triggered.');
      }
      return { results: extracted.items };
    },
  );
}
