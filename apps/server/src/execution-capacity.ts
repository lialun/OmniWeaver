import { availableParallelism, totalmem } from 'node:os';
import {
  compilerLimits,
  executionMemory,
  type ExecutionMemory,
} from '@omniweaver/runtime';
import { MAX_SOURCE_RUNS } from './source/service.ts';

const MiB = 1024 * 1024;
// Admission is a pacing heuristic. The container limits remain authoritative.
// Keep one slot per independent dependency path so a waiting model cannot
// occupy the only slot used to convert its own response or authorize a request.
export function executionPlan(
  standard: boolean,
  compact: boolean,
  bytes: number,
  cpus: number,
) {
  const slots = Math.max(1, Math.floor(bytes / (256 * MiB)));
  const collections =
    standard || compact
      ? 1
      : Math.min(
          MAX_SOURCE_RUNS,
          Math.max(1, Math.floor(slots / 2)),
          Math.max(1, 2 * cpus),
        );
  const workflows =
    standard || compact
      ? 1
      : Math.min(4, Math.max(1, Math.floor(slots / 4)), cpus);
  return {
    backend: standard ? 'node-process' : 'node-gvisor',
    collections,
    workflows,
    modelAdapters: standard || compact ? 1 : 2,
    authEvents: 1,
    authComputations: 1,
    compilerProcesses: compilerLimits.maxConcurrent,
  };
}
export function collectionAllowance(
  capacity: number,
  memory: ExecutionMemory | null,
) {
  if (!memory?.limitBytes) return capacity;
  // Keep progress for one source when cache pressure prevents a burst. Do
  // not consume swap or page cache estimates as a grant for more workers.
  const headroom = memory.limitBytes - memory.workingSetBytes;
  return Math.min(capacity, Math.max(1, Math.floor(headroom / (256 * MiB))));
}
export function hostPlan(standard: boolean, compact: boolean) {
  return executionPlan(
    standard,
    compact,
    process.constrainedMemory() || totalmem(),
    availableParallelism(),
  );
}
export async function scheduledAllowance(capacity: number) {
  if (capacity === 1) return 1;
  return collectionAllowance(capacity, await executionMemory());
}
