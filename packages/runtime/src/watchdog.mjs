// Independent trusted host watchdog survives an application-process crash.
import { execFile } from 'node:child_process';
const [name, duration] = process.argv.slice(2);
if (
  !/^ow-[a-f0-9-]{36}$/.test(name) ||
  !Number.isSafeInteger(Number(duration)) ||
  Number(duration) <= 0
)
  process.exit(1);
setTimeout(() => {
  execFile('docker', ['rm', '-f', name], { timeout: 10000 }, () =>
    process.exit(0),
  );
}, Number(duration));
