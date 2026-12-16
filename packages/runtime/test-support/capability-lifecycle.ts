import assert from 'node:assert/strict';
import { compile } from '../src/compiler.ts';
import type { ExecuteOptions, JsonValue } from '../src/contracts.ts';

/** A durable host write has started when the guest returns, fails or cancels. */
export async function verifyCapabilityDrain(
  run: (options: ExecuteOptions) => Promise<JsonValue>,
  cleanupWaitMs = 150,
) {
  for (const mode of ['return', 'throw', 'cancel'] as const) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const control = new AbortController();
    let committed = false;
    let settled = false;
    const pending = run({
      prepared: await compile(
        `export default async (ctx: {write(): Promise<unknown>; started(): Promise<unknown>}) => {
        void ctx.write(); await ctx.started();
        ${mode === 'return' ? 'return 42;' : mode === 'throw' ? "throw new Error('FIXTURE_STOPPED');" : 'await new Promise(() => {});'}
      }`,
        { moduleName: 'drain-fixture', declarations: '', entryCheck: '' },
      ),
      input: {},
      contextFactory: `(_, call) => ({ write: () => call('write', []), started: () => call('started', []) })`,
      capabilities: {
        write: async (_args, signal) => {
          signal.addEventListener('abort', () => aborted.resolve(), {
            once: true,
          });
          entered.resolve();
          await release.promise;
          committed = true;
          return null;
        },
        started: async () => {
          await entered.promise;
          return null;
        },
      },
      signal: control.signal,
      limits: { timeoutMs: 20000 },
    }).then(
      (value) => {
        settled = true;
        return { value };
      },
      (error) => {
        settled = true;
        return { error };
      },
    );
    try {
      await entered.promise;
      if (mode === 'cancel') control.abort();
      await aborted.promise;
      // Give the executor its normal cleanup window while the durable write
      // remains independently gated. No production deadline is changed.
      await new Promise((resolve) => setTimeout(resolve, cleanupWaitMs));
      assert.equal(
        settled,
        false,
        `${mode}: execution released a running host write`,
      );
    } finally {
      release.resolve();
    }
    const outcome = await pending;
    assert.equal(committed, true);
    if (mode === 'return') assert.deepEqual(outcome, { value: 42 });
    else
      assert.match(
        String('error' in outcome ? outcome.error : ''),
        mode === 'cancel' ? /EXECUTION_CANCELLED/ : /FIXTURE_STOPPED/,
      );
  }
}
