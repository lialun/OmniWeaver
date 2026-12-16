import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { applicationLifecycle } from '../src/applications/lifecycle.ts';
import { installReport } from '../src/report/installation.ts';
import { installResearch } from '../src/research/installation.ts';

test('report and research activate independently, respect pauses and release their own timers', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const lifecycle = applicationLifecycle();
  t.after(() => lifecycle.close());
  const calls: string[] = [];
  let enabled = false;
  const { reportEndpointExists } = installReport({
    lifecycle,
    applications: { enabled: (id) => id === 'report' && enabled },
    lowMemory: true,
    reports: () => ({
      async get(id) {
        calls.push(id);
        return undefined;
      },
      async recover() {
        calls.push('report recover');
      },
      async tick() {
        calls.push('report tick');
      },
    }),
  });
  installResearch({
    lifecycle,
    researchService: () => ({
      async recover() {
        calls.push('research recover');
      },
      async tick() {
        calls.push('research tick');
      },
    }),
  });
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  await assert.rejects(reportEndpointExists('blocked'), {
    code: 'APPLICATION_DISABLED',
  });
  await advance(10000);
  assert.deepEqual(calls, []);
  await lifecycle.prepare('report');
  enabled = true;
  await lifecycle.apply('report', true, {
    operation: 'deliverReports',
    intervalSeconds: 1,
  });
  await advance(4999);
  assert.deepEqual(calls, ['report recover']);
  await advance(1);
  assert.deepEqual(calls.splice(0), ['report recover', 'report tick']);
  await lifecycle.prepare('research');
  await lifecycle.apply('research', true, {
    operation: 'runDiscovery',
    intervalSeconds: 7,
  });
  await lifecycle.apply('report', true);
  assert.equal(await reportEndpointExists('lookup'), false);
  await advance(6999);
  assert.deepEqual(calls.splice(0), ['research recover', 'lookup']);
  await advance(1);
  await lifecycle.apply('research', false);
  await lifecycle.prepare('report');
  await lifecycle.apply('report', true, {
    operation: 'deliverReports',
    intervalSeconds: 8,
  });
  await advance(8000);
  assert.deepEqual(calls.splice(0), ['research tick', 'report tick']);
  enabled = false;
  await lifecycle.apply('report', false);
  await assert.rejects(reportEndpointExists('blocked'), {
    code: 'APPLICATION_DISABLED',
  });
  await advance(30000);
  assert.deepEqual(calls, []);
});

test('research deactivation drains admitted work and discards overlapping ticks', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const lifecycle = applicationLifecycle();
  const work = Promise.withResolvers<void>();
  let count = 0;
  installResearch({
    lifecycle,
    researchService: () => ({
      async recover() {},
      async tick() {
        count++;
        await work.promise;
      },
    }),
  });
  await lifecycle.apply('research', true, {
    operation: 'runDiscovery',
    intervalSeconds: 5,
  });
  t.mock.timers.tick(5000);
  await setImmediate();
  t.mock.timers.tick(15000);
  let stopped = false;
  const stop = lifecycle.apply('research', false).then(() => {
    stopped = true;
  });
  await setImmediate();
  assert.equal(stopped, false);
  work.resolve();
  await stop;
  t.mock.timers.tick(10000);
  await setImmediate();
  assert.equal(count, 1);
  await lifecycle.close();
});

test('inactive applications do not allocate services and a new activation resolves the current owner', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const lifecycle = applicationLifecycle();
  t.after(() => lifecycle.close());
  let active = false;
  let generation = 0;
  const reads: string[] = [];
  async function recover() {}
  async function tick() {}
  const { reportEndpointExists } = installReport({
    lifecycle,
    applications: { enabled: () => active },
    reports: () => {
      reads.push('report ' + generation);
      return {
        recover,
        tick,
        async get() {
          return undefined;
        },
      };
    },
  });
  installResearch({
    lifecycle,
    researchService: () => {
      reads.push('research ' + generation);
      return { recover, tick };
    },
  });
  await assert.rejects(reportEndpointExists('inactive'), {
    code: 'APPLICATION_DISABLED',
  });
  assert.deepEqual(reads, []);
  active = true;
  generation++;
  await lifecycle.prepare('report');
  await lifecycle.prepare('research');
  assert.deepEqual(reads.splice(0), ['report 1', 'research 1']);
  for (const id of ['report', 'research'] as const)
    await lifecycle.apply(id, false);
  generation++;
  await lifecycle.apply('research', true, {
    operation: 'runDiscovery',
    intervalSeconds: 5,
  });
  await reportEndpointExists('active');
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.deepEqual(reads, ['report 2', 'research 2']);
});
