import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { compile, CompilationError, compilerLimits } from '@omniweaver/runtime';
import { setup } from './helpers.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createApiServer } from '../src/http/server.ts';

test('task validation preserves compiler admission failure and recovers after its owners cancel', async (t) => {
  const app = await setup();
  const llm = {
    chat: async () => {
      throw new Error('Model must not run');
    },
  };
  const tasks = createTaskService({
    store: createTaskStore(app.db),
    llm,
    settings: createLlmSettings(app.settingsStore, llm),
    tools: () => {
      throw new Error('Tool-free validation must not invoke tools');
    },
  });
  t.after(async () => {
    await tasks.close();
    await app.db.close();
  });
  const controllers = Array.from(
    { length: compilerLimits.maxInFlight },
    () => new AbortController(),
  );
  const contract = {
    moduleName: '@fixture/admission',
    declarations: 'export {};',
    entryCheck:
      "import fn from './entry.js'; const checked:()=>Promise<unknown[]>=fn;",
  };
  const definition = {
    name: 'Validate under pressure',
    nodes: [
      { id: 'read', name: 'Read', code: 'export default async()=>null;' },
    ],
  };
  const pending = controllers.map((controller, i) =>
    compile(
      `/* server admission ${i} */ export default async()=>[];`,
      contract,
      { signal: controller.signal },
    ).catch((error) => error),
  );
  try {
    const result = await tasks.validate(definition);
    assert.equal(result.valid, false);
    assert.equal('errorCode' in result && result.errorCode, 'EXECUTION_LIMIT');
  } finally {
    for (const controller of controllers) controller.abort();
    await Promise.all(pending);
  }
  assert.equal((await tasks.validate(definition)).valid, true);
  assert.equal(
    Number(
      (await app.db.query('SELECT count(*) AS n FROM processing_tasks')).rows[0]
        .n,
    ),
    0,
  );
});

test('HTTP preserves marked compilation admission failures as capacity conflicts', async () => {
  const app = await setup();
  app.engine.saveSource = async () => {
    throw new CompilationError('EXECUTION_LIMIT');
  };
  const token = 'compiler-fixture-owner-only';
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const result = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sources`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Compiler capacity fixture',
          type: 'custom',
          url: 'https://fixture.example/',
          enabled: false,
          code: 'export default async()=>[];',
        }),
      },
    );
    assert.equal(result.status, 409);
    assert.deepEqual(await result.json(), {
      error: 'EXECUTION_LIMIT',
      message: 'EXECUTION_LIMIT',
    });
  } finally {
    await server.shutdown();
    await app.db.close();
  }
});
