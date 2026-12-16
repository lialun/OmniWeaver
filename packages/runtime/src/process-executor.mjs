// Entry point of the dedicated single-owner executor image, never an API-server
// module. One job at a time per container also isolates its loopback proxy.
import { executionMemory } from './execution-memory.mjs';
import { createServer, request } from 'node:http';
import { connect, createServer as listenUnix } from 'node:net';
import { once } from 'node:events';
import { reapGuests } from './process-tree.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { join, resolve, dirname, isAbsolute } from 'node:path';
import { createReadStream, createWriteStream, writeSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import {
  lstat,
  chmod,
  chown,
  readlink,
  symlink,
  readFile,
  readdir,
  mkdir,
  rm,
  rename,
  writeFile,
  access,
} from 'node:fs/promises';

const lane = process.env.EXECUTOR_LANE;
const ipc = '/run/omniweaver',
  storage = '/store',
  uid = 10001;
const endpoint = join(ipc, lane + '.sock');
const tmp = ['/tmp', '/control', '/app', '/work'];
const absent = (error) => {
  if (error.code !== 'ENOENT') throw error;
};
const exists = async (name) => Boolean(await lstat(name).catch(absent));
function ensure(ok) {
  if (!ok) throw Error('EXECUTOR_INVALID');
}
async function verify() {
  ensure(
    process.platform === 'linux' &&
      process.getuid() === 0 &&
      (process.ppid === 1 || process.pid === 1) &&
      ['collection', 'workflow', 'auxiliary', 'computation'].includes(lane),
  );
  await access('/.dockerenv');
  ensure(!Object.keys(networkInterfaces()).some((name) => name !== 'lo'));
  const status = await readFile('/proc/self/status', 'utf8');
  ensure(/^NoNewPrivs:\s+1$/m.test(status));
  // Only CHOWN, DAC_OVERRIDE, KILL, SETGID and SETUID for the supervisor.
  const caps = BigInt('0x' + status.match(/^CapEff:\s+([a-f0-9]+)$/m)?.[1]);
  ensure((caps & ~0xe3n) === 0n);
  const mounts = (await readFile('/proc/self/mountinfo', 'utf8'))
    .trim()
    .split('\n');
  ensure(
    mounts.some(
      (line) =>
        line.split(' ')[4] === '/' &&
        line.split(' ')[5].split(',').includes('ro'),
    ),
  );
  for (const path of tmp)
    ensure(
      mounts.some(
        (line) => line.split(' ')[4] === path && line.includes(' - tmpfs '),
      ),
    );
  for (const name of ['memory.max', 'pids.max'])
    ensure(
      Number.isSafeInteger(
        Number(await readFile('/sys/fs/cgroup/' + name, 'utf8')),
      ),
    );
  for (const path of [ipc, storage]) {
    const stat = await lstat(path);
    ensure(stat.isDirectory() && stat.uid === 0);
    await chmod(path, 0o700);
  }
  ensure(!(await exists('/var/run/docker.sock')));
}
async function reset() {
  for (const path of tmp) {
    await chown(path, 0, 0);
    await chmod(path, path === '/tmp' ? 0o1777 : 0o755);
    for (const name of await readdir(path))
      await rm(join(path, name), { recursive: true, force: true });
  }
}
const reap = () => reapGuests(uid);
function recordFatal(phase, error) {
  // Allow only host error identifiers and source locations. Never emit
  // messages, guest code, paths, arguments or data on the fatal path.
  const code = [
    'ESRCH',
    'EIO',
    'EROFS',
    'ENOENT',
    'EPERM',
    'EACCES',
    'EBUSY',
    'ENOTEMPTY',
    'ENOSPC',
    'ENOMEM',
    'EMFILE',
    'EAGAIN',
    'ECONNRESET',
    'EPIPE',
  ].includes(error?.code)
    ? error.code
    : 'INTERNAL';
  const line =
    error?.stack?.match(/process-(?:executor|tree)\.mjs:(\d+):/)?.[1] ?? 0;
  try {
    writeSync(2, 'Executor fatal ' + phase + ' ' + code + ' ' + line + '\n');
  } catch {}
}
process.on('uncaughtExceptionMonitor', (error) =>
  recordFatal('uncaught', error),
);
async function relay(path, remote) {
  const sockets = new Set();
  const server = listenUnix((local) => {
    const peer = connect(remote);
    for (const socket of [local, peer]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        local.destroy();
        peer.destroy();
      });
    }
    local.pipe(peer).pipe(local);
  });
  server.maxConnections = 32;
  server.listen(path);
  await once(server, 'listening');
  await chmod(path, 0o666);
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  };
}
async function activate(id, signal) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: join(ipc, id, 'rpc.sock'),
        method: 'POST',
        path: '/activate',
        agent: false,
        signal,
      },
      (res) => {
        res.resume();
        res.statusCode === 204 ? resolve() : reject(Error('CANCELLED'));
      },
    );
    req.on('error', reject);
    req.end();
  });
}
async function child(job, install, cwd, signal, ci = false) {
  signal.throwIfAborted();
  const proxy = 'http://127.0.0.1:18080';
  const heap = Math.min(
    192,
    Math.max(16, Math.floor((job.memoryBytes * 0.6) / 1048576)),
  );
  const run = spawn(
    process.execPath,
    [
      '--max-old-space-size=' + heap,
      '/opt/guest-runner.mjs',
      install ? 'install' : 'execute',
      ...(ci ? ['ci'] : []),
    ],
    {
      stdio: 'ignore',
      uid,
      gid: uid,
      cwd,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: '/tmp',
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: proxy,
        HTTPS_PROXY: proxy,
        http_proxy: proxy,
        https_proxy: proxy,
      },
      detached: true,
    },
  );
  const kill = () => run.kill('SIGKILL');
  signal.addEventListener('abort', kill, { once: true });
  try {
    if (signal.aborted) kill();
    const [code] = await once(run, 'exit');
    if (code !== 0) throw Error('EXECUTOR_CHILD_FAILED');
  } finally {
    signal.removeEventListener('abort', kill);
    await reap();
  }
}
// Temp directories have independent tmpfs quotas. Only ordinary workspace
// files are copied after all guest processes exit. Never follow guest links.
async function copyFile(from, to) {
  await pipeline(
    createReadStream(from),
    createWriteStream(to, { flags: 'wx', mode: 0o600 }),
  );
}
async function tree(source, target, budget, restore, depth = 0) {
  ensure(depth < 64);
  await mkdir(target, { mode: 0o700 });
  for (const entry of await readdir(source, { encoding: 'buffer' })) {
    const name = entry.toString();
    ensure(entry.equals(Buffer.from(name)) && --budget.entries >= 0);
    const from = join(source, name),
      to = join(target, name);
    const stat = await lstat(from);
    if (stat.isSymbolicLink() && budget.modules) {
      const link = await readlink(from);
      const resolved = resolve(dirname(from), link);
      ensure(!isAbsolute(link) && resolved.startsWith(budget.modules + '/'));
      await symlink(link, to);
    } else if (stat.isDirectory())
      await tree(from, to, budget, restore, depth + 1);
    else {
      ensure(
        stat.isFile() && stat.nlink === 1 && (budget.bytes -= stat.size) >= 0,
      );
      await copyFile(from, to);
      await chmod(
        to,
        budget.modules
          ? stat.mode & 0o111
            ? 0o555
            : 0o444
          : stat.mode & 0o100
            ? 0o700
            : 0o600,
      );
      if (restore) await chown(to, uid, uid);
    }
  }
  if (restore) await chown(target, uid, uid);
  if (budget.modules) await chmod(target, 0o755);
}
async function workspace(job, clear) {
  if (!job.workspaceId) return;
  ensure(
    lane === 'collection' &&
      /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(job.workspaceId),
  );
  const path = join(storage, 'workspace-' + job.workspaceId),
    previous = path + '.previous',
    next = path + '.incoming';
  if (!(await exists(path)) && (await exists(previous)))
    await rename(previous, path);
  for (const stale of [previous, next])
    await rm(stale, { recursive: true, force: true });
  if (clear) {
    await rm(path, { recursive: true, force: true });
    return;
  }
  const cwd = join('/work', job.workspaceId);
  const budget = () => ({
    entries: 8192,
    bytes: Math.min(job.diskBytes, 128 * 1024 * 1024),
  });
  if (await exists(path)) await tree(path, cwd, budget(), true);
  else {
    await mkdir(cwd);
    await chown(cwd, uid, uid);
  }
  return {
    cwd,
    async save() {
      await tree(cwd, next, budget(), false);
      if (await exists(path)) await rename(path, previous);
      await rename(next, path);
      await rm(previous, { recursive: true, force: true });
    },
  };
}
async function copyModules(source, target) {
  const modules = join(source, 'node_modules');
  await tree(
    modules,
    join(target, 'node_modules'),
    { entries: 100000, bytes: 512 * 1024 * 1024, modules },
    false,
  );
}
async function dependencies(job, signal) {
  if (!Object.keys(job.dependencies).length) return;
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        process.version,
        process.arch,
        Object.entries(job.dependencies).sort(),
      ]),
    )
    .digest('hex');
  const cache = join(storage, 'npm-' + key);
  if (await exists(cache)) {
    await copyModules(cache, '/app');
    return;
  }
  const stage = join(storage, 'npm.incoming');
  await rm(stage, { recursive: true, force: true });
  await writeFile(
    '/app/package.json',
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: job.dependencies,
    }),
    { mode: 0o644 },
  );
  const lock = join(storage, 'lock-' + key);
  const ci = await exists(lock);
  if (ci) {
    await copyFile(lock, '/app/package-lock.json');
    await chmod('/app/package-lock.json', 0o644);
  }
  await chown('/app', uid, uid);
  await child(job, true, '/app', signal, ci);
  await chown('/app', 0, 0);
  await chmod('/app', 0o755);
  const stat = await lstat('/app/package-lock.json');
  ensure(stat.isFile() && stat.nlink === 1 && stat.size <= 8 * 1024 * 1024);
  if (!ci) {
    JSON.parse(await readFile('/app/package-lock.json', 'utf8'));
    await rm(lock + '.incoming', { force: true });
    await copyFile('/app/package-lock.json', lock + '.incoming');
    await rename(lock + '.incoming', lock);
  }
  // Cache only the installed tree, never the entry program or workspace.
  ensure((await lstat('/app/node_modules')).isDirectory());
  await mkdir(stage);
  await copyModules('/app', stage);
  const old = (await readdir(storage)).filter((file) =>
    /^npm-[a-f0-9]{64}$/.test(file),
  );
  while (old.length >= 8)
    await rm(join(storage, old.shift()), { recursive: true, force: true });
  await rename(stage, cache);
  await reset();
  await copyModules(cache, '/app');
}
let active;
async function handle(job, clear, signal) {
  const drain = [];
  let status = 204;
  try {
    if (clear) {
      await workspace(job, true);
      return 204;
    }
    ensure(
      typeof job.code === 'string' &&
        Number.isSafeInteger(job.memoryBytes) &&
        Number.isSafeInteger(job.diskBytes),
    );
    const bridge = join(ipc, job.id);
    if (Object.keys(job.dependencies).length) {
      const close = await relay(
        '/control/egress.sock',
        join(bridge, 'egress.sock'),
      );
      try {
        await dependencies(job, signal);
      } finally {
        await close();
      }
    }
    signal.throwIfAborted();
    await activate(job.id, signal);
    drain.push(
      await relay('/control/egress.sock', join(bridge, 'egress.sock')),
    );
    drain.push(await relay('/control/rpc.sock', join(bridge, 'rpc.sock')));
    await writeFile('/app/entry.mjs', job.code, { flag: 'wx', mode: 0o444 });
    const work = await workspace(job, false);
    if (!work) await chown('/work', uid, uid);
    try {
      await child(job, false, work?.cwd ?? '/work', signal);
    } catch {
      status = signal.aborted ? 408 : 422;
    }
    await reap();
    await work?.save();
  } catch (error) {
    if (!signal.aborted)
      console.log(
        'Executor operation failed',
        clear ? 'clear' : 'run',
        [
          'EACCES',
          'EEXIST',
          'ENOENT',
          'EPERM',
          'EINVAL',
          'ENOTDIR',
          'ENOSPC',
          'ECONNRESET',
          'ECONNREFUSED',
          'EPIPE',
        ].includes(error.code)
          ? error.code
          : 'INTERNAL',
        error.stack?.match(/process-executor.mjs:(\d+):/)?.[1] ?? 0,
      );
    status = signal.aborted
      ? 408
      : error.message === 'EXECUTOR_CHILD_FAILED'
        ? 422
        : 507;
  } finally {
    await reap();
    await Promise.all(drain.map((close) => close()));
    await reset();
  }
  return status;
}
await verify();
await reset();
await rm(endpoint, { force: true });
const server = createServer(async (req, res) => {
  let text = '';
  try {
    if (req.method !== 'POST') return res.writeHead(405).end();
    req.setEncoding('utf8');
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 8 * 1024 * 1024) throw Error();
    }
    if (req.url === '/health') {
      res.setHeader(
        'x-execution-memory',
        JSON.stringify(await executionMemory()),
      );
      res.setHeader('x-execution-busy', active ? '1' : '0');
      return res.writeHead(204).end();
    }
    const job = JSON.parse(text);
    ensure(/^ow-[a-f0-9-]{36}$/.test(job.id));
    if (req.url === '/cancel') {
      if (active?.id === job.id) active.controller.abort();
      return res.writeHead(204).end();
    }
    ensure(
      ['/execute', '/clear'].includes(req.url) &&
        Number.isSafeInteger(job.timeoutMs) &&
        job.timeoutMs > 0,
    );
    if (active) return res.writeHead(409).end();
    const controller = new AbortController();
    active = { id: job.id, controller };
    const cancel = () => controller.abort();
    const timeout = setTimeout(cancel, job.timeoutMs);
    const hardStop = setTimeout(() => {
      recordFatal('deadline');
      process.exit(1);
    }, job.timeoutMs + 10000);
    res.once('close', cancel);
    try {
      const status = await handle(job, req.url === '/clear', controller.signal);
      res.writeHead(status).end();
    } catch (error) {
      recordFatal('cleanup', error);
      // Never accept another tenant after uncertain cleanup.
      res.writeHead(503).end();
      process.exit(1);
    } finally {
      clearTimeout(timeout);
      clearTimeout(hardStop);
      res.off('close', cancel);
      active = undefined;
    }
  } catch {
    res.writeHead(400).end();
  }
});
server.listen(endpoint);
await once(server, 'listening');
await chmod(endpoint, 0o600);
