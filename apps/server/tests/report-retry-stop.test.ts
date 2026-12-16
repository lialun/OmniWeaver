import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { SdkError } from '@omniweaver/collector-sdk/host';
import { createLockManager } from '../src/persistence/locks.ts';
import { createSecretBox } from '../src/persistence/secrets.ts';
import { createReportService } from '../src/report/service.ts';
import { createApiServer, type ApiDependencies } from '../src/http/server.ts';
import { setup, fixturePolicy } from './helpers.ts';
import { createPolicies } from '../src/policies/service.ts';

const parser =
  "export default () => [{externalId:'fixture',content:'fixture'}]";

test('stopping on the first delivery failure survives restart, keeps the manual retry and skips completed deliveries', async (t) => {
  const { db, engine, store, settingsStore } = await setup();
  const policies = createPolicies(settingsStore, fixtureExecute, fixturePolicy);
  const id = 'report-retry';
  const { code } = await policies.get(id);
  const sample = { phase: 'delivery', attempt: 1 };
  assert.equal((await policies.preview({ id, code, sample })).decision, 10);
  const trial = {
    id,
    code: code.replace('delivery: 8', 'delivery: 1'),
    sample,
  };
  const { hash, decision } = await policies.preview(trial);
  assert.equal(decision, 'stop');
  await policies.change({
    action: 'save',
    trial,
    expectedHash: hash,
    expectedRevision: null,
  });
  const locks = createLockManager();
  const decisions: unknown[] = [];
  let enabled = true;
  const create = () =>
    createReportService({
      db,
      engine,
      locks,
      enabled: () => enabled,
      tokenBox: createSecretBox({ apiToken: 'fixture-only' }),
      execute: fixtureExecute,
      retryDelay: async (input, signal) => {
        decisions.push(input);
        return (await policies.snapshot(id))(input, signal);
      },
    });
  let reports = create();
  t.after(async () => {
    await reports.close();
    await db.close();
  });
  const { endpoint } = await reports.save({
    name: 'Stop delivery',
    code: parser,
  });
  const source = (name: string) =>
    engine.saveSource({
      name,
      type: 'report',
      enabled: true,
      report: { endpointId: endpoint.id },
    });
  const delivered = await source('Delivered');
  const blocked = await source('Blocked');
  const lock = locks.acquire('source:' + blocked.id, 'fixture');
  const { receiptId } = await reports.accept(endpoint.id, {
    body: Buffer.from('{}'),
  });
  try {
    await reports.tick();
  } finally {
    lock.release();
  }
  assert.deepEqual(decisions, [{ phase: 'delivery', attempt: 1 }]);
  await reports.close();
  reports = create();
  await reports.recover();
  await reports.tick();
  const [receipt] = await reports.receipts(endpoint.id);
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.attempts, 1);
  assert.equal(receipt.retry_scheduled, false);
  assert.equal(receipt.next_attempt_at, null);
  assert.equal((await store.listRuns(delivered.id, 10)).length, 1);
  assert.equal((await store.listRuns(blocked.id, 10)).length, 0);

  const apiToken = 'fixture-owner-read-test-only-token';
  const server = createApiServer({
    engine,
    apiToken,
    dependencies: { reports } as ApiDependencies,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const response = await fetch(
      'http://127.0.0.1:' +
        address.port +
        '/api/report-endpoints/' +
        endpoint.id +
        '/receipts',
      { headers: { authorization: 'Bearer ' + apiToken } },
    );
    assert.equal(response.status, 200);
    const { items } = await response.json();
    assert.equal(items[0].next_attempt_at, null);
    assert.equal(items[0].retry_scheduled, false);
  } finally {
    await server.shutdown();
  }
  await reports.retry(receiptId);
  enabled = false;
  await reports.tick();
  assert.equal((await reports.receipts(endpoint.id))[0].status, 'pending');
  enabled = true;
  await reports.tick();
  assert.equal((await reports.receipts(endpoint.id))[0].status, 'succeeded');
  assert.equal((await store.listRuns(delivered.id, 10)).length, 1);
  assert.equal((await store.listRuns(blocked.id, 10)).length, 1);
});

test('stopped parse failures leave the backlog, respect manual admission and retire with exhausted receipts', async (t) => {
  const { db, engine } = await setup();
  const reports = createReportService({
    db,
    engine,
    locks: createLockManager(),
    tokenBox: createSecretBox({ apiToken: 'fixture-only' }),
    execute: fixtureExecute,
    retryDelay: async () => 'stop',
  });
  t.after(async () => {
    await reports.close();
    await db.close();
  });
  const { endpoint } = await reports.save({
    name: 'Parse',
    code: "export default ()=>{throw Error('failure')}",
  });
  const { receiptId } = await reports.accept(endpoint.id, {
    body: Buffer.from('{}'),
  });
  await reports.tick();
  assert.equal((await reports.receipts(endpoint.id))[0].retry_scheduled, false);
  await db.query(
    `INSERT INTO report_receipts(id,endpoint_id,body,parser_code,status)
 SELECT gen_random_uuid(),$1,'{}'::jsonb,'','pending' FROM generate_series(1,9999)`,
    [endpoint.id],
  );
  await reports.accept(endpoint.id, { body: Buffer.from('{}') });
  await assert.rejects(reports.retry(receiptId), {
    code: 'REPORT_BACKLOG_FULL',
  });
  await db.query("DELETE FROM report_receipts WHERE status='pending'");
  await db.query(
    "UPDATE report_receipts SET received_at=now()-interval '31 days' WHERE id=$1",
    [receiptId],
  );
  await reports.tick();
  assert.equal((await reports.receipts(endpoint.id)).length, 0);
});

test('storage pressure and the eighth attempt are host limits independent of the retry rule', async (t) => {
  const { db, engine } = await setup();
  let decisions = 0;
  const reports = createReportService({
    db,
    engine,
    locks: createLockManager(),
    tokenBox: createSecretBox({ apiToken: 'fixture-only' }),
    execute: fixtureExecute,
    capabilities: async () => ({
      'assets.download': async () => {
        throw new SdkError('MEDIA_STORAGE_LOW');
      },
    }),
    retryDelay: async () => {
      decisions++;
      return 'stop';
    },
  });
  t.after(async () => {
    await reports.close();
    await db.close();
  });
  const { endpoint } = await reports.save({
    name: 'Storage',
    code: "export default async(ctx:any)=>{await ctx.assets.download('https://example.invalid/image');return []}",
  });
  const { receiptId } = await reports.accept(endpoint.id, {
    body: Buffer.from('{}'),
  });
  await reports.tick();
  const [low] = await reports.receipts(endpoint.id);
  assert.equal(low.attempts, 0);
  assert.equal(low.retry_scheduled, true);
  assert.ok(low.next_attempt_at);
  await db.query(
    'UPDATE report_receipts SET attempts=7,next_attempt_at=now(),parser_code=$2 WHERE id=$1',
    [receiptId, "export default ()=>{throw Error('failure')}"],
  );
  await reports.tick();
  const [last] = await reports.receipts(endpoint.id);
  assert.equal(last.attempts, 8);
  assert.equal(last.retry_scheduled, false);
  assert.equal(decisions, 0);
});
