import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import type { ArticleResult } from '../contracts/definitions.ts';

// HTML parsing replaces invalid character references with the replacement
// character. Some DOM implementations retain NUL instead; keep extracted
// fields valid Unicode before they reach collectors and persistent storage.
const readable = (value: string | null | undefined) =>
  value?.replaceAll('\0', '\ufffd').toWellFormed().trim();

/**
 * Host-side readability extraction. The HTML is untrusted; the result is still
 * untrusted markup and must be sanitized before rendering.
 */
export function extractArticle(
  html: string,
  url: string,
): ArticleResult | undefined {
  const { document } = parseHTML(html);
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
