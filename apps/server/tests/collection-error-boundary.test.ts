import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import {
  createCollectorEngine,
  CollectionError,
} from '@omniweaver/collector-engine';
import type { EngineOptions } from '@omniweaver/collector-engine';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { SdkError } from '@omniweaver/collector-sdk/host';
import { setup } from './helpers.ts';
import { createApiServer } from '../src/http/server.ts';
import type { ApiDependencies } from '../src/http/server.ts';
import { createSourceService } from '../src/source/service.ts';
import { createLockManager } from '../src/persistence/locks.ts';

const input = {
  name: 'Failure provenance fixture',
  type: 'custom',
  url: 'https://fixture.example/provenance',
  enabled: false,
  code: "export default async () => [{ externalId: 'fixture', title: 'Fixture' }];",
};

for (const owner of ['engine', 'service'] as const)
  for (const method of ['POST', 'PUT'] as const)
    test(`source authoring forwards request cancellation: ${owner} ${method}`, async () => {
      const app = await setup();
      const saved = await app.engine.saveSource(input);
      const entered = Promise.withResolvers<AbortSignal | undefined>(),
        stopped = Promise.withResolvers<void>();
      const observe = (signal?: AbortSignal): Promise<never> => {
        entered.resolve(signal);
        if (!signal)
          return Promise.reject(new Error('fixture missing request signal'));
        return new Promise((_resolve, reject) => {
          const abort = () => {
            stopped.resolve();
            reject(new CollectionError('EXECUTION_CANCELLED'));
          };
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
        });
      };
      const sources = createSourceService({
        engine: app.engine,
        locks: createLockManager(),
      });
      if (owner === 'engine')
        app.engine.saveSource = async (_input, _id, signal) => observe(signal);
      else {
        sources.create = async (_input, signal) => observe(signal);
        sources.update = async (_id, _patch, signal) => observe(signal);
      }
      const token = 'source-authoring-signal-fixture-token';
      const server = createApiServer({
        engine: app.engine,
        apiToken: token,
        dependencies:
          owner === 'service' ? ({ sources } as ApiDependencies) : undefined,
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const cancel = new AbortController();
      let request: Promise<unknown> | undefined;
      try {
        request = fetch(
          `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sources${method === 'PUT' ? '/' + saved.id : ''}`,
          {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              ...(method==='PUT' && {'if-match':JSON.stringify(saved.updatedAt)}),
              'content-type': 'application/json',
            },
            body: JSON.stringify({ ...input, name: 'Cancelled change' }),
            signal: cancel.signal,
          },
        )
          .then((response) => response.text())
          .catch(() => undefined);
        const signal = await entered.promise;
        assert.ok(
          signal,
          'the HTTP adapter must forward its existing request owner',
        );
        cancel.abort();
        await Promise.race([
          stopped.promise,
          new Promise<never>((_resolve, reject) =>
            setTimeout(
              () => reject(new Error('fixture request did not cancel')),
              1000,
            ).unref(),
          ),
        ]);
        assert.equal((await app.store.getSource(saved.id))?.name, input.name);
        assert.equal((await app.store.listSources()).length, 1);
      } finally {
        cancel.abort();
        await request;
        await server.shutdown();
        await app.db.close();
      }
    });

test('HTTP preview reports a private host failure as a server failure', async (t) => {
  const app = await setup();
  let server: ReturnType<typeof createApiServer> | undefined;
  t.after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await app.db.close();
  });
  const engine = createCollectorEngine({
    store: app.store,
    capabilities: () => {
      throw new Error('EACCES: fixture-private host path');
    },
    execute: fixtureExecute,
  });
  const token = 'fixture-only-token-not-for-production';
  server = createApiServer({
    engine,
    apiToken: token,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const response = await fetch(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sources/preview`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(input),
    },
  );
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: 'COLLECTION_HOST_FAILED',
    message: 'COLLECTION_HOST_FAILED',
  });
});

test('ordinary host faults stay private in collection preview and durable terminal records', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource(input);
    for (const stage of [
      'capability preparation',
      'output validation',
      'persistence',
    ] as const) {
      for (const prefix of [
        'ENOENT',
        'SANDBOX_PROCESS_FAILED',
        'TYPE_ERROR',
        'COLLECTOR_ERROR:AUTH_EXPIRED',
      ]) {
        const hostFailure = Object.assign(
          new Error(`${prefix}: fixture-private host path and query`),
          { code: 'ENOENT' },
        );
        const fail = async (): Promise<never> => {
          throw hostFailure;
        };
        const options: EngineOptions = {
          store:
            stage === 'persistence'
              ? { ...app.store, complete: fail }
              : app.store,
          capabilities: stage === 'capability preparation' ? fail : () => ({}),
          validateItem: stage === 'output validation' ? fail : undefined,
          execute: fixtureExecute,
        };
        const engine = createCollectorEngine(options);
        if (stage !== 'persistence') {
          await assert.rejects(
            engine.preview(input, undefined, source.id),
            (error: unknown) => {
              assert.ok(error instanceof CollectionError);
              assert.equal(error.code, 'COLLECTION_HOST_FAILED');
              assert.equal(error.message, 'COLLECTION_HOST_FAILED');
              return true;
            },
          );
        }
        const run = await engine.runSource(source.id);
        assert.equal(run.status, 'failed');
        assert.equal(
          run.error,
          'COLLECTION_HOST_FAILED',
          `${stage}: ${prefix}`,
        );
        assert.equal(
          (await app.store.getRun(run.id))?.error,
          'COLLECTION_HOST_FAILED',
        );
        assert.equal(
          (await app.store.listSourceSummaries())[0].lastRun?.error,
          'COLLECTION_HOST_FAILED',
        );
      }
    }
    // Public failures still carry intentional diagnostics through the same path.
    const engine = createCollectorEngine({
      store: app.store,
      execute: fixtureExecute,
      capabilities: () => {
        throw new CollectionError('SOURCE_AUTH_REQUIRED', '请重新登录');
      },
    });
    assert.equal(
      (await engine.runSource(source.id)).error,
      'SOURCE_AUTH_REQUIRED: 请重新登录',
    );
    assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
  } finally {
    await app.db.close();
  }
});

test('import persistence faults use the same private host boundary', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource(input);
    const engine = createCollectorEngine({
      store: {
        ...app.store,
        completeImport: async () => {
          throw new Error('ENOENT: fixture-private query');
        },
      },
      capabilities: () => ({}),
      execute: fixtureExecute,
    });
    const run = await engine.importItems(source.id, [
      { externalId: 'fixture', title: 'Fixture' },
    ]);
    assert.equal(run.status, 'failed');
    assert.equal(run.error, 'COLLECTION_HOST_FAILED');
    assert.equal(
      (await app.store.getRun(run.id))?.error,
      'COLLECTION_HOST_FAILED',
    );
  } finally {
    await app.db.close();
  }
});

test('caught item-commit host faults still finalize as infrastructure failures', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource({
      ...input,
      code: `import type {CollectorContext} from '@omniweaver/collector-sdk';
        export default async (ctx:CollectorContext) => {
          try { await ctx.items.commit({externalId:'fixture',title:'Fixture'}); } catch {}
          return null;
        };`,
    });
    const engine = createCollectorEngine({
      store: {
        ...app.store,
        commitItem: async () => {
          throw new Error('EACCES: fixture-private host path');
        },
      },
      execute: fixtureExecute,
      capabilities: () => ({}),
    });
    const run = await engine.runSource(source.id);
    assert.equal(run.status, 'failed');
    assert.equal(run.error, 'COLLECTION_HOST_FAILED');
    assert.equal(
      (await app.store.getRun(run.id))?.error,
      'COLLECTION_HOST_FAILED',
    );
    assert.deepEqual(await app.store.listItems(source.id, 10, 0), []);
  } finally {
    await app.db.close();
  }
});

test('collection capability failures retain public categories and hide unmarked host exceptions', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource({
      ...input,
      code: `import type {CollectorContext} from '@omniweaver/collector-sdk';
        export default async(ctx:CollectorContext) => {
          await ctx.http.request({url:ctx.sourceUrl}); return [];
        };`,
    });
    for (const [error, expected] of [
      [
        new Error('EACCES: fixture-private host path'),
        'COLLECTION_HOST_FAILED',
      ],
      [
        new Error('COLLECTOR_ERROR:AUTH_EXPIRED: fixture-private query'),
        'COLLECTION_HOST_FAILED',
      ],
      [new SdkError('HTTP_TIMEOUT'), 'HTTP_TIMEOUT'],
      [
        new CollectionError('SOURCE_AUTH_REQUIRED', '请重新登录'),
        'SOURCE_AUTH_REQUIRED: 请重新登录',
      ],
    ] as const) {
      const engine = createCollectorEngine({
        store: app.store,
        execute: fixtureExecute,
        capabilities: () => ({
          'http.request': async () => {
            throw error;
          },
        }),
      });
      assert.equal((await engine.runSource(source.id)).error, expected);
    }
  } finally {
    await app.db.close();
  }
});
