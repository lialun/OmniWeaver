import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApiServer } from '../src/http/server.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createSourceService } from '../src/source/service.ts';
import type { RepairService } from '../src/repair/service.ts';
import { setup } from './helpers.ts';

test('source deletion foreign-key checks have leading indexes throughout the cleanup path', async () => {
  const { db } = await setup();
  try {
    // These are explicitly deleted by the store; include every cascading child.
    // PostgreSQL does not automatically index the referencing side of a FK.
    const missing = await db.query(`
      WITH RECURSIVE deleted_tables(oid) AS (
        SELECT unnest(ARRAY['sources'::regclass, 'collected_items'::regclass,
          'collection_runs'::regclass, 'agent_conversations'::regclass])
        UNION
        SELECT fk.conrelid FROM pg_constraint fk
        JOIN deleted_tables parent ON parent.oid=fk.confrelid
        WHERE fk.contype='f' AND fk.confdeltype='c'
      )
      SELECT fk.conrelid::regclass::text AS child, fk.conname
      FROM pg_constraint fk
      WHERE fk.contype='f' AND fk.confrelid IN (SELECT oid FROM deleted_tables)
        AND NOT EXISTS (
          SELECT 1 FROM pg_index idx
          WHERE idx.indrelid=fk.conrelid AND idx.indisvalid
            AND idx.indpred IS NULL AND idx.indexprs IS NULL
            AND idx.indkey[0]=fk.conkey[1]
        )
      ORDER BY child, fk.conname`);
    assert.deepEqual(
      missing.rows,
      [],
      'deletion must not scan unrelated rows for each parent',
    );
  } finally {
    await db.close();
  }
});

test('HTTP deletion clears thousands of historical runs and item events while preserving another source', async () => {
  const app = await setup();
  const sources = createSourceService({
    engine: app.engine,
    locks: createLockManager(),
    repair: {} as RepairService,
  });
  const token = 'test-only-token-not-for-real-deployment';
  const server = createApiServer(
    app.engine,
    token,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { sources } as Parameters<typeof createApiServer>[11],
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (id: string, method = 'GET') =>
    fetch(`${origin}/api/sources/${id}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    });
  try {
    const create = (name: string) =>
      app.engine.saveSource({
        name,
        type: 'custom',
        url: 'https://example.com',
        code: 'export default async () => [];',
        config: {},
        enabled: false,
        intervalSeconds: 60,
      });
    const removed = await create('Removed history');
    const retained = await create('Retained content');
    const taskId = '00000000-0000-4000-8000-000000000001';
    await app.db.transaction(async (tx) => {
      await tx.exec("SET LOCAL omniweaver.historical_import = 'on'");
      for (const [source, count] of [
        [removed, 6000],
        [retained, 1],
      ] as const) {
        await tx.query(
          `INSERT INTO collection_runs(id,source_id,code_hash,status,finished_at)
          SELECT md5($1::text || n::text)::uuid,$1::uuid,'fixture','succeeded',now()
          FROM generate_series(1,$2::int) n`,
          [source.id, count],
        );
      }
      for (const [source, count] of [
        [removed, 1000],
        [retained, 20000],
      ] as const) {
        await tx.query(
          `INSERT INTO collected_items(id,source_id,external_id,content_hash,run_id)
          SELECT md5('item' || $1::text || n::text)::uuid,$1::uuid,n::text,'fixture',
            md5($1::text || '1')::uuid FROM generate_series(1,$2::int) n`,
          [source.id, count],
        );
      }
      await tx.exec(`INSERT INTO collection_changes(sequence,item_id,source_id,content_hash,content_kind)
        SELECT row_number() OVER (ORDER BY id),id,source_id,content_hash,'document' FROM collected_items;
        UPDATE collection_change_clock SET value=(SELECT max(sequence) FROM collection_changes);
        INSERT INTO processing_tasks(id,definition) VALUES('${taskId}','{}');
        INSERT INTO collection_priority_receipts(task_id,sequence)
          SELECT '${taskId}',sequence FROM collection_changes`);
    });
    await app.db.exec(
      'ANALYZE collected_items; ANALYZE collection_changes; ANALYZE collection_priority_receipts',
    );
    // Verify the lookup from the production timeout uses an index with a large
    // unrelated inventory, rather than a tiny fixture where a scan is cheaper.
    const plan = await app.db.query(
      'EXPLAIN SELECT 1 FROM ONLY collected_items x WHERE run_id=$1 FOR KEY SHARE OF x',
      ['00000000-0000-4000-8000-000000000002'],
    );
    assert.doesNotMatch(JSON.stringify(plan.rows), /Seq Scan/);
    const response = await request(removed.id, 'DELETE');
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { deleted: true });
    assert.equal((await request(removed.id)).status, 404);
    assert.equal((await request(retained.id)).status, 200);
    for (const table of [
      'collection_runs',
      'collected_items',
      'collection_changes',
    ]) {
      assert.equal(
        (
          await app.db.query(
            `SELECT count(*)::int AS count FROM ${table} WHERE source_id=$1`,
            [removed.id],
          )
        ).rows[0].count,
        0,
      );
    }
    assert.equal(
      (
        await app.db.query(
          'SELECT count(*)::int AS count FROM collected_items WHERE source_id=$1',
          [retained.id],
        )
      ).rows[0].count,
      20000,
    );
    assert.equal(
      (
        await app.db.query(
          'SELECT count(*)::int AS count FROM collection_priority_receipts',
        )
      ).rows[0].count,
      20000,
    );
    assert.equal(
      (
        await app.db.query('SELECT id FROM processing_tasks WHERE id=$1', [
          taskId,
        ])
      ).rows.length,
      1,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});
