import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { CollectionError } from '@omniweaver/collector-engine';
import { createResearchSearch } from '../../applications/research/host/search.ts';

const values = new Map<string, string>();
let calls = 0;
const inputSchema = {
  type: 'object' as const,
  definitions: { term: { type: 'string', pattern: '^(a+)+$' } },
  properties: { term: { $ref: '#/definitions/term' } },
  required: ['term'],
  additionalProperties: false,
};
const search = createResearchSearch({
  settings: {
    get: async (key) => values.get(key),
    set: async (key, value) => {
      if (value) values.set(key, value);
      else values.delete(key);
    },
  },
  mcp: {
    tools: async () => ({
      items: [
        { name: 'lookup', inputSchema, annotations: { readOnlyHint: true } },
      ],
      truncated: false,
    }),
    call: async () => {
      calls++;
      return { content: [{ type: 'text', text: 'Fixture result' }] };
    },
  },
});
const provider = await search.configure({
  connectionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  toolName: 'lookup',
});
assert.ok(provider);
const request = (term: string) => ({
  query: 'Fixture',
  purpose: 'Verify native validation',
  arguments: { term },
});
const invalid = 'a'.repeat(30) + '!';
const mode = process.argv[2];
if (mode === 'cancel') {
  const controller = new AbortController();
  const validating = Promise.withResolvers<void>();
  const emit = Worker.prototype.emit;
  Worker.prototype.emit = function (event: string | symbol, ...args: unknown[]): boolean {
    if (event === 'message' && args[0] === 'validating') validating.resolve();
    return Reflect.apply(emit, this, [event, ...args]);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const began = performance.now();
  try {
    const rejected = assert.rejects(
      search.query(provider, request(invalid), controller.signal),
      { code: 'RESEARCH_CANCELLED' },
    );
    await validating.promise;
    // The native parser has compiled and entered validation; this is not just
    // cancellation during worker startup or module loading.
    timer = setTimeout(() => controller.abort(new CollectionError('RESEARCH_CANCELLED')), 100);
    await rejected;
    assert.equal(calls, 0);
    await search.query(provider, request('aaaa'), new AbortController().signal);
    assert.equal(
      calls,
      1,
      'The cancelled validator releases its execution ownership.',
    );
    console.log(
      JSON.stringify({
        mode,
        cancelled: true,
        nativeValidationEntered: true,
        calls,
        elapsedMs: Math.round(performance.now() - began),
      }),
    );
  } finally {
    Worker.prototype.emit = emit;
    clearTimeout(timer);
  }
} else if (mode === 'capacity') {
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const pending = controllers.map((controller) =>
    search.query(provider, request(invalid), controller.signal).then(
      (value) => ({ value }),
      (error) => ({ error }),
    ),
  );
  try {
    await assert.rejects(
      search.query(provider, request(invalid), new AbortController().signal),
      { code: 'RESEARCH_SEARCH_VALIDATION_BUSY' },
    );
  } finally {
    controllers.forEach((controller) =>
      controller.abort(new CollectionError('RESEARCH_CANCELLED')),
    );
  }
  const settled = await Promise.all(pending);
  assert.ok(
    settled.every(
      (result) =>
        'error' in result && result.error.code === 'RESEARCH_CANCELLED',
    ),
  );
  assert.equal(calls, 0);
  await search.query(provider, request('aaaa'), new AbortController().signal);
  assert.equal(calls, 1);
  console.log(JSON.stringify({ mode, bounded: true, released: true, calls }));
} else if (mode === 'native-schema') {
  await search.query(provider, request('aaaa'), new AbortController().signal);
  await assert.rejects(
    search.query(provider, request('bbbb'), new AbortController().signal),
    { code: 'RESEARCH_SEARCH_ARGUMENT_INVALID' },
  );
  assert.equal(calls, 1);
  console.log(
    JSON.stringify({ mode, nativeReferencesAndPatterns: true, calls }),
  );
} else if (mode === 'bad-schema') {
  for (let attempt = 0; attempt < 5; attempt++) {
    await assert.rejects(
      search.query(
        {
          ...provider,
          inputSchema: {
            type: 'object',
            properties: { term: { $ref: '#/fixture-private-schema' } },
          },
        },
        request('aaaa'),
        new AbortController().signal,
      ),
      (error) => {
        assert.ok(error instanceof CollectionError);
        assert.equal(error.code, 'RESEARCH_SEARCH_TOOL_INVALID');
        assert.doesNotMatch(error.message, /fixture-private/);
        return true;
      },
    );
  }
  assert.equal(calls, 0);
  await search.query(provider, request('aaaa'), new AbortController().signal);
  assert.equal(calls, 1);
  console.log(JSON.stringify({ mode, safeSchemaFailure: true, calls }));
} else throw Error('FIXTURE_MODE_REQUIRED');
