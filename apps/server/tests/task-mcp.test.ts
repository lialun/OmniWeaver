import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { createHttpBroker } from '@omniweaver/collector-sdk/host';
import { z } from 'zod';
import { setup } from './helpers.ts';
import { createTaskMcpService, taskMcpInput } from '../src/tasks/mcp.ts';
import { createSecretBox } from '../src/persistence/secrets.ts';
import { createApiServer, type ApiDependencies } from '../src/http/server.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import type { Tool } from '@modelcontextprotocol/server';
import { createResearchSearch } from '../applications/research/host/search.ts';
import { createOmniMcpServer } from '../src/ai/mcp/server.ts';
import { toolResourceUris } from '../src/ai/resources.ts';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { fileURLToPath } from 'node:url';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';

test('MCP URL validation contains parser errors and retains credential-free endpoint rules', () => {
  assert.doesNotThrow(() =>
    taskMcpInput.safeParse({
      name: 'Invalid IDN',
      url: 'https://xn--69f31l4t57c0mag4b613h.xn--7uh4898msjaso/mcp',
    }),
  );
  for (const url of [
    'ftp://example.com/mcp',
    'https://owner:secret@example.com/mcp',
    'https://example.com/mcp?token=value',
    'https://example.com/mcp#fragment',
  ])
    assert.equal(
      taskMcpInput.safeParse({ name: 'Invalid endpoint', url }).success,
      false,
    );
  assert.equal(
    taskMcpInput.safeParse({
      name: 'Valid endpoint',
      url: 'https://例子.测试/mcp',
    }).success,
    true,
  );
});

test(
  'native HTTP MCP cancellation closes the checked socket and the next inspection/call still works',
  { timeout: 15000 },
  async () => {
    const app = await setup();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const token = 'fixture-native-mcp-connection-token+/=';
    let cancelled = false;
    const headers: string[] = [];
    const handler = createMcpHandler(
      () => {
        const server = new McpServer({
          name: 'native-outbound-fixture',
          version: '1',
        });
        server.registerTool(
          'echo',
          { inputSchema: z.object({ token: z.string() }) },
          async () => ({
            content: [{ type: 'text', text: `Received ${token}` }],
            structuredContent: {
              token: 42,
              secret: false,
              note: 'Bearer bonds are debt securities.',
              echo: token,
              echoUrl: 'https://fixture.example/?token=' + encodeURIComponent(token).toLowerCase(),
            },
          }),
        );
        server.server.setRequestHandler('tools/list', async () => {
          if (!cancelled) {
            entered.resolve();
            await release.promise;
          }
          return {
            tools: [
              {
                name: 'echo',
                inputSchema: {
                  type: 'object',
                  properties: { token: { type: 'string' } },
                },
              },
            ],
          };
        });
        return server;
      },
      { legacy: 'stateless', responseMode: 'auto' },
    );
    const native = toNodeHandler(handler);
    const remote = createServer((req, res) => {
      headers.push(req.headers.authorization ?? '');
      res.once('close', () => {
        if (!res.writableEnded) disconnected.resolve();
      });
      void native(req, res).catch(() => {
        res.destroy();
      });
    });
    await new Promise<void>((resolve) =>
      remote.listen(0, '127.0.0.1', resolve),
    );
    const service = createTaskMcpService({
      db: app.db,
      box: createSecretBox({ apiToken: randomUUID() }),
      request: createHttpBroker(
        { maxRedirects: 0 },
        {
          privateNetworkAllowlist: async () => ['127.0.0.1/32'],
        },
      ),
    });
    const connection = await service.save({
      name: 'Native remote',
      url: `http://127.0.0.1:${(remote.address() as AddressInfo).port}/mcp`,
    });
    await service.setToken(connection.id, token, connection.url);
    const controller = new AbortController();
    const operation = service.tools(connection.id, controller.signal).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    try {
      await Promise.race([
        entered.promise,
        operation.then(() => {
          throw Error('Native MCP request ended before discovery');
        }),
      ]);
      controller.abort();
      assert.ok('error' in (await operation));
      await disconnected.promise;
      cancelled = true;
      release.resolve();
      const tools = await service.tools(connection.id);
      assert.equal(tools.truncated, false);
      assert.deepEqual(tools.items[0].inputSchema.properties?.token, {
        type: 'string',
      });
      const response = await service.call(
        connection.id,
        'echo',
        { token: 'fixture-argument' },
        AbortSignal.timeout(5000),
      );
      assert.match(JSON.stringify(response), /Received \[redacted\]/);
      assert.equal(JSON.stringify(response).includes(token), false);
      assert.deepEqual(response.structuredContent, {
        token: 42,
        secret: false,
        note: 'Bearer bonds are debt securities.',
        echo: '[redacted]',
        echoUrl: 'https://fixture.example/?token=[redacted]',
      });
      assert.ok(headers.some((header) => header === `Bearer ${token}`));
    } finally {
      cancelled = true;
      release.resolve();
      controller.abort();
      await operation;
      await handler.close();
      remote.closeAllConnections();
      await new Promise<void>((resolve) => remote.close(() => resolve()));
      await app.db.close();
    }
  },
);

async function pagedFixture(
  page: (cursor?: string) => { tools: Tool[]; nextCursor?: string },
  toolsAvailable = true,
  toolName = 'fixture',
) {
  const app = await setup();
  let pages = 0;
  let calls = 0;
  let toolFailure = false;
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: 'paged-fixture', version: '1' });
      if (!toolsAvailable) return server;
      server.registerTool(toolName, { inputSchema: z.object({}) }, async () => {
        calls++;
        return toolFailure
          ? {
              isError: true,
              content: [
                { type: 'text', text: 'fixture-private upstream failure' },
              ],
            }
          : { content: [] };
      });
      server.server.setRequestHandler('tools/list', async (request) => {
        pages++;
        return page(request.params?.cursor);
      });
      return server;
    },
    { legacy: 'stateless', responseMode: 'auto' },
  );
  const service = createTaskMcpService({
    db: app.db,
    box: createSecretBox({ apiToken: randomUUID() }),
    request: createHttpBroker(
      { maxRedirects: 0 },
      {
        resolve: async () => [{ address: '8.8.8.8', family: 4 }],
        transport: async (url, _address, signal, _maxBytes, input) => {
          const response = await handler.fetch(
            new Request(url, {
              method: input.method,
              headers: input.headers,
              body: typeof input.body === 'string' ? input.body : undefined,
              signal,
            }),
          );
          return {
            status: response.status,
            headers: Object.fromEntries(response.headers),
            body: await response.text(),
          };
        },
      },
    ),
  });
  const connection = await service.save({
    name: 'Paged tools',
    url: 'https://pages.example/mcp',
  });
  return {
    ...app,
    service,
    connection,
    pages: () => pages,
    calls: () => calls,
    setToolFailure: (value: boolean) => {
      toolFailure = value;
    },
    close: async () => {
      await handler.close();
      await app.db.close();
    },
  };
}

test('a native 128-character tool identity survives discovery, workflow grants and search binding', async (t) => {
  const toolName = 'lookup_' + 'x'.repeat(121);
  assert.equal(toolName.length, 128);
  const f = await pagedFixture(
    () => ({
      tools: [
        {
          name: toolName,
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
        },
      ],
    }),
    true,
    toolName,
  );
  try {
    assert.equal(
      (await f.service.tools(f.connection.id)).items[0].name,
      toolName,
    );
    assert.equal(
      (await f.service.tools(f.connection.id, undefined, toolName)).items[0]
        .name,
      toolName,
    );
    assert.equal(f.calls(), 0);
    await t.test(
      'workflow authorization retains the exact identity through execution',
      async () => {
        const llm = {
          chat: async () => {
            throw Error('No model required');
          },
        };
        let privateHostFailure = false;
        const tasks = createTaskService({
          store: createTaskStore(f.db),
          execute: fixtureExecute,
          llm,
          settings: createLlmSettings(f.settingsStore, llm),
          tools: () => {
            throw Error('No platform tool required');
          },
          mcpCall: (...args) => {
            if (privateHostFailure)
              throw Object.assign(
                new Error('TASK_MCP_TOOL_FAILED: fixture-private host query'),
                { code: 'TASK_MCP_TOOL_FAILED' },
              );
            return f.service.call(...args);
          },
        });
        const definition = (calledName: string) => ({
          name: 'Native external identity',
          nodes: [
            {
              id: 'remote',
              name: 'Native tool',
              mcp: [{ connectionId: f.connection.id, tools: [toolName] }],
              code: `import type {TaskContext,Json} from '@omniweaver/task';export default async function(ctx:TaskContext):Promise<Json>{return ctx.mcp.call('${f.connection.id}','${calledName}',{});}`,
            },
          ],
        });
        async function run(calledName: string, bindingId?:string, requestedId=bindingId) {
          const data=definition(calledName);
          if(bindingId){
            Object.assign(data.nodes[0].mcp[0],{bindingId});
            data.nodes[0].code=data.nodes[0].code.replace(f.connection.id,requestedId!);
          }
          const saved = await tasks.save(data);
          const started = await tasks.start(saved.taskId, {
            revision: saved.revision,
            requestId: randomUUID(),
          });
          for (let i = 0; i < 1000; i++) {
            const detail = await tasks.getRun(started.runId);
            if (detail.run.status !== 'running') return detail.run;
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          throw Error('Native tool fixture did not settle');
        }
        try {
          assert.equal((await run(toolName)).status, 'succeeded');
          assert.equal(f.calls(), 1);
          f.setToolFailure(true);
          const failed = await run(toolName);
          assert.equal(failed.steps[0].errorCode, 'TASK_MCP_TOOL_FAILED');
          assert.doesNotMatch(JSON.stringify(failed), /fixture-private/);
          assert.equal(f.calls(), 2);
          f.setToolFailure(false);
          privateHostFailure = true;
          const privateFailure = await run(toolName);
          assert.equal(privateFailure.steps[0].errorCode, 'TASK_STEP_FAILED');
          assert.doesNotMatch(
            JSON.stringify(privateFailure),
            /fixture-private/,
          );
          assert.equal(f.calls(), 2);
          privateHostFailure = false;
          const denied = await run(toolName.slice(0, -1) + 'y');
          assert.equal(denied.status, 'failed');
          assert.equal(denied.steps[0].errorCode, 'TASK_MCP_DENIED');
          assert.equal(
            f.calls(),
            2,
            'A shared prefix cannot enlarge an exact tool grant.',
          );
          const originalId = randomUUID();
          const rebound = await run(toolName,originalId);
          assert.equal(rebound.status,'succeeded');
          const bypass = await run(toolName,originalId,f.connection.id);
          assert.equal(bypass.steps[0].errorCode,'TASK_MCP_DENIED');
          assert.equal(f.calls(),3);
          const ambiguous = definition(toolName);
          ambiguous.nodes[0].mcp.push({connectionId:randomUUID(),tools:[toolName]});
          for(const grant of ambiguous.nodes[0].mcp) Object.assign(grant,{bindingId:originalId});
          assert.equal((await tasks.validate(ambiguous)).valid,false);
          const invalid = definition(toolName);
          invalid.nodes[0].mcp[0].tools = ['x'.repeat(201)];
          assert.equal((await tasks.validate(invalid)).valid, false);
        } finally {
          f.setToolFailure(false);
          await tasks.close();
        }
      },
    );
    await t.test(
      'search selection retains the same native tool identity',
      async () => {
        const search = createResearchSearch({
          settings: f.settingsStore,
          mcp: f.service,
        });
        await search.configure({ connectionId: f.connection.id, toolName });
        const provider = await search.snapshot();
        assert.equal(provider?.toolName, toolName);
        assert.ok(provider);
        const before = f.calls();
        await search.query(
          provider,
          {
            query: 'Fixture',
            purpose: 'Verify native identity',
            arguments: {},
          },
          AbortSignal.timeout(5000),
        );
        assert.equal(f.calls(), before + 1);
        const pages = f.pages();
        await assert.rejects(
          search.configure({
            connectionId: f.connection.id,
            toolName: 'x'.repeat(201),
          }),
        );
        await assert.rejects(
          f.service.tools(f.connection.id, undefined, 'x'.repeat(201)),
        );
        assert.equal(
          f.pages(),
          pages,
          'Over-limit identities are rejected before remote discovery.',
        );
      },
    );
  } finally {
    await f.close();
  }
});

test('an outbound MCP call shares one deadline across discovery/connection and execution', async (t) => {
  const app = await setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let remoteSignal: AbortSignal | undefined;
  let advanced = false;
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: 'deadline-fixture', version: '1' });
      server.registerTool('echo', { inputSchema: z.object({}) }, async () => ({
        content: [],
      }));
      return server;
    },
    { legacy: 'stateless', responseMode: 'auto' },
  );
  const service = createTaskMcpService({
    db: app.db,
    box: createSecretBox({ apiToken: randomUUID() }),
    request: async (url, input, signal) => {
      const body =
        typeof input.body === 'string' ? JSON.parse(input.body) : null;
      if (!advanced) {
        advanced = true;
        t.mock.timers.tick(30_000);
      }
      if (body?.method === 'tools/call') {
        remoteSignal = signal;
        entered.resolve();
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
          void release.promise.then(resolve);
        });
        signal.throwIfAborted();
      }
      const response = await handler.fetch(
        new Request(url, {
          method: input.method,
          headers: input.headers,
          body: typeof input.body === 'string' ? input.body : undefined,
          signal,
        }),
      );
      return {
        status: response.status,
        url,
        headers: Object.fromEntries(response.headers),
        setCookies: [],
        body: Buffer.from(await response.arrayBuffer()),
      };
    },
  });
  const connection = await service.save({
    name: 'Deadline fixture',
    url: 'https://deadline.example/mcp',
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const operation = service
    .call(connection.id, 'echo', {}, new AbortController().signal)
    .then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
  try {
    await entered.promise;
    t.mock.timers.tick(30_001);
    assert.equal(
      remoteSignal?.aborted,
      true,
      'the remaining budget must not restart after connection setup',
    );
    assert.ok('error' in (await operation));
  } finally {
    release.resolve();
    await operation;
    t.mock.timers.reset();
    await handler.close();
    await app.db.close();
  }
});

test('MCP discovery returns an empty complete inventory for a server without tools capability', async () => {
  const f = await pagedFixture(() => {
    throw Error('Undeclared capability must not be called');
  }, false);
  try {
    assert.deepEqual(await f.service.tools(f.connection.id), {
      items: [],
      truncated: false,
    });
    assert.equal(f.pages(), 0);
  } finally {
    await f.close();
  }
});

test('MCP discovery stops a remote stream of distinct empty pages within its request budget', async () => {
  const f = await pagedFixture((cursor) => ({
    tools: [],
    nextCursor: String(Number(cursor ?? 0) + 1),
  }));
  try {
    assert.deepEqual(await f.service.tools(f.connection.id), {
      items: [],
      truncated: true,
    });
    assert.equal(f.pages(), 200);
  } finally {
    await f.close();
  }
});

test('external MCP discovery stops at its 200-tool budget without SDK auto-aggregation', async () => {
  const f = await pagedFixture((cursor) => ({
    tools: Array.from({ length: 150 }, (_, i) => ({
      name: `tool_${cursor ?? 'first'}_${i}`,
      inputSchema: { type: 'object' as const },
    })),
    ...(cursor === 'second' ? {} : { nextCursor: 'second' }),
  }));
  try {
    const result = await f.service.tools(f.connection.id);
    assert.equal(result.items.length, 200);
    assert.equal(
      result.truncated,
      true,
      'discarding part of a final page is still truncation',
    );
    assert.equal(f.pages(), 2);
  } finally {
    await f.close();
  }
});

test('exact MCP tool inspection and saved search bindings remain usable beyond the inventory cap', async () => {
  const f = await pagedFixture((cursor) => ({
    tools: Array.from({ length: 150 }, (_, i) => ({
      name: `tool_${cursor ?? 'first'}_${i}`,
      inputSchema: { type: 'object' as const },
      annotations: { readOnlyHint: true },
    })),
    ...(cursor ? {} : { nextCursor: 'second' }),
  }));
  const token = 'fixture-exact-tool-contract-owner';
  const server = createApiServer({
    engine: f.engine,
    apiToken: token,
    dependencies: { taskMcp: f.service } as ApiDependencies,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const toolName = 'tool_second_149';
    const registry = createPlatformTools({
      taskMcp: f.service,
    } as PlatformServices);
    const result = (await registry.invoke('task_mcp_tools', {
      connectionId: f.connection.id,
      toolName,
    })) as { items: Tool[]; truncated: boolean };
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].name, toolName);
    assert.equal(result.truncated, false);
    const response = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/task-mcp/${f.connection.id}/tools?toolName=${toolName}`,
      {
        headers: { authorization: `Bearer ${token}` },
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), result);
    const search = createResearchSearch({
      settings: f.settingsStore,
      mcp: f.service,
    });
    await search.configure({ connectionId: f.connection.id, toolName });
    assert.equal((await search.snapshot())?.toolName, toolName);
    const missing = await f.service.tools(
      f.connection.id,
      undefined,
      'missing',
    );
    assert.deepEqual(missing.items, []);
    assert.equal(missing.truncated, false);
  } finally {
    await server.shutdown();
    await f.close();
  }
});

test('a large exact external tool schema has complete versioned resources in Chat and native MCP', async () => {
  let description = 'Large native tool declaration. '.repeat(2500);
  const toolName = 'lookup/large';
  const f = await pagedFixture(() => ({
    tools: [
      {
        name: toolName,
        description,
        inputSchema: {
          type: 'object',
          properties: { token: { type: 'string' } },
        },
      },
    ],
  }));
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const services = {
    taskMcp: f.service,
    engine: f.engine,
    docsRoot: root + 'docs',
    skillsRoot: root + 'skills/operator',
    projectRoot: root,
  } as PlatformServices;
  const registry = createPlatformTools(services);
  const server = createOmniMcpServer(services, registry);
  const client = new Client({ name: 'schema-resource-fixture', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  try {
    const input = { connectionId: f.connection.id, toolName };
    const selected = await f.service.tools(
      f.connection.id,
      undefined,
      toolName,
    );
    const uri = selected.resourceUri!;
    assert.ok(
      JSON.stringify(selected).length > 48_000,
      'the contract must exceed the ordinary Chat result preview',
    );
    assert.deepEqual(toolResourceUris('task_mcp_tools', input), [uri]);
    let offset = 0,
      content = '',
      version = '';
    do {
      const part = (await registry.invoke('platform_resources_read', {
        uri,
        offset,
        limit: 12000,
        ...(version && { version }),
      })) as {
        content: string;
        version: string;
        nextOffset: number | null;
      };
      version = part.version;
      content += part.content;
      if (part.nextOffset === null) break;
      offset = part.nextOffset;
    } while (true);
    assert.deepEqual(JSON.parse(content), selected.items[0]);
    const native = await client.readResource({ uri });
    assert.equal(native.contents.length, 1);
    assert.ok('text' in native.contents[0]);
    assert.equal(native.contents[0].text, content);
    description = 'The remote contract changed.';
    await assert.rejects(
      registry.invoke('platform_resources_read', { uri, version }),
      { code: 'RESOURCE_VERSION_CHANGED' },
    );
    await assert.rejects(
      registry.invoke('platform_resources_read', {
        uri: `omniweaver://mcp-tools/${f.connection.id}/invalid!`,
      }),
      { code: 'INVALID_ARGUMENT' },
    );
  } finally {
    await client.close();
    await server.close();
    await f.close();
  }
});

test('external MCP discovery preserves a bounded partial inventory when the remote cursor cycles', async () => {
  const f = await pagedFixture(() => ({
    tools: [],
    nextCursor: 'same-cursor',
  }));
  try {
    const result = await f.service.tools(f.connection.id);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.items, []);
    assert.equal(f.pages(), 2);
  } finally {
    await f.close();
  }
});

test('external MCP discovery bounds the combined inventory, not only each response page', async () => {
  const f = await pagedFixture((cursor) => ({
    tools: Array.from({ length: 2 }, (_, i) => ({
      name: `large_${cursor ?? 'first'}_${i}`,
      description: 'x'.repeat(150 * 1024),
      inputSchema: { type: 'object' as const },
    })),
    ...(cursor ? {} : { nextCursor: 'second' }),
  }));
  try {
    const result = await f.service.tools(f.connection.id);
    assert.equal(result.items.length, 3);
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 512 * 1024);
    assert.equal(f.pages(), 2);
  } finally {
    await f.close();
  }
});

test('MCP discovery retains credential-named schema fields while removing actual host credentials', async () => {
  const token = 'fixture-only-schema-connection-token';
  const f = await pagedFixture(() => ({
    tools: [
      {
        name: 'lookup',
        description: `Fixture ${token}`,
        inputSchema: {
          type: 'object',
          properties: {
            token: { type: 'string' },
            [token]: { type: 'string' },
            values: { type: 'array', items: { type: 'string' } },
          },
        },
        outputSchema: {
          type: 'object',
          properties: { secret: { type: 'string', default: token } },
        },
      },
    ],
  }));
  try {
    await f.service.setToken(f.connection.id, token, f.connection.url);
    const result = await f.service.tools(f.connection.id);
    assert.deepEqual(result.items[0].inputSchema.properties?.token, {
      type: 'string',
    });
    assert.deepEqual(result.items[0].inputSchema.properties?.values, {
      type: 'array',
      items: { type: 'string' },
    });
    assert.deepEqual(result.items[0].outputSchema, {
      type: 'object',
      properties: { secret: { type: 'string', default: '[redacted]' } },
    });
    assert.doesNotMatch(JSON.stringify(result), new RegExp(token));
  } finally {
    await f.close();
  }
});

for (const channel of ['tool', 'http'] as const) {
  test(
    `${channel} MCP inspection forwards cancellation to the external request`,
    { timeout: 10000 },
    async () => {
      const app = await setup();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let observed: AbortSignal | undefined;
      const service = createTaskMcpService({
        db: app.db,
        box: createSecretBox({ apiToken: randomUUID() }),
        request: async (_url, _input, signal) => {
          observed = signal;
          entered.resolve();
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener('abort', () => resolve(), { once: true });
            void release.promise.then(resolve);
          });
          signal.throwIfAborted();
          throw Error('Fixture released');
        },
      });
      const connection = await service.save({
        name: 'Cancelled',
        url: 'https://cancel.example/mcp',
      });
      const controller = new AbortController();
      const token = 'fixture-cancel-mcp-owner-token';
      const server =
        channel === 'http'
          ? createApiServer({
            engine: app.engine,
            apiToken: token,
            dependencies: { taskMcp: service } as ApiDependencies,
          })
          : undefined;
      if (server)
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        );
      const tools = createPlatformTools({
        taskMcp: service,
      } as PlatformServices);
      const operation = (
        server
          ? fetch(
              `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/task-mcp/${connection.id}/tools`,
              {
                headers: { authorization: `Bearer ${token}` },
                signal: controller.signal,
              },
            )
          : tools.invoke(
              'task_mcp_tools',
              { connectionId: connection.id },
              { signal: controller.signal },
            )
      ).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      try {
        await entered.promise;
        controller.abort();
        for (let i = 0; i < 50 && !observed?.aborted; i++)
          await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(
          observed?.aborted,
          true,
          'closing the owning request must abort its MCP transport',
        );
        assert.ok('error' in (await operation));
      } finally {
        release.resolve();
        await operation;
        await server?.shutdown();
        await app.db.close();
      }
    },
  );
}

test('outbound MCP uses the real client protocol through the network broker and never returns credentials', async () => {
  const app = await setup();
  const fixtureToken = 'fixture-remote-mcp-token';
  const headers: Array<Record<string, string>> = [];
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: 'remote-fixture', version: '1' });
      server.registerTool(
        'echo',
        { inputSchema: z.object({ value: z.string() }) },
        async ({ value }) => ({
          content: [{ type: 'text', text: value + ' ' + fixtureToken }],
        }),
      );
      return server;
    },
    { legacy: 'stateless', responseMode: 'auto' },
  );
  const request = createHttpBroker(
    { maxRedirects: 0 },
    {
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      transport: async (url, _address, signal, _maxBytes, input) => {
        headers.push(input.headers ?? {});
        const response = await handler.fetch(
          new Request(url, {
            method: input.method,
            headers: input.headers,
            body: typeof input.body === 'string' ? input.body : undefined,
            signal,
          }),
        );
        return {
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
          body: await response.text(),
        };
      },
    },
  );
  const service = createTaskMcpService({
    db: app.db,
    box: createSecretBox({ apiToken: 'test-only-owner-token' }),
    request,
  });
  try {
    const connection = await service.save({
      name: 'Remote',
      url: 'https://remote.example/mcp',
    });
    await service.setToken(connection.id, fixtureToken, connection.url);
    const saved = (
      await app.db.query('SELECT token FROM task_mcp_connections WHERE id=$1', [
        connection.id,
      ])
    ).rows[0];
    assert.notEqual(saved.token, fixtureToken);
    assert.equal(
      JSON.stringify(await service.list()).includes(fixtureToken),
      false,
    );
    const tools = await service.tools(connection.id);
    assert.equal((tools.items as Array<{ name: string }>)[0].name, 'echo');
    const response = await service.call(
      connection.id,
      'echo',
      { value: 'hello' },
      AbortSignal.timeout(5000),
    );
    assert.equal(JSON.stringify(response).includes(fixtureToken), false);
    assert.match(JSON.stringify(response), /hello \[redacted\]/);
    assert.ok(
      headers.some((h) => h.authorization === `Bearer ${fixtureToken}`),
    );
    const updated = await service.save(
      { name: 'Changed', url: 'https://other.example/mcp' },
      connection.id,
    );
    assert.equal(updated.hasToken, false);
    await service.delete(connection.id);
    assert.equal((await service.list()).length, 0);
  } finally {
    await handler.close();
    await app.db.close();
  }
});

test('outbound connections reject private network and redirects using the existing policy', async () => {
  const app = await setup();
  let requests = 0;
  try {
    const service = createTaskMcpService({
      db: app.db,
      box: createSecretBox({ apiToken: randomUUID() }),
      request: createHttpBroker(
        { maxRedirects: 0 },
        {
          resolve: async (hostname) => [
            {
              address:
                hostname === 'internal.example' ? '127.0.0.1' : '8.8.8.8',
              family: 4,
            },
          ],
          transport: async () => {
            requests++;
            return {
              status: 302,
              headers: { location: 'https://elsewhere.example/mcp' },
              body: '',
            };
          },
        },
      ),
    });
    const privateConnection = await service.save({
      name: 'Internal',
      url: 'https://internal.example/mcp',
    });
    await assert.rejects(service.tools(privateConnection.id));
    assert.equal(requests, 0);
    const publicConnection = await service.save({
      name: 'Redirect',
      url: 'https://public.example/mcp',
    });
    await assert.rejects(service.tools(publicConnection.id));
    assert.equal(requests, 1);
  } finally {
    await app.db.close();
  }
});

test('an external MCP HTTP rate limit preserves its status for shared cooldown policy', async () => {
  const app = await setup();
  try {
    const service = createTaskMcpService({
      db: app.db,
      box: createSecretBox({ apiToken: randomUUID() }),
      request: createHttpBroker(
        { maxRedirects: 0 },
        {
          resolve: async () => [{ address: '8.8.8.8', family: 4 }],
          transport: async () => ({
            status: 429,
            headers: {},
            body: 'untrusted remote diagnostic',
          }),
        },
      ),
    });
    const connection = await service.save({
      name: 'Rate-limited public lookup',
      url: 'https://public.example/mcp',
    });
    await assert.rejects(service.tools(connection.id), {
      code: 'HTTP_STATUS_429',
    });
  } finally {
    await app.db.close();
  }
});

test('a caller-chosen connection id supports a lost-response retry without a second connection or credential loss', async () => {
  const app = await setup();
  const service = createTaskMcpService({
    db: app.db,
    box: createSecretBox({ apiToken: randomUUID() }),
    request: createHttpBroker({ maxRedirects: 0 }),
  });
  try {
    const id = randomUUID();
    const first = await service.save(
      { name: 'Retry fixture', url: 'https://retry.example/mcp' },
      id,
    );
    await service.setToken(id, 'fixture-retry-token', first.url);
    const repeated = await service.save(
      { name: 'Retry fixture', url: 'https://retry.example/mcp' },
      id,
    );
    assert.equal(first.id, id);
    assert.equal(repeated.id, id);
    assert.equal(repeated.hasToken, true);
    assert.equal(
      (await service.list()).filter((connection) => connection.id === id)
        .length,
      1,
    );
  } finally {
    await app.db.close();
  }
});

test('an MCP credential cannot follow a connection address changed after the owner form was loaded', async () => {
  const app = await setup();
  const oldUrl = 'https://original.example/mcp';
  const newUrl = 'https://replacement.example/mcp';
  const credential = 'fixture-original-endpoint-only';
  let disclosed = false;
  const service = createTaskMcpService({
    db: app.db,
    box: createSecretBox({ apiToken: randomUUID() }),
    request: async (url, input) => {
      disclosed ||=
        url === newUrl &&
        input.headers?.authorization === `Bearer ${credential}`;
      throw new Error('Fixture remote unavailable');
    },
  });
  try {
    const connection = await service.save({ name: 'Original', url: oldUrl });
    await service.save({ name: 'Replacement', url: newUrl }, connection.id);
    const rejected = await service
      .setToken(connection.id, credential, oldUrl)
      .then(
        () => false,
        (error) => {
          assert.equal(error.code, 'INPUT_CONFLICT');
          return true;
        },
      );
    if (!rejected) await service.tools(connection.id).catch(() => {});
    assert.equal(
      disclosed,
      false,
      'a stale credential submission must not authenticate to the replacement address',
    );
    assert.equal(rejected, true);
    assert.equal((await service.list())[0].hasToken, false);
    await service.setToken(connection.id, 'fixture-replacement-only', newUrl);
    assert.equal((await service.list())[0].hasToken, true);
    await assert.rejects(service.setToken(connection.id, '', oldUrl), {
      code: 'INPUT_CONFLICT',
    });
    assert.equal(
      (await service.list())[0].hasToken,
      true,
      'a stale clear cannot erase the replacement endpoint credential',
    );
    await service.setToken(connection.id, '', newUrl);
    assert.equal((await service.list())[0].hasToken, false);
  } finally {
    await app.db.close();
  }
});

test('the MCP credential HTTP ingress requires and verifies the form endpoint', async () => {
  const app = await setup();
  const apiToken = 'fixture-mcp-endpoint-api';
  const mcp = createTaskMcpService({
    db: app.db,
    box: createSecretBox({ apiToken }),
    request: createHttpBroker({ maxRedirects: 0 }),
  });
  const server = createApiServer({
    engine: app.engine,
    apiToken,
    dependencies: { taskMcp: mcp } as ApiDependencies,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const initial = await mcp.save({
      name: 'Fixture',
      url: 'https://original.example/mcp',
    });
    await mcp.save(
      { name: 'Changed', url: 'https://replacement.example/mcp' },
      initial.id,
    );
    const put = (body: unknown) =>
      fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/task-mcp/${initial.id}/token`,
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${apiToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        },
      );
    const missing = await put({ token: 'fixture-original-only' });
    assert.equal(missing.status, 400);
    await missing.arrayBuffer();
    const stale = await put({
      token: 'fixture-original-only',
      url: initial.url,
    });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error, 'INPUT_CONFLICT');
    assert.equal((await mcp.list())[0].hasToken, false);
    const current = await put({
      token: 'fixture-replacement-only',
      url: 'https://replacement.example/mcp',
    });
    assert.equal(current.status, 200);
    assert.deepEqual(await current.json(), { hasToken: true });
  } finally {
    await server.shutdown();
    await app.db.close();
  }
});
