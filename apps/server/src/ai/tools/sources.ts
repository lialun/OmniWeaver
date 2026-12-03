import {
  CollectionError,
  sourceInputSchema,
} from '@omniweaver/collector-engine';
import { z } from 'zod';
import { itemSchema } from '@omniweaver/collector-sdk/contracts';
import { noInput, pagination, summaryItem, uuid } from './common.ts';
import { itemMedia } from '../../source/service.ts';
import type { PlatformServices, ToolAdder } from './index.ts';
const storageUsage = z.object({
  dataBytes: z.number().int().nonnegative(),
  mediaBytes: z.number().int().nonnegative(),
  measuredAt: z.string(),
});
const deletionVersion = z.object({
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  mediaBytes: z.number().int().nonnegative(),
}).strict();

export function registerSourcesTools(
  options: PlatformServices,
  add: ToolAdder,
) {
  add('sources_storage_status', 'Media storage status', 'Read only the live media-disk write guard, without scanning source usage.',
    noInput, { readOnlyHint: true, openWorldHint: false }, 'read',
    { reason: 'Live infrastructure status.' }, async () => ({ volume: await options.sources.storageStatus() }), z.object({}).passthrough());
  add('storage_retention_get', 'Data retention settings', 'Read global or source retention. days=null inherits, days=0 keeps all data, positive days permanently expire items after first collection.',
    z.object({ sourceId: uuid.optional() }).strict(), { readOnlyHint: true, openWorldHint: false }, 'read',
    { reason: 'Read the effective retention and configuration revision.' },
    async ({ sourceId }) => options.sources.retentionSettings(sourceId), z.object({}).passthrough());
  add('storage_retention_preview', 'Preview retention change', 'Preview a global or source retention change without deleting data. Return a ten-minute token with affected counts. Show the owner the irreversible deletion scope before applying.',
    z.object({ sourceId: uuid.optional(), days: z.number().int().min(0).max(36500).nullable() }).strict(),
    { readOnlyHint: true, openWorldHint: false }, 'read', { reason: 'A non-destructive preview must precede retention activation.' },
    async ({ sourceId, days }) => options.sources.retentionPreview(sourceId, days), z.object({}).passthrough());
  add('storage_retention_apply', 'Apply confirmed retention', 'Apply a previously previewed policy only after the owner explicitly confirms the affected scope and irreversible expiry. A changed policy or expired token requires another preview.',
    z.object({ token: z.string().uuid() }).strict(), { readOnlyHint: false, destructiveHint: true, openWorldHint: false }, 'write',
    { reason: 'Owner-confirmed policy may permanently delete expired items in background batches.' },
    async ({ token }) => options.sources.retentionApply(token), z.object({}).passthrough());
  add(
    'sources_storage',
    'Storage overview',
    'Read available media-disk bytes, the active write-protection status and each source’s current item count and estimated size. A null estimate is awaiting measurement. Shared files can contribute to more than one source estimate.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Read-only storage monitoring; the output explains scope and measurement status.' },
    async () => options.sources.storageOverview(),
    z.object({
      volume: z.object({
        totalBytes: z.number().int().positive(),
        availableBytes: z.number().int().nonnegative(),
        minimumFreeBytes: z.number().int().nonnegative(),
        blocked: z.boolean(),
        blockedReason: z.enum(['bytes', 'inodes']).nullable(),
      }).nullable(),
      sources: z.array(z.object({
        id: uuid,
        name: z.string(),
        itemCount: z.number().int().nonnegative(),
        storage: storageUsage.nullable(),
        retentionDays: z.number().int().nonnegative().nullable().optional(),
      })),
    }),
  );
  add(
    'sources_storage_get',
    'Source storage details',
    'Read a source’s estimated item and media bytes and up to ten of its largest media files, with their associated item IDs when known.',
    z.object({ id: uuid }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Read-only source storage inspection by ID.' },
    async ({ id }) => options.sources.storageDetail(id),
    z.object({
      storage: storageUsage.nullable(),
      files: z.array(z.object({
        assetId: z.string(),
        bytes: z.number().int().nonnegative(),
        itemId: uuid.nullable(),
        title: z.string().nullable(),
      })),
    }),
  );
  add(
    'sources_import_items',
    'Import collected items',
    'Import standard historical items by external ID without advancing the source schedule or starting collection workflows. Upload local files through the authenticated source asset endpoint before referencing their IDs.',
    z
      .object({ id: uuid, items: z.array(itemSchema).min(1).max(1000) })
      .strict(),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    'write',
    { skills: ['omniweaver-add-source'] },
    async ({ id, items }, ctx) =>
      options.sources.importItems(id, items, ctx?.signal),
    z.object({}).passthrough(),
  );
  add(
    'sources_workspace_clear',
    'Clear source files',
    'Delete only this source persistent workspace. Source configuration and collected items remain. Refuses while the source is busy.',
    z.object({ id: uuid }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    {
      reason:
        'Explicit source-scoped persistent file deletion under the source lock.',
    },
    async ({ id }) => options.sources.clearWorkspace(id),
    z.object({ cleared: z.literal(true) }),
  );
  // Sources --------------------------------------------------------------
  add(
    'sources_summary',
    'Source summary',
    'Get aggregate source counts and health without listing items. Use this for an overview, "all sources", or total/failed counts instead of enumerating every source.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Direct source lookup, run or deletion; input schema and status describe this individual action.',
    },
    async () => {
      const items = await options.sources.list();
      const typeCounts: Record<string, number> = {};
      for (const source of items)
        typeCounts[source.type] = (typeCounts[source.type] ?? 0) + 1;
      return {
        total: items.length,
        enabled: items.filter((source) => source.enabled).length,
        typeCounts,
        failing: items.filter(
          (source) =>
            source.lastRun?.status === 'failed' ||
            source.lastRun?.status === 'interrupted',
        ).length,
        running: items.filter((source) => source.running).length,
        repairing: items.filter((source) => source.repairing).length,
      };
    },
    z.object({}).passthrough(),
  );
  add(
    'sources_list',
    'List sources',
    'List compact source summaries. Use sources_get for one source, including code on request. Paginate or filter large results instead of enumerating everything.',
    z
      .object({
        query: z.string().max(200).optional(),
        enabled: z.boolean().optional(),
        ...pagination,
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Direct source lookup, run or deletion; input schema and status describe this individual action.',
    },
    async (input) => {
      let items = await options.sources.list();
      const query = input.query?.toLowerCase();
      if (query)
        items = items.filter((source) =>
          `${source.name} ${source.url}`.toLowerCase().includes(query),
        );
      if (input.enabled !== undefined)
        items = items.filter((source) => source.enabled === input.enabled);
      const typeCounts: Record<string, number> = {};
      for (const source of items)
        typeCounts[source.type] = (typeCounts[source.type] ?? 0) + 1;
      return {
        total: items.length,
        enabled: items.filter((source) => source.enabled).length,
        typeCounts,
        failing: items.filter(
          (source) =>
            source.lastRun?.status === 'failed' ||
            source.lastRun?.status === 'interrupted',
        ).length,
        offset: input.offset ?? 0,
        limit: input.limit ?? 50,
        items: items
          .slice(input.offset ?? 0, (input.offset ?? 0) + (input.limit ?? 50))
          .map((source) => ({
            id: source.id,
            name: source.name,
            description: source.description,
            contentKind: source.contentKind,
            dependencies: source.dependencies,
            report: source.report,
            url: source.url,
            type: source.type,
            browserProvider: source.browserProvider,
            enabled: source.enabled,
            intervalSeconds: source.intervalSeconds,
            itemCount: source.itemCount,
            recentItemCount: source.recentItemCount,
            lastSuccessAt: source.lastSuccessAt,
            consecutiveFailures: source.consecutiveFailures,
            persistentFailure: source.persistentFailure,
            lastRun: source.lastRun
              ? {
                  status: source.lastRun.status,
                  startedAt: source.lastRun.startedAt,
                  finishedAt: source.lastRun.finishedAt,
                  itemCount: source.lastRun.itemCount,
                }
              : null,
            running: source.running,
            repairing: source.repairing,
            auth: source.auth,
          })),
      };
    },
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'sources_get',
    'Get source',
    'Read one source. Secrets are never returned. Set includeCode when editing the collector.',
    z.object({ id: uuid, includeCode: z.boolean().optional() }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Direct source lookup, run or deletion; input schema and status describe this individual action.',
    },
    async ({ id, includeCode }) => {
      const source = await options.sources.get(id, includeCode ?? false);
      if (!source) throw new CollectionError('SOURCE_NOT_FOUND', '来源不存在');
      return source;
    },
    z.object({}).passthrough(),
  );
  add(
    'sources_create',
    'Create source',
    'Create and compile a source. Disabled drafts are saved after compilation; enabled=true also performs a trial run. No generic idempotency.',
    z
      .object({
        name: z.string().max(200),
        description: z.string().max(4000).optional(),
        contentKind: z.enum(['document', 'message', 'record']).optional(),
        dependencies: z.record(z.string(), z.string()).optional(),
        report: z
          .object({
            endpointId: uuid,
            filterCode: z.string().max(65536).optional(),
          })
          .nullable()
          .optional(),
        url: z.string().optional(),
        type: z.enum(['rss', 'web', 'api', 'custom', 'report']),
        code: z
          .string()
          .max(64 * 1024)
          .optional(),
        config: z.record(z.string(), z.unknown()).optional(),
        auth: sourceInputSchema.in.shape.auth,
        useProxy: z.boolean().optional(),
        browserProvider: sourceInputSchema.in.shape.browserProvider,
        retentionDays: sourceInputSchema.in.shape.retentionDays,
        enabled: z.boolean().optional(),
        intervalSeconds: sourceInputSchema.in.shape.intervalSeconds.optional(),
      })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
    'write',
    { skills: ['omniweaver-add-source'] },
    async (input, ctx) => options.sources.create(input, ctx?.signal),
    z.object({}).passthrough(),
  );
  add(
    'sources_update',
    'Update source',
    'Merge a patch into a source inside the source lock. Set browserProvider to obscura or chrome to select the browser for this source, or null to clear the selection. Code, URL, dependencies, collector config and changed account bindings are preflighted. A failed check retains the old binding and credentials; a successful binding removes only source-local copies managed by that account.',
    z.object({ id: uuid, patch: z.record(z.string(), z.unknown()) }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
    'write',
    { skills: ['omniweaver-add-source', 'omniweaver-repair-source'] },
    async ({ id, patch }, ctx) =>
      options.sources.update(id, patch, ctx?.signal),
    z.object({}).passthrough(),
  );
  add(
    'sources_delete',
    'Delete source',
    'Delete a source and its data. This cannot be undone.',
    z.object({ id: uuid }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    {
      reason:
        'Direct source lookup, run or deletion; input schema and status describe this individual action.',
    },
    async ({ id }) => options.sources.delete(id),
    z.object({ deleted: z.boolean() }),
  );
  add(
    'sources_preview',
    'Preview source',
    'Compile and run candidate source code without saving. At most 20 sample items are returned.',
    z
      .object({
        input: sourceInputSchema.optional(),
        id: uuid.optional(),
        overrides: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'read',
    { skills: ['omniweaver-add-source'] },
    async (input, ctx) => {
      if (input.input && input.id)
        throw new CollectionError(
          'INVALID_ARGUMENT',
          'input and id are mutually exclusive',
        );
      let candidate = input.input;
      if (!candidate && input.id) {
        const source = await options.sources.get(input.id, true);
        if (!source)
          throw new CollectionError('SOURCE_NOT_FOUND', '来源不存在');
        candidate = {
          name: source.name,
          description: source.description,
          contentKind: source.contentKind,
          dependencies: source.dependencies,
          report: source.report,
          url: source.url,
          type: source.type,
          code: source.code,
          config: source.config,
          auth: source.auth,
          useProxy: source.useProxy,
          browserProvider: source.browserProvider,
          enabled: source.enabled,
          intervalSeconds: source.intervalSeconds,
          ...(input.overrides ?? {}),
        };
      }
      if (!candidate)
        throw new CollectionError('INVALID_ARGUMENT', '需要 input 或 id');
      const result = await options.sources.preview(
        candidate,
        ctx?.signal,
        input.id,
      );
      return {
        items: result.items.slice(0, 20),
        itemCount: result.items.length,
        truncated: result.items.length > 20,
        logs: result.logs,
      };
    },
    z.object({
      items: z.array(z.any()),
      itemCount: z.number(),
      truncated: z.boolean(),
      logs: z.array(z.string()),
    }),
  );
  add(
    'sources_run',
    'Run source',
    'Run a source now. The returned CollectionRun.status is the real collection result.',
    z.object({ id: uuid }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
    'write',
    {
      reason:
        'Direct source lookup, run or deletion; input schema and status describe this individual action.',
    },
    async ({ id }, ctx) => options.sources.run(id, ctx?.signal),
    z.object({}).passthrough(),
  );
  add(
    'repairs_list',
    'List repairs',
    'List persisted repair records for a source, newest first. Use repairs_get for an in-memory running repair.',
    z
      .object({
        sourceId: uuid,
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async ({ sourceId, limit, offset }) => ({
      items: (await options.sources.repairs(sourceId, limit ?? 50)).slice(
        offset ?? 0,
      ),
    }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'repairs_get',
    'Get repair',
    'Read a repair by id. Running state comes from memory; after restart an unfinished repair is unavailable.',
    z.object({ id: uuid }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async ({ id }) => {
      const value = await options.sources.getRepair(id);
      if (!value)
        throw new CollectionError(
          'REPAIR_RESULT_UNAVAILABLE',
          '无法确认修复结果',
        );
      return value;
    },
    z.object({}).passthrough(),
  );
  add(
    'sources_repair',
    'Repair source',
    'Start an asynchronous AI repair. Returns a repairId immediately; poll repairs_get for the terminal result.',
    z.object({ sourceId: uuid }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
    'write',
    { skills: ['omniweaver-repair-source'] },
    async ({ sourceId }) => {
      const value = await options.sources.repair(sourceId);
      return {
        started: true,
        repairId: value.id,
        conversationId: value.conversationId ?? null,
      };
    },
    z.object({
      started: z.boolean(),
      repairId: z.string(),
      conversationId: z.string().nullable(),
    }),
  );
  add(
    'runs_list',
    'List runs',
    'List recent collection runs for a source.',
    z.object({ sourceId: uuid, ...pagination }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async ({ sourceId, limit, offset }) => ({
      items: (await options.sources.runs(sourceId, limit ?? 50)).slice(
        offset ?? 0,
      ),
    }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'runs_get',
    'Get run',
    'Read one collection run including its log.',
    z.object({ id: uuid }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async ({ id }) => {
      const value = await options.sources.getRun(id);
      if (!value) throw new CollectionError('RUN_NOT_FOUND', '运行记录不存在');
      return value;
    },
    z.object({}).passthrough(),
  );
  add(
    'items_list',
    'List items',
    'List collected items and available translations. Body fields are omitted by default; use items_get for one item.',
    z
      .object({
        sourceId: uuid,
        includeContent: z.boolean().optional(),
        ...pagination,
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async ({ sourceId, includeContent, limit, offset }) => ({
      items: (
        await options.sources.items(sourceId, limit ?? 50, offset ?? 0)
      ).map((item) => summaryItem(item, includeContent ?? false)),
    }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'items_read_text',
    'Read a collected text segment',
    'Read bounded original content, summary or HTML without loading the other body fields. Offsets are JavaScript UTF-16 positions; follow nextOffset until null for the complete text. Pass the first response contentHash on subsequent reads to reject mixed versions. Compact metadata preserves declared day precision as item.publishedAtPrecision, without forwarding arbitrary extra data. Never silently truncates the complete-text claim.',
    z
      .object({
        id: uuid,
        field: z.enum(['content', 'summary', 'contentHtml']).default('content'),
        offset: z.number().int().min(0).max(1_000_000).default(0),
        limit: z.number().int().min(2).max(32_000).default(16_000),
        contentHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded version-checked reads of an identified collected record; no authoring workflow required.',
    },
    async ({ id, field, offset, limit, contentHash }) => {
      const item = await options.sources.getItem(id);
      if (!item) throw new CollectionError('ITEM_NOT_FOUND', '条目不存在');
      if (contentHash && contentHash !== item.contentHash)
        throw new CollectionError(
          'ITEM_VERSION_CHANGED',
          '原文已更新，请从新版本的开头重新读取。',
        );
      const text = item[field] ?? '';
      let end = Math.min(text.length, offset + limit);
      // Keep a surrogate pair in the same segment when following nextOffset.
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1] ?? ''))
        end--;
      return {
        item: {
          id: item.id,
          sourceId: item.sourceId,
          contentHash: item.contentHash,
          title: item.title ?? '',
          url: item.url ?? '',
          author: item.author ?? '',
          publishedAt: item.publishedAt ?? null,
          ...(item.extra?.datePrecision === 'day' && {
            publishedAtPrecision: 'day',
          }),
          contentKind: item.contentKind ?? null,
          contentChars: item.content?.length ?? 0,
          summaryChars: item.summary?.length ?? 0,
          attachmentTypes: (item.attachments ?? []).map(
            (a) => a.contentType ?? 'application/octet-stream',
          ),
        },
        field,
        offset,
        totalChars: text.length,
        text: text.slice(offset, end),
        nextOffset: end < text.length ? end : null,
      };
    },
    z.object({
      item: z
        .object({ publishedAtPrecision: z.literal('day').optional() })
        .passthrough(),
      field: z.enum(['content', 'summary', 'contentHtml']),
      offset: z.number(),
      totalChars: z.number(),
      text: z.string(),
      nextOffset: z.number().nullable(),
    }),
  );
  add(
    'items_media',
    'Read item media references',
    'Read up to 100 unique managed image IDs and the optional avatar ID for one collected item, with its current content hash. Omits article text, HTML, credentials and original remote URLs. Use items_get or items_read_text for the body.',
    z.object({ id: uuid }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded presentation metadata from an identified collected item; the tool schema fully describes this read.',
    },
    async ({ id }) => {
      const item = await options.sources.getItem(id);
      if (!item) throw new CollectionError('ITEM_NOT_FOUND', '条目不存在');
      return itemMedia(item);
    },
    z.object({
      itemId: uuid,
      contentHash: z.string(),
      imageAssetIds: z.array(z.string()).max(100),
      avatarAssetId: z.string().nullable(),
    }),
  );
  add(
    'items_get',
    'Get item',
    'Read one collected item and its available translation. Large source bodies are returned with a platform resource URI instead of inline content.',
    z.object({ id: uuid }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async ({ id }) => {
      const item = await options.sources.getItem(id);
      if (!item) throw new CollectionError('ITEM_NOT_FOUND', '条目不存在');
      const bodyBytes = Buffer.byteLength(
        `${item.content ?? ''}${item.contentHtml ?? ''}`,
      );
      if (bodyBytes > 1024 * 1024) {
        const { content: _content, contentHtml: _html, ...summary } = item;
        return {
          item: summary,
          bodyResourceUri: `omniweaver://items/${id}/body`,
          bodyBytes,
        };
      }
      return { item, bodyResourceUri: null, bodyBytes };
    },
    z.object({
      item: z.any(),
      bodyResourceUri: z.string().nullable(),
      bodyBytes: z.number().nullable(),
    }),
  );
  add(
    'items_delete_preview',
    'Preview collected item deletion',
    'Read the known media bytes this item could release and whether it is currently protected by a workflow or topic. Reuse contentHash and mediaBytes when executing the confirmed storage cleanup.',
    z.object({ id: uuid }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Read-only preview; actual deletion requires separate explicit authorization.' },
    async ({ id }) => options.sources.previewItemDeletion(id),
    deletionVersion.extend({ protected: z.boolean() }),
  );
  add(
    'items_delete',
    'Delete a collected item',
    'Permanently remove a collected item and unshared source media. This source will skip the same external ID in future collections. Use only when the owner explicitly requests deletion of this item.',
    z.object({ id: uuid, preview: deletionVersion.optional() }).strict(),
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    'write',
    { reason: 'An explicitly authorized deletion of one identified item.' },
    async ({ id, preview }) => options.sources.deleteItem(id, preview),
    z.object({ deleted: z.literal(true), mediaCleaned: z.boolean() }),
  );
  add(
    'items_exclusions_list',
    'List deleted item IDs',
    'List the external IDs this source skips and the dates they were deleted.',
    z.object({ sourceId: uuid, ...pagination }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Read source-scoped collection exclusions.' },
    async ({ sourceId, limit, offset }) => ({
      items: await options.sources.listItemExclusions(sourceId, limit, offset),
    }),
    z.object({
      items: z.array(z.object({ externalId: z.string(), deletedAt: z.string() })),
    }),
  );
  add(
    'items_exclusions_remove',
    'Allow an item to be collected again',
    'Allow a source to collect the identified external ID again. Existing deleted content cannot be recovered by this action.',
    z.object({ sourceId: uuid, externalId: z.string().min(1).max(1024) }).strict(),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
    'write',
    { reason: 'An explicitly requested change to a source exclusion.' },
    async ({ sourceId, externalId }) =>
      options.sources.removeItemExclusion(sourceId, externalId),
    z.object({ removed: z.boolean() }),
  );
  add(
    'conversations_list',
    'List conversations',
    'List redacted internal platform conversations. External Agent conversations are never stored.',
    z
      .object({
        sourceId: uuid.optional(),
        status: z.string().max(32).optional(),
        repairOutcome: z.string().max(32).optional(),
        ...pagination,
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async (input) => ({
      items: await options.conversations.list({
        sourceId: input.sourceId,
        status: input.status,
        repairOutcome: input.repairOutcome,
        limit: input.limit ?? 50,
        offset: input.offset ?? 0,
      }),
    }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'conversations_get',
    'Get conversation',
    'Read one internal conversation with paginated messages. Sensitive input values are not stored.',
    z.object({ id: uuid, ...pagination }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async ({ id, limit, offset }) => {
      const value = await options.conversations.get(
        id,
        limit ?? 100,
        offset ?? 0,
      );
      if (!value)
        throw new CollectionError('CONVERSATION_NOT_FOUND', '对话不存在');
      return value;
    },
    z.object({}).passthrough(),
  );
  add(
    'conversations_delete',
    'Delete conversation',
    'Permanently delete a finished conversation, all messages, tool traces and compaction. Running conversations must stop first. Independent business results and numeric usage statistics remain.',
    z.object({ id: uuid }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    {
      reason:
        'Irreversible deletion of one identified conversation at the owner’s explicit request.',
    },
    async ({ id }) => {
      const deleted = await options.conversations.delete(id);
      if (!deleted)
        throw new CollectionError('CONVERSATION_NOT_FOUND', '对话不存在');
      return { deleted: true };
    },
    z.object({ deleted: z.boolean() }),
  );
}
