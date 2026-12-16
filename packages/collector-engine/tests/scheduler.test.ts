import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startScheduler } from '../src/scheduler.ts';

test('scheduler stop drains the already-started completion callback', async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const scheduler = startScheduler(
    {
      listDue: async () => ['source'],
      runSource: async () => ({ status: 'failed' }),
    },
    {
      pollMs: 60_000,
      onRunFinished: async () => {
        entered.resolve();
        await finish.promise;
      },
    },
  );
  try {
    await entered.promise;
    let stopped = false;
    const stop = scheduler.stop().then(() => {
      stopped = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      stopped,
      false,
      'Dependencies must stay alive until the callback finishes.',
    );
    finish.resolve();
    await stop;
    assert.equal(stopped, true);
  } finally {
    finish.resolve();
    await scheduler.stop();
  }
});

test('scheduler reports completion callback failure once and drains it on stop', async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const failure = new Error('fixture completion failure');
  const errors: unknown[] = [];
  const scheduler = startScheduler(
    {
      listDue: async () => ['source'],
      runSource: async () => ({ status: 'failed' }),
    },
    {
      pollMs: 60_000,
      onRunFinished: async () => {
        entered.resolve();
        await finish.promise;
        throw failure;
      },
      onError: (error) => {
        errors.push(error);
      },
    },
  );
  try {
    await entered.promise;
    const stop = scheduler.stop();
    finish.resolve();
    await stop;
    assert.deepEqual(errors, [failure]);
  } finally {
    finish.resolve();
    await scheduler.stop();
  }
});

test(
  'one execution slot drains due work before the idle polling interval without overlapping or spinning on an empty queue',
  { timeout: 3000 },
  async () => {
    const due = ['a', 'b', 'c'];
    const runs: string[] = [];
    const empty = Promise.withResolvers<void>();
    let reading = 0,
      peakReads = 0,
      active = 0,
      peak = 0,
      polls = 0;
    const scheduler = startScheduler(
      {
        async listDue(limit) {
          polls++;
          peakReads = Math.max(peakReads, ++reading);
          await new Promise((resolve) => setImmediate(resolve));
          reading--;
          if (!due.length) empty.resolve();
          return due.splice(0, limit);
        },
        async runSource(id) {
          peak = Math.max(peak, ++active);
          runs.push(id);
          await new Promise((resolve) => setTimeout(resolve, 2));
          active--;
          return { status: id === 'a' ? 'failed' : 'succeeded' };
        },
      },
      { concurrency: 1, pollMs: 60000 },
    );
    try {
      const deadline = AbortSignal.timeout(2000);
      await Promise.race([
        empty.promise,
        new Promise<never>((_, reject) =>
          deadline.addEventListener(
            'abort',
            () => reject(Error('Backlog stalled')),
            { once: true },
          ),
        ),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.deepEqual(runs, ['a', 'b', 'c']);
      assert.equal(peak, 1);
      assert.equal(peakReads, 1);
      assert.equal(polls, 4);
    } finally {
      await scheduler.stop();
    }
  },
);

test('an admission rejection without a committed run does not cause a busy retry loop', async () => {
  const first = Promise.withResolvers<void>();
  let attempts = 0;
  const scheduler = startScheduler(
    {
      async listDue() {
        return ['busy'];
      },
      async runSource() {
        attempts++;
        first.resolve();
        throw Error('Transient admission rejection');
      },
    },
    { concurrency: 1, pollMs: 60000 },
  );
  try {
    await first.promise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(attempts, 1);
  } finally {
    await scheduler.stop();
  }
});

test('a lower live memory allowance can release a new slot even when the configured limit is larger', async () => {
  const outstanding = ['one', 'two', 'three'];
  const observed: string[] = [];
  const done = Promise.withResolvers<void>();
  const scheduler = startScheduler(
    {
      async listDue(free) {
        return outstanding.splice(0, Math.min(1, free));
      },
      async runSource(id) {
        observed.push(id);
        if (!outstanding.length) done.resolve();
        return { status: 'succeeded' };
      },
    },
    { concurrency: 4, pollMs: 60_000 },
  );
  try {
    const deadline = AbortSignal.timeout(1000);
    await Promise.race([
      done.promise,
      new Promise<void>((resolve) =>
        deadline.addEventListener('abort', () => resolve(), { once: true }),
      ),
    ]);
    assert.deepEqual(observed, ['one', 'two', 'three']);
  } finally {
    await scheduler.stop();
  }
});

test('pausing automatic collection drains the admitted source without cancelling it or claiming the next one', async () => {
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const finish = Promise.withResolvers<void>();
  let admitted = 0;
  const scheduler = startScheduler(
    {
      listDue: async () => ['a', 'b'],
      runSource: async (_, signal) => {
        admitted++;
        started.resolve(signal);
        await finish.promise;
        return { status: 'succeeded' };
      },
    },
    { concurrency: 1 },
  );
  const signal = await started.promise;
  const stop = scheduler.stop(false);
  const cancelled = signal?.aborted;
  finish.resolve();
  await stop;
  assert.equal(cancelled, false);
  assert.equal(admitted, 1);
});
