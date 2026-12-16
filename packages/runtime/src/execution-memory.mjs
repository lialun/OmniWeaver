import { readFile } from 'node:fs/promises';
export async function executionMemory() {
  if (process.platform !== 'linux') return null;
  try {
    const [current, maximum, stat, events] = await Promise.all(
      ['memory.current', 'memory.max', 'memory.stat', 'memory.events'].map(
        (name) => readFile('/sys/fs/cgroup/' + name, 'utf8'),
      ),
    );
    const fields = Object.fromEntries(
      (stat.trim() + '\n' + events.trim())
        .split('\n')
        .map((line) => line.split(/\s+/)),
    );
    const value = {
      currentBytes: Number(current),
      workingSetBytes: Math.max(
        0,
        Number(current) - Number(fields.inactive_file),
      ),
      anonymousBytes: Number(fields.anon),
      limitBytes: maximum.trim() === 'max' ? null : Number(maximum),
      oomKills: Number(fields.oom_kill),
    };
    return Object.values(value).every(
      (n) => n === null || (Number.isSafeInteger(n) && n >= 0),
    )
      ? value
      : null;
  } catch {
    return null;
  }
}
