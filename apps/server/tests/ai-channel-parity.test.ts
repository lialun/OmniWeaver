import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { publicToolError } from '../src/ai/tools/common.ts';
import {
  CollectionError,
  sourceInputSchema,
} from '@omniweaver/collector-engine';
import { compile, CompilationError } from '@omniweaver/runtime';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createUiAgentService } from '../src/ai/agent.ts';
import { defaultSkillsRoot } from '../src/ai/context.ts';
import { createLlmClient } from '../src/ai/llm/client.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createOmniMcpServer } from '../src/ai/mcp/server.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import { setup } from './helpers.ts';

type Request = {
  messages: Array<{ role: string; content?: unknown }>;
  stream?: boolean;
};
type Reply = string | { name: string; input: unknown };
function reply(
  response: ServerResponse,
  value: Reply,
  index: number,
  stream = true,
) {
  if (!stream) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'fixture-' + index,
        object: 'chat.completion',
        model: 'fixture',
        created: 1,
        choices: [
          {
            index: 0,
            finish_reason: typeof value === 'string' ? 'stop' : 'tool_calls',
            message: {
              role: 'assistant',
              content: typeof value === 'string' ? value : null,
              ...(typeof value === 'string'
                ? {}
                : {
                    tool_calls: [
                      {
                        id: 'call-' + index,
                        type: 'function',
                        function: {
                          name: value.name,
                          arguments: JSON.stringify(value.input),
                        },
                      },
                    ],
                  }),
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      }),
    );
    return;
  }
  const base = {
    id: 'fixture-' + index,
    object: 'chat.completion.chunk',
    model: 'fixture',
    created: 1,
  };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const delta =
    typeof value === 'string'
      ? { content: value }
      : {
          tool_calls: [
            {
              index: 0,
              id: 'call-' + index,
              type: 'function',
              function: {
                name: value.name,
                arguments: JSON.stringify(value.input),
              },
            },
          ],
        };
  response.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta }] })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: typeof value === 'string' ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
  );
  response.end('data: [DONE]\n\n');
}
async function fixture(
  services: Partial<PlatformServices>,
  handler: (body: Request, index: number) => Reply,
) {
  const requests: Request[] = [];
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Request;
    requests.push(body);
    reply(
      response,
      handler(body, requests.length),
      requests.length,
      body.stream === true,
    );
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({
    endpoint: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
    model: 'fixture',
  });
  const shared = {
    ...services,
    skillsRoot: defaultSkillsRoot,
    docsRoot: '/unavailable',
  } as PlatformServices;
  const tools = createPlatformTools(shared);
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools,
    skillsRoot: defaultSkillsRoot,
  });
  const server = createOmniMcpServer(shared, tools);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'fixture', version: '1' });
  await client.connect(clientTransport);
  return {
    agent,
    settings,
    client,
    conversations,
    tools,
    requests,
    close: async () => {
      await client.close();
      await server.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await app.db.close();
    },
  };
}
const invoke = (name: string, input: unknown): Reply => ({
  name: 'platform_tool_call',
  input: { name, input },
});

test('public validation errors expose constraints without custom error payloads', () => {
  const error = new z.ZodError([
    {
      code: 'custom',
      path: ['config'],
      message: 'authorization=private-fixture-sensitive-response',
    },
  ]);
  const safe = publicToolError(error);
  assert.equal(safe.code, 'INVALID_ARGUMENT');
  assert.match(safe.message, /config/);
  assert.doesNotMatch(JSON.stringify(safe), /private-fixture|authorization/);
});

test('documented broker failures retain their code without exposing unknown exceptions', () => {
  assert.equal(publicToolError(new Error('HTTP_FAILED')).code, 'HTTP_FAILED');
  const denied = publicToolError(new Error('NETWORK_DENIED'));
  assert.equal(denied.code, 'NETWORK_DENIED');
  assert.match(denied.message, /不能证明目标站点已下线/);
  assert.equal(
    publicToolError(new Error('private-fixture-secret')).code,
    'TOOL_FAILED',
  );
  assert.doesNotMatch(
    JSON.stringify(publicToolError(new Error('private-fixture-secret'))),
    /private-fixture/,
  );
});

test('trusted compiler diagnostics survive tool errors while lookalike execution errors stay private', async () => {
  await assert.rejects(
    compile('export default function(): number { return "wrong"; }', {
      moduleName: '@fixture/contracts',
      declarations: 'export {};',
      entryCheck:
        "import main from './entry.js'; const result: number = main();",
    }),
    (error) => {
      assert.ok(error instanceof CompilationError);
      const safe = publicToolError(error);
      assert.equal(safe.code, 'TYPE_ERROR');
      assert.match(safe.message, /TYPE_ERROR:1:/);
      assert.match(safe.message, /not assignable/);
      return true;
    },
  );
  const unknown = publicToolError(
    new Error('TYPE_ERROR: private-fixture-secret'),
  );
  assert.equal(unknown.code, 'TOOL_FAILED');
  assert.doesNotMatch(JSON.stringify(unknown), /private-fixture/);
});

test('MCP and chat retain the same safe failure reason without exposing raw secrets', async () => {
  const f = await fixture(
    {
      sources: {
        get: async () => {
          throw new CollectionError(
            'SOURCE_NOT_FOUND',
            '来源不存在；authorization=private-fixture',
          );
        },
      } as unknown as PlatformServices['sources'],
    },
    (body, index) => {
      if (index === 1)
        return invoke('sources_get', {
          id: '11111111-1111-4111-8111-111111111111',
        });
      const messages = JSON.stringify(body.messages);
      assert.match(messages, /SOURCE_NOT_FOUND/);
      assert.match(messages, /来源不存在/);
      assert.doesNotMatch(messages, /private-fixture/);
      return '来源不存在，需要检查目标。';
    },
  );
  try {
    const result = await f.client.callTool({
      name: 'sources_get',
      arguments: { id: '11111111-1111-4111-8111-111111111111' },
    });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.structuredContent), /来源不存在/);
    assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
    const chat = await f.agent.chat({ message: '读取这个来源。' });
    const record = await f.conversations.get(chat.conversationId, 20, 0);
    const evidence = JSON.stringify(record?.messages);
    assert.match(evidence, /SOURCE_NOT_FOUND: 来源不存在/);
    assert.doesNotMatch(evidence, /private-fixture/);
    const invalid = await f.client.callTool({
      name: 'sources_get',
      arguments: { id: 'invalid' },
    });
    assert.equal(invalid.isError, true);
    await assert.rejects(
      f.tools.invoke('sources_get', { id: 'invalid' }),
      /platform_tool_describe/,
    );
  } finally {
    await f.close();
  }
});

test('business validation names the invalid interval and lets chat correct it without a duplicate write', async () => {
  const source = {
    name: 'Fixture',
    type: 'custom',
    url: 'https://fixture.example',
    code: 'export default async () => []',
    intervalSeconds: 0,
  };
  let creates = 0;
  const id = '66666666-6666-4666-8666-666666666666';
  const f = await fixture(
    {
      sources: {
        create: async (input: unknown) => {
          const parsed = sourceInputSchema.parse(input);
          creates++;
          return { ...parsed, id };
        },
      } as unknown as PlatformServices['sources'],
    },
    (body, index) => {
      if (index === 1) return invoke('sources_create', source);
      if (index === 2) {
        const transcript = JSON.stringify(body.messages);
        assert.match(transcript, /intervalSeconds/);
        assert.match(transcript, /不得小于 30/);
        assert.doesNotMatch(transcript, /TOOL_FAILED/);
        return invoke('sources_create', { ...source, intervalSeconds: 30 });
      }
      return '已按有效参数创建。';
    },
  );
  try {
    const invalid = await f.client.callTool({
      name: 'sources_create',
      arguments: source,
    });
    assert.equal(invalid.isError, true);
    assert.match(
      JSON.stringify(invalid.structuredContent),
      /intervalSeconds.*30/,
    );
    assert.equal(creates, 0);
    const result = await f.agent.chat({
      message: '创建临时来源，参数不合法时按工具反馈纠正。',
    });
    assert.equal(result.message, '已按有效参数创建。');
    assert.equal(creates, 1);
  } finally {
    await f.close();
  }
});

test('MCP and internal chat deliver the same managed image; history stores references and resolves them again', async () => {
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=',
    'base64',
  );
  const assetId = 'a'.repeat(64);
  let reads = 0;
  const f = await fixture(
    {
      assets: {
        get: async () => {
          reads++;
          return {
            asset: {
              assetId,
              contentType: 'image/png',
              bytes: image.length,
              sha256: assetId,
            },
            body: image,
          };
        },
      } as unknown as PlatformServices['assets'],
    },
    (_body, index) =>
      index === 1 ? invoke('assets_get', { assetId }) : '图片已读取。',
  );
  try {
    const mcp = await f.client.callTool({
      name: 'assets_get',
      arguments: { assetId },
    });
    assert.equal(
      mcp.content.find((part) => part.type === 'image')?.data,
      image.toString('base64'),
    );
    const first = await f.agent.chat({ message: '读取并检查这张平台图片。' });
    assert.match(
      JSON.stringify(f.requests[1]?.messages),
      new RegExp(
        image.toString('base64').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      ),
    );
    const stored = await f.conversations.get(first.conversationId, 20, 0);
    assert.ok(
      !JSON.stringify(stored).includes(image.toString('base64')),
      'binary payload is not duplicated in stored tool parts',
    );
    assert.match(JSON.stringify(stored), /platform-tool-result/);
    await f.agent.chat({
      conversationId: first.conversationId,
      message: '根据上面的图片继续。',
    });
    assert.ok(
      JSON.stringify(f.requests[2]?.messages).includes(
        image.toString('base64'),
      ),
    );
    assert.equal(
      reads,
      3,
      'one MCP read, one live read, one historical image resolution',
    );
  } finally {
    await f.close();
  }
});

test('the internal adapter does not remove an owner operation available over MCP', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const revoked: string[] = [];
  const f = await fixture(
    {
      mcp: {
        revoke: async (id: string) => {
          revoked.push(id);
        },
      } as unknown as PlatformServices['mcp'],
      auth: {
        cancelClient: async () => {},
      } as unknown as PlatformServices['auth'],
      browser: {
        closeClient: async () => {},
      } as unknown as PlatformServices['browser'],
    },
    (_body, index) =>
      index === 1 ? invoke('mcp_clients_revoke', { id }) : '已撤销。',
  );
  try {
    const mcp = await f.client.callTool({
      name: 'mcp_clients_revoke',
      arguments: { id },
    });
    assert.equal(mcp.isError, undefined);
    const chat = await f.agent.chat({ message: '撤销指定的测试客户端授权。' });
    assert.equal(chat.message, '已撤销。');
    assert.deepEqual(revoked, [id, id]);
  } finally {
    await f.close();
  }
});

test('large tool results expose a complete shared resource through paged reads and MCP resources', async () => {
  const code = 'export const entry = "' + '完整内容'.repeat(17000) + '";';
  const f = await fixture(
    {
      engine: {
        store: { getPlatformAdapter: async () => ({ key: 'fixture', code }) },
      } as unknown as PlatformServices['engine'],
    },
    (_body, index) =>
      index === 1
        ? invoke('platform_adapters_get', { key: 'fixture' })
        : '已发现完整读取入口。',
  );
  try {
    const result = await f.agent.chat({ message: '检查共享适配器。' });
    assert.equal(result.message, '已发现完整读取入口。');
    assert.match(
      JSON.stringify(f.requests[1]?.messages),
      /omniweaver:\/\/adapters\/fixture\/code/,
    );
    const uri = 'omniweaver://adapters/fixture/code';
    let restored = '',
      offset = 0;
    let version: string | undefined;
    do {
      const page = (await f.tools.invoke('platform_resources_read', {
        uri,
        offset,
        limit: 12000,
        version,
      })) as { content: string; nextOffset: number | null; version: string };
      version ??= page.version;
      restored += page.content;
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    } while (offset < code.length);
    assert.equal(restored, code);
    await assert.rejects(
      f.tools.invoke('platform_resources_read', {
        uri,
        version: '0'.repeat(64),
      }),
      { code: 'RESOURCE_VERSION_CHANGED' },
    );
    const resource = await f.client.readResource({ uri });
    assert.equal(
      resource.contents[0] && 'text' in resource.contents[0]
        ? resource.contents[0].text
        : undefined,
      code,
    );
    await assert.rejects(
      f.tools.invoke('platform_resources_read', { uri: 'file:///etc/passwd' }),
      { code: 'INVALID_ARGUMENT' },
    );
    await assert.rejects(
      f.tools.invoke('platform_resources_read', {
        uri: 'https://example.com/private',
      }),
      { code: 'INVALID_ARGUMENT' },
    );
  } finally {
    await f.close();
  }
});

test('create, authorize, collect and verify use the same source input contract in MCP and chat', async () => {
  const id = '22222222-2222-4222-8222-222222222222';
  const source = {
    name: 'Fixture messages',
    type: 'custom',
    url: 'https://fixture.example/messages',
    code: 'export default async () => []',
    contentKind: 'message',
    auth: { driverKey: 'fixture', connectionId: 'fixture-account' },
    enabled: false,
  };
  const calls: Array<{ action: string; input: unknown }> = [];
  const f = await fixture(
    {
      sources: {
        create: async (input: unknown) => {
          calls.push({ action: 'create', input });
          return { ...source, id };
        },
        run: async (sourceId: string) => {
          calls.push({ action: 'run', input: sourceId });
          return {
            id: 'fixture-run',
            sourceId,
            status: 'succeeded',
            itemCount: 1,
          };
        },
        items: async (sourceId: string) => {
          calls.push({ action: 'items', input: sourceId });
          return [
            {
              id,
              sourceId,
              externalId: 'fixture-1',
              author: 'Fixture sender',
              content: 'Fixture message',
            },
          ];
        },
      } as unknown as PlatformServices['sources'],
    },
    (_body, index) =>
      index === 1
        ? invoke('sources_create', source)
        : index === 2
          ? invoke('sources_run', { id })
          : index === 3
            ? invoke('items_list', { sourceId: id, includeContent: true })
            : '来源已创建，授权已绑定，采集结果已核实。',
  );
  try {
    await f.client.callTool({ name: 'sources_create', arguments: source });
    await f.client.callTool({ name: 'sources_run', arguments: { id } });
    await f.client.callTool({
      name: 'items_list',
      arguments: { sourceId: id, includeContent: true },
    });
    const result = await f.agent.chat({
      message: '使用已有授权添加指定来源，采集并验证正文和发送者。',
    });
    assert.deepEqual(calls.slice(0, 3), calls.slice(3));
    assert.deepEqual(
      calls.map((call) => call.action),
      ['create', 'run', 'items', 'create', 'run', 'items'],
    );
    assert.deepEqual((calls[3]?.input as { auth: unknown }).auth, source.auth);
    const record = await f.conversations.get(result.conversationId, 20, 0);
    assert.equal(
      record?.messages.filter((message) => message.role === 'assistant').length,
      1,
      'all steps belong to one persisted assistant turn',
    );
  } finally {
    await f.close();
  }
});

test('retry keeps the completed write and continues verification without creating a second source', async () => {
  const id = '33333333-3333-4333-8333-333333333333';
  let creates = 0,
    recovering = false;
  const f = await fixture(
    {
      sources: {
        create: async () => {
          creates++;
          return { id, name: 'Fixture' };
        },
        list: async () => [
          { id, name: 'Fixture', url: 'https://fixture.example' },
        ],
      } as unknown as PlatformServices['sources'],
    },
    (body, index) => {
      if (index === 1)
        return invoke('sources_create', { name: 'Fixture', type: 'custom' });
      if (!recovering)
        return '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="sources_create"></｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>';
      assert.ok(JSON.stringify(body.messages).includes(id));
      assert.ok(!JSON.stringify(body.messages).includes('DSML'));
      return index === 4 ? invoke('sources_list', {}) : '已核实已有来源。';
    },
  );
  try {
    await assert.rejects(f.agent.chat({ message: '创建来源并验证。' }), {
      code: 'LLM_TOOL_PROTOCOL_ERROR',
    });
    const records = await f.conversations.list({ limit: 10, offset: 0 });
    const before = await f.conversations.get(records[0]!.id, 20, 0);
    assert.equal(before?.status, 'failed');
    assert.ok(JSON.stringify(before).includes(id));
    recovering = true;
    await f.agent.chat({
      conversationId: records[0]!.id,
      message: '创建来源并验证。',
      retry: true,
    });
    assert.equal(creates, 1);
    const after = await f.conversations.get(records[0]!.id, 20, 0);
    assert.equal(after?.status, 'completed');
    assert.equal(
      after?.messages.filter((message) => message.role === 'user').length,
      1,
    );
  } finally {
    await f.close();
  }
});

test('capped create results retain the committed source ID and a complete read path', async () => {
  const id = '55555555-5555-4555-8555-555555555555';
  const code = 'export default async function collect() { return []; }';
  const f = await fixture(
    {
      sources: {
        create: async () => ({ code: 'x'.repeat(60_000), id }),
      } as unknown as PlatformServices['sources'],
    },
    (_body, index) => {
      if (index === 1)
        return invoke('sources_create', {
          name: 'Fixture',
          type: 'custom',
          url: 'https://fixture.example',
          code,
          enabled: false,
        });
      return '来源已创建，可按返回 ID 核验。';
    },
  );
  try {
    const result = await f.agent.chat({ message: '创建指定的临时来源。' });
    assert.equal(result.message, '来源已创建，可按返回 ID 核验。');
    const prompt = JSON.stringify(f.requests.at(-1)?.messages);
    assert.ok(
      prompt.includes(id),
      'capped create output must retain the committed ID',
    );
    assert.ok(
      prompt.includes('omniweaver://sources/' + id + '/full'),
      'capped create output must link a complete read path',
    );
  } finally {
    await f.close();
  }
});

test('auto-compaction preserves executed results and cannot invalidate a failed-turn retry', async () => {
  const id = '44444444-4444-4444-8444-444444444444';
  let summaries = 0;
  const f = await fixture({}, (body) => {
    const prompt = JSON.stringify(body.messages);
    if (
      prompt.includes('请把下面的对话历史压缩') ||
      prompt.includes('Compact the conversation history below')
    ) {
      summaries++;
      assert.match(prompt, /executed result/);
      assert.match(prompt, new RegExp(id));
      return '来源已创建，id=' + id + '；继续核验，禁止重复创建。';
    }
    assert.match(prompt, new RegExp(id));
    assert.match(prompt, /核验已有来源/);
    return '已核对已创建的来源。';
  });
  try {
    await f.settings.update({ contextTokens: 12_000 });
    const conversation = await f.conversations.create({
      kind: 'internal_chat',
      title: 'Compacted retry fixture',
    });
    await f.conversations.append(conversation.id, 'user', {
      uiMessage: {
        id: 'retry-user',
        role: 'user',
        parts: [{ type: 'text', text: '核验已有来源' }],
      },
    });
    await f.conversations.append(conversation.id, 'assistant', {
      uiMessage: {
        id: 'retry-assistant',
        role: 'assistant',
        metadata: { status: 'failed' },
        parts: [
          {
            type: 'tool-platform_tool_call',
            toolCallId: 'created',
            state: 'output-available',
            input: { name: 'sources_create', input: {} },
            output: JSON.stringify({ code: 'x'.repeat(60_000), id }),
          },
        ],
      },
    });
    await f.conversations.finish(conversation.id, 'failed');
    const result = await f.agent.chat({
      conversationId: conversation.id,
      message: '核验已有来源',
      retry: true,
    });
    assert.equal(result.message, '已核对已创建的来源。');
    assert.equal(summaries, 1);
    const record = await f.conversations.get(conversation.id, 20, 0);
    assert.equal(
      record?.messages.filter((message) => message.role === 'user').length,
      1,
    );
    assert.ok(record?.compaction);
  } finally {
    await f.close();
  }
});
