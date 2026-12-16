import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import type { LlmClient } from '../src/ai/llm/client.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { setup } from './helpers.ts';

async function fixture(t: TestContext) {
  const app = await setup();
  const calls: string[] = [];
  const llm: LlmClient = {
    chat: async (request) => {
      calls.push(request.endpoint);
      return { model: request.model, content: 'accepted' };
    },
  };
  const settings = createLlmSettings(app.settingsStore, llm);
  await settings.update({
    endpoint: 'https://first.invalid',
    model: 'model-a',
    backgroundEnabled: true,
  });
  await settings.manage({
    action: 'save',
    name: 'Second',
    endpoint: 'https://second.invalid',
    model: 'model-b',
  });
  const profile = (await settings.get()).profiles.find(
    (p) => p.name === 'Second',
  )!;
  await settings.manage({
    action: 'rule',
    usage: 'alternate',
    selection: profile.id,
  });
  const tasks = createTaskService({
    store: createTaskStore(app.db),
    settings,
    llm,
    execute: fixtureExecute,
    tools() {
      throw Error('Unexpected tool use');
    },
  });
  t.after(async () => {
    await tasks.close();
    await app.db.close();
  });
  return { tasks, calls };
}

const name = 'biz_classify';
function model(version: string, modelUsage: string) {
  return {
    name: 'Classify',
    service: {
      name,
      description: 'Classify input',
      version,
      outputNode: 'classify',
    },
    inputSchema: { type: 'object' },
    nodes: [
      {
        id: 'classify',
        name: 'Classify',
        modelCall: { prompt: 'Classify', includeInput: true, modelUsage },
        outputSchema: { type: 'string' },
      },
    ],
  };
}
function code(version: string, tools: string[] = []) {
  return {
    name: 'Reference',
    service: {
      name: 'biz_reference',
      description: 'Reference',
      version,
      outputNode: 'answer',
    },
    inputSchema: { type: 'object' },
    nodes: [
      {
        id: 'answer',
        name: 'Answer',
        tools,
        code: 'export default ()=>1',
        outputSchema: { type: 'integer' },
      },
    ],
  };
}

test('changing only a model usage requires a paused release and fresh approval before routing data elsewhere', async (t) => {
  const { tasks, calls } = await fixture(t);
  const pack = (version: string, usage: string) => ({
    format: 'omniweaver.workflow/1',
    definition: model(version, usage),
  });
  const original = pack('1.0.0', 'ordinary');
  const plan = await tasks.reviewPackage({ package: original });
  const saved = await tasks.installPackage({
    package: original,
    review: plan.review,
  });
  await tasks.changePublication({
    name,
    action: 'resume',
    release: saved.release,
  });
  const current = () => tasks.publications()[0].release;
  const invoke = async () => {
    const result = await tasks.callService(name, {
      requestId: randomUUID(),
      input: { text: 'fixture' },
      release: current(),
      waitMs: 5000,
    });
    assert.equal(result.status, 'succeeded');
  };
  await invoke();
  assert.deepEqual(calls, ['https://first.invalid']);
  const next = pack('1.1.0', 'alternate');
  const review = await tasks.reviewPackage({ package: next });
  assert.equal(review.update?.scopeChanged, true);
  const approval = {
    package: next,
    review: review.review,
    expectedRelease: current(),
  };
  await assert.rejects(tasks.installPackage(approval), {
    code: 'APPLICATION_SCOPE_CHANGED',
  });
  assert.equal(current(), approval.expectedRelease);
  await tasks.changePublication({ name, action: 'pause', release: current() });
  await assert.rejects(tasks.installPackage(approval), {
    code: 'TASK_REVISION_CONFLICT',
  });
  const fresh = await tasks.reviewPackage({ package: next });
  const installed = await tasks.installPackage({
    package: next,
    review: fresh.review,
    expectedRelease: fresh.update!.expectedRelease,
  });
  assert.equal(installed.paused, true);
  await tasks.changePublication({
    name,
    action: 'resume',
    release: installed.release,
  });
  await invoke();
  assert.deepEqual(calls, ['https://first.invalid', 'https://second.invalid']);
});

test('bundle upgrade blocks a changed model route or code node grant, without treating prompt text as a grant', async (t) => {
  const { tasks, calls } = await fixture(t);
  const pack = (version: string, usage: string, tools?: string[]) => ({
    format: 'omniweaver.bundle/1',
    key: 'analysis',
    title: 'Analysis',
    version,
    workflows: [model(version, usage), code(version, tools)] as const,
  });
  const original = pack('1.0.0', 'ordinary');
  const plan = await tasks.reviewBundle({ package: original });
  const saved = await tasks.installBundle({
    package: original,
    review: plan.review,
  });
  await tasks.changeBundle({
    key: 'analysis',
    action: 'resume',
    release: saved.release,
  });
  const catalog = tasks.publications();
  for (const next of [
    pack('1.1.0', 'alternate'),
    pack('1.1.0', 'ordinary', ['http_request']),
  ]) {
    const review = await tasks.reviewBundle({ package: next });
    assert.equal(review.update?.scopeChanged, true);
    await assert.rejects(
      tasks.installBundle({
        package: next,
        review: review.review,
        expectedRelease: review.update!.expectedRelease,
      }),
      { code: 'APPLICATION_SCOPE_CHANGED' },
    );
    assert.deepEqual(tasks.publications(), catalog);
  }
  const wording = pack('1.1.0', 'ordinary');
  wording.workflows[0].nodes[0].modelCall.prompt = 'Classify briefly';
  const review = await tasks.reviewBundle({ package: wording });
  assert.equal(review.update?.scopeChanged, false);
  assert.deepEqual(calls, []);
});
