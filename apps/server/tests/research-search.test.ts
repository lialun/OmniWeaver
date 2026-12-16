import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CollectionError } from '@omniweaver/collector-engine';
import { createResearchSearch } from '../applications/research/host/search.ts';
import { createResearchStore } from '../src/persistence/research-store.ts';
import { researchTaskInput } from '../src/research/contracts.ts';
import { setup } from './helpers.ts';

const connectionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const binding = { connectionId, toolName: 'lookup' };
const schema = {
  type: 'object' as const,
  properties: { term: { type: 'string' }, count: { type: 'number' } },
  required: ['term'],
  additionalProperties: false,
};
const tools = [
  {
    name: 'lookup',
    description: 'Find public documents',
    inputSchema: schema,
    annotations: { readOnlyHint: true },
  },
  {
    name: 'other_lookup',
    inputSchema: schema,
    annotations: { readOnlyHint: true },
  },
  { name: 'send', inputSchema: schema, annotations: { readOnlyHint: false } },
];
const request = {
  query: 'Public official channels',
  purpose: 'Find original public channels',
  arguments: { term: 'official publications', count: 3 },
};
function fixture(
  call: Parameters<typeof createResearchSearch>[0]['mcp']['call'],
) {
  const values = new Map<string, string>();
  const settings = {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: string | null | undefined) => {
      if (value) values.set(key, value);
      else values.delete(key);
    },
  };
  const mcp: Parameters<typeof createResearchSearch>[0]['mcp'] = {
    tools: async (_id: string, _signal?: AbortSignal, _toolName?: string) => ({
      items: tools,
      truncated: false,
    }),
    call,
  };
  return {
    service: createResearchSearch({ settings, mcp }),
    values,
    settings,
    mcp,
  };
}

for (const example of [
  {
    name: 'required keys must be own JSON properties',
    schema: { type: 'object' as const, required: ['constructor'] },
    invalid: {},
    valid: JSON.parse('{"constructor":"provided"}'),
  },
  {
    name: 'exact decimal multiples retain valid arguments',
    schema: {
      type: 'object' as const,
      properties: { amount: { type: 'number', multipleOf: 0.1 } },
      required: ['amount'],
      additionalProperties: false,
    },
    invalid: { amount: 0.30000000000001 },
    valid: { amount: 0.3 },
  },
]) {
  test(`native search dispatch: ${example.name}`, async () => {
    let calls = 0;
    const f = fixture(async () => {
      calls++;
      return { content: [{ type: 'text', text: 'Fixture result' }] };
    });
    f.mcp.tools = async () => ({
      items: [
        {
          name: 'lookup',
          inputSchema: example.schema,
          annotations: { readOnlyHint: true },
        },
      ],
      truncated: false,
    });
    const provider = (await f.service.configure(binding))!;
    await assert.rejects(
      f.service.query(
        provider,
        {
          query: 'Fixture',
          purpose: 'Validate arguments',
          arguments: example.invalid,
        },
        new AbortController().signal,
      ),
      { code: 'RESEARCH_SEARCH_ARGUMENT_INVALID' },
    );
    assert.equal(calls, 0);
    await f.service.query(
      provider,
      {
        query: 'Fixture',
        purpose: 'Validate arguments',
        arguments: example.valid,
      },
      new AbortController().signal,
    );
    assert.equal(calls, 1);
  });
}

test('cancelled search-provider inspection cannot commit a late configuration or clear the current binding', async () => {
  const f = fixture(async () => ({ content: [] }));
  await f.service.configure(binding);
  const saved = [...f.values];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  const inspect = f.mcp.tools;
  let observed: AbortSignal | undefined;
  f.mcp.tools = async (...args) => {
    observed = args[1];
    entered.resolve();
    await release.promise;
    return inspect(...args);
  };
  const pending = f.service
    .configure({ ...binding, toolName: 'other_lookup' }, controller.signal)
    .then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
  try {
    await entered.promise;
    controller.abort();
    release.resolve();
    assert.equal(observed?.aborted, true);
    assert.ok('error' in (await pending));
    assert.deepEqual([...f.values], saved);
    await assert.rejects(f.service.configure(null, controller.signal));
    assert.deepEqual([...f.values], saved);
  } finally {
    release.resolve();
    await pending;
  }
});

test('search binding selects only a declared read-only tool and validates its native arguments before dispatch', async () => {
  let calls = 0;
  const f = fixture(async (id, name, args) => {
    calls++;
    assert.equal(id, connectionId);
    assert.equal(name, 'lookup');
    assert.deepEqual(args, request.arguments);
    return {
      content: [
        {
          type: 'text',
          text: 'Original publications https://publisher.example/reports',
        },
      ],
    };
  });
  assert.equal(await f.service.get(), null);
  await assert.rejects(f.service.configure({ ...binding, toolName: 'send' }), {
    code: 'RESEARCH_SEARCH_TOOL_INVALID',
  });
  await f.service.configure(binding);
  const p = (await f.service.snapshot())!;
  assert.deepEqual(p.inputSchema, schema);
  await assert.rejects(
    f.service.query(
      p,
      { ...request, arguments: { query: 'wrong provider field' } },
      new AbortController().signal,
    ),
    { code: 'RESEARCH_SEARCH_ARGUMENT_INVALID' },
  );
  assert.equal(calls, 0);
  const result = await f.service.query(
    p,
    request,
    new AbortController().signal,
  );
  assert.equal(calls, 1);
  assert.deepEqual(result.links, ['https://publisher.example/reports']);
  assert.deepEqual(result.arguments, request.arguments);
  await f.service.configure(null);
  assert.equal(await f.service.snapshot(), null);
});

test('a discovered native identity is not silently trimmed while saving or dispatching', async () => {
  const toolName = 'lookup ';
  let calls = 0;
  const f = fixture(async (id, name) => {
    assert.equal(id, connectionId);
    assert.equal(name, toolName);
    calls++;
    return { content: [] };
  });
  f.mcp.tools = async () => ({
    items: [{ ...tools[0], name: toolName }],
    truncated: false,
  });
  await f.service.configure({ connectionId, toolName });
  assert.equal((await f.service.get())?.toolName, toolName);
  const provider = await f.service.snapshot();
  assert.ok(provider);
  await f.service.query(provider, request, new AbortController().signal);
  assert.equal(calls, 1);
});

test('bounded native search evidence retains URL leads after the excerpt without decoding a provider protocol', async () => {
  const f = fixture(async () => ({
    content: [
      {
        type: 'text',
        text: 'x'.repeat(25000) + ' https://publisher.example/later',
      },
    ],
    structuredContent: {
      results: [
        {
          url: 'https://other.example/news',
          title: 'Independent news',
          date: '2026-11-28',
        },
      ],
    },
  }));
  await f.service.configure(binding);
  const r = await f.service.query(
    (await f.service.snapshot())!,
    request,
    new AbortController().signal,
  );
  assert.equal(r.content[0]!.text.length, 24000);
  assert.equal(r.truncated, true);
  assert.ok(r.links.includes('https://publisher.example/later'));
  assert.ok(r.links.includes('https://other.example/news'));
});

test('clipped native search evidence retains complete characters and persists through the run store', async () => {
  const app = await setup();
  const source = 'x'.repeat(23999) + '😀';
  const f = fixture(async () => ({
    content: [{ type: 'text', text: source }],
  }));
  try {
    await f.service.configure(binding);
    const result = await f.service.query(
      (await f.service.snapshot())!,
      request,
      new AbortController().signal,
    );
    assert.equal(result.truncated, true);
    assert.equal(result.content[0].text.isWellFormed(), true);
    assert.ok(source.startsWith(result.content[0].text));
    const store = createResearchStore(app.db);
    const task = await store.save(
      undefined,
      researchTaskInput.parse({
        name: 'Unicode evidence',
        objective: 'Retain source search evidence',
      }),
    );
    const run = await store.start(task.id, 'manual');
    run.details.searches = [{ ...result, at: new Date().toISOString() }];
    await store.progress(run);
    assert.equal(
      (await store.getRun(run.id))?.details.searches?.[0].content[0].text,
      'x'.repeat(23999),
    );
  } finally {
    await app.db.close();
  }
});

test('an explicit search 429 survives another service instance and tool selection without extending its cooldown', async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    throw new CollectionError('HTTP_STATUS_429');
  });
  await f.service.configure(binding);
  await assert.rejects(
    f.service.query(
      (await f.service.snapshot())!,
      request,
      new AbortController().signal,
    ),
    { code: 'HTTP_STATUS_429' },
  );
  const before = [...f.values.entries()].find(([k]) => k.includes('cooldown'))!;
  const next = createResearchSearch({ settings: f.settings, mcp: f.mcp });
  await next.configure({ ...binding, toolName: 'other_lookup' });
  await assert.rejects(
    next.query(
      (await next.snapshot())!,
      { ...request, arguments: { term: 'another query' } },
      new AbortController().signal,
    ),
    { code: 'RESEARCH_SEARCH_RATE_LIMITED' },
  );
  assert.equal(calls, 1);
  assert.equal(f.values.get(before[0]), before[1]);
});

test('cancellation prevents search dispatch and a changed remote tool cannot retain a stale read-only grant', async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    return { content: [] };
  });
  await f.service.configure(binding);
  const p = (await f.service.snapshot())!;
  await assert.rejects(
    f.service.query(
      p,
      request,
      AbortSignal.abort(new CollectionError('RESEARCH_CANCELLED')),
    ),
    { code: 'RESEARCH_CANCELLED' },
  );
  assert.equal(calls, 0);
  const next = createResearchSearch({
    settings: f.settings,
    mcp: {
      ...f.mcp,
      tools: async () => ({
        items: [{ ...tools[0], annotations: { readOnlyHint: false } }],
        truncated: false,
      }),
    },
  });
  await assert.rejects(next.snapshot(), {
    code: 'RESEARCH_SEARCH_TOOL_INVALID',
  });
});
