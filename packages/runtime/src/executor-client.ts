// Trusted side of the single-owner Compose executor. Only local protected
// sockets are accepted. A disconnect never triggers automatic guest replay.
import type { ExecutionMemory } from './execution-memory.mjs';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ExecutionError } from './contracts.ts';
export type ExecutorLane =
  'collection' | 'workflow' | 'auxiliary' | 'computation';

export function executorDirectory() {
  const mode = process.env.OMNI_EXECUTION_MODE ?? 'gvisor';
  if (mode === 'gvisor') return;
  if (mode !== 'standard' || process.platform !== 'linux')
    throw new ExecutionError('SANDBOX_UNAVAILABLE');
  return '/run/omniweaver';
}

export function createExecutorClient(directory: string, lane: ExecutorLane) {
  const socketPath = join(directory, lane + '.sock');
  async function send(
    path: string,
    payload: object,
    timeout: number,
    observe?: (busy: boolean, memory: ExecutionMemory | null) => void,
  ) {
    const json = JSON.stringify(payload);
    return new Promise<number>((resolve, reject) => {
      const fail = () => reject(new ExecutionError('SANDBOX_UNAVAILABLE'));
      const req = request(
        {
          method: 'POST',
          socketPath,
          path,
          agent: false,
          signal: AbortSignal.timeout(timeout),
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(json),
          },
        },
        (response) => {
          response.on('error', fail);
          if (observe) {
            try {
              const reported = JSON.parse(
                String(response.headers['x-execution-memory']),
              );
              const memory: ExecutionMemory | null = reported
                ? {
                    currentBytes: Number(reported.currentBytes),
                    workingSetBytes: Number(reported.workingSetBytes),
                    anonymousBytes: Number(reported.anonymousBytes),
                    limitBytes:
                      reported.limitBytes === null
                        ? null
                        : Number(reported.limitBytes),
                    oomKills: Number(reported.oomKills),
                  }
                : null;
              observe(response.headers['x-execution-busy'] === '1', memory);
            } catch {
              fail();
            }
          }
          response.on('end', () => resolve(response.statusCode ?? 500));
          response.resume();
        },
      );
      req.on('error', fail);
      req.end(json);
    });
  }
  async function operate(
    path: '/execute' | '/clear',
    payload: {
      id: string;
      workspaceId?: string;
      timeoutMs: number;
      memoryBytes?: number;
      diskBytes?: number;
      dependencies?: Record<string, string>;
      code?: string;
    },
    signal?: AbortSignal,
  ) {
    const deadline = Date.now() + payload.timeoutMs;
    for (;;) {
      if (signal?.aborted) throw new ExecutionError('EXECUTION_CANCELLED');
      const remaining = deadline - Date.now();
      if (remaining < 1) throw new ExecutionError('EXECUTION_LIMIT');
      // The original request remains open across cancellation until the
      // executor confirms termination, disk publication and child cleanup.
      const cancel = () => {
        void send('/cancel', { id: payload.id }, 5000).catch(() => {});
      };
      signal?.addEventListener('abort', cancel, { once: true });
      let status: number;
      try {
        status = await send(
          path,
          { ...payload, timeoutMs: remaining },
          remaining + 15000,
        );
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
      if (status === 409) {
        if (path === '/clear') throw new ExecutionError('WORKSPACE_BUSY');
        await delay(40, undefined, { signal });
        continue;
      }
      if (status === 204) return;
      throw new ExecutionError(
        status === 408
          ? 'SANDBOX_TIMEOUT'
          : status === 422
            ? 'SANDBOX_PROCESS_FAILED'
            : status === 507
              ? 'SANDBOX_STORAGE_INVALID'
              : status === 503
                ? 'SANDBOX_CLEANUP_FAILED'
                : 'SANDBOX_UNAVAILABLE',
      );
    }
  }
  return {
    operate,
    async status() {
      let report: { busy: boolean; memory: ExecutionMemory | null } | undefined;
      if (
        (await send('/health', {}, 1500, (busy, memory) => {
          report = { busy, memory };
        })) !== 204 ||
        !report
      )
        throw new ExecutionError('SANDBOX_UNAVAILABLE');
      return { image: 'node-process:' + lane, ...report };
    },
  };
}
