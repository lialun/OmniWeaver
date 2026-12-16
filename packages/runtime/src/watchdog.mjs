// Independent trusted host watchdog survives an application-process crash.
import { execFile } from 'node:child_process';
const [name, duration, socketPath] = process.argv.slice(2);
if (
  !/^ow-[a-f0-9-]{36}$/.test(name) ||
  !Number.isSafeInteger(Number(duration)) ||
  Number(duration) <= 0 ||
  !socketPath?.startsWith('/') ||
  /[\r\n\0]/.test(socketPath)
)
  process.exit(1);
setTimeout(() => {
  // Keep the idle watcher small. The CLI is needed only when its deadline fires;
  // explicit local host/API identity must match the execution owner.
  const env = { ...process.env, DOCKER_API_VERSION: '1.44' };
  delete env.DOCKER_CONTEXT;
  delete env.DOCKER_TLS_VERIFY;
  delete env.DOCKER_CERT_PATH;
  execFile(
    'docker',
    [
      '--host',
      'unix://' + socketPath.split('/').map(encodeURIComponent).join('/'),
      'rm',
      '-fv',
      name,
    ],
    { timeout: 10_000, env },
    () => process.exit(0),
  );
}, Number(duration));
