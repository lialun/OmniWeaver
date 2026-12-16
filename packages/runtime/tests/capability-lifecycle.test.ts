import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExecutionError, compile } from '../src/index.ts';
import { fixtureExecute } from '../src/testing.ts';
import { verifyCapabilityDrain } from '../test-support/capability-lifecycle.ts';

test('fixture errors mark guest provenance but hide unmarked host capability details', async () => {
  for (const hostFailure of [false, true]) {
    const pending = fixtureExecute({
      prepared: await compile(
        hostFailure
          ? 'export default (ctx: {call(): Promise<unknown>}) => ctx.call();'
          : "export default () => { throw new Error('COLLECTOR_ERROR:AUTH_EXPIRED: fixture login expired'); };",
        { moduleName: 'fixture', declarations: '', entryCheck: '' },
      ),
      input: {},
      contextFactory:
        "(_input, call) => ({call: () => call('fixture.private', [])})",
      capabilities: {
        'fixture.private': async () => {
          throw new Error('EACCES: fixture-private host path');
        },
      },
    });
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof ExecutionError);
      assert.equal(
        error.message,
        hostFailure
          ? 'CAPABILITY_FAILED'
          : 'COLLECTOR_ERROR:AUTH_EXPIRED: fixture login expired',
      );
      return true;
    });
  }
});

test(
  'fixture execution drains started host effects before any terminal result',
  { timeout: 15000 },
  async () => {
    await verifyCapabilityDrain(fixtureExecute);
  },
);
