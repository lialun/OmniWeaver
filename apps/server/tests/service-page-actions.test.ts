import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { taskDefinitionSchema } from '../src/tasks/contracts.ts';
import { validateService } from '../src/tasks/services.ts';

const buttons = (action: string) =>
  `<button data-topic-service="biz_stock">Stock</button><button data-topic-service="${action}">Adjust</button>`;
const member = (name: string, version = '1.0.0') => ({
  name,
  service: { name, version, description: 'Inventory', outputNode: 'result' },
  inputSchema: {
    type: 'object',
    properties: { sourceId: { type: 'string' } },
    required: ['sourceId'],
  },
  nodes: [
    {
      id: 'result',
      name: 'Result',
      code: 'export default ()=>({})',
      outputSchema: { type: 'object' },
    },
  ],
});
function bundle(version = '1.0.0', action = 'biz_update') {
  const dashboard = member('biz_stock', version);
  return {
    format: 'omniweaver.bundle/1',
    key: 'stock_ops',
    title: 'Stock',
    version,
    workflows: [
      {
        ...dashboard,
        service: {
          ...dashboard.service,
          target: 'workspace',
          page: { actions: [action], views: [], html: buttons(action) },
        },
      },
      member('biz_update', version),
    ],
  };
}
const invalid = { code: 'TASK_SERVICE_INVALID' };

test('a workspace page may open its own action and only explicitly declared sibling buttons', () => {
  const page = bundle().workflows[0];
  const change = (actions: string[], html = buttons('biz_update')) => ({
    ...page,
    service: {
      ...page.service,
      target: 'workspace',
      page: { views: [], actions, html },
    },
  });
  assert.doesNotThrow(() => validateService(taskDefinitionSchema.parse(page)));
  for (const actions of [
    ['biz_bad-name'],
    ['biz_other', 'biz_other'],
    Array.from({ length: 16 }, (_, i) => 'biz_update_' + i),
  ])
    assert.equal(
      taskDefinitionSchema.safeParse(change(actions)).success,
      false,
    );
  for (const trial of [
    change([]),
    change(['biz_update', 'biz_stock']),
    change(['biz_update'], '<span data-topic-service="biz_update"></span>'),
    change(['biz_update'], buttons('biz_other')),
  ])
    assert.throws(
      () => validateService(taskDefinitionSchema.parse(trial)),
      invalid,
    );
});

test('bundle review rejects foreign and source actions, checks both sides of a merge and rechecks retained bindings', async (t) => {
  const { db, settingsStore } = await setup();
  const store = createTaskStore(db);
  const llm = {
    chat: async () => {
      throw Error('unexpected model');
    },
  };
  const tools = createPlatformTools({} as PlatformServices);
  const tasks = createTaskService({
    store,
    execute: fixtureExecute,
    settings: createLlmSettings(settingsStore, llm),
    llm,
    tools: () => tools,
  });
  t.after(async () => {
    await tasks.close();
    await db.close();
  });
  const payload = bundle();
  await tasks.save(member('biz_foreign'));
  await assert.rejects(
    tasks.reviewBundle({ package: bundle('1.0.0', 'biz_foreign') }),
    invalid,
  );
  const sourced = bundle();
  Object.assign(sourced.workflows[1].service, { target: 'source' });
  await assert.rejects(tasks.reviewBundle({ package: sourced }), invalid);
  const { review } = await tasks.reviewBundle({ package: payload });
  const installed = await tasks.installBundle({ package: payload, review });
  const owner = installed.members.find((item) => item.name === 'biz_stock')!;
  const task = await store.get(owner.taskId);
  await tasks.save(
    { ...task!.definition, name: 'Custom stock' },
    task!.id,
    task!.revision,
  );
  const next = bundle('1.1.0');
  const foreign = bundle('1.1.0', 'biz_foreign');
  const merged = { biz_stock: next.workflows[0] };
  await assert.rejects(
    tasks.reviewBundle({ package: foreign, merged }),
    invalid,
  );
  await assert.rejects(
    tasks.reviewBundle({
      package: next,
      merged: { biz_stock: foreign.workflows[0] },
    }),
    invalid,
  );
  await tasks.reviewBundle({ package: next, merged });
  const [current] = (await tasks.listBundles({ key: payload.key })).items;
  await tasks.changeBundle({
    key: payload.key,
    release: current.release,
    action: 'withdraw',
  });
  const restore = await tasks.reviewBundle({ package: payload });
  assert.ok(restore.restoring);
  // Simulate a retained older installation with a now-incompatible service target.
  await db.query(
    `UPDATE application_packages SET manifest=jsonb_set(manifest,'{withdrawn,services,biz_update,target}','"source"') WHERE id=$1`,
    ['withdrawn:' + payload.key],
  );
  await assert.rejects(tasks.reviewBundle({ package: payload }), invalid);
  await assert.rejects(
    tasks.installBundle({ package: payload, review: restore.review }),
    invalid,
  );
});
