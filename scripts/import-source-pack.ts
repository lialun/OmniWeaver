import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const baseUrl = (
  process.env.API_BASE_URL ?? 'http://127.0.0.1:3000'
).replace(/\/+$/, '');
const token = process.env.API_TOKEN;
if (!token) throw new Error('Set API_TOKEN in the environment');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const packPaths = args.filter((arg) => !arg.startsWith('--'));

interface PackEntry {
  name: string;
  url: string;
  type: 'rss' | 'web' | 'api' | 'custom';
  code?: string;
  codeFile?: string;
  config?: Record<string, unknown>;
  intervalSeconds?: number;
  enabled?: boolean;
  useProxy?: boolean;
}

const headers = {
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
};

async function api(path: string, method = 'GET', body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  if (!response.ok)
    throw new Error(`${response.status} ${JSON.stringify(result)}`);
  return result;
}

async function main() {
  if (!packPaths.length)
    throw new Error('Usage: sources:import -- <pack.json>... [--dry-run]');
  const existing = (await api('/api/sources')) as unknown as Array<{
    name: string;
    url: string;
  }>;
  const knownUrls = new Set(existing.map((source) => source.url));
  let created = 0;
  let skipped = 0;
  let failed = 0;

  for (const packPath of packPaths) {
    const absolute = resolve(packPath);
    const pack = JSON.parse(await readFile(absolute, 'utf8')) as {
      sources: PackEntry[];
    };
    for (const entry of pack.sources) {
      if (knownUrls.has(entry.url)) {
        skipped++;
        continue;
      }
      const code = entry.code ?? (
        await readFile(resolve(entry.codeFile ?? ''), 'utf8')
      );
      const payload = {
        name: entry.name,
        url: entry.url,
        type: entry.type,
        code,
        config: entry.config ?? {},
        intervalSeconds: entry.intervalSeconds ?? 3600,
        enabled: entry.enabled ?? false,
        useProxy: entry.useProxy ?? false,
      };
      if (dryRun) {
        console.log('DRY', payload.name, payload.url);
        created++;
        continue;
      }
      try {
        await api('/api/sources', 'POST', payload);
        knownUrls.add(entry.url);
        created++;
        console.log('ADD', payload.name);
      } catch (error) {
        failed++;
        console.error('FAIL', payload.name, String(error));
      }
    }
  }
  console.log(
    JSON.stringify({ created, skipped, failed, dryRun }, null, 2),
  );
  if (failed) process.exitCode = 1;
}

await main();
