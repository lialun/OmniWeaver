import { request } from 'node:http';

export type ContainerMetrics = {
  readAt: number;
  memoryBytes: number;
  inactiveFileBytes: number;
  memoryLimitBytes: number;
  cpuNanoseconds: number;
  throttledNanoseconds: number;
  blockReadBytes: number | null;
  blockWriteBytes: number | null;
};
export type PlatformSample = {
  at: number;
  phase: 'measure' | 'drain';
  pairSkewMs: number;
  server: ContainerMetrics;
  database: ContainerMetrics;
};

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('BENCH_STATS_INCOMPLETE');
  return value as Record<string, unknown>;
}
function counter(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('BENCH_STATS_INCOMPLETE');
  return value;
}

/** Pick numeric counters only; daemon stats can contain host paths and PIDs. */
export function decodeContainerMetrics(input: unknown): ContainerMetrics {
  const root = record(input),
    memory = record(root.memory_stats),
    stats = record(memory.stats);
  const cpu = record(root.cpu_stats),
    usage = record(cpu.cpu_usage),
    throttling = record(cpu.throttling_data);
  const readAt = typeof root.read === 'string' ? Date.parse(root.read) : NaN;
  if (!Number.isFinite(readAt)) throw new Error('BENCH_STATS_INCOMPLETE');
  const memoryBytes = counter(memory.usage),
    inactiveFileBytes = counter(
      stats.total_inactive_file ?? stats.inactive_file,
    );
  if (inactiveFileBytes > memoryBytes)
    throw new Error('BENCH_STATS_INCOMPLETE');
  const block = record(root.blkio_stats).io_service_bytes_recursive;
  let blockReadBytes: number | null = null,
    blockWriteBytes: number | null = null;
  if (Array.isArray(block) && block.length) {
    blockReadBytes = 0;
    blockWriteBytes = 0;
    for (const entry of block) {
      const operation = record(entry);
      if (operation.op === 'Read') blockReadBytes += counter(operation.value);
      if (operation.op === 'Write') blockWriteBytes += counter(operation.value);
    }
  }
  return {
    readAt,
    memoryBytes,
    inactiveFileBytes,
    memoryLimitBytes: counter(memory.limit),
    cpuNanoseconds: counter(usage.total_usage),
    throttledNanoseconds: counter(throttling.throttled_time),
    blockReadBytes,
    blockWriteBytes,
  };
}

/** Uses the selected local Docker endpoint, never a guest capability/socket. */
export function createDockerMetricsReader(
  endpoint: string,
  signal: AbortSignal,
) {
  const url = new URL(endpoint);
  if (url.protocol !== 'unix:' || !url.pathname)
    throw new Error('BENCH_STATS_TRANSPORT_UNSUPPORTED');
  const socketPath = decodeURIComponent(url.pathname);
  function read(name: string): Promise<ContainerMetrics> {
    if (!/^ow-bench-[0-9a-f-]+-(server|db)$/.test(name))
      throw new Error('BENCH_STATS_OWNER_INVALID');
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path: `/containers/${name}/stats?stream=false&one-shot=true`,
          method: 'GET',
          signal,
          timeout: 5000,
        },
        (response) => {
          if (response.statusCode !== 200) {
            response.resume();
            reject(new Error('BENCH_STATS_UNAVAILABLE'));
            return;
          }
          let bytes = 0;
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 256 * 1024)
              response.destroy(new Error('BENCH_STATS_LIMIT'));
            else chunks.push(chunk);
          });
          response.once('error', () =>
            reject(new Error('BENCH_STATS_UNAVAILABLE')),
          );
          response.once('end', () => {
            try {
              resolve(
                decodeContainerMetrics(
                  JSON.parse(Buffer.concat(chunks).toString('utf8')),
                ),
              );
            } catch {
              reject(new Error('BENCH_STATS_INCOMPLETE'));
            }
          });
        },
      );
      req.once('timeout', () => req.destroy(new Error('BENCH_STATS_TIMEOUT')));
      req.once('error', () => reject(new Error('BENCH_STATS_UNAVAILABLE')));
      req.end();
    });
  }
  return {
    async sample(
      server: string,
      database: string,
      phase: PlatformSample['phase'],
    ): Promise<PlatformSample> {
      const [a, b] = await Promise.all([read(server), read(database)]);
      return {
        at: Date.now(),
        phase,
        server: a,
        database: b,
        pairSkewMs: Math.abs(a.readAt - b.readAt),
      };
    },
  };
}

function delta(first: number, last: number) {
  if (last < first) throw new Error('BENCH_STATS_COUNTER_RESET');
  return last - first;
}

/** Sum sampled component pairs; this does not prove complete platform coverage. */
export function summarizePlatformMetrics(samples: PlatformSample[]) {
  const first = samples[0],
    last = samples.at(-1);
  if (samples.length < 2 || !first || !last || last.at <= first.at)
    throw new Error('BENCH_STATS_WINDOW_INVALID');
  const components = (['server', 'database'] as const).map((name) => {
    const a = first[name],
      b = last[name];
    for (let index = 1; index < samples.length; index++) {
      const previous = samples[index - 1][name],
        current = samples[index][name];
      if (
        samples[index].at < samples[index - 1].at ||
        current.memoryLimitBytes !== previous.memoryLimitBytes
      )
        throw new Error('BENCH_STATS_SCOPE_CHANGED');
      delta(previous.cpuNanoseconds, current.cpuNanoseconds);
      delta(previous.throttledNanoseconds, current.throttledNanoseconds);
    }
    return {
      name,
      cpuUsec: delta(a.cpuNanoseconds, b.cpuNanoseconds) / 1000,
      throttledUsec:
        delta(a.throttledNanoseconds, b.throttledNanoseconds) / 1000,
      blockReadBytes:
        samples.some((s) => s[name].blockReadBytes === null) ||
        a.blockReadBytes === null ||
        b.blockReadBytes === null
          ? null
          : delta(a.blockReadBytes, b.blockReadBytes),
      blockWriteBytes:
        samples.some((s) => s[name].blockWriteBytes === null) ||
        a.blockWriteBytes === null ||
        b.blockWriteBytes === null
          ? null
          : delta(a.blockWriteBytes, b.blockWriteBytes),
    };
  });
  return {
    samples: samples.length,
    windowMs: last.at - first.at,
    peakObservedBytes: Math.max(
      ...samples.map((s) => s.server.memoryBytes + s.database.memoryBytes),
    ),
    peakWorkingSetBytes: Math.max(
      ...samples.map(
        (s) =>
          s.server.memoryBytes -
          s.server.inactiveFileBytes +
          s.database.memoryBytes -
          s.database.inactiveFileBytes,
      ),
    ),
    maxPairSkewMs: Math.max(...samples.map((s) => s.pairSkewMs)),
    cpuUsec: components.reduce((sum, c) => sum + c.cpuUsec, 0),
    components,
  };
}
