import { CollectionError } from '@omniweaver/collector-engine';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { applicationLifecycle } from '../src/applications/lifecycle.ts';
import { installCollection } from '../src/source/installation.ts';

const spec = { operation: 'pollSources', intervalSeconds: 5 } as const;

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const lifecycle = applicationLifecycle();
  const calls: string[] = [];
  const state = { enabled: true, polling: true, stopping: false, allowance: 1 };
  const startup = new AbortController();
  const options: Parameters<typeof installCollection>[0] = {
    lifecycle,
    applications: {
      enabled: (id) => id === 'collection' && state.enabled,
      automationFor: (id) =>
        id === 'collection' && state.enabled && state.polling
          ? spec
          : undefined,
    },
    store: {
      assignMissingScheduleGroups: async () => {
        calls.push('assign');
        return 0;
      },
    },
    engine: {
      initialize: async () => {
        calls.push('initialize');
      },
    },
    signal: startup.signal,
    collectionConcurrency: 3,
    scheduledAllowance: async (capacity) => {
      calls.push('capacity ' + capacity);
      return state.allowance;
    },
    sourceService: {
      listDue: async (limit) => {
        calls.push('due ' + limit);
        return [];
      },
      run: async () => {
        calls.push('run');
        throw new Error('unexpected run');
      },
    },
    retention: {
      tick: async () => {
        calls.push('retention');
      },
    },
    stopping: () => state.stopping,
  };
  installCollection(options);
  return { options, lifecycle, state, calls, startup };
}

test('collection installs inertly, recovers once and keeps maintenance independent of polling', async (t) => {
  const { lifecycle, calls, state } = fixture(t);
  t.mock.timers.tick(60_000);
  assert.deepEqual(calls, []);
  await Promise.all([
    lifecycle.prepare('collection'),
    lifecycle.prepare('collection'),
  ]);
  await lifecycle.apply('collection', true, spec);
  await flush();
  assert.deepEqual(calls, ['assign', 'initialize', 'capacity 3', 'due 1']);
  calls.length = 0;
  state.allowance = 0;
  t.mock.timers.tick(4999);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(calls, ['capacity 3']);
  await lifecycle.apply('collection', true);
  t.mock.timers.tick(60_000);
  await flush();
  assert.deepEqual(calls, ['capacity 3', 'retention']);
  await lifecycle.apply('collection', false);
  t.mock.timers.tick(60_000);
  await flush();
  assert.deepEqual(calls, ['capacity 3', 'retention']);
  await lifecycle.close();
});

test('collection startup cancellation does not initialize the engine after group assignment', async (t) => {
  const { startup, lifecycle, calls } = fixture(t);
  startup.abort();
  await assert.rejects(lifecycle.prepare('collection'), { name: 'AbortError' });
  assert.deepEqual(calls, ['assign']);
  await lifecycle.close();
});

test('a withdrawn trigger cannot start work from a pending due-source read', async (t) => {
  const { options, state, lifecycle, calls } = fixture(t);
  const due = Promise.withResolvers<string[]>();
  options.sourceService.listDue = () => due.promise;
  await lifecycle.apply('collection', true, spec);
  await flush();
  state.polling = false;
  due.resolve(['old']);
  await flush();
  assert.deepEqual(calls, ['capacity 3']);
  await lifecycle.close();
});

for (const mode of ['pause', 'deactivate', 'shutdown'])
  test('scheduled collection drains admitted work on ' + mode, async (t) => {
    const { options, state, lifecycle, calls } = fixture(t);
    const pending = Promise.withResolvers<never>();
    let active: AbortSignal | undefined;
    let first = true;
    options.sourceService.listDue = async (limit) => {
      calls.push('due ' + limit);
      if (!first) return [];
      first = false;
      return ['feed'];
    };
    options.sourceService.run = async (id, signal, trigger) => {
      calls.push(id + ' ' + trigger);
      active = signal;
      return pending.promise;
    };
    await lifecycle.apply('collection', true, spec);
    await flush();
    assert.ok(active);
    state.allowance = 2;
    t.mock.timers.tick(5000);
    await flush();
    assert.deepEqual(calls, [
      'capacity 3',
      'due 1',
      'feed scheduled',
      'capacity 3',
      'due 1',
    ]);
    state.enabled = mode !== 'deactivate';
    state.stopping = mode === 'shutdown';
    const stop = state.stopping
      ? lifecycle.close()
      : lifecycle.apply('collection', state.enabled);
    await flush();
    assert.equal(active.aborted, mode !== 'pause');
    pending.reject(new CollectionError('SOURCE_BUSY'));
    await stop;
    await lifecycle.close();
  });

for (const mode of ['deactivate', 'shutdown'])
  test(
    'collection ' +
      mode +
      ' cancels a previously paused run while still waiting for its cleanup',
    async (t) => {
      const { options, state, lifecycle } = fixture(t);
      const finishing = Promise.withResolvers<never>();
      let signal: AbortSignal | undefined;
      options.sourceService.listDue = async () => ['feed'];
      options.sourceService.run = async (_, runSignal) => {
        signal = runSignal;
        return finishing.promise;
      };
      await lifecycle.apply('collection', true, spec);
      await flush();
      assert.ok(signal);
      state.polling = false;
      let paused = false;
      const pause = lifecycle.apply('collection', true).then(() => {
        paused = true;
      });
      await flush();
      assert.equal(signal.aborted, false);
      state.stopping = mode === 'shutdown';
      state.enabled = mode !== 'deactivate';
      let stopped = false;
      const stop = (
        state.stopping
          ? lifecycle.close()
          : lifecycle.apply('collection', false)
      ).then(() => {
        stopped = true;
      });
      await flush();
      assert.equal(signal.aborted, true);
      assert.equal(stopped, false);
      assert.equal(paused, false);
      finishing.reject(new CollectionError('SOURCE_BUSY'));
      await Promise.all([pause, stop]);
      assert.ok(stopped);
      await lifecycle.close();
    },
  );

test('deactivation during timer replacement closes the service before awaiting its active tick', async () => {
  const lifecycle = applicationLifecycle();
  const entered = Promise.withResolvers<void>(),
    tick = Promise.withResolvers<void>();
  let started = 0,
    shutdowns = 0;
  const owner = lifecycle.service('report', () => ({
    async close() {
      shutdowns++;
      tick.resolve();
    },
  }));
  lifecycle.register('deliverReports', () => {
    owner.get();
    started++;
    return () => {
      entered.resolve();
      return tick.promise;
    };
  });
  await lifecycle.apply('report', true, {
    operation: 'deliverReports',
    intervalSeconds: 5,
  });
  const edit = lifecycle.apply('report', true, {
    operation: 'deliverReports',
    intervalSeconds: 10,
  });
  await entered.promise;
  const stopping = lifecycle.apply('report', false);
  await flush();
  assert.equal(shutdowns, 1);
  await Promise.all([edit, stopping]);
  assert.equal(started, 1);
  await lifecycle.close();
});

test('a failed trigger drain cannot skip subsequent service cleanup', async () => {
  const lifecycle = applicationLifecycle();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let disposed = 0;
  const host = lifecycle.service('report', () => ({
    async close() {
      disposed++;
    },
  }));
  host.get();
  lifecycle.register('deliverReports', () => () => {
    entered.resolve();
    return finish.promise;
  });
  await lifecycle.apply('report', true, {
    operation: 'deliverReports',
    intervalSeconds: 1,
  });
  const paused = lifecycle.apply('report', true);
  await entered.promise;
  const closed = lifecycle.close();
  finish.reject(Error('failed timer'));
  await assert.rejects(paused, /failed timer/);
  await assert.rejects(closed, /failed timer/);
  assert.equal(disposed, 1);
});

test('a rejected cleanup does not poison queued reactivation', async () => {
  const lifecycle = applicationLifecycle();
  let starts = 0;
  lifecycle.background.set('topics', () => {
    starts++;
    return async () => {
      if (starts === 1) throw Error('cleanup failed');
    };
  });
  await lifecycle.apply('topics', true);
  const stop = lifecycle.apply('topics', false);
  const start = lifecycle.apply('topics', true);
  await assert.rejects(stop, /cleanup failed/);
  await start;
  assert.equal(starts, 2);
  await lifecycle.close();
});
