import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  rm,
  chmod,
  lstat,
  readdir,
} from 'node:fs/promises';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { CapabilityError, defaultLimits } from './contracts.ts';
import type { ExecuteOptions, JsonValue, RuntimeLimits } from './contracts.ts';
import {
  clearStorage,
  mountStorage,
  validWorkspaceId,
  lockOwnerIsActive,
  writeLockOwner,
} from './workspace.ts';
import { createEgress } from './egress.ts';
const exec = promisify(execFile);
class GuestError extends Error {}
/** Safe preparation context; never return shell output, paths or guest data. */
export function preparationFailure(error: unknown, stage: 'image' | 'control' | 'artifact' | 'workspace' | 'execute') {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  return new Error(`SANDBOX_PREPARATION_FAILED: stage=${stage}${/^(ENOSPC|EACCES|EROFS|ENOENT|EMFILE|EBUSY)$/.test(code) ? ` code=${code}` : ''}`);
}
export interface NodeRuntimeOptions {
  /** Trusted Linux host directory, never a guest-provided path. */
  root: string;
  image?: string;
  maxConcurrent?: number;
  artifactBytes?: number;
  maxArtifacts?: number;
  installConnect?: ExecuteOptions['connect'];
}
export function containerArguments(
  image: string,
  name: string,
  limits: RuntimeLimits,
  control: string,
  app: string,
  install: boolean,
  workspace?: { path: string; id: string },
) {
  const args = [
    'run',
    '--rm',
    '--log-driver=none',
    '--name',
    name,
    '--runtime=runsc',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--user=1000:1000',
    '--ipc=private',
    '--cgroupns=private',
    '--pids-limit',
    String(limits.pids),
    '--memory',
    String(limits.memoryBytes),
    '--memory-swap',
    String(limits.memoryBytes),
    '--cpus',
    String(limits.cpuCount),
    '--ulimit',
    'nofile=256:256',
    '--tmpfs',
    `/tmp:rw,nosuid,nodev,size=${Math.min(limits.diskBytes, 64 * 1024 * 1024)},mode=1777`,
    '--mount',
    `type=bind,src=${control},dst=/control,readonly`,
    '--mount',
    `type=bind,src=${app},dst=/app${install ? '' : ',readonly'}`,
    '--label',
    `dynamic-runtime.artifact=${app}`,
    '--env',
    'HOME=/tmp',
    '--env',
    'HTTP_PROXY=http://127.0.0.1:18080',
    '--env',
    'HTTPS_PROXY=http://127.0.0.1:18080',
    '--env',
    'http_proxy=http://127.0.0.1:18080',
    '--env',
    'https_proxy=http://127.0.0.1:18080',
    '--env',
    'NODE_USE_ENV_PROXY=1',
  ];
  if (workspace)
    args.push(
      '--label',
      `dynamic-runtime.workspace=${workspace.path}`,
      '--mount',
      `type=bind,src=${workspace.path},dst=/work/${workspace.id}`,
      '--workdir',
      `/work/${workspace.id}`,
    );
  else
    args.push(
      '--tmpfs',
      `/work:rw,nosuid,nodev,size=${limits.diskBytes},mode=1777`,
      '--workdir',
      '/work',
    );
  args.push(
    image,
    'node',
    '/control/runner.mjs',
    install ? 'install' : 'execute',
  );
  return args;
}
function dockerRun(
  args: string[],
  signal: AbortSignal,
  phase: 'install' | 'execute',
) {
  return new Promise<void>((resolve, reject) => {
    let diagnostic: string | undefined;
    let tail = '';
    const child = spawn('docker', args, {
      stdio: ['ignore', 'ignore', phase === 'install' ? 'pipe' : 'ignore'],
      env: process.env,
      signal,
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      const text = tail + chunk;
      const reported =
        /(?:^|\n)OW_INSTALL_CODE:([A-Z0-9_]{2,40})(?:\r?\n|$)/.exec(text)?.[1];
      if (
        reported &&
        [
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
        ].includes(reported)
      )
        diagnostic = reported;
      tail = text.slice(-128);
    });
    child.once('error', () =>
      reject(
        new Error(
          signal.aborted ? 'EXECUTION_CANCELLED' : 'SANDBOX_UNAVAILABLE',
        ),
      ),
    );
    child.once('close', (code, exitSignal) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              signal.aborted
                ? 'EXECUTION_CANCELLED'
                : `SANDBOX_PROCESS_FAILED: ${phase} exited with ${
                    code === null
                      ? `signal ${exitSignal ?? 'unknown'}`
                      : `code ${code}`
                  }${diagnostic ? ` (${diagnostic})` : ''}`,
            ),
          ),
    );
  });
}
export function createNodeRuntime(config: NodeRuntimeOptions) {
  const root = resolve(config.root);
  if (root.includes(',') || root.includes('\n'))
    throw new Error('SANDBOX_STORAGE_INVALID');
  let active = 0;
  let image: Promise<string> | undefined;
  async function imageId() {
    image ??= (async () => {
      if (process.platform !== 'linux')
        throw new Error('SANDBOX_REQUIRES_LINUX');
      const runtimes = JSON.parse(
        (
          await exec('docker', ['info', '--format', '{{json .Runtimes}}'], {
            timeout: 10000,
          })
        ).stdout,
      );
      if (!Object.hasOwn(runtimes, 'runsc'))
        throw new Error('SANDBOX_GVISOR_REQUIRED');
      const args = runtimes.runsc.runtimeArgs ?? [];
      if (!args.includes('--host-uds=open') && !args.includes('--host-uds=all'))
        throw new Error('SANDBOX_BRIDGE_REQUIRED');
      const id = (
        await exec(
          'docker',
          [
            'image',
            'inspect',
            config.image ?? 'omniweaver-executor:node24',
            '--format',
            '{{.Id}}',
          ],
          { timeout: 10000 },
        )
      ).stdout.trim();
      if (!/^sha256:[a-f0-9]{64}$/.test(id))
        throw new Error('SANDBOX_IMAGE_INVALID');
      return id;
    })().catch((error) => {
      image = undefined;
      throw error;
    });
    return image;
  }
  async function trimArtifacts() {
    const directory = join(root, 'artifacts');
    const files = await readdir(directory).catch(() => [] as string[]);
    const ready = (
      await Promise.all(
        files
          .filter((f) => f.endsWith('.ready'))
          .map(async (f) => {
            const stat = await lstat(join(directory, f)).catch(() => undefined);
            return stat?.isFile() ? { f, time: stat.mtimeMs } : undefined;
          }),
      )
    ).filter((entry): entry is { f: string; time: number } => Boolean(entry));
    ready.sort((a, b) => b.time - a.time);
    for (const entry of ready.slice(
      Math.max(1, (config.maxArtifacts ?? 16) - 1),
    )) {
      const id = entry.f.slice(0, -6);
      // Acquire the same lock as execution before removing a cache entry. A directory
      // snapshot alone can race with a newly mounted, actively executing artifact.
      const stat = await lstat(join(directory, id + '.img')).catch(
        () => undefined,
      );
      if (!stat?.isFile()) continue;
      let storage: Awaited<ReturnType<typeof mountStorage>>;
      try {
        storage = await mountStorage(directory, id, stat.size);
      } catch (error) {
        if (error instanceof Error && error.message === 'WORKSPACE_BUSY')
          continue;
        throw error;
      }
      try {
        await rm(join(directory, entry.f), { force: true });
      } finally {
        await storage.close(true);
      }
    }
  }
  async function execute(options: ExecuteOptions): Promise<JsonValue> {
    const limits = { ...defaultLimits, ...options.limits };
    for (const value of Object.values(limits))
      if (!Number.isSafeInteger(value) || value <= 0)
        throw new Error('INVALID_LIMIT');
    if (options.workspaceId) validWorkspaceId(options.workspaceId);
    if (options.signal?.aborted) throw new Error('EXECUTION_CANCELLED');
    const input = JSON.stringify(options.input);
    if (input.length > limits.maxMessageChars) throw new Error('INPUT_LIMIT');
    while (active >= (config.maxConcurrent ?? 4)) {
      if (!options.waitForCapacity || !options.signal)
        throw new Error('EXECUTION_LIMIT');
      await delay(100, undefined, { signal: options.signal });
    }
    if (options.signal?.aborted) throw new Error('EXECUTION_CANCELLED');
    active++;
    const abort = new AbortController();
    let timedOut = false;
    const cancel = () => abort.abort();
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) abort.abort();
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, limits.timeoutMs);
    const name = 'ow-' + randomUUID();
    let containerAttempted = false;
    let watchdog: ReturnType<typeof spawn> | undefined;
    const started = Date.now();
    let control: string | undefined;
    let workspace: Awaited<ReturnType<typeof mountStorage>> | undefined;
    let artifact: Awaited<ReturnType<typeof mountStorage>> | undefined;
    let rpc: ReturnType<typeof createServer> | undefined;
    let egress: ReturnType<typeof createEgress> | undefined;
    let stopResult = (_error: Error) => {};
    let preparationStage: 'image' | 'control' | 'artifact' | 'workspace' | 'execute' = 'image';
    try {
      const pinnedImage = await imageId();
      watchdog = spawn(
        process.execPath,
        [
          fileURLToPath(new URL('./watchdog.mjs', import.meta.url)),
          name,
          String(Math.max(1, limits.timeoutMs - (Date.now() - started))),
        ],
        { detached: true, stdio: 'ignore', env: process.env },
      );
      watchdog.on('error', () => abort.abort());
      watchdog.unref();
      if (abort.signal.aborted) throw new Error('EXECUTION_CANCELLED');
      preparationStage = 'control';
      await mkdir(root, { recursive: true, mode: 0o700 });
      const rootStat = await lstat(root);
      if (
        rootStat.isSymbolicLink() ||
        rootStat.uid !== process.getuid?.() ||
        (rootStat.mode & 0o077) !== 0
      )
        throw new Error('SANDBOX_STORAGE_INVALID');
      control = await mkdtemp(join(root, 'control-'));
      await chmod(control, 0o755);
      await writeFile(
        join(control, 'runner.mjs'),
        await readFile(new URL('./guest-runner.mjs', import.meta.url)),
        { mode: 0o444 },
      );
      let executing = false;
      egress = createEgress(
        async (hostname, port, signal) => {
          const connect = executing
            ? options.connect
            : (config.installConnect ?? options.connect);
          if (!connect) throw new Error('NETWORK_DENIED');
          return connect(hostname, port, signal);
        },
        abort.signal,
        limits.maxNetworkBytes,
      );
      await new Promise<void>((ok, fail) => {
        egress!.server.once('error', fail);
        egress!.server.listen(join(control!, 'egress.sock'), ok);
      });
      await chmod(join(control, 'egress.sock'), 0o666);
      let calls = 0,
        pending = 0,
        finished = false;
      const result = new Promise<JsonValue>((ok, fail) => {
        stopResult = fail;
        rpc = createServer(async (req, res) => {
          if (!executing || finished || abort.signal.aborted) {
            res.writeHead(410);
            res.end();
            return;
          }
          let bytes = 0;
          const chunks: Buffer[] = [];
          try {
            if (++pending > 16) throw new CapabilityError('CALL_LIMIT');
            for await (const value of req) {
              const chunk = Buffer.from(value);
              bytes += chunk.length;
              if (bytes > limits.maxMessageChars)
                throw new CapabilityError('MESSAGE_LIMIT');
              chunks.push(chunk);
            }
            const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            let value: unknown = null;
            if (req.url === '/input') {
              value = {
                input: options.input,
                contextFactory: options.contextFactory,
              };
            } else if (req.url === '/call') {
              if (++calls > limits.maxCalls)
                throw new CapabilityError('CALL_LIMIT');
              if (
                typeof message.name !== 'string' ||
                !Object.hasOwn(options.capabilities, message.name)
              )
                throw new CapabilityError('CAPABILITY_DENIED');
              if (!Array.isArray(message.args))
                throw new CapabilityError('INVALID_ARGUMENTS');
              value = await options.capabilities[message.name](
                message.args,
                abort.signal,
              );
            } else if (req.url === '/result') {
              if (!Object.hasOwn(message, 'value'))
                throw new CapabilityError('OUTPUT_INVALID');
              finished = true;
              ok(message.value);
            } else if (req.url === '/error') {
              finished = true;
              fail(
                new GuestError(
                  typeof message.message === 'string'
                    ? message.message.slice(0, 1000)
                    : 'GUEST_FAILED',
                ),
              );
            } else throw new CapabilityError('CAPABILITY_DENIED');
            const json = JSON.stringify(value);
            if (json === undefined || json.length > limits.maxMessageChars)
              throw new CapabilityError('MESSAGE_LIMIT');
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(json);
          } catch (error) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error:
                  error instanceof CapabilityError
                    ? error.message.slice(0, 256)
                    : 'CAPABILITY_FAILED',
              }),
            );
          } finally {
            pending--;
          }
        });
        rpc.requestTimeout = 10000;
        rpc.headersTimeout = 5000;
        rpc.maxConnections = 32;
      });
      // Avoid unhandled rejection while preparation is in progress.
      void result.catch(() => {});
      await new Promise<void>((ok, fail) => {
        rpc!.once('error', fail);
        rpc!.listen(join(control!, 'rpc.sock'), ok);
      });
      await chmod(join(control, 'rpc.sock'), 0o666);
      preparationStage = 'artifact';
      let app = join(control, 'app');
      const dependencies = options.prepared.dependencies ?? {};
      if (Object.keys(dependencies).length) {
        const id = createHash('sha256')
          .update(pinnedImage)
          .update(options.prepared.code)
          .update(JSON.stringify(Object.entries(dependencies).sort()))
          .digest('hex');
        const directory = join(root, 'artifacts');
        const lockDirectory = join(root, 'locks');
        await mkdir(lockDirectory, { recursive: true, mode: 0o700 });
        const lockKey = createHash('sha256')
          .update(pinnedImage)
          .update(JSON.stringify(Object.entries(dependencies).sort()))
          .digest('hex');
        const lockPath = join(lockDirectory, lockKey + '.json');
        // Multiple isolated jobs may use the same compiled module. The artifact
        // lock protects installation and eviction; it is not a source workspace.
        // Wait within this execution's deadline rather than rejecting its caller.
        while (true) {
          abort.signal.throwIfAborted();
          try {
            artifact = await mountStorage(
              directory,
              id,
              config.artifactBytes ?? 512 * 1024 * 1024,
            );
            break;
          } catch (error) {
            if (!(error instanceof Error) || error.message !== 'WORKSPACE_BUSY')
              throw error;
            await delay(100, undefined, { signal: abort.signal });
          }
        }
        app = artifact.path;
        const ready = join(directory, id + '.ready');
        const exists = await lstat(ready)
          .then((s) => s.isFile())
          .catch(() => false);
        if (!exists) {
          await trimArtifacts();
          // The failed artifact is reset without following any guest-created symlinks.
          for (const file of await readdir(app))
            await rm(join(app, file), { recursive: true, force: true });
          await writeFile(
            join(app, 'package.json'),
            JSON.stringify({ private: true, type: 'module', dependencies }),
            { mode: 0o644 },
          );
          await writeFile(join(app, 'entry.mjs'), options.prepared.code, {
            mode: 0o644,
          });
          const lockGuard = lockPath + '.guard';
          while (true) {
            abort.signal.throwIfAborted();
            try {
              await mkdir(lockGuard);
              await writeLockOwner(lockGuard);
              break;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
                throw error;
              const owner = Number(
                await readFile(join(lockGuard, 'pid'), 'utf8').catch(() => '0'),
              );
              if (!(await lockOwnerIsActive(owner, lockGuard))) {
                await rm(lockGuard, { recursive: true, force: true });
                continue;
              }
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          }
          try {
            const lock = await readFile(lockPath, 'utf8').catch(
              () => undefined,
            );
            if (lock)
              await writeFile(join(app, 'package-lock.json'), lock, {
                mode: 0o644,
              });
            const installArgs = containerArguments(
              pinnedImage,
              name,
              limits,
              control,
              app,
              true,
            );
            if (lock) installArgs.push('ci');
            containerAttempted = true;
            await dockerRun(installArgs, abort.signal, 'install');
            // Never follow a guest-created symlink while retaining the dependency lock.
            const file = await open(
              join(app, 'package-lock.json'),
              constants.O_RDONLY | constants.O_NOFOLLOW,
            );
            try {
              const stat = await file.stat();
              if (!stat.isFile() || stat.size > 8 * 1024 * 1024)
                throw new Error('SANDBOX_LOCK_INVALID');
              const resolved = await file.readFile('utf8');
              JSON.parse(resolved);
              // Atomic first-writer wins; concurrent artifacts with the same dependency set reuse this lock next time.
              await writeFile(lockPath, resolved, {
                mode: 0o600,
                flag: 'wx',
              }).catch((error) => {
                if (error.code !== 'EEXIST') throw error;
              });
            } finally {
              await file.close();
            }

            // Lockfile stays in the immutable artifact. No host npm invocation or archive extraction.
            await writeFile(ready, pinnedImage, { mode: 0o600 });
          } finally {
            await rm(lockGuard, { recursive: true, force: true });
          }
        }
      } else {
        await mkdir(app);
        await writeFile(join(app, 'entry.mjs'), options.prepared.code, {
          mode: 0o444,
        });
      }
      preparationStage = 'workspace';
      if (options.workspaceId)
        workspace = await mountStorage(
          join(root, 'workspaces'),
          options.workspaceId,
          limits.diskBytes,
        );
      executing = true;
      preparationStage = 'execute';
      containerAttempted = true;
      const execution = dockerRun(
        containerArguments(
          pinnedImage,
          name,
          limits,
          control,
          app,
          false,
          workspace
            ? { path: workspace.path, id: options.workspaceId! }
            : undefined,
        ),
        abort.signal,
        'execute',
      );
      const aborted = new Promise<never>((_ok, fail) => {
        const reject = () =>
          fail(new Error(timedOut ? 'SANDBOX_TIMEOUT' : 'EXECUTION_CANCELLED'));
        abort.signal.addEventListener('abort', reject, { once: true });
        if (abort.signal.aborted) reject();
      });
      const exited = execution.then(
        () =>
          new Promise<never>((_ok, fail) =>
            setTimeout(() => fail(new Error('OUTPUT_INVALID')), 50),
          ),
      );
      return await Promise.race([result, aborted, exited]);
    } catch (error) {
      if (error instanceof GuestError) throw error;
      if (timedOut) throw new Error('SANDBOX_TIMEOUT');
      if (options.signal?.aborted) throw new Error('EXECUTION_CANCELLED');
      if (
        error instanceof Error &&
        /^(SANDBOX_|WORKSPACE_|DISK_|INPUT_|OUTPUT_|GUEST_|ENTRY_|CALL_|CAPABILITY_|EXECUTION_)/.test(
          error.message,
        )
      )
        throw error;
      throw preparationFailure(error, preparationStage);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      abort.abort();
      stopResult(new Error('EXECUTION_CANCELLED'));
      // Kill every descendant in the cgroup before unmounting either filesystem.
      let killed = !containerAttempted;
      try {
        let remaining = await exec(
          'docker',
          ['ps', '-aq', '--filter', `name=^${name}$`],
          { timeout: 10000 },
        );
        if (remaining.stdout.trim()) {
          await exec('docker', ['rm', '-f', name], { timeout: 10000 }).catch(
            () => {},
          );
          // Auto-removal and an attached client's signal can race with docker rm.
          for (let attempt = 0; attempt < 10; attempt++) {
            remaining = await exec(
              'docker',
              ['ps', '-aq', '--filter', `name=^${name}$`],
              { timeout: 10000 },
            );
            if (!remaining.stdout.trim()) break;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        killed = !remaining.stdout.trim();
      } catch {
        /* The independent watchdog remains armed when daemon state is unknown. */
      }
      rpc?.closeAllConnections();
      rpc?.close();
      egress?.close();
      if (!killed) {
        active--;
        throw new Error('SANDBOX_CLEANUP_FAILED');
      }
      watchdog?.kill();
      const cleanup = await Promise.allSettled([
        workspace?.close(),
        artifact?.close(),
        control
          ? rm(control, { recursive: true, force: true })
          : Promise.resolve(),
      ]);
      active--;
      if (cleanup.some((result) => result.status === 'rejected'))
        throw new Error('SANDBOX_CLEANUP_FAILED');
    }
  }
  return {
    execute,
    async status() {
      try {
        return { available: true, image: await imageId() };
      } catch (error) {
        return {
          available: false,
          error:
            error instanceof Error && /^[A-Z][A-Z_]+$/.test(error.message)
              ? error.message
              : 'SANDBOX_UNAVAILABLE',
        };
      }
    },
    clearWorkspace(id: string) {
      return clearStorage(join(root, 'workspaces'), id);
    },
  };
}
const defaultRuntime = createNodeRuntime({
  root: process.env.RUNTIME_DATA_DIR ?? resolve('data/runtime'),
  image: process.env.RUNTIME_IMAGE,
});
export const execute = defaultRuntime.execute;
export const clearWorkspace = defaultRuntime.clearWorkspace;
export const runtimeStatus = defaultRuntime.status;
