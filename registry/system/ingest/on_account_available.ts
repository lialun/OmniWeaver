import type { EventEnvelope, AppContext } from '@omniweaver/sdk';
import { get_connection_summary, reset_connection_cooldown } from '@omniweaver/apps/accounts';
import { dispatch } from './scheduler.ts';
import { restartDisconnectedStreamsByAuth } from './stream.ts';

type AccountAvailableData = {
  connectionId?: string;
  status?: string;
  siteKey?: string;
};

/**
 * Edge-Triggered Account Availability Handler:
 *   - Triggered ONLY when an account transitions to `valid` (new login / recovered from expired).
 *   - Wakes up ONLY sources genuinely blocked on authentication (`last_error_kind = 'auth'` or never executed).
 *   - NEVER resets healthy scheduled intervals, rate-limit/anti-bot cooldowns, or active connected WebSocket streams.
 */
export default async function onAccountAvailable(ctx: AppContext) {
  const raw = ctx.input && typeof ctx.input === 'object' && !Array.isArray(ctx.input)
    ? (ctx.input as { event?: EventEnvelope<AccountAvailableData> })
    : null;
  const data = raw?.event?.data;
  const connectionId = typeof data?.connectionId === 'string' ? data.connectionId : '';
  if (!connectionId || data?.status !== 'valid') return { skipped: true };

  // Clear ONLY auth_error block on this connection (never wipe rate_limit / hard_block cooldowns!)
  await reset_connection_cooldown(ctx, { connectionId, onlyIfKind: 'auth_error' }).catch(() => {});

  let siteKey = typeof data?.siteKey === 'string' ? data.siteKey : '';
  if (!siteKey) {
    const cRes = await get_connection_summary(ctx, { connectionId });
    siteKey = cRes.item?.site_key ? String(cRes.item.site_key) : '';
  }

  const res = await ctx.db.query(
    `SELECT s.source_id, s.enabled
     FROM ingest_sources s
     WHERE s.auth_connection_id = $1
        OR ($2 <> '' AND s.auth_mode = 'pool' AND s.auth_site_key = $2)`,
    [connectionId, siteKey],
    200,
  );
  if (!res.rows.length) return { resumed: 0 };

  const sourceIds = res.rows.map((r) => String(r.source_id));

  // Strictly wake up ONLY auth-blocked or never-run sources; leave scheduled & cooling sources untouched!
  await ctx.db.exec(
    `UPDATE ingest_source_states
     SET consecutive_failures = 0,
         last_error = NULL,
         last_error_kind = NULL,
         last_status = CASE WHEN last_status = 'failed' THEN NULL ELSE last_status END,
         next_run_at = clock_timestamp(),
         updated_at = clock_timestamp()
     WHERE source_id = ANY($1::text[])
       AND (
         last_status IS NULL
         OR last_error_kind = 'auth'
         OR (
           last_status = 'failed'
           AND last_error_kind IS NULL
           AND COALESCE(last_error, '') ~* 'SOURCE_AUTH_REQUIRED|登录|会话.*失效|授权已失效|HTTP 401'
         )
       )`,
    [sourceIds],
  );

  // Reconnect ONLY disconnected/failed streams bound to this account/site; never kill healthy streams!
  const streamRestarted = await restartDisconnectedStreamsByAuth(ctx, connectionId, siteKey);

  const hasEnabled = res.rows.some((r) => Boolean(r.enabled));
  if (hasEnabled) {
    void dispatch(ctx).catch(() => {});
  } else {
    const listedChk = await ctx.db.query(
      `SELECT 1 FROM ingest_items i
       JOIN ingest_sources s ON s.source_id = i.source_id
       WHERE i.source_id = ANY($1::text[])
         AND i.deleted_at IS NULL
         AND i.enrich_status = 'listed'
         AND s.enabled = true
       LIMIT 1`,
      [sourceIds],
      1,
    );
    if (listedChk.rows.length > 0) void dispatch(ctx).catch(() => {});
  }
  return { checked: res.rows.length, streamRestarted, siteKey };
}

