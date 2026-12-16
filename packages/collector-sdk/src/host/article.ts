import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import type { ArticleResult } from '../contracts/definitions.ts';
import { SdkError } from './errors.ts';

// HTML parsing replaces invalid character references with the replacement
// character. Some DOM implementations retain NUL instead; keep extracted
// fields valid Unicode before they reach collectors and persistent storage.
const readable = (value: string | null | undefined) =>
  value?.replaceAll('\0', '\ufffd').toWellFormed().trim();

function objects(value: unknown): Record<string, unknown>[] {
  const entries = Array.isArray(value) ? value : [value];
  return entries.filter((entry): entry is Record<string, unknown> =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry));
}

function restricted(value: unknown): boolean {
  return value === false || value === 'false';
}

function declaresPaywall(document: Document, url: string): boolean {
  const page = new URL(url);
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(script.textContent ?? '');
    } catch {
      continue;
    }
    const roots = objects(parsed);
    for (const node of [...roots, ...roots.flatMap(root => objects(root['@graph']))]) {
      const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
      if (!types.some(type => typeof type === 'string' &&
        /^(?:https?:\/\/schema\.org\/)?(?:[A-Za-z]*Article|BlogPosting)$/.test(type))) continue;

      const entity = node.mainEntityOfPage;
      const reference = (typeof entity === 'string' ? entity : objects(entity)[0]?.['@id']) ?? node.url;
      if (typeof reference === 'string') {
        const declaredPage = URL.parse(reference, page);
        if (!declaredPage || declaredPage.origin !== page.origin ||
          declaredPage.pathname.replace(/\/$/, '') !== page.pathname.replace(/\/$/, '')) continue;
      }

      if (restricted(node.isAccessibleForFree) || objects(node.hasPart).some(part =>
        part['@type'] === 'WebPageElement' && restricted(part.isAccessibleForFree))) return true;
    }
  }
  return false;
}

/**
 * Host-side readability extraction. The HTML is untrusted; the result is still
 * untrusted markup and must be sanitized before rendering.
 */
export function extractArticle(
  html: string,
  url: string,
  requirePublicFullText = false,
): ArticleResult | undefined {
  const { document } = parseHTML(html);
  if (requirePublicFullText && declaresPaywall(document, url))
    throw new SdkError('ARTICLE_AUTH_REQUIRED');
  const reader = new Readability(document as never, {
    charThreshold: 200,
  });
  const article = reader.parse();
  if (!article) return undefined;
  const contentHtml = readable(article.content);
  const content = readable(article.textContent);
  if (!contentHtml && !content) return undefined;
  return {
    url,
    ...(readable(article.title) ? { title: readable(article.title) } : {}),
    ...(readable(article.byline) ? { author: readable(article.byline) } : {}),
    ...(readable(article.publishedTime)
      ? { publishedAt: readable(article.publishedTime) }
      : {}),
    content: content ?? '',
    ...(contentHtml ? { contentHtml } : {}),
  };
}
