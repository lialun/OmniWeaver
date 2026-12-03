import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNodeRuntime, compile } from '../src/index.ts';
import { containerArguments, preparationFailure } from '../src/sandbox.ts';
import { defaultLimits } from '../src/contracts.ts';
import { createEgress } from '../src/egress.ts';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, createServer } from 'node:http';
import { connect } from 'node:net';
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
  const failure=preparationFailure({code:'ENOSPC',message:'private host path',stderr:'secret guest output'},'workspace');
  assert.equal(failure.message,'SANDBOX_PREPARATION_FAILED: stage=workspace code=ENOSPC');
  assert.equal(preparationFailure({code:'secret',stderr:'private'},'image').message,'SANDBOX_PREPARATION_FAILED: stage=image');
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
test('every container enforces gVisor, no direct network, cgroups, read-only root and narrow mounts', () => {
  for (const install of [true, false]) {
    const args = containerArguments(
      'sha256:image',
      'job',
      defaultLimits,
      '/private/control',
      '/private/artifact',
      install,
      { id: 'opaque', path: '/private/workspace' },
    );
    for (const value of [
      '--runtime=runsc',
      '--network=none',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--user=1000:1000',
      '--memory',
      '--memory-swap',
      '--cpus',
      '--pids-limit',
    ])
      assert.ok(args.includes(value));
    assert.ok(
      args.includes('type=bind,src=/private/workspace,dst=/work/opaque'),
    );
    assert.ok(!args.join(' ').includes('docker.sock'));
    assert.ok(!args.includes('--privileged'));
    assert.ok(!args.includes('--env-file'));
    assert.ok(
      args.includes(
        `type=bind,src=/private/artifact,dst=/app${install ? '' : ',readonly'}`,
      ),
    );
  }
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
