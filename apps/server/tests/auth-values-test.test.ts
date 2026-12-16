import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createAuthService } from '../src/auth/service.ts';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { setup, seedDriver, seedConnection } from './helpers.ts';

for (const scenario of [
  'match',
  'no-match',
  'invalid',
  'timeout',
  'guest-error',
  'too-large',
  'pending',
  'event-budget',
] as const)
  test(`auth values.test matches stays in bounded computation: ${scenario}`, async (t) => {
    if (scenario === 'event-budget')
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const app = await setup();
    const store = createAuthStore(app.db, {
      apiToken: 'test-only-token-not-for-real-deployment',
    });
    await seedDriver(app.db, {
      key: 'match-fixture',
      definition: {
        apiVersion: 1,
        defaultMethod: 'test',
        requiredCapabilities: [],
        methods: [
          {
            id: 'test',
            label: 'Test',
            verification: 'optional',
            outputs: ['token'],
            requiredCapabilities: [],
          },
        ],
        outputs: [
          { name: 'token', label: 'Token', kind: 'secret', required: true },
        ],
      },
      code: `import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';
      export default async function(ctx: AuthContext): Promise<AuthOutput> {
        const input = ctx.params as { text: string; pattern: string; detached: boolean };
        const value = await ctx.sdk.values.format(input.text, 'text');
        const testing = ctx.sdk.values.test(value, { op:'matches',pattern:input.pattern });
        let matched: boolean;
        if (input.detached) { void testing; await ctx.sdk.values.format('yield', 'text'); matched = true; }
        else matched = await testing;
        return { outcome:'wait',state:{},interaction:{title:'Result',blocks:[{type:'text',text:String(matched)}],fields:[],actions:[{id:'next',label:'Next',submitFields:[]}]} };
      }`,
    });
    await seedConnection(app.db, {
      key: 'match-connection',
      driverKey: 'match-fixture',
      defaultMethod: 'test',
      params: {
        text: scenario === 'too-large' ? 'a'.repeat(64 * 1024 + 1) : 'aaa',
        pattern:
          scenario === 'invalid'
            ? '['
            : scenario === 'no-match'
              ? '^b+$'
              : '^a+$',
        detached: scenario === 'pending',
      },
      policy: {
        network: [],
        browserOrigins: [],
        cookieDomains: [],
        externalOrigins: [],
        callbackIssuers: [],
        secretCompute: false,
        secretPageOrigins: [],
        maxSessionSeconds: 60,
      },
      credentialTargets: [
        {
          output: 'token',
          secretName: 'token',
          format: 'secret',
          useAt: ['https://identity.example'],
        },
      ],
      oauthProfiles: [],
    });
    let computations = 0;
    const auth = createAuthService({
      store,
      execute: fixtureExecute,
      executeComputation: async (options) => {
        computations++;
        assert.equal(options.workspaceId, undefined);
        assert.equal(options.waitForCapacity, true);
        assert.ok(options.signal);
        assert.ok(options.limits!.timeoutMs! <= 5000);
        assert.deepEqual(Object.keys(options.capabilities), []);
        if (scenario === 'timeout')
          throw Error('SANDBOX_TIMEOUT: fixture-private-input');
        if (scenario === 'guest-error')
          throw Error('AUTH_PRIVATE_FIXTURE_INPUT');
        if (scenario === 'pending') {
          entered.resolve();
          await gate.promise;
        }
        if (scenario === 'event-budget')
          t.mock.timers.setTime(Date.now() + 4000);
        return fixtureExecute(options);
      },
      assets: {
        save: async () => {
          throw Error('No assets expected');
        },
        get: async () => undefined,
      },
      locks: createLockManager(),
      publicBaseUrl: 'https://platform.example',
    });
    try {
      let resolved = false;
      const starting = auth.start('match-connection', { method: 'test' }).then((result) => {
        resolved = true;
        return result;
      });
      if (scenario === 'pending') {
        await entered.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const endedBeforeComputation = resolved;
        gate.resolve();
        await starting;
        assert.equal(
          endedBeforeComputation,
          false,
          'interaction became ready while owned computation was pending',
        );
      }
      let result = await starting;
      if (['match', 'no-match', 'pending', 'event-budget'].includes(scenario)) {
        assert.equal(result.status, 'waiting_user');
        assert.deepEqual(result.interaction.blocks, [
          { type: 'text', text: String(scenario !== 'no-match') },
        ]);
        if (scenario === 'event-budget')
          for (let event = 0; event < 2; event++) {
            assert.equal(result.status, 'waiting_user');
            result = await auth.submit(result.sessionId, {
              interactionId: result.interaction.id,
              actionId: 'next',
              submissionId: crypto.randomUUID(),
              values: {},
            });
            assert.equal(result.status, 'waiting_user', JSON.stringify(result));
          }
      } else {
        assert.equal(result.status, 'failed');
        assert.equal(
          result.error.code,
          scenario === 'timeout'
            ? 'AUTH_COMPUTE_LIMIT'
            : scenario === 'guest-error'
              ? 'AUTH_COMPUTE_FAILED'
              : 'AUTH_TEST_INVALID',
        );
        assert.doesNotMatch(JSON.stringify(result), /fixture-private-input/);
        assert.doesNotMatch(
          JSON.stringify(result),
          /AUTH_PRIVATE_FIXTURE_INPUT/,
        );
      }
      assert.equal(
        computations,
        scenario === 'too-large' ? 0 : scenario === 'event-budget' ? 3 : 1,
      );
    } finally {
      gate.resolve();
      await auth.close();
      await app.db.close();
    }
  });
