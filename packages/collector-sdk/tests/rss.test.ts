import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeed, createCollectorCapabilities } from '../src/host/index.ts';
import { resultSchema } from '../src/contracts/index.ts';

const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>News</title><link>https://example.com</link>
<description>Example</description><item><guid>stable-1</guid><title>A &amp; B</title><link>/first</link>
<description><![CDATA[<p>Hello world</p>]]></description><pubDate>Sun, 25 Oct 2026 08:00:00 +0800</pubDate></item></channel></rss>`;

test('RSS yields common items with stable identity, plain text, relative URL and timezone', async () => {
  const [item] = await parseFeed(rss, 'https://example.com/feed');
  assert.equal(item.externalId, 'stable-1');
  assert.equal(item.title, 'A & B');
  assert.equal(item.url, 'https://example.com/first');
  assert.equal(item.summary, 'Hello world');
  assert.equal(item.content, undefined);
  assert.equal(item.publishedAt, '2026-10-25T00:00:00.000Z');
});

test('Atom uses its source id and a missing publication date remains absent', async () => {
  const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><id>feed</id><updated>bad</updated>
    <entry><id>urn:entry:1</id><title>Entry</title><link href="https://example.com/entry"/></entry></feed>`;
  const [item] = await parseFeed(xml, 'https://example.com/atom');
  assert.equal(item.externalId, 'urn:entry:1');
  assert.equal(item.publishedAt, undefined);
  await assert.rejects(
    parseFeed(
      xml.replace('</entry>', '<updated>bad</updated></entry>'),
      'https://example.com/atom',
    ),
    /RSS_PARSE_FAILED/,
  );
});

test('RSS authors accept plain text and Atom-style names without leaking structured metadata into the SDK', async () => {
  for (const [markup, expected] of [
    ['<author>Alex Writer</author>', 'Alex Writer'],
    [
      '<author xmlns:author="http://www.w3.org/2005/Atom"><name>Sam Researcher</name><title>Editor</title></author>',
      'Sam Researcher',
    ],
    ['<author><department>Research</department></author>', undefined],
  ] as const) {
    const capabilities = createCollectorCapabilities({
      requestText: async () => rss.replace('</item>', markup + '</item>'),
    });
    const items = (await capabilities['rss.read'](
      ['https://example.com/feed'],
      new AbortController().signal,
    )) as unknown as Array<{ author?: string; externalId: string }>;
    assert.equal(items[0].author, expected);
    assert.equal(items[0].externalId, 'stable-1');
  }
});

test('multiple feeds use the same SDK, and no network fetch occurs inside parser', async () => {
  const urls: string[] = [];
  const capabilities = createCollectorCapabilities({
    requestText: async (url) => {
      urls.push(url);
      return rss;
    },
  });
  await capabilities['rss.read'](
    ['https://a.example/feed'],
    new AbortController().signal,
  );
  await capabilities['rss.read'](
    ['https://b.example/feed'],
    new AbortController().signal,
  );
  assert.deepEqual(urls, ['https://a.example/feed', 'https://b.example/feed']);
});

test('history capabilities bound and validate input, deduplicate IDs, and return only scoped SDK data', async () => {
  const { createHistoryCapabilities } = await import('../src/host/history.ts');
  let lookupArgs: string[] = [];
  let recentLimit = 0;
  const reader = {
    lookup: async (ids: string[]) => {
      lookupArgs = ids;
      return [
        {
          externalId: ids[0],
          title: 'Existing',
          firstSeenAt: '2026-10-25T00:00:00.000Z',
          lastSeenAt: '2026-10-25T00:00:00.000Z',
          contentHash: 'hash',
        },
      ];
    },
    excluded: async () => ['b'],
    recent: async (limit: number) => {
      recentLimit = limit;
      return [];
    },
  };
  const capabilities = createHistoryCapabilities(reader);
  const lookup = (await capabilities['history.lookup'](
    [['a', 'a', 'b']],
    new AbortController().signal,
  )) as unknown as Array<Record<string, unknown>>;
  assert.deepEqual(lookupArgs, ['a', 'b']);
  assert.equal(lookup[0].externalId, 'a');
  assert.deepEqual(await capabilities['history.excluded'](
    [['a', 'b', 'b']],
    new AbortController().signal,
  ), ['b']);
  assert.equal('id' in lookup[0], false);
  assert.equal('sourceId' in lookup[0], false);
  await capabilities['history.recent'](
    [{ limit: 37 }],
    new AbortController().signal,
  );
  assert.equal(recentLimit, 37);
  await assert.rejects(
    capabilities['history.lookup'](
      [Array.from({ length: 201 }, (_, i) => String(i))],
      new AbortController().signal,
    ),
    /INVALID_HISTORY_ARGUMENT/,
  );
  await assert.rejects(
    capabilities['history.recent'](
      [{ limit: 100000 }],
      new AbortController().signal,
    ),
    /INVALID_HISTORY_ARGUMENT/,
  );
});

test('history errors are bounded and cancellation does not silently return partial data', async () => {
  const { createHistoryCapabilities } = await import('../src/host/history.ts');
  let queries = 0;
  const capabilities = createHistoryCapabilities({
    lookup: async () => {
      queries++;
      return [];
    },
    excluded: async () => [],
    recent: async () => {
      queries++;
      return [
        {
          externalId: 'huge',
          content: 'x'.repeat(1024 * 1024),
          firstSeenAt: '',
          lastSeenAt: '',
          contentHash: '',
        },
      ];
    },
  });
  await assert.rejects(
    capabilities['history.recent']([{}], new AbortController().signal),
    /HISTORY_RESULT_TOO_LARGE/,
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    capabilities['history.lookup']([['id']], controller.signal),
    /HISTORY_CANCELLED/,
  );
  assert.equal(queries, 1);
  assert.deepEqual(
    await capabilities['history.lookup']([[]], new AbortController().signal),
    [],
  );
  assert.equal(queries, 1);
});

test('fallback identity is deterministic, malformed XML and DTDs fail explicitly', async () => {
  const withoutGuid = rss
    .replace('<guid>stable-1</guid>', '')
    .replace('<link>/first</link>', '');
  assert.equal(
    (await parseFeed(withoutGuid, 'https://example.com/feed'))[0].externalId,
    (await parseFeed(withoutGuid, 'https://example.com/feed'))[0].externalId,
  );
  await assert.rejects(
    parseFeed('<rss>broken', 'https://example.com'),
    /RSS_PARSE_FAILED/,
  );
  await assert.rejects(
    parseFeed(
      '<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]>' + rss,
      'https://example.com',
    ),
    /RSS_DTD_DENIED/,
  );
});

test('a bounded RSS window keeps publisher order and permits declaration examples inside CDATA', async () => {
  const item = (id: number) =>
    `<item><guid>${id}</guid><title>Article ${id}</title><description><![CDATA[The HTML starts with <!DOCTYPE html>.]]></description></item>`;
  const xml = `<rss version="2.0"><channel><title>Source</title>${Array.from({ length: 1001 }, (_, id) => item(id)).join('')}</channel></rss>`;
  await assert.rejects(
    parseFeed(xml, 'https://example.com/feed'),
    /RSS_ITEM_LIMIT/,
  );
  const entries = await parseFeed(xml, 'https://example.com/feed', 2);
  assert.deepEqual(
    entries.map((entry) => entry.externalId),
    ['0', '1'],
  );
  assert.match(entries[0].summary ?? '', /The HTML starts with/);
});

test('collection output cannot forge storage fields; structured records need no fake title or URL', () => {
  assert.equal(
    resultSchema.safeParse([{ externalId: '1', extra: { price: 10 } }]).success,
    true,
  );
  assert.equal(resultSchema.safeParse([{ externalId: '1' }]).success, false);
  assert.equal(
    resultSchema.safeParse([
      { externalId: '1', title: 'test', sourceId: 'other' },
    ]).success,
    false,
  );
  assert.equal(
    resultSchema.safeParse([
      { externalId: '1', title: 'test', publishedAt: 123 },
    ]).success,
    false,
  );
});
