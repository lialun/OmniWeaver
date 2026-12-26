import { createHash } from 'node:crypto';
import type { AppContext } from '@omniweaver/sdk';
import { getIngestHostHooks } from './hooks.ts';
import { fetchWithProxy } from './http.ts';
import type { ArchivedAsset } from './types.ts';

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'application/pdf': 'pdf',
  'application/json': 'json',
  'text/csv': 'csv',
  'text/plain': 'txt',
  'text/markdown': 'md',
};

export function inferAssetExtension(contentType: string, buf?: Uint8Array, sourceUrl?: string): string {
  const cleanType = (contentType || '').split(';')[0].trim().toLowerCase();
  if (MIME_TO_EXT[cleanType]) return MIME_TO_EXT[cleanType];
  if (buf && buf.byteLength >= 12) {
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif';
    if (
      buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
    ) {
      return 'webp';
    }
    if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) return 'mp4';
    if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return 'pdf';
  }
  if (sourceUrl) {
    try {
      const m = /\.([a-z0-9]{2,5})$/i.exec(new URL(sourceUrl).pathname);
      if (m) {
        const ext = m[1].toLowerCase();
        if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'svg', 'mp4', 'webm', 'mov', 'mp3', 'm4a', 'wav', 'ogg', 'pdf'].includes(ext)) {
          return ext === 'jpeg' ? 'jpg' : ext;
        }
      }
    } catch {
      // ignore invalid URL
    }
  }
  return 'bin';
}

export function buildSourceAssetRelPath(
  sourceId: string | undefined,
  sha256: string,
  ext: string,
  publishedAt?: string,
): string {
  const safeSource = (sourceId || 'unknown')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .slice(0, 80) || 'unknown';
  let dayStr = new Date().toISOString().slice(0, 10);
  if (publishedAt) {
    const d = new Date(publishedAt);
    if (!Number.isNaN(d.getTime())) dayStr = d.toISOString().slice(0, 10);
  }
  const cleanExt = ext.replace(/^\.+/, '') || 'bin';
  return `sources/${safeSource}/${dayStr}/${sha256.slice(0, 16)}.${cleanExt}`;
}

export async function archiveAssetFromBuffer(input: {
  buffer: Uint8Array | Buffer;
  contentType: string;
  sourceId?: string;
  publishedAt?: string;
  sourceUrl?: string;
}): Promise<ArchivedAsset> {
  const buf = input.buffer instanceof Uint8Array ? input.buffer : new Uint8Array(input.buffer);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const cleanType = (input.contentType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const ext = inferAssetExtension(cleanType, buf, input.sourceUrl);
  const hooks = getIngestHostHooks();
  if (!hooks) {
    throw new Error('INGEST_HOST_UNREGISTERED: ingest 宿主模块尚未注册文件存储钩子');
  }
  return hooks.storeAsset({
    sha256,
    ext,
    contentType: cleanType,
    bytes: buf.byteLength,
    buffer: buf,
    sourceId: input.sourceId,
    publishedAt: input.publishedAt,
    sourceUrl: input.sourceUrl,
  });
}

export async function archiveAsset(
  ctx: AppContext,
  input: {
    url: string;
    headers?: Record<string, string>;
    sourceId?: string;
    publishedAt?: string;
    useProxy?: boolean;
    maxBytes?: number;
    timeoutMs?: number;
  },
): Promise<ArchivedAsset> {
  const maxBytes = input.maxBytes ?? 64 * 1024 * 1024;
  const res = await fetchWithProxy(
    ctx,
    input.url,
    {
      headers: input.headers,
      signal: AbortSignal.timeout(input.timeoutMs ?? 25000),
    },
    Boolean(input.useProxy),
  );
  if (!res.ok) throw new Error(`ASSET_HTTP_${res.status}`);
  const contentLen = Number(res.headers.get('content-length') || 0);
  if (contentLen > maxBytes) throw new Error('ASSET_TOO_LARGE');
  const buf = new Uint8Array(await res.arrayBuffer());
  if (!buf.byteLength) throw new Error('ASSET_EMPTY');
  if (buf.byteLength > maxBytes) throw new Error('ASSET_TOO_LARGE');
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  return archiveAssetFromBuffer({
    buffer: buf,
    contentType,
    sourceId: input.sourceId,
    publishedAt: input.publishedAt,
    sourceUrl: input.url,
  });
}
