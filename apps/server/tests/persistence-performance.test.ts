import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setup } from './helpers.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import type { SqlSession, Database } from '../src/persistence/database.ts';

type Plan = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: Plan[];
};
const nodes = (plan: Plan): Plan[] => [
  plan,
  ...(plan.Plans ?? []).flatMap(nodes),
];
async function explain(db: SqlSession, sql: string, params?: unknown[]) {
  const result = await db.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
  return nodes((result.rows[0]['QUERY PLAN'] as { Plan: Plan }[])[0].Plan);
}

test('single-column foreign-key lookups have a valid leading index, including nullable references', async () => {
  const h = await setup();
  try {
    // PostgreSQL does not create referencing-side indexes automatically. A
    // non-null partial index is sufficient for equality checks on nullable FKs.
    const missing = await h.db.query(`SELECT conrelid::regclass AS child,conname
      FROM pg_constraint con WHERE con.contype='f' AND cardinality(con.conkey)=1
        AND con.connamespace='public'::regnamespace AND NOT EXISTS(
          SELECT 1 FROM pg_index i WHERE i.indrelid=con.conrelid AND i.indisvalid
            AND i.indkey[0]=con.conkey[1] AND (i.indpred IS NULL OR
              pg_get_expr(i.indpred,i.indrelid)=format('(%I IS NOT NULL)',
                (SELECT attname FROM pg_attribute WHERE attrelid=con.conrelid AND attnum=con.conkey[1]))))`);
    assert.deepEqual(
      missing.rows,
      [],
      'new references must not introduce history-sized parent deletion scans',
    );
  } finally {
    await h.db.close();
  }
});

test('bounded collection cleanup uses primary-key deletion and preserves pending subscription scope across batches', async () => {
  const h = await setup();
  try {
    const source = await h.engine.saveSource({
      name: 'History fixture',
      type: 'custom',
      url: 'https://history.example',
      code: 'export default async()=>[];',
      enabled: false,
    });
    const run = await h.store.startRun(source);
    await h.store.complete(
      run.id,
      source.id,
      [{ externalId: 'retained', title: 'Retained input' }],
      [],
    );
    const item = (
      await h.db.query('SELECT id FROM collected_items WHERE source_id=$1', [
        source.id,
      ])
    ).rows[0];
    const taskId = randomUUID();
    await h.db.query(
      'INSERT INTO processing_tasks(id,definition) VALUES($1,$2::jsonb)',
      [
        taskId,
        JSON.stringify({
          name: 'Pending subscriber',
          onCollection: {
            sourceIds: [source.id],
            contentKinds: ['document'],
            onlyNew: true,
          },
        }),
      ],
    );
    await h.db.query(
      `INSERT INTO collection_changes(sequence,item_id,source_id,content_hash,content_kind,is_new)
      SELECT n,$1,$2,'fixture',CASE WHEN n%3=0 THEN 'message' ELSE 'document' END,n%2=0
      FROM generate_series(2,60001) n`,
      [item.id, source.id],
    );
    await h.db.exec('ANALYZE collection_changes; ANALYZE processing_tasks;');
    const plans: Plan[][] = [];
    const observe = (session: SqlSession): SqlSession => ({
      ...session,
      async query(sql, params) {
        if (sql.startsWith('WITH subscribers AS MATERIALIZED'))
          plans.push(await explain(session, sql, params));
        return session.query(sql, params);
      },
    });
    const observed: Database = {
      ...h.db,
      ...observe(h.db),
      transaction: (fn) => h.db.transaction((tx) => fn(observe(tx))),
    };
    const store = createTaskStore(observed);
    await store.pruneChanges();
    assert.equal(
      Number(
        (
          await h.db.query(
            "SELECT count(*) AS n FROM collection_changes WHERE sequence<=20000 AND NOT(content_kind='document' AND is_new)",
          )
        ).rows[0].n,
      ),
      0,
    );
    assert.equal(
      Number(
        (
          await h.db.query(
            'SELECT count(*) AS n FROM collection_changes WHERE sequence>20000',
          )
        ).rows[0].n,
      ),
      40001,
    );
    for (let i = 0; i < 3; i++) await store.pruneChanges();
    const remaining = (
      await h.db.query(
        `SELECT count(*) AS n,count(*) FILTER(WHERE content_kind<>'document' OR NOT is_new) AS wrong FROM collection_changes`,
      )
    ).rows[0];
    assert.equal(Number(remaining.n), 20001); // initial event plus even non-message events
    assert.equal(Number(remaining.wrong), 0);
    assert.equal(plans.length, 4, 'each maintenance batch must retain its query-plan observation');
    for (const plan of plans) {
      assert.ok(
        plan.some(
          (n) =>
            n['Index Name'] === 'collection_changes_pkey' &&
            n['Relation Name'] === 'collection_changes',
        ),
      );
      assert.ok(
        !plan.some(
          (n) =>
            n['Node Type'] === 'Seq Scan' &&
            n['Relation Name'] === 'collection_changes',
        ),
        'a bounded maintenance pass must not scan retained history',
      );
    }
  } finally {
    await h.db.close();
  }
});

test('recent task datasets and table rows use ordered indexes with stable pagination', async () => {
  const h = await setup();
  try {
    const taskId = randomUUID(),
      runId = randomUUID();
    await h.db.query(
      "INSERT INTO processing_tasks(id,definition) VALUES($1,'{}')",
      [taskId],
    );
    await h.db.query(
      `INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,status,input,steps)
      VALUES($1,$2,1,'{}',$3,'manual','succeeded','null','[]')`,
      [runId, taskId, randomUUID()],
    );
    await h.db.query(
      `INSERT INTO processing_data(task_id,dataset,key,title,value,run_id,node_id,updated_at)
      SELECT $1,CASE WHEN n%2=0 THEN 'even' ELSE 'odd' END,lpad(n::text,6,'0'),'Fixture','{}',$2,'read',
        '2026-01-01'::timestamptz+(n/3)*interval '1 second' FROM generate_series(1,12000) n`,
      [taskId, runId],
    );
    await h.db.query(
      `INSERT INTO data_tables(id,definition) VALUES('history','{}')`,
    );
    await h.db
      .exec(`INSERT INTO data_rows(table_id,key,value,updated_at) SELECT 'history',lpad(n::text,6,'0'),'{}',
      '2026-01-01'::timestamptz+(n/3)*interval '1 second' FROM generate_series(1,12000) n;
      ANALYZE processing_data; ANALYZE data_rows;`);
    for (const [sql, params, index] of [
      [
        'SELECT * FROM processing_data WHERE task_id=$1 ORDER BY updated_at DESC,dataset,key LIMIT 21',
        [taskId],
        'processing_data_recent',
      ],
      [
        'SELECT * FROM processing_data WHERE task_id=$1 AND dataset=$2 ORDER BY updated_at DESC,dataset,key LIMIT 21',
        [taskId, 'even'],
        'processing_data_dataset_recent',
      ],
      [
        'SELECT * FROM data_rows WHERE table_id=$1 ORDER BY updated_at DESC,key LIMIT 21',
        ['history'],
        'data_rows_recent',
      ],
    ] as const) {
      const plan = await explain(h.db, sql, [...params]);
      assert.ok(plan.some((n) => n['Index Name'] === index));
      assert.ok(!plan.some((n) => n['Node Type'].includes('Sort')));
    }
    const data = createTaskStore(h.db).data;
    const query = {
      taskId,
      query: '',
      where: {},
      limit: 20,
      offset: 0,
      orderBy: { field: 'updatedAt' as const, direction: 'desc' as const },
    };
    const first = await data.list(query);
    const second = await data.list({ ...query, offset: first.nextOffset! });
    const expected = (
      await h.db.query(
        'SELECT key FROM processing_data WHERE task_id=$1 ORDER BY updated_at DESC,dataset,key LIMIT 40',
        [taskId],
      )
    ).rows.map((r) => r.key);
    assert.deepEqual(
      [...first.items, ...second.items].map((r) => r.key),
      expected,
    );
    assert.equal(new Set(expected).size, 40);
  } finally {
    await h.db.close();
  }
});

test('scheduler ticks leave history maintenance on its own cadence', async (t) => {
  const h = await setup();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const store = createTaskStore(h.db);
  let calls = 0;
  store.pruneChanges = async () => {
    calls++;
  };
  const llm = { chat: async () => ({ content: 'fixture', model: 'fixture' }) };
  const service = createTaskService({
    store,
    llm,
    settings: createLlmSettings(h.settingsStore, llm),
    tools: () => {
      throw new Error(
        'No workflow should execute in a maintenance-cadence fixture',
      );
    },
  });
  try {
    for (let i = 0; i < 30; i++) {
      await service.tick();
      t.mock.timers.tick(1000);
    }
    assert.equal(calls, 0);
    await service.tick();
    assert.equal(calls, 1);
    await service.tick();
    assert.equal(calls, 1);
    t.mock.timers.tick(30000);
    await service.tick();
    assert.equal(calls, 2);
  } finally {
    await service.close();
    await h.db.close();
  }
});
