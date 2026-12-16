import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeContainerMetrics,
  summarizePlatformMetrics,
  type ContainerMetrics,
  type PlatformSample,
} from '../../../scripts/bench-platform-metrics.ts';

const container = (
  memoryBytes: number,
  cpuNanoseconds = 0,
): ContainerMetrics => ({
  readAt: 0,
  memoryBytes,
  inactiveFileBytes: 0,
  memoryLimitBytes: 2048,
  cpuNanoseconds,
  throttledNanoseconds: 0,
  blockReadBytes: null,
  blockWriteBytes: null,
});
const sample = (at: number, a: number, b: number, cpu = 0): PlatformSample => ({
  at,
  phase: 'measure',
  pairSkewMs: 0,
  server: container(a, cpu),
  database: container(b, cpu),
});

test('aggregate peak uses paired observations and retains database CPU and unknown I/O', () => {
  const a = sample(1000, 100, 900),
    b = sample(2000, 800, 200, 30000);
  a.server.inactiveFileBytes = 20;
  a.database.inactiveFileBytes = 100;
  b.server.inactiveFileBytes = 100;
  b.database.inactiveFileBytes = 40;
  const result = summarizePlatformMetrics([a, b]);
  assert.equal(result.peakObservedBytes, 1000); // Not 800 + 900 from different times.
  assert.equal(result.peakWorkingSetBytes, 880);
  assert.equal(result.cpuUsec, 60);
  assert.equal(result.components.length, 2);
  assert.equal(result.components[1].cpuUsec, 30);
  assert.equal(result.components[1].blockReadBytes, null);
});

test('resource summaries reject counter resets and limit changes instead of claiming improvement', () => {
  const points = [
    sample(1000, 1, 1, 100),
    sample(2000, 1, 1, 0),
    sample(3000, 1, 1, 200),
  ];
  assert.throws(
    () => summarizePlatformMetrics(points),
    /BENCH_STATS_COUNTER_RESET/,
  );
  points[1] = sample(2000, 1, 1, 150);
  points[1].database.memoryLimitBytes = 4096;
  assert.throws(
    () => summarizePlatformMetrics(points),
    /BENCH_STATS_SCOPE_CHANGED/,
  );
});

test('Docker counter decoding distinguishes file cache and missing values without retaining host metadata', () => {
  const input = {
    read: '2026-12-07T00:00:00.000Z',
    name: 'private-name',
    pids_stats: { current: 100 },
    memory_stats: { usage: 1000, limit: 2048, stats: { inactive_file: 400 } },
    cpu_stats: {
      cpu_usage: { total_usage: 1234000 },
      throttling_data: { throttled_time: 2000 },
    },
    blkio_stats: {},
  };
  const result = decodeContainerMetrics(input);
  assert.equal(result.memoryBytes - result.inactiveFileBytes, 600);
  assert.equal(result.cpuNanoseconds, 1234000);
  assert.equal(result.blockWriteBytes, null);
  assert.equal(JSON.stringify(result).includes('private-name'), false);
  assert.throws(
    () => decodeContainerMetrics({ ...input, memory_stats: {} }),
    /BENCH_STATS_INCOMPLETE/,
  );
  assert.throws(
    () => decodeContainerMetrics({ ...input, cpu_stats: {} }),
    /BENCH_STATS_INCOMPLETE/,
  );
});
