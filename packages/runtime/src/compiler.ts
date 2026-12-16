import { createHash } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import {
  CompilationError,
  compilerLimits,
  type CompileContract,
  type PreparedCode,
} from './contracts.ts';
import { compilerIdentity, diskCompilation } from './compiler-cache.ts';
import type { CompilerInput } from './compiler-code.ts';
export type CompilerRequest =
  CompilerInput | { source: string; includeTypes: boolean };
type Result = PreparedCode | string[];

type CompileOptions = {
  maxSourceBytes?: number;
  dependencies?: Record<string, string>;
  modules?: Record<string, string>;
  signal?: AbortSignal;
};
export type CompilerReply =
  | { kind: 'prepared'; prepared: Result }
  | { kind: 'diagnostic'; message: string }
  | { kind: 'memory' }
  | { kind: 'unavailable' };
type Job = {
  promise: Promise<Result>;
  abort: AbortController;
  users: number;
};

const cacheEntries = 1024;
const cacheBudget = 8 * 1024 * 1024;
const preparedCache = new Map<string, { prepared: Result; bytes: number }>();
const compiling = new Map<string, Job>();
const live = new Set<ChildProcess>();
const idle = new Map<ChildProcess, ReturnType<typeof setTimeout>>();
let changed = Promise.withResolvers<void>();
function notify() {
  const previous = changed;
  changed = Promise.withResolvers<void>();
  previous.resolve();
}
function createCompiler() {
  const worker = fork(new URL('./compiler-process.ts', import.meta.url), [], {
    env: {},
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
  });
  live.add(worker);
  worker.on('error', () => {
    if (idle.has(worker)) {
      clearTimeout(idle.get(worker));
      idle.delete(worker);
      void terminate(worker);
    }
  });
  worker.once('close', () => {
    clearTimeout(idle.get(worker));
    idle.delete(worker);
    live.delete(worker);
    notify();
  });
  return worker;
}
function available(worker: ChildProcess) {
  return (
    worker.connected &&
    !worker.killed &&
    worker.exitCode === null &&
    worker.signalCode === null
  );
}
async function terminate(worker: ChildProcess) {
  if (!live.has(worker)) return;
  worker.ref();
  const closed = new Promise<void>((resolve) =>
    worker.once('close', () => resolve()),
  );
  if (worker.pid && worker.exitCode === null && worker.signalCode === null)
    worker.kill('SIGKILL');
  await closed;
}
async function acquire(signal: AbortSignal): Promise<ChildProcess> {
  while (true) {
    if (signal.aborted) throw cancelled();
    for (const [worker, timer] of idle) {
      idle.delete(worker);
      clearTimeout(timer);
      if (!available(worker)) {
        void terminate(worker);
        continue;
      }
      worker.ref();
      worker.channel?.ref();
      return worker;
    }
    if (live.size < compilerLimits.maxConcurrent) return createCompiler();
    await wait(changed.promise, signal);
  }
}
function release(worker: ChildProcess) {
  const timer = setTimeout(() => {
    idle.delete(worker);
    void terminate(worker);
  }, 1000);
  timer.unref();
  idle.set(worker, timer);
  worker.channel?.unref();
  worker.unref();
  notify();
}
let cacheBytes = 0;
const cancelled = () => new CompilationError('EXECUTION_CANCELLED');
const unavailable = () =>
  new CompilationError(
    'SANDBOX_PREPARATION_FAILED: Compiler preparation unavailable.',
  );

async function wait<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw cancelled();
  let abort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(cancelled());
      signal.addEventListener('abort', abort, { once: true });
      promise.then(resolve, reject);
    });
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}

/** Fixed trusted compiler code, never evaluation of the supplied program. */
async function prepare(
  input: CompilerRequest,
  owner: AbortSignal,
): Promise<Result> {
  const deadline = AbortSignal.timeout(compilerLimits.timeoutMs);
  const signal = AbortSignal.any([owner, deadline]);
  let worker: ChildProcess | undefined;
  let abort: (() => void) | undefined;
  let receive: ((reply: CompilerReply) => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  let exit: (() => void) | undefined;
  let healthy = false;
  try {
    worker = await acquire(signal);
    if (signal.aborted)
      throw owner.aborted
        ? cancelled()
        : new CompilationError('EXECUTION_LIMIT');
    const current = worker;
    return await new Promise<Result>((resolve, reject) => {
      abort = () =>
        reject(
          owner.aborted
            ? cancelled()
            : new CompilationError(
                'TYPE_ERROR: Compilation time budget exceeded.',
              ),
        );
      signal.addEventListener('abort', abort, { once: true });
      receive = (reply) => {
        healthy = reply.kind === 'prepared' || reply.kind === 'diagnostic';
        if (reply.kind === 'prepared') resolve(reply.prepared);
        else if (reply.kind === 'diagnostic')
          reject(new CompilationError(reply.message));
        else if (reply.kind === 'memory')
          reject(
            new CompilationError(
              'TYPE_ERROR: Compilation memory budget exceeded.',
            ),
          );
        else reject(unavailable());
      };
      fail = () => reject(unavailable());
      exit = () => reject(unavailable());
      current.once('message', receive);
      current.once('error', fail);
      current.once('close', exit);
      current.send(input, (error) => {
        if (error) reject(unavailable());
      });
    });
  } catch (error) {
    if (owner.aborted) throw cancelled();
    if (deadline.aborted && !worker)
      throw new CompilationError('EXECUTION_LIMIT');
    if (error instanceof CompilationError) throw error;
    throw unavailable();
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    if (worker) {
      if (receive) worker.off('message', receive);
      if (fail) worker.off('error', fail);
      if (exit) worker.off('close', exit);
      if (healthy && !signal.aborted && available(worker)) release(worker);
      else await terminate(worker);
    }
  }
}

export async function compile(
  source: string,
  contract: CompileContract,
  options: CompileOptions = {},
): Promise<PreparedCode> {
  if (options.signal?.aborted) throw cancelled();
  const modules = Object.entries(options.modules ?? {});
  if (
    Buffer.byteLength(source) +
      modules.reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0) >
    (options.maxSourceBytes ?? 64 * 1024)
  )
    throw new CompilationError('SOURCE_LIMIT');
  if (
    [contract.moduleName, './entry.js', 'omniweaver-entry'].some((name) =>
      modules.some(([key]) => key === name),
    )
  )
    throw new CompilationError(
      'TYPE_ERROR: A dynamic module cannot replace the trusted contract or entry module',
    );
  const input: CompilerInput = {
    source,
    contract: { ...contract },
    dependencies: { ...options.dependencies },
    modules,
  };
  const result = await request(input, options.signal);
  if (Array.isArray(result)) throw unavailable();
  return result;
}

export async function moduleImports(
  source: string,
  options: { includeTypes?: boolean; signal?: AbortSignal } = {},
): Promise<string[]> {
  if (options.signal?.aborted) throw cancelled();
  const result = await request(
    { source, includeTypes: !!options.includeTypes },
    options.signal,
  );
  if (!Array.isArray(result)) throw unavailable();
  return result;
}

async function request(
  input: CompilerRequest,
  signal?: AbortSignal,
): Promise<Result> {
  const key = createHash('sha256')
    .update(compilerIdentity())
    .update(JSON.stringify(input))
    .digest('hex');
  const cached = preparedCache.get(key);
  if (cached) {
    preparedCache.delete(key);
    preparedCache.set(key, cached);
    return structuredClone(cached.prepared);
  }
  let job = compiling.get(key);
  if (!job) {
    // Bound the shared in-flight map, including callers waiting for a compiler
    // slot. Ordinary ingestion may prepare many different sources together.
    if (compiling.size >= compilerLimits.maxInFlight)
      throw new CompilationError('EXECUTION_LIMIT');
    const abort = new AbortController();
    const current: Job = { abort, users: 0, promise: undefined! };
    const root = process.env.RUNTIME_DATA_DIR;
    const build = () => prepare(input, abort.signal);
    current.promise = (
      root ? diskCompilation(root, key, build, abort.signal) : build()
    )
      .catch((error) => {
        if (abort.signal.aborted) throw cancelled();
        if (error instanceof CompilationError) throw error;
        throw unavailable();
      })
      .then((prepared) => {
        const bytes = 2 * JSON.stringify(prepared).length;
        if (!abort.signal.aborted && bytes <= cacheBudget) {
          while (
            preparedCache.size >= cacheEntries ||
            cacheBytes + bytes > cacheBudget
          ) {
            const oldest = preparedCache.keys().next().value!;
            cacheBytes -= preparedCache.get(oldest)!.bytes;
            preparedCache.delete(oldest);
          }
          preparedCache.set(key, { prepared, bytes });
          cacheBytes += bytes;
        }
        return prepared;
      })
      .finally(() => {
        if (compiling.get(key) === current) compiling.delete(key);
      });
    compiling.set(key, current);
    job = current;
  }
  job.users++;
  try {
    return structuredClone(await wait(job.promise, signal));
  } finally {
    if (--job.users === 0) {
      if (compiling.get(key) === job) compiling.delete(key);
      job.abort.abort();
      // The last owner cannot release an admitted worker before it has ended.
      await job.promise.catch(() => {});
    }
  }
}
