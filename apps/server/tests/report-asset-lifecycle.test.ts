import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createFileAssetStore,
  createCollectorCapabilities,
} from '@omniweaver/collector-sdk/host';
import { journalAssetWrites } from '../src/persistence/asset-references.ts';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createCollectorEngine } from '@omniweaver/collector-engine';
import { createSourceStorage } from '../src/source/storage.ts';
import {
  createMediaVolume,
  probeMediaVolume,
} from '../src/source/media-volume.ts';
import { createReportService } from '../src/report/service.ts';
import { createSecretBox } from '../src/persistence/secrets.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createRetention } from '../src/source/retention.ts';
import { setup, testDatabase } from './helpers.ts';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

async function fixture() {
  const app = await setup();
  const root = await mkdtemp(join(tmpdir(), 'ow-report-assets-'));
  const assets = journalAssetWrites(createFileAssetStore(root), app.db);
  let saved: string | undefined;
  let reports: ReturnType<typeof createReportService>;
  const retention = createRetention({
    db: app.db,
    store: app.store,
    assets,
    locks: createLockManager(),
    invalidate: () => {},
    mediaBusy: () => reports?.mediaBusy() ?? true,
  });
  const storage = createSourceStorage(
    app.store,
    assets,
    createMediaVolume(probeMediaVolume(root)),
  );
  const engine = createCollectorEngine({
    store: app.store,
    execute: fixtureExecute,
    capabilities: (source) =>
      createCollectorCapabilities({ sourceId: source.id, assets }),
    claimReportAssets: storage.claimReportAssets,
    removeUnusedItemAssets: async (sourceId, ids) => {
      await retention.clean(sourceId, ids);
    },
  });
  reports = createReportService({
    db: app.db,
    engine,
    locks: createLockManager(),
    tokenBox: createSecretBox({ apiToken: 'report-assets-fixture-only' }),
    execute: fixtureExecute,
    capabilities: async () => ({
      'assets.download': async () => {
        const asset = await assets.save({
          bytes: Buffer.from('report fixture media'),
          contentType: 'text/plain',
          sourceUrl: 'https://fixture.example/media',
          reportOwned: true,
        });
        saved = asset.assetId;
        return {
          assetId: asset.assetId,
          sha256: asset.sha256,
          bytes: asset.bytes,
          contentType: asset.contentType,
        };
      },
    }),
  });
  return {
    ...app,
    engine,
    assets,
    root,
    reports,
    retention,
    saved: () => saved!,
    close: async () => {
      await reports.close();
      await retention.close();
      await app.db.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

for (const result of ['unused', 'used', 'throw'] as const) {
  test(`report parser ${result} media has a reclaimable owner through receipt retirement`, async () => {
    const f = await fixture();
    try {
      const { endpoint, token } = await f.reports.save({
        name: 'Media owner fixture',
        mode: 'dynamic',
        code: `import type {ReportContext} from '@omniweaver/report-sdk';
          export default async(ctx:ReportContext)=>{
            const asset=await ctx.assets.download('https://fixture.example/media');
            ${result === 'throw' ? "throw new Error('private parser fixture');" : result === 'unused' ? 'return {items:[]};' : "return {items:[{externalId:'fixture',contentHtml:'<img data-asset-id=\"'+asset.assetId+'\">'}]};"}
          };`,
      });
      const accepting = f.reports.accept(endpoint.id, {
        body: Buffer.from('{}'),
        contentType: 'application/json',
        authorization: `Bearer ${token}`,
      });
      if (result === 'throw')
        await assert.rejects(accepting, /REPORT_HANDLER_FAILED/);
      else await accepting;
      assert.ok(await f.assets.metadata(f.saved()));
      await f.reports.tick();
      await f.retention.tick();
      assert.equal(
        Boolean(await f.assets.metadata(f.saved())),
        result === 'used',
      );
      if (result === 'used') {
        await f.db.exec(
          "UPDATE report_receipts SET received_at=clock_timestamp()-interval '8 days'",
        );
        await f.reports.tick();
        await f.db.exec('UPDATE media_cleanup SET retry_at=clock_timestamp()');
        await f.retention.tick();
        assert.equal(await f.assets.metadata(f.saved()), undefined);
      }
      assert.equal(
        (await f.db.query('SELECT count(*)::int AS count FROM media_cleanup'))
          .rows[0].count,
        0,
      );
    } finally {
      await f.close();
    }
  });
}

test('two retained receipts share one file and endpoint deletion retires the last owner', async () => {
  const f = await fixture();
  try {
    const { endpoint, token } = await f.reports.save({
      name: 'Shared receipt fixture',
      mode: 'dynamic',
      code: `import type{ReportContext}from '@omniweaver/report-sdk';export default async(ctx:ReportContext)=>{const a=await ctx.assets.download('https://fixture.example/media');return {items:[{externalId:'fixture',attachments:[{assetId:a.assetId}]}]};};`,
    });
    const input = {
      body: Buffer.from('{}'),
      contentType: 'application/json',
      authorization: `Bearer ${token}`,
    };
    const first = await f.reports.accept(endpoint.id, input);
    await f.reports.accept(endpoint.id, input);
    await f.reports.tick();
    await f.db.query(
      "UPDATE report_receipts SET received_at=clock_timestamp()-interval '8 days' WHERE id=$1",
      [first.receiptId],
    );
    await f.reports.tick();
    await f.retention.tick();
    assert.ok(
      await f.assets.metadata(f.saved()),
      'The newer receipt still owns the file.',
    );
    assert.equal(
      (
        await f.db.query(
          'SELECT count(*)::int AS count FROM media_cleanup WHERE source_id IS NULL',
        )
      ).rows[0].count,
      1,
    );
    await f.reports.delete(endpoint.id);
    await f.db.exec('UPDATE media_cleanup SET retry_at=clock_timestamp()');
    await f.retention.tick();
    assert.equal(await f.assets.metadata(f.saved()), undefined);
    assert.equal(
      (await f.db.query('SELECT count(*)::int AS count FROM media_cleanup'))
        .rows[0].count,
      0,
    );
  } finally {
    await f.close();
  }
});

test('a failed source claim releases its partial hard links but retains receipt media until retirement', async () => {
  const f = await fixture();
  try {
    const { endpoint, token } = await f.reports.save({
      name: 'Partial claim fixture',
      mode: 'dynamic',
      code: `import type{ReportContext}from '@omniweaver/report-sdk';export default async(ctx:ReportContext)=>{const a=await ctx.assets.download('https://fixture.example/media');return {items:[{externalId:'fixture',attachments:[{assetId:a.assetId},{assetId:'${'f'.repeat(64)}'}]}]};};`,
    });
    const source = await f.engine.saveSource({
      name: 'Report source',
      type: 'report',
      enabled: true,
      report: { endpointId: endpoint.id },
    });
    await f.reports.accept(endpoint.id, {
      body: Buffer.from('{}'),
      contentType: 'application/json',
      authorization: `Bearer ${token}`,
    });
    await f.reports.tick();
    assert.equal(await f.assets.hasSourceAsset(source.id, f.saved()), false);
    assert.ok(await f.assets.metadata(f.saved()));
    assert.equal(
      (await f.db.query('SELECT count(*)::int AS count FROM collected_items'))
        .rows[0].count,
      0,
    );
    assert.ok(
      Number(
        (await f.db.query('SELECT count(*)::int AS count FROM media_cleanup'))
          .rows[0].count,
      ) > 0,
    );
    await f.db.exec(
      "UPDATE report_receipts SET status='failed',attempts=8,received_at=clock_timestamp()-interval '31 days'",
    );
    await f.reports.tick();
    await f.db.exec('UPDATE media_cleanup SET retry_at=clock_timestamp()');
    await f.retention.tick();
    assert.equal(await f.assets.metadata(f.saved()), undefined);
  } finally {
    await f.close();
  }
});

test('report reclamation is journalled before file publication and a failed journal cannot publish a file', async () => {
  const f = await fixture();
  let id = '';
  try {
    await assert.rejects(
      f.assets.save({
        bytes: Buffer.from('journal fixture'),
        contentType: 'text/plain',
        sourceUrl: 'https://fixture.example/journal',
        reportOwned: true,
        beforeStore: async (assetId) => {
          id = assetId;
          assert.equal(await f.assets.metadata(assetId), undefined);
          await f.db.query(
            'INSERT INTO media_cleanup(source_id,asset_id) VALUES(NULL,$1) ON CONFLICT DO NOTHING',
            [assetId],
          );
          throw Error('private journal fixture');
        },
      }),
    );
    assert.ok(id);
    assert.equal(await f.assets.metadata(id), undefined);
    await f.retention.tick();
    assert.equal(
      (await f.db.query('SELECT count(*)::int AS count FROM media_cleanup'))
        .rows[0].count,
      0,
    );
  } finally {
    await f.close();
  }
});

test('the cleanup schema retains existing source owners and uniquely admits a global report owner on repeat application', async () => {
  const db = await testDatabase();
  try {
    const sourceId = randomUUID(),
      assetId = 'a'.repeat(64);
    await db.exec(
      `CREATE TABLE media_cleanup(source_id uuid NOT NULL,asset_id text NOT NULL,retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),attempts integer NOT NULL DEFAULT 0,PRIMARY KEY(source_id,asset_id))`,
    );
    await db.query(
      'INSERT INTO media_cleanup(source_id,asset_id,attempts) VALUES($1,$2,3)',
      [sourceId, assetId],
    );
    const schema = await readFile(
      new URL('../schema.sql', import.meta.url),
      'utf8',
    );
    await db.exec(schema);
    await db.exec(schema);
    for (let i = 0; i < 2; i++)
      await db.query(
        'INSERT INTO media_cleanup(source_id,asset_id) VALUES(NULL,$1) ON CONFLICT(source_id,asset_id) DO NOTHING',
        [assetId],
      );
    const rows = (
      await db.query(
        'SELECT source_id,attempts FROM media_cleanup ORDER BY source_id NULLS LAST',
      )
    ).rows;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].source_id, sourceId);
    assert.equal(rows[0].attempts, 3);
    assert.equal(rows[1].source_id, null);
  } finally {
    await db.close();
  }
});

test('a report cannot adopt and reclaim a pre-existing unmanaged file with identical bytes', async () => {
  const f = await fixture();
  try {
    const unmanaged = await f.assets.save({
      bytes: Buffer.from('report fixture media'),
      contentType: 'text/plain',
      sourceUrl: 'https://fixture.example/unmanaged',
    });
    const { endpoint, token } = await f.reports.save({
      name: 'Unmanaged sharing fixture',
      mode: 'dynamic',
      code: `import type{ReportContext}from '@omniweaver/report-sdk';export default async(ctx:ReportContext)=>{await ctx.assets.download('https://fixture.example/media');return {items:[]};};`,
    });
    await f.reports.accept(endpoint.id, {
      body: Buffer.from('{}'),
      contentType: 'application/json',
      authorization: `Bearer ${token}`,
    });
    assert.equal(f.saved(), unmanaged.assetId);
    await f.retention.tick();
    assert.ok(await f.assets.metadata(unmanaged.assetId));
    assert.equal(
      (await f.db.query('SELECT count(*)::int AS count FROM media_cleanup'))
        .rows[0].count,
      0,
    );
  } finally {
    await f.close();
  }
});

test('startup recovery retires staging bytes left by a killed report writer without deleting a completed file', async () => {
  const f = await fixture();
  const child = spawn(process.execPath, ['--input-type=module', '-', f.root], {
    cwd: fileURLToPath(new URL('../../..', import.meta.url)),
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  const exited = once(child, 'exit');
  assert.ok(child.stdin);
  child.stdin
    .end(`import {createFileAssetStore} from '@omniweaver/collector-sdk/host';
    const assets=createFileAssetStore(process.argv[2]);
    await assets.save({bytes:Buffer.from('crashed report fixture'),contentType:'text/plain',sourceUrl:'https://fixture.example/crash',reportOwned:true,
      beforeStore:async assetId=>{process.send({assetId});await new Promise(()=>{setInterval(()=>{},1000);});}});`);
  try {
    const [message] = await once(child, 'message', {
      signal: AbortSignal.timeout(5000),
    });
    const id = (message as { assetId: string }).assetId;
    await f.db.query(
      'INSERT INTO media_cleanup(source_id,asset_id) VALUES(NULL,$1)',
      [id],
    );
    child.kill('SIGKILL');
    await exited;
    const complete = await f.assets.save({
      bytes: Buffer.from('completed fixture'),
      contentType: 'text/plain',
      sourceUrl: 'https://fixture.example/complete',
    });
    assert.ok(
      (await readdir(f.root)).some((name) => name.startsWith('.incoming-')),
    );
    const reopened = createFileAssetStore(f.root);
    await reopened.recover?.();
    await f.retention.tick();
    assert.equal(
      (await readdir(f.root)).some((name) => name.startsWith('.incoming-')),
      false,
    );
    assert.ok(await reopened.metadata(complete.assetId));
    assert.equal(
      (await f.db.query('SELECT count(*)::int AS count FROM media_cleanup'))
        .rows[0].count,
      0,
    );
  } finally {
    child.kill('SIGKILL');
    await exited.catch(() => {});
    await f.close();
  }
});

test('ordinary collection journals an unused managed file and releases it after the run', async () => {
  const f = await fixture();
  try {
    const source = await f.engine.saveSource({
      name: 'Unused collection media',
      type: 'custom',
      url: 'https://fixture.example/',
      enabled: false,
      code: `import type{CollectorContext}from '@omniweaver/collector-sdk';export default async(ctx:CollectorContext)=>{await ctx.assets.put({base64:'c291cmNlIGZpeHR1cmU=',contentType:'text/plain'});return [];};`,
    });
    assert.equal((await f.engine.runSource(source.id)).status, 'succeeded');
    const ids = await f.assets.listSourceAssetIds(source.id);
    assert.equal(ids.length, 1);
    assert.equal(
      (
        await f.db.query(
          'SELECT count(*)::int AS count FROM media_cleanup WHERE source_id=$1',
          [source.id],
        )
      ).rows[0].count,
      1,
    );
    await f.retention.tick();
    assert.equal(await f.assets.metadata(ids[0]), undefined);
  } finally {
    await f.close();
  }
});

test('a useful collection commits its file reference and retires the write journal in the same transaction', async () => {
  const f = await fixture();
  try {
    const source = await f.engine.saveSource({
      name: 'Useful collection media',
      type: 'custom',
      url: 'https://fixture.example/',
      enabled: false,
      code: `import type{CollectorContext}from '@omniweaver/collector-sdk';export default async(ctx:CollectorContext)=>{const a=await ctx.assets.put({base64:'c291cmNlIGZpeHR1cmU=',contentType:'text/plain'});return [{externalId:'fixture',attachments:[{assetId:a.assetId}]}];};`,
    });
    assert.equal((await f.engine.runSource(source.id)).status, 'succeeded');
    const ids = await f.assets.listSourceAssetIds(source.id);
    assert.equal(ids.length, 1);
    assert.equal(
      (await f.db.query('SELECT count(*)::int AS count FROM media_cleanup'))
        .rows[0].count,
      0,
    );
    await f.retention.tick();
    assert.ok(await f.assets.metadata(ids[0]));
  } finally {
    await f.close();
  }
});

test('a failed journal handoff rolls back its collected item and preserves a recoverable file', async () => {
  const f = await fixture();
  try {
    const source = await f.engine.saveSource({
      name: 'Atomic collection media',
      type: 'custom',
      url: 'https://fixture.example/',
      enabled: false,
      code: `import type{CollectorContext}from '@omniweaver/collector-sdk';export default async(ctx:CollectorContext)=>{const a=await ctx.assets.put({base64:'YXRvbWljIGZpeHR1cmU=',contentType:'text/plain'});return [{externalId:'fixture',attachments:[{assetId:a.assetId}]}];};`,
    });
    await f.db.exec(
      `CREATE FUNCTION reject_media_handoff() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'private journal handoff fixture'; END $$; CREATE TRIGGER reject_media_handoff BEFORE DELETE ON media_cleanup FOR EACH ROW EXECUTE FUNCTION reject_media_handoff();`,
    );
    const run = await f.engine.runSource(source.id);
    assert.equal(run.status, 'failed');
    assert.equal(
      (await f.db.query('SELECT count(*)::int AS count FROM collected_items'))
        .rows[0].count,
      0,
    );
    assert.equal(
      (await f.db.query('SELECT count(*)::int AS count FROM media_cleanup'))
        .rows[0].count,
      1,
    );
    const ids = await f.assets.listSourceAssetIds(source.id);
    assert.equal(ids.length, 1);
    await f.db.exec('DROP TRIGGER reject_media_handoff ON media_cleanup');
    await f.retention.tick();
    assert.equal(await f.assets.metadata(ids[0]), undefined);
  } finally {
    await f.close();
  }
});

test('replacing an item retires its former file without accumulating successful write journals', async () => {
  const f = await fixture();
  const code = (base64: string) =>
    `import type{CollectorContext}from '@omniweaver/collector-sdk';export default async(ctx:CollectorContext)=>{const a=await ctx.assets.put({base64:'${base64}',contentType:'text/plain'});return [{externalId:'fixture',attachments:[{assetId:a.assetId}]}];};`;
  try {
    const input = {
      name: 'Changing collection media',
      type: 'custom' as const,
      url: 'https://fixture.example/',
      enabled: false,
      code: code('Zmlyc3Q='),
    };
    const source = await f.engine.saveSource(input);
    assert.equal((await f.engine.runSource(source.id)).status, 'succeeded');
    const [first] = await f.assets.listSourceAssetIds(source.id);
    await f.engine.saveSource({ ...input, code: code('c2Vjb25k') }, source.id);
    assert.equal((await f.engine.runSource(source.id)).status, 'succeeded');
    const ids = await f.assets.listSourceAssetIds(source.id);
    const second = ids.find((id) => id !== first)!;
    assert.ok(second);
    await f.retention.tick();
    assert.equal(await f.assets.metadata(first), undefined);
    assert.ok(await f.assets.metadata(second));
    assert.equal(
      (await f.db.query('SELECT count(*)::int AS count FROM media_cleanup'))
        .rows[0].count,
      0,
    );
  } finally {
    await f.close();
  }
});
