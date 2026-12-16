// Destructive only to its own random Compose project and temporary fixture data.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '..');
const temporary = await mkdtemp(join(tmpdir(), 'ow-production-smoke-'));
const project = 'ow-production-smoke-' + randomUUID().slice(0, 8);
const override = join(temporary, 'smoke.yaml');
const embedding = process.env.DEPLOYMENT_SMOKE_EMBEDDING === 'true';
const env = { ...process.env, API_TOKEN: randomBytes(32).toString('hex'),
  SECRETS_KEY: randomBytes(32).toString('hex'), POSTGRES_PASSWORD: randomBytes(32).toString('hex'),
  COMPOSE_PROFILES: embedding ? 'embedding' : '', LOCAL_EMBEDDING: String(embedding),
  PUBLIC_BASE_URL: 'http://127.0.0.1', WEB_BIND_ADDRESS: '127.0.0.1',
  PROXY_URL: '', WEB_ALLOWED_HOSTS: '', NETWORK_DNS: 'system', BROWSER_CDP_URL: '', BROWSER_EGRESS_URL: '',
};
const args = ['compose', '--env-file', '/dev/null', '--project-name', project,
  '-f', join(root, 'compose.yaml'), '-f', override];
async function run(parameters: string[]) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('docker', [...args, ...parameters], { cwd: root, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('PRODUCTION_SMOKE_COMMAND_FAILED')));
  });
}
async function command(parameters: string[]) {
  return (await exec('docker', [...args, ...parameters], { cwd: root, env, maxBuffer: 8 * 1024 * 1024 })).stdout;
}
await writeFile(override, `services:
  db:
    ports: !reset []
    volumes: !override
      - type: tmpfs
        target: /var/lib/postgresql/data
      - type: bind
        source: ${JSON.stringify(join(root, 'apps/server/schema.sql'))}
        target: /docker-entrypoint-initdb.d/001-schema.sql
        read_only: true
  server:
    build:
      args:
        INSTALL_CHROME: ${JSON.stringify(process.env.DEPLOYMENT_SMOKE_INSTALL_CHROME ?? (process.arch === 'arm64' ? 'false' : 'true'))}
    ports: !override
      - '127.0.0.1::3000'
    volumes: !override
      - smoke-assets:/app/data/assets
      - smoke-icons:/app/data/icons
      - smoke-browser:/app/data/browser
      - runtime:/app/data/runtime
      - executor-docker:/var/lib/docker
  web:
    ports: !override
      - '127.0.0.1::80'
volumes:
  smoke-assets:
  smoke-icons:
  smoke-browser:
`);
try {
  await run(['up', '-d', '--build', '--wait', '--wait-timeout', '1200']);
  let origin = 'http://' + (await command(['port', 'web', '80'])).trim();
  const apiOrigin = 'http://' + (await command(['port', 'server', '3000'])).trim();
  assert.equal((await fetch(apiOrigin + '/health')).status, 200);
  assert.equal((await fetch(origin + '/')).status, 200);
  assert.equal((await fetch(origin + '/api/sources')).status, 403);
  async function api(path: string, method = 'GET', data?: unknown) {
    const response = await fetch(origin + '/api' + path, { method,
      headers: { 'x-omniweaver-ui': '1', 'content-type': 'application/json', origin },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    assert.ok(response.ok, `production proxy API ${method} ${path}: ${response.status}`);
    return response.json();
  }
  const source = await api('/sources', 'POST', {
    name: 'Disposable production deployment fixture', type: 'api', url: 'https://fixture.example/', enabled: false,
    code: `import fs from 'node:fs';
      export default async () => {
        const n = fs.existsSync('count') ? Number(fs.readFileSync('count','utf8'))+1 : 1;
        fs.writeFileSync('count', String(n));
        return [{externalId:'deployment',content:String(n)}];
      };`,
  });
  assert.equal((await api('/sources/' + source.id + '/run', 'POST')).status, 'succeeded');
  assert.equal((await api('/sources/' + source.id + '/items'))[0].content, '1');
  // Exercise the same logical backup/restore method documented for operators, in a separate fixture database.
  const dump = join(temporary, 'database.dump');
  const saved = await exec('docker', [...args, 'exec', '-T', 'db', 'pg_dump', '-U', 'omniweaver', '-Fc', 'omniweaver'], { cwd: root, env, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
  await writeFile(dump, saved.stdout);
  await command(['exec', '-T', 'db', 'createdb', '-U', 'omniweaver', 'restore_fixture']);
  // A recovery target already has the mounted first-start schema, just as the guide describes.
  await command(['exec', '-T', 'db', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'omniweaver', '-d', 'restore_fixture', '-f', '/docker-entrypoint-initdb.d/001-schema.sql']);
  await run(['cp', dump, 'db:/tmp/deployment-smoke.dump']);
  await command(['exec', '-T', 'db', 'pg_restore', '--clean', '--if-exists', '--no-owner', '--exit-on-error', '-U', 'omniweaver', '-d', 'restore_fixture', '/tmp/deployment-smoke.dump']);
  const restored = await command(['exec', '-T', 'db', 'psql', '-U', 'omniweaver', '-d', 'restore_fixture', '-Atc', 'select count(*) from sources']);
  assert.equal(restored.trim(), '1');
  await run(['stop', 'web', 'server']);
  await run(['cp', '-a', 'server:/app/data/runtime', join(temporary, 'runtime')]);
  // Restore into a new empty work volume, rather than only proving ordinary restart persistence.
  await run(['rm', '-f', 'server']);
  await writeFile(override, (await readFile(override, 'utf8'))
    .replace('- runtime:/app/data/runtime', '- restored-runtime:/app/data/runtime')
    .replace('volumes:\n  smoke-assets:', 'volumes:\n  restored-runtime:\n  smoke-assets:'));
  await run(['create', 'server']);
  await run(['cp', '-a', join(temporary, 'runtime'), 'server:/app/data/']);
  const ownership = await command(['run', '--rm', '--no-deps', '--entrypoint', 'node', 'server', '-e',
    "const s=require('node:fs').statSync('/app/data/runtime');console.log(JSON.stringify({uid:s.uid,mode:s.mode&511}))"]);
  console.log('Restored runtime root ownership:', ownership.trim());
  // Archive transfer through another OS/user can remap owner IDs. Restore the trusted root invariant.
  await run(['run', '--rm', '--no-deps', '--entrypoint', 'sh', 'server', '-ec',
    'chown -R 0:0 /app/data/runtime; chmod 0700 /app/data/runtime']);
  await run(['up', '-d', '--wait', '--wait-timeout', '1200']);
  // Docker may allocate new random host ports after stopping a container.
  origin = 'http://' + (await command(['port', 'web', '80'])).trim();
  assert.equal((await api('/sources/' + source.id + '/items'))[0].content, '1');
  const restoredRun = await api('/sources/' + source.id + '/run', 'POST');
  assert.equal(restoredRun.status, 'succeeded', JSON.stringify({ error: restoredRun.error, errorCode: restoredRun.errorCode }));
  assert.equal((await api('/sources/' + source.id + '/items'))[0].content, '2');
  if (embedding) {
    const output = await command(['exec', '-T', 'embedding', 'curl', '-fsS', 'http://127.0.0.1:8080/v1/embeddings',
      '-H', 'Content-Type: application/json', '-d', JSON.stringify({ model: 'bge-small-zh-v1.5-q8-0', input: '部署验证', encoding_format: 'float' })]);
    assert.equal(JSON.parse(output).data[0].embedding.length, 512);
  }
  console.log('Production deployment smoke passed: clean schema, production Web/API proxy, actual gVisor collection, logical backup/restore, runtime backup/restore and restart persistence' + (embedding ? ', verified model download and 512-dimensional embedding.' : '.'));
} catch (error) {
  // Preserve bounded diagnostics before deleting this fixture project. Never dump environment/config.
  console.error(await command(['logs', '--no-color', '--tail', '35']).catch(() => 'Smoke logs unavailable'));
  throw error;
} finally {
  await exec('docker', [...args, 'down', '--volumes', '--remove-orphans'], { cwd: root, env, timeout: 60_000 }).catch(() => {});
  await rm(temporary, { recursive: true, force: true });
}
