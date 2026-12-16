import { request, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { ExecutionError, type RuntimeLimits } from './contracts.ts';

const api = '/v1.44';
const maxResponseBytes = 1024 * 1024;
const controlTimeoutMs = 10_000;

/** Trusted local transport only; Docker contexts and remote daemons are not execution hosts. */
export function dockerSocket(host = process.env.DOCKER_HOST) {
  if (!host) return '/var/run/docker.sock';
  if (!host.startsWith('unix:///') || /[\r\n\0?#]/.test(host))
    throw new ExecutionError('SANDBOX_UNAVAILABLE: local Unix daemon required');
  try {
    const path = decodeURIComponent(host.slice('unix://'.length));
    if (/[\r\n\0]/.test(path)) throw new Error();
    return path;
  } catch {
    throw new ExecutionError('SANDBOX_UNAVAILABLE: local Unix daemon required');
  }
}

export function containerConfiguration(
  image: string,
  limits: RuntimeLimits,
  control: string,
  app: string,
  install: boolean,
  workspace?: { path: string; id: string },
  ci = false,
) {
  return {
    Image: image,
    Cmd: [
      'node',
      '/control/runner.mjs',
      install ? 'install' : 'execute',
      ...(ci ? ['ci'] : []),
    ],
    User: '1000:1000',
    WorkingDir: workspace ? `/work/${workspace.id}` : '/work',
    Env: [
      'HOME=/tmp',
      'HTTP_PROXY=http://127.0.0.1:18080',
      'HTTPS_PROXY=http://127.0.0.1:18080',
      'http_proxy=http://127.0.0.1:18080',
      'https_proxy=http://127.0.0.1:18080',
      'NODE_USE_ENV_PROXY=1',
    ],
    Labels: {
      'dynamic-runtime.artifact': app,
      ...(workspace ? { 'dynamic-runtime.workspace': workspace.path } : {}),
    },
    AttachStdin: false,
    AttachStdout: false,
    AttachStderr: install,
    Tty: false,
    OpenStdin: false,
    HostConfig: {
      Runtime: 'runsc',
      NetworkMode: 'none',
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      IpcMode: 'private',
      CgroupnsMode: 'private',
      PidsLimit: limits.pids,
      Memory: limits.memoryBytes,
      MemorySwap: limits.memoryBytes,
      NanoCpus: limits.cpuCount * 1_000_000_000,
      Ulimits: [{ Name: 'nofile', Soft: 256, Hard: 256 }],
      LogConfig: { Type: 'none', Config: {} },
      // Keep the exit record until wait completes, including immediately exiting guests.
      AutoRemove: false,
      Mounts: [
        { Type: 'bind', Source: control, Target: '/control', ReadOnly: true },
        { Type: 'bind', Source: app, Target: '/app', ReadOnly: !install },
        ...(workspace
          ? [
              {
                Type: 'bind',
                Source: workspace.path,
                Target: `/work/${workspace.id}`,
                ReadOnly: false,
              },
            ]
          : []),
      ],
      Tmpfs: {
        '/tmp': `rw,nosuid,nodev,size=${Math.min(limits.diskBytes, 64 * 1024 * 1024)},mode=1777`,
        ...(!workspace
          ? { '/work': `rw,nosuid,nodev,size=${limits.diskBytes},mode=1777` }
          : {}),
      },
    },
  };
}

class EngineFailure extends ExecutionError {
  readonly uncertain: boolean;
  readonly status?: number;
  constructor(uncertain: boolean, status?: number) {
    super('SANDBOX_UNAVAILABLE');
    this.uncertain = uncertain;
    this.status = status;
  }
}

const installCodes = new Set([
  'EUSAGE',
  'ENOENT',
  'EACCES',
  'EPERM',
  'EINTEGRITY',
  'ENOTFOUND',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ETARGET',
  'ENOSPC',
  'ENOMEM',
  'ERR_SOCKET_TIMEOUT',
  'EEXIST',
  'ENOTEMPTY',
  'ELIFECYCLE',
  'E404',
  'E401',
  'E403',
]);

/** Parse streaming Docker stderr frames without retaining logs or a frame-sized allocation. */
class InstallDiagnostic {
  private header = Buffer.alloc(8);
  private headerBytes = 0;
  private remaining = 0;
  private stderr = false;
  private tail = '';
  code?: string;
  push(chunk: Buffer) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!this.remaining) {
        const bytes = Math.min(8 - this.headerBytes, chunk.length - offset);
        chunk.copy(this.header, this.headerBytes, offset, offset + bytes);
        offset += bytes;
        this.headerBytes += bytes;
        if (this.headerBytes < 8) continue;
        if (
          ![1, 2].includes(this.header[0]) ||
          this.header.subarray(1, 4).some((b) => b !== 0)
        )
          throw new EngineFailure(false);
        this.stderr = this.header[0] === 2;
        this.remaining = this.header.readUInt32BE(4);
        this.headerBytes = 0;
        if (!this.remaining) continue;
      }
      const bytes = Math.min(this.remaining, chunk.length - offset);
      if (this.stderr) {
        // Examine small windows even if a daemon delivers a very large chunk.
        for (let start = offset; start < offset + bytes; start += 128) {
          const text =
            this.tail +
            chunk
              .subarray(start, Math.min(start + 128, offset + bytes))
              .toString('latin1');
          for (const match of text.matchAll(
            /(?:^|\n)OW_INSTALL_CODE:([A-Z0-9_]{2,40})(?=\r?\n)/g,
          ))
            if (installCodes.has(match[1])) this.code = match[1];
          this.tail = text.slice(-128);
        }
      }
      this.remaining -= bytes;
      offset += bytes;
    }
  }
  finish() {
    if (this.headerBytes || this.remaining) throw new EngineFailure(false);
    const match = /(?:^|\n)OW_INSTALL_CODE:([A-Z0-9_]{2,40})\r?$/.exec(
      this.tail,
    );
    if (match && installCodes.has(match[1])) this.code = match[1];
  }
}

/** Only the private Engine operations required by the runtime; never returns daemon diagnostics. */
export function createDockerEngine(socketPath = dockerSocket()) {
  const uncertainCreations = new Set<string>();
  async function json(
    method: string,
    path: string,
    signal: AbortSignal,
    body?: unknown,
  ): Promise<{ status: number; value: unknown }> {
    return await new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          socketPath,
          method,
          path: api + path,
          signal,
          agent: false,
          headers:
            payload === undefined
              ? {}
              : {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > maxResponseBytes) {
              reject(new EngineFailure(true));
              res.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.once('error', () => reject(new EngineFailure(true)));
          res.once('end', () => {
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              reject(new EngineFailure(false, status));
              return;
            }
            try {
              resolve({
                status,
                value: bytes
                  ? JSON.parse(Buffer.concat(chunks).toString('utf8'))
                  : null,
              });
            } catch {
              reject(new EngineFailure(true));
            }
          });
        },
      );
      req.once('error', () => reject(new EngineFailure(true)));
      req.end(payload);
    });
  }
  async function attach(name: string, signal: AbortSignal) {
    const diagnostic = new InstallDiagnostic();
    let stream: Duplex | IncomingMessage | undefined;
    let stop = () => {};
    let finish = () => {};
    let fail = (_error: unknown) => {};
    const done = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    void done.catch(() => {});
    let setupTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const req = request({
          socketPath,
          method: 'POST',
          path: `${api}/containers/${encodeURIComponent(name)}/attach?stream=1&stderr=1&stdout=0`,
          agent: false,
          signal,
          headers: { Connection: 'Upgrade', Upgrade: 'tcp' },
        });
        setupTimer = setTimeout(
          () => req.destroy(new EngineFailure(false)),
          controlTimeoutMs,
        );
        const abort = () => {
          req.destroy();
          stream?.destroy();
          fail(new EngineFailure(false));
        };
        stop = () => {
          signal.removeEventListener('abort', abort);
          req.destroy();
          stream?.destroy();
        };
        const consume = (input: Duplex | IncomingMessage, head?: Buffer) => {
          clearTimeout(setupTimer);
          stream = input;
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) {
            abort();
            reject(new EngineFailure(false));
            return;
          }
          const push = (chunk: Buffer) => {
            try {
              diagnostic.push(chunk);
            } catch {
              input.destroy();
              fail(new EngineFailure(false));
            }
          };
          input.on('data', push);
          input.once('error', () => fail(new EngineFailure(false)));
          input.once('end', () => {
            try {
              diagnostic.finish();
              finish();
            } catch {
              fail(new EngineFailure(false));
            }
          });
          input.once('close', () => {
            if (!input.readableEnded) fail(new EngineFailure(false));
          });
          if (head?.length) push(head);
          resolve();
        };
        req.once('upgrade', (res, socket, head) => {
          if (res.statusCode !== 101) {
            socket.destroy();
            reject(new EngineFailure(false));
            return;
          }
          consume(socket, head);
        });
        req.once('response', (res) => {
          if (res.statusCode !== 200) {
            res.destroy();
            reject(new EngineFailure(false));
            return;
          }
          consume(res);
        });
        req.once('error', () => reject(new EngineFailure(false)));
        req.end();
      });
    } catch (error) {
      stop();
      throw error;
    } finally {
      clearTimeout(setupTimer);
    }
    return {
      diagnostic,
      done,
      close: () => {
        stop();
        finish();
      },
    };
  }
  async function remove(name: string) {
    const signal = AbortSignal.timeout(controlTimeoutMs);
    let acknowledged = false;
    try {
      const removed = await json(
        'DELETE',
        `/containers/${encodeURIComponent(name)}?force=1&v=1`,
        signal,
      );
      acknowledged = removed.status === 204;
    } catch (error) {
      if (!(error instanceof EngineFailure) || error.status !== 404)
        throw error;
    }
    try {
      await json('GET', `/containers/${encodeURIComponent(name)}/json`, signal);
      return false;
    } catch (error) {
      if (error instanceof EngineFailure && error.status === 404) {
        // One host-generated name has one create attempt. A positive deletion
        // acknowledgement followed by absence settles that attempt; two 404s
        // or a lost deletion acknowledgement cannot establish the same fact.
        if (acknowledged) uncertainCreations.delete(name);
        return !uncertainCreations.has(name);
      }
      throw error;
    }
  }
  return {
    socketPath,
    async imageId(image: string) {
      const info = (
        await json('GET', '/info', AbortSignal.timeout(controlTimeoutMs))
      ).value as {
        Runtimes?: Record<string, { runtimeArgs?: string[] }>;
      } | null;
      if (!info?.Runtimes || !Object.hasOwn(info.Runtimes, 'runsc'))
        throw new ExecutionError('SANDBOX_GVISOR_REQUIRED');
      const args = info.Runtimes.runsc.runtimeArgs;
      if (
        !Array.isArray(args) ||
        (!args.includes('--host-uds=open') && !args.includes('--host-uds=all'))
      )
        throw new ExecutionError('SANDBOX_BRIDGE_REQUIRED');
      const value = (
        await json(
          'GET',
          `/images/${encodeURIComponent(image)}/json`,
          AbortSignal.timeout(controlTimeoutMs),
        )
      ).value as { Id?: unknown } | null;
      if (
        typeof value?.Id !== 'string' ||
        !/^sha256:[a-f0-9]{64}$/.test(value.Id)
      )
        throw new ExecutionError('SANDBOX_IMAGE_INVALID');
      return value.Id;
    },
    async run(
      name: string,
      config: ReturnType<typeof containerConfiguration>,
      signal: AbortSignal,
      phase: 'install' | 'execute',
    ) {
      if (signal.aborted) throw new ExecutionError('EXECUTION_CANCELLED');
      // Await mutation acknowledgements even after caller cancellation. A request
      // disappearing is not proof that the daemon did not create/start a guest.
      try {
        await json(
          'POST',
          `/containers/create?name=${encodeURIComponent(name)}`,
          AbortSignal.timeout(controlTimeoutMs),
          config,
        );
      } catch (error) {
        if (!(error instanceof EngineFailure) || error.uncertain)
          uncertainCreations.add(name);
        throw error;
      }
      let output: Awaited<ReturnType<typeof attach>> | undefined;
      const waiting = new AbortController();
      try {
        if (signal.aborted) throw new ExecutionError('EXECUTION_CANCELLED');
        if (phase === 'install') {
          output = await attach(name, signal);
        }
        if (signal.aborted) throw new ExecutionError('EXECUTION_CANCELLED');
        await json(
          'POST',
          `/containers/${encodeURIComponent(name)}/start`,
          AbortSignal.timeout(controlTimeoutMs),
        );
        const wait = json(
          'POST',
          `/containers/${encodeURIComponent(name)}/wait?condition=not-running`,
          AbortSignal.any([signal, waiting.signal]),
        );
        const response = output
          ? await Promise.all([wait, output.done]).then(([value]) => value)
          : await wait;
        const value = response.value as {
          StatusCode?: unknown;
          Error?: unknown;
        } | null;
        if (!Number.isSafeInteger(value?.StatusCode) || value!.Error)
          throw new EngineFailure(false);
        if (value!.StatusCode !== 0)
          throw new ExecutionError(
            `SANDBOX_PROCESS_FAILED: ${phase} exited with code ${value!.StatusCode}${output?.diagnostic.code ? ` (${output.diagnostic.code})` : ''}`,
          );
      } catch (error) {
        if (signal.aborted) throw new ExecutionError('EXECUTION_CANCELLED');
        throw error;
      } finally {
        waiting.abort();
        output?.close();
      }
    },
    remove,
    async removeStorageContainers(path: string) {
      for (const label of [
        'dynamic-runtime.workspace',
        'dynamic-runtime.artifact',
      ]) {
        const filters = encodeURIComponent(
          JSON.stringify({ label: [`${label}=${path}`] }),
        );
        const value = (
          await json(
            'GET',
            `/containers/json?all=1&filters=${filters}`,
            AbortSignal.timeout(controlTimeoutMs),
          )
        ).value;
        if (!Array.isArray(value)) throw new EngineFailure(false);
        for (const container of value) {
          if (
            !container ||
            typeof container.Id !== 'string' ||
            !/^[a-f0-9]{64}$/.test(container.Id)
          )
            throw new EngineFailure(false);
          if (!(await remove(container.Id)))
            throw new ExecutionError('SANDBOX_CLEANUP_FAILED');
        }
      }
    },
  };
}
