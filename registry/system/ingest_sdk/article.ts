import { Readability } from '@mozilla/readability';
import * as cheerio from 'cheerio';
import { parseHTML } from 'linkedom';
import type { Json, AppContext } from '@omniweaver/sdk';
import { getIngestHostHooks } from './hooks.ts';
import { isBrowserProvider, type BrowserCookie, type BrowserProvider } from './types.ts';
import { fetchWithProxy } from './http.ts';
import { htmlToCleanText, normalizeRichHtml, sanitizeDistinctSummary, STRIP_WITH_CONTENT } from './sanitize.ts';

function isAntiBotShell(html: string, text: string): boolean {
  if (/操作频繁，请稍后再试|访问过于频繁|当前环境异常|请完成安全验证|环境异常，完成验证|验证后继续访问/i.test(text.slice(0, 800))) {
    return true;
  }
  if (text.length > 600) return false;
  return /just a moment\.{0,3}|checking your browser|enable javascript and cookies|cf-browser-verification|attention required! \| cloudflare|请完成安全验证|环境异常，完成验证|请先登录|登录后查看完整内容/i.test(
    html + ' ' + text,
  );
}

function looksLikeSpaShell(html: string, text: string): boolean {
  if (text.length >= 220) return false;
  return /id="(?:__next|app|root|__nuxt)"|enable javascript|window\.__INITIAL_STATE__|please enable javascript/i.test(html);
}

function extractPageMetadata(html: string): { title: string; author?: string; publishedAt?: string; summary?: string } {
  const $ = cheerio.load(html);
  let title = '';
  let author: string | undefined;
  let publishedAt: string | undefined;
  let summary: string | undefined;

  for (const el of $('script[type="application/ld+json"]').toArray()) {
    try {
      const parsed = JSON.parse($(el).text());
      const items = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.['@graph']) ? parsed['@graph'] : [parsed]);
      for (const node of items) {
        if (!node || typeof node !== 'object') continue;
        if (!title && typeof node.headline === 'string') title = node.headline.trim();
        if (!summary && typeof node.description === 'string') summary = node.description.trim();
        if (!publishedAt && typeof node.datePublished === 'string' && !Number.isNaN(Date.parse(node.datePublished))) {
          publishedAt = new Date(node.datePublished).toISOString();
        }
        if (!author) {
          const a = Array.isArray(node.author) ? node.author[0] : node.author;
          if (typeof a === 'string' && a.trim()) author = a.trim();
          else if (a && typeof a.name === 'string' && a.name.trim()) author = a.name.trim();
        }
      }
    } catch {
      // ignore invalid JSON-LD
    }
  }

  title = title
    || $('meta[property="og:title"]').attr('content')?.trim()
    || $('meta[name="twitter:title"]').attr('content')?.trim()
    || $('h1').first().text().trim()
    || $('title').text().trim()
    || '';
  author = author
    || $('meta[name="author"]').attr('content')?.trim()
    || $('meta[property="article:author"]').attr('content')?.trim()
    || undefined;
  summary = summary
    || $('meta[property="og:description"]').attr('content')?.trim()
    || $('meta[name="description"]').attr('content')?.trim()
    || undefined;
  if (!publishedAt) {
    const rawDate = $('meta[property="article:published_time"]').attr('content')?.trim()
      || $('time[datetime]').first().attr('datetime')?.trim();
    if (rawDate && !Number.isNaN(Date.parse(rawDate))) {
      publishedAt = new Date(rawDate).toISOString();
    }
  }
  return { title, author, publishedAt, summary };
}

function extractMainHtml(rawHtml: string, pageUrl: string): { html: string; title?: string; excerpt?: string; byline?: string } {
  const $ = cheerio.load(rawHtml);

  // CLS detail pages embed full structured article HTML in #__NEXT_DATA__
  if (/^https?:\/\/(?:www\.)?cls\.cn\/detail\//i.test(pageUrl)) {
    const nextRaw = $('#__NEXT_DATA__').first().text().trim();
    if (nextRaw) {
      try {
        const nd = JSON.parse(nextRaw) as Record<string, unknown>;
        const props = (nd.props && typeof nd.props === 'object' ? nd.props : {}) as Record<string, unknown>;
        const initState = (props.initialState && typeof props.initialState === 'object' ? props.initialState : {}) as Record<string, unknown>;
        const detail = (initState.detail && typeof initState.detail === 'object' ? initState.detail : {}) as Record<string, unknown>;
        const art = (detail.articleDetail && typeof detail.articleDetail === 'object' ? detail.articleDetail : null) as Record<string, unknown> | null;
        if (art && typeof art.content === 'string' && art.content.trim().length >= 40) {
          return {
            html: art.content,
            title: typeof art.title === 'string' ? art.title.trim() : undefined,
            excerpt: typeof art.brief === 'string' ? art.brief.trim() : undefined,
            byline: typeof art.author === 'string' ? art.author.trim() : undefined,
          };
        }
      } catch {
        // fallback to DOM selectors
      }
    }
  }

  const exactSelectors = [
    '#js_content',
    '.article-with-html',
    '.jin10-news-cdetails-article',
    '.articleDetailContent',
    '.detail-content',
  ];
  for (const sel of exactSelectors) {
    const el = $(sel).first();
    if (el.length && el.text().replace(/\s+/g, ' ').trim().length >= 60) {
      return { html: el.html() || '' };
    }
  }

  try {
    const { document } = parseHTML(rawHtml);
    try {
      Object.defineProperty(document, 'documentURI', { value: pageUrl, configurable: true });
    } catch {
      // ignore readonly documentURI
    }
    const reader = new Readability(document as unknown as Document);
    const article = reader.parse();
    if (article?.content && article.textContent && article.textContent.trim().length >= 120) {
      return {
        html: article.content,
        title: article.title?.trim() || undefined,
        excerpt: article.excerpt?.trim() || undefined,
        byline: article.byline?.trim() || undefined,
      };
    }
  } catch {
    // fallback to semantic containers
  }

  $(STRIP_WITH_CONTENT + ',header').remove();
  for (const sel of ['article', 'main', '[role="main"]', '.post-content', '.article-content', '.entry-content', '.prose']) {
    const el = $(sel).first();
    if (el.length && el.text().replace(/\s+/g, ' ').trim().length >= 100) {
      return { html: el.html() || '' };
    }
  }
  return { html: '' };
}

export async function fetchFullArticle(
  ctx: AppContext,
  input: {
    url: string;
    sourceId?: string;
    useProxy?: boolean;
    renderMode?: 'http' | 'browser' | 'auto';
    browserProvider?: BrowserProvider | string | null;
    cookies?: BrowserCookie[];
    archiveImages?: boolean;
    maxImages?: number;
    timeoutMs?: number;
  },
): Promise<{
  title: string;
  author?: string;
  publishedAt?: string;
  summary?: string;
  contentText: string;
  contentHtml: string;
  attachments: Array<Record<string, Json>>;
} | null> {
  const mode = input.renderMode ?? 'http';
  let rawHtml = '';

  async function fetchViaBrowser(provider: BrowserProvider): Promise<string> {
    const hooks = getIngestHostHooks();
    if (!hooks) throw new Error('INGEST_HOST_UNREGISTERED: ingest host browser hook is not registered');
    return hooks.fetchViaBrowser(ctx, {
      provider,
      url: input.url,
      useProxy: input.useProxy,
      cookies: input.cookies,
      timeoutMs: input.timeoutMs,
    });
  }

  if (mode === 'browser' && !isBrowserProvider(input.browserProvider)) {
    throw new Error('BROWSER_PROVIDER_REQUIRED: fetchFullArticle(renderMode="browser") requires an explicit browserProvider ("obscura" | "chrome" | "cdp")');
  }

  try {
    if (mode === 'browser' && isBrowserProvider(input.browserProvider)) {
      rawHtml = await fetchViaBrowser(input.browserProvider);
    } else {
      const res = await fetchWithProxy(
        ctx,
        input.url,
        {
          headers: { accept: 'text/html,application/xhtml+xml' },
          signal: AbortSignal.timeout(input.timeoutMs ?? 15000),
        },
        Boolean(input.useProxy),
      );
      if (res.ok) {
        const ct = res.headers.get('content-type') || '';
        if (ct.includes('html') || ct.includes('xml')) {
          rawHtml = await res.text();
        }
      }
      if (mode === 'auto' && isBrowserProvider(input.browserProvider)) {
        const previewText = rawHtml ? htmlToCleanText(rawHtml) : '';
        if (!rawHtml || looksLikeSpaShell(rawHtml, previewText)) {
          const bp = input.browserProvider;
          rawHtml = await fetchViaBrowser(bp).catch(() => rawHtml);
        }
      }
    }

    if (!rawHtml) return null;
    const meta = extractPageMetadata(rawHtml);
    const extracted = extractMainHtml(rawHtml, input.url);
    const normalized = await normalizeRichHtml(ctx, {
      html: extracted.html,
      baseUrl: input.url,
      sourceId: input.sourceId,
      useProxy: input.useProxy,
      archiveImages: input.archiveImages,
      maxImages: input.maxImages,
    });

    if (isAntiBotShell(rawHtml, normalized.contentText)) return null;
    if (normalized.contentText.length < 60 && normalized.attachments.length === 0) return null;

    const resolvedTitle = extracted.title || meta.title;
    const rawCandidateSummary = (meta.summary || extracted.excerpt || '').trim();
    const distinctMeta = sanitizeDistinctSummary(resolvedTitle, rawCandidateSummary, normalized.contentText);
    const genuineMetaSummary =
      distinctMeta && distinctMeta.length >= 20 && distinctMeta.length <= 600
        ? distinctMeta
        : undefined;

    return {
      title: resolvedTitle,
      author: meta.author || extracted.byline,
      publishedAt: meta.publishedAt,
      summary: genuineMetaSummary,
      contentText: normalized.contentText,
      contentHtml: normalized.contentHtml,
      attachments: normalized.attachments,
    };
  } catch {
    return null;
  }
}

