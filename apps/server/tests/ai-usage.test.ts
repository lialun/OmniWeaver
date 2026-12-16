import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { generateText, streamText, tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { embeddedDatabase } from './helpers.ts';
import { createAiUsageService, withUsageRuntime } from '../src/ai/usage.ts';
import { usageTokens, usageFetch } from '../src/ai/llm/usage.ts';
import { createLlmClient } from '../src/ai/llm/client.ts';
import { sessionModel } from '../src/ai/llm/provider.ts';
import { toolProtocolRecovery } from '../src/ai/llm/tool-protocol.ts';
import { wrapLanguageModel } from 'ai';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApiServer, type ApiDependencies } from '../src/http/server.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { setup as platformSetup } from './helpers.ts';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';

async function setup() {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const service = createAiUsageService(db);
  return {
    db,
    service,
    binding: {
      service,
      context: {
        module: 'task' as const,
        phase: 'node',
        operationId: randomUUID(),
      },
    },
  };
}
test('Responses terminal metering is consistent for buffered and streamed replies',async t=>{
  const {db,service,binding}=await setup();
  try{
    for(const status of ['completed','incomplete','failed'] as const) for(const stream of [false,true]) await t.test(`${status} ${stream?'stream':'buffer'}`,async()=>{
      const phase=`terminal_${status}_${stream}`;
      const result={id:'resp_fixture',model:'fixture',status,usage:{input_tokens:10,output_tokens:4},...(status==='incomplete'?{incomplete_details:{reason:'max_output_tokens'}}:{})};
      const fetcher=usageFetch(async()=>new Response(stream?'data: '+JSON.stringify({type:`response.${status}`,response:result})+'\n\n':JSON.stringify(result),{headers:{'content-type':stream?'text/event-stream':'application/json'}}),{...binding,context:{...binding.context,phase}},'responses',1024*1024);
      await (await fetcher('https://fixture.example',{method:'POST',body:JSON.stringify({model:'fixture',stream,input:[]})})).text();
      const call=(await service.list({})).calls.find(call=>call.phase===phase)!;
      assert.equal(call.status,status==='failed'?'failed':'succeeded');
      assert.equal(call.output_tokens,4);
      assert.equal(call.finish_reason,status==='incomplete'?'max_output_tokens':status);
    });
  }finally{await db.close();}
});

const completion = (usage: unknown, content = 'OK') =>
  Response.json({
    id: 'request-fixture',
    model: 'fixture',
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content },
      },
    ],
    usage,
  });
const tokens = {
  prompt_tokens: 100,
  completion_tokens: 20,
  prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 },
  completion_tokens_details: { reasoning_tokens: 5 },
};

test('raw usage preserves missing fields, zero, cache buckets and invalid counters', () => {
  assert.deepEqual(usageTokens(tokens, 'chat-completions'), {
    input: 100,
    output: 20,
    reportedTotal: null,
    cacheRead: 80,
    cacheWrite: 10,
    uncached: 10,
    reasoning: 5,
    text: 15,
    details: {
      'input.cached_tokens': 80,
      'input.cache_write_tokens': 10,
      'output.reasoning_tokens': 5,
    },
  });
  assert.equal(
    usageTokens({ prompt_tokens: 0, completion_tokens: 0 }, 'chat-completions')
      .cacheRead,
    null,
  );
  assert.equal(
    usageTokens(
      { prompt_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } },
      'chat-completions',
    ).cacheRead,
    0,
  );
  assert.equal(
    usageTokens(
      { prompt_tokens: 1, prompt_tokens_details: { cached_tokens: 10 } },
      'chat-completions',
    ).cacheRead,
    null,
  );
  assert.equal(
    usageTokens(
      {
        prompt_tokens: 10,
        prompt_cache_hit_tokens: 5,
        prompt_cache_miss_tokens: 5,
      },
      'chat-completions',
    ).uncached,
    5,
  );
  assert.equal(
    usageTokens(
      {
        input_tokens: 100,
        output_tokens: 20,
        input_tokens_details: { cached_tokens: 80 },
      },
      'responses',
    ).cacheRead,
    80,
  );
});

test('physical raw requests count network retries, preserve lineage and never persist prompt/credential text', async () => {
  const { db, service, binding } = await setup();
  try {
    let sent = 0;
    const client = createLlmClient({
      fetch: async () => {
        if (++sent === 1)
          throw new TypeError('secret exception', {
            cause: { code: 'ECONNRESET' },
          });
        return completion(tokens);
      },
    });
    await withUsageRuntime({ parentOperationId: 'root-operation' }, () =>
      client.chat({
        endpoint: 'https://fixture.example/v1',
        model: 'fixture',
        apiKey: 'secret-key',
        telemetry: binding,
        messages: [{ role: 'user', content: 'sensitive-prompt' }],
      }),
    );
    const result = await service.list({});
    assert.equal(result.total, 2);
    const attempts = [...result.calls].sort(
      (a, b) => Number(a.attempt) - Number(b.attempt),
    );
    assert.equal(attempts[0].reason, 'initial');
    assert.equal(attempts[1].reason, 'network_retry');
    assert.equal(attempts[0].logical_call_id, attempts[1].logical_call_id);
    assert.equal(attempts[0].status, 'failed');
    assert.equal(attempts[0].input_tokens, null);
    assert.equal(attempts[1].input_tokens, 100);
    assert.equal(JSON.stringify(result).includes('sensitive-prompt'), false);
    assert.equal(JSON.stringify(result).includes('secret-key'), false);
    assert.equal(JSON.stringify(result).includes('secret exception'), false);
    assert.equal(
      (await service.list({ operationId: 'root-operation' })).total,
      2,
    );
    const summary = await service.summary({});
    assert.equal(summary.totals.requests, 2);
    assert.equal(summary.totals.input_tokens, 100);
    assert.equal(summary.totals.cache_input_tokens, 100);
    assert.equal(summary.totals.unknown_requests, 1);
    assert.equal(summary.totals.extra_tokens, 120);
  } finally {
    await db.close();
  }
});

test('SDK multiple steps and Responses are each counted once; zero defaults do not fabricate cache reports', async () => {
  const { db, service, binding } = await setup();
  try {
    const model = sessionModel(
      {
        endpoint: 'https://fixture.example/v1',
        model: 'fixture',
        telemetry: binding,
      },
      'session',
      async () => completion({ prompt_tokens: 10, completion_tokens: 2 }),
    );
    await generateText({ model, prompt: 'first' });
    await generateText({ model, prompt: 'first' });
    const client = createLlmClient({
      fetch: async () =>
        Response.json({
          id: 'resp-fixture',
          model: 'fixture',
          status: 'completed',
          output: [
            {
              type: 'message',
              id: 'msg-fixture',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'OK', annotations: [] }],
            },
          ],
          usage: {
            input_tokens: 100,
            output_tokens: 10,
            input_tokens_details: { cached_tokens: 50, cache_write_tokens: 25 },
            output_tokens_details: { reasoning_tokens: 5 },
          },
        }),
    });
    await client.chat({
      endpoint: 'https://fixture.example/v1',
      model: 'fixture',
      protocol: 'responses',
      telemetry: binding,
      messages: [{ role: 'user', content: 'go' }],
    });
    const result = await service.list({});
    assert.equal(result.total, 3);
    assert.equal(result.calls.filter((r) => r.reason === 'initial').length, 3);
    assert.equal(
      result.calls.filter((r) => r.cache_read_tokens === null).length,
      2,
    );
    const summary = await service.summary({});
    assert.equal(summary.totals.cache_known_requests, 1);
    assert.equal(summary.totals.cache_input_tokens, 100);
    assert.equal(summary.totals.input_tokens, 120);
    assert.equal(summary.totals.output_tokens, 14);
    assert.equal(summary.totals.reasoning_tokens, 5);
  } finally {
    await db.close();
  }
});

test('stream usage survives an upstream interruption and caller cancellation; CRLF and split frames are decoded', async () => {
  const { db, service, binding } = await setup();
  try {
    const encoder = new TextEncoder();
    let step = 0;
    const fetcher = usageFetch(
      async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              if (step++ === 0)
                controller.enqueue(
                  encoder.encode(
                    'data: {"choices":[{"delta":{"content":"ok"}}]}\r\n\r\n',
                  ),
                );
              else if (step === 2)
                controller.enqueue(
                  encoder.encode(
                    'data: {"usage":{"prompt_tokens":10,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":0}}}\r\n\r\n',
                  ),
                );
              else controller.error(new Error('private upstream failure'));
            },
          }),
        ),
      binding,
      'chat-completions',
      1024 * 1024,
    );
    const response = await fetcher('https://fixture.example', {
      method: 'POST',
      body: JSON.stringify({ model: 'fixture', stream: true, messages: [] }),
    });
    await assert.rejects(() => response.text());
    const calls = await service.list({});
    assert.equal(calls.calls[0].status, 'failed');
    assert.equal(calls.calls[0].input_tokens, 10);
    assert.equal(calls.calls[0].cache_read_tokens, 0);
    const streaming = usageFetch(
      async () =>
        new Response(
          new ReadableStream({
            pull(c) {
              c.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
                ),
              );
            },
          }),
        ),
      binding,
      'chat-completions',
      1024 * 1024,
    );
    const res = await streaming('https://fixture.example', {
      method: 'POST',
      body: '{"model":"fixture","stream":true}',
    });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    assert.equal((await service.list({ status: 'aborted' })).total, 1);
  } finally {
    await db.close();
  }
});

test('weighted cache denominators, filtering, pagination, validation and restart recovery', async () => {
  const { db, service, binding } = await setup();
  try {
    for (const [input, cached] of [
      [100, 100],
      [900, 0],
      [10000, null],
    ]) {
      const handle = await service.start(binding.context, {
        model: 'fixture',
        protocol: 'chat-completions',
        diagnostics: {},
        attempt: 1,
        logicalCallId: randomUUID(),
      });
      await handle.finish({
        status: 'succeeded',
        tokens: usageTokens(
          {
            prompt_tokens: input,
            completion_tokens: 10,
            ...(cached !== null && {
              prompt_tokens_details: { cached_tokens: cached },
            }),
          },
          'chat-completions',
        ),
      });
    }
    const partial = await service.start(binding.context, {
      model: 'fixture',
      protocol: 'chat-completions',
      diagnostics: {},
      attempt: 1,
      logicalCallId: randomUUID(),
    });
    await partial.finish({
      status: 'succeeded',
      tokens: usageTokens(
        { completion_tokens: 10, prompt_tokens_details: { cached_tokens: 80 } },
        'chat-completions',
      ),
    });
    const summary = await service.summary({
      groupBy: 'module',
      bucket: 'hour',
    });
    assert.equal(summary.totals.cache_input_tokens, 1000);
    assert.equal(summary.totals.cache_read_tokens, 180);
    assert.equal(summary.totals.cache_hit_tokens, 100);
    assert.equal(summary.totals.cache_reported_requests, 3);
    assert.equal(summary.totals.cache_known_requests, 2);
    assert.equal(summary.totals.cache_hit_requests, 1);
    assert.equal(summary.groups.length, 1);
    assert.ok(summary.trend.length);
    assert.equal((await service.list({ module: 'chat' })).total, 0);
    assert.equal((await service.list({ limit: 1, offset: 1 })).calls.length, 1);
    await assert.rejects(() =>
      service.summary({ from: '2020-01-01T00:00:00Z' }),
    );
    await assert.rejects(() =>
      service.summary({ timezone: "x';DROP TABLE ai_model_calls;--" }),
    );
    await service.start(binding.context, {
      model: 'fixture',
      protocol: 'chat-completions',
      diagnostics: {},
      attempt: 1,
      logicalCallId: randomUUID(),
    });
    await service.recover();
    assert.equal((await service.list({ status: 'interrupted' })).total, 1);
  } finally {
    await db.close();
  }
});

test('ledger write failures prevent new unrecorded model calls and do not replay charged calls', async () => {
  const { db, service, binding } = await setup();
  try {
    let calls = 0;
    const realQuery = db.query;
    db.query = async () => {
      throw new Error('sensitive database detail');
    };
    const client = createLlmClient({
      fetch: async () => {
        calls++;
        return completion(tokens);
      },
    });
    const request = {
      endpoint: 'https://fixture.example/v1',
      model: 'fixture',
      telemetry: binding,
      messages: [{ role: 'user' as const, content: 'go' }],
    };
    await assert.rejects(() => client.chat(request), {
      code: 'AI_USAGE_WRITE_FAILED',
    });
    assert.equal(calls, 0);
    db.query = async (sql, params) => {
      if (sql.startsWith('UPDATE ai_model_calls')) throw new Error('private');
      return realQuery(sql, params);
    };
    await assert.rejects(() => client.chat(request), {
      code: 'AI_USAGE_WRITE_FAILED',
    });
    assert.equal(calls, 1);
    db.query = realQuery;
    assert.equal((await service.list({ status: 'running' })).total, 1);
  } finally {
    await db.close();
  }
});

test('a failed terminal ledger write stays unconfirmed instead of becoming a transport failure',async()=>{
  const {db,service,binding}=await setup();const query=db.query;let writes=0;
  db.query=async(sql,params)=>{if(sql.startsWith('UPDATE ai_model_calls')&&++writes===1)throw Error('Fixture terminal write failure');return query(sql,params);};
  try{
    const fetcher=usageFetch(async()=>completion({prompt_tokens:10,completion_tokens:4}),binding,'chat-completions',1024*1024);
    const response=await fetcher('https://fixture.example',{method:'POST',body:JSON.stringify({model:'fixture',messages:[]})});
    await assert.rejects(response.text(),{code:'AI_USAGE_WRITE_FAILED'});
    const calls=await service.list({});
    assert.equal(calls.calls[0]!.status,'running','a bookkeeping failure cannot rewrite a valid upstream reply as failed transport');
    assert.equal(writes,1,'terminal delivery must not retry with a different outcome');
  }finally{await db.close();}
});

test('native tool corrections remain separate charges while the SDK takes multiple steps', async () => {
  const { db, service, binding } = await setup();
  try {
    let calls = 0;
    const encoder = new TextEncoder();
    const fetcher: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      calls++;
      const message =
        calls === 1
          ? {
              role: 'assistant',
              content:
                '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="probe"></｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>',
            }
          : calls === 2
            ? {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call-probe',
                    type: 'function',
                    function: { name: 'probe', arguments: '{}' },
                  },
                ],
              }
            : { role: 'assistant', content: 'finished' };
      if (body.stream) {
        const frames = [
          {
            id: 'r',
            created: 1,
            model: 'fixture',
            choices: [
              {
                index: 0,
                delta: { content: message.content },
                finish_reason: 'stop',
              },
            ],
            usage: tokens,
          },
        ];
        return new Response(
          new ReadableStream({
            start(c) {
              for (const frame of frames)
                c.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
              c.enqueue(encoder.encode('data: [DONE]\n\n'));
              c.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return Response.json({
        id: 'r',
        created: 1,
        model: 'fixture',
        choices: [
          {
            index: 0,
            message,
            finish_reason: calls === 2 ? 'tool_calls' : 'stop',
          },
        ],
        usage: tokens,
      });
    };
    const base = sessionModel(
      {
        endpoint: 'https://fixture.example/v1',
        model: 'fixture',
        telemetry: binding,
      },
      'session',
      fetcher,
    );
    const model = wrapLanguageModel({
      model: base,
      middleware: toolProtocolRecovery(() => {}),
    });
    const response = streamText({
      model,
      messages: [{ role: 'user', content: 'probe' }],
      tools: {
        probe: tool({
          inputSchema: z.object({}),
          execute: async () => ({ ok: true }),
        }),
      },
      stopWhen: stepCountIs(3),
      prepareStep: () => {
        Object.assign(binding.context, { logicalCallId: randomUUID() });
        return {};
      },
      maxRetries: 0,
    });
    assert.equal(await response.text, 'finished');
    const records = await service.list({});
    assert.equal(records.total, 3);
    assert.equal(
      records.calls.filter((c) => c.reason === 'protocol_correction').length,
      1,
    );
    assert.equal((await service.summary({})).totals.total_tokens, 360);
  } finally {
    await db.close();
  }
});

test('usage queries share authenticated HTTP and MCP validation', async () => {
  const app = await platformSetup();
  const service = createAiUsageService(app.db);
  const tools = createPlatformTools({
    aiUsage: service,
  } as unknown as PlatformServices);
  const server = createApiServer({
    engine: app.engine,
    apiToken: 'test-only-token-not-for-real-deployment',
    onError: () => {},
    dependencies: { aiUsage: service } as ApiDependencies,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${origin}/api/ai/usage/summary`)).status, 401);
    const headers = {
      authorization: 'Bearer test-only-token-not-for-real-deployment',
    };
    const res = await fetch(`${origin}/api/ai/usage/summary`, { headers });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).totals.requests, 0);
    assert.equal(
      (await fetch(`${origin}/api/ai/usage/calls?limit=999`, { headers }))
        .status,
      400,
    );
    assert.equal(
      (
        (await tools.invoke('ai_usage_summary', {})) as {
          totals: { requests: number };
        }
      ).totals.requests,
      0,
    );
    await assert.rejects(() => tools.invoke('ai_usage_calls', { limit: 999 }), {
      code: 'INVALID_ARGUMENT',
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('processing task AI calls carry the real run, node, iteration and triggering operation', async () => {
  const app = await platformSetup();
  const usage = createAiUsageService(app.db);
  const llm = createLlmClient({ fetch: async () => completion(tokens) });
  const settings = createLlmSettings(app.settingsStore, llm, undefined, usage);
  await settings.update({
    enabled: true,
    endpoint: 'https://fixture.example/v1',
    model: 'fixture',
  });
  const tools = createPlatformTools({} as PlatformServices);
  const tasks = createTaskService({
    store: createTaskStore(app.db),
    settings,
    llm,
    tools: () => tools,
    execute: fixtureExecute,
  });
  try {
    const saved = await tasks.save({
      name: 'Iterate fixture',
      nodes: [
        {
          id: 'review',
          name: 'Review',
          dependsOn: [],
          forEach: {
            source: { source: 'input' },
            maxItems: 5,
            onError: 'stop',
          },
          code: "import type { TaskContext, Json } from '@omniweaver/task'; export default async function(ctx:TaskContext):Promise<Json>{ return ctx.ai.run('Review fixture',{useTools:false}); }",
        },
      ],
    });
    const start = await withUsageRuntime(
      { parentOperationId: 'chat-turn-fixture' },
      () =>
        tasks.start(saved.taskId, {
          revision: 1,
          requestId: randomUUID(),
          input: ['one', 'two'],
        }),
    );
    let done = false;
    for (let i = 0; i < 1000; i++) {
      const result = await tasks.getRun(start.runId);
      if (result.run.status !== 'running') {
        assert.equal(result.run.status, 'succeeded');
        done = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(done, true);
    const ledger = await usage.list({
      module: 'task',
      operationId: 'chat-turn-fixture',
    });
    assert.equal(ledger.total, 2);
    const contexts = ledger.calls.map(
      (call) =>
        call.context as { runId: string; nodeId: string; itemIndex: number },
    );
    assert.deepEqual(contexts.map((c) => c.itemIndex).sort(), [0, 1]);
    assert.ok(
      contexts.every((c) => c.runId === start.runId && c.nodeId === 'review'),
    );
  } finally {
    await tasks.close();
    await app.db.close();
  }
});

test('SDK retries use an explicit call identity; identical normal calls are not retries', async () => {
  const { db, service, binding } = await setup();
  try {
    let sent = 0;
    Object.assign(binding.context, { logicalCallId: randomUUID() });
    const model = sessionModel(
      {
        endpoint: 'https://fixture.example/v1',
        model: 'fixture',
        reasoningEffort: 'none',
        telemetry: binding,
      },
      'session',
      async () => {
        if (++sent === 1)
          return Response.json(
            { error: { message: 'retry later' } },
            { status: 503 },
          );
        return completion(tokens);
      },
    );
    await generateText({ model, prompt: 'identical', maxRetries: 1 });
    Object.assign(binding.context, { logicalCallId: randomUUID() });
    await generateText({ model, prompt: 'identical', maxRetries: 0 });
    const calls = await service.list({});
    assert.equal(calls.total, 3);
    assert.equal(calls.calls.filter((c) => c.reason === 'sdk_retry').length, 1);
    assert.equal(calls.calls.filter((c) => c.reason === 'initial').length, 2);
    assert.equal(new Set(calls.calls.map((c) => c.logical_call_id)).size, 2);
  } finally {
    await db.close();
  }
});

test('usage breakdown resolves task and node names from run snapshots and supports investigation filters', async () => {
  const { db, service, binding } = await setup();
  const taskId = randomUUID(),
    runId = randomUUID();
  try {
    await db.query(
      'INSERT INTO processing_tasks(id,definition) VALUES($1,$2::jsonb)',
      [
        taskId,
        JSON.stringify({
          name: 'Renamed workflow',
          nodes: [{ id: 'translate', name: 'New node name' }],
        }),
      ],
    );
    await db.query(
      "INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,status,input,steps) VALUES($1,$2,1,$3::jsonb,$4,'manual','succeeded','{}','[]')",
      [
        runId,
        taskId,
        JSON.stringify({
          name: 'Original translation',
          nodes: [{ id: 'translate', name: 'Translate article' }],
        }),
        randomUUID(),
      ],
    );
    const context = { ...binding.context, taskId, runId, nodeId: 'translate' };
    const first = await service.start(context, {
      model: 'fixture',
      protocol: 'chat-completions',
      diagnostics: {},
      attempt: 1,
      logicalCallId: randomUUID(),
    });
    await first.finish({
      status: 'succeeded',
      tokens: usageTokens(tokens, 'chat-completions'),
    });
    const retry = await service.start(
      { ...context, reason: 'network_retry' },
      {
        model: 'fixture',
        protocol: 'chat-completions',
        diagnostics: {},
        attempt: 1,
        logicalCallId: randomUUID(),
      },
    );
    await retry.finish({
      status: 'failed',
      tokens: usageTokens(undefined, 'chat-completions'),
    });
    const task = await service.summary({ module: 'task', groupBy: 'task' });
    assert.equal(task.groups[0].key, taskId);
    assert.equal(task.groups[0].label, 'Original translation');
    assert.equal(task.groupCount, 1);
    assert.deepEqual(task.models, ['fixture']);
    assert.equal(task.totals.requests, 2);
    assert.equal(task.totals.unknown_requests, 1);
    const node = await service.summary({ taskId, groupBy: 'node' });
    assert.equal(node.groups[0].label, 'Translate article');
    assert.equal(
      (
        await service.list({
          nodeId: 'translate',
          extra: 'only',
          usage: 'missing',
        })
      ).total,
      1,
    );
    assert.equal((await service.list({ cache: 'hit' })).total, 1);
    assert.equal((await service.list({ cache: 'miss' })).total, 0);
    assert.equal((await service.list({ cache: 'unreported' })).total, 1);
    assert.equal((await service.list({ usage: 'complete' })).total, 1);
    assert.equal((await service.list({ usage: 'partial' })).total, 0);
    assert.equal((await service.list({ sourceId: 'unassigned' })).total, 2);
    assert.equal(
      (await service.summary({ groupBy: 'source' })).groups[0].key,
      'unassigned',
    );
    await db.query('DELETE FROM processing_tasks WHERE id=$1', [taskId]);
    assert.equal(
      (await service.summary({ groupBy: 'task' })).groups[0].label,
      '',
    );
    assert.equal((await service.list({ taskId })).total, 2);
  } finally {
    await db.close();
  }
});

test('metering distinguishes successful usage gaps from rejected, interrupted and pending requests', async () => {
  const { db, service, binding } = await setup();
  try {
    const finish = async (
      status: 'succeeded' | 'failed' | 'aborted',
      usage: unknown,
      errorCode?: string,
    ) => {
      const handle = await service.start(binding.context, {
        model: 'fixture',
        protocol: 'chat-completions',
        logicalCallId: randomUUID(),
        attempt: 1,
        diagnostics: {},
      });
      await handle.finish({
        status,
        tokens: usageTokens(usage, 'chat-completions'),
        errorCode,
      });
    };
    await finish('succeeded', tokens);
    await finish('succeeded', { prompt_tokens: 10 });
    await finish('failed', undefined, 'HTTP_429');
    await finish('failed', tokens, 'HTTP_500');
    await finish('aborted', undefined, 'REQUEST_ABORTED');
    await service.start(binding.context, {
      model: 'fixture',
      protocol: 'chat-completions',
      logicalCallId: randomUUID(),
      attempt: 1,
      diagnostics: {},
    });
    const { totals, groups } = await service.summary({});
    for (const m of [totals, groups[0]]) {
      assert.equal(m.requests, 6);
      assert.equal(m.succeeded, 2);
      assert.equal(m.succeeded_complete_requests, 1);
      assert.equal(m.succeeded_unknown_requests, 1);
      assert.equal(m.unmetered_failed_requests, 1);
      assert.equal(m.unmetered_rate_limited_requests, 1);
      assert.equal(m.unmetered_interrupted_requests, 1);
      assert.equal(m.unmetered_running_requests, 1);
      assert.equal(m.input_tokens, 210);
      assert.equal(m.output_tokens, 40);
    }
    const missing = await service.list({ usage: 'missing' });
    assert.equal(missing.total, 3);
    assert(
      missing.calls.every(
        (c) => c.input_tokens === null && c.output_tokens === null,
      ),
    );
  } finally {
    await db.close();
  }
});
