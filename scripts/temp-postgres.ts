import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';

const run = promisify(execFile);

// Opt-in local installation for Unix hosts without Docker. Never accept an
// existing database URL or data directory. The private cluster owns its socket.
export async function tempPostgres(bin: string) {
  if (process.platform === 'win32' || !isAbsolute(bin))
    throw Error('POSTGRES_TEST_BIN_INVALID');
  const root = await mkdtemp('/tmp/ow-pg-');
  const data = join(root, 'database');
  const options = {
    cwd: root,
    env: { HOME: root, PATH: bin + ':/usr/bin:/bin', LANG: 'C' },
  };
  const ctl = (...args: string[]) =>
    run(join(bin, 'pg_ctl'), ['-D', data, '-w', ...args], options);
  try {
    await run(
      join(bin, 'initdb'),
      [
        '-D',
        data,
        '-U',
        'postgres',
        '--encoding=UTF8',
        '--locale=C',
        '--auth-host=reject',
        '--auth-local=trust',
      ],
      options,
    );
    await ctl(
      '-l',
      join(root, 'postgres.log'),
      '-o',
      "-c listen_addresses='' -k " + root + ' -c unix_socket_permissions=0700',
      'start',
    );
  } catch (error) {
    const running = await ctl('status').then(
      () => true,
      () => false,
    );
    if (running) await ctl('-m', 'fast', 'stop');
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  const url = new URL('postgresql://postgres@localhost/postgres');
  url.searchParams.set('host', root);
  return {
    url: url.href,
    async close() {
      await ctl('-m', 'fast', 'stop');
      await rm(root, { recursive: true, force: true });
    },
  };
}
