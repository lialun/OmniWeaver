import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  readFile,
  writeFile,
  mkdir,
  chmod,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

test('private daemon startup removes stale PID files without accepting a live daemon', async () => {
  const entrypoint = await readFile(
    new URL('../../../scripts/container-entrypoint.sh', import.meta.url),
    'utf8',
  );
  for (const previous of [undefined, '123456', '42', 'invalid', '77']) {
    const root = await mkdtemp(join(tmpdir(), 'daemon-startup-'));
    try {
      const bin = join(root, 'bin');
      const pid = join(root, 'docker.pid');
      const started = join(root, 'started');
      const script = join(root, 'entrypoint.sh');
      await mkdir(bin);
      await writeFile(
        script,
        entrypoint
          .replaceAll('/var/run/docker.pid', pid)
          .replaceAll('/tmp/omniweaver-dockerd.log', join(root, 'daemon.log')),
      );
      if (previous !== undefined) await writeFile(pid, previous + '\n');
      const stubs = {
        readlink:
          '#!/bin/sh\ncase "$1" in /proc/77/exe) echo /usr/local/bin/dockerd;; /proc/42/exe) echo /usr/bin/sleep;; *) exit 1;; esac\n',
        docker:
          '#!/bin/sh\nif [ "$1" = info ]; then test -f "$ENTRYPOINT_TEST_STARTED"; else exit 0; fi\n',
        dockerd:
          '#!/bin/sh\nif [ -e "$ENTRYPOINT_TEST_PID" ]; then exit 1; fi\necho $$ > "$ENTRYPOINT_TEST_PID"\ntouch "$ENTRYPOINT_TEST_STARTED"\nexec sleep 30\n',
      };
      for (const [name, text] of Object.entries(stubs)) {
        const path = join(bin, name);
        await writeFile(path, text);
        await chmod(path, 0o700);
      }
      const run = () =>
        exec('sh', [script, 'sh', '-c', 'exit 42'], {
          env: {
            ...process.env,
            PATH: bin + ':' + process.env.PATH,
            RUNTIME_IMAGE: 'fixture-executor',
            RUNTIME_DATA_DIR: join(root, 'runtime'),
            ENTRYPOINT_TEST_PID: pid,
            ENTRYPOINT_TEST_STARTED: started,
          },
          timeout: 10_000,
        });
      if (previous === '77') {
        await assert.rejects(run, (error: unknown) => {
          const failure = error as { code: number; stderr: string };
          assert.equal(failure.code, 1);
          assert.match(failure.stderr, /SANDBOX_DAEMON_ALREADY_RUNNING/);
          return true;
        });
        assert.equal(await readFile(pid, 'utf8'), '77\n');
        await assert.rejects(readFile(started), { code: 'ENOENT' });
      } else {
        await assert.rejects(run, (error: unknown) => {
          const failure = error as { code: number; stdout: string };
          assert.equal(failure.code, 42, previous);
          assert.match(failure.stdout, /Isolated executor ready/);
          return true;
        });
        assert.match(await readFile(pid, 'utf8'), /^\d+\n$/);
        await readFile(started);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
