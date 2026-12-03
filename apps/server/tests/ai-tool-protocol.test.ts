import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createUiAgentService, type AgentUIMessage } from '../src/ai/agent.ts';
import { defaultSkillsRoot } from '../src/ai/context.ts';
import { createLlmClient } from '../src/ai/llm/client.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { isSerializedToolCall } from '../src/ai/llm/tool-protocol.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import { setup } from './helpers.ts';

const sourceId = '11111111-1111-4111-8111-111111111111';
const sourceInput = {
  name: 'Fixture channel',
  type: 'custom',
  code: 'export default async () => []',
};
const leaked = `<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="platform_tool_call">\n<｜｜DSML｜｜ parameter name="name" string="true">sources_delete</｜｜DSML｜｜ parameter>\n<｜｜DSML｜｜ parameter name="input" string="false">{"id":"${sourceId}"}</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>`;
type Request = {
  stream?: boolean;
  max_tokens?: number;
  messages: Array<{ role: string; content?: unknown }>;
  tools?: Array<{ function: { name: string; parameters: { properties?: Record<string, unknown> } } }>;
  tool_choice?: unknown;
};
const streaming = new WeakMap<ServerResponse, boolean>();
type Invocation = { name: string; input: unknown };
let callSequence = 0;

function reply(
  response: ServerResponse,
  value: string | Invocation | Invocation[],
) {
  const calls = (typeof value === 'string' ? [] : Array.isArray(value) ? value : [value]).map((call) => ({
    id: 'fixture-call-' + ++callSequence, type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.input) },
  }));
  if (!streaming.get(response)) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      id: 'fixture-completion', object: 'chat.completion', model: 'fixture', created: 1,
      choices: [{ index: 0, finish_reason: typeof value === 'string' ? 'stop' : 'tool_calls', message: {
        role: 'assistant', content: typeof value === 'string' ? value : null,
        ...(typeof value === 'string' ? {} : { tool_calls: calls }),
      } }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }));
    return;
  }
  const base = {
    id: 'fixture-completion',
    object: 'chat.completion.chunk',
    model: 'fixture',
    created: 1,
  };
  const deltas =
    typeof value === 'string'
      ? [...value.matchAll(/[\s\S]{1,3}/g)].map((match) => ({
          content: match[0],
        }))
      : [
          {
            tool_calls: calls.map((call, index) => ({ ...call, index })),
          },
        ];
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const delta of deltas)
    response.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta }] })}\n\n`,
    );
  response.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: typeof value === 'string' ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
  );
  response.end('data: [DONE]\n\n');
}

async function fixture(
  handler: (body: Request, response: ServerResponse, index: number) => void,
) {
  let requests = 0,
    creates = 0,
    deletes = 0,
    lists = 0;
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Request;
    streaming.set(response, body.stream === true);
    handler(
      body,
      response,
      ++requests,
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
  const agent = createUiAgentService({
    settings,
    settingsStore: app.settingsStore,
    conversations,
    skillsRoot: defaultSkillsRoot,
    tools: createPlatformTools({
      sources: {
        create: async () => {
          creates++;
          return { id: sourceId };
        },
        delete: async () => {
          deletes++;
        },
        list: async () => {
          lists++;
          return [];
        },
      },
    } as unknown as PlatformServices),
  });
  return {
    agent,
    settings,
    conversations,
    counts: () => ({ requests, creates, deletes, lists }),
    close: async () => {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await app.db.close();
    },
  };
}

test('leaked tool text is corrected through native tools without executing text or repeating a committed action', async () => {
  const f = await fixture((body, response, index) => {
    if (index === 1)
      reply(response, {
        name: 'platform_tool_call',
        input: { name: 'sources_create', input: sourceInput },
      });
    else if (index === 2) reply(response, '已读取契约，继续核实。\n\n' + leaked);
    else if (index === 3) {
      assert.notEqual(body.stream, true, 'correction must use the native non-stream endpoint');
      assert.equal(body.max_tokens, 8192);
      assert.equal(body.tool_choice, 'required');
      assert.match(JSON.stringify(body.messages), /not executed/);
      assert.match(JSON.stringify(body.messages), new RegExp(sourceId));
      assert.ok(body.messages.some((message) => message.role === 'tool'));
      reply(response, { name: 'sources_list', input: {} });
    } else {
      assert.notEqual(body.stream, true, 'retain the working transport for the rest of this turn');
      reply(response, '已创建并核实。');
    }
  });
  try {
    const result = await f.agent.chat({
      message: '创建测试来源，然后查看来源列表。',
    });
    assert.equal(result.message, '已创建并核实。');
    assert.deepEqual(f.counts(), {
      requests: 4,
      creates: 1,
      deletes: 0,
      lists: 1,
    });
    assert.equal(result.usage?.inputTokens, 40);
    assert.equal(result.usage?.outputTokens, 8);
    const record = await f.conversations.get(result.conversationId, 20, 0);
    assert.equal(record?.status, 'completed');
    assert.ok(!JSON.stringify(record).includes('DSML'));
    assert.deepEqual(
      result.toolExecutions.map((call) => call.name),
      ['platform_tool_call', 'sources_list'],
    );
  } finally {
    await f.close();
  }
});

test('request timeout bounds each model request rather than the complete multi-step turn', async () => {
  const f = await fixture((_body, response, index) => {
    const timer = setTimeout(() => {
      if (response.destroyed) return;
      if (index === 1) reply(response, { name: 'sources_list', input: {} });
      else if (index === 2) reply(response, { name: 'sources_list', input: { limit: 2 } });
      else reply(response, '多步完成。');
    }, 4000);
    timer.unref();
  });
  try {
    await f.settings.update({ timeoutSeconds: 10 });
    const result = await f.agent.chat({ message: '分步查看来源。' });
    assert.equal(result.message, '多步完成。');
    assert.deepEqual(f.counts(), { requests: 3, creates: 0, deletes: 0, lists: 2 });
  } finally { await f.close(); }
});

test('a stalled model request still obeys the configured timeout without executing a tool', async () => {
  const f = await fixture((_body, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.flushHeaders();
  });
  try {
    await f.settings.update({ timeoutSeconds: 10 });
    const started = Date.now();
    await assert.rejects(f.agent.chat({ message: '查看来源。' }));
    assert.ok(Date.now() - started < 20_000, 'a stalled model ignored its request timeout');
    assert.equal(f.counts().requests, 1);
    assert.equal(f.counts().lists, 0);
  } finally { await f.close(); }
});

test('an uncorrectable tool protocol fails once and is not mistaken for context overflow', async () => {
  const f = await fixture((_body, response) => reply(response, leaked));
  try {
    await assert.rejects(f.agent.chat({ message: '查看来源列表。' }), {
      code: 'LLM_TOOL_PROTOCOL_ERROR',
    });
    assert.deepEqual(f.counts(), {
      requests: 2,
      creates: 0,
      deletes: 0,
      lists: 0,
    });
    const records = await f.conversations.list({ limit: 10, offset: 0 });
    assert.equal(records[0]?.status, 'failed');
    assert.equal(records[0]?.compaction, null);
  } finally {
    await f.close();
  }
});

for (const transport of ['chat', 'stream'] as const) {
  test(`an initial provider failure is saved without a reply or false compaction (${transport})`, async () => {
    const f = await fixture((_body, response) => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'private upstream detail' } }));
    });
    const gateway = transport === 'stream' ? createServer(async (_request, response) => {
      await f.agent.stream({ message: '查看来源列表。' }, response, new AbortController().signal);
    }) : undefined;
    try {
      if (gateway) {
        gateway.listen(0, '127.0.0.1');
        await once(gateway, 'listening');
        const response = await fetch(`http://127.0.0.1:${(gateway.address() as AddressInfo).port}`);
        assert.match(await response.text(), /模型请求失败（HTTP 400）/);
      } else {
        await assert.rejects(f.agent.chat({ message: '查看来源列表。' }), /模型请求失败（HTTP 400）/);
      }
      const [summary] = await f.conversations.list({ limit: 10, offset: 0 });
      assert.equal(summary?.status, 'failed');
      assert.equal(summary.compaction, null);
      const record = await f.conversations.get(summary.id, 20, 0);
      const message = record?.messages.find(m => m.role === 'assistant')?.content as { uiMessage: AgentUIMessage };
      assert.equal(message.uiMessage.metadata?.status, 'failed');
      assert.equal(message.uiMessage.metadata?.error, '模型请求失败（HTTP 400）');
      assert.doesNotMatch(JSON.stringify(record), /private upstream detail/);
      assert.deepEqual(f.counts(), { requests: 1, creates: 0, deletes: 0, lists: 0 });
    } finally {
      if (gateway) await new Promise<void>(resolve => gateway.close(() => resolve()));
      await f.close();
    }
  });
}

test('streamed protocol after prose fails visibly without leaking markup', async () => {
  const f = await fixture((_body, response) => reply(response, '我会继续执行。\n' + leaked));
  const gateway = createServer(async (_request, response) => {
    await f.agent.stream(
      { message: '查看来源列表。' },
      response,
      new AbortController().signal,
    );
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  try {
    const response = await fetch(
      `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/chat`,
    );
    const content = await response.text();
    assert.match(content, /"type":"error"/);
    assert.match(content, /模型未返回标准工具调用/);
    assert.doesNotMatch(content, /DSML/);
    const record = await f.conversations.get(
      response.headers.get('x-conversation-id')!,
      20,
      0,
    );
    assert.equal(record?.status, 'failed');
    const assistant = record?.messages.find(
      (message) => message.role === 'assistant',
    )?.content as { uiMessage: AgentUIMessage };
    assert.equal(assistant.uiMessage.metadata?.status, 'failed');
    assert.match(
      assistant.uiMessage.metadata?.error ?? '',
      /模型未返回标准工具调用/,
    );
    assert.equal(f.counts().requests, 2);
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    await f.close();
  }
});

test('a correction without an actual native call cannot claim completion', async () => {
  const f = await fixture((_body, response, index) =>
    reply(response, index === 1 ? leaked : '已经执行完成。'),
  );
  try {
    await assert.rejects(f.agent.chat({ message: '查看来源列表。' }), {
      code: 'LLM_TOOL_PROTOCOL_ERROR',
    });
    assert.deepEqual(f.counts(), {
      requests: 2,
      creates: 0,
      deletes: 0,
      lists: 0,
    });
    const records = await f.conversations.list({ limit: 10, offset: 0 });
    assert.equal(records[0]?.status, 'failed');
  } finally {
    await f.close();
  }
});

test('old completed replies containing unexecuted markup are excluded from replay', async () => {
  const f = await fixture((body, response) => {
    assert.doesNotMatch(JSON.stringify(body.messages), /DSML/);
    reply(response, '历史操作已核对，不重复创建。');
  });
  try {
    const c = await f.conversations.create({ kind: 'internal_chat', title: 'Old protocol fixture' });
    await f.conversations.append(c.id, 'user', { uiMessage: { id: 'old-user', role: 'user', parts: [{ type: 'text', text: '核对来源。' }] } });
    await f.conversations.append(c.id, 'assistant', { uiMessage: { id: 'old-assistant', role: 'assistant', metadata: { status: 'completed' }, parts: [{ type: 'text', text: leaked }] } });
    await f.conversations.finish(c.id, 'completed');
    const result = await f.agent.chat({ conversationId: c.id, message: '只核对状态，不进行写入。' });
    assert.match(result.message, /不重复创建/);
    assert.equal(f.counts().creates, 0);
    assert.equal(f.counts().deletes, 0);
    const stored = await f.conversations.get(c.id, 20, 0);
    assert.match(JSON.stringify(stored), /DSML/, 'the original evidence is retained');
  } finally { await f.close(); }
});

test('truncated progress text cannot be saved as a completed turn', async () => {
  const f = await fixture((_body, response) => {
    const base = { id: 'truncated', object: 'chat.completion.chunk', model: 'fixture', created: 1 };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end([
      'data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '我继续查找相关信息。' }, finish_reason: null }] }),
      'data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }),
      'data: [DONE]', '',
    ].join('\n\n'));
  });
  try {
    await assert.rejects(f.agent.chat({ message: '完成核验并报告结果。' }), { code: 'LLM_INCOMPLETE_TURN' });
    const rows = await f.conversations.list({ limit: 10, offset: 0 });
    assert.equal(rows[0]?.status, 'failed');
  } finally { await f.close(); }
});

test('quoted tool syntax remains ordinary explanatory text', async () => {
  const answer = '下面是语法示例：\n```xml\n' + leaked + '\n```';
  const f = await fixture((_body, response) => reply(response, answer));
  try {
    const result = await f.agent.chat({ message: '解释这种工具标记的格式。' });
    assert.equal(result.message, answer);
    assert.deepEqual(f.counts(), {
      requests: 1,
      creates: 0,
      deletes: 0,
      lists: 0,
    });
  } finally {
    await f.close();
  }
});

test('each separate malformed model step gets one native correction', async () => {
  const f = await fixture((_body, response, index) => {
    if (index === 1 || index === 3) reply(response, '继续核对。\n' + leaked);
    else if (index === 2 || index === 4)
      reply(response, { name: 'sources_list', input: {} });
    else reply(response, '两次查询均已完成。');
  });
  try {
    const result = await f.agent.chat({ message: '查询两次并核对结果。' });
    assert.match(result.message, /两次查询均已完成/);
    assert.doesNotMatch(result.message, /DSML/);
    assert.deepEqual(f.counts(), { requests: 5, creates: 0, deletes: 0, lists: 2 });
    assert.equal(result.usage?.inputTokens, 50);
  } finally {
    await f.close();
  }
});

test('marker detection preserves code examples and finds subsequent actual protocol', () => {
  for (const quoted of ['`' + leaked + '`', '```xml\n' + leaked + '\n```', '~~~xml\n' + leaked + '\n~~~']) {
    assert.equal(isSerializedToolCall('示例：' + quoted), false);
    assert.equal(isSerializedToolCall('示例：' + quoted + '\n继续执行：' + leaked), true);
  }
  assert.equal(isSerializedToolCall('普通 HTML：<div>内容</div>，小于号 <。'), false);
});

test('successful discovery exposes a real tool schema on the next step and turn', async () => {
  const f = await fixture((body, response, index) => {
    const create = body.tools?.find((tool) => tool.function.name === 'sources_create');
    if (index === 1) {
      assert.equal(create, undefined);
      reply(response, { name: 'platform_tool_describe', input: { name: 'sources_create' } });
    } else if (index === 2) {
      assert.ok(create?.function.parameters.properties?.code);
      assert.ok(create?.function.parameters.properties?.name);
      reply(response, { name: 'sources_create', input: sourceInput });
    } else {
      assert.ok(create, 'the discovered tool disappeared on replay');
      reply(response, '已保存。');
    }
  });
  try {
    const first = await f.agent.chat({ message: '创建测试来源。' });
    assert.deepEqual(first.toolExecutions.map((tool) => tool.name), ['platform_tool_describe', 'sources_create']);
    await f.agent.chat({ conversationId: first.conversationId, message: '继续核对。' });
    assert.equal(f.counts().creates, 1);
    assert.equal(f.counts().requests, 4);
  } finally { await f.close(); }
});

test('reading a capability contract exposes its registered group without requiring a catch-all write envelope', async () => {
  const f = await fixture((body, response, index) => {
    if (index === 1) reply(response, { name: 'platform_tool_describe', input: { name: 'tasks_contract' } });
    else if (index === 2) reply(response, { name: 'tasks_contract', input: {} });
    else {
      const save = body.tools?.find((tool) => tool.function.name === 'tasks_save');
      assert.ok(save?.function.parameters.properties?.definition);
      assert.ok(body.tools?.some((tool) => tool.function.name === 'tasks_run'));
      assert.ok(body.tools?.some((tool) => tool.function.name === 'task_runs_get'));
      reply(response, '已读取完整任务契约。');
    }
  });
  try {
    const first = await f.agent.chat({ message: '读取任务契约。' });
    await f.agent.chat({ conversationId: first.conversationId, message: '继续查看。' });
    assert.equal(f.counts().creates, 0);
  } finally { await f.close(); }
});

test('different multi-tool discovery batches keep tools available for the requested write', async () => {
  let writeOffered = false;
  const f = await fixture((body, response, index) => {
    if (index === 1) reply(response, [
      { name: 'platform_tool_describe', input: { name: 'sources_create' } },
      { name: 'sources_list', input: { limit: 1 } },
    ]);
    else if (index === 2 || index === 3) reply(response, [
      { name: 'sources_list', input: { limit: index } },
      { name: 'sources_summary', input: {} },
    ]);
    else if (index === 4) {
      writeOffered = body.tool_choice !== 'none' && Boolean(body.tools?.some((tool) => tool.function.name === 'sources_create'));
      reply(response, writeOffered ? { name: 'sources_create', input: sourceInput } : '工具已不可用。');
    } else reply(response, '已创建。');
  });
  try {
    const result = await f.agent.chat({ message: '完成发现、核对后创建来源。' });
    assert.equal(writeOffered, true, 'three different batches were mistaken for a loop');
    assert.equal(result.message, '已创建。');
    assert.deepEqual(f.counts(), { requests: 5, creates: 1, deletes: 0, lists: 5 });
  } finally { await f.close(); }
});

test('identical multi-tool batches still stop at the loop boundary', async () => {
  let stopped = false;
  const f = await fixture((body, response, index) => {
    if (index <= 3) reply(response, [
      { name: 'sources_list', input: { limit: 2 } },
      { name: 'sources_summary', input: {} },
    ]);
    else { stopped = !body.tools?.length && (body.tool_choice === undefined || body.tool_choice === 'none'); reply(response, '停止重复查询。'); }
  });
  try {
    assert.equal((await f.agent.chat({ message: '查询来源。' })).message, '停止重复查询。');
    assert.equal(stopped, true);
    assert.deepEqual(f.counts(), { requests: 4, creates: 0, deletes: 0, lists: 6 });
  } finally { await f.close(); }
});

function brokenArguments(response: ServerResponse) {
  const base = { id: 'broken-stream', object: 'chat.completion.chunk', model: 'fixture', created: 1 };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const delta of [
    { tool_calls: [{ index: 0, id: 'interrupted-call', type: 'function', function: { name: 'sources_list', arguments: '' } }] },
    { tool_calls: [{ index: 0, function: { arguments: { invalid: 'native arguments must be a string' } } }] },
  ]) response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta }] })}\n\n`);
  response.end('data: [DONE]\n\n');
}

test('a malformed HTTP-200 tool stream retries its current step without replaying a completed write', async () => {
  const f = await fixture((_body, response, index) => {
    if (index === 1) reply(response, { name: 'platform_tool_call', input: { name: 'sources_create', input: sourceInput } });
    else if (index === 2) brokenArguments(response);
    else if (index === 3) reply(response, { name: 'sources_list', input: {} });
    else reply(response, '已创建并核实。');
  });
  try {
    const result = await f.agent.chat({ message: '创建后查询并核实。' });
    assert.equal(result.message, '已创建并核实。');
    assert.deepEqual(f.counts(), { requests: 4, creates: 1, deletes: 0, lists: 1 });
    const record = await f.conversations.get(result.conversationId, 20, 0);
    assert.equal(record?.status, 'completed');
    assert.doesNotMatch(JSON.stringify(record), /interrupted-call/);
  } finally { await f.close(); }
});

test('malformed native streams stop after one retry and retain the completed write as evidence', async () => {
  const f = await fixture((_body, response, index) => {
    if (index === 1) reply(response, { name: 'platform_tool_call', input: { name: 'sources_create', input: sourceInput } });
    else brokenArguments(response);
  });
  try {
    await assert.rejects(f.agent.chat({ message: '创建后查询并核实。' }));
    assert.deepEqual(f.counts(), { requests: 3, creates: 1, deletes: 0, lists: 0 });
    const [summary] = await f.conversations.list({ limit: 10, offset: 0 });
    const record = await f.conversations.get(summary.id, 20, 0);
    assert.equal(record?.status, 'failed');
    assert.match(JSON.stringify(record), new RegExp(sourceId));
  } finally { await f.close(); }
});
