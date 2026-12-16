import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applicationLifecycle } from '../src/applications/lifecycle.ts';
import { installRepair } from '../src/repair/installation.ts';

test('repair recovery runs once and its live failure subscription can pause independently of maintenance', async (t) => {
  const lifecycle = applicationLifecycle();
  t.after(() => lifecycle.close());
  let recoveries = 0;
  let lookups = 0;
  let enabled = false,
    paused = false;
  const observed: string[] = [];
  const retained: number[] = [];
  const spec = { operation: 'observeFailure' } as const;
  const automationFor = () => (enabled && !paused ? spec : undefined);
  const { onFailure } = installRepair({
    lifecycle,
    applications: { enabled: () => enabled, automationFor },
    conversations: {
      async interruptRepairs() {
        recoveries++;
      },
    },
    repairStore: {
      async pruneAutomatic(days) {
        retained.push(days);
      },
    },
    repairService: () => {
      lookups++;
      return {
        pruneExpiredSnapshots(days) {
          retained.push(days);
        },
        async maybeRepair(id, run) {
          observed.push(id + '/' + run);
        },
      };
    },
    llmSettings: {
      async get() {
        return { repairRetentionDays: 14 };
      },
    },
  });
  await onFailure('source', { id: 'before' });
  assert.equal(recoveries, 0);
  assert.equal(lookups, 0);
  assert.deepEqual(retained, []);
  enabled = true;
  await lifecycle.prepare('repair');
  await lifecycle.apply('repair', true, automationFor());
  await onFailure('source', { id: 'first' });
  paused = true;
  await onFailure('source', { id: 'pause-committed' });
  await lifecycle.apply('repair', true, automationFor());
  await onFailure('source', { id: 'paused' });
  paused = false;
  await lifecycle.apply('repair', true, automationFor());
  await onFailure('source', { id: 'second' });
  assert.deepEqual(retained, [14, 14]);
  enabled = false;
  await lifecycle.apply('repair', false);
  await onFailure('source', { id: 'disabled' });
  enabled = true;
  await lifecycle.prepare('repair');
  await lifecycle.apply('repair', true, automationFor());
  await onFailure('source', { id: 'third' });
  await lifecycle.close();
  await onFailure('source', { id: 'closed' });
  assert.equal(recoveries, 1);
  assert.equal(lookups, 5);
  assert.deepEqual(observed, ['source/first', 'source/second', 'source/third']);
  assert.deepEqual(retained, [14, 14, 14, 14]);
});

test('repair deactivation drains pending retention before a second installation starts', async (t) => {
  const lifecycle = applicationLifecycle();
  t.after(() => lifecycle.close());
  const gate = Promise.withResolvers<void>();
  const events: string[] = [];
  let days = 10;
  installRepair({
    lifecycle,
    applications: { enabled: () => true, automationFor: () => undefined },
    conversations: { async interruptRepairs() {} },
    repairStore: {
      async pruneAutomatic(n) {
        events.push('db:' + n);
        await gate.promise;
      },
    },
    repairService: () => {
      const owner = days;
      return {
        pruneExpiredSnapshots(n) {
          events.push('memory:' + owner + ':' + n);
        },
        async maybeRepair() {},
      };
    },
    llmSettings: {
      async get() {
        return { repairRetentionDays: days };
      },
    },
  });
  await lifecycle.apply('repair', true);
  const stop = lifecycle.apply('repair', false);
  days = 21;
  const start = lifecycle.apply('repair', true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const prior = [...events];
  gate.resolve();
  await Promise.all([stop, start]);
  await lifecycle.close();
  assert.deepEqual(prior, ['db:10']);
  assert.deepEqual(events, ['db:10', 'memory:10:10', 'db:21', 'memory:21:21']);
});
