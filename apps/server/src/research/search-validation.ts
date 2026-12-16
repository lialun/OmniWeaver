import { Worker } from 'node:worker_threads';
import { CollectionError } from '@omniweaver/collector-engine';

let active = 0;
const maxConcurrent = 4;
const unavailable = () =>
  new CollectionError(
    'RESEARCH_SEARCH_VALIDATION_FAILED',
    '检索参数校验未完成，请重试或检查检索工具。',
  );

/** Native Schema features remain intact; expensive validation cannot block the
 * request owner's event loop or ignore its cancellation. No worker pool/queue. */
export async function validateSearchArguments(
  schema: Record<string, unknown>,
  input: unknown,
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  if (active >= maxConcurrent)
    throw new CollectionError(
      'RESEARCH_SEARCH_VALIDATION_BUSY',
      '检索参数校验繁忙，请稍后重试。',
    );
  active++;
  let worker: Worker | undefined;
  let abort: (() => void) | undefined;
  let receive: ((result: unknown) => void) | undefined;
  try {
    worker = new Worker(
      new URL('./search-validation-worker.ts', import.meta.url),
      {
        workerData: { schema, input },
        env: {},
        execArgv: [],
        stdout: true,
        stderr: true,
        resourceLimits: {
          maxOldGenerationSizeMb: 64,
          maxYoungGenerationSizeMb: 16,
          stackSizeMb: 4,
        },
      },
    );
    worker.stdout.resume();
    worker.stderr.resume();
    const current = worker;
    return await new Promise<boolean>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      receive = (result: unknown) => {
        if (result === 'validating') return;
        if (result === 'valid') resolve(true);
        else if (result === 'invalid') resolve(false);
        else if (result === 'schema-invalid')
          reject(
            new CollectionError(
              'RESEARCH_SEARCH_TOOL_INVALID',
              '检索工具的原生参数结构无法校验，请检查该工具。',
            ),
          );
        else reject(unavailable());
      };
      current.on('message', receive);
      current.once('error', () => reject(unavailable()));
      current.once('exit', () => reject(unavailable()));
      if (signal.aborted) abort();
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof CollectionError) throw error;
    throw unavailable();
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    if (receive) worker?.off('message', receive);
    try {
      await worker?.terminate();
    } finally {
      active--;
    }
  }
}
