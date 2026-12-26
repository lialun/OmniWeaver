import * as cheerio from 'cheerio';
import type { AppContext } from '@omniweaver/sdk';
import { isBrowserProvider, withBrowserPage } from '@omniweaver/apps/browser';
import { fetchWithProxy } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    badge: { en: 'Built-in · Bilingual', 'zh-CN': '内置引擎 · 中英双语' },
    quotaHint: {
      en: 'Balanced bilingual web and news coverage with steady availability, well suited as a primary failover engine without an API key.',
      'zh-CN': '中英文网页与新闻检索表现均衡、可用性稳定，适合作为主力顺延备选引擎，无需配置 API Key。',
    },
    requiresApiKey: false,
    supportsNativeContent: false,
    capabilities: { browser: 'optional' },
    settingsSchema: [],
  };
}

function unwrapBingUrl(rawHref: string): string {
  try {
    const u = new URL(rawHref);
    if (u.hostname.endsWith('bing.com') && u.pathname.startsWith('/ck/a')) {
      const enc = u.searchParams.get('u') || '';
      if (enc.startsWith('a1')) {
        const decoded = Buffer.from(enc.slice(2), 'base64url').toString('utf8');
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
  } catch {}
  return rawHref;
}

function parseBingHtml(html: string, limit: number) {
  const $ = cheerio.load(html);
  const items: Array<{ title: string; url: string; snippet: string }> = [];
  const seen = new Set<string>();

  $('#b_results li.b_algo, .news-card').each((_, el) => {
    if (items.length >= limit) return;
    const card = $(el);
    const a = card.find('h2 a, a.title').first();
    const title = (a.text() || '').replace(/\s+/g, ' ').trim();
    const rawHref = (a.attr('href') || '').trim();
    if (!title || !/^https?:\/\//i.test(rawHref)) return;
    const url = unwrapBingUrl(rawHref);
    if (!/^https?:\/\//i.test(url) || url.includes('bing.com/search') || seen.has(url)) return;
    seen.add(url);
    const snippet = (card.find('.b_caption p, .b_lineclamp2, .b_lineclamp3, .snippet').first().text() || '')
      .replace(/\s+/g, ' ')
      .trim();
    items.push({ title, url, snippet });
  });
  return items;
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
  const params = new URLSearchParams({
    q: input.query,
    ...(input.topic !== 'news' ? { webscp: '1', FORM: 'HDRWSC' } : {}),
  });
  const freshMap: Record<string, string> = { day: 'ez1', week: 'ez2', month: 'ez3' };
  if (freshMap[input.timeRange]) params.set('filters', `ex1:"${freshMap[input.timeRange]}"`);
  const path = input.topic === 'news' ? '/news/search?' : '/search?';
  const targetUrl = 'https://www.bing.com' + path + params.toString();

  const provider = isBrowserProvider(input.browserProvider) ? input.browserProvider : null;
  if (provider) {
    const html = await withBrowserPage(
      ctx,
      { provider, useProxy: Boolean(input.useProxy && ctx.proxyUrl), timeoutMs: 24000 },
      async (page) => {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#b_results li.b_algo, .news-card', { timeout: 8000 }).catch(() => {});
        return await page.content();
      },
    );
    return { results: parseBingHtml(html, input.limit) };
  }

  const resp = await fetchWithProxy(
    ctx,
    targetUrl,
    {
      headers: {
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8',
      },
      signal: AbortSignal.timeout(15000),
    },
    input.useProxy,
    1,
  );
  if (!resp.ok) throw new Error(`Bing HTTP ${resp.status}`);
  return { results: parseBingHtml(await resp.text(), input.limit) };
}
