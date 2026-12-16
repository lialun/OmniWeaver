import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { validateSearchArguments } from '../src/research/search-validation.ts';

const exec = promisify(execFile);
const fixture = fileURLToPath(
  new URL('./fixtures/native-search-validation.ts', import.meta.url),
);

for (const mode of [
  'native-schema',
  'cancel',
  'capacity',
  'bad-schema',
] as const) {
  test(
    `native search validation preserves ${mode} without blocking its host`,
    { timeout: 10000 },
    async () => {
      // A broken synchronous validator must fail this regression without wedging
      // the test runner's own deadline or leaving a CPU-bound process behind.
      const { stdout } = await exec(
        process.execPath,
        ['--max-old-space-size=192', fixture, mode],
        {
          timeout: 5000,
          killSignal: 'SIGKILL',
          maxBuffer: 16 * 1024,
        },
      );
      const result = JSON.parse(stdout.trim());
      assert.equal(result.mode, mode);
      assert.equal(result.calls, 1);
      if (mode === 'cancel') {
        assert.equal(result.cancelled, true);
        assert.equal(result.nativeValidationEntered, true);
      }
      if (mode === 'capacity') assert.equal(result.released, true);
      if (mode === 'native-schema')
        assert.equal(result.nativeReferencesAndPatterns, true);
      if (mode === 'bad-schema') assert.equal(result.safeSchemaFailure, true);
    },
  );
}

const dialectCases: Array<{
  name: string;
  schema: Record<string, unknown>;
  samples: Array<{ input: unknown; valid: boolean }>;
}> = [
  {
    name: 'implicit 2020-12 prefixItems',
    schema: {
      type: 'object',
      properties: {
        values: {
          type: 'array',
          prefixItems: [{ type: 'integer' }],
          items: false,
        },
      },
    },
    samples: [
      { input: { values: [1] }, valid: true },
      { input: { values: ['wrong'] }, valid: false },
      { input: { values: [1, 2] }, valid: false },
    ],
  },
  {
    name: 'explicit 2020-12 HTTP URI and fragment',
    schema: {
      $schema: 'http://json-schema.org/draft/2020-12/schema#',
      type: 'object',
      properties: { email: { type: 'string', format: 'email' } },
      required: ['email'],
    },
    samples: [
      { input: { email: 'reader@example.com' }, valid: true },
      { input: { email: 'invalid' }, valid: false },
    ],
  },
  {
    name: '2019-09 evaluated properties and date format',
    schema: {
      $schema: 'https://json-schema.org/draft/2019-09/schema',
      type: 'object',
      allOf: [{ properties: { day: { type: 'string', format: 'date' } } }],
      required: ['day'],
      unevaluatedProperties: false,
    },
    samples: [
      { input: { day: '2026-12-08' }, valid: true },
      { input: { day: '2026-02-30' }, valid: false },
      { input: { day: '2026-12-08', extra: true }, valid: false },
    ],
  },
  ...['07', '06'].map((version) => ({
    name: `draft-${version} references, patterns and tuple items`,
    schema: {
      $schema: `https://json-schema.org/draft-${version}/schema#`,
      type: 'object',
      definitions: { word: { type: 'string', pattern: '^[a-z]+$' } },
      properties: {
        row: {
          type: 'array',
          items: [{ $ref: '#/definitions/word' }, { type: 'integer' }],
          additionalItems: false,
        },
      },
      required: ['row'],
    },
    samples: [
      { input: { row: ['word', 2] }, valid: true },
      { input: { row: ['wrong1', 2] }, valid: false },
      { input: { row: ['word', 2, 'extra'] }, valid: false },
    ],
  })),
];

for (const example of dialectCases) {
  test(`native schema retains ${example.name}`, async () => {
    for (const { input, valid } of example.samples) {
      const original = JSON.stringify(input);
      assert.equal(
        await validateSearchArguments(
          example.schema,
          input,
          AbortSignal.timeout(3000),
        ),
        valid,
      );
      assert.equal(JSON.stringify(input), original);
    }
  });
}

test('unsupported dialects fail safely and do not poison a following validation', async () => {
  await assert.rejects(
    validateSearchArguments(
      { $schema: 'https://fixture-private.example/unknown' },
      {},
      AbortSignal.timeout(3000),
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error && 'code' in error);
      assert.equal(error.code, 'RESEARCH_SEARCH_TOOL_INVALID');
      assert.doesNotMatch(error.message, /fixture-private/);
      return true;
    },
  );
  assert.equal(
    await validateSearchArguments(
      { type: 'object' },
      {},
      AbortSignal.timeout(3000),
    ),
    true,
  );
});

test(
  'native structural uniqueness stays bounded for ordinary JSON payloads',
  { timeout: 8000 },
  async () => {
    const schema = {
      type: 'object',
      properties: { items: { type: 'array', uniqueItems: true } },
    };
    assert.equal(
      await validateSearchArguments(
        schema,
        { items: Array.from({ length: 40000 }, (_, id) => ({ id })) },
        AbortSignal.timeout(3000),
      ),
      true,
    );
    assert.equal(
      await validateSearchArguments(
        schema,
        { items: Array.from({ length: 60000 }, () => ({ id: 1 })) },
        AbortSignal.timeout(3000),
      ),
      false,
    );
    assert.equal(
      await validateSearchArguments(
        schema,
        {
          items: [
            { a: 1, b: 2 },
            { b: 2, a: 1 },
          ],
        },
        AbortSignal.timeout(3000),
      ),
      false,
    );
  },
);
