import type { AppContext } from '@omniweaver/sdk';
import { run_mission } from './index.ts';

export default async function runMissionScheduler(ctx: AppContext) {
  const dueRes = await ctx.db.query(
    `SELECT m.mission_id
     FROM discover_missions m
     LEFT JOIN discover_mission_states st ON st.mission_id = m.mission_id
     WHERE m.enabled = true
       AND COALESCE(st.next_run_at, now()) <= clock_timestamp()
     ORDER BY COALESCE(st.next_run_at, now()) ASC
     LIMIT 2`,
    [],
    2,
  );
  const executed: string[] = [];
  for (const r of dueRes.rows) {
    const id = String(r.mission_id);
    await run_mission(ctx, { missionId: id, maxCandidates: 4 }).catch((err) => {
      ctx.log(`discover mission ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    executed.push(id);
  }
  return { executed };
}
