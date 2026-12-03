import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  rm,
  writeFile,
  readdir,
  mkdir,
  readFile,
  utimes,
} from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { connect as openSocket } from 'node:net';
import { join } from 'node:path';
import { createNodeRuntime, compile } from '../src/index.ts';
import { mountStorage } from '../src/workspace.ts';
const enabled = process.env.RUNTIME_SMOKE === '1';
const contract = { moduleName: 'smoke', declarations: '', entryCheck: '' };
test(
  'real gVisor: Node, retained filesystem, network denial, timeout, npm install and dependency reuse',
  { skip: !enabled, timeout: 240000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'ow-gvisor-smoke-'));
    const runtime = createNodeRuntime({
      root,
      image: process.env.RUNTIME_IMAGE,
      maxArtifacts: 2,
      maxConcurrent: 1,
    });
    const execute = async (code: string, extra: Record<string, unknown> = {}) =>
      runtime.execute({
        prepared: await compile(code, contract),
        input: {},
        contextFactory: 'x=>x',
        capabilities: {},
        limits: { timeoutMs: 20000 },
        ...extra,
      });
    try {
      assert.equal(
        (await runtime.status()).available,
        true,
        'requires Linux root, runsc and the built executor image',
      );
      // Report trusted process metadata, without forwarding guest stderr.
      await assert.rejects(
        execute(
          'export default () => { console.error("private-guest-diagnostic"); process.exit(23); };',
        ),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(
            error.message,
            'SANDBOX_PROCESS_FAILED: execute exited with code 23',
          );
          return true;
        },
      );
      await assert.rejects(
        execute('export default () => 42;', {
          prepared: await compile('export default () => 42;', contract, {
            dependencies: {
              'sandbox-fixture': 'file:/missing-runtime-test-package.tgz',
            },
          }),
        }),
        /^Error: SANDBOX_PROCESS_FAILED: install exited with code [1-9]\d* \(ENOENT\)$/,
      );
      assert.equal(await execute('export default () => 42;'), 42);
      const ownershipRoot = join(root, 'ownership');
      await mkdir(join(ownershipRoot, 'live.lock'), { recursive: true });
      await writeFile(
        join(ownershipRoot, 'live.lock', 'pid'),
        String(process.pid),
      );
      await assert.rejects(
        mountStorage(ownershipRoot, 'live', 32 * 1024 * 1024),
        /WORKSPACE_BUSY/,
      );
      await rm(join(ownershipRoot, 'live.lock'), { recursive: true });
      await mkdir(join(ownershipRoot, 'recycled.lock'));
      await writeFile(
        join(ownershipRoot, 'recycled.lock', 'pid'),
        String(process.pid),
      );
      await utimes(
        join(ownershipRoot, 'recycled.lock'),
        new Date(0),
        new Date(0),
      );
      const reclaimed = await mountStorage(
        ownershipRoot,
        'recycled',
        32 * 1024 * 1024,
      );
      await reclaimed.close(true);
      // A writable ext4 loop mount must survive close/reopen and release its
      // device after the last unmount, including on newer Linux kernels.
      const storage = await mountStorage(
        ownershipRoot,
        'persistent',
        32 * 1024 * 1024,
      );
      await writeFile(join(storage.path, 'state'), 'retained');
      await storage.close();
      const reopened = await mountStorage(
        ownershipRoot,
        'persistent',
        32 * 1024 * 1024,
      );
      assert.equal(
        await readFile(join(reopened.path, 'state'), 'utf8'),
        'retained',
      );
      await reopened.close(true);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const occupying = execute(
        'export default async (ctx: any) => await ctx.call("hold", []);',
        {
          contextFactory: '(input,call)=>({call})',
          capabilities: {
            hold: async () => {
              entered.resolve();
              await release.promise;
              return 'released';
            },
          },
        },
      );
      const capacityProbe = {
        prepared: await compile('export default () => "ran";', contract),
        input: {},
        contextFactory: 'x=>x',
        capabilities: {},
      };
      await entered.promise;
      try {
        await assert.rejects(runtime.execute(capacityProbe), /EXECUTION_LIMIT/);
        const control = new AbortController();
        const cancelled = runtime.execute({
          ...capacityProbe,
          waitForCapacity: true,
          signal: control.signal,
        });
        control.abort();
        await assert.rejects(cancelled, { name: 'AbortError' });
        const waiting = runtime.execute({
          ...capacityProbe,
          waitForCapacity: true,
          signal: AbortSignal.timeout(10_000),
        });
        release.resolve();
        assert.equal(await waiting, 'ran');
      } finally {
        release.resolve();
        assert.equal(await occupying, 'released');
      }
      assert.deepEqual(
        await execute(
          'export default async (ctx: any) => ({echo:await ctx.call("echo",[ctx.input]),denied:await ctx.call("missing",[]).catch((e: any)=>e.message)});',
          {
            input: { message: 'capability fixture' },
            contextFactory: '(input,call)=>({input,call})',
            capabilities: { echo: async (args: unknown[]) => args[0] },
          },
        ),
        {
          echo: { message: 'capability fixture' },
          denied: 'CAPABILITY_DENIED',
        },
      );
      assert.equal(
        await execute(
          'export default async (ctx: any) => {await ctx.call("echo",[1]);return ctx.call("echo",[2]).catch((e: any)=>e.message);};',
          {
            contextFactory: '(input,call)=>({call})',
            capabilities: { echo: async (args: unknown[]) => args[0] },
            limits: { timeoutMs: 20000, maxCalls: 1 },
          },
        ),
        'CALL_LIMIT',
      );
      assert.equal(
        await execute(
          "import fs from 'node:fs'; export default () => {fs.writeFileSync('state','kept');return process.version;}",
          { workspaceId: 'source1' },
        ).then((v) => String(v).startsWith('v24.')),
        true,
      );
      assert.equal(
        await execute(
          "import fs from 'node:fs'; export default () => fs.readFileSync('state','utf8');",
          { workspaceId: 'source1' },
        ),
        'kept',
      );
      assert.equal(
        await execute(
          "import fs from 'node:fs'; export default () => fs.existsSync('/work/source1/state');",
          { workspaceId: 'source2' },
        ),
        false,
      );
      await assert.rejects(
        () =>
          execute('export default () => { while(true){} };', {
            limits: { timeoutMs: 2000 },
          }),
        /SANDBOX_TIMEOUT/,
      );
      assert.equal(
        await execute(
          "export default async () => {try{await fetch('http://169.254.169.254/');return false;}catch{return true;}}",
        ),
        true,
      );
      await assert.rejects(
        () =>
          execute(
            "import fs from 'node:fs'; export default () => { fs.writeFileSync('failed-state','retained'); throw new Error('INTENTIONAL'); };",
            { workspaceId: 'source1' },
          ),
        /INTENTIONAL/,
      );
      assert.equal(
        await execute(
          "import fs from 'node:fs'; export default () => fs.readFileSync('failed-state','utf8');",
          { workspaceId: 'source1' },
        ),
        'retained',
      );
      await writeFile(join(root, 'host-only'), 'private-fixture');
      process.env.OMNIWEAVER_HOST_ONLY = 'private-fixture';
      assert.deepEqual(
        await execute(
          `import fs from 'node:fs'; export default () => ({file:fs.existsSync(${JSON.stringify(join(root, 'host-only'))}),env:process.env.OMNIWEAVER_HOST_ONLY??null});`,
        ),
        { file: false, env: null },
      );
      delete process.env.OMNIWEAVER_HOST_ONLY;
      assert.equal(
        await execute(
          "import fs from 'node:fs'; export default () => {try {for(let i=0;i<128;i++)fs.appendFileSync('fill',Buffer.alloc(1024*1024));return 'UNBOUNDED';}catch(e: any){return e.code;}}",
          {
            workspaceId: 'bounded',
            limits: { timeoutMs: 20000, diskBytes: 32 * 1024 * 1024 },
          },
        ),
        'ENOSPC',
      );
      const packageCode = await compile(
        "import isNumber from 'is-number'; export default () => isNumber('12');",
        contract,
        { dependencies: { 'is-number': '7.0.0' } },
      );
      const network = async (
        host: string,
        port: number,
        signal: AbortSignal,
      ) => {
        if (host !== 'registry.npmjs.org' || port !== 443)
          throw new Error('NETWORK_DENIED');
        return await new Promise<import('node:net').Socket>(
          (resolve, reject) => {
            const socket = openSocket({ host, port, signal }, () =>
              resolve(socket),
            );
            socket.once('error', reject);
          },
        );
      };
      const packageOptions = {
        prepared: packageCode,
        input: {},
        contextFactory: 'x=>x',
        capabilities: {},
        connect: network,
        limits: { timeoutMs: 60000 },
      };
      assert.equal(await runtime.execute(packageOptions), true);
      const feishu = await compile(
        "import * as Lark from '@larksuiteoapi/node-sdk'; export default () => { const client=new Lark.Client({appId:'fixture',appSecret:'fixture'}); return typeof client.im.message.list; };",
        contract,
        { dependencies: { '@larksuiteoapi/node-sdk': '1.76.0' } },
      );
      assert.equal(
        await runtime.execute({
          ...packageOptions,
          prepared: feishu,
          limits: { timeoutMs: 120000 },
        }),
        'function',
      );
      // A retained artifact requires no install-time network on its second run.
      assert.equal(
        await runtime.execute({ ...packageOptions, connect: undefined }),
        true,
      );
      const another = await compile(
        "import isNumber from 'is-number'; export default () => isNumber('text');",
        contract,
        { dependencies: { 'is-number': '7.0.0' } },
      );
      const dependencyLocks = join(root, 'locks');
      let staleGuard: string | undefined;
      for (const name of await readdir(dependencyLocks)) {
        if (!name.endsWith('.json')) continue;
        const lock = JSON.parse(
          await readFile(join(dependencyLocks, name), 'utf8'),
        );
        if (!lock.packages?.['']?.dependencies?.['is-number']) continue;
        staleGuard = join(dependencyLocks, name + '.guard');
        await mkdir(staleGuard);
        await writeFile(join(staleGuard, 'pid'), String(process.pid));
        await utimes(staleGuard, new Date(0), new Date(0));
        break;
      }
      assert.ok(staleGuard, 'dependency installation left a reusable lockfile');
      assert.equal(
        await runtime.execute({ ...packageOptions, prepared: another }),
        false,
      );
      await assert.rejects(readFile(join(staleGuard, 'pid')), {
        code: 'ENOENT',
      });
      assert.equal(
        await runtime.execute(packageOptions),
        true,
        'evicted artifacts can be rebuilt from the retained dependency lock',
      );
      // Identical npm-backed code shares an installation artifact, not a source workspace.
      const concurrent = createNodeRuntime({
        root,
        image: process.env.RUNTIME_IMAGE,
        maxConcurrent: 3,
        maxArtifacts: 2,
      });
      const shared = await compile(
        "import isNumber from 'is-number'; export default async (ctx:any) => { if (ctx.input.hold) return ctx.call('hold', []); return isNumber(ctx.input.value); };",
        contract,
        { dependencies: { 'is-number': '7.0.0' } },
      );
      const inShared = Promise.withResolvers<void>(),
        releaseShared = Promise.withResolvers<void>();
      const sharedOptions = {
        ...packageOptions,
        prepared: shared,
        contextFactory: '(input,call)=>({input,call})',
        capabilities: {
          hold: async () => {
            inShared.resolve();
            await releaseShared.promise;
            return true;
          },
        },
      };
      const owner = concurrent.execute({
        ...sharedOptions,
        input: { hold: true },
      });
      await inShared.promise;
      try {
        const control = new AbortController();
        const cancelled = concurrent.execute({
          ...sharedOptions,
          input: { value: 1 },
          signal: control.signal,
        });
        // Let preparation reach the artifact lock before cancellation.
        await new Promise((resolve) => setTimeout(resolve, 500));
        control.abort();
        await assert.rejects(cancelled, /EXECUTION_CANCELLED/);
        const waiting = concurrent.execute({
          ...sharedOptions,
          input: { value: 1 },
        });
        releaseShared.resolve();
        assert.equal(await waiting, true);
      } finally {
        releaseShared.resolve();
        assert.equal(await owner, true);
      }
      // A real npm lifecycle script runs inside gVisor, before task input/capabilities
      // are enabled and without mounting its eventual persistent workspace.
      const fixture = join(root, 'fixture-package');
      await mkdir(fixture);
      await writeFile(
        join(fixture, 'package.json'),
        JSON.stringify({
          name: 'scripted-fixture',
          version: '1.0.0',
          main: 'index.cjs',
          scripts: { install: 'node install.cjs' },
        }),
      );
      await writeFile(
        join(fixture, 'index.cjs'),
        "module.exports=require('./built.json');",
      );
      await writeFile(
        join(fixture, 'install.cjs'),
        `const fs=require('node:fs'),http=require('node:http');
        const request=http.request({socketPath:'/control/rpc.sock',path:'/input',method:'POST'},response=>{
          response.resume();response.on('end',()=>fs.writeFileSync(__dirname+'/built.json',JSON.stringify({inputStatus:response.statusCode,workspace:fs.existsSync('/work/source1/state')})));
        });request.end('null');`,
      );
      const archive = join(root, 'fixture.tgz');
      await promisify(execFile)('tar', ['-czf', archive, '-C', fixture, '.']);
      const tarball = await readFile(archive);
      const registry = createServer((_request, response) =>
        response.end(tarball),
      );
      await new Promise<void>((resolve) =>
        registry.listen(0, '127.0.0.1', resolve),
      );
      try {
        const port = (registry.address() as import('node:net').AddressInfo)
          .port;
        const connect = async (
          host: string,
          requestedPort: number,
          signal: AbortSignal,
        ) => {
          assert.equal(host, 'fixture.npm');
          assert.equal(requestedPort, 80);
          return await new Promise<import('node:net').Socket>(
            (resolve, reject) => {
              const socket = openSocket(
                { host: '127.0.0.1', port, signal },
                () => resolve(socket),
              );
              socket.once('error', reject);
            },
          );
        };
        const prepared = await compile(
          "import built from 'scripted-fixture'; export default () => built;",
          contract,
          {
            dependencies: {
              'scripted-fixture': 'http://fixture.npm/fixture.tgz',
            },
          },
        );
        assert.deepEqual(
          await runtime.execute({
            ...packageOptions,
            prepared,
            connect,
            workspaceId: 'source1',
            input: { private: 'not available at installation' },
          }),
          { inputStatus: 410, workspace: false },
        );
      } finally {
        await new Promise<void>((resolve) => registry.close(() => resolve()));
      }
      assert.ok(
        (await readdir(join(root, 'artifacts'))).filter((file) =>
          file.endsWith('.ready'),
        ).length <= 2,
      );
      await runtime.clearWorkspace('source1');
      assert.equal(
        await execute(
          "import fs from 'node:fs'; export default () => fs.existsSync('state');",
          { workspaceId: 'source1' },
        ),
        false,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'real gVisor: independent ingestion and auth capacity progress while workflow capacity stays occupied',
  { skip: !enabled, timeout: 90000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'ow-pool-smoke-'));
    const runtime = (name: string) =>
      createNodeRuntime({
        root: join(root, name),
        image: process.env.RUNTIME_IMAGE,
        maxConcurrent: 1,
      });
    const workload = runtime('workload'),
      ingestion = runtime('ingestion'),
      events = runtime('events'),
      computation = runtime('computation');
    const hold = await compile(
      'export default async(ctx:{hold:()=>Promise<unknown>})=>ctx.hold()',
      contract,
    );
    const simple = await compile('export default()=>true', contract);
    const event = await compile(
      'export default async(ctx:{compute:()=>Promise<unknown>})=>ctx.compute()',
      contract,
    );
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let busy: Promise<unknown> | undefined,
      finished = false;
    try {
      busy = workload.execute({
        prepared: hold,
        input: null,
        contextFactory: "(input,call)=>({hold:()=>call('hold',[])})",
        capabilities: {
          hold: async () => {
            enter();
            await released;
            return true;
          },
        },
        limits: { timeoutMs: 60000 },
      });
      void busy.then(
        () => {
          finished = true;
        },
        () => {
          finished = true;
        },
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          entered,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(Error('FIXTURE_START_TIMEOUT')),
              20000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      await assert.rejects(
        workload.execute({
          prepared: simple,
          input: null,
          contextFactory: 'x=>x',
          capabilities: {},
          limits: { timeoutMs: 5000 },
          waitForCapacity: true,
          signal: AbortSignal.timeout(500),
        }),
      );
      assert.equal(
        await ingestion.execute({
          prepared: simple,
          input: null,
          contextFactory: 'x=>x',
          capabilities: {},
          limits: { timeoutMs: 5000 },
          waitForCapacity: true,
          signal: AbortSignal.timeout(5000),
        }),
        true,
      );
      assert.equal(
        await events.execute({
          prepared: event,
          input: null,
          contextFactory: "(input,call)=>({compute:()=>call('compute',[])})",
          capabilities: {
            compute: () =>
              computation.execute({
                prepared: simple,
                input: null,
                contextFactory: 'x=>x',
                capabilities: {},
                limits: { timeoutMs: 5000 },
                waitForCapacity: true,
                signal: AbortSignal.timeout(5000),
              }),
          },
          limits: { timeoutMs: 30000 },
          waitForCapacity: true,
          signal: AbortSignal.timeout(30000),
        }),
        true,
      );
      assert.equal(
        finished,
        false,
        'the workload slot was not released to make the dependency checks pass',
      );
    } finally {
      release();
      if (busy) await Promise.allSettled([busy]);
      await rm(root, { recursive: true, force: true });
    }
  },
);
