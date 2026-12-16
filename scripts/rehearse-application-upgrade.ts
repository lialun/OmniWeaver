// Read only the current instance's definitions into a private, memory-only
// fixture. Never run their code, load credentials or write business records.
import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { embeddedDatabase } from '../apps/server/tests/helpers.ts';
import { openApplications } from '../apps/server/src/applications/catalog.ts';
import { createTaskStore } from '../apps/server/src/persistence/task-store.ts';
import { createTopicService } from '../apps/server/src/topics/service.ts';

const url = new URL(process.env.DATABASE_URL ?? 'file:///');
if (
  !['postgres:', 'postgresql:'].includes(url.protocol) ||
  !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
  url.searchParams.has('host')
)
  throw new Error('LOCAL_DATABASE_REQUIRED');
const original = new pg.Client({
  connectionString: url.href,
  connectionTimeoutMillis: 3000,
  statement_timeout: 15000,
  application_name: 'ow-definition-rehearsal',
});
const db = embeddedDatabase();
const schema = await readFile(
  new URL('../apps/server/schema.sql', import.meta.url),
  'utf8',
);
const tables = [
  'sources',
  'research_tasks',
  'processing_tasks',
  'data_tables',
  'platform_adapters',
  'topics',
  'topic_tasks',
  'topic_research_tasks',
];
const counts: Record<string, number> = {};
let phase = 'connect';
try {
  await original.connect();
  await original.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  phase = 'prepare';
  const boundary = schema.indexOf('CREATE TABLE IF NOT EXISTS auth_drivers');
  if (boundary < 0) throw Error();
  await db.exec(schema.slice(boundary));
  // Model reference existence with inert placeholders. No account or report secrets.
  phase = 'references';
  const refs = (
    await original.query(
      `SELECT DISTINCT auth_connection_id,report_endpoint_id FROM public.sources`,
    )
  ).rows;
  await db.exec(
    "INSERT INTO auth_drivers(key,name,definition,code,code_hash) VALUES ('fixture','fixture','{}','','')",
  );
  for (const row of refs) {
    if (row.auth_connection_id)
      await db.query(
        "INSERT INTO auth_connections(id,driver_key,label,config,auth_context_key) VALUES ($1,'fixture','fixture','{}','fixture') ON CONFLICT DO NOTHING",
        [row.auth_connection_id],
      );
    if (row.report_endpoint_id)
      await db.query(
        "INSERT INTO report_endpoints(id,name,code) VALUES ($1,'fixture','') ON CONFLICT DO NOTHING",
        [row.report_endpoint_id],
      );
  }
  for (const table of tables) {
    phase = table;
    const existing=new Set((await original.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1",[table])).rows.map(row=>row.column_name));
    const columns = (
      await db.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND is_generated='NEVER' ORDER BY ordinal_position",
        [table],
      )
    ).rows.map((row) => String(row.column_name)).filter(name=>existing.has(name));
    if([...existing].some(name=>!columns.includes(name)&&name!=='report_endpoint_id'))throw Error();
    if (!columns.length || !columns.every((name) => /^[a-z_]+$/.test(name)))
      throw Error();
    const names = columns.map((name) => '"' + name + '"').join(',');
    const rows = await original.query(
      `SELECT to_jsonb(d)::text AS payload FROM (SELECT ${names} FROM public.${table}) d`,
    );
    counts[table] = rows.rows.length;
    for (let i = 0; i < rows.rows.length; i += 25) {
      const json =
        '[' +
        rows.rows
          .slice(i, i + 25)
          .map((row) => row.payload)
          .join(',') +
        ']';
      await db.query(
        `INSERT INTO ${table}(${names}) SELECT ${names} FROM jsonb_populate_recordset(NULL::${table},$1::jsonb)`,
        [json],
      );
    }
    await db.exec(
      `CREATE TEMP TABLE before_${table} AS SELECT to_jsonb(d) AS value FROM ${table} d`,
    );
  }
  await original.query('ROLLBACK');
  phase = 'initialize';
  await db.exec(schema);
  const catalog = await openApplications(db, 'empty');
  if (!catalog.list().items.every((item) => item.state === 'enabled'))
    throw Error();
  await db.exec(schema);
  const restarted = await openApplications(db);
  if (restarted.list().revision !== catalog.list().revision) throw Error();
  for (const table of tables) {
    phase = 'compare_' + table;
    const row = (
      await db.query(`WITH after AS (SELECT to_jsonb(d) AS value FROM ${table} d)
      SELECT EXISTS((TABLE before_${table} EXCEPT ALL TABLE after) UNION ALL (TABLE after EXCEPT ALL TABLE before_${table})) AS changed`)
    ).rows[0];
    if (row.changed) throw Error();
  }
  phase = 'readback';
  if (
    (await createTaskStore(db).list()).length !== counts.processing_tasks ||
    (await createTopicService(db).list()).length !== counts.topics
  )
    throw Error();
  console.log(
    'Unchanged definition rows after installation and restart',
    counts,
  );
} catch (error) {
  const code = (error as { code?: string })?.code;
  console.error(
    'REHEARSAL_FAILED',
    phase,
    code && /^[A-Z0-9_]+$/.test(code) ? code : 'CHECK',
  );
  process.exitCode = 1;
} finally {
  await original.end().catch(() => {});
  await db.close();
}
