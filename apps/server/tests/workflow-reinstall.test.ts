import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

async function fixture(t: TestContext) {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const store = createTaskStore(db);
  const llm = {
    async chat(): Promise<never> {
      throw Error('Unexpected model');
    },
  };
  const tools = createPlatformTools({} as PlatformServices);
  const open = async () => {
    const tasks = createTaskService({
      store,
      execute: fixtureExecute,
      llm,
      settingsStore,
      settings: createLlmSettings(settingsStore, llm),
      tools: () => tools,
    });
    await tasks.recover();
    t.after(() => tasks.close());
    return tasks;
  };
  const tasks = await open();
  const payload = JSON.parse(
    await readFile(
      new URL(
        '../../../examples/shop-summary.application.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  return { tasks, open, store, payload };
}
test('reinstall a single workflow with its identity, local definition, settings and prior receipts', async (t) => {
  const { tasks, open, store, payload } = await fixture(t);
  const { review } = await tasks.reviewPackage({ package: payload });
  const first = await tasks.installPackage({ package: payload, review });
  const { name, taskId } = first;
  await tasks.changePublication({
    name,
    release: first.release,
    action: 'resume',
  });
  const current = (await store.get(taskId))!;
  const definition = structuredClone(current.definition);
  definition.name = '本地销量';
  definition.service!.description = '本地说明';
  definition.nodes[0].code += '\n// Local customization';
  definition.appSettings![0].value = false;
  const saved = await tasks.save(definition, taskId, current.revision);
  const release = taskId + ':' + saved.revision;
  const requestId = randomUUID();
  const result = await tasks.callService(name, {
    release,
    requestId,
    input: { text: '东店，3' },
    waitMs: 10000,
  });
  assert.equal(result.status, 'succeeded');
  const withdraw = await tasks.changePublication({
    name,
    release,
    action: 'withdraw',
  });
  const next = await open();
  const changed = structuredClone(payload);
  changed.definition.nodes[0].code += '\n// Another file';
  await assert.rejects(next.reviewPackage({ package: changed }));
  await assert.rejects(next.installPackage({ package: payload, review }), {
    code: 'TASK_REVISION_CONFLICT',
  });
  const plan = await next.reviewPackage({ package: payload });
  assert.equal(plan.restoring, true);
  const ref = { kind: 'workflow', id: name };
  assert.equal((await next.reviewRestoration(ref)).review, plan.review);
  assert.equal((await next.listWithdrawn({})).items.length, 1);
  assert.equal(plan.restoredWorkflows?.[0].name, '本地销量');
  assert.equal(plan.restoredWorkflows?.[0].service?.description, '本地说明');
  assert.equal(plan.restoredWorkflows?.[0].enabled, false);
  assert.equal(plan.restoredWorkflows?.[0].service?.paused, true);
  const restored = await next.installPackage({
    package: payload,
    review: plan.review,
  });
  assert.equal(restored.taskId, taskId);
  assert.equal((await next.listWithdrawn({})).items.length, 0);
  assert.equal(restored.release, taskId + ':' + (withdraw.revision + 1));
  assert.equal(restored.paused, true);
  const retained = (await store.get(taskId))!;
  assert.equal(retained.definition.nodes[0].code, definition.nodes[0].code);
  assert.equal(retained.definition.appSettings![0].value, false);
  assert.equal((await store.findRequest(taskId, requestId))?.id, result.runId);
  await next.changePublication({
    name,
    release: restored.release,
    action: 'withdraw',
  });
  await assert.rejects(
    next.installPackage({ package: payload, review: plan.review }),
    { code: 'TASK_REVISION_CONFLICT' },
  );
  const latest = await next.reviewPackage({ package: payload });
  const draft = (await store.get(taskId))!;
  await next.save(
    { ...draft.definition, name: '新草稿' },
    taskId,
    draft.revision,
  );
  await assert.rejects(
    next.installPackage({ package: payload, review: latest.review }),
  );
  assert.equal((await store.get(taskId))!.definition.name, '新草稿');
  assert.equal(next.publications(true).length, 0);
});
test('a withdrawn bundle member cannot be restored as an independent application', async (t) => {
  const { tasks } = await fixture(t);
  const payload = JSON.parse(
    await readFile(
      new URL('../../../examples/inventory.bundle.json', import.meta.url),
      'utf8',
    ),
  );
  const { review } = await tasks.reviewBundle({ package: payload });
  const bundle = await tasks.installBundle({ package: payload, review });
  await tasks.changeBundle({
    key: payload.key,
    release: bundle.release,
    action: 'withdraw',
  });
  const single = {
    format: 'omniweaver.workflow/1',
    definition: payload.workflows[0],
  };
  await assert.rejects(tasks.reviewPackage({ package: single }), {
    code: 'APPLICATION_MEMBER_BOUND',
  });
  const plan = await tasks.reviewBundle({ package: payload });
  assert.equal(plan.restoring, true);
  const ref = { kind: 'bundle', id: payload.key };
  const local = await tasks.reviewRestoration(ref);
  const restored = await tasks.restore({ ...ref, review: local.review });
  assert.equal(restored.paused, true);
  assert.equal((await tasks.listWithdrawn({})).items.length, 0);
});
