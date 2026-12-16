import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { setup } from './helpers.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import type { LlmClient } from '../src/ai/llm/client.ts';

test('direct model steps avoid guest admission, use only bound input and retain schema, assignment and cancellation evidence', async (t) => {
  const app = await setup();
  const prompts: string[] = [];
  let guests = 0;
  const started = Promise.withResolvers<void>();
  const llm: LlmClient = {
    chat: async (input) => {
      const prompt = input.messages.at(-1)!.content;
      prompts.push(prompt);
      assert.equal(input.model, 'synthesis');
      if (prompt === 'wait') {
        started.resolve();
        await wait(10000, undefined, { signal: input.signal });
      }
      return {
        content: prompt === 'invalid' ? '[]' : '{"value":42}',
        model: 'synthesis',
      };
    },
  };
  const settings = createLlmSettings(app.settingsStore, llm);
  await settings.update({
    endpoint: 'https://fixture.invalid',
    backgroundEnabled: true,
    model: 'other',
  });
  assert.equal((await settings.get()).enabled,false);
  await settings.manage({
    action: 'routing',
    routing: {
      advancedProfileId: (await settings.get()).activeProfileId,
      advancedModel: 'synthesis',
      rules: [],
    },
  });
  const service = createTaskService({
    store: createTaskStore(app.db),
    settings,
    llm,
    execute: async () => {
      guests++;
      throw Error('unexpected');
    },
    tools() {
      throw Error('No tool grants');
    },
  });
  t.after(async () => {
    await service.close();
    await app.db.close();
  });
  const definition = (prompt: string) => ({
    name: 'Test',
    nodes: [
      {
        id: 'direct',
        name: 'Analyze',
        bindings: { document: { source: 'input', path: 'text' } },
        outputSchema: {
          type: 'object',
          required: ['value'],
          properties: { value: { type: 'number' } },
        },
        modelCall: {
          prompt,
          modelPurpose: 'advanced',
          includeInput: prompt === 'extract',
          responseFormat: 'json_object',
        },
      },
    ],
  });
  const double = definition('extract');
  assert.equal(
    (
      await service.validate({
        name: 'Test',
        nodes: [{ ...double.nodes[0], code: 'export default()=>42' }],
      })
    ).valid,
    false,
  );
  assert.equal(
    (
      await service.validate({
        name: 'Test',
        nodes: [{ id: 'missing', name: 'No body' }],
      })
    ).valid,
    false,
  );
  const start = async (prompt: string) => {
    const saved = await service.save(definition(prompt));
    return service.start(saved.taskId, {
      requestId: randomUUID(),
      revision: saved.revision,
      input: { text: 'allowed', private: 'withheld' },
    });
  };
  const settle = async (id: string) => {
    for (let i = 0; i < 400; i++) {
      const { run } = await service.getRun(id);
      if (run.status !== 'running') return run;
      await wait(15);
    }
    throw Error('TIMEOUT');
  };
  const first = await settle((await start('extract')).runId);
  assert.equal(first.status, 'succeeded', first.steps[0].errorCode ?? '');
  assert.deepEqual(first.steps[0].output, { value: 42 });
  assert.equal(first.steps[0].events[0].name, 'ai.run');
  assert.equal(first.definition.nodes[0].modelCall?.prompt, 'extract');
  assert.match(prompts[0], /allowed/);
  assert.doesNotMatch(prompts[0], /withheld/);
  const invalid = await settle((await start('invalid')).runId);
  assert.equal(invalid.steps[0].errorCode, 'TASK_OUTPUT_INVALID');
  const last = await start('wait');
  await started.promise;
  await service.cancel(last.runId);
  assert.equal((await settle(last.runId)).status, 'cancelled');
  assert.equal(guests, 0);
});
