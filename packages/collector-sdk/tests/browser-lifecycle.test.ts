import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserRuntime } from '../src/host/index.ts';
import type { AssetStore } from '../src/host/assets.ts';

for (const owner of ['scope', 'runtime'] as const) {
  for (const failingWrite of [false, true]) {
    test(`${owner} close drains admitted screenshot persistence and concurrent close callers: failure=${failingWrite}`, async () => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let saved = false;
      const assets: AssetStore = {
        get: async () => undefined,
        save: async (input) => {
          entered.resolve();
          await release.promise;
          saved = true;
          if (failingWrite) throw new Error('Fixture asset write failed');
          return {
            assetId: 'a'.repeat(64),
            sha256: 'a'.repeat(64),
            bytes: input.bytes.length,
            contentType: input.contentType,
            sourceId: null,
            sourceUrl: input.sourceUrl,
            createdAt: new Date().toISOString(),
            storagePath: '',
          };
        },
      };
      const runtime = createBrowserRuntime({ headless: true });
      const scope = runtime.createScope({ assets });
      const independent =
        owner === 'scope' ? runtime.createScope({}) : undefined;
      let pending: Promise<unknown> | undefined;
      let closes: Promise<void>[] = [];
      try {
        const { sessionId } = (await scope.command(
          'open',
          null,
          {},
          new AbortController().signal,
        )) as { sessionId: string };
        const other = independent
          ? ((await independent.command(
              'open',
              null,
              {},
              new AbortController().signal,
            )) as { sessionId: string })
          : undefined;
        pending = scope
          .command('screenshot', sessionId, {}, new AbortController().signal)
          .then(
            (value) => ({ value }),
            (error) => ({ error }),
          );
        await entered.promise;
        const close = () =>
          owner === 'scope' ? scope.close() : runtime.close();
        const returned = [false, false];
        closes = returned.map((_, index) =>
          close().then(() => {
            returned[index] = true;
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(
          returned,
          [false, false],
          'Every close caller retains ownership of an admitted save.',
        );
        assert.equal(saved, false);
        await assert.rejects(
          scope.command('open', null, {}, new AbortController().signal),
          /BROWSER_UNAVAILABLE/,
        );
        release.resolve();
        await Promise.all([pending, ...closes]);
        assert.equal(saved, true);
        if (independent && other)
          assert.equal(
            await independent.command(
              'evaluate',
              other.sessionId,
              { expression: '1 + 1' },
              new AbortController().signal,
            ),
            2,
          );
        if (owner === 'runtime')
          assert.throws(() => runtime.createScope({}), /BROWSER_UNAVAILABLE/);
      } finally {
        release.resolve();
        await Promise.allSettled([...(pending ? [pending] : []), ...closes]);
        await independent?.close();
        await scope.close();
        await runtime.close();
      }
    });
  }

  test(`${owner} close drains a browser opening still loading host cookies`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const runtime = createBrowserRuntime({ headless: true });
    const scope = runtime.createScope({
      cookies: async () => {
        entered.resolve();
        await release.promise;
        return [];
      },
    });
    const pending = scope
      .command('open', null, {}, new AbortController().signal)
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    let closing: Promise<void> | undefined;
    try {
      await entered.promise;
      let returned = false;
      closing = (owner === 'scope' ? scope.close() : runtime.close()).then(
        () => {
          returned = true;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(
        returned,
        false,
        'Preparation is owned work even before a context exists.',
      );
      release.resolve();
      const result = await pending;
      assert.ok('error' in result);
      assert.match(String(result.error), /BROWSER_CANCELLED/);
      await closing;
    } finally {
      release.resolve();
      await pending;
      await closing;
      await scope.close();
      await runtime.close();
    }
  });
}
