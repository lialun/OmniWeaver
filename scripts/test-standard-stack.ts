// Dedicated test project: no .env, bind mounts, business ports or existing
// volumes. Real standard Dockerfiles, IPC, API, PostgreSQL and dynamic jobs.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm, cp, copyFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { isBenchmarkSourcePath } from './bench-platform-workload.ts';
import assert from 'node:assert/strict';
const directory = await mkdtemp(join(tmpdir(), 'ow-standard-stack-'));
const project = 'ow-standard-' + randomUUID();
const root = resolve(import.meta.dirname, '..');
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  DOCKER_HOST: process.env.DOCKER_HOST,
  DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG,
  DOCKER_BUILDKIT: '0',
  COMPOSE_PROFILES: '',
  APPLICATION_PRESET: process.argv.includes('--empty') ? 'empty' : 'default',
  LOCAL_EMBEDDING: 'false',
  PROXY_URL: '',
  BROWSER_CDP_URL: '',
  BROWSER_EGRESS_URL: '',
  BROWSER_CDP_TOKEN: '',
  NETWORK_DNS: 'system',
  API_TOKEN: randomBytes(32).toString('hex'),
  SECRETS_KEY: randomBytes(32).toString('hex'),
  POSTGRES_PASSWORD: randomBytes(32).toString('hex'),
};
const functionsOnly = process.argv.includes('--functional');
const small = process.argv.includes('--small');
const historyMode = process.argv.includes('--representative')
  ? 'representative'
  : process.argv.includes('--history-small')
    ? 'small'
    : 'current';
const four = process.argv.includes('--4g');
const soakSeconds = process.argv.includes('--soak-day')
  ? 86400
  : process.argv.includes('--soak')
    ? 7200
    : process.argv.includes('--soak-smoke')
      ? 70
      : 0;
const scheduled =
  historyMode !== 'current' ||
  four ||
  soakSeconds > 0 ||
  process.argv.includes('--scheduled') ||
  process.argv.includes('--scheduled-smoke');
const thousand = scheduled || process.argv.includes('--thousand');
assert.ok(
  !(functionsOnly && (thousand || small || process.argv.includes('--idle'))),
);
assert.ok(!(small && thousand), 'Choose one resource profile');
const composeBin = process.env.OMNI_COMPOSE_BIN;
async function run(args: string[], compose = false) {
  const cmd = compose && composeBin ? composeBin : 'docker';
  const argv = compose
    ? [
        ...(composeBin ? [] : ['compose']),
        '--env-file',
        '/dev/null',
        '--project-name',
        project,
        '-f',
        'compose.yaml',
        '-f',
        'compose.standard.yaml',
        ...(small ? ['-f', 'compose.small.yaml'] : []),
        '-f',
        'smoke.yaml',
        ...(thousand
          ? ['-f', four ? 'compose.4g.yaml' : 'compose.2g.yaml']
          : []),
        ...args,
      ]
    : args;
  try {
    return (
      await promisify(execFile)(cmd, argv, {
        cwd: directory,
        env,
        timeout: thousand ? 1200000 : 480000,
        maxBuffer: 16 * 1024 * 1024,
      })
    ).stdout.trim();
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? '');
    const tags =
      stderr.match(
        /(?:npm error [A-Z_0-9]+|not found|failed|unhealthy|timeout|manifest unknown|denied|unsupported|invalid|[A-Z_]+_FIXTURE_[A-Z_]+|[A-Z_]+_ERROR|unknown flag|connection refused|unable to resolve|network|TLS|whiteout|out of memory|apt-get|no such file|not permitted|not running|port is already allocated|HTTP_\d+|AssertionError|ENOENT|ENOTFOUND|[a-zA-Z-]+\.ts:\d+)/gi,
      ) ?? [];
    throw Error(
      'STANDARD_STACK_' + args[0] + ' ' + [...new Set(tags)].join(' '),
    );
  }
}
const compose = (...args: string[]) => run(args, true);
// Collect whole-stack snapshots from the daemon without launching a sampler
// inside each workload cgroup. The CLI rounds values and excludes inactive
// file cache on Linux. These are samples, never an instantaneous peak bound.
async function workingSet(ids: string[]) {
  const rows = (
    await run(['stats', '--no-stream', '--format', '{{.MemUsage}}', ...ids])
  ).split('\n');
  assert.equal(rows.length, ids.length);
  const mib = rows.map((row) => {
    const match = /^([\d.]+)([KMG]iB|B)\s+\//i.exec(row);
    assert.ok(match, 'MEMORY_SAMPLE_INVALID');
    const units: Record<string, number> = {
      B: 1 / 1048576,
      KIB: 1 / 1024,
      MIB: 1,
      GIB: 1024,
    };
    const value = Number(match[1]) * units[match[2].toUpperCase()];
    assert.ok(value > 0, 'MEMORY_SAMPLE_MISSING');
    return value;
  });
  return mib.reduce((a, b) => a + b, 0);
}

async function counters(ids: string[]) {
  return Promise.all(
    ids.map(async (id) => {
      const service = await run(['inspect', id, '--format', '{{.Name}}']);
      const data = await run([
        'exec',
        id,
        'cat',
        '/sys/fs/cgroup/cpu.stat',
        '/sys/fs/cgroup/memory.events',
      ]);
      const number = (key: string) =>
        Number(
          data
            .split('\n')
            .find((line) => line.startsWith(key + ' '))
            ?.split(' ')[1],
        );
      const result = {
        service: service.replace('/' + project + '-', ''),
        cpu: number('usage_usec'),
        throttle: number('nr_throttled'),
        pressure: number('max'),
        kills: number('oom_kill'),
      };
      assert.ok(
        [result.cpu, result.throttle, result.pressure, result.kills].every(
          Number.isFinite,
        ),
      );
      return result;
    }),
  );
}

async function measureIdle(ids: string[]) {
  // Aggregate actual CPU time rather than averaging instantaneous CLI percentages.
  async function usage() {
    return Promise.all(
      ids.map(async (id) => {
        const start = performance.now();
        const data = await run([
          'exec',
          id,
          'cat',
          '/sys/fs/cgroup/cpu.stat',
          '/sys/fs/cgroup/memory.events',
        ]);
        const stop = performance.now();
        const value = (key: string) =>
          Number(
            data
              .split('\n')
              .find((row) => row.startsWith(key + ' '))
              ?.split(' ')[1],
          );
        assert.equal(value('oom_kill'), 0, 'IDLE_FIXTURE_OOM');
        const micros = value('usage_usec');
        assert.ok(Number.isFinite(micros));
        return { time: (start + stop) / 2, micros };
      }),
    );
  }
  const start = await usage();
  const until = performance.now() + 300000;
  const samples: number[] = [];
  while (performance.now() < until) {
    samples.push(await workingSet(ids));
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.min(10000, Math.max(0, until - performance.now())),
      ),
    );
  }
  const end = await usage();
  const cores = end.reduce((sum, entry, i) => {
    const elapsed = entry.time - start[i].time;
    assert.ok(elapsed >= 300000 && entry.micros >= start[i].micros);
    return sum + (entry.micros - start[i].micros) / 1000 / elapsed;
  }, 0);
  const after = await workingSet(ids);
  console.log(
    'Idle five-minute fixture including the two counter reads',
    JSON.stringify({
      cores: Number(cores.toFixed(5)),
      afterMiB: Math.round(after),
      minMiB: Math.round(Math.min(...samples)),
      maxMiB: Math.round(Math.max(...samples)),
    }),
  );
  for (const id of ids) {
    const name = (await run(['inspect', id, '--format', '{{.Name}}'])).replace(
      '/' + project + '-',
      '',
    );
    const fields = await run(['exec', id, 'cat', '/sys/fs/cgroup/memory.stat']);
    console.log(
      'Idle memory bytes',
      name,
      fields
        .split('\n')
        .filter((line) =>
          /^(anon|file|shmem|active_file|inactive_file|kernel) \d+$/.test(line),
        )
        .join(', '),
    );
  }
  return { cores, after };
}

async function measureWorkingSet(ids: string[], workload: () => Promise<void>) {
  assert.equal(ids.length, 7);
  let finished = false;
  let failed = false;
  const samples: number[] = [];
  const sampler = (async () => {
    do {
      samples.push(await workingSet(ids));
      if (samples.length % 300 === 0)
        console.log('Working set checkpoint MiB', Math.round(samples.at(-1)!));
    } while (!finished);
  })().catch((error: unknown) => error);
  try {
    await workload();
  } catch (error) {
    failed = true;
    // Collect only fixture counters and known error identifiers before teardown.
    for (const id of ids) {
      try {
        const state = await run([
          'inspect',
          id,
          '--format',
          '{{.Name}} {{.State.OOMKilled}} {{.RestartCount}}',
        ]);
        const memory = await run([
          'exec',
          id,
          'cat',
          '/sys/fs/cgroup/memory.current',
          '/sys/fs/cgroup/memory.events',
        ]);
        const logs = await compose(
          'logs',
          '--no-color',
          '--tail',
          '100',
          state
            .split(' ')[0]
            .replace('/' + project + '-', '')
            .replace(/-1$/, ''),
        );
        const faults = logs.match(
          /Executor fatal (?:cleanup|deadline|uncaught) [A-Z_]+ [0-9]+|Executor operation failed (?:clear|run) [A-Z_]+ [0-9]+|[A-Z]+_(?:ERROR|FAILED|TIMEOUT|UNAVAILABLE)|out of memory|deadlock detected|statement timeout|could not serialize access/gi,
        );
        console.log(
          'Fixture diagnostics',
          state.replace('/' + project + '-', ''),
          memory
            .split('\n')
            .filter((s) => /^(?:[a-z_]+ )?\d+$/.test(s))
            .join(', '),
          [...new Set(faults)],
        );
      } catch {
        console.log('Fixture counters unavailable');
      }
    }
    throw error;
  } finally {
    finished = true;
    const error = await sampler;
    if (samples.length)
      console.log(
        'Docker summed working set MiB (sampled, includes test client)',
        {
          samples: samples.length,
          min: Math.round(samples.reduce((a, b) => Math.min(a, b))),
          max: Math.round(samples.reduce((a, b) => Math.max(a, b))),
        },
      );
    if (error && !failed) throw error;
  }
}
async function scheduledRun() {
  const id = await compose('ps', '-q', 'server');
  assert.match(id, /^[0-9a-f]{12,64}$/);
  const client = spawn(
    'docker',
    [
      'exec',
      id,
      'node',
      'scripts/standard-scheduled.ts',
      process.argv.includes('--scheduled-smoke') || soakSeconds === 70
        ? '40'
        : '1000',
      String(soakSeconds),
      four ? '300' : '600',
      historyMode,
    ],
    {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout:
        1050000 +
        soakSeconds * 1000 +
        (historyMode === 'representative' ? 3600000 : 0),
    },
  );
  const { createInterface } = await import('node:readline');
  const exit = new Promise<number | null>((ok, fail) => {
    client.once('error', fail);
    client.once('close', ok);
  });
  let evidence = false;
  const events = createInterface({ input: client.stdout });
  events.on('line', (line) => {
    if (/^SCHEDULED [a-z0-9_ ".,:{}-]+$/i.test(line))
      console.log(line.slice(0, 512));
    if (line.startsWith('SCHEDULED verified ')) evidence = true;
  });
  let hints = '';
  client.stderr.on('data', (data) => {
    hints = (hints + String(data)).slice(-2500);
  });
  if ((await exit) !== 0 || !evidence) {
    const tags =
      hints.match(
        /(?:HTTP_\d+|[A-Z_]+_FIXTURE_[A-Z_]+|AssertionError|standard-scheduled.ts:\d+|ETIMEDOUT|ECONNREFUSED|MODULE_NOT_FOUND)/g,
      ) ?? [];
    throw Error('SCHEDULED_VERIFICATION_FAILED ' + tags.join(' '));
  }
}
let started = false;
const tags = [
  project + ':server',
  project + ':executor',
  project + ':db',
  project + ':web',
];
try {
  for (const path of [
    'Dockerfile',
    'LICENSE',
    '.dockerignore',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'compose.yaml',
    'compose.standard.yaml',
    'compose.small.yaml',
    'compose.2g.yaml',
    'compose.4g.yaml',
    'packages',
    'marketplace',
    'apps',
    'scripts',
    'skills',
    'docs',
  ]) {
    await cp(join(root, path), join(directory, path), {
      recursive: true,
      filter: (file) => isBenchmarkSourcePath(relative(root, file)),
    });
  }
  for(const name of ['shop','inventory'])await copyFile(join(root,'examples',name+'.bundle.json'),join(directory,'scripts',name+'.bundle.json'));
  for (const name of ['source-triage', 'estimate', 'shop-summary']) {
    const filename=name+'.application.json';
    await copyFile(join(root,'examples',filename),join(directory,'scripts',filename));
  }
  await copyFile(
    join(root, 'apps/server/schema.sql'),
    join(directory, 'schema.sql'),
  );
  await writeFile(
    join(directory, 'Dockerfile.db'),
    'FROM postgres:17-bookworm\nCOPY schema.sql /docker-entrypoint-initdb.d/001-schema.sql\n',
  );
  await writeFile(
    join(directory, 'smoke.yaml'),
    `services:
  db:
    image: ${tags[2]}
    ports: !reset []
    volumes: !override [database:/var/lib/postgresql/data]
  server:
    image: ${tags[0]}
    environment:
      OMNI_SMOKE: isolated
      OMNI_RELEASE_DIRECTORY: /tmp/ow-smoke-releases
      OMNI_FUNCTIONS_ONLY: ${functionsOnly ? 'yes' : 'no'}
      BROWSER_PROVIDER: chromium
      BROWSER_EXECUTABLE: ''
    ports: !reset []
    volumes: !override
      - assets:/app/data/assets
      - icons:/app/data/icons
      - browser:/app/data/browser
      - standard-runtime:/app/data/runtime
      - executor-ipc:/run/omniweaver
  web:
    image: ${tags[3]}
    ports: !reset []
    environment: {WEB_ALLOWED_HOSTS: web}
  executor: {image: ${tags[1]}}
  executor-workflow: {image: ${tags[1]}}
  executor-auxiliary: {image: ${tags[1]}}
  executor-computation: {image: ${tags[1]}}
networks:
  default:
    internal: true
volumes:
  assets:
  icons:
  database:
  browser:
`,
  );
  const config = JSON.parse(await compose('config', '--format', 'json'));
  assert.equal(config.name, project);
  assert.equal(
    config.services.server.environment.OMNI_EXECUTION_MODE,
    'standard',
  );
  for (const service of Object.values(config.services) as {
    privileged?: boolean;
    ports?: unknown[];
    volumes?: { type: string }[];
  }[]) {
    assert.ok(!service.privileged && !service.ports?.length);
    assert.ok(!service.volumes?.some((v) => v.type !== 'volume'));
  }
  for (const volume of Object.values(config.volumes) as { name: string }[])
    assert.ok(volume.name.startsWith(project + '_'));
  if (small || thousand) {
    const limits = Object.values(config.services) as {
      mem_limit: string;
      memswap_limit: string;
      cpus: string;
    }[];
    assert.equal(
      limits.reduce((sum, s) => sum + Number(s.mem_limit), 0),
      (small ? 1024 : four ? 4096 : 2048) * 1048576,
    );
    assert.ok(
      limits.every((s) => Number(s.memswap_limit) === Number(s.mem_limit)),
    );
    assert.ok(
      limits.reduce((sum, s) => sum + Number(s.cpus), 0) <=
        (small ? 1.001 : four ? 4.001 : 2.001),
    );
    console.log(
      small
        ? 'Bounded smoke: seven services including Web, 1024 MiB total limits and 1 CPU'
        : four
          ? 'Seven services including Web, 4096 MiB total limits and 4 CPUs'
          : 'Seven services including Web, 2048 MiB total limits and 2 CPUs',
    );
  }
  const capacity = await run(['info', '--format', '{{.NCPU}} {{.MemTotal}}']);
  const [cpus, bytes] = capacity.split(' ').map(Number);
  console.log(
    'Docker VM budget in cores and MiB',
    cpus,
    Math.floor(bytes / 1048576),
  );
  if (four && (cpus < 4 || bytes < 4096 * 1048576))
    console.log(
      'Undersized Docker host. Diagnostic only, not a four-core capacity result.',
    );
  console.log('Building isolated standard server');
  await run([
    'build',
    '--target',
    'standard',
    '--build-arg',
    'INSTALL_OBSCURA=false',
    '--build-arg',
    'INSTALL_CHROME=false',
    '-t',
    tags[0],
    '.',
  ]);
  console.log('Building standard executor and clean test database');
  await run([
    'build',
    '-f',
    'packages/runtime/Dockerfile.standard',
    '-t',
    tags[1],
    'packages/runtime',
  ]);
  await run(['build', '-f', 'Dockerfile.db', '-t', tags[2], '.']);
  console.log('Building production Web');
  await run(['build', '-f', 'apps/web/Dockerfile', '-t', tags[3], '.']);
  started = true;
  console.log('Starting isolated Compose services');
  await compose(
    'up',
    '-d',
    '--no-build',
    '--pull',
    'never',
    '--wait',
    '--wait-timeout',
    '100',
  );
  const ids = (await compose('ps', '-q')).split(/\s+/);
  if (historyMode === 'representative') {
    // Keep free space for the daemon and other local projects.
    const volume = await compose(
      'exec',
      '-T',
      'db',
      'df',
      '-Pk',
      '/var/lib/postgresql/data',
    );
    const free = Number(volume.trim().split('\n').at(-1)?.split(/\s+/)[3]);
    assert.ok(free > 24 * 1024 * 1024, 'INSUFFICIENT_FIXTURE_DISK_SPACE');
  }
  const exercise = async () => {
    console.log(
      await compose(
        'exec',
        '-T',
        'server',
        'node',
        'scripts/standard-stack-client.ts',
      ),
    );
    if (scheduled) {
      const start = await counters(ids);
      try {
        await scheduledRun();
      } finally {
        const end = await counters(ids);
        for (const [index, value] of end.entries()) {
          const before = start[index];
          console.log(
            'Scheduled phase including seed and verification',
            JSON.stringify({
              service: value.service,
              cpuSeconds: Math.round((value.cpu - before.cpu) / 1000) / 1000,
              throttled: value.throttle - before.throttle,
              memoryPressure: value.pressure - before.pressure,
              kills: value.kills - before.kills,
            }),
          );
        }
        assert.ok(
          end.every((value) => value.kills === 0),
          'SOAK_FIXTURE_OOM',
        );
      }
    } else if (thousand) {
      for (let batch = 0; batch < 10; batch++) {
        console.log(
          await compose(
            'exec',
            '-T',
            'server',
            'node',
            'scripts/standard-stack-client.ts',
            '--sweep',
            String(batch),
          ),
        );
      }
    }
  };
  if (functionsOnly) await exercise();
  else await measureWorkingSet(ids, exercise);
  if (!functionsOnly) await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal(ids.length, 7);
  for (const id of ids) {
    const state = await run([
      'inspect',
      id,
      '--format',
      '{{.State.OOMKilled}} {{.RestartCount}} {{.HostConfig.Memory}} {{.HostConfig.NanoCpus}}',
    ]);
    assert.match(state, /^false 0 /);
    if (small || thousand)
      assert.ok(
        Number(state.split(' ')[2]) > 0 && Number(state.split(' ')[3]) > 0,
      );
  }
  if (!functionsOnly) {
    const stats = await run([
      'stats',
      '--no-stream',
      '--format',
      '{{.Name}} {{.MemUsage}}',
      ...ids,
    ]);
    console.log(
      'Short post-run sample, no browser, local model or host OS',
      stats.replaceAll(project + '-', ''),
    );
  }
  const idle = process.argv.includes('--idle')
    ? await measureIdle(ids)
    : undefined;
  await compose('restart', 'executor', 'server', 'web');
  await compose(
    'up',
    '-d',
    '--no-build',
    '--pull',
    'never',
    '--wait',
    '--wait-timeout',
    '100',
  );
  console.log(
    await compose(
      'exec',
      '-T',
      'server',
      'node',
      'scripts/standard-stack-client.ts',
      '--recover',
    ),
  );
  if (idle) {
    assert.ok(idle.cores <= 0.05, 'IDLE_FIXTURE_CPU');
    assert.ok(idle.after <= 512, 'IDLE_FIXTURE_MEMORY');
  }
} finally {
  if (started)
    await compose('down', '--volumes').catch(() => {
      process.exitCode = 1;
      console.error('Smoke cleanup incomplete', project);
    });
  for (const tag of tags) await run(['image', 'rm', tag]).catch(() => {});
  await rm(directory, { recursive: true, force: true });
}
