import { createHash } from 'node:crypto';
import type { Database } from '../apps/server/src/persistence/database.ts';
import { benchmarkItem } from './bench-platform-workload.ts';

export const historyRunPrefix = '00000000-0000-4000-8000-';
export type HistoryProgress = { items: number; runs: number; rows: number };

/** Data-only retained history in the owned fixture DB, never executed-job credit. */
export async function seedBenchmarkHistory(
  db: Database,
  target: HistoryProgress,
  templateRunId: string,
  signal: AbortSignal,
  progress: (value: HistoryProgress) => void,
) {
  const sources = (
    await db.query(`SELECT s.id,r.id AS run_id FROM sources s
    JOIN LATERAL(SELECT id FROM collection_runs WHERE source_id=s.id ORDER BY started_at DESC LIMIT 1) r ON true ORDER BY s.name`)
  ).rows;
  if (!sources.length) throw new Error('BENCH_HISTORY_SOURCES_MISSING');
  const template = (
    await db.query(
      "SELECT * FROM processing_runs WHERE id=$1 AND status='succeeded'",
      [templateRunId],
    )
  ).rows[0];
  if (!template) throw new Error('BENCH_HISTORY_TEMPLATE_MISSING');
  const done: HistoryProgress = { items: 0, runs: 0, rows: 0 };
  const report = () => progress({ ...done });
  for (let offset = 0; offset < target.items; offset += 250) {
    signal.throwIfAborted();
    const values = Array.from(
      { length: Math.min(250, target.items - offset) },
      (_, index) => {
        const ordinal = offset + index,
          source = ordinal % sources.length;
        const item = benchmarkItem(source, ordinal + 1000, 0, 4096);
        return {
          id: createHash('md5')
            .update('bench-history-item:' + ordinal)
            .digest('hex'),
          source_id: sources[source].id,
          run_id: sources[source].run_id,
          external_id: 'history-' + ordinal,
          title: item.title,
          content: item.content,
          content_hash: createHash('sha256').update(item.content).digest('hex'),
        };
      },
    );
    await db.transaction(async (tx) => {
      await tx.exec("SET LOCAL omniweaver.historical_import='on'");
      const result = await tx.query(
        `INSERT INTO collected_items(id,source_id,run_id,external_id,title,content,content_hash,content_kind,first_seen_at,last_seen_at)
        SELECT id,source_id,run_id,external_id,title,content,content_hash,'record','2025-01-01'::timestamptz,'2025-01-01'::timestamptz
        FROM jsonb_to_recordset($1::jsonb) AS rows(id uuid,source_id uuid,run_id uuid,external_id text,title text,content text,content_hash text) RETURNING id`,
        [JSON.stringify(values)],
      );
      if (result.rows.length !== values.length)
        throw new Error('BENCH_HISTORY_ITEM_COUNT');
    });
    done.items += values.length;
    report();
  }
  for (let offset = 0; offset < target.runs; offset += 250) {
    signal.throwIfAborted();
    const count = Math.min(250, target.runs - offset);
    const result = await db.query(
      `INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,status,input,steps,collection_event,table_event,schedule_event,started_at,finished_at)
      SELECT ($1||lpad(n::text,12,'0'))::uuid,$2,$3,$4::jsonb,($1||lpad(n::text,12,'0'))::uuid,'manual','succeeded',
        $5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,'2025-01-01'::timestamptz+n*interval '1 second','2025-01-01'::timestamptz+n*interval '1 second'
      FROM generate_series($10::int,$11::int) n RETURNING id`,
      [
        historyRunPrefix,
        template.task_id,
        template.revision,
        JSON.stringify(template.definition),
        JSON.stringify(template.input),
        JSON.stringify(template.steps),
        template.collection_event
          ? JSON.stringify(template.collection_event)
          : null,
        template.table_event ? JSON.stringify(template.table_event) : null,
        template.schedule_event
          ? JSON.stringify(template.schedule_event)
          : null,
        offset + 1,
        offset + count,
      ],
    );
    if (result.rows.length !== count)
      throw new Error('BENCH_HISTORY_RUN_COUNT');
    done.runs += count;
    report();
  }
  for (let offset = 0; offset < target.rows; offset += 250) {
    signal.throwIfAborted();
    const values = Array.from(
      { length: Math.min(250, target.rows - offset) },
      (_, index) => {
        const ordinal = offset + index;
        return {
          key: 'history-' + String(ordinal).padStart(10, '0'),
          value: { ordinal, text: benchmarkItem(1, ordinal, 0, 4096).content },
        };
      },
    );
    const result = await db.query(
      `INSERT INTO data_rows(table_id,key,value)
      SELECT 'bench_history',key,value FROM jsonb_to_recordset($1::jsonb) AS rows(key text,value jsonb) RETURNING key`,
      [JSON.stringify(values)],
    );
    if (result.rows.length !== values.length)
      throw new Error('BENCH_HISTORY_ROW_COUNT');
    done.rows += values.length;
    report();
  }
  signal.throwIfAborted();
  for (const table of ['collected_items', 'processing_runs', 'data_rows'])
    await db.exec('ANALYZE ' + table);
  const counts = (
    await db.query(
      `SELECT
    (SELECT count(*)::int FROM collected_items WHERE external_id LIKE 'history-%') AS items,
    (SELECT count(*)::int FROM processing_runs WHERE id::text LIKE $1) AS runs,
    (SELECT count(*)::int FROM data_rows WHERE table_id='bench_history') AS rows`,
      [historyRunPrefix + '%'],
    )
  ).rows[0];
  if (
    counts.items !== target.items ||
    counts.runs !== target.runs ||
    counts.rows !== target.rows
  )
    throw new Error('BENCH_HISTORY_COUNT_MISMATCH');
  const sizes = (
    await db.query(`SELECT relname,pg_total_relation_size(oid)::text AS bytes
    FROM pg_class WHERE oid IN ('collected_items'::regclass,'processing_runs'::regclass,'data_rows'::regclass,'data_changes'::regclass)`)
  ).rows;
  return {
    counts,
    sizes,
    syntheticRunTemplate: templateRunId,
    runPayloadBytes: Buffer.byteLength(JSON.stringify(template.steps)),
    definitionBytes: Buffer.byteLength(JSON.stringify(template.definition)),
  };
}
