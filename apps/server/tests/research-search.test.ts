import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CollectionError } from '@omniweaver/collector-engine';
import { createResearchSearch } from '../src/research/search.ts';

const connectionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const binding = { connectionId, toolName: 'lookup' };
const schema = {
  type: 'object',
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
  const mcp = { tools: async () => ({ items: tools, truncated: false }), call };
  return {
    service: createResearchSearch({ settings, mcp }),
    values,
    settings,
    mcp,
  };
}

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
