import { Worker } from 'node:worker_threads';
import { CapabilityError, defaultLimits } from '../src/contracts.ts';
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
      throw new Error('INVALID_LIMIT');
  }
  if (options.signal?.aborted) throw new Error('EXECUTION_CANCELLED');
  const inputJson = JSON.stringify(options.input);
  if (inputJson.length > limits.maxMessageChars) throw new Error('INPUT_LIMIT');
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
  let calls = 0;
  let timer: NodeJS.Timeout | undefined;
  let cancel = () => {};
  try {
    return await new Promise<JsonValue>((resolve, reject) => {
      const fail = (error: Error) => {
        abort.abort();
        reject(error);
      };
      cancel = () => fail(new Error('EXECUTION_CANCELLED'));
      options.signal?.addEventListener('abort', cancel, { once: true });
      if (options.signal?.aborted) {
        cancel();
        return;
      }
      timer = setTimeout(
        () => fail(new Error('SANDBOX_TIMEOUT')),
        limits.timeoutMs,
      );
      worker.on('error', (error) =>
        fail(
          new Error(
            `SANDBOX_WORKER_FAILED: ${error instanceof Error ? error.message : 'unknown'}`,
          ),
        ),
      );
      worker.on('exit', () => fail(new Error('SANDBOX_WORKER_EXITED')));
      worker.on('message', (message: WorkerMessage) => {
        if (abort.signal.aborted) return;
        if (message.type === 'result') {
          try {
            if (message.json.length > limits.maxMessageChars)
              throw new Error('OUTPUT_LIMIT');
            const value = JSON.parse(message.json);
            abort.abort();
            resolve(value);
          } catch {
            fail(new Error('OUTPUT_INVALID'));
          }
        } else if (message.type === 'error') fail(new Error(message.message));
        else if (message.type === 'call') {
          if (++calls > limits.maxCalls) {
            fail(new Error('CALL_LIMIT'));
            return;
          }
          void Promise.resolve()
            .then(async () => {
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
        }
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    abort.abort();
    await worker.terminate();
  }
}
