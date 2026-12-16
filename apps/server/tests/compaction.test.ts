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
import { createPlatformTools, type PlatformServices } from '../src/ai/tools/index.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import { setup } from './helpers.ts';

for (const purpose of ['title', 'summary'] as const)
  test(`native conversation bounds preserve valid text and reject incomplete coverage: ${purpose}`, async () => {
    let summaryText = 'x'.repeat(7999) + '😀';
    let summaryFinish = 'stop';
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        messages?: unknown[];
        stream?: unknown;
      };
      respondModel(
        res,
        body,
        body.stream ? 'Recorded original message.' : summaryText,
        summaryFinish,
      );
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
    const agent = createUiAgentService({
      settings,
      settingsStore: app.settingsStore,
      conversations,
      tools: createPlatformTools({} as PlatformServices),
      skillsRoot: defaultSkillsRoot,
    });
    try {
      const original =
        purpose === 'title'
          ? 'x'.repeat(79) + '😀 Original retained.'
          : 'Keep the original history until a complete bounded summary is saved.';
      const initial = await agent.chat({ message: original });
      let record = await conversations.get(initial.conversationId, 100, 0);
      if (purpose === 'title') {
        assert.equal(record?.title, 'x'.repeat(79));
        assert.equal(
          (
            record?.messages[0].content as {
              uiMessage: { parts: Array<{ text?: string }> };
            }
          ).uiMessage.parts[0].text,
          original,
        );
      } else {
        for (const invalid of [
          'x'.repeat(8001),
          'x'.repeat(7999) + '😀',
          'invalid \ud800 text',
        ]) {
          summaryText = invalid;
          await assert.rejects(
            agent.chat({
              conversationId: initial.conversationId,
              message: '/compact',
            }),
            { code: 'LLM_INVALID_RESPONSE' },
          );
          record = await conversations.get(initial.conversationId, 100, 0);
          assert.equal(record?.compaction, null);
          assert.equal(record?.messages.length, 2);
        }
        summaryText = 'A partial summary that did not finish.';
        summaryFinish = 'length';
        await assert.rejects(
          agent.chat({
            conversationId: initial.conversationId,
            message: '/compact',
          }),
          { code: 'LLM_INCOMPLETE_RESPONSE' },
        );
        assert.equal(
          (await conversations.get(initial.conversationId, 100, 0))?.compaction,
          null,
        );
        summaryFinish = 'stop';
        summaryText = 's'.repeat(8000);
        const receipt = await agent.chat({
          conversationId: initial.conversationId,
          message: '/compact',
        });
        assert.match(receipt.message, /已压缩对话历史/);
        record = await conversations.get(initial.conversationId, 100, 0);
        assert.equal(record?.compaction?.summary, summaryText);
        assert.equal(record?.compaction?.coveredSequence, 2);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await app.db.close();
    }
  });

function modelSse(
  message:
    | { type: 'text'; text: string }
    | {
        type: 'tool-calls';
        calls: Array<{ id: string; name: string; arguments: string }>;
      },
): string {
  const base = {
    id: 'chatcmpl-compact',
    created: Math.floor(Date.now() / 1000),
    model: 'fixture',
  };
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
  return [
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta }] })}`,
    `data: ${JSON.stringify({
      ...base,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: message.type === 'text' ? 'stop' : 'tool_calls',
        },
      ],
    })}`,
    `data: ${JSON.stringify({ ...base, choices: [] })}`,
    'data: [DONE]',
    '',
  ].join('\n\n');
}

function respondModel(
  response: import('node:http').ServerResponse,
  body: { messages?: unknown[]; stream?: unknown },
  sseText: string,
  finishReason = 'stop',
) {
  if (body.stream) {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(modelSse({ type: 'text', text: sseText }));
    return;
  }
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify({
      id: 'chatcmpl-json',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'fixture',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: sseText },
          finish_reason: finishReason,
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }),
  );
}

const overflowBody = JSON.stringify({
  error: {
    message:
      'This model cannot process requests with more context than the context length allows. The conversation context is too long.',
    type: 'invalid_request_error',
    code: 'context_length_exceeded',
  },
});

test('manual /compact replaces the covered prefix with an incremental summary', async () => {
  const requests: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content?: unknown }>;
    };
    requests.push(body);
    respondModel(response, body, `摘要完成：目标与需求：无；涉及的来源与配置：无。${JSON.stringify(body.messages).includes('列出全部来源') ? '来源任务已完成。' : ''}`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await setup();
  const conversations = createConversationStore(app.db);
  const usage = createAiUsageService(app.db);
  const settings = createLlmSettings(app.settingsStore, createLlmClient(), undefined, usage);
  await settings.update({ endpoint: `${origin}/v1`, model: 'fixture' });
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    tools: createPlatformTools({} as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    await agent.chat({ message: '列出全部来源' });
    const pre = await conversations.get(
      (await conversations.list({ limit: 1, offset: 0 }))[0]!.id,
      50,
      0,
    );
    if (!pre) throw new Error('CONVERSATION_NOT_FOUND');
    const requestsBefore = requests.length;
    const result = await agent.chat({
      message: '/compact',
      conversationId: pre.id,
    });
    assert.match(result.message, /已压缩对话历史/);
    const summary = await conversations.get(result.conversationId, 50, 0);
    assert.ok(summary?.compaction);
    assert.equal(
      summary.compaction.coveredSequence,
      2,
      'manual /compact with keepTokens:0 summarises the whole pre-compact history',
    );
    assert.match(summary.compaction.summary, /摘要完成/);
    // Only the summary request ran; the receipt came from the stored marker.
    assert.equal(requests.length, requestsBefore + 1);
    const ledger = await usage.list({ module: 'chat', phase: 'compaction' });
    assert.equal(ledger.total, 1);
    assert.equal(ledger.calls[0].input_tokens, 10);
    assert.match(
      JSON.stringify(requests[requests.length - 1].messages),
      /请把下面的对话历史压缩成一份结构化摘要/,
    );
    await agent.chat({ conversationId: pre.id, message: '继续核对。' });
    const continued = await conversations.get(pre.id, 50, 0);
    assert.equal(continued?.status, 'completed');
    const command = continued!.messages.findIndex(message => JSON.stringify(message.content).includes('/compact') && message.role === 'user');
    assert.equal(continued!.messages[command + 1]?.role, 'assistant');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('auto compaction runs when the token budget would drop stored messages', async () => {
  const requests: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content?: unknown }>;
    };
    requests.push(body);
    respondModel(response, body, `收到第 ${requests.length} 轮。`);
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
    tools: createPlatformTools({} as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    const conversation = await conversations.create({
      kind: 'internal_chat',
      title: 'auto compact',
    });
    // Stored history too large for the configured window: replay would drop
    // real messages, which must trigger automatic compaction.
    await conversations.append(conversation.id, 'user', {
      uiMessage: {
        id: 'u1',
        role: 'user',
        parts: [{ type: 'text', text: '第一轮 ' + 'x'.repeat(30_000) }],
      },
    });
    await conversations.append(conversation.id, 'assistant', {
      uiMessage: {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'text', text: '第一轮回复 ' + 'y'.repeat(30_000) }],
        metadata: { model: 'fixture', status: 'completed' },
      },
    });
    await settings.update({
      contextTokens: 12_000,
      endpoint: `${origin}/v1`,
      model: 'fixture',
    });
    const result = await agent.chat({
      message: '第二轮',
      conversationId: conversation.id,
    });
    console.log(`[debug] auto result=${result.message?.slice(0, 100)}`);
    const summary = await conversations.get(conversation.id, 50, 0);
    console.log(
      `[debug] auto summary compaction=${JSON.stringify(
        summary?.compaction,
      ).slice(0, 200)}`,
    );
    assert.ok(summary?.compaction);
    assert.ok(summary.compaction.coveredSequence >= 1);
    assert.match(summary.compaction.summary, /收到第 1 轮/);
    // Compaction (summary) request ran before the generation request.
    assert.equal(requests.length, 2);
    assert.equal(requests[1].messages[1]?.role, 'user');
    assert.match(JSON.stringify(requests[1].messages), /会话摘要（已压缩）/);
    assert.match(
      JSON.stringify(requests[0].messages),
      /请把下面的对话历史压缩成一份结构化摘要/,
    );
    console.log(
      `[debug] gen messages: ${requests[1].messages
        .map((m: { role: string; content?: unknown }) => m.role)
        .join('|')}`,
    );
    console.log(
      `[debug] gen body markers: 会话摘要=${JSON.stringify(requests[1].messages).includes('会话摘要（已压缩）')}`,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('a channel that rejects compaction never blocks the chat turn', async () => {
  const requests: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content?: unknown }>;
    };
    requests.push(body);
    // The summary request fails on this channel; the generation must still run.
    if (JSON.stringify(body.messages).includes('结构化摘要')) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ error: { message: 'unsupported request' } }),
      );
      return;
    }
    respondModel(response, body, '照常回答。');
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
    tools: createPlatformTools({} as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    const conversation = await conversations.create({
      kind: 'internal_chat',
      title: 'channel-quirk',
    });
    await conversations.append(conversation.id, 'user', {
      uiMessage: {
        id: 'u1',
        role: 'user',
        parts: [{ type: 'text', text: '第一轮 ' + 'x'.repeat(30_000) }],
      },
    });
    await conversations.append(conversation.id, 'assistant', {
      uiMessage: {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'text', text: '第一轮回复 ' + 'y'.repeat(30_000) }],
        metadata: { model: 'fixture', status: 'completed' },
      },
    });
    await settings.update({
      contextTokens: 8_000,
      endpoint: `${origin}/v1`,
      model: 'fixture',
    });
    const result = await agent.chat({
      message: '继续',
      conversationId: conversation.id,
    });
    // Compaction failed, but the assistant still answered from the trimmed
    // sliding window and no compaction record was written.
    assert.equal(result.message, '照常回答。');
    const summary = await conversations.get(conversation.id, 50, 0);
    assert.equal(summary?.compaction ?? null, null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('provider context-overflow triggers compaction and a single generation retry', async () => {
  const requests: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content?: unknown }>;
    };
    requests.push(body);
    if (requests.length === 1) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(overflowBody);
      return;
    }
    respondModel(
      response,
      body,
      requests.length === 2 ? '摘要已生成。' : '已恢复并完成。',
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
    tools: createPlatformTools({} as PlatformServices),
    skillsRoot: defaultSkillsRoot,
  });
  try {
    await assert.rejects(
      agent.chat({ message: '列出全部来源' }),
      (error: unknown) =>
        error instanceof Error && error.message.includes('已自动压缩历史'),
      'context overflow must compact and surface an actionable retry',
    );
    const summary = await conversations.get(
      (await conversations.list({ limit: 1, offset: 0 }))[0]!.id,
      50,
      0,
    );
    assert.ok(summary?.compaction);
    assert.equal(requests.length, 2);
    assert.match(
      JSON.stringify(requests[1].messages),
      /请把下面的对话历史压缩成一份结构化摘要/,
    );
    assert.equal(summary.status, 'failed');
    const retried = await agent.chat({ conversationId: summary.id, message: '列出全部来源', retry: true });
    assert.equal(retried.message, '已恢复并完成。');
    const record = await conversations.get(summary.id, 50, 0);
    assert.equal(record?.messages.filter(message => message.role === 'user').length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});
