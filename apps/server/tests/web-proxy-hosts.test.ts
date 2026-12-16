import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const exec = promisify(execFile);
const script = fileURLToPath(
  new URL('../../web/15-workbench-hosts.envsh', import.meta.url),
);
function hosts(publicUrl = '', additional = '') {
  return exec(
    '/bin/sh',
    ['-c', '. "$1"; printf "%s" "$OMNIWEAVER_WEB_HOSTS"', 'fixture', script],
    {
      env: {
        PATH: '/usr/bin:/bin',
        PUBLIC_BASE_URL: publicUrl,
        WEB_ALLOWED_HOSTS: additional,
      },
    },
  );
}

test('production proxy admits only default, configured public and additional literal hosts', async () => {
  assert.equal((await hosts()).stdout, 'localhost 127.0.0.1 [::1]');
  assert.equal(
    (
      await hosts(
        'HTTPS://Workbench.Example:8443/base',
        'extra.example,192.0.2.1,2001:db8::1',
      )
    ).stdout,
    'localhost 127.0.0.1 [::1] workbench.example extra.example 192.0.2.1 [2001:db8::1]',
  );
  assert.equal(
    (await hosts('http://[2001:db8::2]:8080/')).stdout,
    'localhost 127.0.0.1 [::1] [2001:db8::2]',
  );
});

test('production proxy rejects wildcard, port and config syntax without interpolating it', async () => {
  for (const value of [
    '*.example',
    'example.test:8080',
    'example;return 200;',
    'example\nserver',
    '$(id)',
    '[abc]',
  ])
    await assert.rejects(hosts('', value), (error: unknown) => {
      assert.match(
        (error as { stderr: string }).stderr,
        /INVALID_WORKBENCH_ALLOWED_HOST/,
      );
      return true;
    });
  await assert.rejects(hosts('https://example;return 200;'));
});
