import {
  CollectionError,
  sourceInputSchema,
  failureCodeOf,
} from '@omniweaver/collector-engine';
import type {
  CollectorEngine,
  CollectionRun,
  Source,
  SourceInput,
  SourceSummary,
  StoredItem,
} from '@omniweaver/collector-engine';
import type {
  ItemDeletionPreview,
  SourceStorageDetail,
  StorageOverview,
} from '@omniweaver/collector-engine/contracts';
import { requireStorage, type SourceStorage } from './storage.ts';
import type { Retention } from './retention.ts';
import type { LockManager } from '../persistence/locks.ts';
import type { RepairService } from '../repair/service.ts';
import type { AuthStore } from '../persistence/auth-store.ts';
import type {
  createFileAssetStore,
  StoredAsset,
} from '@omniweaver/collector-sdk/host';
import { htmlQuery, MEDIA_STORAGE_LOW } from '@omniweaver/collector-sdk/host';

type MediaUsage = { count: number; bytes: number };
type SourceAssetUpload = {
  body: AsyncIterable<Uint8Array>;
  contentType: string;
  expectedHash: string;
};

/** Bounded references from the common item contract, without loading a body in the client. */
export function itemMedia(item: StoredItem) {
  const valid = (id: unknown): id is string =>
    typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
  const images = item.contentHtml?.trim()
    ? htmlQuery(item.contentHtml, {
        selector: 'img[data-asset-id]',
        limit: 500,
        fields: { id: { attr: 'data-asset-id' } },
      }).map((image) => image.id)
    : [];
  for (const attachment of item.attachments ?? [])
    if (attachment.contentType?.startsWith('image/'))
      images.push(attachment.assetId);
  return {
    itemId: item.id,
    contentHash: item.contentHash,
    imageAssetIds: [...new Set(images.filter(valid))].slice(0, 100),
    avatarAssetId: valid(item.message?.avatarAssetId)
      ? item.message.avatarAssetId
      : null,
  };
}

export const MAX_SOURCE_RUNS = 100;

export interface SourceService {
  list(): Promise<Array<SourceSummary & { repairing: boolean }>>;
  storageOverview(): Promise<StorageOverview>;
  storageDetail(id: string): Promise<SourceStorageDetail>;
  previewItemDeletion(id: string): Promise<ItemDeletionPreview>;
  storageStatus(): ReturnType<SourceStorage['volume']>;
  retentionSettings(sourceId?: string): ReturnType<Retention['settings']>;
  retentionPreview(sourceId: string | undefined, days: number | null): ReturnType<Retention['preview']>;
  retentionApply(token: string): ReturnType<Retention['apply']>;
  get(
    id: string,
    includeCode?: boolean,
  ): Promise<
    (Source & { repairing: boolean; mediaUsage?: MediaUsage }) | undefined
  >;
  create(input: unknown, signal?: AbortSignal): Promise<Source>;
  update(id: string, patch: unknown, signal?: AbortSignal): Promise<Source>;
  updateConfig(id: string, config: unknown): Promise<Source>;
  delete(id: string): Promise<{ deleted: true }>;
  clearWorkspace(id: string): Promise<{ cleared: true }>;
  preview(
    input: unknown,
    signal?: AbortSignal,
    id?: string,
  ): ReturnType<CollectorEngine['preview']>;
  listDue(limit: number): Promise<string[]>;
  run(id: string, signal?: AbortSignal): Promise<CollectionRun>;
  importItems(
    id: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<CollectionRun>;
  uploadAsset(
    id: string,
    input: SourceAssetUpload,
  ): Promise<Pick<StoredAsset, 'assetId' | 'bytes' | 'contentType'>>;
  repairs(
    id: string,
    limit?: number,
  ): Promise<Awaited<ReturnType<RepairService['list']>>>;
  repair(id: string): Promise<Awaited<ReturnType<RepairService['start']>>>;
  getRepair(id: string): Promise<Awaited<ReturnType<RepairService['get']>>>;
  runs(id: string, limit?: number): Promise<CollectionRun[]>;
  getRun(id: string): Promise<CollectionRun | undefined>;
  items(id: string, limit?: number, offset?: number): Promise<StoredItem[]>;
  getItem(id: string): Promise<StoredItem | undefined>;
  deleteItem(id: string, preview?: Pick<ItemDeletionPreview, 'contentHash' | 'mediaBytes'>): Promise<{ deleted: true; mediaCleaned: boolean }>;
  listItemExclusions(
    sourceId: string,
    limit?: number,
    offset?: number,
  ): Promise<{ externalId: string; deletedAt: string }[]>;
  removeItemExclusion(
    sourceId: string,
    externalId: unknown,
  ): Promise<{ removed: boolean }>;
}

function mergeSource(existing: Source, patch: unknown): SourceInput {
  const value =
    patch && typeof patch === 'object' && !Array.isArray(patch)
      ? (patch as Record<string, unknown>)
      : {};
  return sourceInputSchema.parse({
    name: value.name ?? existing.name,
    description: value.description ?? existing.description,
    contentKind: value.contentKind ?? existing.contentKind,
    dependencies: value.dependencies ?? existing.dependencies,
    report: Object.hasOwn(value, 'report') ? value.report : existing.report,
    url: value.url ?? existing.url,
    type: value.type ?? existing.type,
    code: value.code ?? existing.code,
    config: value.config ?? existing.config,
    auth: Object.hasOwn(value, 'auth') ? value.auth : existing.auth,
    useProxy: value.useProxy ?? existing.useProxy,
    browserProvider: Object.hasOwn(value, 'browserProvider')
      ? value.browserProvider
      : existing.browserProvider,
    enabled: value.enabled ?? existing.enabled,
    retentionDays: Object.hasOwn(value, 'retentionDays') ? value.retentionDays : existing.retentionDays,
    intervalSeconds: value.intervalSeconds ?? existing.intervalSeconds,
  });
}
export function createSourceService(options: {
  engine: CollectorEngine;
  locks: LockManager;
  repair: RepairService;
  authStore?: AuthStore;
  reportEndpointExists?: (id: string) => Promise<boolean>;
  collectIcon?: (source: Source) => Promise<unknown>;
  attachTranslations?: (items: StoredItem[]) => Promise<StoredItem[]>;
  assets?: ReturnType<typeof createFileAssetStore>;
  storage?: SourceStorage;
  retention?: Retention;
}): SourceService {
  const { engine, locks, repair, storage } = options;
  const activeRuns = new Set<string>();
  function validatePatch(patch: unknown) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch))
      throw new CollectionError('INVALID_ARGUMENT', 'patch must be an object');
    const keys = Object.keys(patch);
    if (!keys.length)
      throw new CollectionError('INVALID_ARGUMENT', 'patch is empty');
    const allowed = new Set([
      'name',
      'description',
      'contentKind',
      'dependencies',
      'report',
      'url',
      'type',
      'code',
      'config',
      'auth',
      'useProxy',
      'browserProvider',
      'enabled',
      'intervalSeconds',
      'retentionDays',
    ]);
    const unknown = keys.filter((key) => !allowed.has(key));
    if (unknown.length)
      throw new CollectionError(
        'INVALID_ARGUMENT',
        `unknown source fields: ${unknown.join(', ')}`,
      );
  }
  async function validateAuth(input: SourceInput, running = input.enabled) {
    if (input.type === 'report') {
      if (
        !input.report ||
        !(await options.reportEndpointExists?.(input.report.endpointId))
      )
        throw new CollectionError('REPORT_ENDPOINT_NOT_FOUND');
      if (input.auth) throw new CollectionError('REPORT_AUTH_NOT_SUPPORTED');
    }
    if (!input.auth) return;
    if (!input.auth.connectionId) {
      if (running)
        throw new CollectionError(
          'AUTH_CONNECTION_REQUIRED',
          '请先选择登录连接',
        );
      return;
    }
    const connection = await options.authStore?.getConnection(
      input.auth.connectionId,
    );
    if (!connection)
      throw new CollectionError('AUTH_NOT_FOUND', '登录连接不存在');
    if (connection.driverKey !== input.auth.driverKey)
      throw new CollectionError(
        'AUTH_DRIVER_MISMATCH',
        '登录连接与来源需求不匹配',
      );
  }
  const repairing = (id: string) =>
    locks.describe(`source:${id}`)?.action === 'repair';
  async function guarded<T>(id: string, action: string, fn: () => Promise<T>) {
    const lock = locks.acquire(`source:${id}`, action);
    try {
      return await fn();
    } finally {
      lock.release();
    }
  }
  return {
    storageStatus: () => requireStorage(storage).volume(),
    async retentionSettings(sourceId) {
      if (!options.retention) throw new CollectionError('STORAGE_UNAVAILABLE');
      return options.retention.settings(sourceId);
    },
    async retentionPreview(sourceId, days) {
      if (!options.retention) throw new CollectionError('STORAGE_UNAVAILABLE');
      return options.retention.preview(sourceId, days);
    },
    async retentionApply(token) {
      if (!options.retention) throw new CollectionError('STORAGE_UNAVAILABLE');
      return options.retention.apply(token);
    },
    async list() {
      const sources = await engine.listSourceSummaries();
      return sources.map((source) => ({
        ...source,
        repairing: repairing(source.id),
      }));
    },
    async storageOverview() {
      const metrics = requireStorage(storage);
      const [volume, sources] = await Promise.all([metrics.volume(), this.list()]);
      metrics.schedule(sources.map(({id}) => id));
      return {
        volume,
        sources: sources.map(({ id, name, itemCount, retentionDays }) =>
          ({ id, name, itemCount, retentionDays: retentionDays ?? null, storage: metrics.usage(id) })),
      };
    },
    async storageDetail(id) {
      if (!(await engine.store.getSource(id))) throw new CollectionError('SOURCE_NOT_FOUND');
      return requireStorage(storage).detail(id);
    },
    async previewItemDeletion(id) {
      const item = await engine.store.getItem(id);
      if (!item) throw new CollectionError('ITEM_NOT_FOUND');
      return requireStorage(storage).deletionPreview(item);
    },
    async get(id, includeCode = true) {
      const source = await engine.store.getSource(id);
      if (!source) return undefined;
      storage?.schedule([id]);
      const mediaUsage = storage
        ? storage.mediaUsage(id)
        : await options.assets?.sourceUsage(id);
      return {
        ...source,
        ...(includeCode ? {} : { code: undefined }),
        repairing: repairing(id),
        ...(mediaUsage ? { mediaUsage } : {}),
      } as Source & { repairing: boolean; mediaUsage?: MediaUsage };
    },
    async create(input, signal) {
      const source = sourceInputSchema.parse(input);
      await validateAuth(source);
      if (source.enabled && source.type !== 'report')
        await engine.preview(source, signal);
      signal?.throwIfAborted();
      return engine.saveSource(source);
    },
    async update(id, patch, signal) {
      return guarded(id, 'update', async () => {
        const existing = await engine.store.getSource(id);
        if (!existing) throw new CollectionError('SOURCE_NOT_FOUND');
        if (repairing(id))
          throw new CollectionError('REPAIR_BUSY', '该来源正在修复');
        validatePatch(patch);
        const input = mergeSource(existing, patch);
        if (input.retentionDays !== existing.retentionDays)
          throw new CollectionError('STORAGE_RETENTION_PREVIEW_REQUIRED');
        await validateAuth(input);
        if (input.type !== 'report' && input.enabled && !existing.enabled)
          await engine.preview(input, signal, id);
        signal?.throwIfAborted();
        return engine.saveSource(input, id);
      });
    },
    async updateConfig(id, config) {
      return this.update(id, { config });
    },
    clearWorkspace(id) {
      return guarded(id, 'clear-workspace', () => engine.clearWorkspace(id));
    },
    async delete(id) {
      return guarded(id, 'delete', async () => {
        if (repairing(id))
          throw new CollectionError('REPAIR_BUSY', '该来源正在修复');
        const existing = await engine.store.getSource(id);
        if (!existing) throw new CollectionError('SOURCE_NOT_FOUND');
        if (!(await engine.deleteSource(id)))
          throw new CollectionError('SOURCE_NOT_FOUND');
        storage?.invalidate(id);
        return { deleted: true };
      });
    },
    async preview(input, signal, id) {
      const parsed = sourceInputSchema.parse(input);
      await validateAuth(parsed, true);
      return engine.preview(parsed, signal, id);
    },
    async importItems(id, input, signal) {
      return guarded(id, 'import', () => engine.importItems(id, input, signal));
    },
    async uploadAsset(id, input) {
      if (!/^[a-f0-9]{64}$/.test(input.expectedHash))
        throw new CollectionError('INVALID_ARGUMENT');
      if (!options.assets) throw new CollectionError('ASSETS_UNAVAILABLE');
      return guarded(id, 'upload-asset', async () => {
        const source = await engine.store.getSource(id);
        if (!source) throw new CollectionError('SOURCE_NOT_FOUND');
        try {
          const { assetId, bytes, contentType } =
            await options.assets!.saveStream({
              ...input,
              sourceId: id,
              sourceUrl: source.url,
              maxBytes: 1024 * 1024 * 1024,
            });
          return { assetId, bytes, contentType };
        } catch (error) {
          const code = error instanceof Error ? error.message : '';
          throw new CollectionError(
            ['ASSET_TOO_LARGE', 'ASSET_HASH_MISMATCH', MEDIA_STORAGE_LOW].includes(code)
              ? code
              : 'ASSET_UPLOAD_FAILED',
          );
        }
      });
    },
    async listDue(limit) {
      const available = Math.min(limit, MAX_SOURCE_RUNS - activeRuns.size);
      return available > 0 ? engine.listDue(available, [...activeRuns]) : [];
    },
    async run(id, signal) {
      if (repairing(id))
        throw new CollectionError('REPAIR_BUSY', '该来源正在修复');
      if (activeRuns.has(id))
        throw new CollectionError('SOURCE_BUSY', '该来源正在运行');
      if (activeRuns.size >= MAX_SOURCE_RUNS)
        throw new CollectionError(
          'EXECUTION_LIMIT',
          `已达到 ${MAX_SOURCE_RUNS} 个来源的采集并发上限，请稍后重试`,
        );
      activeRuns.add(id);
      try {
        const run = await guarded(id, 'run', async () => {
          const source = await engine.store.getSource(id);
          if (!source) throw new CollectionError('SOURCE_NOT_FOUND');
          await validateAuth(source, true);
          const result = await engine.runSource(id, signal);
          if (
            source.auth?.connectionId &&
            result.status === 'failed' &&
            failureCodeOf(result.error) === 'SOURCE_AUTH_REQUIRED'
          )
            await options.authStore?.markFailure(
              source.auth.connectionId,
              'SOURCE_AUTH_REQUIRED',
            );
          if (options.collectIcon && !signal?.aborted) {
            try {
              const source = await engine.store.getSource(id);
              if (source) await options.collectIcon(source);
            } catch {
              /* Logo enrichment must not change the collection result. */
            }
          }
          return result;
        });
        if (run.status === 'failed') void repair.maybeRepair(id);
        return run;
      } finally {
        activeRuns.delete(id);
      }
    },
    repairs: (id, limit) => repair.list(id, limit),
    async repair(id) {
      const source = await engine.store.getSource(id);
      if (!source) throw new CollectionError('SOURCE_NOT_FOUND');
      if (repairing(id))
        throw new CollectionError('REPAIR_BUSY', '该来源正在修复');
      const record = await repair.start(id);
      return record;
    },
    getRepair: (id) => repair.get(id),
    runs: (id, limit) => engine.store.listRuns(id, limit ?? 50),
    async getRun(id) {
      return (
        engine.store as unknown as {
          getRun?: (id: string) => Promise<CollectionRun | undefined>;
        }
      ).getRun?.(id);
    },
    async items(id, limit, offset) {
      const items = await engine.store.listItems(id, limit ?? 50, offset ?? 0);
      return options.attachTranslations
        ? options.attachTranslations(items)
        : items;
    },
    async getItem(id) {
      const item = await engine.store.getItem(id);
      if (!item || !options.attachTranslations) return item;
      const [translated] = await options.attachTranslations([item]);
      return translated;
    },
    async deleteItem(id, preview) {
      const item = await engine.store.getItem(id);
      if (!item) throw new CollectionError('ITEM_NOT_FOUND');
      return guarded(item.sourceId, 'delete-item', async () => {
        if (preview) {
          const fresh = await this.previewItemDeletion(id);
          if (fresh.protected)
            throw new CollectionError('STORAGE_ITEM_PROTECTED');
          if (fresh.contentHash !== preview.contentHash || fresh.mediaBytes !== preview.mediaBytes)
            throw new CollectionError('STORAGE_PREVIEW_CHANGED');
        }
        const result = await engine.deleteItem(item.sourceId, id);
        storage?.invalidate(item.sourceId);
        return result;
      });
    },
    async listItemExclusions(sourceId, limit = 50, offset = 0) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
          !Number.isSafeInteger(offset) || offset < 0)
        throw new CollectionError('INVALID_ARGUMENT');
      if (!(await engine.store.getSource(sourceId)))
        throw new CollectionError('SOURCE_NOT_FOUND');
      return engine.store.listItemExclusions(sourceId, limit, offset);
    },
    async removeItemExclusion(sourceId, externalId) {
      if (typeof externalId !== 'string' || !externalId.length || externalId.length > 1024)
        throw new CollectionError('INVALID_ARGUMENT');
      return guarded(sourceId, 'allow-item', async () => {
        if (!(await engine.store.getSource(sourceId)))
          throw new CollectionError('SOURCE_NOT_FOUND');
        return { removed: await engine.removeItemExclusion(sourceId, externalId) };
      });
    },
  };
}
