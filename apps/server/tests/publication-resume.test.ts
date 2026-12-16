import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('a paused publication cannot resume without its dependencies and remains manageable with the original release', async (t) => {
  const app = await setup();
  const llm = {
    chat: async () => {
      throw Error('Unexpected model');
    },
  };
  const tools = createPlatformTools({} as PlatformServices);
  let enabled = false;
  const tasks = createTaskService({
    store: createTaskStore(app.db),
    execute: fixtureExecute,
    settings: createLlmSettings(app.settingsStore, llm),
    llm,
    tools: () => tools,
    accountsEnabled: () => enabled,
    unavailableTools: () => (enabled ? [] : ['items_get']),
  });
  t.after(async () => {
    await tasks.close();
    await app.db.close();
  });
  const name = 'biz_sales',
    secretId = randomUUID();
  await tasks.save({
    name: 'Sales',
    inputSchema: { type: 'object', properties: {} },
    service: {
      name,
      version: '1.0.0',
      description: 'Check sales',
      outputNode: 'read',
      paused: true,
    },
    nodes: [
      {
        id: 'read',
        name: 'Read',
        tools: ['items_get', 'http_request'],
        httpAuthConnectionIds: [secretId],
        code: 'export default ()=>1',
        outputSchema: { type: 'integer' },
      },
    ],
  });
  const [item] = tasks.publications(true);
  const request = { name, release: item.release, action: 'resume' };
  await assert.rejects(tasks.changePublication(request), {
    code: 'APPLICATION_DISABLED',
  });
  const [paused] = tasks.publications(true);
  assert.equal(paused.release, item.release);
  assert.equal(paused.paused, true);
  assert.deepEqual(
    new Set(paused.unavailableDependencies),
    new Set(['accounts', 'collection']),
  );
  assert.ok(!JSON.stringify(paused).includes(secretId));
  assert.deepEqual(tasks.publications(), []);
  const exported = await tasks.exportPackage({
    kind: 'workflow',
    id: name,
    release: item.release,
  });
  assert.equal(exported.format, 'omniweaver.workflow/1');
  enabled = true;
  await tasks.changePublication(request);
  const [live] = tasks.publications();
  assert.equal(live.name, name);
  enabled = false;
  assert.deepEqual(tasks.publications(), []);
  await tasks.changePublication({
    name,
    release: live.release,
    action: 'pause',
  });
  assert.equal(tasks.publications(true)[0].paused, true);
});
