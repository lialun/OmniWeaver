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

test('retention preserves admitted inputs while their automatic retry is pending', async () => {
  const f=await fixture();
  try {
    const source=await f.create('Retry fixture',1);
    const {item}=await f.oldItem(source.id,'pending-retry',Buffer.from('retry media'));
    const task=(await f.db.query(`INSERT INTO processing_tasks(id,definition,collection_cursor) VALUES(gen_random_uuid(),'{}',100) RETURNING id`)).rows[0].id;
    const event={after:'0',through:'1',changes:[{sequence:'1',itemId:item.id,sourceId:source.id,contentHash:item.contentHash,contentKind:'document',isNew:true}]};
    const run=(await f.db.query(`INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,input,steps,status,collection_event,retry_at) VALUES(gen_random_uuid(),$1,1,'{}',gen_random_uuid(),'collection','null','[]','failed',$2::jsonb,clock_timestamp()+interval '5 minutes') RETURNING id`,[task,JSON.stringify(event)])).rows[0].id;
    assert.equal(await f.store.isStorageDeletionProtected(source.id,item.id),true);
    const preview=await f.retention.preview(source.id,1);
    assert.equal(preview.protectedCount,1);
    await f.retention.tick();assert.ok(await f.store.getItem(item.id));
    await f.db.query('UPDATE processing_runs SET retry_at=NULL WHERE id=$1',[run]);
    assert.equal(await f.store.isStorageDeletionProtected(source.id,item.id),false);
    await f.retention.tick();await f.retention.tick();assert.equal(await f.store.getItem(item.id),undefined);
  }finally{await f.close();}
});

for(const holder of ['table','table-event','task-data','run-result','run-input','run-step'] as const)
test(`media retained by ${holder} survives deletion of its collected original`,async()=>{
  const f=await fixture();
  try{
    const source=await f.create('Output reference fixture');const {item,asset}=await f.oldItem(source.id,'original',Buffer.from('Published media '+holder));
    const task=(await f.db.query(`INSERT INTO processing_tasks(id,definition) VALUES(gen_random_uuid(),'{}') RETURNING id`)).rows[0].id;
    const run=(await f.db.query(`INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,input,steps,status) VALUES(gen_random_uuid(),$1,1,'{}',gen_random_uuid(),'manual','null','[]','succeeded') RETURNING id`,[task])).rows[0].id;
    const value=JSON.stringify({assetId:asset.assetId});
    if(holder==='table'||holder==='table-event'){
      await f.db.query(`INSERT INTO data_tables(id,definition) VALUES('fixture','{}')`);
      if(holder==='table')await f.db.query(`INSERT INTO data_rows(table_id,key,value) VALUES('fixture','media',$1::jsonb)`,[value]);
      else await f.db.query(`INSERT INTO data_changes(sequence,table_id,key,operation,value) VALUES(1,'fixture','media','put',$1::jsonb)`,[value]);
    }else if(holder==='task-data')await f.db.query(`INSERT INTO processing_data(task_id,dataset,key,title,value,run_id,node_id) VALUES($1,'fixture','media','Fixture',$2::jsonb,$3,'step')`,[task,value,run]);
    else if(holder==='run-input'||holder==='run-step')await f.db.query(`UPDATE processing_runs SET ${holder==='run-input'?'input':'steps'}=$2::jsonb WHERE id=$1`,[run,holder==='run-input'?value:JSON.stringify([{nodeId:'step',output:{assetId:asset.assetId}}])]);
    else await f.db.query(`INSERT INTO processing_results(id,task_id,run_id,node_id,key,title,content) VALUES(gen_random_uuid(),$1,$2,'step','media','Fixture',$3::jsonb)`,[task,run,value]);
    await f.store.deleteItem(source.id,item.id);await f.retention.tick();
    assert.ok(await f.assets.get(asset.assetId),'a persisted output still owns the media');
    if(holder==='table'){await f.db.query('DELETE FROM data_rows');await f.db.query('DELETE FROM data_changes');}
    if(holder==='table-event')await f.db.query('DELETE FROM data_changes');
    if(holder==='task-data')await f.db.query('DELETE FROM processing_data');
    if(holder==='run-result')await f.db.query('DELETE FROM processing_results');
    if(holder==='run-input'||holder==='run-step')await f.db.query(`UPDATE processing_runs SET input='null',steps='[]' WHERE id=$1`,[run]);
    await f.db.query('UPDATE media_cleanup SET retry_at=clock_timestamp()');await f.retention.tick();
    assert.equal(await f.assets.get(asset.assetId),undefined);
  }finally{await f.close();}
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

test('a preview reports its effective period after default changes and a stale inheritance token cannot apply', async () => {
  const f = await fixture();
  try {
    const source = await f.create('inherited archive');
    const item = await f.oldItem(source.id, 'original evidence', Buffer.from('shared evidence'));
    const before = await f.retention.preview(source.id, null);
    assert.equal(before.effectiveDays, 0);
    await f.retention.apply((await f.retention.preview(undefined, 45)).token);
    const inherited = await f.retention.preview(source.id, null);
    const keep = await f.retention.preview(source.id, 0);
    assert.equal(inherited.effectiveDays, 45);
    assert.equal(keep.effectiveDays, 0);
    assert.equal((await f.retention.settings(source.id)).days, null);
    assert.ok(await f.store.getItem(item.item.id), 'preview does not delete stored evidence');
    await assert.rejects(f.retention.apply(before.token), /STORAGE_PREVIEW_CHANGED/);
    await f.retention.apply(inherited.token);
    assert.equal((await f.retention.settings(source.id)).effectiveDays, 45);
  } finally { await f.close(); }
});
