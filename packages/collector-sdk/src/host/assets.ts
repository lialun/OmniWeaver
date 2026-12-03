import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import {
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { AssetInfo } from '../contracts/definitions.ts';

export interface StoredAsset extends AssetInfo {
  sourceId: string | null;
  sourceUrl: string;
  createdAt: string;
  storagePath: string;
}

export interface AssetStore {
  save(input: {
    bytes: Buffer;
    contentType: string;
    sourceId?: string;
    sourceUrl: string;
  }): Promise<StoredAsset>;
  saveStream?(
    input: AssetInput & {
      body: AsyncIterable<Uint8Array>;
      maxBytes: number;
      expectedHash?: string;
    },
  ): Promise<StoredAsset>;
  get(id: string): Promise<{ asset: StoredAsset; body: Buffer } | undefined>;
  metadata?(id: string): Promise<StoredAsset | undefined>;
  open?(
    id: string,
    range?: { start: number; end: number },
  ): Promise<{ asset: StoredAsset; body: Readable } | undefined>;
}

export const MAX_MEDIA_ASSET_BYTES = 1024 * 1024 * 1024;
export const MAX_ASSET_PUT_BYTES = 1024 * 1024;
export const MEDIA_STORAGE_LOW = 'MEDIA_STORAGE_LOW';
export type AssetWrite = <T>(
  bytes: number,
  operation: () => Promise<T>,
) => Promise<T>;

export function assetWriteError(error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT'
    ? new Error(MEDIA_STORAGE_LOW)
    : error;
}

function legacyAssetIds(value: import('../contracts/definitions.ts').JsonValue | undefined): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(legacyAssetIds);
  const ids = Object.values(value).flatMap(legacyAssetIds);
  if (typeof value.assetId === 'string' && idPattern.test(value.assetId))
    ids.push(value.assetId);
  return ids;
}

export function itemAssetIds(
  item: import('../contracts/definitions.ts').CollectedItem,
  includeLegacy = false,
) {
  const embedded = [
    ...(item.contentHtml ?? '').matchAll(
      /\bdata-asset-id\s*=\s*["']?([0-9a-f]{64})(?=[\s"'>]|$)/g,
    ),
  ].map((match) => match[1]);
  return [
    ...new Set([
      ...(item.attachments ?? []).map((asset) => asset.assetId),
      ...embedded,
      ...(item.message?.avatarAssetId ? [item.message.avatarAssetId] : []),
      ...(includeLegacy ? legacyAssetIds(item.extra) : []),
    ]),
  ];
}

const sourcePattern = /^[a-zA-Z0-9_-]{1,128}$/;
const idPattern = /^[a-f0-9]{64}$/;

function safeContentType(value: string | undefined): string {
  if (!value) return 'application/octet-stream';
  const type = value.split(';')[0].trim().toLowerCase();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type)
    ? type
    : 'application/octet-stream';
}

function rasterContentType(prefix: Buffer): string | undefined {
  if (
    prefix.length >= 3 &&
    prefix[0] === 0xff &&
    prefix[1] === 0xd8 &&
    prefix[2] === 0xff
  )
    return 'image/jpeg';
  if (
    prefix.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return 'image/png';
  if (['GIF87a', 'GIF89a'].includes(prefix.subarray(0, 6).toString('ascii')))
    return 'image/gif';
  if (
    prefix.length >= 12 &&
    prefix.subarray(0, 4).toString('ascii') === 'RIFF' &&
    prefix.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';
}

interface AssetInput {
  contentType: string;
  sourceId?: string;
  sourceUrl: string;
  /** Host-owned report files may be reclaimed after all receipt and item references end. */
  reportOwned?: boolean;
}

type FileAsset = StoredAsset & { scoped?: boolean; expiresAt?: string };
const assetWriteWindow = 1024 * 1024;

export function createFileAssetStore(
  root: string,
  write: AssetWrite = (_bytes, operation) => operation(),
) {
  const queues = new Map<string, Promise<void>>();
  function directory(sourceId: string) {
    if (!sourcePattern.test(sourceId))
      throw new Error('INVALID_ASSET_SOURCE_ID');
    return join(root, 'sources', sourceId);
  }

  async function exclusive<T>(id: string, operation: () => Promise<T>) {
    const current = (queues.get(id) ?? Promise.resolve()).then(operation);
    const settled = current.then(
      () => {},
      () => {},
    );
    queues.set(id, settled);
    try {
      return await current;
    } finally {
      if (queues.get(id) === settled) queues.delete(id);
    }
  }

  async function metadata(id: string): Promise<FileAsset | undefined> {
    if (!idPattern.test(id)) return undefined;
    try {
      const path = join(root, id);
      const [raw, file] = await Promise.all([
        readFile(join(root, id + '.json'), 'utf8'),
        stat(path),
      ]);
      const item = JSON.parse(raw) as FileAsset;
      if (item.assetId === id && item.bytes === file.size && file.isFile())
        return { ...item, storagePath: path };
    } catch {
      return undefined;
    }
  }

  async function linkSource(id: string, sourceId: string) {
    const scope = directory(sourceId);
    await mkdir(scope, { recursive: true });
    try {
      await link(join(root, id), join(scope, id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }

  async function writeMetadata(item: FileAsset) {
    const path = join(root, item.assetId + '.json');
    const temporary = path + '.' + randomUUID();
    try {
      await writeFile(temporary, JSON.stringify(item));
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async function release(sourceId: string, id: string, keepFile = false, reclaimUnscoped = false) {
    if (!idPattern.test(id)) return;
    const path = join(directory(sourceId), id);
    await exclusive(id, async () => {
      let removedLink = false;
      try {
        await rm(path);
        removedLink = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (!removedLink && !reclaimUnscoped) return;
      const item = await metadata(id);
      if (!item) {
        const file = await stat(join(root,id)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        });
        if (!file) await rm(join(root,id + '.json'), { force: true });
        return;
      }
      if ((!item.scoped && !reclaimUnscoped) || keepFile) return;
      const file = await stat(item.storagePath);
      if (file.nlink === 1) {
        await rm(item.storagePath, { force: true });
        await rm(join(root, id + '.json'), { force: true });
      }
    });
  }

  async function saveStream(
    input: AssetInput & {
      body: AsyncIterable<Uint8Array>;
      maxBytes: number;
      expectedHash?: string;
      expiresAt?: string;
    },
  ) {
    if (input.sourceId) directory(input.sourceId);
    const temporary = join(root, '.incoming-' + randomUUID());
    const hash = createHash('sha256');
    let bytes = 0;
    let prefix = Buffer.alloc(0);
    try {
      const file = await write(0, async () => {
        await mkdir(root, { recursive: true });
        return open(temporary, 'wx');
      });
      try {
        for await (const chunk of input.body) {
          bytes += chunk.length;
          if (bytes > input.maxBytes) throw new Error('ASSET_TOO_LARGE');
          if (prefix.length < 16)
            prefix = Buffer.concat([
              prefix,
              chunk.subarray(0, 16 - prefix.length),
            ]);
          hash.update(chunk);
          for (let offset = 0; offset < chunk.length; offset += assetWriteWindow) {
            const block = chunk.subarray(offset, offset + assetWriteWindow);
            await write(block.length, () => file.writeFile(block));
          }
        }
      } finally {
        await file.close();
      }
      const id = hash.digest('hex');
      if (input.expectedHash && input.expectedHash !== id)
        throw new Error('ASSET_HASH_MISMATCH');
      return await exclusive(id, async () => {
        const previous = await metadata(id);
        const detectedType = rasterContentType(prefix);
        const item = previous ?? {
          assetId: id,
          sha256: id,
          bytes,
          contentType: detectedType ?? safeContentType(input.contentType),
          sourceId: input.sourceId ?? null,
          sourceUrl: input.sourceUrl,
          createdAt: new Date().toISOString(),
          storagePath: join(root, id),
          scoped: Boolean(input.sourceId || input.reportOwned),
        };
        const repairedType = Boolean(
          previous && detectedType && previous.contentType !== detectedType,
        );
        if (detectedType) item.contentType = detectedType;
        if (!input.sourceId && !input.reportOwned) item.scoped = false;
        if (input.expiresAt) item.expiresAt = input.expiresAt;
        if (!previous) await rename(temporary, item.storagePath);
        try {
          if (!previous || !input.sourceId || repairedType || input.expiresAt)
            await writeMetadata(item);
          if (input.sourceId) await linkSource(id, input.sourceId);
        } catch (error) {
          if (!previous) {
            await rm(item.storagePath, { force: true }).catch(() => {});
            await rm(join(root, id + '.json'), { force: true }).catch(() => {});
          }
          throw error;
        }
        return item;
      });
    } catch (error) {
      throw assetWriteError(error);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  return {
    save(input: AssetInput & { bytes: Buffer }) {
      return saveStream({
        ...input,
        body: Readable.from([input.bytes]),
        maxBytes: input.bytes.length,
      });
    },
    saveStream,
    metadata,
    release,
    async claim(sourceId: string, id: string) {
      if (!idPattern.test(id)) return false;
      return exclusive(id, async () => {
        if (!(await metadata(id))) return false;
        await linkSource(id, sourceId);
        return true;
      });
    },
    async hasSourceAsset(sourceId: string, id: string) {
      if (!idPattern.test(id)) return false;
      return stat(join(directory(sourceId), id)).then(
        (file) => file.isFile(),
        () => false,
      );
    },
    async inspectSource(sourceId: string, largest = 0) {
      const path = directory(sourceId);
      const names = await readdir(path).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        },
      );
      let count = 0;
      let bytes = 0;
      const files: { assetId: string; bytes: number }[] = [];
      for (const assetId of names) {
        if (!idPattern.test(assetId)) continue;
        const file = await stat(join(path, assetId)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        });
        if (!file?.isFile()) continue;
        count++;
        bytes += file.size;
        if (!largest || (files.length === largest && file.size < files.at(-1)!.bytes))
          continue;
        files.push({ assetId, bytes: file.size });
        files.sort((a, b) => b.bytes - a.bytes || a.assetId.localeCompare(b.assetId));
        if (files.length > largest) files.pop();
      }
      return { count, bytes, files };
    },
    async sourceUsage(sourceId: string) {
      const { count, bytes } = await this.inspectSource(sourceId);
      return { count, bytes };
    },
    async releasableBytes(sourceId: string, id: string) {
      if (!idPattern.test(id)) return 0;
      const item = await metadata(id);
      if (!item?.scoped) return 0;
      const [rootFile, sourceFile] = await Promise.all([
        stat(item.storagePath).catch(() => undefined),
        stat(join(directory(sourceId), id)).catch(() => undefined),
      ]);
      return rootFile?.nlink === 2 && sourceFile?.ino === rootFile.ino &&
        sourceFile.dev === rootFile.dev ? rootFile.size : 0;
    },
    async deleteSource(sourceId: string) {
      const path = directory(sourceId);
      const ids = await readdir(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const id of ids) await release(sourceId, id);
      await rm(path, { recursive: true, force: true });
    },
    async get(id: string) {
      const asset = await metadata(id);
      if (!asset) return undefined;
      try {
        const body = await readFile(asset.storagePath);
        return body.length === asset.bytes ? { asset, body } : undefined;
      } catch {
        return undefined;
      }
    },
    async open(id: string, range?: { start: number; end: number }) {
      const asset = await metadata(id);
      if (!asset) return undefined;
      return { asset, body: createReadStream(asset.storagePath, range) };
    },
  };
}
