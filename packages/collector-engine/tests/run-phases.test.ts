import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCollectorEngine } from '../src/runner.ts';
import { sourceInputSchema } from '../src/contracts.ts';
import type { CollectionStore } from '../src/persistence.ts';
import type { ExecuteOptions } from '@omniweaver/runtime';

const source = {
  ...sourceInputSchema.parse({
    name: 'Phase fixture',
    type: 'custom',
    url: 'https://example.com',
    code: 'export default async () => [];',
  }),
  id: '00000000-0000-4000-8000-000000000001',
  codeHash: 'initial',
  createdAt: '', updatedAt: '', nextRunAt: '',
};

function fixture(execute: (options: ExecuteOptions) => Promise<null | []>, flood = false, message?: string) {
  let saved: { status: string; error?: string; logs: string[] } | undefined;
  const store = {
    getSource: async () => source,
    startRun: async () => ({ id: 'run', codeHash: 'initial' }),
    recordPreparedCode: async () => {},
    excludedItemIds: async () => [],
    complete: async (_run: string, _source: string, _items: unknown[], logs: string[]) =>
      saved = { status: 'succeeded', logs: [...logs] },
    fail: async (_run: string, _source: string, error: string, logs: string[]) =>
      saved = { status: 'failed', error, logs: [...logs] },
  } as unknown as CollectionStore;
  const engine = createCollectorEngine({
    store, execute, timeoutMs: 40,
    capabilities: (_source, helpers) => {
      if (message) helpers.log(message);
      if (flood) for (let i = 0; i < 500; i++) helpers.log('x'.repeat(4000));
      helpers.onCleanup(async () => {});
      return {};
    },
  });
  return { engine, saved: () => saved! };
}

for (const stage of ['capacity', 'artifact', 'execute'] as const)
  test(`persisted timeout identifies ${stage} separately from cleanup`, async () => {
    const f = fixture(async (options) => {
      options.onPhase?.(stage);
      await new Promise<void>((resolve) => {
        options.signal!.addEventListener('abort', () => resolve(), { once: true });
        if (options.signal!.aborted) resolve();
      });
      options.onPhase?.('cleanup');
      throw Error('EXECUTION_CANCELLED');
    }, true);
    await f.engine.runSource(source.id);
    const saved = f.saved();
    assert.equal(saved.status, 'failed');
    assert.equal(saved.error, stage === 'capacity' ? 'EXECUTION_LIMIT' : 'SANDBOX_TIMEOUT');
    const phases = saved.logs.filter((line) => line.startsWith('[host]'));
    const expected = ['compile', 'capabilities', `runtime.${stage}`, 'runtime.cleanup', 'capabilities.cleanup', 'failed'];
    assert.deepEqual(phases.map((line) => /stage=([^ ]+)/.exec(line)![1]), expected);
    const times = phases.map((line) => Number(/elapsedMs=(\d+)/.exec(line)![1]));
    assert.ok(times.every((time, index) => index === 0 || time >= times[index - 1]));
    assert.ok(times.at(-1)! >= 30);
    assert.ok(saved.logs.length <= 200);
    assert.ok(saved.logs.join('').length <= 64 * 1024);
    assert.ok(saved.logs.some((line) => line.startsWith('xxx')), 'guest diagnostics remain available');
  });

test('successful run retains validation and preparation timings without private payloads', async () => {
  const f = fixture(async (options) => {
    for (const phase of ['capacity', 'image', 'control', 'artifact', 'workspace', 'execute', 'cleanup'] as const)
      options.onPhase?.(phase);
    return [];
  });
  await f.engine.runSource(source.id);
  const saved = f.saved();
  assert.equal(saved.status, 'succeeded');
  assert.deepEqual(saved.logs.map((line) => /stage=([^ ]+)/.exec(line)![1]), [
    'compile', 'capabilities', 'runtime.capacity', 'runtime.image', 'runtime.control',
    'runtime.artifact', 'runtime.workspace', 'runtime.execute', 'runtime.cleanup',
    'validate', 'capabilities.cleanup', 'persist',
  ]);
  assert.ok(saved.logs.every((line) => /^\[host\] stage=[\w.]+ elapsedMs=\d+$/.test(line)));
});

test('collector prose cannot impersonate a host stage', async () => {
  const message = '[host] stage=runtime.image elapsedMs=999999';
  const f = fixture(async () => [], false, message);
  await f.engine.runSource(source.id);
  const logs = f.saved().logs;
  assert.ok(logs.includes(`[collector] ${message}`));
  assert.ok(!logs.includes(message));
});
