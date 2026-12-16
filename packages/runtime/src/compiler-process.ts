// Only the trusted type checker runs here. No user module is executed.
// A process boundary returns the entire toolchain's memory on idle exit.
// The inner Worker retains V8 limits and reports heap exhaustion without
// a fatal process crash or a core dump containing the caller's input.
import { Worker } from 'node:worker_threads';
import { compilerLimits } from './contracts.ts';
import type { CompilerReply, CompilerRequest } from './compiler.ts';

const worker = new Worker(new URL('./compiler-worker.ts', import.meta.url), {
  env: {},
  execArgv: [],
  stdout: true,
  stderr: true,
  resourceLimits: {
    maxOldGenerationSizeMb: compilerLimits.maxOldGenerationSizeMb,
    maxYoungGenerationSizeMb: compilerLimits.maxYoungGenerationSizeMb,
    stackSizeMb: compilerLimits.stackSizeMb,
  },
});
worker.stdout.resume();
worker.stderr.resume();
worker.on('message', (reply: CompilerReply) => process.send!(reply));
let failed = false;
worker.once('error', (error) => {
  failed = true;
  // The host never lends this process out again on a worker failure.
  const reply: CompilerReply =
    'code' in error && error.code === 'ERR_WORKER_OUT_OF_MEMORY'
      ? { kind: 'memory' }
      : { kind: 'unavailable' };
  process.send!(reply, () => process.exit(1));
});
worker.once('exit', () => {
  if (!failed) process.exit(1);
});
process.on('message', (input: CompilerRequest) => worker.postMessage(input));
process.once('disconnect', () => process.exit(0));
