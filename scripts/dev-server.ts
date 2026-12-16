import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--build')) {
  console.error('Usage: npm run dev:server -- [--build]');
  process.exit(1);
}
const file = await readFile(resolve(root, '.env'), 'utf8').catch(
  (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  },
);
const env = { ...parseEnv(file), ...process.env };
if (!env.DATABASE_URL || !env.API_TOKEN || env.API_TOKEN.length < 24) {
  console.error(
    'Set DATABASE_URL and API_TOKEN (at least 24 characters) in .env.',
  );
  process.exitCode = 1;
} else {
  let database: URL | undefined;
  try {
    database = new URL(env.DATABASE_URL);
    if (!['postgresql:', 'postgres:'].includes(database.protocol))
      database = undefined;
  } catch {}
  if (!database) {
    console.error('DATABASE_URL_INVALID');
    process.exitCode = 1;
  } else {
    if (['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname))
      database.hostname = 'host.docker.internal';
    console.log(
      'Starting the local Linux/gVisor backend through Docker; source changes reload automatically.',
    );
    const child = spawn(
      'docker',
      [
        'compose',
        '-f',
        'compose.yaml',
        '-f',
        'compose.dev.yaml',
        '--profile',
        'app',
        'up',
        ...(args.includes('--build') ? ['--build'] : []),
        '--no-deps',
        'server',
      ],
      {
        cwd: root,
        stdio: 'inherit',
        // --no-deps reuses the configured database; this value only resolves the unused db service.
        env: { ...env, POSTGRES_PASSWORD: env.POSTGRES_PASSWORD || 'unused-dev-database', DEV_DATABASE_URL: database.href },
      },
    );
    const interrupt = () => child.kill('SIGINT'),
      terminate = () => child.kill('SIGTERM');
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', terminate);
    child.once('error', () => {
      console.error('DOCKER_UNAVAILABLE: start Docker Desktop and retry.');
      process.exitCode = 1;
    });
    child.once('exit', (code) => {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', terminate);
      process.exitCode = code ?? 1;
    });
  }
}
