import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCollectorEngine } from '../src/index.ts';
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
test('collection capacity waiting consumes the original execution deadline', async () => {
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
