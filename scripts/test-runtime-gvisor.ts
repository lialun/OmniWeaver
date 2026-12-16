import { spawn } from 'node:child_process';
import { mkdtemp, rm, mkdir, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
const root = resolve(import.meta.dirname, '..');
const temporary = await mkdtemp(join(tmpdir(), 'ow-gvisor-test-'));
const name = 'ow-runtime-test-' + randomUUID();
const hostImage = 'omniweaver-runtime-test:' + randomUUID();
const negativeName = name + '-scope';
const volumes = [name + '-docker', name + '-project', name + '-runtime'];
const abort = new AbortController();
const cancel = () => abort.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
async function run(
  command: string,
  args: string[],
  quiet = false,
  cleanup = false,
) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: quiet ? 'ignore' : 'inherit',
      signal: cleanup ? undefined : abort.signal,
    });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} failed (${code})`)),
    );
  });
}
async function waitForDaemon() {
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await run(
        'docker',
        ['exec', name, 'docker', 'info', '--format', '{{.ServerVersion}}'],
        true,
      );
      ready = true;
      break;
    } catch {
      abort.signal.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  if (!ready) throw new Error('Linux test Docker did not start');
}

try {
  const hostContext = join(temporary, 'host');
  await mkdir(hostContext);
  await copyFile(join(root, 'packages/runtime/test-support/Dockerfile'), join(hostContext, 'Dockerfile'));
  await copyFile(join(root, 'LICENSE'), join(hostContext, 'LICENSE'));
  for (const file of ['host-cgroup.ts', 'host-daemon.sh'])
    await copyFile(join(root, 'packages/runtime/src', file), join(hostContext, file));
  await run('docker', [
    'build',
    '-t',
    hostImage,
    hostContext,
  ]);
  // The wrong-namespace check has a read-only root and no capabilities. A
  // write trap additionally proves rejection precedes any controller mutation.
  await run('docker', [
    'run', '--rm', '--name', negativeName, '--cgroupns=host', '--network=none',
    '--read-only', '--cap-drop=ALL', '--entrypoint=node', hostImage,
    '--input-type=module', '-e', `
      import fs from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';
      let writes=0;for(const name of ['writeFile','mkdir'])fs[name]=async()=>{writes++;throw new Error('fixture write trap');};syncBuiltinESMExports();
      const {prepareHostCgroup}=await import('/usr/local/lib/omniweaver/host-cgroup.ts');
      let rejected=false;try{await prepareHostCgroup();}catch{rejected=true;}
      if(!rejected||writes)throw new Error('wrong namespace reached mutation');
    `,
  ]);
  for (const volume of volumes) await run('docker', ['volume', 'create', volume], true);
  // No host bind mounts, Docker socket, application data or environment secrets enter the test host.
  await run('docker', [
    'run',
    '--privileged',
    '--cgroupns=host',
    '--memory=2g',
    '--memory-swap=2g',
    '--cpus=2',
    '--name',
    name,
    '--mount', 'type=volume,src=' + volumes[0] + ',dst=/var/lib/docker',
    '--mount', 'type=volume,src=' + volumes[1] + ',dst=/workspace',
    '--mount', 'type=volume,src=' + volumes[2] + ',dst=/app/data/runtime',
    '-d',
    '--entrypoint',
    'dockerd',
    hostImage,
    '--host=unix:///var/run/docker.sock',
  ]);
  await waitForDaemon();
  const archive = join(temporary, 'project.tar');
  await run('tar', [
    '--exclude=node_modules',
    '--exclude=.env',
    '-cf',
    archive,
    'package.json',
    'package-lock.json',
    'LICENSE',
    'tsconfig.json',
    'packages/runtime',
    'packages/collector-sdk/package.json',
    'packages/collector-engine/package.json',
    'apps/server/package.json',
    'apps/web/package.json',
  ]);
  await run('docker', ['cp', archive, `${name}:/project.tar`]);
  await run('docker', ['exec', name, 'mkdir', '-p', '/workspace']);
  await run('docker', [
    'exec',
    name,
    'tar',
    '-xf',
    '/project.tar',
    '-C',
    '/workspace',
  ]);
  await run('docker', [
    'exec',
    '-w',
    '/workspace',
    name,
    'npm',
    'ci',
    '--ignore-scripts',
    '--workspace',
    '@omniweaver/runtime',
    '--include-workspace-root',
  ]);
  await run('docker', [
    'exec',
    '-w',
    '/workspace',
    name,
    'docker',
    'build',
    '-f',
    'packages/runtime/Dockerfile',
    '-t',
    'omniweaver-executor:node24',
    'packages/runtime',
  ]);
  const stateCode = (write: boolean) => `
    import {mkdir,chmod} from 'node:fs/promises';
    import {createNodeRuntime} from '@omniweaver/runtime';
    await mkdir('/app/data/runtime',{recursive:true,mode:0o700});await chmod('/app/data/runtime',0o700);
    const result=await createNodeRuntime({root:'/app/data/runtime'}).execute({
      prepared:{hash:'retained-fixture',code:${JSON.stringify(write ? "import fs from 'node:fs';export default()=>{fs.writeFileSync('state','legacy-volume-kept');return fs.readFileSync('state','utf8');};" : "import fs from 'node:fs';export default()=>fs.readFileSync('state','utf8');")}},
      input:{},workspaceId:'migration-fixture',contextFactory:'x=>x',capabilities:{},limits:{timeoutMs:20000},
    });if(result!=='legacy-volume-kept')throw new Error('retained workspace differs');
  `;
  await run('docker', ['exec', '-w', '/workspace', name, 'node', '--input-type=module', '-e', stateCode(true)]);
  await run('docker', ['stop', '--time', '30', name], true);
  await run('docker', ['rm', name], true);
  await run('docker', [
    'run', '--privileged', '--cgroupns=private', '--memory=2g', '--memory-swap=2g', '--cpus=2',
    '--name', name, '-d',
    '--mount', 'type=volume,src=' + volumes[0] + ',dst=/var/lib/docker',
    '--mount', 'type=volume,src=' + volumes[1] + ',dst=/workspace',
    '--mount', 'type=volume,src=' + volumes[2] + ',dst=/app/data/runtime',
    '--entrypoint', 'sh', hostImage, '/usr/local/lib/omniweaver/host-daemon.sh',
  ], true);
  await waitForDaemon();
  await run('docker', ['exec', '-w', '/workspace', name, 'node', '--input-type=module', '-e', stateCode(false)]);
  console.log('Retained-volume upgrade: legacy host stopped, managed budget host reused its guest image and workspace.');
  if (process.env.RUNTIME_SMOKE_DEBUG === '1')
    await run('docker', [
      'exec',
      '-w',
      '/workspace',
      name,
      'node',
      '--input-type=module',
      '-e',
      `import {readFileSync,writeFileSync} from 'node:fs';
         for(const name of ['sandbox.ts','guest-runner.mjs']) {
           const path='/workspace/packages/runtime/src/'+name;
           writeFileSync(path,readFileSync(path,'utf8').replaceAll("stdio: 'ignore'","stdio: 'inherit'"));
         }`,
    ]);
  for (const file of [
    'packages/runtime/tests/gvisor-smoke.test.ts',
    'packages/runtime/tests/execution-cleanup-smoke.test.ts',
  ]) await run('docker', [
    'exec',
    '-w',
    '/workspace',
    '-e',
    'RUNTIME_SMOKE=1',
    '-e',
    'RUNTIME_SMOKE_DISPOSABLE_DEV=1',
    name,
    'node',
    '--test',
    file,
  ]);
} finally {
  await run('docker', ['rm', '-fv', negativeName], true, true).catch(() => {});
  await run('docker', ['rm', '-fv', name], true, true).catch(() => {});
  for (const volume of volumes) await run('docker', ['volume', 'rm', volume], true, true).catch(() => {});
  await run('docker', ['image', 'rm', hostImage], true, true).catch(() => {});
  await rm(temporary, { recursive: true, force: true });
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
}
