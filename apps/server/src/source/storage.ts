import { CollectionError } from '@omniweaver/collector-engine';
import type {
  ItemDeletionPreview,
  SourceStorageDetail,
  SourceStorageUsage,
  StoredItem,
} from '@omniweaver/collector-engine/contracts';
import {
  itemAssetIds,
  type createFileAssetStore,
} from '@omniweaver/collector-sdk/host';
import type { createCollectionStore } from '../persistence/collection-store.ts';
import type { createMediaVolume } from './media-volume.ts';

const freshnessMs = 60_000;
const recentFileLimit = 10;
type Snapshot = {
  usage: SourceStorageUsage;
  count: number;
  files: SourceStorageDetail['files'];
};

export function createSourceStorage(
  store: ReturnType<typeof createCollectionStore>,
  assets: ReturnType<typeof createFileAssetStore>,
  volume: ReturnType<typeof createMediaVolume>,
) {
  const entries = new Map<string, { snapshot?: Snapshot; retryAt: number }>();
  let refresh: Promise<void> | undefined;
  let closing = false;

  function schedule(ids: string[]) {
    if (refresh || closing) return;
    const due = [...new Set(ids)].filter(
      (id) => (entries.get(id)?.retryAt ?? 0) <= Date.now(),
    );
    if (!due.length) return;
    refresh = (async () => {
      for (const id of due) {
        if (closing) break;
        const entry = {
          snapshot: entries.get(id)?.snapshot,
          retryAt: Date.now() + freshnessMs,
        };
        entries.set(id, entry);
        try {
          const [dataBytes, media] = await Promise.all([
            store.sourceDataBytes(id),
            assets.inspectSource(id, recentFileLimit),
          ]);
          const items = await store.sourceFileItems(
            id,
            media.files.map((file) => file.assetId),
          );
          const byAsset = new Map(items.map((item) => [item.assetId, item]));
          entry.snapshot = {
            usage: {
              dataBytes,
              mediaBytes: media.bytes,
              measuredAt: new Date().toISOString(),
            },
            count: media.count,
            files: media.files.map((file) => {
              const item = byAsset.get(file.assetId);
              return {
                ...file,
                itemId: item?.itemId ?? null,
                title: item?.title ?? null,
              };
            }),
          };
        } catch {
          // Preserve the last successful measurement and its real timestamp.
        }
      }
    })().finally(() => {
      refresh = undefined;
    });
  }

  return {
    volume: volume.status,
    schedule,
    usage: (id: string) => entries.get(id)?.snapshot?.usage ?? null,
    mediaUsage(id: string) {
      const snapshot = entries.get(id)?.snapshot;
      return snapshot
        ? { count: snapshot.count, bytes: snapshot.usage.mediaBytes }
        : undefined;
    },
    invalidate(id: string) {
      entries.delete(id);
    },
    detail(id: string): SourceStorageDetail {
      schedule([id]);
      const snapshot = entries.get(id)?.snapshot;
      if (!snapshot) return { storage: null, files: [] };
      return {
        storage: snapshot.usage,
        files: snapshot.files,
      };
    },
    async deletionPreview(item: StoredItem): Promise<ItemDeletionPreview> {
      const { sourceId, id, contentHash } = item;
      if (await store.isStorageDeletionProtected(sourceId, id))
        return { contentHash, mediaBytes: 0, protected: true };
      const ids = await store.unreferencedSourceAssets(
        sourceId,
        itemAssetIds(item, true),
        id,
      );
      let mediaBytes = 0;
      for (const assetId of ids)
        mediaBytes += await assets.releasableBytes(sourceId, assetId);
      return { contentHash, mediaBytes, protected: false };
    },
    async close() {
      closing = true;
      await refresh;
    },
  };
}

export type SourceStorage = ReturnType<typeof createSourceStorage>;

export function requireStorage(
  storage: SourceStorage | undefined,
): SourceStorage {
  if (!storage) throw new CollectionError('STORAGE_UNAVAILABLE');
  return storage;
}
