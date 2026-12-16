import { createServer } from 'node:http';
import { readFile, mkdir, chmod } from 'node:fs/promises';
import { bootstrap } from '../apps/server/src/bootstrap.ts';
import { readHostBudget } from '@omniweaver/runtime';
import { connectPostgres } from '../apps/server/src/persistence/postgres.ts';
import { createCollectionStore } from '../apps/server/src/persistence/collection-store.ts';
import { benchmarkItem } from './bench-platform-workload.ts';
import {
  seedBenchmarkHistory,
  historyRunPrefix,
  type HistoryProgress,
} from './bench-platform-history.ts';

// This program is copied to an owned, disposable Linux benchmark container.
// It never reads .env or accepts an existing database through environment variables.
const config = JSON.parse(await readFile('/bench-config.json', 'utf8')) as {
  token: string;
  databaseUrl: string;
  sources: number;
  items: number;
  bodyBytes: number;
  periodSeconds: number;
  history: HistoryProgress;
  resourceBudget: {memoryBytes:number;cpuCount:number};
};
if (
  new URL(config.databaseUrl).hostname !== 'db' ||
  new URL(config.databaseUrl).pathname !== '/bench'
)
  throw new Error('BENCH_DATABASE_NOT_OWNED');
const hostBudget = await readHostBudget();
if(hostBudget.memoryLimitBytes!==config.resourceBudget.memoryBytes || hostBudget.cpuQuotaMicros===null || hostBudget.cpuQuotaMicros/hostBudget.cpuPeriodMicros!==config.resourceBudget.cpuCount)
  throw new Error('BENCH_BUDGET_SCOPE_UNPROVEN');
const db = connectPostgres(config.databaseUrl, 2);
await db.exec(
  await readFile(new URL('../apps/server/schema.sql', import.meta.url), 'utf8'),
);
await mkdir('/app/data/runtime', { recursive: true, mode: 0o700 });
await chmod('/app/data/runtime', 0o700);
const lifetime = new AbortController();
const app = await bootstrap({
  databaseUrl: config.databaseUrl,
  apiToken: config.token,
  host: '0.0.0.0',
  port: 3000,
  signal: lifetime.signal,
});
const store = createCollectionStore(db);
// All samples cover the verified namespace budget, including guest siblings.
const cgroup = '/sys/fs/cgroup';
let samplePending: Promise<void> | undefined;
let measuring = false;
const samples: Array<{
  at: number;
  memory: number;
  fileCache: number;
  cpuUsec: number;
  oomKills: number;
}> = [];
const fields = (text: string) =>
  Object.fromEntries(
    text
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/, 2))
      .map(([key, value]) => [key, Number(value)]),
  );
async function sample() {
  const [current, stat, cpu, events] = await Promise.all(
    ['memory.current', 'memory.stat', 'cpu.stat', 'memory.events'].map((name) =>
      readFile(cgroup + '/' + name, 'utf8'),
    ),
  );
  samples.push({
    at: Date.now(),
    memory: Number(current),
    fileCache: fields(stat).inactive_file ?? 0,
    cpuUsec: fields(cpu).usage_usec ?? 0,
    oomKills: fields(events).oom_kill ?? 0,
  });
}
const timer = setInterval(() => {
  if (!measuring || samplePending) return;
  samplePending = sample().finally(() => {
    samplePending = undefined;
  });
  void samplePending.catch(() => {
    lifetime.abort(new Error('BENCH_SAMPLER_FAILED'));
  });
}, 1000);
let closing: Promise<void> | undefined;
let historyJob: Promise<void> | undefined;
const historyState: {
  status: 'idle' | 'running' | 'done' | 'failed';
  progress: HistoryProgress;
  result?: unknown;
  error?: string;
  sqlState?: string;
} = {
  status: 'idle',
  progress: { items: 0, runs: 0, rows: 0 },
};
function close() {
  return (closing ??= (async () => {
    measuring = false;
    clearInterval(timer);
    await samplePending;
    lifetime.abort(new Error('BENCH_FINISHED'));
    await historyJob;
    await app.close();
    await db.close();
  })());
}
const control = createServer(async (request, response) => {
  if (request.headers.authorization !== 'Bearer ' + config.token) {
    response.writeHead(401).end();
    return;
  }
  const path = new URL(request.url ?? '/', 'http://fixture-control').pathname;
  response.setHeader('content-type', 'application/json');
  try {
    if (path === '/database-stats' && request.method === 'GET') {
      const counters = (
        await db.query(`SELECT d.blks_read::text,d.blks_hit::text,d.temp_bytes::text,d.temp_files::text,
        d.tup_inserted::text,d.tup_updated::text,d.tup_deleted::text,w.wal_bytes::text,
        d.stats_reset AS database_reset,w.stats_reset AS wal_reset,clock_timestamp() AS observed_at
        FROM pg_stat_database d CROSS JOIN pg_stat_wal w WHERE d.datname=current_database()`)
      ).rows[0];
      response.end(JSON.stringify(counters));
      return;
    }
    if (path === '/history' && request.method === 'POST') {
      if (historyState.status === 'idle') {
        let body = '';
        for await (const chunk of request) {
          body += String(chunk);
          if (body.length > 4096) throw new Error('BENCH_CONTROL_INPUT_LIMIT');
        }
        const input = JSON.parse(body) as { templateRunId?: string };
        if (
          !input.templateRunId ||
          !/^[0-9a-f-]{36}$/.test(input.templateRunId)
        )
          throw new Error('BENCH_HISTORY_TEMPLATE_INVALID');
        historyState.status = 'running';
        historyJob = seedBenchmarkHistory(
          db,
          config.history,
          input.templateRunId,
          lifetime.signal,
          (progress) => {
            historyState.progress = progress;
          },
        )
          .then(async (result) => {
            await db.exec(
              "DELETE FROM data_rows WHERE table_id='bench_results'",
            );
            await db.query('DELETE FROM processing_runs WHERE id=$1', [
              input.templateRunId,
            ]);
            historyState.result = result;
            historyState.status = 'done';
          })
          .catch((error) => {
            historyState.status = 'failed';
            historyState.error =
              error instanceof Error &&
              /^BENCH_HISTORY_[A-Z_]+$/.test(error.message)
                ? error.message
                : 'BENCH_HISTORY_SEED_FAILED';
            const code = (error as { code?: unknown })?.code;
            if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code))
              historyState.sqlState = code;
          });
      }
      response.end(JSON.stringify({ status: historyState.status }));
      return;
    }
    if (path === '/history' && request.method === 'GET') {
      response.end(JSON.stringify(historyState));
      return;
    }
    if (path === '/template-inputs' && request.method === 'GET') {
      const rows = (
        await db.query(`SELECT i.id FROM collected_items i JOIN sources s ON i.source_id=s.id
        WHERE s.name=(SELECT min(name) FROM sources) AND i.external_id LIKE 'item-%' ORDER BY i.external_id LIMIT 2`)
      ).rows;
      response.end(JSON.stringify({ ids: rows.map((row) => String(row.id)) }));
      return;
    }
    if (path === '/environment' && request.method === 'GET') {
      const database = (
        await db.query(`SELECT current_setting('server_version') AS version,
        current_setting('shared_buffers') AS shared_buffers,current_setting('work_mem') AS work_mem,
        current_setting('max_connections') AS max_connections`)
      ).rows[0];
      response.end(JSON.stringify({ database, node: process.version, hostBudget }));
      return;
    }
    if (path === '/seed' && request.method === 'POST') {
      const rows = (await db.query('SELECT id FROM sources ORDER BY name'))
        .rows;
      if (rows.length !== config.sources) throw new Error('BENCH_SOURCE_COUNT');
      for (let index = 0; index < rows.length; index++) {
        const source = await store.getSource(String(rows[index].id));
        if (!source) throw new Error('BENCH_SOURCE_MISSING');
        const run = await store.startRun(source);
        await store.complete(
          run.id,
          source.id,
          Array.from({ length: config.items }, (_, item) =>
            benchmarkItem(index, item, 0, config.bodyBytes),
          ),
          [],
        );
      }
      response.end(JSON.stringify({ seeded: rows.length * config.items }));
      return;
    }
    if (path === '/start' && request.method === 'POST') {
      const rows = (await db.query('SELECT id FROM sources ORDER BY name'))
        .rows;
      const start = Date.now() + 1000;
      await db.query(
        `UPDATE sources s SET enabled=true,last_poll_started_at=NULL,
        next_run_at=to_timestamp($2::double precision/1000)+($3::double precision*(input.n-1)/$4)*interval '1 second'
        FROM unnest($1::uuid[]) WITH ORDINALITY input(id,n) WHERE s.id=input.id`,
        [rows.map((row) => row.id), start, config.periodSeconds, rows.length],
      );
      samples.length = 0;
      await sample();
      measuring = true;
      response.end(JSON.stringify({ start }));
      return;
    }
    if (path === '/drain' && request.method === 'POST') {
      await db.exec('UPDATE sources SET enabled=false');
      measuring = false;
      await samplePending;
      await sample();
      response.end(JSON.stringify({ samples }));
      return;
    }
    if (path === '/state' && request.method === 'GET') {
      const counts = (
        await db.query(`SELECT
        (SELECT count(*)::int FROM collection_runs WHERE status='running') AS collections,
        (SELECT count(*)::int FROM processing_runs WHERE status='running') AS workflows,
        (SELECT count(*)::int FROM collection_changes c WHERE EXISTS(
          SELECT 1 FROM processing_tasks t WHERE t.definition->>'enabled'='true' AND c.sequence>t.collection_cursor
            AND t.definition->'onCollection'->'sourceIds' ? c.source_id::text)) AS backlog`)
      ).rows[0];
      response.end(JSON.stringify(counts));
      return;
    }
    if (path === '/verify' && request.method === 'GET') {
      const after = new URL(
        request.url ?? '/',
        'http://fixture-control',
      ).searchParams.get('after');
      const data = await db.query(
        `SELECT s.name,i.id,i.source_id,i.external_id,i.content,i.extra,i.content_hash,r.value AS result
        FROM sources s JOIN collected_items i ON i.source_id=s.id
        LEFT JOIN data_rows r ON r.table_id='bench_results' AND r.key=i.id::text
        WHERE i.external_id LIKE 'item-%' AND ($1::uuid IS NULL OR i.id>$1::uuid) ORDER BY i.id LIMIT 201`,
        [after],
      );
      const failed = (
        await db.query(`SELECT
        (SELECT count(*)::int FROM collection_runs WHERE status<>'succeeded') AS collections,
        (SELECT count(*)::int FROM processing_runs WHERE status<>'succeeded') AS workflows,
        (SELECT count(*)::int FROM processing_runs WHERE status='succeeded' AND id::text NOT LIKE '${historyRunPrefix}%') AS completed,
        (SELECT count(*)::int FROM data_rows WHERE table_id='bench_results') AS results`)
      ).rows[0];
      const diagnostics = (
        await db.query(
          "SELECT error FROM collection_runs WHERE status<>'succeeded' LIMIT 5",
        )
      ).rows.map((row) => {
        const text = String(row.error ?? '');
        const known = [
          'SANDBOX_PREPARATION_FAILED',
          'SANDBOX_PROCESS_FAILED',
          'SANDBOX_UNAVAILABLE',
          'SANDBOX_TIMEOUT',
          'NETWORK_DENIED',
          'HTTP_REQUEST_FAILED',
          'HTTP_TIMEOUT',
          'PRIVATE_NETWORK_BLOCKED',
          'SOURCE_AUTH_REQUIRED',
          'SOURCE_NETWORK_FAILED',
          'EXECUTION_CANCELLED',
          'COLLECTION_HOST_FAILED',
          'TYPE_ERROR',
        ];
        return {
          code: known.find((code) => text.includes(code)) ?? 'UNCLASSIFIED',
          phase:
            /stage=(image|control|artifact|workspace|execute)\b/.exec(
              text,
            )?.[1] ??
            /\b(install|execute) exited/.exec(text)?.[1] ??
            null,
          exit: /exited with code (\d+)\b/i.exec(text)?.[1] ?? null,
        };
      });
      response.end(
        JSON.stringify({
          rows: data.rows.slice(0, 200),
          failed,
          diagnostics,
          next: data.rows.length > 200 ? String(data.rows[199].id) : null,
        }),
      );
      return;
    }
    if (path === '/finish' && request.method === 'POST') {
      await close();
      response.end(JSON.stringify({ closed: true }));
      control.close();
      return;
    }
    response.writeHead(404).end();
  } catch {
    response
      .writeHead(500)
      .end(JSON.stringify({ error: 'BENCH_CONTROL_FAILED' }));
  }
});
control.listen(3002, '0.0.0.0');
const stop = () =>
  void close().finally(() => {
    control.close();
    control.closeAllConnections();
  });
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
