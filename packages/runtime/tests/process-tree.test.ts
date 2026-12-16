import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { processUid } from '../src/process-tree.mjs';

test('process owner distinguishes vanished processes from uncertain cleanup', async () => {
  for (const code of ['ENOENT', 'ESRCH', 'EIO', 'EPERM', 'EACCES']) {
    const read = () =>
      processUid('42', async () => {
        throw Object.assign(new Error('fixture'), { code });
      });
    if (code === 'ENOENT' || code === 'ESRCH')
      assert.equal(await read(), undefined);
    else await assert.rejects(read(), { code });
  }
  await assert.rejects(
    processUid('42', async () => ''),
    /EXECUTOR_UID_MISSING/,
  );
  assert.equal(
    await processUid(
      '42',
      async () => 'Name: fixture\nUid:\t10001\t10001\t10001\t10001\n',
    ),
    10001,
  );
});

test(
  'process owner on Linux tolerates exit after opening proc status',
  { skip: process.platform !== 'linux' },
  async () => {
    const child = spawn('cat', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    const done = once(child, 'exit');
    try {
      const result = await processUid(String(child.pid), async (path) => {
        const file = await open(path);
        try {
          child.stdin.end();
          await done;
          return await file.readFile('utf8');
        } finally {
          await file.close();
        }
      });
      assert.equal(result, undefined);
      assert.equal(child.exitCode, 0);
    } finally {
      child.stdin.destroy();
      await done;
    }
  },
);
