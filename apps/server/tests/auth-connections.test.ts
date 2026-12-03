import { fixtureExecute } from '@omniweaver/runtime/testing';
import { test } from 'node:test';
import type { AuthJson } from '@omniweaver/collector-sdk/auth';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFileAssetStore, createCollectorCapabilities } from '@omniweaver/collector-sdk/host';
import { createCollectorEngine } from '@omniweaver/collector-engine';
import {
  createAuthStore,
  retainsCredentials,
} from '../src/persistence/auth-store.ts';
import { createAuthService } from '../src/auth/service.ts';
import { createCollectionStore } from '../src/persistence/collection-store.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createSourceService } from '../src/source/service.ts';
import { embeddedDatabase } from './helpers.ts';
import { createSecretStore } from '../src/persistence/secrets.ts';

const code = `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
export default async function auth(ctx:AuthContext):Promise<AuthOutput> {
  if(ctx.event.type==='begin')return {outcome:'wait',state:null,interaction:{title:'登录',blocks:[{type:'text',text:'填写测试凭据'}],fields:[{name:'token',label:'Token',control:'password',sensitive:true,required:true}],actions:[{id:'save',label:'登录',submitFields:['token']}]}};
  if(ctx.event.type==='input') {
    const token=await ctx.sdk.credentials.normalize(ctx.event.values.token as never,'secret','token');
    const evidence=await ctx.sdk.credentials.verify({grant:'me',path:'/me',method:'GET',headers:{authorization:token}},{status:200,accountPointer:'/id',accountNamePointer:'/login'});
    return {outcome:'complete',credentials:{token},verification:{status:'verified',evidence},account:evidence};
  }
  return {outcome:'fail',code:'UNEXPECTED_EVENT',message:'无法处理'};
}`;
const definition = {
  apiVersion: 1,
  methods: [
    {
      id: 'token',
      label: 'Token',
      verification: 'required',
      outputs: ['token'],
      requiredCapabilities: ['credentials.normalize', 'credentials.verify'],
    },
  ],
  defaultMethod: 'token',
  requiredCapabilities: [],
  outputs: [{ name: 'token', label: 'Token', kind: 'secret', required: true }],
};
const config = {
  driverKey: 'demo',
  label: '我的账号',
  params: {},
  policy: {
    network: [
      {
        id: 'me',
        origin: 'https://api.example.com',
        pathPrefix: '/me',
        methods: ['GET' as const],
        publicResponsePaths: ['/login'],
      },
    ],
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
      secretName: 'access_token',
      format: 'secret',
      useAt: ['https://api.example.com'],
    },
  ],
  oauthProfiles: [],
  defaultMethod: 'token',
  useProxy: false,
};
async function setup() {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const store = createAuthStore(db, { apiToken: 'fixture-key' });
  const locks = createLockManager();
  let account: string | undefined = 'account-1';
  let identityFailure: string | number | undefined;
  let verifyStatus = 200;
  let requestCount = 0;
  let username: string | undefined = 'Alice';
  const auth = createAuthService({
    execute: fixtureExecute,
    store,
    locks,
    assets: createFileAssetStore('/tmp/omni-auth-connections'),
    publicBaseUrl: 'http://localhost:3000',
    request: async (url, _options, signal) => {
      requestCount++;
      const profile = url.endsWith('/profile');
      if (profile && identityFailure === 'slow') {
        await new Promise((_resolve, reject) =>
          signal.addEventListener(
            'abort',
            () => reject(new Error('HTTP_ABORTED')),
            { once: true },
          ),
        );
      }
      if (
        profile &&
        typeof identityFailure === 'string' &&
        identityFailure !== 'missing'
      )
        throw new Error(identityFailure);
      return {
        status:
          profile && typeof identityFailure === 'number'
            ? identityFailure
            : verifyStatus,
        url,
        headers: { 'content-type': 'application/json' },
        setCookies: [],
        body: Buffer.from(
          JSON.stringify({
            id: profile && identityFailure === 'missing' ? undefined : account,
            login:
              profile && identityFailure === 'missing' ? undefined : username,
          }),
        ),
      };
    },
  });
  await auth.saveDriver({ key: 'demo', name: 'Demo', definition, code });
  const collection = createCollectionStore(db);
  const engine = createCollectorEngine({
    execute: fixtureExecute,
    store: collection,
    capabilities: () => ({}),
  });
  await engine.initialize();
  const repair = {
    close: async () => {},
    list: async () => [],
    get: async () => undefined,
    pruneExpiredSnapshots: () => {},
    maybeRepair: async () => {},
    start: async () => {
      throw new Error('unused');
    },
    repair: async () => {
      throw new Error('unused');
    },
  };
  const sources = createSourceService({
    engine,
    authStore: store,
    locks,
    repair,
  });
  const sourceInput = {
    name: 'Source',
    url: 'https://api.example.com/feed',
    type: 'custom',
    code: 'export default async function(){return []}',
    enabled: false,
  };
  async function login(token: string, id?: string, input = config) {
    const started = id
      ? await auth.start(id, 'token')
      : await auth.startNew(input, 'token');
    assert.equal(started.status, 'waiting_user', JSON.stringify(started));
    if (started.status !== 'waiting_user') throw new Error('fixture');
    return auth.submit(started.sessionId, {
      interactionId: started.interaction.id,
      actionId: 'save',
      submissionId: crypto.randomUUID(),
      values: { token },
    });
  }
  return {
    db,
    store,
    auth,
    engine,
    sources,
    sourceInput,
    login,
    setUsername: (name: string | undefined) => {
      username = name;
    },
    requestCount: () => requestCount,
    setAccount: (id: string | undefined) => {
      account = id;
    },
    setIdentityFailure: (failure: string | number | undefined) => {
      identityFailure = failure;
    },
    setVerifyStatus: (status: number) => {
      verifyStatus = status;
    },
    close: async () => {
      await auth.close();
      await db.close();
    },
  };
}
test('standalone login is persisted once; repeat verified account replaces credentials and preserves source bindings', async () => {
  const app = await setup();
  try {
    const first = await app.login('first-token');
    assert.equal(first.status, 'succeeded', JSON.stringify(first));
    const id = first.result!.connectionId;
    const source = await app.sources.create({
      ...app.sourceInput,
      auth: { driverKey: 'demo', connectionId: id },
    });
    const second = await app.login('second-token');
    assert.equal(second.status, 'succeeded', JSON.stringify(second));
    assert.equal(second.result?.connectionId, id);
    assert.equal((await app.auth.connections()).length, 1);
    assert.equal(
      (await app.engine.store.getSource(source.id))?.auth?.connectionId,
      id,
    );
    assert.equal(
      await app.auth.resolveCredential(
        id,
        'access_token',
        'https://api.example.com/feed',
      ),
      'second-token',
    );
    assert.deepEqual(
      (await app.db.query('SELECT * FROM source_secrets')).rows,
      [],
    );
    const raw = (
      await app.db.query('SELECT credentials_encrypted FROM auth_connections')
    ).rows[0];
    assert.equal(
      String(raw.credentials_encrypted).includes('second-token'),
      false,
    );
    assert.equal(
      JSON.stringify(await app.auth.connection(id)).includes('second-token'),
      false,
    );
    await assert.rejects(
      app.auth.deleteConnection(id),
      /AUTH_CONNECTION_IN_USE/,
    );
    await app.sources.delete(source.id);
    assert.equal(
      await app.auth.resolveCredential(id, 'access_token'),
      'second-token',
    );
  } finally {
    await app.close();
  }
});
test('same-connection reauthentication rejects a different account and retains the previous credential', async () => {
  const app = await setup();
  try {
    const first = await app.login('old-token');
    assert.equal(first.status, 'succeeded');
    const id = first.result.connectionId;
    app.setAccount('account-2');
    const wrong = await app.login('wrong-token', id);
    assert.equal(wrong.status, 'failed');
    assert.equal(wrong.error?.code, 'AUTH_ACCOUNT_MISMATCH');
    assert.equal(
      await app.auth.resolveCredential(id, 'access_token'),
      'old-token',
    );
    const different = await app.login('different-token');
    assert.equal(different.status, 'succeeded');
    assert.notEqual(different.result?.connectionId, id);
    assert.equal((await app.auth.connections()).length, 2);
  } finally {
    await app.close();
  }
});
test('explicit bindings validate requirements, survive unrelated edits, and managed secrets fail closed', async () => {
  const app = await setup();
  try {
    await assert.rejects(
      app.auth.resolveCredential('deleted-connection', 'access_token'),
      { code: 'AUTH_NOT_FOUND' },
    );
    const logged = await app.login('token');
    assert.equal(logged.status, 'succeeded');
    const id = logged.result.connectionId;
    await assert.rejects(
      app.sources.create({
        ...app.sourceInput,
        auth: { driverKey: 'other', connectionId: id },
      }),
      { code: 'AUTH_DRIVER_MISMATCH' },
    );
    const draft = await app.sources.create({
      ...app.sourceInput,
      auth: { driverKey: 'demo' },
    });
    await assert.rejects(app.sources.run(draft.id), {
      code: 'AUTH_CONNECTION_REQUIRED',
    });
    const source = await app.sources.create({
      ...app.sourceInput,
      auth: { driverKey: 'demo', connectionId: id },
    });
    assert.equal(
      (await app.sources.update(source.id, { name: 'Renamed' })).auth
        ?.connectionId,
      id,
    );
    await assert.rejects(
      app.auth.resolveCredential(
        id,
        'access_token',
        'https://elsewhere.example',
      ),
      /CREDENTIAL_UNAUTHORIZED_ORIGIN/,
    );
    await app.auth.credentialsClear(id);
    await assert.rejects(
      app.auth.resolveCredential(id, 'access_token'),
      /SECRET_NOT_FOUND/,
    );
    assert.equal(
      (await app.auth.connection(id))?.verification,
      'not_configured',
    );
  } finally {
    await app.close();
  }
});
test('changed authorization clears credentials; label and proxy changes preserve them', async () => {
  const app = await setup();
  try {
    const first = await app.login('token');
    assert.equal(first.status, 'succeeded');
    const id = first.result.connectionId;
    await app.auth.saveConnection({
      ...config,
      id,
      label: '改名',
      useProxy: true,
    });
    assert.equal(await app.auth.resolveCredential(id, 'access_token'), 'token');
    await app.auth.saveConnection({
      ...config,
      id,
      credentialTargets: [
        { ...config.credentialTargets[0], useAt: ['https://new.example.com'] },
      ],
    });
    await assert.rejects(
      app.auth.resolveCredential(id, 'access_token'),
      /SECRET_NOT_FOUND/,
    );
  } finally {
    await app.close();
  }
});
test('concurrent new logins for the same verified identity converge through the database unique constraint', async () => {
  const app = await setup();
  try {
    const results = await Promise.all([
      app.login('token-1'),
      app.login('token-2'),
    ]);
    assert.ok(
      results.every((result) => result.status === 'succeeded'),
      JSON.stringify(results),
    );
    assert.equal(results[0].status, 'succeeded');
    assert.equal(results[1].status, 'succeeded');
    assert.equal(
      results[0].result.connectionId,
      results[1].result.connectionId,
    );
    assert.equal((await app.auth.connections()).length, 1);
  } finally {
    await app.close();
  }
});
test('user input cannot impersonate verified account evidence', async () => {
  const app = await setup();
  try {
    const unsafe = code.replace('account:evidence', 'account:token');
    await app.auth.saveDriver({
      key: 'demo',
      name: 'Demo',
      definition,
      code: unsafe,
    });
    const failed = await app.login('not-an-identity');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error.code, 'AUTH_IDENTITY_UNVERIFIED');
    assert.equal((await app.auth.connections()).length, 0);
  } finally {
    await app.close();
  }
});

test('the same verified account in different authorization contexts stays separate', async () => {
  const app = await setup();
  try {
    const first = await app.login('first');
    const second = await app.login('second', undefined, {
      ...config,
      params: { organization: 'other' },
    });
    assert.equal(first.status, 'succeeded');
    assert.equal(second.status, 'succeeded');
    assert.notEqual(first.result.connectionId, second.result.connectionId);
    assert.equal((await app.auth.connections()).length, 2);
  } finally {
    await app.close();
  }
});
test('a new login without verified identity does not guess account equality', async () => {
  const app = await setup();
  try {
    await app.auth.saveDriver({
      key: 'demo',
      name: 'Demo',
      definition,
      code: code.replace(',account:evidence', ''),
    });
    const first = await app.login('same-token');
    const second = await app.login('same-token');
    assert.equal(first.status, 'succeeded');
    assert.equal(second.status, 'succeeded');
    assert.notEqual(first.result.connectionId, second.result.connectionId);
  } finally {
    await app.close();
  }
});

test('site accounts expose approved usernames and masked credentials while remarks preserve identity', async () => {
  const app = await setup();
  try {
    const first = await app.login('first-long-fixture-token');
    if (first.status !== 'succeeded') throw new Error('fixture login failed');
    app.setAccount('account-2');
    app.setUsername('Bob');
    const second = await app.login('second-long-fixture-token');
    if (second.status !== 'succeeded') throw new Error('fixture login failed');
    const sites = await app.auth.sites();
    assert.equal(sites.length, 1);
    assert.equal(sites[0].name, 'Demo');
    assert.equal(sites[0].accounts.length, 2);
    assert.deepEqual(
      sites[0].accounts.map((account) => account.accountName),
      ['Alice', 'Bob'],
    );
    assert.equal(sites[0].accounts[0].credentials[0].preview, 'firs****oken');
    assert.ok(!JSON.stringify(sites).includes('first-long-fixture-token'));
    const before = await app.store.getConnection(first.result!.connectionId);
    await app.auth.renameConnection(first.result!.connectionId, '团队');
    const after = await app.store.getConnection(first.result!.connectionId);
    assert.equal(after?.label, '团队');
    assert.equal(after?.accountName, 'Alice');
    assert.equal(after?.accountKey, before?.accountKey);
    assert.equal(after?.verifiedAt, before?.verifiedAt);
    assert.equal(
      (
        await app.store.getCredentialBundle(
          first.result!.connectionId,
          'access_token',
        )
      )?.value,
      'first-long-fixture-token',
    );
    assert.notEqual(first.result?.connectionId, second.result?.connectionId);
  } finally {
    await app.close();
  }
});

test('deleting the last account preserves site configuration and supports login after service restart', async () => {
  const app = await setup();
  try {
    const first = await app.login('fixture-token');
    if (first.status !== 'succeeded') throw new Error('fixture login failed');
    await app.auth.deleteConnection(first.result!.connectionId);
    assert.equal((await app.auth.sites())[0].accounts.length, 0);
    await app.auth.close();
    const auth = createAuthService({
      execute: fixtureExecute,
      store: app.store,
      locks: createLockManager(),
      assets: createFileAssetStore('/tmp/omni-auth-sites'),
      publicBaseUrl: 'http://localhost:3000',
    });
    try {
      assert.equal((await auth.sites())[0].canLogin, true);
      const draft = await auth.siteLogin('demo', 'token');
      assert.equal(draft.status, 'waiting_user');
      assert.equal((await app.store.listConnections()).length, 0);
      await auth.cancel(draft.sessionId);
    } finally {
      await auth.close();
    }
  } finally {
    await app.close();
  }
});

test('a first cancelled or failed login leaves Add sign-in ready without storing an account', async () => {
  for (const outcome of ['cancelled', 'failed']) {
    const app = await setup();
    try {
      await assert.rejects(app.auth.startNew(config, 'unknown'), /AUTH_METHOD_NOT_FOUND/);
      assert.equal(await app.store.siteTemplate('demo'), undefined);
      if (outcome === 'cancelled') {
        const draft = await app.auth.startNew(config, 'token');
        assert.equal(draft.status, 'waiting_user');
        await app.auth.cancel(draft.sessionId);
      } else {
        app.setVerifyStatus(401);
        assert.equal((await app.login('fixture-token')).status, 'failed');
      }
      const [site] = await app.auth.sites();
      assert.equal(site.canLogin, true);
      assert.deepEqual(site.accounts, []);

      const alternate = await app.auth.startNew({
        ...config,
        params: { alternate: true },
      }, 'token');
      await app.auth.cancel(alternate.sessionId);
      assert.deepEqual((await app.store.siteTemplate('demo'))?.params, config.params);

      await app.auth.close();
      const restarted = createAuthService({
        execute: fixtureExecute,
        store: app.store,
        locks: createLockManager(),
        assets: createFileAssetStore('/tmp/omni-auth-sites'),
        publicBaseUrl: 'http://localhost:3000',
      });
      try {
        assert.equal((await restarted.sites())[0].canLogin, true);
        const retry = await restarted.siteLogin('demo', 'token');
        assert.equal(retry.status, 'waiting_user');
        assert.deepEqual(await app.store.listConnections(), []);
        await restarted.cancel(retry.sessionId);
      } finally {
        await restarted.close();
      }
    } finally {
      await app.close();
    }
  }
});

test('unapproved display paths cannot expose sealed response fields as usernames', async () => {
  const app = await setup();
  try {
    const driver = (await app.auth.driver('demo'))!;
    await app.auth.saveDriver({
      ...driver,
      code: code.replace(
        "accountNamePointer:'/login'",
        "accountNamePointer:'/private_token'",
      ),
    });
    const done = await app.login('fixture-token');
    assert.equal(done.status, 'failed');
    assert.equal((await app.store.listConnections()).length, 0);
    assert.equal(done.error?.code, 'AUTH_IDENTITY_INVALID');
  } finally {
    await app.close();
  }
});

test('missing usernames remain unknown and credential previews distinguish accounts', async () => {
  const app = await setup();
  try {
    app.setUsername(undefined);
    await app.login('first-long-fixture-token');
    const account = (await app.auth.sites())[0].accounts[0];
    assert.equal(account.accountName, null);
    assert.equal(account.credentials[0].preview, 'firs****oken');
  } finally {
    await app.close();
  }
});

test('site configuration and account creation roll back together on database failure', async () => {
  const app = await setup();
  try {
    await app.db
      .exec(`CREATE FUNCTION reject_site_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture site write failure'; END; $$;
      CREATE TRIGGER reject_site_fixture BEFORE INSERT ON auth_sites FOR EACH ROW EXECUTE FUNCTION reject_site_fixture();`);
    await assert.rejects(app.auth.saveConnection(config));
    assert.equal((await app.store.listConnections()).length, 0);
    assert.equal(await app.store.siteTemplate('demo'), undefined);
  } finally {
    await app.close();
  }
});

test('equivalent Cookie header and browser formats share one preview without deleting either stored representation', async () => {
  const app = await setup();
  try {
    await app.auth.saveDriver({
      key: 'cookies',
      name: 'Cookie site',
      code,
      definition: {
        ...definition,
        methods: [
          {
            ...definition.methods[0],
            verification: 'optional',
            outputs: ['cookies', 'browser'],
          },
        ],
        outputs: [
          { name: 'cookies', label: 'Cookie', kind: 'secret', required: true },
          {
            name: 'browser',
            label: '扫码 Cookie',
            kind: 'cookies',
            required: false,
          },
        ],
      },
    });
    const connection = await app.auth.saveConnection({
      ...config,
      driverKey: 'cookies',
      policy: { ...config.policy, cookieDomains: ['api.example.com'] },
      credentialTargets: [
        {
          output: 'cookies',
          secretName: 'cookie_header',
          format: 'cookie_header',
          useAt: ['https://api.example.com'],
        },
        {
          output: 'browser',
          secretName: 'browser_cookie',
          format: 'browser_cookies_json',
          useAt: ['https://api.example.com'],
        },
      ],
    });
    const header = 'session=session-long-alpha-secret; user=42';
    const browser = JSON.stringify([
      { name: 'user', value: '42', domain: 'api.example.com', path: '/' },
      {
        name: 'session',
        value: 'session-long-alpha-secret',
        domain: 'api.example.com',
        path: '/',
      },
    ]);
    await app.auth.credentialsSet(connection.id, {
      cookie_header: header,
      browser_cookie: browser,
    });
    const view = await app.auth.connection(connection.id);
    assert.equal(view?.credentials.length, 1);
    assert.equal(view?.credentials[0].label, 'Cookie');
    assert.equal(view?.credentials[0].kind, 'cookies');
    assert.equal(
      Object.keys(await app.store.getCredentials(connection.id)).length,
      2,
    );
    // Different secrets can share the same masked prefix/suffix. Never merge those.
    await app.auth.credentialsSet(connection.id, {
      cookie_header: header,
      browser_cookie: browser.replace('alpha', 'bravo'),
    });
    const different = await app.auth.connection(connection.id);
    assert.equal(different?.credentials.length, 2);
    assert.equal(
      different?.credentials[0].preview,
      different?.credentials[1].preview,
    );
    assert.ok(!JSON.stringify(different).includes('alpha'));
    assert.ok(!JSON.stringify(different).includes('bravo'));
  } finally {
    await app.close();
  }
});

test('failed browser login releases its isolated browser scope without creating an account', async () => {
  const app = await setup();
  let closed = 0;
  const auth = createAuthService({
    execute: fixtureExecute,
    store: app.store,
    locks: createLockManager(),
    assets: createFileAssetStore('/tmp/omni-auth-connections'),
    publicBaseUrl: 'http://localhost:3000',
    browserRuntime: {
      close: async () => {},
      createScope: () => ({
        close: async () => {
          closed++;
        },
        command: async (): Promise<AuthJson> => ({
          sessionId: 'page',
          url: 'https://api.example.com/',
        }),
      }),
    },
  });
  try {
    await auth.saveDriver({
      key: 'demo',
      name: 'Demo',
      definition: { ...definition, requiredCapabilities: ['browser.open'] },
      code: `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth'; export default async function(ctx:AuthContext):Promise<AuthOutput> { await ctx.sdk.browser.open({url:'https://api.example.com/'}); return {outcome:'fail',code:'LOGIN_CANCELLED_BY_SITE',message:'网站拒绝登录'}; }`,
    });
    const failed = await auth.startNew(
      {
        ...config,
        policy: {
          ...config.policy,
          browserOrigins: ['https://api.example.com'],
        },
      },
      'token',
    );
    assert.equal(failed.status, 'failed');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, 1);
    assert.equal((await auth.connections()).length, 0);
  } finally {
    await auth.close();
    await app.close();
  }
});

test('computed account metadata cannot replace approved public names with secret input', async () => {
  for (const name of ['Alice', undefined]) {
    const app = await setup();
    try {
      app.setUsername(name);
      await app.auth.saveDriver({
        key: 'demo',
        name: 'Demo',
        definition: {
          ...definition,
          requiredCapabilities: [
            'http.request',
            'compute',
            'credentials.identify',
          ],
        },
        code: code.replace(
          "return {outcome:'complete',credentials:{token},verification:{status:'verified',evidence},account:evidence};",
          `const response = await ctx.sdk.http.request({grant:'me',path:'/me',method:'GET',headers:{authorization:token}});
          const transformed = await ctx.sdk.compute({name:'profile',input:{response:response.ref,secret:token}});
          const resolution = await ctx.sdk.credentials.identify(transformed,{status:200,accountPointer:'/id',accountNamePointer:'/login'});
          if(resolution.status !== 'resolved') return {outcome:'fail',code:'NO_ACCOUNT',message:'fixture'};
          return {outcome:'complete',credentials:{token},verification:{status:'verified',evidence},account:resolution.account};`,
        ),
        computations: {
          profile: `export default function(ctx:any) { return {id:ctx.input.response.id,login:ctx.input.secret}; }`,
        },
      });
      const secret = 'private-input-must-never-be-a-username';
      const done = await app.login(secret, undefined, {
        ...config,
        policy: { ...config.policy, secretCompute: true },
      });
      assert.equal(done.status, 'succeeded', JSON.stringify(done));
      const view = await app.auth.connection(done.result!.connectionId);
      assert.equal(view?.accountName, name ?? null);
      assert.equal(JSON.stringify(view).includes(secret), false);
    } finally {
      await app.close();
    }
  }
});

test('account website icons reuse collected source images and discover only public origin pages on a miss', async () => {
  const { createAuthSiteIconResolver } =
    await import('../src/auth/site-icon.ts');
  const app = await setup();
  try {
    const connection = await app.auth.saveConnection({
      ...config,
      useProxy: true,
    });
    const source = await app.sources.create({
      ...app.sourceInput,
      url: 'https://website.example.com/feed?private=fixture',
      auth: { driverKey: 'demo', connectionId: connection.id },
    });
    const icon = { body: Buffer.from('fixture'), contentType: 'image/png' };
    const requests: Array<{ url: string; useProxy: boolean }> = [];
    let cached = true;
    const resolve = createAuthSiteIconResolver(app.store, {
      get: async (input) =>
        cached && input.url === source.url ? icon : undefined,
      collect: async (input) => {
        requests.push(input);
        return icon;
      },
    });
    assert.equal(await resolve('demo'), icon);
    assert.equal(requests.length, 0);
    cached = false;
    assert.equal(await resolve('demo'), icon);
    assert.deepEqual(requests, [
      { url: 'https://website.example.com/', useProxy: true },
    ]);
    assert.equal(await resolve('unknown'), undefined);
    assert.equal(requests.length, 1);
    await app.sources.update(source.id, {
      url: 'https://unrelated.example.net/feed',
    });
    cached = true;
    assert.equal(await resolve('demo'), icon);
    assert.deepEqual(requests[1], {
      url: 'https://example.com/',
      useProxy: true,
    });
  } finally {
    await app.close();
  }
});

// Credential acceptance and optional profile lookup are intentionally separate requests.
const optionalIdentityCode = code
  .replace(
    "{status:200,accountPointer:'/id',accountNamePointer:'/login'}",
    '{status:200}',
  )
  .replace(
    "return {outcome:'complete',credentials:{token},verification:{status:'verified',evidence},account:evidence};",
    `const resolution = await ctx.sdk.credentials.identify({grant:'me',path:'/me/profile',method:'GET',headers:{authorization:token}},{status:200,accountPointer:'/id',accountNamePointer:'/login'});
    const account = resolution.status === 'resolved' ? resolution.account : null;
    return {outcome:'complete',credentials:{token},verification:{status:'verified',evidence},...(account ? {account} : {})};`,
  );
const optionalIdentityDefinition = {
  ...definition,
  requiredCapabilities: ['credentials.identify'],
};
async function useOptionalIdentity(
  app: Awaited<ReturnType<typeof setup>>,
  source = optionalIdentityCode,
) {
  await app.auth.saveDriver({
    key: 'demo',
    name: 'Demo',
    definition: optionalIdentityDefinition,
    code: source,
  });
}
async function chooseIdentityAction(
  app: Awaited<ReturnType<typeof setup>>,
  session: Awaited<ReturnType<typeof app.login>>,
  actionId: string,
) {
  assert.equal(session.status, 'waiting_user', JSON.stringify(session));
  if (session.status !== 'waiting_user') throw new Error('fixture');
  return app.auth.submit(session.sessionId, {
    interactionId: session.interaction.id,
    actionId,
    submissionId: crypto.randomUUID(),
    values: {},
  });
}

test('optional identity evidence deduplicates independently of credential verification and display names', async () => {
  const app = await setup();
  try {
    await useOptionalIdentity(app);
    app.setUsername(undefined);
    const first = await app.login('first');
    assert.equal(first.status, 'succeeded', JSON.stringify(first));
    assert.equal(first.result?.identity, 'identified');
    const next = await app.login('rotated');
    assert.equal(next.status, 'succeeded', JSON.stringify(next));
    assert.equal(next.result?.connectionId, first.result?.connectionId);
    const view = await app.auth.connection(first.result!.connectionId);
    assert.equal(view?.identity, 'identified');
    assert.equal(view?.accountName, null);
  } finally {
    await app.close();
  }
});

for (const failure of [
  'HTTP_TIMEOUT',
  'HTTP_FAILED',
  'missing',
  'slow',
  401,
  403,
  503,
] as const) {
  test(`optional identity ${failure} leaves usable credentials saved with unknown identity, without guessing equality`, async () => {
    const app = await setup();
    try {
      await useOptionalIdentity(app);
      app.setIdentityFailure(failure);
      const first = await app.login('same-token');
      assert.equal(first.status, 'succeeded', JSON.stringify(first));
      assert.equal(first.result?.identity, 'unknown');
      const view = await app.auth.connection(first.result!.connectionId);
      assert.equal(view?.identity, 'unknown');
      assert.equal(view?.verification, 'verified');
      assert.equal(view?.accountName, null);
      assert.equal(
        await app.auth.resolveCredential(view!.id, 'access_token'),
        'same-token',
      );
      const second = await app.login('same-token');
      assert.equal(second.status, 'succeeded', JSON.stringify(second));
      assert.notEqual(second.result?.connectionId, first.result?.connectionId);
    } finally {
      await app.close();
    }
  });
}

test('optional identity cannot replace required verification, forge credential evidence, or suppress policy errors', async () => {
  const app = await setup();
  try {
    await useOptionalIdentity(app);
    app.setVerifyStatus(401);
    assert.equal((await app.login('invalid')).status, 'failed');
    assert.equal((await app.auth.connections()).length, 0);
    app.setVerifyStatus(200);
    app.setIdentityFailure('NETWORK_DENIED');
    assert.equal((await app.login('denied')).status, 'failed');
    assert.equal((await app.auth.connections()).length, 0);
    app.setIdentityFailure(undefined);
    await useOptionalIdentity(
      app,
      optionalIdentityCode.replace(
        "{status:200,accountPointer:'/id'",
        "{status:99,accountPointer:'/id'",
      ),
    );
    const invalidRule = await app.login('invalid-rule');
    assert.equal(invalidRule.status, 'failed');
    assert.equal(invalidRule.error?.code, 'AUTH_DRIVER_OUTPUT_INVALID');
    await useOptionalIdentity(
      app,
      optionalIdentityCode.replace(
        "verification:{status:'verified',evidence},...(account",
        "verification:{status:'verified',evidence:account!},...(account",
      ),
    );
    const wrongEvidence = await app.login('not-verification');
    assert.equal(wrongEvidence.status, 'failed');
    assert.equal(wrongEvidence.error?.code, 'AUTH_EVIDENCE_INVALID');
  } finally {
    await app.close();
  }
});

test('unknown identity on re-login waits for a host decision; cancelling retains credentials, identity and sources', async () => {
  const app = await setup();
  try {
    const first = await app.login('old-token');
    assert.equal(first.status, 'succeeded', JSON.stringify(first));
    const id = first.result!.connectionId;
    const source = await app.sources.create({
      ...app.sourceInput,
      auth: { driverKey: 'demo', connectionId: id },
    });
    await useOptionalIdentity(app);
    app.setIdentityFailure('HTTP_TIMEOUT');
    const waiting = await app.login('new-token', id);
    assert.equal(waiting.status, 'waiting_user', JSON.stringify(waiting));
    assert.equal(waiting.interaction?.title, '无法确认本次登录的账号');
    assert.equal(JSON.stringify(waiting).includes('new-token'), false);
    await app.auth.cancel(waiting.sessionId);
    const late = await chooseIdentityAction(app, waiting, 'identity-replace');
    assert.equal(late.status, 'cancelled');
    assert.equal(
      await app.auth.resolveCredential(id, 'access_token'),
      'old-token',
    );
    assert.equal((await app.auth.connection(id))?.identity, 'identified');
    assert.equal((await app.sources.get(source.id))?.auth?.connectionId, id);
  } finally {
    await app.close();
  }
});

test('explicit replacement clears the previous identity atomically and preserves source references', async () => {
  const app = await setup();
  try {
    const first = await app.login('old');
    assert.equal(first.status, 'succeeded', JSON.stringify(first));
    const id = first.result!.connectionId;
    await app.sources.create({
      ...app.sourceInput,
      auth: { driverKey: 'demo', connectionId: id },
    });
    await useOptionalIdentity(app);
    app.setIdentityFailure('missing');
    const waiting = await app.login('replacement', id);
    const done = await chooseIdentityAction(app, waiting, 'identity-replace');
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    assert.equal(done.result?.identity, 'unknown');
    const view = await app.auth.connection(id);
    assert.equal(view?.accountKey, null);
    assert.equal(view?.accountName, null);
    assert.equal(view?.sourceIds.length, 1);
    assert.equal(
      await app.auth.resolveCredential(id, 'access_token'),
      'replacement',
    );
  } finally {
    await app.close();
  }
});

test('saving an unknown re-login separately leaves the identified account and source bindings intact', async () => {
  const app = await setup();
  try {
    const first = await app.login('old');
    assert.equal(first.status, 'succeeded', JSON.stringify(first));
    const id = first.result!.connectionId;
    await app.sources.create({
      ...app.sourceInput,
      auth: { driverKey: 'demo', connectionId: id },
    });
    await useOptionalIdentity(app);
    app.setIdentityFailure(503);
    const waiting = await app.login('another', id);
    const done = await chooseIdentityAction(app, waiting, 'identity-save-new');
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    assert.notEqual(done.result?.connectionId, id);
    assert.equal((await app.auth.connection(id))?.sourceIds.length, 1);
    assert.equal(await app.auth.resolveCredential(id, 'access_token'), 'old');
    assert.equal(
      (await app.auth.connection(done.result!.connectionId))?.identity,
      'unknown',
    );
    // The original connection lock is released after saving the new record.
    await app.auth.renameConnection(id, '保留账号');
  } finally {
    await app.close();
  }
});

test('manual import requires explicit identity reset; background verify and refresh preserve established identity', async () => {
  const app = await setup();
  try {
    const first = await app.login('old');
    assert.equal(first.status, 'succeeded', JSON.stringify(first));
    const id = first.result!.connectionId;
    const before = await app.auth.connection(id);
    const backgroundCode = optionalIdentityCode
      .replace(
        "if(ctx.event.type==='input')",
        "if(ctx.event.type==='input'||ctx.event.type==='refresh'||ctx.event.type==='verify')",
      )
      .replace(
        'ctx.event.values.token as never',
        "(ctx.event.type==='input'?ctx.event.values.token:ctx.event.credentials.token) as never",
      )
      .replace(',account:evidence', '');
    await app.auth.saveDriver({
      key: 'demo',
      name: 'Demo',
      definition: optionalIdentityDefinition,
      code: backgroundCode,
    });
    app.setIdentityFailure(503);
    assert.equal((await app.auth.verify(id)).status, 'succeeded');
    assert.equal((await app.auth.refresh(id)).status, 'succeeded');
    const refreshed = await app.auth.connection(id);
    assert.equal(refreshed?.accountKey, before?.accountKey);
    assert.equal(refreshed?.accountName, 'Alice');
    await assert.rejects(
      app.auth.credentialsSet(id, { access_token: 'manual' }),
      { code: 'AUTH_IDENTITY_CONFIRMATION_REQUIRED' },
    );
    assert.equal(await app.auth.resolveCredential(id, 'access_token'), 'old');
    await app.auth.credentialsSet(id, { access_token: 'manual' }, true);
    const imported = await app.auth.connection(id);
    assert.equal(imported?.identity, 'unknown');
    assert.equal(imported?.accountName, null);
    assert.equal(imported?.verification, 'unverified');
  } finally {
    await app.close();
  }
});

test('refresh can establish a previously unknown account identity and persists the reported result', async () => {
  const app = await setup();
  try {
    const refreshCode = optionalIdentityCode
      .replace(
        "if(ctx.event.type==='input')",
        "if(ctx.event.type==='input'||ctx.event.type==='refresh')",
      )
      .replace(
        'ctx.event.values.token as never',
        "(ctx.event.type==='input'?ctx.event.values.token:ctx.event.credentials.token) as never",
      );
    await useOptionalIdentity(app, refreshCode);
    app.setIdentityFailure(503);
    const first = await app.login('refreshable');
    assert.equal(first.status, 'succeeded');
    assert.equal(first.result.identity, 'unknown');
    const id = first.result.connectionId;
    app.setIdentityFailure(undefined);
    const refreshed = await app.auth.refresh(id);
    assert.equal(refreshed.status, 'succeeded', JSON.stringify(refreshed));
    assert.equal(refreshed.result.identity, 'identified');
    const stored = await app.auth.connection(id);
    assert.equal(stored?.identity, 'identified');
    assert.ok(stored?.accountKey);
    assert.equal(stored?.accountName, 'Alice');
    const repeated = await app.login('rotated');
    assert.equal(repeated.status, 'succeeded');
    assert.equal(repeated.result.connectionId, id);
    assert.equal((await app.auth.connections()).length, 1);
  } finally {
    await app.close();
  }
});

test('credential and identity evidence cannot be attached to an unrelated saved candidate', async () => {
  const app = await setup();
  try {
    const anotherInput = {
      name: 'other',
      label: 'Other',
      control: 'password',
      sensitive: true,
      required: true,
    };
    for (const swap of ['identity', 'verification', 'saved'] as const) {
      let mixed = optionalIdentityCode.replace('fields:[', 'fields:[');
      // Both inputs are independent host-issued refs even if their text happens to match.
      mixed = mixed.replace("name:'token'", "name:'token'");
      mixed = mixed.replace('fields: [', 'fields: [');
      mixed = mixed.replace(
        'const token=await',
        "const other=await ctx.sdk.credentials.normalize(ctx.event.values.other as any,'secret','token'); const token=await",
      );
      if (swap === 'identity')
        mixed = mixed.replace(
          "path:'/me/profile',method:'GET',headers:{authorization:token}",
          "path:'/me/profile',method:'GET',headers:{authorization:other}",
        );
      if (swap === 'verification')
        mixed = mixed.replace(
          "path:'/me',method:'GET',headers:{authorization:token}",
          "path:'/me',method:'GET',headers:{authorization:other}",
        );
      if (swap === 'saved')
        mixed = mixed.replace(
          'credentials:{token},verification:',
          'credentials:{token:other},verification:',
        );
      // Insert the additional input in the existing JSON-like fixture declaration.
      mixed = mixed.replace(
        "fields:[{name:'token'",
        'fields:[' + JSON.stringify(anotherInput) + ",{name:'token'",
      );
      mixed = mixed.replace(
        "submitFields:['token']",
        "submitFields:['token','other']",
      );
      await useOptionalIdentity(app, mixed);
      const session = await app.auth.startNew(config, 'token');
      assert.equal(session.status, 'waiting_user', JSON.stringify(session));
      if (session.status !== 'waiting_user') throw new Error('fixture');
      const result = await app.auth.submit(session.sessionId, {
        interactionId: session.interaction.id,
        actionId: 'save',
        submissionId: crypto.randomUUID(),
        values: { token: 'saved-token', other: 'another-token' },
      });
      assert.equal(result.status, 'failed', JSON.stringify(result));
      assert.equal(result.error?.code, 'AUTH_EVIDENCE_CREDENTIAL_MISMATCH');
      assert.equal((await app.auth.connections()).length, 0);
    }
  } finally {
    await app.close();
  }
});

test('optional profile resolution reuses a sealed response and can show a name without claiming a stable identity', async () => {
  const app = await setup();
  try {
    const reuse = code
      .replace(
        'const evidence=await ctx.sdk.credentials.verify(',
        'const response=await ctx.sdk.http.request(',
      )
      .replace(
        ",{status:200,accountPointer:'/id',accountNamePointer:'/login'});",
        "); const evidence=await ctx.sdk.credentials.verify(response.ref,{status:200}); const result=await ctx.sdk.credentials.identify(response.ref,{status:200,accountPointer:'/id',accountNamePointer:'/login'}); const account=result.status==='resolved'?result.account:undefined;",
      )
      .replace('account:evidence', '...(account?{account}:{})');
    await app.auth.saveDriver({
      key: 'demo',
      name: 'Demo',
      definition: {
        ...optionalIdentityDefinition,
        requiredCapabilities: ['credentials.identify', 'http.request'],
      },
      code: reuse,
    });
    app.setAccount(undefined);
    const first = await app.login('first');
    assert.equal(first.status, 'succeeded', JSON.stringify(first));
    assert.equal(first.result?.identity, 'unknown');
    assert.equal(
      (await app.auth.connection(first.result!.connectionId))?.accountName,
      'Alice',
    );
    assert.equal(app.requestCount(), 1);
    const second = await app.login('second');
    assert.equal(second.status, 'succeeded');
    assert.notEqual(first.result?.connectionId, second.result?.connectionId);
  } finally {
    await app.close();
  }
});

test('same-origin read-only policy extensions preserve credentials, identity, and source bindings', async () => {
  const app = await setup();
  try {
    const first = await app.login('old-token');
    assert.equal(first.status, 'succeeded');
    const id = first.result.connectionId;
    const source = await app.sources.create({
      ...app.sourceInput,
      auth: { driverKey: 'demo', connectionId: id },
    });
    const expanded = {
      ...config,
      policy: {
        ...config.policy,
        network: [
          ...config.policy.network,
          {
            id: 'profile',
            origin: 'https://api.example.com',
            pathPrefix: '/user',
            methods: ['GET'],
            publicResponsePaths: ['/name'],
          },
        ],
      },
    };
    await app.auth.saveConnection({ ...expanded, id });
    assert.equal(
      await app.auth.resolveCredential(id, 'access_token'),
      'old-token',
    );
    assert.equal((await app.auth.connection(id))?.identity, 'identified');
    assert.equal((await app.sources.get(source.id))?.auth?.connectionId, id);
    // A new secret destination or a mutating request does not qualify for preservation.
    await app.auth.saveConnection({
      ...expanded,
      id,
      policy: {
        ...expanded.policy,
        network: [
          ...expanded.policy.network,
          {
            id: 'write',
            origin: 'https://api.example.com',
            pathPrefix: '/write',
            methods: ['POST'],
            publicResponsePaths: [],
          },
        ],
      },
    });
    await assert.rejects(
      app.auth.resolveCredential(id, 'access_token'),
      /SECRET_NOT_FOUND/,
    );
  } finally {
    await app.close();
  }
});

test('normalizing two different values derived from the same input cannot reuse candidate evidence', async () => {
  const app = await setup();
  try {
    const mixed = optionalIdentityCode
      .replace(
        'const token=await',
        "const changed=await ctx.sdk.values.format(['different-',ctx.event.values.token],'text');const other=await ctx.sdk.credentials.normalize(changed,'secret','token');const token=await",
      )
      .replace(
        "path:'/me/profile',method:'GET',headers:{authorization:token}",
        "path:'/me/profile',method:'GET',headers:{authorization:other}",
      );
    await app.auth.saveDriver({
      key: 'demo',
      name: 'Demo',
      definition: {
        ...optionalIdentityDefinition,
        requiredCapabilities: ['credentials.identify', 'values.format'],
      },
      code: mixed,
    });
    const result = await app.login('one-source');
    assert.equal(result.status, 'failed', JSON.stringify(result));
    assert.equal(result.error?.code, 'AUTH_EVIDENCE_CREDENTIAL_MISMATCH');
    assert.equal((await app.auth.connections()).length, 0);
  } finally {
    await app.close();
  }
});

test('cookie canonical origins retain credentials only when both browser and cookie domain permissions already exist', () => {
  const old = {
    ...config,
    policy: {
      ...config.policy,
      browserOrigins: ['https://www.example.com'],
      cookieDomains: ['example.com'],
    },
    credentialTargets: [
      {
        ...config.credentialTargets[0],
        format: 'cookie_header' as const,
        useAt: ['https://example.com'],
      },
    ],
  };
  const next = {
    ...old,
    credentialTargets: [
      {
        ...old.credentialTargets[0],
        useAt: ['https://example.com', 'https://www.example.com'],
      },
    ],
    policy: {
      ...old.policy,
      network: [
        ...old.policy.network,
        {
          id: 'self',
          origin: 'https://www.example.com',
          pathPrefix: '/self',
          methods: ['GET'] as Array<'GET'>,
          publicResponsePaths: [],
        },
      ],
    },
  };
  assert.equal(retainsCredentials(old, next), true);
  assert.equal(
    retainsCredentials(
      { ...old, policy: { ...old.policy, browserOrigins: [] } },
      next,
    ),
    false,
  );
  assert.equal(
    retainsCredentials(
      { ...old, policy: { ...old.policy, cookieDomains: [] } },
      next,
    ),
    false,
  );
  assert.equal(
    retainsCredentials(
      {
        ...old,
        credentialTargets: [{ ...old.credentialTargets[0], format: 'secret' }],
      },
      {
        ...next,
        credentialTargets: [{ ...next.credentialTargets[0], format: 'secret' }],
      },
    ),
    false,
  );
});

test('browser observation uses the SDK ref envelope and is bound to the captured cookie snapshot', async () => {
  for (const { switched, format } of [
    { switched: false, format: 'cookie_header' },
    { switched: true, format: 'cookie_header' },
    { switched: false, format: 'browser_cookies_json' },
  ] as const) {
    const db = embeddedDatabase();
    await db.exec(
      await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
    );
    let value = 'cookie-a';
    const store = createAuthStore(db, { apiToken: 'fixture' });
    const auth = createAuthService({
      execute: fixtureExecute,
      store,
      locks: createLockManager(),
      assets: createFileAssetStore('/tmp/omni-auth-browser-proof'),
      publicBaseUrl: 'http://localhost:3000',
      browserRuntime: {
        close: async () => {},
        createScope: () => ({
          close: async () => {},
          command: async (action, _id, params): Promise<AuthJson> => {
            if (action === 'open') {
              assert.equal((params as { provider?: string }).provider, 'chrome');
              return { sessionId: 'page', url: 'https://api.example.com/' };
            }
            if (action === 'cookies')
              return [
                { name: 'session', value, url: 'https://api.example.com' },
                ...(format === 'browser_cookies_json'
                  ? [{ name: '', value: 'nameless-fixture', domain: 'api.example.com', path: '/' }]
                  : []),
              ];
            if (action === 'evaluateWithInput') {
              if (switched) value = 'cookie-b';
              return { id: 'account-1' };
            }
            return {};
          },
        }),
      },
    });
    try {
      await auth.saveDriver({
        key: 'demo',
        name: 'Demo',
        definition: {
          ...definition,
          requiredCapabilities: [
            'browser.open',
            'browser.evaluate',
            'cookies.capture',
            'credentials.identify',
          ],
        },
        code: `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';export default async function auth(ctx:AuthContext):Promise<AuthOutput>{
    const page=await ctx.sdk.browser.open({url:'https://api.example.com/',provider:'chrome'});
    const response=await ctx.sdk.browser.evaluate(page,{expression:'() => ({id:"account-1"})',input:null});
    const captured=await ctx.sdk.cookies.capture({from:page,output:'token'});
    const token=${format === 'browser_cookies_json' ? 'captured' : "await ctx.sdk.credentials.normalize(captured,'cookie_header','token')"};
    const evidence=await ctx.sdk.credentials.verify(response.ref,{status:200});
    const resolution=await ctx.sdk.credentials.identify(response.ref,{status:200,accountPointer:'/id'});
    return {outcome:'complete',credentials:{token},verification:{status:'verified',evidence},...(resolution.status==='resolved'?{account:resolution.account}:{})};
   }`,
      });
      const result = await auth.startNew(
        {
          ...config,
          policy: {
            ...config.policy,
            browserOrigins: ['https://api.example.com'],
            cookieDomains: ['api.example.com'],
          },
          credentialTargets: [
            { ...config.credentialTargets[0], format },
          ],
        },
        'token',
      );
      assert.equal(
        result.status,
        switched ? 'failed' : 'succeeded',
        JSON.stringify(result),
      );
      if (switched) {
        assert.equal(result.status, 'failed');
        assert.equal(result.error?.code, 'AUTH_EVIDENCE_CREDENTIAL_MISMATCH');
      } else {
        assert.equal(result.status, 'succeeded');
        assert.equal(result.result?.identity, 'identified');
        if (format === 'browser_cookies_json') {
          const stored = await auth.resolveCredential(
            result.result!.connectionId,
            'access_token',
            'https://api.example.com',
          );
          assert.ok(stored);
          assert.deepEqual(JSON.parse(stored)[1], {
            name: '', value: 'nameless-fixture', domain: 'api.example.com', path: '/',
          });
        }
      }
    } finally {
      await auth.close();
      await db.close();
    }
  }
});


test('account adoption preflights the real binding, removes only shadows and shares subsequent re-login across sources', async () => {
  const app = await setup();
  const secrets = createSecretStore(app.db, { apiToken: 'fixture-key' });
  let accepted = 'current-token';
  const observed: string[] = [];
  const engine = createCollectorEngine({
    execute: fixtureExecute,
    store: app.engine.store,
    capabilities: (source, helpers) =>
      createCollectorCapabilities({
        sourceId: source.id,
        sourceUrl: source.url,
        log: helpers.log,
        secrets: async (name, destination) =>
          source.auth?.connectionId
            ? app.auth.resolveCredential(
                source.auth.connectionId,
                name,
                destination,
              )
            : source.id
              ? secrets.get(source.id, name)
              : undefined,
        request: async (url, options) => {
          const token = options.headers?.authorization ?? '';
          observed.push(token);
          return {
            url,
            status: token === `Bearer ${accepted}` ? 200 : 401,
            headers: {},
            setCookies: [],
            body: Buffer.from('{}'),
          };
        },
      }),
  });
  const sources = createSourceService({
    engine,
    authStore: app.store,
    locks: createLockManager(),
    repair: {} as Parameters<typeof createSourceService>[0]['repair'],
  });
  const collector = `import type {Collector} from '@omniweaver/collector-sdk';
    const collect:Collector=async ctx=>{
      const result=await ctx.http.request({url:ctx.sourceUrl,credential:{name:'access_token'}});
      if(result.status!==200)return ctx.fail('SOURCE_AUTH_REQUIRED','凭据不可用');
      return [{externalId:'entry',title:'Verified entry',content:'Actual fixture content'}];
    };export default collect;`;
  try {
    const current = await app.login(accepted);
    assert.equal(current.status, 'succeeded');
    const accountId = current.result!.connectionId;
    app.setAccount('different-account');
    const wrong = await app.login('wrong-token');
    assert.equal(wrong.status, 'succeeded');
    const first = await sources.create({ ...app.sourceInput, code: collector });
    await secrets.set(first.id, {
      access_token: 'stale-token',
      auxiliary_key: 'keep-me',
    });
    await assert.rejects(
      secrets.get(first.id, 'access_token', 'https://api.example.com/feed'),
      { code: 'AUTH_CONNECTION_REQUIRED' },
    );
    // A same-named credential on another site is not an account binding.
    assert.equal(
      await secrets.get(
        first.id,
        'access_token',
        'https://other.example.net/feed',
      ),
      'stale-token',
    );
    await assert.rejects(
      sources.update(first.id, {
        auth: { driverKey: 'demo', connectionId: wrong.result!.connectionId },
      }),
      { code: 'SOURCE_AUTH_REQUIRED' },
    );
    assert.equal((await engine.store.getSource(first.id))?.auth, undefined);
    assert.equal(await secrets.get(first.id, 'access_token'), 'stale-token');
    await app.db.exec(`CREATE FUNCTION reject_shadow_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture cleanup failure'; END $$;
      CREATE TRIGGER reject_shadow_cleanup BEFORE DELETE ON source_secrets
      FOR EACH ROW EXECUTE FUNCTION reject_shadow_cleanup();`);
    await assert.rejects(
      sources.update(first.id, {
        auth: { driverKey: 'demo', connectionId: accountId },
      }),
      /fixture cleanup failure/,
    );
    assert.equal((await engine.store.getSource(first.id))?.auth, undefined);
    assert.equal(await secrets.get(first.id, 'access_token'), 'stale-token');
    await app.db.exec('DROP TRIGGER reject_shadow_cleanup ON source_secrets; DROP FUNCTION reject_shadow_cleanup();');
    await sources.update(first.id, {
      auth: { driverKey: 'demo', connectionId: accountId },
    });
    assert.deepEqual(await secrets.list(first.id), ['auxiliary_key']);
    assert.equal(await secrets.get(first.id, 'auxiliary_key'), 'keep-me');
    await assert.rejects(
      secrets.set(first.id, {
        access_token: 'another-stale-token',
        other: 'not-saved',
      }),
      { code: 'AUTH_CREDENTIAL_MANAGED' },
    );
    assert.deepEqual(await secrets.list(first.id), ['auxiliary_key']);
    const second = await sources.create({
      ...app.sourceInput,
      code: collector,
      auth: { driverKey: 'demo', connectionId: accountId },
    });
    app.setAccount('account-1');
    accepted = 'rotated-token';
    assert.equal((await app.login(accepted, accountId)).status, 'succeeded');
    observed.length = 0;
    for (const source of [first, second]) {
      assert.equal((await sources.run(source.id)).status, 'succeeded');
      assert.equal(
        (await sources.items(source.id, 1, 0))[0].externalId,
        'entry',
      );
    }
    assert.deepEqual(observed, [
      'Bearer rotated-token',
      'Bearer rotated-token',
    ]);
    await sources.update(first.id, { auth: null });
    assert.equal(await secrets.get(first.id, 'access_token'), undefined);
  } finally {
    await app.close();
  }
});
