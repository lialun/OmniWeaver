import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Database, SqlSession } from '../persistence/database.ts';
import { withoutAssetReferences, type PreserveAssetReferences } from '../persistence/asset-references.ts';
import { compileJsonSchema, jsonSchema } from '../tasks/json-schema.ts';
import { redactData } from '../ai/redaction.ts';
import { lockWorkflowBindings, validatePublications } from './publications.ts';

export const tableId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const rowKey = z.string().min(1).max(200);
const rowVersion = z.string().regex(/^[1-9][0-9]{0,18}$/);
export const rowOperations = z
  .array(
    z.discriminatedUnion('operation', [
      z
        .object({
          operation: z.literal('put'),
          key: rowKey,
          value: z.json(),
          ifVersion: rowVersion.nullable().optional(),
        })
        .strict(),
      z
        .object({
          operation: z.literal('delete'),
          key: rowKey,
          ifVersion: rowVersion.nullable().optional(),
        })
        .strict(),
    ]),
  )
  .min(1)
  .max(100)
  .refine(
    (operations) =>
      new Set(operations.map(({ key }) => key)).size === operations.length,
    'Each row key may occur only once in a batch.',
  );
export const resultField = z.string().trim().min(1).max(120);
export const resultOrder = z
  .object({
    field: resultField,
    direction: z.enum(['asc', 'desc']).default('desc'),
  })
  .strict();
const tableRowOrder = resultOrder
  .extend({
    scope: z.enum(['value', 'row']).optional(),
  })
  .superRefine((order, ctx) => {
    if (order.scope === 'row' && !['key', 'updatedAt'].includes(order.field))
      ctx.addIssue({
        code: 'custom',
        path: ['field'],
        message: 'Row metadata ordering supports key or updatedAt.',
      });
  });
export const tableDefinition = z
  .object({
    id: tableId,
    title: z.string().trim().min(1).max(120),
    description: z.string().max(2000).default(''),
    schema: jsonSchema,
    publisherTaskId: z.uuid().toLowerCase().optional(),
  })
  .strict();
export const tableCommit = z
  .object({
    batches: z
      .array(z.object({ tableId, operations: rowOperations }).strict())
      .min(1)
      .max(8)
      .refine(
        (batches) =>
          new Set(batches.map((batch) => batch.tableId)).size ===
          batches.length,
      ),
    tableVersions: z
      .array(
        z
          .object({ tableId, revision: z.string().regex(/^[0-9]{1,19}$/) })
          .strict(),
      )
      .max(8)
      .default([]),
    sourceVersions: z
      .array(
        z
          .object({
            id: z.uuid().toLowerCase(),
            contentHash: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .strict(),
      )
      .max(100)
      .default([]),
  })
  .strict();
export const tableQuery = z
  .object({
    tableId,
    where: z.record(z.string(), z.json()).default({}),
    query: z.string().max(300).default(''),
    requiredField: resultField.optional(),
    key: rowKey.optional(),
    keys:z.array(rowKey).min(1).max(100).optional(),
    since: z
      .object({ field: resultField, value: z.iso.datetime({ precision: 3 }) })
      .strict()
      .optional(),
    includeTotal: z.boolean().optional(),
    select: z.array(resultField).min(1).max(40).optional(),
    orderBy: tableRowOrder.optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).max(100_000).default(0),
  })
  .strict();
const embeddingVector = z.array(z.number().min(-1e6).max(1e6)).min(1).max(4096)
  .refine((values) => values.some((value) => value !== 0));
const embeddingSpace = z.string().regex(/^[0-9a-f]{64}$/);

export const tableVectorQuery = z.strictObject({
  tableId,
  space: embeddingSpace,
  vector: embeddingVector,
  where: z.record(z.string(), z.json()).default({}),
  excludeKey: rowKey.optional(),
  limit: z.number().int().min(1).max(50).default(10),
});
export const aggregateQuery = z.strictObject({
  tableId,
  where: z.record(z.string(), z.json()).default({}),
  groupBy: resultField.optional().describe(
    'One top-level JSON field. Missing and null share a group. Omit for one overall summary.',
  ),
  fields: z.array(resultField).max(8).default([]).describe(
    'Numeric fields for count, sum, avg, min and max. Missing and nonnumeric values are skipped. Omit to count rows only.',
  ),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(100).default(20),
});
export const tableCountsQuery = z.strictObject({
  tableId,
  where: z.record(z.string(), z.json()).default({}),
  fields: z.array(resultField).min(1).max(8),
});
export const tableTextSearch = z.strictObject({
  tableId,
  where:z.record(z.string(),z.json()).default({}),
  fields: z.array(resultField).min(1).max(8),
  groups: z.array(z.array(z.string().trim().min(2).max(100)).min(1).max(6)).min(1).max(12),
  select: z.array(resultField).max(8).default([]),
  window: z.strictObject({
    field: resultField,
    from: z.iso.date(),
    through: z.iso.date(),
  }).optional(),
  groupBy: resultField.optional(),
  excludeKey: rowKey.optional(),
  limit: z.number().int().min(1).max(30).default(10),
});

const table = (r: Record<string, unknown>) => {
  const definition = r.definition as z.output<typeof tableDefinition>;
  return {
    ...definition,
    ...(definition.publisherTaskId
      ? { publisherTaskId: definition.publisherTaskId.toLowerCase() }
      : {}),
    revision: Number(r.revision),
  };
};
const row = (r: Record<string, unknown>) => ({
  tableId: String(r.table_id),
  key: String(r.key),
  value: r.value,
  version: String(r.version),
  updatedAt: new Date(r.updated_at as string).toISOString(),
});

export function appendsOptionalFields(
  previous: z.output<typeof jsonSchema>,
  next: z.output<typeof jsonSchema>,
): boolean {
  if (typeof previous !== 'object' || typeof next !== 'object') return false;
  const { properties: before, ...previousRules } = previous;
  const { properties: after, ...nextRules } = next;
  if (
    previousRules.additionalProperties !== false ||
    Object.keys(previousRules).some(
      (key) =>
        !['type', 'additionalProperties', 'required', 'title', 'description'].includes(
          key,
        ),
    ) ||
    !isDeepStrictEqual(previousRules, nextRules) ||
    !before ||
    typeof before !== 'object' ||
    Array.isArray(before) ||
    !after ||
    typeof after !== 'object' ||
    Array.isArray(after)
  )
    return false;
  return (
    Object.entries(before).every(
      ([key, schema]) => Object.hasOwn(after, key) && isDeepStrictEqual(schema, after[key]),
    ) &&
    !(Array.isArray(previous.required) ? previous.required : []).some(
      (key) => typeof key === 'string' && !Object.hasOwn(before, key) && Object.hasOwn(after, key),
    )
  );
}

async function bundleOwnsTable(tx: SqlSession, id: string) {
  return (
    (
      await tx.query(
        "SELECT 1 FROM application_packages WHERE id LIKE 'bundle:%' AND manifest->'tableIds' ? $1 LIMIT 1",
        [id],
      )
    ).rows.length > 0
  );
}

export function prepareTable(input: unknown) {
  const definition = tableDefinition.parse(input);
  const validator = compileJsonSchema(definition.schema);
  if (
    typeof definition.schema !== 'object' ||
    definition.schema.type !== 'object'
  )
    throw new CollectionError(
      'DATA_SCHEMA_INVALID',
      '数据表必须声明 object 类型的记录结构。',
    );
  return { definition, validator };
}

// Caller owns the workflow binding lock and validates the final publication
// graph once all workflows and tables in this transaction are present.
export async function writeTable(
  tx: SqlSession,
  prepared: ReturnType<typeof prepareTable>,
  revision?: number,
  taskId?: string,
) {
  const { definition, validator } = prepared;
  // Serializes creation, schema edits and writes to the same logical table.
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    'data-table:' + definition.id,
  ]);
  const current = (
    await tx.query('SELECT * FROM data_tables WHERE id=$1', [definition.id])
  ).rows[0];
  if (
    (current && Number(current.revision) !== revision) ||
    (!current && revision !== undefined)
  )
    throw new CollectionError(
      'TABLE_REVISION_CONFLICT',
      '数据表已变更，请读取最新版本。',
    );
  if (current) {
    const previous = table(current);
    if (
      previous.publisherTaskId !== definition.publisherTaskId &&
      (await bundleOwnsTable(tx, definition.id))
    )
      throw new CollectionError(
        'APPLICATION_MEMBER_BOUND',
        '请先撤下所属应用再调整发布方。',
      );
    if (taskId && previous.publisherTaskId !== definition.publisherTaskId)
      throw new CollectionError(
        'TASK_RESOURCE_DENIED',
        '发布任务只能由平台操作者设置。',
      );
    if (
      previous.publisherTaskId &&
      !isDeepStrictEqual(previous.schema, definition.schema) &&
      (taskId || !appendsOptionalFields(previous.schema, definition.schema))
    )
      throw new CollectionError(
        'TABLE_PUBLICATION_SCHEMA_FIXED',
        '已发布产物只允许平台操作者追加可选字段。其他结构修改请使用新表。',
      );
    if (
      previous.publisherTaskId &&
      !definition.publisherTaskId &&
      (
        await tx.query(
          `SELECT id FROM processing_tasks WHERE definition->>'enabled'='true'
             AND definition->'onTable'->>'tableId'=$1 LIMIT 1`,
          [definition.id],
        )
      ).rows.length
    )
      throw new CollectionError(
        'TABLE_UPSTREAM_UNAVAILABLE',
        '此产物还有启用的订阅，无法解除发布任务。',
      );
    // Metadata edits preserve the already validated row contract. Only a
    // schema change needs a complete compatibility check.
    if (!isDeepStrictEqual(previous.schema, definition.schema)) {
      let after = '';
      for (;;) {
        const rows = (
          await tx.query(
            'SELECT key,value FROM data_rows WHERE table_id=$1 AND key>$2 ORDER BY key LIMIT 100',
            [definition.id, after],
          )
        ).rows;
        if (rows.some((r) => !validator.safeParse(r.value).success))
          throw new CollectionError(
            'TABLE_SCHEMA_CONFLICT',
            '新结构与已有记录不兼容，请先用独立任务转换数据。',
          );
        if (rows.length < 100) break;
        after = String(rows.at(-1)!.key);
      }
    }
  }
  if (definition.publisherTaskId) {
    if (taskId && !current)
      throw new CollectionError(
        'TASK_RESOURCE_DENIED',
        '发布任务只能由平台操作者设置。',
      );
    if (
      !(
        await tx.query('SELECT id FROM processing_tasks WHERE id=$1', [
          definition.publisherTaskId,
        ])
      ).rows.length
    )
      throw new CollectionError('TASK_NOT_FOUND', '发布任务不存在。');
  }
  const r = (
    await tx.query(
      current
        ? `UPDATE data_tables SET definition=$2::jsonb,revision=revision+1 WHERE id=$1 RETURNING *`
        : `WITH prior AS (
             DELETE FROM data_table_revision_floors WHERE id=$1 RETURNING revision,data_revision
           )
           INSERT INTO data_tables(id,definition,revision,data_revision)
           VALUES($1,$2::jsonb,coalesce((SELECT revision+1 FROM prior),1),
                  coalesce((SELECT data_revision FROM prior),0)) RETURNING *`,
      [definition.id, JSON.stringify(definition)],
    )
  ).rows[0];
  return table(r);
}

export function createTableService(db: Database, preserveReferences: PreserveAssetReferences = withoutAssetReferences) {
  let vectorExtension: Promise<boolean> | undefined;
  const get = async (id: string) => {
    const r = (
      await db.query('SELECT * FROM data_tables WHERE id=$1', [
        tableId.parse(id),
      ])
    ).rows[0];
    if (!r) throw new CollectionError('TABLE_NOT_FOUND', '数据表不存在');
    return table(r);
  };
  async function applyRowBatch(
    tx: SqlSession,
    id: string,
    input: unknown,
    taskId?: string,
  ) {
    tableId.parse(id);
    const operations = rowOperations.parse(input).map((operation) => {
      if (operation.operation === 'delete') return operation;
      const encoded = JSON.stringify(redactData(operation.value));
      if (Buffer.byteLength(encoded, 'utf8') > 256 * 1024)
        throw new CollectionError('DATA_ROW_LIMIT', '单条记录超过 256KB。');
      return { ...operation, value: JSON.parse(encoded) as unknown, encoded };
    });
    const payload = operations.map((operation) =>
      operation.operation === 'put'
        ? { ...operation, encoded: undefined }
        : operation,
    );
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > 4 * 1024 * 1024)
      throw new CollectionError(
        'DATA_ROW_LIMIT',
        '一批记录超过 4MiB，请拆分批次。',
      );
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      'data-table:' + id,
    ]);
    const [stored] = (
      await tx.query('SELECT * FROM data_tables WHERE id=$1', [id])
    ).rows;
    if (!stored) throw new CollectionError('TABLE_NOT_FOUND');
    const definition = table(stored);
    if (definition.publisherTaskId && definition.publisherTaskId !== taskId)
      throw new CollectionError(
        'TABLE_PUBLISHER_REQUIRED',
        '请通过此产物的发布工作流写入或撤回记录。',
      );
    const validator = compileJsonSchema(definition.schema);
    if (
      operations.some(
        (operation) =>
          operation.operation === 'put' &&
          !validator.safeParse(operation.value).success,
      )
    )
      throw new CollectionError(
        'DATA_ROW_INVALID',
        '整批未写入：记录不符合数据表结构，请检查字段类型、必填字段和取值范围。',
      );
    const guarded = operations.filter(
      (operation) => operation.ifVersion !== undefined,
    );
    if (guarded.length) {
      const versions = new Map(
        (
          await tx.query(
            'SELECT key,version::text FROM data_rows WHERE table_id=$1 AND key=ANY($2::text[])',
            [id, guarded.map(({ key }) => key)],
          )
        ).rows.map((stored) => [String(stored.key), String(stored.version)]),
      );
      if (
        guarded.some((operation) =>
          operation.ifVersion === null
            ? versions.has(operation.key)
            : versions.get(operation.key) !== operation.ifVersion,
        )
      )
        throw new CollectionError(
          'DATA_ROW_VERSION_CONFLICT',
          '整批未写入：记录已变化或不存在，请读取最新版本后重试。',
        );
    }
    const items: {
      key: string;
      operation: 'put' | 'delete';
      changed: boolean;
    }[] = [];
    for (const operation of operations) {
      const result =
        operation.operation === 'put'
          ? await tx.query(
              `INSERT INTO data_rows(table_id,key,value) VALUES($1,$2,$3::jsonb)
                  ON CONFLICT(table_id,key) DO UPDATE SET value=EXCLUDED.value,updated_at=clock_timestamp()
                  WHERE data_rows.value IS DISTINCT FROM EXCLUDED.value RETURNING key`,
              [id, operation.key, operation.encoded],
            )
          : await tx.query(
              'DELETE FROM data_rows WHERE table_id=$1 AND key=$2 RETURNING key',
              [id, operation.key],
            );
      items.push({
        key: operation.key,
        operation: operation.operation,
        changed: result.rows.length > 0,
      });
    }
    return { items };
  }
  return {
    async list() {
      return (await db.query('SELECT * FROM data_tables ORDER BY id')).rows.map(
        table,
      );
    },
    get,
    async delete(id: string, revision: number) {
      tableId.parse(id);
      z.number().int().positive().parse(revision);
      return db.transaction(async (tx) => {
        await lockWorkflowBindings(tx);
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          'data-table:' + id,
        ]);
        const [stored] = (
          await tx.query('SELECT * FROM data_tables WHERE id=$1', [id])
        ).rows;
        if (!stored)
          throw new CollectionError('TABLE_NOT_FOUND', '数据表不存在。');
        if (Number(stored.revision) !== revision)
          throw new CollectionError(
            'TABLE_REVISION_CONFLICT',
            '数据表已变更，请读取最新版本。',
          );
        if (
          (
            await tx.query(
              'SELECT key FROM data_rows WHERE table_id=$1 LIMIT 1',
              [id],
            )
          ).rows.length
        )
          throw new CollectionError(
            'TABLE_NOT_EMPTY',
            '请先处理表内记录，再删除空表。',
          );
        if(await bundleOwnsTable(tx,id)) throw new CollectionError('TABLE_IN_USE','数据表仍属于已安装的应用，请先撤下应用。');
        const references = [
          JSON.stringify({ onTable: { tableId: id } }),
          JSON.stringify({ nodes: [{ tables: [{ id }] }] }),
        ];
        const taskReference = `(definition @> $2::jsonb OR definition @> $3::jsonb
          OR definition->'dataFlow'->'inputs' ? $1 OR definition->'dataFlow'->'outputs' ? $1)`;
        // A disabled application can still own references. A bare instance
        // can omit its storage entirely. Check presence under the binding lock.
        const [storage] = (await tx.query("SELECT to_regclass('public.topics') AS topics, to_regclass('public.research_tasks') AS research")).rows;
        const [used] = (
          await tx.query(
            `SELECT 1 WHERE
          EXISTS (SELECT 1 FROM processing_tasks WHERE ${taskReference}) OR
          EXISTS (SELECT 1 FROM processing_runs WHERE status='running' AND ${taskReference})
          ${storage.research ? "OR EXISTS (SELECT 1 FROM research_tasks WHERE definition->'contextTables' ? $1)" : ''}
          ${storage.topics ? 'OR EXISTS (SELECT 1 FROM topics WHERE views @> $4::jsonb OR views @> $5::jsonb)' : ''}`,
            [
              id,
              ...references,
              ...(storage.topics ? [
                JSON.stringify([{ tableId: id }]),
                JSON.stringify([{ reader: { catalog: { info: { tableId: id } } } }]),
              ] : []),
            ],
          )
        ).rows;
        if (table(stored).publisherTaskId || used)
          throw new CollectionError(
            'TABLE_IN_USE',
            '数据表仍有发布任务、工作流、来源发现或专题引用，请先解除关联。',
          );
        // Run snapshots retain their own input evidence; unreferenced change-log
        // rows must not prevent removal or leak into a later table with this ID.
        await tx.query('DELETE FROM data_changes WHERE table_id=$1', [id]);
        // Reserve a fresh data stamp even for a never-written table. A read
        // guard from an earlier empty instance must not match an empty successor.
        await tx.query(
          `WITH removed AS (
             DELETE FROM data_tables WHERE id=$1 RETURNING id,revision
           ), stamp AS (
             UPDATE data_change_clock SET value=value+1 WHERE id=1 RETURNING value
           )
           INSERT INTO data_table_revision_floors(id,revision,data_revision)
           SELECT id,revision,(SELECT value FROM stamp) FROM removed`,
          [id],
        );
        return { deleted: true as const };
      });
    },
    async save(input: unknown, revision?: number, taskId?: string) {
      const prepared=prepareTable(input);
      return db.transaction(async tx=>{
        await lockWorkflowBindings(tx);
        const saved=await writeTable(tx,prepared,revision,taskId);
        await validatePublications(tx);
        return saved;
      });
    },
    async rows(input: unknown, itemField?: string, searchFields?: string[]) {
      const q = tableQuery.parse(input);
      await get(q.tableId);
      const linkedItem =
        itemField === undefined ? undefined : resultField.parse(itemField);
      const keysParameter = linkedItem ? 9 : 8;
      // A page must not discover hidden fields through search matches.
      const search = searchFields
        ? `EXISTS(SELECT 1 FROM unnest($${keysParameter+1}::text[]) AS field
            WHERE position(lower($3) in lower(value->>field))>0)`
        : 'position(lower($3) in lower(value::text))>0';
      const predicate = `table_id=$1 AND value @> $2::jsonb
        AND ($3='' OR ${search})
        AND ($4::text IS NULL OR NULLIF(btrim(value->>$4::text), '') IS NOT NULL)
        AND ($5::text IS NULL OR key=$5::text)
        AND ($${keysParameter}::text[] IS NULL OR key=ANY($${keysParameter}::text[]))
        AND ($6::text IS NULL OR value->>$6::text >= $7::text COLLATE "C")
        ${
          linkedItem
            ? `AND CASE
          WHEN value->>$8::text ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          THEN EXISTS (SELECT 1 FROM collected_items i WHERE i.id=(data_rows.value->>$8::text)::uuid)
          ELSE true END`
            : ''
        }`;
      const values = [
        q.tableId,
        JSON.stringify(q.where),
        q.query,
        q.requiredField ?? null,
        q.key ?? null,
        q.since?.field ?? null,
        q.since?.value ?? null,
        ...(linkedItem ? [linkedItem] : []),
        q.keys ?? null,
        ...(searchFields ? [z.array(resultField).min(1).max(40).parse(searchFields)] : []),
      ];
      const limit = `$${values.length + 1}`;
      const offset = `$${values.length + 2}`;
      let ordering = 'key';
      if (q.orderBy) {
        const column =
          q.orderBy.scope === 'row'
            ? q.orderBy.field === 'updatedAt'
              ? 'updated_at'
              : 'key'
            : `NULLIF(value->$${values.length + 3}::text, 'null'::jsonb)`;
        ordering = `${column} ${q.orderBy.direction === 'asc' ? 'ASC' : 'DESC'} NULLS LAST, key`;
      }
      const selection = values.length + (q.orderBy && q.orderBy.scope !== 'row' ? 4 : 3);
      const rows = (
        await db.query(
          `SELECT table_id,key,version,updated_at,
            CASE WHEN $${selection}::text[] IS NULL THEN value ELSE
              (SELECT coalesce(jsonb_object_agg(field,value->field),'{}'::jsonb)
               FROM unnest($${selection}::text[]) field WHERE value ? field) END AS value
            ${q.includeTotal ? ', count(*) OVER() AS total' : ''}
          FROM data_rows WHERE ${predicate}
          ORDER BY ${ordering}
          LIMIT ${limit} OFFSET ${offset}`,
          [
            ...values,
            q.limit + 1,
            q.offset,
            ...(q.orderBy && q.orderBy.scope !== 'row'
              ? [q.orderBy.field]
              : []),
            q.select ?? null,
          ],
        )
      ).rows;
      let total = rows[0]?.total;
      if (q.includeTotal && !rows.length && q.offset)
        total = (
          await db.query(
            `SELECT count(*) AS total FROM data_rows WHERE ${predicate}`,
            values,
          )
        ).rows[0].total;
      return {
        items: rows.slice(0, q.limit).map(row),
        nextOffset: rows.length > q.limit ? q.offset + q.limit : null,
        ...(q.includeTotal && { total: Number(total ?? 0) }),
      };
    },
    async getRow(id: string, key: string, select?: string[]) {
      await get(id);
      const r = (
        await db.query(`SELECT table_id,key,version,updated_at,
          CASE WHEN $3::text[] IS NULL THEN value ELSE
            (SELECT coalesce(jsonb_object_agg(field,value->field),'{}'::jsonb)
             FROM unnest($3::text[]) field WHERE value ? field) END AS value
          FROM data_rows WHERE table_id=$1 AND key=$2`, [
          id,
          rowKey.parse(key),
          select ? z.array(resultField).min(1).max(40).parse(select) : null,
        ])
      ).rows[0];
      return r ? row(r) : null;
    },
    async aggregate(input: unknown) {
      const { tableId, where, groupBy, fields, offset, limit } = aggregateQuery.parse(input);
      const keys = [...new Set(fields)];
      // Only generated column ordinals enter SQL. Names and filter values are parameters.
      const params: unknown[] = [tableId, JSON.stringify(where), limit, offset];
      const group = groupBy
        ? `NULLIF(value->$${params.push(groupBy)}::text, 'null'::jsonb)`
        : 'NULL::jsonb';
      const values = keys.map((field, i) => {
        const key = `$${params.push(field)}::text`;
        return `, CASE WHEN jsonb_typeof(value->${key})='number'
                  THEN (value->>${key})::numeric END AS n${i}`;
      });
      const metrics = ['count', 'sum', 'avg', 'min', 'max'] as const;
      const columns = keys.flatMap((_, i) =>
        metrics.map(fn => `, ${fn}(n${i}) AS ${fn}_${i}`),
      );
      // Table existence, totals and one page of groups share a statement snapshot.
      // The LEFT JOIN keeps totals even for an empty page past the final group.
      const { rows } = await db.query(
        `WITH matched AS (
           SELECT ${group} AS bucket ${values.join('')} FROM data_rows
           WHERE table_id=$1 AND value @> $2::jsonb
         ), grouped AS (
           SELECT ${groupBy ? 'bucket' : 'NULL::jsonb AS bucket'}, count(*) AS matches
             ${columns.join('')} FROM matched ${groupBy ? 'GROUP BY bucket' : ''}
         )
         SELECT totals.*, page.* FROM data_tables t
         CROSS JOIN (SELECT coalesce(sum(matches),0) AS total, count(*) AS groups FROM grouped) totals
         LEFT JOIN (SELECT * FROM grouped ORDER BY bucket LIMIT $3 OFFSET $4) page ON true
         WHERE t.id=$1 ORDER BY page.bucket`,
        params,
      );
      if (!rows.length) throw new CollectionError('TABLE_NOT_FOUND', '数据表不存在');
      const totalGroups = Number(rows[0].groups);
      const items = rows.filter(r => r.matches !== null).map(r => ({
        group: r.bucket,
        count: Number(r.matches),
        fields: Object.fromEntries(keys.map((field, i) => {
          const read = (metric: typeof metrics[number]) => {
            const raw = r[`${metric}_${i}`];
            if (raw === null) return null;
            const value = Number(raw);
            if (!Number.isFinite(value)) throw new CollectionError('DATA_ROW_LIMIT', '统计结果超过数值范围。');
            return value;
          };
          return [field, {
            count: Number(r[`count_${i}`]), sum: read('sum'), avg: read('avg'),
            min: read('min'), max: read('max'),
          }];
        })),
      }));
      return {
        total: Number(rows[0].total), totalGroups, items,
        nextOffset: offset + limit < totalGroups ? offset + limit : null,
      };
    },
    async counts(input: unknown) {
      const query = tableCountsQuery.parse(input);
      await get(query.tableId);
      const fields = [...new Set(query.fields)];
      const {
        rows: [counts],
      } = await db.query(
        `SELECT count(*) AS total, ${fields
          .map(
            (_, index) =>
              `count(DISTINCT NULLIF(btrim(value->>$${index + 3}::text), '')) AS field_${index}`,
          )
          .join(', ')}
         FROM data_rows WHERE table_id=$1 AND value @> $2::jsonb`,
        [query.tableId, JSON.stringify(query.where), ...fields],
      );
      return {
        total: Number(counts.total),
        distinct: Object.fromEntries(
          fields.map((field, index) => [
            field,
            Number(counts[`field_${index}`]),
          ]),
        ),
      };
    },
    async searchText(input: unknown) {
      const query = tableTextSearch.parse(input);
      await get(query.tableId);
      const { rows } = await db.query(
        `WITH matched AS (
          SELECT r.key, r.updated_at,
                 coalesce(nullif(r.value->>$7::text, ''), r.key) AS group_key,
                 hits.score
          FROM data_rows r
          CROSS JOIN LATERAL (
            SELECT lower(concat_ws(' ', VARIADIC ARRAY(
              SELECT r.value->>field FROM unnest($2::text[]) AS fields(field)
            ))) AS text
          ) document
          CROSS JOIN LATERAL (
            SELECT count(*) AS score FROM jsonb_array_elements($3::jsonb) AS groups(aliases)
            WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(aliases) AS terms(term)
                          WHERE position(lower(term) IN document.text) > 0)
          ) hits
          WHERE r.table_id=$1 AND r.value @> $11::jsonb AND hits.score > 0
            AND ($4::text IS NULL OR left(r.value->>$4::text,10) BETWEEN $5 AND $6)
            AND ($8::text IS NULL OR r.key<>$8)
        )
        SELECT ranked.key, ranked.score,
               coalesce((SELECT jsonb_object_agg(field, left(r.value->>field, 1200))
                         FROM unnest($10::text[]) AS selected(field) WHERE r.value ? field), '{}'::jsonb) AS fields
        FROM (
          SELECT DISTINCT ON (group_key) key, score, updated_at
          FROM matched ORDER BY group_key, score DESC, updated_at DESC, key
        ) ranked JOIN data_rows r ON r.table_id=$1 AND r.key=ranked.key
        ORDER BY ranked.score DESC, ranked.updated_at DESC, ranked.key LIMIT $9`,
        [
          query.tableId,
          [...new Set(query.fields)],
          JSON.stringify(query.groups),
          query.window?.field ?? null,
          query.window?.from ?? null,
          query.window?.through ?? null,
          query.groupBy ?? null,
          query.excludeKey ?? null,
          query.limit,
          [...new Set(query.select)],
          JSON.stringify(query.where),
        ],
      );
      return {
        items: rows.map(({ key, score, fields }) => ({
          key: String(key),
          score: Number(score),
          fields,
        })),
      };
    },
    async dataRevision(id: string) {
      await get(id);
      const { rows } = await db.query(
        'SELECT data_revision::text AS revision FROM data_tables WHERE id=$1',
        [id],
      );
      return { revision: String(rows[0].revision) };
    },
    async searchVectors(input: unknown) {
      const query = tableVectorQuery.parse(input);
      await get(query.tableId);
      const scale = Math.max(
        ...query.vector.map((component) => Math.abs(component)),
      );
      const scaled = query.vector.map((component) => component / scale);
      const norm = Math.hypot(...scaled);
      const vector = scaled.map((component) => {
        const normalized = component / norm;
        return Math.abs(normalized) < 1e-30 ? 0 : normalized;
      });
      vectorExtension ??= db
        .query(
          "SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='data_rows' AND column_name='search_embedding') AS enabled",
        )
        .then(({ rows }) => Boolean(rows[0].enabled));
      const nativeVector = await vectorExtension;
      const ranking = `SELECT key,
               sum(component * ($6::double precision[])[ordinality::int])
                 / sqrt(sum(component * component)) AS score
             FROM (
               SELECT key,ordinality,
                 CASE WHEN scale=0 OR abs((entry #>> '{}')::numeric / scale)<1e-30
                   THEN 0::double precision
                   ELSE ((entry #>> '{}')::numeric / scale)::double precision END AS component
               FROM valid CROSS JOIN LATERAL (
                 SELECT max(abs((value #>> '{}')::numeric)) AS scale
                 FROM jsonb_array_elements(embedding)
               ) magnitude
               CROSS JOIN LATERAL jsonb_array_elements(embedding) WITH ORDINALITY e(entry,ordinality)
             ) normalized GROUP BY key HAVING sum(component * component)>0`;
      const sql = nativeVector
        ? `WITH scored AS (
               SELECT key,1-(search_embedding <=> $6::vector) AS score FROM data_rows
               WHERE table_id=$1 AND value @> $2::jsonb AND value->>'embeddingSpace'=$3
                 AND ($4::text IS NULL OR key<>$4)
                 AND search_embedding IS NOT NULL AND vector_dims(search_embedding)=$5
             )
             SELECT key,greatest(-1,least(1,score)) AS score,count(*) OVER()::int AS compared
             FROM scored ORDER BY score DESC,key LIMIT $7`
        : `WITH candidates AS MATERIALIZED (
             SELECT key,value->'embedding' AS embedding FROM data_rows
             WHERE table_id=$1 AND value @> $2::jsonb AND value->>'embeddingSpace'=$3
               AND ($4::text IS NULL OR key<>$4)
               AND CASE WHEN jsonb_typeof(value->'embedding')='array'
                 THEN jsonb_array_length(value->'embedding')=$5 ELSE false END
           ), valid AS MATERIALIZED (
             SELECT * FROM candidates WHERE NOT EXISTS(
               SELECT 1 FROM jsonb_array_elements(embedding) component
               WHERE jsonb_typeof(component)<>'number' OR
                 CASE WHEN jsonb_typeof(component)='number'
                      THEN abs((component #>> '{}')::numeric)>1000000 ELSE true END)
           ), scored AS (
             ${ranking}
           )
           SELECT key,greatest(-1,least(1,score)) AS score,count(*) OVER()::int AS compared
           FROM scored ORDER BY score DESC,key LIMIT $7`;
      const { rows } = await db.query(sql, [
        query.tableId,
        JSON.stringify(query.where),
        query.space,
        query.excludeKey ?? null,
        vector.length,
        nativeVector ? JSON.stringify(vector) : vector,
        query.limit,
      ]);
      return {
        items: rows.map((entry) => ({
          key: String(entry.key),
          score: Number(entry.score),
        })),
        compared: Number(rows[0]?.compared ?? 0),
        truncated: false,
      };
    },
    async applyRows(id: string, input: unknown, taskId?: string) {
      const operations = rowOperations.parse(input);
      return preserveReferences(operations, () =>
        db.transaction((tx) => applyRowBatch(tx, id, operations, taskId)),
      );
    },
    async commitRows(input: unknown, taskId?: string) {
      const query = tableCommit.parse(input);
      if (Buffer.byteLength(JSON.stringify(query), 'utf8') > 4 * 1024 * 1024)
        throw new CollectionError(
          'DATA_ROW_LIMIT',
          '一批记录超过 4MiB，请拆分批次。',
        );
      return preserveReferences(query, () =>
        db.transaction(async (tx) => {
          if (query.sourceVersions.length) {
            const { rows } = await tx.query(
              'SELECT id,content_hash FROM collected_items WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',
              [query.sourceVersions.map((item) => item.id)],
            );
            const versions = new Map(
              rows.map((item) => [String(item.id), String(item.content_hash)]),
            );
            if (
              query.sourceVersions.some(
                (item) => versions.get(item.id) !== item.contentHash,
              )
            )
              throw new CollectionError(
                'ITEM_VERSION_CONFLICT',
                '采集内容已更新或删除，本次未提交。',
              );
          }
          for (const id of [
            ...new Set([
              ...query.batches.map((batch) => batch.tableId),
              ...query.tableVersions.map((guard) => guard.tableId),
            ]),
          ].sort())
            await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
              'data-table:' + id,
            ]);
          for (const guard of query.tableVersions) {
            const { rows } = await tx.query(
              'SELECT data_revision::text AS revision FROM data_tables WHERE id=$1',
              [guard.tableId],
            );
            if (rows[0]?.revision !== guard.revision)
              throw new CollectionError(
                'DATA_ROW_VERSION_CONFLICT',
                '依赖数据表已变化，请重新读取并计算。',
              );
          }
          const tables = [];
          for (const batch of query.batches)
            tables.push({
              tableId: batch.tableId,
              ...(await applyRowBatch(
                tx,
                batch.tableId,
                batch.operations,
                taskId,
              )),
            });
          return { tables };
        }),
      );
    },
    async putRow(id: string, key: string, value: unknown, taskId?: string) {
      tableId.parse(id);
      rowKey.parse(key);
      const encoded = JSON.stringify(redactData(z.json().parse(value)));
      if (Buffer.byteLength(encoded, 'utf8') > 256 * 1024)
        throw new CollectionError('DATA_ROW_LIMIT', '单条记录超过 256KB。');
      const safe = JSON.parse(encoded);
      return preserveReferences(safe, () => db.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          'data-table:' + id,
        ]);
        const t = (
          await tx.query('SELECT * FROM data_tables WHERE id=$1', [id])
        ).rows[0];
        if (!t) throw new CollectionError('TABLE_NOT_FOUND');
        const definition = table(t);
        if (definition.publisherTaskId && definition.publisherTaskId !== taskId)
          throw new CollectionError(
            'TABLE_PUBLISHER_REQUIRED',
            '请通过此产物的发布工作流写入。',
          );
        if (!compileJsonSchema(definition.schema).safeParse(safe).success)
          throw new CollectionError(
            'DATA_ROW_INVALID',
            '记录不符合数据表结构，请检查字段类型、必填字段和取值范围。',
          );
        await tx.query(
          `INSERT INTO data_rows(table_id,key,value) VALUES($1,$2,$3::jsonb)
          ON CONFLICT(table_id,key) DO UPDATE SET value=EXCLUDED.value,updated_at=clock_timestamp()
          WHERE data_rows.value IS DISTINCT FROM EXCLUDED.value RETURNING *`,
          [id, key, encoded],
        );
        return row(
          (
            await tx.query(
              'SELECT * FROM data_rows WHERE table_id=$1 AND key=$2',
              [id, key],
            )
          ).rows[0],
        );
      }));
    },
    async deleteRow(id: string, key: string, taskId?: string) {
      tableId.parse(id);
      rowKey.parse(key);
      return db.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          'data-table:' + id,
        ]);
        const [existing] = (
          await tx.query('SELECT * FROM data_tables WHERE id=$1', [id])
        ).rows;
        if (!existing) throw new CollectionError('TABLE_NOT_FOUND');
        const { publisherTaskId } = table(existing);
        if (publisherTaskId && publisherTaskId !== taskId)
          throw new CollectionError(
            'TABLE_PUBLISHER_REQUIRED',
            '请通过此产物的发布工作流撤回记录。',
          );
        const { rows } = await tx.query(
          'DELETE FROM data_rows WHERE table_id=$1 AND key=$2 RETURNING key',
          [id, key],
        );
        return { deleted: rows.length > 0 };
      });
    },
  };
}
export type TableService = ReturnType<typeof createTableService>;
