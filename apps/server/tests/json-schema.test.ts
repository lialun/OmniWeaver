import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { compileJsonSchema } from '../src/tasks/json-schema.ts';
import { createTableService } from '../src/tables/service.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createPlatformTools } from '../src/ai/tools/index.ts';
import type { PlatformServices } from '../src/ai/tools/index.ts';
import { setup } from './helpers.ts';

const conformance = JSON.parse(
  await readFile(
    new URL('./fixtures/json-schema-validation.json', import.meta.url),
    'utf8',
  ),
) as {
  cases: Array<{
    file: string;
    description: string;
    schema: unknown;
    tests: Array<{ data: unknown; valid: boolean }>;
  }>;
};

test('bounded JSON Schema vocabulary follows the pinned specification cases without changing data', async (t) => {
  for (const group of conformance.cases)
    await t.test(`${group.file}: ${group.description}`, () => {
      const schema = compileJsonSchema(group.schema);
      const original = JSON.stringify(group.tests);
      assert.deepEqual(
        group.tests.map(({ data }) => schema.safeParse(data).success),
        group.tests.map(({ valid }) => valid),
      );
      assert.equal(JSON.stringify(group.tests), original);
    });
});

test('exact decimal constraints and schema snapshots retain the existing numeric and JSON contracts', () => {
  const repeatedEnum = compileJsonSchema({ enum: [1, 1] });
  assert.equal(repeatedEnum.safeParse(1).success, true);
  assert.equal(repeatedEnum.safeParse(2).success, false);
  const number = compileJsonSchema({ type: 'number', multipleOf: 0.1 });
  assert.equal(number.safeParse(0.3).success, true);
  assert.equal(number.safeParse(0.30000000000001).success, false);
  assert.equal(
    compileJsonSchema({
      type: 'number',
      multipleOf: Number.MIN_VALUE,
    }).safeParse(Number.MIN_VALUE).success,
    true,
  );
  const source = {
    type: 'object',
    properties: { amount: { type: 'number', minimum: 5 } },
  };
  const first = compileJsonSchema(source);
  source.properties.amount.minimum = 1;
  assert.equal(first.safeParse({ amount: 3 }).success, false);
  assert.equal(
    compileJsonSchema(source).safeParse({ amount: 3 }).success,
    true,
  );
  assert.equal(
    number.safeParse('0.3').success,
    false,
    'validation cannot coerce a string',
  );
  assert.equal(
    compileJsonSchema({ type: 'object', required: ['constructor'] }).safeParse(
      {},
    ).success,
    false,
  );
  assert.equal(
    compileJsonSchema({ type: 'object', required: ['constructor'] }).safeParse(
      JSON.parse('{"constructor":7}'),
    ).success,
    true,
  );
  for (const schema of [
    { type: 'string', pattern: '.*' },
    { $ref: 'https://example.com/schema' },
    { type: 'string', format: 'email' },
  ])
    assert.throws(() => compileJsonSchema(schema), {
      code: 'DATA_SCHEMA_INVALID',
    });
});

test('large unique object arrays use bounded validation without losing structural equality', async () => {
  const source = `
    import {compileJsonSchema} from ${JSON.stringify(new URL('../src/tasks/json-schema.ts', import.meta.url).href)};
    const schema=compileJsonSchema({type:'array',uniqueItems:true});
    const values=Array.from({length:40000},(_,id)=>({id}));
    if(JSON.stringify(values).length>512*1024)throw Error('Fixture exceeds ordinary payload budget');
    console.log(JSON.stringify({valid:schema.safeParse(values).success,
      duplicate:schema.safeParse([{a:1,b:2},{b:2,a:1}]).success,count:values.length}));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '--eval', source],
    {
      timeout: 5000,
      maxBuffer: 64 * 1024,
    },
  );
  assert.deepEqual(JSON.parse(stdout), {
    valid: true,
    duplicate: false,
    count: 40000,
  });
});

test('table records enforce required keys and composed constraints before any batch commit', async () => {
  const app = await setup();
  const tables = createTableService(app.db);
  try {
    await tables.save({
      id: 'required_fixture',
      title: 'Required fixture',
      schema: { type: 'object', required: ['name'] },
    });
    await assert.rejects(tables.putRow('required_fixture', 'bad', {}), {
      code: 'DATA_ROW_INVALID',
    });
    await tables.putRow('required_fixture', 'good', {
      name: 'Example',
      token: 42,
    });
    assert.deepEqual((await tables.getRow('required_fixture', 'good'))?.value, {
      name: 'Example',
      token: 42,
    });
    await tables.save({
      id: 'composition_fixture',
      title: 'Composition fixture',
      schema: {
        type: 'object',
        properties: { amount: { allOf: [{ type: 'number' }, { minimum: 5 }] } },
      },
    });
    await assert.rejects(
      tables.applyRows('composition_fixture', [
        { operation: 'put', key: 'valid', value: { amount: 6 } },
        { operation: 'put', key: 'invalid', value: { amount: 3 } },
      ]),
      { code: 'DATA_ROW_INVALID' },
    );
    assert.equal(await tables.getRow('composition_fixture', 'valid'), null);
    await tables.putRow('composition_fixture', 'valid', { amount: 6 });
    assert.deepEqual(
      (await tables.getRow('composition_fixture', 'valid'))?.value,
      { amount: 6 },
    );
  } finally {
    await app.db.close();
  }
});

test('workflow input and output contracts stop invalid data before admission or dependent publication', async (t) => {
  const app = await setup();
  let modelCalls = 0;
  const llm = {
    chat: async () => {
      modelCalls++;
      throw Error('Fixture must not invoke a model');
    },
  };
  const settings = createLlmSettings(app.settingsStore, llm);
  let tools: ReturnType<typeof createPlatformTools>;
  const service = createTaskService({
    store: createTaskStore(app.db),
    execute: fixtureExecute,
    settings,
    llm,
    tools: () => tools,
  });
  tools = createPlatformTools({ tasks: service } as PlatformServices);
  try {
    await t.test('invalid input creates no run', async () => {
      const saved = await service.save({
        name: 'Input schema fixture',
        inputSchema: { type: 'object', required: ['name'] },
        nodes: [
          {
            id: 'read',
            name: 'Read',
            code: 'export default async () => null;',
          },
        ],
      });
      await assert.rejects(
        service.start(saved.taskId, {
          revision: saved.revision,
          requestId: randomUUID(),
          input: {},
        }),
        { code: 'TASK_INPUT_INVALID' },
      );
      assert.equal((await service.get(saved.taskId)).runs.length, 0);
    });
    await t.test(
      'invalid output cannot reach dependent publication',
      async () => {
        const output = await service.save({
          name: 'Output schema fixture',
          nodes: [
            {
              id: 'produce',
              name: 'Produce',
              outputSchema: { type: 'object', required: ['name'] },
              code: 'export default async () => ({});',
            },
            {
              id: 'publish',
              name: 'Publish',
              dependsOn: ['produce'],
              code: `import type {TaskContext} from '@omniweaver/task';
export default async (ctx:TaskContext) => { await ctx.results.save('invalid','Invalid publication',ctx.steps.produce); return null; };`,
            },
          ],
        });
        const started = await service.start(output.taskId, {
          revision: output.revision,
          requestId: randomUUID(),
        });
        let done = await service.getRun(started.runId);
        for (
          let attempt = 0;
          done.run.status === 'running' && attempt < 500;
          attempt++
        ) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          done = await service.getRun(started.runId);
        }
        assert.equal(done.run.status, 'failed');
        assert.equal(done.run.steps[0].errorCode, 'TASK_OUTPUT_INVALID');
        assert.notEqual(done.run.steps[1].status, 'succeeded');
        assert.deepEqual(done.results, []);
      },
    );
    assert.equal(modelCalls, 0);
  } finally {
    await service.close();
    await app.db.close();
  }
});
