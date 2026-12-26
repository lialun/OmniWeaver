import type { AppContext } from '@omniweaver/sdk';
import { inspect_connection_meta, list_connections } from '@omniweaver/apps/accounts';
import { sources_get } from '@omniweaver/apps/ingest';
import { executeHealSource, isSourceRepairInFlight, loadRepairConfig } from './index.ts';

async function hasSuspectedRefreshDriverBug(ctx: AppContext, sourceId: string): Promise<boolean> {
  try {
    const src = (await sources_get(ctx, { sourceId })) as {
      auth_mode?: string;
      auth_site_key?: string | null;
      auth_connection_id?: string | null;
    };
    const connIds: string[] = [];
    if (src.auth_connection_id) {
      connIds.push(src.auth_connection_id);
    } else if (src.auth_site_key) {
      const conns = (await list_connections(ctx, { siteKey: src.auth_site_key })) as {
        items?: Array<{ connection_id?: string; status?: string }>;
      };
      for (const c of conns.items ?? []) {
        if (c.connection_id && c.status === 'expired') connIds.push(c.connection_id);
      }
    }
    for (const cid of connIds.slice(0, 3)) {
      const meta = (await inspect_connection_meta(ctx, { connectionId: cid })) as {
        sessionKind?: string;
        hasCredentials?: boolean;
        hasUnexpiredLongLivedCredential?: boolean;
      };
      if (
        meta.sessionKind === 'refresh_token' &&
        meta.hasCredentials &&
        meta.hasUnexpiredLongLivedCredential
      ) {
        return true;
      }
    }
  } catch (err) {
    ctx.log(`[repair] inspect_connection_meta check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return false;
}

export default async function onSourceFailed(ctx: AppContext) {
  const ev = ((ctx.input ?? {}) as { event?: { data?: Record<string, unknown> } }).event;
  const data = ev?.data ?? {};
  const sourceId = typeof data.sourceId === 'string' ? data.sourceId.trim() : '';
  if (!sourceId || isSourceRepairInFlight(sourceId)) return { skipped: 'invalid_or_inflight' };

  const cfg = await loadRepairConfig(ctx);
  if (!cfg.autoEnabled) return { skipped: 'auto_disabled' };

  const errorKind = String(data.errorKind ?? '');
  const needsAuth = Boolean(data.needsAuth);
  const consecutiveFailures = Number(data.consecutiveFailures ?? 0);

  // Zero-Token Gate 1: Before skipping auth failures as human-only re-login, perform a 0-Token metadata check.
  // If a refresh_token site still holds an unexpired long-lived credential (e.g. wr_rt) yet is marked expired,
  // suspect a site driver refresh bug and let AI diagnose it (still guarded by threshold, daily quota & cooldown).
  if (errorKind === 'auth' && needsAuth) {
    const suspectedDriverBug = await hasSuspectedRefreshDriverBug(ctx, sourceId);
    if (!suspectedDriverBug) {
      return { skipped: 'needs_human_reauth' };
    }
    ctx.log(`[repair] source ${sourceId} has unexpired long-lived refresh credential despite expired status; proceeding to AI diagnosis`);
  }

  // Zero-Token Gate 2: Wait for `failureThreshold` (default 3) consecutive failures.
  if (consecutiveFailures < cfg.failureThreshold) {
    return { skipped: 'below_failure_threshold', consecutiveFailures, effectiveThreshold: cfg.failureThreshold };
  }

  // Enforce 24h max attempts & per-source cooldown
  const recentRes = await ctx.db.query(
    `SELECT count(*)::int AS cnt,
            max(created_at) AS last_at
     FROM repair_tickets
     WHERE source_id = $1
       AND trigger_mode = 'auto'
       AND created_at >= clock_timestamp() - interval '24 hours'`,
    [sourceId],
    1,
  );
  const cnt24h = Number(recentRes.rows[0]?.cnt ?? 0);
  if (cnt24h >= cfg.dailyMaxAttempts) {
    return { skipped: 'daily_quota_reached', cnt24h };
  }
  const lastAtRaw = recentRes.rows[0]?.last_at;
  if (lastAtRaw) {
    const elapsedMin = (Date.now() - new Date(String(lastAtRaw)).getTime()) / 60_000;
    if (elapsedMin < cfg.cooldownMinutes) {
      return { skipped: 'in_cooldown', elapsedMin: Math.round(elapsedMin) };
    }
  }

  return executeHealSource(ctx, {
    sourceId,
    triggerMode: 'auto',
  });
}
