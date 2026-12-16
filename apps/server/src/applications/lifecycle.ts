import type { Automation } from './automation.ts';
import { isDeepStrictEqual } from 'node:util';
import type { ApplicationId } from './catalog.ts';

type Catalog = {
  list(): {
    items: { id: ApplicationId; state: string; requires: ApplicationId[] }[];
  };
  automationFor(id: ApplicationId): Automation | undefined;
};

// Recovery and activation follow installed dependencies, independent of the
// order in which the host adapters or package files were registered.
function startupOrder(catalog: Catalog) {
  const pending = new Map(
    catalog
      .list()
      .items.filter((item) => item.state === 'enabled')
      .map((item) => [item.id, item.requires] as const),
  );
  const ordered = new Set<ApplicationId>();
  while (pending.size) {
    const before = pending.size;
    for (const [id, deps] of pending) {
      if (deps.some((dep) => !ordered.has(dep))) continue;
      pending.delete(id);
      ordered.add(id);
    }
    if (pending.size === before) throw Error('APPLICATION_DEPENDENCY');
  }
  return ordered;
}

/** Recover each enabled application once per process, before admitting work.
 * Restarting a timer must never interrupt an existing run as if the process died. */
export function applicationLifecycle(
  storageReady: (id: ApplicationId) => boolean = () => true,
) {
  type Stop = () => void | Promise<void>;
  const startJob = new Map<
    Automation['operation'],
    (spec: Automation, lifetime: AbortSignal) => Stop
  >();
  const jobs = new Map<
    ApplicationId,
    { spec: Automation; stop: Stop; draining?: Promise<void> }
  >();
  const activations = new Map<ApplicationId, AbortController>();
  function register<K extends Automation['operation']>(
    operation: K,
    start: (
      spec: Extract<Automation, { operation: K }>,
      lifetime: AbortSignal,
    ) => Stop,
  ) {
    startJob.set(operation, (spec, lifetime) =>
      start(spec as Extract<Automation, { operation: K }>, lifetime),
    );
  }
  const recovery = new Map<ApplicationId, () => Promise<unknown>>();
  const ready = new Map<ApplicationId, Promise<void>>();
  const background = new Map<ApplicationId, () => () => void | Promise<void>>();
  const active = new Map<ApplicationId, () => void | Promise<void>>();
  // A stop can outlive the catalog commit. Keep transitions ordered per app
  // without holding a database lock or blocking independent applications.
  const transitions = new Map<ApplicationId, Promise<unknown>>();
  let closed = false;
  const disposers = new Map<ApplicationId, Stop>();
  function service<T extends { close(): Promise<void> }>(
    id: ApplicationId,
    create: () => T,
    suspend?: (service: T) => Promise<void>,
  ) {
    if (disposers.has(id)) throw Error('DUPLICATE_APPLICATION_HOST');
    let instance: T | undefined;
    let stopping = false;
    disposers.set(id, async () => {
      if (!instance) return;
      stopping = true;
      try {
        if (!closed && suspend) await suspend(instance);
        else {
          await instance.close();
          instance = undefined;
        }
      } finally {
        stopping = false;
      }
    });
    return {
      get() {
        if (closed || stopping) throw Error('SERVICE_STOPPED');
        return (instance ??= create());
      },
      peek: () => instance,
    };
  }

  async function prepare(id: ApplicationId) {
    if (closed) throw new Error('SERVICE_STOPPED');

    await transitions.get(id);
    if (closed) throw Error('SERVICE_STOPPED');
    const recover = recovery.get(id);
    if (!recover) return;
    let pending = ready.get(id);
    if (!pending) {
      pending = Promise.resolve()
        .then(recover)
        .then(() => {})
        .catch((error) => {
          ready.delete(id);
          throw error;
        });
      ready.set(id, pending);
    }
    await pending;
    if (closed) throw new Error('SERVICE_STOPPED');
  }
  async function transition(
    id: ApplicationId,
    lifetime: AbortSignal | undefined,
    spec?: Automation,
  ) {
    const job = jobs.get(id);
    if (!lifetime) {
      const stop = active.get(id);
      jobs.delete(id);
      active.delete(id);
      if (disposers.has(id)) ready.delete(id);
      // Stop admission and cancel service work together. A timer may be
      // awaiting that same work, so do not wait for it before cancelling.
      const draining = [
        job && (() => job.draining ?? job.stop()),
        stop,
        disposers.get(id),
      ].map((fn) => Promise.resolve().then(() => fn?.()));
      const outcomes = await Promise.allSettled(draining);
      const failed = outcomes.find((item) => item.status === 'rejected');
      if (failed) throw failed.reason;
      return;
    }
    if (lifetime.aborted) return;
    if (job && !isDeepStrictEqual(job.spec, spec)) {
      // A service tick may need its own disposer to finish. Let a queued
      // deactivation run that disposer and inherit the already started drain.
      const interrupted = Promise.withResolvers<void>();
      const interrupt = () => interrupted.resolve();
      lifetime.addEventListener('abort', interrupt, { once: true });
      try {
        job.draining = Promise.resolve().then(job.stop);
        await Promise.race([job.draining, interrupted.promise]);
      } finally {
        lifetime.removeEventListener('abort', interrupt);
        if (!lifetime.aborted) jobs.delete(id);
      }
      // Release the transition queue for teardown, but never acknowledge
      // the original pause until its admitted work has actually settled.
      if (lifetime.aborted) return { wait: job.draining };
    }
    const start = background.get(id);
    if (start && !active.has(id)) active.set(id, start());
    const launch = spec && startJob.get(spec.operation);
    if (spec && launch && !jobs.has(id))
      jobs.set(id, { spec, stop: launch(spec, lifetime) });
  }
  async function apply(id: ApplicationId, enabled: boolean, spec?: Automation) {
    let activation = activations.get(id);
    if (!enabled || closed) {
      activation?.abort();
      activations.delete(id);
      activation = undefined;
    } else if (!activation) {
      activation = new AbortController();
      activations.set(id, activation);
    }
    // Each caller observes its own failure. A failed stop must not poison
    // the next teardown or leave subsequent activations permanently blocked.
    const prior = transitions.get(id) ?? Promise.resolve();
    const run = () => transition(id, activation?.signal, spec);
    const pending = prior.then(run, run);
    transitions.set(id, pending);
    try {
      const interrupted = await pending;
      if (interrupted) await interrupted.wait;
    } finally {
      if (transitions.get(id) === pending) transitions.delete(id);
    }
  }
  return {
    storageReady,
    service,
    async prepareAll(catalog: Catalog, signal?: AbortSignal) {
      for (const id of startupOrder(catalog)) {
        signal?.throwIfAborted();
        await prepare(id);
      }
      signal?.throwIfAborted();
    },
    async activateAll(catalog: Catalog, signal?: AbortSignal) {
      for (const id of startupOrder(catalog)) {
        signal?.throwIfAborted();
        await apply(id, true, catalog.automationFor(id));
      }
      signal?.throwIfAborted();
    },
    recovery,
    register,
    background,
    prepare,
    apply,
    async close() {
      closed = true;
      const ids = new Set([
        ...activations.keys(),
        ...disposers.keys(),
        ...active.keys(),
        ...jobs.keys(),
        ...transitions.keys(),
      ]);
      const stops = [...ids].map((id) => apply(id, false));
      const results = await Promise.allSettled([...stops, ...ready.values()]);
      const failed = results.find((item) => item.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
}
