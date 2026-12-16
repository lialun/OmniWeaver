import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createTableService } from '../src/tables/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

async function fixture(t: TestContext) {
  const app = await setup();
  const tables = createTableService(app.db);
  const llm = {
    chat: async () => {
      throw new Error('No model needed for table reads');
    },
  };
  let tools: ReturnType<typeof createPlatformTools>;
  const tasks = createTaskService({
    store: createTaskStore(app.db),
    execute: fixtureExecute,
    llm,
    settings: createLlmSettings(app.settingsStore, llm),
    tools: () => tools,
  });
  tools = createPlatformTools({ tasks, tables } as PlatformServices);
  t.after(async () => {
    await tasks.close();
    await app.db.close();
  });
  for (const id of ['declared_reads', 'other_reads'])
    await tables.save({ id, title: id, schema: { type: 'object' } });
  await tables.putRow('declared_reads', 'alpha', {
    title: 'Alpha battery report',
    units: 0,
    embeddingSpace: 'a'.repeat(64),
    embedding: [1, 0],
  });
  await tables.putRow('declared_reads', 'beta', {
    title: 'Beta report',
    units: 12,
    embeddingSpace: 'a'.repeat(64),
    embedding: [0, 1],
  });
  const definition = (name: string, input: unknown) => ({
    name: 'Declared table reader',
    dataFlow: { inputs: ['declared_reads'] },
    nodes: [
      {
        id: 'read',
        name: 'Read',
        tools: [name],
        tables: [{ id: 'declared_reads', access: 'read' }],
        code: `import type {TaskContext,Json} from '@omniweaver/task';
        export default async(ctx:TaskContext):Promise<Json> => {
          return await ctx.tools.call(${JSON.stringify(name)},${JSON.stringify(input)});
        }`,
      },
    ],
  });
  async function run(input: unknown) {
    const saved = await tasks.save(input);
    const started = await tasks.start(saved.taskId, {
      revision: saved.revision,
      requestId: randomUUID(),
    });
    for (let i = 0; i < 2000; i++) {
      const detail = await tasks.getRun(started.runId);
      if (detail.run.status !== 'running') return detail;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Table reader did not settle');
  }
  return { ...app, tasks, tables, definition, run };
}

test('declared table inputs accept each granted aggregate and retrieval tool through execution', async (t) => {
  const h = await fixture(t);
  const cases = [
    {
      name:'table_rows_aggregate',
      input:{tableId:'declared_reads',fields:['units']},
      expected:{total:2,totalGroups:1,nextOffset:null,items:[{group:null,count:2,fields:{units:{count:2,sum:12,avg:6,min:0,max:12}}}]},
    },
    {
      name: 'table_rows_counts',
      input: { tableId: 'declared_reads', fields: ['title'] },
      expected: { total: 2, distinct: { title: 2 } },
    },
    {
      name: 'table_rows_text_search',
      input: {
        tableId: 'declared_reads',
        fields: ['title'],
        groups: [['alpha']],
        select: ['title'],
      },
      expected: {
        items: [
          { key: 'alpha', score: 1, fields: { title: 'Alpha battery report' } },
        ],
      },
    },
    {
      name: 'table_rows_vector_search',
      input: {
        tableId: 'declared_reads',
        space: 'a'.repeat(64),
        vector: [1, 0],
      },
      expected: {
        items: [
          { key: 'alpha', score: 1 },
          { key: 'beta', score: 0 },
        ],
        compared: 2,
        truncated: false,
      },
    },
  ];
  for (const { name, input, expected } of cases)
    await t.test(name, async () => {
      const detail = await h.run(h.definition(name, input));
      assert.equal(detail.run.status, 'succeeded');
      assert.deepEqual(detail.run.steps[0].output, expected);
      assert.equal(detail.run.steps[0].events.length, 1);
      assert.equal(detail.run.steps[0].events[0].name, name);
    });
  assert.equal(
    (await h.tables.rows({ tableId: 'declared_reads' })).items.length,
    2,
  );
});

test('table input declarations retain tool, table and read-only runtime boundaries', async (t) => {
  const h = await fixture(t);
  const counts = { tableId: 'declared_reads', fields: ['title'] };
  const definition = h.definition('table_rows_counts', counts);
  for (const nodes of [
    [{ ...definition.nodes[0], tables: [] }],
    [
      {
        ...definition.nodes[0],
        tools: ['table_rows_put'],
        tables: [{ id: 'declared_reads', access: 'write' }],
      },
    ],
  ]) {
    const validation = await h.tasks.validate({ ...definition, nodes });
    assert.equal(validation.valid, false);
    if (!validation.valid)
      assert.equal(validation.errorCode, 'TASK_RESOURCE_DENIED');
  }
  for (const [name, input] of [
    ['table_rows_counts', { ...counts, tableId: 'other_reads' }],
    ['table_rows_aggregate', { tableId:'other_reads',fields:['units'] }],
    [
      'table_rows_put',
      {
        tableId: 'declared_reads',
        key: 'forbidden',
        value: { title: 'Forbidden' },
      },
    ],
  ] as const) {
    const attempted = h.definition(name, input);
    attempted.nodes[0].tools = [...new Set(['table_rows_counts', name])];
    const detail = await h.run(attempted);
    assert.equal(detail.run.status, 'failed');
    assert.equal(detail.run.steps[0].errorCode, 'TASK_RESOURCE_DENIED');
  }
  assert.equal(await h.tables.getRow('declared_reads', 'forbidden'), null);
});
