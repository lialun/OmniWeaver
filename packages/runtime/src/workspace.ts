import { ExecutionError } from './contracts.ts';
import { constants } from 'node:fs';
import { createDockerEngine } from './docker-engine.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  mkdir,
  readFile,
  writeFile,
  rm,
  rmdir,
  open,
  lstat,
} from 'node:fs/promises';
import { join } from 'node:path';
const exec = promisify(execFile);
const active = new Map<string, Awaited<ReturnType<typeof open>> | undefined>();
const ownerIdentity =
  /^([1-9]\d*):(0|[1-9]\d*):[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
async function processIdentity(owner: number): Promise<string> {
  const [text, boot] = await Promise.all([
    readFile(`/proc/${owner}/stat`, 'utf8'),
    readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
  ]);
  const started = text.slice(text.lastIndexOf(')') + 2).split(' ')[19];
  const identity = `${owner}:${started}:${boot.trim()}`;
  if (!ownerIdentity.test(identity)) throw new ExecutionError('SANDBOX_LOCK_INVALID');
  return identity;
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
  const identity = await readFile(join(lock, 'identity'), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    },
  );
  if (identity !== undefined) {
    const record = ownerIdentity.exec(identity);
    if (!record) return true;
    // The complete identity precedes the auxiliary PID file. A killed writer
    // can leave that PID absent, or a damaged PID must not displace a live owner.
    owner = Number(record[1]);
  }
  if (!Number.isSafeInteger(owner) || owner <= 0) return true;
  try {
    process.kill(owner, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
  if (identity !== undefined) {
    // Start ticks and boot identity do not depend on wall-clock adjustments.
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
    throw new ExecutionError('WORKSPACE_ID_INVALID');
}
async function lockStorage(root: string, id: string) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0)
    throw new ExecutionError('SANDBOX_STORAGE_REQUIRES_LINUX_ROOT');
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await lstat(root)).isSymbolicLink())
    throw new ExecutionError('SANDBOX_STORAGE_INVALID');
  const lock = join(root, id + '.lock');
  if (active.has(lock)) throw new ExecutionError('WORKSPACE_BUSY');
  active.set(lock, undefined);
  let acquired = false;
  let heldDirectory: Awaited<ReturnType<typeof open>> | undefined;
  const path = join(root, id);
  try {
    try {
      await mkdir(lock, { mode: 0o700 });
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // A recycled PID is not the old lock owner. Never steal a lock that can
      // belong to the currently live process, including ambiguous timestamps.
      const owner = Number(
        await readFile(join(lock, 'pid'), 'utf8').catch(() => '0'),
      );
      if (await lockOwnerIsActive(owner, lock))
        throw new ExecutionError('WORKSPACE_BUSY');
      // A crashed owner may have left a container alive. Stop it before reusing either mount.
      await createDockerEngine().removeStorageContainers(path);
      await rm(lock, { recursive: true });
      await mkdir(lock, { mode: 0o700 });
      acquired = true;
    }
    await writeLockOwner(lock);
    const directory = await open(
      lock,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    heldDirectory = directory;
    active.set(lock, directory);
    // Keep the original inode alive until release is confirmed. Without its fd,
    // a removed directory's inode can be reused before a failed probe is retried.
    const originalLock = await directory.stat({ bigint: true });
    let releaseAttempted = false;
    let lockReleased = false;
    const stillOwnsLock = async () => {
      try {
        const current = await lstat(lock, { bigint: true });
        return (
          current.dev === originalLock.dev && current.ino === originalLock.ino
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    };
    return async (retainOnFailure = false) => {
      try {
        if (!lockReleased) {
          try {
            if (releaseAttempted && !(await stillOwnsLock())) {
              lockReleased = true;
            } else {
              releaseAttempted = true;
              await rm(lock, { recursive: true, force: true });
              lockReleased = true;
            }
          } catch (error) {
            try {
              lockReleased = !(await stillOwnsLock());
            } catch {
              /* Ownership stays uncertain. */
            }
            if (!lockReleased) throw error;
          }
        }
        await directory.close();
        active.delete(lock);
      } catch (error) {
        if (!retainOnFailure) {
          await directory.close().catch(() => {});
          active.delete(lock);
        }
        throw error;
      }
    };
  } catch (error) {
    try {
      if (acquired) await rm(lock, { recursive: true, force: true });
    } finally {
      await heldDirectory?.close().catch(() => {});
      active.delete(lock);
    }
    throw error;
  }
}

async function mountedDevice(path: string, image: string) {
  const found = await exec(
    'findmnt',
    ['-n', '-o', 'SOURCE', '--mountpoint', path],
    { timeout: 10000 },
  ).catch((error: { code?: unknown }) => {
    if (error.code !== 1) throw error;
  });
  const device = found?.stdout.trim();
  if (device) {
    const actual = await exec('losetup', ['-n', '-O', 'BACK-FILE', device], {
      timeout: 10000,
    });
    if (actual.stdout.trim() !== image)
      throw new ExecutionError('SANDBOX_STORAGE_INVALID');
  }
  return device;
}

let loopSetup = Promise.resolve();
function attachLoopDevice(image: string): Promise<string> {
  // losetup --find is not atomic. Serialize allocation across this host's
  // workspace and artifact runtimes without holding a lock for the mount's lifetime.
  const attach = loopSetup.then(async () => {
    const options = { timeout: 10_000, env: { ...process.env, LC_ALL: 'C' } };
    const setup = () => exec('losetup', ['--find', '--show', image], options);
    try {
      return (await setup()).stdout.trim();
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? '';
      if (
        !stderr.includes(
          'failed to set up loop device: No such file or directory',
        )
      )
        throw error;
      // Newer losetup identifies the missing node. Another --find can select
      // a different device and skip the node that blocked attachment.
      const reportedDevice =
        /^losetup: device node (\/dev\/loop\d+) \(7:\d+\) is lost\./m.exec(
          stderr,
        )?.[1];
      const candidate =
        reportedDevice ??
        (await exec('losetup', ['--find'], options)).stdout.trim();
      const name = /^\/dev\/(loop\d+)$/.exec(candidate)?.[1];
      if (!name) throw error;
      const node = await lstat(candidate).catch(
        (failure: NodeJS.ErrnoException) => {
          if (failure.code !== 'ENOENT') throw failure;
        },
      );
      if (node && !node.isBlockDevice()) throw error;
      if (!node) {
        const device = (
          await readFile(`/sys/block/${name}/dev`, 'utf8')
        ).trim();
        const match = /^(7):(\d+)$/.exec(device);
        if (!match) throw error;
        await exec(
          'mknod',
          ['-m', '0600', candidate, 'b', match[1], match[2]],
          options,
        );
      }
      return (await setup()).stdout.trim();
    }
  });
  loopSetup = attach.then(
    () => {},
    () => {},
  );
  return attach;
}

/** Fixed-size ext4 images enforce cumulative capacity in the kernel, including failed jobs. */
export async function mountStorage(root: string, id: string, bytes: number) {
  validWorkspaceId(id);
  if (!Number.isSafeInteger(bytes) || bytes < 32 * 1024 * 1024)
    throw new ExecutionError('DISK_LIMIT_INVALID');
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
      throw new ExecutionError('DISK_LIMIT_CHANGED');
    // A previous host crash can leave the loop mount alive; verify the mount source before reuse.
    if (!(await mountedDevice(path, image))) {
      // Older libmount keeps the loop device open for writing while mounting.
      // Newer kernels reject that writable open when mounting ext4. Close the
      // losetup process before mounting, then request automatic loop cleanup.
      const device = await attachLoopDevice(image);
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
    let unmounted = false;
    let removeRequested = false;
    let removed = false;
    let closing: Promise<void> | undefined;
    return {
      path,
      async close(remove = false) {
        if (closed) return;
        if (!closing) {
          removeRequested ||= remove;
          closing = (async () => {
            // Retain ownership on EBUSY and retry only stages not yet completed.
            if (!unmounted) {
              await exec('umount', [path], { timeout: 10000 });
              unmounted = true;
            }
            if (removeRequested && !removed) {
              await rm(image, { force: true });
              await rm(path, { recursive: true, force: true });
              removed = true;
            }
            await release(true);
            closed = true;
          })();
        }
        const attempt = closing;
        try {
          await attempt;
        } finally {
          if (closing === attempt) closing = undefined;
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
