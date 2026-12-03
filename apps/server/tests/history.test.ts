import { fixtureExecute } from '@omniweaver/runtime/testing';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createCollectorEngine } from '@omniweaver/collector-engine';
import { createCollectorCapabilities } from '@omniweaver/collector-sdk/host';
import { setup } from './helpers.ts';
import type { CollectedItem } from '@omniweaver/collector-sdk/contracts';

const seedCode = `export default async function() { return []; }`;
const readerCode = `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
export default async function(ctx: CollectorContext): Promise<CollectedItem[]> {
  const lookup = await ctx.history.lookup(['shared', 'second', 'missing', 'shared']);
  const recent = await ctx.history.recent({limit: 2});
  await ctx.log(JSON.stringify({lookup, recent}));
  return [];
}`;
const input = (name: string, code = seedCode) => ({
  url: 'https://example.com/feed',
  name,
  type: 'custom',
  code,
  config: {},
});
async function seed(
  app: Awaited<ReturnType<typeof setup>>,
  name: string,
  items: CollectedItem[],
) {
  const source = await app.engine.saveSource(input(name));
  const run = await app.store.startRun(source);
  await app.store.complete(run.id, source.id, items);
  return source;
}

function logJson(result: { logs: string[] }): Record<string, any> {
  const line = result.logs.find((entry) => entry.startsWith('{'));
  assert.ok(line, `missing JSON log: ${result.logs.join(' | ')}`);
  return JSON.parse(line!);
}

function runLogJson(run: { logs: string }): Record<string, any> {
  const line = run.logs.split('\n').find((entry) => entry.startsWith('{'));
  assert.ok(line, `missing JSON log: ${run.logs}`);
  return JSON.parse(line!);
}

test('same guest code gets only its source history, ordered by first discovery, without local IDs', async () => {
  const app = await setup();
  try {
    const a = await seed(app, 'A', [
      {
        externalId: 'shared',
        title: 'A original',
        url: 'https://a.example/1',
        publishedAt: '2030-01-01T00:00:00Z',
        content: 'full saved text',
      },
      {
        externalId: 'second',
        title: 'A older publication found later',
        publishedAt: '2000-01-01T00:00:00Z',
      },
      { externalId: 'third', title: 'A discovered first' },
    ]);
    const b = await seed(app, 'B', [
      { externalId: 'shared', title: 'B private', url: 'https://b.example/1' },
    ]);
    await app.db.query(
      `UPDATE collected_items SET first_seen_at = CASE external_id
      WHEN 'third' THEN '2020-01-01'::timestamptz WHEN 'shared' THEN '2020-01-02'::timestamptz
      ELSE '2020-01-03'::timestamptz END WHERE source_id=$1`,
      [a.id],
    );
    const runsBefore = await app.store.listRuns(a.id, 100);
    const aPreview = logJson(
      await app.engine.preview(
        { ...input('A', readerCode), config: { sourceId: b.id } },
        undefined,
        a.id,
      ),
    );
    assert.deepEqual(
      aPreview.lookup.map((item: any) => item.externalId),
      ['shared', 'second'],
    );
    assert.equal(aPreview.lookup[0].title, 'A original');
    assert.equal(aPreview.lookup[0].content, 'full saved text');
    assert.deepEqual(
      aPreview.recent.map((item: any) => item.externalId),
      ['second', 'shared'],
    );
    for (const item of [...aPreview.lookup, ...aPreview.recent]) {
      for (const field of ['id', 'sourceId', 'runId'])
        assert.equal(field in item, false);
      assert.match(item.contentHash, /^[a-f0-9]{64}$/);
      assert.ok(!Number.isNaN(Date.parse(item.firstSeenAt)));
      assert.ok(!Number.isNaN(Date.parse(item.lastSeenAt)));
    }
    assert.equal(JSON.stringify(aPreview).includes('B private'), false);
    assert.deepEqual(await app.store.listRuns(a.id, 100), runsBefore); // previews never insert run/item history
    const bPreview = logJson(
      await app.engine.preview(input('B', readerCode), undefined, b.id),
    );
    assert.equal(bPreview.lookup.length, 1);
    assert.equal(bPreview.lookup[0].title, 'B private');
    const empty = logJson(
      await app.engine.preview(input('New', readerCode)),
    );
    assert.deepEqual(empty, { lookup: [], recent: [] });
    await assert.rejects(
      app.engine.preview(
        input('Missing', readerCode),
        undefined,
        '00000000-0000-4000-8000-000000000000',
      ),
      /SOURCE_NOT_FOUND/,
    );

    // Saving an edit and subsequent real runs must get the same source binding as preview.
    await app.engine.saveSource(input('A', readerCode), a.id);
    const run = await app.engine.runSource(a.id);
    assert.equal(run.status, 'succeeded');
    assert.equal(runLogJson(run).lookup[0].title, 'A original');
    assert.equal((await app.store.listItems(a.id, 100, 0)).length, 3);
  } finally {
    await app.db.close();
  }
});

test('runtime history methods reject scope/limit injection, parameterize external IDs and sanitize database errors', async () => {
  const app = await setup();
  try {
    const source = await seed(app, 'A', [{ externalId: 'shared', title: 'A' }]);
    const probes = `export default async function(ctx: any) {
      const errors = [];
      for (const options of [{limit: 1, sourceId: ctx.config.other}, {limit: 201}, {limit: 0}, {limit: 1.5}, null]) {
        try { await ctx.history.recent(options); errors.push('unexpected success'); } catch(error: any) { errors.push(error.message); }
      }
      try { await ctx.history.lookup({sourceId: ctx.config.other, ids:['shared']}); } catch(error: any) { errors.push(error.message); }
      const malicious = await ctx.history.lookup(["' OR true --"]);
      await ctx.log(JSON.stringify({errors, malicious}));
      return [];
    }`;
    const result = logJson(
      await app.engine.preview(
        { ...input('A', probes), config: { other: 'foreign' } },
        undefined,
        source.id,
      ),
    );
    assert.deepEqual(result.errors, Array(6).fill('INVALID_HISTORY_ARGUMENT'));
    assert.deepEqual(result.malicious, []);

    const fake = createCollectorEngine({ execute: fixtureExecute,
      store: app.store,
      capabilities: (_source, helpers) => ({
        'history.lookup': async () => [{ title: 'foreign data' }],
        'history.recent': async () => [{ title: 'foreign data' }],
        log: async (args) => {
          helpers.log(args.map(String).join(' '));
          return null;
        },
      }),
    });
    assert.equal(
      logJson(
        await fake.preview(input('A', readerCode), undefined, source.id),
      ).lookup[0].title,
      'A',
    );

    const failing = createCollectorEngine({ execute: fixtureExecute,
      store: {
        ...app.store,
        recentHistory: async () => {
          throw new Error('postgresql://secret@private-host private SQL');
        },
      },
      capabilities: (_source, helpers) => ({
        log: async (args) => {
          helpers.log(args.map(String).join(' '));
          return null;
        },
      }),
    });
    const catchError = `export default async function(ctx: any) {
      try { await ctx.history.recent(); } catch(error: any) { return [{externalId:'error', title:error.message}]; }
      return [];
    }`;
    const errorResult = await failing.preview(
      input('A', catchError),
      undefined,
      source.id,
    );
    assert.equal(errorResult.items[0].title, 'HISTORY_QUERY_FAILED');
  } finally {
    await app.db.close();
  }
});

test('recent defaults to 50 with a hard 200 cap, and overlapping lookup IDs return current saved content', async () => {
  const app = await setup();
  try {
    const source = await seed(
      app,
      'Many',
      Array.from({ length: 205 }, (_, i) => ({
        externalId: String(i),
        title: `Item ${i}`,
      })),
    );
    const inspect = `export default async function(ctx: any) {
      const result = {defaultCount:(await ctx.history.recent()).length,
        maximumCount:(await ctx.history.recent({limit:200})).length,
        empty:(await ctx.history.lookup([])), lookup:await ctx.history.lookup(['9','4','9','none'])};
      await ctx.log(JSON.stringify(result));
      return [];
    }`;
    const run = await app.store.startRun(source);
    await app.store.complete(run.id, source.id, [
      { externalId: '9', title: 'Updated ninth' },
    ]);
    const result = logJson(
      await app.engine.preview(input('Many', inspect), undefined, source.id),
    );
    assert.equal(result.defaultCount, 50);
    assert.equal(result.maximumCount, 200);
    assert.deepEqual(result.empty, []);
    assert.deepEqual(
      result.lookup.map((item: any) => item.externalId),
      ['9', '4'],
    );
    assert.equal(result.lookup[0].title, 'Updated ninth');
  } finally {
    await app.db.close();
  }
});

test('portable API example handles missing/rotating source IDs through stable URLs and updates content', async () => {
  let response = {
    items: [
      {
        id: 'temporary-1',
        url: 'https://example.com/story',
        title: 'Original title',
      },
    ],
  };
  const app = await setup({
    requestText: async () => JSON.stringify(response),
  });
  try {
    const code = await readFile(
      new URL('../../../examples/history-aware-api.ts', import.meta.url),
      'utf8',
    );
    const source = await app.engine.saveSource({
      ...input('Portable API', code),
      type: 'api',
      config: { url: 'https://example.com/feed' },
    });
    assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
    const first = (await app.store.listItems(source.id, 10, 0))[0];
    assert.match(first.externalId, /^url:[a-f0-9]{64}$/);
    response = {
      items: [
        {
          id: 'temporary-2',
          url: 'https://example.com/story',
          title: 'Updated title',
        },
      ],
    };
    assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
    const after = await app.store.listItems(source.id, 10, 0);
    assert.equal(after.length, 1);
    assert.equal(after[0].externalId, first.externalId);
    assert.equal(after[0].title, 'Updated title');
    const missingId = JSON.stringify({
      items: [{ url: 'https://example.com/story', title: 'No source ID' }],
    });
    const fresh = createCollectorEngine({ execute: fixtureExecute,
      store: app.store,
      capabilities: (_source, helpers) =>
        createCollectorCapabilities({
          requestText: async () => missingId,
          log: helpers.log,
        }),
    });
    const preview = await fresh.preview(
      {
        ...input('Same code', code),
        config: { url: 'https://example.com/feed' },
      },
      undefined,
      source.id,
    );
    assert.equal(preview.items[0].externalId, first.externalId);
    assert.equal(preview.items[0].title, 'No source ID');
  } finally {
    await app.db.close();
  }
});
