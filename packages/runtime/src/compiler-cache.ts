import { createHash, randomUUID } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { PreparedCode } from './contracts.ts';

type Result = PreparedCode | string[];
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const require = createRequire(import.meta.url);
let version: string | undefined;

// The compiler never resolves guest npm or accesses a guest image. Its output
// identity is independent of the separately pinned installation artifact.
export function compilerIdentity() {
  return (version ??= sha(
    JSON.stringify([
      process.version,
      process.platform,
      process.arch,
      require('typescript/package.json').version,
      require('esbuild/package.json').version,
      ...[
        'compiler.ts',
        'compiler-code.ts',
        'compiler-worker.ts',
        'compiler-process.ts',
        'compiler-cache.ts',
      ].map((file) =>
        sha(readFileSync(new URL(file, import.meta.url), 'utf8')),
      ),
    ]),
  ));
}

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  )
    throw new Error('INVALID_CACHE_DIRECTORY');
}
function decode(key: string, text: string): Result | undefined {
  const body = text.slice(65);
  if (text[64] !== '\n' || text.slice(0, 64) !== sha(key + body)) return;
  try {
    const value: unknown = JSON.parse(body);
    if (
      Array.isArray(value) &&
      value.every((entry) => typeof entry === 'string')
    )
      return value;
    if (
      value &&
      typeof value === 'object' &&
      'code' in value &&
      typeof value.code === 'string' &&
      'hash' in value &&
      typeof value.hash === 'string' &&
      /^[a-f0-9]{64}$/.test(value.hash) &&
      'dependencies' in value &&
      value.dependencies &&
      typeof value.dependencies === 'object' &&
      !Array.isArray(value.dependencies) &&
      Object.values(value.dependencies).every(
        (entry) => typeof entry === 'string',
      )
    )
      return value as PreparedCode;
  } catch {
    /* Rebuild truncated or corrupt entries from the authoritative input. */
  }
}

// At most 256 buckets × 256 KiB. A miss scans only its own bucket on
// publication. Serialize writes per bucket in the single owning host.
const bucketBytes = 256 * 1024;
const writing = new Map<string, Promise<void>>();
export async function diskCompilation(
  root: string,
  key: string,
  compile: () => Promise<Result>,
  signal: AbortSignal,
) {
  const base = join(root, 'compiled');
  const dir = join(base, key.slice(0, 2));
  const path = join(dir, key);
  await privateDirectory(root);
  await privateDirectory(base);
  await privateDirectory(dir);
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (file) {
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        stat.mode & 0o077 ||
        stat.nlink !== 1
      )
        throw new Error('INVALID_CACHE_FILE');
      if (stat.size <= bucketBytes) {
        const hit = decode(key, await file.readFile('utf8'));
        if (hit) return hit;
      }
    } finally {
      await file.close();
    }
  }
  signal.throwIfAborted();
  const result = await compile();
  const body = JSON.stringify(result);
  const text = sha(key + body) + '\n' + body;
  const bytes = Buffer.byteLength(text);
  if (bytes > bucketBytes || signal.aborted) return result;
  const write = (writing.get(dir) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      signal.throwIfAborted();
      const entries = [];
      for (const name of await readdir(dir)) {
        if (/^[a-f0-9-]{36}\.incoming$/.test(name)) {
          await rm(join(dir, name), { force: true });
          continue;
        }
        if (!/^[a-f0-9]{64}$/.test(name) || name === key) continue;
        const stat = await lstat(join(dir, name));
        if (!stat.isFile()) throw new Error('INVALID_CACHE_FILE');
        entries.push({ name, size: stat.size, time: stat.mtimeMs });
      }
      let total = bytes;
      for (const entry of entries.sort((a, b) => b.time - a.time)) {
        total += entry.size;
        if (total > bucketBytes)
          await rm(join(dir, entry.name), { force: true });
      }
      const temp = join(dir, randomUUID() + '.incoming');
      try {
        await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
        signal.throwIfAborted();
        await rename(temp, path);
      } finally {
        await rm(temp, { force: true });
      }
    });
  writing.set(dir, write);
  try {
    await write;
  } finally {
    if (writing.get(dir) === write) writing.delete(dir);
  }
  return result;
}
