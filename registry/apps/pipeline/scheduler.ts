import type { Json, AppContext } from '@omniweaver/sdk';
import { executePipelineInternal } from './index.ts';

export default async function runScheduler(ctx: AppContext) {
  const now = Date.now();
  let cronTriggered = 0;

  const cronPipes = await ctx.db.query(
    `SELECT p.pipeline_id, p.cron_seconds, COALESCE(st.cursor_json, '{}'::jsonb) AS cursor_json
     FROM pipelines p
     LEFT JOIN pipeline_states st ON st.pipeline_id = p.pipeline_id
     WHERE p.enabled = true AND p.trigger_kind = 'cron'`,
    [],
    100,
  );

  for (const row of cronPipes.rows) {
    const pid = String(row.pipeline_id);
    const intervalSec = Math.max(60, Number(row.cron_seconds ?? 3600));
    const intervalMs = intervalSec * 1000;
    const cursor = (row.cursor_json as Record<string, Json> | null) ?? {};
    const lastCronAt = cursor.lastCronAt ? Date.parse(String(cursor.lastCronAt)) : 0;
    if (!lastCronAt || now - lastCronAt >= intervalMs) {
      const nowIso = new Date(now).toISOString();
      const nextIso = new Date(now + intervalMs).toISOString();
      await ctx.db.exec(
        `INSERT INTO pipeline_states(pipeline_id, cursor_json, last_run_at, next_run_at, updated_at)
         VALUES ($1, $2::jsonb, $3::timestamptz, $4::timestamptz, clock_timestamp())
         ON CONFLICT (pipeline_id) DO UPDATE SET
           cursor_json = EXCLUDED.cursor_json,
           last_run_at = EXCLUDED.last_run_at,
           next_run_at = EXCLUDED.next_run_at,
           updated_at = clock_timestamp()`,
        [pid, JSON.stringify({ ...cursor, lastCronAt: nowIso }), nowIso, nextIso],
      );
      await executePipelineInternal(ctx, {
        pipelineId: pid,
        initialItems: [{ trigger: 'cron', triggeredAt: nowIso }],
        triggerSource: 'cron',
        dryRun: false,
      }).catch((err) => {
        ctx.log(`cron pipeline ${pid} failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      cronTriggered += 1;
    }
  }

  // 1. Recover zombie 'running' runs interrupted by server restarts or exceeded hard 15m wall time
  await ctx.db
    .exec(
      `UPDATE pipeline_runs
       SET status='failed',
           error_message='运行中断（超时或服务重启回收）',
           finished_at=clock_timestamp(),
           updated_at=clock_timestamp()
       WHERE status='running' AND started_at < now() - interval '15 minutes'`,
    )
    .catch(() => {});

  // 2. Keep dry_run & production run logs bounded so 24x7 streaming ingestion never bloats PostgreSQL
  await ctx.db
    .exec("DELETE FROM pipeline_runs WHERE dry_run=true AND started_at < now() - interval '2 days'")
    .catch(() => {});
  await ctx.db
    .exec("DELETE FROM pipeline_runs WHERE dry_run=false AND started_at < now() - interval '14 days'")
    .catch(() => {});

  return { ok: true, cronTriggered };
}
