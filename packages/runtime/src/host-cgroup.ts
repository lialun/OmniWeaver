import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = '/sys/fs/cgroup';
const required = ['cpu', 'memory', 'pids'];

function unavailable(): never {
  throw new Error('SANDBOX_CGROUP_UNAVAILABLE');
}
function positive(value: string) {
  if (!/^[1-9]\d*$/.test(value)) return unavailable();
  const number = Number(value);
  if (!Number.isSafeInteger(number)) return unavailable();
  return number;
}
const memoryLimit = (value: string) =>
  value.trim() === 'max' ? null : positive(value.trim());
export function decodeHostBudget(memory: string, cpu: string) {
  const parts = cpu.trim().split(/\s+/);
  if (parts.length !== 2) return unavailable();
  return {
    scope: 'container-namespace-root' as const,
    memoryLimitBytes: memoryLimit(memory),
    cpuQuotaMicros: parts[0] === 'max' ? null : positive(parts[0]),
    cpuPeriodMicros: positive(parts[1]),
  };
}
async function currentGroup() {
  if (process.platform !== 'linux') return unavailable();
  // This bootstrap is only for an explicitly managed Docker execution host.
  // Do not turn a mistaken bare-host invocation into a controller mutation.
  await access('/.dockerenv');
  const text = await readFile('/proc/self/cgroup', 'utf8');
  const lines = text.trim().split('\n');
  if (lines.length !== 1 || !lines[0].startsWith('0::')) return unavailable();
  const group = lines[0].slice(3);
  if (group !== '/' && group !== '/host') return unavailable();
  if ((await readFile(root + '/cgroup.type', 'utf8')).trim() !== 'domain')
    return unavailable();
  return group;
}

async function mirrorHostMemoryLimit() {
  const parentText = await readFile(root + '/memory.max', 'utf8');
  const parent = memoryLimit(parentText);
  const child = memoryLimit(await readFile(root + '/host/memory.max', 'utf8'));
  // Node/libuv reads the current leaf's limit. Mirroring an inherited bound
  // changes no effective upper limit, and preserves any stricter host bound.
  if (parent !== null && (child === null || child > parent))
    await writeFile(root + '/host/memory.max', parentText.trim());
}

/** Read the aggregate namespace budget, never just the host-process leaf. */
async function readPreparedBudget() {
  if ((await currentGroup()) !== '/host') return unavailable();
  const [members, controllers, memory, cpu] = await Promise.all([
    readFile(root + '/cgroup.procs', 'utf8'),
    readFile(root + '/cgroup.subtree_control', 'utf8'),
    readFile(root + '/memory.max', 'utf8'),
    readFile(root + '/cpu.max', 'utf8'),
  ]);
  const enabled = controllers.trim().split(/\s+/);
  if (members.trim() || required.some((name) => !enabled.includes(name)))
    return unavailable();
  const budget = decodeHostBudget(memory, cpu);
  const hostMemoryLimitBytes = memoryLimit(
    await readFile(root + '/host/memory.max', 'utf8'),
  );
  if (
    budget.memoryLimitBytes !== null &&
    (hostMemoryLimitBytes === null ||
      hostMemoryLimitBytes > budget.memoryLimitBytes)
  )
    return unavailable();
  return { ...budget, hostMemoryLimitBytes };
}

/** Prepare only this new host's private namespace root before its daemon starts. */
async function preparePrivateBudget() {
  if ((await currentGroup()) === '/host') {
    await mirrorHostMemoryLimit();
    return readHostBudget();
  }
  // Validate the inherited outer limit before changing any process placement.
  decodeHostBudget(
    await readFile(root + '/memory.max', 'utf8'),
    await readFile(root + '/cpu.max', 'utf8'),
  );
  const available = (await readFile(root + '/cgroup.controllers', 'utf8'))
    .trim()
    .split(/\s+/);
  if (required.some((name) => !available.includes(name))) return unavailable();
  await mkdir(root + '/host', { recursive: true });
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const text = (await readFile(root + '/cgroup.procs', 'utf8')).trim();
    for (const value of text ? text.split(/\s+/) : []) {
      const pid = positive(value);
      try {
        await writeFile(root + '/host/cgroup.procs', String(pid));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    try {
      await writeFile(
        root + '/cgroup.subtree_control',
        available
          .filter((name) => [...required, 'io'].includes(name))
          .map((name) => '+' + name)
          .join(' '),
      );
      await mirrorHostMemoryLimit();
      return readHostBudget();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
    }
  }
  return unavailable();
}

export async function readHostBudget() {
  try {
    return await readPreparedBudget();
  } catch {
    return unavailable();
  }
}
export async function prepareHostCgroup() {
  try {
    return await preparePrivateBudget();
  } catch {
    return unavailable();
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    await prepareHostCgroup();
  } catch {
    process.stderr.write('SANDBOX_CGROUP_UNAVAILABLE\n');
    process.exit(1);
  }
}
