import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createReportService } from '../src/report/service.ts';
import { createSecretBox } from '../src/persistence/secrets.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createApiServer } from '../src/http/server.ts';
import type { ApiDependencies } from '../src/http/server.ts';
import { createPlatformTools } from '../src/ai/tools/index.ts';
import type { PlatformServices } from '../src/ai/tools/index.ts';
import { setup } from './helpers.ts';

for (const stage of ['read', 'capabilities', 'execute'] as const)
  test(`report sample close drains ${stage} and rejects new previews`, async () => {
    const app = await setup();
    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    let calls = 0;
    let observed: AbortSignal | undefined;
    const reports = createReportService({
      db: app.db,
      engine: app.engine,
      locks: createLockManager(),
      tokenBox: createSecretBox({ apiToken: 'fixture-only' }),
      capabilities: async () => {
        if (stage === 'capabilities') {
          entered.resolve();
          await held.promise;
        }
        return {};
      },
      execute: async (options) => {
        calls++;
        observed = options.signal;
        if (stage === 'execute') {
          entered.resolve();
          await held.promise;
        }
        return [];
      },
    });
    const query = app.db.query;
    const endpoint = (
      await reports.save({
        name: 'Lifecycle fixture',
        code: 'export default () => [];',
      })
    ).endpoint;
    if (stage === 'read')
      app.db.query = async (...args) => {
        if (args[0] === 'SELECT * FROM report_endpoints WHERE id=$1') {
          entered.resolve();
          await held.promise;
        }
        return query(...args);
      };
    const pending = reports.sample(endpoint.id, { body: {} }).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    let closing: Promise<void> | undefined;
    try {
      await entered.promise;
      const busyBeforeClose = reports.mediaBusy();
      let closed = false;
      closing = reports.close().then(() => {
        closed = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(closed, false);
      assert.equal(
        busyBeforeClose,
        true,
        'preview preparation owns temporary assets until it settles',
      );
      if (stage === 'execute') assert.equal(observed?.aborted, true);
      held.resolve();
      const result = await pending;
      await closing;
      assert.ok('error' in result);
      assert.equal(result.error.code, 'SERVICE_RESTARTED');
      assert.equal(calls, stage === 'execute' ? 1 : 0);
      app.db.query = query;
      await assert.rejects(reports.sample(endpoint.id, { body: {} }), {
        code: 'SERVICE_RESTARTED',
      });
      assert.equal(reports.mediaBusy(), false);
    } finally {
      held.resolve();
      app.db.query = query;
      await pending;
      await closing;
      await reports.close();
      await app.db.close();
    }
  });

test('report sample caller cancellation is independent and prevents a late preview result', async () => {
  const app = await setup();
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const held = Promise.withResolvers<void>();
  let calls = 0;
  const reports = createReportService({
    db: app.db,
    engine: app.engine,
    locks: createLockManager(),
    tokenBox: createSecretBox({ apiToken: 'fixture-only' }),
    execute: async (options) => {
      if (++calls === 1) {
        entered.resolve(options.signal);
        await held.promise;
      }
      return [];
    },
  });
  let pending: Promise<unknown> | undefined;
  try {
    const endpoint = (
      await reports.save({
        name: 'Cancellation fixture',
        code: 'export default () => [];',
      })
    ).endpoint;
    const cancel = new AbortController();
    pending = reports.sample(endpoint.id, { body: {} }, cancel.signal).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const observed = await entered.promise;
    cancel.abort();
    assert.equal(observed?.aborted, true);
    assert.deepEqual(
      (await reports.sample(endpoint.id, { body: {} })).items,
      [],
    );
    held.resolve();
    const result = (await pending) as { error?: { code: string } };
    assert.equal(result.error?.code, 'EXECUTION_CANCELLED');
  } finally {
    held.resolve();
    await pending;
    await reports.close();
    await app.db.close();
  }
});

test('report preview shared tool forwards its caller signal', async () => {
  const cancel = new AbortController();
  let observed: AbortSignal | undefined;
  const tools = createPlatformTools({
    reports: {
      sample: async (_id: string, _body: unknown, signal?: AbortSignal) => {
        observed = signal;
        return { items: [] };
      },
    },
  } as unknown as PlatformServices);
  await tools.invoke(
    'report_endpoints_sample',
    { id: '00000000-0000-4000-8000-000000000001', body: {} },
    { signal: cancel.signal },
  );
  assert.equal(observed, cancel.signal);
});

test('a cancelled report sample drains preparation and never dispatches its guest', async () => {
  const app = await setup();
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  let preparations = 0,
    executions = 0;
  const reports = createReportService({
    db: app.db,
    engine: app.engine,
    locks: createLockManager(),
    tokenBox: createSecretBox({ apiToken: 'fixture-only' }),
    capabilities: async () => {
      if (++preparations === 1) {
        entered.resolve();
        await held.promise;
      }
      return {};
    },
    execute: async () => {
      executions++;
      return [];
    },
  });
  let pending: Promise<unknown> | undefined;
  try {
    const endpoint = (
      await reports.save({
        name: 'Preparation fixture',
        code: 'export default () => [];',
      })
    ).endpoint;
    const cancel = new AbortController();
    pending = reports.sample(endpoint.id, { body: {} }, cancel.signal).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await entered.promise;
    cancel.abort();
    assert.deepEqual(
      (await reports.sample(endpoint.id, { body: {} })).items,
      [],
    );
    held.resolve();
    const result = (await pending) as { error?: { code: string } };
    assert.equal(result.error?.code, 'EXECUTION_CANCELLED');
    assert.equal(executions, 1, 'only the independent sample was executed');
    const before = preparations;
    await assert.rejects(
      reports.sample(endpoint.id, { body: {} }, cancel.signal),
      { code: 'EXECUTION_CANCELLED' },
    );
    assert.equal(
      preparations,
      before,
      'a pre-cancelled request cannot prepare resources',
    );
  } finally {
    held.resolve();
    await pending;
    await reports.close();
    await app.db.close();
  }
});

test('report preview HTTP disconnect forwards cancellation to the owning service', async () => {
  const app = await setup();
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const stopped = Promise.withResolvers<void>();
  const service = {
    sample: async (_id: string, _body: unknown, signal?: AbortSignal) => {
      entered.resolve(signal);
      if (!signal) return { items: [] };
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            stopped.resolve();
            resolve();
          },
          { once: true },
        );
      });
      return { items: [] };
    },
  };
  const token = 'report-lifecycle-fixture-token-only';
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
    dependencies: { reports: service } as unknown as ApiDependencies,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const cancel = new AbortController();
  const request = fetch(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/report-endpoints/00000000-0000-4000-8000-000000000001/sample`,
    {
      method: 'POST',
      signal: cancel.signal,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: '{}',
    },
  )
    .then((response) => response.text())
    .catch(() => undefined);
  try {
    const observed = await entered.promise;
    assert.ok(observed);
    cancel.abort();
    await Promise.race([
      stopped.promise,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(Error('fixture cancellation not forwarded')),
          1000,
        ).unref(),
      ),
    ]);
    assert.equal(observed.aborted, true);
  } finally {
    cancel.abort();
    await request;
    await server.shutdown();
    await app.db.close();
  }
});
