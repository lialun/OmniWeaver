import { constants } from 'node:fs';
import { link, open, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

export const maxDependencyLockBytes = 8 * 1024 * 1024;

function validLock(value: string) {
  try {
    const lock: unknown = JSON.parse(value);
    const object = (item: unknown): item is Record<string, unknown> =>
      item !== null && typeof item === 'object' && !Array.isArray(item);
    if (
      !object(lock) ||
      !Number.isSafeInteger(lock.lockfileVersion) ||
      Number(lock.lockfileVersion) <= 0
    )
      return false;
    return lock.lockfileVersion === 1
      ? object(lock.dependencies)
      : object(lock.packages) && object(lock.packages['']);
  } catch {
    return false;
  }
}

/** Called under the dependency-set guard. Corrupt cache contents are disposable. */
export async function readDependencyLock(
  path: string,
): Promise<string | undefined> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file) return undefined;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('SANDBOX_LOCK_INVALID');
    if (stat.size <= maxDependencyLockBytes) {
      const text = await file.readFile('utf8');
      if (validLock(text)) return text;
    }
  } finally {
    await file.close();
  }
  await rm(path, { force: true });
  return undefined;
}

/** First complete writer wins; an interrupted write never occupies the final cache path. */
export async function publishDependencyLock(path: string, value: string) {
  if (Buffer.byteLength(value) > maxDependencyLockBytes || !validLock(value))
    throw new Error('SANDBOX_LOCK_INVALID');
  const incoming = path + '.' + randomUUID() + '.incoming';
  try {
    await writeFile(incoming, value, { mode: 0o600, flag: 'wx' });
    await link(incoming, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  } finally {
    await rm(incoming, { force: true });
  }
}
