import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import {
  compile,
  type ExecuteOptions,
  type JsonValue,
} from '@omniweaver/runtime';
import { applicationId } from './native.ts';
import { computationOwner } from './operation-names.ts';
import { preparationRule } from './bindings/grants.ts';
import {
  binding,
  projectable,
  paged,
  sourceContextQueries,
  listQueries,
} from './bindings/grants.ts';

const key = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/)
  .refine((k) => !Object.hasOwn(Object.prototype, k));
const fields = z
  .record(key, z.enum(['string', 'number', 'boolean', 'integer']))
  .refine((shape) => Object.keys(shape).length <= 32);
const selectedField = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,79}$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name));
const code = z.string().trim().min(1).max(16384);
const label = z.strictObject({
  zh: z.string().trim().min(1).max(100),
  en: z.string().trim().min(1).max(100),
});
export const operationSchema = z.strictObject({
  progress: label.optional().describe('Localized tool label in chat activity.'),
  discoveryStep: label
    .optional()
    .describe('Localized label for a recorded discovery step.'),
  name: key,
  entry: z
    .strictObject({
      target: z.enum(['workspace', 'source']),
      englishTitle: z.string().trim().min(1).max(160).optional(),
      when: z.enum(['always', 'failed', 'succeeded', 'neverRun']).optional(),
    })
    .optional()
    .describe(
      'Optional read-only Web shortcut. Source entries require sourceId and receive the selected source ID automatically.',
    ),
  fieldTitles: z
    .record(key, z.string().trim().min(1).max(100))
    .optional()
    .describe('Display labels for declared compute input fields.'),
  direct: z.boolean().optional(),
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(8192),
  group: z.enum([
    'adapters',
    'auth',
    'records',
    'repairs',
    'reports',
    'research',
    'runs-items',
    'settings',
    'sources',
    'tables',
    'tasks',
    'topics',
    'services',
  ]),
  handler: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('binding'),
      key,
      defaultLimit: z.int().positive().max(100).optional(),
      code: code.optional(),
      prepare: code
        .optional()
        .describe(
          'Optional pre-write function for approved display fields. Read platform_operations_get with name for writable paths. Return a partial object of supplied strings only.',
        ),
    }),
    z.strictObject({
      kind: z.literal('compute'),
      input: fields,
      optional: z
        .array(key)
        .max(32)
        .optional()
        .describe(
          'Names of declared inputs that may be omitted. Preserve old calls when adding a field.',
        ),
      code,
      workflow: z
        .boolean()
        .optional()
        .describe(
          'Allow explicit workflow node grants for this pure computation. Defaults to off.',
        ),
    }),
    z.strictObject({
      kind: z.literal('project'),
      key,
      code,
      itemFields: z
        .array(selectedField)
        .min(1)
        .max(32)
        .refine((values) => new Set(values).size === values.length)
        .optional()
        .describe(
          'For list results pass only these fields of each item to the isolated computation. Omit other fields and metadata.',
        ),
    }),
    z
      .strictObject({ kind: z.literal('variant'), key, code })
      .describe(
        'A named write variant of a declared same-app binding. Its function may only normalize present, permitted display fields. All original permissions, inputs and side effects still apply.',
      ),
  ]),
});
export type Operation = z.infer<typeof operationSchema>;
export function workflowComputations(ops: Operation[] = []) {
  return ops.flatMap((operation) =>
    operation.handler.kind === 'compute' && operation.handler.workflow
      ? [operation.name]
      : [],
  );
}
export function validOperationEntry({
  handler,
  entry,
  fieldTitles,
}: Pick<Operation, 'handler' | 'entry' | 'fieldTitles'>) {
  if (
    handler.kind === 'project' &&
    handler.itemFields &&
    !listQueries.has(handler.key)
  )
    return false;
  if (
    handler.kind === 'compute' &&
    handler.optional &&
    (new Set(handler.optional).size !== handler.optional.length ||
      handler.optional.some((field) => !Object.hasOwn(handler.input, field)) ||
      (entry?.target === 'source' && handler.optional.includes('sourceId')))
  )
    return false;
  if (
    fieldTitles &&
    (handler.kind !== 'compute' ||
      Object.keys(fieldTitles).some(
        (field) => !Object.hasOwn(handler.input, field),
      ))
  )
    return false;
  if (entry) {
    if (handler.kind !== 'compute' && handler.kind !== 'project') return false;
    if (entry.target === 'workspace' && entry.when !== undefined) return false;
    if (
      entry.target === 'source' &&
      (handler.kind === 'compute'
        ? handler.input.sourceId !== 'string'
        : !sourceContextQueries.has(handler.key))
    )
      return false;
  }
  return true;
}
export function validOperations(id: string, ops: Operation[] = []) {
  const native = applicationId.safeParse(id).success;
  if (ops.filter((op) => op.direct).length > 5) return false;
  const seen = new Set<string>();
  for (const { name, handler, direct, entry, fieldTitles } of ops) {
    if (!validOperationEntry({ handler, entry, fieldTitles })) return false;
    if (seen.has(name)) return false;
    seen.add(name);
    if (!native) {
      if (
        handler.kind !== 'compute' ||
        direct ||
        entry?.target === 'source' ||
        computationOwner(name) !== id
      )
        return false;
      continue;
    }
    if (handler.kind !== 'compute' && binding(handler.key)?.id !== id)
      return false;
    if (
      handler.kind === 'project' &&
      (!ops.some(
        (o) => o.name === handler.key && o.handler.kind === 'binding',
      ) ||
        !projectable.has(handler.key))
    )
      return false;
    if (
      handler.kind === 'variant' &&
      (direct ||
        !preparationRule(handler.key) ||
        !ops.some(
          (o) => o.name === handler.key && o.handler.kind === 'binding',
        ))
    )
      return false;
    if (handler.kind === 'binding') {
      if (
        name !== handler.key ||
        (handler.defaultLimit !== undefined && !paged.has(name)) ||
        (handler.prepare !== undefined &&
          (!preparationRule(name) || handler.code !== undefined)) ||
        (handler.code !== undefined && !projectable.has(name))
      )
        return false;
    } else if (
      !name.startsWith(id + '__') ||
      name.length === id.length + 2 ||
      binding(name)
    )
      return false;
  }
  return true;
}
export function projectionData(handler: Operation['handler'], result: unknown) {
  if (handler.kind !== 'project' || !handler.itemFields) return result;
  const fields = handler.itemFields;
  if (
    !result ||
    typeof result !== 'object' ||
    !('items' in result) ||
    !Array.isArray(result.items)
  )
    throw new CollectionError('TOOL_OUTPUT_INVALID');
  return {
    items: result.items.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        throw new CollectionError('TOOL_OUTPUT_INVALID');
      return Object.fromEntries(
        fields
          .filter((name) => Object.hasOwn(item, name))
          .map((name) => [name, item[name]]),
      );
    }),
  };
}
export function inputShape(
  fields: Record<string, string>,
  titles?: Record<string, string>,
  optional: readonly string[] = [],
) {
  return z.strictObject(
    Object.fromEntries(
      Object.entries(fields).map(([key, type]) => {
        const field =
          type === 'string'
            ? z.string().max(8192)
            : type === 'number'
              ? z.number()
              : type === 'integer'
                ? z.int()
                : z.boolean();
        const value = optional.includes(key) ? field.optional() : field;
        return [
          key,
          titles?.[key] ? value.meta({ title: titles[key] }) : value,
        ];
      }),
    ),
  );
}
const contract = {
  moduleName: '@omniweaver/operation',
  declarations:
    'export type Input = { input: Record<string,unknown>; result?: unknown };',
  entryCheck:
    "import run from './entry.js'; import type {Input} from '@omniweaver/operation'; const checked:(ctx:Input)=>unknown=run;",
};
async function prepare(source: string, signal?: AbortSignal) {
  const prepared = await compile(source, contract, { signal });
  if (Object.keys(prepared.dependencies ?? {}).length)
    throw new CollectionError('APPLICATION_INCOMPATIBLE');
  return prepared;
}
export async function checkOperations(
  ops: Operation[] = [],
  signal?: AbortSignal,
) {
  for (const { handler } of ops) {
    if (handler.code) await prepare(handler.code, signal);
    if (handler.kind === 'binding' && handler.prepare)
      await prepare(handler.prepare, signal);
  }
}
export type OperationExecutor = (options: ExecuteOptions) => Promise<JsonValue>;
export async function runOperation(
  execute: OperationExecutor | undefined,
  source: string,
  data: unknown,
  signal?: AbortSignal,
) {
  if (!execute) throw new CollectionError('SANDBOX_UNAVAILABLE');
  const payload = JSON.stringify(data);
  if (Buffer.byteLength(payload) > 65536)
    throw new CollectionError('INVALID_ARGUMENT');
  const prepared = await prepare(source, signal);
  const result = await execute({
    prepared,
    input: JSON.parse(payload),
    capabilities: {},
    contextFactory: '(input)=>input',
    waitForCapacity: true,
    limits: { timeoutMs: 5000, maxMessageChars: 65536, maxCalls: 1 },
    signal: AbortSignal.any([
      AbortSignal.timeout(10000),
      ...(signal ? [signal] : []),
    ]),
  });
  // Guest values must not be interpreted as host-managed attachments.
  return { result };
}

// The only caller of the service is the registry, after this function has
// returned and both the catalog revision and the service schema were checked.
export async function prepareWrite(
  execute: OperationExecutor | undefined,
  key: string,
  source: string,
  request: unknown,
  signal?: AbortSignal,
) {
  const rule = preparationRule(key);
  if (!rule) throw new CollectionError('APPLICATION_INCOMPATIBLE');
  const record = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  if (!record(request)) throw new CollectionError('INVALID_ARGUMENT');
  const containers = rule.containers.filter(
    (k) => Object.hasOwn(request, k) && record(request[k]),
  );
  if (containers.length > 1) throw new CollectionError('INVALID_ARGUMENT');
  const container = containers[0];
  const data = rule.containers.length ? request[container] : request;
  const input: Record<string, string> = {};
  if (record(data))
    for (const [field, max] of Object.entries(rule.fields)) {
      const v = data[field];
      if (!Object.hasOwn(data, field) || v === undefined) continue;
      if (typeof v !== 'string' || v.length > max)
        throw new CollectionError('INVALID_ARGUMENT');
      input[field] = field === 'description' ? v : v.trim();
    }
  if (!Object.keys(input).length) return { fields: {}, request, skipped: true };
  const { result } = await runOperation(execute, source, { input }, signal);
  if (!record(result)) throw new CollectionError('TOOL_OUTPUT_INVALID');
  for (const [name, value] of Object.entries(result)) {
    if (
      !Object.hasOwn(input, name) ||
      typeof value !== 'string' ||
      value.length > rule.fields[name] ||
      (name !== 'description' && !value.trim())
    )
      throw new CollectionError('TOOL_OUTPUT_INVALID');
    if (name !== 'description') result[name] = value.trim();
  }
  const fields = { ...input, ...result };
  const values = { ...(data as Record<string, unknown>), ...result };
  return {
    fields,
    request: container ? { ...request, [container]: values } : values,
    skipped: false,
  };
}
