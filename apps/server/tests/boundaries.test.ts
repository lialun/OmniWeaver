import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  symlink,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
test('boundary check rejects bundled provider artifacts and host file fallbacks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ow-boundaries-'));
  const script = join(root, 'scripts/check-boundaries.mjs');
  try {
    for (const owner of ['runtime', 'collector-sdk', 'collector-engine']) {
      await mkdir(join(root, 'packages', owner, 'src'), { recursive: true });
      await writeFile(join(root, 'packages', owner, 'package.json'), '{}');
    }
    for (const path of ['scripts', 'apps/server/src', 'apps/web/src'])
      await mkdir(join(root, path), { recursive: true });
    await symlink(
      new URL('../../../node_modules', import.meta.url).pathname,
      join(root, 'node_modules'),
      'dir',
    );
    await writeFile(
      script,
      await readFile(
        new URL('../../../scripts/check-boundaries.mjs', import.meta.url),
        'utf8',
      ),
    );
    const check = () => run(process.execPath, [script]);
    await check();
    await mkdir(join(root, 'collectors'));
    await writeFile(
      join(root, 'collectors/provider.ts'),
      'export default () => [];',
    );
    await assert.rejects(check(), (error: Error & { stderr?: string }) => {
      assert.match(
        error.stderr!,
        /concrete provider artifacts belong in the platform database/,
      );
      return true;
    });
    await rm(join(root, 'collectors'), { recursive: true });
    await writeFile(
      join(root, 'apps/server/src/fallback.ts'),
      "const fallback = new URL('../../../collectors/provider.ts', import.meta.url);",
    );
    await assert.rejects(check(), (error: Error & { stderr?: string }) => {
      assert.match(
        error.stderr!,
        /framework cannot reference repository provider artifacts/,
      );
      return true;
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
