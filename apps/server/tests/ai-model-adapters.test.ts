import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createLlmClient } from '../src/ai/llm/client.ts';
import { sessionModel } from '../src/ai/llm/provider.ts';
import { modelFetch } from '../src/ai/llm/transport.ts';
import { generateText } from 'ai';
import { modelAdapterTemplate } from '../src/ai/llm/adapters.ts';
import { setup } from './helpers.ts';

const code = `import type {Context, Output} from '@omniweaver/model';
export default async function convert(ctx:Context):Promise<Output>{
  if(ctx.phase==='request'){
    if(ctx.operation==='models')return {path:'catalog',body:null};
    return {path:'answer',body:{query:ctx.body,version:1},headers:{'x-version':'fixture'}};
  }
  if(ctx.phase==='response'){
    const result=ctx.body as {reply:string};
    if(ctx.operation==='models')return {body:{data:[{id:result.reply}]}};
    return {body:{id:'fixture',model:'fiction',choices:[{index:0,message:{role:'assistant',content:result.reply},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:1}}};
  }
  let buffer='';
  for(;;){
    const text=await ctx.read();
    if(text===null)break;
    buffer+=text;
    const parts=buffer.split('\\n');
    buffer=parts.pop()!;
    for(const part of parts)await ctx.emit('data: '+JSON.stringify({choices:[{index:0,delta:{content:part}}]})+'\\n\\n');
  }
  await ctx.emit('data: [DONE]\\n\\n');
  return null;
}`;
const definition = {
  key: 'fiction',
  name: 'Test channel',
  keyHeader: 'x-api-key',
  code,
};
const save = { action: 'save', definition, expectedRevision: null };
const secret = 'fixture-sensitive-key';
const endpoint = 'https://fixture.example/base';
function memory() {
  const data = new Map<string, string>();
  return {
    async get(key: string) {
      return data.get(key);
    },
    async set(key: string, value?: string | null) {
      if (value) data.set(key, value);
      else data.delete(key);
    },
  };
}
test('adapter previews run offline with bounded inputs and reject wrong shapes, dependencies and escaping paths', async () => {
  const settings = createLlmSettings(
    memory(),
    createLlmClient(),
    undefined,
    undefined,
    undefined,
    fixtureExecute,
  );
  const sample = {
    protocol: 'chat-completions',
    operation: 'generate',
    model: 'fiction',
    requestJson: '{"messages":[]}',
    responseText: '{"reply":"OK"}',
  };
  const preview = await settings.validateAdapter({ definition, sample });
  assert.match(JSON.stringify(preview), /answer/);
  assert.match(JSON.stringify(preview), /OK/);
  const catalog = await settings.validateAdapter({
    definition,
    sample: { ...sample, operation: 'models' },
  });
  assert.match(JSON.stringify(catalog), /catalog/);
  const stream = await settings.validateAdapter({
    definition,
    sample: { ...sample, stream: true, responseText: '首行\n后续\n' },
  });
  assert.match(JSON.stringify(stream), /首行.*后续.*DONE/);
  assert.deepEqual((await settings.get()).profiles, []);
  await assert.rejects(
    settings.changeAdapter({
      ...save,
      definition: { ...definition, code: 'export default ()=>123' },
    }),
    /TYPE_ERROR/,
  );
  await assert.rejects(
    settings.changeAdapter({
      ...save,
      definition: { ...definition, code: "import 'fiction-package';" + code },
    }),
    { code: 'LLM_ADAPTER_DEPENDENCIES' },
  );
  for (const path of [
    'https://outside.invalid',
    '//elsewhere',
    '../secret',
    '%2e%2e/other',
    'x/../../outside',
  ]) {
    await assert.rejects(
      settings.validateAdapter({
        definition: {
          ...definition,
          code: code.replace("'answer'", JSON.stringify(path)),
        },
        sample,
      }),
      { code: 'LLM_ADAPTER_INVALID' },
    );
  }
});
test('profile adapter snapshots agree across raw and AI SDK, compare revisions and recover without a working model', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const versions: number[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(String(url), endpoint + '/answer');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('x-api-key'), secret);
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('x-version'), 'fixture');
    assert.equal(init?.redirect, 'manual');
    const request = JSON.parse(String(init?.body));
    assert.ok(request.query.messages.length);
    versions.push(request.version);
    return Response.json({ reply: 'OK' });
  };
  const llm = createLlmClient({ fetch: fetcher });
  const build = () =>
    createLlmSettings(
      app.settingsStore,
      llm,
      undefined,
      undefined,
      undefined,
      async (options) => {
        assert.doesNotMatch(
          JSON.stringify(options.input),
          /fixture-sensitive-key|fixture-sensitive-header/,
        );
        assert.equal(options.connect, undefined);
        assert.equal(options.workspaceId, undefined);
        return fixtureExecute(options);
      },
    );
  const settings = build();
  const first = (await settings.changeAdapter(save)) as { revision: string };
  await assert.rejects(settings.changeAdapter(save), {
    code: 'LLM_ADAPTER_CHANGED',
  });
  const saved = await settings.manage({
    action: 'save',
    endpoint,
    model: 'fiction',
    adapterKey: 'fiction',
    apiKey: secret,
    headers: '{"x-session":"fixture-sensitive-header"}',
  });
  assert.doesNotMatch(JSON.stringify(saved), /sensitive|export default/);
  const old = await build().getPrivate();
  assert.equal(old.modelAdapter?.revision, first.revision);
  const call = async (connection: typeof old) =>
    (
      await llm.chat({
        ...connection,
        messages: [{ role: 'user', content: 'hello' }],
      })
    ).content;
  assert.equal(await call(old), 'OK');
  const sdk = await generateText({
    model: sessionModel(old, 'fixture', fetcher),
    prompt: 'hello',
    maxRetries: 0,
  });
  assert.equal(sdk.text, 'OK');
  const updated = {
    ...save,
    expectedRevision: first.revision,
    definition: { ...definition, code: code.replace('version:1', 'version:2') },
  };
  const writes = await Promise.allSettled([
    settings.changeAdapter(updated),
    settings.changeAdapter(updated),
  ]);
  assert.equal(
    writes.filter((result) => result.status === 'fulfilled').length,
    1,
  );
  const next = await settings.getPrivate();
  await call(old);
  await call(next);
  await assert.rejects(
    settings.changeAdapter({
      action: 'delete',
      key: 'fiction',
      expectedRevision: next.modelAdapter?.revision,
    }),
    { code: 'LLM_ADAPTER_IN_USE' },
  );
  await settings.changeAdapter({
    action: 'rollback',
    key: 'fiction',
    expectedRevision: next.modelAdapter?.revision,
  });
  const restored = await settings.getPrivate();
  await call(restored);
  assert.deepEqual(versions, [1, 1, 1, 2, 1]);
  await settings.manage({
    action: 'save',
    id: saved.savedProfileId,
    adapterKey: null,
  });
  await settings.changeAdapter({
    action: 'delete',
    key: 'fiction',
    expectedRevision: restored.modelAdapter?.revision,
  });
  assert.equal((await settings.getPrivate()).modelAdapter, undefined);
  await assert.rejects(
    settings.manage({
      action: 'save',
      id: saved.savedProfileId,
      adapterKey: 'fiction',
    }),
    { code: 'LLM_ADAPTER_NOT_FOUND' },
  );
});
test('a streaming adapter preserves split Unicode and cancels the upstream when the caller stops reading', async () => {
  const settings = createLlmSettings(
    memory(),
    createLlmClient(),
    undefined,
    undefined,
    undefined,
    fixtureExecute,
  );
  await settings.changeAdapter({
    ...save,
    definition: { ...definition, code: modelAdapterTemplate },
  });
  await settings.manage({
    action: 'save',
    endpoint,
    model: 'fiction',
    adapterKey: 'fiction',
  });
  const cancelled = Promise.withResolvers<void>();
  const bytes = new TextEncoder().encode('data: 流\n\n');
  const response = await modelFetch(
    await settings.getPrivate(),
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.slice(0, 7));
            controller.enqueue(bytes.slice(7));
          },
          cancel() {
            cancelled.resolve();
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  )(endpoint + '/chat/completions', {
    method: 'POST',
    body: '{"stream":true}',
  });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.endsWith('\n\n')) {
    const part = await reader.read();
    assert.ok(!part.done);
    text += decoder.decode(part.value, { stream: true });
  }
  assert.equal(text, 'data: 流\n\n');
  await reader.cancel();
  await cancelled.promise;
});

test('assigned embeddings require opt-in, transform custom wire formats, validate dimensions and fence every new space', async (t) => {
  const settings = createLlmSettings(
    memory(),
    createLlmClient(),
    undefined,
    undefined,
    undefined,
    fixtureExecute,
  );
  const convert = `import type {Context,Output} from '@omniweaver/model';
 export default function(ctx:Context):Output{
   if(ctx.operation!=='embeddings'||ctx.phase==='stream')throw Error('WRONG_OPERATION');
   if(ctx.phase==='request')return {path:'vector',body:{text:(ctx.body as {input:string}).input}};
   return {body:{data:[{embedding:(ctx.body as {features:number[]}).features}]}};
 }`;
  const published = (await settings.changeAdapter({
    ...save,
    definition: { ...definition, code: convert },
  })) as { revision: string };
  const { savedProfileId: profileId } = await settings.manage({
    action: 'save',
    endpoint,
    apiKey: secret,
    adapterKey: 'fiction',
  });
  let features = [1, 0, 2];
  const calls = t.mock.method(
    globalThis,
    'fetch',
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      assert.equal(String(url), endpoint + '/vector');
      assert.equal(new Headers(init?.headers).get('x-api-key'), secret);
      assert.deepEqual(JSON.parse(String(init?.body)), { text: 'example' });
      return Response.json({ features });
    },
  );
  await assert.rejects(settings.embed('example'), {
    code: 'EMBEDDING_UNAVAILABLE',
  });
  assert.equal(calls.mock.callCount(), 0);
  const assignment = {
    profileId,
    model: 'vectors',
    dimensions: 3,
    version: '1',
  };
  await settings.manage({ action: 'embedding', assignment });
  assert.equal((await settings.get()).embedding?.dimensions, 3);
  const before = await settings.embeddingInfo();
  const first = await settings.embed('example');
  assert.equal(first.embeddingSpace, before.embeddingSpace);
  assert.deepEqual(first.embedding, features);
  await assert.rejects(settings.manage({ action: 'delete', id: profileId }), {
    code: 'LLM_PROFILE_IN_USE',
  });
  features = [0, 1];
  await assert.rejects(settings.embed('example'), {
    code: 'EMBEDDING_VECTOR_INVALID',
  });
  await settings.manage({
    action: 'embedding',
    assignment: { ...assignment, version: '2' },
  });
  const after = await settings.embeddingInfo();
  assert.notEqual(before.embeddingSpace, after.embeddingSpace);
  await settings.changeAdapter({
    ...save,
    expectedRevision: published.revision,
    definition: { ...definition, code: convert + '\n// new conversion' },
  });
  assert.notEqual(
    (await settings.embeddingInfo()).embeddingSpace,
    after.embeddingSpace,
  );
  await settings.manage({ action: 'embedding', assignment: null });
  await assert.rejects(settings.embeddingInfo(), {
    code: 'EMBEDDING_UNAVAILABLE',
  });
});

test('a default protocol can be replaced, pinned, bypassed and recovered while stale mutations fail closed', async () => {
  const settings = createLlmSettings(
    memory(),
    createLlmClient(),
    undefined,
    undefined,
    undefined,
    fixtureExecute,
  );
  const { savedProfileId: id } = await settings.manage({
    action: 'save',
    endpoint,
    model: 'fixture',
  });
  const { revision } = (await settings.changeAdapter(save)) as {
    revision: string;
  };
  const operation = {
    action: 'default',
    protocol: 'chat-completions',
    key: 'fiction',
    expectedKey: null,
    expectedRevision: revision,
  };
  await settings.changeAdapter(operation);
  assert.equal((await settings.getPrivate()).modelAdapter?.revision, revision);
  await assert.rejects(settings.changeAdapter(operation), {
    code: 'LLM_ADAPTER_CHANGED',
  });
  await settings.manage({ action: 'save', id, adapterKey: null });
  assert.equal((await settings.getPrivate()).modelAdapter, undefined);
  assert.equal((await settings.get()).profiles[0].adapterKey, null);
  await assert.rejects(
    settings.changeAdapter({
      action: 'delete',
      key: 'fiction',
      expectedRevision: revision,
    }),
    { code: 'LLM_ADAPTER_IN_USE' },
  );
  await settings.manage({ action: 'save', id, adapterKey: '@default' });
  assert.equal((await settings.getPrivate()).modelAdapter?.revision, revision);
  await settings.changeAdapter({
    ...operation,
    key: null,
    expectedKey: 'fiction',
    expectedRevision: null,
  });
  assert.equal((await settings.getPrivate()).modelAdapter, undefined);
  await settings.changeAdapter({
    action: 'delete',
    key: 'fiction',
    expectedRevision: revision,
  });
});

test('independent text, JSON, stream and synthetic image checks only report the capability actually exercised', async () => {
  const { inflateSync } = await import('node:zlib');
  let bad = false;
  const settings = createLlmSettings(memory(), {
    async chat(input) {
      assert.equal(input.model, 'fiction');
      const message = input.messages.at(-1)!;
      const image = message.images?.[0];
      if (image) {
        const png = Buffer.from(image.data, 'base64');
        const data = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
        const color = new Map([
          ['255,0,0', 'red'],
          ['0,255,0', 'green'],
          ['0,0,255', 'blue'],
          ['255,255,255', 'white'],
          ['0,0,0', 'black'],
        ]).get([...data.subarray(1, 4)].join(','));
        return { model: input.model, content: bad ? 'unknown' : color! };
      }
      if (input.responseFormat === 'json_object') {
        assert.match(message.content,/No Markdown, code fences/);
        return {
          model: input.model,
          content: bad
            ? '{}'
            : message.content.slice(message.content.indexOf('{')),
        };
      }
      return { model: input.model, content: 'OK' };
    },
    async stream(input, onEvent) {
      if (!bad) onEvent({ content: 'OK' });
      return { model: input.model, content: 'OK' };
    },
  });
  const draft = { profileId: null, endpoint, model: 'fiction' };
  for (const mode of ['basic', 'stream', 'vision', 'json'])
    assert.equal((await settings.test({ ...draft, mode })).mode, mode);
  bad = true;
  for (const mode of ['stream', 'vision', 'json'])
    await assert.rejects(settings.test({ ...draft, mode }), {
      code: 'LLM_CHANNEL_INCOMPATIBLE',
    });
  assert.equal((await settings.get()).profiles.length, 0);
});

test('header and route adapters can be tested before publication and never need a guest', async () => {
  const draft = {
    key: 'simple',
    name: 'Demo',
    paths: { generate: 'inference', models: 'available', embeddings: 'vector' },
    headers: { 'x-series': 'test', 'x-session': '{conversationId}' },
    keyHeader: 'x-access',
  };
  const visits: string[] = [];
  const llm = createLlmClient({
    fetch: async (url, init) => {
      visits.push(String(url));
      const sent = new Headers(init?.headers);
      assert.equal(sent.get('x-session'), sent.get('session_id'));
      assert.equal(sent.get('x-series'), 'test');
      assert.equal(sent.get('x-access'), secret);
      assert.equal(sent.get('authorization'), null);
      return Response.json({
        model: 'simple',
        choices: [
          {
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'ok' },
          },
        ],
      });
    },
  });
  const settings = createLlmSettings(
    memory(),
    llm,
    undefined,
    undefined,
    undefined,
    async () => {
      throw Error('unexpected guest');
    },
  );
  const id = (
    await settings.manage({
      action: 'save',
      endpoint,
      model: 'fixture',
      apiKey: secret,
    })
  ).savedProfileId!;
  const baseline = await settings.get();
  for (const name of ['x-api-key', 'x-access-token', 'x-auth', 'x-secret']) {
    await assert.rejects(
      settings.validateAdapter({
        definition: { ...draft, headers: { [name]: 'private' } },
      }),
    );
  }
  const preview = (await settings.validateAdapter({
    definition: draft,
    sample: {
      protocol: 'chat-completions',
      operation: 'models',
      model: '',
      requestJson: 'null',
      responseText: '{"data":[]}',
    },
  })) as { hash: string; path: string };
  assert.equal(preview.path, '/available');
  assert.deepEqual(visits, []);
  const probe = await settings.test({
    profileId: id,
    mode: 'basic',
    adapterDraft: draft,
  });
  assert.equal(probe.adapterHash, preview.hash);
  assert.equal(probe.adapterRevision, 'draft');
  assert.deepEqual(await settings.get(), baseline);
  assert.equal((await settings.getPrivate()).modelAdapter, undefined);
  await assert.rejects(
    settings.changeAdapter({
      action: 'save',
      definition: { ...draft, paths: { generate: 'different' } },
      expectedHash: probe.adapterHash,
      expectedRevision: null,
    }),
    { code: 'LLM_ADAPTER_CHANGED' },
  );
  const published = (await settings.changeAdapter({
    action: 'save',
    definition: draft,
    expectedHash: probe.adapterHash,
    expectedRevision: null,
  })) as { revision: string };
  const bind = {
    action: 'save',
    id,
    adapterKey: draft.key,
    expectedAdapterRevision: published.revision,
  };
  await assert.rejects(
    settings.manage({ ...bind, expectedAdapterRevision: null }),
    { code: 'LLM_ADAPTER_CHANGED' },
  );
  assert.equal((await settings.getPrivate()).modelAdapter, undefined);
  await settings.manage(bind);
  const live = await settings.test({ profileId: id, mode: 'basic' });
  assert.equal(live.adapterHash, preview.hash);
  assert.notEqual(live.adapterRevision, 'draft');
  assert.deepEqual(visits, [endpoint + '/inference', endpoint + '/inference']);
  await settings.changeAdapter({
    action: 'save',
    definition: { ...draft, name: 'New revision' },
    expectedRevision: published.revision,
  });
  await assert.rejects(settings.manage({ ...bind, model: 'Not applied' }), {
    code: 'LLM_ADAPTER_CHANGED',
  });
  assert.equal((await settings.getPrivate()).model, 'fixture');
  await assert.rejects(
    settings.test({
      profileId: id,
      mode: 'basic',
      adapterKey: 'simple',
      adapterDraft: draft,
    }),
    { code: 'LLM_ADAPTER_INVALID' },
  );
  for (const paths of [
    { generate: '../escape' },
    { models: 'https://other.invalid' },
    { embeddings: '//escape' },
  ]) {
    await assert.rejects(
      settings.validateAdapter({ definition: { ...draft, paths } }),
    );
  }
});

test('failed live converter probes leave the entire serving profile and previously published code intact', async () => {
  let sent = false;
  const llm = createLlmClient({
    fetch: async () => {
      sent = true;
      return Response.json({ reply: 'fixture' });
    },
  });
  const settings = createLlmSettings(
    memory(),
    llm,
    undefined,
    undefined,
    undefined,
    fixtureExecute,
  );
  await settings.changeAdapter(save);
  await settings.manage({
    action: 'save',
    endpoint,
    model: 'fixture',
    adapterKey: definition.key,
  });
  const before = await settings.adapters(definition.key);
  await assert.rejects(
    settings.test({
      mode: 'basic',
      adapterDraft: {
        ...definition,
        code: "export default ()=>{throw Error('PRIVATE_FIXTURE')}",
      },
    }),
    { code: 'LLM_ADAPTER_INVALID' },
  );
  assert.equal(sent, false);
  assert.deepEqual(await settings.adapters(definition.key), before);
  assert.equal((await settings.test({ mode: 'basic' })).reply, 'fixture');
});

test('a pre-adapter library retains its old header behavior as editable records, never as new-channel dispatch', async () => {
  const store = memory();
  const legacyId = '11111111-1111-4111-8111-111111111111',
    session = 'fixture-session';
  const legacy = {
    id: legacyId,
    name: 'Existing gateway',
    endpoint: 'https://openrouter.ai/api/v1',
    model: 'ordinary',
    apiKey: secret,
    headers: '{"x-protected":"private-header"}',
    useProxy: false,
    protocol: 'chat-completions',
    timeoutSeconds: 60,
    contextTokens: 0,
  };
  const json = JSON.stringify({
    activeProfileId: legacyId,
    profiles: [legacy],
    enabled: true,
    autoRepair: false,
    routing: {
      advancedProfileId: legacyId,
      advancedModel: 'xai/grok-4',
      rules: [],
    },
  });
  await store.set('llm_model_library', json);
  const received: Headers[] = [];
  const client = createLlmClient({
    fetch: async (_url, init) => {
      received.push(new Headers(init?.headers));
      return Response.json({
        model: 'fixture',
        choices: [
          {
            message: { role: 'assistant', content: 'OK' },
            finish_reason: 'stop',
          },
        ],
      });
    },
  });
  const settings = createLlmSettings(store, client);
  const profile = (await settings.get()).profiles[0];
  assert.ok(profile.adapterKey);
  assert.equal(
    await store.get('llm_model_library'),
    json,
    'read must not mutate the document',
  );
  const data = (await settings.adapters(profile.adapterKey)) as {
    definition: { revision: string; headers: Record<string, string> };
  };
  assert.doesNotMatch(
    JSON.stringify(data),
    /fixture-sensitive-key|private-header/,
  );
  assert.equal(data.definition.headers['x-grok-conv-id'], '{conversationId}');
  const call = async (purpose: 'general' | 'advanced') =>
    client.chat({
      ...(await settings.getPrivate(undefined, { purpose })),
      sessionId: session,
      messages: [{ role: 'user', content: 'ok' }],
    });
  await call('general');
  await call('advanced');
  assert.equal(received[0].has('x-grok-conv-id'), false);
  assert.equal(received[1].get('x-grok-conv-id'), session);
  await settings.changeAdapter({
    action: 'save',
    expectedRevision: data.definition.revision,
    definition: {
      name: 'Updated',
      key: profile.adapterKey,
      headers: { 'x-new-session': '{conversationId}' },
    },
  });
  await call('advanced');
  assert.equal(received[2].get('x-new-session'), session);
  assert.equal(received[2].get('x-protected'), 'private-header');
  assert.equal(received[2].has('x-grok-conv-id'), false);
  await settings.manage({ action: 'save', id: legacyId, adapterKey: null });
  await settings.changeAdapter({
    action: 'delete',
    key: profile.adapterKey,
    expectedRevision: (
      (await settings.adapters(profile.adapterKey)) as typeof data
    ).definition.revision,
  });
  assert.equal(
    (await createLlmSettings(store, client).get()).adapters,
    undefined,
  );
  await call('advanced');
  assert.equal(
    received[3].has('x-grok-conv-id'),
    false,
    'bypass survives settings re-read',
  );
  const fresh = createLlmSettings(memory(), client);
  await fresh.manage({
    action: 'save',
    endpoint: legacy.endpoint,
    model: 'xai/grok-4',
  });
  await client.chat({
    ...(await fresh.getPrivate()),
    messages: [{ role: 'user', content: 'ok' }],
  });
  assert.equal(received[4].has('x-grok-conv-id'), false);
});

test('an old key header is converted using only the header name and follows key rotation', async () => {
  const store = memory();
  await store.set('llm_endpoint', 'https://fixture.openai.azure.com/v1');
  await store.set('llm_api_key', secret);
  await store.set('llm_model', 'fixture');
  const received: Headers[] = [];
  const client = createLlmClient({
    fetch: async (_url, init) => {
      received.push(new Headers(init?.headers));
      return Response.json({
        model: 'fixture',
        choices: [
          {
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
      });
    },
  });
  const settings = createLlmSettings(store, client);
  const key = (await settings.get()).adapterKey;
  assert.ok(key);
  const read = JSON.stringify(await settings.adapters(key));
  assert.match(read, /"keyHeader":"api-key"/);
  assert.doesNotMatch(read, /fixture-sensitive-key|host-key/);
  await settings.test({ mode: 'basic' });
  await settings.update({ apiKey: 'rotated-fixture' });
  await settings.test({ mode: 'basic' });
  assert.equal(received[0].get('api-key'), secret);
  assert.equal(received[1].get('api-key'), 'rotated-fixture');
  assert.equal(received[1].has('authorization'), false);
});

test('live model discovery uses the draft catalog route and converts the GET result before publication', async (t) => {
  const upstream = createServer((request, response) => {
    if (request.method !== 'GET' || request.headers['x-api-key'] !== secret) {
      response.writeHead(400).end();
      return;
    }
    response.setHeader('content-type', 'application/json');
    if (request.url === '/base/catalog') response.end('{"reply":"converted"}');
    else if (request.url === '/base/list')
      response.end('{"data":[{"id":"direct"}]}');
    else response.writeHead(404).end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const settings = createLlmSettings(
    memory(),
    createLlmClient(),
    undefined,
    undefined,
    undefined,
    fixtureExecute,
  );
  const base = {
    profileId: null,
    endpoint: 'http://127.0.0.1:' + address.port + '/base',
    apiKey: secret,
  };
  assert.deepEqual(
    await settings.discover({ ...base, adapterDraft: definition }),
    { models: ['converted'] },
  );
  assert.deepEqual(
    await settings.discover({
      ...base,
      adapterDraft: {
        key: 'direct',
        name: 'Direct',
        keyHeader: 'x-api-key',
        paths: { models: 'list' },
      },
    }),
    { models: ['direct'] },
  );
  assert.deepEqual((await settings.get()).profiles, []);
});

test('the JSON probe rejects a correct nonce inside Markdown or extra fields',async()=>{
  const {probeModel}=await import('../src/ai/llm/probes.ts');
  for(const wrap of [(raw:string)=>'```json\n'+raw+'\n```',(raw:string)=>JSON.stringify({...JSON.parse(raw),other:1})]){
    await assert.rejects(probeModel({chat:async request=>({
      model:'fixture',content:wrap(request.messages[0].content.split('\n').at(-1)!)
    })},{model:'fixture',endpoint:'https://fixture.invalid',messages:[]},'json'),{code:'LLM_CHANNEL_INCOMPATIBLE'});
  }
});

test('opt-in JSON adaptation only unwraps whole valid object responses in JSON mode',async()=>{
  const {readFile}=await import('node:fs/promises');
  const {previewModelAdapter}=await import('../src/ai/llm/adapters.ts');
  const code=await readFile(new URL('../../../examples/json-model-adapter.ts.txt',import.meta.url),'utf8');
  const definition={name:'Example',key:'json-mode',code};
  const fenced='```json\n{"value":123}\n```';
  const check=async(content:string,expected:string,options:{format?:string;finish?:string;tools?:boolean}={})=>{
    const message={role:'assistant',content,...(options.tools&&{tool_calls:[{type:'function'}]})};
    const response={choices:[{finish_reason:options.finish??'stop',message}]};
    const trial=await previewModelAdapter(definition,{
      protocol:'chat-completions',operation:'generate',model:'example',requestJson:JSON.stringify({response_format:{type:options.format??'json_object'}}),
      responseText:JSON.stringify(response)
    },fixtureExecute);
    assert.equal(JSON.parse(trial.responseText!).choices[0].message.content,expected);
  };
  await check(fenced,'{"value":123}');
  await check(fenced,fenced,{format:'text'});
  await check(fenced,fenced,{finish:'length'});
  await check(fenced,fenced,{tools:true});
  for(const text of [fenced+'\nExplanation','prefix '+fenced,'```json\n[1]\n```','```json\n{bad}\n```'])
    await check(text,text);
});
