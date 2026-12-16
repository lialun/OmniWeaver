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
  const launcher = await readFile(
    new URL('../src/host-daemon.sh', import.meta.url),
    'utf8',
  );
  const budget = await readFile(
    new URL('../src/host-cgroup.ts', import.meta.url),
    'utf8',
  );
  for (const previous of [
    undefined,
    '123456',
    '42',
    'invalid',
    '77',
    'budget-denied',
  ]) {
    const root = await mkdtemp(join(tmpdir(), 'daemon-startup-'));
    try {
      const bin = join(root, 'bin');
      const pid = join(root, 'docker.pid');
      const started = join(root, 'started');
      const prepared = join(root, 'prepared');
      const script = join(root, 'entrypoint.sh');
      await mkdir(bin);
      const runtime = join(root, 'packages/runtime/src');
      await mkdir(runtime, { recursive: true });
      await writeFile(
        join(runtime, 'host-daemon.sh'),
        launcher.replaceAll('/var/run/docker.pid', pid),
      );
      await writeFile(join(runtime, 'host-cgroup.ts'), budget);
      await writeFile(
        script,
        entrypoint
          .replaceAll('/var/run/docker.pid', pid)
          .replaceAll('/tmp/omniweaver-dockerd.log', join(root, 'daemon.log')),
      );
      const budgetDenied = previous === 'budget-denied';
      if (previous !== undefined)
        await writeFile(pid, (budgetDenied ? '42' : previous) + '\n');
      const stubs = {
        // This test exercises shell/PID ownership on supported local hosts.
        // Real controller delegation is verified separately in Linux/gVisor.
        node: '#!/bin/sh\ntest "$1" = packages/runtime/src/host-cgroup.ts || exit 99\ntest -f "$1" || exit 98\nif [ "$ENTRYPOINT_TEST_BUDGET_DENIED" = 1 ]; then echo SANDBOX_CGROUP_UNAVAILABLE >&2; exit 1; fi\ntouch "$ENTRYPOINT_TEST_PREPARED"\nexit 0\n',
        readlink:
          '#!/bin/sh\ncase "$1" in /proc/77/exe) echo /usr/local/bin/dockerd;; /proc/42/exe) echo /usr/bin/sleep;; *) exit 1;; esac\n',
        docker:
          '#!/bin/sh\nif [ "$1" = info ]; then test -f "$ENTRYPOINT_TEST_STARTED"; else exit 0; fi\n',
        dockerd:
          '#!/bin/sh\ntest -f "$ENTRYPOINT_TEST_PREPARED" || exit 97\ntest "$1" = --host=unix:///var/run/docker.sock || exit 96\ntest "$2" = --exec-opt || exit 95\ntest "$3" = native.cgroupdriver=cgroupfs || exit 94\nif [ -e "$ENTRYPOINT_TEST_PID" ]; then exit 1; fi\necho $$ > "$ENTRYPOINT_TEST_PID"\ntouch "$ENTRYPOINT_TEST_STARTED"\nexec sleep 30\n',
      };
      for (const [name, text] of Object.entries(stubs)) {
        const path = join(bin, name);
        await writeFile(path, text);
        await chmod(path, 0o700);
      }
      const run = () =>
        exec('sh', [script, 'sh', '-c', 'exit 42'], {
          cwd: root,
          env: {
            ...process.env,
            PATH: bin + ':' + process.env.PATH,
            RUNTIME_IMAGE: 'fixture-executor',
            RUNTIME_DATA_DIR: join(root, 'runtime'),
            ENTRYPOINT_TEST_PID: pid,
            ENTRYPOINT_TEST_STARTED: started,
            ENTRYPOINT_TEST_PREPARED: prepared,
            ENTRYPOINT_TEST_BUDGET_DENIED: budgetDenied ? '1' : '0',
          },
          timeout: 10_000,
        });
      if (budgetDenied) {
        await assert.rejects(run, (error: unknown) => {
          const failure = error as { code: number; stderr: string };
          assert.equal(failure.code, 1);
          assert.match(failure.stderr, /SANDBOX_DAEMON_UNAVAILABLE/);
          return true;
        });
        assert.match(
          await readFile(join(root, 'daemon.log'), 'utf8'),
          /SANDBOX_CGROUP_UNAVAILABLE/,
        );
        assert.equal(
          await readFile(pid, 'utf8'),
          '42\n',
          'a rejected bootstrap must not mutate daemon registration',
        );
        await assert.rejects(readFile(started), { code: 'ENOENT' });
        await assert.rejects(readFile(prepared), { code: 'ENOENT' });
      } else if (previous === '77') {
        await assert.rejects(run, (error: unknown) => {
          const failure = error as { code: number; stderr: string };
          assert.equal(failure.code, 1);
          assert.match(failure.stderr, /SANDBOX_DAEMON_UNAVAILABLE/);
          return true;
        });
        assert.equal(await readFile(pid, 'utf8'), '77\n');
        assert.match(
          await readFile(join(root, 'daemon.log'), 'utf8'),
          /SANDBOX_DAEMON_ALREADY_RUNNING/,
        );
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
      if (!budgetDenied) await readFile(prepared);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
