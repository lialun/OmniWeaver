import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createTableService } from '../src/tables/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { setup } from './helpers.ts';

async function fixture(t: TestContext) {
  const app = await setup();
  const directory = await mkdtemp(join(tmpdir(), 'ow-releases-'));
  const store = createTaskStore(app.db);
  const tables = createTableService(app.db);
  const llm = {
    chat: async () => {
      throw Error('Unexpected model');
    },
  };
  const tools = createPlatformTools({ tables } as PlatformServices);
  const flags = { collection: true };
  const create = () =>
    createTaskService({
      store,
      releaseDirectory: directory,
      execute: fixtureExecute,
      settings: createLlmSettings(app.settingsStore, llm),
      llm,
      tools: () => tools,
      collectionEnabled: () => flags.collection,
    });
  const tasks = create();
  t.after(async () => {
    await tasks.close();
    await app.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const payload = JSON.parse(
    await readFile(
      new URL('../../../examples/estimate.application.json', import.meta.url),
      'utf8',
    ),
  );
  return { directory, store, tables, flags, create, tasks, payload };
}

test('table-triggered browser source grants require collection for discovery, recovery and scheduling', async (t) => {
  const { store, tables, flags, create, tasks, payload } = await fixture(t);
  await tables.save({
    id: 'input_rows',
    title: 'Input',
    schema: { type: 'object' },
  });
  const definition = payload.definition;
  definition.enabled = true;
  definition.onTable = { tableId: 'input_rows', batchSize: 1 };
  const sourceId = randomUUID();
  definition.nodes[0].tools = ['browser_session_open'];
  definition.nodes[0].browserSourceIds = [sourceId];
  const { taskId } = await tasks.save(definition);
  await tables.putRow('input_rows', 'new', { sourceId });
  const [item] = tasks.publications();
  assert.equal(item.taskId, taskId);
  flags.collection = false;
  assert.deepEqual(tasks.publications(), []);
  for (const fast of [true, false])
    assert.deepEqual(await store.due(fast, false), []);
  const restored = create();
  t.after(() => restored.close());
  await restored.recover();
  assert.deepEqual(restored.publications(), []);
  const [held] = restored.publications(true);
  assert.deepEqual(held.unavailableDependencies, ['collection']);
  assert.ok(!JSON.stringify(held).includes(sourceId));
  await restored.changePublication({
    action: 'pause',
    name: item.name,
    release: item.release,
  });
  const resume = {
    action: 'resume',
    name: item.name,
    release: restored.publications(true)[0].release,
  };
  await assert.rejects(restored.changePublication(resume), {
    code: 'APPLICATION_DISABLED',
  });
  flags.collection = true;
  await restored.changePublication(resume);
  assert.equal((await store.due(true, true))[0]?.id, taskId);
});

test('release pages compare against the installed original and flag occupied unowned names', async (t) => {
  const { tasks, payload, directory } = await fixture(t);
  const { review } = await tasks.reviewPackage({ package: payload });
  const saved = await tasks.installPackage({ package: payload, review });
  const [active] = tasks.publications(true);
  const custom = structuredClone(payload.definition);
  custom.service.version = '3.0.0';
  custom.service.paused = true;
  await tasks.save(custom, saved.taskId, active.revision);
  payload.definition.service.version = '2.0.0';
  await writeFile(
    join(directory, 'workflow.biz_estimate.json'),
    JSON.stringify(payload),
  );
  const unrelated = structuredClone(payload);
  unrelated.definition.service.name = 'biz_unrelated';
  await tasks.save(unrelated.definition);
  await writeFile(
    join(directory, 'workflow.biz_unrelated.json'),
    JSON.stringify(unrelated),
  );
  const first = await tasks.listReleases({ limit: 1 });
  assert.equal(first.nextOffset, 1);
  assert.equal(first.items[0].installedVersion, '1.0.0');
  assert.equal(first.items[0].status, 'update');
  assert.equal(
    (await tasks.reviewPackage({ package: payload })).update?.customized,
    true,
  );
  const second = await tasks.listReleases({
    limit: 1,
    offset: first.nextOffset,
  });
  assert.equal(second.nextOffset, null);
  assert.equal(second.items[0].status, 'conflict');
  assert.equal(second.items[0].installedVersion, null);
  await assert.rejects(tasks.reviewPackage({ package: unrelated }), {
    code: 'TASK_SERVICE_CONFLICT',
  });
});
