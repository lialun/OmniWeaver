import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { CollectionError } from '@omniweaver/collector-engine';
import {
  appendsOptionalFields,
  prepareTable,
  tableDefinition,
} from '../tables/service.ts';
import type { BundleRecord } from './bundles.ts';
import type { TaskStore } from '../persistence/task-store.ts';
import { businessName } from './services.ts';

// Bind a publisher by public operation, never by the exporting instance's UUID.
export const portableTable = tableDefinition
  .omit({ publisherTaskId: true })
  .extend({
    publisher: businessName
      .optional()
      .describe(
        'Optional publishing service in this application. Must declare write access to this table.',
      ),
  });
export type PortableTable = z.output<typeof portableTable>;
export type TablePlan = {
  original: PortableTable | null;
  current: PortableTable | null;
  incoming: PortableTable;
  definition: PortableTable;
  revision?: number;
  customized: boolean;
  changed: boolean;
};

export function portableDefinition(
  raw: unknown,
  members: Record<string, string>,
): PortableTable {
  const { publisherTaskId, ...definition } = tableDefinition.parse(raw);
  const publisher =
    publisherTaskId &&
    Object.keys(members).find((name) => members[name] === publisherTaskId);
  if (publisherTaskId && !publisher)
    throw new CollectionError(
      'APPLICATION_INCOMPATIBLE',
      '数据表已绑定到包外的发布任务。',
    );
  return { ...definition, ...(publisher ? { publisher } : {}) };
}

export async function reviewTables(
  store: TaskStore,
  previous: BundleRecord | undefined,
  incoming: PortableTable[],
  merged: Record<string, PortableTable>,
) {
  const ids = new Set(incoming.map((t) => t.id));
  if (
    ids.size !== incoming.length ||
    Object.keys(merged).some((id) => !ids.has(id))
  )
    throw new CollectionError(
      'INVALID_ARGUMENT',
      '表名重复或包含未声明的合并结果。',
    );
  if (previous?.tableIds?.some((id) => !ids.has(id)))
    throw new CollectionError(
      'APPLICATION_INCOMPATIBLE',
      '升级不能直接删除或重命名数据表。',
    );
  if (previous?.withdrawn && (previous.tableIds?.length ?? 0) !== ids.size)
    throw new CollectionError('APPLICATION_INCOMPATIBLE');
  if (!ids.size) return [];
  const { original, live } = await store.bundleTableDefinitions(previous?.id, [
    ...ids,
  ]);
  return incoming.map((candidate): TablePlan => {
    const id = candidate.id;
    const existing = live.get(id);
    const owned = previous?.tableIds?.includes(id);
    if (!owned && existing)
      throw new CollectionError(
        'TABLE_IN_USE',
        '已有同名数据表，请使用新的标识。',
      );
    if (owned && (!existing || !Object.hasOwn(original, id)))
      throw new CollectionError('APPLICATION_BASE_MISSING');
    const base = owned ? portableTable.parse(original[id]) : null;
    let current: PortableTable | null = null;
    if (existing) {
      current = portableDefinition(existing.definition, previous!.members);
      if (existing.revision !== previous?.tableRevisions?.[id])
        throw new CollectionError('TABLE_REVISION_CONFLICT');
    }
    const customized = !isDeepStrictEqual(base, current);
    if (previous?.withdrawn) {
      if (
        !current ||
        !existing ||
        existing.revision !== previous.withdrawn.tables[id] ||
        !isDeepStrictEqual(base, candidate)
      )
        throw new CollectionError('TABLE_REVISION_CONFLICT');
      return {
        original: base,
        current,
        incoming: candidate,
        definition: current,
        revision: existing.revision,
        customized,
        changed: false,
      };
    }
    const resolution = Object.hasOwn(merged, id) ? merged[id] : undefined;
    if (resolution && (!customized || resolution.id !== id))
      throw new CollectionError('INVALID_ARGUMENT');
    const definition = resolution ?? candidate;
    for (const entry of resolution ? [candidate, resolution] : [candidate]) {
      const { publisher: _, ...fields } = entry;
      prepareTable(fields);
    }
    const { publisher } = definition;
    if (
      current &&
      (publisher !== current.publisher ||
        (!isDeepStrictEqual(current.schema, definition.schema) &&
          !appendsOptionalFields(current.schema, definition.schema)))
    ) {
      if (!customized || resolution)
        throw new CollectionError(
          'APPLICATION_INCOMPATIBLE',
          '只能保留发布方并追加可选字段。需要改变现有字段时请先迁移数据。',
        );
    }
    return {
      original: base,
      current,
      incoming: candidate,
      definition,
      revision: existing?.revision,
      customized,
      changed: !isDeepStrictEqual(current, definition),
    };
  });
}
