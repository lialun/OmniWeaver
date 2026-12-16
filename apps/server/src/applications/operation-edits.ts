import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import { marketName } from './operation-names.ts';
import {
  operationSchema,
  validOperations,
  type Operation,
} from './operations.ts';

const name = operationSchema.shape.name;
const edits = z.record(name, operationSchema);
export const localOperations = z.record(marketName, edits);
export const operationTrial = z.strictObject({
  id: marketName,
  revision: z.int().positive(),
  operation: operationSchema,
  input: z.record(z.string(), z.unknown()),
  result: z.unknown().optional(),
});
export const operationRead = z.strictObject({
  id: marketName,
  name: name.optional(),
});
export const operationChange = z.discriminatedUnion('action', [
  z.strictObject({
    id: marketName,
    revision: z.int().positive(),
    action: z.literal('save'),
    operation: operationSchema,
  }),
  z.strictObject({
    id: marketName,
    revision: z.int().positive(),
    action: z.literal('reset'),
    name,
  }),
]);
export const operationResolutions = z.record(name, operationSchema.nullable());
type Edits = z.infer<typeof edits>;
type Resolutions = z.infer<typeof operationResolutions>;

export function effectiveOperations(
  id: string,
  original: Operation[] | undefined,
  local: Edits = {},
) {
  if (!original) {
    if (Object.keys(local).length)
      throw new CollectionError('APPLICATION_INCOMPATIBLE');
    return undefined;
  }
  const map = new Map(original.map((op) => [op.name, op]));
  for (const [key, op] of Object.entries(local)) {
    const base = map.get(key);
    // Neither an override nor an upgrade resolution can acquire another binding.
    if (
      key !== op.name ||
      (op.handler.kind === 'binding' && base?.handler.kind !== 'binding') ||
      (base && base.handler.kind !== op.handler.kind) ||
      (base?.handler.kind === 'variant' &&
        op.handler.kind === 'variant' &&
        base.handler.key !== op.handler.key)
    )
      throw new CollectionError('APPLICATION_INCOMPATIBLE');
    map.set(key, op);
  }
  const result = [...map.values()];
  if (
    result.length > 128 ||
    !validOperations(id, result) ||
    Buffer.byteLength(JSON.stringify(local)) > 512 * 1024
  )
    throw new CollectionError('APPLICATION_MANIFEST_INVALID');
  return result;
}

export function compareOperations(
  original: Operation[] | undefined,
  incoming: Operation[] | undefined,
  local: Edits = {},
) {
  return Object.entries(local).map(([key, current]) => {
    const base = original?.find((op) => op.name === key) ?? null;
    const next = incoming?.find((op) => op.name === key) ?? null;
    return {
      key,
      original: base,
      current,
      incoming: next,
      conflict:
        !isDeepStrictEqual(base, next) && !isDeepStrictEqual(current, next),
    };
  });
}
// A remembered operation name must not acquire a write effect or be
// redirected to another service. A different target needs a new name.
export function assertWriteTargets(
  previous: Operation[] = [],
  incoming: Operation[] = [],
) {
  const after = new Map(incoming.map((op) => [op.name, op.handler]));
  for (const { name, handler } of previous) {
    const next = after.get(name);
    if (!next || (handler.kind !== 'variant' && next.kind !== 'variant'))
      continue;
    if (
      handler.kind !== 'variant' ||
      next.kind !== 'variant' ||
      handler.key !== next.key
    )
      throw new CollectionError('APPLICATION_INCOMPATIBLE');
  }
}
export function resolveOperations(
  id: string,
  original: Operation[] | undefined,
  incoming: Operation[] | undefined,
  local: Edits = {},
  resolutions: Resolutions = {},
) {
  const changes = compareOperations(original, incoming, local);
  for (const key of Object.keys(resolutions))
    if (!changes.some((c) => c.key === key && c.conflict))
      throw new CollectionError('APPLICATION_MERGE_REQUIRED');
  const next: Edits = {};
  for (const change of changes) {
    const { key, current, conflict } = change;
    if (conflict && !Object.hasOwn(resolutions, key))
      throw new CollectionError('APPLICATION_MERGE_REQUIRED');
    const value = conflict ? resolutions[key] : current;
    if (value && !isDeepStrictEqual(value, change.incoming)) next[key] = value;
  }
  assertWriteTargets(original, incoming);
  assertWriteTargets(
    effectiveOperations(id, original, local),
    effectiveOperations(id, incoming, next),
  );
  return next;
}
