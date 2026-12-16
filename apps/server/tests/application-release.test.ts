import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtemp,
  rm,
  mkdir,
  writeFile,
  readFile,
  appendFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applicationId, readBundled } from '../src/applications/packages.ts';
import { methodFiles, methodId } from '../src/ai/guidance.ts';

test('release checks compare a standalone Git tree including method bodies and reject silent changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ow-release-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // A disposable object database, no checkout, remote, branch update or project index.
  const env = {
    ...process.env,
    GIT_DIR: join(root, 'objects.git'),
    GIT_WORK_TREE: root,
    GIT_INDEX_FILE: join(root, 'index'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { env, cwd: root, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  for (const id of applicationId.options) {
    const { manifest, modules } = await readBundled(id);
    const dir = join(root, 'apps/server/applications', id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
    for (const [key, body] of Object.entries(modules)) {
      if (key.startsWith('method-')) {
        const [owner, file] = methodFiles[methodId.parse(key.slice(0, -3))];
        const target = join(root, 'skills/operator', owner, file);
        await mkdir(join(target, '..'), { recursive: true });
        await writeFile(target, body);
      } else
        await writeFile(
          join(dir, key.endsWith('.md') || key==='workflow.json' ? key : key + '.ts'),
          body,
        );
    }
  }
  const compare = () => {
    git('add', '--', 'apps', 'skills');
    const commit = git(
      'commit-tree',
      git('write-tree'),
      '-m',
      'Release fixture',
    );
    return execFileSync(
      process.execPath,
      ['scripts/check-applications.ts', commit],
      { env, encoding: 'utf8', stdio: 'pipe' },
    );
  };
  assert.match(compare(), /10 existing packages compared/);
  await appendFile(
    join(root, 'skills/operator/omniweaver-add-source/references/reports.md'),
    '\nChanged method',
  );
  assert.throws(compare, /Changed release requires a version bump: report/);
  const file = join(root, 'apps/server/applications/report/manifest.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...manifest, version: '0.1.0' }));
  assert.match(compare(), /10 existing packages compared/);
  await writeFile(
    file,
    JSON.stringify({ ...manifest, version: '999999999.0.0' }),
  );
  assert.throws(compare, /Version decreased: report/);
});
