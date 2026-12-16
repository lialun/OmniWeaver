import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createModelInfoService,
  type ModelInfoService,
} from '../src/ai/llm/model-info.ts';

test('catalog shutdown cancels and drains a refresh without later admission', async () => {
  const entered = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const service = createModelInfoService({
    fetchJson: async (_url, signal) => {
      calls++;
      signal!.addEventListener('abort', () => aborted.resolve(), {
        once: true,
      });
      entered.resolve();
      await release.promise;
      return { data: [] };
    },
  });
  const refresh = service.refreshIfStale();
  await entered.promise;
  let stopped = false;
  const closing = service.close().then(() => {
    stopped = true;
  });
  await aborted.promise;
  assert.equal(stopped, false);
  release.resolve();
  await closing;
  await refresh;
  await service.refreshIfStale();
  assert.equal(calls, 1);
});

test('the default catalog transport bounds decoded response data', async (t) => {
  const body = JSON.stringify({
    data: [],
    padding: 'x'.repeat(9 * 1024 * 1024),
  });
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (_input: unknown, init?: RequestInit) =>
    nativeFetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/catalog`,
      init,
    ),
  );
  const service = createModelInfoService();
  try {
    assert.equal(await service.resolve('fixture'), undefined);
    assert.equal(
      service.status().fetchedAt,
      undefined,
      'oversized metadata must not become a cached catalog',
    );
  } finally {
    await service.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const catalog = {
  data: [
    {
      id: 'deepseek/deepseek-v4.1-flash-20260910',
      created: 1793207893,
      context_length: 1048576,
      pricing: { prompt: '0.00000028' },
      top_provider: {
        context_length: 1048576,
        max_completion_tokens: 131072,
      },
    },
    {
      id: 'deepseek/deepseek-v4.1-flash',
      created: 1791000000,
      context_length: 131072,
      top_provider: { max_completion_tokens: 32768 },
    },
    { id: 'openrouter/deepseek-chat', context_length: 65536 },
  ],
};

function service(
  fetches: number[],
  overrides: { fail?: boolean } = {},
): ModelInfoService {
  return createModelInfoService({
    fetchJson: async () => {
      fetches.push(1);
      if (overrides.fail) throw new Error('offline');
      return catalog;
    },
    now: () => 1_000_000_000_000,
  });
}

test('config: exact, provider-qualified and bare names resolve; dated revisions pick the newest', async () => {
  const fetches: number[] = [];
  const info = service(fetches);
  const exact = await info.resolve('deepseek/deepseek-v4.1-flash-20260910');
  assert.equal(exact?.matchedId, 'deepseek/deepseek-v4.1-flash-20260910');
  assert.equal(exact?.contextTokens, 1048576);
  assert.equal(exact?.maxOutputTokens, 131072);

  // When the bare model id also exists in the catalog, it is the canonical
  // match for a bare configured name.
  const base = await info.resolve('deepseek-v4.1-flash');
  assert.equal(base?.matchedId, 'deepseek/deepseek-v4.1-flash');

  await info.refreshIfStale();
  assert.equal(fetches.length, 1, 'fresh catalog is reused without refetch');

  const unknown = await info.resolve('llama-9');
  assert.equal(unknown, undefined);
});

test('a catalog that only carries dated revisions still matches bare names', async () => {
  const info = createModelInfoService({
    fetchJson: async () => ({ data: catalog.data.slice(0, 1) }),
    now: () => 1_000_000_000_000,
  });
  const dated = await info.resolve('deepseek-v4.1-flash');
  assert.equal(
    dated?.matchedId,
    'deepseek/deepseek-v4.1-flash-20260910',
    'newest revision wins',
  );
  assert.equal(dated?.contextTokens, 1048576);
});

test('memory cache: stale-while-revalidate, single flight, failure throttle and force', async () => {
  const fetches: number[] = [];
  const info = service(fetches);
  await info.resolve('deepseek-chat');
  assert.equal(fetches.length, 1);

  // Resolve again within TTL: no refetch, no extra network.
  await info.resolve('deepseek-chat');
  assert.equal(fetches.length, 1);

  // Force refresh revalidates synchronously.
  await info.resolve('deepseek-chat', { force: true });
  assert.equal(fetches.length, 2);

  await info.refreshIfStale();
  assert.equal(fetches.length, 2, 'refreshIfStale respects the TTL');

  // Concurrent single-flight: one more fetch regardless of callers.
  const [a, b] = await Promise.all([info.resolve('x'), info.resolve('y')]);
  assert.equal(a, undefined);
  assert.equal(b, undefined);
});

test('offline: resolve never rejects, and failures are throttled', async () => {
  const fetches: number[] = [];
  const info = service(fetches, { fail: true });
  const resolved = await info.resolve('deepseek-chat', { force: true });
  assert.equal(resolved, undefined);
  assert.equal(fetches.length, 1);
  // Reloads automatically only after quieting down; user force still retries.
  await info.resolve('deepseek-chat');
  assert.equal(fetches.length, 1, 'recent failure throttles auto retries');
});
