import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createAuthService } from '../src/auth/service.ts';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { setup, seedDriver, seedConnection } from './helpers.ts';

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const close = (server: Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

async function terminal(
  auth: ReturnType<typeof createAuthService>,
  id: string,
) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const result = auth.getSession(id);
    if (
      result &&
      result.status !== 'waiting_user' &&
      result.status !== 'validating'
    )
      return result;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  throw Error('Fixture login did not reach a terminal state');
}

async function oauthFixture(
  origin: string,
  options: Partial<Parameters<typeof createAuthService>[0]> = {},
  config: {
    useProxy?: boolean;
    grant?: 'authorization_code' | 'device_code';
    clientAuthentication?: 'client_secret_post' | 'client_secret_basic';
    clientId?: string;
    clientSecret?: string;
  } = {},
) {
  const app = await setup();
  const store = createAuthStore(app.db, {
    apiToken: 'fixture-only-auth-network-key',
  });
  await seedDriver(app.db, {
    key: 'network-fixture',
    definition: {
      apiVersion: 1,
      defaultMethod: 'oauth',
      requiredCapabilities: [],
      methods: [
        {
          id: 'oauth',
          label: 'OAuth',
          verification: 'required',
          outputs: ['bundle'],
          requiredCapabilities: [
            `oauth2.${config.grant ?? 'authorization_code'}`,
            'protocol.status',
          ],
        },
      ],
      outputs: [
        { name: 'bundle', label: 'Bundle', kind: 'oauth2', required: true },
      ],
    },
    code: `import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';
      export default async function(ctx: AuthContext): Promise<AuthOutput> {
        if (ctx.event.type === 'begin') {
          const started = await ctx.sdk.oauth2.begin({ profile: 'fixture', grant: '${config.grant ?? 'authorization_code'}' });
          return { outcome:'wait',state:{},interaction:{title:'Fixture',blocks:started.blocks,fields:[],actions:[]} };
        }
        if (ctx.event.type === 'protocol' && ctx.event.status === 'completed') {
          const status = await ctx.sdk.protocol.status(ctx.event.operation);
          if (status.status !== 'completed') return { outcome:'fail',code:'FIXTURE_PROTOCOL_FAILED',message:'Protocol incomplete' };
          return { outcome:'complete',credentials:{bundle:ctx.event.result!},verification:{status:'verified',evidence:status.evidence!} };
        }
        return { outcome:'fail',code:'FIXTURE_PROTOCOL_FAILED',message:'Protocol failed' };
      }`,
  });
  await seedConnection(app.db, {
    key: 'network-connection',
    driverKey: 'network-fixture',
    policy: {
      network: [],
      browserOrigins: [],
      cookieDomains: [],
      externalOrigins: [origin],
      callbackIssuers: [],
      secretCompute: false,
      secretPageOrigins: [],
      maxSessionSeconds: 60,
    },
    credentialTargets: [
      {
        output: 'bundle',
        secretName: 'bundle',
        format: 'oauth2',
        useAt: [origin],
      },
    ],
    oauthProfiles: [
      {
        id: 'fixture',
        authorizationEndpoint: origin + '/authorize',
        deviceAuthorizationEndpoint: origin + '/device',
        tokenEndpoint: origin + '/token',
        clientId: config.clientId ?? 'fixture-client',
        clientAuthentication:
          config.clientAuthentication ?? 'client_secret_post',
        clientSecretName: 'fixture-secret',
        scopes: [],
        allowedParameters: [],
        resourceOrigins: [origin],
      },
    ],
    defaultMethod: 'oauth',
    useProxy: config.useProxy ?? false,
  });
  await store.setApplicationSecret(
    'network-fixture',
    'fixture-secret',
    config.clientSecret ?? 'fixture-only-client-secret',
  );
  const auth = createAuthService({
    store,
    execute: fixtureExecute,
    locks: createLockManager(),
    publicBaseUrl: 'https://platform.example',
    assets: {
      save: async () => {
        throw Error('No asset write expected');
      },
      get: async () => undefined,
    },
    ...options,
  });
  const started = await auth.start('network-connection', { method: 'oauth' });
  const link =
    started.status === 'waiting_user'
      ? started.interaction.blocks.find((block) => block.type === 'link')
      : undefined;
  const callback = () => {
    assert.ok(link?.type === 'link', JSON.stringify(started));
    return auth.handleOAuthCallback(
      'network-connection',
      'fixture',
      new URLSearchParams({
        state: new URL(link.href).searchParams.get('state')!,
        code: 'fixture-only-auth-code',
      }),
    );
  };
  return {
    auth,
    store,
    started,
    callback,
    close: async () => {
      await auth.close();
      await app.db.close();
    },
  };
}

test('OAuth token exchange refuses redirects before any credential-bearing request reaches the second origin', async (t) => {
  let secondRequests = 0;
  const second = createServer((_request, response) => {
    secondRequests++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ access_token: 'fixture-access' }));
  });
  const secondOrigin = await listen(second);
  t.after(() => close(second));
  const first = createServer((_request, response) => {
    response.writeHead(307, { location: secondOrigin + '/leak' });
    response.end();
  });
  const firstOrigin = await listen(first);
  t.after(() => close(first));
  const fixture = await oauthFixture(firstOrigin, {
    privateNetworkAllowlist: async () => ['127.0.0.1/32'],
  });
  try {
    const result = await fixture.callback();
    assert.equal(secondRequests, 0);
    assert.equal(result.status, 'failed');
    assert.equal(
      await fixture.store.getCredentialBundle('network-connection', 'bundle'),
      undefined,
    );
  } finally {
    await fixture.close();
    await Promise.all([close(first), close(second)]);
  }
});

test('OAuth token exchange enforces the host private-network policy', async (t) => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ access_token: 'fixture-access' }));
  });
  const origin = await listen(server);
  t.after(() => close(server));
  const fixture = await oauthFixture(origin);
  try {
    assert.equal((await fixture.callback()).status, 'failed');
    assert.equal(requests, 0);
  } finally {
    await fixture.close();
    await close(server);
  }
});

for (const action of ['cancel', 'close'] as const)
  test(`OAuth token exchange is aborted and drained on ${action}`, async (t) => {
    const receiving = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    let tokenResponseSent = false;
    const server = createServer((_request, response) => {
      receiving.resolve();
      const timer = setTimeout(() => {
        tokenResponseSent = true;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ access_token: 'late-fixture-access' }));
      }, 800);
      response.on('close', () => {
        clearTimeout(timer);
        disconnected.resolve();
      });
    });
    const origin = await listen(server);
    t.after(() => close(server));
    const fixture = await oauthFixture(origin, {
      privateNetworkAllowlist: async () => ['127.0.0.1/32'],
    });
    try {
      const exchanging = fixture.callback();
      await receiving.promise;
      if (action === 'cancel')
        await fixture.auth.cancel(fixture.started.sessionId);
      else await fixture.auth.close();
      await exchanging;
      await disconnected.promise;
      assert.equal(
        tokenResponseSent,
        false,
        'request continued after the login owner stopped',
      );
      assert.equal(
        await fixture.store.getCredentialBundle('network-connection', 'bundle'),
        undefined,
      );
    } finally {
      await fixture.close();
      await close(server);
    }
  });

for (const mode of ['start', 'verify'] as const)
  test(`auth close drains ${mode} preparation and rejects new work`, async () => {
    const fixture = await oauthFixture('https://identity.example');
    await fixture.auth.close();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let executions = 0;
    const locks = createLockManager();
    const auth = createAuthService({
      store: {
        ...fixture.store,
        getConnection: async (key) => {
          entered.resolve();
          await gate.promise;
          return fixture.store.getConnection(key);
        },
      },
      execute: async (options) => {
        executions++;
        return fixtureExecute(options);
      },
      assets: {
        save: async () => {
          throw Error('No asset write expected');
        },
        get: async () => undefined,
      },
      locks,
      publicBaseUrl: 'https://platform.example',
    });
    try {
      const starting = Promise.allSettled([
        mode === 'start'
          ? auth.start('network-connection', { method: 'oauth' })
          : auth.verify('network-connection', 'oauth'),
      ]);
      await entered.promise;
      let closed = false;
      const closing = auth.close().then(() => {
        closed = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const closedBeforePreparation = closed;
      gate.resolve();
      const [result] = await starting;
      await closing;
      assert.equal(closedBeforePreparation, false);
      assert.equal(result.status, 'rejected');
      if (result.status === 'rejected')
        assert.equal(result.reason.code, 'SERVICE_RESTARTED');
      assert.equal(executions, 0);
      await assert.rejects(auth.start('network-connection', { method: 'oauth' }), {
        code: 'SERVICE_RESTARTED',
      });
      const lock = locks.acquire('auth:network-connection', 'after close');
      lock.release();
    } finally {
      gate.resolve();
      await auth.close();
      await fixture.close();
    }
  });

for (const useProxy of [false, true])
  test(`OAuth token requests honor connection proxy selection: ${useProxy}`, async (t) => {
    let directRequests = 0;
    let proxyRequests = 0;
    let proxyReads = 0;
    const target = createServer((_request, response) => {
      directRequests++;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ access_token: 'direct-fixture-access' }));
    });
    const origin = await listen(target);
    t.after(() => close(target));
    const proxy = createServer((_request, response) => {
      proxyRequests++;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ access_token: 'proxy-fixture-access' }));
    });
    const proxyOrigin = await listen(proxy);
    t.after(() => close(proxy));
    const fixture = await oauthFixture(
      origin,
      {
        privateNetworkAllowlist: async () => ['127.0.0.1/32'],
        proxyProvider: async () => {
          proxyReads++;
          return proxyOrigin;
        },
      },
      { useProxy },
    );
    try {
      assert.equal((await fixture.callback()).status, 'completed');
      assert.equal(directRequests, useProxy ? 0 : 1);
      assert.equal(proxyRequests, useProxy ? 1 : 0);
      assert.equal(proxyReads, useProxy ? 1 : 0);
      const value = await fixture.store.getCredentialBundle(
        'network-connection',
        'bundle',
      );
      assert.equal(
        JSON.parse(value!.value).access_token,
        useProxy ? 'proxy-fixture-access' : 'direct-fixture-access',
      );
    } finally {
      await fixture.close();
    }
  });

for (const fails of [false, true])
  test(`cancelling an auth credential commit retains the connection lock until persistence settles: ${fails}`, async () => {
    const fixture = await oauthFixture('https://identity.example');
    await fixture.auth.close();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const locks = createLockManager();
    const auth = createAuthService({
      store: {
        ...fixture.store,
        commitCredentials: async (input) => {
          entered.resolve();
          await gate.promise;
          if (fails) throw Error('fixture-private-persistence-failure');
          return fixture.store.commitCredentials(input);
        },
      },
      execute: fixtureExecute,
      request: async (url) => ({
        url,
        status: 200,
        headers: {},
        setCookies: [],
        body: Buffer.from(
          JSON.stringify({ access_token: 'fixture-committed-token' }),
        ),
      }),
      assets: {
        save: async () => {
          throw Error('No assets expected');
        },
        get: async () => undefined,
      },
      locks,
      publicBaseUrl: 'https://platform.example',
    });
    try {
      const started = await auth.start('network-connection', { method: 'oauth' });
      assert.equal(started.status, 'waiting_user');
      const link = started.interaction.blocks.find(
        (block) => block.type === 'link',
      );
      assert.ok(link?.type === 'link');
      const callback = auth.handleOAuthCallback(
        'network-connection',
        'fixture',
        new URLSearchParams({
          code: 'fixture-code',
          state: new URL(link.href).searchParams.get('state')!,
        }),
      );
      await entered.promise;
      const cancelling = auth.cancel(started.sessionId);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const lockedDuringCommit = locks.has('auth:network-connection');
      gate.resolve();
      await callback;
      const result = await cancelling;
      assert.equal(
        lockedDuringCommit,
        true,
        'cancel released a connection still owned by an in-flight credential write',
      );
      assert.equal(result.status, fails ? 'cancelled' : 'succeeded');
      assert.equal(
        Boolean(
          await fixture.store.getCredentialBundle(
            'network-connection',
            'bundle',
          ),
        ),
        !fails,
      );
      assert.equal(locks.has('auth:network-connection'), false);
      assert.doesNotMatch(
        JSON.stringify(result),
        /fixture-private-persistence-failure/,
      );
    } finally {
      gate.resolve();
      await auth.close();
      await fixture.close();
    }
  });

test('OAuth Basic credentials use form encoding for the client ID and secret', async (t) => {
  let authorization: string | undefined;
  const server = createServer((request, response) => {
    authorization = request.headers.authorization;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ access_token: 'fixture-access' }));
  });
  const origin = await listen(server);
  t.after(() => close(server));
  const fixture = await oauthFixture(
    origin,
    { privateNetworkAllowlist: async () => ['127.0.0.1/32'] },
    {
      clientAuthentication: 'client_secret_basic',
      clientId: 'fixture:client +',
      clientSecret: 'fixture:secret +雪',
    },
  );
  try {
    assert.equal((await fixture.callback()).status, 'completed');
    assert.equal(
      Buffer.from(authorization!.slice(6), 'base64').toString(),
      'fixture%3Aclient+%2B:fixture%3Asecret+%2B%E9%9B%AA',
    );
  } finally {
    await fixture.close();
  }
});

test('OAuth raw begin cannot use a grant missing from the current method capabilities', async () => {
  let refused = false;
  let requests = 0;
  const fixture = await oauthFixture('https://identity.example', {
    execute: async (options) => {
      try {
        await options.capabilities['auth.oauth2.begin']!(
          [{ profile: 'fixture', grant: 'device_code' }],
          options.signal!,
        );
      } catch (error) {
        refused =
          error instanceof Error && error.message === 'AUTH_OAUTH_GRANT_DENIED';
      }
      return fixtureExecute(options);
    },
    request: async (url) => {
      requests++;
      return {
        url,
        status: 200,
        headers: {},
        setCookies: [],
        body: Buffer.from(
          JSON.stringify({
            device_code: 'private-device',
            user_code: 'PUBLIC',
            verification_uri: 'https://identity.example/verify',
            expires_in: 60,
          }),
        ),
      };
    },
  });
  try {
    assert.equal(refused, true);
    assert.equal(requests, 0);
    assert.equal(fixture.started.status, 'waiting_user');
  } finally {
    await fixture.close();
  }
});

for (const invalid of [
  'interval-overflow',
  'negative-interval',
  'missing-expiry',
] as const)
  test(`device authorization rejects invalid protocol timing: ${invalid}`, async () => {
    let requests = 0;
    const body = JSON.stringify({
      device_code: 'private-device',
      user_code: 'PUBLIC',
      verification_uri: 'https://identity.example/verify',
      ...(invalid !== 'missing-expiry' ? { expires_in: 30 } : {}),
      interval: invalid === 'negative-interval' ? -1 : 1,
    }).replace(
      '"interval":1',
      invalid === 'interval-overflow' ? '"interval":1e309' : '"interval":1',
    );
    const fixture = await oauthFixture(
      'https://identity.example',
      {
        request: async (url) => {
          requests++;
          return {
            url,
            status: 200,
            headers: {},
            setCookies: [],
            body: Buffer.from(body),
          };
        },
      },
      { grant: 'device_code' },
    );
    try {
      assert.equal(fixture.started.status, 'failed');
      assert.equal(fixture.started.error.code, 'AUTH_OAUTH_DEVICE_FAILED');
      assert.equal(requests, 1);
    } finally {
      await fixture.close();
    }
  });

for (const expires of [false, true])
  test(`device polling preserves privacy and respects the device expiry: ${expires}`, async (t) => {
    let tokenRequests = 0;
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      if (request.url === '/device')
        response.end(
          JSON.stringify({
            device_code: 'fixture-private-device',
            user_code: 'PUBLIC-CODE',
            verification_uri: origin + '/verify',
            verification_uri_complete: origin + '/verify?user_code=PUBLIC-CODE',
            expires_in: expires ? 1 : 30,
            interval: expires ? 5 : 1,
          }),
        );
      else {
        tokenRequests++;
        response.end(JSON.stringify({ access_token: 'fixture-device-access' }));
      }
    });
    const origin = await listen(server);
    t.after(() => close(server));
    const fixture = await oauthFixture(
      origin,
      { privateNetworkAllowlist: async () => ['127.0.0.1/32'] },
      { grant: 'device_code' },
    );
    try {
      assert.equal(
        fixture.started.status,
        'waiting_user',
        JSON.stringify(fixture.started),
      );
      assert.doesNotMatch(
        JSON.stringify(fixture.started),
        /fixture-private-device/,
      );
      assert.ok(
        fixture.started.interaction.blocks.some(
          (block) =>
            block.type === 'link' &&
            block.href.endsWith('/verify?user_code=PUBLIC-CODE'),
        ),
      );
      const result = await terminal(fixture.auth, fixture.started.sessionId);
      assert.equal(result.status, expires ? 'expired' : 'succeeded');
      assert.equal(tokenRequests, expires ? 0 : 1);
      assert.equal(
        Boolean(
          await fixture.store.getCredentialBundle(
            'network-connection',
            'bundle',
          ),
        ),
        !expires,
      );
    } finally {
      await fixture.close();
    }
  });

for (const scenario of ['slow_down', 'network'] as const)
  test(`device polling retains its interval across ${scenario} and stops on cancel`, async (t) => {
    let clockEnabled = false;
    const polls: number[] = [];
    const fixture = await oauthFixture(
      'https://identity.example',
      {
        execute: async (options) => {
          if (!clockEnabled) {
            t.mock.timers.enable({
              apis: ['Date', 'setTimeout'],
              now: Date.now(),
            });
            clockEnabled = true;
          }
          return fixtureExecute(options);
        },
        request: async (url) => {
          if (url.endsWith('/device'))
            return {
              url,
              status: 200,
              headers: {},
              setCookies: [],
              body: Buffer.from(
                JSON.stringify({
                  device_code: 'private-device',
                  user_code: 'PUBLIC',
                  verification_uri: 'https://identity.example/verify',
                  expires_in: 60,
                  interval: 1,
                }),
              ),
            };
          polls.push(Date.now());
          if (polls.length === 1 && scenario === 'network')
            throw Error('HTTP_FAILED');
          return {
            url,
            status: 400,
            headers: {},
            setCookies: [],
            body: Buffer.from(
              JSON.stringify({
                error:
                  polls.length === 1 ? 'slow_down' : 'authorization_pending',
              }),
            ),
          };
        },
      },
      { grant: 'device_code' },
    );
    const secretReads = new Set<Promise<unknown>>();
    const readSecret = fixture.store.getApplicationSecret.bind(fixture.store);
    fixture.store.getApplicationSecret = (...args) => {
      const pending = readSecret(...args);
      secretReads.add(pending);
      void pending.then(
        () => secretReads.delete(pending),
        () => secretReads.delete(pending),
      );
      return pending;
    };
    const advance = async (ms: number) => {
      t.mock.timers.tick(ms);
      await Promise.allSettled([...secretReads]);
      await new Promise<void>((resolve) => setImmediate(resolve));
    };
    try {
      assert.equal(fixture.started.status, 'waiting_user');
      await advance(999);
      assert.equal(polls.length, 0);
      await advance(1);
      assert.equal(polls.length, 1);
      const interval = scenario === 'slow_down' ? 6000 : 2000;
      await advance(interval - 1);
      assert.equal(polls.length, 1);
      await advance(1);
      assert.equal(polls.length, 2);
      assert.equal(polls[1]! - polls[0]!, interval);
      await advance(interval - 1);
      assert.equal(polls.length, 2);
      await advance(1);
      assert.equal(polls.length, 3);
      await fixture.auth.cancel(fixture.started.sessionId);
      await advance(60_000);
      assert.equal(polls.length, 3);
    } finally {
      await fixture.close();
    }
  });
