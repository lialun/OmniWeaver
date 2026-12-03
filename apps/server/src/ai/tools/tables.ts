import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import {
  tableDefinition,
  tableId,
  rowKey,
  tableQuery,
  tableVectorQuery,
  tableCountsQuery,
  rowOperations,
} from '../../tables/service.ts';
import type { PlatformServices, ToolAdder, ToolContext } from './index.ts';
export function registerTableTools(options: PlatformServices, add: ToolAdder) {
  const service = () => {
    if (!options.tables) throw new CollectionError('TABLES_UNAVAILABLE');
    return options.tables;
  };
  const read = {
    readOnlyHint: true,
    openWorldHint: false,
    idempotentHint: true,
  };
  const write = {
    readOnlyHint: false,
    openWorldHint: false,
    idempotentHint: true,
  };
  const guidance = { skills: ['omniweaver-overview'] };
  function allow(
    ctx: ToolContext | undefined,
    id: string,
    action: 'read' | 'write' | 'manage',
  ) {
    if (!ctx?.authInfo?.clientId?.startsWith('task:')) return;
    const grant = ctx.tableGrants?.find((g) => g.id === id)?.access;
    if (
      !grant ||
      (action === 'write' && grant === 'read') ||
      (action === 'manage' && grant !== 'manage')
    )
      throw new CollectionError(
        'TASK_RESOURCE_DENIED',
        '本步骤未获准执行该数据表操作。',
      );
  }
  add(
    'table_rows_counts',
    'Count rows and distinct field values',
    'Count all rows matching a JSON-containment filter and distinct non-blank top-level field values. Each count covers the full matched set, independently of row pagination.',
    tableCountsQuery,
    read,
    'read',
    guidance,
    async (input, ctx) => {
      allow(ctx, input.tableId, 'read');
      return service().counts(input);
    },
    z.object({
      total: z.number().int().nonnegative(),
      distinct: z.record(z.string(), z.number().int().nonnegative()),
    }),
  );
  add(
    'table_rows_vector_search',
    'Find similar table records',
    'Rank rows by cosine similarity within the same embedding space. Searches up to the 500 most recently updated matching rows with embeddingSpace and embedding fields. Returns row keys and scores and indicates when more matching candidates exist.',
    tableVectorQuery,
    read,
    'read',
    guidance,
    async (input, ctx) => {
      allow(ctx, input.tableId, 'read');
      return service().searchVectors(input);
    },
    z.object({
      items: z.array(z.object({ key: rowKey, score: z.number() })),
      compared: z.number().int().nonnegative(),
      truncated: z.boolean(),
    }),
  );
  add(
    'tables_contract',
    'Read data table contract',
    'Read logical table definitions, bounded JSON Schema vocabulary, row APIs and runtime grants.',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({
      definition: z.toJSONSchema(tableDefinition),
      schemaKeywords: [
        'type',
        'title',
        'description',
        'properties',
        'required',
        'additionalProperties',
        'items',
        'enum',
        'const',
        'minimum',
        'maximum',
        'exclusiveMinimum',
        'exclusiveMaximum',
        'multipleOf',
        'minLength',
        'maxLength',
        'minItems',
        'maxItems',
        'uniqueItems',
        'minProperties',
        'maxProperties',
        'anyOf',
        'oneOf',
        'allOf',
        'not',
      ],
      limits: {
        rowBytes: 262144,
        batchOperations: 100,
        batchBytes: 4194304,
        schemaChars: 32768,
        schemaDepth: 12,
        schemaNodes: 256,
      },
      semantics:
        'Logical tables use PostgreSQL JSONB with host-validated schemas, stable row keys and committed change events. Set publisherTaskId to reserve writes and deletion of records for a declared task. An owner can append optional fields to a closed, simple published schema without replacing its subscription. Other published schema changes require a new table. An enabled subscriber of a published table requires an enabled publisher and an acyclic dependency. Runtime nodes need tool and table grants. Rewriting an unchanged row emits no change. Deletes retain their prior value in change evidence.',
    }),
    z.object({}).passthrough(),
  );
  add(
    'tables_list',
    'List data tables',
    'Discover reusable structured tables independent of tasks.',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async (_, ctx) => ({
      items: (await service().list()).filter(
        (t) =>
          !ctx?.authInfo?.clientId?.startsWith('task:') ||
          ctx.tableGrants?.some((g) => g.id === t.id),
      ),
    }),
    z.object({ items: z.array(z.unknown()) }),
  );
  add(
    'tables_get',
    'Read data table',
    'Read a table schema, description and revision.',
    z.object({ tableId }).strict(),
    read,
    'read',
    guidance,
    async ({ tableId: id }, ctx) => {
      allow(ctx, id, 'read');
      return { table: await service().get(id) };
    },
    z.object({ table: z.unknown() }),
  );
  add(
    'tables_save',
    'Create or update data table',
    'Create a logical table with an object JSON Schema, or update using its revision. Rejects incompatible existing rows. Runtime creation requires createTables; updates require manage grant.',
    z
      .object({
        definition: tableDefinition,
        revision: z.number().int().positive().optional(),
      })
      .strict(),
    write,
    'write',
    guidance,
    async ({ definition, revision }, ctx) => {
      if (ctx?.authInfo?.clientId?.startsWith('task:')) {
        if (revision === undefined) {
          if (!ctx.createTables)
            throw new CollectionError('TASK_RESOURCE_DENIED');
        } else allow(ctx, definition.id, 'manage');
      }
      const table = await service().save(
        definition,
        revision,
        ctx?.taskRun?.taskId,
      );
      // Only tables actually created by this run become immediately usable by it.
      if (
        ctx?.authInfo?.clientId?.startsWith('task:') &&
        revision === undefined
      )
        ctx.tableGrants?.push({ id: table.id, access: 'manage' });
      return { table };
    },
    z.object({ table: z.unknown() }),
  );
  add(
    'table_rows_list',
    'Query data table',
    'Query JSON-containment filters, literal text and a required non-empty field with bounded pagination. orderBy defaults to a business value field, then row key. Set orderBy.scope:"row" to sort by stored row updatedAt or key instead, without confusing same-named business fields. Timestamp ties use the row key.',
    tableQuery,
    read,
    'read',
    guidance,
    async (input, ctx) => {
      allow(ctx, input.tableId, 'read');
      return service().rows(input);
    },
    z.object({
      items: z.array(z.unknown()),
      nextOffset: z.number().nullable(),
      total: z.number().int().nonnegative().optional(),
    }),
  );
  add(
    'table_rows_get',
    'Read table row',
    'Read a stable row key and version; missing keys return null.',
    z.object({ tableId, key: rowKey }).strict(),
    read,
    'read',
    guidance,
    async ({ tableId: id, key }, ctx) => {
      allow(ctx, id, 'read');
      return { row: await service().getRow(id, key) };
    },
    z.object({ row: z.unknown() }),
  );
  add(
    'table_rows_apply',
    'Apply table row batch',
    'Atomically validate and apply 1–100 puts/deletes in one table (unique keys, 256KiB per row, 4MiB per batch). Optional ifVersion requires the current row version to match; missing/changed rows fail with DATA_ROW_VERSION_CONFLICT before any write. A bad row rolls back the entire batch. Same-value puts and unguarded missing-key deletes emit no changes. Returns ordered key/operation/changed metadata, without row bodies. Task argument limits still apply; split large calls. Multiple calls or tables are separate transactions; publish output before removing version-guarded pending inputs so interrupted retries remain idempotent without deleting newer input.',
    z.object({ tableId, operations: rowOperations }).strict(),
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async ({ tableId: id, operations }, ctx) => {
      allow(ctx, id, 'write');
      return service().applyRows(id, operations, ctx?.taskRun?.taskId);
    },
    z.object({
      items: z.array(
        z.object({
          key: rowKey,
          operation: z.enum(['put', 'delete']),
          changed: z.boolean(),
        }),
      ),
    }),
  );
  add(
    'table_rows_put',
    'Write table row',
    'Validate and upsert a full row by stable key. Same-value retries emit no new change.',
    z.object({ tableId, key: rowKey, value: z.json() }).strict(),
    write,
    'write',
    guidance,
    async ({ tableId: id, key, value }, ctx) => {
      allow(ctx, id, 'write');
      return {
        row: await service().putRow(id, key, value, ctx?.taskRun?.taskId),
      };
    },
    z.object({ row: z.unknown() }),
  );
  add(
    'table_rows_delete',
    'Delete table row',
    'Delete a single key; emits a committed deletion event with the prior value.',
    z.object({ tableId, key: rowKey }).strict(),
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async ({ tableId: id, key }, ctx) => {
      allow(ctx, id, 'write');
      return service().deleteRow(id, key, ctx?.taskRun?.taskId);
    },
    z.object({ deleted: z.boolean() }),
  );
}
