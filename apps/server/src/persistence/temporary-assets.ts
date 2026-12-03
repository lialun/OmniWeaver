import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  assetWriteError,
  createFileAssetStore,
  type AssetStore,
  type AssetWrite,
  type StoredAsset,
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
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DEFAULT_TTL = 60 * 60 * 1000;

export function createTemporaryAssetStore(
  root: string,
  options: { contentAddressed?: boolean; write?: AssetWrite } = {},
): TemporaryAssetStore {
  const write: AssetWrite = options.write ?? ((_bytes, operation) => operation());
  // Collection previews use the permanent AssetInfo ID format in a separate TTL namespace.
  // Login/browser assets retain random, unguessable IDs.
  const directory = join(
    root,
    options.contentAddressed ? 'temporary-content' : 'temporary',
  );
  const validId = options.contentAddressed ? /^[a-f0-9]{64}$/ : UUID;
  async function save(input: {
    bytes: Buffer;
    contentType: string;
    sourceId?: string;
    sourceUrl: string;
    ttlMs?: number;
  }): Promise<StoredAsset> {
    const sha256 = createHash('sha256').update(input.bytes).digest('hex');
    const id = options.contentAddressed ? sha256 : randomUUID();
    const path = join(directory, id);
    const now = Date.now();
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
            expiresAt: new Date(now + (input.ttlMs ?? DEFAULT_TTL)).toISOString(),
          }),
        );
      });
    } catch (error) {
      if (!options.contentAddressed) {
        await rm(path, { force: true }).catch(() => {});
        await rm(`${path}.json`, { force: true }).catch(() => {});
      }
      throw assetWriteError(error);
    }
    return asset;
  }
  async function get(id: string) {
    if (!validId.test(id)) return undefined;
    try {
      const [meta, body] = await Promise.all([
        readFile(join(directory, `${id}.json`), 'utf8'),
        readFile(join(directory, id)),
      ]);
      const parsed = JSON.parse(meta) as StoredAsset & { expiresAt: string };
      if (new Date(parsed.expiresAt).valueOf() <= Date.now()) {
        await rm(join(directory, id), { force: true });
        await rm(join(directory, `${id}.json`), { force: true });
        return undefined;
      }
      if (parsed.bytes !== body.length) return undefined;
      return { asset: parsed, body };
    } catch {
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
      } catch {
        // A concurrent cleanup or malformed sidecar is ignored.
      }
    }
    return removed;
  }
  const files = createFileAssetStore(directory, write);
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
    save,
    get,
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
