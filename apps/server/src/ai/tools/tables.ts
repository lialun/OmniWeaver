import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import { localEmbeddingInput, localEmbeddingOutput } from '../llm/local-embedding.ts';
import {
  tableDefinition,
  tableId,
  rowKey,
  resultField,
  tableQuery,
  tableCommit,
  tableVectorQuery,
  aggregateQuery,
  tableCountsQuery,
  tableTextSearch,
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
    'text_language',
    'Detect a text language locally',
    'Detect the language of a bounded text excerpt using the local language detector. Returns an ISO language code or an empty string when unknown. Does not invoke a model.',
    z.object({ text: z.string().min(1).max(8000) }).strict(),
    read,
    'read',
    {
      reason:
        'Bounded deterministic local detection with no model or network request.',
    },
    async ({ text }) => ({ language: (await import('tinyld')).detect(text) }),
    z.object({ language: z.string() }),
  );
  add(
    'text_embedding_info',
    'Read the enabled local embedding identity',
    'Read model, vector-space identity, dimensions and input character limit without running inference.',
    z.object({}).strict(),
    read,
    'read',
    {
      reason:
        'Read-only identity lets any workflow validate a persistent embedding cache.',
    },
    async () => {
      if (!options.localEmbedding)
        throw new CollectionError('EMBEDDING_UNAVAILABLE');
      return options.localEmbedding.info();
    },
    z.object({
      embeddingSpace: z.string(),
      model: z.string(),
      dimensions: z.number(),
      maxInputCharacters: z.number(),
    }),
  );
  add(
    'text_embed',
    'Embed a short text with the configured local model',
    'Generate a 512-dimensional embedding for a Chinese title or concise Chinese summary using the owner-enabled local model. Returns embedding and embeddingSpace for logical table search. Translate foreign-language search text to Chinese first. Check event facts before merging candidates.',
    localEmbeddingInput,
    read,
    'read',
    {
      reason:
        'Tool documents its input, configured local transport and candidate-only event semantics.',
    },
    async ({ text }, ctx) => {
      if (!options.localEmbedding)
        throw new CollectionError(
          'EMBEDDING_UNAVAILABLE',
          '管理员尚未启用本地向量服务。',
        );
      return options.localEmbedding.embed(text, ctx?.signal);
    },
    localEmbeddingOutput,
  );
  add(
    'table_rows_text_search',
    'Rank records by matching text clues',
    'Search selected top-level fields. Each group of aliases contributes at most one point. Optionally constrain the date range or return one record per groupBy field. Returns keys, matched-group counts and requested text fields (up to 1200 characters per field).',
    tableTextSearch,
    read,
    'read',
    guidance,
    async (input, ctx) => {
      allow(ctx, input.tableId, 'read');
      return service().searchText(input);
    },
    z.object({ items: z.array(z.object({
      key: rowKey, score: z.number().int().positive(), fields: z.record(z.string(), z.string().nullable()),
    })) }),
  );
  add(
    'table_rows_revision',
    'Read a logical table data revision',
    'Read a revision that advances on every committed row change, including deletion. Use tableVersions in table_rows_commit to reject a stale multi-row calculation.',
    z.object({ tableId }).strict(),
    read,
    'read',
    guidance,
    async ({ tableId: id }, ctx) => {
      allow(ctx, id, 'read');
      return service().dataRevision(id);
    },
    z.object({ revision: z.string() }),
  );
  add(
    'table_rows_aggregate',
    'Aggregate matching rows and group numeric statistics',
    'Compute counts, sum, average, minimum and maximum over all matching rows before paging groups. Use groupBy for one top-level field. Fields count JSON numbers only. Missing numbers yield null statistics, distinct from zero. Pagination reads a fresh snapshot each call.',
    aggregateQuery,
    read,
    'read',
    guidance,
    async (input, ctx) => {
      allow(ctx, input.tableId, 'read');
      return service().aggregate(input);
    },
    z.object({
      total: z.number().int().nonnegative(),
      totalGroups: z.number().int().nonnegative(),
      nextOffset: z.number().int().nonnegative().nullable(),
      items: z.array(z.object({
        group: z.json(),
        count: z.number().int().nonnegative(),
        fields: z.record(z.string(), z.object({
          count: z.number().int().nonnegative(),
          sum:z.number().nullable(), avg:z.number().nullable(),
          min:z.number().nullable(), max:z.number().nullable(),
        })),
      })),
    }),
  );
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
    'Rank all valid matching rows by exact cosine similarity within one embedding space. Comparisons run in PostgreSQL, returning only the best keys and scores. Scopes by table grants and JSON containment filters.',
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
      aggregate: z.toJSONSchema(aggregateQuery,{io:"input"}),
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
        'The supported vocabulary uses JSON Schema assertion semantics, including required keys independent of properties, type-specific constraints without redundant type declarations, and not within the same bounded vocabulary. Validation does not coerce or change submitted records. Logical tables use PostgreSQL JSONB with host-validated schemas, stable row keys and committed change events. Set publisherTaskId to reserve writes and deletion of records for a declared task. An owner can append optional fields to a closed, simple published schema without replacing its subscription. Other published schema changes require a new table. An enabled subscriber of a published table requires an enabled publisher and an acyclic dependency. Runtime nodes need tool and table grants. Rewriting an unchanged row emits no change. Deletes retain their prior value in change evidence.',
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
    'tables_delete',
    'Delete an unused empty table',
    'Delete only an empty logical table using its current revision. Rejects publisher, workflow (including paused definitions and active snapshots), discovery and topic references. Does not delete rows or related artifacts. This owner operation is unavailable to task runtimes.',
    z.object({ tableId, revision: z.number().int().positive() }).strict(),
    { ...write, destructiveHint: true, idempotentHint: false },
    'write',
    guidance,
    async ({ tableId: id, revision }, ctx) => {
      if (ctx?.authInfo?.clientId?.startsWith('task:'))
        throw new CollectionError('TASK_RESOURCE_DENIED');
      return service().delete(id, revision);
    },
    z.object({ deleted: z.literal(true) }),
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
    'Read a stable row key and version; missing keys return null. Optional select returns only specified top-level fields, reducing body and vector transfers.',
    z.object({ tableId, key: rowKey, select:z.array(resultField).min(1).max(40).optional() }).strict(),
    read,
    'read',
    guidance,
    async ({ tableId: id, key, select }, ctx) => {
      allow(ctx, id, 'read');
      return { row: await service().getRow(id, key, select) };
    },
    z.object({ row: z.unknown() }),
  );
  add(
    'table_rows_commit',
    'Commit related data table updates',
    'Atomically apply batches in up to eight tables with node write grants. Preserves row version checks and publisher ownership. Optional sourceVersions verifies collected input versions in the same transaction. Any conflict or validation failure rolls back all batches and their change events.',
    tableCommit,
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async (input, ctx) => {
      for (const batch of input.batches) allow(ctx, batch.tableId, 'write');
      for (const guard of input.tableVersions) allow(ctx, guard.tableId, 'read');
      return service().commitRows(input, ctx?.taskRun?.taskId);
    },
    z.object({
      tables: z.array(
        z.object({
          tableId,
          items: z.array(
            z.object({
              key: rowKey,
              operation: z.enum(['put', 'delete']),
              changed: z.boolean(),
            }),
          ),
        }),
      ),
    }),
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
