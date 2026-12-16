import type { BindingAdder } from '../../../src/applications/bindings/index.ts';
import { querySources } from './catalog-query.ts';
import { collectedBodyText } from '../../../src/source/translation.ts';
import {
  CollectionError,
  sourceInputSchema,
} from '@omniweaver/collector-engine';
import { z } from 'zod';
import { itemSchema } from '@omniweaver/collector-sdk/contracts';
import {
  noInput,
  pagination,
  summaryItem,
  uuid,
} from '../../../src/ai/tools/common.ts';
import { itemMedia } from '../../../src/source/service.ts';
import type { PlatformServices } from '../../../src/ai/tools/index.ts';
const storageUsage = z.object({
  dataBytes: z.number().int().nonnegative(),
  mediaBytes: z.number().int().nonnegative(),
  measuredAt: z.string(),
});
const deletionVersion = z
  .object({
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
    mediaBytes: z.number().int().nonnegative(),
  })
  .strict();

export function registerSourcesTools(
  options: PlatformServices,
  add: BindingAdder,
) {
  add(
    'sources_storage_status',
    noInput,
    { readOnlyHint: true, openWorldHint: false },
    'read',
    { reason: 'Live infrastructure status.' },
    async () => ({ volume: await options.sources.storageStatus() }),
    z.object({}).passthrough(),
  );
  add(
    'storage_retention_get',
    z.object({ sourceId: uuid.optional() }).strict(),
    { readOnlyHint: true, openWorldHint: false },
    'read',
    { reason: 'Read the effective retention and configuration revision.' },
    async ({ sourceId }) => options.sources.retentionSettings(sourceId),
    z.object({}).passthrough(),
  );
  add(
    'storage_retention_preview',
    z
      .object({
        sourceId: uuid.optional(),
        days: z.number().int().min(0).max(36500).nullable(),
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: false },
    'read',
    { reason: 'A non-destructive preview must precede retention activation.' },
    async ({ sourceId, days }) =>
      options.sources.retentionPreview(sourceId, days),
    z.object({
      token: uuid,
      effectiveDays: z.number().int().min(0).max(36500),
      sourceCount: z.number().int().nonnegative(),
      itemCount: z.number().int().nonnegative(),
      protectedCount: z.number().int().nonnegative(),
      mediaBytes: z.number().nonnegative().nullable(),
    }),
  );
  add(
    'storage_retention_apply',
    z.object({ token: z.string().uuid().toLowerCase() }).strict(),
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    'write',
    {
      reason:
        'Owner-confirmed policy may permanently delete expired items in background batches.',
    },
    async ({ token }) => options.sources.retentionApply(token),
    z.object({}).passthrough(),
  );
  add(
    'sources_storage',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read-only storage monitoring; the output explains scope and measurement status.',
    },
    async () => options.sources.storageOverview(),
    z.object({
      volume: z
        .object({
          totalBytes: z.number().int().positive(),
          availableBytes: z.number().int().nonnegative(),
          minimumFreeBytes: z.number().int().nonnegative(),
          blocked: z.boolean(),
          blockedReason: z.enum(['bytes', 'inodes']).nullable(),
        })
        .nullable(),
      sources: z.array(
        z.object({
          id: uuid,
          name: z.string(),
          itemCount: z.number().int().nonnegative(),
          storage: storageUsage.nullable(),
          retentionDays: z.number().int().nonnegative().nullable().optional(),
        }),
      ),
    }),
  );
  add(
    'sources_storage_get',
    z.object({ id: uuid }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Read-only source storage inspection by ID.' },
    async ({ id }) => options.sources.storageDetail(id),
    z.object({
      storage: storageUsage.nullable(),
      files: z.array(
        z.object({
          assetId: z.string(),
          bytes: z.number().int().nonnegative(),
          itemId: uuid.nullable(),
          title: z.string().nullable(),
        }),
      ),
    }),
  );
  add(
    'sources_import_items',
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
  add(
    'sources_metrics',
    z.strictObject({ ids: z.array(uuid).min(1).max(100) }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Counts for an explicit set of catalog IDs.' },
    async ({ ids }) => ({ items: await options.sources.metrics(ids) }),
    z.object({
      items: z.array(
        z.object({
          id: uuid,
          itemCount: z.number(),
          recentItemCount: z.number(),
        }),
      ),
    }),
  );
  add(
    'sources_attach_asset',
    z.strictObject({
      id: uuid,
      assetId: z.string().regex(/^[a-f0-9]{64}$/),
      scope: z.enum(['permanent', 'preview']),
    }),
    {
      readOnlyHint: false,
      openWorldHint: false,
      idempotentHint: true,
      destructiveHint: false,
    },
    'write',
    { skills: ['omniweaver-add-source'] },
    async ({ id, assetId, scope }, ctx) => {
      ctx?.signal?.throwIfAborted();
      const asset = await (
        scope === 'permanent' ? options.assets : options.previewAssets
      )?.open?.(assetId);
      if (!asset) throw new CollectionError('ASSET_NOT_FOUND');
      const stop = () => asset.body.destroy();
      ctx?.signal?.addEventListener('abort', stop, { once: true });
      try {
        ctx?.signal?.throwIfAborted();
        return await options.sources.uploadAsset(id, {
          body: asset.body,
          contentType: asset.asset.contentType,
          expectedHash: assetId,
        });
      } finally {
        ctx?.signal?.removeEventListener('abort', stop);
        asset.body.destroy();
      }
    },
    z.object({
      assetId: z.string(),
      bytes: z.number(),
      contentType: z.string(),
    }),
  );
  // Sources --------------------------------------------------------------
  add(
    'sources_summary',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Direct source lookup, run or deletion; input schema and status describe this individual action.',
    },
    async (_, ctx) => {
      const { counts, running, repairing } = await querySources(
        options,
        await options.sources.list(),
        {},
        ctx?.signal,
      );
      return { ...counts, running, repairing };
    },
    z.object({}).passthrough(),
  );
  add(
    'sources_list',
    z
      .object({
        query: z.string().max(200).optional(),
        catalogOnly: z.boolean().optional(),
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
    async (input, ctx) => {
      const rows = input.catalogOnly
        ? await options.sources.catalog()
        : await options.sources.list();
      const { items, counts } = await querySources(
        options,
        rows,
        input,
        ctx?.signal,
      );
      return {
        ...counts,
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
            scheduleGroup: source.scheduleGroup,
            intervalSeconds: source.intervalSeconds,
            nextRunAt: source.nextRunAt,
            ...('itemCount' in source && 'recentItemCount' in source
              ? {
                  itemCount: source.itemCount,
                  recentItemCount: source.recentItemCount,
                }
              : {}),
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
    z.strictObject({
      total: z.number().int().nonnegative(),
      enabled: z.number().int().nonnegative(),
      typeCounts: z.record(z.string(), z.number().int().nonnegative()),
      failing: z.number().int().nonnegative(),
      offset: z.number().int().nonnegative(),
      limit: z.number().int().positive(),
      items: z.array(z.any()),
    }),
  );
  add(
    'sources_get',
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
        scheduleGroup: sourceInputSchema.in.shape.scheduleGroup,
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
    z
      .object({
        id: uuid,
        expectedUpdatedAt: z.iso.datetime(),
        patch: z.record(z.string(), z.unknown()),
      })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
    'write',
    { skills: ['omniweaver-add-source', 'omniweaver-repair-source'] },
    async ({ id, patch, expectedUpdatedAt }, ctx) =>
      options.sources.update(id, patch, ctx?.signal, expectedUpdatedAt),
    z.object({}).passthrough(),
  );
  add(
    'sources_delete',
    z.object({ id: uuid, expectedUpdatedAt: z.iso.datetime() }).strict(),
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
    async ({ id, expectedUpdatedAt }) =>
      options.sources.delete(id, expectedUpdatedAt),
    z.object({ deleted: z.boolean() }),
  );
  add(
    'sources_preview',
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
          scheduleGroup: source.scheduleGroup,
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
    'runs_list',
    z.object({ sourceId: uuid, ...pagination }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async ({ sourceId, limit, offset }) => ({
      items: await options.sources.runs(sourceId, limit ?? 50, offset ?? 0),
    }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'runs_get',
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
    z
      .object({
        id: uuid,
        field: z.enum(['content', 'summary', 'contentHtml']).default('content'),
        offset: z
          .number()
          .int()
          .min(0)
          .max(1_000_000)
          .default(0)
          .describe(
            'UTF-16 offset at a complete character boundary. Continue with the returned nextOffset.',
          ),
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
      const plainContent = item.content?.trim() ? item.content : undefined;
      const text =
        field === 'content'
          ? (plainContent ?? collectedBodyText(item.contentHtml ?? ''))
          : (item[field] ?? '');
      if (offset > 0 && (text.codePointAt(offset - 1) ?? 0) > 0xffff)
        throw new CollectionError(
          'INVALID_ARGUMENT',
          'offset 位于 Unicode 字符中间，请使用上一页返回的 nextOffset。',
        );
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
          contentChars:
            plainContent?.length ?? (field === 'content' ? text.length : 0),
          summaryChars: item.summary?.length ?? 0,
          attachmentTypes: (item.attachments ?? []).map(
            (a) => a.contentType ?? 'application/octet-stream',
          ),
        },
        field,
        origin:
          field === 'content' && !plainContent && item.contentHtml
            ? 'html_text'
            : field,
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
      origin: z.enum(['content', 'summary', 'contentHtml', 'html_text']),
      offset: z.number(),
      totalChars: z.number(),
      text: z.string(),
      nextOffset: z.number().nullable(),
    }),
  );
  add(
    'items_media',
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
    z.object({ id: uuid }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read-only preview; actual deletion requires separate explicit authorization.',
    },
    async ({ id }) => options.sources.previewItemDeletion(id),
    deletionVersion.extend({ protected: z.boolean() }),
  );
  add(
    'items_delete',
    z.object({ id: uuid, preview: deletionVersion.optional() }).strict(),
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    'write',
    { reason: 'An explicitly authorized deletion of one identified item.' },
    async ({ id, preview }) => options.sources.deleteItem(id, preview),
    z.object({ deleted: z.literal(true), mediaCleaned: z.boolean() }),
  );
  add(
    'items_exclusions_list',
    z.object({ sourceId: uuid, ...pagination }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Read source-scoped collection exclusions.' },
    async ({ sourceId, limit, offset }) => ({
      items: await options.sources.listItemExclusions(sourceId, limit, offset),
    }),
    z.object({
      items: z.array(
        z.object({ externalId: z.string(), deletedAt: z.string() }),
      ),
    }),
  );
  add(
    'items_exclusions_remove',
    z
      .object({ sourceId: uuid, externalId: z.string().min(1).max(1024) })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { reason: 'An explicitly requested change to a source exclusion.' },
    async ({ sourceId, externalId }) =>
      options.sources.removeItemExclusion(sourceId, externalId),
    z.object({ removed: z.boolean() }),
  );
}
