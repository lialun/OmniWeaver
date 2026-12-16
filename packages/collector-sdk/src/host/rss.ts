import { createHash } from 'node:crypto';
import Parser from 'rss-parser';
import { load } from 'cheerio';
import { itemsSchema, MAX_EXTERNAL_ID_LENGTH } from '../contracts/index.ts';
import type { CollectedItem } from '../contracts/index.ts';

const parser = new Parser();
function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
}

function authorName(value: unknown, depth = 0): string | undefined {
  if (depth > 3) return undefined;
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value))
    return (
      value
        .map((entry) => authorName(entry, depth + 1))
        .filter(Boolean)
        .join(', ') || undefined
    );
  if (value && typeof value === 'object' && 'name' in value)
    return authorName(value.name, depth + 1);
  return undefined;
}

/** Parsing only: all IO happens through the caller's scoped HTTP capability. */
export async function parseFeed(
  xml: string,
  feedUrl: string,
  limit?: number,
): Promise<CollectedItem[]> {
  if (Buffer.byteLength(xml) > 8 * 1024 * 1024)
    throw new Error('RSS_BODY_LIMIT');
  // RSS needs no DTD/external entities. Reject before invoking the XML parser.
  const markup = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, '');
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(markup))
    throw new Error('RSS_DTD_DENIED');
  let feed;
  try {
    feed = await parser.parseString(xml);
  } catch {
    throw new Error('RSS_PARSE_FAILED');
  }
  if (limit === undefined && feed.items.length > 1000)
    throw new Error('RSS_ITEM_LIMIT');
  const atom = /^\s*(?:<\?[\s\S]*?\?>\s*)*<feed(?:\s|>)/.test(markup);
  const items = feed.items.slice(0, limit ?? 1000).map((item) => {
    let url: string | undefined;
    if (item.link) {
      try {
        const parsed = new URL(item.link, feedUrl);
        if (['http:', 'https:'].includes(parsed.protocol)) url = parsed.href;
      } catch {
        /* Invalid source URL is omitted; another stable identity may exist. */
      }
    }
    const title = item.title?.trim() || undefined;
    const publishedAt = timestamp(item.pubDate ?? item.isoDate);
    // Prefer source identities. The fallback is stable but edits to title/date may create a new identity.
    const fallback = title
      ? createHash('sha256')
          .update(JSON.stringify([feedUrl, title, publishedAt ?? null]))
          .digest('hex')
      : undefined;
    const externalId =
      item.guid?.trim() ||
      item.id?.trim() ||
      url ||
      (fallback && `fallback:${fallback}`);
    if (!externalId) throw new Error('RSS_ITEM_ID_MISSING');
    const summary = atom
      ? item.summary
        ? load(item.summary).root().text().trim() || undefined
        : undefined
      : item.contentSnippet || undefined;
    const content =
      item['content:encodedSnippet'] ||
      (atom && item.content ? item.contentSnippet : undefined);
    // A successful helper result must not silently replace the source text
    // with a prefix. Keep the item contract's existing limits explicit.
    if ((summary?.length ?? 0) > 100_000 || (content?.length ?? 0) > 500_000)
      throw new Error('RSS_ITEM_LIMIT');
    const author = authorName(item.creator) ?? authorName(item.author);
    return {
      externalId:
        externalId.length <= MAX_EXTERNAL_ID_LENGTH
          ? externalId
          : `rss:sha256:${createHash('sha256').update(externalId).digest('hex')}`,
      ...(title ? { title } : {}),
      ...(url ? { url } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(author ? { author } : {}),
      ...(summary ? { summary } : {}),
      ...(content ? { content } : {}),
      extra: {
        feedUrl,
        ...(feed.title ? { feedTitle: feed.title } : {}),
        contentScope: 'feed',
      },
    };
  });
  const result = itemsSchema.safeParse(items);
  if (!result.success) throw new Error('RSS_ITEM_INVALID');
  return result.data;
}
