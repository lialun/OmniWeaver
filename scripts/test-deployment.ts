// No daemon, business data or local .env is used; exercise the real Compose resolver.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, symlink, mkdir, copyFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
const root = resolve(import.meta.dirname, '..');
const temporary = await mkdtemp(join(tmpdir(), 'ow-deployment-'));
try {
  const target = join(temporary, '.env');
  const initialize = () => execFileSync('sh', [join(root, 'scripts/deploy-init.sh'), target], { stdio: 'pipe' });
  initialize();
  const original = await readFile(target, 'utf8');
  const settings = parseEnv(original);
  for (const name of ['API_TOKEN', 'SECRETS_KEY', 'POSTGRES_PASSWORD']) assert.match(settings[name]!, /^[a-f0-9]{64}$/);
  assert.equal(new Set([settings.API_TOKEN, settings.SECRETS_KEY, settings.POSTGRES_PASSWORD]).size, 3);
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  assert.throws(initialize, 'initialization must not rotate existing keys');
  assert.equal(await readFile(target, 'utf8'), original);
  const link = join(temporary, 'link.env');
  await symlink(target, link);
  assert.throws(() => execFileSync('sh', [join(root, 'scripts/deploy-init.sh'), link], { stdio: 'pipe' }));
  // Exercise the actual development launcher in a fixture root, without reading the operator's .env.
  await mkdir(join(temporary, 'scripts'));
  await mkdir(join(temporary, 'bin'));
  await copyFile(join(root, 'scripts/dev-server.ts'), join(temporary, 'scripts/dev-server.ts'));
  await writeFile(join(temporary, 'bin/docker'), '#!/bin/sh\nprintf \'%s\\n\' "$DEV_DATABASE_URL" "$POSTGRES_PASSWORD" "$@" > "$OW_LAUNCH_CAPTURE"\n', { mode: 0o700 });
  const launchCapture = join(temporary, 'launch.txt');
  execFileSync(process.execPath, [join(temporary, 'scripts/dev-server.ts')], {
    env: { PATH: join(temporary, 'bin') + ':' + process.env.PATH, HOME: process.env.HOME,
      POSTGRES_PASSWORD: '', OW_LAUNCH_CAPTURE: launchCapture }, stdio: 'pipe',
  });
  const launched = (await readFile(launchCapture, 'utf8')).trim().split('\n');
  assert.equal(new URL(launched[0]!).hostname, 'host.docker.internal');
  assert.equal(launched[1], 'unused-dev-database');
  assert.deepEqual(launched.slice(-2), ['--no-deps', 'server']);
  // Explicit fixture environment prevents inherited developer credentials/profiles affecting this check.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, API_TOKEN: settings.API_TOKEN,
    POSTGRES_PASSWORD: settings.POSTGRES_PASSWORD, SECRETS_KEY: settings.SECRETS_KEY };
  function compose(extra: Record<string, string> = {}) {
    return JSON.parse(execFileSync('docker', ['compose', '--env-file', '/dev/null', '-f', join(root, 'compose.yaml'), 'config', '--format', 'json'], {
      env: { ...env, ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }));
  }
  // The development server must see the same working tree as the release
  // checker, even when its image predates a newly edited application.
  const development = JSON.parse(execFileSync('docker', [
    'compose', '--env-file', '/dev/null',
    '-f', join(root, 'compose.yaml'), '-f', join(root, 'compose.dev.yaml'),
    'config', '--format', 'json',
  ], {
    env: { ...env, DEV_DATABASE_URL: launched[0] }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const applications = development.services.server.volumes.find(
    (volume: { target: string }) => volume.target === '/app/apps/server/applications',
  );
  assert.equal(applications?.type, 'bind', 'Mount the working tree of official applications');
  assert.equal(applications.source, join(root, 'apps/server/applications'));
  assert.equal(applications.read_only, true);
  const basic = compose();
  assert.deepEqual(Object.keys(basic.services).sort(), ['db', 'server', 'web']);
  assert.equal(new URL(basic.services.server.environment.DATABASE_URL).password, settings.POSTGRES_PASSWORD);
  assert.equal(basic.services.server.environment.LOCAL_EMBEDDING, 'false');
  for (const service of Object.values(basic.services) as { ports?: { host_ip: string }[] }[]) {
    for (const port of service.ports ?? []) assert.equal(port.host_ip, '127.0.0.1');
  }
  const full = compose({ COMPOSE_PROFILES: 'embedding', LOCAL_EMBEDDING: 'true' });
  assert.deepEqual(Object.keys(full.services).sort(), ['db', 'embedding', 'embedding-model', 'server', 'web']);
  assert.equal(full.services.server.environment.LOCAL_EMBEDDING, 'true');
  assert.equal(full.services.embedding.depends_on['embedding-model'].condition, 'service_completed_successfully');
  assert.equal(full.services.server.depends_on.embedding.condition, 'service_healthy');
  assert.equal(full.services.embedding.ports, undefined);
  assert.ok(full.networks.embedding.internal);
  assert.equal(full.services.db.volumes[0].source, basic.services.db.volumes[0].source, 'enabling embedding must not switch the business database');
  assert.equal(full.services.server.environment.PUBLIC_BASE_URL, full.services.web.environment.PUBLIC_BASE_URL);
  const initialized = JSON.parse(execFileSync('docker',['compose','--env-file',target,'config','--format','json'],{env,cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']}));
  assert.equal(initialized.services.server.environment.OMNI_EXECUTION_MODE,'standard');
  assert.ok(!initialized.services.server.privileged);
  assert.equal(initialized.services.server.environment.LOW_MEMORY_MODE,'true');
  const standard = JSON.parse(execFileSync('docker', ['compose', '--env-file', '/dev/null', '-f', join(root, 'compose.yaml'), '-f', join(root, 'compose.standard.yaml'), 'config', '--format', 'json'], { env, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }));
  assert.equal(standard.services.server.environment.OMNI_EXECUTION_MODE, 'standard');
  assert.equal(standard.services.server.build.target,'standard');
  assert.ok(!standard.services.server.privileged);
  assert.ok(!standard.services.server.volumes.some((v:{target:string})=>v.target==='/var/lib/docker'));
  for(const key of ['executor','executor-workflow','executor-auxiliary','executor-computation']){
    const service = standard.services[key];
    assert.ok(!service.privileged && service.read_only && service.init);
    assert.equal(service.network_mode,'none');
    assert.equal(service.pids_limit,64);
    assert.deepEqual(Object.keys(service.environment),['EXECUTOR_LANE']);
    assert.deepEqual(service.volumes.map((v:{target:string;type:string})=>[v.type,v.target]).sort(),[['volume','/run/omniweaver'],['volume','/store']]);
    assert.ok(service.cap_drop.includes('ALL'));
    assert.ok(!service.cap_add.includes('SYS_ADMIN'));
  }
  for (const [flag, gib] of [['--small', 1], ['--2g', 2], ['--4g',4]] as const) {
    const profile = join(temporary, 'test-' + gib + '.env');
    const args = [join(root, 'scripts/deploy-init.sh'), flag, profile];
    execFileSync('sh', args, {stdio:'pipe'});
    assert.throws(() => execFileSync('sh', args, {stdio:'pipe'}));
    const resolved = JSON.parse(execFileSync('docker', [
      'compose', '--env-file', profile, 'config', '--format', 'json',
    ], {cwd:root,env,encoding:'utf8',stdio:['ignore','pipe','pipe']}));
    assert.equal(resolved.services.server.environment.OMNI_EXECUTION_MODE,'standard');
    assert.equal(resolved.services.server.build.args.INSTALL_CHROME,'false');
    if(gib===2){
      assert.ok(resolved.services.db.command.includes('shared_buffers=48MB'));
      assert.equal(resolved.services.server.environment.MALLOC_ARENA_MAX,'2');
    }
    assert.equal(resolved.services.server.build.args.INSTALL_OBSCURA,'false');
    assert.ok(!resolved.services.server.privileged);
    const bounded=Object.values(resolved.services) as {mem_limit:string;memswap_limit:string;cpus:string}[];
    assert.equal(bounded.length,7);
    assert.equal(bounded.reduce((sum,s)=>sum+Number(s.mem_limit),0),gib*1024*1048576);
    assert.ok(bounded.every(s=>Number(s.mem_limit)===Number(s.memswap_limit)));
    assert.ok(Math.abs(bounded.reduce((sum,s)=>sum+Number(s.cpus),0)-gib)<0.001);
  }
  const legacy = JSON.parse(execFileSync('docker', ['compose', '--env-file', '/dev/null', '-f', join(root, 'compose.yaml'), '-f', join(root, 'compose.embedding.yaml'), '--profile', 'app', 'config', '--format', 'json'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.ok(legacy.services.embedding, 'historical overlay must still start its embedding service');
  assert.equal(legacy.services.embedding.depends_on, undefined, 'historical model bind must not acquire a new downloader dependency');
  assert.ok(legacy.services.embedding.volumes.some((v: { type: string }) => v.type === 'bind'));
  const missingPassword = { ...env, POSTGRES_PASSWORD: '' };
  assert.throws(() => execFileSync('docker', ['compose', '--env-file', '/dev/null', '-f', join(root, 'compose.yaml'), 'config', '--quiet'], { env: missingPassword, stdio: 'pipe' }));
  console.log('Deployment verified: independent private keys, non-overwrite initialization, required database credential, loopback defaults, complete single-file service graphs and stable database storage.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
