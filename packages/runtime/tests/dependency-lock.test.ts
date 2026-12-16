import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import {
  readDependencyLock,
  publishDependencyLock,
  maxDependencyLockBytes,
} from '../src/dependency-lock.ts';

const lock = (name: string) =>
  JSON.stringify({ name, lockfileVersion: 3, packages: { '': {} } });

test('dependency cache atomically keeps one complete first writer', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ow-package-lock-'));
  try {
    const path = join(root, 'lock.json');
    await Promise.all([
      publishDependencyLock(path, lock('first')),
      publishDependencyLock(path, lock('second')),
    ]);
    const saved = await readDependencyLock(path);
    assert.ok(saved === lock('first') || saved === lock('second'));
    await publishDependencyLock(path, lock('third'));
    assert.equal(await readDependencyLock(path), saved);
    assert.deepEqual(await fs.readdir(root), ['lock.json']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('partial, structurally invalid and oversized dependency cache files are misses that can be rebuilt', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ow-package-lock-corrupt-'));
  try {
    const path = join(root, 'lock.json');
    for (const value of [
      '{',
      '{}',
      'null',
      JSON.stringify({ lockfileVersion: 0 }),
      JSON.stringify({ lockfileVersion: 3 }),
      JSON.stringify({ lockfileVersion: 3, packages: {} }),
      Buffer.alloc(maxDependencyLockBytes + 1),
    ]) {
      await fs.writeFile(path, value);
      assert.equal(await readDependencyLock(path), undefined);
      await publishDependencyLock(path, lock('rebuilt'));
      assert.equal(await readDependencyLock(path), lock('rebuilt'));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a partial cache write failure leaves no final path and does not prevent the next install', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ow-package-lock-failure-'));
  const originalWrite = fs.writeFile;
  const failingWrite = async (...args: Parameters<typeof fs.writeFile>) => {
    if (String(args[0]).endsWith('.incoming')) {
      await originalWrite(args[0], '{', args[2]);
      throw Object.assign(new Error('fixture partial write'), {
        code: 'ENOSPC',
      });
    }
    return originalWrite(...args);
  };
  try {
    t.mock.method(fs, 'writeFile', failingWrite as typeof fs.writeFile);
    syncBuiltinESMExports();
    const path = join(root, 'lock.json');
    await assert.rejects(publishDependencyLock(path, lock('failed')), {
      code: 'ENOSPC',
    });
    assert.equal(await readDependencyLock(path), undefined);
    assert.deepEqual(await fs.readdir(root), []);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await publishDependencyLock(path, lock('next'));
    assert.equal(await readDependencyLock(path), lock('next'));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('dependency cache IO faults and symlinks are not treated as ordinary misses', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ow-package-lock-io-'));
  try {
    const target = join(root, 'target');
    await fs.writeFile(target, lock('target'));
    await assert.rejects(readDependencyLock(join(target, 'child')), {
      code: 'ENOTDIR',
    });
    await fs.symlink(target, join(root, 'link'));
    await assert.rejects(readDependencyLock(join(root, 'link')), {
      code: 'ELOOP',
    });
    assert.equal(await fs.readFile(target, 'utf8'), lock('target'));
    await assert.rejects(
      publishDependencyLock(join(root, 'invalid'), '{}'),
      /SANDBOX_LOCK_INVALID/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
