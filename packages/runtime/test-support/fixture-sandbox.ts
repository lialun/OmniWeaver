import { Worker } from 'node:worker_threads';
import { CapabilityError, ExecutionError, defaultLimits } from '../src/contracts.ts';
import type {
  ExecuteOptions,
  JsonValue,
  WorkerInput,
  WorkerMessage,
} from '../src/contracts.ts';

export async function execute(options: ExecuteOptions): Promise<JsonValue> {
  const limits = { ...defaultLimits, ...options.limits };
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new ExecutionError('INVALID_LIMIT');
  }
  if (options.signal?.aborted) throw new ExecutionError('EXECUTION_CANCELLED');
  const inputJson = JSON.stringify(options.input);
  if (inputJson.length > limits.maxMessageChars) throw new ExecutionError('INPUT_LIMIT');
  const input: WorkerInput = {
    code: options.prepared.code,
    inputJson,
    contextFactory: options.contextFactory,
    capabilityNames: Object.keys(options.capabilities),
    limits,
    deadline: Date.now() + limits.timeoutMs,
  };
  const worker = new Worker(new URL('./sandbox-worker.ts', import.meta.url), {
    workerData: input,
    env: {},
    execArgv: [],
    stdout: true,
    stderr: true,
    resourceLimits: { maxOldGenerationSizeMb: 192, stackSizeMb: 4 },
  });
  worker.stdout.resume();
  worker.stderr.resume();
  const abort = new AbortController();
  const activeCalls = new Set<Promise<unknown>>();
  let calls = 0;
  let timer: NodeJS.Timeout | undefined;
  let cancel = () => {};
  try {
    return await new Promise<JsonValue>((resolve, reject) => {
      const fail = (error: Error) => {
        abort.abort();
        reject(error);
      };
      cancel = () => fail(new ExecutionError('EXECUTION_CANCELLED'));
      options.signal?.addEventListener('abort', cancel, { once: true });
      if (options.signal?.aborted) {
        cancel();
        return;
      }
      timer = setTimeout(
        () => fail(new ExecutionError('SANDBOX_TIMEOUT')),
        limits.timeoutMs,
      );
      worker.on('error', () => fail(new ExecutionError('SANDBOX_WORKER_FAILED')));
      worker.on('exit', () => fail(new ExecutionError('SANDBOX_WORKER_EXITED')));
      worker.on('message', (message: WorkerMessage) => {
        if (abort.signal.aborted) return;
        if (message.type === 'result') {
          try {
            if (message.json.length > limits.maxMessageChars)
              throw new ExecutionError('OUTPUT_LIMIT');
            const value = JSON.parse(message.json);
            abort.abort();
            resolve(value);
          } catch {
            fail(new ExecutionError('OUTPUT_INVALID'));
          }
        } else if (message.type === 'error') fail(new ExecutionError(message.message));
        else if (message.type === 'call') {
          if (++calls > limits.maxCalls) {
            fail(new ExecutionError('CALL_LIMIT'));
            return;
          }
          const invocation = Promise.resolve()
            .then(async () => {
              if (abort.signal.aborted) return;
              if (!Object.hasOwn(options.capabilities, message.name))
                throw new CapabilityError('CAPABILITY_DENIED');
              if (message.argsJson.length > limits.maxMessageChars)
                throw new CapabilityError('MESSAGE_LIMIT');
              const args = JSON.parse(message.argsJson);
              if (!Array.isArray(args))
                throw new CapabilityError('INVALID_ARGUMENTS');
              const result = await options.capabilities[message.name](
                args,
                abort.signal,
              );
              if (abort.signal.aborted) return;
              const json = JSON.stringify(result);
              if (json === undefined || json.length > limits.maxMessageChars)
                throw new CapabilityError('MESSAGE_LIMIT');
              worker.postMessage({ type: 'resolve', id: message.id, json });
            })
            .catch((error) => {
              if (abort.signal.aborted) return;
              const safeError =
                error instanceof CapabilityError
                  ? error.message.slice(0, 256)
                  : 'CAPABILITY_FAILED';
              worker.postMessage({
                type: 'reject',
                id: message.id,
                message: safeError,
              });
            });
          activeCalls.add(invocation);
          invocation.then(
            () => activeCalls.delete(invocation),
            () => activeCalls.delete(invocation),
          );
        }
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    abort.abort();
    await worker.terminate();
    await Promise.allSettled([...activeCalls]);
  }
}
