import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, rm, rmdir, open, lstat } from 'node:fs/promises';
import { join } from 'node:path';
const exec = promisify(execFile);
const active = new Set<string>();
async function processIdentity(owner: number): Promise<string> {
  const [text, boot] = await Promise.all([
    readFile(`/proc/${owner}/stat`, 'utf8'),
    readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
  ]);
  const started = text.slice(text.lastIndexOf(')') + 2).split(' ')[19];
  if (!/^\d+$/.test(started) || !/^[a-f0-9-]{36}$/.test(boot.trim()))
    throw new Error('SANDBOX_LOCK_INVALID');
  return `${owner}:${started}:${boot.trim()}`;
}
export async function writeLockOwner(lock: string): Promise<void> {
  await writeFile(join(lock, 'identity'), await processIdentity(process.pid), {
    flag: 'wx',
    mode: 0o600,
  });
  await writeFile(join(lock, 'pid'), String(process.pid), {
    flag: 'wx',
    mode: 0o600,
  });
}
let clockTicks: Promise<number> | undefined;
async function ownerStartedAfterLock(
  owner: number,
  lock: string,
): Promise<boolean> {
  try {
    clockTicks ??= exec('getconf', ['CLK_TCK']).then(({ stdout }) =>
      Number(stdout),
    );
    const [processStat, systemStat, ticks, lockStat] = await Promise.all([
      readFile(`/proc/${owner}/stat`, 'utf8'),
      readFile('/proc/stat', 'utf8'),
      clockTicks,
      lstat(lock),
    ]);
    // Linux stat field 22 is the start time in clock ticks since boot. The
    // command name can contain spaces and parentheses, so split after it.
    const startTicks = Number(
      processStat.slice(processStat.lastIndexOf(')') + 2).split(' ')[19],
    );
    const bootSeconds = Number(/^btime (\d+)$/m.exec(systemStat)?.[1]);
    const startedAt = (bootSeconds + startTicks / ticks) * 1000;
    // btime has whole-second precision. Ambiguous/recent owners stay locked.
    return (
      Number.isFinite(startedAt) &&
      ticks > 0 &&
      startedAt > lockStat.mtimeMs + 1000
    );
  } catch {
    return false;
  }
}
export async function lockOwnerIsActive(
  owner: number,
  lock: string,
): Promise<boolean> {
  if (!Number.isSafeInteger(owner) || owner <= 0) return true;
  try {
    process.kill(owner, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
  const identity = await readFile(join(lock, 'identity'), 'utf8').catch(
    () => undefined,
  );
  if (identity !== undefined) {
    // Start ticks and boot identity do not depend on wall-clock adjustments.
    if (!/^\d+:\d+:[a-f0-9-]{36}$/.test(identity)) return true;
    try {
      return identity === (await processIdentity(owner));
    } catch {
      return true;
    }
  }
  // Older installations wrote only the PID. Retain an ambiguous live owner.
  return !(await ownerStartedAfterLock(owner, lock));
}
export function validWorkspaceId(id: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id))
    throw new Error('WORKSPACE_ID_INVALID');
}
async function lockStorage(root: string, id: string) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0)
    throw new Error('SANDBOX_STORAGE_REQUIRES_LINUX_ROOT');
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await lstat(root)).isSymbolicLink())
    throw new Error('SANDBOX_STORAGE_INVALID');
  const lock = join(root, id + '.lock');
  if (active.has(lock)) throw new Error('WORKSPACE_BUSY');
  active.add(lock);
  let acquired = false;
  const path = join(root, id);
  try {
    try {
      await mkdir(lock, { mode: 0o700 });
      acquired = true;
    } catch {
      // A recycled PID is not the old lock owner. Never steal a lock that can
      // belong to the currently live process, including ambiguous timestamps.
      const owner = Number(
        await readFile(join(lock, 'pid'), 'utf8').catch(() => '0'),
      );
      if (await lockOwnerIsActive(owner, lock))
        throw new Error('WORKSPACE_BUSY');
      // A crashed owner may have left a container alive. Stop it before reusing either mount.
      for (const label of [
        'dynamic-runtime.workspace',
        'dynamic-runtime.artifact',
      ]) {
        const containers = (
          await exec(
            'docker',
            ['ps', '-aq', '--filter', `${'label='}${label}=${path}`],
            { timeout: 10000 },
          )
        ).stdout
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        if (containers.length)
          await exec('docker', ['rm', '-f', ...containers], { timeout: 10000 });
      }
      await rm(lock, { recursive: true });
      await mkdir(lock, { mode: 0o700 });
      acquired = true;
    }
    await writeLockOwner(lock);
    return async () => {
      try {
        await rm(lock, { recursive: true, force: true });
      } finally {
        active.delete(lock);
      }
    };
  } catch (error) {
    try {
      if (acquired) await rm(lock, { recursive: true, force: true });
    } finally {
      active.delete(lock);
    }
    throw error;
  }
}

async function mountedDevice(path: string, image: string) {
  const found = await exec('findmnt', [
    '-n',
    '-o',
    'SOURCE',
    '--mountpoint',
    path,
  ], { timeout: 10000 }).catch((error: { code?: unknown }) => {
    if (error.code !== 1) throw error;
  });
  const device = found?.stdout.trim();
  if (device) {
    const actual = await exec('losetup', [
      '-n',
      '-O',
      'BACK-FILE',
      device,
    ], { timeout: 10000 });
    if (actual.stdout.trim() !== image)
      throw new Error('SANDBOX_STORAGE_INVALID');
  }
  return device;
}

/** Fixed-size ext4 images enforce cumulative capacity in the kernel, including failed jobs. */
export async function mountStorage(root: string, id: string, bytes: number) {
  validWorkspaceId(id);
  if (!Number.isSafeInteger(bytes) || bytes < 32 * 1024 * 1024)
    throw new Error('DISK_LIMIT_INVALID');
  const release = await lockStorage(root, id);
  const path = join(root, id);
  const image = path + '.img';
  let mounted = false;
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
    try {
      const file = await open(image, 'wx', 0o600);
      await file.truncate(bytes);
      await file.close();
      await exec('mkfs.ext4', ['-q', '-F', '-m', '0', image], {
        timeout: 30000,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stat = await lstat(image);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > bytes)
      throw new Error('DISK_LIMIT_CHANGED');
    // A previous host crash can leave the loop mount alive; verify the mount source before reuse.
    if (!(await mountedDevice(path, image))) {
      // Older libmount keeps the loop device open for writing while mounting.
      // Newer kernels reject that writable open when mounting ext4. Close the
      // losetup process before mounting, then request automatic loop cleanup.
      const device = (
        await exec('losetup', ['--find', '--show', image], { timeout: 10000 })
      ).stdout.trim();
      try {
        await exec(
          'mount',
          ['-t', 'ext4', '-o', 'nodev,nosuid', device, path],
          {
            timeout: 10000,
          },
        );
        mounted = true;
      } finally {
        // Detaching a mounted loop marks it autoclear; on mount failure it
        // releases the device immediately.
        await exec('losetup', ['--detach', device], { timeout: 10000 });
      }
    }
    mounted = true;
    await exec('chmod', ['0777', path]);
    let closed = false;
    return {
      path,
      async close(remove = false) {
        if (closed) return;
        closed = true;
        try {
          await exec('umount', [path], { timeout: 10000 });
          if (remove) {
            await rm(image, { force: true });
            await rm(path, { recursive: true, force: true });
          }
        } finally {
          await release();
        }
      },
    };
  } catch (error) {
    if (mounted)
      await exec('umount', [path], { timeout: 10000 }).catch(() => {});
    await release();
    throw error;
  }
}

export async function clearStorage(root: string, id: string) {
  validWorkspaceId(id);
  const path = join(root, id);
  const image = path + '.img';
  const file = await lstat(image).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file) return;
  const release = await lockStorage(root, id);
  try {
    if (await mountedDevice(path, image))
      await exec('umount', [path], { timeout: 10000 });
    await rmdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rm(image, { force: true });
  } finally {
    await release();
  }
}
