import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setup } from './helpers.ts';
import { createApiServer } from '../src/http/server.ts';

test('source navigation reads no item totals or code while exact visible-row counters and complete records remain available', async () => {
  const app = await setup();
  const first = await app.engine.saveSource({
    name: 'Catalog first',
    url: 'https://first.example/feed',
    type: 'custom',
    code: 'export default async function(){return [];}',
    enabled: false,
    intervalSeconds: 60,
  });
  const second = await app.engine.saveSource({
    name: 'Catalog second',
    url: 'https://second.example/feed',
    type: 'custom',
    code: 'export default async function(){return [];}',
    enabled: false,
    intervalSeconds: 60,
  });
  await app.engine.importItems(first.id, [
    {
      externalId: 'first-1',
      title: 'Complete evidence',
      url: 'https://first.example/1',
      content: 'Original full content',
    },
  ]);
  const token = 'test-only-source-catalog-projection-token';
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const get = (path: string) =>
    fetch(root + path, { headers: { authorization: `Bearer ${token}` } });
  try {
    const query = app.db.query.bind(app.db),
      sql: string[] = [];
    app.db.query = async (text, params) => {
      sql.push(text);
      return query(text, params);
    };
    const catalog = await app.engine.listSourceCatalog();
    assert.equal(catalog.length, 2);
    assert.ok(sql.every((text) => !text.includes('FROM collected_items')));
    assert.ok(
      catalog.every(
        (source) =>
          !Object.hasOwn(source, 'code') && !Object.hasOwn(source, 'itemCount'),
      ),
    );
    assert.equal(
      catalog.find((source) => source.id === first.id)?.lastRun?.itemCount,
      1,
    );
    const metrics = await app.store.sourceMetrics([first.id, second.id]);
    assert.deepEqual(
      new Map(metrics.map((item) => [item.id, item.itemCount])),
      new Map([
        [first.id, 1],
        [second.id, 0],
      ]),
    );
    const publicCatalog = await (await get('/sources/catalog')).json();
    assert.equal(publicCatalog.sources.length, 2);
    assert.ok(
      publicCatalog.sources.every(
        (item: object) => !Object.hasOwn(item, 'itemCount'),
      ),
    );
    const scoped = await (await get('/overview?sourceId=' + first.id)).json();
    assert.equal(scoped.sources.length, 1);
    assert.equal(scoped.sources[0].itemCount, 1);
    const counters = await (
      await get('/sources/metrics?ids=' + first.id + ',' + second.id)
    ).json();
    assert.equal(counters.items.length, 2);
    assert.equal((await get('/sources/metrics?ids=invalid')).status, 400);
    const full = await app.store.getSource(first.id);
    assert.equal(full?.code, first.code);
    const items = await app.store.listItems(first.id, 20, 0);
    assert.equal(items[0]?.content, 'Original full content');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});
