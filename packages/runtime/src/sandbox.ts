import {createExecutorClient,executorDirectory,type ExecutorLane} from './executor-client.ts';
import { spawn } from 'node:child_process';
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
import { CapabilityError, ExecutionError, defaultLimits } from './contracts.ts';
import type { ExecuteOptions, ExecutionPhase, JsonValue } from './contracts.ts';
import {
  clearStorage,
  mountStorage,
  validWorkspaceId,
  lockOwnerIsActive,
  writeLockOwner,
} from './workspace.ts';
import { createEgress } from './egress.ts';
import { readDependencyLock, publishDependencyLock, maxDependencyLockBytes } from './dependency-lock.ts';
import { createDockerEngine, containerConfiguration } from './docker-engine.ts';
interface CleanupOwner {
  workspace?: string;
  release(): Promise<void>;
  attempt?: Promise<void>;
}
const cleanupByCapacity = new WeakMap<{ active: number }, Set<CleanupOwner>>();
class GuestError extends ExecutionError {}
/** Safe preparation context; never return shell output, paths or guest data. */
export function preparationFailure(
  error: unknown,
  stage: 'image' | 'control' | 'artifact' | 'workspace' | 'execute',
) {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String(error.code)
      : '';
  return new ExecutionError(
    `SANDBOX_PREPARATION_FAILED: stage=${stage}${/^(ENOSPC|EACCES|EROFS|ENOENT|EMFILE|EBUSY)$/.test(code) ? ` code=${code}` : ''}`,
  );
}
export interface NodeRuntimeOptions {
  /** Trusted Linux host directory, never a guest-provided path. */
  root: string;
  image?: string;
  lane?:ExecutorLane;
  maxConcurrent?: number;
  /** Share a capacity counter across trusted hosts with distinct workspaces. */
  sharedSlots?: { active: number };
  artifactBytes?: number;
  maxArtifacts?: number;
  installConnect?: ExecuteOptions['connect'];
}
export function createNodeRuntime(config: NodeRuntimeOptions) {
  const root = resolve(config.root);
  const bridge = executorDirectory();
  const executor = bridge ? createExecutorClient(bridge,config.lane??'collection') : undefined;
  if (root.includes(',') || root.includes('\n'))
    throw new ExecutionError('SANDBOX_STORAGE_INVALID');
  const slots = config.sharedSlots ?? { active: 0 };
  let capacityCleanup = cleanupByCapacity.get(slots);
  if (!capacityCleanup) {
    capacityCleanup = new Set();
    cleanupByCapacity.set(slots, capacityCleanup);
  }
  const cleanupOwners = capacityCleanup;
  async function retryOwnedCleanup(signal?: AbortSignal, workspacePath?: string) {
    if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError');
    const owners = [...cleanupOwners].filter(owner => workspacePath === undefined || owner.workspace === workspacePath);
    if (!owners.length) return;
    const attempt = Promise.allSettled(owners.map(owner => {
      owner.attempt ??= Promise.resolve().then(() => owner.release()).then(() => {
        cleanupOwners.delete(owner);
      }).finally(() => { owner.attempt = undefined; });
      return owner.attempt;
    })).then(() => {});
    if (!signal) return await attempt;
    await new Promise<void>((resolve, reject) => {
      const abortWait = () => {
        signal.removeEventListener('abort', abortWait);
        reject(new DOMException('The operation was aborted', 'AbortError'));
      };
      signal.addEventListener('abort', abortWait, { once: true });
      if (signal.aborted) abortWait();
      // Caller cancellation releases only its wait. The original execution
      // owns this independent mutation/close attempt through its completion.
      void attempt.then(() => { signal.removeEventListener('abort', abortWait); resolve(); });
    });
  }
  let image: Promise<string> | undefined;
  let engine: ReturnType<typeof createDockerEngine> | undefined;
  async function imageId() {
    image ??= (async () => {
      if (process.platform !== 'linux')
        throw new ExecutionError('SANDBOX_REQUIRES_LINUX');
      engine ??= createDockerEngine();
      return await engine.imageId(config.image ?? 'omniweaver-executor:node24');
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
    const phase = (value: ExecutionPhase) => {
      try {
        options.onPhase?.(value);
      } catch {
        // An optional diagnostic sink cannot own execution or cleanup.
      }
    };
    const limits = { ...defaultLimits, ...options.limits };
    for (const value of Object.values(limits))
      if (!Number.isSafeInteger(value) || value <= 0)
        throw new ExecutionError('INVALID_LIMIT');
    if (options.workspaceId) validWorkspaceId(options.workspaceId);
    if (options.signal?.aborted) throw new ExecutionError('EXECUTION_CANCELLED');
    const capacitySignal =
      options.signal ??
      (config.sharedSlots ? AbortSignal.timeout(limits.timeoutMs) : undefined);
    phase('capacity');
    await retryOwnedCleanup(capacitySignal);
    while (slots.active >= (config.maxConcurrent ?? 4)) {
      if ((!options.waitForCapacity && !config.sharedSlots) || !capacitySignal)
        throw new ExecutionError('EXECUTION_LIMIT');
      await delay(100, undefined, { signal: capacitySignal });
      await retryOwnedCleanup(capacitySignal);
    }
    if (capacitySignal?.aborted) throw new DOMException('The operation was aborted', 'AbortError');
    if (options.signal?.aborted) throw new ExecutionError('EXECUTION_CANCELLED');
    // Materialize potentially large inputs only after waiting for a slot.
    if (JSON.stringify(options.input).length > limits.maxMessageChars) throw new ExecutionError('INPUT_LIMIT');
    slots.active++;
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
    let execution: Promise<void> | undefined;
    let watchdog: ReturnType<typeof spawn> | undefined;
    const started = Date.now();
    let control: string | undefined;
    let workspace: Awaited<ReturnType<typeof mountStorage>> | undefined;
    let artifact: Awaited<ReturnType<typeof mountStorage>> | undefined;
    let rpc: ReturnType<typeof createServer> | undefined;
    let egress: ReturnType<typeof createEgress> | undefined;
    const activeCalls = new Set<Promise<unknown>>();
    let stopResult = (_error: Error) => {};
    let preparationStage:
      'image' | 'control' | 'artifact' | 'workspace' | 'execute' = 'image';
    async function releaseStorage() {
      watchdog?.kill();
      const cleanup = await Promise.allSettled([
        workspace?.close(), artifact?.close(),
        control ? rm(control, { recursive: true, force: true }) : Promise.resolve(),
      ]);
      if (cleanup.some(result => result.status === 'rejected'))
        throw new ExecutionError('SANDBOX_CLEANUP_FAILED');
    }
    try {
      phase('image');
      let pinnedImage='';
      if (!executor) {
        pinnedImage = await imageId();
        watchdog = spawn(
          process.execPath,
          [
            fileURLToPath(new URL('./watchdog.mjs', import.meta.url)),
            name,
            String(Math.max(1, limits.timeoutMs - (Date.now() - started))),
            engine!.socketPath,
          ],
          { detached: true, stdio: 'ignore', env: process.env },
        );
        watchdog.on('error', () => abort.abort());
        watchdog.unref();
      }
      if (abort.signal.aborted) throw new ExecutionError('EXECUTION_CANCELLED');
      preparationStage = 'control';
      phase('control');
      await mkdir(root, { recursive: true, mode: 0o700 });
      const rootStat = await lstat(root);
      if (
        rootStat.isSymbolicLink() ||
        rootStat.uid !== process.getuid?.() ||
        (rootStat.mode & 0o077) !== 0
      )
        throw new ExecutionError('SANDBOX_STORAGE_INVALID');
      if(bridge){
        const stat=await lstat(bridge);
        if(!stat.isDirectory()||stat.uid!==process.getuid?.()||(stat.mode&0o077)!==0)
          throw new ExecutionError('SANDBOX_STORAGE_INVALID');
        control=join(bridge,name);
        await mkdir(control,{mode:0o700});
      }else{
      control = await mkdtemp(join(root, 'control-'));
      await chmod(control, 0o755);
      await writeFile(
        join(control, 'runner.mjs'),
        await readFile(new URL('./guest-runner.mjs', import.meta.url)),
        { mode: 0o444 },
      );
      }
      let executing = false;
      egress = createEgress(
        async (hostname, port, signal) => {
          const connect = executing
            ? options.connect
            : (config.installConnect ?? options.connect);
          if (!connect) throw new ExecutionError('NETWORK_DENIED');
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
          if(executor && !executing && !finished && !abort.signal.aborted && req.url==='/activate' && req.method==='POST'){
            phase('workspace');
            executing=true;
            preparationStage='execute';
            phase('execute');
            res.writeHead(204).end();
            return;
          }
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
              // A body may finish after another request returned the guest's
              // result. It must not start new host work after that boundary.
              if (finished || abort.signal.aborted)
                throw new CapabilityError('EXECUTION_CANCELLED');
              const invocation = Promise.resolve().then(() => {
                if (finished || abort.signal.aborted)
                  throw new CapabilityError('EXECUTION_CANCELLED');
                return options.capabilities[message.name](
                  message.args,
                  abort.signal,
                );
              });
              activeCalls.add(invocation);
              try {
                value = await invocation;
              } finally {
                activeCalls.delete(invocation);
              }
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
      phase('artifact');
      if(executor){
        execution=executor.operate('/execute',{
          id:name,workspaceId:options.workspaceId,
          timeoutMs:Math.max(1,limits.timeoutMs-(Date.now()-started)),
          memoryBytes:limits.memoryBytes,diskBytes:limits.diskBytes,
          dependencies:options.prepared.dependencies??{},code:options.prepared.code,
        },abort.signal);
      }else{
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
                await delay(100, undefined, { signal: abort.signal });
                continue;
              }
              try {
                await writeLockOwner(lockGuard);
              } catch (error) {
                await rm(lockGuard, { recursive: true, force: true });
                throw error;
              }
              break;
            }
            try {
              const lock = await readDependencyLock(lockPath);
              if (lock)
                await writeFile(join(app, 'package-lock.json'), lock, {
                  mode: 0o644,
                });
              const installConfig = containerConfiguration(
                pinnedImage,
                limits,
                control,
                app,
                true,
                undefined,
                Boolean(lock),
              );
              containerAttempted = true;
              await engine!.run(name, installConfig, abort.signal, 'install');
              if (!(await engine!.remove(name)))
                throw new ExecutionError('SANDBOX_CLEANUP_FAILED');
              // Never follow a guest-created symlink while retaining the dependency lock.
              const file = await open(
                join(app, 'package-lock.json'),
                constants.O_RDONLY | constants.O_NOFOLLOW,
              );
              try {
                const stat = await file.stat();
                if (!stat.isFile() || stat.size > maxDependencyLockBytes)
                  throw new ExecutionError('SANDBOX_LOCK_INVALID');
                const resolved = await file.readFile('utf8');
                await publishDependencyLock(lockPath, resolved);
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
        phase('workspace');
        if (options.workspaceId)
          workspace = await mountStorage(
            join(root, 'workspaces'),
            options.workspaceId,
            limits.diskBytes,
          );
        executing = true;
        preparationStage = 'execute';
        phase('execute');
        containerAttempted = true;
        execution = engine!.run(
          name,
          containerConfiguration(
            pinnedImage,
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
      }
      const aborted = new Promise<never>((_ok, fail) => {
        const reject = () =>
          fail(new ExecutionError(timedOut ? 'SANDBOX_TIMEOUT' : 'EXECUTION_CANCELLED'));
        abort.signal.addEventListener('abort', reject, { once: true });
        if (abort.signal.aborted) reject();
      });
      const exited = execution.then(
        () =>
          new Promise<never>((_ok, fail) =>
            setTimeout(() => fail(new ExecutionError('OUTPUT_INVALID')), 50),
          ),
      );
      const output=await Promise.race([result, aborted, exited]);
      // A result message is provisional until the sidecar has reaped every
      // descendant and published its private workspace.
      if(executor) await Promise.race([execution,aborted]);
      return output;
    } catch (error) {
      if (error instanceof GuestError) throw error;
      if (timedOut) throw new ExecutionError('SANDBOX_TIMEOUT');
      if (options.signal?.aborted) throw new ExecutionError('EXECUTION_CANCELLED');
      if (error instanceof ExecutionError) throw error;
      throw preparationFailure(error, preparationStage);
    } finally {
      phase('cleanup');
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      abort.abort();
      stopResult(new ExecutionError('EXECUTION_CANCELLED'));
      // Creation/start may have committed after caller cancellation. Drain their
      // acknowledgements before checking removal or releasing mounted storage.
      await execution?.catch(() => {});
      // Kill every descendant in the cgroup before unmounting either filesystem.
      let killed = !containerAttempted;
      if (containerAttempted) {
        try {
          killed = await engine!.remove(name);
        } catch {
          /* The independent watchdog remains armed when daemon state is unknown. */
        }
      }
      rpc?.closeAllConnections();
      rpc?.close();
      await egress?.close();
      // Aborting the guest does not roll back a durable host operation. Keep
      // its admission/workspace ownership until every started call settles.
      await Promise.allSettled([...activeCalls]);
      const release = async () => {
        if (!killed) {
          killed = await engine!.remove(name);
          if (!killed) throw new ExecutionError('SANDBOX_CLEANUP_FAILED');
        }
        await releaseStorage();
        slots.active--;
      };
      try {
        if (!killed) throw new ExecutionError('SANDBOX_CLEANUP_FAILED');
        await release();
      } catch {
        // These are still-owned executions, bounded by the existing capacity.
        // A later caller shares their original delete/close attempt; no guest
        // or filesystem ownership is replaced on a lost acknowledgement.
        cleanupOwners.add({
          workspace: options.workspaceId ? join(root, 'workspaces', options.workspaceId) : undefined,
          release,
        });
        throw new ExecutionError('SANDBOX_CLEANUP_FAILED');
      }
    }
  }
  return {
    execute,
    async status() {
      try {
        if(executor)return {available:true,...await executor.status()};
        return {available:true,image:await imageId()};
      } catch (error) {
        return {
          available: false,
          error:
            error instanceof ExecutionError
              ? error.message
              : 'SANDBOX_UNAVAILABLE',
        };
      }
    },
    async clearWorkspace(id: string) {
      validWorkspaceId(id);
      await retryOwnedCleanup(undefined, join(root, 'workspaces', id));
      if(executor)return executor.operate('/clear',{id:'ow-'+randomUUID(),workspaceId:id,timeoutMs:30000});
      return clearStorage(join(root, 'workspaces'), id);
    },
  };
}
const defaultRuntime = createNodeRuntime({
  root: process.env.RUNTIME_DATA_DIR ?? resolve('data/runtime'),
  image: process.env.RUNTIME_IMAGE,
});
export const execute = defaultRuntime.execute;
