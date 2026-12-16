import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
  access,
  copyFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const temporary = await mkdtemp(join(tmpdir(), 'ow-build-context-'));
const context = join(temporary, 'context');
const output = join(temporary, 'output');
try {
  await mkdir(context);
  await copyFile(
    new URL('../.dockerignore', import.meta.url),
    join(context, '.dockerignore'),
  );
  const files = [
    'server/src/main.ts',
    'server/data/private.fixture',
    'server/.env',
    'web/.env.production',
    'web/test-results/private.fixture',
    'web/playwright-report/private.fixture',
  ];
  for (const file of files) {
    const path = join(context, 'apps', file);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, 'harmless build-context sentinel');
  }
  await writeFile(
    join(context, 'Dockerfile'),
    'FROM scratch\nCOPY apps /app\n',
  );
  // No base image, network, real data, image tag or existing container is used.
  await exec('docker', [
    'build',
    '--output',
    'type=local,dest=' + output,
    context,
  ]);
  assert.equal(
    await readFile(join(output, 'app/server/src/main.ts'), 'utf8'),
    'harmless build-context sentinel',
  );
  for (const file of files.slice(1)) {
    assert.equal(
      await access(join(output, 'app', file)).then(
        () => true,
        () => false,
      ),
      false,
      `Local artifact entered the build context: ${file}`,
    );
  }
  console.log(
    'Docker copied application source and excluded local runtime data, nested env files and browser artifacts.',
  );
} finally {
  await rm(temporary, { recursive: true, force: true });
}
