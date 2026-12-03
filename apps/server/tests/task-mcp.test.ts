import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { createHttpBroker } from '@omniweaver/collector-sdk/host';
import { z } from 'zod';
import { setup } from './helpers.ts';
import { createTaskMcpService } from '../src/tasks/mcp.ts';
import { createSecretBox } from '../src/persistence/secrets.ts';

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
    await service.setToken(connection.id, fixtureToken);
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
