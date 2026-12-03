import { createAiUsageService } from '../src/ai/usage.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createUiAgentService } from '../src/ai/agent.ts';
import { defaultSkillsRoot } from '../src/ai/context.ts';
import { createLlmClient } from '../src/ai/llm/client.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import { setup } from './helpers.ts';

/**
 * OpenAI-compatible SSE body for the streaming agent calls. The internal
 * non-stream chat API consumes a UI tools stream, so test model endpoints must
 * speak `chat.completion.chunk` even for a single-turn reply.
 */
function modelSse(
  message:
    | { type: 'text'; text: string }
    | {
        type: 'tool-calls';
        calls: Array<{ id: string; name: string; arguments: string }>;
      },
  usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
): string {
  const id = 'chatcmpl-sse';
  const base = { id, object: 'chat.completion.chunk', model: 'fixture' };
  const delta =
    message.type === 'text'
      ? { content: message.text }
      : {
          tool_calls: message.calls.map((call, index) => ({
            index,
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          })),
        };
  const lines = [
    `data: ${JSON.stringify({
      ...base,
      created: Math.floor(Date.now() / 1000),
      choices: [{ index: 0, delta }],
    })}`,
    `data: ${JSON.stringify({
      ...base,
      created: Math.floor(Date.now() / 1000),
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: message.type === 'text' ? 'stop' : 'tool_calls',
        },
      ],
    })}`,
    `data: ${JSON.stringify({
      ...base,
      created: Math.floor(Date.now() / 1000),
      choices: [],
      usage,
    })}`,
    'data: [DONE]',
    '',
  ];
  return lines.join('\n\n');
}

test('AI SDK agent persists UI message parts, usage and optional cost', async () => {
  const requests: Array<{ url?: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
      string,
      unknown
    >;
    requests.push({ url: request.url, body });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      modelSse(
        { type: 'text', text: '已检查，**没有失败来源**。' },
        { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      ),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const usage = createAiUsageService(app.db);
  const settings = createLlmSettings(
    app.settingsStore,
    createLlmClient(),
    undefined,
    usage,
  );
  await settings.update({
    endpoint: `${origin}/v1`,
    model: 'fixture',
    apiKey: 'fixture-secret',
  });
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({
      sources: { list: async () => [] },
    } as unknown as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    const taskContext = {
      taskId: '11111111-1111-4111-8111-111111111111',
      revision: 2,
      action: 'adjust-workflow',
    };
    const researchContext = {
      taskId: taskContext.taskId,
      candidateUrl: 'https://publisher.example/news',
      articleUrl: 'https://publisher.example/news/one',
      label: '示例文章 / 原创发布',
      scope: 'similar' as const,
    };
    const result = await agent.chat({
      message: '检查来源',
      taskContext,
      researchContext,
      purpose: 'topic',
    });
    assert.match(
      JSON.stringify(requests[0].body.messages),
      /User selected research context/,
    );
    assert.match(
      JSON.stringify(requests[0].body.messages),
      /User selected task context/,
    );
    assert.match(JSON.stringify(requests[0].body.messages), /review the whole workflow/);
    assert.match(JSON.stringify(requests[0].body.messages), /coordinated step changes/);
    assert.equal(result.message, '已检查，**没有失败来源**。');
    const ledger = await usage.list({ module: 'chat' });
    assert.equal(ledger.total, requests.length);
    assert.equal(ledger.calls[0].phase, 'reply');
    assert.equal(requests[0].url, '/v1/chat/completions');
    assert.ok(Array.isArray(requests[0].body.tools));
    const exposed = (
      requests[0].body.tools as Array<{ function?: { name?: string } }>
    ).map((tool) => tool.function?.name);
    assert.ok(exposed.includes('platform_tool_call'));
    assert.ok(exposed.includes('sources_list'));
    assert.ok(!exposed.includes('sources_create'));
    assert.ok(!exposed.includes('mcp_clients_revoke'));
    assert.ok(exposed.length < 20, String(exposed.length));
    const record = await conversations.get(result.conversationId, 100, 0);
    assert.equal(record?.purpose, 'topic');
    assert.equal(
      (await conversations.list({ limit: 10, offset: 0 }))[0]?.purpose,
      'topic',
    );
    assert.match(JSON.stringify(record?.messages), /data-research-context/);
    assert.match(
      JSON.stringify(record?.messages.find((m) => m.role === 'user')),
      /data-task-context/,
    );
    const assistant = record?.messages.find(
      (message) => message.role === 'assistant',
    );
    const uiMessage = (
      assistant?.content as
        | {
            uiMessage?: {
              parts?: Array<{ type: string; text?: string }>;
              metadata?: {
                usage?: { inputTokens?: number; outputTokens?: number };
              };
            };
          }
        | undefined
    )?.uiMessage;
    assert.equal(
      uiMessage?.parts?.some((part) => part.type === 'text'),
      true,
    );
    assert.equal(
      uiMessage?.parts?.find((part) => part.type === 'text')?.text,
      result.message,
    );
    assert.equal(uiMessage?.metadata?.usage?.inputTokens, 10);
    assert.equal(uiMessage?.metadata?.usage?.outputTokens, 5);
    assert.equal(JSON.stringify(record).includes('fixture-secret'), false);
    await agent.chat({
      message: '继续',
      conversationId: result.conversationId,
    });
    assert.match(
      JSON.stringify(requests[1].body.messages),
      /User selected task context/,
    );
    assert.match(
      JSON.stringify(requests[1].body.messages),
      /Build a topic through inspectable/,
    );
    await assert.rejects(
      agent.chat({
        message: 'bad selection',
        researchContext: { ...researchContext, articleUrl: undefined },
      }),
      { code: 'INVALID_ARGUMENT' },
    );
    assert.ok(
      (requests[1].body.messages as Array<{ content?: unknown }>).some(
        (message) => JSON.stringify(message.content).includes('检查来源'),
      ),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('AI SDK agent executes validated platform tools across steps', async () => {
  let calls = 0;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content?: unknown }>;
      tools?: Array<{ function?: { name?: string } }>;
    };
    calls += 1;
    if (calls === 1) {
      assert.ok(
        body.tools?.some((tool) => tool.function?.name === 'sources_list'),
      );
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        modelSse({
          type: 'tool-calls',
          calls: [
            {
              id: 'call-1',
              name: 'sources_list',
              arguments: '{}',
            },
          ],
        }),
      );
      return;
    }
    assert.ok(
      body.messages.some(
        (message) =>
          message.role === 'tool' ||
          (typeof message.content === 'object' &&
            message.content !== null &&
            JSON.stringify(message.content).includes('sources_list')),
      ),
    );
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(modelSse({ type: 'text', text: '来源列表是空的。' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({ endpoint: `${origin}/v1`, model: 'fixture' });
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({
      sources: { list: async () => [] },
    } as unknown as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    const result = await agent.chat({ message: '列出所有来源' });
    assert.equal(result.message, '来源列表是空的。');
    assert.deepEqual(result.toolExecutions, [
      { name: 'sources_list', ok: true },
    ]);
    assert.equal(calls, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('AI SDK agent stops after its tool budget and asks for a text answer', async () => {
  let calls = 0;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      tools?: unknown[];
    };
    calls += 1;
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        modelSse({
          type: 'tool-calls',
          calls: [
            {
              id: `call-${calls}`,
              name: 'sources_list',
              arguments: '{}',
            },
          ],
        }),
      );
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      modelSse({ type: 'text', text: '工具预算用尽，已总结当前证据。' }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({ endpoint: `${origin}/v1`, model: 'fixture' });
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({
      sources: { list: async () => [] },
    } as unknown as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    const result = await agent.chat({ message: '一直查下去' });
    assert.match(result.message, /预算用尽/);
    assert.ok(calls <= 13, String(calls));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('a failed chat can retry the existing user message without duplicating it', async () => {
  let fail = true;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    response.writeHead(fail ? 400 : 200, {
      'content-type': fail ? 'application/json' : 'text/event-stream',
    });
    if (fail) {
      response.end(
        JSON.stringify({ error: { message: 'temporary provider failure' } }),
      );
      return;
    }
    response.end(modelSse({ type: 'text', text: '重试成功。' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({ endpoint: `${origin}/v1`, model: 'fixture' });
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({
      sources: { list: async () => [] },
    } as unknown as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    await assert.rejects(agent.chat({ message: '第一次' }));
    const list = await conversations.list({
      limit: 10,
      offset: 0,
    });
    assert.equal(list.length, 1);
    fail = false;
    const result = await agent.chat({
      message: '第一次',
      conversationId: list[0].id,
      retry: true,
    });
    assert.equal(result.message, '重试成功。');
    const record = await conversations.get(list[0].id, 100, 0);
    assert.equal(
      record?.messages.filter((message) => message.role === 'user').length,
      1,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('oversized tool output is capped before it reaches the model', async () => {
  let calls = 0;
  const requests: Array<{
    messages: Array<{ role: string; content?: unknown }>;
  }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content?: unknown }>;
    };
    requests.push(body);
    calls += 1;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls === 1) {
      response.end(
        modelSse({
          type: 'tool-calls',
          calls: [
            {
              id: 'call-big',
              name: 'sources_list',
              arguments: '{"limit":200}',
            },
          ],
        }),
      );
      return;
    }
    response.end(modelSse({ type: 'text', text: '已读取。' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({ endpoint: `${origin}/v1`, model: 'fixture' });
  const bigItems = Array.from({ length: 200 }, (_, index) => ({
    id: String(index),
    name: 'source-' + 'x'.repeat(300) + index,
    url: 'https://example.com/' + index,
    config: { marker: 'y'.repeat(300) },
  }));
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({
      sources: { list: async () => bigItems },
    } as unknown as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    await agent.chat({ message: '列出全部来源' });
    const toolMessage = requests[1].messages.find(
      (message) => message.role === 'tool',
    );
    const content = JSON.stringify(toolMessage?.content);
    assert.ok(content.includes('truncated'));
    assert.ok(content.length < 60_000, String(content.length));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('history reuses stored tool outputs unchanged and drops reasoning', async () => {
  const requests: Array<{
    messages: Array<{ role: string; content?: unknown }>;
  }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(modelSse({ type: 'text', text: '继续完成。' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({ endpoint: `${origin}/v1`, model: 'fixture' });
  const conversation = await conversations.create({
    kind: 'internal_chat',
    title: 'history',
  });
  await conversations.append(conversation.id, 'user', {
    uiMessage: {
      id: 'user-1',
      role: 'user',
      parts: [{ type: 'text', text: '列出全部来源' }],
    },
  });
  await conversations.append(conversation.id, 'assistant', {
    uiMessage: {
      id: 'assistant-1',
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: 'private reasoning' },
        {
          type: 'tool-sources_list',
          toolCallId: 'call-history',
          state: 'output-available',
          input: { limit: 200 },
          output: {
            total: 200,
            items: Array.from({ length: 200 }, (_, index) => ({
              id: String(index),
              name: 'source-' + 'x'.repeat(200) + index,
            })),
          },
        },
        { type: 'text', text: '已读取。' },
      ],
      metadata: { status: 'completed' },
    },
  });
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({} as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    await agent.chat({ message: '继续', conversationId: conversation.id });
    // Replay reuses the stored tool output byte-for-byte (prompt-cache prefix
    // stability), only stripping reasoning parts.
    const content = JSON.stringify(
      requests[0].messages.filter(
        (message) => message.role !== 'system' && message.role !== 'developer',
      ),
    );
    assert.equal(content.includes('private reasoning'), false);
    assert.equal(content.includes('omitted'), false);
    assert.ok(
      content.includes('source-' + 'x'.repeat(200) + '199'),
      'stored tool output must be replayed as stored',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('platform_tool_call reaches tools that are not directly exposed', async () => {
  let calls = 0;
  const requests: Array<{
    messages: Array<{ role: string; content?: unknown }>;
  }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content?: unknown }>;
    };
    requests.push(body);
    calls += 1;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls === 1) {
      response.end(
        modelSse({
          type: 'tool-calls',
          calls: [
            {
              id: 'call-meta',
              name: 'platform_tool_call',
              arguments: '{"name":"sources_list","input":{"limit":1}}',
            },
          ],
        }),
      );
      return;
    }
    response.end(modelSse({ type: 'text', text: '已读取。' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({ endpoint: `${origin}/v1`, model: 'fixture' });
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({
      sources: {
        list: async () => [
          { id: 's1', name: 'Only source', url: 'https://example.com' },
        ],
      },
    } as unknown as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    const result = await agent.chat({ message: '列出来源' });
    assert.deepEqual(result.toolExecutions, [
      { name: 'platform_tool_call', ok: true },
    ]);
    const toolMessage = requests[1].messages.find(
      (message) => message.role === 'tool',
    );
    assert.ok(JSON.stringify(toolMessage?.content).includes('Only source'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('history replay is byte-stable so prompt-cache prefixes survive turns', async () => {
  let calls = 0;
  const requests: Array<{
    messages: Array<{ role: string; content?: unknown }>;
  }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content?: unknown }>;
    };
    requests.push(body);
    calls += 1;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    // Turn 1: model requests sources_list; the fake store returns a mid-size
    // items payload (below the live cap, above the old replay-compaction
    // budget) so any replay rewrite breaks the cache prefix.
    response.end(
      calls === 1
        ? modelSse({
            type: 'tool-calls',
            calls: [
              {
                id: 'call-replay',
                name: 'sources_list',
                arguments: '{}',
              },
            ],
          })
        : modelSse({ type: 'text', text: '完成' }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({ endpoint: `${origin}/v1`, model: 'fixture' });
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({
      sources: {
        list: async () =>
          Array.from({ length: 60 }, (_, index) => ({
            id: `s${index}`,
            name: 'source-' + 'x'.repeat(200) + index,
            url: `https://example.com/${index}`,
          })),
      },
    } as unknown as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    const first = await agent.chat({ message: '列出全部来源' });
    await agent.chat({
      conversationId: first.conversationId,
      message: '好的',
    });
    // DeepSeek-style prefix caching requires turn-2 request messages to extend
    // turn-1 messages byte-for-byte: same serialization of the stored
    // assistant/tool messages, growing only by the new user entry.
    const previous = requests[1].messages;
    const next = requests[2].messages;
    assert.ok(next.length > previous.length);
    for (let i = 0; i < previous.length; i++) {
      assert.equal(
        JSON.stringify(next[i]),
        JSON.stringify(previous[i]),
        `message ${i} (${previous[i].role}) changed between requests`,
      );
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});
