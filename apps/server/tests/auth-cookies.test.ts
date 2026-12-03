import { fixtureExecute } from '@omniweaver/runtime/testing';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createCollectorEngine } from '@omniweaver/collector-engine';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { createAuthService } from '../src/auth/service.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createSecretStore } from '../src/persistence/secrets.ts';
import { createCollectionStore } from '../src/persistence/collection-store.ts';
import { embeddedDatabase, seedDriver, seedConnection } from './helpers.ts';

const cookieDriver = `import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';
export default async function cookieImport(ctx: AuthContext): Promise<AuthOutput> {
  if (ctx.event.type === 'begin') {
    return {
      outcome: 'wait',
      state: {},
      interaction: {
        title: '导入 Cookie',
        blocks: [{ type: 'text', text: 'Cookie 只用于测试。' }],
        fields: [{ name: 'cookies', label: 'Cookie', control: 'textarea', sensitive: true, required: true }],
        actions: [{ id: 'save', label: '保存', submitFields: ['cookies'] }],
      },
    };
  }
  if (ctx.event.type === 'verify')
    return {
      outcome: 'fail',
      code: 'LOGIN_INVALID_CREDENTIALS',
      message: '登录已失效',
    };
  if (ctx.event.type !== 'input' || ctx.event.actionId !== 'save')
    return { outcome: 'fail', code: 'UNEXPECTED_EVENT', message: '不接受此事件' };
  const value = ctx.event.values.cookies as { ref?: string };
  const candidate = await ctx.sdk.credentials.normalize(
    value as never, 'browser_cookies_json', 'cookies',
  );
  return {
    outcome: 'complete',
    credentials: { cookies: candidate },
    verification: { status: 'unverified' },
  };
}`;

const cookieBinding = {
  key: 'cookie-auth',
  label: 'Cookie auth',
  driverKey: 'cookie-import',
  params: {},
  policy: {
    network: [],
    browserOrigins: [],
    cookieDomains: ['x.com'],
    externalOrigins: [],
    callbackIssuers: [],
    secretCompute: false,
    secretPageOrigins: [],
    maxSessionSeconds: 600,
  },
  credentialTargets: [
    {
      output: 'cookies',
      secretName: 'browser_cookies',
      format: 'browser_cookies_json',
      useAt: ['https://x.com'],
    },
  ],
  oauthProfiles: [],
  defaultMethod: 'cookie_import',
  useProxy: false,
};

async function setup() {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const secrets = createSecretStore(db, {
    apiToken: 'test-only-token-not-for-real-deployment',
  });
  const store = createAuthStore(db, {
    apiToken: 'test-only-token-not-for-real-deployment',
  });
  const locks = createLockManager();
  const assets = createFileAssetStore(
    '/tmp/omniweaver-auth-cookie-test-assets',
  );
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
  await seedDriver(db, {
    key: 'cookie-import',
    name: 'Cookie import',
    description: '',
    definition: {
      apiVersion: 1,
      methods: [
        {
          id: 'cookie_import',
          label: 'Cookie',
          verification: 'optional',
          outputs: ['cookies'],
          requiredCapabilities: ['credentials.normalize'],
        },
      ],
      defaultMethod: 'cookie_import',
      requiredCapabilities: [],
      outputs: [
        { name: 'cookies', label: 'Cookies', kind: 'cookies', required: true },
      ],
    },
    code: cookieDriver,
    computations: {},
  });
  await seedConnection(db, cookieBinding);
  const source = await engine.saveSource({
    name: 'Cookie source',
    url: 'https://x.com/example',
    type: 'custom',
    code: 'export default async function() { return []; }',
    auth: { driverKey: 'cookie-import', connectionId: 'cookie-auth' },
    useProxy: false,
    enabled: false,
    intervalSeconds: 600,
  });
  return { db, auth, secrets, source, store };
}

async function submitCookie(
  auth: ReturnType<typeof createAuthService>,
  value: string,
) {
  const started = await auth.start('cookie-auth', 'cookie_import');
  const interaction = (
    started as Extract<typeof started, { status: 'waiting_user' }>
  ).interaction!;
  return auth.submit(started.sessionId, {
    interactionId: interaction.id,
    actionId: interaction.actions[0].id,
    submissionId: crypto.randomUUID(),
    values: { cookies: value },
  });
}

test('a Cookie request header is stored as Playwright cookies JSON', async () => {
  const { db, auth, secrets, source, store } = await setup();
  try {
    const done = await submitCookie(auth, 'guest_id=v1%3A123; ct0=token-value');
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    const stored = JSON.parse(
      (await store.getCredentialBundle('cookie-auth', 'browser_cookies'))
        ?.value ?? 'null',
    );
    assert.deepEqual(stored, [
      { name: 'guest_id', value: 'v1%3A123', url: 'https://x.com' },
      { name: 'ct0', value: 'token-value', url: 'https://x.com' },
    ]);
    assert.equal((await auth.connection('cookie-auth'))?.configured, true);
  } finally {
    await auth.close();
    await db.close();
  }
});

test('a JSON cookie array is filtered by the binding cookie domains', async () => {
  const { db, auth, secrets, source, store } = await setup();
  try {
    const value = JSON.stringify([
      { name: 'auth_token', value: 'a', domain: '.x.com', path: '/' },
      { name: 'unrelated', value: 'b', domain: '.example.com', path: '/' },
    ]);
    const done = await submitCookie(auth, value);
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    const stored = JSON.parse(
      (await store.getCredentialBundle('cookie-auth', 'browser_cookies'))
        ?.value ?? 'null',
    );
    assert.deepEqual(
      stored.map((cookie: { name: string }) => cookie.name),
      ['auth_token'],
    );
  } finally {
    await auth.close();
    await db.close();
  }
});

test('direct credential import also accepts a Cookie header', async () => {
  const { db, auth, secrets, source, store } = await setup();
  try {
    await auth.credentialsSet('cookie-auth', {
      browser_cookies: 'auth_token=abc; ct0=def',
    });
    const stored = JSON.parse(
      (await store.getCredentialBundle('cookie-auth', 'browser_cookies'))
        ?.value ?? 'null',
    );
    assert.deepEqual(
      stored.map((cookie: { name: string }) => cookie.name),
      ['auth_token', 'ct0'],
    );
    assert.equal(
      (await store.getCredentialBundle('cookie-auth', 'browser_cookies'))?.kind,
      'cookies',
    );
    assert.deepEqual(await secrets.list(source.id), []);
  } finally {
    await auth.close();
    await db.close();
  }
});

test('a malformed Cookie value fails the login with human text and no stored value', async () => {
  const { db, auth, secrets, source, store } = await setup();
  try {
    const done = await submitCookie(auth, 'not a cookie header');
    assert.equal(done.status, 'failed', JSON.stringify(done));
    assert.equal(done.error?.code, 'AUTH_CREDENTIAL_INVALID');
    // The dialog only shows one readable sentence, never a code/JSON/stack.
    assert.equal(done.error?.message, '凭据格式无法识别，请按说明重新复制');
    assert.equal(
      (await store.getCredentialBundle('cookie-auth', 'browser_cookies'))
        ?.value,
      undefined,
    );
  } finally {
    await auth.close();
    await db.close();
  }
});

test('a saved login stays "saved" until verification reports it expired', async () => {
  const { db, auth, secrets, source, store } = await setup();
  try {
    const saved = await submitCookie(auth, 'auth_token=abc; ct0=def');
    assert.equal(saved.status, 'succeeded', JSON.stringify(saved));
    assert.equal(
      (await auth.connection('cookie-auth'))?.verification,
      'unverified',
    );

    const verified = await auth.verify('cookie-auth', 'cookie_import');
    assert.equal(verified.status, 'failed', JSON.stringify(verified));
    const group = await auth.connection('cookie-auth');
    assert.equal(group?.verification, 'expired');
    assert.equal(group?.lastError, 'LOGIN_INVALID_CREDENTIALS');
    assert.ok(
      (await store.getCredentialBundle('cookie-auth', 'browser_cookies'))
        ?.value,
    );

    // Signing in again replaces the failure with a fresh "saved" state.
    const again = await submitCookie(auth, 'auth_token=abc; ct0=def');
    assert.equal(again.status, 'succeeded', JSON.stringify(again));
    assert.equal(
      (await auth.connection('cookie-auth'))?.verification,
      'unverified',
    );
    assert.equal((await auth.connection('cookie-auth'))?.lastError, null);
  } finally {
    await auth.close();
    await db.close();
  }
});

test('HTTP login retains scoped cookies across handshake, rotation, capture and independent verification', async () => {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const store = createAuthStore(db, { apiToken: 'test-only-token' });
  let logins = 0;
  let profileChecks = 0;
  const auth = createAuthService({
    execute: fixtureExecute,
    store,
    locks: createLockManager(),
    assets: createFileAssetStore('/tmp/omniweaver-http-cookie-test-assets'),
    publicBaseUrl: 'http://127.0.0.1:3000',
    request: async (url, options) => {
      const u = new URL(url);
      const header = options.headers?.cookie ?? '';
      let setCookies: string[] = [];
      if (u.pathname === '/login') {
        logins++;
        setCookies = [
          'sid=first-test-only; Path=/; Secure; HttpOnly; SameSite=Lax',
          'path_only=private-test-only; Path=/restricted; Secure; SameSite=Strict',
          'expired=gone; Path=/; Max-Age=0; Secure',
        ];
      } else if (u.pathname === '/renew') {
        assert.equal(header, 'sid=first-test-only');
        setCookies = [
          'sid=rotated-test-only; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600',
        ];
      } else if (u.hostname === 'other.example.org') {
        assert.equal(
          header,
          '',
          'login cookies never cross to a different granted origin',
        );
        setCookies = ['other=not-approved-test-only; Path=/; Secure'];
      } else if (u.pathname === '/profile') {
        profileChecks++;
        assert.equal(header, 'sid=rotated-test-only');
      } else assert.fail('unexpected fixture request');
      return {
        status: 200,
        url,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"ok":true}'),
        setCookies,
      };
    },
  });
  try {
    await auth.saveDriver({
      key: 'http-session',
      name: 'HTTP session',
      description: '',
      definition: {
        apiVersion: 1,
        defaultMethod: 'native',
        requiredCapabilities: [],
        methods: [
          {
            id: 'native',
            label: 'Native',
            verification: 'required',
            outputs: ['cookies'],
            requiredCapabilities: [
              'http.request',
              'cookies.capture',
              'credentials.verify',
            ],
          },
        ],
        outputs: [
          {
            name: 'cookies',
            label: 'Session',
            kind: 'cookies',
            required: true,
          },
        ],
      },
      code: `import type {AuthContext, AuthOutput} from '@omniweaver/collector-sdk/auth';
export default async function auth(ctx:AuthContext):Promise<AuthOutput> {
  if(ctx.event.type==='begin')return {outcome:'wait',state:{},interaction:{title:'Sign in',blocks:[{type:'text',text:'Fixture sign-in'}],fields:[],actions:[{id:'go',label:'Continue',submitFields:[]}]}};
  let cookies;
  if(ctx.event.type==='verify')cookies=ctx.event.credentials.cookies;
  else {
    await ctx.sdk.http.request({grant:'login',path:'/login',method:'GET'});
    await ctx.sdk.http.request({grant:'login',path:'/renew',method:'POST'});
    await ctx.sdk.http.request({grant:'other',path:'/check',method:'GET'});
    cookies=await ctx.sdk.cookies.capture({output:'cookies'});
  }
  const evidence=await ctx.sdk.credentials.verify({grant:'login',path:'/profile',method:'GET',cookies},{status:200,pointer:'/ok',equals:true});
  return {outcome:'complete',credentials:{cookies},verification:{status:'verified',evidence}};
}`,
      computations: {},
    });
    await seedConnection(db, {
      key: 'http-session-account',
      driverKey: 'http-session',
      label: 'HTTP session',
      params: {},
      policy: {
        network: [
          {
            id: 'login',
            origin: 'https://login.example.com',
            pathPrefix: '/',
            methods: ['GET', 'POST'],
            publicResponsePaths: [],
          },
          {
            id: 'other',
            origin: 'https://other.example.org',
            pathPrefix: '/',
            methods: ['GET'],
            publicResponsePaths: [],
          },
        ],
        browserOrigins: [],
        cookieDomains: ['login.example.com'],
        externalOrigins: [],
        callbackIssuers: [],
        secretCompute: false,
        secretPageOrigins: [],
        maxSessionSeconds: 600,
      },
      credentialTargets: [
        {
          output: 'cookies',
          secretName: 'browser_cookies',
          format: 'browser_cookies_json',
          useAt: ['https://login.example.com'],
        },
      ],
      oauthProfiles: [],
      defaultMethod: 'native',
      useProxy: false,
    });
    const started = await auth.start('http-session-account', 'native');
    assert.equal(started.status, 'waiting_user');
    if (started.status !== 'waiting_user') assert.fail('expected interaction');
    const done = await auth.submit(started.sessionId, {
      interactionId: started.interaction.id,
      actionId: 'go',
      values: {},
      submissionId: crypto.randomUUID(),
    });
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    const bundle = await store.getCredentialBundle(
      'http-session-account',
      'browser_cookies',
    );
    const cookies = JSON.parse(String(bundle?.value));
    assert.equal(
      cookies.length,
      2,
      'expired and unapproved-origin cookies are excluded',
    );
    const sid = cookies.find(
      (cookie: { name: string }) => cookie.name === 'sid',
    );
    assert.equal(sid.value, 'rotated-test-only');
    assert.equal(sid.domain, 'login.example.com');
    assert.equal(sid.httpOnly, true);
    assert.equal(sid.secure, true);
    assert.equal(sid.sameSite, 'Lax');
    assert.ok(sid.expires > Date.now() / 1000);
    assert.equal(
      cookies.find((cookie: { name: string }) => cookie.name === 'path_only')
        .path,
      '/restricted',
    );
    assert.equal(
      (await auth.verify('http-session-account', 'native')).status,
      'succeeded',
    );
    assert.equal(logins, 1);
    assert.equal(profileChecks, 2);
    assert.equal(
      await auth.resolveCredential(
        'http-session-account',
        'browser_cookies',
        'https://login.example.com/profile',
        'cookie_header',
      ),
      'sid=rotated-test-only',
    );
    assert.match(
      (await auth.resolveCredential(
        'http-session-account',
        'browser_cookies',
        'https://login.example.com/restricted/article',
        'cookie_header',
      )) ?? '',
      /path_only=private-test-only/,
    );
    await assert.rejects(
      auth.resolveCredential(
        'http-session-account',
        'browser_cookies',
        'https://other.example.org/profile',
        'cookie_header',
      ),
      /CREDENTIAL_UNAUTHORIZED_ORIGIN/,
    );
    assert.equal(JSON.stringify(done).includes('rotated-test-only'), false);
  } finally {
    await auth.close();
    await db.close();
  }
});
