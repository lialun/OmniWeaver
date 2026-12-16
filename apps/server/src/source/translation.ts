import { textPrefix } from '@omniweaver/runtime';
import { load } from 'cheerio';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { ItemTranslation, StoredItem } from '@omniweaver/collector-engine';
import type { Database } from '../persistence/database.ts';
import { createLockManager } from '../persistence/locks.ts';
import {
  getPlatformLanguage,
  type SettingsStore,
} from '../persistence/settings.ts';
import type { ProcessingTask,TaskToolRun } from '../tasks/contracts.ts';
import {datasetName,dataKey} from '../tasks/data.ts';

import { translationInputTool,translationSaveTool } from '../applications/workflow-tools.ts';
export { translationInputTool,translationSaveTool,translationStatusTool,translationStatusesTool } from '../applications/workflow-tools.ts';
const translationVersion = z.strictObject({
  // A read-only batch echoes the submitted reference for correlation; its
  // lookup below canonicalizes identity without rewriting the request value.
  itemId: z.uuid(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export const translationVersions = z.array(translationVersion).min(1).max(100);

export const translationStatus = z.enum([
  'not_applicable',
  'pending',
  'translated',
  'skipped',
  'failed',
  'stale',
]);

export const translationSettingsInput = z.strictObject({
  enabled: z.boolean(),
  taskId: z.uuid().toLowerCase().nullable().optional(),
});
export const translationSettingsView = z.object({
  enabled: z.boolean(),
  taskId: z.uuid().toLowerCase().nullable(),
});
const bindingSchema = z.object({
  taskId: z.uuid().toLowerCase().nullable(),
  since: z.iso.datetime().nullable(),
});
const bindingKey = 'article_translation_binding';
const translationField=z.enum(['title','content','summary']);
const defaultOrder=['title','content','summary'] as const;
export const translationInputOptions = z.strictObject({
  fieldOrder:z.array(translationField).length(3).refine(fields=>new Set(fields).size===3).optional()
    .describe('Priority when fitting the excerpt. Include title, content and summary exactly once. Defaults to title, content, summary.'),
  maxCharacters: z.number().int().min(1).max(200_000).default(120_000),
  replaceCompleted:z.boolean().optional(),
});
const truncation = z
  .strictObject({
    sourceCharacters: z.number().int().positive(),
    includedCharacters: z.number().int().positive(),
  })
  .refine((value) => value.includedCharacters < value.sourceCharacters);
export const translationDetails = z.object({
  language: z.enum(['zh', 'en']),
  reason: z.string().nullable(),
  title: z.string().nullable(),
  excerpt: z.string().nullable(),
  truncation: truncation.nullable(),
});

/** Bound a reading excerpt, retaining complete Unicode characters and nearby boundaries. */
export function translationExcerpt(
  original: { title: string; summary: string; content: string },
  maxCharacters: number,
  fieldOrder: readonly z.infer<typeof translationField>[] = defaultOrder,
) {
  const sourceCharacters = Object.values(original).reduce(
    (sum, value) => sum + Array.from(value).length,
    0,
  );
  let limit = maxCharacters;
  for (;;) {
    let remaining = limit;
    const text = { title: '', summary: '', content: '' };
    for (const field of fieldOrder) {
      const characters = Array.from(original[field]);
      let selected = characters.slice(0, remaining).join('');
      if (characters.length > remaining && selected) {
        let boundary = selected.lastIndexOf('\n\n');
        for (const match of selected.matchAll(/[.!?。！？](?:\s|$)/gu))
          boundary = Math.max(boundary, match.index + 1);
        if (boundary >= selected.length * 0.9)
          selected = selected.slice(0, boundary);
      }
      text[field] = selected.trimEnd();
      remaining -= Array.from(text[field]).length;
    }
    // The task bridge has a 512 Ki-character JSON result budget, independent of model context.
    if (JSON.stringify(text).length > 480_000) {
      limit = Math.floor(limit * 0.9);
      continue;
    }
    const includedCharacters = Object.values(text).reduce(
      (sum, value) => sum + Array.from(value).length,
      0,
    );
    return {
      text,
      sourceCharacters,
      includedCharacters,
      truncated: includedCharacters < sourceCharacters,
    };
  }
}

const translatedFields = z
  .strictObject({
    title: z.string().trim().min(1).max(12_000).optional(),
    summary: z.string().trim().min(1).max(400_000).optional(),
    content: z.string().trim().min(1).max(2_000_000).optional(),
    truncation: truncation.optional(),
  })
  .refine((text) => Boolean(text.title || text.summary || text.content));
const translationParts = z
  .object({
    title: z
      .array(z.object({ dataset: datasetName, key: dataKey }).strict())
      .min(1)
      .max(256)
      .optional(),
    summary: z
      .array(z.object({ dataset: datasetName, key: dataKey }).strict())
      .min(1)
      .max(256)
      .optional(),
    content: z
      .array(z.object({ dataset: datasetName, key: dataKey }).strict())
      .min(1)
      .max(256)
      .optional(),
  })
  .strict()
  .refine(
    (parts) =>
      Object.values(parts).flat().length > 0 &&
      Object.values(parts).flat().length <= 256,
  );
const resultIdentity = {
  replaceCompleted: z.boolean().optional(),
  itemId: z.uuid().toLowerCase(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  language: z.enum(['zh', 'en']),
};
export const translationResult = z.discriminatedUnion('status', [
  z
    .strictObject({
      ...resultIdentity,
      status: z.literal('translated'),
      translation: translatedFields.optional(),
      parts: translationParts.optional(),
    })
    .refine((value) => Boolean(value.translation) !== Boolean(value.parts)),
  z.strictObject({
    ...resultIdentity,
    status: z.literal('skipped'),
    reason: z.enum([
      'same_language',
      'no_text',
      'too_short',
      'too_large',
      'unchanged',
    ]),
  }),
  z.strictObject({
    ...resultIdentity,
    status: z.literal('failed'),
    reason: z.enum(['model_error', 'invalid_output']),
  }),
]);
export const translationInputView = z.discriminatedUnion('state', [
  z.object({ state: z.literal('unavailable') }),
  z.object({
    state: z.literal('ready'),
    ...resultIdentity,
    detectedLanguage: z.string(),
    hasText: z.boolean(),
    truncated: z.boolean(),
    sourceCharacters: z.number().int().nonnegative(),
    includedCharacters: z.number().int().nonnegative(),
    text: z.object({
      title: z.string(),
      summary: z.string(),
      content: z.string(),
    }),
  }),
]);
function hasTool(task: ProcessingTask, name: string) {
  return task.definition.nodes.some((node) => node.tools.includes(name));
}

export function collectedBodyText(html: string): string {
  const $ = load(html, {}, false);
  $('script, style, template, noscript, iframe, svg').remove();
  $('br, hr').replaceWith('\n');
  $('p, div, li, tr, pre, blockquote, h1, h2, h3, h4, h5, h6').after('\n\n');
  return $.root()
    .text()
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const eligibleDocument = (since = 2, sources = 3) => `
    i.first_seen_at >= $${since}::timestamptz
    AND (i.content_kind IS NULL OR i.content_kind = 'document')
    AND COALESCE(i.content_kind, s.content_kind, 'document') = 'document'
    AND (cardinality($${sources}::uuid[]) = 0 OR i.source_id = ANY($${sources}::uuid[]))
`;
const candidateFrom = (retryFailed = false, replaceCompleted = false) => `
    FROM collected_items i JOIN sources s ON s.id = i.source_id
    LEFT JOIN item_translations t
      ON t.item_id = i.id AND t.target_language = $1 AND t.content_hash = i.content_hash
    WHERE ${eligibleDocument()}
      ${replaceCompleted ? '' : `AND (t.item_id IS NULL${retryFailed ? " OR t.status = 'failed'" : ''})`}
`;

export function createArticleTranslations(options: {
  db: Database;
  settings: SettingsStore;
  getTask: (id: string) => Promise<ProcessingTask | undefined>;
  modelReady: () => Promise<boolean>;
}) {
  const { db, settings, getTask } = options;
  const locks = createLockManager();

  async function binding(): Promise<z.infer<typeof bindingSchema>> {
    const saved = await settings.get(bindingKey);
    if (saved) return bindingSchema.parse(JSON.parse(saved));
    return {
      taskId: null,
      since: (await settings.get('article_translation_since')) ?? null,
    };
  }

  async function getSettings(): Promise<
    z.infer<typeof translationSettingsView>
  > {
    const state = await binding();
    return { enabled: Boolean(state.since), taskId: state.taskId };
  }

  async function configure(input: unknown) {
    const parsed = translationSettingsInput.safeParse(input);
    if (!parsed.success) throw new CollectionError('INVALID_SETTINGS');
    const lock = locks.acquire('article-translation', 'settings');
    try {
      const current = await binding();
      const { enabled, taskId = current.taskId } = parsed.data;
      if (enabled && !taskId)
        throw new CollectionError(
          'TRANSLATION_TASK_REQUIRED',
          '请先选择处理文档的翻译工作流。',
        );
      if (taskId && (enabled || taskId !== current.taskId)) {
        const task = await getTask(taskId);
        if (
          !task?.definition.onCollection?.contentKinds.includes('document') ||
          !hasTool(task, translationInputTool) ||
          !hasTool(task, translationSaveTool)
        )
          throw new CollectionError(
            'TRANSLATION_TASK_INVALID',
            '请选择由文档入库触发、并使用译文输入和保存工具的任务。',
          );
        if (enabled && !task.definition.enabled)
          throw new CollectionError(
            'TRANSLATION_TASK_PAUSED',
            '请先在工作流中启用该翻译任务。',
          );
      }
      // first_seen_at and collection changes are timestamped by PostgreSQL.
      // Host clock skew can otherwise skip the first new document or include old ones.
      let since=enabled?current.since:null;
      if(enabled && !since){
        const [row]=(await db.query(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS activated_at`)).rows;
        since=z.iso.datetime().parse(row.activated_at);
      }
      await settings.set(
        bindingKey,
        JSON.stringify({
          taskId,
          since,
        }),
      );
      return { enabled, taskId };
    } finally {
      lock.release();
    }
  }

  async function taskPreferences(task: ProcessingTask) {
    const state = await binding();
    if (
      !state.since ||
      state.taskId !== task.id ||
      !task.definition.onCollection?.contentKinds.includes('document')
    )
      return undefined;
    const { language } = await getPlatformLanguage(settings);
    return {
      language,
      since: task.definition.onCollection.onlyNew
        ? state.since
        : '1970-01-01T00:00:00.000Z',
      sourceIds: task.definition.onCollection.sourceIds,
    };
  }

  function manualSince(task: ProcessingTask, since: string) {
    if (!task.definition.onCollection?.onlyNew) return since;
    const cutoff = task.definition.onCollection?.committedSince;
    return cutoff && Date.parse(cutoff) > Date.parse(since) ? cutoff : since;
  }

  async function runPreferences(itemId: string, run?: TaskToolRun) {
    if (!run) throw new CollectionError('TASK_RESOURCE_DENIED');
    if (!run.itemIds.includes(itemId)) return undefined;
    const task = await getTask(run.taskId);
    if (!task) return undefined;
    const config = await taskPreferences(task);
    return (
      config && {
        ...config,
        since: run.manualSelection
          ? manualSince(task, config.since)
          : config.since,
        runId: run.id,
        retryFailed:
          run.replayAcknowledged === true || run.manualSelection === true,
      }
    );
  }

  async function statuses(
    input: z.input<typeof translationVersions>,
    includeDetails = false,
  ) {
    const versions = translationVersions.parse(input);
    if (includeDetails && versions.length > 20)
      throw new CollectionError(
        'INVALID_ARGUMENT',
        '每次最多读取 20 篇文章的译文详情。',
      );
    const state = await binding();
    const task = state.taskId ? await getTask(state.taskId) : undefined;
    const config = task ? await taskPreferences(task) : undefined;
    const { rows } = await db.query(
      `SELECT i.id, i.content_hash, (${eligibleDocument()}) AS eligible, t.status
       ${
         includeDetails
           ? `, t.reason, left(t.translation->>'title', 400) AS translated_title,
         left(coalesce(t.translation->>'content', t.translation->>'summary'), 4000) AS translated_excerpt,
         t.translation->'truncation' AS truncation`
           : ''
       }
       FROM collected_items i JOIN sources s ON s.id = i.source_id
       LEFT JOIN item_translations t ON t.item_id = i.id
         AND t.target_language = $1 AND t.content_hash = i.content_hash
       WHERE i.id = ANY($4::uuid[])`,
      [
        config?.language ?? null,
        config?.since ?? null,
        config?.sourceIds ?? [],
        [...new Set(versions.map((v) => v.itemId))],
      ],
    );
    const items = new Map(
      rows.map((item) => [String(item.id).toLowerCase(), item]),
    );
    return versions.map(({ itemId, contentHash }) => {
      const item = items.get(itemId.toLowerCase());
      let status: z.infer<typeof translationStatus>;
      if (!item || item.content_hash !== contentHash) status = 'stale';
      else if (!state.since || !state.taskId) status = 'not_applicable';
      else if (!config) status = 'failed';
      else if (!item.eligible) status = 'not_applicable';
      else if (item.status) status = translationStatus.parse(item.status);
      else
        status =
          task?.definition.enabled &&
          hasTool(task, translationInputTool) &&
          hasTool(task, translationSaveTool)
            ? 'pending'
            : 'failed';
      const details =
        includeDetails &&
        config &&
        (status === 'translated' || status === 'skipped')
          ? translationDetails.parse({
              language: config.language,
              reason: item?.reason ?? null,
              title: item?.translated_title ?? null,
              excerpt: item?.translated_excerpt ?? null,
              truncation: item?.truncation ?? null,
            })
          : undefined;
      return { itemId, contentHash, status, ...(details && { details }) };
    });
  }

  return {
    getSettings,
    configure,
    /** Host-owned deletion keeps the existing binding lock until removal ends. */
    async guardTaskDeletion(taskId: string, remove: () => Promise<void>) {
      const lock = locks.acquire('article-translation', 'delete-task');
      try {
        if ((await binding()).taskId?.toLowerCase() === taskId.toLowerCase())
          throw new CollectionError(
            'TASK_WORKFLOW_IN_USE',
            '此工作流仍绑定内容翻译，请先到「应用 → 已安装 → 内容翻译」解除绑定。',
          );
        await remove();
      } finally {
        lock.release();
      }
    },
    statuses,
    async canSchedule(task: ProcessingTask) {
      if (
        !hasTool(task, translationInputTool) &&
        !hasTool(task, translationSaveTool)
      )
        return true;
      const config = await taskPreferences(task);
      if (!config) return !task.definition.onCollection?.onlyNew;
      return options.modelReady();
    },
    async collectionGate(task: ProcessingTask, manualInput?: unknown) {
      if (
        !hasTool(task, translationInputTool) &&
        !hasTool(task, translationSaveTool)
      )
        return undefined;
      const config = await taskPreferences(task);
      if (!config && !task.definition.onCollection?.onlyNew) return undefined;
      if (config && manualInput !== undefined) {
        const selected = z
          .object({
            itemIds: z
              .array(z.uuid().toLowerCase())
              .min(1)
              .max(20)
              .refine((ids) => new Set(ids).size === ids.length),
          })
          .passthrough()
          .safeParse(manualInput);
        if (selected.success) {
          const itemIds = [...new Set(selected.data.itemIds)];
          if (itemIds.length <= task.definition.onCollection!.batchSize) {
            const { rows } = await db.query(
              `SELECT i.id FROM collected_items i JOIN sources s ON s.id=i.source_id
               WHERE i.first_seen_at >= $1::timestamptz
                 AND (cardinality($2::uuid[])=0 OR i.source_id=ANY($2::uuid[]))
                 AND COALESCE(i.content_kind,s.content_kind,'document')=ANY($4::text[])
                 AND i.id=ANY($3::uuid[])`,
              [manualSince(task, config.since), config.sourceIds, itemIds, task.definition.onCollection!.contentKinds],
            );
            if (rows.length === itemIds.length)
              return { since: config.since, manualItemIds: itemIds };
          }
        }
      }
      return { since: config?.since ?? null };
    },
    async status(
      itemId: string,
      contentHash: string,
    ): Promise<z.infer<typeof translationStatus>> {
      return (await statuses([{ itemId, contentHash }]))[0]!.status;
    },
    async input(
      itemId: string,
      run?: TaskToolRun,
      excerptOptions: z.input<typeof translationInputOptions> = {},
    ): Promise<z.infer<typeof translationInputView>> {
      const config = await runPreferences(itemId, run);
      if (!config) return { state: 'unavailable' };
      const {
        rows: [row],
      } = await db.query(
        `SELECT i.content_hash, i.title, i.summary, i.content, i.content_html
         ${candidateFrom(config.retryFailed, excerptOptions.replaceCompleted)} AND i.id = $4`,
        [config.language, config.since, config.sourceIds, itemId],
      );
      if (!row) return { state: 'unavailable' };
      const text = {
        title: String(row.title ?? '').trim(),
        summary: String(row.summary ?? '').trim(),
        content:
          String(row.content ?? '').trim() ||
          collectedBodyText(String(row.content_html ?? '')),
      };
      const {maxCharacters,fieldOrder}=translationInputOptions.parse(excerptOptions);
      const excerpt = translationExcerpt(text,maxCharacters,fieldOrder);
      const sample = Object.values(text)
        .map((value) => textPrefix(value, 1_500))
        .join('\n');
      const { detect } = await import('tinyld');
      return {
        state: 'ready',
        itemId,
        contentHash: String(row.content_hash),
        language: config.language,
        detectedLanguage: detect(sample),
        hasText: /\p{L}/u.test(sample),
        ...excerpt,
      };
    },
    async save(input: z.infer<typeof translationResult>, run?: TaskToolRun) {
      const config = await runPreferences(input.itemId, run);
      if (!config || config.language !== input.language) return { saved: false };
      let fields = input.status === 'translated' ? input.translation : undefined;
      if (input.status === 'translated' && input.parts) {
        const eligible = await db.query(
          `SELECT i.id ${candidateFrom(config.retryFailed, input.replaceCompleted)}
             AND i.id=$4 AND i.content_hash=$5`,
          [
            config.language,
            config.since,
            config.sourceIds,
            input.itemId,
            input.contentHash,
          ],
        );
        if (!eligible.rows.length) return { saved: false };
        const references = Object.entries(input.parts).flatMap(([field, parts]) =>
          parts.map((reference) => ({ ...reference, field })),
        );
        const { rows } = await db.query(
          `WITH requested AS MATERIALIZED (
               SELECT dataset,key,field,count(*)::bigint AS copies
               FROM jsonb_to_recordset($2::jsonb) refs(dataset text,key text,field text)
               GROUP BY dataset,key,field
             ), unique_refs AS MATERIALIZED (
               SELECT DISTINCT dataset,key FROM requested
             ), chunks AS MATERIALIZED (
               SELECT refs.dataset,refs.key,
                 CASE WHEN jsonb_typeof(d.value->'text')='string' THEN d.value->>'text' END AS text
               FROM unique_refs refs LEFT JOIN processing_data d
                 ON d.task_id=$1 AND d.dataset=refs.dataset AND d.key=refs.key
             ), sizes AS MATERIALIZED (
               SELECT dataset,key,text,
                 length(text)+length(regexp_replace(text COLLATE "C",
                   U&'[^\\+010000-\\+10FFFF]','','g')) AS units
               FROM chunks
             ), fields AS MATERIALIZED (
               SELECT r.field,
                 sum(s.units*r.copies)+greatest(sum(r.copies)-1,0) AS units,
                 bool_and(s.text IS NOT NULL AND s.units>0) AS valid
               FROM requested r JOIN sizes s USING(dataset,key) GROUP BY r.field
             ), budget AS MATERIALIZED (
               SELECT coalesce(bool_and(valid AND units<=CASE field
                 WHEN 'title' THEN 12000 WHEN 'summary' THEN 400000 ELSE 2000000 END)
                 AND sum(units)<=2400000,false) AS allowed FROM fields
             )
             SELECT s.dataset,s.key,CASE WHEN budget.allowed THEN s.text END AS text,budget.allowed
             FROM budget CROSS JOIN sizes s`,
          [run!.taskId, JSON.stringify(references)],
        );
        if (!rows.length || !rows[0].allowed)
          throw new CollectionError(
            'INVALID_ARGUMENT',
            '译文分段缺失或超过完整保存容量。',
          );
        const pieces = new Map(
          rows.map((row) => [JSON.stringify([row.dataset, row.key]), row.text]),
        );
        const assembled: Record<string, string> = {};
        let total = 0;
        for (const [field, parts] of Object.entries(input.parts)) {
          const text = [];
          for (const reference of parts) {
            const piece = pieces.get(
              JSON.stringify([reference.dataset, reference.key]),
            );
            if (typeof piece !== 'string' || !piece.trim())
              throw new CollectionError(
                'INVALID_ARGUMENT',
                '译文分段缺失或无效。',
              );
            total += piece.length;
            if (total > 2_400_000)
              throw new CollectionError(
                'INVALID_ARGUMENT',
                '译文超过完整保存容量。',
              );
            text.push(piece);
          }
          assembled[field] = text.join('\n');
        }
        fields = translatedFields.parse(assembled);
      }
      const value =
        input.status === 'translated'
          ? JSON.stringify({ language: input.language, ...fields })
          : null;
      const reason = input.status === 'translated' ? null : input.reason;
      // Lock the source version through this statement, then recheck terminal
      // eligibility against the actual conflicting row, not its earlier snapshot.
      const { rows } = await db.query(
        `INSERT INTO item_translations
             (item_id, target_language, content_hash, translation, status, reason, attempts, retry_at, task_run_id)
           SELECT i.id, $1, i.content_hash, $5::jsonb, $6, $7,
                  CASE WHEN $6 = 'failed' THEN 1 ELSE 0 END, NULL,
                  $8
           ${candidateFrom(config.retryFailed, input.replaceCompleted)} AND i.id = $4 AND i.content_hash = $9
           FOR SHARE OF i
           ON CONFLICT (item_id, target_language) DO UPDATE SET
             content_hash = excluded.content_hash, translation = excluded.translation,
             status = excluded.status, reason = excluded.reason, attempts = excluded.attempts,
             retry_at = excluded.retry_at, task_run_id = excluded.task_run_id
           WHERE item_translations.content_hash <> excluded.content_hash
             OR $10::boolean OR ($11::boolean AND item_translations.status = 'failed')
           RETURNING item_id`,
        [
          config.language,
          config.since,
          config.sourceIds,
          input.itemId,
          value,
          input.status,
          reason,
          config.runId,
          input.contentHash,
          input.replaceCompleted === true,
          config.retryFailed,
        ],
      );
      return { saved: rows.length > 0 };
    },
    async attach(items: StoredItem[]): Promise<StoredItem[]> {
      if (!items.length || !(await binding()).since) return items;
      const { language } = await getPlatformLanguage(settings);
      const { rows } = await db.query(
        `SELECT t.item_id, t.content_hash, t.translation
         FROM item_translations t
         JOIN collected_items i ON i.id = t.item_id AND i.content_hash = t.content_hash
         JOIN sources s ON s.id = i.source_id
         WHERE t.item_id = ANY($1::uuid[]) AND t.target_language = $2 AND t.status = 'translated'
           AND COALESCE(i.content_kind, s.content_kind, 'document') = 'document'`,
        [items.map(({ id }) => id), language],
      );
      const translated = new Map(rows.map((row) => [row.item_id, row]));
      return items.map((item) => {
        const row = translated.get(item.id);
        return row?.content_hash === item.contentHash
          ? { ...item, translation: row.translation as ItemTranslation }
          : item;
      });
    },
  };
}

export type ArticleTranslations = ReturnType<typeof createArticleTranslations>;
