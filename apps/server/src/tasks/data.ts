import { z } from 'zod';
import type { Database } from '../persistence/database.ts';
import {
  withoutAssetReferences,
  type PreserveAssetReferences,
} from '../persistence/asset-references.ts';
import type { TaskRun } from './contracts.ts';
import type { JsonValue } from '@omniweaver/runtime';

export const taskDataLimits = {
  keyChars: 200,
  titleChars: 300,
  textChars: 200_000,
} as const;
export const datasetName = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const dataKey = z.string().min(1).max(taskDataLimits.keyChars);
export const dataQuery = z
  .object({
    taskId: z.uuid().toLowerCase(),
    dataset: datasetName.optional(),
    query: z.string().trim().max(300).default(''),
    where: z.record(z.string(), z.json()).default({}),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).max(100_000).default(0),
    orderBy: z
      .object({
        field: z.literal('updatedAt'),
        direction: z.enum(['asc', 'desc']).default('desc'),
      })
      .strict()
      .optional(),
  })
  .strict();
export const dataEntry = z
  .object({
    title: z.string().min(1).max(taskDataLimits.titleChars),
    value: z.json(),
    text: z.string().max(taskDataLimits.textChars).default(''),
  })
  .strict();
const record = (r: Record<string, unknown>) => ({
  taskId: String(r.task_id),
  dataset: String(r.dataset),
  key: String(r.key),
  title: String(r.title),
  value: r.value as JsonValue,
  runId: String(r.run_id),
  nodeId: String(r.node_id),
  updatedAt: new Date(r.updated_at as Date | string).toISOString(),
});
export function createTaskDataStore(
  db: Database,
  preserveReferences: PreserveAssetReferences = withoutAssetReferences,
) {
  return {
    async get(taskId: string, dataset: string, key: string) {
      const r = (
        await db.query(
          'SELECT * FROM processing_data WHERE task_id=$1 AND dataset=$2 AND key=$3',
          [taskId, dataset, key],
        )
      ).rows[0];
      return r ? record(r) : null;
    },
    async list(input: z.output<typeof dataQuery>) {
      // FTS handles words; literal matching also supports unsegmented Chinese.
      // Values and search text are never interpreted as SQL or HTML.
      const params = [
        input.taskId,
        input.dataset ?? null,
        input.query,
        JSON.stringify(input.where),
        input.limit + 1,
        input.offset,
      ];
      // Only validated fixed SQL fragments may control ordering. The default
      // preserves existing callers; metadata ordering supports recent samples
      // without scanning every stored value through the sandbox bridge.
      const order = input.orderBy
        ? `updated_at ${input.orderBy.direction === 'asc' ? 'ASC' : 'DESC'},dataset,key`
        : 'dataset,key';
      const rows = (
        await db.query(
          `SELECT * FROM processing_data WHERE task_id=$1 AND ($2::text IS NULL OR dataset=$2)
        AND ($4::jsonb='{}'::jsonb OR value @> $4::jsonb) AND ($3='' OR to_tsvector('simple',search_text) @@ plainto_tsquery('simple',$3)
          OR position(lower($3) in lower(search_text))>0 OR position(lower($3) in lower(title))>0)
        ORDER BY ${order} LIMIT $5 OFFSET $6`,
          params,
        )
      ).rows;
      return {
        items: rows.slice(0, input.limit).map(record),
        nextOffset:
          rows.length > input.limit ? input.offset + input.limit : null,
      };
    },
    async put(
      run: TaskRun,
      nodeId: string,
      dataset: string,
      key: string,
      entry: z.output<typeof dataEntry>,
    ) {
      const r = (
        await preserveReferences(entry.value, () =>
          db.query(
            `INSERT INTO processing_data(task_id,dataset,key,title,value,search_text,run_id,node_id)
        VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8) ON CONFLICT(task_id,dataset,key) DO UPDATE SET
        title=excluded.title,value=excluded.value,search_text=excluded.search_text,run_id=excluded.run_id,node_id=excluded.node_id,updated_at=clock_timestamp() RETURNING *`,
            [
              run.taskId,
              dataset,
              key,
              entry.title,
              JSON.stringify(entry.value),
              entry.text,
              run.id,
              nodeId,
            ],
          ),
        )
      ).rows[0];
      return record(r);
    },
    async delete(taskId: string, dataset: string, key: string) {
      await db.query(
        'DELETE FROM processing_data WHERE task_id=$1 AND dataset=$2 AND key=$3',
        [taskId, dataset, key],
      );
      return { deleted: true };
    },
  };
}
