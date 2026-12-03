import { statfs } from 'node:fs/promises';
import type { BigIntStatsFs } from 'node:fs';
import {
  MAX_MEDIA_ASSET_BYTES,
  MEDIA_STORAGE_LOW,
  type AssetWrite,
} from '@omniweaver/collector-sdk/host';

export function createMediaVolume(
  probe: () => Promise<{
    totalBytes: number;
    availableBytes: number;
    inodesExhausted?: boolean;
  }>,
) {
  let reserved = 0;
  let admissions = Promise.resolve();

  async function status() {
    try {
      const { totalBytes, availableBytes, inodesExhausted } = await probe();
      if (
        !Number.isSafeInteger(totalBytes) ||
        totalBytes <= 0 ||
        !Number.isSafeInteger(availableBytes) ||
        availableBytes < 0 ||
        availableBytes > totalBytes
      )
        return null;
      const minimumFreeBytes = Math.min(
        MAX_MEDIA_ASSET_BYTES,
        Math.floor(totalBytes * 0.05),
      );
      return {
        totalBytes,
        availableBytes,
        minimumFreeBytes,
        blocked: Boolean(inodesExhausted) || availableBytes <= minimumFreeBytes,
        blockedReason: inodesExhausted
          ? ('inodes' as const)
          : availableBytes <= minimumFreeBytes
            ? ('bytes' as const)
            : null,
      };
    } catch {
      return null;
    }
  }

  const write: AssetWrite = async (bytes, operation) => {
    const admission = admissions.then(async () => {
      const disk = await status();
      if (
        disk &&
        (disk.blocked ||
          disk.availableBytes - reserved - bytes < disk.minimumFreeBytes)
      )
        throw new Error(MEDIA_STORAGE_LOW);
      reserved += bytes;
    });
    admissions = admission.catch(() => {});
    await admission;
    try {
      return await operation();
    } finally {
      reserved -= bytes;
    }
  };

  return { status, write };
}

type FilesystemStats = Pick<
  BigIntStatsFs,
  'bsize' | 'frsize' | 'blocks' | 'bavail' | 'files' | 'ffree'
>;

export function probeMediaVolume(
  root: string,
  readStats: (path: string) => Promise<FilesystemStats> = (path) =>
    statfs(path, { bigint: true }),
) {
  return async () => {
    const stats = await readStats(root);
    // Capacity block counts use the fragment size when the filesystem provides it.
    const blockBytes = stats.frsize > 0n ? stats.frsize : stats.bsize;
    return {
      totalBytes: Number(stats.blocks * blockBytes),
      availableBytes: Math.max(0, Number(stats.bavail * blockBytes)),
      inodesExhausted: stats.files > 0n && stats.ffree === 0n,
    };
  };
}
