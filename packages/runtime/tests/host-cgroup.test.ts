import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeHostBudget, prepareHostCgroup } from '../src/host-cgroup.ts';

test('aggregate host budget retains finite and unlimited values distinctly', () => {
  assert.deepEqual(decodeHostBudget('1073741824\n', '150000 100000\n'), {
    scope: 'container-namespace-root',
    memoryLimitBytes: 1073741824,
    cpuQuotaMicros: 150000,
    cpuPeriodMicros: 100000,
  });
  assert.deepEqual(decodeHostBudget('max', 'max 100000'), {
    scope: 'container-namespace-root',
    memoryLimitBytes: null,
    cpuQuotaMicros: null,
    cpuPeriodMicros: 100000,
  });
});
test('invalid kernel budget data cannot become a zero or approximate capacity', () => {
  for (const [memory, cpu] of [
    ['0', '100000 100000'],
    ['-1', '100000 100000'],
    ['9007199254740992', '100000 100000'],
    ['max', '0 100000'],
    ['max', 'max 0'],
    ['max', 'max 100000 unexpected'],
  ])
    assert.throws(
      () => decodeHostBudget(memory, cpu),
      /^Error: SANDBOX_CGROUP_UNAVAILABLE$/,
    );
});
test(
  'managed host preparation refuses unsupported local environments before mutation',
  { skip: process.platform === 'linux' },
  async () => {
    await assert.rejects(
      prepareHostCgroup(),
      /^Error: SANDBOX_CGROUP_UNAVAILABLE$/,
    );
  },
);
