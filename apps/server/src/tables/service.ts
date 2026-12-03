import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Database } from '../persistence/database.ts';
import { compileJsonSchema, jsonSchema } from '../tasks/json-schema.ts';
import { redactData } from '../ai/redaction.ts';
import { embeddingSpace, embeddingVector } from '../ai/llm/embeddings.ts';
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
          ifVersion: rowVersion.optional(),
        })
        .strict(),
      z
        .object({
          operation: z.literal('delete'),
          key: rowKey,
          ifVersion: rowVersion.optional(),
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
    publisherTaskId: z.uuid().optional(),
  })
  .strict();
export const tableQuery = z
  .object({
    tableId,
    where: z.record(z.string(), z.json()).default({}),
    query: z.string().max(300).default(''),
    requiredField: resultField.optional(),
    key: rowKey.optional(),
    since: z
      .object({ field: resultField, value: z.iso.datetime({ precision: 3 }) })
      .strict()
      .optional(),
    includeTotal: z.boolean().optional(),
    orderBy: tableRowOrder.optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).max(100_000).default(0),
  })
  .strict();
export const tableVectorQuery = z.strictObject({
  tableId,
  space: embeddingSpace,
  vector: embeddingVector,
  where: z.record(z.string(), z.json()).default({}),
  excludeKey: rowKey.optional(),
  limit: z.number().int().min(1).max(50).default(10),
});
export const tableCountsQuery = z.strictObject({
  tableId,
  where: z.record(z.string(), z.json()).default({}),
  fields: z.array(resultField).min(1).max(8),
});
const vectorCandidateLimit = 500;
const table = (r: Record<string, unknown>) => ({
  ...(r.definition as z.output<typeof tableDefinition>),
  revision: Number(r.revision),
});
const row = (r: Record<string, unknown>) => ({
  tableId: String(r.table_id),
  key: String(r.key),
  value: r.value,
  version: String(r.version),
  updatedAt: new Date(r.updated_at as string).toISOString(),
});

function appendsOptionalFields(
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

export function createTableService(db: Database) {
  const get = async (id: string) => {
    const r = (
      await db.query('SELECT * FROM data_tables WHERE id=$1', [
        tableId.parse(id),
      ])
    ).rows[0];
    if (!r) throw new CollectionError('TABLE_NOT_FOUND', '数据表不存在');
    return table(r);
  };
  return {
    async list() {
      return (await db.query('SELECT * FROM data_tables ORDER BY id')).rows.map(
        table,
      );
    },
    get,
    async save(input: unknown, revision?: number, taskId?: string) {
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
      return db.transaction(async (tx) => {
        await lockWorkflowBindings(tx);
        // Serializes creation, schema edits and writes to the same logical table.
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          'data-table:' + definition.id,
        ]);
        const current = (
          await tx.query('SELECT * FROM data_tables WHERE id=$1', [
            definition.id,
          ])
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
          // Validate the entire existing table in bounded pages; no silent data loss.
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
            `INSERT INTO data_tables(id,definition) VALUES($1,$2::jsonb)
          ON CONFLICT(id) DO UPDATE SET definition=EXCLUDED.definition,revision=data_tables.revision+1 RETURNING *`,
            [definition.id, JSON.stringify(definition)],
          )
        ).rows[0];
        await validatePublications(tx);
        return table(r);
      });
    },
    async rows(input: unknown, itemField?: string) {
      const q = tableQuery.parse(input);
      await get(q.tableId);
      const linkedItem = itemField === undefined ? undefined : resultField.parse(itemField);
      const predicate = `table_id=$1 AND value @> $2::jsonb
        AND ($3='' OR position(lower($3) in lower(value::text))>0)
        AND ($4::text IS NULL OR NULLIF(btrim(value->>$4::text), '') IS NOT NULL)
        AND ($5::text IS NULL OR key=$5::text)
        AND ($6::text IS NULL OR value->>$6::text >= $7::text COLLATE "C")
        ${linkedItem ? `AND CASE
          WHEN value->>$8::text ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          THEN EXISTS (SELECT 1 FROM collected_items i WHERE i.id=(data_rows.value->>$8::text)::uuid)
          ELSE true END` : ''}`;
      const values = [
        q.tableId,
        JSON.stringify(q.where),
        q.query,
        q.requiredField ?? null,
        q.key ?? null,
        q.since?.field ?? null,
        q.since?.value ?? null,
        ...(linkedItem ? [linkedItem] : []),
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
      const rows = (
        await db.query(
          `SELECT *${q.includeTotal ? ', count(*) OVER() AS total' : ''}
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
    async getRow(id: string, key: string) {
      await get(id);
      const r = (
        await db.query('SELECT * FROM data_rows WHERE table_id=$1 AND key=$2', [
          id,
          rowKey.parse(key),
        ])
      ).rows[0];
      return r ? row(r) : null;
    },
    async counts(input: unknown) {
      const query = tableCountsQuery.parse(input);
      await get(query.tableId);
      const fields = [...new Set(query.fields)];
      const { rows: [counts] } = await db.query(
        `SELECT count(*) AS total, ${fields.map((_, index) =>
          `count(DISTINCT NULLIF(btrim(value->>$${index + 3}::text), '')) AS field_${index}`
        ).join(', ')}
         FROM data_rows WHERE table_id=$1 AND value @> $2::jsonb`,
        [query.tableId, JSON.stringify(query.where), ...fields],
      );
      return {
        total: Number(counts.total),
        distinct: Object.fromEntries(fields.map((field, index) => [field, Number(counts[`field_${index}`])])),
      };
    },
    async searchVectors(input: unknown) {
      const query = tableVectorQuery.parse(input);
      await get(query.tableId);
      const { rows } = await db.query(
        `SELECT key, value->'embedding' AS embedding FROM data_rows
         WHERE table_id=$1 AND value @> $2::jsonb AND value->>'embeddingSpace'=$3
           AND ($4::text IS NULL OR key<>$4::text)
           AND CASE WHEN jsonb_typeof(value->'embedding')='array'
                    THEN jsonb_array_length(value->'embedding')=$5 ELSE false END
         ORDER BY updated_at DESC, key LIMIT $6`,
        [
          query.tableId,
          JSON.stringify(query.where),
          query.space,
          query.excludeKey ?? null,
          query.vector.length,
          vectorCandidateLimit + 1,
        ],
      );
      const norm = Math.hypot(...query.vector);
      const items = rows.slice(0, vectorCandidateLimit).flatMap(({ key, embedding }) => {
        const stored = embeddingVector.safeParse(embedding);
        if (!stored.success) return [];
        const storedNorm = Math.hypot(...stored.data);
        const score = stored.data.reduce(
          (sum, value, i) => sum + (value / storedNorm) * (query.vector[i] / norm),
          0,
        );
        return [{ key: String(key), score: Math.max(-1, Math.min(1, score)) }];
      });
      items.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
      return {
        items: items.slice(0, query.limit),
        compared: items.length,
        truncated: rows.length > vectorCandidateLimit,
      };
    },
    async applyRows(id: string, input: unknown, taskId?: string) {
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
      return db.transaction(async (tx) => {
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
            ).rows.map((stored) => [
              String(stored.key),
              String(stored.version),
            ]),
          );
          if (
            guarded.some(
              (operation) =>
                versions.get(operation.key) !== operation.ifVersion,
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
      });
    },
    async putRow(id: string, key: string, value: unknown, taskId?: string) {
      tableId.parse(id);
      rowKey.parse(key);
      const encoded = JSON.stringify(redactData(z.json().parse(value)));
      if (Buffer.byteLength(encoded, 'utf8') > 256 * 1024)
        throw new CollectionError('DATA_ROW_LIMIT', '单条记录超过 256KB。');
      const safe = JSON.parse(encoded);
      return db.transaction(async (tx) => {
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
      });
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
