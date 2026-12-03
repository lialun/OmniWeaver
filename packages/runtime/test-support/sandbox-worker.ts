import { parentPort, workerData } from 'node:worker_threads';
import { getQuickJS } from 'quickjs-emscripten';
import type { QuickJSDeferredPromise, QuickJSHandle } from 'quickjs-emscripten';
import type {
  HostMessage,
  WorkerInput,
  WorkerMessage,
} from '../src/contracts.ts';

const port = parentPort!;
const input = workerData as WorkerInput;
const send = (message: WorkerMessage) => port.postMessage(message);

async function main(): Promise<void> {
  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(input.limits.memoryBytes);
  runtime.setMaxStackSize(256 * 1024);
  runtime.setInterruptHandler(() => Date.now() >= input.deadline);
  runtime.setModuleLoader(() => {
    throw new Error('IMPORT_DENIED');
  });
  const vm = runtime.newContext();
  const pending = new Map<number, QuickJSDeferredPromise>();
  const handles: QuickJSHandle[] = [];
  let requests = 0;
  let closed = false;
  let scheduled = false;
  let rejectPump: (error: Error) => void = () => {};
  const pumpFailure = new Promise<never>((_resolve, reject) => {
    rejectPump = reject;
  });

  const take = (result: ReturnType<typeof vm.evalCode>): QuickJSHandle => {
    if (result.error) {
      let message = '';
      try {
        const dumped = vm.dump(result.error) as unknown;
        if (dumped && typeof dumped === 'object' && 'message' in dumped)
          message = String((dumped as { message?: unknown }).message ?? '');
        else if (typeof dumped === 'string') message = dumped;
      } catch {
        // Dumping a guest error can fail; the generic code still identifies the phase.
      }
      result.error.dispose();
      const failure =
        Date.now() >= input.deadline
          ? 'SANDBOX_TIMEOUT'
          : message
            ? /^(?:COLLECTOR_ERROR:[A-Z][A-Z0-9_]{2,}:|[A-Z][A-Z0-9_]{2,}$)/.test(
                message,
              )
              ? message.slice(0, 1000)
              : `SANDBOX_EXECUTION_FAILED: ${message.slice(0, 1000)}`
            : 'SANDBOX_EXECUTION_FAILED';
      throw new Error(failure);
    }
    handles.push(result.value);
    return result.value;
  };
  function pump(): void {
    if (closed || scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (closed) return;
      const result = runtime.executePendingJobs(64);
      if (result.error) {
        result.error.dispose();
        rejectPump(
          new Error(
            Date.now() >= input.deadline
              ? 'SANDBOX_TIMEOUT'
              : 'SANDBOX_EXECUTION_FAILED',
          ),
        );
        return;
      }
      if (runtime.hasPendingJob()) pump();
    });
  }

  const receive = (message: HostMessage) => {
    if (closed) return;
    const deferred = pending.get(message.id);
    if (!deferred) return;
    pending.delete(message.id);
    const value =
      message.type === 'resolve'
        ? vm.newString(message.json)
        : vm.newError(message.message);
    if (message.type === 'resolve') deferred.resolve(value);
    else deferred.reject(value);
    value.dispose();
    deferred.dispose();
    pump();
  };
  port.on('message', receive);

  try {
    const bridge = vm.newFunction('call', (nameHandle, argsHandle) => {
      if (
        !nameHandle ||
        !argsHandle ||
        vm.typeof(nameHandle) !== 'string' ||
        vm.typeof(argsHandle) !== 'string'
      ) {
        return { error: vm.newError('INVALID_CAPABILITY_CALL') };
      }
      const name = vm.getString(nameHandle);
      const argsJson = vm.getString(argsHandle);
      if (!input.capabilityNames.includes(name))
        return { error: vm.newError('CAPABILITY_DENIED') };
      if (argsJson.length > input.limits.maxMessageChars)
        return { error: vm.newError('MESSAGE_LIMIT') };
      if (++requests > input.limits.maxCalls)
        return { error: vm.newError('CALL_LIMIT') };
      const deferred = vm.newPromise();
      pending.set(requests, deferred);
      send({ type: 'call', id: requests, name, argsJson });
      return deferred.handle;
    });
    handles.push(bridge);
    const makeContext = take(
      vm.evalCode(`(function (inputJson, bridge) {
      const parse = JSON.parse;
      const stringify = JSON.stringify;
      const call = async (name, args) => parse(await bridge(name, stringify(args)));
      return (${input.contextFactory})(parse(inputJson), call);
    })`),
    );
    const config = vm.newString(input.inputJson);
    handles.push(config);
    const ctx = take(
      vm.callFunction(makeContext, vm.undefined, config, bridge),
    );
    // Capture JSON.stringify before user code can alter globals; serialize inside the guest.
    const serialize = take(
      vm.evalCode(`(function () {
      const stringify = JSON.stringify;
      return function (value) {
        const json = stringify(value);
        if (typeof json !== 'string' || json.length > ${input.limits.maxMessageChars}) {
          throw new Error('OUTPUT_LIMIT');
        }
        return json;
      };
    })()`),
    );
    const exports = take(
      vm.evalCode(input.code, 'entry.mjs', { type: 'module' }),
    );
    const entry = vm.getProp(exports, 'default');
    handles.push(entry);
    if (vm.typeof(entry) !== 'function') throw new Error('ENTRY_INVALID');
    const promise = take(vm.callFunction(entry, vm.undefined, ctx));
    const settled = vm.resolvePromise(promise);
    pump();
    const result = take(await Promise.race([settled, pumpFailure]));
    const json = take(vm.callFunction(serialize, vm.undefined, result));
    send({ type: 'result', json: vm.getString(json) });
  } finally {
    closed = true;
    port.off('message', receive);
    for (const deferred of pending.values()) deferred.dispose();
    for (const handle of handles.reverse()) if (handle.alive) handle.dispose();
    vm.dispose();
    runtime.dispose();
  }
}

main()
  .then(() => port.close())
  .catch((error) => {
    // Guest messages already carry a stable code (or a classified wrapper);
    // internal platform errors collapse to one generic code.
    const message = error instanceof Error ? error.message : '';
    send({
      type: 'error',
      message:
        /^(?:SANDBOX_[A-Z_]+|ENTRY_INVALID|COLLECTOR_ERROR:[A-Z][A-Z0-9_]{2,}:[\s\S]*|[A-Z][A-Z0-9_]{2,}(?::[\s\S]*)?)$/.test(
          message,
        )
          ? message.slice(0, 1000)
          : 'SANDBOX_EXECUTION_FAILED',
    });
    port.close();
  });
