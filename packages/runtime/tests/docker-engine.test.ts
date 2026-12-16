import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import type { Duplex } from 'node:stream';
import {
  createDockerEngine,
  containerConfiguration,
  dockerSocket,
} from '../src/docker-engine.ts';
import { defaultLimits } from '../src/contracts.ts';
const configuration = () =>
  containerConfiguration(
    'sha256:' + '1'.repeat(64),
    defaultLimits,
    '/control',
    '/app',
    false,
  );
function frame(text: string, type = 2) {
  const data = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}
async function fixture(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'ow-engine-'));
  const socketPath = join(directory, 'docker.sock');
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => res.destroy());
  });
  const sockets = new Set<Duplex>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    server,
    engine: createDockerEngine(socketPath),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
const json = (res: ServerResponse, value: unknown, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};
test('Docker host selection accepts only a local Unix daemon', () => {
  assert.equal(dockerSocket(''), '/var/run/docker.sock');
  assert.equal(
    dockerSocket('unix:///run/private/docker.sock'),
    '/run/private/docker.sock',
  );
  for (const value of [
    'tcp://private.example:2375',
    'ssh://private.example',
    'unix://relative',
    'unix:///run/a?secret=x',
    'unix:///run/a\n',
  ])
    assert.throws(
      () => dockerSocket(value),
      /^Error: SANDBOX_UNAVAILABLE: local Unix daemon required$/,
    );
});
test('Engine verifies runsc bridge and immutable image without publishing daemon errors', async () => {
  let mode = 'ok';
  const f = await fixture((req, res) => {
    if (mode === 'private-error')
      return json(res, { message: '/private/token=secret' }, 500);
    if (req.url === '/v1.44/info')
      return json(res, {
        Runtimes:
          mode === 'no-runsc'
            ? {}
            : {
                runsc: {
                  runtimeArgs: mode === 'no-bridge' ? [] : ['--host-uds=open'],
                },
              },
      });
    assert.equal(req.url, '/v1.44/images/fixture%3Alocal/json');
    json(res, {
      Id: mode === 'bad-id' ? '/private/image' : 'sha256:' + 'a'.repeat(64),
    });
  });
  try {
    assert.equal(
      await f.engine.imageId('fixture:local'),
      'sha256:' + 'a'.repeat(64),
    );
    for (const [value, message] of [
      ['no-runsc', 'SANDBOX_GVISOR_REQUIRED'],
      ['no-bridge', 'SANDBOX_BRIDGE_REQUIRED'],
      ['bad-id', 'SANDBOX_IMAGE_INVALID'],
      ['private-error', 'SANDBOX_UNAVAILABLE'],
    ]) {
      mode = value;
      await assert.rejects(
        f.engine.imageId('fixture:local'),
        (error: unknown) => error instanceof Error && error.message === message,
      );
    }
  } finally {
    await f.close();
  }
});
test('fast guest exit preserves its code and cleanup removes volumes and proves absence', async () => {
  const requests: string[] = [];
  let removed = false;
  const f = await fixture(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url!.includes('/create?')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      assert.deepEqual(JSON.parse(body), configuration());
      return json(res, { Id: 'fixture' }, 201);
    }
    if (req.url!.endsWith('/start')) {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url!.includes('/wait?')) return json(res, { StatusCode: 23 });
    if (req.method === 'DELETE') {
      assert.ok(req.url!.endsWith('?force=1&v=1'));
      removed = true;
      res.writeHead(204);
      res.end();
      return;
    }
    return json(res, removed ? {} : { Id: 'fixture' }, removed ? 404 : 200);
  });
  try {
    await assert.rejects(
      f.engine.run(
        'job',
        configuration(),
        AbortSignal.timeout(1000),
        'execute',
      ),
      /^Error: SANDBOX_PROCESS_FAILED: execute exited with code 23$/,
    );
    assert.equal(await f.engine.remove('job'), true);
    assert.deepEqual(requests, [
      'POST /v1.44/containers/create?name=job',
      'POST /v1.44/containers/job/start',
      'POST /v1.44/containers/job/wait?condition=not-running',
      'DELETE /v1.44/containers/job?force=1&v=1',
      'GET /v1.44/containers/job/json',
    ]);
  } finally {
    await f.close();
  }
});
test('installer attaches before start and parses split stderr frames with bounded diagnostics', async () => {
  let output: Duplex | undefined;
  let attached = false;
  const f = await fixture((req, res) => {
    if (req.url!.includes('/create?')) return json(res, { Id: 'fixture' }, 201);
    if (req.url!.endsWith('/start')) {
      assert.equal(attached, true);
      const data = Buffer.concat([
        frame('private secret\n'.repeat(100_000)),
        frame('OW_INSTALL_CODE:EUSAGE\n', 1),
        frame('OW_INSTALL_CODE:ENOENT\n'),
      ]);
      // Headers and the marker may span arbitrary transport chunks.
      for (let offset = 0; offset < data.length; offset += 16381)
        output!.write(data.subarray(offset, offset + 16381));
      output!.end();
      res.writeHead(204);
      res.end();
      return;
    }
    json(res, { StatusCode: 1 });
  });
  f.server.on('upgrade', (_req, socket) => {
    output = socket;
    attached = true;
    socket.write(
      'HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
    );
  });
  try {
    const config = containerConfiguration(
      'sha256:image',
      defaultLimits,
      '/control',
      '/app',
      true,
      undefined,
      true,
    );
    assert.deepEqual(config.Cmd.slice(-2), ['install', 'ci']);
    await assert.rejects(
      f.engine.run('job', config, AbortSignal.timeout(3000), 'install'),
      /^Error: SANDBOX_PROCESS_FAILED: install exited with code 1 \(ENOENT\)$/,
    );
  } finally {
    await f.close();
  }
});
test('unknown installer code and stdout markers remain private', async () => {
  let output: Duplex | undefined;
  const f = await fixture((req, res) => {
    if (req.url!.includes('/create?')) return json(res, { Id: 'fixture' }, 201);
    if (req.url!.endsWith('/start')) {
      output!.end(
        Buffer.concat([
          frame('OW_INSTALL_CODE:EUSAGE\n', 1),
          frame('OW_INSTALL_CODE:PRIVATE_SECRET\n'),
        ]),
      );
      res.writeHead(204);
      res.end();
      return;
    }
    json(res, { StatusCode: 1 });
  });
  f.server.on('upgrade', (_req, socket) => {
    output = socket;
    socket.write(
      'HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
    );
  });
  try {
    await assert.rejects(
      f.engine.run(
        'job',
        configuration(),
        AbortSignal.timeout(2000),
        'install',
      ),
      /^Error: SANDBOX_PROCESS_FAILED: install exited with code 1$/,
    );
  } finally {
    await f.close();
  }
});
test('cancellation during create awaits acknowledgement and never starts a cancelled guest', async () => {
  const abort = new AbortController();
  let creationAck = false;
  const f = await fixture((req, res) => {
    if (req.url!.includes('/create?')) {
      abort.abort();
      setTimeout(() => {
        creationAck = true;
        json(res, { Id: 'fixture' }, 201);
      }, 30);
      return;
    }
    assert.fail('cancelled creation must not start execution');
  });
  try {
    await assert.rejects(
      f.engine.run('job', configuration(), abort.signal, 'execute'),
      /EXECUTION_CANCELLED/,
    );
    assert.equal(creationAck, true);
  } finally {
    await f.close();
  }
});
test('cancellation closes an outstanding wait; cleanup uses an independent deadline', async () => {
  const abort = new AbortController();
  let waitClosed = false;
  let removed = false;
  const f = await fixture((req, res) => {
    if (req.url!.includes('/create?')) return json(res, { Id: 'fixture' }, 201);
    if (req.url!.endsWith('/start')) {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url!.includes('/wait?')) {
      res.once('close', () => {
        waitClosed = true;
      });
      abort.abort();
      return;
    }
    if (req.method === 'DELETE') {
      removed = true;
      res.writeHead(204);
      res.end();
      return;
    }
    json(res, {}, 404);
  });
  try {
    await assert.rejects(
      f.engine.run('job', configuration(), abort.signal, 'execute'),
      /EXECUTION_CANCELLED/,
    );
    assert.equal(await f.engine.remove('job'), true);
    assert.equal(waitClosed, true);
    assert.equal(removed, true);
  } finally {
    await f.close();
  }
});
test('lost create acknowledgement cannot certify filesystem release from a 404', async () => {
  const f = await fixture((req, res) => {
    if (req.url!.includes('/create?')) {
      req.socket.destroy();
      return;
    }
    json(res, { message: '/private/secret' }, 404);
  });
  try {
    await assert.rejects(
      f.engine.run(
        'job',
        configuration(),
        AbortSignal.timeout(1000),
        'execute',
      ),
      /^Error: SANDBOX_UNAVAILABLE$/,
    );
    assert.equal(await f.engine.remove('job'), false);
  } finally {
    await f.close();
  }
});
test('a later positive delete acknowledgement and absence settle only that uncertain creation', async () => {
  let positiveDelete = false;
  let stillPresent = false;
  const f = await fixture((req, res) => {
    if (req.url!.includes('/create?')) { req.socket.destroy(); return; }
    if (req.method === 'DELETE' && req.url!.includes('/containers/job?') && positiveDelete) {
      res.writeHead(204).end(); return;
    }
    json(res, {}, req.method === 'GET' && stillPresent ? 200 : 404);
  });
  try {
    for (const name of ['job', 'independent'])
      await assert.rejects(f.engine.run(name, configuration(), AbortSignal.timeout(1000), 'execute'), /SANDBOX_UNAVAILABLE/);
    assert.equal(await f.engine.remove('job'), false, 'absence alone cannot settle a lost creation');
    positiveDelete = true; stillPresent = true;
    assert.equal(await f.engine.remove('job'), false, 'deletion needs an absence check too');
    stillPresent = false;
    assert.equal(await f.engine.remove('job'), true, 'the acknowledged deletion can settle the original uncertain owner');
    assert.equal(await f.engine.remove('independent'), false, 'another uncertain creation remains protected');
  } finally { await f.close(); }
});
test('a lost deletion acknowledgement does not turn a later 404 into proof of ownership release', async () => {
  let present = false;
  const f = await fixture((req, res) => {
    if (req.url!.includes('/create?')) { present = true; req.socket.destroy(); return; }
    if (req.method === 'DELETE' && present) { present = false; req.socket.destroy(); return; }
    json(res, {}, 404);
  });
  try {
    await assert.rejects(f.engine.run('job', configuration(), AbortSignal.timeout(1000), 'execute'), /SANDBOX_UNAVAILABLE/);
    await assert.rejects(f.engine.remove('job'), /SANDBOX_UNAVAILABLE/);
    assert.equal(await f.engine.remove('job'), false);
  } finally { await f.close(); }
});
test('oversized and malformed daemon replies fail with a fixed private error', async () => {
  let oversized = false;
  const f = await fixture((_req, res) => {
    res.end(oversized ? 'secret'.repeat(200_000) : '{private invalid json');
  });
  try {
    for (const value of [false, true]) {
      oversized = value;
      await assert.rejects(
        f.engine.imageId('fixture'),
        /^Error: SANDBOX_UNAVAILABLE$/,
      );
    }
  } finally {
    await f.close();
  }
});
test('normal HTTP attach responses and a final unterminated marker retain the installer code', async () => {
  let output: ServerResponse | undefined;
  const f = await fixture((req, res) => {
    if (req.url!.includes('/create?')) return json(res, { Id: 'fixture' }, 201);
    if (req.url!.includes('/attach?')) {
      output = res;
      res.writeHead(200);
      res.flushHeaders();
      return;
    }
    if (req.url!.endsWith('/start')) {
      output!.end(frame('OW_INSTALL_CODE:EINTEGRITY'));
      res.writeHead(204);
      res.end();
      return;
    }
    json(res, { StatusCode: 1 });
  });
  try {
    await assert.rejects(
      f.engine.run(
        'job',
        configuration(),
        AbortSignal.timeout(2000),
        'install',
      ),
      /^Error: SANDBOX_PROCESS_FAILED: install exited with code 1 \(EINTEGRITY\)$/,
    );
  } finally {
    await f.close();
  }
});
test('malformed or truncated multiplex frames fail without exposing raw bytes', async () => {
  for (const bytes of [
    Buffer.from('private-frame'),
    Buffer.from([2, 0, 0]),
    frame('private-body').subarray(0, 10),
  ]) {
    let output: Duplex | undefined;
    const f = await fixture((req, res) => {
      if (req.url!.includes('/create?'))
        return json(res, { Id: 'fixture' }, 201);
      if (req.url!.endsWith('/start')) {
        output!.end(bytes);
        res.writeHead(204);
        res.end();
        return;
      }
      json(res, { StatusCode: 1 });
    });
    f.server.on('upgrade', (_req, socket) => {
      output = socket;
      socket.write(
        'HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
      );
    });
    try {
      await assert.rejects(
        f.engine.run(
          'job',
          configuration(),
          AbortSignal.timeout(2000),
          'install',
        ),
        /^Error: SANDBOX_UNAVAILABLE$/,
      );
    } finally {
      await f.close();
    }
  }
});
test(
  'installation streams retain the execution deadline after their setup deadline ends',
  { timeout: 15_000 },
  async () => {
    let output: Duplex | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const f = await fixture((req, res) => {
      if (req.url!.includes('/create?'))
        return json(res, { Id: 'fixture' }, 201);
      if (req.url!.endsWith('/start')) {
        res.writeHead(204);
        res.end();
        return;
      }
      timer = setTimeout(() => {
        output!.end();
        json(res, { StatusCode: 0 });
      }, 10_050);
    });
    f.server.on('upgrade', (_req, socket) => {
      output = socket;
      socket.write(
        'HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
      );
    });
    try {
      await f.engine.run(
        'job',
        configuration(),
        AbortSignal.timeout(13_000),
        'install',
      );
    } finally {
      clearTimeout(timer);
      await f.close();
    }
  },
);
test('cleanup does not claim a still-present or uninspectable container is gone', async () => {
  let unavailable = false;
  const f = await fixture((req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    json(res, { message: 'private state' }, unavailable ? 500 : 200);
  });
  try {
    assert.equal(await f.engine.remove('job'), false);
    unavailable = true;
    await assert.rejects(
      f.engine.remove('job'),
      /^Error: SANDBOX_UNAVAILABLE$/,
    );
  } finally {
    await f.close();
  }
});
test('an already-cancelled execution creates no container', async () => {
  const f = await fixture(() => assert.fail('must not contact daemon'));
  try {
    await assert.rejects(
      f.engine.run('job', configuration(), AbortSignal.abort(), 'execute'),
      /EXECUTION_CANCELLED/,
    );
  } finally {
    await f.close();
  }
});
test(
  'independent watchdog removes through the pinned Unix daemon after its parent crashes',
  { timeout: 10_000 },
  async () => {
    const { spawn } = await import('node:child_process');
    const { randomUUID } = await import('node:crypto');
    const name = 'ow-' + randomUUID();
    const deleted = Promise.withResolvers<void>();
    const f = await fixture((req, res) => {
      assert.equal(req.method, 'DELETE');
      assert.equal(req.url, `/v1.44/containers/${name}?force=1&v=1`);
      res.writeHead(204);
      res.end();
      deleted.resolve();
    });
    // A fixture CLI keeps the default suite independent of a Docker install.
    // Actual gVisor smoke separately exercises the installed Docker client.
    const binaryDirectory = dirname(f.engine.socketPath);
    await writeFile(
      join(binaryDirectory, 'docker'),
      `#!${process.execPath}
const assert=require('node:assert/strict');
const {request}=require('node:http');
const [flag,host,command,options,name]=process.argv.slice(2);
assert.equal(flag,'--host');assert.equal(command,'rm');assert.equal(options,'-fv');
assert.equal(process.env.DOCKER_CONTEXT,undefined);assert.equal(process.env.DOCKER_TLS_VERIFY,undefined);
assert.equal(process.env.DOCKER_API_VERSION,'1.44');
const req=request({socketPath:decodeURIComponent(host.slice(7)),method:'DELETE',path:'/v1.44/containers/'+name+'?force=1&v=1'},res=>{res.resume();res.once('end',()=>process.exit(0));});
req.on('error',()=>process.exit(1));req.end();
`,
      { mode: 0o700 },
    );
    let watchdogPid = 0;
    try {
      const parent = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
      import {spawn} from 'node:child_process';
      const child=spawn(process.execPath,[${JSON.stringify(new URL('../src/watchdog.mjs', import.meta.url).pathname)},${JSON.stringify(name)},'300',${JSON.stringify(f.engine.socketPath)}],{detached:true,stdio:'ignore',env:{...process.env,DOCKER_HOST:'tcp://unrelated.invalid:2375',DOCKER_CONTEXT:'unrelated',DOCKER_TLS_VERIFY:'1',PATH:${JSON.stringify(binaryDirectory)}+${JSON.stringify(delimiter)}+process.env.PATH}});
      child.unref(); console.log(child.pid);
      setTimeout(()=>process.kill(process.pid,'SIGKILL'),20);
    `,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let output = '';
      parent.stdout.setEncoding('utf8');
      parent.stdout.on('data', (chunk: string) => {
        output += chunk;
      });
      const signal = await new Promise<string | null>((resolve, reject) => {
        parent.once('error', reject);
        parent.once('exit', (_code, signal) => resolve(signal));
      });
      watchdogPid = Number(output.trim());
      assert.ok(watchdogPid > 0);
      assert.equal(signal, 'SIGKILL');
      await Promise.race([
        deleted.promise,
        new Promise<never>((_resolve, reject) => {
          const timer = setTimeout(
            () =>
              reject(
                new Error('watchdog did not enforce its independent deadline'),
              ),
            3000,
          );
          timer.unref();
        }),
      ]);
    } finally {
      if (watchdogPid) {
        try {
          process.kill(watchdogPid);
        } catch {
          /* already exited */
        }
      }
      await f.close();
    }
  },
);
test(
  'runtime cancellation drains a late create acknowledgement before cleanup',
  { skip: process.platform !== 'linux' },
  async () => {
    const { createNodeRuntime } = await import('../src/sandbox.ts');
    const { readdir } = await import('node:fs/promises');
    const previousHost = process.env.DOCKER_HOST;
    const directory = await mkdtemp(join(tmpdir(), 'ow-engine-runtime-'));
    const abort = new AbortController();
    const events: string[] = [];
    let controlsPresent = false;
    const f = await fixture((req, res) => {
      if (req.url === '/v1.44/info')
        return json(res, {
          Runtimes: { runsc: { runtimeArgs: ['--host-uds=open'] } },
        });
      if (req.url!.startsWith('/v1.44/images/'))
        return json(res, { Id: 'sha256:' + 'a'.repeat(64) });
      if (req.url!.includes('/create?')) {
        events.push('create');
        abort.abort();
        setTimeout(() => {
          void (async () => {
            controlsPresent = (await readdir(directory)).some((name) =>
              name.startsWith('control-'),
            );
            events.push('acknowledge');
            json(res, { Id: 'fixture' }, 201);
          })();
        }, 50);
        return;
      }
      if (req.method === 'DELETE') {
        events.push('remove');
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'GET') {
        events.push('verify');
        json(res, {}, 404);
        return;
      }
      assert.fail('cancelled create must not start a container');
    });
    process.env.DOCKER_HOST = `unix://${f.engine.socketPath}`;
    try {
      const runtime = createNodeRuntime({ root: directory });
      await assert.rejects(
        runtime.execute({
          prepared: { hash: 'fixture', code: 'export default () => 1;' },
          input: {},
          contextFactory: 'x=>x',
          capabilities: {},
          signal: abort.signal,
        }),
        /EXECUTION_CANCELLED/,
      );
      assert.equal(controlsPresent, true);
      assert.deepEqual(events, ['create', 'acknowledge', 'remove', 'verify']);
      assert.deepEqual(await readdir(directory), []);
    } finally {
      if (previousHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = previousHost;
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
test('stale-storage recovery removes and verifies only label-filtered private daemon containers', async () => {
  const paths: string[] = [];
  const id = 'c'.repeat(64);
  const storage = '/trusted/with comma,and space';
  const f = await fixture((req, res) => {
    paths.push(req.url!);
    if (req.url!.startsWith('/v1.44/containers/json?')) {
      const url = new URL(req.url!, 'http://localhost');
      assert.equal(url.searchParams.get('all'), '1');
      const filters = JSON.parse(url.searchParams.get('filters')!);
      assert.deepEqual(filters, {
        label: [
          `${paths.length === 1 ? 'dynamic-runtime.workspace' : 'dynamic-runtime.artifact'}=${storage}`,
        ],
      });
      return json(res, paths.length === 1 ? [{ Id: id }] : []);
    }
    assert.ok(req.url!.includes(id));
    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    json(res, {}, 404);
  });
  try {
    await f.engine.removeStorageContainers(storage);
    assert.equal(paths.length, 4);
  } finally {
    await f.close();
  }
});
test(
  'real gVisor: the independent deadline removes a guest after its execution owner is killed',
  { skip: process.env.RUNTIME_SMOKE !== '1', timeout: 20_000 },
  async () => {
    const { spawn } = await import('node:child_process');
    const { request } = await import('node:http');
    const root = await mkdtemp(join(tmpdir(), 'ow-watchdog-crash-'));
    const engine = createDockerEngine();
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {createNodeRuntime} from ${JSON.stringify(new URL('../src/sandbox.ts', import.meta.url).href)};
    await createNodeRuntime({root:${JSON.stringify(root)}}).execute({
      prepared:{hash:'fixture',code:'export default async(ctx)=>{await ctx.call("ready",[]);await new Promise(()=>{});};'},
      input:{},contextFactory:'(input,call)=>({call})',
      capabilities:{ready:async()=>{process.send('ready');return null;}},limits:{timeoutMs:4000},
    });
  `,
      ],
      {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: {
          ...process.env,
          DOCKER_CONTEXT: 'unrelated-fixture',
          DOCKER_TLS_VERIFY: '1',
        },
      },
    );
    async function containers() {
      return await new Promise<
        { Id: string; Labels: Record<string, string> }[]
      >((resolve, reject) => {
        const req = request(
          {
            socketPath: engine.socketPath,
            path: '/v1.44/containers/json?all=1',
            signal: AbortSignal.timeout(3000),
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              body += chunk;
            });
            res.once('end', () => {
              try {
                resolve(JSON.parse(body));
              } catch {
                reject(new Error('invalid fixture daemon response'));
              }
            });
          },
        );
        req.once('error', reject);
        req.end();
      });
    }
    let app: string | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('message', () => resolve());
        child.once('error', reject);
        child.once('exit', () =>
          reject(new Error('execution owner exited before fixture readiness')),
        );
      });
      const running = (await containers()).filter((value) =>
        value.Labels?.['dynamic-runtime.artifact']?.startsWith(root + '/'),
      );
      assert.equal(running.length, 1);
      app = running[0].Labels['dynamic-runtime.artifact'];
      const exited = new Promise<void>((resolve) =>
        child.once('exit', () => resolve()),
      );
      child.kill('SIGKILL');
      await exited;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (!(await containers()).some((value) => value.Id === running[0].Id))
          return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.fail(
        'independent watchdog left the owned guest after its deadline',
      );
    } finally {
      child.kill('SIGKILL');
      if (app) await engine.removeStorageContainers(app);
      await rm(root, { recursive: true, force: true });
    }
  },
);
