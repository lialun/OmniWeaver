import { CollectionError } from './contracts.ts';
import type { CollectorEngine } from './runner.ts';

export function startScheduler(
  engine: Pick<CollectorEngine, 'listDue' | 'runSource'>,
  options: {
    pollMs?: number;
    concurrency?: number;
    onError?: (error: unknown) => void;
    /** Called after a scheduled run finishes; a failed run is not retried here. */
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
  async function poll() {
    try {
      const ids = await engine.listDue(concurrency - active.size);
      for (const id of ids) {
        if (stopped) break;
        const task = (options.runSource ?? engine.runSource.bind(engine))(
          id,
          controller.signal,
        )
          .then((run) => {
            if ((run as { status?: string }).status !== 'failed' || !options.onRunFinished) return;
            void Promise.resolve(options.onRunFinished(id)).catch((error) =>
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
          .finally(() => active.delete(task));
        active.add(task);
      }
    } catch (error) {
      options.onError?.(error);
    }
  }
  function tick() {
    if (stopped || polling || active.size >= concurrency) return;
    polling = poll().finally(() => {
      polling = undefined;
    });
  }
  const timer = setInterval(tick, options.pollMs ?? 1000);
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      controller.abort();
      await polling;
      await Promise.allSettled([...active]);
    },
  };
}
