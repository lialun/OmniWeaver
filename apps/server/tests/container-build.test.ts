import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const execute = promisify(execFile);
const dockerfile = await readFile(
  new URL('../../../Dockerfile', import.meta.url),
  'utf8',
);
const installObscura = dockerfile.match(
  /^RUN (if \[ "\$INSTALL_OBSCURA"[\s\S]*?^    fi)$/m,
)?.[1];
assert.ok(
  installObscura,
  'The production browser installation must be exercised.',
);

async function install(failCommand = '', enabled = 'true') {
  const root = await mkdtemp(join(tmpdir(), 'ow-image-install-'));
  const calls = join(root, 'calls');
  try {
    for (const command of ['apt-get', 'curl', 'tar', 'chmod', 'rm']) {
      await writeFile(
        join(root, command),
        `#!/bin/sh
printf '%s\\n' "\${0##*/}" >> "$BUILD_TEST_CALLS"
if [ "\${0##*/}" = "$BUILD_TEST_FAIL" ]; then exit 42; fi
`,
        { mode: 0o700 },
      );
    }
    const result = await execute(
      '/bin/sh',
      ['-c', installObscura!.replaceAll('\\\n', '')],
      {
        env: {
          PATH: root,
          TARGETARCH: 'arm64',
          OBSCURA_VERSION: 'fixture',
          INSTALL_OBSCURA: enabled,
          BUILD_TEST_CALLS: calls,
          BUILD_TEST_FAIL: failCommand,
        },
      },
    ).then(
      () => 0,
      (error: { code: number }) => error.code,
    );
    return {
      code: result,
      calls: (await readFile(calls, 'utf8').catch(() => ''))
        .trim()
        .split('\n')
        .filter(Boolean),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

for (const command of ['apt-get', 'curl', 'tar', 'chmod']) {
  test(`production image rejects a failed Obscura ${command} step`, async () => {
    const result = await install(command);
    assert.notEqual(
      result.code,
      0,
      'A missing browser must fail the image build.',
    );
    assert.equal(
      result.calls.at(-1),
      command,
      'No later install or cleanup step may mask the failure.',
    );
  });
}

test('production image completes the enabled browser install and skips a disabled one', async () => {
  assert.deepEqual(await install(), {
    code: 0,
    calls: ['apt-get', 'apt-get', 'rm', 'curl', 'tar', 'chmod', 'rm'],
  });
  assert.deepEqual(await install('', 'false'), { code: 0, calls: [] });
});
