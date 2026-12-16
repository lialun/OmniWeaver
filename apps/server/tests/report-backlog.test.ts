import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from './helpers.ts';
import { createReportService } from '../src/report/service.ts';
import { createSecretBox } from '../src/persistence/secrets.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import type { Database } from '../src/persistence/database.ts';

test(
  'report global backlog quota is shared by concurrent independent endpoints',
  { skip: !process.env.OMNIWEAVER_POSTGRES_SMOKE_ADMIN },
  async () => {
    const app = await setup();
    let counts = 0;
    const both = Promise.withResolvers<void>();
    const timer = setTimeout(() => both.resolve(), 2000);
    const db: Database = {
      ...app.db,
      transaction: (fn) =>
        app.db.transaction((tx) =>
          fn({
            ...tx,
            query: async (sql, params) => {
              const result = await tx.query(sql, params);
              if (
                sql.startsWith(
                  'SELECT count(*) AS n FROM report_receipts WHERE',
                )
              ) {
                if (++counts === 2) both.resolve();
                await both.promise;
              }
              return result;
            },
          }),
        ),
    };
    const reports = createReportService({
      db,
      engine: app.engine,
      locks: createLockManager(),
      tokenBox: createSecretBox({ apiToken: 'fixture-only' }),
    });
    try {
      const first = (
        await reports.save({
          name: 'First backlog fixture',
          code: 'export default()=>[];',
        })
      ).endpoint;
      const second = (
        await reports.save({
          name: 'Second backlog fixture',
          code: 'export default()=>[];',
        })
      ).endpoint;
      await app.db.query(
        `INSERT INTO report_receipts(id,endpoint_id,body,parser_code,status)
      SELECT gen_random_uuid(),$1,'{}'::jsonb,'','pending' FROM generate_series(1,9999)`,
        [first.id],
      );
      const outcomes = await Promise.allSettled([
        reports.accept(first.id, {
          body: Buffer.from('{}'),
          contentType: 'application/json',
        }),
        reports.accept(second.id, {
          body: Buffer.from('{}'),
          contentType: 'application/json',
        }),
      ]);
      const final = Number(
        (
          await app.db.query(
            "SELECT count(*) AS n FROM report_receipts WHERE status='pending'",
          )
        ).rows[0].n,
      );
      const accepted = outcomes.filter(
        (outcome) => outcome.status === 'fulfilled',
      ).length;
      console.log(
        JSON.stringify({
          fixtureOnly: true,
          concurrentEndpointCounts: counts,
          accepted,
          activeReceipts: final,
        }),
      );
      assert.equal(
        final,
        10000,
        'the declared global backlog quota must hold across endpoints',
      );
      assert.equal(accepted, 1);
      const denied = outcomes.find((outcome) => outcome.status === 'rejected');
      assert.equal(
        denied?.status === 'rejected' ? denied.reason.code : undefined,
        'REPORT_BACKLOG_FULL',
      );
    } finally {
      clearTimeout(timer);
      both.resolve();
      await reports.close();
      await app.db.close();
    }
  },
);

test('an exhausted receipt retry cannot silently exceed the same active backlog quota', async () => {
  const app = await setup();
  const reports = createReportService({
    db: app.db,
    engine: app.engine,
    locks: createLockManager(),
    tokenBox: createSecretBox({ apiToken: 'fixture-only' }),
  });
  try {
    const endpoint = (
      await reports.save({
        name: 'Retry backlog fixture',
        code: 'export default()=>[];',
      })
    ).endpoint;
    await app.db.query(
      `INSERT INTO report_receipts(id,endpoint_id,body,parser_code,status)
      SELECT gen_random_uuid(),$1,'{}'::jsonb,'','pending' FROM generate_series(1,10000)`,
      [endpoint.id],
    );
    const receipt = (
      await app.db.query(
        `INSERT INTO report_receipts(id,endpoint_id,body,parser_code,status,attempts)
      VALUES(gen_random_uuid(),$1,'{}'::jsonb,'','failed',8) RETURNING id`,
        [endpoint.id],
      )
    ).rows[0];
    const result = await reports.retry(String(receipt.id)).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const final = Number(
      (
        await app.db.query(
          "SELECT count(*) AS n FROM report_receipts WHERE status='pending'",
        )
      ).rows[0].n,
    );
    console.log(
      JSON.stringify({
        fixtureOnly: true,
        manualRetryAccepted: 'value' in result,
        activeReceipts: final,
      }),
    );
    assert.equal(
      final,
      10000,
      'a retained exhausted failure needs active capacity before requeue',
    );
    assert.ok('error' in result);
    assert.equal(result.error.code, 'REPORT_BACKLOG_FULL');
    const retained = (
      await app.db.query(
        'SELECT status,attempts FROM report_receipts WHERE id=$1',
        [receipt.id],
      )
    ).rows[0];
    assert.deepEqual(retained, { status: 'failed', attempts: 8 });
  } finally {
    await reports.close();
    await app.db.close();
  }
});

test('full active backlog retains ordinary retry, idempotent replay and empty dynamic acknowledgements', async () => {
  const app = await setup();
  const reports = createReportService({
    db: app.db,
    engine: app.engine,
    locks: createLockManager(),
    tokenBox: createSecretBox({ apiToken: 'fixture-only' }),
    execute: async () => ({ items: [], response: { body: 'Okay' } }),
  });
  try {
    const endpoint = (
      await reports.save({
        name: 'Existing active fixture',
        code: 'export default()=>[];',
      })
    ).endpoint;
    const request = {
      body: Buffer.from('{}'),
      contentType: 'application/json',
      idempotencyKey: 'same-request',
    };
    const receipt = await reports.accept(endpoint.id, request);
    await app.db.query(
      `INSERT INTO report_receipts(id,endpoint_id,body,parser_code,status)
      SELECT gen_random_uuid(),$1,'{}'::jsonb,'','pending' FROM generate_series(1,9999)`,
      [endpoint.id],
    );
    await app.db.query(
      "UPDATE report_receipts SET status='failed',attempts=1 WHERE id=$1",
      [receipt.receiptId],
    );
    assert.deepEqual(await reports.retry(receipt.receiptId), { queued: true });
    assert.deepEqual(await reports.accept(endpoint.id, request), receipt);
    const dynamic = (
      await reports.save({
        name: 'Empty dynamic fixture',
        code: 'export default()=>({items:[]});',
        mode: 'dynamic',
      })
    ).endpoint;
    const empty = await reports.accept(dynamic.id, {
      body: Buffer.from('{}'),
      contentType: 'application/json',
    });
    assert.equal(empty.response?.body, 'Okay');
    assert.equal(
      Number(
        (
          await app.db.query(
            "SELECT count(*) AS n FROM report_receipts WHERE status IN ('pending','processing') OR (status='failed' AND attempts<8)",
          )
        ).rows[0].n,
      ),
      10000,
    );
  } finally {
    await reports.close();
    await app.db.close();
  }
});

test('disabling ingestion finishes only the admitted receipt and preserves pending work for reactivation', async t=>{
  const app=await setup();
  let enabled=true;
  const reports=createReportService({
    db:app.db,engine:app.engine,locks:createLockManager(),
    tokenBox:createSecretBox({apiToken:'fixture-only'}),
    enabled:()=>enabled,
    execute:async()=>{enabled=false;return [];},
  });
  t.after(async()=>{await reports.close();await app.db.close();});
  const {endpoint}=await reports.save({name:'Pause fixture',code:'export default()=>[];'});
  await app.db.query(`INSERT INTO report_receipts(id,endpoint_id,body,parser_code,status)
    SELECT gen_random_uuid(),$1,'{}'::jsonb,'export default()=>[];','pending' FROM generate_series(1,2)`,[endpoint.id]);
  const states=async()=>(await app.db.query('SELECT status,attempts FROM report_receipts WHERE endpoint_id=$1 ORDER BY status',[endpoint.id])).rows;
  await reports.tick();
  const paused=await states();
  assert.deepEqual(paused.map(row=>row.status),['pending','succeeded']);
  assert.equal(paused[0].attempts,0);
  await reports.tick();
  assert.deepEqual(await states(),paused);
  enabled=true;
  await reports.tick();
  assert.deepEqual((await states()).map(row=>row.status),['succeeded','succeeded']);
});
