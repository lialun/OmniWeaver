import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  cp,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  writeFile,
  rename,
  rm,
} from 'node:fs/promises';
import { join, basename, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  createDockerMetricsReader,
  summarizePlatformMetrics,
  type PlatformSample,
} from './bench-platform-metrics.ts';
import {
  benchmarkProfiles,
  benchmarkHistory,
  benchmarkCollector,
  benchmarkWorkflow,
  benchmarkItem,
  percentile,
  snapshotDigest,
  isBenchmarkSourcePath,
  MiB,
  type BenchmarkProfile,
  type BenchmarkHistoryMode,
} from './bench-platform-workload.ts';

const { values } = parseArgs({
  options: {
    profile: { type: 'string', default: 'smoke' },
    seconds: { type: 'string' },
    variants: { type: 'string', default: '1' },
    history: { type: 'string' },
    output: { type: 'string' },
    'allow-shared-host': { type: 'boolean', default: false },
    'legacy-builder': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});
if (values.help) {
  console.log(
    'Usage: npm run bench:platform -- [--profile smoke|l2|l4] [--history current|small|representative] [--seconds N] [--variants N] [--output report.json] [--legacy-builder] [--allow-shared-host]',
  );
  console.log(
    'Uses disposable containers and a frozen source copy; never reads .env. Smoke validates complete ingestion, not capacity. L2/L4 require a dedicated Docker host unless explicitly marked shared.',
  );
  process.exit(0);
}
if (!Object.hasOwn(benchmarkProfiles, values.profile!))
  throw new Error('BENCH_PROFILE_INVALID');
const profile = values.profile as BenchmarkProfile;
const historyMode =
  values.history ?? (profile === 'smoke' ? 'current' : 'representative');
if (!Object.hasOwn(benchmarkHistory, historyMode))
  throw new Error('BENCH_HISTORY_MODE_INVALID');
const historyTarget = benchmarkHistory[historyMode as BenchmarkHistoryMode];
const budget = benchmarkProfiles[profile];
const seconds = Number(values.seconds ?? budget.durationSeconds);
const variants = Number(values.variants);
if (
  !Number.isSafeInteger(seconds) ||
  seconds < 5 ||
  seconds > 86400 ||
  !Number.isSafeInteger(variants) ||
  variants < 1 ||
  variants > budget.sources
)
  throw new Error('BENCH_PARAMETERS_INVALID');
const root = resolve(import.meta.dirname, '..');
const temporary = await mkdtemp(join(tmpdir(), 'ow-platform-bench-'));
const snapshot = join(temporary, 'project');
const runId = randomUUID();
const destination = resolve(
  values.output ?? join(tmpdir(), 'omniweaver-bench-' + runId + '.json'),
);
const prefix = 'ow-bench-' + runId;
const hostImage = prefix + ':host';
const guestImage = prefix + ':guest';
const names = {
  server: prefix + '-server',
  db: prefix + '-db',
  upstream: prefix + '-upstream',
};
const token = randomUUID() + randomUUID();
const abort = new AbortController();
const cancel = () => abort.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
const exec = promisify(execFile);
const owned: string[] = [];
let imageBuilt = false,
  guestBuilt = false,
  networkCreated = false;
let hostProcess: ReturnType<typeof spawn> | undefined;
let stage = 'snapshot';
const report: Record<string, unknown> = {
  version: 2,
  runId,
  status: 'RUNNING',
  profile,
  startedAt: new Date().toISOString(),
  budget,
  builder: values['legacy-builder'] ? 'legacy-local-cache' : 'default',
  workload: {
    sources: budget.sources,
    periodSeconds: budget.periodSeconds,
    seconds,
    variants,
    items: 20,
    bodyBytes: 4096,
    changedFraction: 0.05,
    payloadKind: 'deterministic-hex',
  },
  correctness: 'NOT_RUN',
  capacityVerdict: 'NOT_RUN',
  history: {
    mode: historyMode,
    target: historyTarget,
    evidence: 'synthetic-retained-data',
  },
};
async function publish() {
  const staging = destination + '.' + runId + '.tmp';
  await writeFile(staging, JSON.stringify(report, null, 2) + '\n', {
    mode: 0o600,
  });
  await rename(staging, destination);
}
async function phase(next: string) {
  stage = next;
  report.stage = next;
  await publish();
  console.log('Benchmark phase: ' + next);
}
async function command(args: string[], cleanup = false) {
  try {
    return (
      await exec('docker', args, {
        signal: cleanup ? undefined : abort.signal,
        maxBuffer: 16 * MiB,
        timeout: 900_000,
        ...(args[0] === 'build' && values['legacy-builder']
          ? { env: { ...process.env, DOCKER_BUILDKIT: '0' } }
          : {}),
      })
    ).stdout.trim();
  } catch (error) {
    if (!cleanup && args[0] === 'build') {
      const stderr = String((error as { stderr?: unknown }).stderr ?? '');
      const patterns: Array<[RegExp, string]> = [
        [/npm (?:error|ERR!)/i, 'BENCH_DEPENDENCY_INSTALL_FAILED'],
        [
          /failed to read dockerfile|no such file or directory|failed to calculate checksum/i,
          'BENCH_BUILD_CONTEXT_FAILED',
        ],
        [
          /failed to resolve source metadata|failed to authorize|TLS|x509|network|dial tcp|registry/i,
          'BENCH_IMAGE_FETCH_FAILED',
        ],
        [
          /invalid (?:tag|reference)|invalid argument|unknown flag/i,
          'BENCH_BUILD_ARGUMENT_FAILED',
        ],
        [
          /failed to list workers|paused|cannot connect|connection refused/i,
          'BENCH_BUILDER_UNAVAILABLE',
        ],
      ];
      throw new Error(
        patterns.find(([pattern]) => pattern.test(stderr))?.[1] ??
          'BENCH_IMAGE_BUILD_FAILED',
      );
    }
    throw error;
  }
}
const sleep = async (ms: number) => {
  abort.signal.throwIfAborted();
  await new Promise((resolve) => setTimeout(resolve, ms));
  abort.signal.throwIfAborted();
};
async function until(test: () => Promise<boolean>, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await test()) return;
    await sleep(250);
  } while (Date.now() < deadline);
  throw new Error('BENCH_WAIT_TIMEOUT');
}
async function port(container: string, number: number) {
  const mapping = await command(['port', container, String(number) + '/tcp']);
  if (!/^127\.0\.0\.1:\d+$/.test(mapping))
    throw new Error('BENCH_PORT_INVALID');
  return 'http://' + mapping;
}
async function copySnapshot() {
  await mkdir(snapshot);
  for (const path of [
    'Dockerfile',
    'LICENSE',
    '.dockerignore',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'packages',
    'apps',
    'scripts',
    'skills',
    'docs',
  ]) {
    await cp(join(root, path), join(snapshot, path), {
      recursive: true,
      filter: (source) => isBenchmarkSourcePath(relative(root, source)),
    });
  }
  const files: Record<string, string> = {};
  async function walk(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile())
        files[relative(snapshot, file)] = createHash('sha256')
          .update(await readFile(file))
          .digest('hex');
      else throw new Error('BENCH_SNAPSHOT_LINK_UNSUPPORTED');
    }
  }
  await walk(snapshot);
  report.source = {
    digest: snapshotDigest(files),
    files,
    lock: files['package-lock.json'],
    node: process.version,
  };
}
async function request<T>(
  origin: string,
  path: string,
  method = 'GET',
  value?: unknown,
): Promise<T> {
  const response = await fetch(origin + path, {
    method,
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
    },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]),
  });
  if (!response.ok) {
    report.requestFailure = {
      path: path
        .split('?')[0]
        .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, ':id'),
      method,
      status: response.status,
    };
    await response.body?.cancel();
    throw new Error('BENCH_HTTP_' + response.status);
  }
  return response.json() as Promise<T>;
}
try {
  await publish();
  await copySnapshot();
  const otherContainers = (await command(['ps', '-q']))
    .split('\n')
    .filter(Boolean);
  // Never read/persist complete daemon info: it can include host paths/proxies.
  const info = JSON.parse(
    await command([
      'info',
      '--format',
      '{"NCPU":{{.NCPU}},"MemTotal":{{.MemTotal}},"ServerVersion":{{json .ServerVersion}},"Architecture":{{json .Architecture}}}',
    ]),
  ) as {
    NCPU: number;
    MemTotal: number;
    ServerVersion: string;
    Architecture: string;
  };
  report.environment = {
    otherRunningContainers: otherContainers.length,
    sharedHost: Boolean(otherContainers.length),
    cpus: info.NCPU,
    memoryBytes: info.MemTotal,
    dockerVersion: info.ServerVersion,
    architecture: info.Architecture,
  };
  if (
    profile !== 'smoke' &&
    otherContainers.length &&
    !values['allow-shared-host']
  )
    throw new Error('BENCH_REQUIRES_DEDICATED_HOST');
  if (
    info.NCPU < budget.serverCpus + budget.dbCpus ||
    info.MemTotal < (budget.serverMiB + budget.dbMiB) * MiB
  )
    throw new Error('BENCH_HOST_TOO_SMALL');
  await phase('build');
  imageBuilt = true;
  await command([
    'build',
    '--build-arg',
    'INSTALL_OBSCURA=false',
    '--build-arg',
    'INSTALL_CHROME=false',
    '-t',
    hostImage,
    snapshot,
  ]);
  guestBuilt = true;
  await command([
    'build',
    '-f',
    join(snapshot, 'packages/runtime/Dockerfile'),
    '-t',
    guestImage,
    join(snapshot, 'packages/runtime'),
  ]);
  const archive = join(temporary, 'guest.tar');
  await command(['image', 'save', '-o', archive, guestImage]);
  report.images = {
    host: await command(['image', 'inspect', hostImage, '--format', '{{.Id}}']),
    guest: await command([
      'image',
      'inspect',
      guestImage,
      '--format',
      '{{.Id}}',
    ]),
  };
  await phase('launch');
  networkCreated = true;
  await command(['network', 'create', '--internal', prefix]);
  for (const [key, args] of [
    [
      'db',
      [
        '--network-alias=db',
        '--memory=' + budget.dbMiB + 'm',
        '--memory-swap=' + budget.dbMiB + 'm',
        '--cpus=' + budget.dbCpus,
        '-e',
        'POSTGRES_USER=bench',
        '-e',
        'POSTGRES_PASSWORD=fixture-only-benchmark',
        '-e',
        'POSTGRES_DB=bench',
        'postgres:17-bookworm',
        '-c',
        'shared_buffers=64MB',
        '-c',
        'work_mem=1MB',
        '-c',
        'max_connections=16',
        '-c',
        'jit=off',
      ],
    ],
    [
      'upstream',
      [
        '--network-alias=fixture',
        '-p',
        '127.0.0.1::3001',
        '-e',
        'BENCH_SOURCES=' + budget.sources,
        '--entrypoint=node',
        hostImage,
        'scripts/bench-platform-upstream.ts',
      ],
    ],
    [
      'server',
      [
        '--privileged',
        '--cgroupns=private',
        '--init',
        '--memory=' + budget.serverMiB + 'm',
        '--memory-swap=' + budget.serverMiB + 'm',
        '--cpus=' + budget.serverCpus,
        '-v',
        '/var/lib/docker',
        '-v',
        '/app/data/runtime',
        '-e',
        'RUNTIME_IMAGE=' + guestImage,
        '-p',
        '127.0.0.1::3000',
        '-p',
        '127.0.0.1::3002',
        '--entrypoint=sh',
        hostImage,
        'packages/runtime/src/host-daemon.sh',
      ],
    ],
  ] as const) {
    // Register before creation: losing the acknowledgement must not leak it.
    owned.push(names[key]);
    await command([
      'run',
      '-d',
      '--name',
      names[key],
      '--network',
      prefix,
      ...args,
    ]);
  }
  await until(async () => {
    try {
      await command(['exec', names.db, 'pg_isready', '-U', 'bench']);
      return true;
    } catch {
      return false;
    }
  }, 60_000);
  await until(async () => {
    try {
      await command([
        'exec',
        names.server,
        'docker',
        'info',
        '--format',
        '{{.ServerVersion}}',
      ]);
      return true;
    } catch {
      return false;
    }
  }, 90_000);
  await command(['cp', archive, names.server + ':/guest.tar']);
  await command(['exec', names.server, 'docker', 'load', '-i', '/guest.tar']);
  // The transfer archive is harness setup, not platform resident data.
  await command(['exec', names.server, 'rm', '/guest.tar']);
  await phase('isolation-preflight');
  try {
    report.isolation = JSON.parse(await command([
      'exec', names.server, 'node', 'scripts/bench-platform-isolation.ts',
      guestImage, String(budget.serverMiB * MiB), String(budget.serverCpus),
    ]));
  } catch (error) {
    const failure = error as {
      stderr?: unknown;
      stdout?: unknown;
      code?: unknown;
      name?: unknown;
    };
    const text =
      String(failure.stderr ?? '') + '\n' + String(failure.stdout ?? '');
    report.isolation = {
      exitCode: typeof failure.code === 'number' ? failure.code : null,
      errorClass: failure.name === 'AbortError' ? 'aborted' : 'command',
      errorHints: [
        ...new Set(
          text
            .toLowerCase()
            .match(
              /cgroup|mount|permission|operation not permitted|whiteout|read-only|systemd|shim|seccomp|not found|exec format|memory|runtime|image|pull access denied|client version|too new|too old|unsupported|unknown flag/g,
            ) ?? [],
        ),
      ],
    };
    throw new Error('BENCH_ISOLATION_PREFLIGHT_FAILED');
  }
  const configuration = join(temporary, 'config.json');
  await writeFile(
    configuration,
    JSON.stringify({
      token,
      databaseUrl: 'postgresql://bench:fixture-only-benchmark@db:5432/bench',
      sources: budget.sources,
      items: 20,
      bodyBytes: 4096,
      periodSeconds: budget.periodSeconds,
      history: historyTarget,
      resourceBudget: {memoryBytes:budget.serverMiB * MiB,cpuCount:budget.serverCpus},
    }),
    { mode: 0o600 },
  );
  await command(['cp', configuration, names.server + ':/bench-config.json']);
  hostProcess = spawn(
    'docker',
    ['exec', names.server, 'node', 'scripts/bench-platform-host.ts'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  hostProcess.stdout?.resume();
  hostProcess.stderr?.resume();
  const origin = await port(names.server, 3000),
    control = await port(names.server, 3002),
    upstream = await port(names.upstream, 3001);
  await until(async () => {
    try {
      return (
        await fetch(origin + '/health', { signal: AbortSignal.timeout(1000) })
      ).ok;
    } catch {
      return false;
    }
  }, 120_000);
  report.runtime = await request(control, '/environment');
  report.databaseImage = await command([
    'inspect',
    names.db,
    '--format',
    '{{.Image}}',
  ]);
  const fixtureIp = await command([
    'inspect',
    names.upstream,
    '--format',
    '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
  ]);
  await request(origin, '/api/settings/private-network-allowlist', 'PUT', {
    rules: [fixtureIp],
  });
  await phase('setup');
  const sources: string[] = [];
  for (let index = 0; index < budget.sources; index++) {
    const source = await request<{ id: string }>(
      origin,
      '/api/sources',
      'POST',
      {
        name: 'Benchmark ' + String(index).padStart(6, '0'),
        type: 'custom',
        contentKind: 'record',
        enabled: false,
        intervalSeconds: budget.periodSeconds,
        scheduleGroup: 'benchmark-' + (index % 100),
        url: 'http://fixture:3001/feeds/' + index,
        code: benchmarkCollector(index % variants),
      },
    );
    sources.push(source.id);
  }
  const seeded = await request<{ seeded: number }>(control, '/seed', 'POST');
  if (seeded.seeded !== budget.sources * 20)
    throw new Error('BENCH_SEED_INVALID');
  await request(origin, '/api/tables', 'POST', {
    definition: {
      id: 'bench_results',
      title: 'Benchmark complete outputs',
      schema: {
        type: 'object',
        properties: {
          itemId: { type: 'string' },
          sourceId: { type: 'string' },
          hash: { type: 'string' },
          bytes: { type: 'integer' },
        },
        required: ['itemId', 'sourceId', 'hash', 'bytes'],
        additionalProperties: false,
      },
    },
  });
  const workflows = Math.min(100, Math.ceil(sources.length / 10));
  const workflowIds: string[] = [];
  const workflowDefinitions: ReturnType<typeof benchmarkWorkflow>[] = [];
  for (let index = 0; index < workflows; index++) {
    const definition = benchmarkWorkflow(
      sources.slice(index * 10, index * 10 + 10),
      historyMode === 'current' ? 0 : 20 * 1024,
    );
    if (historyMode !== 'current') definition.enabled = false;
    const saved = await request<{ taskId: string }>(
      origin,
      '/api/tasks',
      'POST',
      {
        definition,
      },
    );
    workflowIds.push(saved.taskId);
    workflowDefinitions.push(definition);
  }
  if (historyMode !== 'current') {
    await phase('history');
    await request(origin, '/api/tables', 'POST', {
      definition: {
        id: 'bench_history',
        title: 'Retained benchmark history',
        schema: {
          type: 'object',
          properties: {
            ordinal: { type: 'integer' },
            text: { type: 'string' },
          },
          required: ['ordinal', 'text'],
          additionalProperties: false,
        },
      },
    });
    const selected = await request<{ ids: string[] }>(
      control,
      '/template-inputs',
    );
    const template = await request<{ runId: string }>(
      origin,
      '/api/tasks/' + workflowIds[0] + '/run',
      'POST',
      {
        revision: 1,
        requestId: randomUUID(),
        input: selected.ids.map(itemId=>({itemId})),
      },
    );
    await until(async () => {
      const result = await request<{ run: { status: string } }>(
        origin,
        '/api/task-runs/' + template.runId,
      );
      if (result.run.status === 'running') return false;
      if (result.run.status !== 'succeeded')
        throw new Error('BENCH_HISTORY_TEMPLATE_FAILED');
      return true;
    }, 120_000);
    await request(control, '/history', 'POST', {
      templateRunId: template.runId,
    });
    await until(async () => {
      const state = await request<{
        status: string;
        progress: unknown;
        result?: unknown;
        error?: string;
        sqlState?: string;
      }>(control, '/history');
      if (state.status === 'failed') {
        report.historyFailure = {
          progress: state.progress,
          error: state.error,
          sqlState: state.sqlState,
        };
        throw new Error('BENCH_HISTORY_SEED_FAILED');
      }
      report.historyProgress = state.progress;
      if (state.status === 'done') {
        report.history = {
          mode: historyMode,
          target: historyTarget,
          result: state.result,
          evidence: 'synthetic-retained-data',
        };
        return true;
      }
      return false;
    }, 1_800_000);
    for (let index = 0; index < workflowIds.length; index++)
      await request(origin, '/api/tasks/' + workflowIds[index], 'PUT', {
        revision: 1,
        definition: { ...workflowDefinitions[index], enabled: true },
      });
  }
  await phase('measure');
  const latencies: Record<string, number[]> = {};
  const endpoint = process.env.DOCKER_CONTEXT
    ? await command([
        'context',
        'inspect',
        process.env.DOCKER_CONTEXT,
        '--format',
        '{{.Endpoints.docker.Host}}',
      ])
    : (process.env.DOCKER_HOST ??
      (await command([
        'context',
        'inspect',
        '--format',
        '{{.Endpoints.docker.Host}}',
      ])));
  const metrics = createDockerMetricsReader(endpoint, abort.signal);
  const resourceSamples: PlatformSample[] = [];
  async function sampleResources(phase: PlatformSample['phase']) {
    const value = await metrics.sample(names.server, names.db, phase);
    if (
      value.server.memoryLimitBytes !== budget.serverMiB * MiB ||
      value.database.memoryLimitBytes !== budget.dbMiB * MiB
    )
      throw new Error('BENCH_STATS_OWNER_MISMATCH');
    resourceSamples.push(value);
  }
  async function databaseOomKills() {
    const text = await command([
      'exec',
      names.db,
      'cat',
      '/sys/fs/cgroup/memory.events',
    ]);
    const found = /^oom_kill (\d+)$/m.exec(text);
    if (!found) throw new Error('BENCH_STATS_CGROUP_UNSUPPORTED');
    return Number(found[1]);
  }
  const dbOomBefore = await databaseOomKills();
  await sleep(1500);
  const dbStatsBefore = await request<Record<string, string | null>>(
    control,
    '/database-stats',
  );
  const started = await request<{ start: number }>(control, '/start', 'POST');
  await sampleResources('measure');
  const deadline = started.start + seconds * 1000;
  const probeFailures: Record<
    string,
    Array<{ status: number | null; elapsedMs: number }>
  > = {};
  const paths = [
    '/api/sources/catalog',
    '/api/tasks',
    '/api/tables/bench_results/rows?limit=20',
    ...(historyMode === 'current'
      ? []
      : [
          '/api/tables/bench_history/rows?sortField=ordinal&sortDirection=desc&limit=20',
        ]),
  ];
  async function probe(path: string) {
    const begin = performance.now();
    let status: number | null = null;
    try {
      const response = await fetch(origin + path, {
        headers: { authorization: 'Bearer ' + token },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
      });
      status = response.status;
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      if (!reader) throw new Error('BENCH_PROBE_BODY_MISSING');
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > 8 * MiB) {
          await reader.cancel();
          throw new Error('BENCH_PROBE_BODY_LIMIT');
        }
        chunks.push(part.value);
      }
      if (!response.ok) throw new Error('BENCH_PROBE_HTTP');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        sources?: unknown[];
        items?: Array<{ value?: { ordinal?: number } }>;
      };
      if (
        path.includes('/sources/catalog')
          ? !Array.isArray(body.sources) ||
            body.sources.length !== budget.sources
          : !Array.isArray(body.items)
      )
        throw new Error('BENCH_PROBE_SHAPE');
      if (
        path.includes('/bench_history/') &&
        body.items?.[0]?.value?.ordinal !== historyTarget.rows - 1
      )
        throw new Error('BENCH_PROBE_SORT');
      (latencies[path] ??= []).push(performance.now() - begin);
    } catch {
      (probeFailures[path] ??= []).push({
        status,
        elapsedMs: performance.now() - begin,
      });
    }
  }
  while (Date.now() < deadline) {
    for (const path of paths) await probe(path);
    await sampleResources('measure');
    await sleep(1000);
  }
  const measured = await request<{
    samples: Array<{
      at: number;
      memory: number;
      fileCache: number;
      cpuUsec: number;
      oomKills: number;
    }>;
  }>(control, '/drain', 'POST');
  await sampleResources('measure');
  const measurementResources = summarizePlatformMetrics(resourceSamples);
  await phase('drain');
  await until(async () => {
    const state = await request<{
      collections: number;
      workflows: number;
      backlog: number;
    }>(control, '/state');
    await sampleResources('drain');
    return (
      state.collections === 0 && state.workflows === 0 && state.backlog === 0
    );
  }, 120_000);
  const dbOomAfter = await databaseOomKills();
  if (dbOomAfter !== dbOomBefore) throw new Error('BENCH_DATABASE_OOM');
  // PostgreSQL flushes backend statistics asynchronously; include this quiet
  // interval in the settled resource window rather than pretending exact I/O.
  await sleep(1500);
  const dbStatsAfter = await request<Record<string, string | null>>(
    control,
    '/database-stats',
  );
  await sampleResources('drain');
  if (
    dbStatsBefore.database_reset !== dbStatsAfter.database_reset ||
    dbStatsBefore.wal_reset !== dbStatsAfter.wal_reset
  )
    throw new Error('BENCH_DATABASE_STATS_RESET');
  const databaseDelta: Record<string, number> = {};
  for (const key of [
    'blks_read',
    'blks_hit',
    'temp_bytes',
    'temp_files',
    'tup_inserted',
    'tup_updated',
    'tup_deleted',
    'wal_bytes',
  ]) {
    const before = Number(dbStatsBefore[key]),
      after = Number(dbStatsAfter[key]);
    if (
      dbStatsBefore[key] === null ||
      dbStatsAfter[key] === null ||
      !Number.isSafeInteger(before) ||
      !Number.isSafeInteger(after) ||
      after < before
    )
      throw new Error('BENCH_DATABASE_STATS_INCOMPLETE');
    databaseDelta[key] = after - before;
  }
  report.resources = {
    measurement: measurementResources,
    includingDrain: summarizePlatformMetrics(resourceSamples),
    databaseOomKills: dbOomAfter - dbOomBefore,
    components: ['server-budget-with-daemon-and-guests', 'database-cgroup'],
    coverage: {
      guestContainment: 'VERIFIED_BY_ACTIVE_PREFLIGHT',
      budgetCoverage: 'VERIFIED_FOR_TESTED_STACK',
      wholePlatformTotals: null,
      note: 'Managed server namespace budget root includes its host leaf and guest descendants; UI/client, optional services and outer OS remain outside this tested stack.',
    },
    excluded: [
      'upstream-fixture',
      'client-driver',
      'outer-docker-daemon-and-os',
    ],
    samples: resourceSamples,
    databaseStatistics: {
      before: dbStatsBefore.observed_at,
      after: dbStatsAfter.observed_at,
      delta: databaseDelta,
      coverage:
        'asynchronous PostgreSQL statistics; WAL is for the owned cluster, block I/O is a separate OS counter',
    },
  };
  const counts = await request<{ counts: Record<string, number> }>(
    upstream,
    '/counts',
  );
  await phase('verify');
  let after: string | null = null,
    checked = 0,
    checkedResults = 0;
  let failed: Record<string, number> = {};
  do {
    const page: {
      rows: Array<{
        name: string;
        id: string;
        source_id: string;
        external_id: string;
        content: string;
        extra: unknown;
        result: unknown;
      }>;
      next: string | null;
      failed: Record<string, number>;
      diagnostics: unknown;
    } = await request(control, '/verify' + (after ? '?after=' + after : ''));
    failed = page.failed;
    report.failureDiagnostics = page.diagnostics;
    for (const row of page.rows) {
      const index = Number(row.name.slice('Benchmark '.length)),
        item = Number(row.external_id.slice(5));
      const round = counts.counts[index] ?? 0;
      const expected = benchmarkItem(index, item, round, 4096);
      if (
        row.content !== expected.content ||
        JSON.stringify(row.extra) !== JSON.stringify(expected.extra)
      ) {
        // JSONB key order is not a data difference.
        const actual = row.extra as Record<string, number>;
        if (
          row.content !== expected.content ||
          Object.keys(actual).length !== 3 ||
          Object.entries(expected.extra).some(
            ([key, value]) => actual[key] !== value,
          )
        )
          throw new Error('BENCH_ITEM_MISMATCH');
      }
      if (item === 0 && round > 0) {
        const result = row.result as {
          itemId?: string;
          sourceId?: string;
          hash?: string;
          bytes?: number;
        } | null;
        if (
          result?.itemId !== row.id ||
          result.sourceId !== row.source_id ||
          result.hash !==
            createHash('sha256').update(expected.content).digest('hex') ||
          result.bytes !== 4096
        )
          throw new Error('BENCH_RESULT_MISMATCH');
        checkedResults++;
      } else if (row.result !== null)
        throw new Error('BENCH_UNEXPECTED_RESULT');
      checked++;
    }
    after = page.next;
  } while (after);
  report.verification = {
    checkedItems: checked,
    checkedResults,
    failed,
    sourcesRequested: Object.keys(counts.counts).length,
    collectionRequests: Object.values(counts.counts).reduce((a, b) => a + b, 0),
  };
  if (
    checked !== budget.sources * 20 ||
    checkedResults === 0 ||
    failed.collections ||
    failed.workflows ||
    failed.results !== checkedResults
  )
    throw new Error('BENCH_COMPLETION_MISMATCH');
  const first = measured.samples[0],
    last = measured.samples.at(-1);
  if (!first || !last || last.oomKills !== first.oomKills)
    throw new Error('BENCH_RESOURCE_FAILURE');
  report.correctness = 'PASS';
  report.results = {
    checkedItems: checked,
    checkedResults,
    workflows,
    completedWorkflowRuns: failed.completed,
    collectionRequests: Object.values(counts.counts).reduce((a, b) => a + b, 0),
    api: Object.fromEntries(
      paths.map((path) => [
        path,
        {
          samples:
            (latencies[path]?.length ?? 0) + (probeFailures[path]?.length ?? 0),
          successes: latencies[path]?.length ?? 0,
          failures: probeFailures[path] ?? [],
          p50Ms: percentile(latencies[path] ?? [], 0.5),
          p95Ms: percentile(latencies[path] ?? [], 0.95),
        },
      ]),
    ),
    backend: {
      peakObservedBytes: Math.max(
        ...measured.samples.map((sample) => sample.memory),
      ),
      peakWorkingSetBytes: Math.max(
        ...measured.samples.map((sample) => sample.memory - sample.fileCache),
      ),
      cpuUsec: last.cpuUsec - first.cpuUsec,
      sampleCount: measured.samples.length,
      samples: measured.samples,
    },
  };
  // Representative history, DB metrics, sustained/cold/stress cases and client UI
  // are mandatory before a capacity verdict; an ingestion smoke is not a pass.
  report.capacityVerdict = 'NOT_RUN';
  report.missingCapacityEvidence = [
    ...(historyMode === 'representative' ? [] : ['representative-history']),
    'native-and-aggregate-peak-memory-bound',
    'idle-cold-stress-cases',
    'mixed-load-and-body-distribution-matrix',
    'production-client-usable-time',
  ];
  await request(control, '/finish', 'POST');
  report.finishedAt = new Date().toISOString();
  const probeErrors = Object.values(probeFailures).reduce(
    (sum, entries) => sum + entries.length,
    0,
  );
  report.correctnessScope = 'ingestion-and-final-data';
  report.apiAvailability = probeErrors ? 'FAIL' : 'PASS';
  report.status = probeErrors ? 'FAILED' : 'FINISHED';
  if (probeErrors) {
    report.error = 'BENCH_API_PROBES_FAILED';
    report.failedStage = 'read-probes';
    process.exitCode = 1;
  }
  console.log(
    'Platform benchmark correctness passed; capacity acceptance remains NOT_RUN.',
  );
} catch (error) {
  report.correctness = ['measure', 'drain', 'verify'].includes(stage)
    ? 'FAIL'
    : 'NOT_RUN';
  report.failedStage = stage;
  report.status = 'FAILED';
  report.error =
    error instanceof Error && /^BENCH_[A-Z0-9_]+$/.test(error.message)
      ? error.message
      : 'BENCH_OPERATION_FAILED';
  process.exitCode = 1;
} finally {
  hostProcess?.kill();
  for (const name of owned.reverse())
    await command(['rm', '-f', '-v', name], true).catch(() => {});
  if (networkCreated)
    await command(['network', 'rm', prefix], true).catch(() => {});
  if (imageBuilt)
    await command(['image', 'rm', hostImage], true).catch(() => {});
  if (guestBuilt)
    await command(['image', 'rm', guestImage], true).catch(() => {});
  if (report.source) {
    const archive =
      destination.replace(/\.json$/, '') + '.' + runId + '.source.tar.gz';
    try {
      await writeFile(archive, '', { mode: 0o600, flag: 'wx' });
      await exec('tar', ['-czf', archive, '-C', snapshot, '.'], {
        maxBuffer: MiB,
      });
      report.sourceArchive = {
        file: basename(archive),
        sha256: createHash('sha256')
          .update(await readFile(archive))
          .digest('hex'),
      };
    } catch {
      report.artifactError = 'BENCH_SOURCE_ARCHIVE_FAILED';
      report.status = 'FAILED';
      process.exitCode = 1;
    }
  }
  await publish();
  await writeFile(
    destination.replace(/\.json$/, '') + '.' + runId + '.json',
    JSON.stringify(report, null, 2) + '\n',
    { mode: 0o600, flag: 'wx' },
  );
  console.log('Benchmark report saved as ' + basename(destination));
  await rm(temporary, { recursive: true, force: true });
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
}
