import { createCollectorEngine } from '@omniweaver/collector-engine';
import { sourceCredentials } from '../apps/server/src/source/credentials.ts';
// Disposable external IdP compatibility check. This test never uses a personal
// account, a host bind mount, an existing database, or a privileged container.
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { setDefaultCACertificates } from 'node:tls';
import { load } from 'cheerio';
import { CookieJar } from 'tough-cookie';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import {
  createCollectorCapabilities,
  createFileAssetStore,
  createHttpBroker,
} from '@omniweaver/collector-sdk/host';
import {
  createApiServer,
  type ApiDependencies,
} from '../apps/server/src/http/server.ts';
import { createAuthService } from '../apps/server/src/auth/service.ts';
import { createAuthStore } from '../apps/server/src/persistence/auth-store.ts';
import { createLockManager } from '../apps/server/src/persistence/locks.ts';
import {
  embeddedDatabase,
  setup,
  seedDriver,
  seedConnection,
} from '../apps/server/tests/helpers.ts';
import { openApplications } from '../apps/server/src/applications/catalog.ts';
import { installedPolicy } from '../apps/server/src/applications/packages.ts';
import { createPolicies } from '../apps/server/src/policies/service.ts';
import { oauthDriver } from '../apps/server/tests/oauth-fixture.ts';

const image =
  'ghcr.io/dexidp/dex@sha256:65b72ca0f4b0bf6d4ada84ec21da8851782563404ac7b8f926923d27ceced9ab';
const docker = (...args: string[]) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    timeout: 90000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const temp = await mkdtemp(join(tmpdir(), 'ow-oidc-'));
let container: string | undefined;
let phase = 'setup';
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('CHECK_FAILED');
}
async function freePort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = (listener.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) =>
    listener.close((e) => (e ? reject(e) : resolve())),
  );
  return port;
}
const port = await freePort();
const origin = 'https://127.0.0.1:' + port;
const issuer = origin + '/dex';
const {
  db,
  engine,
  settingsStore,
  store: collectionStore,
  secretStore,
} = await setup({
  database: embeddedDatabase(),
});
const deps = {} as ApiDependencies;
const server = createApiServer({
  engine,
  apiToken: randomBytes(32).toString('hex'),
  dependencies: deps,
});
let auth: ReturnType<typeof createAuthService> | undefined;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const publicBaseUrl =
    'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const redirect = publicBaseUrl + '/api/auth/callback/oauth2/oauth-auth/demo';
  const email = 'owner@example.invalid',
    password = randomBytes(24).toString('hex');
  phase = 'temporary-certificate';
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
    ],
    { cwd: temp, stdio: 'ignore' },
  );
  setDefaultCACertificates([await readFile(join(temp, 'cert.pem'), 'utf8')]);
  phase = 'isolated-account';
  const hash = execFileSync('htpasswd', ['-niB', '-C', '10', 'fixture'], {
    input: password + '\n',
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
    .trim()
    .split(':')[1];
  check(hash?.startsWith('$2'));
  const config = {
    issuer,
    storage: { type: 'memory' },
    expiry: { idTokens: '45s' },
    web: {
      https: '0.0.0.0:5554',
      tlsCert: '/fixture/cert.pem',
      tlsKey: '/fixture/key.pem',
    },
    oauth2: { skipApprovalScreen: true },
    enablePasswordDB: true,
    staticPasswords: [
      { email, hash, username: 'fixture', userID: randomUUID() },
    ],
    staticClients: [
      {
        id: 'demo-client',
        name: 'OmniWeaver Test',
        public: true,
        redirectURIs: [redirect],
      },
    ],
  };
  await writeFile(join(temp, 'config.json'), JSON.stringify(config));
  phase = 'create-provider';
  container = docker(
    'create',
    '--name',
    'ow-idp-' + randomUUID(),
    '--read-only',
    // Dex v2.46.1 timed out refreshing a local password identity without sessions.
    '--env',
    'DEX_SESSIONS_ENABLED=true',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--volume',
    '/fixture',
    '--publish',
    '127.0.0.1:' + port + ':5554',
    '--entrypoint',
    'dex',
    image,
    'serve',
    '/fixture/config.json',
  );
  check(/^[a-f0-9]{64}$/.test(container));
  for (const f of ['config.json', 'cert.pem', 'key.pem']) {
    await chmod(join(temp, f), 0o644);
    docker('cp', join(temp, f), container + ':/fixture/' + f);
  }
  phase = 'start-provider';
  docker('start', container);
  phase = 'discovery';
  const request = async (url: string, init: RequestInit = {}) => {
    check(new URL(url).origin === origin);
    return fetch(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(6000),
    });
  };
  let metadata;
  for (let i = 0; i < 35; i++) {
    try {
      const r = await request(issuer + '/.well-known/openid-configuration');
      if (r.ok) {
        metadata = await r.json();
        break;
      }
    } catch {}
    await wait(250);
  }
  check(metadata?.issuer === issuer);
  for (const name of [
    'authorization_endpoint',
    'token_endpoint',
    'jwks_uri',
    'userinfo_endpoint',
  ])
    check(new URL(metadata[name]).origin === origin);
  phase = 'install-driver';
  const store = createAuthStore(db, {
    apiToken: 'test-only-token-not-for-real-deployment',
  });
  const privateNetworkAllowlist = async () => ['127.0.0.1/32'];
  phase = 'reject-unmatched-tls-name';
  const mismatch = createHttpBroker(
    { maxRedirects: 0 },
    {
      privateNetworkAllowlist,
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    },
  );
  const rejected = await mismatch(
    'https://wrong.example.invalid:' +
      port +
      '/dex/.well-known/openid-configuration',
    {},
    AbortSignal.timeout(6000),
  ).then(
    () => false,
    (e) => e instanceof Error && e.message === 'HTTP_FAILED',
  );
  check(rejected);
  phase = 'install-driver';
  const applications = await openApplications(db, 'empty');
  await applications.change({
    id: 'accounts',
    action: 'install',
    revision: applications.list().revision,
  });
  const policies = createPolicies(settingsStore, fixtureExecute, (id) =>
    installedPolicy(db, id),
  );
  let renewals = 0,
    exchanges = 0;
  auth = createAuthService({
    enabled: () => applications.enabled('accounts'),
    exchange: async (input, signal) => {
      exchanges++;
      return (await policies.snapshot('accounts-exchange'))(input, signal);
    },
    renewal: async (input, signal) => {
      renewals++;
      return (await policies.snapshot('accounts-renewal'))(input, signal);
    },
    execute: fixtureExecute,
    privateNetworkAllowlist,
    store,
    assets: createFileAssetStore(join(temp, 'assets')),
    locks: createLockManager(),
    publicBaseUrl,
  });
  deps.auth = auth;
  deps.applications = applications;
  await seedDriver(db, {
    key: 'oauth-demo',
    definition: {
      apiVersion: 1,
      methods: [
        {
          id: 'oauth',
          label: 'Sign in',
          verification: 'required',
          outputs: ['oauth2'],
          requiredCapabilities: [
            'oauth2.authorization_code',
            'protocol.status',
          ],
        },
      ],
      defaultMethod: 'oauth',
      requiredCapabilities: [],
      outputs: [
        { name: 'oauth2', label: 'Credential', kind: 'oauth2', required: true },
      ],
    },
    code: oauthDriver,
  });
  const id = 'oauth-auth';
  await seedConnection(db, {
    key: id,
    driverKey: 'oauth-demo',
    defaultMethod: 'oauth',
    policy: {
      network: [
        {
          id: 'oidc',
          origin,
          pathPrefix: '/dex',
          methods: ['GET', 'POST'],
          publicResponsePaths: [],
        },
      ],
      browserOrigins: [],
      cookieDomains: [],
      externalOrigins: [origin],
      callbackIssuers: [],
      secretCompute: false,
      secretPageOrigins: [],
      maxSessionSeconds: 600,
    },
    credentialTargets: [
      {
        output: 'oauth2',
        secretName: 'session',
        format: 'oauth2',
        useAt: [origin],
      },
    ],
    oauthProfiles: [
      {
        id: 'demo',
        authorizationEndpoint: metadata.authorization_endpoint,
        tokenEndpoint: metadata.token_endpoint,
        clientId: 'demo-client',
        clientAuthentication: 'none',
        scopes: ['openid', 'email', 'profile', 'offline_access'],
        allowedParameters: [],
        resourceOrigins: [origin],
        oidc: { issuer, jwksUri: metadata.jwks_uri, audience: 'demo-client' },
      },
    ],
  });
  phase = 'start-login';
  const start = await auth.start(id, { method: 'oauth' });
  check(start.status === 'waiting_user');
  const link = start.interaction.blocks.find((b) => b.type === 'link');
  check(link?.type === 'link');
  let url = new URL(link.href);
  check(
    url.searchParams.get('code_challenge_method') === 'S256' &&
      url.searchParams.get('nonce') &&
      url.searchParams.get('redirect_uri') === redirect,
  );
  const jar = new CookieJar();
  let submitted = false;
  let form: URLSearchParams | undefined;
  for (let i = 0; i < 10 && url.origin === origin; i++) {
    phase = submitted ? 'provider-submit' : 'provider-login-form';
    const headers = new Headers();
    const cookie = await jar.getCookieString(url.href);
    if (cookie) headers.set('cookie', cookie);
    const response = await request(url.href, {
      headers,
      method: form ? 'POST' : 'GET',
      body: form,
    });
    for (const entry of response.headers.getSetCookie())
      await jar.setCookie(entry, url.href);
    form = undefined;
    const location = response.headers.get('location');
    if (location && [302, 303, 307].includes(response.status)) {
      url = new URL(location, url);
      continue;
    }
    check(response.ok && !submitted);
    const $ = load(await response.text());
    const login = $('input[type=password]').closest('form');
    check(login.length === 1);
    form = new URLSearchParams();
    login.find('input[type=hidden][name]').each((_, el) => {
      form!.set($(el).attr('name')!, $(el).attr('value') ?? '');
    });
    form.set('login', email);
    form.set('password', password);
    url = new URL(login.attr('action') || url.href, url);
    check(url.origin === origin);
    submitted = true;
  }
  phase = 'callback';
  check(
    submitted &&
      url.origin + url.pathname === redirect &&
      url.searchParams.has('code'),
  );
  const callback = () =>
    fetch(url.href, { redirect: 'manual', signal: AbortSignal.timeout(12000) });
  const result = await callback();
  const done = auth.getSession(start.sessionId);
  if (result.status !== 200 || done?.status !== 'succeeded') {
    const code = done && 'error' in done ? done.error?.code : undefined;
    if (code && /^[A-Z_]{1,64}$/.test(code)) phase += '-' + code;
    throw Error();
  }
  phase = 'reject-replay';
  check((await callback()).status === 400);
  phase = 'verified-identity';
  check((await store.getConnection(id))?.accountKey);
  phase = 'initial-refresh-grant';
  const readBundle = async () =>
    JSON.parse((await store.getCredentialBundle(id, 'session'))?.value ?? '{}');
  const previous = await readBundle();
  check(previous.refresh_token && previous.access_token);
  phase = 'install-collection';
  await applications.change({
    id: 'collection',
    action: 'install',
    revision: applications.list().revision,
  });
  const accountService = auth;
  const broker = createHttpBroker(
    { maxRedirects: 0 },
    { privateNetworkAllowlist },
  );
  const collector = createCollectorEngine({
    store: collectionStore,
    execute: fixtureExecute,
    capabilities: async (source, helpers) =>
      createCollectorCapabilities({
        sourceId: source.id,
        sourceUrl: source.url,
        request: broker,
        log: helpers.log,
        onSecret: helpers.protectSecret,
        onCleanup: helpers.onCleanup,
        secrets: await sourceCredentials(source, {
          accountsEnabled: () => applications.enabled('accounts'),
          authStore: store,
          authService: accountService,
          secretStore,
        }),
      }),
  });
  phase = 'bind-source';
  const source = await collector.saveSource({
    name: 'Provider fixture',
    url: metadata.userinfo_endpoint,
    type: 'custom',
    enabled: false,
    intervalSeconds: 600,
    auth: { driverKey: 'oauth-demo', connectionId: id },
    code: `import type {CollectorContext} from '@omniweaver/collector-sdk';
      export default async function collect(ctx:CollectorContext){
        const response=await ctx.http.request({url:ctx.sourceUrl,credential:{name:'session'}});
        if(response.status!==200)ctx.fail('SOURCE_AUTH_REQUIRED');
        const profile=JSON.parse(response.text);
        return [{externalId:'profile',url:ctx.sourceUrl,title:profile.email}];
      }`,
  });
  phase = 'collect-through-rotation';
  const run = await collector.runSource(source.id);
  check(run.status === 'succeeded' && exchanges === 1 && renewals === 1);
  const items = await collectionStore.listItems(source.id, 10, 0);
  check(items.length === 1 && items[0].title === email);
  phase = 'persist-rotation';
  const rotated = await readBundle();
  check(
    rotated.access_token &&
      rotated.refresh_token &&
      rotated.refresh_token !== previous.refresh_token,
  );
  const visible = JSON.stringify({ done, run, items });
  for (const value of [
    previous.access_token,
    previous.refresh_token,
    rotated.access_token,
    rotated.refresh_token,
  ])
    check(!visible.includes(value));
  phase = 'deny-stale-collector-credentials';
  const lookup = await sourceCredentials(source, {
    accountsEnabled: () => applications.enabled('accounts'),
    authStore: store,
    authService: accountService,
    secretStore,
  });
  await applications.change({
    id: 'accounts',
    action: 'disable',
    revision: applications.list().revision,
  });
  check(
    await lookup('session', metadata.userinfo_endpoint).then(
      () => false,
      (error) => error?.code === 'APPLICATION_DISABLED',
    ),
  );
  check((await collectionStore.listItems(source.id, 10, 0)).length === 1);
  check((await readBundle()).refresh_token === rotated.refresh_token);
  console.log(
    'PASS Dex HTTPS login, PKCE, platform callback, OIDC identity, replay rejection, application-driven rotation and authenticated collection, retained data and revoked access',
  );
} catch (error) {
  const code = (error as { code?: unknown })?.code;
  console.error(
    'OIDC test failed during ' + phase,
    typeof code === 'string' && /^[A-Z0-9_]{1,60}$/.test(code)
      ? code
      : 'CHECK_FAILED',
  );
  process.exitCode = 1;
} finally {
  try {
    await server.shutdown();
    await auth?.close();
    await db.close();
  } finally {
    try {
      if (container) docker('rm', '-f', '-v', container);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
}
