import type {
  CollectedItem,
  CollectorContext,
} from '@omniweaver/collector-sdk';

const NON_ARTICLE_URL =
  /\.(?:jpe?g|png|gif|webp|avif|svg|mp4|m4v|mov|webm|mp3|m4a|wav|ogg|pdf|zip|rar|7z|gz|apk|exe|dmg)(?:[?#]|$)/i;

/**
 * RSS feeds usually link to an article. Fetch the body only for items that are
 * not stored yet, and copy the body already stored for existing items.
 * This is a text-article starter: add source-appropriate managed asset downloads
 * before using it with media. Required body/media failures never save gaps.
 */
async function attachBodies(
  ctx: CollectorContext,
  items: CollectedItem[],
): Promise<number> {
  const stored = new Map<string, CollectedItem>();
  for (let offset = 0; offset < items.length; offset += 200) {
    const batch = items
      .slice(offset, offset + 200)
      .map((item) => item.externalId);
    for (const existing of await ctx.history.lookup(batch))
      stored.set(existing.externalId, existing);
  }
  await ctx.log(
    'history',
    'new',
    items.filter((item) => !stored.has(item.externalId)).length,
    'existing',
    items.filter((item) => stored.has(item.externalId)).length,
  );
  for (const item of items) {
    const previous = stored.get(item.externalId);
    if (!previous) continue;
    for (const key of [
      'title',
      'author',
      'url',
      'summary',
      'content',
      'contentHtml',
      'contentKind',
      'message',
      'attachments',
      'publishedAt',
      'updatedAt',
    ] as const)
      if (item[key] === undefined && previous[key] !== undefined)
        Object.assign(item, { [key]: previous[key] });
    if (previous.extra) item.extra = { ...previous.extra, ...item.extra };
  }
  for (const item of items) {
    if (
      !stored.has(item.externalId) &&
      item.url &&
      NON_ARTICLE_URL.test(item.url)
    )
      return ctx.fail(
        'SOURCE_MEDIA_INCOMPLETE',
        '资源型订阅需要动态代码下载并保存附件',
      );
  }
  const pending = items.filter(
    (item) =>
      !stored.has(item.externalId) &&
      typeof item.url === 'string' &&
      /^https?:\/\//i.test(item.url) &&
      !NON_ARTICLE_URL.test(item.url) &&
      !item.contentHtml,
  );
  let cursor = 0;
  let fetched = 0;
  let failure: { error: unknown } | undefined;
  const worker = async () => {
    while (cursor < pending.length && !failure) {
      const item = pending[cursor++];
      const url = item.url;
      if (!url) continue;
      try {
        const article = await ctx.article.read(url, { timeoutMs: 15_000 });
        if (!article.content?.trim() && !article.contentHtml?.trim())
          return ctx.fail('SOURCE_PARSE_FAILED', '文章正文为空，采集未完成');
        if (article.content) item.content = article.content;
        if (article.contentHtml) item.contentHtml = article.contentHtml;
        if (!item.author && article.author) item.author = article.author;
        if (!item.publishedAt && article.publishedAt)
          item.publishedAt = article.publishedAt;
        if (item.content || item.contentHtml) fetched += 1;
      } catch (error) {
        // Finish in-flight workers, then fail the batch without saving a gap.
        failure ??= { error };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(4, pending.length) }, () => worker()),
  );
  if (failure) throw failure.error;
  // The example metadata declares cheerio. Optional audiovisual content keeps
  // its original reference and position; source-specific opt-in retains the
  // required media check below until its downloader has been implemented.
  if (ctx.config.downloadVideo !== true)
    for (const item of items) {
      if (
        !item.contentHtml ||
        !item.url ||
        !/<(?:iframe|video|audio|embed|object)\b/i.test(item.contentHtml)
      )
        continue;
      const { load } = await import('cheerio');
      const $ = load(item.contentHtml, {}, false);
      let changed = false;
      for (const element of $('iframe,video,audio,embed,object').toArray()) {
        const node = $(element);
        if (node.attr('data-asset-id')) continue;
        const raw =
          node.attr('src') ||
          node.attr('data') ||
          node.find('source[src]').first().attr('src');
        const target = raw ? new URL(raw, item.url).href : item.url;
        node.replaceWith(
          $('<p>').append(
            $('<a>').attr('href', target).text('音视频原始引用（未下载）'),
          ),
        );
        changed = true;
      }
      if (changed) item.contentHtml = $.html();
    }
  for (const item of items) {
    if (
      !item.contentHtml ||
      item.contentHtml === stored.get(item.externalId)?.contentHtml
    )
      continue;
    const media = await ctx.html.query(item.contentHtml, {
      selector:
        'img, picture, video, audio, source, iframe, object, embed, a[download]',
      fields: { assetId: { attr: 'data-asset-id' } },
    });
    if (media.some((row) => !/^[a-f0-9]{64}$/.test(row.assetId ?? '')))
      return ctx.fail(
        'SOURCE_MEDIA_INCOMPLETE',
        '正文包含未归档媒体，请在动态采集代码中下载并引用本地资源',
      );
  }
  await ctx.log(
    'article bodies',
    'attempted',
    pending.length,
    'fetched',
    fetched,
    'present',
    items.filter((item) => item.content || item.contentHtml).length,
    'missing',
    items.filter((item) => !item.content && !item.contentHtml).length,
  );
  return fetched;
}

export default async function collect(
  ctx: CollectorContext,
): Promise<CollectedItem[]> {
  await ctx.log('rss start', ctx.sourceUrl);
  const rows = await ctx.rss.read(ctx.sourceUrl);
  // Preserve the feed's entries. Topic relevance belongs in later analysis;
  // only an explicit collection window can bound this ordinary RSS list.
  const limit =
    ctx.config.maxItems === undefined
      ? rows.length
      : Number(ctx.config.maxItems);
  if (
    !Number.isInteger(limit) ||
    limit < 0 ||
    (ctx.config.maxItems !== undefined && (limit < 1 || limit > 1000))
  )
    return ctx.fail('SOURCE_SCHEMA_CHANGED', 'RSS 条数上限必须为 1 到 1000');
  const items = rows.slice(0, limit);
  await ctx.log(
    'rss list',
    'listed',
    rows.length,
    'selected',
    items.length,
    'maxItems',
    ctx.config.maxItems ?? 'all',
    'stop',
    items.length < rows.length ? 'maxItems' : 'feed end',
  );
  await ctx.log('bodies', await attachBodies(ctx, items));
  return items;
}
