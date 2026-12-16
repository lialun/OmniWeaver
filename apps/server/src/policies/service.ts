import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import {
  compile,
  type ExecuteOptions,
  type JsonValue,
} from '@omniweaver/runtime';
import type { SettingsStore } from '../persistence/settings.ts';
import {
  code,
  facts,
  validators,
  policyId,
  policyTrial,
  policySamples,
  examples,
  invalid,
  type Input,
  type Decision,
  type Id,
} from './bindings.ts';
export { policyId, policyTrial, policySamples } from './bindings.ts';
export const policyChange = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('save'),
    trial: policyTrial,
    expectedRevision: z.uuid().nullable(),
    expectedHash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({
    action: z.literal('rollback'),
    id: policyId,
    expectedRevision: z.uuid(),
  }),
  z.strictObject({
    action: z.literal('reset'),
    id: policyId,
    expectedRevision: z.uuid(),
  }),
]);
export const policyRecord = z.strictObject({
  code: code.nullable(),
  revision: z.uuid(),
  previous: code.nullable(),
});
export type Policy<K extends Id> = (
  input: Input[K],
  signal?: AbortSignal,
) => Promise<Decision[K]>;
export const policyKey = (id: Id) => 'business_policy_' + id;
const hash = (id: Id, value: string) =>
  createHash('sha256')
    .update(id + '\0' + value)
    .digest('hex');
// Interface files belong to the host. Never derive declarations from an
// installed release or an instance implementation.
export async function policyContract(id: Id) {
  const name = policyId.parse(id);
  return {
    moduleName: '@omniweaver/policy',
    declarations: await readFile(
      new URL('./contracts/' + name + '.ts', import.meta.url),
      'utf8',
    ),
    entryCheck: `import decide from './entry.js';
import type { Input, ${name === 'research' ? 'VerificationPlan as Decision' : 'Decision'} } from '@omniweaver/policy';
const checked: (input: Input) => Decision = decide;`,
  };
}

export function createPolicies(
  store: SettingsStore,
  execute: (options: ExecuteOptions) => Promise<JsonValue>,
  installed: (id: Id) => Promise<string>,
) {
  async function lookup(id: Id) {
    const value = await store.get(policyKey(id));
    if (!value) return null;
    try {
      return policyRecord.parse(JSON.parse(value));
    } catch {
      throw invalid();
    }
  }
  async function get(id: Id) {
    id = policyId.parse(id);
    const current = await lookup(id);
    const original = await installed(id);
    const value = current?.code ?? original;
    return {
      id,
      code: value,
      hash: hash(id, value),
      revision: current?.revision ?? null,
      usingDefault: !current?.code,
      defaultCode: original,
      declarations: (await policyContract(id)).declarations,
      sample: examples[id],
      ...(policySamples(id).length > 1 ? { samples: policySamples(id) } : {}),
    };
  }
  async function evaluator<K extends Id>(
    id: K,
    source: string | null,
    run = execute,
  ): Promise<Policy<K>> {
    const code = source ?? (await installed(id));
    const contract = await policyContract(id);
    return async (input, signal) => {
      const prepared = await compile(code, contract, { signal });
      if (Object.keys(prepared.dependencies ?? {}).length)
        throw new CollectionError(
          'POLICY_DEPENDENCIES',
          '决策规则仅支持独立代码。',
        );
      try {
        const current = facts[id].parse(input);
        const value = await run({
          prepared,
          input: current,
          contextFactory: '(input)=>input',
          capabilities: {},
          waitForCapacity: true,
          limits: { timeoutMs: 5000, maxMessageChars: 65536, maxCalls: 1 },
          signal: AbortSignal.any([
            AbortSignal.timeout(10000),
            ...(signal ? [signal] : []),
          ]),
        });
        return validators[id](current as Input[K], value);
      } catch (error) {
        signal?.throwIfAborted();
        if (
          error instanceof Error &&
          [
            'EXECUTION_LIMIT',
            'SANDBOX_UNAVAILABLE',
            'SANDBOX_TIMEOUT',
          ].includes(error.message)
        )
          throw new CollectionError(error.message);
        throw invalid();
      }
    };
  }
  async function snapshot<K extends Id>(id: K, run = execute) {
    const current = await lookup(id);
    return Object.assign(await evaluator(id, current?.code ?? null, run), {
      revision: current?.revision ?? null,
    });
  }
  async function preview(input: unknown, signal?: AbortSignal) {
    const trial = policyTrial.parse(input);
    const decide = await evaluator(trial.id, trial.code);
    return {
      id: trial.id,
      hash: hash(trial.id, trial.code),
      decision: await decide(trial.sample, signal),
    };
  }

  async function change(input: unknown, signal?: AbortSignal) {
    const op = policyChange.parse(input);
    const id = op.action === 'save' ? op.trial.id : op.id;
    const stale = () =>
      new CollectionError(
        'POLICY_CHANGED',
        '规则或试跑内容已改变，请读取当前版本并重新验证。',
      );
    if (op.action === 'save') {
      if (hash(id, op.trial.code) !== op.expectedHash) throw stale();
      await preview(op.trial, signal);
      // A valid plan is insufficient when later branches can return illegal
      // actions. Check all shipped phase examples before activating a flow.
      if (policySamples(id).length > 1) {
        const run = await evaluator<Id>(id, op.trial.code);
        for (const sample of policySamples(id)) {
          signal?.throwIfAborted();
          await run(sample, signal);
        }
      }
    }
    return serializePolicies(store, async () => {
      const current = await lookup(id);
      if ((current?.revision ?? null) !== op.expectedRevision) throw stale();
      signal?.throwIfAborted();
      const next =
        op.action === 'save'
          ? op.trial.code
          : op.action === 'rollback'
            ? current!.previous
            : null;
      const revision = randomUUID();
      await store.set(
        policyKey(id),
        JSON.stringify({
          code: next,
          revision,
          previous: current?.code ?? null,
        }),
      );
      return { id, revision, usingDefault: next === null };
    });
  }
  return { get, preview, change, snapshot };
}
export type PolicyService = ReturnType<typeof createPolicies>;

// A release and an ordinary policy edit share the same single-host commit order.
// Compilation and AI review happen before this short section.
const writers = new WeakMap<SettingsStore, Promise<void>>();
export function serializePolicies<T>(
  store: SettingsStore,
  commit: () => Promise<T>,
) {
  const work = (writers.get(store) ?? Promise.resolve()).then(commit);
  writers.set(
    store,
    work.then(
      () => {},
      () => {},
    ),
  );
  return work;
}
