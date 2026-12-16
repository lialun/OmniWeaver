import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLlmClient } from '../src/ai/llm/client.ts';
import { sessionModel } from '../src/ai/llm/provider.ts';
import { limitModelResponse } from '../src/ai/llm/transport.ts';
import { createAiUsageService } from '../src/ai/usage.ts';
import { randomUUID } from 'node:crypto';
import { setup } from './helpers.ts';

const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });

for (const protocol of ['chat-completions', 'responses'] as const)
  test(
    `${protocol} stops an oversized buffered response before its unfinished body times out`,
    { timeout: 10000 },
    async () => {
      const server = createServer(async (request, response) => {
        for await (const _chunk of request) {
          /* receive the bounded fixture input */
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write(
          '{"padding":"' +
            'x'.repeat((protocol === 'responses' ? 17 : 3) * 1024 * 1024),
        );
        // No EOF: a post-read size check can only end at the request timeout.
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const client = createLlmClient({ timeoutMs: 1500 });
      try {
        await assert.rejects(
          client.chat({
            endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
            model: 'fixture',
            protocol,
            messages: [{ role: 'user', content: 'Fixture' }],
          }),
          { code: 'LLM_RESPONSE_TOO_LARGE' },
        );
      } finally {
        await close(server);
      }
    },
  );

test(
  'a failed streaming consumer cancels its actual upstream request',
  { timeout: 10000 },
  async () => {
    const disconnected = Promise.withResolvers<void>();
    const server = createServer(async (request, response) => {
      for await (const _chunk of request) {
        /* receive the fixture input */
      }
      response.once('close', () => disconnected.resolve());
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"Fixture"}}]}\n\n');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const client = createLlmClient({ timeoutMs: 1500 });
    let consumed = false;
    try {
      await assert.rejects(
        client.stream!(
          {
            endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
            model: 'fixture',
            messages: [{ role: 'user', content: 'Fixture' }],
          },
          () => {
            consumed = true;
            throw Error('FIXTURE_CONSUMER_STOPPED');
          },
        ),
      );
      assert.equal(consumed, true);
      const closed = await Promise.race([
        disconnected.promise.then(() => true),
        new Promise<boolean>((resolve) =>
          setTimeout(() => resolve(false), 500),
        ),
      ]);
      assert.equal(
        closed,
        true,
        'the callback failed but the model connection remained active',
      );
    } finally {
      await close(server);
    }
  },
);

test('a response quota failure settles its model ledger without replay', async () => {
  const app = await setup();
  const usage = createAiUsageService(app.db);
  let requests = 0;
  const server = createServer(async (request, response) => {
    requests++;
    for await (const _chunk of request) {
      /* receive the fixture input */
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"padding":"' + 'x'.repeat(3 * 1024 * 1024));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = createLlmClient({ timeoutMs: 1500 });
    await assert.rejects(
      client.chat({
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        model: 'fixture',
        messages: [{ role: 'user', content: 'Fixture' }],
        telemetry: {
          service: usage,
          context: {
            module: 'unclassified',
            phase: 'response_quota',
            operationId: randomUUID(),
          },
        },
      }),
      { code: 'LLM_RESPONSE_TOO_LARGE' },
    );
    assert.equal(requests, 1);
    const calls = await usage.list({ module: 'unclassified' });
    assert.equal(calls.total, 1);
    assert.equal(calls.calls[0]!.status, 'failed');
  } finally {
    await close(server);
    await app.db.close();
  }
});

for (const protocol of ['chat-completions', 'responses'] as const)
  test(`${protocol} provider errors do not echo configured credential headers`, async () => {
    const secret = 'fixture-private-tenant-value';
    const client = createLlmClient({
      fetch: async () =>
        Response.json(
          {
            error: {
              message: `Invalid tenant credential ${secret}; please check the account.`,
            },
          },
          { status: 400 },
        ),
    });
    await assert.rejects(
      client.chat({
        endpoint: 'https://fixture.example/v1',
        model: 'fixture',
        protocol,
        headers: JSON.stringify({ 'x-tenant-key': secret }),
        messages: [{ role: 'user', content: 'Fixture' }],
      }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'LLM_HTTP_400');
        assert.equal(String(error).includes(secret), false);
        return true;
      },
    );
  });

for (const streaming of [false, true])
  test(
    `native AI SDK bounds an unfinished ${streaming ? 'SSE frame' : 'JSON response'}`,
    { timeout: 10000 },
    async () => {
      const disconnected = Promise.withResolvers<void>();
      const server = createServer(async (request, response) => {
        for await (const _chunk of request) {
          /* receive the fixture input */
        }
        response.once('close', () => disconnected.resolve());
        response.writeHead(200, {
          'content-type': streaming ? 'text/event-stream' : 'application/json',
        });
        response.write(
          (streaming ? 'data: {"padding":"' : '{"padding":"') +
            'x'.repeat(17 * 1024 * 1024),
        );
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const model = sessionModel(
        {
          endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
          model: 'fixture',
        },
        'fixture',
      );
      try {
        const params = {
          prompt: [
            {
              role: 'user' as const,
              content: [{ type: 'text' as const, text: 'Fixture' }],
            },
          ],
          abortSignal: AbortSignal.timeout(1500),
        };
        await assert.rejects(
          (async () => {
            if (!streaming) {
              await model.doGenerate(params);
              return;
            }
            const result = await model.doStream(params);
            for await (const part of result.stream)
              if (part.type === 'error') throw part.error;
          })(),
          { code: 'LLM_RESPONSE_TOO_LARGE' },
        );
        const closed = await Promise.race([
          disconnected.promise.then(() => true),
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), 500),
          ),
        ]);
        assert.equal(
          closed,
          true,
          'the SDK quota must close its actual upstream connection',
        );
      } finally {
        await close(server);
      }
    },
  );

test('native AI SDK meters a long stream without applying a cumulative frame limit', async () => {
  const app = await setup();
  const usage = createAiUsageService(app.db);
  const frame =
    'data: ' +
    JSON.stringify({
      id: 'fixture',
      object: 'chat.completion.chunk',
      model: 'fixture',
      choices: [
        {
          index: 0,
          delta: { content: 'x'.repeat(1024 * 1024) },
          finish_reason: null,
        },
      ],
    }) +
    '\r\n\r\n';
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      /* receive the fixture input */
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let index = 0; index < 18; index++) response.write(frame);
    response.end(
      'data: ' +
        JSON.stringify({
          id: 'fixture',
          object: 'chat.completion.chunk',
          model: 'fixture',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 18, total_tokens: 19 },
        }) +
        '\r\n\r\ndata: [DONE]\r\n\r\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const model = sessionModel(
      {
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        model: 'fixture',
        telemetry: {
          service: usage,
          context: {
            module: 'unclassified',
            phase: 'long_stream',
            operationId: randomUUID(),
          },
        },
      },
      'fixture',
    );
    const result = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Fixture' }] }],
      abortSignal: AbortSignal.timeout(10000),
    });
    let characters = 0;
    for await (const part of result.stream) {
      if (part.type === 'error') throw part.error;
      if (part.type === 'text-delta') characters += part.delta.length;
    }
    assert.equal(characters, 18 * 1024 * 1024);
    const calls = await usage.list({ module: 'unclassified' });
    assert.equal(calls.total, 1);
    assert.equal(calls.calls[0]!.status, 'succeeded');
  } finally {
    await close(server);
    await app.db.close();
  }
});

test('SSE frame limits preserve UTF-8 and arbitrary delimiter/chunk boundaries', async () => {
  const encoder = new TextEncoder();
  for (const delimiter of [
    '\n\n',
    '\r\r',
    '\r\n\r\n',
    '\r\n\n',
    '\n\r',
    '\n\r\n',
  ]) {
    const text = ('data: 😀' + delimiter).repeat(10);
    const bytes = encoder.encode(text);
    for (const width of [1, 7, bytes.length]) {
      let offset = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.length) {
            controller.close();
            return;
          }
          controller.enqueue(bytes.subarray(offset, offset + width));
          offset += width;
        },
      });
      assert.equal(
        await limitModelResponse(new Response(body), 32, true).text(),
        text,
      );
    }
  }
  await assert.rejects(
    limitModelResponse(
      new Response('data: ' + '😀'.repeat(9)),
      32,
      true,
    ).text(),
    { code: 'LLM_RESPONSE_TOO_LARGE' },
  );
});

for (const kind of ['chat-completions', 'responses', 'native-sdk'] as const)
  test(`${kind} refuses a credential-bearing redirect without replay`, async () => {
    const secret = 'fixture-only-redirect-tenant';
    let leaked = false;
    let firstRequests = 0;
    let secondRequests = 0;
    const second = createServer(async (request, response) => {
      secondRequests++;
      leaked = request.headers['x-tenant-key'] === secret;
      for await (const _chunk of request) {
        /* consume the fixture input */
      }
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify(
          kind === 'responses'
            ? {
                id: 'resp_redirect',
                model: 'fixture',
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    id: 'msg',
                    role: 'assistant',
                    content: [
                      {
                        type: 'output_text',
                        text: 'Redirected',
                        annotations: [],
                      },
                    ],
                  },
                ],
                usage: { input_tokens: 1, output_tokens: 1 },
              }
            : {
                model: 'fixture',
                choices: [
                  { message: { content: 'Redirected' }, finish_reason: 'stop' },
                ],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              },
        ),
      );
    });
    await new Promise<void>((resolve) =>
      second.listen(0, '127.0.0.1', resolve),
    );
    const first = createServer(async (request, response) => {
      firstRequests++;
      for await (const _chunk of request) {
        /* consume the fixture input */
      }
      response.writeHead(307, {
        location: `http://127.0.0.1:${(second.address() as AddressInfo).port}/v1/generate`,
      });
      response.end();
    });
    await new Promise<void>((resolve) => first.listen(0, '127.0.0.1', resolve));
    const app = kind === 'native-sdk' ? await setup() : undefined;
    const usage = app ? createAiUsageService(app.db) : undefined;
    try {
      const input = {
        endpoint: `http://127.0.0.1:${(first.address() as AddressInfo).port}/v1`,
        model: 'fixture',
        protocol:
          kind === 'responses'
            ? ('responses' as const)
            : ('chat-completions' as const),
        headers: JSON.stringify({ 'x-tenant-key': secret }),
        ...(usage
          ? {
              telemetry: {
                service: usage,
                context: {
                  module: 'unclassified' as const,
                  phase: 'redirect',
                  operationId: randomUUID(),
                },
              },
            }
          : {}),
      };
      const result = await (
        kind === 'native-sdk'
          ? import('ai').then(({ generateText }) =>
              generateText({
                model: sessionModel(input, 'fixture'),
                prompt: 'Fixture',
              }),
            )
          : createLlmClient().chat({
              ...input,
              messages: [{ role: 'user', content: 'Fixture' }],
            })
      ).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      assert.equal(
        leaked,
        false,
        'a configured credential reached an unselected origin',
      );
      assert.equal(secondRequests, 0);
      assert.equal(firstRequests, 1);
      assert.equal(
        'error' in result ? result.error?.code : undefined,
        'LLM_REDIRECT_DENIED',
      );
      if (usage) {
        const calls = await usage.list({});
        assert.equal(calls.total, 1);
        assert.equal(calls.calls[0]!.status, 'failed');
        assert.equal(calls.calls[0]!.error_code, 'HTTP_307');
      }
    } finally {
      await close(first);
      await close(second);
      await app?.db.close();
    }
  });
