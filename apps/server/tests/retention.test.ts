import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { rssTemplate } from '@omniweaver/collector-sdk/guest';
import { createRetention } from '../src/source/retention.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { setup } from './helpers.ts';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ow-retention-'));
  const app = await setup();
  const locks = createLockManager();
  const assets = createFileAssetStore(root);
  const make = () =>
    createRetention({
      db: app.db,
      store: app.store,
      assets,
      locks,
      invalidate: () => {},
    });
  const retention = make();
  const create = (name: string, retentionDays?: number) =>
    app.engine.saveSource({
      name,
      retentionDays,
      type: 'rss',
      url: 'https://example.test/feed',
      code: rssTemplate,
      config: {},
      enabled: false,
      intervalSeconds: 60,
    });
  async function oldItem(sourceId: string, externalId: string, bytes: Buffer) {
    const asset = await assets.save({
      bytes,
      sourceId,
      contentType: 'image/png',
      sourceUrl: 'https://example.test/media',
    });
    await app.engine.importItems(sourceId, [
      {
        externalId,
        title: externalId,
        contentHtml: `<img data-asset-id="${asset.assetId}">`,
      },
    ]);
    const item = (await app.store.listItems(sourceId, 100, 0)).find(
      (i) => i.externalId === externalId,
    )!;
    await app.db.query(
      "UPDATE collected_items SET first_seen_at=clock_timestamp()-interval '400 days' WHERE id=$1",
      [item.id],
    );
    return { item, asset };
  }
  return {
    ...app,
    root,
    assets,
    retention,
    make,
    create,
    oldItem,
    locks,
    async close() {
      await retention.close();
      await app.db.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('default keeps old data; preview is read only; inherited expiry respects keep-all overrides', async () => {
  const f = await fixture();
  try {
    const a = await f.create('inherited');
    const b = await f.create('keep', 0);
    const first = await f.oldItem(a.id, 'article', Buffer.from('own media'));
    await f.oldItem(b.id, 'keep', Buffer.from('protected media'));
    assert.equal((await f.retention.settings()).effectiveDays, 0);
    await f.retention.tick();
    assert.ok(await f.store.getItem(first.item.id));
    const preview = await f.retention.preview(undefined, 180);
    assert.equal(preview.itemCount, 1);
    assert.equal((await f.retention.settings()).effectiveDays, 0);
    assert.ok(await f.store.getItem(first.item.id));
    await f.retention.apply(preview.token);
    await f.retention.tick();
    assert.equal(await f.store.getItem(first.item.id), undefined);
    assert.equal((await f.store.listItems(b.id, 10, 0)).length, 1);
    assert.equal((await f.store.excludedItemIds(a.id, ['article'])).length, 1);
    const dates = (
      await f.db.query(
        'SELECT expires_at FROM collected_item_exclusions WHERE source_id=$1',
        [a.id],
      )
    ).rows[0];
    assert.ok(dates.expires_at);
    await f.retention.tick();
    assert.equal(await f.assets.get(first.asset.assetId), undefined);
    assert.equal(
      Number(
        (await f.db.query('SELECT count(*) AS n FROM media_cleanup')).rows[0].n,
      ),
      0,
    );
    await f.retention.apply((await f.retention.preview(undefined, 0)).token);
    assert.equal((await f.retention.settings()).effectiveDays, 0);
  } finally {
    await f.close();
  }
});

test('policy tokens cannot overwrite a newer decision and protected items remain', async () => {
  const f = await fixture();
  try {
    const a = await f.create('source');
    const { item } = await f.oldItem(a.id, 'wait', Buffer.from('media'));
    await f.db.query(
      "INSERT INTO collection_changes(sequence,item_id,source_id,content_hash,content_kind) VALUES(1,$1,$2,$3,'document')",
      [item.id, a.id, item.contentHash],
    );
    const p = await f.retention.preview(a.id, 30);
    assert.equal(p.itemCount, 0);
    assert.equal(p.protectedCount, 1);
    await f.retention.apply(p.token);
    await f.retention.tick();
    assert.ok(await f.store.getItem(item.id));
    const stale = await f.retention.preview(a.id, 60);
    await f.retention.apply((await f.retention.preview(a.id, 0)).token);
    await assert.rejects(
      f.retention.apply(stale.token),
      /STORAGE_PREVIEW_CHANGED/,
    );
    await f.db.query('DELETE FROM collection_changes WHERE item_id=$1', [
      item.id,
    ]);
    await f.retention.tick();
    await f.retention.tick();
    assert.ok(await f.store.getItem(item.id));
  } finally {
    await f.close();
  }
});

test('each source can choose its own period or follow later default changes', async () => {
  const f = await fixture();
  try {
    const a = await f.create('thirty days');
    const b = await f.create('ninety days');
    const c = await f.create('inherits default');
    const items = await Promise.all(
      [a, b, c].map((source) =>
        f.oldItem(source.id, source.name, Buffer.from(source.name)),
      ),
    );
    await f.db.query(
      "UPDATE collected_items SET first_seen_at=clock_timestamp()-interval '60 days'",
    );

    await f.retention.apply((await f.retention.preview(a.id, 30)).token);
    assert.equal((await f.retention.settings(b.id)).days, null);
    assert.equal((await f.retention.settings()).effectiveDays, 0);
    await f.retention.apply((await f.retention.preview(b.id, 90)).token);
    const globalPreview = await f.retention.preview(undefined, 45);
    assert.equal(globalPreview.sourceCount, 1);
    assert.equal(globalPreview.itemCount, 1);
    await f.retention.apply(globalPreview.token);
    await f.retention.tick();
    assert.equal(await f.store.getItem(items[0].item.id), undefined);
    assert.ok(await f.store.getItem(items[1].item.id));
    assert.equal(await f.store.getItem(items[2].item.id), undefined);

    await f.retention.apply((await f.retention.preview(undefined, 7)).token);
    assert.equal((await f.retention.settings(a.id)).effectiveDays, 30);
    assert.equal((await f.retention.settings(b.id)).effectiveDays, 90);
    assert.equal((await f.retention.settings(c.id)).effectiveDays, 7);
    const inherit = await f.retention.preview(b.id, null);
    assert.equal(inherit.itemCount, 1);
    await f.retention.apply(inherit.token);
    assert.equal((await f.retention.settings(b.id)).days, null);
    await f.retention.apply((await f.retention.preview(undefined, 0)).token);
    assert.equal((await f.retention.settings(b.id)).effectiveDays, 0);
    await f.retention.tick();
    assert.ok(await f.store.getItem(items[1].item.id));
  } finally {
    await f.close();
  }
});

test('article media cleanup survives restart, preserves shared files and waits for report receipts', async () => {
  const f = await fixture();
  try {
    const a = await f.create('first');
    const b = await f.create('second');
    const first = await f.oldItem(a.id, 'a', Buffer.from('shared media'));
    const second = await f.oldItem(b.id, 'b', Buffer.from('shared media'));
    await f.store.deleteItem(a.id, first.item.id);
    const recovered = f.make();
    await recovered.tick();
    assert.ok(await f.assets.get(first.asset.assetId));
    const endpoint = (
      await f.db.query(
        "INSERT INTO report_endpoints(id,name,code,auth_mode) VALUES(gen_random_uuid(),'fixture','','none') RETURNING id",
      )
    ).rows[0].id;
    const receipt = (
      await f.db.query(
        `INSERT INTO report_receipts(id,endpoint_id,body,parser_code,normalized,status)
      VALUES(gen_random_uuid(),$1,'{}','','[{"extra":{"assetId":"${second.asset.assetId}"}}]','succeeded') RETURNING id`,
        [endpoint],
      )
    ).rows[0].id;
    await f.store.deleteItem(b.id, second.item.id);
    await recovered.tick();
    assert.ok(await f.assets.get(first.asset.assetId));
    await f.db.query('DELETE FROM report_receipts WHERE id=$1', [receipt]);
    await f.db.query('UPDATE media_cleanup SET retry_at=clock_timestamp()');
    await recovered.tick();
    assert.equal(await f.assets.get(first.asset.assetId), undefined);
    await recovered.close();
  } finally {
    await f.close();
  }
});
