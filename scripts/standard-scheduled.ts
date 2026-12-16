// Only for the isolated standard-stack harness. The normal host, not this
// client, schedules every measured run and commits every output.
import assert from 'node:assert/strict';
import { failureCodeOf } from '@omniweaver/collector-engine';
import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { connectPostgres } from '../apps/server/src/persistence/postgres.ts';
import { createCollectionStore } from '../apps/server/src/persistence/collection-store.ts';
import {
  benchmarkHistory,
  benchmarkCollector,
  benchmarkItem,
  benchmarkWorkflow,
  percentile,
} from './bench-platform-workload.ts';

if (
  process.env.OMNI_SMOKE !== 'isolated' ||
  process.env.OMNI_EXECUTION_MODE !== 'standard' ||
  new URL(process.env.DATABASE_URL!).hostname !== 'db'
)
  throw Error('NOT_FIXTURE_INSTANCE');
const count = Number(process.argv[2]);
assert.ok(count === 1000 || count === 40);
const duration = Number(process.argv[3] ?? 0);
assert.ok([0, 70, 7200, 86400].includes(duration));
const period = duration === 70 ? 30 : Number(process.argv[4] ?? 600);
assert.ok([30, 300, 600].includes(period));
const history = process.argv[5] ?? 'current';
assert.ok(
  history === 'current' || history === 'small' || history === 'representative',
);
const tasks: string[] = [];
let maxBacklog = 0;
const requested = () => [...requests.values()].reduce((a, b) => a + b, 0);
const db = connectPostgres(process.env.DATABASE_URL!, 2);
const store = createCollectionStore(db);
const addresses = await lookup('server', { family: 4 });
const ids: string[] = [];
const indexById = new Map<string, number>();
const requests = new Map<number, number>();
const upstream = createServer(async (req, res) => {
  const match = /^\/feeds\/(\d+)$/.exec(req.url ?? '');
  if (!match || Number(match[1]) >= count) {
    res.writeHead(404).end();
    return;
  }
  const index = Number(match[1]);
  const round = (requests.get(index) ?? 0) + 1;
  requests.set(index, round);
  await delay(100);
  res.writeHead(200, { 'content-type': 'application/json' }).end(
    JSON.stringify({
      items: Array.from({ length: 20 }, (_, n) =>
        benchmarkItem(index, n, round, 4096),
      ),
    }),
  );
});
async function api(path: string, body: unknown, method = 'POST') {
  const reply = await fetch('http://web/api' + path, {
    method,
    headers: {
      origin: 'http://web',
      'x-omniweaver-ui': '1',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if(!reply.ok){
    const response=await reply.json().catch(()=>({}));
    const code=typeof response?.error==='string' && /^[A-Z][A-Z0-9_]{1,65}$/.test(response.error)?response.error:'UNKNOWN';
    console.log('SCHEDULED HTTP failure '+reply.status+' '+code);
    throw Error('HTTP_'+reply.status);
  }
  return reply.json();
}
async function stats() {
  const row = (
    await db.query(
      `SELECT
 (SELECT count(*)::int FROM sources WHERE id=ANY($1::uuid[]) AND last_poll_started_at IS NOT NULL) AS started,
 (SELECT count(*)::int FROM data_rows WHERE table_id='bench_results') AS outputs,
 poll.*,work.*
 FROM (SELECT count(*) FILTER (WHERE status='running')::int AS running,
       count(*) FILTER (WHERE status NOT IN ('running','succeeded'))::int AS errors
       FROM collection_runs WHERE source_id=ANY($1::uuid[])) poll
 CROSS JOIN (SELECT count(*) FILTER (WHERE status='running')::int AS working,
       count(*) FILTER (WHERE status='succeeded')::int AS workflows,
       count(*) FILTER (WHERE status NOT IN ('running','succeeded'))::int AS failures
       FROM processing_runs WHERE trigger='collection') work`,
      [ids],
    )
  ).rows[0];
  if (row.errors !== 0 || row.failures !== 0) {
    const code = (value: unknown) =>
      typeof value === 'string' && /^[A-Z][A-Z_0-9]{1,75}$/.test(value)
        ? value
        : 'UNKNOWN';
    const failures = await db.query(
      `SELECT 'collection' AS stage, error, null AS error_code, null AS steps,
        round(extract(epoch FROM finished_at-started_at)*1000)::int AS duration
      FROM collection_runs WHERE source_id=ANY($1::uuid[]) AND status NOT IN ('running','succeeded')
      UNION ALL SELECT 'workflow', null, error_code, steps,
        round(extract(epoch FROM finished_at-started_at)*1000)::int
      FROM processing_runs WHERE trigger='collection' AND status NOT IN ('running','succeeded')
      LIMIT 5`,
      [ids],
    );
    for (const failure of failures.rows) {
      const steps = Array.isArray(failure.steps) ? failure.steps : [];
      const failed = steps.find((step) => step.status === 'failed');
      console.log(
        'SCHEDULED failure ' +
          JSON.stringify({
            stage: failure.stage,
            duration: failure.duration,
            code: code(
              failure.error_code ?? failureCodeOf(String(failure.error)),
            ),
            step: ['read', 'normalize', 'publish'].includes(failed?.nodeId)
              ? failed.nodeId
              : null,
            stepCode: code(failed?.errorCode),
            collectionErrors: row.errors,
            workflowErrors: row.failures,
            completed: row.outputs,
          }),
      );
    }
    throw Error('RUN_FIXTURE_ERROR');
  }
  return row;
}
try {
  upstream.listen(0, '0.0.0.0');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  await api(
    '/settings/private-network-allowlist',
    { rules: [addresses.address] },
    'PUT',
  );
  for (let i = 0; i < count; i++) {
    const { id } = await api('/sources', {
      name: 'Scheduled ' + i,
      type: 'custom',
      contentKind: 'record',
      enabled: false,
      scheduleGroup: 'synthetic-' + i,
      intervalSeconds: period,
      url: 'http://' + addresses.address + ':' + address.port + '/feeds/' + i,
      code: benchmarkCollector(i % 20),
    });
    ids.push(id);
    indexById.set(id, i);
    const source = await store.getSource(id);
    assert.ok(source);
    const seed = await store.startRun(source);
    await store.complete(
      seed.id,
      id,
      Array.from({ length: 20 }, (_, n) => benchmarkItem(i, n, 0, 4096)),
      [],
    );
  }
  await api('/tables', {
    definition: {
      id: 'bench_results',
      title: 'Synthetic outputs',
      schema: {
        type: 'object',
        properties: {
          itemId: { type: 'string' },
          sourceId: { type: 'string' },
          hash: { type: 'string' },
          bytes: { type: 'integer' },
        },
        required: ['itemId', 'sourceId', 'hash', 'bytes'],
        additionalProperties: false,
      },
    },
  });
  for (let index = 0; index < count; index += 10) {
    const definition = benchmarkWorkflow(
      ids.slice(index, index + 10),
      history === 'current' ? 0 : 20 * 1024,
    );
    if (duration) {
      const publish = definition.nodes.find((node) => node.id === 'publish')!;
      assert.ok(publish.code.includes('key:row.itemId'));
      publish.code = publish.code.replace('key:row.itemId', 'key:row.hash');
    }
    if (history !== 'current') definition.enabled = false;
    tasks.push((await api('/tasks', { definition })).taskId);
  }
  if (history !== 'current') {
    const { seedBenchmarkHistory } =
      await import('./bench-platform-history.ts');
    const target = benchmarkHistory[history];
    await api('/tables', {
      definition: {
        id: 'bench_history',
        title: 'Retained fixture rows',
        schema: {
          type: 'object',
          properties: {
            ordinal: { type: 'integer' },
            text: { type: 'string' },
          },
          required: ['ordinal', 'text'],
          additionalProperties: false,
        },
      },
    });
    const selection = (
      await db.query(
        "SELECT id FROM collected_items WHERE source_id=$1 AND external_id IN ('item-0','item-1')",
        [ids[0]],
      )
    ).rows.map((row) => row.id);
    assert.equal(selection.length, 2);
    const template = await api('/tasks/' + tasks[0] + '/run', {
      revision: 1,
      requestId: randomUUID(),
      // Fixture seeds can predate all subscribers and their events can be pruned.
      // Explicit manual input leaves the source and event cursors untouched.
      input: selection.map(itemId=>({itemId})),
    });
    const expires = Date.now() + 120000;
    while (true) {
      const { run } = await api(
        '/task-runs/' + template.runId,
        undefined,
        'GET',
      );
      if (run.status === 'succeeded') break;
      assert.ok(
        run.status === 'running' && Date.now() < expires,
        'HISTORY_FIXTURE_TEMPLATE',
      );
      await delay(300);
    }
    // Only discard the two synthetic template outputs in the isolated fixture.
    const removed = await db.query(
      "DELETE FROM data_rows WHERE table_id='bench_results' AND value->>'itemId'=ANY($1::text[]) RETURNING key",
      [selection],
    );
    assert.equal(removed.rows.length, 2);
    let next = 0;
    const seeded = await seedBenchmarkHistory(
      db,
      target,
      template.runId,
      AbortSignal.timeout(3600000),
      (progress) => {
        if (Date.now() >= next) {
          console.log('SCHEDULED history ' + JSON.stringify(progress));
          next = Date.now() + 60000;
        }
      },
    );
    console.log('SCHEDULED retained ' + JSON.stringify(seeded.counts));
    for (const taskId of tasks) {
      const { task } = await api('/tasks/' + taskId, undefined, 'GET');
      await api(
        '/tasks/' + taskId,
        {
          revision: task.revision,
          definition: { ...task.definition, enabled: true },
        },
        'PUT',
      );
    }
  }
  // Reserve ten seconds for end-of-round verification. Each group has one
  // source. No clock or cursor is changed after scheduling starts.
  const spacing = period === 300 ? 290 : 590;
  const start = Date.now() + 1500;
  await db.query(
    `UPDATE sources SET enabled=true,last_poll_started_at=NULL,
 next_run_at=to_timestamp(($2::bigint+(x.n-1)*$3::bigint)/1000.0)
 FROM unnest($1::uuid[]) WITH ORDINALITY x(id,n) WHERE sources.id=x.id`,
    [ids, start, spacing],
  );
  console.log(
    'SCHEDULED fixture ready with ' +
      count +
      ' collectors, ' +
      count / 10 +
      ' workflows and ' +
      20 * count +
      ' initial rows',
  );
  const lastDue = start + spacing * (count - 1);
  let nextReport = start + 15000;
  let stalled = 0;
  let previous = 0;
  const catalogMs: number[] = [];
  const readbackMs: number[] = [];
  let nextRead = start;
  let nextLatencyReport = start + 300000;
  const statsMs: number[] = [];
  while (true) {
    const probeStart = performance.now();
    const row = await stats();
    statsMs.push(Math.round(performance.now() - probeStart));
    const progress = duration ? requested() : Number(row.started);
    maxBacklog = Math.max(maxBacklog, progress - Number(row.outputs));
    if (
      duration
        ? Date.now() >= start + duration * 1000
        : row.started === count && !row.running
    )
      break;
    if (Date.now() >= nextRead) {
      nextRead = Date.now() + 5000;
      const started = performance.now();
      const catalog = await api('/sources/catalog', undefined, 'GET');
      catalogMs.push(Math.round(performance.now() - started));
      assert.equal(catalog.sources.length, count + 1);
      const reading = performance.now();
      const id = ids[Math.max(0, Number(row.started) - 1)];
      const items = await api(
        '/sources/' + id + '/items?limit=20',
        undefined,
        'GET',
      );
      readbackMs.push(Math.round(performance.now() - reading));
      assert.equal(items.length, 20);
      for (const item of items) assert.equal(item.content.length, 4096);
    }
    if (Date.now() > nextLatencyReport) {
      console.log(
        'SCHEDULED latency ' +
          JSON.stringify({
            catalogP95: percentile(catalogMs.slice(-45), 0.95),
            contentP95: percentile(readbackMs.slice(-45), 0.95),
            observerP95: percentile(statsMs.slice(-190), 0.95),
            maxBacklog,
          }),
      );
      nextLatencyReport = Date.now() + 300000;
    }
    if (Date.now() > nextReport) {
      console.log(
        'SCHEDULED collection ' +
          progress +
          ' outputs ' +
          row.outputs +
          ' workflows ' +
          row.workflows,
      );
      if (previous === progress) stalled++;
      else stalled = 0;
      assert.ok(stalled < 3, 'COLLECTION_FIXTURE_STALLED');
      previous = progress;
      nextReport = Date.now() + 15000;
    }
    assert.ok(
      duration > 0 ||
        Date.now() < Math.min(lastDue + 60000, start + period * 1000 - 500),
      'COLLECTION_FIXTURE_TIMEOUT',
    );
    await delay(duration ? 1500 : 450);
  }
  await db.query('UPDATE sources SET enabled=false WHERE id=ANY($1::uuid[])', [
    ids,
  ]);
  const completedAt = Date.now();
  if (duration) await delay(2000);
  let settled = await stats();
  while (
    settled.outputs !== (duration ? requested() : count) ||
    settled.working ||
    settled.running
  ) {
    if (Date.now() > nextReport) {
      console.log(
        'SCHEDULED draining outputs ' +
          settled.outputs +
          ' workflows ' +
          settled.workflows,
      );
      nextReport = Date.now() + 15000;
    }
    assert.ok(Date.now() - completedAt < 120000, 'WORKFLOW_FIXTURE_TIMEOUT');
    await delay(500);
    settled = await stats();
  }
  const elapsed = Date.now() - start;
  if (duration) {
    const { verifySoak } = await import('./standard-soak.ts');
    await verifySoak({
      db,
      ids,
      tasks,
      requests,
      period,
      start,
      spacing,
      duration,
      elapsed,
      catalogMs,
      readbackMs,
      outputs: Number(settled.outputs),
      workflows: Number(settled.workflows),
      maxBacklog,
    });
  } else {
    const lags = (
      await db.query(
        `SELECT id,round(extract(epoch FROM last_poll_started_at)*1000)::bigint AS started_ms
         FROM sources WHERE id=ANY($1::uuid[])`,
        [ids],
      )
    ).rows.map(
      (row) =>
        Number(row.started_ms) -
        start -
        spacing * indexById.get(String(row.id))!,
    );
    assert.equal(lags.length, count);
    assert.ok(lags.every((delay) => Number.isFinite(delay) && delay >= 0));
    // Measure from the last database timestamp inside the collection
    // transaction, including its remaining commit time. Count batched items
    // individually and require exactly one successful run for each change.
    const timings = (
      await db.query(
        `SELECT i.id,round(extract(epoch FROM p.started_at - c.finished_at)*1000)::int AS handoff,
       round(extract(epoch FROM p.finished_at - c.finished_at)*1000)::int AS total
     FROM processing_runs p
     CROSS JOIN LATERAL jsonb_array_elements(p.collection_event->'changes') AS e
     JOIN collected_items i ON i.id=(e->>'itemId')::uuid
     JOIN collection_runs c ON c.id=i.run_id
     WHERE p.trigger='collection' AND p.status='succeeded' AND i.external_id='item-0'
       AND i.source_id=ANY($1::uuid[])`,
        [ids],
      )
    ).rows.map(({ id, handoff, total }) => {
      assert.equal(typeof handoff, 'number');
      assert.equal(typeof total, 'number');
      return { id, handoff: Number(handoff), total: Number(total) };
    });
    assert.equal(timings.length, count);
    assert.equal(new Set(timings.map((item) => item.id)).size, count);
    assert.ok(
      timings.every(
        (item) =>
          Number.isInteger(item.handoff) &&
          item.handoff >= 0 &&
          item.total >= item.handoff,
      ),
    );
    assert.equal(requests.size, count);
    assert.ok([...requests.values()].every((v) => v === 1));
    let checked = 0,
      outputs = 0;
    for (let i = 0; i < count; i += 10) {
      const rows = (
        await db.query(
          `SELECT i.id,i.source_id,i.external_id,i.content,i.extra,r.value AS result
   FROM collected_items i LEFT JOIN data_rows r ON r.table_id='bench_results' AND r.key=i.id::text
   WHERE i.source_id=ANY($1::uuid[]) AND i.external_id LIKE 'item-%'`,
          [ids.slice(i, i + 10)],
        )
      ).rows;
      for (const row of rows) {
        const index = indexById.get(String(row.source_id))!;
        const n = Number(String(row.external_id).slice(5));
        const expected = benchmarkItem(index, n, 1, 4096);
        assert.equal(row.content, expected.content);
        assert.deepEqual(row.extra, expected.extra);
        if (n === 0) {
          assert.deepEqual(row.result, {
            itemId: row.id,
            sourceId: row.source_id,
            bytes: 4096,
            hash: createHash('sha256').update(expected.content).digest('hex'),
          });
          outputs++;
        } else assert.equal(row.result, null);
        checked++;
      }
    }
    assert.equal(checked, count * 20);
    assert.equal(outputs, count);
    console.log(
      'SCHEDULED verified ' +
        JSON.stringify({
          checked,
          outputs,
          workflows: settled.workflows,
          elapsed,
          dispatchP95Ms: percentile(lags, 0.95),
          dispatchP99Ms: percentile(lags, 0.99),
          handoffP95Ms: percentile(
            timings.map((item) => item.handoff),
            0.95,
          ),
          processingP95Ms: percentile(
            timings.map((item) => item.total),
            0.95,
          ),
          reads: catalogMs.length,
          catalogP95Ms: percentile(catalogMs, 0.95),
          readbackP95Ms: percentile(readbackMs, 0.95),
          drainMs: elapsed - (completedAt - start),
        }),
    );
  }
} finally {
  upstream.close();
  upstream.closeAllConnections();
  await db.close();
}
