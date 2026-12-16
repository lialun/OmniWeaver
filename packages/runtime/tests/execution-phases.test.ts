import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeRuntime } from '../src/index.ts';
import type { ExecutionPhase } from '../src/index.ts';

for (const throws of [false, true])
  test(`capacity observation preserves cancellation and slot ownership (observer throws=${throws})`, async () => {
    const slots = { active: 1 };
    const runtime = createNodeRuntime({ root: '/unused-phase-fixture', sharedSlots: slots, maxConcurrent: 1 });
    const cancel = new AbortController();
    const phases: ExecutionPhase[] = [];
    const timeout = setTimeout(() => cancel.abort(), 30);
    try {
      await assert.rejects(runtime.execute({
        prepared: { code: 'export default () => null;', hash: 'fixture' },
        input: null, contextFactory: 'x => x', capabilities: {},
        waitForCapacity: true, signal: cancel.signal,
        onPhase: (phase) => {
          phases.push(phase);
          if (throws) throw Error('private observer error');
        },
      }), { name: 'AbortError' });
      assert.deepEqual(phases, ['capacity']);
      assert.equal(slots.active, 1, 'a waiting caller never owned the active slot');
    } finally {
      clearTimeout(timeout);
    }
  });
