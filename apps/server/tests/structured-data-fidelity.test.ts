import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';
import { createTableService } from '../src/tables/service.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import type { LlmClient } from '../src/ai/llm/client.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

const value = {
  token: 42,
  secret: false,
  cookies: ['public-topic'],
  note: 'Bearer bonds are debt securities.',
};
const schema = {
  type: 'object',
  properties: {
    token: { type: 'number' },
    secret: { type: 'boolean' },
    cookies: { type: 'array', items: { type: 'string' } },
    note: { type: 'string' },
  },
  required: Object.keys(value),
  additionalProperties: false,
};

async function taskFixture() {
  const app = await setup();
  let modelCalls = 0;
  const llm: LlmClient = {
    chat: async () => {
      modelCalls++;
      throw new Error('No inference in this fixture');
    },
  };
  const settings = createLlmSettings(app.settingsStore, llm);
  await settings.update({
    enabled: true,
    endpoint: 'https://model.fixture.example',
    model: 'fixture',
  });
  let tools: ReturnType<typeof createPlatformTools>;
  const tasks = createTaskService({
    store: createTaskStore(app.db),
    execute: fixtureExecute,
    settings,
    llm,
    tools: () => tools,
  });
  tools = createPlatformTools({ tasks } as PlatformServices);
  return {
    tasks,
    modelCalls: () => modelCalls,
    close: async () => {
      await tasks.close();
      await app.db.close();
    },
  };
}

for (const method of ['put', 'apply', 'commit'] as const) {
  test(`structured business data satisfies its declared schema through ${method}`, async () => {
    const { db } = await setup();
    const tables = createTableService(db);
    try {
      await tables.save({
        id: 'business_data',
        title: 'Public measurements',
        schema,
      });
      if (method === 'put') await tables.putRow('business_data', 'one', value);
      else if (method === 'apply')
        await tables.applyRows('business_data', [
          { operation: 'put', key: 'one', value },
        ]);
      else
        await tables.commitRows({
          batches: [
            {
              tableId: 'business_data',
              operations: [{ operation: 'put', key: 'one', value }],
            },
          ],
        });
      assert.deepEqual(
        (await tables.getRow('business_data', 'one'))!.value,
        value,
      );
    } finally {
      await db.close();
    }
  });
}

test('ordinary labels and prose are stored verbatim rather than silently treated as credentials', async () => {
  const { db } = await setup();
  const tables = createTableService(db);
  const publicRecord = { token: 'public-symbol', note: value.note };
  try {
    await tables.save({
      id: 'public_labels',
      title: 'Public labels',
      schema: {
        type: 'object',
        properties: { token: { type: 'string' }, note: { type: 'string' } },
        required: ['token', 'note'],
        additionalProperties: false,
      },
    });
    await tables.putRow('public_labels', 'one', publicRecord);
    assert.deepEqual(
      (await tables.getRow('public_labels', 'one'))!.value,
      publicRecord,
    );
  } finally {
    await db.close();
  }
});

test(
  'task input, output, persistent data and results preserve the same ordinary JSON',
  { timeout: 20_000 },
  async () => {
    const app = await taskFixture();
    const { tasks } = app;
    try {
      const saved = await tasks.save({
        name: 'Ordinary data round trip',
        input: value,
        inputSchema: schema,
        nodes: [
          {
            id: 'record',
            name: 'Record',
            outputSchema: schema,
            code: `import type {TaskContext,Json} from '@omniweaver/task';
          export default async function(ctx:TaskContext):Promise<Json> {
            await ctx.data.put('public_data','one',{title:'Public measurements',value:ctx.input,text:'Bearer bonds are debt securities.'});
            await ctx.results.save('report','Public measurements',ctx.input);
            return ctx.input;
          }`,
          },
        ],
      });
      const started = await tasks.start(saved.taskId, {
        revision: saved.revision,
        requestId: randomUUID(),
      });
      let state = await tasks.getRun(started.runId);
      while (state.run.status === 'running') {
        await new Promise((resolve) => setTimeout(resolve, 5));
        state = await tasks.getRun(started.runId);
      }
      assert.equal(
        state.run.status,
        'succeeded',
        state.run.errorCode ?? undefined,
      );
      assert.deepEqual(state.run.input, value);
      assert.deepEqual(state.run.steps[0].output, value);
      const data = await tasks.dataGet(saved.taskId, 'public_data', 'one');
      assert.ok(data);
      assert.deepEqual(data.value, value);
      assert.deepEqual(
        (
          await tasks.dataList({
            taskId: saved.taskId,
            dataset: 'public_data',
            query: value.note,
          })
        ).items.map(({ key }) => key),
        ['one'],
      );
      assert.deepEqual(state.results[0].content, value);
      assert.equal(app.modelCalls(), 0);
    } finally {
      await app.close();
    }
  },
);

test('distinct ordinary inputs cannot collapse into the same task request identity', async () => {
  const app = await taskFixture();
  try {
    const saved = await app.tasks.save({
      name: 'Input identity',
      nodes: [
        {
          id: 'read',
          name: 'Read',
          code: "import type {TaskContext,Json} from '@omniweaver/task'; export default async (ctx:TaskContext):Promise<Json> => ctx.input;",
        },
      ],
    });
    const requestId = randomUUID();
    const first = await app.tasks.start(saved.taskId, {
      revision: saved.revision,
      requestId,
      input: { token: 42 },
    });
    await assert.rejects(
      app.tasks.start(saved.taskId, {
        revision: saved.revision,
        requestId,
        input: { token: '[redacted]' },
      }),
      { code: 'INPUT_CONFLICT' },
    );
    await assert.rejects(
      app.tasks.start(saved.taskId, {
        revision: saved.revision,
        requestId,
        input: { token: 43 },
      }),
      { code: 'INPUT_CONFLICT' },
    );
    assert.equal(
      (
        await app.tasks.start(saved.taskId, {
          revision: saved.revision,
          requestId,
          input: { token: 42 },
        })
      ).runId,
      first.runId,
    );
  } finally {
    await app.close();
  }
});

test('model cache identity fences old transformed data and remains stable across new registries', async () => {
  const services = {
    modelCacheSecret: 'known-fixture-cache-key',
    llmSettings: {
      getPrivate: async () => ({
        enabled: true,
        endpoint: 'https://model.fixture.example/v1',
        model: 'fixture',
        protocol: 'chat-completions',
        headers: {},
        apiKey: '',
        useProxy: false,
        proxyUrl: null,
        contextTokens: 32000,
      }),
    },
    settings: { get: async () => undefined },
  } as unknown as PlatformServices;
  // Recorded through the previous real registry with exactly the fixture above.
  const legacy =
    '688b1af52aa110faf4d19e11e9bab405e258ba1dc76879cc78247cb39567dbd1';
  // opaque-json-v1 still applied diagnostic heuristics to task model text.
  const priorModelText =
    '5d4bd182a57ceed43e7e5d1e4301c206efa80d77ec04ef6afce5123bda168b2f';
  const oldCache = new Map([
    [legacy, { text: '{"token":"[redacted]"}' }],
    [priorModelText, { text: 'Bearer [redacted] are debt securities.' }],
  ]);
  const read = () =>
    createPlatformTools(services).invoke(
      'settings_model_context',
      {},
    ) as Promise<{ fingerprint: string; model: string }>;
  const current = await read();
  assert.equal(current.model, 'fixture');
  assert.equal(oldCache.get(current.fingerprint), undefined);
  assert.equal((await read()).fingerprint, current.fingerprint);
  assert.doesNotMatch(
    JSON.stringify(current),
    /known-fixture-cache-key|model\.fixture\.example/,
  );
});
