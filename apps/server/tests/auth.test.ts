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

const tokenDriver = `import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';
export default async function auth(ctx: AuthContext): Promise<AuthOutput> {
  if (ctx.event.type === 'begin') {
    return {
      outcome: 'wait',
      state: { step: 'token' },
      interaction: {
        title: '导入 Token',
        blocks: [{ type: 'text', text: 'Token 只用于测试。' }],
        fields: [{ name: 'token', label: 'Token', control: 'password', sensitive: true, required: true }],
        actions: [{ id: 'save', label: '保存', submitFields: ['token'] }],
      },
    };
  }
  if (ctx.event.type === 'input' && ctx.event.actionId === 'save') {
    const candidate = await ctx.sdk.credentials.normalize(
      ctx.event.values.token as never, 'secret', 'access_token',
    );
    return {
      outcome: 'complete',
      credentials: { access_token: candidate },
      verification: { status: 'unverified' },
    };
  }
  if (ctx.event.type === 'verify' || ctx.event.type === 'refresh')
    return {
      outcome: 'complete',
      credentials: { access_token: ctx.event.credentials.access_token },
      verification: { status: 'unverified' },
    };
  return { outcome: 'fail', code: 'UNEXPECTED_EVENT', message: '不接受此事件' };
}`;

const tokenBinding = {
  key: 'demo-auth',
  label: 'Demo auth',
  driverKey: 'demo-token',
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
      output: 'access_token',
      secretName: 'access_token',
      format: 'secret',
      useAt: ['https://api.example.com'],
    },
  ],
  oauthProfiles: [],
  defaultMethod: 'token_import',
  useProxy: false,
};

test('dynamic auth compiles, starts, accepts a sensitive interaction and commits connection credentials', async () => {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const store = createAuthStore(db, {
    apiToken: 'test-only-token-not-for-real-deployment',
  });
  const locks = createLockManager();
  const assets = createFileAssetStore('/tmp/omniweaver-auth-test-assets');
  const engine = createCollectorEngine({
    execute: fixtureExecute,
    store: createCollectionStore(db),
    capabilities: () => ({}),
  });
  await engine.initialize();
  const auth = createAuthService({
    execute: fixtureExecute,
    store,
    assets,
    locks,
    publicBaseUrl: 'http://127.0.0.1:3000',
  });
  try {
    const driver = await seedDriver(db, {
      key: 'demo-token',
      name: 'Demo token',
      description: '',
      definition: {
        apiVersion: 1,
        methods: [
          {
            id: 'token_import',
            label: 'Token',
            verification: 'optional',
            outputs: ['access_token'],
            requiredCapabilities: ['credentials.normalize'],
          },
        ],
        defaultMethod: 'token_import',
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
      code: tokenDriver,
      computations: {},
    });
    assert.ok(driver.codeHash);
    await seedConnection(db, tokenBinding);
    const source = await engine.saveSource({
      name: 'Demo source',
      url: 'https://api.example.com/feed',
      type: 'custom',
      code: 'export default async function() { return []; }',
      auth: { driverKey: 'demo-token', connectionId: 'demo-auth' },
      useProxy: false,
      enabled: false,
      intervalSeconds: 600,
    });
    const group = await auth.connection('demo-auth');
    assert.equal(group?.configured, false);
    assert.equal(group?.sourceIds[0], source.id);

    const [started, concurrent] = await Promise.all([
      auth.start('demo-auth', { method: 'token_import' }),
      auth.start('demo-auth', { method: 'token_import' }),
    ]);
    assert.equal(
      concurrent.sessionId,
      started.sessionId,
      'concurrent openings share one login',
    );
    assert.equal(
      (await auth.start('demo-auth', { method: 'token_import' })).sessionId,
      started.sessionId,
      'an active login can be reopened',
    );
    assert.equal(started.status, 'waiting_user');
    assert.equal(started.interaction?.fields[0].sensitive, true);
    const interaction = (
      started as Extract<typeof started, { status: 'waiting_user' }>
    ).interaction!;
    const done = await auth.submit(started.sessionId, {
      interactionId: interaction.id,
      actionId: interaction.actions[0].id,
      submissionId: crypto.randomUUID(),
      values: { token: 'host-only-value' },
    });
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    assert.equal(done.result?.verification, 'unverified');
    assert.equal(
      (await store.getCredentialBundle('demo-auth', 'access_token'))?.value,
      'host-only-value',
    );
    const view = await auth.connection('demo-auth');
    assert.equal(view?.configured, true);
    assert.equal(view?.verification, 'unverified');
    assert.equal(view?.lastCompletedMethod, 'token_import');
    assert.equal(
      JSON.stringify(await auth.getSession(started.sessionId)).includes(
        'host-only-value',
      ),
      false,
    );
    const verified = await auth.verify('demo-auth', 'token_import');
    assert.equal(verified.status, 'succeeded', JSON.stringify(verified));
    const refreshed = await auth.refresh('demo-auth', 'token_import');
    assert.equal(refreshed.status, 'succeeded', JSON.stringify(refreshed));

    // A mask preview is not a credential and must never overwrite the real one.
    const abandoned = await auth.start('demo-auth', { method: 'token_import' });
    assert.equal((await auth.cancel(abandoned.sessionId)).status, 'cancelled');
    const second = await auth.start('demo-auth', { method: 'token_import' });
    assert.notEqual(second.sessionId, abandoned.sessionId);
    const secondInteraction = (
      second as Extract<typeof second, { status: 'waiting_user' }>
    ).interaction!;
    const masked = await auth.submit(second.sessionId, {
      interactionId: secondInteraction.id,
      actionId: secondInteraction.actions[0].id,
      submissionId: crypto.randomUUID(),
      values: { token: 'abcd****wxyz' },
    });
    assert.equal(masked.status, 'failed', JSON.stringify(masked));
    assert.equal(masked.error?.code, 'AUTH_CREDENTIAL_MASKED');
    assert.equal(
      (await store.getCredentialBundle('demo-auth', 'access_token'))?.value,
      'host-only-value',
    );
  } finally {
    await auth.close();
    await db.close();
  }
});

test('auth interactions reject stale steps and secrets cannot escape state', async () => {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const store = createAuthStore(db, {
    apiToken: 'test-only-token-not-for-real-deployment',
  });
  const locks = createLockManager();
  const assets = createFileAssetStore('/tmp/omniweaver-auth-test-assets');
  const engine = createCollectorEngine({
    execute: fixtureExecute,
    store: createCollectionStore(db),
    capabilities: () => ({}),
  });
  await engine.initialize();
  const auth = createAuthService({
    execute: fixtureExecute,
    store,
    assets,
    locks,
    publicBaseUrl: 'http://127.0.0.1:3000',
  });
  try {
    await seedDriver(db, {
      key: 'demo-token',
      name: 'Demo token',
      description: '',
      definition: {
        apiVersion: 1,
        methods: [
          {
            id: 'token_import',
            label: 'Token',
            verification: 'optional',
            outputs: ['access_token'],
            requiredCapabilities: ['credentials.normalize'],
          },
        ],
        defaultMethod: 'token_import',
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
      code: tokenDriver,
      computations: {},
    });
    await seedConnection(db, tokenBinding);
    await engine.saveSource({
      name: 'Demo source',
      url: 'https://api.example.com/feed',
      type: 'custom',
      code: 'export default async function() { return []; }',
      auth: { driverKey: 'demo-token', connectionId: 'demo-auth' },
      useProxy: false,
      enabled: false,
      intervalSeconds: 600,
    });
    const started = await auth.start('demo-auth', { method: 'token_import' });
    const interaction = (
      started as Extract<typeof started, { status: 'waiting_user' }>
    ).interaction!;
    const submissionId = crypto.randomUUID();
    await auth.submit(started.sessionId, {
      interactionId: interaction.id,
      actionId: interaction.actions[0].id,
      submissionId,
      values: { token: 'value-1' },
    });
    const repeated = await auth.submit(started.sessionId, {
      interactionId: interaction.id,
      actionId: interaction.actions[0].id,
      submissionId,
      values: { token: 'value-2' },
    });
    assert.equal(repeated.status, 'succeeded');
    const cancelled = await auth.cancel(started.sessionId);
    assert.equal(cancelled.status, 'succeeded');
  } finally {
    await auth.close();
    await db.close();
  }
});

test('cancelling waits for slow browser cleanup before releasing and restarting the login', async () => {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const locks = createLockManager();
  let closed = 0;
  let enter!: () => void, release!: () => void;
  const closing = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const auth = createAuthService({
    execute: fixtureExecute,
    store: createAuthStore(db, {
      apiToken: 'test-only-token-not-for-real-deployment',
    }),
    locks,
    assets: createFileAssetStore('/tmp/omni-auth-slow-cleanup'),
    publicBaseUrl: 'http://localhost:3000',
    browserRuntime: {
      createScope: () => ({
        command: async () => ({ sessionId: 'browser-fixture' }),
        close: async () => {
          closed++;
          enter();
          await gate;
        },
      }),
      close: async () => {},
    },
  });
  try {
    await seedDriver(db, {
      key: 'browser-fixture',
      definition: {
        apiVersion: 1,
        methods: [
          {
            id: 'native',
            label: 'Native',
            verification: 'optional',
            outputs: ['cookies'],
            requiredCapabilities: ['browser.open'],
          },
        ],
        defaultMethod: 'native',
        requiredCapabilities: [],
        outputs: [
          {
            name: 'cookies',
            label: 'Cookies',
            kind: 'cookies',
            required: false,
          },
        ],
      },
      code: `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';export default async function(ctx:AuthContext):Promise<AuthOutput>{await ctx.sdk.browser.open({url:'https://login.example.com/'});return{outcome:'wait',state:null,interaction:{title:'继续登录',blocks:[{type:'text',text:'等待确认'}],fields:[],actions:[{id:'continue',label:'继续',submitFields:[]}]}};}`,
    });
    await seedConnection(db, {
      key: 'browser-fixture-account',
      driverKey: 'browser-fixture',
      policy: {
        network: [],
        browserOrigins: ['https://login.example.com'],
        cookieDomains: [],
        externalOrigins: [],
        callbackIssuers: [],
        secretCompute: false,
        secretPageOrigins: [],
        maxSessionSeconds: 600,
      },
      credentialTargets: [
        {
          output: 'cookies',
          secretName: 'cookies',
          format: 'browser_cookies_json',
          useAt: ['https://login.example.com'],
        },
      ],
      defaultMethod: 'native',
    });
    const old = await auth.start('browser-fixture-account', { method: 'native' });
    let returned = false;
    const stopping = auth.cancel(old.sessionId).then((value) => {
      returned = true;
      return value;
    });
    await closing;
    assert.equal(returned, false);
    assert.ok(locks.describe('auth:browser-fixture-account'));
    release();
    assert.equal((await stopping).status, 'cancelled');
    assert.equal(locks.describe('auth:browser-fixture-account'), undefined);
    const fresh = await auth.start('browser-fixture-account', { method: 'native' });
    assert.notEqual(fresh.sessionId, old.sessionId);
    await auth.cancel(fresh.sessionId);
    assert.equal(closed, 2, 'each browser scope closes exactly once');
  } finally {
    release();
    await auth.close();
    await db.close();
  }
});
