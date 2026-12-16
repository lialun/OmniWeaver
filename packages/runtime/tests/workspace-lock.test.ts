import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockOwnerIsActive } from '../src/workspace.ts';

async function deadOwner() {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  assert.ok(child.pid);
  await exited;
  return child.pid;
}
async function currentIdentity() {
  if (process.platform !== 'linux')
    return `${process.pid}:1:00000000-0000-0000-0000-000000000000`;
  const stat = await fs.readFile(`/proc/${process.pid}/stat`, 'utf8');
  const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  const boot = (
    await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')
  ).trim();
  return `${process.pid}:${started}:${boot}`;
}

test('a complete dead-owner identity permits recovery when PID publication was interrupted', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ow-owner-identity-'));
  try {
    const owner = await deadOwner();
    await fs.writeFile(
      join(root, 'identity'),
      `${owner}:1:00000000-0000-0000-0000-000000000000`,
    );
    assert.equal(await lockOwnerIsActive(0, root), false);
    assert.equal(await lockOwnerIsActive(Number.NaN, root), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a complete live identity is authoritative over an absent or stale auxiliary PID', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ow-owner-live-'));
  try {
    await fs.writeFile(join(root, 'identity'), await currentIdentity());
    assert.equal(await lockOwnerIsActive(0, root), true);
    assert.equal(await lockOwnerIsActive(await deadOwner(), root), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('missing or partial identity never grants ownership of an ambiguous lock', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ow-owner-unknown-'));
  try {
    assert.equal(await lockOwnerIsActive(0, root), true);
    for (const identity of [
      `${process.pid}:incomplete`,
      `${process.pid}:1:${'-'.repeat(36)}`,
      `0${process.pid}:1:00000000-0000-0000-0000-000000000000`,
    ]) {
      await fs.writeFile(join(root, 'identity'), identity);
      assert.equal(await lockOwnerIsActive(process.pid, root), true);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('identity IO faults are not converted to legacy PID recovery', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ow-owner-io-'));
  const read = fs.readFile;
  try {
    t.mock.method(fs, 'readFile', (async (
      ...args: Parameters<typeof fs.readFile>
    ) => {
      if (String(args[0]) === join(root, 'identity'))
        throw Object.assign(new Error('Fixture identity IO failure'), {
          code: 'EIO',
        });
      return read(...args);
    }) as typeof fs.readFile);
    syncBuiltinESMExports();
    await assert.rejects(lockOwnerIsActive(process.pid, root), { code: 'EIO' });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  }
});
