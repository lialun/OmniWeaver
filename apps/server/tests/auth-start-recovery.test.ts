import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createAuthService } from '../src/auth/service.ts';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';
import { createApiServer, type ApiDependencies } from '../src/http/server.ts';
import { authSessionLimits } from '../src/auth/validation.ts';

const config = {
  driverKey: 'start-fixture',
  label: 'Start fixture',
  params: {},
  policy: {
    network: [],
    browserOrigins: [],
    cookieDomains: [],
    externalOrigins: [],
    callbackIssuers: [],
    secretCompute: false,
    secretPageOrigins: [],
    maxSessionSeconds: 600,
  },
  credentialTargets: [
    {
      output: 'token',
      secretName: 'fixture_token',
      format: 'secret',
      useAt: ['https://fixture.example'],
    },
  ],
  oauthProfiles: [],
  defaultMethod: 'token',
  useProxy: false,
};
async function fixture(
  options: {
    wait?: () => Promise<void>;
    terminal?: boolean;
    complete?: boolean;
  } = {},
) {
  const app = await setup();
  const store = createAuthStore(app.db, {
    apiToken: 'start-recovery-fixture-only-key',
  });
  let begins = 0;
  const auth = createAuthService({
    store,
    locks: createLockManager(),
    assets: createFileAssetStore('/tmp/ow-auth-start-fixture'),
    publicBaseUrl: 'https://platform.example',
    execute: async (options_) => {
      if (
        (options_.input as { event?: { type: string } }).event?.type === 'begin'
      ) {
        begins++;
        await options.wait?.();
      }
      return fixtureExecute(options_);
    },
  });
  await auth.saveDriver({
    key: config.driverKey,
    name: 'Start fixture',
    definition: {
      apiVersion: 1,
      defaultMethod: 'token',
      requiredCapabilities: options.complete ? ['values.format'] : [],
      methods: ['token', 'alternate'].map((id) => ({
        id,
        label: id,
        verification: 'optional',
        outputs: ['token'],
        requiredCapabilities: [],
      })),
      outputs: [
        {
          name: 'token',
          label: 'Fixture token',
          kind: 'secret',
          required: true,
        },
      ],
    },
    computations: {},
    code: `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';export default async(ctx:AuthContext):Promise<AuthOutput>=>${options.complete ? "({outcome:'complete',credentials:{token:await ctx.sdk.values.format('fixture-token','text')},verification:{status:'unverified'}})" : options.terminal ? "({outcome:'fail',code:'FIXTURE_ONLY',message:'Fixture finished'})" : "({outcome:'wait',state:{},interaction:{title:'Fixture approval',blocks:[{type:'text',text:'Continue fixture'}],fields:[],actions:[{id:'next',label:'Next',submitFields:[]}]}})"};`,
  });
  return {
    ...app,
    store,
    auth,
    begins: () => begins,
    close: async () => {
      await auth.close();
      await app.db.close();
    },
  };
}

test('one login intent coalesces preparation, recovers the current session and preserves distinct new intentions', async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let gate = true;
  const f = await fixture({
    wait: async () => {
      if (gate) {
        gate = false;
        entered.resolve();
        await release.promise;
      }
    },
  });
  try {
    const requestId = randomUUID();
    const first = f.auth.startNew(config, { requestId, clientId: 'owner-a' });
    const duplicate = f.auth.startNew(
      { ...config },
      { requestId, clientId: 'owner-a' },
    );
    await entered.promise;
    const recovered = await f.auth.startNew(config, {
      requestId,
      retry: true,
      clientId: 'owner-a',
    });
    assert.equal(recovered.status, 'validating');
    assert.equal(f.begins(), 1);
    await assert.rejects(
      f.auth.startNew(config, {
        requestId,
        retry: true,
        method: 'alternate',
        clientId: 'owner-a',
      }),
      { code: 'INPUT_CONFLICT' },
    );
    await assert.rejects(
      f.auth.startNew(config, { requestId, retry: true, clientId: 'owner-b' }),
      { code: 'LOGIN_SESSION_UNAVAILABLE' },
    );
    release.resolve();
    const [a, b] = await Promise.all([first, duplicate]);
    assert.equal(a.sessionId, b.sessionId);
    assert.equal(a.sessionId, recovered.sessionId);
    assert.equal(
      (
        await f.auth.startNew(config, {
          requestId,
          retry: true,
          clientId: 'owner-a',
        })
      ).status,
      'waiting_user',
    );
    const other = await f.auth.startNew(config, {
      requestId: randomUUID(),
      clientId: 'owner-a',
    });
    assert.notEqual(other.sessionId, a.sessionId);
    assert.equal(f.begins(), 2);
  } finally {
    release.resolve();
    await f.close();
  }
});

test('HTTP loss of a new-account acknowledgement resumes that session instead of launching another', async () => {
  const f = await fixture();
  const template = await f.auth.saveConnection(config);
  const ready = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let original: Awaited<ReturnType<typeof f.auth.siteLogin>> | undefined,
    first = true;
  const auth = {
    ...f.auth,
    siteLogin: async (...args: Parameters<typeof f.auth.siteLogin>) => {
      const view = await f.auth.siteLogin(...args);
      if (first) {
        first = false;
        original = view;
        ready.resolve();
        await release.promise;
      }
      return view;
    },
  };
  const token = 'auth-start-http-fixture-owner-token';
  const server = createApiServer({
    engine: f.engine,
    apiToken: token,
    dependencies: { auth, authStore: f.store } as ApiDependencies,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth/sites/${config.driverKey}/login`;
  const requestId = randomUUID(),
    body = { method: 'token', requestId, templateConnectionId: template.id };
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  const cancel = new AbortController();
  let pending: Promise<unknown> | undefined;
  try {
    pending = fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: cancel.signal,
    })
      .then((response) => response.json())
      .catch(() => undefined);
    await ready.promise;
    cancel.abort();
    await pending;
    release.resolve();
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, retry: true }),
    });
    assert.equal(response.status, 200);
    const resumed = await response.json();
    assert.equal(resumed.sessionId, original?.sessionId);
    assert.equal(f.begins(), 1);
    assert.equal((await f.auth.connections()).length, 1);
    await f.auth.cancel(resumed.sessionId);
    const terminal = await f.auth.siteLogin(config.driverKey, {
      method: 'token',
      requestId,
      retry: true,
      templateConnectionId: template.id,
    });
    assert.equal(terminal.status, 'cancelled');
    assert.equal(f.begins(), 1);
  } finally {
    release.resolve();
    cancel.abort();
    await pending;
    await server.shutdown();
    await f.close();
  }
});

test('unknown recovery never creates a new draft and a known terminal result is not executed again', async () => {
  const f = await fixture({ terminal: true });
  try {
    await assert.rejects(
      f.auth.startNew(config, { requestId: randomUUID(), retry: true }),
      { code: 'LOGIN_SESSION_UNAVAILABLE' },
    );
    await assert.rejects(f.auth.startNew(config, { retry: true }), {
      code: 'INVALID_ARGUMENT',
    });
    assert.equal(f.begins(), 0);
    assert.equal((await f.auth.connections()).length, 0);
    const requestId = randomUUID();
    const failed = await f.auth.startNew(config, { requestId });
    assert.equal(failed.status, 'failed');
    const savedDriver = (await f.auth.driver(config.driverKey))!;
    await f.auth.saveDriver({
      ...savedDriver,
      code: savedDriver.code + '\n// changed after this intent',
    });
    const again = await f.auth.startNew(config, { requestId, retry: true });
    assert.equal(again.sessionId, failed.sessionId);
    assert.equal(again.status, 'failed');
    assert.equal(f.begins(), 1);
  } finally {
    await f.close();
  }
});

test('login preparation reserves the four-session limit before concurrent asynchronous work', async () => {
  const f = await fixture();
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => f.auth.startNew(config)),
    );
    const accepted = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    assert.equal(accepted.length, authSessionLimits.activeLogins);
    const refused = results.find((result) => result.status === 'rejected');
    assert.equal(
      refused?.status === 'rejected' && refused.reason.code,
      'AUTH_LIMIT',
    );
    await f.auth.cancel(accepted[0].sessionId);
    assert.equal((await f.auth.startNew(config)).status, 'waiting_user');
    assert.equal(f.begins(), 5);
  } finally {
    await f.close();
  }
});

test('retained start requests are bounded while a duplicate result remains readable at capacity', async () => {
  const f = await fixture({ terminal: true });
  const ids = Array.from({ length: authSessionLimits.startRequests }, () =>
    randomUUID(),
  );
  try {
    for (const requestId of ids) await f.auth.startNew(config, { requestId });
    await assert.rejects(f.auth.startNew(config, { requestId: randomUUID() }), {
      code: 'AUTH_LIMIT',
    });
    assert.equal(
      (await f.auth.startNew(config, { requestId: ids[0], retry: true }))
        .status,
      'failed',
    );
    assert.equal(f.begins(), ids.length);
  } finally {
    await f.close();
  }
});

test('a committed account is recovered without another credential write and expiry never relaunches it', async (t) => {
  const f = await fixture({ complete: true });
  // Deadline scheduling subtracts elapsed wall time, whereas the receipt
  // starts a full ten minutes on completion. Freeze only the wall clock so
  // both delays are exact even across a millisecond boundary.
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const originalSet = globalThis.setTimeout;
  const retained: Array<{
    timer: ReturnType<typeof originalSet>;
    expire: () => void;
  }> = [];
  t.mock.method(globalThis, 'setTimeout', ((
    ...args: Parameters<typeof originalSet>
  ) => {
    const timer = Reflect.apply(originalSet, globalThis, args);
    if (args[1] === 600_000)
      retained.push({
        timer,
        expire: () => Reflect.apply(args[0], undefined, args.slice(2)),
      });
    return timer;
  }) as typeof originalSet);
  try {
    const requestId = randomUUID();
    const result = await f.auth.startNew(config, { requestId });
    assert.equal(result.status, 'succeeded');
    const connectionId = result.result.connectionId;
    const committed = await f.store.getConnection(connectionId);
    const recovered = await f.auth.startNew(config, { requestId, retry: true });
    assert.equal(recovered.sessionId, result.sessionId);
    assert.equal(recovered.status, 'succeeded');
    assert.equal(recovered.result.connectionId, connectionId);
    assert.equal(f.begins(), 1);
    assert.equal((await f.auth.connections()).length, 1);
    assert.deepEqual(await f.store.getConnection(connectionId), committed);
    assert.ok(
      retained.length >= 2,
      'Deadline and terminal receipt both have an owner.',
    );
    const terminal = retained.at(-1)!;
    clearTimeout(terminal.timer);
    terminal.expire();
    await assert.rejects(f.auth.startNew(config, { requestId, retry: true }), {
      code: 'LOGIN_SESSION_UNAVAILABLE',
    });
    assert.equal(f.begins(), 1);
    assert.equal((await f.auth.connections()).length, 1);
  } finally {
    await f.close();
    for (const entry of retained) clearTimeout(entry.timer);
    t.mock.restoreAll();
  }
});

test('a new service cannot mistake a forgotten intent for permission to reauthorize', async () => {
  const f = await fixture();
  const requestId = randomUUID();
  let freshBegins = 0;
  const fresh = createAuthService({
    store: f.store,
    locks: createLockManager(),
    assets: createFileAssetStore('/tmp/ow-auth-start-fixture'),
    publicBaseUrl: 'https://platform.example',
    execute: async (options) => {
      freshBegins++;
      return fixtureExecute(options);
    },
  });
  try {
    await f.auth.startNew(config, { requestId });
    await f.auth.close();
    await assert.rejects(f.auth.startNew(config, { requestId, retry: true }), {
      code: 'SERVICE_RESTARTED',
    });
    await assert.rejects(fresh.startNew(config, { requestId, retry: true }), {
      code: 'LOGIN_SESSION_UNAVAILABLE',
    });
    assert.equal(freshBegins, 0);
    assert.equal((await fresh.connections()).length, 0);
    assert.equal(
      (await fresh.startNew(config, { requestId: randomUUID() })).status,
      'waiting_user',
    );
    assert.equal(freshBegins, 1);
  } finally {
    await fresh.close();
    await f.close();
  }
});

test('failed preparation returns its reservation and shutdown drains a pending login before storage closes', async (t) => {
  const f = await fixture();
  const connection = await f.auth.saveConnection(config);
  const original = f.store.getConnection.bind(f.store);
  try {
    let fail = true;
    t.mock.method(f.store, 'getConnection', async (id: string) => {
      if (fail) {
        fail = false;
        throw new Error('Fixture preparation failure');
      }
      return original(id);
    });
    await assert.rejects(
      f.auth.start(connection.id),
      /Fixture preparation failure/,
    );
    const accepted = await Promise.all(
      Array.from({ length: 4 }, () => f.auth.startNew(config)),
    );
    assert.equal(accepted.length, 4);
    for (const session of accepted) await f.auth.cancel(session.sessionId);
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    t.mock.method(f.store, 'getConnection', async (id: string) => {
      entered.resolve();
      await release.promise;
      return original(id);
    });
    const pending = f.auth.start(connection.id);
    const outcome = pending.catch((error) => error);
    await entered.promise;
    let closed = false;
    const closing = f.auth.close().then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closed, false);
    release.resolve();
    await closing;
    assert.equal((await outcome).code, 'SERVICE_RESTARTED');
    assert.equal(f.begins(), 4);
  } finally {
    t.mock.restoreAll();
    await f.close();
  }
});

for (const recorded of [false, true]) {
  test(`client revocation drains pending login preparation with recorded intent ${recorded}`, async (t) => {
    const f = await fixture();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const requestId = recorded ? randomUUID() : undefined;
    let pending: Promise<unknown> | undefined,
      cancelling: Promise<void> | undefined;
    try {
      const connection = await f.auth.saveConnection(config);
      const independent = await f.auth.startNew(config, {
        clientId: 'independent',
      });
      const original = f.store.getConnection.bind(f.store);
      let first = true;
      t.mock.method(f.store, 'getConnection', async (id: string) => {
        if (first) {
          first = false;
          entered.resolve();
          await release.promise;
        }
        return original(id);
      });
      pending = f.auth
        .start(connection.id, { requestId, clientId: 'revoked' })
        .catch((error) => error);
      await entered.promise;
      let finished = false;
      cancelling = f.auth.cancelClient('revoked').then(() => {
        finished = true;
      });
      const duplicateCancel = f.auth.cancelClient('revoked');
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(
        finished,
        false,
        'Revocation must retain ownership of the pending read.',
      );
      await assert.rejects(f.auth.startNew(config, { clientId: 'revoked' }), {
        code: 'LOGIN_SESSION_UNAVAILABLE',
      });
      release.resolve();
      await Promise.all([cancelling, duplicateCancel]);
      const result = await pending;
      assert.ok(
        result instanceof Error &&
          'code' in result &&
          result.code === 'LOGIN_SESSION_UNAVAILABLE',
      );
      assert.equal(f.begins(), 1, 'Only the independent client has begun.');
      assert.equal(
        f.auth.getSession(independent.sessionId)?.status,
        'waiting_user',
      );
      if (recorded)
        await assert.rejects(
          f.auth.start(connection.id, {
            requestId,
            clientId: 'revoked',
            retry: true,
          }),
          { code: 'LOGIN_SESSION_UNAVAILABLE' },
        );
      const next = await Promise.all(
        Array.from({ length: 3 }, () => f.auth.startNew(config)),
      );
      assert.equal(
        next.length,
        3,
        'Revoked preparation released its capacity.',
      );
    } finally {
      release.resolve();
      await Promise.allSettled([pending, cancelling]);
      t.mock.restoreAll();
      await f.close();
    }
  });
}

test('client revocation waits for a credential commit already owned by its session and preserves the result', async (t) => {
  const f = await fixture({ complete: true });
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const original = f.store.commitCredentials.bind(f.store);
  t.mock.method(
    f.store,
    'commitCredentials',
    async (...args: Parameters<typeof original>) => {
      entered.resolve();
      await release.promise;
      return original(...args);
    },
  );
  let pending: ReturnType<typeof f.auth.startNew> | undefined,
    cancelling: Promise<void> | undefined;
  try {
    const requestId = randomUUID();
    pending = f.auth.startNew(config, { requestId, clientId: 'revoked' });
    await entered.promise;
    let finished = false;
    cancelling = f.auth.cancelClient('revoked').then(() => {
      finished = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    release.resolve();
    await cancelling;
    const result = await pending;
    assert.equal(result.status, 'succeeded');
    assert.equal((await f.auth.connections()).length, 1);
    assert.equal(f.begins(), 1);
    const recovered = await f.auth.startNew(config, {
      requestId,
      clientId: 'revoked',
      retry: true,
    });
    assert.equal(recovered.sessionId, result.sessionId);
    assert.equal(recovered.status, 'succeeded');
  } finally {
    release.resolve();
    await Promise.allSettled([pending, cancelling]);
    t.mock.restoreAll();
    await f.close();
  }
});

for (const kind of ['new', 'site'] as const) {
  test(`the four-slot admission includes the first driver/template read for ${kind} login`, async (t) => {
    const f = await fixture();
    const gate = Promise.withResolvers<void>();
    let paused = true,
      entered = 0;
    let pending:
      | Promise<
          PromiseSettledResult<Awaited<ReturnType<typeof f.auth.startNew>>>[]
        >
      | undefined;
    let duplicate: ReturnType<typeof f.auth.startNew> | undefined;
    try {
      await f.auth.saveConnection(config);
      const original = f.store.getDriver.bind(f.store);
      t.mock.method(f.store, 'getDriver', async (key: string) => {
        if (paused) {
          entered++;
          await gate.promise;
        }
        return original(key);
      });
      const ids = Array.from({ length: 5 }, () => randomUUID());
      const launch = (requestId: string, retry = false) =>
        kind === 'new'
          ? f.auth.startNew(config, { requestId, retry })
          : f.auth.siteLogin(config.driverKey, { requestId, retry });
      pending = Promise.allSettled(ids.map((id) => launch(id)));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(
        entered,
        authSessionLimits.activeLogins,
        'Rejected work must not enter its first asynchronous preparation.',
      );
      duplicate = launch(ids[0], true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(
        entered,
        authSessionLimits.activeLogins,
        'Recovery cannot reserve another slot.',
      );
      paused = false;
      gate.resolve();
      const results = await pending;
      const accepted = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      assert.equal(accepted.length, authSessionLimits.activeLogins);
      assert.equal(
        results.filter(
          (result) =>
            result.status === 'rejected' && result.reason.code === 'AUTH_LIMIT',
        ).length,
        1,
      );
      assert.equal((await duplicate).sessionId, accepted[0].sessionId);
      await f.auth.cancel(accepted[0].sessionId);
      assert.equal((await launch(randomUUID())).status, 'waiting_user');
    } finally {
      paused = false;
      gate.resolve();
      await Promise.allSettled([pending, duplicate]);
      t.mock.restoreAll();
      await f.close();
    }
  });
}

test('an existing connection resumes its active session until cancellation completes, then admits a fresh intent', async () => {
  const f = await fixture();
  try {
    const connection = await f.auth.saveConnection(config);
    const first = await f.auth.start(connection.id, {
      requestId: randomUUID(),
    });
    const resumed = await f.auth.start(connection.id, {
      requestId: randomUUID(),
    });
    assert.equal(resumed.sessionId, first.sessionId);
    assert.equal(f.begins(), 1);
    await f.auth.cancel(first.sessionId);
    const fresh = await f.auth.start(connection.id, {
      requestId: randomUUID(),
    });
    assert.notEqual(fresh.sessionId, first.sessionId);
    assert.equal(f.begins(), 2);
  } finally {
    await f.close();
  }
});

test('a reviewed driver revision protects concurrent authors and deletion preserves a newer installation',async t=>{
  const f=await fixture();
  t.after(()=>f.close());
  const {createPlatformTools}=await import('../src/ai/tools/index.ts');
  const tools=createPlatformTools({auth:f.auth} as import('../src/ai/tools/index.ts').PlatformServices);
  const {key,updatedAt,definition,code,computations,description}=(await f.auth.driver(config.driverKey))!;
  const input={key,expectedUpdatedAt:updatedAt,definition,code,computations,description};
  const results=await Promise.allSettled(['A','B'].map(name=>tools.invoke('auth_drivers_save',{...input,name})));
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(results.find(result=>result.status==='rejected')?.reason.code,'AUTH_DRIVER_CHANGED');
  const current=await f.auth.driver(key);
  assert.ok(current);
  assert.notEqual(current.updatedAt,updatedAt);
  const setting='auth:'+key+':app:fixture';
  await f.settingsStore.set(setting,'fixture-only');
  await assert.rejects(tools.invoke('auth_drivers_delete',{key,expectedUpdatedAt:updatedAt}),{code:'AUTH_DRIVER_CHANGED'});
  assert.equal(await f.settingsStore.get(setting),'fixture-only');
  await tools.invoke('auth_drivers_delete',{key,expectedUpdatedAt:current.updatedAt});
  assert.equal(await f.settingsStore.get(setting),undefined);
  assert.equal(await f.auth.driver(key),undefined);
});
