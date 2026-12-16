import { fixtureExecute } from '@omniweaver/runtime/testing';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createCollectorEngine } from '@omniweaver/collector-engine';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { createAuthService } from '../src/auth/service.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createCollectionStore } from '../src/persistence/collection-store.ts';
import { embeddedDatabase, seedDriver, seedConnection } from './helpers.ts';

const computeDriver = `import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';
export default async function auth(ctx: AuthContext): Promise<AuthOutput> {
  if (ctx.event.type === 'begin') {
    return {
      outcome: 'wait', state: {},
      interaction: {
        title: '密码', blocks: [{ type: 'text', text: '测试' }],
        fields: [{ name: 'password', label: '密码', control: 'password', sensitive: true, required: true }],
        actions: [{ id: 'go', label: '继续', submitFields: ['password'] }],
      },
    };
  }
  if (ctx.event.type === 'input') {
    const encrypted = await ctx.sdk.compute({
      name: 'encode',
      input: { password: ctx.event.values.password as never, challenge: 'abc' },
    });
    const cipher = await ctx.sdk.values.select(encrypted, '/ciphertext');
    const candidate = await ctx.sdk.credentials.normalize(cipher, 'secret', 'access_token');
    return { outcome: 'complete', credentials: { access_token: candidate }, verification: { status: 'unverified' } };
  }
  return { outcome: 'fail', code: 'UNEXPECTED_EVENT', message: '不接受' };
}`;

const computation = `import type { AuthComputation } from '@omniweaver/collector-sdk/auth';
export default ((ctx) => {
  const input = ctx.input as { password: string; challenge: string };
  if (typeof input.password !== 'string' || typeof input.challenge !== 'string') throw new Error('INVALID');
  return { ciphertext: input.password.split('').reverse().join('') + input.challenge };
}) satisfies AuthComputation;`;

for (const dedicated of [false, true])
  test(
    'dynamic compute keeps secrets sealed with ' +
      (dedicated
        ? 'independent nested capacity'
        : 'the injected legacy executor'),
    async () => {
      const db = embeddedDatabase();
      await db.exec(
        await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
      );
      const store = createAuthStore(db, {
        apiToken: 'test-only-token-not-for-real-deployment',
      });
      const locks = createLockManager();
      const engine = createCollectorEngine({
        execute: fixtureExecute,
        store: createCollectionStore(db),
        capabilities: () => ({}),
      });
      await engine.initialize();
      let admitted = 0,
        activeEvents = 0,
        computations = 0;
      const auth = createAuthService({
        execute: async (options) => {
          if (dedicated && activeEvents) throw new Error('EXECUTION_LIMIT');
          activeEvents++;
          try {
            // A saturated executor rejects immediate admission; a waiting caller can
            // proceed after another job releases its slot, within its abort deadline.
            if (!options.waitForCapacity || !options.signal)
              throw new Error('EXECUTION_LIMIT');
            await new Promise<void>((resolve, reject) => {
              const done = () => {
                clearTimeout(timer);
                reject(new Error('EXECUTION_CANCELLED'));
              };
              const timer = setTimeout(() => {
                options.signal!.removeEventListener('abort', done);
                resolve();
              }, 10);
              options.signal!.addEventListener('abort', done, { once: true });
              if (options.signal!.aborted) done();
            });
            admitted++;
            return await fixtureExecute(options);
          } finally {
            activeEvents--;
          }
        },
        ...(dedicated && {
          executeComputation: async (
            options: Parameters<typeof fixtureExecute>[0],
          ) => {
            assert.equal(
              activeEvents,
              1,
              'the orchestration guest still holds its slot',
            );
            assert.equal(options.waitForCapacity, true);
            assert.ok(options.signal);
            computations++;
            admitted++;
            return fixtureExecute(options);
          },
        }),
        store,
        assets: createFileAssetStore('/tmp/omniweaver-auth-test-assets'),
        locks,
        publicBaseUrl: 'http://127.0.0.1:3000',
      });
      try {
        await seedDriver(db, {
          key: 'compute-demo',
          name: 'Compute demo',
          description: '',
          definition: {
            apiVersion: 1,
            methods: [
              {
                id: 'password',
                label: '密码',
                verification: 'optional',
                outputs: ['access_token'],
                requiredCapabilities: ['compute', 'credentials.normalize'],
              },
            ],
            defaultMethod: 'password',
            requiredCapabilities: [],
            outputs: [
              {
                name: 'access_token',
                label: 'Token',
                kind: 'secret',
                required: true,
              },
            ],
          },
          code: computeDriver,
          computations: { encode: computation },
        });
        await seedConnection(db, {
          key: 'compute-auth',
          label: 'Compute auth',
          driverKey: 'compute-demo',
          params: {},
          policy: {
            network: [],
            browserOrigins: [],
            cookieDomains: [],
            externalOrigins: [],
            callbackIssuers: [],
            secretCompute: true,
            secretPageOrigins: [],
            maxSessionSeconds: 600,
          },
          credentialTargets: [
            {
              output: 'access_token',
              secretName: 'access_token',
              format: 'secret',
              useAt: ['https://example.com'],
            },
          ],
          oauthProfiles: [],
          defaultMethod: 'password',
          useProxy: false,
        });
        await engine.saveSource({
          name: 'Compute source',
          url: 'https://example.com/feed',
          type: 'custom',
          code: 'export default async function() { return []; }',
          auth: { driverKey: 'compute-demo', connectionId: 'compute-auth' },
          useProxy: false,
          enabled: false,
          intervalSeconds: 600,
        });
        const started = await auth.start('compute-auth', { method: 'password' });
        const interaction = (
          started as Extract<typeof started, { status: 'waiting_user' }>
        ).interaction!;
        const result = await auth.submit(started.sessionId, {
          interactionId: interaction.id,
          actionId: interaction.actions[0].id,
          submissionId: crypto.randomUUID(),
          values: { password: 's3cret' },
        });
        assert.equal(result.status, 'succeeded', JSON.stringify(result));
        assert.equal(
          admitted,
          3,
          'begin, submitted event and nested computation all wait for admission',
        );
        assert.equal(
          (await store.getCredentialBundle('compute-auth', 'access_token'))
            ?.value,
          'terc3sabc',
        );
        assert.equal(JSON.stringify(result).includes('s3cret'), false);
        assert.equal(computations, dedicated ? 1 : 0);
      } finally {
        await auth.close();
        await db.close();
      }
    },
  );

test('cancelling a login aborts queued sandbox admission without committing credentials', async () => {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const store = createAuthStore(db, { apiToken: 'test-only-token' });
  let entered!: () => void;
  const queued = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const auth = createAuthService({
    store,
    locks: createLockManager(),
    assets: createFileAssetStore('/tmp/omniweaver-auth-admission-test-assets'),
    publicBaseUrl: 'http://127.0.0.1:3000',
    execute: async (options) => {
      entered();
      assert.equal(options.waitForCapacity, true);
      assert.ok(options.signal);
      await new Promise<void>((_resolve, reject) => {
        const aborted = () => reject(new Error('EXECUTION_CANCELLED'));
        options.signal!.addEventListener('abort', aborted, { once: true });
        if (options.signal!.aborted) aborted();
      });
      throw new Error('queued execution must not start');
    },
  });
  try {
    await auth.saveDriver({
      key: 'queued-login',
      name: 'Queued login',
      description: '',
      definition: {
        apiVersion: 1,
        methods: [
          {
            id: 'password',
            label: 'Password',
            verification: 'optional',
            outputs: ['access_token'],
            requiredCapabilities: ['compute', 'credentials.normalize'],
          },
        ],
        defaultMethod: 'password',
        requiredCapabilities: [],
        outputs: [
          {
            name: 'access_token',
            label: 'Token',
            kind: 'secret',
            required: true,
          },
        ],
      },
      code: computeDriver,
      computations: { encode: computation },
    });
    await seedConnection(db, {
      key: 'queued-login',
      label: 'Queued login',
      driverKey: 'queued-login',
      params: {},
      policy: {
        network: [],
        browserOrigins: [],
        cookieDomains: [],
        externalOrigins: [],
        callbackIssuers: [],
        secretCompute: true,
        secretPageOrigins: [],
        maxSessionSeconds: 600,
      },
      credentialTargets: [
        {
          output: 'access_token',
          secretName: 'access_token',
          format: 'secret',
          useAt: ['https://example.com'],
        },
      ],
      oauthProfiles: [],
      defaultMethod: 'password',
      useProxy: false,
    });
    const starting = auth.start('queued-login', { method: 'password' });
    await queued;
    await auth.close();
    assert.equal((await starting).status, 'cancelled');
    assert.equal(
      await store.getCredentialBundle('queued-login', 'access_token'),
      undefined,
    );
  } finally {
    await auth.close();
    await db.close();
  }
});
