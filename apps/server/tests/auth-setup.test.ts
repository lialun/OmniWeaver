import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createAuthService } from '../src/auth/service.ts';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { embeddedDatabase } from './helpers.ts';
import type {
  AuthSetup,
  LoginDriverDefinition,
} from '@omniweaver/collector-sdk/auth';

const applicationSetup: AuthSetup = {
  instructions: 'Configure your application before signing in.',
  params: {},
  useProxy: false,
  policy: {
    network: [
      {
        id: 'oauth',
        origin: 'https://identity.example',
        pathPrefix: '/oauth',
        methods: ['POST'],
        publicResponsePaths: [],
      },
    ],
    browserOrigins: [],
    cookieDomains: [],
    externalOrigins: ['https://identity.example'],
    callbackIssuers: [],
    secretCompute: false,
    secretPageOrigins: [],
    maxSessionSeconds: 600,
  },
  credentialTargets: [
    {
      output: 'oauth2',
      secretName: 'fixture_user',
      format: 'oauth2',
      useAt: ['https://api.example'],
    },
  ],
  oauthProfiles: [
    {
      id: 'fixture',
      deviceAuthorizationEndpoint: 'https://identity.example/oauth/device',
      tokenEndpoint: 'https://identity.example/oauth/token',
      clientAuthentication: 'client_secret_basic',
      scopes: ['read'],
      allowedParameters: [],
      resourceOrigins: ['https://api.example'],
    },
  ],
};
const definition: LoginDriverDefinition = {
  apiVersion: 1,
  setup: applicationSetup,
  defaultMethod: 'device',
  requiredCapabilities: [],
  methods: [
    {
      id: 'device',
      label: 'Authorize',
      verification: 'required',
      outputs: ['oauth2'],
      requiredCapabilities: ['oauth2.device_code', 'protocol.status'],
    },
  ],
  outputs: [
    {
      name: 'oauth2',
      label: 'User authorization',
      kind: 'oauth2',
      required: true,
    },
  ],
};
function fixtureConnection(clientId: string) {
  const { instructions: _instructions, ...connectionSetup } = applicationSetup;
  return {
    ...connectionSetup,
    driverKey: 'fixture',
    label: 'Fixture account',
    defaultMethod: 'device',
    oauthProfiles: applicationSetup.oauthProfiles.map((profile) => ({
      ...profile,
      clientId,
      clientSecretName: 'fixture_' + clientId,
    })),
  };
}

async function fixture(
  request?: Parameters<typeof createAuthService>[0]['request'],
) {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const store = createAuthStore(db, { apiToken: 'fixture-key' });
  const auth = createAuthService({
    store,
    execute: fixtureExecute,
    locks: createLockManager(),
    assets: createFileAssetStore('/tmp/ow-auth-setup'),
    publicBaseUrl: 'https://platform.example',
    ...(request ? { request } : {}),
  });
  await auth.saveDriver({
    key: 'fixture',
    name: 'Fixture OAuth',
    definition,
    computations: {},
    code: `import type { AuthOutput } from '@omniweaver/collector-sdk/auth';
      export default async (): Promise<AuthOutput> => ({ outcome: 'fail', code: 'FIXTURE_ONLY', message: 'Setup fixture' });`,
  });
  return {
    db,
    store,
    auth,
    close: async () => {
      await auth.close();
      await db.close();
    },
  };
}
test('application setup configures a site without an account, encrypts secrets, persists and permits browser logins', async () => {
  const f = await fixture();
  try {
    const initial = (await f.auth.sites())[0];
    assert.equal(initial.canLogin, false);
    assert.equal(initial.canSetup, true);
    const view = await f.auth.siteSetup('fixture');
    assert.deepEqual(view.profiles, [
      {
        id: 'fixture',
        clientId: '',
        needsSecret: true,
        secretConfigured: false,
      },
    ]);
    const payload = {
      driverHash: view.driverHash,
      profiles: [
        {
          id: 'fixture',
          clientId: 'cli_first',
          clientSecret: 'fixture-first-secret',
        },
      ],
    };
    await f.auth.saveSiteSetup('fixture', payload);
    assert.equal((await f.auth.connections()).length, 0);
    assert.equal((await f.auth.sites())[0].canLogin, true);
    const saved = await f.auth.siteSetup('fixture');
    assert.equal(saved.profiles[0].secretConfigured, true);
    assert.doesNotMatch(
      JSON.stringify(saved),
      /fixture-first-secret|oauth_\w{40}/,
    );
    const row = (await f.db.query('SELECT value FROM app_settings')).rows[0];
    assert.doesNotMatch(String(row.value), /fixture-first-secret/);
    const template = (await f.store.siteTemplate('fixture'))!;
    assert.equal(
      await f.store.getApplicationSecret(
        'fixture',
        template.oauthProfiles[0].clientSecretName!,
      ),
      'fixture-first-secret',
    );
    await f.auth.saveSiteSetup('fixture', {
      ...payload,
      profiles: [{ id: 'fixture', clientId: 'cli_first' }],
    });
    assert.equal(
      (await f.auth.siteSetup('fixture')).profiles[0].secretConfigured,
      true,
    );
    // Configuring another application does not mutate existing account installations.
    await f.auth.saveConnection({
      ...fixtureConnection('cli_existing'),
      id: 'existing-account',
    });
    const before = await f.store.getConnection('existing-account');
    await f.auth.saveSiteSetup('fixture', {
      ...payload,
      profiles: [
        {
          id: 'fixture',
          clientId: 'cli_second',
          clientSecret: 'fixture-second-secret',
        },
      ],
    });
    assert.deepEqual(await f.store.getConnection('existing-account'), before);
    assert.equal(
      await f.store.getApplicationSecret(
        'fixture',
        template.oauthProfiles[0].clientSecretName!,
      ),
      'fixture-first-secret',
    );
    assert.equal(
      (await f.store.siteTemplate('fixture'))?.oauthProfiles[0].clientId,
      'cli_second',
    );
  } finally {
    await f.close();
  }
});
test('application setup rejects stale or arbitrary configuration and rolls back secrets on storage failure', async () => {
  const f = await fixture();
  try {
    const view = await f.auth.siteSetup('fixture');
    const base = {
      driverHash: view.driverHash,
      profiles: [{ id: 'fixture', clientId: 'cli_fixture' }],
    };
    for (const value of [
      base,
      { ...base, driverHash: 'stale' },
      {
        ...base,
        profiles: [
          { id: 'unknown', clientId: 'cli_fixture', clientSecret: 'secret' },
        ],
      },
      { ...base, policy: { network: [] } },
      { ...base, profiles: [...base.profiles, ...base.profiles] },
    ])
      await assert.rejects(f.auth.saveSiteSetup('fixture', value));
    assert.equal(await f.store.siteTemplate('fixture'), undefined);
    assert.deepEqual(await f.store.applicationSecrets('fixture'), []);
    await f.db
      .exec(`CREATE FUNCTION reject_setup_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END; $$;
      CREATE TRIGGER reject_setup_fixture BEFORE INSERT ON auth_sites FOR EACH ROW EXECUTE FUNCTION reject_setup_fixture();`);
    await assert.rejects(
      f.auth.saveSiteSetup('fixture', {
        ...base,
        profiles: [{ ...base.profiles[0], clientSecret: 'rollback-secret' }],
      }),
    );
    assert.deepEqual(await f.store.applicationSecrets('fixture'), []);
    assert.equal(await f.store.siteTemplate('fixture'), undefined);
    assert.equal((await f.auth.connections()).length, 0);
  } finally {
    await f.close();
  }
});

test('login selects an account application without changing the default, other accounts or their secrets', async () => {
  const f = await fixture();
  try {
    const driver = (await f.auth.driver('fixture'))!;
    await f.auth.saveDriver({
      ...driver,
      code: `import type { AuthOutput } from '@omniweaver/collector-sdk/auth'; export default async (): Promise<AuthOutput> => ({ outcome:'wait', state:{}, interaction:{ title:'Authorize', blocks:[{type:'text',text:'Authorize account'}], fields:[], actions:[{id:'cancel',label:'Cancel',submitFields:[]}] } });`,
    });
    const view = await f.auth.siteSetup('fixture');
    await f.auth.saveSiteSetup('fixture', {
      driverHash: view.driverHash,
      profiles: [
        {
          id: 'fixture',
          clientId: 'default-client',
          clientSecret: 'default-secret',
        },
      ],
    });
    await f.auth.setApplicationSecret(
      'fixture',
      'fixture_account-client',
      'account-secret',
    );
    await f.auth.saveConnection({
      ...fixtureConnection('account-client'),
      id: 'account-a',
    });
    await f.auth.saveSiteSetup('fixture', {
      driverHash: view.driverHash,
      profiles: [{ id: 'fixture', clientId: 'default-client' }],
    });
    const before = await f.store.getConnection('account-a');
    const apps = (await f.auth.siteSetup('fixture')).applications!;
    assert.equal(apps.length, 2);
    assert.equal(apps[1].connectionId, 'account-a');
    assert.equal(apps[1].profiles[0].clientId, 'account-client');
    assert.doesNotMatch(JSON.stringify(apps), /account-secret|default-secret/);
    const session = await f.auth.siteLogin('fixture', {
      method: 'device',
      templateConnectionId: 'account-a',
    });
    assert.equal(
      session.status,
      'waiting_user',
      JSON.stringify('error' in session ? session.error : null),
    );
    assert.equal((await f.auth.connection(session.connectionId))?.oauthProfiles[0].clientId,'account-client');
    await f.auth.cancel(session.sessionId);
    assert.deepEqual(await f.store.getConnection('account-a'), before);
    assert.equal(
      (await f.store.siteTemplate('fixture'))?.oauthProfiles[0].clientId,
      'default-client',
    );
    assert.equal((await f.store.listConnections()).length, 1);
    await assert.rejects(
      f.auth.siteLogin('fixture', {
        method: 'device',
        templateConnectionId: 'missing',
      }),
      /AUTH_DRIVER_MISMATCH/,
    );
  } finally {
    await f.close();
  }
});

test('application credential references stay sealed and bound to their token endpoint through transformations', async () => {
  const f = await fixture();
  try {
    const view = await f.auth.siteSetup('fixture');
    await f.auth.saveSiteSetup('fixture', {
      driverHash: view.driverHash,
      profiles: [
        {
          id: 'fixture',
          clientId: 'cli_sealed',
          clientSecret: 'fixture-application-secret',
        },
      ],
    });
    const current = await f.store.getDriver('fixture');
    assert.ok(current);
    await f.auth.saveDriver({
      ...current,
      definition: {
        ...definition,
        methods: [
          ...definition.methods,
          {
            ...definition.methods[0],
            id: 'native',
            requiredCapabilities: ['application.credentials', 'http.request'],
          },
        ],
        defaultMethod: 'native',
      },
      code: `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
   export default async function(ctx:AuthContext):Promise<AuthOutput>{
    const app=await ctx.sdk.application.credentials('fixture');
    if(app.clientId!=='cli_sealed')return{outcome:'fail',code:'FIXTURE_BAD',message:'Profile mismatch'};
    const encoded=await ctx.sdk.values.format([app.clientSecret],'text');
    await ctx.sdk.http.request({grant:'oauth',path:'/oauth/wrong',method:'POST',json:{secret:encoded}});
    return{outcome:'fail',code:'FIXTURE_SENT',message:'Should not reach this'};
   }`,
    });
    const login = await f.auth.siteLogin('fixture', {
      method: 'native',
      label: 'Fixture',
      clientId: 'fixture',
    });
    assert.equal(login.status, 'failed');
    assert.equal(
      'error' in login && login.error?.code,
      'AUTH_DESTINATION_DENIED',
    );
    assert.doesNotMatch(JSON.stringify(login), /fixture-application-secret/);
    const saved = (await f.store.getDriver('fixture'))!;
    await f.auth.saveDriver({
      ...saved,
      code: saved.code.replace(
        "path:'/oauth/wrong',method:'POST',json:{secret:encoded}",
        "path:'/oauth/token',method:'POST',headers:{'x-client-secret':encoded},query:{extra:'changed'}",
      ),
    });
    const queryAttempt = await f.auth.siteLogin('fixture', {
      method: 'native',
      label: 'Fixture',
      clientId: 'fixture',
    });
    assert.equal(queryAttempt.status, 'failed');
    assert.equal(
      'error' in queryAttempt && queryAttempt.error?.code,
      'AUTH_DESTINATION_DENIED',
    );
    assert.doesNotMatch(
      JSON.stringify(queryAttempt),
      /fixture-application-secret/,
    );
  } finally {
    await f.close();
  }
});

test('native application login and renewal inject the sealed secret only at the configured endpoint', async () => {
  let issued = 0;
  const f = await fixture(async (url, input) => {
    if (url.endsWith('/oauth/token')) {
      issued++;
      assert.deepEqual(JSON.parse(input.body!.toString()), {
        client_id: 'cli_native',
        client_secret: 'fixture-native-secret',
      });
      return {
        url,
        status: 200,
        headers: { 'content-type': 'application/json' },
        setCookies: [],
        body: Buffer.from(
          JSON.stringify({ access_token: 'fixture-native-token' }),
        ),
      };
    }
    assert.equal(url, 'https://identity.example/oauth/profile');
    assert.equal(input.headers?.authorization, 'Bearer fixture-native-token');
    return {
      url,
      status: 200,
      headers: { 'content-type': 'application/json' },
      setCookies: [],
      body: Buffer.from('{"ok":true}'),
    };
  });
  try {
    const view = await f.auth.siteSetup('fixture');
    await f.auth.saveSiteSetup('fixture', {
      driverHash: view.driverHash,
      profiles: [
        {
          id: 'fixture',
          clientId: 'cli_native',
          clientSecret: 'fixture-native-secret',
        },
      ],
    });
    const current = (await f.store.getDriver('fixture'))!;
    const native = {
      id: 'native',
      label: 'Native application',
      verification: 'required' as const,
      outputs: ['token'],
      requiredCapabilities: [
        'application.credentials',
        'http.request',
        'values.select',
        'values.format',
        'credentials.normalize',
        'credentials.verify',
      ],
    };
    await f.auth.saveDriver({
      ...current,
      definition: {
        ...definition,
        methods: [...definition.methods, native],
        outputs: [
          ...definition.outputs,
          {
            name: 'token',
            kind: 'secret',
            label: 'Application token',
            required: true,
          },
        ],
      },
      code: `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
   export default async function(ctx:AuthContext):Promise<AuthOutput>{
    const app=await ctx.sdk.application.credentials('fixture');
    const result=await ctx.sdk.http.request({grant:'oauth',path:'/oauth/token',method:'POST',json:{client_id:app.clientId,client_secret:app.clientSecret}});
    const raw=await ctx.sdk.values.select(result.ref,'/access_token');
    const token=await ctx.sdk.credentials.normalize(raw,'secret','token');
    const bearer=await ctx.sdk.values.format(['Bearer ',token],'text');
    const evidence=await ctx.sdk.credentials.verify({grant:'oauth',path:'/oauth/profile',method:'POST',headers:{authorization:bearer}},{status:200,pointer:'/ok',equals:true});
    return{outcome:'complete',credentials:{token},verification:{status:'verified',evidence},refresh:{data:{version:1},notBefore:new Date(Date.parse(ctx.now)+(ctx.event.type==='refresh'?3600000:-1000)).toISOString()}};
   }`,
    });
    const template = (await f.store.siteTemplate('fixture'))!;
    const login = await f.auth.startNew(
      {
        ...template,
        driverKey: 'fixture',
        label: 'Native account',
        defaultMethod: 'native',
        credentialTargets: [
          {
            output: 'token',
            secretName: 'client_token',
            format: 'secret',
            useAt: ['https://identity.example'],
          },
        ],
      },
      { method: 'native', clientId: 'fixture' },
    );
    assert.equal(login.status, 'succeeded', JSON.stringify(login));
    assert.doesNotMatch(
      JSON.stringify(login),
      /fixture-native-secret|fixture-native-token/,
    );
    assert.equal(
      await f.auth.resolveCredential(
        login.connectionId,
        'client_token',
        'https://identity.example/oauth/resource',
      ),
      'fixture-native-token',
    );
    assert.equal(issued, 2);
  } finally {
    await f.close();
  }
});

test('interactive operators can select installed application IDs and check readiness without receiving or submitting plaintext secrets', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const { createPlatformTools } = await import('../src/ai/tools/index.ts');
  const registry = createPlatformTools({
    auth: f.auth,
  } as import('../src/ai/tools/index.ts').PlatformServices);
  const driverKey = 'fixture';
  const get = () =>
    registry.invoke('auth_site_setup_get', { driverKey }) as ReturnType<
      typeof f.auth.siteSetup
    >;
  const { driverHash } = await get();
  const setup = {
    driverHash,
    profiles: [{ id: 'fixture', clientId: 'app_one' }],
  };
  const protectedSetup = {
    driverHash,
    profiles: [{ ...setup.profiles[0], clientSecret: 'private-only-value' }],
  };
  await assert.rejects(
    registry.invoke('auth_site_setup_save', { driverKey, ...protectedSetup }),
    { code: 'INVALID_ARGUMENT' },
  );
  await assert.rejects(
    registry.invoke('auth_site_setup_save', { driverKey, ...setup }),
    { code: 'AUTH_APP_SECRET_REQUIRED' },
  );
  await f.auth.saveSiteSetup(driverKey, protectedSetup);
  const names = await registry.invoke('auth_application_secrets_list', {
    driverKey,
  });
  const selected = await registry.invoke('auth_site_setup_save', {
    driverKey,
    ...setup,
  });
  assert.doesNotMatch(
    JSON.stringify({ selected, names }),
    /private-only-value/,
  );
  assert.equal((await get()).profiles[0].secretConfigured, true);
  await assert.rejects(
    registry.invoke('auth_site_setup_save', {
      driverKey,
      ...setup,
      driverHash: 'stale',
    }),
    { code: 'AUTH_CONFIGURATION_CHANGED' },
  );
  assert.equal((await f.auth.connections()).length, 0);
});
