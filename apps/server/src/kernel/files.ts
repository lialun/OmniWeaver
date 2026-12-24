import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, join, posix, resolve, sep } from 'node:path';

export type FileGrant = Readonly<{
  __omniFileGrant: true;
  appId: string;
  relPath: string;
  signature: string;
}>;

export type ScopedFileApi = {
  appId: string;
  write(relPath: string, content: string | Uint8Array): Promise<{ path: string; bytes: number; url: string }>;
  read(relPath: string): Promise<Uint8Array>;
  readText(relPath: string): Promise<string>;
  exists(relPath: string): Promise<boolean>;
  stat(relPath: string): Promise<{ bytes: number; updatedAt: string; isDirectory: boolean }>;
  list(relDir?: string): Promise<Array<{ name: string; path: string; isDirectory: boolean; bytes: number; updatedAt: string }>>;
  delete(relPath: string): Promise<{ deleted: boolean }>;
  usage(relSubPath?: string): Promise<{ filesCount: number; totalBytes: number }>;
  grant(relPath: string): FileGrant;
  importFrom(grant: FileGrant, targetRelPath: string): Promise<{ path: string; bytes: number; url: string }>;
  url(relPath: string): string;
  resolveTempDir(subDir?: string): Promise<string>;
};

export class FileIsolationError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const FORBIDDEN_SEGMENT_CHARS = /[\/\\:*?"<>|\x00-\x1f]/;

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'application/xml; charset=utf-8',
};

export function normalizeSafeRelPath(relPath: string, allowEmpty = false): string {
  const trimmed = String(relPath ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!trimmed) {
    if (allowEmpty) return '';
    throw new FileIsolationError('FILE_PATH_INVALID', '文件路径不能为空。');
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new FileIsolationError('FILE_PATH_TRAVERSAL', `非法路径段 "${seg}"：禁止目录越界。`);
    }
    if (FORBIDDEN_SEGMENT_CHARS.test(seg)) {
      throw new FileIsolationError('FILE_PATH_INVALID', `路径段 "${seg}" 含有跨平台非法字符。`);
    }
    if (Buffer.byteLength(seg, 'utf8') > 255) {
      throw new FileIsolationError('FILE_PATH_TOO_LONG', `路径段 "${seg.slice(0, 32)}..." 超过 255 字节上限。`);
    }
  }
  return segments.join('/');
}

function validateAppId(appId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(appId)) {
    throw new FileIsolationError('FILE_OWNER_INVALID', `无效的应用文件目录 ID: ${appId}`);
  }
  return appId;
}

export function createFileService(options: { rootDir?: string; signingSecret: string }) {
  const rootDir = resolve(options.rootDir ?? join(process.cwd(), 'data', 'files'));
  const signingKey = options.signingSecret || 'omniweaver-file-grant-key';

  function appRoot(appId: string): string {
    return join(rootDir, 'apps', validateAppId(appId));
  }

  function signGrant(appId: string, relPath: string): string {
    return createHmac('sha256', signingKey)
      .update(`apps\0${appId}\0${relPath}`)
      .digest('hex');
  }

  function verifyGrant(grant: unknown): FileGrant {
    if (!grant || typeof grant !== 'object') {
      throw new FileIsolationError('FILE_GRANT_INVALID', '跨应用导入文件必须传入所有者签发的 FileGrant 引用。');
    }
    const g = grant as Record<string, unknown>;
    if (
      g.__omniFileGrant !== true ||
      typeof g.appId !== 'string' ||
      typeof g.relPath !== 'string' ||
      typeof g.signature !== 'string'
    ) {
      throw new FileIsolationError('FILE_GRANT_INVALID', '无效的 FileGrant 跨目录授权对象。');
    }
    const cleanRel = normalizeSafeRelPath(g.relPath);
    const expected = signGrant(g.appId, cleanRel);
    const a = Buffer.from(expected);
    const b = Buffer.from(g.signature);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new FileIsolationError('FILE_GRANT_FORGED', 'FileGrant 签名校验失败，拒绝越权读取文件。');
    }
    return {
      __omniFileGrant: true,
      appId: g.appId,
      relPath: cleanRel,
      signature: g.signature,
    };
  }

  async function resolveSafeTarget(
    appId: string,
    relPath: string,
    allowEmpty = false,
  ): Promise<{ baseDir: string; fullPath: string; cleanRel: string }> {
    const baseDir = appRoot(appId);
    const cleanRel = normalizeSafeRelPath(relPath, allowEmpty);
    const fullPath = cleanRel ? resolve(baseDir, ...cleanRel.split('/')) : baseDir;
    if (fullPath !== baseDir && !fullPath.startsWith(`${baseDir}${sep}`)) {
      throw new FileIsolationError('FILE_PATH_TRAVERSAL', '文件路径超出当前应用根目录。');
    }

    await mkdir(baseDir, { recursive: true });
    const realBase = await realpath(baseDir);
    let probe = fullPath;
    while (probe !== baseDir && probe.startsWith(`${baseDir}${sep}`)) {
      try {
        const lst = await lstat(probe);
        if (lst.isSymbolicLink()) {
          throw new FileIsolationError('FILE_SYMLINK_FORBIDDEN', '文件目录内禁止使用符号链接跳出隔离目录。');
        }
        const realProbe = await realpath(probe);
        if (realProbe !== realBase && !realProbe.startsWith(`${realBase}${sep}`)) {
          throw new FileIsolationError('FILE_PATH_TRAVERSAL', '真实物理路径超出当前应用根目录。');
        }
        break;
      } catch (err) {
        if (err instanceof FileIsolationError) throw err;
        probe = dirname(probe);
      }
    }
    return { baseDir, fullPath, cleanRel };
  }

  async function computeDirUsage(dirPath: string): Promise<{ filesCount: number; totalBytes: number }> {
    let filesCount = 0;
    let totalBytes = 0;
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { filesCount: 0, totalBytes: 0 };
      }
      throw err;
    }
    for (const entry of entries) {
      const child = join(dirPath, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const sub = await computeDirUsage(child);
        filesCount += sub.filesCount;
        totalBytes += sub.totalBytes;
      } else if (entry.isFile()) {
        const st = await stat(child);
        filesCount += 1;
        totalBytes += st.size;
      }
    }
    return { filesCount, totalBytes };
  }

  function buildFileUrl(appId: string, cleanRel: string): string {
    const encoded = cleanRel.split('/').map(encodeURIComponent).join('/');
    return `/files/apps/${encodeURIComponent(appId)}/${encoded}`;
  }

  function scopeFor(appId: string): ScopedFileApi {
    validateAppId(appId);
    return {
      appId,

      url(relPath: string): string {
        const cleanRel = normalizeSafeRelPath(relPath);
        return buildFileUrl(appId, cleanRel);
      },

      grant(relPath: string): FileGrant {
        const cleanRel = normalizeSafeRelPath(relPath);
        return Object.freeze({
          __omniFileGrant: true as const,
          appId,
          relPath: cleanRel,
          signature: signGrant(appId, cleanRel),
        });
      },

      async write(relPath: string, content: string | Uint8Array) {
        const { fullPath, cleanRel } = await resolveSafeTarget(appId, relPath);
        if (cleanRel.endsWith('.json') && posix.basename(cleanRel).startsWith('.')) {
          throw new FileIsolationError('SIDECAR_METADATA_FORBIDDEN', '禁止写入隐藏旁挂 JSON 元数据文件，元数据请存入所属应用业务表。');
        }
        await mkdir(dirname(fullPath), { recursive: true });
        const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
        await writeFile(fullPath, buf);
        return {
          path: cleanRel,
          bytes: buf.byteLength,
          url: buildFileUrl(appId, cleanRel),
        };
      },

      async read(relPath: string): Promise<Uint8Array> {
        const { fullPath } = await resolveSafeTarget(appId, relPath);
        const buf = await readFile(fullPath);
        return new Uint8Array(buf);
      },

      async readText(relPath: string): Promise<string> {
        const { fullPath } = await resolveSafeTarget(appId, relPath);
        return readFile(fullPath, 'utf8');
      },

      async exists(relPath: string): Promise<boolean> {
        const { fullPath } = await resolveSafeTarget(appId, relPath);
        try {
          await stat(fullPath);
          return true;
        } catch {
          return false;
        }
      },

      async stat(relPath: string) {
        const { fullPath } = await resolveSafeTarget(appId, relPath);
        const st = await stat(fullPath);
        return {
          bytes: st.size,
          updatedAt: st.mtime.toISOString(),
          isDirectory: st.isDirectory(),
        };
      },

      async list(relDir = '') {
        const { fullPath, cleanRel } = await resolveSafeTarget(appId, relDir, true);
        let entries;
        try {
          entries = await readdir(fullPath, { withFileTypes: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
          throw err;
        }
        const items: Array<{ name: string; path: string; isDirectory: boolean; bytes: number; updatedAt: string }> = [];
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const childFull = join(fullPath, entry.name);
          const st = await stat(childFull);
          const itemRel = cleanRel ? `${cleanRel}/${entry.name}` : entry.name;
          items.push({
            name: entry.name,
            path: itemRel,
            isDirectory: entry.isDirectory(),
            bytes: entry.isDirectory() ? 0 : st.size,
            updatedAt: st.mtime.toISOString(),
          });
        }
        return items.sort((a, b) => a.name.localeCompare(b.name));
      },

      async delete(relPath: string) {
        const { fullPath } = await resolveSafeTarget(appId, relPath, false);
        await rm(fullPath, { recursive: true, force: true });
        return { deleted: true };
      },

      async usage(relSubPath = '') {
        const { fullPath } = await resolveSafeTarget(appId, relSubPath, true);
        return computeDirUsage(fullPath);
      },

      async importFrom(rawGrant: FileGrant, targetRelPath: string) {
        const grant = verifyGrant(rawGrant);
        const src = await resolveSafeTarget(grant.appId, grant.relPath);
        const dst = await resolveSafeTarget(appId, targetRelPath);
        const srcStat = await stat(src.fullPath);
        if (!srcStat.isFile()) {
          throw new FileIsolationError('FILE_NOT_REGULAR', 'importFrom 仅支持复制普通文件。');
        }
        await mkdir(dirname(dst.fullPath), { recursive: true });
        await copyFile(src.fullPath, dst.fullPath);
        const dstStat = await stat(dst.fullPath);
        return {
          path: dst.cleanRel,
          bytes: dstStat.size,
          url: buildFileUrl(appId, dst.cleanRel),
        };
      },

      async resolveTempDir(subDir = ''): Promise<string> {
        const baseTmp = join(rootDir, 'tmp', 'apps', appId);
        const cleanSub = normalizeSafeRelPath(subDir, true);
        const full = cleanSub ? resolve(baseTmp, ...cleanSub.split('/')) : baseTmp;
        if (full !== baseTmp && !full.startsWith(`${baseTmp}${sep}`)) {
          throw new FileIsolationError('FILE_PATH_TRAVERSAL', '临时目录路径越界。');
        }
        await mkdir(full, { recursive: true });
        return full;
      },
    };
  }

  return {
    rootDir,
    scopeFor,

    async usageForApp(appId: string) {
      return computeDirUsage(appRoot(appId));
    },

    async purgeApp(appId: string): Promise<void> {
      const target = appRoot(appId);
      const tmpTarget = join(rootDir, 'tmp', 'apps', validateAppId(appId));
      await Promise.all([
        rm(target, { recursive: true, force: true }),
        rm(tmpTarget, { recursive: true, force: true }),
      ]);
    },

    /**
     * Zero-buffer streaming HTTP gateway for `/files/apps/:appId/*`
     * with full HTTP 206 Range support (video/audio scrubbing) and ETag caching.
     */
    async serveHttp(
      req: IncomingMessage,
      res: ServerResponse,
      appId: string,
      rawRelPath: string,
    ): Promise<void> {
      const { fullPath, cleanRel } = await resolveSafeTarget(appId, rawRelPath, false);
      let st;
      try {
        st = await stat(fullPath);
      } catch {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'FILE_NOT_FOUND' }));
        return;
      }
      if (!st.isFile()) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'FILE_NOT_FOUND' }));
        return;
      }

      const ext = extname(cleanRel).toLowerCase();
      const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
      const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;

      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, {
          etag,
          'cache-control': 'private, max-age=3600',
        });
        res.end();
        return;
      }

      const baseHeaders: Record<string, string> = {
        'content-type': contentType,
        'accept-ranges': 'bytes',
        etag,
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      };

      const rangeHeader = req.headers.range;
      if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (!match || (!match[1] && !match[2])) {
          res.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${st.size}` });
          res.end();
          return;
        }
        let start = match[1] ? Number(match[1]) : 0;
        let end = match[2] ? Number(match[2]) : st.size - 1;
        if (!match[1] && match[2]) {
          const suffixLen = Number(match[2]);
          start = Math.max(0, st.size - suffixLen);
          end = st.size - 1;
        }
        if (start < 0 || start >= st.size || end < start) {
          res.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${st.size}` });
          res.end();
          return;
        }
        end = Math.min(end, st.size - 1);
        const chunkLen = end - start + 1;
        res.writeHead(206, {
          ...baseHeaders,
          'content-range': `bytes ${start}-${end}/${st.size}`,
          'content-length': String(chunkLen),
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const stream = createReadStream(fullPath, { start, end });
        stream.on('error', () => {
          if (!res.writableEnded) res.destroy();
        });
        stream.pipe(res);
        return;
      }

      res.writeHead(200, {
        ...baseHeaders,
        'content-length': String(st.size),
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(fullPath);
      stream.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      stream.pipe(res);
    },
  };
}

export type FileService = ReturnType<typeof createFileService>;
