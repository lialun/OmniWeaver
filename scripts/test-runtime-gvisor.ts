import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
const root = resolve(import.meta.dirname, '..');
const temporary = await mkdtemp(join(tmpdir(), 'ow-gvisor-test-'));
const name = 'ow-runtime-test-' + randomUUID();
const abort = new AbortController();
const cancel = () => abort.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
async function run(
  command: string,
  args: string[],
  quiet = false,
  cleanup = false,
) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: quiet ? 'ignore' : 'inherit',
      signal: cleanup ? undefined : abort.signal,
    });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} failed (${code})`)),
    );
  });
}
try {
  await run('docker', [
    'build',
    '-t',
    'omniweaver-runtime-test:local',
    join(root, 'packages/runtime/test-support'),
  ]);
  // No host bind mounts, Docker socket, application data or environment secrets enter the test host.
  await run('docker', [
    'run',
    '--privileged',
    '--cgroupns=host',
    '--name',
    name,
    '-d',
    '--entrypoint',
    'dockerd',
    'omniweaver-runtime-test:local',
    '--host=unix:///var/run/docker.sock',
  ]);
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await run(
        'docker',
        ['exec', name, 'docker', 'info', '--format', '{{.ServerVersion}}'],
        true,
      );
      ready = true;
      break;
    } catch {
      abort.signal.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  if (!ready) throw new Error('Linux test Docker did not start');
  const archive = join(temporary, 'project.tar');
  await run('tar', [
    '--exclude=node_modules',
    '--exclude=.env',
    '-cf',
    archive,
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'packages/runtime',
    'packages/collector-sdk/package.json',
    'packages/collector-engine/package.json',
    'apps/server/package.json',
    'apps/web/package.json',
  ]);
  await run('docker', ['cp', archive, `${name}:/project.tar`]);
  await run('docker', ['exec', name, 'mkdir', '-p', '/workspace']);
  await run('docker', [
    'exec',
    name,
    'tar',
    '-xf',
    '/project.tar',
    '-C',
    '/workspace',
  ]);
  await run('docker', [
    'exec',
    '-w',
    '/workspace',
    name,
    'npm',
    'ci',
    '--ignore-scripts',
    '--workspace',
    '@omniweaver/runtime',
    '--include-workspace-root',
  ]);
  await run('docker', [
    'exec',
    '-w',
    '/workspace',
    name,
    'docker',
    'build',
    '-f',
    'packages/runtime/Dockerfile',
    '-t',
    'omniweaver-executor:node24',
    'packages/runtime',
  ]);
  if (process.env.RUNTIME_SMOKE_DEBUG === '1')
    await run('docker', [
      'exec',
      '-w',
      '/workspace',
      name,
      'node',
      '--input-type=module',
      '-e',
      `import {readFileSync,writeFileSync} from 'node:fs';
         for(const name of ['sandbox.ts','guest-runner.mjs']) {
           const path='/workspace/packages/runtime/src/'+name;
           writeFileSync(path,readFileSync(path,'utf8').replaceAll("stdio: 'ignore'","stdio: 'inherit'"));
         }`,
    ]);
  await run('docker', [
    'exec',
    '-w',
    '/workspace',
    '-e',
    'RUNTIME_SMOKE=1',
    name,
    'node',
    '--test',
    'packages/runtime/tests/gvisor-smoke.test.ts',
  ]);
} finally {
  await run('docker', ['rm', '-fv', name], true, true).catch(() => {});
  await rm(temporary, { recursive: true, force: true });
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
}
