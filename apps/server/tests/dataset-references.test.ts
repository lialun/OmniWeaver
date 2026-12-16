import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { CollectionError } from '@omniweaver/collector-engine';
import { setup } from './helpers.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import {
  createPlatformTools,
  type OmniToolRegistry,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import type { LlmClient } from '../src/ai/llm/client.ts';

const node = (body: string) => ({
  id: 'work',
  name: 'Fixture work',
  code: `import type {TaskContext,Json} from '@omniweaver/task';export default async function(ctx:TaskContext):Promise<Json>{${body}}`,
});

async function fixture(
  chat: LlmClient['chat'] = async () => ({
    model: 'fixture',
    content: 'continue',
  }),
) {
  const app = await setup();
  const store = createTaskStore(app.db);
  const llm: LlmClient = { chat };
  const settings = createLlmSettings(app.settingsStore, llm);
  await settings.update({
    endpoint: 'https://model.example',
    model: 'fixture',
    apiKey: 'fixture-not-a-real-key',
    enabled: true,
  });
  let tools: OmniToolRegistry;
  const tasks = createTaskService({
    store,
    execute: fixtureExecute,
    llm,
    settings,
    tools: () => tools,
  });
  tools = createPlatformTools({ tasks } as PlatformServices);
  const settle = async (id: string) => {
    for (let i = 0; i < 500; i++) {
      const detail = await tasks.getRun(id);
      if (detail.run.status !== 'running') return detail;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('FIXTURE_RUN_NOT_FINISHED');
  };
  const producer = await tasks.save({
    name: 'Reference producer',
    datasets: [{ name: 'findings', title: 'Findings' }],
    nodes: [
      node(
        "await ctx.data.put('findings','one',{title:'One',value:{retained:true}});return null;",
      ),
    ],
  });
  await settle(
    (
      await tasks.start(producer.taskId, {
        revision: producer.revision,
        requestId: randomUUID(),
      })
    ).runId,
  );
  const consumerDefinition = {
    name: 'Reference consumer',
    dataFlow: {
      inputs: [],
      outputs: [],
      datasetInputs: [{ taskId: producer.taskId, dataset: 'findings' }],
    },
    nodes: [
      {
        ...node(
          `return ctx.tools.call('task_data_list',{taskId:'${producer.taskId}',dataset:'findings'});`,
        ),
        tools: ['task_data_list'],
      },
    ],
  };
  return {
    ...app,
    store,
    tasks,
    settings,
    llm,
    tools,
    producer,
    consumerDefinition,
    settle,
  };
}

for (const mutation of ['delete', 'undeclare'] as const)
  test(`dataset binding commit rejects a producer that changed by ${mutation} after validation`, async () => {
    const h = await fixture();
    const observed = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const originalGet = h.store.get;
    const delayedStore = {
      ...h.store,
      get: async (id: string) => {
        const value = await originalGet(id);
        if (id === h.producer.taskId) {
          observed.resolve();
          await release.promise;
        }
        return value;
      },
    };
    const consumerService = createTaskService({
      store: delayedStore,
      execute: fixtureExecute,
      llm: h.llm,
      settings: h.settings,
      tools: () => h.tools,
    });
    const saving = consumerService.save(h.consumerDefinition).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    try {
      await observed.promise;
      if (mutation === 'delete') await h.tasks.delete(h.producer.taskId, h.producer.revision);
      else
        await h.tasks.save(
          { ...h.producer.task.definition, datasets: [] },
          h.producer.taskId,
          h.producer.revision,
        );
      release.resolve();
      const outcome = await saving;
      assert.ok(
        'error' in outcome,
        'a stale successful validation must not create a dangling reference',
      );
      assert.ok(outcome.error instanceof CollectionError);
      assert.equal(outcome.error.code, 'TASK_DEFINITION_INVALID');
      assert.equal(
        (await h.store.list()).length,
        mutation === 'delete' ? 0 : 1,
      );
    } finally {
      release.resolve();
      await saving;
      await consumerService.close();
      await h.tasks.close();
      await h.db.close();
    }
  });

test('referenced dataset declarations remain valid through producer edits', async () => {
  const h = await fixture();
  try {
    const consumer = await h.tasks.save(h.consumerDefinition);
    await assert.rejects(
      h.tasks.save(
        { ...h.producer.task.definition, datasets: [] },
        h.producer.taskId,
        h.producer.revision,
      ),
      { code: 'TASK_WORKFLOW_IN_USE' },
    );
    assert.equal(
      (await h.tasks.get(h.producer.taskId)).task.revision,
      h.producer.revision,
    );
    assert.equal(
      (await h.tasks.validate(consumer.task.definition)).valid,
      true,
    );
    const renamed = await h.tasks.save(
      { ...h.producer.task.definition, name: 'Renamed producer' },
      h.producer.taskId,
      h.producer.revision,
    );
    const expanded = await h.tasks.save(
      {
        ...renamed.task.definition,
        datasets: [
          ...renamed.task.definition.datasets,
          { name: 'unused', title: 'Unused' },
        ],
      },
      renamed.taskId,
      renamed.revision,
    );
    const trimmed = await h.tasks.save(
      {
        ...expanded.task.definition,
        datasets: renamed.task.definition.datasets,
      },
      expanded.taskId,
      expanded.revision,
    );
    await h.tasks.save(
      {
        ...consumer.task.definition,
        dataFlow: { inputs: [], outputs: [] },
        nodes: [node('return null;')],
      },
      consumer.taskId,
      consumer.revision,
    );
    const cleared = await h.tasks.save(
      { ...trimmed.task.definition, datasets: [] },
      trimmed.taskId,
      trimmed.revision,
    );
    assert.equal(
      (await h.tasks.dataList({ taskId: h.producer.taskId })).items.length,
      1,
    );
    await h.tasks.delete(h.producer.taskId, cleared.revision);
  } finally {
    await h.tasks.close();
    await h.db.close();
  }
});

test('active consumer snapshots protect producer data after current bindings detach', async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const h = await fixture(async () => {
    entered.resolve();
    await release.promise;
    return { model: 'fixture', content: 'continue' };
  });
  try {
    const consumer = await h.tasks.save({
      ...h.consumerDefinition,
      nodes: [
        {
          ...node(
            `await ctx.ai.run('Wait for fixture');return ctx.tools.call('task_data_list',{taskId:'${h.producer.taskId}',dataset:'findings'});`,
          ),
          tools: ['task_data_list'],
        },
      ],
    });
    const started = await h.tasks.start(consumer.taskId, {
      revision: consumer.revision,
      requestId: randomUUID(),
    });
    await entered.promise;
    await h.tasks.save(
      {
        ...consumer.task.definition,
        dataFlow: { inputs: [], outputs: [] },
        nodes: [node('return null;')],
      },
      consumer.taskId,
      consumer.revision,
    );
    await assert.rejects(h.tasks.delete(h.producer.taskId, h.producer.revision), {
      code: 'TASK_WORKFLOW_IN_USE',
    });
    await assert.rejects(
      h.tasks.save(
        { ...h.producer.task.definition, datasets: [] },
        h.producer.taskId,
        h.producer.revision,
      ),
      { code: 'TASK_WORKFLOW_IN_USE' },
    );
    assert.equal(
      (await h.tasks.dataList({ taskId: h.producer.taskId })).items.length,
      1,
    );
    release.resolve();
    const completed = await h.settle(started.runId);
    assert.equal(completed.run.status, 'succeeded');
    assert.match(JSON.stringify(completed.run.steps[0].output), /retained/);
    await h.tasks.delete(h.producer.taskId, h.producer.revision);
    await assert.rejects(h.tasks.get(h.producer.taskId), {
      code: 'TASK_NOT_FOUND',
    });
  } finally {
    release.resolve();
    await h.tasks.close();
    await h.db.close();
  }
});

test('persisted UUID casing cannot bypass dataset retirement protection', async () => {
  const h = await fixture();
  try {
    const consumer = await h.tasks.save(h.consumerDefinition);
    // A valid UUID in an older persisted artifact retains the same identity.
    await h.db.query(
      "UPDATE processing_tasks SET definition=jsonb_set(definition,'{dataFlow,datasetInputs,0,taskId}',to_jsonb($2::text)) WHERE id=$1",
      [consumer.taskId, h.producer.taskId.toUpperCase()],
    );
    await assert.rejects(h.tasks.delete(h.producer.taskId, h.producer.revision), {
      code: 'TASK_WORKFLOW_IN_USE',
    });
    await assert.rejects(
      h.tasks.save(
        { ...h.producer.task.definition, datasets: [] },
        h.producer.taskId,
        h.producer.revision,
      ),
      { code: 'TASK_WORKFLOW_IN_USE' },
    );
    assert.equal(
      (await h.tasks.dataList({ taskId: h.producer.taskId })).items.length,
      1,
    );
  } finally {
    await h.tasks.close();
    await h.db.close();
  }
});
