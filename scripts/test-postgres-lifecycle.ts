import { tempPostgres } from './temp-postgres.ts';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const name = 'ow-postgres-lifecycle-' + randomUUID();
const root = resolve(import.meta.dirname, '..');
const tests = process.argv.slice(2);
if (!tests.length) throw new Error('LIFECYCLE_TEST_FILE_REQUIRED');
const abort = new AbortController();
const cancel = () => abort.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
const bin = process.env.OMNIWEAVER_POSTGRES_TEST_BIN;
let local: Awaited<ReturnType<typeof tempPostgres>> | undefined;
try {
  let url: string;
  if (bin) {
    local = await tempPostgres(bin);
    url = local.url;
    abort.signal.throwIfAborted();
  } else {
    await exec('docker', [
      'run',
      '-d',
      '--name',
      name,
      '--cpus=1',
      '--memory=768m',
      '-e',
      'POSTGRES_PASSWORD=lifecycle-fixture-only',
      '-p',
      '127.0.0.1::5432',
      '--tmpfs',
      '/var/lib/postgresql/data',
      process.env.OMNIWEAVER_POSTGRES_SMOKE_IMAGE ?? 'postgres:17-bookworm',
    ]);
    abort.signal.throwIfAborted();
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      abort.signal.throwIfAborted();
      try {
        await exec('docker', [
          'exec',
          name,
          'pg_isready',
          '-U',
          'postgres',
          '-d',
          'postgres',
        ]);
        ready = true;
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (!ready) throw new Error('LIFECYCLE_FIXTURE_DATABASE_UNAVAILABLE');
    const mapping = (
      await exec('docker', ['port', name, '5432/tcp'])
    ).stdout.trim();
    url = `postgresql://postgres:lifecycle-fixture-only@${mapping}/postgres`;
  }
  const result = await exec(process.execPath, ['--test', ...tests], {
    cwd: root,
    env: {
      ...process.env,
      OMNIWEAVER_POSTGRES_SMOKE_ADMIN: url,
    },
    timeout: 60_000,
    signal: abort.signal,
  });
  process.stdout.write(result.stdout);
} finally {
  if (local) await local.close();
  else if (!bin) await exec('docker', ['rm', '-f', name]).catch(() => {});
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
}
