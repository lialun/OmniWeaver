import { workspace, directory, directoryInput } from './workbench.ts';
import { businessName } from '../tasks/services.ts';
import { randomUUID } from 'node:crypto';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { Database } from '../persistence/database.ts';
import { resultField, resultOrder, tableId } from '../tables/service.ts';
import { saveResearchTask } from '../persistence/research-store.ts';
import { researchTaskDraft, researchTaskInput } from '../research/contracts.ts';
import { lockWorkflowBindings } from '../tables/publications.ts';

const identifier = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const catalog = z
  .object({
    columns: z.array(resultField).min(1).max(10),
    layout: z.enum(['list', 'media']).optional(),
    durationField: resultField.optional(),
    info: z
      .object({ tableId, key: z.string().min(1).max(200) })
      .strict()
      .optional(),
    filters: z
      .array(
        z
          .object({
            label: z.string().trim().min(1).max(48),
            field: resultField,
            options: z
              .array(
                z
                  .object({
                    label: z.string().trim().min(1).max(48),
                    value: z.union([
                      z.string().max(120),
                      z.boolean(),
                      z.number(),
                    ]),
                  })
                  .strict(),
              )
              .min(1)
              .max(12),
          })
          .strict(),
      )
      .max(5)
      .optional(),
    sorts: z
      .array(resultOrder.extend({ label: z.string().trim().min(1).max(48) }))
      .max(8)
      .optional(),
    exportName: z.string().trim().min(1).max(80).optional(),
    exportSheet: z
      .string()
      .trim()
      .min(1)
      .max(31)
      .regex(/^[^*?:/\\[\]]+$/)
      .optional(),
    exportFields: z.array(resultField).min(1).max(24).optional(),
    action: z
      .object({
        taskId: z.uuid().toLowerCase(),
        inputField: resultField,
        label: z.string().trim().min(1).max(48),
        input: z.record(z.string(), z.json()).default({}),
        where: z
          .record(z.string(), z.union([z.string(), z.boolean(), z.number()]))
          .default({}),
        hideWhen: z
          .record(z.string(), z.union([z.string(), z.boolean(), z.number()]))
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const reader = z
  .object({
    mode: z.enum(['feed', 'ranking', 'briefing']).default('feed'),
    identity: resultField.optional(),
    date: resultField.optional(),
    recentHours: z
      .number()
      .int()
      .min(1)
      .max(24 * 365)
      .optional(),
    summary: resultField.optional(),
    note: resultField.optional(),
    byline: resultField.optional(),
    media: z
      .object({
        images: resultField.optional(),
        avatar: resultField.optional(),
      })
      .strict()
      .optional(),
    metric: z
      .object({ field: resultField, label: z.string().trim().min(1).max(40) })
      .strict()
      .optional(),
    coverageCount: resultField.optional(),
    catalog: catalog.optional(),
    original: resultField.optional(),
    filter: z
      .object({
        field: resultField,
        label: z.string().trim().min(1).max(80),
        values: z.array(z.string().trim().min(1).max(80)).min(1).max(20),
      })
      .strict()
      .optional(),
    presets: z
      .array(
        z
          .object({
            id: identifier,
            label: z.string().trim().min(1).max(48),
            where: z
              .record(
                resultField,
                z.union([z.string().max(200), z.number(), z.boolean()]),
              )
              .refine(
                (where) =>
                  Object.keys(where).length >= 1 &&
                  Object.keys(where).length <= 8,
                {
                  message: 'A preset requires between one and eight conditions',
                },
              ),
          })
          .strict(),
      )
      .min(1)
      .max(8)
      .optional(),
    highlight: identifier.optional(),
    related: z
      .object({
        view: identifier,
        localField: resultField,
        remoteField: resultField,
      })
      .strict()
      .optional(),
  })
  .strict();
const view = z
  .object({
    id: identifier,
    title: z.string().trim().min(1).max(120),
    layout: z.enum(['list', 'table', 'timeline']).default('list'),
    tableId,
    itemField: resultField.optional(),
    requiredField: resultField.optional(),
    orderBy: resultOrder.optional(),
    reader: reader.optional(),
    fields: z
      .array(
        z
          .object({
            key: resultField,
            label: z.string().trim().min(1).max(120),
            format: z
              .enum([
                'text',
                'metadata',
                'date',
                'markdown',
                'number',
                'link',
                'prose',
                'badge',
              ])
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(24),
    where: z.record(z.string(), z.json()).default({}),
  })
  .strict();

export const topicDefinition = z
  .object({
    name: z.string().trim().min(1).max(120),
    objective: z.string().trim().max(4000).default(''),
    researchTaskId: z.uuid().toLowerCase().nullable().optional(),
    researchTaskIds: z.array(z.uuid().toLowerCase()).max(30).optional(),
    taskIds: z.array(z.uuid().toLowerCase()).max(50).default([]),
    views: z.array(view).max(12).default([]),
    page: z
      .object({
        entry: workspace
          .optional()
          .describe(
            'Replace one sidebar landing page with this saved page. Explicit owner request only. Omit to restore native navigation.',
          ),
        html: z.string().max(200_000),
        actions: z
          .array(
            z.strictObject({
              name: businessName,
              release: z.string().regex(/^[a-f0-9-]{36}:[1-9][0-9]*$/),
            }),
          )
          .max(24)
          .refine(
            (entries) =>
              new Set(entries.map((entry) => entry.name)).size ===
              entries.length,
          )
          .optional()
          .describe(
            'Bind button[data-topic-service] to a published service name and exact release from services_list. Opens the authenticated host form. The page cannot submit or inspect its data.',
          ),
        css: z.string().max(100_000).default(''),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict()
  .superRefine(({ researchTaskIds, taskIds, views }, ctx) => {
    if (
      researchTaskIds &&
      new Set(researchTaskIds).size !== researchTaskIds.length
    )
      ctx.addIssue({
        code: 'custom',
        path: ['researchTaskIds'],
        message: 'Duplicate discovery task IDs',
      });
    if (new Set(taskIds).size !== taskIds.length)
      ctx.addIssue({
        code: 'custom',
        path: ['taskIds'],
        message: 'Duplicate task IDs',
      });
    if (new Set(views.map(({ id }) => id)).size !== views.length)
      ctx.addIssue({
        code: 'custom',
        path: ['views'],
        message: 'Duplicate view IDs',
      });
    for (const [index, item] of views.entries()) {
      const presets = item.reader?.presets ?? [];
      if (
        new Set(presets.map(({ id }) => id)).size !== presets.length ||
        presets.some(({ where }) =>
          Object.keys(where).some(
            (key) =>
              Object.hasOwn(item.where, key) ||
              key === item.reader?.filter?.field,
          ),
        )
      )
        ctx.addIssue({
          code: 'custom',
          path: ['views', index, 'reader', 'presets'],
          message:
            'Preset IDs must be unique and conditions must preserve the view and category scope',
        });
      if (item.reader?.recentHours && !item.reader.date)
        ctx.addIssue({
          code: 'custom',
          path: ['views', index, 'reader', 'date'],
          message: 'A recent-hours window requires a UTC date field',
        });
      const inventory = item.reader?.catalog;
      if (
        inventory &&
        ((inventory.layout === 'media' && !item.itemField) ||
          (inventory.durationField &&
            !item.fields.some(
              (field) => field.key === inventory.durationField,
            )) ||
          [inventory.columns, inventory.exportFields ?? []].some(
            (keys) =>
              new Set(keys).size !== keys.length ||
              keys.some(
                (key) => !item.fields.some((field) => field.key === key),
              ),
          ) ||
          new Set(inventory.filters?.map(({ field }) => field)).size !==
            (inventory.filters?.length ?? 0) ||
          inventory.filters?.some((filter) =>
            Object.hasOwn(item.where, filter.field),
          ) ||
          (inventory.action &&
            (!item.itemField || !taskIds.includes(inventory.action.taskId))))
      )
        ctx.addIssue({
          code: 'custom',
          path: ['views', index, 'reader', 'catalog'],
          message:
            'Catalog columns must exist and filters must preserve the view scope',
        });
      for (const [linked, allowSelf] of [
        [item.reader?.highlight, false],
        [item.reader?.related?.view, true],
      ] as const) {
        if (
          linked &&
          ((!allowSelf && linked === item.id) ||
            !views.some(({ id }) => id === linked))
        )
          ctx.addIssue({
            code: 'custom',
            path: ['views', index, 'reader'],
            message:
              'Reader links must stay in the topic; highlights must reference another view',
          });
      }
      if (
        new Set(item.fields.map(({ key }) => key)).size !== item.fields.length
      )
        ctx.addIssue({
          code: 'custom',
          path: ['views', index, 'fields'],
          message: 'Duplicate field keys',
        });
      if (JSON.stringify(item.where).length > 4000)
        ctx.addIssue({
          code: 'custom',
          path: ['views', index, 'where'],
          message: 'Filter is too large',
        });
    }
  });

export const topicSaveInput = z
  .object({
    id: z.uuid().toLowerCase().optional(),
    revision: z.number().int().positive().optional(),
    definition: topicDefinition,
    newResearchTasks: z.array(researchTaskDraft).max(30).optional(),
  })
  .strict()
  .refine(({ id, revision }) => Boolean(id) === Boolean(revision), {
    message: 'Updating a topic requires both its ID and revision',
  })
  .refine(
    ({ definition, newResearchTasks }) =>
      (definition.researchTaskIds?.length ??
        Number(Boolean(definition.researchTaskId))) +
        (newResearchTasks?.length ?? 0) <=
      30,
    {
      path: ['newResearchTasks'],
      message: 'A topic supports up to 30 discovery tasks',
    },
  );

const record = z.object({
  id: z.uuid().toLowerCase(),
  revision: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
});
const researchTaskSummary = z.object({
  id: z.uuid().toLowerCase(),
  name: z.string(),
  enabled: z.boolean(),
});
export const topic = topicDefinition.safeExtend({
  ...record.shape,
  researchTaskId: z.uuid().toLowerCase().nullable(),
  researchTaskIds: z.array(z.uuid().toLowerCase()),
  researchTasks: z.array(researchTaskSummary),
});
export const topicSummary = record.extend({
  entry: workspace.optional(),
  name: z.string(),
  objective: z.string(),
  researchTaskId: z.uuid().toLowerCase().nullable(),
  researchTaskIds: z.array(z.uuid().toLowerCase()),
  taskIds: z.array(z.uuid().toLowerCase()),
  viewCount: z.number().int().nonnegative(),
});

const selection = (research: boolean) => `SELECT t.*, COALESCE((SELECT jsonb_agg(link.task_id ORDER BY link.position)
  FROM topic_tasks link WHERE link.topic_id=t.id),'[]'::jsonb) AS task_ids,
  ${research ? `COALESCE((SELECT jsonb_agg(jsonb_build_object('id', r.id, 'name',r.definition->>'name',
    'enabled',COALESCE((r.definition->>'enabled')::boolean,false)) ORDER BY link.position)
    FROM topic_research_tasks link JOIN research_tasks r ON r.id=link.research_task_id
    WHERE link.topic_id=t.id),'[]'::jsonb)` : "'[]'::jsonb"} AS research_tasks,
  COALESCE((SELECT jsonb_agg(link.research_task_id ORDER BY link.position)
    FROM topic_research_tasks link WHERE link.topic_id=t.id),'[]'::jsonb) AS research_task_ids FROM topics t`;

function readTopic(row: Record<string, unknown>): z.output<typeof topic> {
  const researchTasks = row.research_tasks as z.output<
    typeof researchTaskSummary
  >[];
  const researchTaskIds = row.research_task_ids as string[];
  return {
    id: String(row.id),
    revision: Number(row.revision),
    name: String(row.name),
    objective: String(row.objective),
    researchTaskId: researchTaskIds[0] ?? null,
    researchTaskIds,
    researchTasks,
    taskIds: row.task_ids as string[],
    views: row.views as z.output<typeof view>[],
    page: (row.page ?? null) as z.output<typeof topicDefinition>['page'],
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

export function createTopicService(db: Database, applications?: import('../applications/catalog.ts').Applications) {
  const researchEnabled = () => applications?.enabled('research') !== false;
  return {
    async directory(input: unknown) {
      const {section} = directoryInput.parse(input);
      if ((section === 'sources' && applications?.enabled('collection') === false) ||
          (section === 'research' && applications?.enabled('research') === false))
        throw new CollectionError('APPLICATION_DISABLED');
      return directory(db, input);
    },
    async delete(id: string, revision: number) {
      z.uuid().toLowerCase().parse(id);
      z.number().int().positive().parse(revision);
      return db.transaction(async (tx) => {
        const row = (
          await tx.query('SELECT revision FROM topics WHERE id=$1 FOR UPDATE', [
            id,
          ])
        ).rows[0];
        if (!row) throw new CollectionError('TOPIC_NOT_FOUND', '专题不存在。');
        if (Number(row.revision) !== revision)
          throw new CollectionError(
            'TOPIC_REVISION_CONFLICT',
            '专题已变更，请重新加载后再删除。',
          );
        await tx.query('DELETE FROM topics WHERE id=$1', [id]);
        return { deleted: true };
      });
    },
    async list() {
      return (
        await db.query(`SELECT t.id,t.revision,t.name,t.objective,t.updated_at,
          t.page->>'entry' AS entry,jsonb_array_length(t.views) AS view_count,
          COALESCE((SELECT jsonb_agg(link.task_id ORDER BY link.position)
            FROM topic_tasks link WHERE link.topic_id=t.id),'[]'::jsonb) AS task_ids,
          COALESCE((SELECT jsonb_agg(link.research_task_id ORDER BY link.position)
            FROM topic_research_tasks link WHERE link.topic_id=t.id),'[]'::jsonb) AS research_task_ids
          FROM topics t
          ORDER BY t.updated_at DESC,t.id`)
      ).rows.map((row): z.output<typeof topicSummary> => {
        const researchTaskIds = row.research_task_ids as string[];
        return {
          id: String(row.id),
          revision: Number(row.revision),
          name: String(row.name),
          objective: String(row.objective),
          updatedAt: new Date(row.updated_at as string).toISOString(),
          taskIds: row.task_ids as string[],
          researchTaskIds,
          researchTaskId: researchTaskIds[0] ?? null,
          viewCount: Number(row.view_count),
          ...(row.entry ? { entry: workspace.parse(row.entry) } : {}),
        };
      });
    },
    async get(id: string) {
      const [row] = (
        await db.query(`${selection(researchEnabled())} WHERE t.id=$1`, [
          z.uuid().toLowerCase().parse(id),
        ])
      ).rows;
      if (!row) throw new CollectionError('TOPIC_NOT_FOUND', '专题不存在。');
      return readTopic(row);
    },
    async save(input: unknown) {
      const parsed = topicSaveInput.safeParse(input);
      if (!parsed.success)
        throw new CollectionError(
          'INVALID_ARGUMENT',
          '请检查专题名称、视图和关联任务。',
        );
      const { id, revision, definition, newResearchTasks = [] } = parsed.data;
      if (newResearchTasks.length && applications?.enabled('research') === false)
        throw new CollectionError('APPLICATION_DISABLED');
      return db.transaction(async (tx) => {
        await lockWorkflowBindings(tx);
        const topicId = id ?? randomUUID();
        const entry = definition.page?.entry;
        if (
          entry &&
          (
            await tx.query(
              "SELECT id FROM topics WHERE id<>$1 AND page->>'entry'=$2 LIMIT 1",
              [topicId, entry],
            )
          ).rows.length
        )
          throw new CollectionError(
            'TOPIC_REFERENCE_INVALID',
            '管理入口已有页面。请先查看当前绑定并保留原有配置。',
          );
        const actions = definition.page?.actions ?? [];
        if (actions.length) {
          const rows = (
            await tx.query(
              `SELECT definition->'service'->>'name' AS name, id::text||':'||revision::text AS release
               FROM processing_tasks WHERE definition->'service'->>'name'=ANY($1::text[])`,
              [actions.map((action) => action.name)],
            )
          ).rows;
          // An existing stale binding stays inert during unrelated edits.
          // A new binding must match the exact live publication.
          const prior = id
            ? ((await tx.query('SELECT page FROM topics WHERE id=$1', [id]))
                .rows[0]?.page as { actions?: typeof actions } | undefined)
            : undefined;
          for (const action of actions)
            if (
              ![...rows, ...(prior?.actions ?? [])].some(
                (row) =>
                  row.name === action.name && row.release === action.release,
              )
            )
              throw new CollectionError(
                'TOPIC_REFERENCE_INVALID',
                '页面操作的服务不存在或版本已改变，请核对当前发布版本。',
              );
        }
        const researchTaskIds =
          definition.researchTaskIds ??
          (definition.researchTaskId ? [definition.researchTaskId] : []);
        if (!researchEnabled()) {
          // Preserve dormant links even if an editor only sends visible data.
          // Never attach a new reference while its owner is unavailable.
          const links = (await tx.query(
            'SELECT research_task_id FROM topic_research_tasks WHERE topic_id=$1 ORDER BY position',
            [topicId],
          )).rows.map(row => String(row.research_task_id));
          if (newResearchTasks.length || (researchTaskIds.length &&
              (links.length !== researchTaskIds.length || links.some((value,index) => researchTaskIds[index] !== value))))
            throw new CollectionError('APPLICATION_DISABLED');
          researchTaskIds.splice(0,researchTaskIds.length,...links);
        } else if (
          researchTaskIds.length &&
          (
            await tx.query(
              'SELECT id FROM research_tasks WHERE id=ANY($1::uuid[]) ORDER BY id FOR KEY SHARE',
              [researchTaskIds],
            )
          ).rows.length !== researchTaskIds.length
        )
          throw new CollectionError(
            'TOPIC_REFERENCE_INVALID',
            '关联的来源发现任务不存在。',
          );
        for (const draft of newResearchTasks)
          researchTaskIds.push(
            (await saveResearchTask(tx, researchTaskInput.parse(draft))).id,
          );
        const values = [
          topicId,
          definition.name,
          definition.objective,
          researchTaskIds[0] ?? null,
          JSON.stringify(definition.views),
          definition.page == null ? null : JSON.stringify(definition.page),
        ];
        const tableIds = [
          ...new Set(
            definition.views.flatMap(({ tableId, reader }) =>
              reader?.catalog?.info
                ? [tableId, reader.catalog.info.tableId]
                : [tableId],
            ),
          ),
        ];
        if (
          tableIds.length &&
          (
            await tx.query(
              'SELECT id FROM data_tables WHERE id=ANY($1::text[])',
              [tableIds],
            )
          ).rows.length !== tableIds.length
        )
          throw new CollectionError(
            'TOPIC_REFERENCE_INVALID',
            '视图关联的数据表不存在。',
          );
        const updated = id
          ? await tx.query(
              `UPDATE topics SET name=$2,objective=$3,research_task_id=$4,views=$5::jsonb,
              page=$6::jsonb,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND revision=$7 RETURNING id`,
              [...values, revision],
            )
          : await tx.query(
              'INSERT INTO topics(id,name,objective,research_task_id,views,page) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb) RETURNING id',
              values,
            );
        if (!updated.rows.length)
          throw new CollectionError(
            'TOPIC_REVISION_CONFLICT',
            '专题已变更，请重新加载后再保存。',
          );
        await tx.query('DELETE FROM topic_research_tasks WHERE topic_id=$1', [
          topicId,
        ]);
        await tx.query(
          `INSERT INTO topic_research_tasks(topic_id,research_task_id,position)
          SELECT $1,id,ord-1 FROM unnest($2::uuid[]) WITH ORDINALITY AS link(id,ord)`,
          [topicId, researchTaskIds],
        );
        const taskIds = definition.taskIds;
        if (
          taskIds.length &&
          (
            await tx.query(
              'SELECT id FROM processing_tasks WHERE id=ANY($1::uuid[]) ORDER BY id FOR KEY SHARE',
              [taskIds],
            )
          ).rows.length !== taskIds.length
        )
          throw new CollectionError(
            'TOPIC_REFERENCE_INVALID',
            '关联的工作流不存在。',
          );
        await tx.query('DELETE FROM topic_tasks WHERE topic_id=$1', [topicId]);
        for (const [position, taskId] of taskIds.entries()) {
          const attached = await tx.query(
            `INSERT INTO topic_tasks(topic_id,task_id,position)
            VALUES($1,$2,$3) ON CONFLICT(task_id) DO NOTHING RETURNING task_id`,
            [topicId, taskId, position],
          );
          if (!attached.rows.length)
            throw new CollectionError(
              'TOPIC_TASK_ASSIGNED',
              '该工作流已属于其他专题。',
            );
        }
        const [row] = (await tx.query(`${selection(researchEnabled())} WHERE t.id=$1`, [topicId]))
          .rows;
        return readTopic(row);
      });
    },
  };
}

export type TopicService = ReturnType<typeof createTopicService>;
