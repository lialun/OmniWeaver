import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import {
  mkdtemp,
  rm,
  writeFile,
  readdir,
  mkdir,
  readFile,
  rename,
  lstat,
  utimes,
} from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { connect as openSocket } from 'node:net';
import { join } from 'node:path';
import { createNodeRuntime, compile, ExecutionError } from '../src/index.ts';
import { mountStorage, clearStorage } from '../src/workspace.ts';
import { verifyCapabilityDrain } from '../test-support/capability-lifecycle.ts';
const enabled = process.env.RUNTIME_SMOKE === '1';
const contract = { moduleName: 'smoke', declarations: '', entryCheck: '' };

test('real gVisor: host phase observations retain execution and cleanup ownership',
  { skip: !enabled, timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'ow-phase-smoke-'));
    const runtime = createNodeRuntime({ root, image: process.env.RUNTIME_IMAGE });
    const phases: string[] = [];
    try {
      const value = await runtime.execute({
        prepared: await compile('export default () => 42;', contract),
        input: null, contextFactory: 'x => x', capabilities: {},
        limits: { timeoutMs: 20_000 },
        onPhase: (phase) => {
          phases.push(phase);
          // Even a broken sink during teardown cannot strand runtime resources.
          if (phase === 'cleanup') throw Error('private observer error');
        },
      });
      assert.equal(value, 42);
      assert.deepEqual(phases, ['capacity', 'image', 'control', 'artifact', 'workspace', 'execute', 'cleanup']);
      assert.deepEqual(await readdir(root), []);
      assert.equal(await runtime.execute({
        prepared: await compile('export default () => 43;', contract),
        input: null, contextFactory: 'x => x', capabilities: {},
        limits: { timeoutMs: 20_000 },
      }), 43);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

test(
  'real gVisor: terminal execution drains started durable host capabilities',
  {
    skip: !enabled,
    timeout: 90000,
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'ow-drain-smoke-'));
    const runtime = createNodeRuntime({
      root,
      image: process.env.RUNTIME_IMAGE,
      maxConcurrent: 1,
    });
    try {
      await verifyCapabilityDrain(runtime.execute, 1000);
      assert.equal(
        await runtime.execute({
          prepared: await compile('export default () => 42;', contract),
          input: {},
          contextFactory: 'x => x',
          capabilities: {},
          limits: { timeoutMs: 20000 },
        }),
        42,
        'capacity is reusable after the host effects settle',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'real Linux: concurrent workspaces recover a missing loop device node',
  {
    skip: !enabled || process.env.RUNTIME_SMOKE_DISPOSABLE_DEV !== '1',
    timeout: 30_000,
  },
  async () => {
    const { stdout } = await promisify(execFile)('losetup', ['--find']);
    const device = stdout.trim();
    assert.match(device, /^\/dev\/loop\d+$/);
    const backup = `${device}.omniweaver-test-${process.pid}`;
    const root = await mkdtemp(join(tmpdir(), 'ow-loop-smoke-'));
    // Only the harness's disposable container /dev is changed by this fixture.
    const hadNode = await rename(device, backup).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      },
    );
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) =>
        mountStorage(root, `workspace-${index}`, 32 * 1024 * 1024),
      ),
    );
    try {
      for (const [index, result] of results.entries()) {
        if (result.status === 'rejected') throw result.reason;
        const file = join(result.value.path, 'state');
        await writeFile(file, String(index));
        assert.equal(await readFile(file, 'utf8'), String(index));
      }
      assert.ok((await lstat(device)).isBlockDevice());
    } finally {
      await Promise.all(
        results.map(
          (result) => result.status === 'fulfilled' && result.value.close(true),
        ),
      );
      if (hadNode) await rename(backup, device);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'real gVisor: Node, retained filesystem, network denial, timeout, npm install and dependency reuse',
  { skip: !enabled, timeout: 240000 },
  async (t) => {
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
      await assert.rejects(
        execute("export default () => { throw new Error('COLLECTOR_ERROR:AUTH_EXPIRED: fixture login expired'); };"),
        (error: unknown) => {
          assert.ok(error instanceof ExecutionError);
          assert.equal(error.message, 'COLLECTOR_ERROR:AUTH_EXPIRED: fixture login expired');
          return true;
        },
      );
      await assert.rejects(
        execute("export default () => { throw new Error('FIXTURE_PUBLIC_FAILURE: Safe user sentence'); };"),
        (error: unknown) => {
          assert.ok(error instanceof ExecutionError);
          assert.equal(error.message, 'FIXTURE_PUBLIC_FAILURE: Safe user sentence');
          return true;
        },
      );
      await assert.rejects(
        execute('export default (ctx: {call(): Promise<unknown>}) => ctx.call();', {
          contextFactory: "(_input, call) => ({call: () => call('fixture.private', [])})",
          capabilities: { 'fixture.private': async () => { throw new Error('EACCES: fixture-private host context'); } },
        }),
        (error: unknown) => {
          assert.ok(error instanceof ExecutionError);
          assert.equal(error.message, 'CAPABILITY_FAILED');
          return true;
        },
      );
      // Host text cannot acquire guest/runtime provenance by imitating a code.
      const originalRead = fs.readFile;
      fs.readFile = (async (...args: Parameters<typeof readFile>) => {
        if (String(args[0]).endsWith('/guest-runner.mjs'))
          throw Object.assign(new Error('SANDBOX_PRIVATE: fixture-private host path'), { code: 'ENOENT' });
        return originalRead(...args);
      }) as typeof readFile;
      syncBuiltinESMExports();
      try {
        await assert.rejects(execute('export default () => 42;'), (error: unknown) => {
          assert.ok(error instanceof ExecutionError);
          assert.equal(error.message, 'SANDBOX_PREPARATION_FAILED: stage=control code=ENOENT');
          return true;
        });
      } finally {
        fs.readFile = originalRead;
        syncBuiltinESMExports();
      }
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
      // A complete identity is sufficient even if the auxiliary PID file was
      // not retained after the owner stopped. Live identities stay protected.
      const interrupted = join(ownershipRoot, 'interrupted.lock');
      await mkdir(interrupted);
      await promisify(execFile)(process.execPath, [
        '--input-type=module',
        '-e',
        `import {writeLockOwner} from ${JSON.stringify(new URL('../src/workspace.ts', import.meta.url).href)};await writeLockOwner(${JSON.stringify(interrupted)});`,
      ]);
      await rm(join(interrupted, 'pid'));
      const recovered = await mountStorage(
        ownershipRoot,
        'interrupted',
        32 * 1024 * 1024,
      );
      await recovered.close(true);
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
      await assert.rejects(
        execute(
          'export default (input: {text:string;pattern:string}) => new RegExp(input.pattern).test(input.text);',
          {
            input: { text: 'a'.repeat(65535) + '!', pattern: '^(a+)+$' },
            limits: { timeoutMs: 2000 },
          },
        ),
        /SANDBOX_TIMEOUT/,
      );
      assert.equal(await execute('export default () => true;'), true);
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
      let registryAttempts = 0,
        registryConnected = 0;
      const registrySockets: import('node:net').Socket[] = [];
      const network = async (
        host: string,
        port: number,
        signal: AbortSignal,
      ) => {
        if (host !== 'registry.npmjs.org' || port !== 443)
          throw new Error('NETWORK_DENIED');
        registryAttempts++;
        return await new Promise<import('node:net').Socket>(
          (resolve, reject) => {
            const socket = openSocket({ host, port, signal }, () => {
              registryConnected++;
              resolve(socket);
            });
            registrySockets.push(socket);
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
      try {
        assert.equal(await runtime.execute(packageOptions), true);
      } catch (error) {
        t.diagnostic(
          JSON.stringify({
            phase: 'first-public-package-install',
            registryAttempts,
            registryConnected,
            receivedBytes: registrySockets.reduce(
              (sum, socket) => sum + socket.bytesRead,
              0,
            ),
            sentBytes: registrySockets.reduce(
              (sum, socket) => sum + socket.bytesWritten,
              0,
            ),
          }),
        );
        throw error;
      }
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
      // A killed cache publisher may leave a partial legacy lock. A new
      // artifact must recover through an isolated install, not repeat npm ci.
      const retainedLock = staleGuard.slice(0, -'.guard'.length);
      await writeFile(retainedLock, '{');
      assert.equal(
        await runtime.execute({
          ...packageOptions,
          prepared: await compile(
            "import isNumber from 'is-number'; export default () => isNumber('13');",
            contract,
            { dependencies: { 'is-number': '7.0.0' } },
          ),
        }),
        true,
      );
      assert.equal(
        JSON.parse(await readFile(retainedLock, 'utf8')).lockfileVersion,
        3,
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

test(
  'real gVisor: dependency-owner failure releases its guard before isolated lifecycle installation',
  { skip: !enabled, timeout: 90000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'ow-owner-install-smoke-'));
    const runtime = createNodeRuntime({
      root,
      image: process.env.RUNTIME_IMAGE,
      maxArtifacts: 2,
      maxConcurrent: 1,
    });
    const packageOptions = {
      input: {},
      contextFactory: 'x=>x',
      capabilities: {},
      limits: { timeoutMs: 20000 },
    };
    try {
      await runtime.execute({
        ...packageOptions,
        workspaceId: 'source1',
        prepared: await compile(
          "import fs from 'node:fs';export default()=>{fs.writeFileSync('state','kept');return true;};",
          contract,
        ),
      });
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
        const scriptedOptions = {
          ...packageOptions,
          prepared,
          connect,
          workspaceId: 'source1',
          input: { private: 'not available at installation' },
        };
        const originalWrite = fs.writeFile;
        let ownerWriteFailed = false;
        try {
          t.mock.method(fs, 'writeFile', (async (
            ...args: Parameters<typeof fs.writeFile>
          ) => {
            if (
              !ownerWriteFailed &&
              String(args[0]).endsWith('.guard/identity')
            ) {
              ownerWriteFailed = true;
              throw Object.assign(
                new Error('Fixture guard-owner write failure'),
                { code: 'ENOSPC' },
              );
            }
            return originalWrite(...args);
          }) as typeof fs.writeFile);
          syncBuiltinESMExports();
          await assert.rejects(
            runtime.execute(scriptedOptions),
            /SANDBOX_PREPARATION_FAILED: stage=artifact code=ENOSPC/,
          );
        } finally {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        }
        assert.equal(ownerWriteFailed, true);
        assert.ok(
          (await readdir(join(root, 'locks'))).every(
            (name) => !name.endsWith('.guard'),
          ),
          'failed owner publication must release its newly acquired dependency guard',
        );
        assert.deepEqual(await runtime.execute(scriptedOptions), {
          inputStatus: 410,
          workspace: false,
        });
      } finally {
        await new Promise<void>((resolve) => registry.close(() => resolve()));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'real Linux: storage close phases retain ownership and resume cleanup safely',
  { skip: !enabled, timeout: 45_000 },
  async (t) => {
    async function blockedDirectory(path: string) {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "process.send('ready');setInterval(()=>{},1000);",
        ],
        { cwd: path, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
      );
      const exited = new Promise<void>((resolve) =>
        child.once('exit', () => resolve()),
      );
      await new Promise<void>((resolve, reject) => {
        child.once('message', () => resolve());
        child.once('error', reject);
      });
      return async () => {
        child.kill('SIGKILL');
        await exited;
      };
    }
    async function fixture(
      run: (
        root: string,
        storage: Awaited<ReturnType<typeof mountStorage>>,
      ) => Promise<void>,
    ) {
      const root = await mkdtemp(join(tmpdir(), 'ow-close-phases-'));
      const storage = await mountStorage(root, 'fixture', 32 * 1024 * 1024);
      try {
        await run(root, storage);
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        await storage.close(true).catch(() => {});
        await promisify(execFile)('umount', [storage.path], {
          timeout: 10000,
        }).catch(() => {});
        await rm(root, { recursive: true, force: true });
      }
    }
    await t.test(
      'EBUSY keeps the original owner and concurrent close callers await the same attempt',
      async () => {
        await fixture(async (root, storage) => {
          const unblock = await blockedDirectory(storage.path);
          try {
            const results = await Promise.allSettled([
              storage.close(),
              storage.close(),
            ]);
            assert.equal(results[0].status, 'rejected');
            assert.equal(results[1].status, 'rejected');
            if (
              results[0].status === 'rejected' &&
              results[1].status === 'rejected'
            )
              assert.equal(results[0].reason, results[1].reason);
            assert.ok((await readdir(root)).includes('fixture.lock'));
            await assert.rejects(
              mountStorage(root, 'fixture', 32 * 1024 * 1024),
              /WORKSPACE_BUSY/,
            );
          } finally {
            await unblock();
          }
          await Promise.all([storage.close(true), storage.close(true)]);
          assert.deepEqual(await readdir(root), []);
        });
      },
    );
    for (const phase of ['image', 'directory', 'release'] as const) {
      await t.test(
        `${phase} failure retries cleanup after the completed unmount`,
        async () => {
          await fixture(async (root, storage) => {
            const target =
              phase === 'image'
                ? storage.path + '.img'
                : phase === 'directory'
                  ? storage.path
                  : join(root, 'fixture.lock');
            const original = fs.rm;
            let failed = false;
            try {
              t.mock.method(fs, 'rm', (async (
                ...args: Parameters<typeof rm>
              ) => {
                if (!failed && String(args[0]) === target) {
                  failed = true;
                  throw Object.assign(new Error('fixture cleanup phase'), {
                    code: 'EACCES',
                  });
                }
                return original(...args);
              }) as typeof rm);
              syncBuiltinESMExports();
              await assert.rejects(
                storage.close(phase !== 'release'),
                /fixture cleanup phase/,
              );
            } finally {
              t.mock.restoreAll();
              syncBuiltinESMExports();
            }
            assert.equal(failed, true);
            assert.ok((await readdir(root)).includes('fixture.lock'));
            let ownerReads = 0;
            const originalRead = fs.readFile;
            try {
              t.mock.method(fs, 'readFile', (async (
                ...args: Parameters<typeof readFile>
              ) => {
                if (
                  String(args[0]).startsWith(join(root, 'fixture.lock') + '/')
                )
                  ownerReads++;
                return originalRead(...args);
              }) as typeof readFile);
              syncBuiltinESMExports();
              await assert.rejects(
                mountStorage(root, 'fixture', 32 * 1024 * 1024),
                /WORKSPACE_BUSY/,
              );
            } finally {
              t.mock.restoreAll();
              syncBuiltinESMExports();
            }
            assert.equal(
              ownerReads,
              0,
              'the retained in-process owner must reject before fallback metadata reads',
            );
            // A second umount would fail here; only the remaining cleanup may run.
            await storage.close(true);
            assert.deepEqual(await readdir(root), []);
          });
        },
      );
    }
    await t.test(
      'a lost release acknowledgement is reconciled without deleting a later owner',
      async () => {
        await fixture(async (root, storage) => {
          const original = fs.rm;
          let failed = false;
          try {
            t.mock.method(fs, 'rm', (async (...args: Parameters<typeof rm>) => {
              const value = await original(...args);
              if (!failed && String(args[0]) === join(root, 'fixture.lock')) {
                failed = true;
                throw new Error('fixture lost release acknowledgement');
              }
              return value;
            }) as typeof rm);
            syncBuiltinESMExports();
            await storage.close();
          } finally {
            t.mock.restoreAll();
            syncBuiltinESMExports();
          }
          assert.equal(failed, true);
          const successor = await mountStorage(
            root,
            'fixture',
            32 * 1024 * 1024,
          );
          try {
            await storage.close(true);
            assert.ok((await readdir(root)).includes('fixture.lock'));
            await assert.rejects(
              mountStorage(root, 'fixture', 32 * 1024 * 1024),
              /WORKSPACE_BUSY/,
            );
          } finally {
            await successor.close(true);
          }
        });
      },
    );
    await t.test(
      'an unconfirmed release retry preserves a successor after a failed state probe',
      async () => {
        await fixture(async (root, storage) => {
          const originalRemove = fs.rm;
          const originalStat = fs.lstat;
          const lock = join(root, 'fixture.lock');
          let successor: ReturnType<typeof spawn> | undefined;
          let successorExit: Promise<number | null> | undefined;
          let failed = false;
          let failProbe = false;
          try {
            try {
              t.mock.method(fs, 'rm', (async (
                ...args: Parameters<typeof rm>
              ) => {
                const value = await originalRemove(...args);
                if (!failed && String(args[0]) === lock) {
                  failed = true;
                  successor = spawn(
                    process.execPath,
                    [
                      '--input-type=module',
                      '-e',
                      `
                  import {mountStorage} from ${JSON.stringify(new URL('../src/workspace.ts', import.meta.url).href)};
                  const storage=await mountStorage(${JSON.stringify(root)},'fixture',33554432);
                  process.on('message',async()=>{await storage.close(true);process.exit(0);});process.send('ready');
                `,
                    ],
                    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
                  );
                  successorExit = new Promise((resolve) =>
                    successor!.once('exit', resolve),
                  );
                  await new Promise<void>((resolve, reject) => {
                    successor!.once('message', () => resolve());
                    successor!.once('error', reject);
                  });
                  failProbe = true;
                  throw new Error('fixture unconfirmed release');
                }
                return value;
              }) as typeof rm);
              t.mock.method(fs, 'lstat', (async (
                ...args: Parameters<typeof fs.lstat>
              ) => {
                if (failProbe && String(args[0]) === lock) {
                  failProbe = false;
                  throw Object.assign(new Error('fixture state probe'), {
                    code: 'EIO',
                  });
                }
                return originalStat(...args);
              }) as typeof fs.lstat);
              syncBuiltinESMExports();
              await assert.rejects(
                storage.close(true),
                /fixture unconfirmed release/,
              );
            } finally {
              t.mock.restoreAll();
              syncBuiltinESMExports();
            }
            assert.equal(failed, true);
            await storage.close(true);
            assert.equal(
              Number(await readFile(join(lock, 'pid'), 'utf8')),
              successor!.pid,
            );
            await assert.rejects(
              mountStorage(root, 'fixture', 32 * 1024 * 1024),
              /WORKSPACE_BUSY/,
            );
          } finally {
            t.mock.restoreAll();
            syncBuiltinESMExports();
            if (successor?.connected) successor.send('close');
            if (successorExit) await successorExit;
          }
        });
      },
    );
    await t.test(
      'clearStorage retains its legal retry after a busy stale mount',
      async () => {
        const root = await mkdtemp(join(tmpdir(), 'ow-clear-retry-'));
        const owner = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
      import {mountStorage} from ${JSON.stringify(new URL('../src/workspace.ts', import.meta.url).href)};
      await mountStorage(${JSON.stringify(root)},'fixture',33554432);process.exit(0);
    `,
          ],
          { stdio: 'ignore' },
        );
        let unblock: (() => Promise<void>) | undefined;
        try {
          const code = await new Promise<number | null>((resolve, reject) => {
            owner.once('error', reject);
            owner.once('exit', resolve);
          });
          assert.equal(code, 0);
          unblock = await blockedDirectory(join(root, 'fixture'));
          await assert.rejects(clearStorage(root, 'fixture'));
          assert.equal(
            (await readdir(root)).includes('fixture.lock'),
            false,
            'clear has no retained lease handle and must allow its ordinary retry',
          );
          await unblock();
          unblock = undefined;
          await clearStorage(root, 'fixture');
          assert.deepEqual(await readdir(root), []);
        } finally {
          await unblock?.();
          owner.kill('SIGKILL');
          await promisify(execFile)('umount', [join(root, 'fixture')], {
            timeout: 10000,
          }).catch(() => {});
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);

test('managed host: guest is inside the aggregate namespace budget while the host stays in its leaf', {
  skip: !enabled || process.env.RUNTIME_SMOKE_DISPOSABLE_DEV !== '1', timeout: 30_000,
}, async () => {
  const {readHostBudget}=await import('../src/host-cgroup.ts');
  const budget=await readHostBudget();
  assert.equal(budget.memoryLimitBytes,2*1024*1024*1024);
  assert.equal(budget.cpuQuotaMicros! / budget.cpuPeriodMicros,2);
  assert.equal(process.constrainedMemory(), budget.memoryLimitBytes);
  const hostLimitPath = '/sys/fs/cgroup/host/memory.max';
  const originalHostLimit = await readFile(hostLimitPath, 'utf8');
  const stricter = budget.memoryLimitBytes! - 1024 * 1024;
  try {
    await writeFile(hostLimitPath, String(stricter));
    const {prepareHostCgroup} = await import('../src/host-cgroup.ts');
    await prepareHostCgroup();
    assert.equal((await readHostBudget()).hostMemoryLimitBytes, stricter);
    assert.equal(process.constrainedMemory(), stricter);
  } finally { await writeFile(hostLimitPath, originalHostLimit); }

  const root=await mkdtemp(join(tmpdir(),'ow-budget-runtime-'));
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const runtime=createNodeRuntime({root});
  const result=runtime.execute({
    prepared:{hash:'fixture',code:'export default async(ctx)=>{await ctx.call("ready",[]);return 42;};'},
    input:{},contextFactory:'(input,call)=>({call})',capabilities:{ready:async()=>{entered.resolve();await release.promise;return null;}},limits:{timeoutMs:15000},
  });
  void result.catch(()=>{});
  try {
    await Promise.race([entered.promise,result.then(()=>{throw new Error('fixture exited early');})]);
    const ids=(await promisify(execFile)('docker',['ps','-q','--filter','label=dynamic-runtime.artifact'])).stdout.trim().split(/\s+/);
    const details=await Promise.all(ids.filter(Boolean).map(async id=>JSON.parse((await promisify(execFile)('docker',['inspect',id,'--format','{{json .}}'])).stdout)));
    const container=details.find(value=>String(value.Config.Labels?.['dynamic-runtime.artifact']??'').startsWith(root+'/'));
    assert.ok(container);
    assert.ok(Number.isSafeInteger(container.State.Pid) && container.State.Pid > 0);
    const cgroup=String(await readFile(`/proc/${container.State.Pid}/cgroup`,'utf8')).trim();
    assert.match(cgroup,/^0::\//);assert.ok(!cgroup.includes('..'));
    const path=cgroup.slice(3);
    assert.notEqual(path,'/host');assert.notEqual(path,'/');
    assert.equal(Number(await readFile('/sys/fs/cgroup'+path+'/memory.max','utf8')),256*1024*1024);
  } finally {release.resolve();await result;await rm(root,{recursive:true,force:true});}
});
