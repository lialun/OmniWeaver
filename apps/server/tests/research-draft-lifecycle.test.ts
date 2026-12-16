import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createResearchService } from '../applications/research/host/lifecycle.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import type { LlmChatRequest } from '../src/ai/llm/client.ts';
import { researchHttp } from '../src/research/http.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';

function gate() {
  let release!: () => void;
  return {
    promise: new Promise<void>((resolve) => (release = resolve)),
    release: () => release(),
  };
}
const settings = {
  enabled: true,
  endpoint: 'https://model.fixture.example',
  model: 'fixture',
  timeoutSeconds: 1,
};
const methods = ['draftTopicPlan', 'draftGuidance'] as const;
function fixture(
  chat: (request: LlmChatRequest) => Promise<string>,
  readSettings = async () => settings,
) {
  return createResearchService({
    store: { list: async () => [] },
    llm: {
      chat: async (request: LlmChatRequest) => ({
        content: await chat(request),
        model: 'fixture',
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
    },
    settings: { getPrivate: readSettings },
    sources: {},
    tools: () => undefined,
    cleanup: async () => {},
  } as unknown as Parameters<typeof createResearchService>[0]);
}
const input = (method: (typeof methods)[number]) =>
  method === 'draftTopicPlan'
    ? { name: 'Example', objective: 'Find original sources' }
    : { messages: [{ role: 'user', content: 'Review discovery direction' }] };
const output = (method: (typeof methods)[number]) =>
  method === 'draftTopicPlan'
    ? '{"reuse":[],"drafts":[]}'
    : '{"reply":"Proposal","draft":null}';
const interrupted = () => new CollectionError('RESEARCH_INTERRUPTED');

for (const method of methods) {
  test(`${method}: HTTP and shared tools forward the caller signal`, async () => {
    const controller = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const service = {
      [method]: async (_input: unknown, signal?: AbortSignal) => {
        seen.push(signal);
        return JSON.parse(output(method));
      },
    };
    const path = method === 'draftTopicPlan' ? 'topic-plan' : 'guidance';
    await researchHttp({
      req: { method: 'POST' } as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL(`http://fixture.example/api/research/${path}`),
      research: service as unknown as ReturnType<typeof createResearchService>,
      signal: controller.signal,
      body: async () => input(method),
      send: () => {},
    });
    const tools = createPlatformTools({
      research: service,
    } as unknown as PlatformServices);
    await tools.invoke(
      method === 'draftTopicPlan'
        ? 'research_topic_plan'
        : 'research_guidance_draft',
      input(method),
      { signal: controller.signal },
    );
    assert.equal(seen.length, 2);
    assert.ok(seen.every((signal) => signal === controller.signal));
  });

  test(`${method}: shutdown cancels and drains the started model and rejects new drafts`, async () => {
    const entered = gate(),
      held = gate();
    let signal: AbortSignal | undefined,
      calls = 0;
    const service = fixture(async (request) => {
      calls++;
      signal = request.signal;
      entered.release();
      await held.promise;
      return output(method);
    });
    const request = service[method](input(method));
    const rejected = assert.rejects(request, { code: 'RESEARCH_INTERRUPTED' });
    await entered.promise;
    let closed = false;
    const closing = service.close().then(() => (closed = true));
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(signal?.aborted, true);
      assert.equal(closed, false);
      await assert.rejects(service[method](input(method)), {
        code: 'RESEARCH_INTERRUPTED',
      });
      assert.equal(calls, 1);
    } finally {
      held.release();
      await closing;
      await rejected;
    }
  });

  test(`${method}: shutdown owns asynchronous model preparation without starting a late model`, async () => {
    const entered = gate(),
      held = gate();
    let calls = 0;
    const service = fixture(
      async () => {
        calls++;
        return output(method);
      },
      async () => {
        entered.release();
        await held.promise;
        return settings;
      },
    );
    const request = service[method](input(method));
    const rejected = assert.rejects(request, { code: 'RESEARCH_INTERRUPTED' });
    await entered.promise;
    let closed = false;
    const closing = service.close().then(() => (closed = true));
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(closed, false);
    } finally {
      held.release();
      await closing;
      await rejected;
    }
    assert.equal(calls, 0);
  });

  test(`${method}: caller cancellation preserves an independent draft`, async () => {
    const entered = gate(),
      held = gate();
    let reads = 0,
      calls = 0;
    const service = fixture(
      async () => {
        calls++;
        return output(method);
      },
      async () => {
        if (++reads === 1) {
          entered.release();
          await held.promise;
        }
        return settings;
      },
    );
    const controller = new AbortController();
    const request = service[method](input(method), controller.signal);
    const rejected = assert.rejects(request, { code: 'RESEARCH_INTERRUPTED' });
    try {
      await entered.promise;
      controller.abort(interrupted());
      await service[method](input(method));
      held.release();
      await rejected;
      assert.equal(calls, 1);
    } finally {
      held.release();
      await service.close();
    }
  });

  test(`${method}: caller cancellation reaches an active model`, async () => {
    const entered = gate(),
      held = gate();
    let signal: AbortSignal | undefined;
    const service = fixture(async (request) => {
      signal = request.signal;
      entered.release();
      await held.promise;
      return output(method);
    });
    const controller = new AbortController();
    const request = service[method](input(method), controller.signal);
    const rejected = assert.rejects(request, { code: 'RESEARCH_INTERRUPTED' });
    try {
      await entered.promise;
      controller.abort(interrupted());
      assert.equal(signal?.aborted, true);
    } finally {
      held.release();
      await rejected;
      await service.close();
    }
  });
}

test('topic plan cancellation cannot trigger a corrective model request', async () => {
  const controller = new AbortController();
  let calls = 0;
  const service = fixture(async () => {
    calls++;
    controller.abort(interrupted());
    return calls === 1 ? 'invalid JSON' : output('draftTopicPlan');
  });
  try {
    await assert.rejects(
      service.draftTopicPlan(input('draftTopicPlan'), controller.signal),
      { code: 'RESEARCH_INTERRUPTED' },
    );
    assert.equal(calls, 1);
  } finally {
    await service.close();
  }
});
