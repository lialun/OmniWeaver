import type {
  CollectorContext,
  CollectedItem,
  JsonValue,
} from '@omniweaver/collector-sdk';

// The user's source entry is stored by the host in source.url and exposed as ctx.sourceUrl.
// This example assumes the API returns a JSON object with an `items` array.
export default async function collect(
  ctx: CollectorContext,
): Promise<CollectedItem[]> {
  const response = await ctx.http.request({ url: ctx.sourceUrl });
  if (response.status < 200 || response.status >= 300)
    throw new Error(`HTTP ${response.status}`);
  const parsed = JSON.parse(response.text) as JsonValue;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !Array.isArray(parsed.items)
  ) {
    throw new Error('Expected an items array');
  }
  const responseItems = parsed.items;
  if (responseItems.length > 200)
    throw new Error('Split large responses into batches before history lookup');

  const incoming = await Promise.all(
    responseItems.map(async (value): Promise<CollectedItem> => {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Invalid item');
      const row: Record<string, JsonValue> = value;
      if (
        typeof row.url !== 'string' ||
        !/^https?:\/\//.test(row.url) ||
        typeof row.title !== 'string'
      ) {
        throw new Error('Stable URL and title are required by this example');
      }
      // This example's API rotates its source ID, so identity comes from the stable URL.
      const externalId = `url:${await ctx.crypto.digest('sha256', row.url)}`;
      return {
        externalId,
        url: row.url,
        title: row.title,
        ...(typeof row.author === 'string' ? { author: row.author } : {}),
        ...(typeof row.summary === 'string' ? { summary: row.summary } : {}),
        ...(typeof row.content === 'string' ? { content: row.content } : {}),
        ...(typeof row.contentHtml === 'string'
          ? { contentHtml: row.contentHtml }
          : {}),
        ...(typeof row.publishedAt === 'string'
          ? { publishedAt: row.publishedAt }
          : {}),
        ...(typeof row.updatedAt === 'string'
          ? { updatedAt: row.updatedAt }
          : {}),
        ...(row.extra &&
        typeof row.extra === 'object' &&
        !Array.isArray(row.extra)
          ? { extra: row.extra as Record<string, JsonValue> }
          : {}),
      };
    }),
  );

  // Reads only this source's data. URL history handles IDs that rotate between list responses.
  const recentByUrl = new Map(
    (await ctx.history.recent({ limit: 200 }))
      .filter((item) => item.url)
      .map((item) => [item.url!, item]),
  );
  const previousById = new Map(
    (await ctx.history.lookup(incoming.map((item) => item.externalId))).map(
      (item) => [item.externalId, item],
    ),
  );

  // Returned rows replace the saved row. Preserve fields absent from this partial response.
  const merged = new Map<string, CollectedItem>();
  for (const item of incoming) {
    const old = previousById.get(item.externalId) ?? recentByUrl.get(item.url!);
    merged.set(item.externalId, {
      externalId: item.externalId,
      ...(item.title === undefined
        ? old?.title === undefined
          ? {}
          : { title: old.title }
        : { title: item.title }),
      ...(item.author === undefined
        ? old?.author === undefined
          ? {}
          : { author: old.author }
        : { author: item.author }),
      ...(item.url === undefined
        ? old?.url === undefined
          ? {}
          : { url: old.url }
        : { url: item.url }),
      ...(item.summary === undefined
        ? old?.summary === undefined
          ? {}
          : { summary: old.summary }
        : { summary: item.summary }),
      ...(item.content === undefined
        ? old?.content === undefined
          ? {}
          : { content: old.content }
        : { content: item.content }),
      ...(item.contentHtml === undefined
        ? old?.contentHtml === undefined
          ? {}
          : { contentHtml: old.contentHtml }
        : { contentHtml: item.contentHtml }),
      ...(item.publishedAt === undefined
        ? old?.publishedAt === undefined
          ? {}
          : { publishedAt: old.publishedAt }
        : { publishedAt: item.publishedAt }),
      ...(item.updatedAt === undefined
        ? old?.updatedAt === undefined
          ? {}
          : { updatedAt: old.updatedAt }
        : { updatedAt: item.updatedAt }),
      ...(item.extra === undefined
        ? old?.extra === undefined
          ? {}
          : { extra: old.extra }
        : { extra: { ...old?.extra, ...item.extra } }),
    });
  }
  await ctx.log(
    'history-aware: incoming',
    incoming.length,
    'previouslySeen',
    previousById.size,
  );
  return [...merged.values()];
}
