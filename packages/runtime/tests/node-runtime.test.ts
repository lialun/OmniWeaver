import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNodeRuntime, compile, moduleImports } from '../src/index.ts';
import { preparationFailure } from '../src/sandbox.ts';
import { containerConfiguration } from '../src/docker-engine.ts';
import { defaultLimits } from '../src/contracts.ts';
import { createEgress } from '../src/egress.ts';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, createServer } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
const contract = {
  moduleName: 'test-sdk',
  declarations: '',
  entryCheck:
    "import entry from './entry.js'; const fn: (ctx: any) => unknown = entry; export { fn };",
};
test(
  'workspace clearing uses the execution lock and can remove an unmountable image',
  { skip: process.platform !== 'linux' || process.getuid?.() !== 0 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'ow-clear-workspace-'));
    const workspaces = join(root, 'workspaces');
    const id = 'fixture';
    const lock = join(workspaces, id + '.lock');
    const runtime = createNodeRuntime({ root });
    try {
      await mkdir(join(workspaces, id), { recursive: true });
      await writeFile(join(workspaces, id + '.img'), 'incomplete image');
      await mkdir(lock);
      await writeFile(join(lock, 'pid'), String(process.pid));
      await assert.rejects(runtime.clearWorkspace(id), /WORKSPACE_BUSY/);
      await rm(lock, { recursive: true });
      await runtime.clearWorkspace(id);
      await runtime.clearWorkspace(id);
      assert.deepEqual(await readdir(workspaces), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
test('preparation failures retain safe stage and errno without host or guest details', () => {
  const failure = preparationFailure(
    {
      code: 'ENOSPC',
      message: 'private host path',
      stderr: 'secret guest output',
    },
    'workspace',
  );
  assert.equal(
    failure.message,
    'SANDBOX_PREPARATION_FAILED: stage=workspace code=ENOSPC',
  );
  assert.equal(
    preparationFailure({ code: 'secret', stderr: 'private' }, 'image').message,
    'SANDBOX_PREPARATION_FAILED: stage=image',
  );
});
test('compile reuse keeps caller limits, declarations and mutable results independent', async () => {
  const code = 'export default async () => ({ ok: true });';
  const dependencies = { 'fixture-package': '1.0.0' };
  const [first, second] = await Promise.all([
    compile(code, contract, { dependencies }),
    compile(code, contract, { dependencies }),
  ]);
  assert.deepEqual(first, second);
  first.dependencies!['fixture-package'] = '2.0.0';
  const cached = await compile(code, contract, { dependencies });
  assert.equal(cached.dependencies?.['fixture-package'], '1.0.0');
  await assert.rejects(
    compile(code, contract, { maxSourceBytes: 1 }),
    /SOURCE_LIMIT/,
  );
  await assert.rejects(
    compile(code, {
      ...contract,
      entryCheck:
        "import entry from './entry.js'; const result: string = entry;",
    }),
    /TYPE_ERROR/,
  );
});

test('module inspection shares literal compiler imports without treating source text as code', async () => {
  assert.deepEqual(
    await moduleImports(`
    // import { fake } from 'comment-only';
    const text = "import { fake } from 'quoted-only';";
    const template = \`import { fake } from 'template-only';\`;
    import type { TypeOnly } from 'types-only';
    import { real } from 'static-module';
    export { other } from 'exported-module';
    const dependency = require('required-module');
    const dynamic = import('dynamic-module');
    const templateModule = import(\`literal-template-module\`);
    const templateRequire = require(\`literal-template-require\`);
    import { again } from 'static-module';
  `),
    [
      'static-module',
      'exported-module',
      'required-module',
      'dynamic-module',
      'literal-template-module',
      'literal-template-require',
    ],
  );
});

test('dynamic-module resolution may include explicit type imports without installing erased packages', async () => {
  const source =
    "import type { Shape } from 'type-module'; import {type Other} from 'named-type-module'; export type { Exported } from 'export-type-module'; export {type Named} from 'named-export-type-module'; export default async()=>({ok:true});";
  assert.deepEqual(await moduleImports(source), []);
  assert.deepEqual(await moduleImports(source, { includeTypes: true }), [
    'type-module',
    'named-type-module',
    'export-type-module',
    'named-export-type-module',
  ]);
  const prepared = await compile(source, contract, {
    modules: {
      'type-module': 'export interface Shape { value: string }',
      'named-type-module': 'export interface Other { value: string }',
      'export-type-module': 'export interface Exported { value: string }',
      'named-export-type-module': 'export interface Named { value: string }',
    },
  });
  assert.deepEqual(prepared.dependencies, {});
});

test('generic compilation permits Node and npm packages and records dependency requirements', async () => {
  const code = await compile(
    "import fs from 'node:fs'; import * as sdk from '@larksuiteoapi/node-sdk'; export default async () => ({ok:!!sdk, cwd:fs.existsSync('.')});",
    contract,
    { dependencies: { '@larksuiteoapi/node-sdk': '1.59.0' } },
  );
  assert.equal(code.dependencies?.['@larksuiteoapi/node-sdk'], '1.59.0');
  assert.match(code.code, /node:fs/);
  const automatic = await compile(
    "export default async () => (await import('lodash/get.js')).default({a:1},'a');",
    contract,
  );
  assert.equal(automatic.dependencies?.lodash, 'latest');
  await assert.rejects(
    () =>
      compile('export default async () => null;', contract, {
        dependencies: { '../../escape': 'latest' },
      }),
    /DEPENDENCY_INVALID/,
  );
});
test("every container enforces gVisor, no direct network, cgroups, read-only root and narrow mounts", () => {
  for (const install of [true, false]) {
    const config = containerConfiguration(
      "sha256:image",
      defaultLimits,
      "/private/control",
      "/private/artifact",
      install,
      { id: "opaque", path: "/private/workspace" },
    );
    const host = config.HostConfig;
    assert.equal(host.Runtime, "runsc");
    assert.equal(host.NetworkMode, "none");
    assert.equal(host.ReadonlyRootfs, true);
    assert.deepEqual(host.CapDrop, ["ALL"]);
    assert.deepEqual(host.SecurityOpt, ["no-new-privileges"]);
    assert.equal(config.User, "1000:1000");
    assert.equal(host.Memory, defaultLimits.memoryBytes);
    assert.equal(host.MemorySwap, host.Memory);
    assert.equal(host.NanoCpus, defaultLimits.cpuCount * 1_000_000_000);
    assert.equal(host.PidsLimit, defaultLimits.pids);
    assert.equal(host.IpcMode, "private");
    assert.equal(host.CgroupnsMode, "private");
    assert.deepEqual(host.Ulimits, [{ Name: "nofile", Soft: 256, Hard: 256 }]);
    assert.deepEqual(host.LogConfig, { Type: "none", Config: {} });
    assert.deepEqual(host.Mounts, [
      {
        Type: "bind",
        Source: "/private/control",
        Target: "/control",
        ReadOnly: true,
      },
      {
        Type: "bind",
        Source: "/private/artifact",
        Target: "/app",
        ReadOnly: !install,
      },
      {
        Type: "bind",
        Source: "/private/workspace",
        Target: "/work/opaque",
        ReadOnly: false,
      },
    ]);
    assert.equal(config.WorkingDir, "/work/opaque");
    assert.equal(JSON.stringify(config).includes("docker.sock"), false);
    assert.equal("Privileged" in host, false);
    assert.equal(
      host.AutoRemove,
      false,
      "exit status remains available until explicit cleanup",
    );
  }
  const temporary = containerConfiguration(
    "sha256:image",
    defaultLimits,
    "/control",
    "/app",
    false,
  );
  assert.equal(temporary.WorkingDir, "/work");
  assert.equal(
    temporary.HostConfig.Tmpfs["/work"],
    `rw,nosuid,nodev,size=${defaultLimits.diskBytes},mode=1777`,
  );
  assert.equal(temporary.HostConfig.Mounts.length, 2);
});
test(
  'unsupported host fails closed before executing guest code',
  { skip: process.platform === 'linux' },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ow-fail-closed-'));
    try {
      const runtime = createNodeRuntime({ root: directory });
      assert.deepEqual(await runtime.status(), {
        available: false,
        error: 'SANDBOX_REQUIRES_LINUX',
      });
      await assert.rejects(
        () =>
          runtime.execute({
            prepared: {
              hash: 'test',
              code: 'export default () => process.exit(0)',
            },
            input: {},
            contextFactory: 'x=>x',
            capabilities: {},
          }),
        /SANDBOX_REQUIRES_LINUX/,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
test('egress defaults to deny and forwards only sockets granted by the host', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ow-egress-'));
  const target = createServer((_req, res) => res.end('fixture'));
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const port = (target.address() as import('node:net').AddressInfo).port;
  const abort = new AbortController();
  let grants = 0;
  const egress = createEgress(
    async (host, requestedPort) => {
      assert.equal(host, 'public.example');
      assert.equal(requestedPort, 80);
      grants++;
      return await new Promise<import('node:net').Socket>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => resolve(socket));
        socket.on('error', reject);
      });
    },
    abort.signal,
    4096,
  );
  const denied = createEgress(undefined, abort.signal, 4096);
  async function listen(server: ReturnType<typeof createServer>, name: string) {
    await new Promise<void>((resolve) =>
      server.listen(join(directory, name), resolve),
    );
  }
  async function get(path: string) {
    return await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        request(
          { socketPath: path, path: 'http://public.example/', method: 'GET' },
          (res) => {
            let body = '';
            res.on('data', (chunk) => (body += chunk));
            res.on('end', () => resolve({ status: res.statusCode!, body }));
          },
        )
          .on('error', reject)
          .end();
      },
    );
  }
  try {
    await listen(egress.server, 'allowed.sock');
    await listen(denied.server, 'denied.sock');
    assert.deepEqual(await get(join(directory, 'allowed.sock')), {
      status: 200,
      body: 'fixture',
    });
    assert.equal(grants, 1);
    const tunnel = await new Promise<string>((resolve, reject) => {
      const socket = connect({ path: join(directory, 'allowed.sock') });
      let data = '';
      socket.on('data', (chunk) => (data += chunk.toString()));
      socket.once('end', () => resolve(data));
      socket.once('error', reject);
      socket.once('connect', () =>
        socket.write(
          'CONNECT public.example:80 HTTP/1.1\r\nHost: public.example:80\r\n\r\nGET / HTTP/1.1\r\nHost: public.example\r\nConnection: close\r\n\r\n',
        ),
      );
    });
    assert.match(tunnel, /200 Connection Established/);
    assert.ok(tunnel.endsWith('fixture'));
    assert.equal(grants, 2);
    assert.equal((await get(join(directory, 'denied.sock'))).status, 403);
  } finally {
    abort.abort();
    egress.close();
    denied.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
test('egress preserves policy refusal but reports transport failures as bad gateways without diagnostic text', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ow-egress-errors-'));
  const abort = new AbortController();
  const servers: ReturnType<typeof createEgress>[] = [];
  try {
    for (const [code, expected] of [
      ['NETWORK_DENIED', 403],
      ['DNS_FAILED', 502],
      ['NETWORK_TIMEOUT', 502],
      ['private diagnostic with credentials and host path', 502],
    ] as const) {
      let connections = 0;
      const egress = createEgress(
        async () => {
          connections++;
          throw new Error(code);
        },
        abort.signal,
        4096,
      );
      servers.push(egress);
      const socketPath = join(directory, String(servers.length) + '.sock');
      await new Promise<void>((resolve) =>
        egress.server.listen(socketPath, resolve),
      );
      for (const [method, path, status] of [
        ['GET', 'http://public.example/', expected],
        ['CONNECT', 'public.example:443', expected],
        ['GET', 'http://user:private@public.example/', 403],
        ['GET', 'invalid-url', 400],
        ['CONNECT', 'user:private@public.example:443', 403],
      ] as const) {
        const response = await new Promise<{ status: number; body: string }>(
          (resolve, reject) => {
            const req = request({
              socketPath,
              method,
              path,
            });
            req.on('error', reject);
            if (method === 'CONNECT')
              req.on('connect', (res, socket, head) => {
                socket.destroy();
                resolve({ status: res.statusCode!, body: head.toString() });
              });
            else
              req.on('response', (res) => {
                let body = '';
                res.on('data', (chunk) => (body += chunk));
                res.on('end', () => resolve({ status: res.statusCode!, body }));
              });
            req.end();
          },
        );
        assert.equal(response.status, status, `${method} ${path}`);
        assert.equal(response.body, '');
      }
      assert.equal(
        connections,
        2,
        'malformed/credential-bearing targets stay denied before connection',
      );
    }
  } finally {
    abort.abort();
    for (const egress of servers) egress.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('CONNECT client errors during admission do not escape or leave a late tunnel open', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ow-egress-early-close-'));
  const controller = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const egress = createEgress(
    async () => {
      await gate;
      throw new Error('NETWORK_DENIED');
    },
    controller.signal,
    4096,
  );
  const path = join(directory, 'proxy.sock');
  try {
    await new Promise<void>((resolve) => egress.server.listen(path, resolve));
    const admitted = new Promise<void>((resolve) => {
      egress.server.once('connect', (_req, client) => {
        // The error occurs before the asynchronous policy/connect decision.
        assert.ok(client.listenerCount('error') > 0);
        client.emit(
          'error',
          Object.assign(new Error('closed'), { code: 'EPIPE' }),
        );
        client.destroy();
        resolve();
      });
    });
    const client = connect(path);
    client.on('error', () => {});
    client.write(
      'CONNECT public.example:443 HTTP/1.1\r\nHost: public.example\r\n\r\n',
    );
    await admitted;
    client.destroy();
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    release();
    controller.abort();
    egress.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const method of ['HTTP', 'Upgrade'] as const)
  for (const mode of ['cancel', 'disconnect', 'close'] as const)
    test(
      `${method} egress closes a late authorized socket after ${mode}`,
      { timeout: 5000 },
      async () => {
        const directory = await mkdtemp(join(tmpdir(), 'ow-egress-late-http-'));
        const target = createServer((_req, _res) => {});
        await new Promise<void>((resolve) =>
          target.listen(0, '127.0.0.1', resolve),
        );
        const port = (target.address() as import('node:net').AddressInfo).port;
        const controller = new AbortController();
        let release!: () => void, entered!: () => void, admitted!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const ready = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const connected = new Promise<void>((resolve) => {
          admitted = resolve;
        });
        let socket: import('node:net').Socket | undefined;
        const egress = createEgress(
          async () => {
            entered();
            await gate;
            socket = await new Promise<import('node:net').Socket>(
              (resolve, reject) => {
                const upstream = connect(port, '127.0.0.1', () =>
                  resolve(upstream),
                );
                upstream.on('error', reject);
              },
            );
            admitted();
            return socket;
          },
          controller.signal,
          4096,
        );
        const path = join(directory, 'proxy.sock');
        let responseClosed!: () => void;
        const closed = new Promise<void>((resolve) => {
          responseClosed = resolve;
        });
        if (method === 'HTTP')
          egress.server.once('request', (_req, res) =>
            res.once('close', responseClosed),
          );
        else
          egress.server.once('upgrade', (_req, socket) =>
            socket.once('close', responseClosed),
          );
        await new Promise<void>((resolve) =>
          egress.server.listen(path, resolve),
        );
        const client = connect(path);
        client.on('error', () => {});
        try {
          client.write(
            `GET http://public.example/ HTTP/1.1\r\nHost: public.example\r\n${method === 'Upgrade' ? 'Connection: Upgrade\r\nUpgrade: websocket\r\n' : ''}\r\n`,
          );
          await ready;
          if (mode === 'cancel') controller.abort();
          else if (mode === 'close') egress.close();
          else client.destroy();
          await closed;
          release();
          await connected;
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(
            socket?.destroyed,
            true,
            'authorization completion cannot revive a terminated request',
          );
        } finally {
          release();
          client.destroy();
          controller.abort();
          egress.close();
          socket?.destroy();
          target.closeAllConnections();
          await new Promise<void>((resolve) => target.close(() => resolve()));
          await rm(directory, { recursive: true, force: true });
        }
      },
    );

for (const method of ['POST', 'CONNECT', 'Upgrade'] as const)
  test(
    `${method} egress includes the first packet in the shared byte budget`,
    { timeout: 5000 },
    async () => {
      const directory = await mkdtemp(
        join(tmpdir(), 'ow-egress-first-packet-'),
      );
      let observed!: () => void;
      const forwarded = new Promise<void>((resolve) => {
        observed = resolve;
      });
      let forwardedBytes = 0;
      const peers = new Set<import('node:net').Socket>();
      const target = createTcpServer((peer) => {
        peers.add(peer);
        peer.on('close', () => peers.delete(peer));
        peer.on('data', (chunk) => {
          forwardedBytes += chunk.length;
          observed();
        });
      });
      await new Promise<void>((resolve) =>
        target.listen(0, '127.0.0.1', resolve),
      );
      const port = (target.address() as import('node:net').AddressInfo).port;
      const controller = new AbortController();
      const egress = createEgress(
        async () =>
          new Promise<import('node:net').Socket>((resolve, reject) => {
            const upstream = connect(port, '127.0.0.1', () =>
              resolve(upstream),
            );
            upstream.on('error', reject);
          }),
        controller.signal,
        256,
      );
      const path = join(directory, 'proxy.sock');
      await new Promise<void>((resolve) => egress.server.listen(path, resolve));
      const client = connect(path);
      client.on('error', () => {});
      const closed = new Promise<void>((resolve) =>
        client.once('close', () => resolve()),
      );
      try {
        const payload = 'x'.repeat(2048);
        client.write(
          method === 'POST'
            ? `POST http://public.example/ HTTP/1.1\r\nHost: public.example\r\nContent-Length: ${payload.length}\r\n\r\n${payload}`
            : method === 'CONNECT'
              ? `CONNECT public.example:443 HTTP/1.1\r\nHost: public.example\r\n\r\n${payload}`
              : `GET http://public.example/ HTTP/1.1\r\nHost: public.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n${payload}`,
        );
        await Promise.race([forwarded, closed]);
        assert.equal(
          forwardedBytes,
          0,
          'an over-budget initial payload must not reach the target',
        );
      } finally {
        client.destroy();
        controller.abort();
        egress.close();
        for (const peer of peers) peer.destroy();
        await new Promise<void>((resolve) => target.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
