import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { createAuthService } from '../src/auth/service.ts';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { embeddedDatabase, seedDriver, seedConnection } from './helpers.ts';

const code = `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
export default async function(ctx:AuthContext):Promise<AuthOutput>{
 const refresh=ctx.event.type==='refresh';
 const response=await ctx.sdk.http.request({grant:'session',path:refresh?'/session/rotate':'/session/issue',method:'POST',...(ctx.event.type==='refresh'?{cookies:ctx.event.credentials.cookies}:{})});
 if(response.status!==200)return{outcome:'fail',code:'AUTH_REFRESH_FAILED',message:'暂时无法续期'};
 const cookies=await ctx.sdk.cookies.capture({output:'cookies'});
 const evidence=await ctx.sdk.credentials.verify({grant:'profile',path:'/profile',method:'GET',cookies},{status:200,pointer:'/ok',equals:true});
 return{outcome:'complete',credentials:{cookies},verification:{status:'verified',evidence},refresh:{data:{version:1},notBefore:new Date(Date.parse(ctx.now)+(refresh?3600000:-1000)).toISOString()}};
}`;
async function setup(independentVerification = false) {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const store = createAuthStore(db, {
    apiToken: 'test-only-token-not-for-real-deployment',
  });
  const definition = {
    apiVersion: 1 as const,
    methods: [
      {
        id: 'native',
        label: 'Native',
        verification: 'required' as const,
        outputs: ['cookies'],
        requiredCapabilities: [
          'http.request',
          'cookies.capture',
          'credentials.verify',
        ],
      },
    ],
    defaultMethod: 'native',
    requiredCapabilities: [],
    outputs: [
      {
        name: 'cookies',
        label: 'Session',
        kind: 'cookies' as const,
        required: true,
      },
    ],
  };
  const driver = await seedDriver(db, {
    key: 'rotating-session',
    definition,
    code: independentVerification
      ? code.replace(
          "{status:200,pointer:'/ok',equals:true}",
          "{status:200,computation:'profile_ok'}",
        )
      : code,
    ...(independentVerification && {
      computations: {
        profile_ok:
          "import type {AuthComputation} from '@omniweaver/collector-sdk/auth';const run:AuthComputation=ctx=>(ctx.input as {response:{status:number;body:{ok:boolean}}}).response.body.ok===true;export default run;",
      },
    }),
  });
  await seedConnection(db, {
    key: 'rotating-account',
    driverKey: driver.key,
    policy: {
      network: [
        {
          id: 'session',
          origin: 'https://login.example.com',
          pathPrefix: '/session',
          methods: ['POST'],
          publicResponsePaths: [],
        },
        {
          id: 'profile',
          origin: 'https://login.example.com',
          pathPrefix: '/profile',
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
        secretName: 'cookies',
        format: 'browser_cookies_json',
        useAt: ['https://login.example.com'],
      },
    ],
    defaultMethod: 'native',
  });
  let rotations = 0,
    fail = false;
  let activeEvents = 0,
    verificationComputations = 0;
  const auth = createAuthService({
    execute: async (options) => {
      if (independentVerification && activeEvents)
        throw new Error('EXECUTION_LIMIT');
      activeEvents++;
      try {
        return await fixtureExecute(options);
      } finally {
        activeEvents--;
      }
    },
    ...(independentVerification && {
      executeComputation: async (
        options: Parameters<typeof fixtureExecute>[0],
      ) => {
        assert.equal(
          activeEvents,
          1,
          'verification runs while its auth event holds capacity',
        );
        assert.equal(options.waitForCapacity, true);
        assert.ok(options.signal);
        verificationComputations++;
        return fixtureExecute(options);
      },
    }),
    store,
    locks: createLockManager(),
    assets: createFileAssetStore('/tmp/omni-auth-refresh-fixture'),
    publicBaseUrl: 'http://localhost:3000',
    request: async (url, options) => {
      const path = new URL(url).pathname;
      if (path === '/session/rotate') {
        rotations++;
        assert.match(options.headers?.cookie ?? '', /sid=old-test-only/);
      }
      const failed = path === '/session/rotate' && fail;
      return {
        url,
        status: failed ? 503 : 200,
        headers: { 'content-type': 'application/json' },
        setCookies:
          path.startsWith('/session/') && !failed
            ? [
                `sid=${path.endsWith('/rotate') ? 'new-test-only' : 'old-test-only'}; Path=/; Secure; HttpOnly`,
              ]
            : [],
        body: Buffer.from('{"ok":true}'),
      };
    },
  });
  const login = await auth.start('rotating-account', {
    method: 'native',
    clientId: 'fixture',
  });
  assert.equal(login.status, 'succeeded');
  return {
    auth,
    store,
    db,
    driver,
    rotations: () => rotations,
    verificationComputations: () => verificationComputations,
    fail: (value = true) => {
      fail = value;
    },
  };
}

test('due custom cookie refresh coalesces across readers, persists once and survives service recreation', async () => {
  const x = await setup();
  try {
    await assert.rejects(
      x.auth.resolveCredential(
        'rotating-account',
        'cookies',
        'https://other.example.com',
        'cookie_header',
      ),
      /CREDENTIAL_UNAUTHORIZED_ORIGIN/,
    );
    assert.equal(x.rotations(), 0);
    const values = await Promise.all(
      Array.from({ length: 5 }, () =>
        x.auth.resolveCredential(
          'rotating-account',
          'cookies',
          'https://login.example.com/profile',
          'cookie_header',
        ),
      ),
    );
    assert.deepEqual(values, Array(5).fill('sid=new-test-only'));
    assert.equal(x.rotations(), 1);
    assert.equal(
      await x.auth.resolveCredential(
        'rotating-account',
        'cookies',
        'https://login.example.com/profile',
        'cookie_header',
      ),
      'sid=new-test-only',
    );
    assert.equal(x.rotations(), 1);
    const bundle = await x.store.getCredentialBundle(
      'rotating-account',
      'cookies',
    );
    assert.ok(Date.parse(JSON.parse(bundle!.metadata!).notBefore) > Date.now());
    await x.auth.close();
    const fresh = createAuthService({
      execute: fixtureExecute,
      store: x.store,
      locks: createLockManager(),
      assets: createFileAssetStore('/tmp/omni-auth-refresh-fixture'),
      publicBaseUrl: 'http://localhost:3000',
    });
    try {
      assert.equal(
        await fresh.resolveCredential(
          'rotating-account',
          'cookies',
          'https://login.example.com/profile',
          'cookie_header',
        ),
        'sid=new-test-only',
      );
    } finally {
      await fresh.close();
    }
  } finally {
    await x.auth.close();
    await x.db.close();
  }
});

test('failed custom renewal retains credentials and suppresses repeated automatic requests', async () => {
  const x = await setup();
  try {
    x.fail();
    const before = await x.store.getCredentialBundle(
      'rotating-account',
      'cookies',
    );
    const results = await Promise.allSettled(
      Array.from({ length: 3 }, () =>
        x.auth.resolveCredential(
          'rotating-account',
          'cookies',
          'https://login.example.com/profile',
          'cookie_header',
        ),
      ),
    );
    assert.ok(
      results.every(
        (r) =>
          r.status === 'rejected' && r.reason.code === 'AUTH_REFRESH_FAILED',
      ),
    );
    assert.equal(x.rotations(), 1);
    await assert.rejects(
      x.auth.resolveCredential(
        'rotating-account',
        'cookies',
        'https://login.example.com/profile',
        'cookie_header',
      ),
      /AUTH_REFRESH_FAILED|会话续期/,
    );
    assert.equal(x.rotations(), 1);
    assert.deepEqual(
      await x.store.getCredentialBundle('rotating-account', 'cookies'),
      before,
    );
  } finally {
    await x.auth.close();
    await x.db.close();
  }
});

test('a changed driver cannot automatically consume an older refresh recipe', async () => {
  const x = await setup();
  try {
    await seedDriver(x.db, {
      ...x.driver,
      code: x.driver.code + '\n// Changed implementation',
    });
    await assert.rejects(
      x.auth.resolveCredential(
        'rotating-account',
        'cookies',
        'https://login.example.com/profile',
        'cookie_header',
      ),
      { code: 'AUTH_REAUTH_REQUIRED' },
    );
    assert.equal(x.rotations(), 0);
  } finally {
    await x.auth.close();
    await x.db.close();
  }
});

test('a newly authorized bundle is not blocked by an older failed-refresh cooldown', async () => {
  const x = await setup();
  try {
    x.fail();
    await assert.rejects(
      x.auth.resolveCredential(
        'rotating-account',
        'cookies',
        'https://login.example.com/profile',
        'cookie_header',
      ),
    );
    x.fail(false);
    assert.equal(
      (await x.auth.start('rotating-account', {
        method: 'native',
        clientId: 'fixture',
      })).status,
      'succeeded',
    );
    assert.equal(
      await x.auth.resolveCredential(
        'rotating-account',
        'cookies',
        'https://login.example.com/profile',
        'cookie_header',
      ),
      'sid=new-test-only',
    );
    assert.equal(x.rotations(), 2);
  } finally {
    await x.auth.close();
    await x.db.close();
  }
});

for (const metadata of [
  'not-json',
  'null',
  '{"refresh":null,"notBefore":"invalid"}',
  '{"notBefore":"2099-01-01T00:00:00Z"}',
]) {
  test(`invalid stored custom renewal metadata fails explicitly without rotating or exposing it: ${metadata.slice(0, 12)}`, async () => {
    const x = await setup();
    const read = x.store.getCredentialBundle;
    x.store.getCredentialBundle = async (...args) => {
      const entry = await read(...args);
      return entry ? { ...entry, metadata } : entry;
    };
    try {
      await assert.rejects(
        x.auth.resolveCredential(
          'rotating-account',
          'cookies',
          'https://login.example.com/profile',
          'cookie_header',
        ),
        (error) => {
          assert.equal(
            (error as { code: string }).code,
            'AUTH_REAUTH_REQUIRED',
          );
          assert.doesNotMatch(
            (error as Error).message,
            /not-json|notBefore|refresh/,
          );
          return true;
        },
      );
      assert.equal(x.rotations(), 0);
    } finally {
      await x.auth.close();
      await x.db.close();
    }
  });
}

test('native verification and due renewal use independent computation capacity without weakening credential checks', async () => {
  const x = await setup(true);
  try {
    assert.equal(x.verificationComputations(), 1);
    assert.equal(
      await x.auth.resolveCredential(
        'rotating-account',
        'cookies',
        'https://login.example.com/profile',
        'cookie_header',
      ),
      'sid=new-test-only',
    );
    assert.equal(x.verificationComputations(), 2);
    assert.equal(x.rotations(), 1);
    await assert.rejects(
      x.auth.resolveCredential(
        'rotating-account',
        'cookies',
        'https://other.example.com',
        'cookie_header',
      ),
      /CREDENTIAL_UNAUTHORIZED_ORIGIN/,
    );
  } finally {
    await x.auth.close();
    await x.db.close();
  }
});
