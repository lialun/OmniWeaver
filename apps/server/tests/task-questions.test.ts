import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setup } from './helpers.ts';
import { createTaskQuestionService } from '../src/tasks/questions.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import { createUiAgentService } from '../src/ai/agent.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createLlmClient } from '../src/ai/llm/client.ts';
import { defaultSkillsRoot } from '../src/ai/context.ts';
import { createPlatformTools, type PlatformServices } from '../src/ai/tools/index.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createApiServer, type ApiDependencies } from '../src/http/server.ts';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CollectionError } from '@omniweaver/collector-engine';

async function fixture() {
  const app = await setup();
  const id = randomUUID();
  await app.db.query('INSERT INTO processing_tasks(id,definition) VALUES($1,$2::jsonb)', [id, JSON.stringify({ name: 'Review incoming evidence', nodes: [] })]);
  return { ...app, id, questions: createTaskQuestionService(app.db), conversations: createConversationStore(app.db) };
}
const request = (taskId: string) => ({ taskId, key: 'unknown-format-v1', title: 'Who published this?',
  question: 'This screenshot contains an unfamiliar publisher label. Who does it identify?',
  evidence: 'Observed account label: Example Author. Sender and original speaker may differ.',
  assetIds: ['a'.repeat(64)], context: { materialVersion: 'v1', candidate: null } });

function nativeAgent(h: Awaited<ReturnType<typeof fixture>>) {
  const settings = createLlmSettings(h.settingsStore, createLlmClient());
  const tools = createPlatformTools({
    taskQuestions: h.questions,
  } as PlatformServices);
  return {
    settings,
    create: (extra: Partial<Parameters<typeof createUiAgentService>[0]> = {}) =>
      createUiAgentService({
        settings,
        settingsStore: h.settingsStore,
        conversations: h.conversations,
        taskQuestions: h.questions,
        tools,
        skillsRoot: defaultSkillsRoot,
        ...extra,
      }),
  };
}

test('native question replies persist without a model and retain turn identity and corrections', async () => {
  const h = await fixture();
  try {
    const { question: q } = await h.questions.ask({
      ...request(h.id),
      assetIds: [],
    });
    const agent = nativeAgent(h).create();
    const turnId = randomUUID();
    const input = {
      conversationId: q.conversationId!,
      turnId,
      message: 'Centimetres; api_key=PRIVATE_REPLY_SENTINEL',
    };
    const reply = await agent.chat(input);
    assert.match(reply.message, /已保存/);
    assert.equal(reply.model, '');
    let current = (await h.questions.get(h.id, q.key)).question!;
    assert.equal(current.status, 'replied');
    assert.equal(current.answer?.messageId, turnId);
    assert.equal(current.answer?.text, 'Centimetres; api_key=[redacted]');
    const history = await h.conversations.get(q.conversationId!, 100, 0);
    assert.deepEqual(
      history?.messages.map((message) => message.role),
      ['assistant', 'user', 'assistant'],
    );
    assert.equal(history?.status, 'completed');
    assert.equal(history?.compaction, null);
    assert.doesNotMatch(
      JSON.stringify(history),
      /PRIVATE_REPLY_SENTINEL|"compaction":true/,
    );
    await assert.rejects(agent.chat({ ...input, retry: true }), {
      code: 'CONVERSATION_TURN_RECORDED',
    });
    await assert.rejects(agent.chat({ ...input, message: 'Changed content' }), {
      code: 'CONVERSATION_MESSAGE_CONFLICT',
    });
    await assert.rejects(agent.chat({ ...input, purpose: 'topic' }), {
      code: 'CONVERSATION_MESSAGE_CONFLICT',
    });
    assert.equal(
      (await h.conversations.get(q.conversationId!, 100, 0))?.messages.length,
      3,
    );
    await agent.chat({
      ...input,
      turnId: randomUUID(),
      message: 'Correction: metres for this batch.',
    });
    current = (await h.questions.get(h.id, q.key)).question!;
    assert.equal(current.answer?.text, 'Correction: metres for this batch.');
    assert.equal(
      Number(
        (await h.db.query('SELECT count(*) AS n FROM ai_model_calls')).rows[0]
          .n,
      ),
      0,
    );
  } finally {
    await h.db.close();
  }
});

test('question reply survives optional AI context failure with known-key redaction', async (t) => {
  const h = await fixture();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    throw new Error('No model request is allowed');
  });
  try {
    const { settings, create } = nativeAgent(h);
    const key = 'fixture-only-private-model-key-not-a-real-key';
    await settings.update({
      enabled: true,
      endpoint: 'http://127.0.0.1:1/v1',
      model: 'fixture',
      apiKey: key,
    });
    const { question: q } = await h.questions.ask({
      ...request(h.id),
      assetIds: [],
    });
    const turnId = randomUUID();
    const agent = create({
      skillsRoot: join(tmpdir(), 'missing-question-skills-' + randomUUID()),
    });
    await assert.rejects(
      agent.chat({
        conversationId: q.conversationId!,
        turnId,
        message: `The unit is metres. ${key}`,
      }),
    );
    const stored = (await h.questions.get(h.id, q.key)).question!;
    assert.equal(stored.answer?.messageId, turnId);
    assert.equal(stored.answer?.text, 'The unit is metres. [redacted]');
    assert.doesNotMatch(
      JSON.stringify(await h.conversations.get(q.conversationId!, 100, 0)),
      new RegExp(key),
    );
    assert.equal(requests, 0);
  } finally {
    await h.db.close();
  }
});

test('model-free question capture does not admit ordinary chat, compact commands or cancelled input', async () => {
  const h = await fixture();
  try {
    const agent = nativeAgent(h).create();
    const { question: q } = await h.questions.ask({
      ...request(h.id),
      assetIds: [],
    });
    await assert.rejects(
      agent.chat({ message: 'Ordinary chat', turnId: randomUUID() }),
      { code: 'LLM_NOT_CONFIGURED' },
    );
    const disguised = await h.conversations.create({
      kind: 'internal_chat',
      title: '待确认｜A title is not a question grant',
    });
    await h.conversations.finish(disguised.id, 'completed');
    await assert.rejects(
      agent.chat({
        conversationId: disguised.id,
        turnId: randomUUID(),
        message: 'A displayed title cannot enable model-free capture.',
      }),
      { code: 'LLM_NOT_CONFIGURED' },
    );
    assert.equal(
      (await h.conversations.get(disguised.id, 100, 0))?.messages.length,
      0,
    );
    assert.equal(
      (await h.conversations.get(disguised.id, 100, 0))?.status,
      'completed',
    );
    await assert.rejects(
      agent.chat({
        message: '/compact',
        conversationId: q.conversationId!,
        turnId: randomUUID(),
      }),
      { code: 'LLM_NOT_CONFIGURED' },
    );
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(
      agent.chat(
        {
          message: 'Cancelled answer',
          conversationId: q.conversationId!,
          turnId: randomUUID(),
        },
        abort.signal,
      ),
    );
    assert.equal((await h.questions.get(h.id, q.key)).question?.answer, null);
    assert.equal(
      (await h.conversations.get(q.conversationId!, 100, 0))?.messages.length,
      1,
    );
    assert.equal(
      Number(
        (await h.db.query('SELECT count(*) AS n FROM agent_conversations'))
          .rows[0].n,
      ),
      2,
    );
  } finally {
    await h.db.close();
  }
});

test('native question replies use the existing HTTP UIMessage stream without model setup', async () => {
  const h = await fixture();
  const agent = nativeAgent(h).create();
  const token = 'question-native-fixture-owner-token';
  const server = createApiServer({
    engine: h.engine,
    apiToken: token,
    dependencies: { agent } as ApiDependencies,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { question: q } = await h.questions.ask({
      ...request(h.id),
      assetIds: [],
    });
    const turnId = randomUUID();
    for (const invalid of [
      { message: 17 },
      { message: 'Invalid retry', retry: 'false' },
      { message: '\ud800' },
    ]) {
      const rejected = await fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agent/chat/stream`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            conversationId: q.conversationId!,
            turnId,
            ...invalid,
          }),
        },
      );
      assert.equal(rejected.status, 400);
      assert.equal((await rejected.json()).error, 'INVALID_ARGUMENT');
    }
    assert.equal((await h.questions.get(h.id, q.key)).question?.answer, null);
    const response = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agent/chat/stream`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          conversationId: q.conversationId!,
          turnId,
          message: 'The unit is millimetres.',
        }),
      },
    );
    assert.equal(response.status, 200);
    const stream = await response.text();
    assert.match(stream, /text-delta/);
    assert.match(stream, /已保存/);
    assert.match(stream, /\[DONE\]/);
    assert.equal(
      (await h.questions.get(h.id, q.key)).question?.answer?.messageId,
      turnId,
    );
    assert.equal(
      (await h.conversations.get(q.conversationId!, 100, 0))?.status,
      'completed',
    );
  } finally {
    await server.shutdown();
    await h.db.close();
  }
});

test('question receipt failure holds turn ownership through terminal persistence and retries without another answer', async () => {
  const h = await fixture();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let failReceipt = true;
  const conversations = {
    ...h.conversations,
    upsert: async (...args: Parameters<typeof h.conversations.upsert>) => {
      if (failReceipt) {
        failReceipt = false;
        throw new Error('fixture receipt write failed');
      }
      return h.conversations.upsert(...args);
    },
    finish: async (...args: Parameters<typeof h.conversations.finish>) => {
      if (args[1] === 'failed') {
        entered.resolve();
        await release.promise;
      }
      return h.conversations.finish(...args);
    },
  };
  try {
    const { question: q } = await h.questions.ask({
      ...request(h.id),
      assetIds: [],
    });
    const agent = nativeAgent(h).create({ conversations });
    const input = {
      conversationId: q.conversationId!,
      turnId: randomUUID(),
      message: 'Preserve this owner answer.',
    };
    const pending = assert.rejects(
      agent.chat(input),
      /fixture receipt write failed/,
    );
    try {
      await entered.promise;
      await assert.rejects(
        agent.chat({
          ...input,
          turnId: randomUUID(),
          message: 'Do not displace the pending owner.',
        }),
        { code: 'CONVERSATION_BUSY' },
      );
    } finally {
      release.resolve();
      await pending;
    }
    assert.equal(
      (await h.questions.get(h.id, q.key)).question?.answer?.messageId,
      input.turnId,
    );
    await agent.chat({ ...input, retry: true });
    const stored = await h.conversations.get(q.conversationId!, 100, 0);
    assert.equal(stored?.status, 'completed');
    assert.deepEqual(
      stored?.messages.map((message) => message.role),
      ['assistant', 'user', 'assistant'],
    );
    assert.equal(
      (await h.questions.get(h.id, q.key)).question?.answer?.text,
      input.message,
    );
  } finally {
    release.resolve();
    await h.db.close();
  }
});

test('known missing model profiles allow native answers while private settings failures stay failures', async () => {
  const h = await fixture();
  try {
    const { settings, create } = nativeAgent(h);
    settings.getPrivate = async () => {
      throw new CollectionError('LLM_PROFILE_NOT_FOUND');
    };
    const agent = create();
    const { question: q } = await h.questions.ask({
      ...request(h.id),
      assetIds: [],
    });
    const turnId = randomUUID();
    await agent.chat({
      conversationId: q.conversationId!,
      turnId,
      message: 'The speaker is still unknown.',
    });
    await assert.rejects(
      agent.chat({
        turnId: randomUUID(),
        message: 'Ordinary chat still needs a model.',
      }),
      { code: 'LLM_PROFILE_NOT_FOUND' },
    );
    settings.getPrivate = async () => {
      throw new Error('PRIVATE_SETTINGS_READ_FAILED');
    };
    await assert.rejects(
      agent.chat({
        conversationId: q.conversationId!,
        turnId: randomUUID(),
        message: 'Do not store before private settings are available.',
      }),
      /PRIVATE_SETTINGS_READ_FAILED/,
    );
    const record = await h.conversations.get(q.conversationId!, 100, 0);
    assert.equal(record?.status, 'completed');
    assert.equal(record?.messages.length, 3);
    assert.equal(
      (await h.questions.get(h.id, q.key)).question?.answer?.messageId,
      turnId,
    );
  } finally {
    await h.db.close();
  }
});

test('model-free native receipts use the selected language and redact a known private model key', async () => {
  const h = await fixture();
  try {
    const { settings, create } = nativeAgent(h);
    const key = 'fixture-private-key-without-a-text-label';
    await settings.update({
      endpoint: 'http://127.0.0.1:1/v1',
      model: 'fixture',
      apiKey: key,
    });
    const get = settings.getPrivate.bind(settings);
    settings.getPrivate = async (...args) => ({
      ...(await get(...args)),
      model: '',
    });
    await h.settingsStore.set('ui_language', 'en');
    const { question: q } = await h.questions.ask({
      ...request(h.id),
      assetIds: [],
    });
    const result = await create().chat({
      conversationId: q.conversationId!,
      turnId: randomUUID(),
      message: `This answer contains ${key}.`,
    });
    assert.equal(result.message, 'Your reply has been saved.');
    assert.equal(
      (await h.questions.get(h.id, q.key)).question?.answer?.text,
      'This answer contains [redacted].',
    );
    assert.doesNotMatch(
      JSON.stringify(await h.conversations.get(q.conversationId!, 100, 0)),
      new RegExp(key),
    );
  } finally {
    await h.db.close();
  }
});

for (const phase of ['before native input', 'after captured input'] as const)
  test(`question cancellation respects committed input: ${phase}`, async () => {
    const h = await fixture();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const abort = new AbortController();
    let gate = true;
    const conversations = {
      ...h.conversations,
      finish: async (...args: Parameters<typeof h.conversations.finish>) => {
        await h.conversations.finish(...args);
        if (phase === 'before native input' && args[1] === 'running' && gate) {
          gate = false;
          entered.resolve();
          await release.promise;
        }
      },
    };
    const questions = {
      ...h.questions,
      captureReply: async (
        ...args: Parameters<typeof h.questions.captureReply>
      ) => {
        const result = await h.questions.captureReply(...args);
        if (phase === 'after captured input' && gate) {
          gate = false;
          entered.resolve();
          await release.promise;
        }
        return result;
      },
    };
    try {
      const { question: q } = await h.questions.ask({
        ...request(h.id),
        assetIds: [],
      });
      const agent = nativeAgent(h).create({
        conversations,
        taskQuestions: questions,
      });
      const input = {
        conversationId: q.conversationId!,
        turnId: randomUUID(),
        message: 'This is the original native answer.',
      };
      const pending = assert.rejects(agent.chat(input, abort.signal));
      try {
        await entered.promise;
        abort.abort();
      } finally {
        release.resolve();
        await pending;
      }
      const captured = (await h.questions.get(h.id, q.key)).question?.answer;
      if (phase === 'before native input') {
        assert.equal(captured, null);
        assert.equal(
          (await h.conversations.get(q.conversationId!, 100, 0))?.messages
            .length,
          1,
        );
      } else {
        assert.equal(captured?.messageId, input.turnId);
        const sequence = captured?.sequence;
        await agent.chat({ ...input, retry: true });
        assert.equal(
          (await h.questions.get(h.id, q.key)).question?.answer?.sequence,
          sequence,
        );
        assert.equal(
          (await h.conversations.get(q.conversationId!, 100, 0))?.messages
            .length,
          3,
        );
      }
    } finally {
      release.resolve();
      await h.db.close();
    }
  });

test('newly captured native answers stay verbatim outside automatic historical compaction', async () => {
  const h = await fixture();
  const requests: Array<{ stream?: boolean; messages: unknown[] }> = [];
  let capturedAtSummary = false;
  const marker = 'CURRENT_NATIVE_ANSWER_SENTINEL';
  const incoming = marker + '测'.repeat(18000);
  let taskId = '',
    key = '';
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(
      Buffer.concat(chunks).toString(),
    ) as (typeof requests)[number];
    requests.push(body);
    if (!body.stream)
      capturedAtSummary =
        (await h.questions.get(taskId, key)).question?.answer?.text ===
        incoming;
    const text = body.stream
      ? 'Configured assistant reply.'
      : 'Historical decisions retained.';
    const base = {
      id: 'fixture-question-compaction',
      model: 'fixture',
      created: 1,
    };
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        [
          `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: text } }] })}`,
          `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`,
          'data: [DONE]',
          '',
        ].join('\n\n'),
      );
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: text },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
      );
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { settings, create } = nativeAgent(h);
    await settings.update({
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      model: 'fixture',
      contextTokens: 12000,
    });
    const { question: q } = await h.questions.ask({
      ...request(h.id),
      assetIds: [],
    });
    taskId = q.taskId;
    key = q.key;
    for (const role of ['user', 'assistant'] as const)
      await h.conversations.append(q.conversationId!, role, {
        uiMessage: {
          id: randomUUID(),
          role,
          parts: [
            {
              type: 'text',
              text: 'Historical ' + role + ' ' + 'x'.repeat(30000),
            },
          ],
          metadata: { status: 'completed' },
        },
      });
    const turnId = randomUUID();
    const result = await create().chat({
      conversationId: q.conversationId!,
      turnId,
      message: incoming,
    });
    assert.equal(result.message, 'Configured assistant reply.');
    assert.equal(result.model, 'fixture');
    assert.equal(requests.length, 2);
    assert.equal(Boolean(requests[0].stream), false);
    assert.equal(
      JSON.stringify(requests[0].messages).includes(marker),
      false,
      'automatic history summary must not consume the newly admitted answer',
    );
    assert.equal(JSON.stringify(requests[1].messages).includes(incoming), true);
    assert.equal(capturedAtSummary, true);
    const history = await h.conversations.get(q.conversationId!, 100, 0);
    const user = history?.messages.find(
      (message) =>
        (message.content as { uiMessage?: { id: string } }).uiMessage?.id ===
        turnId,
    );
    assert.ok(user);
    assert.ok(history?.compaction);
    assert.ok(history.compaction.coveredSequence < user.sequence);
    assert.equal(
      (await h.questions.get(h.id, q.key)).question?.answer?.text,
      incoming,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await h.db.close();
  }
});

test('question lookup shares creation key and UUID normalization before checking workflow scope', async () => {
  const h = await fixture();
  try {
    const input = { ...request(h.id), key: '  measurement-unit  ' };
    const { question } = await h.questions.ask(input);
    assert.equal(question.key, 'measurement-unit');
    assert.equal((await h.questions.get(h.id, input.key)).question?.id, question.id);
    assert.equal((await h.questions.get(h.id.toUpperCase(), input.key, { taskId: h.id, id: randomUUID() })).question?.id, question.id);
    assert.equal((await h.questions.list(h.id.toUpperCase(), 10, { taskId: h.id, id: randomUUID() })).items[0]?.id, question.id);
    const tools = createPlatformTools({ taskQuestions: h.questions } as PlatformServices);
    const found = await tools.invoke('task_questions_get', { taskId: h.id, key: input.key }) as { question: { id: string } };
    assert.equal(found.question.id, question.id);
    await assert.rejects(h.questions.get(h.id, ' '.repeat(3)), { code: 'INVALID_ARGUMENT' });
    for (const limit of [0, 1.5, 101, Number.NaN])
      await assert.rejects(h.questions.list(h.id, limit), { code: 'INVALID_ARGUMENT' });
  } finally { await h.db.close(); }
});

test('duplicate workflow questions create one native conversation atomically without model calls', async () => {
  const h = await fixture();
  try {
    const results = await Promise.all([h.questions.ask(request(h.id)), h.questions.ask(request(h.id))]);
    assert.equal(results.filter(r => r.created).length, 1);
    assert.equal(results[0].question.id, results[1].question.id);
    const q = results[0].question;
    assert.equal(q.status, 'pending');
    assert.equal(q.answer, null);
    assert.equal(q.conversationHref, `#chat/${q.conversationId}`);
    const conversation = await h.conversations.get(q.conversationId!,100,0);
    assert.equal(conversation?.status, 'completed');
    assert.equal(conversation?.messages.length, 1);
    assert.match(JSON.stringify(conversation?.messages), /已提取的文字证据/);
    assert.equal((await h.db.query('SELECT count(*)::int AS n FROM ai_model_calls')).rows[0]!.n, 0);
    await assert.rejects(h.questions.ask(request(h.id), {taskId:randomUUID(),id:randomUUID()}), {code:'TASK_RESOURCE_DENIED'});
    await assert.rejects(h.questions.get(h.id, q.key, {taskId:randomUUID(),id:randomUUID()}), {code:'TASK_RESOURCE_DENIED'});
    await assert.rejects(h.questions.list(h.id, 10, {taskId:randomUUID(),id:randomUUID()}), {code:'TASK_RESOURCE_DENIED'});
  } finally { await h.db.close(); }
});

test('only persisted human replies update a question; corrections are ordered and transcript deletion preserves evidence', async () => {
  const h = await fixture();
  try {
    const {question:q} = await h.questions.ask(request(h.id));
    const append = async (role:'user'|'assistant', text:string) => {
      const id = randomUUID();
      await h.conversations.append(q.conversationId!,role,{uiMessage:{id,role,parts:[{type:'text',text}]}});
      return id;
    };
    const invented = await append('assistant','The owner confirmed the author.');
    await assert.rejects(h.questions.captureReply(q.conversationId!, invented), {code:'CONVERSATION_MESSAGE_CONFLICT'});
    const first = await append('user', 'I do not know yet.');
    const firstReply = await h.questions.captureReply(q.conversationId!, first);
    assert.equal(firstReply?.status, 'replied'); // replied never means identity confirmed
    assert.equal(firstReply?.answer?.text, 'I do not know yet.');
    const correction = await append('user', 'The label identifies the forwarding account, not the original speaker.');
    const secondReply = await h.questions.captureReply(q.conversationId!, correction);
    await h.questions.captureReply(q.conversationId!, first);
    assert.deepEqual((await h.questions.get(h.id,q.key)).question?.answer, secondReply?.answer);
    const compact = await append('user','/compact');
    await h.questions.captureReply(q.conversationId!,compact);
    assert.deepEqual((await h.questions.get(h.id,q.key)).question?.answer, secondReply?.answer);
    await h.conversations.delete(q.conversationId!);
    const retained = (await h.questions.ask(request(h.id))).question;
    assert.equal(retained.conversationId, null);
    assert.equal(retained.answer?.messageId, correction);
    assert.equal((await h.db.query('SELECT count(*)::int AS n FROM agent_conversations')).rows[0]!.n, 0);
  } finally { await h.db.close(); }
});

test('native chat records the actual reply before a failing model request; no image bytes are replayed', async () => {
  const h = await fixture();
  const requests: unknown[] = [];
  const server = createServer(async (req,res) => {
    const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'fixture failure',type:'invalid_request_error'}}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try {
    const llm=createLlmClient(), settings=createLlmSettings(h.settingsStore,llm);
    await settings.update({enabled:true,endpoint:`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,model:'fixture',timeoutSeconds:10});
    const tools=createPlatformTools({taskQuestions:h.questions} as PlatformServices);
    const agent=createUiAgentService({settings,settingsStore:h.settingsStore,conversations:h.conversations,taskQuestions:h.questions,tools,skillsRoot:defaultSkillsRoot});
    const {question:q}=await h.questions.ask(request(h.id));
    const turnId=randomUUID();
    await assert.rejects(agent.chat({conversationId:q.conversationId!,turnId,message:'That is only a group name; the speaker is still unknown.'}));
    const stored=(await h.questions.get(h.id,q.key)).question!;
    assert.equal(stored.answer?.messageId,turnId);
    assert.equal(stored.answer?.text,'That is only a group name; the speaker is still unknown.');
    assert.ok(requests.length>0);
    assert.doesNotMatch(JSON.stringify(requests), /image_url|input_image|data:image\//);
    assert.match(JSON.stringify(requests), /Observed account label/);
  } finally { server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await h.db.close(); }
});

test('questions support unrelated missing-data workflows and enforce bounded inputs before persistence', async () => {
  const h=await fixture();
  try {
    const q=await h.questions.ask({taskId:h.id,key:'missing-unit',title:'Confirm measurement unit',question:'Is this measurement in metres or centimetres?',context:{recordId:'measurement-1'}});
    assert.deepEqual(q.question.assetIds,[]);
    assert.equal((await h.questions.list(h.id)).items.length,1);
    await assert.rejects(h.questions.ask({...request(h.id),context:{text:'x'.repeat(70000)}}), {code:'TASK_DATA_LIMIT'});
    assert.equal((await h.questions.list(h.id)).items.length,1);
    await createTaskStore(h.db).delete(h.id, 1);
    assert.equal((await h.questions.list(h.id)).items.length,0);
  } finally { await h.db.close(); }
});

test('declared workflow questions finish normally while waiting and consume a later human reply without AI', async () => {
  const h=await fixture();
  let modelCalls=0;
  const llm={chat:async()=>{modelCalls++;return {content:'unused',model:'fixture'};}};
  const settings=createLlmSettings(h.settingsStore,llm);
  let registry:ReturnType<typeof createPlatformTools>;
  const tasks=createTaskService({store:createTaskStore(h.db),execute:fixtureExecute,llm,settings,tools:()=>registry});
  registry=createPlatformTools({tasks,taskQuestions:h.questions} as PlatformServices);
  const settle=async(id:string)=>{
    for(let i=0;i<1000;i++){const d=await tasks.getRun(id);if(d.run.status!=='running')return d;await new Promise(r=>setTimeout(r,5));}
    throw Error('fixture did not finish');
  };
  try {
    const definition={name:'Wait for unit clarification',enabled:true,intervalSeconds:60,input:{},nodes:[{id:'review',name:'Read actual owner reply',tools:['task_questions_ask','task_questions_get'],code:`import type {TaskContext,Json} from '@omniweaver/task'; export default async function(ctx:TaskContext):Promise<Json>{const q=await ctx.tools.call('task_questions_ask',{taskId:'${h.id}',key:'measurement-unit',title:'Measurement unit',question:'Which unit applies to this measurement?',evidence:'The incoming value is 12; no unit was provided.'}) as {question:{status:string;answer:Json}};return {waiting:q.question.status==='pending',answer:q.question.answer};}`} ]};
    const current=await tasks.get(h.id);
    const saved=await tasks.save(definition,h.id,current.task.revision);
    const first=await tasks.start(h.id,{revision:saved.revision,requestId:randomUUID()});
    const waited=await settle(first.runId);
    assert.equal(waited.run.status,'succeeded');
    assert.equal(waited.run.retryAt,null);
    assert.equal((waited.run.steps[0]?.output as {waiting:boolean}).waiting,true);
    const q=(await h.questions.get(h.id,'measurement-unit')).question!;
    const messageId=randomUUID();
    await h.conversations.append(q.conversationId!,'user',{uiMessage:{id:messageId,role:'user',parts:[{type:'text',text:'Centimetres, for this batch only.'}]}});
    await h.questions.captureReply(q.conversationId!,messageId);
    const next=await tasks.start(h.id,{revision:saved.revision,requestId:randomUUID()});
    const continued=await settle(next.runId);
    assert.equal(continued.run.status,'succeeded');
    const output=continued.run.steps[0]?.output as {waiting:boolean;answer:{text:string}};
    assert.equal(output.waiting,false);
    assert.equal(output.answer.text,'Centimetres, for this batch only.');
    assert.equal(modelCalls,0);
    const foreign=randomUUID();
    await assert.rejects(registry.invoke('task_questions_get',{taskId:foreign,key:'measurement-unit'},{taskRun:{id:first.runId,taskId:h.id,itemIds:[]}}),{code:'TASK_RESOURCE_DENIED'});
  } finally {await tasks.close();await h.db.close();}
});
