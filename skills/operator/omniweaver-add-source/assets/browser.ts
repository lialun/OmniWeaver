import type {
  CollectorContext,
  CollectedItem,
} from '@omniweaver/collector-sdk';

/**
 * Browser fallback template. Only use when HTTP/HTML cannot get the data.
 * Replace selectors and identity rules with the real source.
 */
export default async function collect(
  ctx: CollectorContext,
): Promise<CollectedItem[]> {
  const page = await ctx.browser.open({ url: ctx.sourceUrl });
  try {
    await page.waitFor({ selector: '.article', timeoutMs: 15_000 });

    const rows = await page.extract({
      selector: '.article',
      baseUrl: ctx.sourceUrl,
      fields: {
        title: '.title',
        url: { selector: 'a.title', attr: 'href' },
        summary: '.summary',
      },
    });

    await ctx.log('browser rows', rows.length);
    if (!rows.length)
      return ctx.fail('SOURCE_EMPTY_RESPONSE', '页面列表没有返回预期内容');
    if (rows.some((row) => !row.title || !row.url))
      return ctx.fail(
        'SOURCE_SCHEMA_CHANGED',
        '列表行缺少标题或链接，请检查实际页面结构',
      );
    // This demonstrates list extraction only. For article/rich-media sources,
    // collect the real body and archive required assets before returning.
    return rows.map((row) => ({
      externalId: row.url,
      title: row.title,
      url: row.url,
      ...(row.summary ? { summary: row.summary } : {}),
    }));
  } finally {
    await page.close();
  }
}
