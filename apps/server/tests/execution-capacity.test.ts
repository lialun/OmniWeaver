import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executionPlan,
  collectionAllowance,
} from '../src/execution-capacity.ts';

test('CPU and memory bound new bursts without stopping progress or sharing nested work', () => {
  const mib = 1024 * 1024;
  const small = executionPlan(false, false, 1024 * mib, 8);
  const bigger = executionPlan(false, false, 4096 * mib, 8);
  assert.ok(bigger.collections > small.collections);
  assert.ok(
    executionPlan(false, false, 4096 * mib, 1).collections < bigger.collections,
  );
  for (const compact of [false, true]) {
    const single = executionPlan(true, compact, 256 * mib, 1);
    assert.equal(single.collections, 1);
    assert.equal(single.workflows, 1);
    assert.equal(single.modelAdapters, 1);
    assert.equal(single.authComputations, 1);
  }
  const sample = {
    currentBytes: 2048 * mib,
    workingSetBytes: 1536 * mib,
    anonymousBytes: 1300 * mib,
    limitBytes: 2048 * mib,
    oomKills: 0,
  };
  assert.equal(collectionAllowance(8, sample), 2);
  assert.equal(
    collectionAllowance(8, { ...sample, workingSetBytes: 2048 * mib }),
    1,
  );
  assert.equal(collectionAllowance(8, null), 8);
  assert.equal(collectionAllowance(1, { ...sample, workingSetBytes: 0 }), 1);
});
