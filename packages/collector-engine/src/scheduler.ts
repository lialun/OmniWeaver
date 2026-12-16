import { CollectionError } from './contracts.ts';
import type { CollectorEngine } from './runner.ts';

export function startScheduler(
  engine: Pick<CollectorEngine, 'listDue'> & {
    runSource: (id: string, signal?: AbortSignal) => Promise<unknown>;
  },
  options: {
    pollMs?: number;
    concurrency?: number;
    onError?: (error: unknown) => void;
    /** Called after a failed scheduled run; drained on stop, without retrying the run. */
    onRunFinished?: (sourceId: string) => void | Promise<void>;
    /** Optional shared execution service. Defaults to engine.runSource. */
    runSource?: (id: string, signal?: AbortSignal) => Promise<unknown>;
  } = {},
) {
  const concurrency = options.concurrency ?? 2;
  const controller = new AbortController();
  const active = new Set<Promise<unknown>>();
  let polling: Promise<void> | undefined;
  let stopped = false;
  let refill = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const idleMs = options.pollMs ?? 1000;
  let lastCompletion = -Infinity;
  // One timer for both reconciliation and coalesced completion wakeups.
  // A new query, not a cached list of IDs, decides which groups may run.
  function schedule() {
    if (stopped || polling || active.size >= concurrency) return;
    clearTimeout(timer);
    const recentlyBusy = performance.now() - lastCompletion < idleMs;
    timer = setTimeout(
      tick,
      refill ? 0 : recentlyBusy ? Math.min(1000, idleMs) : idleMs,
    );
  }
  async function poll() {
    try {
      const free = concurrency - active.size;
      const ids = await engine.listDue(free);
      for (const id of ids) {
        if (stopped || active.size >= concurrency) break;
        let committed = false;
        const task = (options.runSource ?? engine.runSource.bind(engine))(
          id,
          controller.signal,
        )
          .then((run) => {
            const status = (run as { status?: string } | undefined)?.status;
            committed = status === 'failed' || status === 'succeeded';
            if (status !== 'failed' || !options.onRunFinished) return;
            return Promise.resolve(options.onRunFinished(id)).catch((error) =>
              options.onError?.(error),
            );
          })
          .catch((error) => {
            if (!(
              error instanceof CollectionError &&
              ['SOURCE_BUSY', 'EXECUTION_LIMIT'].includes(error.code)
            ))
              options.onError?.(error);
          })
          .finally(() => {
            active.delete(task);
            if (committed) {
              lastCompletion = performance.now();
              // A short page can reflect a tighter live memory allowance,
              // other users of the pool or a locked group. Recheck after
              // release. No completion means no immediate retry.
              refill = true;
            }
            if (refill || !timer) schedule();
          });
        active.add(task);
      }
    } catch (error) {
      options.onError?.(error);
    }
  }
  function tick() {
    timer = undefined;
    if (stopped || polling || active.size >= concurrency) return;
    refill = false;
    polling = poll().finally(() => {
      polling = undefined;
      schedule();
    });
  }
  tick();
  return {
    async stop(cancelActive = true) {
      stopped = true;
      clearTimeout(timer);
      if (cancelActive) controller.abort();
      await polling;
      await Promise.allSettled([...active]);
    },
  };
}
