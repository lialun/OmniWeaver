import { readFile, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

// A short-lived health check or guest can vanish between readdir, open
// and read. Linux returns ESRCH for an already-open status file in this case.
export async function processUid(pid, read = readFile) {
  try {
    const state = await read('/proc/' + pid + '/status', 'utf8');
    const value = state.match(/^Uid:\s+(\d+)/m)?.[1];
    if (value === undefined) throw Error('EXECUTOR_UID_MISSING');
    return Number(value);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return undefined;
    throw error;
  }
}

// Only called by the supervisor in its dedicated private PID namespace.
// Recheck any disappearing entry, including a parent leaving a detached child.
export async function reapGuests(uid) {
  for (let attempt = 0; attempt < 45; attempt++) {
    let retry = false;
    for (const pid of await readdir('/proc')) {
      if (!/^[1-9]\d*$/.test(pid)) continue;
      const owner = await processUid(pid);
      if (owner === undefined) {
        retry = true;
        continue;
      }
      if (owner !== uid) continue;
      retry = true;
      try {
        process.kill(Number(pid), 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    if (!retry) return;
    await delay(20);
  }
  throw Error('EXECUTOR_DRAIN_FAILED');
}
