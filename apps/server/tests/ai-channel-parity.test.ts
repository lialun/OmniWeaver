import { fixturePolicy } from './helpers.ts';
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
  tools?:Array<{function:{name:string;parameters:unknown}}>;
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
    llmSettings: settings,
    settings: app.settingsStore,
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
    applications: shared.applications,
    promptsRoot: shared.promptsRoot,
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

test('Chat authors a model adapter through its native schema, MCP reads the same revision and edits it', async () => {
  const definition = {
    key: 'custom_gateway',
    name: 'Custom',
    code: 'export default () => ({body:{answer:42}})',
  };
  const f = await fixture({}, (_body, index) => {
    if (index === 1)
      return {
        name: 'platform_tool_describe',
        input: { name: 'settings_llm_adapter_change' },
      };
    if (index === 2)
      return {
        name: 'settings_llm_adapter_change',
        input: {
          operation: { action: 'save', expectedRevision: null, definition },
        },
      };
    return '已保存适配器，尚未绑定。';
  });
  try {
    const prompt = await f.client.getPrompt({
      name: 'omniweaver:connect-model',
      arguments: { task: '接入私有模型' },
    });
    assert.match(
      JSON.stringify(prompt.messages),
      /settings_llm_adapter_validate/,
    );
    await f.agent.chat({ message: '创建测试模型适配器，不切换现有连接。' });
    const get = await f.client.callTool({
      name: 'settings_llm_adapters',
      arguments: { key: definition.key },
    });
    assert.ok(!get.isError, JSON.stringify(get.content));
    const data = get.structuredContent as {
      definition: { revision: string; code: string };
    };
    assert.equal(data.definition.code, definition.code);
    const uri = 'omniweaver://model-adapters/' + definition.key + '/code';
    const native = await f.client.readResource({ uri });
    assert.equal(
      (native.contents[0] as { text: string }).text,
      definition.code,
    );
    const page = (await f.tools.invoke('platform_resources_read', { uri })) as {
      content: string;
    };
    assert.equal(page.content, definition.code);
    const change = {
      action: 'save',
      expectedRevision: data.definition.revision,
      definition: { ...definition, name: 'Updated' },
    };
    const edited = await f.client.callTool({
      name: 'settings_llm_adapter_change',
      arguments: { operation: change },
    });
    assert.ok(!edited.isError);
    const current = (await f.tools.invoke('settings_llm_adapters', {
      key: definition.key,
    })) as { definition: { name: string; revision: string } };
    assert.equal(current.definition.name, 'Updated');
    assert.notEqual(current.definition.revision, data.definition.revision);
    await assert.rejects(
      f.tools.invoke('settings_llm_adapter_change', { operation: change }),
      { code: 'LLM_ADAPTER_CHANGED' },
    );
  } finally {
    await f.close();
  }
});

test('instance methods saved through MCP become discoverable and usable by Chat without a restart', async () => {
  const id = 'instance-digest';
  const f = await fixture({}, (_body, index) =>
    index === 1 ? { name: 'skills_read', input: { id } } : '已读取摘要规则。',
  );
  try {
    for (const [key, content] of [
      [id, 'INSTANCE_METHOD_FIXTURE'],
      ['chat', 'CHAT_PREF_FIXTURE'],
      ['repair', 'REPAIR_PREF_FIXTURE'],
    ]) {
      const change = await f.client.callTool({
        name: 'settings_guidance_change',
        arguments: {
          operation: {
            action: 'save',
            definition: { id: key, description: 'Fixture method', content },
            expectedRevision: null,
          },
        },
      });
      assert.ok(!change.isError, JSON.stringify(change.content));
    }
    const list = await f.tools.invoke('skills_list', {});
    assert.match(JSON.stringify(list), /instance-digest/);
    const prompt = await f.client.getPrompt({
      name: 'omniweaver:instance',
      arguments: { id, task: '核对摘要规则' },
    });
    assert.match(JSON.stringify(prompt.messages), /INSTANCE_METHOD_FIXTURE/);
    const resource = await f.client.readResource({
      uri: 'omniweaver://skills/' + id + '/SKILL.md',
    });
    assert.equal(
      (resource.contents[0] as { text: string }).text,
      'INSTANCE_METHOD_FIXTURE',
    );
    const context = await f.tools.invoke('context_bootstrap', {});
    assert.match(JSON.stringify(context), /CHAT_PREF_FIXTURE/);
    assert.doesNotMatch(JSON.stringify(context), /REPAIR_PREF_FIXTURE/);
    await f.agent.chat({ message: '使用已保存的摘要规则。' });
    const first = JSON.stringify(f.requests[0].messages);
    assert.match(first, /CHAT_PREF_FIXTURE/);
    assert.match(first, /instance-digest/);
    assert.doesNotMatch(first, /REPAIR_PREF_FIXTURE|INSTANCE_METHOD_FIXTURE/);
    assert.match(
      JSON.stringify(f.requests[1].messages),
      /INSTANCE_METHOD_FIXTURE/,
    );
  } finally {
    await f.close();
  }
});

test('catalog inspection, selected counts, streamed managed media and research summaries reach the same owner services', async () => {
  const { Readable } = await import('node:stream');
  const id = '11111111-1111-4111-8111-111111111111';
  const assetId = 'a'.repeat(64);
  const calls: string[] = [];
  const registry = createPlatformTools({
    sources: {
      async list() {
        throw Error('unnecessary metrics read');
      },
      async catalog() {
        calls.push('catalog');
        return [
          {
            id,
            type: 'api',
            url: 'https://fixture.invalid',
            name: 'Example',
            enabled: true,
          },
        ];
      },
      async metrics(ids: string[]) {
        assert.deepEqual(ids, [id]);
        calls.push('metrics');
        return [{ id, itemCount: 3, recentItemCount: 2 }];
      },
      async uploadAsset(
        target: string,
        {
          body,
          expectedHash,
        }: { body: AsyncIterable<Buffer>; expectedHash: string },
      ) {
        assert.equal(target, id);
        assert.equal(expectedHash, assetId);
        for await (const chunk of body)
          assert.equal(chunk.toString(), 'fixture');
        calls.push('upload');
        return { assetId, contentType: 'text/plain', bytes: 7 };
      },
    },
    research: {
      async getPage(taskId: string) {
        assert.equal(taskId, id);
        calls.push('summary');
        return { task: { id,revision:1 }, runs: [], candidates: [] };
      },
    },
    previewAssets: {
      async open(key: string) {
        assert.equal(key, assetId);
        return {
          asset: { contentType: 'text/plain' },
          body: Readable.from([Buffer.from('fixture')]),
        };
      },
    },
  } as unknown as PlatformServices);
  const catalog = (await registry.invoke('sources_list', {
    catalogOnly: true,
  })) as { items: Array<Record<string, unknown>> };
  assert.equal(catalog.items[0].id, id);
  assert.ok(!('itemCount' in catalog.items[0]));
  await registry.invoke('sources_metrics', { ids: [id] });
  await registry.invoke('sources_attach_asset', {
    id,
    assetId,
    scope: 'preview',
  });
  await registry.invoke('research_tasks_get', {
    taskId: id,
    history: 'summary',
  });
  assert.deepEqual(calls, ['catalog', 'metrics', 'upload', 'summary']);
});

test('compact discovery and the MCP starter locate native operations without enumerating business objects', async () => {
  const f = await fixture({}, () => 'done');
  try {
    const prompt = await f.client.getPrompt({
      name: 'omniweaver:start',
      arguments: { task: '帮我添加新模型' },
    });
    assert.match(JSON.stringify(prompt), /platform_tools_find/);
    assert.match(JSON.stringify(prompt), /帮我添加新模型/);
    const find = await f.client.callTool({
      name: 'platform_tools_find',
      arguments: { query: 'model adapter', effect: 'write' },
    });
    const { items } = find.structuredContent as {
      items: { name: string; effect: string }[];
    };
    assert.ok(
      items.some((entry) => entry.name === 'settings_llm_adapter_change'),
    );
    assert.ok(items.every((entry) => entry.effect === 'write'));
    for (const [query, first] of [
      ['模型适配器', 'settings_llm_adapters'],
      ['自定义工具', 'services_list'],
      ['助手', 'services_list'],
      ['我的应用', 'services_list'],
      ['应用管理', 'platform_applications_list'],
      ['检查应用更新', 'platform_applications_review'],
      ['官方工作流','services_package_preview'],
      ['翻译工作流','services_package_preview'],
      ['导入应用包', 'services_package_preview'],
      ['升级应用包', 'services_package_preview'],
      ['安装应用包', 'services_package_install'],
      ['暂停应用', 'services_change'],
      ['应用记录', 'services_history'],
      ['自动修复规则', 'settings_policy_get'],
      ['调研规则', 'settings_policy_get'],
      ['账号续期规则','settings_policy_get'],
      ['外部账号','auth_sites_list'],
      ['默认页面模板', 'settings_policy_get'],
      ['专题模板', 'topics_page_template'],
      ['上报重试规则','settings_policy_get'],
      ['业务事件', 'tasks_contract'],
      ['场景提示词', 'settings_prompt_read'],
      ['添加页面', 'topics_save'],
      ['模型测试', 'settings_llm_test'],
      ['创建数据源', 'sources_create'],
      ['修复来源', 'sources_repair'],
      ['运行工作流', 'tasks_run'],
      ['保存工作流', 'tasks_save'],
      ['内存', 'platform_runtime'],
      ['保存提示词', 'settings_guidance_change'],
      ['settings_llm_adapter_change', 'settings_llm_adapter_change'],
    ]) {
      const result = await f.client.callTool({
        name: 'platform_tools_find',
        arguments: { query, limit: 1 },
      });
      assert.equal(
        (result.structuredContent as { items: { name: string }[] }).items[0]
          ?.name,
        first,
      );
    }
    const unmatched = await f.client.callTool({
      name: 'platform_tools_find',
      arguments: { query: '未知术语 内存' },
    });
    assert.equal((unmatched.structuredContent as { total: number }).total, 0);
    const all = new Set(f.tools.entries().map((tool) => tool.name));
    for (let offset: number | null = 0; offset !== null;) {
      const page = (await f.tools.invoke('platform_tools_find', {
        offset,
        limit: 30,
      })) as { items: { name: string }[]; nextOffset: number | null };
      for (const entry of page.items) assert.ok(all.delete(entry.name));
      offset = page.nextOffset;
    }
    assert.equal(all.size, 0);
  } finally {
    await f.close();
  }
});

test('small model windows keep shared rules and can operate every tool through compact dispatch', async () => {
  const f = await fixture({}, (_body, index) =>
    index === 1 ? invoke('settings_guidance_get', {}) : 'ok',
  );
  try {
    await f.settings.update({ contextTokens: 8192 });
    const result = await f.agent.chat({ message: '查看可配置的场景' });
    assert.equal(result.message, 'ok');
    const first = f.requests[0] as Request & {
      tools: Array<{ function: { name: string } }>;
    };
    assert.match(JSON.stringify(first.messages), /Limited model context/);
    assert.match(JSON.stringify(first.messages), /references\/architecture.md/);
    assert.match(
      JSON.stringify(first.messages),
      /references\/source-standard.md/,
    );
    assert.equal(first.tools.length, 6);
    assert.ok(
      first.tools.some((tool) => tool.function.name === 'platform_tool_call'),
    );
    assert.match(JSON.stringify(f.requests[1].messages), /research-guidance/);
  } finally {
    await f.close();
  }
});

test('a large task snapshot remains completely readable through MCP and versioned internal pages', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let code = 'long task ' + '文'.repeat(48000) + 'end of code';
  const f = await fixture(
    {
      tasks: {
        get: async () => ({ task: { id, definition: { nodes: [{ code }] } } }),
      } as unknown as PlatformServices['tasks'],
    },
    (_body, index) =>
      index === 1 ? invoke('tasks_get', { taskId: id }) : 'ok',
  );
  try {
    await f.agent.chat({ message: '读取完整工作流' });
    const uri = 'omniweaver://tasks/' + id + '/full';
    assert.ok(JSON.stringify(f.requests[1].messages).includes(uri));
    const response = await f.client.readResource({ uri });
    const full = (response.contents[0] as { text: string }).text;
    assert.equal(JSON.parse(full).task.definition.nodes[0].code, code);
    let content = '',
      offset: number | null = 0,
      version: string | undefined;
    while (offset !== null) {
      const page = (await f.tools.invoke('platform_resources_read', {
        uri,
        offset,
        version,
      })) as { version: string; content: string; nextOffset: number | null };
      version = page.version;
      content += page.content;
      offset = page.nextOffset;
    }
    assert.equal(content, full);
    code = 'updated';
    await assert.rejects(
      f.tools.invoke('platform_resources_read', { uri, version }),
      { code: 'RESOURCE_VERSION_CHANGED' },
    );
    await assert.rejects(
      f.tools.invoke('platform_resources_read', {
        uri: 'omniweaver://tasks_delete/' + id + '/full',
      }),
    );
  } finally {
    await f.close();
  }
});

test('a small-window Chat can probe a second gateway, publish the tested draft and bind it for MCP without replacing its own connection', async () => {
  let hits = 0;
  const upstream = createServer(async (req, res) => {
    if (
      req.method !== 'POST' ||
      req.url !== '/v1/inference' ||
      req.headers['x-protocol'] !== 'fixture' ||
      req.headers['x-api-key'] !== 'local-test-key'
    ) {
      res.writeHead(400).end();
      return;
    }
    for await (const _part of req) {
      /* consume POST */
    }
    reply(res, 'reachable', ++hits, false);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const definition = {
    key: 'private_gateway',
    name: 'Private',
    keyHeader: 'x-api-key',
    headers: { 'x-protocol': 'fixture' },
    paths: { generate: 'inference' },
  };
  let profileId: string | undefined;
  let hash: string | undefined;
  let revision: string | undefined;
  const f = await fixture({}, (body, index) => {
    if (index === 1)
      return invoke('settings_llm_test', {
        profileId,
        mode: 'basic',
        adapterDraft: definition,
      });
    const last = body.messages.at(-1);
    const output = typeof last?.content === 'string' ? last.content : '';
    if (index === 2) {
      hash = output.match(/[a-f0-9]{64}/)?.[0];
      if (!hash) return 'no hash';
      return invoke('settings_llm_adapter_change', {
        operation: {
          action: 'save',
          definition,
          expectedRevision: null,
          expectedHash: hash,
        },
      });
    }
    if (index === 3) {
      revision = output.match(
        /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/,
      )?.[0];
      if (!revision) return 'no revision';
      return invoke('settings_llm_profiles', {
        operation: {
          action: 'save',
          id: profileId,
          adapterKey: definition.key,
          expectedAdapterRevision: revision,
        },
      });
    }
    return '已绑定';
  });
  try {
    const active = (await f.settings.update({ contextTokens: 8192 }))
      .activeProfileId;
    profileId = (
      await f.settings.manage({
        action: 'save',
        name: 'Test',
        model: 'fixture',
        apiKey: 'local-test-key',
        endpoint:
          'http://127.0.0.1:' +
          (upstream.address() as AddressInfo).port +
          '/v1',
      })
    ).savedProfileId;
    const offline = await f.client.callTool({
      name: 'settings_llm_adapter_validate',
      arguments: { definition },
    });
    assert.equal(hits, 0);
    const result = await f.agent.chat({
      message: '请帮我接入第二个模型，先试连再绑定，保留日常模型。',
    });
    assert.equal(result.message, '已绑定');
    assert.equal(hits, 1);
    assert.equal((offline.structuredContent as { hash: string }).hash, hash);
    assert.equal((await f.settings.get()).activeProfileId, active);
    assert.equal((await f.settings.getPrivate()).modelAdapter, undefined);
    const live = await f.client.callTool({
      name: 'settings_llm_test',
      arguments: { profileId, mode: 'basic' },
    });
    const data = live.structuredContent as {
      adapterRevision: string;
      adapterHash: string;
      reply: string;
    };
    assert.equal(data.reply, 'reachable');
    assert.equal(data.adapterHash, hash);
    assert.equal(data.adapterRevision, revision);
    assert.equal(hits, 2);
    assert.doesNotMatch(JSON.stringify(f.requests), /local-test-key/);
  } finally {
    await f.close();
    upstream.close();
    upstream.closeAllConnections();
  }
});

test('Chat can create, discover and issue a native typed business function in one turn', async (t) => {
  const { createTaskStore } = await import('../src/persistence/task-store.ts');
  const { createTaskService } = await import('../src/tasks/service.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const { randomUUID } = await import('node:crypto');
  const db = await setup();
  const llm = createLlmClient();
  const tasks = createTaskService({
    store: createTaskStore(db.db),
    settings: createLlmSettings(db.settingsStore, llm),
    llm,
    execute: fixtureExecute,
    tools: () => {
      throw Error('No grants');
    },
  });
  t.after(async () => {
    await tasks.close();
    await db.db.close();
  });
  const requestId = randomUUID(),
    name = 'biz_double';
  const definition = {
    name: 'Double',
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'number' } },
      required: ['value'],
    },
    service: { name, description: 'Double the input', outputNode: 'result' },
    nodes: [
      {
        id: 'result',
        name: 'Double',
        code: 'export default (ctx:{input:unknown})=>(ctx.input as {value:number}).value*2',
        outputSchema: { type: 'number' },
      },
    ],
  };
  let native = false;
  const f = await fixture({ tasks }, (body, index) => {
    if (index === 1) return invoke('tasks_save', { definition });
    if (index === 2) return { name: 'platform_tool_describe', input: { name } };
    const release = tasks.publications()[0]?.release;
    if (index === 3) {
      const list = (
        body as Request & {
          tools: { function: { name: string; parameters: unknown } }[];
        }
      ).tools;
      native = list.some(
        (t) =>
          t.function.name === name &&
          JSON.stringify(t.function.parameters).includes(release),
      );
      if (!native) return 'missing native tool';
      return { name, input: { release, requestId, input: { value: 21 } } };
    }
    return JSON.stringify(body.messages.at(-1)).includes('42')
      ? 'verified'
      : 'failed';
  });
  try {
    const prompt = await f.client.getPrompt({
      name: 'omniweaver:publish-service',
      arguments: { task: 'Make a calculator' },
    });
    assert.match(JSON.stringify(prompt), /services_result/);
    const batches: string[][] = [];
    const definitions = f.tools.definitions.bind(f.tools);
    f.tools.definitions = (names) => {
      const resolved = definitions(names);
      batches.push(resolved.map((item) => item.name));
      return resolved;
    };
    const result = await f.agent.chat({
      message: 'Publish and verify a calculator.',
    });
    assert.equal(result.message, 'verified');
    assert.ok(native);
    assert.ok(batches[0].includes('services_list'));
    assert.ok(!batches[0].includes('tasks_save'));
    assert.ok(batches.some((batch) => batch.length === 1 && batch[0] === name));
    const read = await f.client.callTool({
      name: 'services_result',
      arguments: { name, taskId: tasks.publications()[0].taskId, requestId },
    });
    assert.equal((read.structuredContent as { output: unknown }).output, 42);
  } finally {
    await f.close();
  }
});

test('Chat edits a workflow policy, an operating method and a dashboard that an external operator can inspect and restore', async (t) => {
  const { createPolicies } = await import('../src/policies/service.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const { createTopicService } = await import('../src/topics/service.ts');
  const app = await setup();
  t.after(() => app.db.close());
  const policies = createPolicies(
    app.settingsStore,
    fixtureExecute,
    fixturePolicy,
  );
  const topics = createTopicService(app.db);
  const id = 'repair-flow';
  const owner = 'method-business-app';
  const original = await policies.get(id);
  const trial = {
    id,
    code: original.code.replace(
      "return { action: 'verify' }",
      "return { action: 'hold' }",
    ),
    sample: original.samples!.find((s) => 'stage' in s && s.stage === 'proposal'),
  };
  let hash: string | undefined;
  const f = await fixture({ policies, topics }, (body, index) => {
    if (index === 1) return invoke('settings_policy_preview', { trial });
    if (index === 2) {
      const content = body.messages.at(-1)?.content;
      if (typeof content !== 'string' || !content.includes('hold'))
        return 'missing trial';
      hash = content.match(/[a-f0-9]{64}/)?.[0];
      return invoke('settings_policy_change', {
        operation: {
          action: 'save',
          trial,
          expectedRevision: null,
          expectedHash: hash,
        },
      });
    }
    if (index === 3)
      return invoke('settings_guidance_change', {
        operation: {
          action: 'save',
          expectedRevision: null,
          definition: {
            id: owner,
            content: 'CHECK_THE_EXAMPLE_FIRST',
            description: 'Operations',
          },
        },
      });
    if (index === 4)
      return invoke('topics_page_template', { section: 'tasks' });
    if (index === 5) {
      const template = body.messages.at(-1)?.content;
      if (typeof template !== 'string') return 'missing template';
      const { name, page } = JSON.parse(template);
      return invoke('topics_save', { definition: { name, page } });
    }
    return 'ready';
  });
  try {
    const response = await f.agent.chat({
      message:
        'Pause fixes at proposal review, update the application method and install a task landing page.',
    });
    assert.equal(response.message, 'ready');
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await f.client.callTool({ name, arguments: args });
      assert.ok(!reply.isError, JSON.stringify(reply.content));
      return reply.structuredContent;
    };
    const flow = (await call('settings_policy_get', { id })) as {
      revision: string;
      hash: string;
    };
    assert.equal(flow.hash, hash);
    assert.equal(
      (
        (await call('settings_method_read', { id: owner })) as {
          effective: string;
        }
      ).effective.endsWith('CHECK_THE_EXAMPLE_FIRST'),
      true,
    );
    const list = (await call('topics_list', {})) as {
      items: { entry: string; id: string; revision: number }[];
    };
    assert.equal(list.items[0].entry, 'tasks');
    const binding = list.items[0];
    await call('topics_delete', { id: binding.id, revision: binding.revision });
    await call('settings_policy_change', {
      operation: { id, action: 'rollback', expectedRevision: flow.revision },
    });
    assert.equal((await policies.get(id)).hash, original.hash);
    assert.deepEqual(await topics.list(), []);
  } finally {
    await f.close();
  }
});

for (const bundle of [false, true])
  test(
    'Chat installs the first business app without the workflow editor, MCP resumes it and rejects an old Chat release after pause, bundle=' +
      bundle,
    async (t) => {
      const { createTaskStore } =
        await import('../src/persistence/task-store.ts');
      const { createTaskService } = await import('../src/tasks/service.ts');
      const { openApplications } =
        await import('../src/applications/catalog.ts');
      const { fixtureExecute } = await import('@omniweaver/runtime/testing');
      const { readFile } = await import('node:fs/promises');
      const { randomUUID } = await import('node:crypto');
      const app = await setup();
      const applications = await openApplications(app.db, 'empty');
      await applications.change({id:'models',action:'install',revision:1});
      await applications.change({id:'chat',action:'install',revision:2});
      const llm = createLlmClient();
      const tasks = createTaskService({
        store: createTaskStore(app.db),
        settings: createLlmSettings(app.settingsStore, llm),
        llm,
        execute: fixtureExecute,
        collectionEnabled: () => applications.enabled('collection'),
        tools: () => {
          throw Error('No grants');
        },
      });
      t.after(async () => {
        await tasks.close();
        await app.db.close();
      });
      const payload = JSON.parse(
        await readFile(
          new URL(
            bundle
              ? '../../../examples/shop.bundle.json'
              : '../../../examples/estimate.application.json',
            import.meta.url,
          ),
          'utf8',
        ),
      );
      const name = (bundle ? payload.workflows[0] : payload.definition).service
        .name;
      const prefix = bundle ? 'services_bundle' : 'services_package';
      const lifecycle = bundle ? 'services_bundle_change' : 'services_change';
      const identity = bundle ? { key: payload.key } : { name };
      let release = '', groupRelease = '';
      const f = await fixture({ tasks, applications }, (body, index) => {
        const content = String(body.messages.at(-1)?.content);
        if (index === 1)
          return invoke(prefix + '_preview', { package: payload });
        if (index === 2) {
          const review = content.match(/[a-f0-9]{64}/)?.[0];
          if (!review) return 'no preview';
          return invoke(prefix + '_install', { package: payload, review });
        }
        if (index === 3)
          return content.includes('"paused":true')
            ? 'installed'
            : 'not installed';
        if (index === 4)
          return invoke(name, {
            release,
            input: { units: 4 },
            requestId: randomUUID(),
            waitMs: 5000,
          });
        if(index===5)return content.includes('"total":12') ? 'verified' : 'no quote';
        if(index===6)return invoke('services_export',{kind:bundle?'bundle':'workflow',id:bundle?payload.key:name,release:groupRelease});
        return content.includes(payload.format) && content.includes(name) ? 'exported' : 'missing export';
      });
      t.after(() => f.close());
      assert.ok(
        !f.tools.entries().some((item) => item.name === 'sources_list'),
      );
      assert.equal(
        (
          await f.agent.chat({
            message: '检查示例报价应用包，安装后保持暂停。',
          })
        ).message,
        'installed',
      );
      const read = async () => {
        const lookup = await f.client.callTool({
          name: bundle ? 'services_bundles_list' : 'services_list',
          arguments: bundle ? identity : { name, includePaused: true },
        });
        type State = { release: string; paused: boolean };
        const result = lookup.structuredContent as {
          items: State[];
          item: State;
        };
        return bundle ? result.items[0] : result.item;
      };
      const item = await read();
      assert.ok(item.paused);
      const resumed = await f.client.callTool({
        name: lifecycle,
        arguments: { ...identity, release: item.release, action: 'resume' },
      });
      assert.ok(!resumed.isError);
      groupRelease = (await read()).release;
      release = tasks.publications()[0].release;
      assert.equal(
        (await f.agent.chat({ message: '用报价应用试算四件。' })).message,
        'verified',
      );
      assert.equal((await f.agent.chat({message:'核对当前应用导出的定义，不发送到外部。'})).message,'exported');
      const pause = await f.client.callTool({
        name: lifecycle,
        arguments: { ...identity, release: groupRelease, action: 'pause' },
      });
      assert.ok(!pause.isError);
      const stale = await f.client.callTool({
        name: lifecycle,
        arguments: { ...identity, release: groupRelease, action: 'withdraw' },
      });
      assert.ok(stale.isError);
      assert.equal(tasks.publications(true).length, bundle ? 2 : 1);
      assert.ok(tasks.publications(true).every((item) => item.paused));
    },
  );

test('a connected MCP client cannot fetch stale app instructions after disabling the owner', async (t) => {
  const { openApplications } = await import('../src/applications/catalog.ts');
  const app = await setup();
  const applications = await openApplications(app.db);
  const f = await fixture({ applications }, () => 'no model expected');
  t.after(async () => {
    await f.close();
    await app.db.close();
  });
  const skill = { uri: 'omniweaver://skills/omniweaver-repair-source' };
  const prompt = {
    name: 'omniweaver:repair-source',
    arguments: { task: 'test' },
  };
  assert.ok((await f.client.readResource(skill)).contents.length);
  assert.ok((await f.client.getPrompt(prompt)).messages.length);
  await applications.change({ id: 'repair', revision: 1, action: 'disable' });
  await assert.rejects(f.client.readResource(skill));
  await assert.rejects(f.client.getPrompt(prompt));
  await applications.change({ id: 'repair', revision: 2, action: 'enable' });
  assert.ok((await f.client.getPrompt(prompt)).messages.length);
});

test('application catalog results have the same shape in MCP and Chat, with follow-up schemas after a read',async t=>{
  const app=await setup();
  t.after(()=>app.db.close());
  const {openApplications}=await import('../src/applications/catalog.ts');
  const applications=await openApplications(app.db);
  const offered:string[][]=[];
  const f=await fixture({applications},(body,index)=>{
    offered.push((body.tools??[]).map(entry=>entry.function.name));
    if(index===1)return {name:'platform_applications_list',input:{}};
    if(index===3)return {name:'platform_applications_change',input:{revision:2,id:'collection',action:'rename',title:'运营数据',view:'source.list'}};
    return '完成';
  });
  t.after(()=>f.close());
  const list=async()=> (await f.client.callTool({name:'platform_applications_list',arguments:{}})).structuredContent;
  assert.deepEqual(await list(),await f.tools.invoke('platform_applications_list',{}));
  const saved=await f.client.callTool({name:'platform_applications_change',arguments:{id:'collection',view:'source.list',action:'rename',title:'本机数据',revision:1}});
  assert.equal((saved.structuredContent as {revision:number}).revision,2);
  const first=await f.agent.chat({message:'查询应用目录'});
  assert.ok(offered[0].includes('platform_applications_list'));
  assert.ok(!offered[0].includes('platform_applications_change'));
  assert.ok(offered[1].includes('platform_applications_change'));
  assert.ok(!offered[1].includes('platform_applications_upgrade'));
  await f.agent.chat({conversationId:first.conversationId,message:'将数据中心入口改名为运营数据'});
  assert.ok(offered[2].includes('platform_applications_change'));
  const after=await list() as {revision:number;items:{id:string;customTitles:Record<string,string>}[]};
  assert.equal(after.revision,3);
  assert.equal(after.items.find(i=>i.id==='collection')?.customTitles['source.list'],'运营数据');
});

test('live MCP start and the Chat model receive only enabled application instructions from the installed version',async t=>{
  const {openApplications}=await import('../src/applications/catalog.ts');
  const {installedPrompt}=await import('../src/applications/packages.ts');
  const app=await setup();
  const applications=await openApplications(app.db);
  const f=await fixture({applications,promptsRoot:scene=>installedPrompt(app.db,scene)},()=> 'checked');
  t.after(async()=>{await f.close();await app.db.close();});
  const marker='Read the saved customer-specific coverage criteria.';
  await app.db.query("UPDATE application_packages SET modules=jsonb_set(modules,'{chat-topics.md}',to_jsonb($1::text)) WHERE id='topics'",[marker]);
  const check=async(expected:boolean)=>{
    const start=await f.client.getPrompt({name:'omniweaver:start',arguments:{task:'列出可用操作'}});
    assert.equal(JSON.stringify(start.messages).includes(marker),expected);
    await f.agent.chat({message:'列出可用操作'});
    assert.equal(JSON.stringify(f.requests.at(-1)?.messages).includes(marker),expected);
  };
  await check(true);
  await applications.change({id:'topics',action:'disable',revision:1});
  await check(false);
  await applications.change({id:'topics',action:'enable',revision:2});
  await check(true);
});

test('Chat re-reviews a customized official page after MCP edits it and preserves both changes on upgrade', async t => {
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const { openApplications } = await import('../src/applications/catalog.ts');
  const { installedPolicy, readBundled } = await import('../src/applications/packages.ts');
  const { createApplicationUpdates } = await import('../src/applications/updates.ts');
  const { createPolicies } = await import('../src/policies/service.ts');
  const app = await setup();
  t.after(() => app.db.close());
  const applications = await openApplications(app.db);
  const policies = createPolicies(app.settingsStore, fixtureExecute, key => installedPolicy(app.db, key));
  const id = 'topics';
  const key = 'topics-page';
  const next = await readBundled(id);
  const original = next.modules[key];
  next.manifest.version = next.manifest.version.replace(/\d+$/, patch => String(Number(patch) + 1));
  next.modules[key] = original.replace('<main>', '<main class="official">');
  const updates = createApplicationUpdates(app.db, applications, app.settingsStore, policies,
    async name => name === id ? structuredClone(next) : readBundled(name));
  type Plan = Awaited<ReturnType<typeof updates.inspect>>;
  let plan: Plan | undefined;
  let stage = 'review';
  const f = await fixture({ applications, policies, updates }, (body) => {
    const content = body.messages.at(-1)?.content;
    if (stage === 'review') {
      stage = 'read';
      return invoke('platform_applications_review', { id });
    }
    if (stage === 'read') {
      stage = 'idle';
      if (typeof content === 'string') {
        try { plan = JSON.parse(content); } catch { return 'missing plan'; }
      }
      return 'reviewed';
    }
    if (stage === 'apply' && plan) {
      stage = 'idle';
      const change = plan.changes.find(item => item.key === key);
      if (!change?.customized || !change.incoming || change.original !== original) return 'missing comparison';
      const merged = change.incoming.replace('Workflows', change.current.includes('Orders') ? 'Orders' : 'Inventory');
      return invoke('platform_applications_upgrade', {
        id, revision: plan.revision, review: plan.review, merged: { [key]: merged },
      });
    }
    return String(content).includes('APPLICATION_CONFLICT') ? 'conflict' : 'done';
  });
  t.after(() => f.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await f.client.callTool({ name, arguments: args });
    assert.ok(!reply.isError, JSON.stringify(reply.content));
    return reply.structuredContent as Record<string, unknown>;
  };
  const sample = { section: 'tasks', language: 'en' };
  async function edit(title: string) {
    const { revision } = await call('settings_policy_get', {id:key});
    const trial = { id:key, sample, code:original.replace('Workflows', title) };
    const { hash } = await call('settings_policy_preview', {trial});
    await call('settings_policy_change', {operation:{action:'save', trial, expectedRevision: revision, expectedHash:hash}});
  }
  await edit('Inventory');
  const { conversationId } = await f.agent.chat({ message: 'Review the topics update. Keep the local title.' });
  assert.ok(plan);
  assert.ok(plan.changes.some(c => c.key === key && c.customized && c.current.includes('Inventory')));
  const previous = plan.review;
  await edit('Orders');
  const apply = async () => {
    stage = 'apply';
    return (await f.agent.chat({ conversationId, message: 'Apply the reviewed merge.' })).message;
  };
  assert.equal(await apply(), 'conflict');
  assert.equal((await call('topics_page_template', sample)).name, 'Orders');
  assert.equal(await installedPolicy(app.db, key), original);
  stage = 'review';
  await f.agent.chat({ conversationId, message: 'Review again with the latest title.' });
  assert.notEqual(plan.review, previous);
  assert.equal(await apply(), 'done');
  const draft = await call('topics_page_template', sample);
  assert.equal(draft.name, 'Orders');
  assert.match((draft.page as {html:string}).html, /class="official"/);
  const installed = await call('platform_applications_review', {id}) as Plan;
  assert.equal(installed.available, false);
  assert.equal(installed.changes.find(c => c.key === key)?.original, next.modules[key]);
});

test('named Chat services pin the offered release and reuse a saved user ID without changing the MCP contract', async (t) => {
  const { createTaskStore } = await import('../src/persistence/task-store.ts');
  const { createTaskService } = await import('../src/tasks/service.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const { randomUUID } = await import('node:crypto');
  const { readFile } = await import('node:fs/promises');
  const app = await setup();
  const llm = createLlmClient();
  const store = createTaskStore(app.db);
  const tasks = createTaskService({
    store,
    settings: createLlmSettings(app.settingsStore, llm),
    llm,
    execute: fixtureExecute,
    tools: () => {
      throw Error('No grants');
    },
  });
  t.after(async () => {
    await tasks.close();
    await app.db.close();
  });
  const { definition } = JSON.parse(
    await readFile(
      new URL('../../../examples/estimate.application.json', import.meta.url),
      'utf8',
    ),
  );
  const name = definition.service.name;
  const saved = await tasks.save(definition);
  const original = tasks.publications()[0].release;
  const results: string[] = [];
  const requests: Request[] = [];
  let stage = 'double';
  let calls = 0;
  const f = await fixture({ tasks }, (body) => {
    requests.push(body);
    if (stage === 'ambiguous') return 'choose a service';
    const max = stage === 'double' ? 2 : 1;
    if (++calls <= max) return { name, input: { input: { units: 7 } } };
    return 'checked';
  });
  t.after(() => f.close());
  const invokeTool = f.tools.call.bind(f.tools);
  f.tools.call = async (key, input, ctx) => {
    if (key === name && stage === 'replace') {
      await tasks.save(
        { ...definition, name: '已修改报价' },
        saved.taskId,
        saved.revision,
      );
    }
    try {
      const result = await invokeTool(key, input, ctx);
      if (key === name) results.push((result.value as { runId: string }).runId);
      return result;
    } catch (error) {
      results.push((error as { code: string }).code);
      throw error;
    }
  };
  const turnId = randomUUID();
  const message = '请用「报价计算」试算 7 件。';
  await f.agent.chat({ message, turnId });
  const native = requests[0].tools?.find((t) => t.function.name === name)
    ?.function.parameters as {
    required: string[];
    properties: Record<string, unknown>;
  };
  assert.deepEqual(native.required, ['input']);
  assert.equal(Object.hasOwn(native.properties, 'requestId'), false);
  assert.ok(JSON.stringify(native.properties.release).includes(original));
  const run = await store.findRequest(saved.taskId, turnId);
  assert.ok(run);
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(results, [run.id, run.id]);
  const external = (await f.client.listTools()).tools.find(
    (tool) => tool.name === name,
  );
  assert.ok(external);
  assert.ok(external.inputSchema.required?.includes('release'));
  assert.ok(external.inputSchema.required?.includes('requestId'));
  await assert.rejects(f.tools.invoke(name, { input: { units: 7 } }), {
    code: 'INVALID_ARGUMENT',
  });
  stage = 'replace';
  calls = 0;
  const nextId = randomUUID();
  await f.agent.chat({ message, turnId: nextId });
  assert.equal(results.at(-1), 'INVALID_ARGUMENT');
  assert.ok(!(await store.findRequest(saved.taskId, nextId)));
  assert.notEqual(tasks.publications()[0].release, original);
  stage = 'ambiguous';
  const second = {
    ...definition,
    name: '已修改报价',
    service: { ...definition.service, name: 'biz_estimate_two' },
  };
  await tasks.save(second);
  await f.agent.chat({ message: '用已修改报价计算一次' });
  assert.ok(
    !requests.at(-1)?.tools?.some((t) => t.function.name.startsWith('biz_')),
  );
});

test('installed application operations refresh live Chat, full and compact MCP without host registration',async t=>{
  const {openApplications}=await import('../src/applications/catalog.ts');
  const {createApplicationUpdates}=await import('../src/applications/updates.ts');
  const {readBundled,parseManifest}=await import('../src/applications/packages.ts');
  const {fixtureExecute}=await import('@omniweaver/runtime/testing');
  const {createPolicies}=await import('../src/policies/service.ts');
  const app=await setup();
  t.after(()=>app.db.close());
  const applications=await openApplications(app.db);
  const name='topics__order_total';
  const {createTopicService}=await import('../src/topics/service.ts');
  const topics=createTopicService(app.db);
  await topics.save({definition:{name:'Orders'}});
  const support={applications,topics,operationExecutor:fixtureExecute};
  const f=await fixture(support,(body,index)=>{
    if(index===1)return invoke('platform_tools_find',{query:'order total'});
    if(index===2)return JSON.stringify(body.messages).includes(name)?invoke(name,{units:7}):'missing';
    return String(body.messages.at(-1)?.content).includes('"result":21')?'verified':'unexpected';
  });
  t.after(f.close);
  const compact=createOmniMcpServer({...support,skillsRoot:defaultSkillsRoot,docsRoot:'/unavailable'} as PlatformServices,f.tools,undefined,undefined,true);
  const [a,b]=InMemoryTransport.createLinkedPair();
  await compact.connect(b);
  const client=new Client({name:'compact',version:'1'});
  await client.connect(a);
  t.after(async()=>{await client.close();await compact.close()});
  const find=async()=> (await f.client.listTools()).tools.find(item=>item.name===name);
  assert.equal(await find(),undefined);
  const bundle=await readBundled('topics');
  const policies=createPolicies(app.settingsStore,fixtureExecute,async id=>bundle.modules[id]);
  const updates=createApplicationUpdates(app.db,applications,app.settingsStore,policies,async()=>structuredClone(bundle));
  async function publish(){
    bundle.manifest.version=bundle.manifest.version.replace(/\d+$/,x=>String(Number(x)+1));
    const plan=await updates.inspect('topics');
    await updates.upgrade({id:'topics',review:plan.review,revision:plan.revision});
  }
  const calc={name,title:'Order total',description:'Compute order total',group:'services' as const,handler:{kind:'compute' as const,input:{units:'integer' as const},code:'export default function run(ctx: import("@omniweaver/operation").Input){return Number(ctx.input.units)*3}'}};
  for (const invalid of [{...calc,name:'settings_get'},{...calc,handler:{kind:'binding',key:'topics_delete'}},{...calc,handler:{kind:'project',key:'topics_delete'}},{...calc,name:'models__other'}])
    assert.throws(()=>parseManifest('topics',{...bundle.manifest,operations:[invalid]}));
  bundle.manifest.operations!.push({name:'topics__count',title:'Count topics',description:'Count visible topics',group:'topics',
    handler:{kind:'project',key:'topics_list',code:'export default function count(ctx:import("@omniweaver/operation").Input){return (ctx.result as {items:unknown[]}).items.length}'}
  },calc);
  await publish();
  assert.deepEqual(await f.tools.invoke('topics__count',{}),{result:1});
  assert.equal((await find())?.description,calc.description);
  assert.equal((await f.agent.chat({message:'Find order total, then calculate for seven units.'})).message,'verified');
  assert.deepEqual((await f.client.callTool({name,arguments:{units:7}})).structuredContent,{result:21});
  await assert.rejects(f.tools.invoke(name,{units:'seven'}),{code:'INVALID_ARGUMENT'});
  await assert.rejects(f.tools.invoke(name,{units:7},{taskRun:{} as never}),{code:'TASK_TOOL_DENIED'});
  calc.handler.code=calc.handler.code.replace('*3','*5');
  calc.description='New order total';
  const get=bundle.manifest.operations!.find(op=>op.name==='topics_list')!;
  if(get.handler.kind!=='binding')throw Error();
  get.handler.code='export default function list(){return {items:[]}}';
  get.description='Filtered topic list';
  await publish();
  assert.equal((await find())?.description,calc.description);
  assert.deepEqual(await f.tools.invoke('topics__count',{}),{result:0});
  assert.deepEqual((await f.client.callTool({name:'topics_list',arguments:{}})).structuredContent,{items:[]});
  const result=await client.callTool({name:'platform_tool_call',arguments:{name,input:{units:7}}});
  assert.deepEqual(result.structuredContent,{result:35});
  const restored=createPlatformTools({...support,applications:await openApplications(app.db)} as PlatformServices);
  assert.deepEqual(await restored.invoke(name,{units:7}),{result:35});
  await applications.change({id:'topics',revision:applications.list().revision,action:'disable'});
  assert.equal(await find(),undefined);
  await assert.rejects(f.tools.invoke(name,{units:7}),{code:'TOOL_NOT_FOUND'});
  await applications.change({id:'topics',revision:applications.list().revision,action:'enable'});
  assert.ok(await find());
  bundle.manifest.operations!.pop();
  await publish();
  assert.equal(await find(),undefined);
  await assert.rejects(f.tools.invoke(name,{units:7}),{code:'TOOL_NOT_FOUND'});
  assert.ok((await client.callTool({name:'platform_tool_call',arguments:{name,input:{units:7}}})).isError);
});

test('Chat trials and saves a local tool, an already connected MCP client invokes, revises and resets it',async t=>{
  const {openApplications}=await import('../src/applications/catalog.ts');
  const {fixtureExecute}=await import('@omniweaver/runtime/testing');
  const app=await setup();
  t.after(()=>app.db.close());
  const applications=await openApplications(app.db);
  const id='topics',name='topics__count_orders';
  const operation={name,title:'Count orders',description:'Count deliveries',group:'topics',handler:{kind:'compute',input:{count:'integer'},code:'export default function orders(ctx:import("@omniweaver/operation").Input){return Number(ctx.input.count)*3}'}};
  const revision=applications.list().revision;
  const f=await fixture({applications,operationExecutor:fixtureExecute},(body,index)=>{
    const result=String(body.messages.at(-1)?.content);
    if(index===1)return invoke('platform_operations_get',{id,name});
    if(index===2 && result.includes('"current":null'))return invoke('platform_operations_trial',{id,revision,operation,input:{count:4}});
    if(index===3 && result.includes('"result":12'))return invoke('platform_operations_change',{id,revision,action:'save',operation});
    return result.includes('"available":true')?'published':'failed';
  });
  t.after(f.close);
  const find=async()=> (await f.client.listTools()).tools.find(t=>t.name===name);
  assert.equal(await find(),undefined);
  assert.equal((await f.agent.chat({message:'Trial the count calculation, then publish if it returns 12.'})).message,'published');
  assert.equal((await find())?.title,operation.title);
  assert.deepEqual((await f.client.callTool({name,arguments:{count:6}})).structuredContent,{result:18});
  const save=async(rev:number)=>f.client.callTool({name:'platform_operations_change',arguments:{id,action:'save',revision:rev,operation}});
  operation.title='Revised orders';
  operation.handler.code=operation.handler.code.replace('*3','*4');
  assert.ok((await save(revision)).isError);
  assert.ok(!(await save(revision+1)).isError);
  assert.equal((await find())?.title,operation.title);
  assert.deepEqual(await f.tools.invoke(name,{count:6}),{result:24});
  assert.ok(!(await f.client.callTool({name:'platform_operations_change',arguments:{id,name,revision:revision+2,action:'reset'}})).isError);
  assert.equal(await find(),undefined);
});

test('Chat discovers the installed write variant, saves exactly once, and MCP reads the committed topic',async t=>{
 const app=await setup();
 t.after(()=>app.db.close());
 const {openApplications}=await import('../src/applications/catalog.ts');
 const {fixtureExecute}=await import('@omniweaver/runtime/testing');
 const {createTopicService}=await import('../src/topics/service.ts');
 const applications=await openApplications(app.db);
 const topics=createTopicService(app.db,applications);
 const name='topics__department';
 const f=await fixture({applications,topics,operationExecutor:fixtureExecute},(body,index)=>{
   if(index===1)return invoke('platform_tool_describe',{name});
   const answer=String(body.messages.at(-1)?.content);
   if(index===2&&answer.includes('"effect":"write"'))return invoke(name,{definition:{name:'Invoices'}});
   return answer.includes('Finance Invoices')?'saved':'unexpected';
 });
 t.after(f.close);
 await applications.changeOperation({id:'topics',revision:1,action:'save',operation:{
   name,title:'Department topic',description:'Save a finance topic',group:'topics',
   handler:{kind:'variant',key:'topics_save',code:"export default ({input}:import('@omniweaver/operation').Input)=>({name:'Finance '+input.name})"}
 }});
 const response=await f.agent.chat({message:'Create the Invoices department topic after checking its tool.'});
 assert.equal(response.message,'saved');
 const view=await f.client.callTool({name:'topics_list',arguments:{}});
 assert.deepEqual((view.structuredContent as {items:{name:string}[]}).items.map(t=>t.name),['Finance Invoices']);
});

test('Chat discovers a newly installed standalone package and returns the same loss as MCP',async t=>{
  const {openApplications}=await import('../src/applications/catalog.ts');
  const {fixtureExecute}=await import('@omniweaver/runtime/testing');
  const {createTaskStore}=await import('../src/persistence/task-store.ts');
  const {createTaskService}=await import('../src/tasks/service.ts');
  const {createTableService}=await import('../src/tables/service.ts');
  const {createTopicService}=await import('../src/topics/service.ts');
  const {createMarketplace}=await import('../src/marketplace/service.ts');
  const {db,settingsStore}=await setup();
  const applications=await openApplications(db);
  const llm=createLlmClient();
  const tasks=createTaskService({store:createTaskStore(db),settings:createLlmSettings(settingsStore,llm),
    llm,execute:fixtureExecute,tools:()=>{throw Error('No grants')}});
  t.after(async()=>{await tasks.close();await db.close()});
  const marketplace=createMarketplace({db,settingsStore,applications,tasks,tables:createTableService(db),topics:createTopicService(db,applications)});
  const name='app__order_margin__calculate',input={revenue:0,cost:250};
  const f=await fixture({applications,marketplace,operationExecutor:fixtureExecute},(body,index)=>{
    if(index===1)return invoke('platform_tools_find',{query:'订单毛利'});
    if(index===2)return JSON.stringify(body.messages).includes(name)?invoke(name,input):'missing';
    return String(body.messages.at(-1)?.content).includes('"result":-250')?'loss verified':'wrong';
  });
  t.after(f.close);
  assert.ok(!(await f.client.listTools()).tools.some(tool=>tool.name===name));
  const target={name:'order-margin'};
  await marketplace.install({target,review:(await marketplace.preview(target)).review});
  assert.equal((await f.agent.chat({message:'计算订单毛利，收入零分，成本250分。'})).message,'loss verified');
  assert.deepEqual((await f.client.callTool({name,arguments:input})).structuredContent,{result:-250});
});

test('MCP withdraws model adapter templates and rejects remembered code URIs when models are absent',async t=>{
  const {openApplications}=await import('../src/applications/catalog.ts');
  const {readTextResource}=await import('../src/ai/resources.ts');
  const {db}=await setup();
  t.after(()=>db.close());
  const applications=await openApplications(db,'empty');
  const f=await fixture({applications},()=> 'unused');
  t.after(f.close);
  const templates=async()=> (await f.client.listResourceTemplates()).resourceTemplates.map(x=>x.uriTemplate);
  const uri='omniweaver://model-adapters/{id}/code';
  assert.ok(!(await templates()).includes(uri));
  const read=()=>readTextResource({applications} as PlatformServices,uri.replace('{id}','fixture'));
  await assert.rejects(read,{code:'TOOL_NOT_FOUND'});
  await applications.change({id:'models',action:'install',revision:applications.list().revision});
  assert.ok((await templates()).includes(uri));
  await applications.change({id:'models',action:'disable',revision:applications.list().revision});
  assert.ok(!(await templates()).includes(uri));
  await assert.rejects(read,{code:'TOOL_NOT_FOUND'});
});
