import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService, type TaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createTableService } from '../src/tables/service.ts';
import { taskDefinitionSchema } from '../src/tasks/contracts.ts';
import {
  createPlatformTools,
  type OmniToolRegistry,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

const code = 'export default async()=>null;';

async function fixture(t: TestContext) {
  const app = await setup();
  let tasks: TaskService | undefined;
  t.after(async () => {
    await tasks?.close();
    await app.db.close();
  });
  const store = createTaskStore(app.db),
    tables = createTableService(app.db);
  const llm = { chat: async () => ({ model: 'fixture', content: 'unused' }) };
  let tools: OmniToolRegistry;
  tasks = createTaskService({
    store,
    llm,
    settings: createLlmSettings(app.settingsStore, llm),
    tools: () => tools,
  });
  tools = createPlatformTools({ tasks, tables } as PlatformServices);
  const definition = {
    id: 'publisher_case',
    title: 'Publisher casing fixture',
    schema: {
      type: 'object',
      properties: { value: { type: 'boolean' } },
      required: ['value'],
    },
  };
  const first = await tables.save(definition);
  const producerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const stored = await store.save(
    producerId,
    taskDefinitionSchema.parse({
      name: 'Publisher fixture',
      enabled: true,
      nodes: [
        {
          id: 'write',
          name: 'Write',
          tools: ['table_rows_put', 'table_rows_apply', 'table_rows_delete'],
          tables: [{ id: definition.id, access: 'write' }],
          code,
        },
      ],
    }),
  );
  assert.ok(stored);
  const producer = {
    taskId: stored.id,
    task: stored,
    revision: stored.revision,
  };
  const bound = await tables.save(
    { ...definition, publisherTaskId: producerId },
    first.revision,
  );
  // Earlier public schemas accepted this valid casing; identity is unchanged.
  await app.db.query(
    "UPDATE data_tables SET definition=jsonb_set(definition,'{publisherTaskId}',to_jsonb($2::text)) WHERE id=$1",
    [definition.id, producerId.toUpperCase()],
  );
  return { ...app, tasks, store, tables, producer, definition, bound };
}

test('persisted publisher identity is canonical in single and directory reads', async (t) => {
  const h = await fixture(t);
  assert.equal(
    (await h.tables.get(h.definition.id)).publisherTaskId,
    h.producer.taskId,
  );
  assert.equal((await h.tables.list())[0].publisherTaskId, h.producer.taskId);
});

test('persisted publisher identity preserves exact write rights and business values', async (t) => {
  const h = await fixture(t);
  await h.tables.putRow(
    h.definition.id,
    'CaseSensitiveKey',
    { value: true },
    h.producer.taskId,
  );
  await h.tables.applyRows(
    h.definition.id,
    [{ operation: 'put', key: 'another', value: { value: false } }],
    h.producer.taskId,
  );
  const record = await h.tables.getRow(h.definition.id, 'CaseSensitiveKey');
  assert.equal(record?.key, 'CaseSensitiveKey');
  assert.deepEqual(record?.value, { value: true });
  await assert.rejects(
    h.tables.putRow(
      h.definition.id,
      'foreign',
      { value: true },
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ),
    { code: 'TABLE_PUBLISHER_REQUIRED' },
  );
  await h.tables.deleteRow(h.definition.id, 'another', h.producer.taskId);
});

test('persisted publisher reference prevents producer retirement until explicitly detached', async (t) => {
  const h = await fixture(t);
  await assert.rejects(h.tasks.delete(h.producer.taskId, h.producer.revision), {
    code: 'TABLE_UPSTREAM_UNAVAILABLE',
  });
  assert.ok(await h.store.get(h.producer.taskId));
  await h.tables.save(h.definition, h.bound.revision);
  await h.tasks.delete(h.producer.taskId, h.producer.revision);
  assert.equal(await h.store.get(h.producer.taskId), undefined);
  assert.equal(
    (await h.tables.get(h.definition.id)).publisherTaskId,
    undefined,
  );
});

test('persisted publisher identity resolves subscriber validation and upstream lifecycle', async (t) => {
  const h = await fixture(t);
  const consumer = await h.tasks.save({
    name: 'Subscriber fixture',
    enabled: true,
    onTable: { tableId: h.definition.id },
    nodes: [{ id: 'read', name: 'Read', code }],
  });
  await assert.rejects(
    h.tasks.save(
      { ...h.producer.task.definition, enabled: false },
      h.producer.taskId,
      h.producer.revision,
    ),
    { code: 'TABLE_UPSTREAM_UNAVAILABLE' },
  );
  assert.equal(
    (await h.tasks.get(h.producer.taskId)).task.definition.enabled,
    true,
  );
  await h.tasks.save(
    { ...consumer.task.definition, enabled: false },
    consumer.taskId,
    consumer.revision,
  );
  await h.tasks.save(
    { ...h.producer.task.definition, enabled: false },
    h.producer.taskId,
    h.producer.revision,
  );
});
