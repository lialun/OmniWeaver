import * as cheerio from 'cheerio';
import type { AppContext } from '@omniweaver/sdk';
import { isBrowserProvider, withBrowserPage } from '@omniweaver/apps/browser';
import { fetchWithProxy } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    badge: { en: 'Built-in · Chinese Web', 'zh-CN': '内置引擎 · 中文检索' },
    quotaHint: {
      en: 'Primary engine for Chinese news, domestic announcements, and web pages with automatic redirect resolution to canonical URLs; no API key required.',
      'zh-CN': '面向中文资讯、国内公告与百科页面的主力检索源，自动解析跳转链接还原真实目标网址，无需配置 API Key。',
    },
    requiresApiKey: false,
    supportsNativeContent: false,
    capabilities: { browser: 'optional' },
    settingsSchema: [],
  };
}

async function resolveBaiduLink(ctx: AppContext, href: string, useProxy: boolean): Promise<string> {
  if (!href.includes('baidu.com/link?')) return href;
  try {
    const resp = await fetchWithProxy(
      ctx,
      href,
      {
        method: 'GET',
        redirect: 'manual',
        headers: { referer: 'https://www.baidu.com/' },
        signal: AbortSignal.timeout(4000),
      },
      useProxy,
      0,
    );
    const loc = resp.headers.get('location');
    if (loc && /^https?:\/\//i.test(loc)) return loc;
    const text = await resp.text().catch(() => '');
    const m = /URL=['"](https?:\/\/[^'"]+)['"]/i.exec(text);
    if (m?.[1]) return m[1];
  } catch {}
  return href;
}

function parseBaiduHtml(html: string, limit: number) {
  const $ = cheerio.load(html);
  const rawItems: Array<{ title: string; url: string; snippet: string }> = [];
  const seen = new Set<string>();

  $('#content_left .result, #content_left .result-op, #content_left div[class*="c-container"]').each((_, el) => {
    if (rawItems.length >= limit) return;
    const card = $(el);
    if (card.attr('cmatchid') || card.hasClass('ec_tuiguang') || card.find('[data-tuiguang]').length > 0) return;
    const a = card.find('h3 a').first();
    const title = (a.text() || card.find('h3').first().text() || '').replace(/\s+/g, ' ').trim();
    const mu = (card.attr('mu') || '').trim();
    const href = (a.attr('href') || '').trim();
    if (href.includes('baidu.com/baidu.php') || mu.includes('lightapp.baidu.com')) return;
    const candidateUrl = /^https?:\/\//i.test(mu) && !mu.includes('baidu.com/s?')
      ? mu
      : href.startsWith('//')
        ? 'https:' + href
        : href;
    if (!title || !/^https?:\/\//i.test(candidateUrl)) return;
    if (
      candidateUrl.includes('baidu.com/baidu.php') ||
      candidateUrl.includes('baidu.com/s?') ||
      candidateUrl.includes('lightapp.baidu.com')
    ) return;
    if (seen.has(candidateUrl)) return;
    seen.add(candidateUrl);

    const snippetEl = card
      .find('[class*="content-right"], .c-abstract, .c-span-last, .c-font-normal.c-color-text')
      .first();
    let snippet = (snippetEl.text() || '').replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim();
    if (!snippet) {
      snippet = card.text().replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').replace(title, '').trim().slice(0, 280);
    }
    rawItems.push({ title, url: candidateUrl, snippet });
  });
  return rawItems;
}

export async function search(
  ctx: AppContext,
  input: {
    query: string;
    timeRange: 'any' | 'day' | 'week' | 'month' | 'year';
    limit: number;
    useProxy: boolean;
    browserProvider: string | null;
  },
) {
  const params = new URLSearchParams({
    wd: input.query,
    rn: String(Math.min(20, Math.max(10, input.limit + 4))),
    ie: 'utf-8',
  });
  if (input.timeRange !== 'any') {
    const nowSec = Math.floor(Date.now() / 1000);
    const spanMap: Record<string, number> = { day: 86400, week: 604800, month: 2592000, year: 31536000 };
    const span = spanMap[input.timeRange];
    if (span) params.set('gpc', `stf=${nowSec - span},${nowSec}|stftype=1`);
  }
  const targetUrl = 'https://www.baidu.com/s?' + params.toString();

  let html = '';
  if (isBrowserProvider(input.browserProvider)) {
    html = await withBrowserPage(
      ctx,
      { provider: input.browserProvider, useProxy: Boolean(input.useProxy && ctx.proxyUrl), timeoutMs: 22000 },
      async (page) => {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#content_left', { timeout: 6000 }).catch(() => {});
        if (page.url().includes('wappass.baidu.com')) {
          throw new Error('SEARCH_CHALLENGE: Baidu wappass security verification triggered.');
        }
        return await page.content();
      },
    );
  } else {
    const resp = await fetchWithProxy(
      ctx,
      targetUrl,
      {
        headers: {
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.7',
          referer: 'https://www.baidu.com/',
        },
        signal: AbortSignal.timeout(15000),
      },
      input.useProxy,
      1,
    );
    if (!resp.ok) throw new Error(`Baidu HTTP ${resp.status}`);
    html = await resp.text();
    if (resp.url.includes('wappass.baidu.com') || html.includes('百度安全验证') || html.includes('wappass.baidu.com')) {
      html = await withBrowserPage(
        ctx,
        { provider: 'obscura', useProxy: Boolean(input.useProxy && ctx.proxyUrl), timeoutMs: 22000 },
        async (page) => {
          await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('#content_left', { timeout: 6000 }).catch(() => {});
          if (page.url().includes('wappass.baidu.com')) {
            throw new Error('SEARCH_CHALLENGE: Baidu wappass security verification triggered.');
          }
          return await page.content();
        },
      );
    }
  }

  const parsed = parseBaiduHtml(html, Math.min(20, input.limit * 3 + 4));
  const resolved = await Promise.all(
    parsed.map(async (it) => ({
      ...it,
      url: await resolveBaiduLink(ctx, it.url, input.useProxy),
    })),
  );
  return {
    results: resolved
      .filter(
        (it) =>
          !it.url.includes('baidu.com/link?') &&
          !it.url.includes('baidu.com/s?') &&
          !it.url.includes('baidu.com/baidu.php') &&
          !it.url.includes('ubs.baidu.com'),
      )
      .slice(0, input.limit),
  };
}
