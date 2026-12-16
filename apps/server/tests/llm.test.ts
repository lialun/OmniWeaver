import { createRepairService } from './repair-fixture.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { createApiServer } from '../src/http/server.ts';
import { createLlmClient, llmContinuation } from '../src/ai/llm/client.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createRepairStore } from '../src/persistence/repair-store.ts';
import { setup } from './helpers.ts';

const token = 'test-only-token-not-for-real-deployment';

test('both model protocols serialize ordered host-resolved images without internal fields', async () => {
  for (const protocol of ['chat-completions', 'responses'] as const) {
    let body: Record<string, unknown> = {};
    const client = createLlmClient({
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json(
          protocol === 'responses'
            ? {
                id: 'resp_images',
                model: 'fixture',
                output: [
                  {
                    type: 'message',
                    id: 'msg_images',
                    role: 'assistant',
                    content: [
                      { type: 'output_text', text: 'read', annotations: [] },
                    ],
                  },
                ],
                usage: { input_tokens: 1, output_tokens: 1 },
              }
            : { choices: [{ message: { content: 'read' } }], model: 'fixture' },
        );
      },
    });
    const images = [
      { data: 'YWJj', mimeType: 'image/png' },
      { data: 'ZGVm', mimeType: 'image/jpeg' },
    ];
    const response = await client.chat({
      endpoint: 'https://model.example/v1',
      model: 'fixture',
      protocol,
      messages: [{ role: 'user', content: 'Compare both', images }],
    });
    assert.equal(response.content, 'read');
    assert.equal(JSON.stringify(body).includes('mimeType'), false);
    if (protocol === 'chat-completions') {
      const messages = body.messages as Array<{ content: unknown }>;
      assert.deepEqual(messages[0]!.content, [
        { type: 'text', text: 'Compare both' },
        ...images.map((image) => ({
          type: 'image_url',
          image_url: { url: `data:${image.mimeType};base64,${image.data}` },
        })),
      ]);
    } else {
      const input = body.input as Array<{ content: unknown }>;
      assert.deepEqual(input[0]!.content, [
        { type: 'input_text', text: 'Compare both' },
        ...images.map((image) => ({
          type: 'input_image',
          image_url: `data:${image.mimeType};base64,${image.data}`,
        })),
      ]);
    }
  }
});

test('buffered model transport retries one interrupted generation without replaying completed tool messages', async () => {
  const bodies: string[] = [];
  const sessions: Array<string | null> = [];
  const client = createLlmClient({
    fetch: async (_url, init) => {
      bodies.push(String(init?.body));
      sessions.push(new Headers(init?.headers).get('x-conversation'));
      if (bodies.length === 1)
        throw new TypeError('connection interrupted', {
          cause: { code: 'ECONNRESET' },
        });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'continued' } }],
          model: 'fixture',
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    },
  });
  const result = await client.chat({
    endpoint: 'https://model.example/v1',
    model: 'fixture',
    timeoutMs: 1000,
    headers: '{"x-conversation":"{conversationId}"}',
    messages: [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'already-written',
            type: 'function',
            function: { name: 'write', arguments: '{}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'already-written',
        content: '{"committed":true}',
      },
    ],
  });
  assert.equal(result.content, 'continued');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.ok(sessions[0]);
  assert.equal(sessions[0], sessions[1]);
});

test('model transport retries are bounded and preserve cancellation and safe errors', async () => {
  let calls = 0;
  const controller = new AbortController();
  const client = createLlmClient({
    fetch: async () => {
      calls++;
      throw new Error('private credentials and upstream response');
    },
  });
  await assert.rejects(
    client.chat({
      endpoint: 'https://model.example/v1',
      model: 'fixture',
      messages: [],
    }),
    { code: 'LLM_NETWORK_FAILED', message: 'LLM endpoint is unreachable' },
  );
  assert.equal(calls, 2);
  calls = 0;
  const cancelled = createLlmClient({
    fetch: async () => {
      calls++;
      controller.abort();
      throw new Error('closed');
    },
  });
  await assert.rejects(
    cancelled.chat({
      endpoint: 'https://model.example/v1',
      model: 'fixture',
      messages: [],
      signal: controller.signal,
    }),
  );
  assert.equal(calls, 1);
});

async function fakeLlm(
  reply = 'OK',
  streamToolCalls = true,
  continuation = true,
  corruptReference = false,
) {
  const requests: Array<{
    url: string;
    authorization: string | undefined;
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
  }> = [];
  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && request.url?.endsWith('/models')) {
      requests.push({
        url: request.url,
        authorization: request.headers.authorization,
        headers: request.headers,
        body: {},
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          data: [
            { id: 'z-model' },
            { id: 'a-model' },
            { id: 'z-model' },
            { id: null },
          ],
        }),
      );
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
      string,
      unknown
    >;
    requests.push({
      url: request.url ?? '',
      authorization: request.headers.authorization,
      headers: request.headers,
      body,
    });
    if (body.stream === true) {
      const results = (
        body.messages as Array<{ role: string; content?: string }>
      ).filter((message) => message.role === 'tool');
      const final = results.length >= 2;
      const calling =
        Array.isArray(body.tools) &&
        streamToolCalls &&
        !final &&
        (continuation || results.length === 0);
      const value = results.length
        ? corruptReference ? 'changed-private-reference' : JSON.parse(results.at(-1)!.content!).nextValue
        : 'ok';
      // Channel smoke: streaming response with (or without) a real tool call.
      const chunk = (delta: unknown, finish: string | null) => ({
        id: 'chunk',
        object: 'chat.completion.chunk',
        created: 0,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        [
          `data: ${JSON.stringify(
            chunk(
              calling
                ? {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_probe_' + results.length,
                        type: 'function',
                        function: {
                          name: 'probe',
                          arguments: JSON.stringify({ value }),
                        },
                      },
                    ],
                  }
                : { role: 'assistant', content: 'OK' },
              null,
            ),
          )}`,
          `data: ${JSON.stringify(chunk({}, calling ? 'tool_calls' : 'stop'))}`,
          'data: [DONE]',
          '',
        ].join('\n\n'),
      );
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        model: body.model,
        choices: [{ message: { content: reply } }],
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('model settings route raw and AI SDK requests through the same authenticated proxy', async () => {
  const app = await setup();
  const llm = await fakeLlm();
  const upstream = new URL(llm.origin);
  const authority = `model-fixture.invalid:${upstream.port}`;
  const expectedAuthorization = `Basic ${Buffer.from('proxy-user:proxy-pass').toString('base64')}`;
  const tunnels: Array<{
    target: string | undefined;
    authorization: string | undefined;
  }> = [];
  const sockets = new Set<Socket>();
  const proxy = createServer();
  proxy.on('connect', (request, socket, head) => {
    const authorization = request.headers['proxy-authorization'];
    tunnels.push({ target: request.url, authorization });
    if (request.url !== authority || authorization !== expectedAuthorization) {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      return;
    }
    const target = connect(Number(upstream.port), upstream.hostname, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      target.write(head);
      socket.pipe(target).pipe(socket);
    });
    target.on('error', () => socket.destroy());
    socket.on('error', () => target.destroy());
    socket.on('close', () => target.destroy());
  });
  proxy.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const proxyUrl = `http://proxy-user:proxy-pass@127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const client = createLlmClient();
  const settings = createLlmSettings(app.settingsStore, client);
  try {
    await settings.update({
      endpoint: `http://${authority}/v1`,
      model: 'fixture',
      apiKey: 'model-key',
    });
    await assert.rejects(
      settings.test({ useProxy: true, endpoint: llm.origin }),
      { code: 'LLM_PROXY_NOT_CONFIGURED' },
    );
    assert.equal(llm.requests.length, 0);
    await app.settingsStore.set('proxy_url', proxyUrl);
    assert.equal((await settings.test({ useProxy: true })).ok, true);
    assert.equal((await settings.get()).useProxy, false);
    assert.equal(llm.requests.length, 4);
    assert.equal(llm.requests.filter(({ body }) => body.stream).length, 3);
    assert.deepEqual(await settings.discover({ useProxy: true }), {
      models: ['a-model', 'z-model'],
    });
    assert.equal(llm.requests.at(-1)?.url, '/v1/models');

    const saved = await settings.update({ useProxy: true });
    assert.equal(saved.useProxy, true);
    assert.equal('proxyUrl' in saved, false);
    assert.equal('proxyUrl' in (await settings.get()), false);
    assert.equal(JSON.stringify(saved).includes('proxy-pass'), false);
    const streamed = await client.stream!(
      {
        ...(await settings.getPrivate()),
        messages: [{ role: 'user', content: 'OK' }],
      },
      () => {},
    );
    assert.equal(streamed.content, 'OK');
    assert.ok(tunnels.length > 0);
    assert.ok(
      tunnels.every(
        ({ target, authorization }) =>
          target === authority && authorization === expectedAuthorization,
      ),
    );
    assert.ok(
      llm.requests.every(
        ({ headers, authorization }) =>
          headers['proxy-authorization'] === undefined &&
          authorization === 'Bearer model-key',
      ),
    );

    await app.settingsStore.set('proxy_url', null);
    await assert.rejects(settings.test({ endpoint: llm.origin }), {
      code: 'LLM_PROXY_NOT_CONFIGURED',
    });
    assert.equal(llm.requests.length, 6);
    assert.equal(
      (await settings.test({ endpoint: llm.origin, useProxy: false })).ok,
      true,
    );
    assert.equal((await settings.get()).useProxy, true);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await llm.close();
    await app.db.close();
  }
});

test('model discovery scopes saved credentials to their origin and accepts a draft override', async () => {
  const app = await setup();
  const saved = await fakeLlm();
  const draft = await fakeLlm();
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  try {
    await settings.update({
      endpoint: saved.origin,
      model: 'saved',
      apiKey: 'saved-key',
      headers: '{"x-tenant-key":"tenant-secret"}',
    });
    await settings.discover({
      endpoint: `${saved.origin}/api/chat/completions`,
    });
    assert.equal(saved.requests[0].url, '/api/models');
    assert.equal(saved.requests[0].authorization, 'Bearer saved-key');
    assert.equal(saved.requests[0].headers['x-tenant-key'], 'tenant-secret');
    const endpoint = `${draft.origin}/v1/responses`;
    await settings.discover({ endpoint, protocol: 'responses' });
    await settings.discover({
      endpoint,
      protocol: 'responses',
      apiKey: 'draft-key',
    });
    assert.equal(draft.requests[0].url, '/v1/models');
    assert.equal(draft.requests[0].authorization, undefined);
    assert.equal(draft.requests[0].headers['x-tenant-key'], undefined);
    assert.equal(draft.requests[1].authorization, 'Bearer draft-key');
    assert.equal((await settings.get()).endpoint, saved.origin);
    await assert.rejects(settings.update({ endpoint }), {
      code: 'LLM_KEY_REQUIRED_FOR_ENDPOINT',
    });
    await Promise.all([
      settings.update({
        endpoint,
        apiKey: 'replacement-key',
        protocol: 'responses',
      }),
      settings.update({ autoRepair: true }),
    ]);
    const updated = await settings.getPrivate();
    assert.equal(updated.endpoint, endpoint);
    assert.equal(updated.protocol, 'responses');
    assert.equal(updated.apiKey, 'replacement-key');
    assert.equal(updated.autoRepair, true);
  } finally {
    await saved.close();
    await draft.close();
    await app.db.close();
  }
});

test('Responses calls reuse native function call IDs and preserve encrypted turn state', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const client = createLlmClient({
    fetch: async (url, init) => {
      assert.equal(String(url), 'https://model.example/v1/responses');
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      return Response.json({
        id: 'resp_fixture',
        model: 'fixture',
        output:
          requests.length === 1
            ? [
                {
                  type: 'reasoning',
                  id: 'rs_fixture',
                  summary: [],
                  encrypted_content: 'opaque-fixture',
                },
                {
                  type: 'function_call',
                  id: 'fc_fixture',
                  call_id: 'call_fixture',
                  name: 'probe',
                  arguments: '{"value":"hello"}',
                },
              ]
            : [
                {
                  type: 'message',
                  id: 'msg_fixture',
                  role: 'assistant',
                  content: [
                    { type: 'output_text', text: 'OK', annotations: [] },
                  ],
                },
              ],
        usage: { input_tokens: 14, output_tokens: 3 },
      });
    },
  });
  const request = {
    endpoint: 'https://model.example/v1',
    apiKey: 'fixture-key',
    protocol: 'responses' as const,
    model: 'fixture',
    maxTokens: 400,
    temperature: 0,
    tools: [
      {
        type: 'function' as const,
        function: {
          name: 'probe',
          description: 'Echo',
          parameters: { type: 'object' },
        },
      },
    ],
  };
  const prompt = { role: 'user' as const, content: 'Use probe.' };
  const first = await client.chat({ ...request, messages: [prompt] });
  assert.equal(first.toolCalls?.[0].id, 'call_fixture');
  assert.equal(requests[0].max_output_tokens, 400);
  assert.equal(requests[0].temperature, undefined);
  assert.equal(requests[0].store, false);
  const result = await client.chat({
    ...request,
    messages: [
      prompt,
      {
        role: 'assistant',
        content: first.content,
        tool_calls: first.toolCalls,
        ...llmContinuation(first),
      },
      { role: 'tool', tool_call_id: 'call_fixture', content: 'OK' },
    ],
  });
  const replay = requests[1].input as Array<Record<string, unknown>>;
  assert.ok(
    replay.some(
      (item) =>
        item.type === 'reasoning' &&
        item.encrypted_content === 'opaque-fixture',
    ),
  );
  assert.ok(
    replay.some(
      (item) =>
        item.type === 'function_call_output' &&
        item.call_id === 'call_fixture' &&
        item.output === 'OK',
    ),
  );
  assert.equal(result.content, 'OK');
  assert.deepEqual(result.usage, { inputTokens: 14, outputTokens: 3 });
});

test('a channel that answers with text instead of a tool call is rejected', async () => {
  const app = await setup();
  const llm = await fakeLlm('OK', false);
  const client = createLlmClient();
  const llmSettings = createLlmSettings(app.settingsStore, client);
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
    secretStore: app.secretStore,
    settingsStore: app.settingsStore,
    llmSettings,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const response = await fetch(`${origin}/api/settings/llm/test`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        endpoint: `${llm.origin}/v1`,
        model: 'text-only-model',
        apiKey: 'super-secret-api-key',
      }),
    });
    assert.equal(response.status, 422);
    const body = (await response.json()) as { error: string; message: string };
    assert.equal(body.error, 'LLM_CHANNEL_INCOMPATIBLE');
    assert.match(body.message, /工具调用/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await llm.close();
    await app.db.close();
  }
});

test('a channel that makes one call but cannot continue from its result is rejected', async () => {
  const app = await setup();
  const llm = await fakeLlm('OK', true, false);
  try {
    const settings = createLlmSettings(app.settingsStore, createLlmClient());
    await assert.rejects(
      settings.test({ endpoint: llm.origin, model: 'fixture' }),
      { code: 'LLM_CHANNEL_INCOMPATIBLE' },
    );
    assert.equal(llm.requests.length, 3);
  } finally {
    await llm.close();
    await app.db.close();
  }
});

test('LLM settings encrypt the key, never return it, and test the endpoint', async () => {
  const app = await setup();
  const llm = await fakeLlm();
  const client = createLlmClient();
  const llmSettings = createLlmSettings(app.settingsStore, client);
  const repairService = createRepairService({
    engine: app.engine,
    store: createRepairStore(app.db),
    settings: llmSettings,
    llm: client,
  });
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
    secretStore: app.secretStore,
    settingsStore: app.settingsStore,
    llmSettings,
    repairService,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (path: string, method = 'GET', value?: unknown) =>
    fetch(origin + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
  try {
    assert.deepEqual(await (await request('/api/settings/llm')).json(), {
      llm: {
        endpoint: '',
        model: '',
        hasApiKey: false,
        enabled: false,
        backgroundEnabled: false,
        autoRepair: false,
        repairRetentionDays: 30,
        contextTokens: 0,
        timeoutSeconds: 300,
        useProxy: false,
        protocol: 'chat-completions',
        activeProfileId: null,
        profiles: [],
        routing: { advancedProfileId: null, rules: [] },
      },
      modelInfo: null,
    });
    const saved = await request('/api/settings/llm', 'PUT', {
      endpoint: `${llm.origin}/v1/`,
      model: 'repair-model',
      apiKey: 'super-secret-api-key',
      enabled: true,
      autoRepair: true,
      contextTokens: 16384,
      timeoutSeconds: 120,
    });
    assert.equal(saved.status, 200);
    const savedBody = await saved.json();
    assert.equal(savedBody.llm.hasApiKey, true);
    assert.equal(savedBody.llm.endpoint, `${llm.origin}/v1`);
    assert.equal(savedBody.llm.contextTokens, 16384);
    assert.equal(savedBody.llm.timeoutSeconds, 120);
    const models = await request('/api/settings/llm/models', 'POST', {});
    assert.equal(models.status, 200);
    assert.deepEqual(await models.json(), { models: ['a-model', 'z-model'] });
    llm.requests.length = 0;
    assert.equal(
      JSON.stringify(savedBody).includes('super-secret-api-key'),
      false,
    );
    const read = await (await request('/api/settings/llm')).json();
    assert.equal(JSON.stringify(read).includes('super-secret-api-key'), false);
    const stored = await app.db.query(
      "SELECT value FROM app_settings WHERE key='llm_model_library'",
    );
    assert.equal(
      String(stored.rows[0].value).includes('super-secret-api-key'),
      false,
    );

    const tested = await request('/api/settings/llm/test', 'POST', {});
    assert.equal(tested.status, 200);
    assert.equal((await tested.json()).ok, true);
    // Plain auth probe, two automatic calls, then the final response.
    assert.equal(llm.requests.length, 4);
    assert.equal(llm.requests[0].url, '/v1/chat/completions');
    assert.equal(llm.requests[0].authorization, 'Bearer super-secret-api-key');
    assert.equal(llm.requests[0].body.max_tokens, 256);
    assert.equal(llm.requests[1].authorization, 'Bearer super-secret-api-key');
    assert.ok(llm.requests[1].body.tools);
    assert.equal(llm.requests[1].body.tool_choice, 'auto');
    assert.ok(
      (llm.requests[2].body.messages as Array<{ role: string }>).some(
        (message) => message.role === 'tool',
      ),
    );
    // Universal session metadata is present on the raw probe; no host-specific
    // vendor header is added for a plain OpenAI-compatible endpoint.
    assert.equal(
      llm.requests[0].headers.session_id,
      llm.requests[0].headers['x-client-request-id'],
    );
    assert.equal(
      llm.requests[0].headers['x-session-affinity'],
      llm.requests[0].headers.session_id,
    );
    assert.equal(llm.requests[0].headers['x-opencode-session'], undefined);
    assert.equal(llm.requests[0].headers['user-agent'], 'OmniWeaver/0.1');

    const override = await request('/api/settings/llm/test', 'POST', {
      endpoint: llm.origin,
      model: 'other-model',
      apiKey: 'temporary-key',
    });
    assert.equal(override.status, 200);
    assert.equal(llm.requests[4].authorization, 'Bearer temporary-key');
    assert.equal(llm.requests[4].url, '/chat/completions');
    assert.equal(llm.requests[5].authorization, 'Bearer temporary-key');
    const anonymous = await request('/api/settings/llm/test', 'POST', {
      endpoint: llm.origin,
      model: 'anonymous-fixture',
      apiKey: null,
    });
    assert.equal(anonymous.status, 200);
    assert.ok(
      llm.requests.slice(-4).every((item) => item.authorization === undefined),
    );
    assert.ok(
      llm.requests
        .slice(-4)
        .every((item) => item.body.model === 'anonymous-fixture'),
    );

    assert.equal(
      (
        await request('/api/settings/llm', 'PUT', {
          endpoint: 'ftp://example.com',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await request('/api/settings/llm', 'PUT', {
          contextTokens: -1,
        })
      ).status,
      400,
    );
    const cleared = await request('/api/settings/llm', 'PUT', {
      apiKey: null,
      autoRepair: false,
    });
    const clearedBody = await cleared.json();
    assert.equal(clearedBody.llm.hasApiKey, false);
    assert.equal(clearedBody.llm.autoRepair, false);

    const added = await request('/api/settings/llm/profiles', 'PUT', {
      action: 'save',
      name: 'Fast',
      model: 'fast-model',
      endpoint: llm.origin,
      apiKey: 'fast-profile-key',
    });
    assert.equal(added.status, 200);
    const { savedProfileId, llm: afterAdd } = await added.json();
    assert.equal(afterAdd.profiles.length, 2);
    assert.equal(afterAdd.model, 'repair-model');
    assert.ok(savedProfileId);
    assert.doesNotMatch(JSON.stringify(afterAdd), /fast-profile-key/);
    const activated = await request('/api/settings/llm/profiles', 'PUT', {
      action: 'activate',
      id: savedProfileId,
    });
    assert.equal(activated.status, 200);
    assert.equal((await activated.json()).llm.activeProfileId, savedProfileId);
    const activeProbe = await request('/api/settings/llm/test', 'POST', {
      mode: 'basic',
    });
    assert.equal(activeProbe.status, 200);
    assert.equal(llm.requests.at(-1)?.body.model, 'fast-model');
    assert.equal(llm.requests.at(-1)?.authorization, 'Bearer fast-profile-key');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await llm.close();
    await app.db.close();
  }
});

test('saved model profiles migrate legacy settings and keep credentials scoped during switches and edits', async () => {
  const app = await setup();
  const upstream = await fakeLlm();
  const client = createLlmClient();
  const settings = createLlmSettings(app.settingsStore, client);
  try {
    await app.settingsStore.setMany!({
      llm_endpoint: upstream.origin + '/v1',
      llm_model: 'legacy-model',
      llm_api_key: 'legacy-key',
      llm_headers: '{"x-gateway":"legacy-header-secret"}',
      llm_protocol: 'chat-completions',
      llm_context_tokens: '16000',
      llm_timeout_seconds: '90',
      llm_enabled: 'true',
      llm_auto_repair: 'true',
    });
    const legacy = await settings.get();
    const legacyId = legacy.activeProfileId!;
    assert.equal(legacy.profiles[0]?.id, legacyId);
    assert.equal(legacy.contextTokens, 16_000);
    assert.equal(legacy.timeoutSeconds, 90);
    assert.equal(legacy.enabled, true);
    assert.equal(legacy.autoRepair, true);
    assert.doesNotMatch(
      JSON.stringify(legacy),
      /legacy-key|legacy-header-secret/,
    );
    assert.equal((await settings.getPrivate()).apiKey, 'legacy-key');

    await Promise.all([
      settings.manage({
        action: 'save',
        name: 'Anonymous',
        endpoint: upstream.origin + '/anon',
        model: 'fast-model',
      }),
      settings.manage({
        action: 'save',
        name: 'Private',
        endpoint: upstream.origin + '/private',
        model: 'deep-model',
        apiKey: 'second-key',
        useProxy: true,
        protocol: 'responses',
      }),
    ]);
    const saved = await settings.get();
    const anonymous = saved.profiles.find(
      (profile) => profile.name === 'Anonymous',
    )!;
    const alternate = saved.profiles.find(
      (profile) => profile.name === 'Private',
    )!;
    assert.equal(saved.activeProfileId, legacyId);
    assert.equal(saved.profiles.length, 3);
    assert.equal(anonymous.hasApiKey, false);
    assert.equal(alternate.hasApiKey, true);
    assert.equal(alternate.contextTokens, 0);
    assert.equal(await app.settingsStore.get('llm_api_key'), undefined);

    await settings.discover({ profileId: null, endpoint: upstream.origin });
    assert.equal(upstream.requests.at(-1)?.authorization, undefined);
    assert.equal(upstream.requests.at(-1)?.headers['x-gateway'], undefined);
    await settings.discover({ profileId: legacyId });
    assert.equal(upstream.requests.at(-1)?.authorization, 'Bearer legacy-key');
    assert.equal(
      upstream.requests.at(-1)?.headers['x-gateway'],
      'legacy-header-secret',
    );

    await settings.manage({ action: 'activate', id: alternate.id });
    const reopened = createLlmSettings(app.settingsStore, client);
    const selected = await reopened.getPrivate();
    assert.equal(selected.model, 'deep-model');
    assert.equal(selected.useProxy, true);
    assert.equal(selected.protocol, 'responses');
    assert.equal(selected.apiKey, 'second-key');
    assert.equal(selected.autoRepair, true);
    await reopened.test({ profileId: anonymous.id, mode: 'basic' });
    assert.equal(upstream.requests.at(-1)?.body.model, 'fast-model');
    assert.equal(upstream.requests.at(-1)?.authorization, undefined);
    assert.equal((await reopened.get()).activeProfileId, alternate.id);

    await assert.rejects(
      reopened.manage({
        action: 'save',
        id: alternate.id,
        endpoint: 'https://another.example/v1',
      }),
      { code: 'LLM_KEY_REQUIRED_FOR_ENDPOINT' },
    );
    await assert.rejects(
      reopened.manage({ action: 'delete', id: alternate.id }),
      {
        code: 'LLM_PROFILE_REPLACEMENT_REQUIRED',
      },
    );
    await reopened.manage({
      action: 'delete',
      id: alternate.id,
      replacementId: legacyId,
    });
    await reopened.update({ autoRepair: false });
    assert.equal((await reopened.getPrivate()).apiKey, 'legacy-key');
    assert.equal((await reopened.get()).autoRepair, false);
    await reopened.manage({ action: 'delete', id: anonymous.id });
    const { llm: empty } = await reopened.manage({
      action: 'delete',
      id: legacyId,
    });
    assert.equal(empty.activeProfileId, null);
    assert.equal(empty.enabled, false);
    assert.deepEqual(empty.profiles, []);
    assert.equal((await reopened.get()).model, '');
    const first = await reopened.manage({
      action: 'save',
      endpoint: upstream.origin,
      model: 'first-model',
    });
    assert.equal(first.llm.activeProfileId, first.savedProfileId);
    assert.equal(first.llm.model, 'first-model');
  } finally {
    await upstream.close();
    await app.db.close();
  }
});

test('completion metadata distinguishes output limits across model protocols without returning arbitrary provider reasons', async () => {
  const base = {
    endpoint: 'https://model.example/v1',
    model: 'fixture',
    messages: [{ role: 'user' as const, content: 'Return a result.' }],
  };
  for (const reason of ['length', 'stop', 'private-provider-payload']) {
    const client = createLlmClient({
      fetch: async () =>
        Response.json({
          model: 'fixture',
          choices: [{ finish_reason: reason, message: { content: '' } }],
          usage: { prompt_tokens: 10, completion_tokens: 128 },
        }),
    });
    const result = await client.chat(base);
    assert.equal(
      result.finishReason,
      reason === 'length' || reason === 'stop' ? reason : undefined,
    );
    assert.equal(result.content, '');
    assert.ok(!JSON.stringify(result).includes('private-provider-payload'));
  }
  const stream = createLlmClient({
    fetch: async () =>
      new Response(
        [
          'data: ' +
            JSON.stringify({
              choices: [{ delta: { content: 'partial' }, finish_reason: null }],
            }),
          'data: ' +
            JSON.stringify({
              choices: [{ delta: {}, finish_reason: 'length' }],
            }),
          'data: [DONE]',
        ].join('\n\n') + '\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  });
  const streamed = await stream.stream!(base, () => {});
  assert.equal(streamed.content, 'partial');
  assert.equal(streamed.finishReason, 'length');
  const responses = createLlmClient({
    fetch: async () =>
      Response.json({
        id: 'resp_fixture',
        model: 'fixture',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [
          {
            id: 'message_fixture',
            type: 'message',
            role: 'assistant',
            content: [
              { type: 'output_text', text: 'partial', annotations: [] },
            ],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 128 },
      }),
  });
  const response = await responses.chat({ ...base, protocol: 'responses' });
  assert.equal(response.content, 'partial');
  assert.equal(response.finishReason, 'length');
});

test('model output limits follow provider defaults unless the caller explicitly sets a budget', async () => {
  for (const protocol of ['chat-completions','responses'] as const) for (const maxTokens of [undefined, 16384]) {
    let body: Record<string,unknown> = {};
    const client=createLlmClient({fetch:async(_url,init)=>{
      body=JSON.parse(String(init?.body));
      return Response.json(protocol==='responses' ? {id:'resp_budget',model:'fixture',output:[{type:'message',id:'msg_budget',role:'assistant',content:[{type:'output_text',text:'OK',annotations:[]}]}],usage:{input_tokens:1,output_tokens:1}} : {choices:[{message:{content:'OK'},finish_reason:'stop'}],model:'fixture'});
    }});
    await client.chat({endpoint:'https://models.example/v1',model:'fixture',protocol,maxTokens,reasoningEffort:'low',messages:[{role:'user',content:'Fixture'}]});
    assert.equal(body[protocol==='responses'?'max_output_tokens':'max_tokens'],maxTokens);
    assert.equal(protocol==='responses' ? (body.reasoning as {effort:string}).effort : body.reasoning_effort,'low');
  }
});

test('workflow and repair model access can be separated without changing the previous effective choices', async t=>{
  const app=await setup();
  t.after(()=>app.db.close());
  const fresh=()=>createLlmSettings(app.settingsStore,createLlmClient());
  const legacy=await fresh().update({endpoint:'https://example.invalid',model:'fixture',enabled:true});
  assert.equal(legacy.backgroundEnabled,true);
  const disabled=await fresh().update({repairEnabled:false});
  assert.equal(disabled.enabled,false);
  assert.equal(disabled.backgroundEnabled,true);
  assert.equal((await fresh().getPrivate()).backgroundEnabled,true);
  await fresh().update({backgroundEnabled:false});
  const repair=await fresh().update({repairEnabled:true});
  assert.equal(repair.enabled,true);
  assert.equal(repair.backgroundEnabled,false);
  await assert.rejects(fresh().update({enabled:false,repairEnabled:true}),{code:'INVALID_SETTINGS'});
});

test('a model changing the second tool argument is rejected with a specific, redacted diagnosis', async () => {
  const app=await setup();
  const llm=await fakeLlm('OK',true,true,true);
  try {
    const settings=createLlmSettings(app.settingsStore,createLlmClient());
    await assert.rejects(settings.test({endpoint:llm.origin,model:'fixture'}),(error:Error & {code?:string})=>{
      assert.equal(error.code,'LLM_CHANNEL_INCOMPATIBLE');
      assert.match(error.message,/第二次没有准确传回/);
      assert.doesNotMatch(error.message,/changed-private-reference|[a-f0-9]{8}-[a-f0-9]{4}-/);
      return true;
    });
  }finally{await llm.close();await app.db.close();}
});
