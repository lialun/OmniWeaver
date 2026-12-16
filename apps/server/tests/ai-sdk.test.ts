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

for (const phase of ['reply', 'compact'] as const)
test(`chat cancellation aborts ${phase} and saves an aborted conversation`, {timeout:15000}, async () => {
  const entered = Promise.withResolvers<void>();
  let seed = phase === 'compact';
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* consume the fixture request */ }
    response.writeHead(200, {'content-type':'text/event-stream'});
    if (seed) { seed = false; response.end(modelSse({type:'text',text:'Seed history'})); }
    else { response.write(': pending fixture\n\n'); entered.resolve(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({endpoint:`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,model:'fixture',apiKey:'fixture-only'});
  const agent = createUiAgentService({settings,settingsStore:app.settingsStore,conversations,tools:createPlatformTools({sources:{list:async()=>[]}} as unknown as PlatformServices),skillsRoot:defaultSkillsRoot});
  const cancel = new AbortController();
  let pending: Promise<unknown> | undefined;
  try {
    const conversationId = phase === 'compact' ? (await agent.chat({message:'Seed'})).conversationId : 'd0e021a3-ec0b-41b3-a885-eb409ffb0b67';
    pending = agent.chat(phase === 'compact' ? {conversationId,message:'/compact'} : {turnId:conversationId,message:'Wait'}, cancel.signal).then(value => ({value}), error => ({error}));
    await entered.promise;
    cancel.abort();
    const result = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('still-running'), 1500))]);
    assert.notEqual(result, 'still-running', 'cancelled chat kept its model request alive');
    assert.equal((await conversations.get(conversationId, 10, 0))?.status, 'aborted');
  } finally {
    cancel.abort();
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections(); await pending;
    await closed; await app.db.close();
  }
});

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

test('identified chat retries retain the submitted turn across admission failure and duplicate delivery', async () => {
  const prompts: string[] = [];
  let providerFails = true;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    prompts.push(Buffer.concat(chunks).toString('utf8'));
    response.writeHead(providerFails ? 400 : 200, {
      'content-type': providerFails ? 'application/json' : 'text/event-stream',
    });
    response.end(providerFails
      ? JSON.stringify({ error: { message: 'fixture provider failure' } })
      : modelSse({ type: 'text', text: 'Recovered submitted request.' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    model: 'fixture',
  });
  let admissionFails = false;
  let admissionGate: Promise<void> | undefined;
  let enteredAdmission: (()=>void) | undefined;
  const agent = createUiAgentService({
    settings: {
      ...settings,
      getPrivate: async (...args: Parameters<typeof settings.getPrivate>) => {
        enteredAdmission?.();
        if (admissionGate) await admissionGate;
        if (admissionFails) throw new Error('fixture admission failed before storing the turn');
        return settings.getPrivate(...args);
      },
    },
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({ sources: { list: async () => [] } } as unknown as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    await assert.rejects(agent.chat({ message: 'Earlier failed request' }));
    const [conversation] = await conversations.list({ limit: 10, offset: 0 });
    const submitted = {
      turnId: 'c1111111-1111-4111-8111-111111111111',
      conversationId: conversation.id,
      message: 'Current distinct request',
      researchContext: {
        taskId: 'd1111111-1111-4111-8111-111111111111',
        candidateUrl: 'https://example.test/current',
        articleUrl: 'https://example.test/current/article',
        label: 'Current selected article',
        scope: 'similar' as const,
      },
    };
    admissionFails = true;
    await assert.rejects(agent.chat(submitted), /fixture admission/);
    admissionFails = false;
    providerFails = false;
    await agent.chat({ ...submitted, retry: true });
    let record = await conversations.get(conversation.id, 100, 0);
    const users = record!.messages.filter(m => m.role === 'user');
    assert.equal(users.length, 2, 'a rejected new turn must not replay the older failed user');
    assert.equal((users[1].content as {uiMessage:{id:string}}).uiMessage.id, submitted.turnId);
    assert.match(prompts.at(-1)!, /Current distinct request/);
    assert.match(prompts.at(-1)!, /example.test\/current/);
    const count = prompts.length;
    await assert.rejects(agent.chat({ ...submitted, retry: true }), { code: 'CONVERSATION_TURN_RECORDED' });
    await assert.rejects(agent.chat({ ...submitted, message: 'Changed under the same identity' }), { code: 'CONVERSATION_MESSAGE_CONFLICT' });
    await assert.rejects(agent.chat({ ...submitted, researchContext: {...submitted.researchContext, candidateUrl:'https://example.test/different'} }), {code:'CONVERSATION_MESSAGE_CONFLICT'});
    assert.equal(prompts.length, count, 'recorded or changed delivery must not execute the model');
    record = await conversations.get(conversation.id, 100, 0);
    assert.equal(record!.status, 'completed', 'reconciliation errors must not mutate recorded status');

    const first = { turnId: 'c2222222-2222-4222-8222-222222222222', message: 'First request with a lost acknowledgement' };
    const created = await agent.chat(first);
    assert.equal(created.conversationId, first.turnId, 'the first turn gives the client a recoverable conversation identity');
    await assert.rejects(agent.chat(first), { code: 'CONVERSATION_TURN_RECORDED' });
    assert.equal((await conversations.get(first.turnId, 100, 0))!.messages.filter(m => m.role === 'user').length, 1);
    assert.equal((await conversations.list({ limit: 10, offset: 0 })).length, 2);

    providerFails = true;
    await assert.rejects(agent.chat({message:'Legacy stored turn'}));
    const legacy = (await conversations.list({limit:10,offset:0}))[0];
    const legacyRecord = await conversations.get(legacy.id,100,0);
    const legacyUser = legacyRecord!.messages.find(m=>m.role==='user')!.content as {uiMessage:{id:string}};
    providerFails = false;
    await agent.chat({conversationId:legacy.id,turnId:legacyUser.uiMessage.id,message:'Legacy stored turn',retry:true});
    assert.equal((await conversations.get(legacy.id,100,0))!.messages.filter(m=>m.role==='user').length,1,'existing UI identities must not append a duplicate row');

    let release!:()=>void;
    const entered = new Promise<void>(resolve=>{enteredAdmission=resolve;});
    admissionGate = new Promise<void>(resolve=>{release=resolve;});
    const concurrent = {turnId:'c3333333-3333-4333-8333-333333333333',message:'Concurrent first request'};
    const pending = agent.chat(concurrent);
    await entered;
    try {
      await assert.rejects(agent.chat({...concurrent,turnId:concurrent.turnId.toUpperCase()}),{code:'CONVERSATION_BUSY'});
    } finally { release(); }
    await pending;
    admissionGate = undefined;
    enteredAdmission = undefined;
    assert.equal((await conversations.get(concurrent.turnId,100,0))!.messages.filter(m=>m.role==='user').length,1);
    await assert.rejects(agent.chat({turnId:'invalid-id',message:'Not executable'}),{code:'INVALID_ARGUMENT'});
    const compact = {turnId:'c4444444-4444-4444-8444-444444444444',message:'/compact'};
    await agent.chat(compact);
    const afterCompact = prompts.length;
    await assert.rejects(agent.chat({...compact,retry:true}),{code:'CONVERSATION_TURN_RECORDED'});
    assert.equal(prompts.length,afterCompact,'a completed compaction receipt must not be replayed');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await app.db.close();
  }
});
