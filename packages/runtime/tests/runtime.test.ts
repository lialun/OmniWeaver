import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile } from '../src/index.ts';
import { fixtureExecute as execute } from '../src/testing.ts';
import type { ExecuteOptions } from '../src/index.ts';

const contract = {
  moduleName: '@omniweaver/test-sdk',
  declarations: 'export type TestValue = string;',
  entryCheck: `import entry from './entry.js'; const fn: (ctx: unknown) => Promise<unknown> = entry; export { fn };`,
};
const raw = (
  code: string,
  rest: Partial<ExecuteOptions> = {},
): ExecuteOptions => ({
  prepared: { code, hash: 'test' },
  input: {},
  contextFactory: '(input, call) => ({ input, call })',
  capabilities: {},
  ...rest,
});

test('runtime compiles and executes generic logic without collection concepts', async () => {
  const prepared = await compile(
    'export default async function (ctx: unknown) { return { sum: 3 + 4 }; }',
    contract,
  );
  assert.deepEqual(await execute(raw(prepared.code)), { sum: 7 });
});

test('QuickJS fixture has no Node globals and is never the production Node executor', async () => {
  const result = await execute(
    raw(`export default async function (ctx) { return [
    typeof process, typeof require, typeof fetch, typeof Buffer,
    await ctx.call.constructor('return typeof process')(),
    ({}).constructor.constructor('return typeof require')()
  ]; }`),
  );
  assert.deepEqual(result, Array(6).fill('undefined'));
  await assert.rejects(
    execute(
      raw(`export default async function () { return import('node:fs'); }`),
    ),
    /IMPORT_DENIED|SANDBOX_/,
  );
  const native = await compile(
    `import fs from 'node:fs'; export default async function () { return typeof fs.readFile; }`,
    contract,
  );
  assert.match(native.code, /node:fs/);
});

test('only registered capabilities are callable and host error details stay private', async () => {
  const code = `export default async function (ctx) {
    const messages = [];
    for (const name of ['constructor', 'secret', 'fail']) {
      try { await ctx.call(name, []); } catch (e) { messages.push(e.message); }
    }
    return messages;
  }`;
  assert.deepEqual(
    await execute(
      raw(code, {
        capabilities: {
          fail: async () => {
            throw new Error('/private/host/.env secret');
          },
        },
      }),
    ),
    ['CAPABILITY_DENIED', 'CAPABILITY_DENIED', 'CAPABILITY_FAILED'],
  );
});

test('asynchronous capability returns JSON and per-task state is isolated', async () => {
  assert.deepEqual(
    await execute(
      raw(
        `export default async function(ctx) { globalThis.leak = 1; return ctx.call('sum', [2,3]); }`,
        {
          capabilities: {
            sum: async (args) => Number(args[0]) + Number(args[1]),
          },
        },
      ),
    ),
    5,
  );
  assert.equal(
    await execute(
      raw(`export default async function() { return typeof globalThis.leak; }`),
    ),
    'undefined',
  );
});

test('deadline stops CPU loop, unresolved promise and infinite microtasks', async () => {
  for (const body of [
    'while(true) {}',
    'await new Promise(() => {});',
    'while(true) { await Promise.resolve(); }',
  ]) {
    await assert.rejects(
      execute(
        raw(`export default async function() { ${body} return null; }`, {
          limits: { timeoutMs: 300 },
        }),
      ),
      /SANDBOX_/,
    );
  }
});

test('cancellation propagates to pending host capabilities', async () => {
  const controller = new AbortController();
  let aborted = false;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const running = execute(
    raw(`export default async function(ctx) { return ctx.call('wait', []); }`, {
      signal: controller.signal,
      capabilities: {
        wait: async (_args, signal) => {
          started();
          return new Promise((resolve) =>
            signal.addEventListener(
              'abort',
              () => {
                aborted = true;
                resolve(null);
              },
              { once: true },
            ),
          );
        },
      },
    }),
  );
  await ready;
  controller.abort();
  await assert.rejects(running, /EXECUTION_CANCELLED/);
  assert.equal(aborted, true);
});

test('memory, output and capability-call limits fail safely', async () => {
  await assert.rejects(
    execute(
      raw(
        `export default async function() { const a=[]; while(true) a.push(new Array(100000).fill(1)); }`,
        {
          limits: { memoryBytes: 2 * 1024 * 1024, timeoutMs: 2000 },
        },
      ),
    ),
    /SANDBOX_/,
  );
  await assert.rejects(
    execute(
      raw(`export default async function() { return 'x'.repeat(3000); }`, {
        limits: { maxMessageChars: 500 },
      }),
    ),
    /SANDBOX_|OUTPUT_/,
  );
  let calls = 0;
  await assert.rejects(
    execute(
      raw(
        `export default async function(ctx) {
    return Promise.all(Array.from({length:20}, () => ctx.call('read', [])));
  }`,
        {
          capabilities: {
            read: async () => {
              calls++;
              return null;
            },
          },
          limits: { maxCalls: 2 },
        },
      ),
    ),
    /SANDBOX_|CALL_LIMIT/,
  );
  assert.ok(calls <= 2);
  assert.equal(
    await execute(raw(`export default async function() { return 'ok'; }`)),
    'ok',
  );
});

test('guest failures keep their code and never carry a dumped JSON object', async () => {
  for (const message of [
    'BROWSER_TIMEOUT',
    'FIXTURE_PUBLIC_FAILURE: Safe user sentence',
  ]) {
    await assert.rejects(
      execute(
        raw(
          `export default async function() { throw new Error(${JSON.stringify(message)}); }`,
        ),
      ),
      (error: Error) =>
        error.message === message &&
        !error.message.includes('{') &&
        !error.message.includes('stack'),
    );
  }
  await assert.rejects(
    execute(
      raw(
        `export default async function() { throw new Error('broken edit'); }`,
      ),
    ),
    (error: Error) =>
      error.message === 'SANDBOX_EXECUTION_FAILED: broken edit' &&
      !error.message.includes('{') &&
      !error.message.includes('stack'),
  );
});

test('dynamic modules retain separate scopes, import aliases and checked exports', async () => {
  const source = `import type { TestValue } from '@omniweaver/test-sdk';
    import { value as first } from '@example/first';
    import { value as second } from '@example/second';
    const secret: TestValue = 'entry';
    export default async function(ctx: unknown) { return [secret, first(), second()]; }`;
  const modules = {
    '@example/first': `import type { TestValue } from '@omniweaver/test-sdk';
      const secret: TestValue = 'first'; export function value() { return secret; }`,
    '@example/second': `import type { TestValue } from '@omniweaver/test-sdk';
      const secret: TestValue = 'second'; export function value() { return secret; }`,
  };
  const prepared = await compile(source, contract, { modules });
  assert.deepEqual(await execute(raw(prepared.code)), [
    'entry',
    'first',
    'second',
  ]);
  await assert.rejects(
    compile(source.replace('value as first', 'missing as first'), contract, {
      modules,
    }),
    /TYPE_ERROR.*no exported member/,
  );
  await assert.rejects(
    compile(source, contract, { modules, maxSourceBytes: source.length }),
    /SOURCE_LIMIT/,
  );
  const changed = await compile(source, contract, {
    modules: {
      ...modules,
      '@example/first': modules['@example/first'].replace(
        "'first'",
        "'updated'",
      ),
    },
  });
  assert.notEqual(changed.hash, prepared.hash);
});

test('dynamic-module bundling keeps guest dependencies external and never reads host files', async () => {
  const prepared = await compile(
    `import { value } from '@example/module'; export default async function(ctx: unknown) { return value(); }`,
    contract,
    {
      modules: {
        '@example/module': `import fs from 'node:fs'; import secret from '/private/host-secret.json'; import pkg from 'example-package'; export function value() { return [fs, secret, pkg]; }`,
      },
      dependencies: { 'example-package': '1.0.0' },
    },
  );
  assert.match(prepared.code, /from "node:fs"/);
  assert.match(prepared.code, /from "\/private\/host-secret.json"/);
  assert.deepEqual(prepared.dependencies, { 'example-package': '1.0.0' });
});
