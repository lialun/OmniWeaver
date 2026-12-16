import type { Database } from './database.ts';
import type { createFileAssetStore } from '@omniweaver/collector-sdk/host';

export type PreserveAssetReferences = <T>(
  value: unknown,
  commit: () => Promise<T>,
) => Promise<T>;
export const withoutAssetReferences: PreserveAssetReferences = (
  _value,
  commit,
) => commit();

/** Match the conservative SHA-256 reference search used by retention, without interpreting business JSON. */
export function preserveAssetReferences(
  assets: Pick<ReturnType<typeof createFileAssetStore>, 'withReferences'>,
): PreserveAssetReferences {
  return (value, commit) =>
    assets.withReferences(
      (JSON.stringify(value) ?? '').match(/[0-9a-f]{64}/g) ?? [],
      commit,
    );
}

/** Journal owned files before publication; existing retention retires the record after a useful handoff. */
export function journalAssetWrites(
  assets: ReturnType<typeof createFileAssetStore>,
  db: Database,
): ReturnType<typeof createFileAssetStore> {
  function beforeStore(
    input: Pick<
      Parameters<typeof assets.save>[0],
      'sourceId' | 'reportOwned' | 'beforeStore'
    >,
  ) {
    if (!input.sourceId && !input.reportOwned) return input.beforeStore;
    return async (assetId: string) => {
      await db.query(
        'INSERT INTO media_cleanup(source_id,asset_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [input.sourceId ?? null, assetId],
      );
      await input.beforeStore?.(assetId);
    };
  }
  return {
    ...assets,
    save: (input) => assets.save({ ...input, beforeStore: beforeStore(input) }),
    saveStream: (input) =>
      assets.saveStream({ ...input, beforeStore: beforeStore(input) }),
  };
}
