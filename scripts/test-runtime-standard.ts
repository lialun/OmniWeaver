import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'ow-standard-'));
const name = 'ow-standard-' + randomUUID();
async function docker(...args: string[]) {
  const result = await promisify(execFile)('docker', args, {
    timeout: 120000,
    env: { ...process.env, DOCKER_BUILDKIT: '0' },
  });
  return result.stdout.trim();
}
try {
  await cp('packages/runtime/src', join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'tests'));
  for (const test of [
    'docker-engine.test.ts',
    'node-runtime.test.ts',
    'process-tree.test.ts',
  ])
    await cp(join('packages/runtime/tests', test), join(root, 'tests', test));
  await mkdir(join(root, 'test-support'));
  await cp(
    'packages/runtime/test-support/process-client.ts',
    join(root, 'test-support/process-client.ts'),
  );
  await writeFile(
    join(root, 'Dockerfile'),
    `FROM node:24.19.0-bookworm-slim
COPY src/guest-runner.mjs src/process-executor.mjs src/execution-memory.mjs src/process-tree.mjs /opt/
COPY src /fixture/src
COPY test-support /fixture/test-support
COPY tests /fixture/tests
`,
  );
  await docker('build', '--network=none', '-t', name, root);
  // These Linux-only host lifecycle tests use a fixture Unix listener
  // and an unmounted temporary file. No daemon, host privileges or sockets.
  console.log(
    await docker(
      'run',
      '--rm',
      '--name',
      name + '-linux',
      '--network=none',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=64m,mode=1777',
      '--memory=256m',
      '--pids-limit=64',
      name,
      'node',
      '--test',
      '--test-name-pattern=runtime cancellation drains|workspace clearing uses|process owner',
      '/fixture/tests/docker-engine.test.ts',
      '/fixture/tests/node-runtime.test.ts',
      '/fixture/tests/process-tree.test.ts',
    ),
  );
  await docker('volume', 'create', name);
  const common = [
    '--network=none',
    '--init',
    '--read-only',
    '--ipc=none',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=64',
    '--cpus=1',
    '--memory=256m',
    '--memory-swap=256m',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=64m,mode=1777',
    '--mount',
    'type=volume,source=' + name + ',target=/run/omniweaver',
  ];
  await docker(
    'run',
    '-d',
    '--name',
    name,
    ...common,
    ...['CHOWN', 'DAC_OVERRIDE', 'KILL', 'SETGID', 'SETUID'].map(
      (cap) => '--cap-add=' + cap,
    ),
    ...['app', 'work', 'control', 'store'].flatMap((dir) => [
      '--tmpfs',
      '/' + dir + ':rw,nosuid,nodev,size=128m,mode=0755',
    ]),
    '-e',
    'EXECUTOR_LANE=collection',
    name,
    'node',
    '/opt/process-executor.mjs',
  );
  console.log(
    await docker(
      'run',
      '--rm',
      '--name',
      name + '-client',
      ...common,
      '-e',
      'OMNI_EXECUTION_MODE=standard',
      '-e',
      'ONLY_IN_HOST=fixture',
      name,
      'node',
      '/fixture/test-support/process-client.ts',
    ),
  );
} catch (error) {
  const failure = error as { stdout?: string; stderr?: string };
  console.error(failure.stdout?.slice(-800), failure.stderr?.slice(-1100));
  console.error(await docker('logs', name).catch(() => ''));
  const status = await docker(
    'inspect',
    name,
    '--format',
    '{{.State.Status}} {{.State.ExitCode}}',
  ).catch(() => 'Unavailable');
  console.error('Fixture worker state', status);
  process.exitCode = 1;
} finally {
  for (const id of [name + '-linux', name + '-client', name])
    await docker('rm', '-f', id).catch(() => {});
  await docker('volume', 'rm', name).catch(() => {});
  await docker('image', 'rm', name).catch(() => {});
  await rm(root, { recursive: true, force: true });
}
