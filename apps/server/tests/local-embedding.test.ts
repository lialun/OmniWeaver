import {setup} from './helpers.ts';
import {createLlmSettings,modelUsage} from '../src/ai/llm/settings.ts';
import {createPlatformTools,type PlatformServices} from '../src/ai/tools/index.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createLocalEmbedding,
  localEmbeddingInput,
} from '../src/ai/llm/local-embedding.ts';

test('local embedding uses its fixed private endpoint and releases its single execution slot', async (t) => {
  let resolve!: (response: Response) => void;
  const request = new Promise<Response>((accept) => {
    resolve = accept;
  });
  const outbound = t.mock.method(
    globalThis,
    'fetch',
    (_url: Parameters<typeof fetch>[0], _options?: RequestInit) => request,
  );
  const service = createLocalEmbedding();
  const first = service.embed('测试标题');
  const queued = Array.from({length:15},(_,index) => '排队文本'+index).map((text) =>
    service.embed(text),
  );
  await assert.rejects(service.embed('队列之外'), { code: 'EMBEDDING_BUSY' });
  assert.equal(outbound.mock.callCount(), 1);
  const [url, options] = outbound.mock.calls[0].arguments;
  assert.equal(url, 'http://embedding:8080/v1/embeddings');
  assert.equal(options?.redirect, 'error');
  assert.deepEqual(JSON.parse(String(options?.body)), {
    model: 'bge-small-zh-v1.5-q8-0',
    input: '测试标题',
    encoding_format: 'float',
  });
  const embedding = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0));
  outbound.mock.mockImplementation(async () =>
    Response.json({ data: [{ embedding }] }),
  );
  resolve(Response.json({ data: [{ embedding }] }));
  const result = await first;
  assert.equal((await Promise.all(queued)).length, 15);
  const calls = outbound.mock.callCount();
  result.embedding[0]=2;
  const reused=await service.embed('测试标题');
  assert.equal(outbound.mock.callCount(),calls);
  assert.equal(reused.embedding[0],1);
  assert.equal(reused.inputHash,result.inputHash);
  result.embedding[0]=1;
  assert.match(result.embeddingSpace, /^[0-9a-f]{64}$/);
  assert.deepEqual(result.embedding, embedding);
  outbound.mock.mockImplementation(async () =>
    Response.json({ data: [{ embedding: [1] }] }),
  );
  await assert.rejects(service.embed('第二篇'), {
    code: 'EMBEDDING_UNAVAILABLE',
  });
});

test('embedding tool bounds text before dispatch and maps model rejections to safe errors', async (t) => {
  assert.equal(localEmbeddingInput.safeParse({ text: ' ' }).success, false);
  assert.equal(
    localEmbeddingInput.safeParse({ text: '字'.repeat(1001) }).success,
    false,
  );
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('untrusted details', { status: 400 }),
  );
  await assert.rejects(createLocalEmbedding().embed('测试标题'), {
    code: 'EMBEDDING_INPUT_REJECTED',
  });
});

test('embedding responses stop at a bounded body and leave the slot reusable', async (t) => {
  let chunks = 0;
  let cancelled = false;
  const outbound = t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (++chunks <= 8) controller.enqueue(new Uint8Array(32 * 1024));
            else controller.close();
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
  );
  const service = createLocalEmbedding();
  await assert.rejects(service.embed('Fixture'), {
    code: 'EMBEDDING_UNAVAILABLE',
  });
  assert.equal(
    cancelled,
    true,
    'do not buffer the complete oversized service response',
  );
  assert.ok(
    chunks <= 4,
    'allow at most the quota crossing and one stream-prefetch chunk',
  );
  const embedding = Array.from({ length: 512 }, (_, index) =>
    index === 0 ? 1 : 0,
  );
  outbound.mock.mockImplementation(async () =>
    Response.json({ data: [{ embedding }] }),
  );
  assert.deepEqual((await service.embed('Next fixture')).embedding, embedding);
});

test('model cache identities share routing schemas and track effective request variants without credentials', async () => {
  const app = await setup();
  let inference = 0;
  const settings = createLlmSettings(app.settingsStore, {
    chat: async () => {
      inference++;
      throw Error('Unexpected inference');
    },
  });
  try {
    const first = await settings.manage({
      action: 'save',
      name: 'First',
      endpoint: 'https://model.example/v1',
      model: 'shared-alias',
      headers: JSON.stringify({ 'x-fixture-model-route': 'first' }),
    });
    const second = await settings.manage({
      action: 'save',
      name: 'Second',
      endpoint: 'https://model.example/v1',
      model: 'shared-alias',
      headers: JSON.stringify({ 'x-fixture-model-route': 'second' }),
    });
    await settings.update({ enabled: true });
    const options = {
      engine: app.engine,
      settings: app.settingsStore,
      llmSettings: settings,
      modelCacheSecret: 'private-fixture-cache-secret',
    } as PlatformServices;
    const tools = createPlatformTools(options);
    const schema = tools
      .entries()
      .find((entry) => entry.name === 'settings_model_context')!.inputSchema;
    for (const usage of [
      'a'.repeat(121),
      'a'.repeat(160),
      '',
      'invalid usage',
      'a'.repeat(161),
    ])
      assert.equal(
        schema.safeParse({ modelUsage: usage }).success,
        modelUsage.safeParse(usage).success,
      );
    await settings.manage({ action: 'activate', id: first.savedProfileId });
    const before = (await tools.invoke('settings_model_context', {})) as {
      fingerprint: string;
    };
    assert.deepEqual(
      await createPlatformTools(options).invoke('settings_model_context', {}),
      before,
    );
    await settings.manage({ action: 'activate', id: second.savedProfileId });
    const after = (await tools.invoke('settings_model_context', {})) as {
      fingerprint: string;
    };
    assert.notEqual(before.fingerprint, after.fingerprint);
    assert.doesNotMatch(
      JSON.stringify(after),
      /x-fixture-model-route|model.example|private-fixture-cache-secret/,
    );
    assert.equal(inference, 0);
  } finally {
    await app.db.close();
  }
});
