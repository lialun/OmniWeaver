import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setup } from './helpers.ts';
import { compile } from '@omniweaver/runtime';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import {
  collectorDeclarations,
  collectorEntryCheck,
} from '@omniweaver/collector-sdk/host';
import { taskContract, taskDefinitionSchema } from '../src/tasks/contracts.ts';
import {
  benchmarkItem,
  benchmarkCollector,
  benchmarkWorkflow,
  percentile,
  snapshotDigest,
  isBenchmarkSourcePath,
} from '../../../scripts/bench-platform-workload.ts';
import {
  seedBenchmarkHistory,
  historyRunPrefix,
} from '../../../scripts/bench-platform-history.ts';

test('benchmark revisions preserve complete bodies and change exactly one of twenty identities', () => {
  const initial = Array.from({ length: 20 }, (_, item) =>
    benchmarkItem(7, item, 0, 4096),
  );
  const revision = Array.from({ length: 20 }, (_, item) =>
    benchmarkItem(7, item, 1, 4096),
  );
  assert.deepEqual(
    initial.map((item) => item.externalId),
    revision.map((item) => item.externalId),
  );
  assert.equal(
    initial.filter((item, index) => item.content !== revision[index].content)
      .length,
    1,
  );
  assert.ok(
    [...initial, ...revision].every(
      (item) => Buffer.byteLength(item.content) === 4096,
    ),
  );
  assert.deepEqual(benchmarkItem(7, 3, 0, 4096), benchmarkItem(7, 3, 1, 4096));
  assert.notEqual(
    benchmarkItem(7, 3, 0, 4096).content,
    benchmarkItem(8, 3, 0, 4096).content,
  );
});

test('benchmark collectors and the three full-data workflow nodes satisfy real SDK contracts', async () => {
  await compile(benchmarkCollector(0), {
    moduleName: '@omniweaver/collector-sdk',
    declarations: collectorDeclarations,
    entryCheck: collectorEntryCheck,
  });
  const workflow = taskDefinitionSchema.parse(
    benchmarkWorkflow([randomUUID()]),
  );
  assert.deepEqual(
    workflow.nodes.map((node) => node.id),
    ['read', 'normalize', 'publish'],
  );
  for (const node of workflow.nodes) {
    assert.ok(node.code);
    await compile(node.code, taskContract);
  }
  const retained = taskDefinitionSchema.parse(
    benchmarkWorkflow([randomUUID()], 20 * 1024),
  );
  assert.ok(retained.nodes[0].code);
  await compile(retained.nodes[0].code, taskContract);
});

test('benchmark variants have distinct executables and equivalent complete collection output', async () => {
  const prepared = await Promise.all([0, 1].map(variant => compile(benchmarkCollector(variant), {
    moduleName: '@omniweaver/collector-sdk', declarations: collectorDeclarations,
    entryCheck: collectorEntryCheck,
  })));
  assert.notEqual(prepared[0].code, prepared[1].code, 'source comments alone cannot establish executable diversity');
  const items = Array.from({length:20}, (_,item) => benchmarkItem(7,item,1,4096));
  for (const code of prepared) {
    const result = await fixtureExecute({
      prepared:code,input:{sourceUrl:'https://fixture.example/feed'},
      contextFactory:'(input,call)=>({sourceUrl:input.sourceUrl,http:{request:(request)=>call("request",[request])}})',
      capabilities:{request:async(args)=>{assert.deepEqual(args,[{url:'https://fixture.example/feed'}]);return {status:200,text:JSON.stringify({items})};}},
    });
    assert.deepEqual(result,items);
  }
});

test('retained-history seeding keeps live identities and collection delivery unchanged', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource({
      name: 'History fixture',
      type: 'custom',
      url: 'https://history.example',
      enabled: false,
      code: 'export default async()=>[];',
    });
    const run = await app.store.startRun(source);
    await app.store.complete(
      run.id,
      source.id,
      [{ externalId: 'item-0', content: 'current live body' }],
      [],
    );
    const taskId = randomUUID(),
      templateId = randomUUID();
    await app.db.query(
      'INSERT INTO processing_tasks(id,definition) VALUES($1,$2::jsonb)',
      [taskId, JSON.stringify(benchmarkWorkflow([source.id]))],
    );
    await app.db.query(
      `INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,status,input,steps)
      VALUES($1,$2,1,'{}',$3,'manual','succeeded','null','[]')`,
      [templateId, taskId, randomUUID()],
    );
    await app.db.query(
      `INSERT INTO data_tables(id,definition) VALUES('bench_history','{}')`,
    );
    const before = (
      await app.db.query(
        'SELECT value::text FROM collection_change_clock WHERE id=1',
      )
    ).rows[0].value;
    const updates: unknown[] = [];
    const result = await seedBenchmarkHistory(
      app.db,
      { items: 5, runs: 3, rows: 7 },
      templateId,
      new AbortController().signal,
      (p) => updates.push(p),
    );
    assert.deepEqual(result.counts, { items: 5, runs: 3, rows: 7 });
    assert.deepEqual(updates.at(-1), { items: 5, runs: 3, rows: 7 });
    assert.equal(
      (
        await app.db.query(
          'SELECT value::text FROM collection_change_clock WHERE id=1',
        )
      ).rows[0].value,
      before,
    );
    assert.equal(
      (
        await app.db.query(
          "SELECT content FROM collected_items WHERE external_id='item-0'",
        )
      ).rows[0].content,
      'current live body',
    );
    assert.equal(
      (
        await app.db.query(
          'SELECT count(*)::int AS n FROM processing_runs WHERE id::text NOT LIKE $1',
          [historyRunPrefix + '%'],
        )
      ).rows[0].n,
      1,
    );
    await assert.rejects(
      seedBenchmarkHistory(
        app.db,
        { items: 0, runs: 0, rows: 0 },
        randomUUID(),
        new AbortController().signal,
        () => {},
      ),
      /BENCH_HISTORY_TEMPLATE_MISSING/,
    );
  } finally {
    await app.db.close();
  }
});

test('benchmark report summaries retain sample boundaries and stable snapshot identity', () => {
  assert.equal(percentile([], 0.95), null);
  assert.equal(percentile([5, 1, 9, 3], 0.5), 3);
  assert.equal(percentile([5, 1, 9, 3], 0.95), 9);
  assert.equal(
    snapshotDigest({ b: '2', a: '1' }),
    snapshotDigest({ a: '1', b: '2' }),
  );
  assert.notEqual(snapshotDigest({ a: '1' }), snapshotDigest({ a: '2' }));
});

test('benchmark snapshots exclude nested local state and environment files before reading them', () => {
  for (const path of [
    '.env',
    'apps/web/.env.production',
    'apps/server/.envrc',
    'packages/runtime/node_modules/private.json',
    'apps/server/data/cookies.json',
    'apps/web/test-results/trace.zip',
    'packages/runtime/.cache/state.json',
  ])
    assert.equal(isBenchmarkSourcePath(path), false, path);
  for (const path of [
    'apps/server/src/tasks/data.ts',
    'packages/runtime/src/contracts.ts',
    'apps/server/tests/fixtures/ai-tools.json',
  ])
    assert.equal(isBenchmarkSourcePath(path), true, path);
});

test('manual history template accepts explicit input after pruning but measured runs always use their claimed event', async () => {
  const workflow=benchmarkWorkflow([randomUUID()],20*1024);
  const prepared=await compile(workflow.nodes[0].code,taskContract);
  const selected=randomUUID();
  const claimed=randomUUID();
  for(const event of [null,{changes:[{itemId:claimed}]}]){
    const expected=event?claimed:selected;
    const result=await fixtureExecute({
      prepared,input:{input:[{itemId:selected}],event},
      contextFactory:'(input,call)=>({...input,tools:{call:(name,arg)=>call(name,[arg])}})',
      capabilities:{items_get:async(args)=>{
        assert.deepEqual(args,[{id:expected}]);
        return {item:{id:expected,sourceId:'fixture',content:'Full body'}};
      }},
    });
    assert.deepEqual(result,[{itemId:expected,sourceId:'fixture',content:'Full body'}]);
  }
});
