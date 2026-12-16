import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  opendir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  assetWriteError,
  createFileAssetStore,
  type AssetStore,
  type AssetWrite,
  type StoredAsset,
  SdkError,
} from '@omniweaver/collector-sdk/host';

/**
 * Temporary assets have a fixed TTL and a separate deletion namespace from
 * permanent assets. Login assets use random IDs; report previews use SHA-256 IDs.
 */
export interface TemporaryAssetStore extends AssetStore {
  save(input: {
    bytes: Buffer;
    contentType: string;
    sourceId?: string;
    sourceUrl: string;
    ttlMs?: number;
  }): Promise<StoredAsset>;
  cleanup(): Promise<number>;
  /** Startup only, before admitting writes to this namespace. */
  recover(signal?: AbortSignal): Promise<void>;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DEFAULT_TTL = 60 * 60 * 1000;

export function createTemporaryAssetStore(
  root: string,
  options: { contentAddressed?: boolean; write?: AssetWrite } = {},
): TemporaryAssetStore {
  const write: AssetWrite =
    options.write ?? ((_bytes, operation) => operation());
  // Collection previews use the permanent AssetInfo ID format in a separate TTL namespace.
  // Login/browser assets retain random, unguessable IDs.
  const directory = join(
    root,
    options.contentAddressed ? 'temporary-content' : 'temporary',
  );
  const validId = options.contentAddressed ? /^[a-f0-9]{64}$/ : UUID;
  const files = createFileAssetStore(directory, write);
  async function save(input: {
    bytes: Buffer;
    contentType: string;
    sourceId?: string;
    sourceUrl: string;
    ttlMs?: number;
  }): Promise<StoredAsset> {
    const now = Date.now();
    if (options.contentAddressed)
      return files.saveStream({
        ...input,
        sourceId: undefined,
        body: Readable.from([input.bytes]),
        maxBytes: input.bytes.length,
        expiresAt: new Date(now + (input.ttlMs ?? DEFAULT_TTL)).toISOString(),
      });
    const sha256 = createHash('sha256').update(input.bytes).digest('hex');
    const id = randomUUID();
    const path = join(directory, id);
    const asset: StoredAsset = {
      assetId: id,
      sha256,
      bytes: input.bytes.length,
      contentType: /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(
        input.contentType.split(';')[0],
      )
        ? input.contentType
        : 'application/octet-stream',
      sourceId: input.sourceId ?? null,
      sourceUrl: input.sourceUrl,
      createdAt: new Date(now).toISOString(),
      storagePath: path,
    };
    try {
      await write(input.bytes.length, async () => {
        await mkdir(directory, { recursive: true });
        await writeFile(path, input.bytes);
        await writeFile(
          `${path}.json`,
          JSON.stringify({
            ...asset,
            expiresAt: new Date(
              now + (input.ttlMs ?? DEFAULT_TTL),
            ).toISOString(),
          }),
        );
      });
    } catch (error) {
      await rm(path, { force: true }).catch(() => {});
      await rm(`${path}.json`, { force: true }).catch(() => {});
      throw assetWriteError(error);
    }
    return asset;
  }
  async function read(id: string, maxBytes?: number) {
    if (!validId.test(id)) return undefined;
    try {
      const asset = JSON.parse(
        await readFile(join(directory, `${id}.json`), 'utf8'),
      ) as StoredAsset & { expiresAt: string };
      if (Date.parse(asset.expiresAt) <= Date.now()) {
        await rm(join(directory, id), { force: true });
        await rm(join(directory, `${id}.json`), { force: true });
        return undefined;
      }
      if (maxBytes !== undefined && asset.bytes > maxBytes)
        throw new SdkError('ASSET_TOO_LARGE');
      const body = await readFile(join(directory, id));
      return body.length === asset.bytes ? { asset, body } : undefined;
    } catch (error) {
      if (error instanceof SdkError) throw error;
      return undefined;
    }
  }
  async function cleanup() {
    let removed = 0;
    for (const name of await readdir(directory).catch(() => [])) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!validId.test(id)) continue;
      try {
        await files.withReferences([id], async () => {
          const meta = JSON.parse(
            await readFile(join(directory, name), 'utf8'),
          ) as { expiresAt?: string };
          if (
            meta.expiresAt &&
            new Date(meta.expiresAt).valueOf() <= Date.now()
          ) {
            await rm(join(directory, name), { force: true });
            await rm(join(directory, id), { force: true });
            removed++;
          }
        });
      } catch {
        // A concurrent cleanup or malformed sidecar is ignored.
      }
    }
    return removed;
  }
  async function metadata(id: string) {
    if (!validId.test(id)) return undefined;
    try {
      const meta = JSON.parse(
        await readFile(join(directory, `${id}.json`), 'utf8'),
      ) as StoredAsset & { expiresAt: string };
      if (
        Date.parse(meta.expiresAt) <= Date.now() ||
        (await stat(join(directory, id))).size !== meta.bytes
      )
        return undefined;
      return meta;
    } catch {
      return undefined;
    }
  }
  return {
    async recover(signal?: AbortSignal) {
      await files.recover(signal);
      const entries = await opendir(directory).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        },
      );
      if (!entries) return;
      for await (const entry of entries) {
        signal?.throwIfAborted();
        if (!entry.isFile()) continue;
        const id = entry.name.endsWith('.json')
          ? entry.name.slice(0, -5)
          : entry.name;
        if (validId.test(id) && !(await metadata(id))) {
          await rm(join(directory, id), { force: true });
          await rm(join(directory, id + '.json'), { force: true });
        }
      }
    },
    save,
    get: (id, maxBytes) => files.withReferences([id], () => read(id, maxBytes)),
    cleanup,
    metadata,
    ...(options.contentAddressed && {
      open: async (id: string, range?: { start: number; end: number }) =>
        (await metadata(id)) ? files.open(id, range) : undefined,
      saveStream: async (
        input: Parameters<NonNullable<AssetStore['saveStream']>>[0],
      ) => {
        // TTL cleanup owns these files; preview assets need no permanent
        // per-source hard link that could outlive their expired metadata.
        return files.saveStream({
          ...input,
          sourceId: undefined,
          expiresAt: new Date(Date.now() + DEFAULT_TTL).toISOString(),
        });
      },
    }),
  };
}
