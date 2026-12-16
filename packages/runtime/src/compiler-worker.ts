import { parentPort } from 'node:worker_threads';
import { stop } from 'esbuild';
import { compileCode, moduleImports } from './compiler-code.ts';
import { CompilationError } from './contracts.ts';
import type { CompilerReply, CompilerRequest } from './compiler.ts';

parentPort!.on('message', async (input: CompilerRequest) => {
  let reply: CompilerReply;
  try {
    const prepared =
      'includeTypes' in input
        ? moduleImports(input.source, input)
        : await compileCode(input);
    reply = { kind: 'prepared', prepared };
  } catch (error) {
    reply =
      error instanceof CompilationError
        ? { kind: 'diagnostic', message: error.message }
        : { kind: 'unavailable' };
  } finally {
    stop();
  }
  parentPort!.postMessage(reply);
});
