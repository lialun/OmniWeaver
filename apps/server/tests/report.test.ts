import { createHmac, randomUUID } from 'node:crypto';
import { createSecretBox } from '../src/persistence/secrets.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createCollectorEngine } from '@omniweaver/collector-engine';
import { setup } from './helpers.ts';
import { createReportService } from '../src/report/service.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createApiServer } from '../src/http/server.ts';
import { createFileAssetStore, SdkError } from '@omniweaver/collector-sdk/host';
import { createMediaVolume, probeMediaVolume } from '../src/source/media-volume.ts';
import { createSourceStorage } from '../src/source/storage.ts';
import type { ApiDependencies } from '../src/http/server.ts';
// A deliberately small fictitious protocol, unrelated to any provider.
const reportParser = `import type { ReportContext } from '@omniweaver/report-sdk';
export default async (ctx: ReportContext) => {
  const body = ctx.body as { id: string; group: string; text: string; imageUrl?: string };
  const asset = body.imageUrl ? await ctx.assets.download(body.imageUrl) : undefined;
  return [{ externalId: body.group + ':' + body.id, content: body.text,
    ...(asset ? {contentHtml: '<img data-asset-id="' + asset.assetId + '">'} : {}),
    extra: {groupId: body.group} }];
};`;
const event = (group: number, id = 1) => ({
  id: String(id),
  group: String(group),
  text: 'hello',
});

async function setupReports() {
  const { db, engine } = await setup();
  const reports = createReportService({
    db,
    engine,
    locks: createLockManager(),
    tokenBox: createSecretBox({ apiToken: 'fixture-token' }),
    execute: fixtureExecute,
  });
  return { db, engine, reports };
}

test('report admission uses one rate budget for UUID case variants', async (t) => {
  t.mock.timers.enable({
    apis: ['Date'],
    now: Date.UTC(2026, 11, 4, 12, 0, 1),
  });
  const { db, reports } = await setupReports();
  const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  try {
    const { endpoint } = await reports.save({
      name: 'Rate identity fixture',
      code: 'export default () => [];',
    });
    await db.query('UPDATE report_endpoints SET id=$2 WHERE id=$1', [
      endpoint.id,
      id,
    ]);
    const request = {
      body: Buffer.from('[]'),
      contentType: 'application/json',
    };
    for (let index = 0; index < 120; index++) await reports.accept(id, request);
    await assert.rejects(reports.accept(id.toUpperCase(), request), {
      code: 'REPORT_RATE_LIMIT',
    });
  } finally {
    await reports.close();
    await db.close();
  }
});

for(const phase of ['capabilities','execution'] as const)
test(`report close drains ${phase} preparation and rejects late intake`,async()=>{
  const app=await setup();const entered=Promise.withResolvers<void>();const release=Promise.withResolvers<void>();let executed=0;
  const reports=createReportService({db:app.db,engine:app.engine,locks:createLockManager(),tokenBox:createSecretBox({apiToken:'fixture-token'}),capabilities:async()=>{if(phase==='capabilities'){entered.resolve();await release.promise;}return {};},execute:async options=>{
    executed++;if(phase==='execution'){entered.resolve();await release.promise;}
    options.signal?.throwIfAborted();return {items:[],response:{body:'Fixture'}};
  }});
  let pending:Promise<unknown>|undefined;let closing:Promise<void>|undefined;
  try{
    const {endpoint}=await reports.save({name:'Shutdown fixture',code:'export default () => ({items:[]});',mode:'dynamic'});
    pending=reports.accept(endpoint.id,{body:Buffer.from('{}'),contentType:'application/json'}).then(value=>({value}),error=>({error}));await entered.promise;
    let closed=false;closing=reports.close().then(()=>{closed=true;});await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(closed,false,'an admitted parser still owns preparation');
    release.resolve();await pending;await closing;
    assert.equal(executed,phase==='execution'?1:0,'shutdown must not start a late parser');
    await assert.rejects(reports.accept(endpoint.id,{body:Buffer.from('{}'),contentType:'application/json'}),{code:'SERVICE_RESTARTED'});
    assert.equal((await reports.receipts(endpoint.id)).length,0);
  }finally{release.resolve();await pending;await closing;await reports.close();await app.db.close();}
});

test('media capacity postpones a report without consuming its retry budget', async () => {
  const { db, engine } = await setup();
  let low = true;
  const reports = createReportService({
    db, engine, locks: createLockManager(),
    tokenBox: createSecretBox({ apiToken: 'fixture-token' }),
    execute: fixtureExecute,
    capabilities: async () => ({
      'assets.download': async () => {
        if (low) throw new SdkError('MEDIA_STORAGE_LOW');
        return { assetId: 'a'.repeat(64), bytes: 4, contentType: 'image/png' };
      },
    }),
  });
  try {
    const { endpoint } = await reports.save({ name: 'Media fixture', code: reportParser });
    const { receiptId } = await reports.accept(endpoint.id, {
      body: Buffer.from(JSON.stringify({ ...event(1), imageUrl: 'https://example.test/file' })),
      contentType: 'application/json',
    });
    await reports.tick();
    const receipt = async () => (await db.query(
      'SELECT status,error,attempts FROM report_receipts WHERE id=$1', [receiptId],
    )).rows[0];
    assert.deepEqual(await receipt(), { status: 'failed', error: 'MEDIA_STORAGE_LOW', attempts: 0 });
    low = false;
    await db.query('UPDATE report_receipts SET next_attempt_at=clock_timestamp() WHERE id=$1', [receiptId]);
    await reports.tick();
    assert.deepEqual(await receipt(), { status: 'succeeded', error: null, attempts: 1 });
  } finally {
    await reports.close();
    await db.close();
  }
});

test('report idempotency detects a configured header appearing after an absent original',async()=>{
  const {db,reports}=await setupReports();
  try{
    const {endpoint}=await reports.save({name:'Header identity fixture',code:'export default () => [];',parserHeaders:['ce-type']});
    const request={body:Buffer.from('{}'),contentType:'application/json',idempotencyKey:'fixture-key'};
    const first=await reports.accept(endpoint.id,request);
    assert.deepEqual(await reports.accept(endpoint.id,{...request,headers:{'x-unrelated':'ignored'}}),first);
    await assert.rejects(reports.accept(endpoint.id,{...request,headers:{'ce-type':'different-event'}}),{code:'REPORT_IDEMPOTENCY_CONFLICT'});
    assert.equal((await reports.receipts(endpoint.id)).length,1);
  }finally{await reports.close();await db.close();}
});

test('receipt requests preserve raw input for previews and replay; idempotency is scoped to an endpoint', async () => {
  const { db, reports } = await setupReports();
  try {
    const code = String.raw`import type { ReportContext } from '@omniweaver/report-sdk';
      export default ({ body, request }: ReportContext) => [{
        externalId: request?.rawText.match(/\d+/)?.[0] ?? 'legacy',
        content: request?.rawText ?? String(body),
        extra: { contentType: request?.contentType ?? null, headers: request?.headers ?? {} },
      }];`;
    const { endpoint } = await reports.save({
      name: 'Build events',
      code,
      parserHeaders: ['Ce-Type'],
    });
    assert.deepEqual(endpoint.parserHeaders, ['ce-type']);
    await assert.rejects(
      reports.save({ parserHeaders: ['authorization'] }, endpoint.id),
      /non-credential report headers/,
    );
    const rawText = '\uFEFF{ "id":9007199254740993 }\n';
    const contentType = 'application/example+json; charset=utf-8';
    const headers = {
      'ce-type': 'build.completed',
      'x-other': 'not configured',
    };
    const { items } = await reports.sample(endpoint.id, {
      request: { rawText, contentType, headers },
    });
    assert.equal(items[0].externalId, '9007199254740993');
    assert.equal(items[0].content, rawText);
    assert.deepEqual(items[0].extra, {
      contentType,
      headers: { 'ce-type': 'build.completed' },
    });
    const input = {
      body: Buffer.from(rawText),
      contentType,
      headers,
      idempotencyKey: 'event-1',
    };
    const [first, retry] = await Promise.all([
      reports.accept(endpoint.id, input),
      reports.accept(endpoint.id, input),
    ]);
    assert.deepEqual(first, retry);
    const other = await reports.save({ name: 'Deployments', code });
    assert.notEqual(
      (await reports.accept(other.endpoint.id, input)).receiptId,
      first.receiptId,
    );
    await assert.rejects(
      reports.accept(endpoint.id, {
        ...input,
        headers: { 'ce-type': 'build.failed' },
      }),
      /REPORT_IDEMPOTENCY_CONFLICT/,
    );
    await reports.save({ parserHeaders: [] }, endpoint.id);
    assert.deepEqual(await reports.accept(endpoint.id, input), first);
    await reports.tick();
    const replay = await reports.reprocess(first.receiptId);
    const legacyId = randomUUID();
    await db.query(
      `INSERT INTO report_receipts(id,endpoint_id,body,parser_code,status)
       VALUES($1,$2,'"retained text"'::jsonb,$3,'succeeded')`,
      [legacyId, endpoint.id, code],
    );
    const legacy = await reports.reprocess(legacyId);
    await reports.tick();
    const normalized = async (receiptId: string) =>
      (
        await db.query('SELECT normalized FROM report_receipts WHERE id=$1', [
          receiptId,
        ])
      ).rows[0].normalized;
    assert.deepEqual(await normalized(first.receiptId), items);
    assert.deepEqual(await normalized(replay.receiptId), items);
    assert.deepEqual(
      await normalized(legacy.receiptId),
      (await reports.sample(endpoint.id, { body: 'retained text' })).items,
    );
  } finally {
    await reports.close();
    await db.close();
  }
});

test('endpoint patches preserve current fields and reject a stale editor revision', async () => {
  const { db, reports } = await setupReports();
  try {
    const { endpoint: old } = await reports.save({
      name: 'Original',
      code: reportParser,
    });
    const { endpoint: protectedEndpoint } = await reports.save(
      {
        name: 'Renamed',
        authMode: 'bearer',
        expectedRevision: old.revision,
      },
      old.id,
    );
    await assert.rejects(
      reports.save(
        { authMode: old.authMode, expectedRevision: old.revision },
        old.id,
      ),
      /INPUT_CONFLICT/,
    );
    const { endpoint: paused } = await reports.save({ enabled: false }, old.id);
    await assert.rejects(reports.delete(old.id,old.revision),{code:'INPUT_CONFLICT'});
    await assert.rejects(reports.rotateToken(old.id,old.revision),{code:'INPUT_CONFLICT'});
    assert.equal((await reports.get(old.id))?.revision,paused.revision);
    assert.equal(paused.revision, protectedEndpoint.revision + 1);
    assert.equal(paused.authMode, 'bearer');
    assert.equal(paused.name, 'Renamed');
    assert.equal(paused.code, reportParser);
    assert.equal(paused.enabled, false);
  } finally {
    await reports.close();
    await db.close();
  }
});

test('recovery makes exhausted receipts retryable by the owner and skips rebound targets', async () => {
  const { db, engine, reports } = await setupReports();
  try {
    const { endpoint: original } = await reports.save({
      name: 'Builds',
      code: reportParser,
    });
    const { endpoint: replacement } = await reports.save({
      name: 'Deployments',
      code: reportParser,
    });
    const input = {
      name: 'Target',
      type: 'report',
      enabled: true,
      report: { endpointId: original.id },
    };
    const target = await engine.saveSource(input);
    const accepted = await reports.accept(original.id, {
      body: Buffer.from(JSON.stringify(event(1))),
    });
    await db.query(
      "UPDATE report_receipts SET status='processing',attempts=8 WHERE id=$1",
      [accepted.receiptId],
    );
    await reports.recover();
    const [interrupted] = await reports.receipts(original.id);
    assert.equal(interrupted.status, 'failed');
    assert.equal(interrupted.retry_scheduled, false);
    assert.equal(interrupted.error, 'REPORT_PROCESSING_INTERRUPTED');
    await engine.saveSource(
      { ...input, report: { endpointId: replacement.id } },
      target.id,
    );
    await reports.retry(accepted.receiptId);
    await reports.tick();
    const [finished] = await reports.receipts(original.id);
    assert.equal(finished.status, 'succeeded');
    assert.equal(Number(finished.delivered), 0);
    assert.deepEqual(finished.deliveries, [
      {
        sourceId: target.id,
        sourceName: target.name,
        status: 'skipped',
        itemCount: null,
        error: 'REPORT_SOURCE_REBOUND',
      },
    ]);
    assert.deepEqual(await engine.store.listItems(target.id, 10, 0), []);
    assert.deepEqual(await engine.store.listRuns(target.id, 10), []);
  } finally {
    await reports.close();
    await db.close();
  }
});

test('a delivery status write failure rolls back the collected items before retry', async () => {
  const { db, engine, reports } = await setupReports();
  try {
    const { endpoint } = await reports.save({
      name: 'Builds',
      code: reportParser,
    });
    const target = await engine.saveSource({
      name: 'Target',
      type: 'report',
      enabled: true,
      report: { endpointId: endpoint.id },
    });
    await db.exec(`
      CREATE FUNCTION fixture_delivery_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture delivery write failure'; END $$;
      CREATE TRIGGER fixture_delivery_fail BEFORE UPDATE ON report_deliveries FOR EACH ROW
      WHEN (NEW.status = 'succeeded') EXECUTE FUNCTION fixture_delivery_fail();
    `);
    const accepted = await reports.accept(endpoint.id, {
      body: Buffer.from(JSON.stringify(event(1))),
    });
    await reports.tick();
    const [failed] = await reports.receipts(endpoint.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.retry_scheduled, true);
    assert.deepEqual(await engine.store.listItems(target.id, 10, 0), []);
    await db.exec('DROP TRIGGER fixture_delivery_fail ON report_deliveries');
    await reports.retry(accepted.receiptId);
    await reports.tick();
    const [completed] = await reports.receipts(endpoint.id);
    assert.equal(completed.status, 'succeeded');
    assert.equal(Number(completed.delivered), 1);
    assert.equal((await engine.store.listItems(target.id, 10, 0)).length, 1);
  } finally {
    await reports.close();
    await db.close();
  }
});

test('reprocessing uses current parsing and routing while preserving original evidence and reporting zero matches', async () => {
  const { db, engine } = await setup();
  const reports = createReportService({
    db,
    engine,
    locks: createLockManager(),
    execute: fixtureExecute,
    tokenBox: createSecretBox({ apiToken: 'fixture-token' }),
    capabilities: async () => ({
      'assets.download': async () => ({
        assetId: 'b'.repeat(64),
        sha256: 'b'.repeat(64),
        bytes: 12,
        contentType: 'image/png',
      }),
    }),
  });
  try {
    const oldCode = `export default ({body}: any) => [{externalId: body.group + ':' + body.id, content: 'encoded media', extra: {groupId: body.group}}];`;
    const { endpoint } = await reports.save({
      name: 'Dynamic input',
      code: oldCode,
    });
    const input = { ...event(1), imageUrl: 'https://example.com/image' };
    const targetInput = {
      name: 'Target',
      type: 'report',
      enabled: true,
      report: {
        endpointId: endpoint.id,
        filterCode:
          "export default (item: any) => item.extra.groupId === 'wrong';",
      },
    };
    const target = await engine.saveSource(targetInput);
    const all = await engine.saveSource({
      name: 'All',
      type: 'report',
      enabled: true,
      report: { endpointId: endpoint.id },
    });
    const original = await reports.accept(endpoint.id, {
      body: Buffer.from(JSON.stringify(input)),
    });
    await assert.rejects(
      reports.reprocess(original.receiptId),
      /REPORT_RECEIPT_BUSY/,
    );
    await reports.tick();
    const before = (
      await db.query('SELECT * FROM report_receipts WHERE id=$1', [
        original.receiptId,
      ])
    ).rows[0];
    const first = (await reports.receipts(endpoint.id))[0];
    assert.equal(first.parsed_count, 1);
    const deliveries = first.deliveries as {
      sourceId: string;
      itemCount: number;
    }[];
    assert.equal(
      deliveries.find((d) => d.sourceId === target.id)?.itemCount,
      0,
    );
    assert.equal(deliveries.find((d) => d.sourceId === all.id)?.itemCount, 1);
    const existing = (await engine.store.listItems(all.id, 10, 0))[0];
    await engine.saveSource(
      {
        ...targetInput,
        report: {
          ...targetInput.report,
          filterCode:
            "export default (item: any) => item.extra.groupId === '1';",
        },
      },
      target.id,
    );
    await reports.save(
      { name: endpoint.name, code: reportParser },
      endpoint.id,
    );
    const replay = await reports.reprocess(original.receiptId);
    assert.notEqual(replay.receiptId, original.receiptId);
    await reports.tick();
    const after = (
      await db.query('SELECT * FROM report_receipts WHERE id=$1', [
        original.receiptId,
      ])
    ).rows[0];
    assert.deepEqual(
      after,
      before,
      'original parser, normalized data and processing evidence remain unchanged',
    );
    for (const sourceId of [target.id, all.id]) {
      const items = await engine.store.listItems(sourceId, 10, 0);
      assert.equal(items.length, 1);
      assert.match(items[0].contentHtml!, /data-asset-id="b{64}"/);
      assert.equal(items[0].content, 'hello');
    }
    assert.equal(
      (await engine.store.listItems(all.id, 10, 0))[0].id,
      existing.id,
      'reprocessing updates the existing item',
    );
    const receipt = (await reports.receipts(endpoint.id)).find(
      (r) => r.id === replay.receiptId,
    )!;
    assert.equal(receipt.reprocessed_from, original.receiptId);
    assert.equal(
      JSON.stringify(receipt).includes('imageUrl'),
      false,
      'receipt metadata never discloses raw input',
    );
    await assert.rejects(
      reports.reprocess('00000000-0000-4000-8000-000000000000'),
      /REPORT_RECEIPT_NOT_FOUND/,
    );
    await reports.save(
      { name: endpoint.name, code: reportParser, enabled: false },
      endpoint.id,
    );
    await assert.rejects(
      reports.reprocess(original.receiptId),
      /REPORT_ENDPOINT_PAUSED/,
    );
  } finally {
    await reports.close();
    await db.close();
  }
});

test('report media parsing uses temporary preview capabilities and persists new deliveries with local references', async () => {
  const { db, store } = await setup();
  const dir = await mkdtemp(join(tmpdir(), 'omni-report-storage-'));
  const assets = createFileAssetStore(dir);
  const storage = createSourceStorage(store, assets, createMediaVolume(probeMediaVolume(dir)));
  const engine = createCollectorEngine({
    store,
    execute: fixtureExecute,
    capabilities: () => ({}),
    claimReportAssets: storage.claimReportAssets,
  });
  const saved = await assets.save({
    bytes: Buffer.from('report media'), contentType: 'image/png',
    sourceUrl: 'https://example.com/image', reportOwned: true,
  });
  let deliveredAssetId = saved.assetId;
  const scopes: boolean[] = [];
  const reports = createReportService({
    db,
    engine,
    locks: createLockManager(),
    execute: fixtureExecute,
    tokenBox: createSecretBox({ apiToken: 'fixture-token' }),
    capabilities: async (preview) => {
      scopes.push(preview);
      return {
        'assets.download': async () => ({
          assetId: preview ? 'a'.repeat(64) : deliveredAssetId,
          sha256: 'a'.repeat(64),
          bytes: 10,
          contentType: 'image/png',
        }),
      };
    },
  });
  try {
    const { endpoint } = await reports.save({
      name: 'Dynamic media',
      code: reportParser,
    });
    const source = await engine.saveSource({
      name: 'Media source',
      type: 'report',
      enabled: true,
      report: { endpointId: endpoint.id },
    });
    const input = {
      ...event(1),
      imageUrl: 'https://example.com/image',
    };
    await reports.sample(endpoint.id, { body: input });
    assert.deepEqual(scopes, [true]);
    assert.equal((await engine.store.listItems(source.id, 10, 0)).length, 0);
    const receipt = await reports.accept(endpoint.id, {
      body: Buffer.from(JSON.stringify(input)),
    });
    await reports.tick();
    assert.deepEqual(scopes, [true, false]);
    const items = await engine.store.listItems(source.id, 10, 0);
    assert.equal(items.length, 1);
    assert.match(items[0].contentHtml!, new RegExp(saved.assetId));
    assert.equal(await assets.hasSourceAsset(source.id, saved.assetId), true);
    await assert.rejects(
      reports.retry(receipt.receiptId),
      /REPORT_RECEIPT_NOT_RETRYABLE/,
    );
    deliveredAssetId = 'b'.repeat(64);
    const failed = await reports.accept(endpoint.id, {
      body: Buffer.from(JSON.stringify({ ...input, id: 'missing-media' })),
    });
    await reports.tick();
    assert.equal((await engine.store.listItems(source.id, 10, 0)).length, 1);
    const delivery = await db.query('SELECT status,error FROM report_deliveries WHERE receipt_id=$1', [failed.receiptId]);
    assert.deepEqual(delivery.rows, [{ status: 'failed', error: 'ASSET_NOT_FOUND' }]);
  } finally {
    await reports.close();
    await storage.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('durable reports route each group into an independent source and preserve successful deliveries on retry', async () => {
  const { db, engine } = await setup();
  const locks = createLockManager();
  const options = {
    db,
    engine,
    locks,
    tokenBox: createSecretBox({ apiToken: 'fixture-token' }),
    execute: fixtureExecute,
  };
  let reports = createReportService(options);
  const post = (id: string, authorization: string, value: unknown) =>
    reports.accept(id, {
      authorization,
      body: Buffer.from(JSON.stringify(value)),
    });
  try {
    const created = await reports.save({
      name: 'Dynamic reports',
      authMode: 'bearer',
      description: 'QQ groups',
      code: reportParser,
    });
    const id = created.endpoint.id,
      auth = 'Bearer ' + created.token;
    const a = await engine.saveSource({
      name: 'Group 1',
      description: 'first',
      type: 'report',
      enabled: true,
      report: {
        endpointId: id,
        filterCode: "export default (item: any) => item.extra.groupId === '1';",
      },
    });
    const b = await engine.saveSource({
      name: 'Group 2',
      type: 'report',
      enabled: true,
      report: {
        endpointId: id,
        filterCode: "export default (item: any) => item.extra.groupId === '2';",
      },
    });
    const all = await engine.saveSource({
      name: 'All',
      type: 'report',
      enabled: true,
      report: { endpointId: id },
    });
    assert.deepEqual(await engine.listDue(10), []);
    await assert.rejects(() => engine.runSource(a.id), /REPORT_NOT_POLLABLE/);
    await assert.rejects(
      () => post(id, 'Bearer wrong', event(1)),
      /REPORT_UNAUTHORIZED/,
    );
    const first = await post(id, auth, event(1));
    await post(id, auth, event(2));
    // Receipt and target snapshot survive service restart before any parsing occurs.
    await reports.close();
    reports = createReportService(options);
    await reports.recover();
    const lock = locks.acquire('source:' + a.id, 'test');
    await reports.tick();
    assert.equal((await engine.store.listItems(all.id, 20, 0)).length, 2);
    assert.equal((await engine.store.listItems(b.id, 20, 0)).length, 1);
    assert.equal((await engine.store.listItems(a.id, 20, 0)).length, 0);
    lock.release();
    await reports.retry(first.receiptId);
    await reports.tick();
    assert.equal((await engine.store.listItems(a.id, 20, 0)).length, 1);
    assert.equal(
      (await engine.store.listRuns(all.id, 20)).length,
      2,
      'successful delivery is not repeated',
    );
    await post(id, auth, event(1));
    await reports.tick();
    assert.equal(
      (await engine.store.listItems(all.id, 20, 0)).length,
      2,
      'reposted message deduplicates within each source',
    );
    const [excluded] = await engine.store.listItems(a.id, 10, 0);
    await engine.deleteItem(a.id, excluded.id);
    const reposted = await post(id, auth, event(1));
    await reports.tick();
    assert.equal((await engine.store.listItems(a.id, 10, 0)).length, 0);
    assert.equal((await engine.store.listItems(all.id, 20, 0)).length, 2);
    const { rows: [delivery] } = await db.query(
      'SELECT status, item_count FROM report_deliveries WHERE receipt_id=$1 AND source_id=$2',
      [reposted.receiptId, a.id],
    );
    assert.deepEqual(delivery, { status: 'succeeded', item_count: 0 });
    assert.equal((await engine.store.getSource(a.id))?.description, 'first');
    assert.equal(
      (await reports.sample(id, { body: event(3) })).items[0].extra?.groupId,
      '3',
    );
    assert.equal('token_hash' in (await reports.list())[0], false);
    await assert.rejects(() => reports.delete(id), /REPORT_ENDPOINT_IN_USE/);
    const rotated = await reports.rotateToken(id);
    await assert.rejects(() => post(id, auth, event(1)), /REPORT_UNAUTHORIZED/);
    await post(id, 'Bearer ' + rotated.token, event(1));
  } finally {
    await reports.close();
    await db.close();
  }
});

test('report HTTP accepts endpoint credentials, bounds input and exposes management only to the owner', async () => {
  const { db, engine } = await setup();
  const reports = createReportService({
    db,
    engine,
    locks: createLockManager(),
    tokenBox: createSecretBox({ apiToken: 'fixture-token' }),
    execute: fixtureExecute,
  });
  const created = await reports.save({
    name: 'Raw',
    authMode: 'bearer',
    code: 'export default ({body}: any) => body;',
  });
  const apiToken = 'owner-test-token-with-at-least-24-characters';
  const server = createApiServer({
    engine,
    apiToken,
    onError: () => {},
    dependencies: { reports } as ApiDependencies,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as import('node:net').AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const send = (token: string, value: string) =>
      fetch(base + '/report/' + created.endpoint.id, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
        },
        body: value,
      });
    const accepted = await send(created.token!, '[]');
    assert.equal(accepted.status, 202);
    const { receiptId } = (await accepted.json()) as { receiptId: string };
    const reprocessPath =
      base + '/api/report-receipts/' + receiptId + '/reprocess';
    assert.equal((await fetch(reprocessPath, { method: 'POST' })).status, 401);
    assert.equal(
      (
        await fetch(reprocessPath, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + created.token },
        })
      ).status,
      401,
    );
    await reports.tick();
    assert.equal(
      (
        await fetch(reprocessPath, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + apiToken },
        })
      ).status,
      200,
    );
    assert.equal((await send(apiToken, '[]')).status, 401);
    assert.equal((await send(created.token!, '{')).status, 400);
    assert.equal(
      (await send(created.token!, JSON.stringify('x'.repeat(270000)))).status,
      413,
    );
    const signed = await reports.save({
      name: 'Signed reports',
      authMode: 'hmac-sha1',
      code: reportParser,
    });
    const raw = JSON.stringify(event(2), null, 2);
    const signature =
      'sha1=' + createHmac('sha1', signed.token!).update(raw).digest('hex');
    const signedPost = (value: string, headers: Record<string, string>) =>
      fetch(base + '/report/' + signed.endpoint.id, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: value,
      });
    assert.equal(
      (await signedPost(raw, { 'x-signature': signature })).status,
      202,
    );
    assert.equal(
      (await signedPost(JSON.stringify(event(2)), { 'x-signature': signature }))
        .status,
      401,
      'signature covers exact bytes',
    );
    assert.equal(
      (await signedPost(raw, { authorization: 'Bearer ' + signed.token }))
        .status,
      401,
      'Bearer cannot bypass the configured signature mode',
    );
    const secretRow = (
      await db.query(
        'SELECT secret_ciphertext FROM report_endpoints WHERE id=$1',
        [signed.endpoint.id],
      )
    ).rows[0];
    assert.equal(
      String(secretRow.secret_ciphertext).includes(signed.token!),
      false,
    );
    const localInput = {
      name: 'LAN',
      code: 'export default ({body}: any) => body;',
    };
    const local = await reports.save(localInput);
    assert.equal(local.endpoint.authMode, 'none');
    assert.equal('token' in local, false);
    await assert.rejects(
      () => reports.rotateToken(local.endpoint.id),
      /REPORT_TOKEN_NOT_REQUIRED/,
    );
    const localPost = (body = '[]', authorization?: string) =>
      fetch(base + '/report/' + local.endpoint.id, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(authorization ? { authorization } : {}),
        },
        body,
      });
    assert.equal(
      (await localPost()).status,
      202,
      'LAN endpoint accepts reports without a token',
    );
    assert.equal((await localPost('{')).status, 400);
    const { endpoint: dynamic, token: dynamicToken } = await reports.save({
      name: 'Dynamic HTTP',
      mode: 'dynamic',
      authMode: 'bearer',
      parserHeaders: ['x-event-type'],
      code: `import type { ReportContext, ReportResult } from '@omniweaver/report-sdk';
        export default ({ request }: ReportContext): ReportResult => {
          if (request?.method === 'GET' || request?.method === 'HEAD')
            return { response: { status: 200, headers: { 'x-fixture': 'challenge' }, body: request.queryString } };
          if (request?.method === 'OPTIONS')
            return { response: { status: 204, headers: { 'access-control-allow-methods': 'GET, PUT' } } };
          if (request?.method === 'DELETE')
            return { response: { status: 200, headers: { 'set-cookie': 'fixture=1' } } };
          return {
            items: [{ externalId: 'evt-1', content: request?.headers['x-event-type'] }],
            response: { status: 201, headers: { 'content-type': 'application/octet-stream' },
              bodyBase64: request?.bodyBase64 },
          };
        };`,
    });
    const destination = await engine.saveSource({
      name: 'Dynamic destination',
      enabled: true,
      type: 'report',
      report: { endpointId: dynamic.id },
    });
    const dynamicUrl = base + '/report/' + dynamic.id;
    const handshakeUrl = dynamicUrl + '?challenge=a%2Bb&challenge=second';
    assert.equal((await fetch(handshakeUrl)).status, 401);
    const credentials = { authorization: 'Bearer ' + dynamicToken };
    const handshake = await fetch(handshakeUrl, { headers: credentials });
    assert.equal(handshake.status, 200);
    assert.equal(handshake.headers.get('x-fixture'), 'challenge');
    assert.match(handshake.headers.get('content-security-policy')!, /sandbox/);
    assert.equal(await handshake.text(), 'challenge=a%2Bb&challenge=second');
    const head = await fetch(handshakeUrl, {
      method: 'HEAD',
      headers: credentials,
    });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    const preflight = await fetch(dynamicUrl, {
      method: 'OPTIONS',
      headers: credentials,
    });
    assert.equal(preflight.status, 204);
    assert.equal(
      preflight.headers.get('access-control-allow-methods'),
      'GET, PUT',
    );
    assert.equal(
      (await fetch(dynamicUrl, { method: 'DELETE', headers: credentials }))
        .status,
      502,
    );

    const binary = Buffer.from([0, 255, 1]);
    const put = (path = dynamicUrl) =>
      fetch(path, {
        method: 'PUT',
        headers: {
          ...credentials,
          'content-type': 'application/octet-stream',
          'idempotency-key': 'fixture-put',
          'x-event-type': 'build.completed',
        },
        body: binary,
      });
    for (const response of [await put(), await put()]) {
      assert.equal(response.status, 201);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), binary);
    }
    assert.equal((await put(dynamicUrl + '?changed=1')).status, 409);
    const records = await reports.receipts(dynamic.id);
    assert.equal(records.length, 4);
    await reports.tick();
    assert.deepEqual(
      (await engine.store.listItems(destination.id, 10, 0)).map(
        (item) => item.content,
      ),
      ['build.completed'],
    );
    assert.equal((await engine.store.listRuns(destination.id, 10)).length, 1);
    const dynamicPreview = await reports.sample(dynamic.id, {
      request: { method: 'GET', queryString: 'challenge=preview' },
    });
    assert.deepEqual(dynamicPreview, {
      items: [],
      response: {
        status: 200,
        headers: { 'x-fixture': 'challenge' },
        body: 'challenge=preview',
      },
    });
    assert.equal(
      (await fetch(base + '/report/' + local.endpoint.id)).status,
      405,
    );
    const text = '<event>Build complete</event>\n';
    const textPost = (body: string) =>
      fetch(base + '/report/' + local.endpoint.id, {
        method: 'POST',
        headers: {
          'content-type': 'application/xml; charset=utf-8',
          'idempotency-key': 'build-1',
        },
        body,
      });
    const textReport = await textPost(text);
    assert.equal(textReport.status, 202);
    const { receiptId: textReceiptId } = await textReport.json();
    const duplicate = await textPost(text);
    assert.equal(duplicate.status, 202);
    assert.equal((await duplicate.json()).receiptId, textReceiptId);
    assert.equal((await textPost('<event>Another build</event>')).status, 409);
    const saved = await db.query(
      "SELECT request->>'rawText' AS body FROM report_receipts WHERE id=$1",
      [textReceiptId],
    );
    assert.equal(saved.rows[0].body, text);
    const preview = await fetch(
      base +
        '/api/report-endpoints/' +
        local.endpoint.id +
        '/sample?input=request',
      {
        method: 'POST',
        headers: { authorization: 'Bearer ' + apiToken },
        body: JSON.stringify({
          rawText: ' [ ] ',
          contentType: 'application/example+json',
        }),
      },
    );
    assert.equal(preview.status, 200);
    assert.deepEqual(await preview.json(), { items: [] });
    const encoded = await fetch(base + '/report/' + local.endpoint.id, {
      method: 'POST',
      headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' },
      body: text,
    });
    assert.equal(encoded.status, 415);
    const vendorJson = await fetch(base + '/report/' + local.endpoint.id, {
      method: 'POST',
      headers: { 'content-type': 'application/vnd.example.event+json' },
      body: '{',
    });
    assert.equal(vendorJson.status, 400);
    assert.equal(
      (await localPost(JSON.stringify('x'.repeat(270000)))).status,
      413,
    );
    const protectedLocal = await reports.save(
      { ...localInput, authMode: 'bearer' },
      local.endpoint.id,
    );
    assert.ok(protectedLocal.token);
    assert.equal((await localPost()).status, 401);
    assert.equal(
      (await localPost('[]', 'Bearer ' + protectedLocal.token)).status,
      202,
    );
    const edit = await reports.save(
      { ...localInput, description: 'renamed' },
      local.endpoint.id,
    );
    assert.equal(
      edit.endpoint.authMode,
      'bearer',
      'ordinary edits cannot silently disable authentication',
    );
    assert.equal('token' in edit, false);
    assert.equal(
      (await localPost('[]', 'Bearer ' + protectedLocal.token)).status,
      202,
    );
    await reports.save({ ...localInput, authMode: 'none' }, local.endpoint.id);
    const cleared = (
      await db.query(
        'SELECT token_hash,secret_ciphertext FROM report_endpoints WHERE id=$1',
        [local.endpoint.id],
      )
    ).rows[0];
    assert.deepEqual(cleared, { token_hash: null, secret_ciphertext: null });
    assert.equal((await localPost()).status, 202);
    const reprotected = await reports.save(
      { ...localInput, authMode: 'hmac-sha1' },
      local.endpoint.id,
    );
    assert.ok(reprotected.token);
    assert.notEqual(reprotected.token, protectedLocal.token);
    assert.equal(
      (await localPost('[]', 'Bearer ' + protectedLocal.token)).status,
      401,
    );
    await reports.save(
      { ...localInput, authMode: 'none', enabled: false },
      local.endpoint.id,
    );
    assert.equal(
      (await localPost()).status,
      401,
      'disabled endpoints still reject unsigned reports',
    );
    assert.equal((await fetch(base + '/api/report-endpoints')).status, 401);
    assert.equal(
      (
        await fetch(base + '/api/report-endpoints', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(localInput),
        })
      ).status,
      401,
    );
    const list = await fetch(base + '/api/report-endpoints', {
      headers: { authorization: 'Bearer ' + apiToken },
    });
    assert.equal(list.status, 200);
    assert.equal(
      JSON.stringify(await list.json()).includes(created.token!),
      false,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await reports.close();
    await db.close();
  }
});

test('an editable retry policy schedules failed delivery with only phase and attempt; a bad rule cannot strand a receipt',async()=>{
  const {db,engine,settingsStore}=await setup();
  const {createPolicies}=await import('../src/policies/service.ts');
  const {fixturePolicy}=await import('./helpers.ts');
  const policies=createPolicies(settingsStore,fixtureExecute,fixturePolicy);
  const id='report-retry';
  const {sample}=await policies.get(id);
  const trial={id,sample,code:"import type {Input} from '@omniweaver/policy';export default (input:Input)=>input.phase==='delivery'?300:120;"};
  const {hash}=await policies.preview(trial);
  await policies.change({action:'save',trial,expectedHash:hash,expectedRevision:null});
  const locks=createLockManager();
  const seen:unknown[]=[];
  const reports=createReportService({
    db,engine,locks,tokenBox:createSecretBox({apiToken:'fixture-token'}),execute:fixtureExecute,
    retryDelay:async(facts,signal)=>{
      seen.push(facts);
      if(facts.attempt>1)throw Error('fixture unavailable');
      return (await policies.snapshot(id))(facts,signal);
    },
  });
  try{
    const {endpoint}=await reports.save({name:'Retry fixture',code:reportParser});
    const source=await engine.saveSource({name:'Delivery',type:'report',enabled:true,report:{endpointId:endpoint.id}});
    const lock=locks.acquire('source:'+source.id,'fixture');
    try{
      const {receiptId}=await reports.accept(endpoint.id,{body:Buffer.from(JSON.stringify(event(1)))});
      const state=async()=> (await db.query('SELECT status,attempts,extract(epoch FROM next_attempt_at-clock_timestamp()) AS delay FROM report_receipts WHERE id=$1',[receiptId])).rows[0];
      await reports.tick();
      assert.deepEqual(seen,[{phase:'delivery',attempt:1}]);
      const first=await state();
      assert.equal(first.status,'failed');
      assert.ok(Number(first.delay)>290&&Number(first.delay)<=300);
      await db.query('UPDATE report_receipts SET next_attempt_at=clock_timestamp() WHERE id=$1',[receiptId]);
      await reports.tick();
      const second=await state();
      assert.equal(second.status,'failed');
      assert.equal(second.attempts,2);
      assert.ok(Number(second.delay)>10&&Number(second.delay)<=20);
    }finally{lock.release();}
  }finally{await reports.close();await db.close();}
});
