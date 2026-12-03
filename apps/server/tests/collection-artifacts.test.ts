import { test } from 'node:test';
import assert from 'node:assert/strict';
import type {
  CollectedItem,
  CollectorContext,
  HistoryItem,
} from '@omniweaver/collector-sdk';
import collectStarter from '../../../skills/operator/omniweaver-add-source/assets/rss.ts';
import browserStarter from '../../../skills/operator/omniweaver-add-source/assets/browser.ts';

function history(item: CollectedItem): HistoryItem {
  return {
    ...item,
    firstSeenAt: '2026-01-01T00:00:00Z',
    lastSeenAt: '2026-01-01T00:00:00Z',
    contentHash: 'fixture',
  };
}

test('RSS starter rejects failed or empty required bodies and unmanaged rich media', async () => {
  const item = { externalId: 'new', url: 'https://example.com/new' };
  const failure = new Error('HTTP_STATUS_503');
  const ctx = {
    sourceUrl: 'https://example.com/feed',
    config: {},
    rss: { read: async () => [structuredClone(item)] },
    history: { lookup: async () => [] },
    html: { query: async () => [{ assetId: '' }] },
    article: {
      read: async () => {
        throw failure;
      },
    },
    log: async () => {},
    fail: (code: string): never => {
      throw new Error(code);
    },
  } as unknown as CollectorContext;
  await assert.rejects(collectStarter(ctx), (error) => error === failure);
  ctx.article.read = async () => ({ url: item.url, content: '' });
  await assert.rejects(collectStarter(ctx), /SOURCE_PARSE_FAILED/);
  ctx.article.read = async () => ({
    url: item.url,
    content: 'Body',
    contentHtml: '<p>Body</p><img src="https://example.com/expires.png">',
  });
  await assert.rejects(collectStarter(ctx), /SOURCE_MEDIA_INCOMPLETE/);
  ctx.rss.read = async () => [
    { externalId: 'file', url: 'https://example.com/report.pdf' },
  ];
  await assert.rejects(collectStarter(ctx), /SOURCE_MEDIA_INCOMPLETE/);
});

test('RSS starter fetches rich article content even when the feed already supplied plain text', async () => {
  let reads = 0;
  const ctx = {
    sourceUrl: 'https://example.com/feed',
    config: {},
    rss: {
      read: async () => [
        {
          externalId: 'new',
          url: 'https://example.com/new',
          content: 'Flattened feed text',
        },
      ],
    },
    history: { lookup: async () => [] },
    article: {
      read: async () => {
        reads++;
        return {
          url: 'https://example.com/new',
          content: 'Real article',
          contentHtml: '<p><strong>Real article</strong></p>',
        };
      },
    },
    html: { query: async () => [] },
    log: async () => {},
  } as unknown as CollectorContext;
  const [item] = await collectStarter(ctx);
  assert.equal(reads, 1);
  assert.equal(item.contentHtml, '<p><strong>Real article</strong></p>');
  assert.equal(item.content, 'Real article');
});

test('RSS starter preserves complete stored fields without leaking history metadata or repairing old gaps', async () => {
  const previous = history({
    externalId: 'saved',
    title: 'Previous title',
    author: 'Author',
    content: 'Body',
    contentHtml: '<p>Body</p>',
    summary: 'Summary',
    updatedAt: '2026-01-01T00:00:00Z',
    extra: { asset: 'local', keep: true },
  });
  const ctx = {
    sourceUrl: 'https://example.com/feed',
    config: {},
    rss: {
      read: async () => [
        { externalId: 'saved', title: 'New title', extra: { current: true } },
      ],
    },
    history: { lookup: async () => [previous] },
    article: {
      read: async () => {
        throw new Error('must not refetch history');
      },
    },
    log: async () => {},
  } as unknown as CollectorContext;
  const [result] = await collectStarter(ctx);
  assert.deepEqual(result, {
    externalId: 'saved',
    title: 'New title',
    author: 'Author',
    content: 'Body',
    contentHtml: '<p>Body</p>',
    summary: 'Summary',
    updatedAt: '2026-01-01T00:00:00Z',
    extra: { asset: 'local', keep: true, current: true },
  });
});

test('browser starter fails incomplete extraction and closes its page instead of silently omitting rows', async () => {
  let closed = 0;
  const ctx = {
    sourceUrl: 'https://example.com/entries',
    browser: {
      open: async () => ({
        waitFor: async () => {},
        extract: async () => [
          { title: 'Valid', url: 'https://example.com/one' },
          { title: 'Missing URL', url: '' },
        ],
        close: async () => {
          closed++;
        },
      }),
    },
    log: async () => {},
    fail: (code: string): never => {
      throw new Error(code);
    },
  } as unknown as CollectorContext;
  await assert.rejects(browserStarter(ctx), /SOURCE_SCHEMA_CHANGED/);
  assert.equal(closed, 1);
});

for (const [name, collect] of [
  ['Skill RSS starter', collectStarter],
] as const) {
  test(`${name} fetches new article bodies, preserves stored bodies and leaves historical gaps alone`, async () => {
    const rows = ['new', 'saved', 'missing'].map((id) => ({
      externalId: id,
      title: id,
      url: `https://example.com/${id}`,
    }));
    const calls: string[] = [];
    const logs: unknown[][] = [];
    const ctx = {
      sourceUrl: 'https://example.com/feed',
      config: {},
      rss: { read: async () => structuredClone(rows) },
      history: {
        lookup: async () => [
          history({
            ...rows[1],
            content: 'Stored full article',
            contentHtml: '<p>Stored full article</p>',
          }),
          history(rows[2]),
        ],
      },
      html: { query: async () => [] },
      article: {
        read: async (url: string) => {
          calls.push(url);
          return {
            url,
            content: 'New full article',
            contentHtml: '<p>New full article</p>',
          };
        },
      },
      log: async (...values: unknown[]) => {
        logs.push(values);
      },
      fail: (code: string): never => {
        throw new Error(`COLLECTOR_ERROR:${code}`);
      },
    } as unknown as CollectorContext;
    const result = await collect(ctx);
    assert.deepEqual(calls, ['https://example.com/new']);
    assert.equal(result.length, 3);
    assert.equal(result[0].content, 'New full article');
    assert.equal(result[1].content, 'Stored full article');
    assert.equal(result[1].contentHtml, '<p>Stored full article</p>');
    assert.equal(result[2].content, undefined);
  });

  test(`${name} collects every unseen feed row, reuses existing details and honors an explicit window`, async () => {
    let rows = Array.from({ length: 10 }, (_, index) => ({
      externalId: String(index),
      title: `Article ${index}`,
      url: `https://example.com/${index}`,
    }));
    let stored: HistoryItem[] = [];
    const calls: string[] = [];
    const ctx = {
      sourceUrl: 'https://example.com/feed',
      config: {},
      rss: { read: async () => structuredClone(rows) },
      history: {
        lookup: async (ids: string[]) =>
          stored.filter((item) => ids.includes(item.externalId)),
      },
      article: {
        read: async (url: string) => {
          calls.push(url);
          return { url, content: `Body for ${url}` };
        },
      },
      log: async () => {},
      fail: (code: string): never => {
        throw new Error(`COLLECTOR_ERROR:${code}`);
      },
    } as unknown as CollectorContext;
    const first = await collect(ctx);
    assert.equal(first.length, 10);
    assert.equal(first.filter((item) => item.content).length, 10);
    assert.equal(calls.length, 10);
    stored = first.map(history);
    await collect(ctx);
    assert.equal(calls.length, 10);
    // An old first row does not mean every following row is already stored.
    rows = [
      rows[0],
      {
        externalId: 'later',
        title: 'Later new article',
        url: 'https://example.com/later',
      },
      ...rows.slice(1),
    ];
    const mixed = await collect(ctx);
    assert.equal(mixed.length, 11);
    assert.equal(mixed[1].content, 'Body for https://example.com/later');
    assert.equal(calls.length, 11);
    const capped = await collect({ ...ctx, config: { maxItems: 1 } });
    assert.equal(capped.length, 1);
    assert.equal(calls.length, 11);
  });
}

test('RSS news defaults keep video references while explicit audiovisual requirements remain enforced', async () => {
  const {htmlQuery}=await import('@omniweaver/collector-sdk/host');
  const ctx={sourceUrl:'https://example.test/feed',config:{},rss:{read:async()=>[{externalId:'new',url:'https://example.test/article'}]},history:{lookup:async()=>[]},
    article:{read:async()=>({url:'https://example.test/article',content:'Body',contentHtml:'<p>Body</p><iframe src="https://video.example.test/embed/1"></iframe><video><source src="/movie.mp4"></video>'})},
    html:{query:async(html:string,options:Parameters<typeof htmlQuery>[1])=>htmlQuery(html,options)},log:async()=>{},fail:(code:string):never=>{throw Error(code);}} as unknown as CollectorContext;
  const [item]=await collectStarter(ctx);
  assert.doesNotMatch(item.contentHtml!,/<iframe|<video/);
  assert.match(item.contentHtml!,/https:\/\/video.example.test\/embed\/1/);
  assert.match(item.contentHtml!,/https:\/\/example.test\/movie.mp4/);
  Object.assign(ctx.config,{downloadVideo:true});
  await assert.rejects(collectStarter(ctx),/SOURCE_MEDIA_INCOMPLETE/);
});
