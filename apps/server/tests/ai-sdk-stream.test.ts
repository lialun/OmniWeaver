import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readUIMessageStream, type UIMessageChunk } from 'ai';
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

test('cancelled streams retain an aborted conversation status', async () => {
  const app = await setup();
  const cancellation = new AbortController();
  let ready!: () => void, finished!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const done = new Promise<void>(resolve => { finished = resolve; });
  const upstream = createServer(async (request, response) => {
    for await (const _chunk of request) void _chunk;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: ' + JSON.stringify({ id: 'cancelled', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: '正在检查。' }, finish_reason: null }] }) + '\n\n');
    ready();
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({ endpoint: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`, model: 'fixture' });
  const conversations = createConversationStore(app.db);
  const agent = createUiAgentService({ settings, settingsStore: app.settingsStore, conversations, skillsRoot: defaultSkillsRoot, tools: createPlatformTools({} as PlatformServices) });
  const gateway = createServer(async (_request, response) => {
    try { await agent.stream({ message: '检查状态。' }, response, cancellation.signal); }
    finally { if (!response.writableEnded) response.end(); finished(); }
  });
  gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${(gateway.address() as AddressInfo).port}`);
    await started; cancellation.abort();
    await response.text().catch(() => ''); await done;
    const record = await conversations.get(response.headers.get('x-conversation-id')!, 20, 0);
    assert.equal(record?.status, 'aborted');
    assert.match(JSON.stringify(record?.messages), /"status":"aborted"/);
  } finally {
    cancellation.abort(); upstream.closeAllConnections(); gateway.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => upstream.close(() => resolve())), new Promise<void>(resolve => gateway.close(() => resolve()))]);
    await app.db.close();
  }
});

test('a failed follow-up model step is stored with a safe reason', async () => {
  let requests = 0;
  const upstream = createServer(async (request, response) => {
    for await (const _chunk of request) void _chunk;
    requests += 1;
    if (requests === 1) {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      const base = {
        id: 'chatcmpl-tool',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'fixture',
      };
      response.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'skills_list', arguments: '{}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      response.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        })}\n\n`,
      );
      response.end('data: [DONE]\n\n');
      return;
    }
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        error: { message: 'provider says no', type: 'invalid_request_error' },
      }),
    );
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const endpoint = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({ endpoint, model: 'fixture' });
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({} as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  const gateway = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      message: string;
    };
    await agent.stream(input, response, new AbortController().signal);
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  try {
    const response = await fetch(
      `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/chat`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '列出技能' }),
      },
    );
    assert.equal(response.status, 200);
    const conversationId = response.headers.get('x-conversation-id');
    assert.ok(conversationId);
    const body = await response.text();
    assert.match(body, /"type":"error"/);
    assert.match(body, /模型请求失败（HTTP 400）/);
    assert.equal(requests, 2);
    const record = await conversations.get(conversationId!, 100, 0);
    assert.equal(record?.status, 'failed');
    const assistant = record?.messages.find(
      (message) => message.role === 'assistant',
    );
    const stored = (
      assistant?.content as {
        uiMessage?: {
          metadata?: { status?: string; error?: string };
        };
      }
    ).uiMessage?.metadata;
    assert.equal(stored?.status, 'failed');
    assert.equal(stored?.error, '模型请求失败（HTTP 400）');
    assert.ok(!JSON.stringify(assistant?.content).includes('provider says no'));
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await app.db.close();
  }
});

test('AI SDK stream emits UIMessage chunks and persists usage', async () => {
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      stream?: unknown;
    };
    assert.equal(body.stream, true);
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    });
    const base = {
      id: 'chatcmpl-stream',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'fixture',
    };
    response.write(
      `data: ${JSON.stringify({
        ...base,
        choices: [
          {
            index: 0,
            delta: { content: '你好，' },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({
        ...base,
        choices: [
          {
            index: 0,
            delta: { content: '**世界**' },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })}\n\n`,
    );
    response.end('data: [DONE]\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const endpoint = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  await settings.update({ endpoint, model: 'fixture' });
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({} as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  const gateway = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      message: string;
    };
    await agent.stream(input, response, new AbortController().signal);
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  try {
    const response = await fetch(
      `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/chat`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '打个招呼' }),
      },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-vercel-ai-ui-message-stream'), 'v1');
    const conversationId = response.headers.get('x-conversation-id');
    assert.ok(conversationId);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const chunks: UIMessageChunk[] = [];
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          chunks.push(JSON.parse(payload) as UIMessageChunk);
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
    const updates: Array<{
      parts: Array<{ type: string; text?: string }>;
      metadata?: { usage?: { inputTokens?: number } };
    }> = [];
    for await (const message of readUIMessageStream({
      stream: new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
    }))
      updates.push(message as (typeof updates)[number]);
    assert.ok(updates.length > 0);
    const finalText = updates
      .at(-1)
      ?.parts.find((part) => part.type === 'text');
    assert.equal(finalText?.text, '你好，**世界**');
    assert.equal(updates.at(-1)?.metadata?.usage?.inputTokens, 10);
    const record = await conversations.get(conversationId!, 100, 0);
    assert.equal(record?.status, 'completed');
    const assistant = record?.messages.find(
      (message) => message.role === 'assistant',
    );
    assert.ok(JSON.stringify(assistant?.content).includes('"uiMessage"'));
    assert.equal(
      (
        assistant?.content as {
          uiMessage?: { metadata?: { usage?: { inputTokens?: number } } };
        }
      ).uiMessage?.metadata?.usage?.inputTokens,
      10,
    );
    const second = await fetch(
      `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/chat`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '继续', conversationId }),
      },
    );
    assert.equal(second.status, 200);
    await second.text();
    assert.equal(
      (await conversations.get(conversationId!, 100, 0))?.status,
      'completed',
    );
    assert.equal(
      (await conversations.get(conversationId!, 100, 0))?.messages.filter(
        (message) => message.role === 'assistant',
      ).length,
      2,
    );
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await app.db.close();
  }
});
