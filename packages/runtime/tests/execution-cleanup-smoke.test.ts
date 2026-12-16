import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, request } from 'node:http';
import { createNodeRuntime } from '../src/sandbox.ts';
import { createDockerEngine, dockerSocket } from '../src/docker-engine.ts';
import { clearStorage } from '../src/workspace.ts';

const exec = promisify(execFile);
const enabled = process.env.RUNTIME_SMOKE === '1';

test('real gVisor: unconfirmed removal owns capacity through shared retry and process recovery',
  { skip: !enabled, timeout: 60_000 }, async (t) => {
    for (const mode of ['crash', 'resume', 'close', 'lost-create', 'clear', 'hung-delete']) {
      const root = await mkdtemp(join(tmpdir(), 'ow-execution-owner-'));
      const workspace = join(root, 'workspaces', 'source1');
      let rejectDelete = mode !== 'close' && mode !== 'clear';
      let holdDelete = false;
      const held = Promise.withResolvers<void>(), releaseHeld = Promise.withResolvers<void>();
      let originalDeletes = 0;
      let confirmedDeletes = 0;
      let loseCreate = mode === 'lost-create';
      let originalName: string | undefined;
      const socket = dockerSocket();
      const proxy = createServer(async (req, res) => {
        if (req.method === 'DELETE') {
          originalName ??= req.url;
          if (req.url === originalName) originalDeletes++;
          if (rejectDelete) { req.resume(); res.writeHead(503).end(); return; }
          if (holdDelete && req.url === originalName) { held.resolve(); await releaseHeld.promise; }
        }
        const upstream = request({ socketPath: socket, method: req.method, path: req.url, headers: req.headers }, incoming => {
          if (loseCreate && req.method === 'POST' && req.url?.includes('/containers/create') && incoming.statusCode === 201) {
            loseCreate = false; incoming.resume(); incoming.once('end', () => res.destroy()); return;
          }
          if (req.method === 'DELETE' && req.url === originalName && incoming.statusCode === 204) confirmedDeletes++;
          res.writeHead(incoming.statusCode ?? 502, incoming.headers); incoming.pipe(res);
        });
        upstream.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end(); });
        req.pipe(upstream);
      });
      const proxyPath = join(root, 'engine.sock');
      await new Promise<void>(resolve => proxy.listen(proxyPath, resolve));
      let child: ReturnType<typeof spawn> | undefined;
      let exited: Promise<void> | undefined;
      let failed = false;
      try {
        const code = `
          import assert from 'node:assert/strict';
          import fs from 'node:fs/promises';import fsSync from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
          import {createNodeRuntime} from ${JSON.stringify(fileURLToPath(new URL('../src/sandbox.ts', import.meta.url)))};
          const root=${JSON.stringify(root)},mode=${JSON.stringify(mode)},slots={active:0};
          const config={root,maxConcurrent:1,...(mode!=='crash'?{sharedSlots:slots}:{})};
          const runtime=createNodeRuntime(config);
          const options={input:null,contextFactory:'x=>x',capabilities:{},limits:{timeoutMs:30000},workspaceId:'source1',
            prepared:{hash:'early-result',code:${JSON.stringify(`
              import http from 'node:http';import fs from 'node:fs';
              export default async()=>{
                fs.writeFileSync('state','retained-owner-state');
                await new Promise((resolve,reject)=>{const req=http.request({socketPath:'/control/rpc.sock',path:'/result',method:'POST'},res=>{res.resume();res.on('end',resolve);});req.on('error',reject);req.end(JSON.stringify({value:42}));});
                await new Promise(()=>{setInterval(()=>{},1000);});
              };
            `)}}};
          const plain={...options,workspaceId:undefined,prepared:{hash:'plain',code:'export default()=>43;'}};
          const originalRm=fs.rm;
          if(mode==='close'||mode==='clear') {
            fs.rm=async(path,...args)=>{if(path===root+'/workspaces/source1.lock')throw Object.assign(new Error('fixture release denied'),{code:'EACCES'});return originalRm(path,...args);};
            syncBuiltinESMExports();
            options.prepared.code="import fs from 'node:fs';export default()=>{fs.writeFileSync('state','retained-owner-state');return 42;};";
          }
          if(mode==='lost-create')options.onPhase=phase=>{
            if(phase==='execute')fsSync.writeFileSync(root+'/workspaces/source1/state','retained-owner-state');
          };
          await assert.rejects(runtime.execute(options),/SANDBOX_CLEANUP_FAILED/);
          options.onPhase=undefined;
          if(mode==='crash') {
            await assert.rejects(runtime.execute(plain),error=>{
              if(error instanceof Error && error.message==='EXECUTION_LIMIT')return true;
              process.send({failure:'CAPACITY_RELEASED_BEFORE_GUEST_REMOVAL'});return false;
            });
          }else {
            assert.equal(slots.active,1);
            const deadline=AbortSignal.timeout(200);
            await assert.rejects(runtime.execute({...plain,signal:deadline}),error=>deadline.aborted&&(error.name==='TimeoutError'||error.name==='AbortError'));
          }
          const proceed=new Promise(resolve=>process.once('message',resolve));
          process.send({capacityRetained:true});
          if(mode==='crash')setInterval(()=>{},1000);
          else {
            await proceed;
            fs.rm=originalRm;syncBuiltinESMExports();
            const peers=[1,2].map(id=>createNodeRuntime({root:root+'/peer'+id,maxConcurrent:1,sharedSlots:slots}));
            if(mode==='hung-delete') {
              const control=new AbortController();
              const waiting=runtime.execute({...plain,waitForCapacity:true,signal:control.signal});
              void waiting.catch(()=>{});
              process.send({waitingForOriginalDelete:true});
              await new Promise(resolve=>process.once('message',resolve));
              control.abort(new Error('fixture-private-cancel-reason'));
              await assert.rejects(waiting,error=>error.name==='AbortError'&&!error.message.includes('fixture-private'));
              assert.equal(slots.active,1);process.send({cancelledWhileDeletePending:true});
              await new Promise(resolve=>process.once('message',resolve));
              const next=peers[0].execute({...plain,waitForCapacity:true,signal:AbortSignal.timeout(10000)});
              process.send({secondCallerWaiting:true});assert.equal(await next,43);
            }else if(mode==='clear') {
              await runtime.clearWorkspace('source1');
              assert.equal(slots.active,0);
              await assert.rejects(fs.stat(root+'/workspaces/source1.img'),error=>error.code==='ENOENT');
              assert.equal(await runtime.execute({...options,prepared:{hash:'cleared',code:"import fs from 'node:fs';export default()=>fs.existsSync('state');"}}),false);
            }else {
            try {
              assert.deepEqual(await Promise.all(peers.map(peer=>peer.execute({...plain,waitForCapacity:true,signal:AbortSignal.timeout(10000)}))),[43,43]);
            } catch(error) { process.send({failure:'CAPACITY_NOT_RECOVERED_AFTER_CONFIRMED_REMOVAL'});throw error; }
            }
            assert.equal(slots.active,0);
            if(mode!=='clear')assert.equal(await runtime.execute({...options,prepared:{hash:'read-state',code:"import fs from 'node:fs';export default()=>fs.readFileSync('state','utf8');"}}),'retained-owner-state');
            assert.equal(slots.active,0);
            process.send({sameProcessRecovered:true});process.exit(0);
          }
        `;
        child = spawn(process.execPath, ['--input-type=module', '-e', code], {
          env: { ...process.env, DOCKER_HOST: 'unix://' + proxyPath }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        exited = new Promise<void>(resolve => child!.once('exit', () => resolve()));
        const message = () => new Promise<unknown>((resolve, reject) => {
          child!.once('message', resolve); child!.once('error', reject);
          child!.once('exit', () => reject(new Error('EXECUTION_OWNER_FIXTURE_CHILD_EXITED')));
        });
        const proof = await message();
        const ids = (await exec('docker', ['ps', '-aq', '--filter', 'label=dynamic-runtime.workspace=' + workspace])).stdout.trim().split('\n').filter(Boolean);
        assert.equal(ids.length, mode === 'close' || mode === 'clear' ? 0 : 1);
        const originalGuestRunning = ids.length ? (await exec('docker', ['inspect', ids[0], '--format', '{{.State.Running}}'])).stdout.trim() === 'true' : false;
        assert.equal(originalGuestRunning, mode === 'crash' || mode === 'resume' || mode === 'hung-delete');
        assert.ok((await readdir(join(root, 'workspaces'))).includes('source1.lock'));
        t.diagnostic(JSON.stringify({ mode, originalGuestRunning, workspaceOwnerRetained: true, proof }));
        assert.deepEqual(proof, { capacityRetained: true });
        if (mode === 'crash') {
          child.kill('SIGKILL'); await exited;
          assert.equal((await exec('docker', ['inspect', ids[0], '--format', '{{.State.Running}}'])).stdout.trim(), 'true');
          const runtime = createNodeRuntime({ root });
          assert.equal(await runtime.execute({ input: null, contextFactory: 'x=>x', capabilities: {}, workspaceId: 'source1',
            prepared: { hash: 'retained', code: "import fs from 'node:fs';export default()=>fs.readFileSync('state','utf8');" }, limits: { timeoutMs: 20000 } }), 'retained-owner-state');
        } else if (mode === 'hung-delete') {
          const before = originalDeletes;
          holdDelete = true; rejectDelete = false;
          const waiting = message(); child.send('resume');
          assert.deepEqual(await waiting, { waitingForOriginalDelete: true }); await held.promise;
          const cancelled = message(); child.send('abort');
          assert.deepEqual(await cancelled, { cancelledWhileDeletePending: true });
          assert.equal((await exec('docker', ['inspect', ids[0], '--format', '{{.State.Running}}'])).stdout.trim(), 'true');
          const second = message(); child.send('finish');
          assert.deepEqual(await second, { secondCallerWaiting: true });
          assert.equal(originalDeletes - before, 1, 'cancelled and new waiters share the outstanding DELETE');
          const resumed = message(); holdDelete = false; releaseHeld.resolve();
          assert.deepEqual(await resumed, { sameProcessRecovered: true }); await exited;
          t.diagnostic(JSON.stringify({ mode, cancelledBeforeDeleteReturned: true, oneSharedDelete: true }));
        } else {
          const before = originalDeletes;
          const resumed = message(); rejectDelete = false; child.send('resume');
          const resumedProof = await resumed;
          t.diagnostic(JSON.stringify({ mode, confirmedDeletes, proof: resumedProof }));
          assert.deepEqual(resumedProof, { sameProcessRecovered: true }); await exited;
          assert.equal(originalDeletes - before, mode === 'close' || mode === 'clear' ? 0 : 1, 'concurrent pool callers share the original removal and do not repeat a confirmed stage');
        }
        assert.equal((await exec('docker', ['ps', '-aq'])).stdout.trim(), '');
        assert.ok(!(await readdir(join(root, 'workspaces'))).some(name => name.endsWith('.lock')));
      } catch (error) { failed = true; throw error; }
      finally {
        holdDelete = false; releaseHeld.resolve();
        child?.kill('SIGKILL'); await exited;
        const cleanup = await Promise.allSettled([createDockerEngine().removeStorageContainers(workspace)]);
        cleanup.push(...await Promise.allSettled([clearStorage(join(root, 'workspaces'), 'source1')]));
        proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve()));
        cleanup.push(...await Promise.allSettled([rm(root, { recursive: true, force: true })]));
        if (cleanup.some(result => result.status === 'rejected')) {
          if (!failed) throw new Error('EXECUTION_OWNER_FIXTURE_CLEANUP_FAILED');
          t.diagnostic('Cleanup also failed; the original execution-owner failure is retained.');
        }
      }
    }
  });
