import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCollectorEngine, CollectionError } from '../src/index.ts';
import { sourceInputSchema } from '../src/contracts.ts';
import type { CollectionStore } from '../src/persistence.ts';
import type { ExecuteOptions } from '@omniweaver/runtime';
const source = {
  name: 'Fixture',
  type: 'custom',
  url: 'https://example.com',
  code: 'export default async function(){return [];};',
};

test('collection previews wait for runtime admission with a bounded signal', async () => {
  let checked = false;
  const engine = createCollectorEngine({
    store: {} as CollectionStore,
    capabilities: () => ({}),
    execute: async (options) => {
      assert.equal(options.waitForCapacity, true);
      assert.ok(options.signal);
      assert.equal(options.signal.aborted, false);
      checked = true;
      return [];
    },
  });
  assert.deepEqual((await engine.preview(source)).items, []);
  assert.equal(checked, true);
});
function waitForAbort(options: ExecuteOptions) {
  return new Promise<never>((_resolve, reject) => {
    const timer = setTimeout(
      () => reject(Error('Fixture wait did not abort')),
      1000,
    );
    const abort = () => {
      clearTimeout(timer);
      reject(Error('EXECUTION_CANCELLED'));
    };
    options.signal!.addEventListener('abort', abort, { once: true });
    if (options.signal!.aborted) abort();
  });
}
test('preview cancellation stops compiler preparation before any guest capability or execution starts', async () => {
  let capabilities = 0, executions = 0;
  const engine = createCollectorEngine({
    store: {} as CollectionStore,
    capabilities: () => { capabilities++; return {}; },
    execute: async () => { executions++; return []; },
  });
  await engine.preview(source);
  capabilities = 0; executions = 0;
  const abort = new AbortController();
  const pending = engine.preview({ ...source, code: "type Tuple<T extends unknown[]=[]> = T['length'] extends 999 ? T : Tuple<[...T,0]>; type Result=Tuple; export default async()=>[];" }, abort.signal);
  const rejected = assert.rejects(pending, /EXECUTION_CANCELLED/);
  setTimeout(() => abort.abort(), 50);
  await rejected;
  assert.equal(capabilities, 0);
  assert.equal(executions, 0);
  assert.deepEqual((await engine.preview(source)).items, []);
});
test('executors without phase observations retain their original deadline classification', async () => {
  const engine = createCollectorEngine({
    store: {} as CollectionStore,
    capabilities: () => ({}),
    timeoutMs: 25,
    execute: waitForAbort,
  });
  await assert.rejects(engine.preview(source), { code: 'SANDBOX_TIMEOUT' });
});
test('external collection cancellation remains distinct from its own deadline', async () => {
  const entered = Promise.withResolvers<void>();
  const cancel = new AbortController();
  const engine = createCollectorEngine({
    store: {} as CollectionStore,
    capabilities: () => ({}),
    timeoutMs: 1000,
    execute: (options) => {
      entered.resolve();
      return waitForAbort(options);
    },
  });
  const pending = engine.preview(source, cancel.signal);
  await entered.promise;
  cancel.abort();
  await assert.rejects(pending, /EXECUTION_CANCELLED/);
});

test('caller cancellation while waiting for actual runtime capacity remains cancellation', async () => {
  const { createNodeRuntime } = await import('@omniweaver/runtime');
  const slots = { active: 1 };
  const runtime = createNodeRuntime({ root: '/unused-capacity-fixture', sharedSlots: slots, maxConcurrent: 1 });
  const entered = Promise.withResolvers<void>();
  const cancel = new AbortController();
  const engine = createCollectorEngine({
    store: {} as CollectionStore, capabilities: () => ({}), timeoutMs: 1000,
    execute: (options) => runtime.execute({
      ...options,
      onPhase: (phase) => {
        options.onPhase?.(phase);
        if (phase === 'capacity') entered.resolve();
      },
    }),
  });
  const pending = engine.preview(source, cancel.signal);
  const rejected = assert.rejects(pending, { code: 'EXECUTION_CANCELLED' });
  await entered.promise;
  cancel.abort();
  await rejected;
  assert.equal(slots.active, 1);
});

test('report filters execute without a persistent workspace or network grant', async () => {
  const endpointId = '00000000-0000-4000-8000-000000000001';
  const reportSource = {
    ...sourceInputSchema.parse({
      name: 'Report fixture',
      type: 'report',
      report: { endpointId },
      enabled: true,
    }),
    id: '00000000-0000-4000-8000-000000000002',
    codeHash: 'fixture',
    createdAt: '',
    updatedAt: '',
    nextRunAt: '',
  };
  let checked = false;
  const engine = createCollectorEngine({
    store: {
      getSource: async () => reportSource,
      excludedItemIds: async () => [],
      startRun: async () => ({ id: 'run' }),
      complete: async () => ({ id: 'run', status: 'succeeded' }),
      fail: async () => ({ id: 'run', status: 'failed' }),
    } as unknown as CollectionStore,
    capabilities: () => ({}),
    execute: async (options) => {
      checked = true;
      assert.equal(options.workspaceId, undefined);
      assert.equal(options.connect, undefined);
      assert.deepEqual(options.capabilities, {});
      return options.input;
    },
  });
  await engine.ingestReport(
    reportSource.id,
    [{ externalId: 'fixture', title: 'Fixture' }],
    {
      receiptId: 'receipt',
      endpointId,
      filterCode: 'export default (item: unknown) => true;',
    },
  );
  assert.equal(checked, true);
});

test('capability preparation failure runs every registered cleanup', async () => {
  let cleaned = false;
  const engine = createCollectorEngine({
    store: {} as CollectionStore,
    capabilities: (_source, helpers) => {
      helpers.onCleanup(async () => {
        cleaned = true;
      });
      throw new CollectionError('PROXY_NOT_CONFIGURED');
    },
  });
  await assert.rejects(engine.preview(source), /PROXY_NOT_CONFIGURED/);
  assert.equal(cleaned, true);
});

for (const reason of ['deadline', 'cancel'] as const)
  test(`capability preparation consumes the original ${reason} before execution`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    let executed = false;
    let cleaned = false;
    const engine = createCollectorEngine({
      store: {} as CollectionStore,
      timeoutMs: reason === 'deadline' ? 25 : 1000,
      capabilities: async (_source, helpers) => {
        helpers.onCleanup(async () => {
          cleaned = true;
        });
        entered.resolve();
        if (reason === 'deadline')
          await new Promise((resolve) => setTimeout(resolve, 80));
        else await release.promise;
        return {};
      },
      execute: async () => {
        executed = true;
        return [];
      },
    });
    const pending = engine.preview(source, controller.signal);
    await entered.promise;
    if (reason === 'cancel') controller.abort();
    release.resolve();
    await assert.rejects(
      pending,
      reason === 'deadline' ? /SANDBOX_TIMEOUT/ : /EXECUTION_CANCELLED/,
    );
    assert.equal(executed, false);
    assert.equal(cleaned, true);
  });
