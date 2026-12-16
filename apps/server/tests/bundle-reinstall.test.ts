import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';
import { createTableService } from '../src/tables/service.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

async function fixture(t: TestContext, unbound = false) {
  const payload = JSON.parse(
    await readFile(
      new URL('../../../examples/inventory.bundle.json', import.meta.url),
      'utf8',
    ),
  );
  if (unbound) {
    payload.tables.push({
      id: 'optional_details',
      title: '商品库存',
      schema: { type: 'object' },
    });
  }
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const tables = createTableService(db);
  const store = createTaskStore(db);
  const llm = {
    async chat(): Promise<never> {
      throw Error('No model expected');
    },
  };
  const tools = createPlatformTools({ tables } as PlatformServices);
  const open = async () => {
    const tasks = createTaskService({
      store,
      execute: fixtureExecute,
      settingsStore,
      settings: createLlmSettings(settingsStore, llm),
      llm,
      tools: () => tools,
    });
    await tasks.recover();
    t.after(() => tasks.close());
    return tasks;
  };
  const tasks = await open();
  const { review } = await tasks.reviewBundle({ package: payload });
  const first = await tasks.installBundle({ package: payload, review });
  const key = payload.key,
    id = payload.tables[unbound ? 1 : 0].id;
  const withdraw = async () => {
    const current = (await tasks.listBundles({ key })).items[0];
    await tasks.changeBundle({
      key,
      release: current.release,
      action: 'withdraw',
    });
  };
  return { db, store, tables, tasks, first, open, key, id, payload, withdraw };
}
test('withdrawn bundle restores only its exact baseline after restart, preserving rows, local edits and task IDs', async (t) => {
  const { db, store, tasks, tables, first, open, key, id, payload, withdraw } =
    await fixture(t);
  const publisher = first.members.find((m) => m.name === 'biz_set_stock')!;
  const task = (await store.get(publisher.taskId))!;
  await tasks.save(
    {
      ...task.definition,
      name: '定制登记',
      service: { ...task.definition.service, description: '本地说明' },
    },
    task.id,
    task.revision,
  );
  const { revision, ...table } = await tables.get(id);
  await tables.save({ ...table, title: '本地库存' }, revision);
  const current = (await tasks.listBundles({ key })).items[0];
  await tasks.changeBundle({ key, release: current.release, action: 'resume' });
  const service = tasks
    .publications()
    .find((item) => item.name === publisher.name)!;
  const receipt = await tasks.callService(service.name, {
    release: service.release,
    requestId: randomUUID(),
    input: { sku: 'x', quantity: 4 },
    waitMs: 10000,
  });
  assert.equal(receipt.status, 'succeeded');
  await withdraw();
  const restarted = await open();
  const changed = structuredClone(payload);
  changed.workflows[0].nodes[0].code += '\n// changed';
  await assert.rejects(restarted.reviewBundle({ package: changed }));
  const renamed = structuredClone(payload);
  renamed.key = 'another';
  await assert.rejects(restarted.reviewBundle({ package: renamed }), {
    code: 'TABLE_IN_USE',
  });
  const {
    review,
    members,
    restoring,
    restoredWorkflows,
    tables: reviewedTables,
  } = await restarted.reviewBundle({
    package: payload,
  });
  assert.equal(restoring, true);
  const local = restoredWorkflows?.find(
    (item) => item.service?.name === publisher.name,
  );
  assert.equal(local?.name, '定制登记');
  assert.equal(local?.service?.description, '本地说明');
  assert.equal(local?.enabled, false);
  assert.equal(local?.service?.paused, true);
  assert.equal(reviewedTables[0].definition.title, '本地库存');
  assert.deepEqual(
    members.filter((item) => item.customized).map((item) => item.name),
    [publisher.name],
  );
  const restored = await restarted.installBundle({ package: payload, review });
  assert.equal(restored.paused, true);
  assert.deepEqual(
    restored.members.map((m) => m.taskId),
    first.members.map((m) => m.taskId),
  );
  assert.equal(restarted.publications().length, 0);
  const kept = (await store.get(task.id))!;
  assert.equal(kept.definition.enabled, false);
  assert.equal(kept.definition.name, '定制登记');
  assert.equal(kept.definition.service?.description, '本地说明');
  assert.equal((await tables.get(id)).title, '本地库存');
  assert.deepEqual((await tables.getRow(id, 'x'))?.value, {
    sku: 'x',
    quantity: 4,
  });
  await restarted.changeBundle({
    key,
    release: restored.release,
    action: 'withdraw',
  });
  await assert.rejects(restarted.installBundle({ package: payload, review }));
  assert.equal(
    (
      await db.query(
        "SELECT id FROM application_packages WHERE id LIKE 'withdrawn:%'",
      )
    ).rows.length,
    1,
  );
});
for (const mutation of ['edit', 'delete', 'recreate', 'collision'])
  test(
    'a withdrawn bundle cannot reclaim a changed resource: ' + mutation,
    async (t) => {
      const { store, tasks, tables, first, id, payload, withdraw } =
        await fixture(t, true);
      await withdraw();
      const { review } = await tasks.reviewBundle({ package: payload });
      const task = (await store.get(first.members[0].taskId))!;
      if (mutation === 'edit')
        await tasks.save(
          { ...task.definition, name: 'local' },
          task.id,
          task.revision,
        );
      if (mutation === 'delete') await tasks.delete(task.id, task.revision);
      if (mutation === 'recreate') {
        const { revision, ...table } = await tables.get(id);
        await tables.delete(id, revision);
        await tables.save(table);
      }
      if (mutation === 'collision') await tasks.save(payload.workflows[0]);
      await assert.rejects(tasks.installBundle({ package: payload, review }));
      assert.deepEqual((await tasks.listBundles({})).items, []);
      assert.equal((await tables.get(id)).title, '商品库存');
    },
  );
