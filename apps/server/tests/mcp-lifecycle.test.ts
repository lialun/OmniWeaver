import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import {
  Client,
  StreamableHTTPClientTransport,
  InMemoryTransport,
} from '@modelcontextprotocol/client';
import { CollectionError } from '@omniweaver/collector-engine';
import { createOmniMcpServer } from '../src/ai/mcp/server.ts';
import { createMcpHttpHandler } from '../src/ai/mcp/http.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { createApiServer, type ApiDependencies } from '../src/http/server.ts';
import { createMcpStore } from '../src/persistence/mcp-store.ts';
import { setup } from './helpers.ts';
import { createPlatformBrowserService } from '../src/browser/service.ts';
import type { BrowserRuntime } from '@omniweaver/collector-sdk/host';
import type { JsonValue } from '@omniweaver/runtime';
import { mcpToolResourceUri } from '../src/tasks/mcp.ts';
import { randomUUID } from 'node:crypto';
import { createAuthService } from '../src/auth/service.ts';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const era of ['modern', 'legacy'] as const)
  for (const kind of ['tool', 'resource'] as const) {
    test(
      `native ${era} MCP ${kind} ${era === 'modern' ? 'cancellation' : 'connection close'} reaches the shared operation`,
      { timeout: 10000 },
      async (t) => {
        const app = await setup();
        const entered = Promise.withResolvers<void>(),
          release = Promise.withResolvers<void>();
        let observed: AbortSignal | undefined;
        const root = fileURLToPath(new URL('../../../', import.meta.url));
        const services = {
          engine: app.engine,
          docsRoot: root + 'docs',
          skillsRoot: root + 'skills/operator',
          projectRoot: root,
          taskMcp: {
            tools: async (_id: string, signal?: AbortSignal) => {
              observed = signal;
              entered.resolve();
              await new Promise<void>((resolve) => {
                if (signal?.aborted) return resolve();
                signal?.addEventListener('abort', () => resolve(), {
                  once: true,
                });
                void release.promise.then(resolve);
              });
              signal?.throwIfAborted();
              return { items: [], truncated: false };
            },
          },
        } as unknown as PlatformServices;
        const token = 'fixture-native-mcp-cancel-owner';
        const handler = createMcpHttpHandler({
          services,
          mcp: createMcpStore(app.db),
          apiToken: token,
        });
        const server = createApiServer({
          engine: app.engine,
          apiToken: token,
          dependencies: { mcpHttp: handler } as ApiDependencies,
        });
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        );
        const client = new Client(
          {
            name: 'native-cancel-fixture',
            version: '1',
          },
          {
            versionNegotiation: { mode: era === 'modern' ? 'auto' : 'legacy' },
          },
        );
        const controller = new AbortController();
        let pending: Promise<unknown> | undefined;
        try {
          await client.connect(
            new StreamableHTTPClientTransport(
              new URL(
                `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
              ),
              {
                requestInit: { headers: { authorization: `Bearer ${token}` } },
              },
            ),
          );
          t.diagnostic(`Native MCP wire era: ${client.getProtocolEra()}`);
          const connectionId = randomUUID();
          pending = (
            kind === 'tool'
              ? client.callTool(
                  { name: 'task_mcp_tools', arguments: { connectionId } },
                  { signal: controller.signal },
                )
              : client.readResource(
                  { uri: mcpToolResourceUri(connectionId, 'lookup') },
                  { signal: controller.signal },
                )
          ).then(
            (value) => ({ value }),
            (error) => ({ error }),
          );
          await Promise.race([
            entered.promise,
            pending.then(() => {
              throw Error('Native context fixture ended before entry');
            }),
          ]);
          assert.ok(observed instanceof AbortSignal);
          if (era === 'modern') controller.abort();
          else await client.close();
          for (let i = 0; i < 50 && !observed.aborted; i++)
            await new Promise((resolve) => setTimeout(resolve, 5));
          assert.equal(observed.aborted, true);
          await pending;
        } finally {
          release.resolve();
          controller.abort();
          await pending;
          await client.close();
          await handler.close();
          await server.shutdown();
          await app.db.close();
        }
      },
    );
  }

for (const era of ['legacy', 'modern'] as const)
  test(`paired native ${era} MCP clients retain their identities at the shared browser boundary`, async () => {
    const app = await setup();
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const store = createMcpStore(app.db);
    const assetRoot = await mkdtemp(join(tmpdir(), 'ow-client-auth-'));
    const auth = createAuthService({
      store: createAuthStore(app.db, {
        apiToken: 'fixture-native-context-owner-token',
      }),
      locks: createLockManager(),
      assets: createFileAssetStore(assetRoot),
      execute: fixtureExecute,
      publicBaseUrl: 'http://127.0.0.1:3000',
    });
    await auth.saveDriver({
      key: 'client-context-fixture',
      name: 'Client context fixture',
      definition: {
        apiVersion: 1,
        defaultMethod: 'token',
        requiredCapabilities: [],
        methods: [
          {
            id: 'token',
            label: 'Token',
            verification: 'optional',
            outputs: ['token'],
            requiredCapabilities: [],
          },
        ],
        outputs: [
          { name: 'token', label: 'Token', kind: 'secret', required: true },
        ],
      },
      code: `import type {AuthOutput} from '@omniweaver/collector-sdk/auth';export default async function():Promise<AuthOutput>{return {outcome:'wait',state:{},interaction:{title:'Continue fixture',blocks:[{type:'text',text:'Pending client-owned login'}],fields:[],actions:[{id:'next',label:'Continue',submitFields:[]}]}};}`,
    });
    const paired = [];
    for (const name of ['First client', 'Second client']) {
      const code = await store.createPairCode();
      paired.push((await store.redeemPairCode(code.code, name))!);
    }
    const browser = createPlatformBrowserService({
      runtime: {
        createScope: () => ({
          command: async (action: string): Promise<JsonValue> =>
            action === 'open'
              ? { sessionId: 'fixture' }
              : {
                  url: 'https://fixture.example',
                  title: 'Private session',
                  text: 'First client data',
                },
          close: async () => {},
        }),
        close: async () => {},
      } as BrowserRuntime,
    } as Parameters<typeof createPlatformBrowserService>[0]);
    const services = {
      engine: app.engine,
      browser,
      auth,
      docsRoot: root + 'docs',
      skillsRoot: root + 'skills/operator',
      projectRoot: root,
    } as PlatformServices;
    const handler = createMcpHttpHandler({
      services,
      mcp: store,
      apiToken: 'fixture-native-context-owner-token',
    });
    const server = createApiServer({
      engine: app.engine,
      apiToken: 'fixture-native-context-owner-token',
      dependencies: {
        mcpHttp: handler,
        mcp: store,
        browser,
        auth,
      } as unknown as ApiDependencies,
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const clients = paired.map(
      () =>
        new Client(
          { name: 'context-fixture', version: '1' },
          {
            versionNegotiation: { mode: era === 'modern' ? 'auto' : 'legacy' },
          },
        ),
    );
    try {
      for (const [index, client] of clients.entries())
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL(
              `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
            ),
            {
              requestInit: {
                headers: { authorization: `Bearer ${paired[index].token}` },
              },
            },
          ),
        );
      const opened = await clients[0].callTool({
        name: 'browser_session_open',
        arguments: { url: 'https://fixture.example' },
      });
      assert.equal(opened.isError, undefined);
      const value = opened.structuredContent as { sessionId: string };
      const own = await clients[0].callTool({
        name: 'browser_snapshot',
        arguments: { sessionId: value.sessionId },
      });
      assert.equal(own.isError, undefined);
      const other = await clients[1].callTool({
        name: 'browser_snapshot',
        arguments: { sessionId: value.sessionId },
      });
      assert.equal(
        other.isError,
        true,
        'a paired client must not read another client browser through an owner fallback',
      );
      const failure = other.content.find((part) => part.type === 'text');
      assert.ok(
        failure && 'text' in failure && typeof failure.text === 'string',
      );
      assert.equal(
        JSON.parse(failure.text).code,
        'BROWSER_SESSION_UNAVAILABLE',
      );
      const second = await clients[1].callTool({
        name: 'browser_session_open',
        arguments: { url: 'https://fixture.example' },
      });
      const secondId = (second.structuredContent as { sessionId: string })
        .sessionId;
      const login = await clients[0].callTool({
        name: 'auth_login_new',
        arguments: {
          connection: {
            driverKey: 'client-context-fixture',
            label: 'Pending login',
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
                output: 'token',
                secretName: 'access_token',
                format: 'secret',
                useAt: ['https://fixture.example'],
              },
            ],
            oauthProfiles: [],
            defaultMethod: 'token',
            useProxy: false,
          },
          method: 'token',
        },
      });
      assert.equal(login.isError, undefined);
      const loginId = (login.structuredContent as { sessionId: string })
        .sessionId;
      assert.equal(auth.getSession(loginId)?.status, 'waiting_user');
      const revoke = await fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp/clients/${paired[0].clientId}`,
        {
          method: 'DELETE',
          headers: {
            authorization: 'Bearer fixture-native-context-owner-token',
          },
        },
      );
      assert.equal(revoke.status, 200);
      await revoke.arrayBuffer();
      assert.equal(
        auth.getSession(loginId)?.status,
        'cancelled',
        'revocation must cancel this paired client pending login too',
      );
      await assert.rejects(
        browser.command(value.sessionId, paired[0].clientId, 'snapshot', {}),
        { code: 'BROWSER_SESSION_UNAVAILABLE' },
      );
      await assert.rejects(
        clients[0].callTool({
          name: 'browser_snapshot',
          arguments: { sessionId: value.sessionId },
        }),
      );
      const retained = await clients[1].callTool({
        name: 'browser_snapshot',
        arguments: { sessionId: secondId },
      });
      assert.equal(retained.isError, undefined);
    } finally {
      for (const client of clients) await client.close();
      await handler.close();
      await server.shutdown();
      await browser.shutdown();
      await auth.close();
      await app.db.close();
      await rm(assetRoot, { recursive: true, force: true });
    }
  });

test('MCP resource failures preserve safe codes without exposing storage errors or their data', async () => {
  const app = await setup();
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const failure = Object.assign(
    new Error('fixture-private database parameter and host path'),
    {
      code: -32001,
      data: { parameter: 'fixture-private storage detail' },
    },
  );
  let missing = false;
  const fail = async (): Promise<never> => {
    if (missing) throw new CollectionError('ITEM_NOT_FOUND');
    throw failure;
  };
  const services = {
    engine: app.engine,
    docsRoot: root + 'docs',
    skillsRoot: root + 'skills/operator',
    projectRoot: root,
    sources: { getItem: fail, get: fail },
    assets: { get: fail },
  } as unknown as PlatformServices;
  const server = createOmniMcpServer(services);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'resource-error-fixture', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    for (const uri of [
      'omniweaver://items/fixture/body',
      'omniweaver://sources/fixture/code',
      `omniweaver://assets/permanent/${'a'.repeat(64)}`,
    ]) {
      await assert.rejects(client.readResource({ uri }), (error) => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(
          error.message + JSON.stringify(error),
          /fixture-private/,
        );
        assert.match(error.message, /Tool execution failed/);
        return true;
      });
    }
    missing = true;
    await assert.rejects(
      client.readResource({ uri: 'omniweaver://items/fixture/body' }),
      /ITEM_NOT_FOUND/,
    );
  } finally {
    await client.close();
    await server.close();
    await app.db.close();
  }
});

for (const resource of ['item-body', 'source-code', 'asset'] as const) {
  test(
    `MCP shutdown drains an admitted ${resource} resource read`,
    { timeout: 15000 },
    async () => {
      const app = await setup();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const root = fileURLToPath(new URL('../../../', import.meta.url));
      const token = 'fixture-only-mcp-resource-token';
      const id = 'a'.repeat(64);
      const wait = async () => {
        entered.resolve();
        await release.promise;
      };
      const services = {
        engine: app.engine,
        docsRoot: root + 'docs',
        skillsRoot: root + 'skills/operator',
        projectRoot: root,
        sources: {
          getItem: async () => {
            await wait();
            return { content: 'Complete item body' };
          },
          get: async () => {
            await wait();
            return { code: 'Complete source code' };
          },
        },
        assets: {
          get: async () => {
            await wait();
            return {
              asset: { assetId: id, contentType: 'text/plain' },
              body: Buffer.from('Complete asset'),
            };
          },
        },
      } as unknown as PlatformServices;
      const handler = createMcpHttpHandler({
        services,
        mcp: createMcpStore(app.db),
        apiToken: token,
      });
      const server = createApiServer({
        engine: app.engine,
        apiToken: token,
        dependencies: { mcpHttp: handler } as ApiDependencies,
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const client = new Client({ name: 'resource-fixture', version: '1' });
      let read: Promise<unknown> | undefined;
      let closing: Promise<void> | undefined;
      let finished = false;
      try {
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL(
              `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
            ),
            { requestInit: { headers: { authorization: `Bearer ${token}` } } },
          ),
        );
        const uri =
          resource === 'asset'
            ? `omniweaver://assets/permanent/${id}`
            : resource === 'source-code'
              ? 'omniweaver://sources/fixture/code'
              : 'omniweaver://items/fixture/body';
        read = client
          .readResource({ uri })
          .then(
            (value) => ({ value }),
            (error) => ({ error }),
          )
          .finally(() => {
            finished = true;
          });
        await entered.promise;
        let closed = false;
        closing = handler.close().then(() => {
          closed = true;
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(
          closed,
          false,
          'storage must stay open until the resource callback settles',
        );
        release.resolve();
        await closing;
        await read;
        assert.equal(finished, true);
      } finally {
        release.resolve();
        await read;
        await closing;
        await client.close();
        await handler.close();
        await server.shutdown();
        await app.db.close();
      }
    },
  );
}

test(
  'MCP shutdown drains a tool whose durable write has already committed',
  { timeout: 15000 },
  async () => {
    const app = await setup();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const token = 'fixture-only-mcp-lifecycle-token';
    let sourceId: string | undefined;
    const services = {
      engine: app.engine,
      settings: app.settingsStore,
      secrets: app.secretStore,
      docsRoot: root + 'docs',
      skillsRoot: root + 'skills/operator',
      projectRoot: root,
      sources: {
        create: async (input: unknown) => {
          const source = await app.engine.saveSource(input);
          sourceId = source.id;
          entered.resolve();
          await release.promise;
          return source;
        },
      },
    } as unknown as PlatformServices;
    const tools = createPlatformTools(services);
    const handler = createMcpHttpHandler({
      services,
      tools,
      mcp: createMcpStore(app.db),
      apiToken: token,
    });
    const server = createApiServer({
      engine: app.engine,
      apiToken: token,
      dependencies: { mcpHttp: handler } as ApiDependencies,
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const client = new Client({ name: 'fixture', version: '1' });
    let call: Promise<unknown> | undefined;
    let closing: Promise<void> | undefined;
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(
            `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
          ),
          { requestInit: { headers: { authorization: `Bearer ${token}` } } },
        ),
      );
      call = client
        .callTool({
          name: 'sources_create',
          arguments: {
            name: 'Durable fixture',
            url: 'https://fixture.example',
            type: 'custom',
            code: 'export default async()=>[];',
            enabled: false,
          },
        })
        .then(
          (value) => ({ value }),
          (error) => ({ error }),
        );
      await entered.promise;
      let closed = false;
      closing = handler.close().then(() => {
        closed = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(
        closed,
        false,
        'closing the MCP transport must not release a running host tool',
      );
      release.resolve();
      await call;
      await closing;
      assert.ok(
        sourceId && (await app.store.getSource(sourceId)),
        'the completed write remains a business result',
      );
    } finally {
      release.resolve();
      await call;
      await closing;
      await client.close();
      await handler.close();
      await server.shutdown();
      await app.db.close();
    }
  },
);

for (const mode of ['auto', 'legacy'] as const)
  test(
    'compact HTTP MCP preserves authenticated write, retrieval, validation and full discovery: ' +
      mode,
    async () => {
      const app = await setup();
      const root = fileURLToPath(new URL('../../../', import.meta.url));
      const mcp = createMcpStore(app.db);
      const services = {
        settings: app.settingsStore,
        engine: app.engine,
        skillsRoot: root + 'skills/operator',
        docsRoot: root + 'docs',
        projectRoot: root,
      } as PlatformServices;
      const apiToken = 'local-compact-test-only-owner';
      const handler = createMcpHttpHandler({ services, mcp, apiToken });
      const server = createApiServer({
        engine: app.engine,
        apiToken,
        dependencies: { mcpHttp: handler } as ApiDependencies,
      });
      const paired = await mcp.redeemPairCode(
        (await mcp.createPairCode()).code,
        'compact',
      );
      assert.ok(paired);
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const client = new Client(
        { name: 'compact-fixture', version: '1' },
        { versionNegotiation: { mode } },
      );
      try {
        const origin =
          'http://127.0.0.1:' +
          (server.address() as AddressInfo).port +
          '/mcp/compact';
        assert.equal((await fetch(origin, { method: 'POST' })).status, 401);
        await client.connect(
          new StreamableHTTPClientTransport(new URL(origin), {
            requestInit: {
              headers: { authorization: 'Bearer ' + paired.token },
            },
          }),
        );
        const listed = await client.listTools();
        const names = listed.tools.map((t) => t.name);
        assert.equal(names.length, 6);
        assert.ok(names.includes('platform_tool_call'));
        const find = await client.callTool({
          name: 'platform_tools_find',
          arguments: { query: 'guidance', effect: 'write' },
        });
        assert.match(JSON.stringify(find), /settings_guidance_change/);
        const translated = await client.callTool({
          name: 'platform_tools_find',
          arguments: { query: '模型适配器', effect: 'write', limit: 1 },
        });
        assert.match(JSON.stringify(translated), /settings_llm_adapter_change/);
        const dispatch = (name: string, input: Record<string, unknown>) =>
          client.callTool({
            name: 'platform_tool_call',
            arguments: { name, input },
          });
        const id = 'instance-fixture';
        const saved = await dispatch('settings_guidance_change', {
          operation: {
            action: 'save',
            definition: { id, content: 'My example', description: 'example' },
            expectedRevision: null,
          },
        });
        assert.ok(!saved.isError);
        assert.match(
          JSON.stringify(await dispatch('settings_guidance_get', { id })),
          /My example/,
        );
        const longId = 'instance-long';
        const content = '长说明🔎'.repeat(2000) + 'end';
        const write = await dispatch('settings_guidance_change', {
          operation: {
            action: 'save',
            definition: { id: longId, content, description: 'example' },
            expectedRevision: null,
          },
        });
        assert.match(JSON.stringify(write.structuredContent), /"revision"/);
        const previews = [
          await dispatch('settings_guidance_get', { id: longId }),
          await client.callTool({
            name: 'skills_read',
            arguments: { id: longId },
          }),
          await dispatch('context_bootstrap', {}),
          await client.callTool({
            name: 'platform_tool_describe',
            arguments: { name: 'settings_llm_profiles' },
          }),
        ];
        for (const [index, result] of previews.entries()) {
          assert.ok(!result.isError);
          const preview = result.structuredContent as {
            truncated: boolean;
            resources: string[];
          };
          assert.equal(preview.truncated, true);
          assert.ok(JSON.stringify(preview).length < 4096);
          const uri = preview.resources[0];
          let offset: number | null = 0;
          let version: string | undefined;
          let full = '';
          do {
            const page = await client.callTool({
              name: 'platform_resources_read',
              arguments: { uri, offset, version },
            });
            assert.ok(!page.isError);
            const data = page.structuredContent as {
              content: string;
              nextOffset: number | null;
              version: string;
            };
            full += data.content;
            offset = data.nextOffset;
            version ??= data.version;
            assert.equal(data.version, version);
          } while (offset !== null);
          if (index === 0)
            assert.equal(JSON.parse(full).entry.content, content);
          if (index === 1) assert.equal(full, content);
          if (index === 2)
            assert.ok(JSON.parse(full).requiredReferences.length);
          if (index === 3)
            assert.ok(JSON.parse(full).inputSchema.properties.operation);
        }
        assert.equal(
          (await dispatch('settings_guidance_change', {})).isError,
          true,
        );
        assert.equal((await dispatch('platform_tool_call', {})).isError, true);
        await mcp.revoke(paired.clientId);
        await assert.rejects(client.listTools());
      } finally {
        await client.close();
        await handler.close();
        await server.shutdown();
        await app.db.close();
      }
    },
  );
