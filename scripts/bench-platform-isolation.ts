import { createNodeRuntime, readHostBudget } from '@omniweaver/runtime';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const exec = promisify(execFile);

async function verify() {
  const [image, memoryText, cpuText] = process.argv.slice(2);
  const memory = Number(memoryText),
    cpu = Number(cpuText);
  if (
    !/^ow-bench-[a-f0-9-]+:guest$/.test(image ?? '') ||
    !Number.isSafeInteger(memory) ||
    memory <= 0 ||
    !Number.isFinite(cpu) ||
    cpu <= 0
  )
    throw new Error('BENCH_BUDGET_INVALID');
  const budget = await readHostBudget();
  if (
    budget.memoryLimitBytes !== memory ||
    budget.cpuQuotaMicros === null ||
    budget.cpuQuotaMicros / budget.cpuPeriodMicros !== cpu
  )
    throw new Error('BENCH_BUDGET_MISMATCH');
  const root = await mkdtemp(join(tmpdir(), 'ow-budget-preflight-'));
  const ready = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const execution = createNodeRuntime({ root, image }).execute({
    prepared: {
      hash: 'budget-preflight',
      code: 'export default async(ctx)=>{await ctx.call("ready",[]);return 42;};',
    },
    input: {},
    contextFactory: '(input,call)=>({call})',
    capabilities: {
      ready: async () => {
        ready.resolve();
        await release.promise;
        return null;
      },
    },
    limits: { timeoutMs: 15000 },
  });
  void execution.catch(() => {});
  const env: NodeJS.ProcessEnv = { ...process.env, DOCKER_API_VERSION: '1.44' };
  delete env.DOCKER_CONTEXT;
  delete env.DOCKER_TLS_VERIFY;
  delete env.DOCKER_CERT_PATH;
  try {
    await Promise.race([
      ready.promise,
      execution.then(() => {
        throw new Error('BENCH_GUEST_EXITED');
      }),
    ]);
    const ids = (
      await exec(
        'docker',
        [
          '--host',
          'unix:///var/run/docker.sock',
          'ps',
          '-q',
          '--filter',
          'label=dynamic-runtime.artifact',
        ],
        { timeout: 5000, env },
      )
    ).stdout
      .trim()
      .split(/\s+/);
    if (ids.length !== 1 || !/^[a-f0-9]{12,64}$/.test(ids[0]))
      throw new Error('BENCH_GUEST_SCOPE');
    const state = JSON.parse(
      (
        await exec(
          'docker',
          [
            '--host',
            'unix:///var/run/docker.sock',
            'inspect',
            ids[0],
            '--format',
            '{{json .State}}',
          ],
          { timeout: 5000, env },
        )
      ).stdout,
    ) as { Pid: number };
    if (!Number.isSafeInteger(state.Pid) || state.Pid <= 0)
      throw new Error('BENCH_GUEST_PID');
    const text = await readFile(`/proc/${state.Pid}/cgroup`, 'utf8');
    const lines = text.trim().split('\n');
    const path =
      lines.length === 1 && lines[0].startsWith('0::') ? lines[0].slice(3) : '';
    if (
      !path.startsWith('/') ||
      path.includes('..') ||
      path === '/' ||
      path === '/host'
    )
      throw new Error('BENCH_GUEST_OUTSIDE_BUDGET');
    const guestMax = Number(
      (await readFile('/sys/fs/cgroup' + path + '/memory.max', 'utf8')).trim(),
    );
    if (guestMax !== 256 * 1024 * 1024) throw new Error('BENCH_GUEST_LIMIT');
    return {
      node: process.version,
      budget,
      guestContainment: 'VERIFIED',
      guestMemoryLimitBytes: guestMax,
    };
  } finally {
    release.resolve();
    try {
      if ((await execution) !== 42) throw new Error('BENCH_GUEST_RESULT');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}
try {
  console.log(JSON.stringify(await verify()));
} catch {
  process.stderr.write('BENCH_ISOLATION_FAILED\n');
  process.exitCode = 1;
}
