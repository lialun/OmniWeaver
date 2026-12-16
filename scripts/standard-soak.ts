import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Database } from '../apps/server/src/persistence/database.ts';
import { benchmarkItem, percentile } from './bench-platform-workload.ts';

// Bound the verification working set to one workflow's ten sources at a time.
// Each scheduled HTTP response changes item-0, with a new digest per round.
export async function verifySoak(input: {
  db: Database;
  ids: string[];
  tasks: string[];
  requests: Map<number, number>;
  period: number;
  start: number;
  spacing: number;
  duration: number;
  elapsed: number;
  outputs: number;
  catalogMs: number[];
  readbackMs: number[];
  workflows: number;
  maxBacklog: number;
}) {
  const {
    db,
    ids,
    tasks,
    requests,
    period,
    start,
    spacing,
    duration,
    elapsed,
    outputs,
    catalogMs,
    readbackMs,
  } = input;
  const dispatch: number[] = [],
    handoff: number[] = [],
    total: number[] = [];
  let checked = 0;
  for (const [offset, task] of tasks.entries()) {
    const batch = ids.slice(offset * 10, offset * 10 + 10);
    const items = (
      await db.query(
        `SELECT id,source_id,external_id,content,extra FROM collected_items
     WHERE source_id=ANY($1::uuid[]) AND external_id LIKE 'item-%'`,
        [batch],
      )
    ).rows;
    assert.equal(items.length, batch.length * 20);
    const expected = new Map<
      string,
      { sourceId: string; itemId: string; bytes: number; hash: string }
    >();
    for (const item of items) {
      const sourceId = String(item.source_id),
        index = offset * 10 + batch.indexOf(sourceId);
      const rounds = requests.get(index)!;
      assert.ok(
        rounds >= Math.floor(duration / period) - 1 && rounds >= 2,
        'SOAK_FIXTURE_STARVATION',
      );
      const n = Number(String(item.external_id).slice(5));
      const latest = benchmarkItem(index, n, rounds, 4096);
      assert.equal(item.content, latest.content);
      assert.deepEqual(item.extra, latest.extra);
      if (n !== 0) continue;
      for (let i = 1; i <= rounds; i++) {
        const hash = createHash('sha256')
          .update(benchmarkItem(index, 0, i, 4096).content)
          .digest('hex');
        expected.set(hash, {
          sourceId,
          itemId: String(item.id),
          bytes: 4096,
          hash,
        });
      }
    }
    const results = (
      await db.query(
        `SELECT key,value FROM data_rows WHERE table_id='bench_results' AND key=ANY($1::text[])`,
        [[...expected.keys()]],
      )
    ).rows;
    assert.equal(results.length, expected.size);
    for (const result of results)
      assert.deepEqual(result.value, expected.get(String(result.key)));
    // With one changed item per feed, event sequence is its source-local order.
    const timing = (
      await db.query(
        `WITH polls AS (
        SELECT source_id,started_at,finished_at,
          lag(finished_at) OVER w AS prior,row_number() OVER w AS ordinal
        FROM collection_runs WHERE source_id=ANY($1::uuid[]) AND started_at>=to_timestamp($2::bigint/1000.0)
        WINDOW w AS (PARTITION BY source_id ORDER BY started_at,id)
      ), events AS (
        SELECT (e->>'sourceId')::uuid AS source_id,started_at,finished_at,
          row_number() OVER (PARTITION BY e->>'sourceId' ORDER BY (e->>'sequence')::bigint) AS ordinal
        FROM processing_runs p CROSS JOIN LATERAL jsonb_array_elements(p.collection_event->'changes') e
        WHERE p.task_id=$3 AND trigger='collection' AND status='succeeded'
      )
      SELECT source_id,extract(epoch FROM polls.started_at)*1000 AS start_ms,
        extract(epoch FROM polls.started_at-prior)*1000 AS since_prior,
        extract(epoch FROM events.started_at-polls.finished_at)*1000 AS handoff,
        extract(epoch FROM events.finished_at-polls.finished_at)*1000 AS total
      FROM polls FULL JOIN events USING(source_id,ordinal)`,
        [batch, start, task],
      )
    ).rows;
    assert.equal(timing.length, expected.size);
    for (const row of timing) {
      assert.ok(
        row.start_ms !== null && row.handoff !== null && row.total !== null,
      );
      const index = offset * 10 + batch.indexOf(String(row.source_id));
      const lag =
        row.since_prior === null
          ? Number(row.start_ms) - start - spacing * index
          : Number(row.since_prior) - period * 1000;
      assert.ok(
        lag >= -1 &&
          Number(row.handoff) >= 0 &&
          Number(row.total) >= Number(row.handoff),
      );
      dispatch.push(Math.round(lag));
      handoff.push(Math.round(Number(row.handoff)));
      total.push(Math.round(Number(row.total)));
    }
    checked += expected.size;
  }
  assert.equal(checked, outputs);
  assert.equal(requests.size, ids.length);
  const summary = {
    duration,
    elapsed,
    checked,
    workflows: input.workflows,
    maxBacklog: input.maxBacklog,
    dispatchP95Ms: percentile(dispatch, 0.95),
    dispatchP99Ms: percentile(dispatch, 0.99),
    handoffP95Ms: percentile(handoff, 0.95),
    processingP95Ms: percentile(total, 0.95),
    catalogP95Ms: percentile(catalogMs, 0.95),
    readbackP95Ms: percentile(readbackMs, 0.95),
  };
  console.log('SCHEDULED verified ' + JSON.stringify(summary));
  if (duration >= 7200) {
    assert.ok(
      summary.dispatchP95Ms! <= 2000 && summary.dispatchP99Ms! <= 5000,
      'SOAK_FIXTURE_DISPATCH',
    );
    assert.ok(
      summary.handoffP95Ms! <= 2000 && summary.processingP95Ms! <= 5000,
      'SOAK_FIXTURE_HANDOFF',
    );
    assert.ok(
      summary.catalogP95Ms! <= 300 && summary.readbackP95Ms! <= 500,
      'SOAK_FIXTURE_READ',
    );
  }
}
