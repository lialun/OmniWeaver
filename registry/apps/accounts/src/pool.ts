import type { Json, AppContext, RecordHandle } from '@omniweaver/sdk';
import { isTransientError } from '../cookies.ts';
import {
  getLeasePoolMap,
  getOrCreateLeaseState,
  getRefreshState,
  loadConnAndSite,
  loadRawCredentials,
  resolveSitePacing,
  type AccountAuthMode,
  type AccountLeaseRuntimeState,
  type ConnRow,
  type SessionOutcomeKind,
  type SiteRow,
} from './helpers.ts';
import { absorb_cookies, refresh } from './connections.ts';

export async function get_connection_summary(
  ctx: AppContext,
  input: { connectionId: string },
): Promise<{ item: Record<string, Json> | null }> {
  const cid = String(input.connectionId || '').trim();
  if (!cid) return { item: null };
  const res = await ctx.db.query(
    `SELECT c.connection_id, c.site_key, COALESCE(s.name, c.site_key) AS site_name,
            c.remark, c.identity_label, c.method, c.status, c.last_verified_at, c.last_error, c.updated_at
     FROM account_connections c
     LEFT JOIN account_sites s ON s.site_key = c.site_key
     WHERE c.connection_id = $1`,
    [cid],
    1,
  );
  if (!res.rows[0]) return { item: null };
  const row = res.rows[0] as Record<string, Json>;
  const lease = getLeasePoolMap().get(cid);
  const now = Date.now();
  return {
    item: {
      ...row,
      cooldown_until: lease && lease.cooldownUntil > now ? lease.cooldownUntil : 0,
      remaining_cooldown_sec: lease && lease.cooldownUntil > now ? Math.ceil((lease.cooldownUntil - now) / 1000) : 0,
      pace_multiplier: lease?.paceMultiplier ?? 1,
      last_outcome_kind: lease?.lastOutcomeKind ?? null,
      last_outcome_message: lease?.lastOutcomeMessage ?? null,
    },
  };
}

/**
 * Domain-neutral account pool topology & runtime health snapshot for any upper-layer consumer.
 */
export async function get_pool_topology(
  ctx: AppContext,
  input?: { siteKey?: string },
): Promise<{ connections: Array<Record<string, Json>>; sites: Array<Record<string, Json>> }> {
  const sk = input?.siteKey?.trim() || '';
  const [connRes, siteRes] = await Promise.all([
    sk
      ? ctx.db.query(
          `SELECT c.connection_id, c.site_key, COALESCE(s.name, c.site_key) AS site_name,
                  c.remark, c.identity_label, c.status, c.last_verified_at, c.last_error, c.created_at, c.updated_at
           FROM account_connections c
           LEFT JOIN account_sites s ON s.site_key = c.site_key
           WHERE c.site_key = $1
           ORDER BY c.created_at ASC`,
          [sk],
          200,
        )
      : ctx.db.query(
          `SELECT c.connection_id, c.site_key, COALESCE(s.name, c.site_key) AS site_name,
                  c.remark, c.identity_label, c.status, c.last_verified_at, c.last_error, c.created_at, c.updated_at
           FROM account_connections c
           LEFT JOIN account_sites s ON s.site_key = c.site_key
           ORDER BY c.site_key ASC, c.created_at ASC`,
          [],
          500,
        ),
    sk
      ? ctx.db.query(
          'SELECT site_key, name, login_methods, site_config FROM account_sites WHERE site_key = $1',
          [sk],
          10,
        )
      : ctx.db.query(
          'SELECT site_key, name, login_methods, site_config FROM account_sites ORDER BY site_key ASC',
          [],
          200,
        ),
  ]);

  const now = Date.now();
  const leaseMap = getLeasePoolMap();
  const connections = connRes.rows.map((r) => {
    const cid = String(r.connection_id);
    const st = leaseMap.get(cid);
    const coolUntil = st && st.cooldownUntil > now ? st.cooldownUntil : 0;
    return {
      ...r,
      cooldown_until: coolUntil,
      remaining_cooldown_sec: coolUntil > 0 ? Math.ceil((coolUntil - now) / 1000) : 0,
      pace_multiplier: st?.paceMultiplier ?? 1,
      rate_limit_streak: st?.rateLimitStreak ?? 0,
      hard_block_streak: st?.hardBlockStreak ?? 0,
      last_outcome_kind: st?.lastOutcomeKind ?? null,
      last_outcome_message: st?.lastOutcomeMessage ?? null,
      last_acquired_at: st?.lastAcquiredAt ?? null,
      total_acquires: st?.totalAcquires ?? 0,
      last_caller: st?.lastCaller ?? null,
    };
  });

  return {
    connections,
    sites: siteRes.rows,
  };
}

export async function reset_connection_cooldown(
  _ctx: AppContext,
  input: { connectionId: string; onlyIfKind?: SessionOutcomeKind },
) {
  const cid = String(input.connectionId || '').trim();
  const st = getLeasePoolMap().get(cid);
  if (st) {
    if (!input.onlyIfKind || st.lastOutcomeKind === input.onlyIfKind) {
      st.paceMultiplier = 1;
      st.cooldownUntil = 0;
      st.rateLimitStreak = 0;
      st.hardBlockStreak = 0;
      st.lastOutcomeKind = null;
      st.lastOutcomeMessage = null;
    }
  }
  return { ok: true, connectionId: cid };
}

function recordLeaseAcquisition(
  ctx: AppContext,
  connectionId: string,
  siteConfig: unknown,
  spacingFloorMs = 0,
): void {
  const now = Date.now();
  const st = getOrCreateLeaseState(connectionId);
  const pacing = resolveSitePacing(siteConfig);
  const effectiveBaseMs = Math.max(pacing.minSpacingMs, Math.trunc(Number(spacingFloorMs) || 0));
  st.lastAcquiredAt = now;
  st.totalAcquires += 1;
  st.lastCaller = ctx.caller?.id ?? null;
  if (effectiveBaseMs > 0) {
    st.lastBaseSpacingMs = effectiveBaseMs;
    const jitter = 0.9 + Math.random() * 0.2;
    const waitMs = Math.round(effectiveBaseMs * st.paceMultiplier * jitter);
    st.cooldownUntil = Math.max(st.cooldownUntil, now + waitMs);
  }
}

/**
 * Universal platform session lease manager:
 *   - Supports anonymous, pinned, and multi-account site pool leasing for ANY upper-layer application.
 *   - Automatically enforces per-account rate-limit/anti-bot cooldowns, LRU load balancing,
 *     site-level pacing floors, and Single-Flight silent refresh recovery.
 */
export async function acquire_session(
  ctx: AppContext,
  input: {
    site?: RecordHandle<'accounts', 'site'>;
    siteKey?: string | null;
    mode?: AccountAuthMode;
    connectionId?: string | null;
    preferredConnectionId?: string | null;
    excludeConnectionIds?: string[];
    allowAnonymous?: boolean;
    allowExpiredRefresh?: boolean;
    respectCooldown?: boolean;
    reserve?: boolean;
    spacingFloorMs?: number;
  },
): Promise<{
  mode: AccountAuthMode;
  connectionId: string | null;
  siteKey: string | null;
  identityLabel: string | null;
  status: string;
  cooling?: boolean;
  retryAfterMs?: number;
  credentials: Record<string, Json>;
  config: Record<string, Json>;
  siteConfig: Record<string, Json>;
}> {
  const mode: AccountAuthMode = input.mode || (input.connectionId ? 'pinned' : 'pool');
  const allowAnon = input.allowAnonymous === true;
  const allowRefresh = input.allowExpiredRefresh !== false;
  const respectCooldown = input.respectCooldown === true;
  const reserve = input.reserve !== false;
  const excluded = new Set((input.excludeConnectionIds ?? []).map((x) => String(x).trim()).filter(Boolean));

  let resolvedSiteKey = typeof input.siteKey === 'string' ? input.siteKey.trim() : '';
  if (!resolvedSiteKey && input.site) {
    const resolved = await ctx.records.resolve(input.site);
    resolvedSiteKey = resolved.key;
  }

  if (mode === 'anonymous') {
    if (input.allowAnonymous === false) {
      throw new Error('SOURCE_AUTH_REQUIRED: 当前操作不支持匿名执行（allow_anonymous=false），请配置站点账号池或绑定有效账号。');
    }
    return {
      mode: 'anonymous',
      connectionId: null,
      siteKey: resolvedSiteKey || null,
      identityLabel: null,
      status: 'anonymous',
      credentials: {},
      config: {},
      siteConfig: {},
    };
  }

  if (mode === 'pinned') {
    const cid = String(input.connectionId || input.preferredConnectionId || '').trim();
    if (!cid) {
      throw new Error('SOURCE_AUTH_REQUIRED: 固定单账号模式未指定账号连接 ID。');
    }
    let { conn, site } = await loadConnAndSite(ctx, cid);
    if (resolvedSiteKey && conn.site_key !== resolvedSiteKey) {
      throw new Error(`账号连接 ${conn.connection_id} 属于站点 ${conn.site_key}，与目标站点 ${resolvedSiteKey} 不匹配`);
    }
    const identity = String(conn.identity_label || conn.remark || conn.site_key);
    if (conn.status !== 'valid') {
      if (allowRefresh) {
        const ref = await refresh(ctx, { connectionId: cid }).catch(() => ({ refreshed: false }));
        if (ref.refreshed) {
          ({ conn, site } = await loadConnAndSite(ctx, cid));
        }
      }
      if (conn.status !== 'valid') {
        throw new Error(`SOURCE_AUTH_REQUIRED: 绑定的「${site.name}」账号（${identity}）已失效，请重新登录授权。`);
      }
    }
    const now = Date.now();
    const st = getLeasePoolMap().get(cid);
    if (respectCooldown && st && st.cooldownUntil > now) {
      return {
        mode: 'pinned',
        connectionId: null,
        siteKey: conn.site_key,
        identityLabel: identity,
        status: 'cooling',
        cooling: true,
        retryAfterMs: st.cooldownUntil - now,
        credentials: {},
        config: {},
        siteConfig: site.site_config ?? {},
      };
    }
    const credentials = await loadRawCredentials(ctx, conn.secret_name);
    if (reserve) {
      recordLeaseAcquisition(ctx, cid, site.site_config, input.spacingFloorMs);
    }
    return {
      mode: 'pinned',
      connectionId: cid,
      siteKey: conn.site_key,
      identityLabel: String(conn.identity_label || conn.remark || conn.site_key),
      status: 'valid',
      credentials,
      config: conn.config_json ?? {},
      siteConfig: site.site_config ?? {},
    };
  }

  // mode === 'pool'
  if (!resolvedSiteKey) {
    throw new Error('SOURCE_AUTH_REQUIRED: 站点账号池模式缺少目标站点标识（siteKey）。');
  }
  const sRes = await ctx.db.query(
    'SELECT site_key, name, description, driver_code, login_methods, site_config FROM account_sites WHERE site_key=$1',
    [resolvedSiteKey],
    1,
  );
  const site = (sRes.rows[0] as unknown as SiteRow | undefined) ?? null;
  const siteName = site?.name || resolvedSiteKey;
  const siteConfig = site?.site_config ?? {};

  let cRes = await ctx.db.query(
    'SELECT * FROM account_connections WHERE site_key=$1 ORDER BY created_at ASC',
    [resolvedSiteKey],
    100,
  );
  let allConns = (cRes.rows as unknown as ConnRow[]).filter((c) => !excluded.has(c.connection_id));
  let validConns = allConns.filter((c) => c.status === 'valid');

  if (validConns.length === 0 && allowRefresh) {
    const expiredCandidates = allConns.filter((c) => c.status === 'expired').slice(0, 2);
    for (const exp of expiredCandidates) {
      const ref = await refresh(ctx, { connectionId: exp.connection_id }).catch(() => ({ refreshed: false }));
      if (ref.refreshed) {
        cRes = await ctx.db.query(
          'SELECT * FROM account_connections WHERE site_key=$1 ORDER BY created_at ASC',
          [resolvedSiteKey],
          100,
        );
        allConns = (cRes.rows as unknown as ConnRow[]).filter((c) => !excluded.has(c.connection_id));
        validConns = allConns.filter((c) => c.status === 'valid');
        break;
      }
    }
  }

  if (validConns.length === 0) {
    if (allowAnon) {
      return {
        mode: 'pool',
        connectionId: null,
        siteKey: resolvedSiteKey,
        identityLabel: '匿名降级',
        status: 'anonymous_fallback',
        credentials: {},
        config: {},
        siteConfig,
      };
    }
    throw new Error(`SOURCE_AUTH_REQUIRED: 站点「${siteName}」账号池当前无有效登录账号，请在「站点账号」中登录或添加新账号。`);
  }

  const now = Date.now();
  const leaseMap = getLeasePoolMap();
  const prefId = input.preferredConnectionId?.trim() || '';
  if (prefId && !excluded.has(prefId)) {
    const pref = validConns.find((c) => c.connection_id === prefId);
    if (pref) {
      const st = leaseMap.get(pref.connection_id);
      if (!respectCooldown || !st || st.cooldownUntil <= now) {
        const credentials = await loadRawCredentials(ctx, pref.secret_name);
        if (reserve) {
          recordLeaseAcquisition(ctx, pref.connection_id, siteConfig, input.spacingFloorMs);
        }
        return {
          mode: 'pool',
          connectionId: pref.connection_id,
          siteKey: resolvedSiteKey,
          identityLabel: String(pref.identity_label || pref.remark || resolvedSiteKey),
          status: 'valid',
          credentials,
          config: pref.config_json ?? {},
          siteConfig,
        };
      }
    }
  }

  const openConns = validConns.filter((c) => {
    const st = leaseMap.get(c.connection_id);
    return !st || st.cooldownUntil <= now;
  });

  if (openConns.length === 0 && respectCooldown) {
    let earliestCool = Number.POSITIVE_INFINITY;
    for (const c of validConns) {
      const st = leaseMap.get(c.connection_id);
      if (st && st.cooldownUntil > now) {
        earliestCool = Math.min(earliestCool, st.cooldownUntil - now);
      }
    }
    return {
      mode: 'pool',
      connectionId: null,
      siteKey: resolvedSiteKey,
      identityLabel: null,
      status: 'cooling',
      cooling: true,
      retryAfterMs: Number.isFinite(earliestCool) ? earliestCool : 5000,
      credentials: {},
      config: {},
      siteConfig,
    };
  }

  const poolToSort = openConns.length > 0 ? openConns : validConns;
  poolToSort.sort((a, b) => {
    const sa = leaseMap.get(a.connection_id);
    const sb = leaseMap.get(b.connection_id);
    const coolA = sa && sa.cooldownUntil > now ? sa.cooldownUntil : 0;
    const coolB = sb && sb.cooldownUntil > now ? sb.cooldownUntil : 0;
    if (coolA !== coolB) return coolA - coolB;
    const lastA = sa?.lastAcquiredAt ?? 0;
    const lastB = sb?.lastAcquiredAt ?? 0;
    if (lastA !== lastB) return lastA - lastB;
    return a.connection_id.localeCompare(b.connection_id);
  });

  const chosen = poolToSort[0];
  const credentials = await loadRawCredentials(ctx, chosen.secret_name);
  if (reserve) {
    recordLeaseAcquisition(ctx, chosen.connection_id, siteConfig, input.spacingFloorMs);
  }
  return {
    mode: 'pool',
    connectionId: chosen.connection_id,
    siteKey: resolvedSiteKey,
    identityLabel: String(chosen.identity_label || chosen.remark || resolvedSiteKey),
    status: 'valid',
    credentials,
    config: chosen.config_json ?? {},
    siteConfig,
  };
}

/**
 * Unified post-execution session health & rate-limit feedback endpoint for ALL platform apps:
 *   - 'ok': absorbs optional Set-Cookie headers & decays rate-limit pace multiplier.
 *   - 'auth_error': runs Single-Flight refresh(); returns fresh credentials if recovered, guards transient blips,
 *     or atomically transitions valid -> expired and signals caller to failover.
 *   - 'rate_limit' / 'hard_block': applies account-level exponential cooldown without marking credentials expired.
 */
export async function report_session_outcome(
  ctx: AppContext,
  input: {
    connectionId: string;
    outcome: SessionOutcomeKind;
    error?: string;
    retryAfterSeconds?: number;
    baseSpacingMs?: number;
    setCookies?: string[];
    isManual?: boolean;
  },
): Promise<{
  action: 'ok' | 'retry' | 'transient' | 'failover' | 'cooldown';
  recovered?: boolean;
  transient?: boolean;
  expired?: boolean;
  cooldownMs?: number;
  cooldownUntil?: number;
  identityLabel?: string | null;
  credentials?: Record<string, Json>;
}> {
  const cid = String(input.connectionId || '').trim();
  if (!cid) return { action: 'ok' };
  const now = Date.now();
  const st = getOrCreateLeaseState(cid);

  if (input.outcome === 'ok') {
    if (Array.isArray(input.setCookies) && input.setCookies.length > 0) {
      await absorb_cookies(ctx, { connectionId: cid, setCookies: input.setCookies }).catch(() => {});
    }
    st.paceMultiplier = Math.max(1, Number((st.paceMultiplier * 0.85).toFixed(2)));
    st.rateLimitStreak = 0;
    st.hardBlockStreak = 0;
    st.lastOutcomeKind = 'ok';
    st.lastOutcomeMessage = null;
    if (input.isManual) st.cooldownUntil = 0;
    return { action: 'ok' };
  }

  const errShort = String(input.error || '').slice(0, 240);
  const { conn, site } = await loadConnAndSite(ctx, cid);
  const pacing = resolveSitePacing(site.site_config);

  if (input.outcome === 'auth_error') {
    st.lastOutcomeKind = 'auth_error';
    st.lastOutcomeMessage = errShort || '鉴权未通过';
    const ref = await refresh(ctx, { connectionId: cid }).catch(() => ({
      refreshed: false,
      supported: false,
      transient: false,
      identityLabel: null,
      error: null,
    }));
    if (ref.refreshed) {
      st.cooldownUntil = 0;
      st.lastOutcomeKind = 'ok';
      st.lastOutcomeMessage = null;
      const freshCreds = await loadRawCredentials(ctx, conn.secret_name);
      return {
        action: 'retry',
        recovered: true,
        identityLabel: ref.identityLabel ?? conn.identity_label,
        credentials: freshCreds,
      };
    }
    if (ref.transient) {
      st.cooldownUntil = Math.max(st.cooldownUntil, now + 60_000);
      return {
        action: 'transient',
        recovered: false,
        transient: true,
      };
    }
    const prevStatus = conn.status;
    const dbErr = (errShort || '业务请求触发鉴权失效，请重新登录').slice(0, 300);
    await ctx.db.exec(
      `UPDATE account_connections SET status='expired', last_error=$2, updated_at=clock_timestamp() WHERE connection_id=$1`,
      [cid, dbErr],
    );
    getRefreshState().recentOkAt.delete(cid);
    st.cooldownUntil = Math.max(st.cooldownUntil, now + 5 * 60_000);
    if (prevStatus !== 'expired') {
      await ctx.events.publish('accounts.connection.expired', {
        connectionId: cid,
        siteKey: conn.site_key,
        error: dbErr,
      });
    }
    return {
      action: 'failover',
      recovered: false,
      expired: true,
    };
  }

  if (input.outcome === 'rate_limit') {
    st.rateLimitStreak += 1;
    st.lastOutcomeKind = 'rate_limit';
    st.lastOutcomeMessage = errShort || '触发频控限流 (429)';
    st.paceMultiplier = Math.min(16, Number((st.paceMultiplier * 2).toFixed(2)));
    const retryMs = Number(input.retryAfterSeconds ?? 0) > 0
      ? Math.min(3600_000, Math.round(Number(input.retryAfterSeconds) * 1000))
      : 0;
    const floorMs = Math.max(
      pacing.rateLimitCooldownSeconds * 1000,
      pacing.minSpacingMs,
      st.lastBaseSpacingMs,
      Math.trunc(Number(input.baseSpacingMs ?? 0) || 0),
      15_000,
    );
    const cooldownMs = retryMs > 0
      ? retryMs
      : Math.min(Math.round(floorMs * st.paceMultiplier), 30 * 60_000);
    st.cooldownUntil = Math.max(st.cooldownUntil, now + cooldownMs);
    return {
      action: 'cooldown',
      cooldownMs,
      cooldownUntil: st.cooldownUntil,
    };
  }

  // outcome === 'hard_block'
  st.hardBlockStreak += 1;
  st.lastOutcomeKind = 'hard_block';
  st.lastOutcomeMessage = errShort || '触发安全验证或风控拦截';
  st.paceMultiplier = Math.min(16, Number((st.paceMultiplier * 2).toFixed(2)));
  const baseBlockMs = pacing.antibotCooldownMinutes * 60_000;
  const cooldownMs = Math.min(baseBlockMs * Math.pow(2, st.hardBlockStreak - 1), 6 * 3600_000);
  st.cooldownUntil = Math.max(st.cooldownUntil, now + cooldownMs);
  return {
    action: 'cooldown',
    cooldownMs,
    cooldownUntil: st.cooldownUntil,
  };
}


// ==================== Zero-Leak Diagnostic Introspection, Probing & Driver Sandbox ====================
