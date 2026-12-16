// Run via scripts/test-postgres-lifecycle.ts in its dedicated temporary database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from '../apps/server/tests/helpers.ts';
import { createCollectionStore } from '../apps/server/src/persistence/collection-store.ts';
import { percentile } from './bench-platform-workload.ts';

test('catalog reads latest heads at fixed history depth', async (t) => {
  const admin = process.env.OMNIWEAVER_POSTGRES_SMOKE_ADMIN;
  assert.ok(admin && new URL(admin).hostname === '127.0.0.1');
  const { db } = await setup();
  t.after(() => db.close());
  await db.exec(`INSERT INTO sources(id,name,url,type,code,code_hash,enabled,interval_seconds,schedule_group)
    SELECT md5('source-'||n)::uuid, 'Fixture '||n,'https://fixture.invalid/'||n,'custom',repeat('a',500),'fixture',true,600,'fixture-'||n
    FROM generate_series(1,1000) n;
    INSERT INTO collection_runs(id,source_id,code_hash,status,started_at,finished_at,item_count,logs)
    SELECT md5(id::text||'-'||n)::uuid,id,repeat('a',64),CASE WHEN n=13 THEN 'failed' ELSE 'succeeded' END,
      '2026-01-01'::timestamptz + interval '10 minutes'*n,
      '2026-01-01'::timestamptz + interval '10 minutes'*n + interval '1 second',20,repeat('trace',200)
      FROM sources CROSS JOIN generate_series(1,13)n;
    ANALYZE sources; ANALYZE collection_runs;`);
  let query = '';
  const store = createCollectionStore({
    ...db,
    query(sql, args) {
      query = sql;
      return db.query(sql, args);
    },
  });
  const samples: number[] = [];
  for (let i = 0; i < 25; i++) {
    const begin = performance.now();
    const items = await store.listSourceCatalog();
    const elapsed = performance.now() - begin;
    assert.equal(items.length, 1000);
    assert.ok(
      items.every(
        (item) =>
          item.lastRun?.status === 'failed' &&
          !('logs' in item.lastRun) &&
          item.lastSuccessAt === '2026-01-01T02:00:01.000Z',
      ),
    );
    if (i >= 5) samples.push(Math.round(elapsed));
  }
  const metrics = (
    await db.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + query, [null])
  ).rows[0]['QUERY PLAN'] as Record<string, any>[];
  const plan = metrics[0].Plan;
  const cost: string[] = [];
  function inspect(node: Record<string, any>) {
    if (
      node['Relation Name'] === 'collection_runs' ||
      node['Actual Loops'] === 1000
    )
      cost.push(
        [
          node['Node Type'],
          node['Index Name'] ?? '',
          node['Actual Rows'],
          node['Shared Hit Blocks'],
        ].join(' '),
      );
    for (const child of node.Plans ?? []) inspect(child);
  }
  inspect(plan);
  console.log({
    median: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    sqlMs: metrics[0]['Execution Time'],
    buffers: plan['Shared Hit Blocks'],
    cost,
  });
});

test('scheduler reconciliation excludes retained manual workflow history', async (t) => {
  const admin = process.env.OMNIWEAVER_POSTGRES_SMOKE_ADMIN;
  assert.ok(admin && new URL(admin).hostname === '127.0.0.1');
  const { db } = await setup();
  t.after(() => db.close());
  const { createTaskStore } =
    await import('../apps/server/src/persistence/task-store.ts');
  await db.exec(`INSERT INTO processing_tasks(id,definition)
    SELECT md5('fixture-'||n)::uuid, '{"enabled":true,"onCollection":{},"nodes":[]}'::jsonb FROM generate_series(1,100)n;
    INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,status,input,steps,started_at,finished_at)
    SELECT md5('run-'||n)::uuid,md5('fixture-1')::uuid,1,'{}',md5('request-'||n)::uuid,'manual','succeeded','null','[]',
    now()-interval '1 second'*n,now() FROM generate_series(1,25000)n;
    ANALYZE processing_tasks;
    ANALYZE processing_runs;`);
  let query = '';
  const tasks = createTaskStore({
    ...db,
    query(sql, args) {
      query = sql;
      return db.query(sql, args);
    },
  });
  assert.equal((await tasks.due(false)).length, 20);
  const plan = (
    await db.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + query)
  ).rows[0]['QUERY PLAN'] as Record<string, any>[];
  console.log('Reconciliation', {
    sqlMs: plan[0]['Execution Time'],
    buffers: plan[0].Plan['Shared Hit Blocks'],
  });
});
