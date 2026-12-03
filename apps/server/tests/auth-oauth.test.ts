import { fixtureExecute } from '@omniweaver/runtime/testing';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createCollectorEngine } from '@omniweaver/collector-engine';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { createAuthService } from '../src/auth/service.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createCollectionStore } from '../src/persistence/collection-store.ts';
import { embeddedDatabase, seedDriver, seedConnection } from './helpers.ts';

const oauthDriver = `import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';
export default async function auth(ctx: AuthContext): Promise<AuthOutput> {
  if (ctx.event.type === 'begin') {
    const started = await ctx.sdk.oauth2.begin({ profile: 'demo', grant: 'authorization_code' });
    return {
      outcome: 'wait', state: {},
      interaction: {
        title: 'OAuth', blocks: started.blocks, fields: [],
        actions: [{ id: 'cancel', label: '取消', submitFields: [] }],
      },
    };
  }
  if (ctx.event.type === 'protocol' && ctx.event.status === 'completed') {
    const status = await ctx.sdk.protocol.status(ctx.event.operation);
    if (status.status !== 'completed') return { outcome: 'fail', code: 'OAUTH_FAILED', message: 'bad status' };
    return {
      outcome: 'complete',
      credentials: { oauth2: ctx.event.result! },
      verification: { status: 'verified', evidence: status.evidence },
    };
  }
  return { outcome: 'fail', code: 'UNEXPECTED_EVENT', message: '不接受' };
}`;

test('OAuth callback exchanges once and concurrent consumers share one refresh and rotated bundle', async () => {
  let refreshCount = 0;
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'fixture' };
  let nonce = '',
    subject = 'fixture-account',
    origin = '';
  const tokenServer = createServer(async (request, response) => {
    if (request.url === '/jwks') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const idToken = await new SignJWT(
      form.get('grant_type') === 'authorization_code' ? { nonce } : {},
    )
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
      .setIssuer(origin)
      .setAudience('demo-client')
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    response.writeHead(200, { 'content-type': 'application/json' });
    if (form.get('grant_type') === 'refresh_token') {
      refreshCount++;
      assert.ok(
        ['oauth-refresh', 'oauth-refresh-2'].includes(
          form.get('refresh_token')!,
        ),
      );
      response.end(
        JSON.stringify({
          access_token: 'oauth-access-2',
          refresh_token: 'oauth-refresh-2',
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: idToken,
        }),
      );
      return;
    }
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('code'), 'test-code');
    assert.equal(form.get('client_id'), 'demo-client');
    assert.ok(form.get('code_verifier'));
    response.end(
      JSON.stringify({
        access_token: 'oauth-access',
        refresh_token: 'oauth-refresh',
        token_type: 'Bearer',
        expires_in: 3600,
        id_token: idToken,
      }),
    );
  });
  tokenServer.listen(0, '127.0.0.1');
  await once(tokenServer, 'listening');
  origin = `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}`;

  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const store = createAuthStore(db, {
    apiToken: 'test-only-token-not-for-real-deployment',
  });
  const locks = createLockManager();
  const engine = createCollectorEngine({ execute: fixtureExecute,
    store: createCollectionStore(db),
    capabilities: () => ({}),
  });
  await engine.initialize();
  const auth = createAuthService({ execute: fixtureExecute,
    store,
    assets: createFileAssetStore('/tmp/omniweaver-oauth-assets'),
    locks,
    publicBaseUrl: 'http://127.0.0.1:3000',
  });
  try {
    await seedDriver(db, {
      key: 'oauth-demo',
      name: 'OAuth demo',
      description: '',
      definition: {
        apiVersion: 1,
        methods: [
          {
            id: 'oauth',
            label: 'OAuth',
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
          { name: 'oauth2', label: 'OAuth', kind: 'oauth2', required: true },
        ],
      },
      code: oauthDriver,
      computations: {},
    });
    await seedConnection(db, {
      key: 'oauth-auth',
      label: 'OAuth auth',
      driverKey: 'oauth-demo',
      params: {},
      policy: {
        network: [
          {
            id: 'token',
            origin,
            pathPrefix: '/',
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
          secretName: 'oauth_bundle',
          format: 'oauth2',
          useAt: [origin],
        },
        {
          output: 'oauth2',
          secretName: 'oauth_alias',
          format: 'oauth2',
          useAt: [origin],
        },
      ],
      oauthProfiles: [
        {
          id: 'demo',
          authorizationEndpoint: `${origin}/authorize`,
          tokenEndpoint: `${origin}/token`,
          clientId: 'demo-client',
          clientAuthentication: 'none',
          scopes: ['read'],
          allowedParameters: [],
          resourceOrigins: [origin],
          oidc: {
            issuer: origin,
            jwksUri: `${origin}/jwks`,
            audience: 'demo-client',
          },
        },
      ],
      defaultMethod: 'oauth',
      useProxy: false,
    });
    const source = await engine.saveSource({
      name: 'OAuth source',
      url: `${origin}/feed`,
      type: 'custom',
      code: 'export default async function() { return []; }',
      auth: { driverKey: 'oauth-demo', connectionId: 'oauth-auth' },
      useProxy: false,
      enabled: false,
      intervalSeconds: 600,
    });
    const started = await auth.start('oauth-auth', 'oauth');
    assert.equal(started.status, 'waiting_user');
    const link = started.interaction?.blocks.find(
      (block) => block.type === 'link',
    ) as { href: string } | undefined;
    assert.ok(link?.href);
    const state = new URL(link.href).searchParams.get('state')!;
    nonce = new URL(link.href).searchParams.get('nonce')!;
    assert.ok(state);
    const callback = await auth.handleOAuthCallback(
      'oauth-auth',
      'demo',
      new URLSearchParams({ code: 'test-code', state }),
    );
    assert.equal(callback.status, 'completed');
    const done = auth.getSession(started.sessionId);
    assert.equal(done?.status, 'succeeded', JSON.stringify(done));
    assert.ok((await store.getConnection('oauth-auth'))?.accountKey);
    const stored = JSON.parse(
      (await store.getCredentialBundle('oauth-auth', 'oauth_bundle'))?.value ??
        '{}',
    ) as Record<string, unknown>;
    assert.equal(stored.access_token, 'oauth-access');
    assert.equal(stored.refresh_token, 'oauth-refresh');
    assert.equal(stored.profile_id, 'demo');
    const connection = (await store.getConnection('oauth-auth'))!;
    const draft = await auth.startNew({
      driverKey: connection.driverKey,
      label: connection.label,
      params: connection.params,
      policy: connection.policy,
      credentialTargets: connection.credentialTargets,
      oauthProfiles: connection.oauthProfiles,
      defaultMethod: connection.defaultMethod,
      useProxy: connection.useProxy,
    });
    assert.equal(draft.status, 'waiting_user');
    const draftLink = draft.interaction.blocks.find((b) => b.type === 'link');
    assert.ok(draftLink?.type === 'link');
    const draftUrl = new URL(draftLink.href);
    nonce = draftUrl.searchParams.get('nonce')!;
    await auth.handleOAuthCallback(
      draft.connectionId,
      'demo',
      new URLSearchParams({
        code: 'test-code',
        state: draftUrl.searchParams.get('state')!,
      }),
    );
    const completedDraft = auth.getSession(draft.sessionId);
    assert.ok(completedDraft?.status === 'succeeded');
    assert.equal(completedDraft.result.connectionId, connection.id);
    // A new-login draft is parsed in schema order, then persisted as JSONB.
    // Resolving its bundle must survive the database's object-key reordering.
    assert.equal(
      await auth.resolveCredential(connection.id, 'oauth_bundle'),
      'oauth-access',
    );
    await store.updateOAuthBundle({
      connectionId: 'oauth-auth',
      secretName: 'oauth_bundle',
      bundle: stored,
      profileId: 'demo',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      metadata: '{}',
      credentialSetId: crypto.randomUUID(),
    });
    assert.deepEqual(
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          auth.resolveCredential(
            'oauth-auth',
            i % 2 ? 'oauth_alias' : 'oauth_bundle',
          ),
        ),
      ),
      Array(5).fill('oauth-access-2'),
    );
    assert.equal(refreshCount, 1);
    const refreshed = JSON.parse(
      (await store.getCredentialBundle('oauth-auth', 'oauth_bundle'))?.value ??
        '{}',
    ) as Record<string, unknown>;
    assert.equal(refreshed.access_token, 'oauth-access-2');
    assert.equal(refreshed.refresh_token, 'oauth-refresh-2');
    assert.equal(
      JSON.parse(
        (await store.getCredentialBundle('oauth-auth', 'oauth_alias'))!.value,
      ).refresh_token,
      'oauth-refresh-2',
    );
    subject = 'different-account';
    await store.updateOAuthBundle({
      connectionId: 'oauth-auth',
      secretName: 'oauth_bundle',
      bundle: refreshed,
      profileId: 'demo',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      metadata: '{}',
      credentialSetId: crypto.randomUUID(),
    });
    await assert.rejects(auth.resolveCredential('oauth-auth', 'oauth_bundle'), {
      code: 'AUTH_ACCOUNT_MISMATCH',
    });
    assert.deepEqual(
      JSON.parse(
        (await store.getCredentialBundle('oauth-auth', 'oauth_bundle'))!.value,
      ),
      refreshed,
    );
    const repeated = await auth.handleOAuthCallback(
      'oauth-auth',
      'demo',
      new URLSearchParams({ code: 'test-code', state }),
    );
    assert.equal(repeated.status, 'rejected');
  } finally {
    tokenServer.closeAllConnections();
    await auth.close();
    await db.close();
    await new Promise<void>((resolve) => tokenServer.close(() => resolve()));
  }
});
