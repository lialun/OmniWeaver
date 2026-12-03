import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rssTemplate } from '@omniweaver/collector-sdk/guest';
import { createBrowserRuntime, createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { startScheduler } from '@omniweaver/collector-engine';
import { createCollectionStore } from '../src/persistence/collection-store.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createSourceService, MAX_SOURCE_RUNS } from '../src/source/service.ts';
import type { RepairService } from '../src/repair/service.ts';
import { createApiServer } from '../src/http/server.ts';
import { createTableService } from '../src/tables/service.ts';
import { setup, feed } from './helpers.ts';

export const input = (url: string) => ({
  url,
  name: url,
  type: 'rss',
  code: rssTemplate,
  config: { url },
  enabled: false,
  intervalSeconds: 60,
});

test('individual commits are visible and emit once before a failed run settles', async () => {
  let reached!: () => void;
  let release!: () => void;
  const first = new Promise<void>((resolve) => { reached = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const app = await setup({ requestText: async () => {
    reached();
    await gate;
    return '{}';
  } });
  const code = `import type { Collector } from '@omniweaver/collector-sdk';
    const collect: Collector = async ctx => {
      await ctx.items.commit({ externalId: 'first', title: 'First' });
      await ctx.items.commit({ externalId: 'first', title: 'First' });
      if (ctx.mode === 'preview') return null;
      await ctx.http.request({ url: ctx.sourceUrl });
      return ctx.fail('SECOND_ITEM_FAILED');
    };
    export default collect;`;
  try {
    const config = { ...input('https://example.com/list'), type: 'custom', code };
    const source = await app.engine.saveSource(config);
    const preview = await app.engine.preview(config, undefined, source.id);
    assert.equal(preview.items.length, 1);
    assert.equal((await app.store.listItems(source.id, 10, 0)).length, 0);
    const run = app.engine.runSource(source.id);
    await first;
    try {
      assert.equal((await app.store.listItems(source.id, 10, 0)).length, 1);
      assert.equal((await app.store.listRuns(source.id, 1))[0].status, 'running');
      assert.equal((await app.db.query('SELECT item_id FROM collection_changes WHERE source_id=$1', [source.id])).rows.length, 1);
      await assert.rejects(app.engine.runSource(source.id), /SOURCE_BUSY/);
    } finally { release(); }
    assert.equal((await run).itemCount, 1);
    assert.equal((await run).status, 'failed');
  } finally {
    release();
    await app.db.close();
  }
});

test('a shared asset remains playable until its last source is deleted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omni-source-assets-'));
  try {
    const store = createFileAssetStore(root);
    const bytes = Buffer.from('managed media');
    const input = { bytes, contentType: 'video/mp4', sourceUrl: 'https://example.com/media' };
    const first = await store.save({ ...input, sourceId: 'first' });
    assert.equal((await store.save({ ...input, sourceId: 'second' })).assetId, first.assetId);
    assert.deepEqual(await store.sourceUsage('first'), { count: 1, bytes: bytes.length });
    await store.deleteSource('first');
    assert.deepEqual(await store.sourceUsage('first'), { count: 0, bytes: 0 });
    assert.deepEqual((await store.get(first.assetId))?.body, bytes);
    await store.deleteSource('second');
    assert.equal(await store.get(first.assetId), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('owner deletion removes an item permanently, preserves shared media, and skips its ID on every write path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omni-item-assets-'));
  const assets = createFileAssetStore(root);
  const app = await setup({
    async removeUnusedItemAssets(sourceId, ids) {
      for (const id of await app.store.unreferencedSourceAssets(sourceId, ids))
        await assets.release(sourceId, id);
    },
  });
  const sources = createSourceService({
    engine: app.engine,
    locks: createLockManager(),
    repair: {} as RepairService,
    assets,
  });
  const token = 'test-only-token-not-for-real-deployment';
  const server = createApiServer(app.engine, token, undefined, assets,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { sources } as Parameters<typeof createApiServer>[11]);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (path: string, method = 'GET', json?: unknown) =>
    fetch(origin + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
  try {
    const externalId = 'resource/one?#';
    const source = await app.engine.saveSource({
      ...input('https://example.com/list'),
      type: 'custom',
      code: `import type { Collector } from '@omniweaver/collector-sdk';
        const collect: Collector = async ctx => {
          await ctx.log(JSON.stringify(await ctx.history.excluded([ ${JSON.stringify(externalId)} ])));
          await ctx.items.commit({ externalId: ${JSON.stringify(externalId)}, title: 'Streamed' });
          return null;
        };
        export default collect;`,
    });
    const other = await app.engine.saveSource(input('https://example.com/other'));
    const save = (value: string, sourceId = source.id) => assets.save({
      bytes: Buffer.from(value), sourceId, contentType: 'video/mp4', sourceUrl: source.url,
    });
    const exclusive = await save('exclusive bytes');
    const sameSource = await save('shared within source');
    const legacy = await save('legacy extra media');
    const sameFile = await save('shared across sources');
    await save('shared across sources', other.id);
    const value = {
      externalId, title: 'Remove me', content: 'Some original content',
      attachments: [exclusive, sameSource, sameFile, legacy].map(({ assetId }) => ({ assetId })),
    };
    const importRun = await app.engine.importItems(source.id, [
      value,
      {
        externalId: 'keep',
        contentHtml: `<img data-asset-id="${sameSource.assetId}">`,
        extra: { files: [{ assetId: legacy.assetId }] },
      },
    ]);
    assert.equal(importRun.itemCount, 2);
    await app.engine.importItems(other.id, [
      { externalId, attachments: [{ assetId: sameFile.assetId }] },
    ]);
    const item = (await app.store.listItems(source.id, 10, 0))
      .find((entry) => entry.externalId === externalId)!;
    const tables = createTableService(app.db);
    const tableId = 'linked-results';
    await tables.save({ id: tableId, title: 'Results', schema: { type: 'object' } });
    await tables.putRow(tableId, 'linked', { original: item.id });
    await tables.putRow(tableId, 'independent', { title: 'Unlinked analysis' });
    const viewQuery = { tableId, includeTotal: true, orderBy: { field: 'title' } };
    assert.equal((await tables.rows(viewQuery, 'original')).total, 2);
    const path = `/api/items/${item.id}`;
    const exclusions = `/api/sources/${source.id}/item-exclusions`;
    assert.equal((await fetch(origin + path, { method: 'DELETE' })).status, 401);
    assert.deepEqual(await (await request(path, 'DELETE')).json(), { deleted: true, mediaCleaned: true });
    assert.equal((await request(path)).status, 404);
    assert.equal((await tables.rows(viewQuery, 'original')).total, 1);
    assert.equal((await tables.rows(viewQuery)).total, 2);
    assert.equal(await assets.get(exclusive.assetId), undefined);
    assert.ok(await assets.get(sameSource.assetId));
    assert.ok(await assets.get(legacy.assetId));
    assert.ok(await assets.get(sameFile.assetId));
    assert.equal(await assets.hasSourceAsset(source.id, sameFile.assetId), false);
    const [record] = await (await request(exclusions)).json();
    assert.deepEqual(record, { externalId, deletedAt: record.deletedAt });
    assert.ok(Date.parse(record.deletedAt));

    const poll = await app.engine.runSource(source.id);
    assert.equal(poll.itemCount, 0);
    assert.ok(poll.logs.split('\n').includes(JSON.stringify([externalId])));
    const batch = await app.store.startRun(source);
    await app.store.commitItem(batch.id, source.id, value);
    assert.equal((await app.store.complete(batch.id, source.id, [value])).itemCount, 0);
    const redownloaded = await save('new bytes for excluded item');
    const reimport = await app.engine.importItems(source.id, [{
      ...value, attachments: [{ assetId: redownloaded.assetId }],
    }]);
    assert.equal(reimport.status, 'succeeded');
    assert.equal(reimport.itemCount, 0);
    assert.equal(await assets.get(redownloaded.assetId), undefined);
    assert.deepEqual(await app.store.lookupHistory(source.id, [externalId]), []);
    assert.equal((await app.db.query(
      'SELECT item_id FROM collection_changes WHERE source_id=$1', [source.id],
    )).rows.length, 0);
    assert.equal((await app.store.lookupHistory(other.id, [externalId])).length, 1);

    assert.deepEqual(await (await request(exclusions, 'DELETE', { externalId })).json(), { removed: true });
    assert.deepEqual(await (await request(exclusions)).json(), []);
    assert.equal((await request(path)).status, 404);
    assert.equal((await app.engine.runSource(source.id)).itemCount, 1);
    assert.equal((await app.store.lookupHistory(source.id, [externalId]))[0].title, 'Streamed');
  } finally {
    server.close();
    await app.db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('historical imports preserve the live schedule and do not trigger collection processing', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource(input('https://example.com/history'));
    const history = { externalId: 'history', title: 'Historical item' };
    const result = await app.engine.importItems(source.id, [history]);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.itemCount, 1);
    assert.equal((await app.store.getSource(source.id))?.nextRunAt, source.nextRunAt);
    assert.equal((await app.store.listItems(source.id, 10, 0))[0]?.externalId, 'history');
    assert.equal((await app.db.query('SELECT sequence FROM collection_changes WHERE source_id=$1', [source.id])).rows.length, 0);
  } finally {
    await app.db.close();
  }
});

test('two uniform sources reuse RSS SDK; repeat runs upsert content and preserve original discovery', async () => {
  let title = 'First entry';
  const app = await setup({ requestText: async () => feed(title) });
  try {
    const a = await app.engine.saveSource(input('https://a.example/feed'));
    const b = await app.engine.saveSource({
      ...input('https://b.example/feed'),
      type: 'custom',
    });
    for (const source of [a, b])
      assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
    const before = await app.store.listItems(a.id, 100, 0);
    assert.equal(before.length, 2);
    assert.equal((await app.store.listItems(b.id, 100, 0)).length, 2);
    title = 'Changed entry';
    assert.equal((await app.engine.runSource(a.id)).status, 'succeeded');
    const after = await app.store.listItems(a.id, 100, 0);
    assert.equal(after.length, 2);
    const changed = after.find((item) => item.externalId === 'entry-1')!;
    assert.equal(changed.title, title);
    assert.equal(
      changed.firstSeenAt,
      before.find((item) => item.externalId === 'entry-1')!.firstSeenAt,
    );
    assert.notEqual(
      changed.contentHash,
      before.find((item) => item.externalId === 'entry-1')!.contentHash,
    );
    assert.equal(
      (await app.store.listItems(b.id, 100, 0)).find(
        (item) => item.externalId === 'entry-1',
      )!.title,
      'First entry',
    );
    assert.equal((await app.store.listRuns(a.id, 100)).length, 2);
  } finally {
    await app.db.close();
  }
});

test('run log starts, captures ctx.log lines and ends with the result', async () => {
  const code = `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
    export default async function (ctx: CollectorContext): Promise<CollectedItem[]> {
      await ctx.log('step one');
      await ctx.log('items', 2);
      return [
        { externalId: 'a', title: 'A' },
        { externalId: 'b', title: 'B' },
      ];
    }`;
  const app = await setup();
  try {
    const source = await app.engine.saveSource({
      ...input('https://example.com/feed'),
      type: 'custom',
      code,
    });
    const run = await app.engine.runSource(source.id);
    assert.equal(run.status, 'succeeded');
    assert.match(run.logs, /开始采集/);
    assert.match(run.logs, /step one/);
    assert.match(run.logs, /items 2/);
    assert.match(run.logs, /采集成功，写入 2 条/);
    const listed = await app.store.listRuns(source.id, 10);
    assert.equal(listed[0].logs, run.logs);
  } finally {
    await app.db.close();
  }
});

test('content hash ignores extra key order but changes with content', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource(
      input('https://example.com/feed'),
    );
    const firstRun = await app.store.startRun(source);
    await app.store.complete(firstRun.id, source.id, [
      {
        externalId: 'stable',
        title: 'Same title',
        extra: { a: 1, nested: { y: 2, x: 1 } },
      },
    ]);
    const first = (await app.store.listItems(source.id, 10, 0))[0];
    const secondRun = await app.store.startRun(source);
    await app.store.complete(secondRun.id, source.id, [
      {
        externalId: 'stable',
        title: 'Same title',
        extra: { nested: { x: 1, y: 2 }, a: 1 },
      },
    ]);
    const second = (await app.store.listItems(source.id, 10, 0))[0];
    assert.equal(second.contentHash, first.contentHash);
    assert.equal(second.id, first.id);
    assert.equal(second.title, 'Same title');

    const thirdRun = await app.store.startRun(source);
    await app.store.complete(thirdRun.id, source.id, [
      { externalId: 'stable', title: 'Changed title' },
    ]);
    const third = (await app.store.listItems(source.id, 10, 0))[0];
    assert.notEqual(third.contentHash, first.contentHash);
    assert.equal(third.title, 'Changed title');
    assert.equal(third.id, first.id);
  } finally {
    await app.db.close();
  }
});

test('new SDK capabilities run through the sandbox bridge (POST, HTML, cookies)', async () => {
  const requests: string[] = [];
  const app = await setup({
    request: async (url, options) => {
      requests.push(`${options.method ?? 'GET'} ${url}`);
      if ((options.method ?? 'GET') === 'POST')
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          setCookies: ['session=abc; Path=/'],
          body: Buffer.from('{"ok":true}'),
          url,
        };
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        setCookies: [],
        body: Buffer.from(
          '<div class="row"><a class="title" href="/story/1">One</a></div>',
        ),
        url,
      };
    },
  });
  const code = `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
    export default async function (ctx: CollectorContext): Promise<CollectedItem[]> {
      const login = await ctx.http.request({
        url: 'https://example.com/api',
        method: 'POST',
        json: { q: 'x' },
      });
      const page = await ctx.http.request({ url: 'https://example.com/list' });
      const posted = JSON.parse(login.text);
      const rows = await ctx.html.query(page.text, {
        selector: '.row',
        baseUrl: ctx.sourceUrl,
        fields: { title: '.title', url: { selector: '.title', attr: 'href' } },
      });
      return rows.map((row, index) => ({
        externalId: String(index),
        title: row.title,
        url: row.url,
        summary: JSON.stringify(posted),
      }));
    }`;
  try {
    const source = await app.engine.saveSource({
      ...input('https://example.com/feed'),
      type: 'custom',
      code,
    });
    const result = await app.engine.runSource(source.id);
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(requests, [
      'POST https://example.com/api',
      'GET https://example.com/list',
    ]);
    const items = await app.store.listItems(source.id, 10, 0);
    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'One');
    assert.equal(items[0].url, 'https://example.com/story/1');
    assert.equal(items[0].summary, '{"ok":true}');
  } finally {
    await app.db.close();
  }
});

test('browser page handle works through the sandbox bridge', async (t) => {
  const runtime = createBrowserRuntime({ headless: true });
  const app = await setup({ browserRuntime: runtime });
  const code = `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
    export default async function (ctx: CollectorContext): Promise<CollectedItem[]> {
      const page = await ctx.browser.open();
      try {
        await page.evaluate("document.body.innerHTML = atob('PGRpdiBjbGFzcz0icm93Ij48YSBocmVmPSIvb25lIj5PbmU8L2E+PC9kaXY+')");
        const rows = await page.extract({
          selector: '.row',
          baseUrl: 'https://example.com',
          fields: {
            title: 'a',
            url: { selector: 'a', attr: 'href' },
          },
        });
        return rows.map((row, index) => ({
          externalId: String(index),
          title: row.title,
          url: row.url,
        }));
      } finally {
        await page.close();
      }
    }`;
  try {
    const source = await app.engine.saveSource({
      ...input('https://example.com/feed'),
      type: 'custom',
      code,
    });
    let run;
    try {
      run = await app.engine.runSource(source.id);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes('BROWSER_UNAVAILABLE')
      ) {
        t.skip('Playwright Chromium is not installed');
        return;
      }
      throw error;
    }
    assert.equal(run.status, 'succeeded', run.error ?? '');
    const items = await app.store.listItems(source.id, 10, 0);
    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'One');
    assert.equal(items[0].url, 'https://example.com/one');
  } finally {
    await app.db.close();
    await runtime.close();
  }
});

test('API code uses the same pipeline and rejects malformed output without changing stored data', async () => {
  let response: unknown = [{ externalId: '7', title: 'API result' }];
  const app = await setup({
    requestText: async () => JSON.stringify(response),
  });
  const code = `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
    export default async function (ctx: CollectorContext): Promise<CollectedItem[]> {
      const response = await ctx.http.request({ url: String(ctx.config.url) });
      const data = JSON.parse(response.text);
      return data as CollectedItem[];
    }`;
  try {
    const source = await app.engine.saveSource({
      ...input('https://api.example/items'),
      type: 'api',
      code,
    });
    assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
    response = [{ externalId: '7', title: 'Wrong', sourceId: 'forged' }];
    const failed = await app.engine.runSource(source.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error!, /OUTPUT_INVALID/);
    assert.equal(
      (await app.store.listItems(source.id, 100, 0))[0].title,
      'API result',
    );
  } finally {
    await app.db.close();
  }
});

test('failed compile preserves current code; failed run records an explicit failure', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource(
      input('https://example.com/feed'),
    );
    await assert.rejects(
      app.engine.saveSource(
        {
          ...input('https://example.com/feed'),
          code: `export default async function() { return 4; }`,
        },
        source.id,
      ),
      /TYPE_ERROR/,
    );
    assert.equal((await app.store.getSource(source.id))!.code, rssTemplate);
    await assert.rejects(
      app.engine.saveSource(
        {
          ...input('https://example.com/feed'),
          code: `export default async function(): Promise<never> { throw new Error('broken edit'); }`,
        },
        source.id,
      ),
      (error: Error & { code?: string }) =>
        error.code === 'SANDBOX_EXECUTION_FAILED',
    );
    assert.equal((await app.store.getSource(source.id))!.code, rssTemplate);
    const edited = rssTemplate.replace(
      'return ctx.rss.read(ctx.sourceUrl);',
      "return (await ctx.rss.read(ctx.sourceUrl)).map(item => ({...item, title: 'Edited'}));",
    );
    await app.engine.saveSource(
      { ...input('https://example.com/feed'), code: edited },
      source.id,
    );
    assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
    assert.equal(
      (await app.store.listItems(source.id, 10, 0))[0].title,
      'Edited',
    );
    const broken = await app.engine.saveSource({
      ...input('https://example.com/broken'),
      code: `export default async function(): Promise<never> { throw new Error('broken'); }`,
    });
    const failed = await app.engine.runSource(broken.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error!, /SANDBOX_/);
    assert.equal((await app.store.listItems(broken.id, 100, 0)).length, 0);
  } finally {
    await app.db.close();
  }
});

test('single-process running state prevents overlap, rejects edits, and releases on completion', async () => {
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const app = await setup({
    requestText: async () => {
      entered();
      await wait;
      return feed();
    },
  });
  try {
    const source = await app.engine.saveSource({
      ...input('https://example.com/feed'),
      enabled: true,
    });
    const first = app.engine.runSource(source.id);
    await ready;
    assert.equal((await app.engine.listSourceSummaries())[0].running, true);
    assert.deepEqual(await app.engine.listDue(10), []);
    await assert.rejects(app.engine.runSource(source.id), /SOURCE_BUSY/);
    await assert.rejects(
      app.engine.saveSource(input('https://example.com/feed'), source.id),
      /SOURCE_BUSY/,
    );
    release();
    assert.equal((await first).status, 'succeeded');
    assert.equal((await app.engine.listSourceSummaries())[0].running, false);
    assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
  } finally {
    release();
    await app.db.close();
  }
});

test('restart marks unfinished logs interrupted without waiting for a database lease', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource(
      input('https://example.com/feed'),
    );
    const abandoned = await app.store.startRun(source);
    await app.engine.initialize();
    const old = (await app.store.listRuns(source.id, 10)).find(
      (run) => run.id === abandoned.id,
    )!;
    assert.equal(old.status, 'interrupted');
    assert.equal(old.error, 'SERVICE_RESTARTED');
    assert.equal((await app.engine.listSourceSummaries())[0].running, false);
    await assert.rejects(
      app.store.complete(abandoned.id, source.id, []),
      /RUN_NOT_ACTIVE/,
    );
    assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
  } finally {
    await app.db.close();
  }
});

test('database error rolls back the entire batch', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource(
      input('https://example.com/feed'),
    );
    const record = await app.store.startRun(source);
    let writes = 0;
    const failing = createCollectionStore({
      ...app.db,
      transaction: (fn) =>
        app.db.transaction((tx) =>
          fn({
            ...tx,
            query: async (sql, params) => {
              if (
                sql.startsWith('INSERT INTO collected_items') &&
                ++writes === 2
              )
                throw new Error('simulated write failure');
              return tx.query(sql, params);
            },
          }),
        ),
    });
    await assert.rejects(
      failing.complete(record.id, source.id, [
        { externalId: 'a', title: 'A' },
        { externalId: 'b', title: 'B' },
      ]),
      /simulated write failure/,
    );
    assert.equal((await app.store.listItems(source.id, 100, 0)).length, 0);
    await app.store.fail(record.id, source.id, 'WRITE_FAILED');
  } finally {
    await app.db.close();
  }
});

test('data and current code survive closing and reopening the database', async () => {
  const path = await mkdtemp(join(tmpdir(), 'omniweaver-pg-'));
  try {
    const first = await setup({ directory: path });
    const source = await first.engine.saveSource(
      input('https://example.com/feed'),
    );
    await first.engine.runSource(source.id);
    await first.db.close();
    const second = await setup({ directory: path });
    try {
      assert.equal(
        (await second.store.getSource(source.id))!.code,
        rssTemplate,
      );
      assert.equal((await second.store.listItems(source.id, 100, 0)).length, 2);
      assert.equal(
        (await second.engine.runSource(source.id)).status,
        'succeeded',
      );
      assert.equal((await second.store.listItems(source.id, 100, 0)).length, 2);
    } finally {
      await second.db.close();
    }
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});

test('collection records credential errors without storing shared login state on sources', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource({
      name: 'Auth source',
      url: 'https://auth.example/feed',
      type: 'custom',
      code: `export default async function collect(ctx: any) {
  if (ctx.config.fail === true)
    return ctx.fail('SOURCE_AUTH_REQUIRED', '登录已失效，请重新登录');
  return [];
}`,
      config: { fail: true },
      auth: { driverKey: 'demo-token' },
      enabled: false,
      intervalSeconds: 60,
    });
    const failed = await app.engine.runSource(source.id);
    assert.equal(failed.status, 'failed');
    // The run log keeps the diagnostic; the status field only keeps the code.
    assert.match(failed.error ?? '', /SOURCE_AUTH_REQUIRED/);
    const afterFailure = await app.store.getSource(source.id);
    assert.equal(Object.hasOwn(afterFailure!, 'loginStatus'), false);
    assert.equal(Object.hasOwn(afterFailure!, 'loginError'), false);

    await app.engine.saveSource(
      {
        name: source.name,
        url: source.url,
        type: source.type,
        code: source.code,
        config: { fail: false },
        auth: source.auth,
        useProxy: source.useProxy,
        enabled: source.enabled,
        intervalSeconds: source.intervalSeconds,
      },
      source.id,
    );
    assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
    const afterSuccess = await app.store.getSource(source.id);
    assert.equal(Object.hasOwn(afterSuccess!, 'loginStatus'), false);
    assert.equal(Object.hasOwn(afterSuccess!, 'loginError'), false);
  } finally {
    await app.db.close();
  }
});

test('scheduler runs due enabled sources and leaves disabled sources alone', async () => {
  const app = await setup();
  let scheduler: ReturnType<typeof startScheduler> | undefined;
  try {
    const enabled = await app.engine.saveSource({
      ...input('https://enabled.example/feed'),
      enabled: true,
    });
    const disabled = await app.engine.saveSource(
      input('https://disabled.example/feed'),
    );
    scheduler = startScheduler(app.engine, { pollMs: 30, concurrency: 1 });
    const deadline = Date.now() + 5000;
    while (
      (await app.store.listItems(enabled.id, 10, 0)).length === 0 &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await scheduler.stop();
    assert.equal((await app.store.listItems(enabled.id, 10, 0)).length, 2);
    assert.equal((await app.store.listRuns(disabled.id, 10)).length, 0);
    assert.equal((await app.store.listRuns(enabled.id, 10)).length, 1);
  } finally {
    await scheduler?.stop();
    await app.db.close();
  }
});

test('manual and scheduled collection share 100 source slots', { timeout: 30_000 }, async () => {
  const requests = Array.from({ length: 101 }, (_, index) => ({
    url: `https://example.com/feed/${index}`,
    started: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  }));
  const app = await setup({
    requestText: async (url) => {
      const request = requests.find((entry) => entry.url === url);
      assert.ok(request);
      request.started.resolve();
      await request.release.promise;
      return feed();
    },
  });
  const service = createSourceService({
    engine: app.engine,
    locks: createLockManager(),
    repair: {} as RepairService,
  });
  const manual = [];
  let scheduler: ReturnType<typeof startScheduler> | undefined;
  try {
    const sources = [];
    for (const [index, request] of requests.entries()) {
      sources.push(await app.engine.saveSource({
        ...input(request.url),
        enabled: index === 0 || index >= 99,
      }));
    }
    for (const source of sources.slice(0, 99)) manual.push(service.run(source.id));
    await requests[0].started.promise;
    assert.deepEqual(await service.listDue(100), [sources[99].id]);

    scheduler = startScheduler(
      { listDue: service.listDue, runSource: service.run },
      { concurrency: MAX_SOURCE_RUNS, pollMs: 10 },
    );
    await requests[99].started.promise;
    assert.deepEqual(await service.listDue(100), []);
    await assert.rejects(service.run(sources[0].id), { code: 'SOURCE_BUSY' });
    await assert.rejects(service.run(sources[100].id), { code: 'EXECUTION_LIMIT' });
    assert.deepEqual(await app.store.listRuns(sources[100].id, 1), []);

    requests[0].release.resolve();
    assert.equal((await manual[0]).status, 'succeeded');
    await requests[100].started.promise;
    assert.equal((await app.store.listRuns(sources[100].id, 1))[0].status, 'running');
  } finally {
    for (const request of requests) request.release.resolve();
    await scheduler?.stop();
    await Promise.allSettled(manual);
    await app.db.close();
  }
});

test('toggling the source proxy is configuration only, not a trial collection', async () => {
  let calls = 0;
  const app = await setup({
    requestText: async () => {
      calls += 1;
      return feed('Proxy toggle');
    },
  });
  try {
    const source = await app.engine.saveSource(
      input('https://example.com/feed'),
    );
    const before = calls;
    await app.engine.saveSource(
      { ...input('https://example.com/feed'), useProxy: true },
      source.id,
    );
    assert.equal(calls, before);
    assert.equal((await app.store.getSource(source.id))!.useProxy, true);
  } finally {
    await app.db.close();
  }
});

test('failed runs form a streak, back off the schedule, and reset on success', async () => {
  let fail = true;
  const app = await setup({
    requestText: async () => {
      if (fail) throw new Error('boom');
      return feed('Recovered');
    },
  });
  try {
    const source = await app.engine.saveSource({
      ...input('https://example.com/feed'),
      intervalSeconds: 600,
    });
    await app.engine.runSource(source.id);
    const first = (await app.store.getSource(source.id))!;
    assert.equal(first.consecutiveFailures, 1);
    assert.ok(first.failingSince);
    const firstNext = new Date(first.nextRunAt).valueOf();

    await app.engine.runSource(source.id);
    const second = (await app.store.getSource(source.id))!;
    assert.equal(second.consecutiveFailures, 2);
    assert.ok(new Date(second.nextRunAt).valueOf() > firstNext + 5 * 60_000);

    fail = false;
    assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
    const recovered = (await app.store.getSource(source.id))!;
    assert.equal(recovered.consecutiveFailures, 0);
    assert.equal(recovered.failingSince, null);
  } finally {
    await app.db.close();
  }
});
