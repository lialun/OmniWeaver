import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '..');
const temporary = await mkdtemp(join(tmpdir(), 'ow-web-proxy-'));
const name = 'ow-web-proxy-' + randomUUID();
const token = 'fixture-only-proxy-token';
try {
  await writeFile(
    join(temporary, 'fixture.conf'),
    `server {
    listen 3000;
    location / {
      add_header X-Fixture-Authorization $http_authorization always;
      return 200 'upstream fixture';
    }
  }`,
  );
  const args = [
    'run',
    '-d',
    '--name',
    name,
    '--add-host',
    'server:127.0.0.1',
    '-p',
    '127.0.0.1::80',
    '-e',
    'API_TOKEN=' + token,
    '-e',
    'PUBLIC_BASE_URL=https://workbench.example',
    '-e',
    'WEB_ALLOWED_HOSTS=extra.example,192.0.2.1',
    '-e',
    'NGINX_ENVSUBST_FILTER=^(API_TOKEN|OMNIWEAVER_WEB_HOSTS)$',
    '--mount',
    `type=bind,src=${root}/apps/web/nginx.conf.template,dst=/etc/nginx/templates/default.conf.template,readonly`,
    '--mount',
    `type=bind,src=${temporary}/fixture.conf,dst=/etc/nginx/conf.d/fixture.conf,readonly`,
    '--mount',
    `type=bind,src=${root}/apps/web/15-workbench-hosts.envsh,dst=/docker-entrypoint.d/15-workbench-hosts.envsh,readonly`,
    'nginx:1.27-alpine',
  ];
  await exec('docker', args);
  const mapping = (
    await exec('docker', ['port', name, '80/tcp'])
  ).stdout.trim();
  const origin = 'http://' + mapping;
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await fetch(origin, { signal: AbortSignal.timeout(1000) });
      ready = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.ok(ready, 'The disposable Nginx must start.');
  const failures: string[] = [];
  async function check(
    label: string,
    path: string,
    status: number,
    headers: Record<string, string> = {},
    method = 'GET',
    authorization?: string,
  ) {
    // Use HTTP's explicit Host control; fetch can discard an overridden Host.
    const response = await new Promise<{
      status: number | undefined;
      authorization: string | string[] | undefined;
    }>((resolve, reject) => {
      const outgoing = request(
        origin + path,
        { method, headers, signal: AbortSignal.timeout(5000) },
        (incoming) => {
          incoming.resume();
          incoming.on('error', reject);
          incoming.on('end', () =>
            resolve({
              status: incoming.statusCode,
              authorization: incoming.headers['x-fixture-authorization'],
            }),
          );
        },
      );
      outgoing.on('error', reject);
      outgoing.end();
    });
    if (
      response.status !== status ||
      (authorization !== undefined &&
        (response.authorization ?? '') !== authorization)
    )
      failures.push(`${label}: status=${response.status}, expected=${status}`);
    else console.log(label + ': passed');
  }
  await check(
    'same-origin management',
    '/api/settings',
    200,
    { 'x-omniweaver-ui': '1', origin },
    'GET',
    'Bearer ' + token,
  );
  await check('missing UI header', '/api/settings', 403);
  await check(
    'cross-site form',
    '/api/settings',
    403,
    { origin: 'https://hostile.example', 'content-type': 'text/plain' },
    'POST',
  );
  await check('cross-site browser request', '/api/settings', 403, {
    'x-omniweaver-ui': '1',
    'sec-fetch-site': 'cross-site',
  });
  await check('different Origin', '/api/settings', 403, {
    'x-omniweaver-ui': '1',
    origin: 'https://hostile.example',
  });
  await check('unlisted Host', '/api/settings', 403, {
    host: 'hostile.example',
    'x-omniweaver-ui': '1',
  });
  await check('configured public Host', '/api/settings', 200, {
    host: 'workbench.example',
    origin: 'https://workbench.example',
    'x-omniweaver-ui': '1',
  });
  await check('additional allowed Host', '/api/settings', 200, {
    host: 'extra.example',
    'x-omniweaver-ui': '1',
  });
  await check('managed image', '/api/assets/' + 'a'.repeat(64), 200);
  await check(
    'asset prefix cannot bypass management guard',
    '/api/assets/not-an-asset',
    403,
  );
  await check(
    'OAuth navigation',
    '/api/auth/callback/oauth2/fixture/profile?state=fixture',
    200,
    { 'sec-fetch-site': 'cross-site' },
    'GET',
    '',
  );
  await check(
    'custom callback form',
    '/api/auth/callback/custom/fixture/channel',
    200,
    { origin: 'https://login.example', 'sec-fetch-site': 'cross-site' },
    'POST',
    '',
  );
  await check(
    'callback rejects other methods',
    '/api/auth/callback/oauth2/fixture/profile',
    403,
    {},
    'DELETE',
  );
  await check(
    'callback prefix cannot bypass management guard',
    '/api/auth/callback/oauth2/fixture/profile/extra',
    403,
  );
  await check(
    'report authorization retained',
    '/report/' + randomUUID(),
    200,
    { authorization: 'Bearer report-fixture' },
    'POST',
    'Bearer report-fixture',
  );
  await check(
    'report does not inherit owner token',
    '/report/' + randomUUID(),
    200,
    {},
    'POST',
    '',
  );
  assert.deepEqual(failures, []);
} finally {
  await exec('docker', ['rm', '-f', name]).catch(() => {});
  await rm(temporary, { recursive: true, force: true });
}
