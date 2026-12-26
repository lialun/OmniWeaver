import {
  acquire_session,
  get_pool_topology,
  report_session_outcome,
  reset_connection_cooldown,
} from '@omniweaver/apps/accounts';
import { classifyIngestError } from '@omniweaver/apps/ingest_sdk';
import { ensureIngestHostHooks } from './host_hooks.ts';
import { enrich_pending, run_source } from './runner.ts';
import { isKnownStreamSource, listAllStreamStatuses } from './stream.ts';
import type { AppContext } from '@omniweaver/sdk';

export type AuthMode = 'anonymous' | 'pool' | 'pinned';

export interface SchedulerConfig {
  httpConcurrency: number;
  browserConcurrency: number;
  antibotCooldownMinutes: number;
  adaptiveDefaultEnabled: boolean;
  adaptiveMinHttpSeconds: number;
  adaptiveMinBrowserSeconds: number;
  adaptiveMaxSeconds: number;
  adaptiveEmptyStreakThreshold: number;
  adaptiveDiurnalEnabled: boolean;
  defaultRetentionDays: number;
  autoEnrichEnabled: boolean;
  enrichBatchSizeHttp: number;
  enrichBatchSizeBrowser: number;
  enrichDelayMsHttp: number;
  enrichDelayMsBrowser: number;
  enrichMaxAttempts: number;
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  httpConcurrency: 16,
  browserConcurrency: 3,
  antibotCooldownMinutes: 15,
  adaptiveDefaultEnabled: true,
  adaptiveMinHttpSeconds: 60,
  adaptiveMinBrowserSeconds: 900,
  adaptiveMaxSeconds: 86400,
  adaptiveEmptyStreakThreshold: 3,
  adaptiveDiurnalEnabled: true,
  defaultRetentionDays: 0,
  autoEnrichEnabled: true,
  enrichBatchSizeHttp: 10,
  enrichBatchSizeBrowser: 3,
  enrichDelayMsHttp: 500,
  enrichDelayMsBrowser: 6000,
  enrichMaxAttempts: 3,
};

export interface GroupPaceState {
  paceMultiplier: number;
  /** Shared anti-bot cooldown (429 / hard_block). Blocks BOTH List and Enrich lanes as well as manual/MCP unless forced. */
  antiBotCooldownUntil: number;
  /** Periodic polling smoothing gap. Gates ONLY Lane 1 List dispatches so Lane 2 Enrich is never starved. */
  listSpacingUntil: number;
  /** Enrich micro-batch pacing gap. Gates ONLY Lane 2 Enrich dispatches. */
  enrichSpacingUntil: number;
  hardBlockStreak: number;
  lastErrorKind: 'hard_block' | 'rate_limit' | null;
  lastErrorMessage: string | null;
  lastLaunchAt: number | null;
  lastBaseSpacingMs: number;
  recentBlockedAccounts: Map<string, number>;
}

export interface WaterFillingAccountPlan {
  connectionId: string;
  siteKey: string;
  siteName: string;
  identity: string;
  status: string;
  pinnedCount: number;
  poolSourceCount: number;
  pinnedRatePerSec: number;
  poolShareRatePerSec: number;
  totalRatePerSec: number;
  baseSpacingMs: number;
  cooldownUntil: number;
  remainingCooldownSec: number;
  paceMultiplier: number;
  lastOutcomeKind: string | null;
  lastOutcomeMessage: string | null;
  lastAcquiredAt: number | null;
  totalAcquires: number;
}

type SchedulerRuntime = {
  runningSources: Map<string, 'http' | 'browser'>;
  runningAccounts: Set<string>;
  inFlightEnrich: Set<string>;
  groups: Map<string, GroupPaceState>;
  timer: ReturnType<typeof setTimeout> | null;
  dispatching: boolean;
  cachedConfig: { value: SchedulerConfig; loadedAt: number } | null;
};

const STATE_KEY = '__omniweaver_ingest_scheduler_v6__';

function getState(): SchedulerRuntime {
  const g = globalThis as Record<string, unknown>;
  if (!g[STATE_KEY]) {
    g[STATE_KEY] = {
      runningSources: new Map<string, 'http' | 'browser'>(),
      runningAccounts: new Set<string>(),
      inFlightEnrich: new Set<string>(),
      groups: new Map<string, GroupPaceState>(),
      timer: null,
      dispatching: false,
      cachedConfig: null,
    } satisfies SchedulerRuntime;
  }
  return g[STATE_KEY] as SchedulerRuntime;
}

function getOrCreateGroup(state: SchedulerRuntime, group: string): GroupPaceState {
  let g = state.groups.get(group);
  if (!g) {
    g = {
      paceMultiplier: 1,
      antiBotCooldownUntil: 0,
      listSpacingUntil: 0,
      enrichSpacingUntil: 0,
      hardBlockStreak: 0,
      lastErrorKind: null,
      lastErrorMessage: null,
      lastLaunchAt: null,
      lastBaseSpacingMs: 0,
      recentBlockedAccounts: new Map<string, number>(),
    };
    state.groups.set(group, g);
  }
  return g;
}

export function tryClaimEnrichItem(itemId: string): boolean {
  const st = getState();
  if (st.inFlightEnrich.has(itemId)) return false;
  st.inFlightEnrich.add(itemId);
  return true;
}

export function releaseEnrichItem(itemId: string): void {
  getState().inFlightEnrich.delete(itemId);
}

export function wakeScheduler(ctx: AppContext, delayMs = 250): void {
  scheduleWakeup(ctx, delayMs);
}

export function computePacedDelayMs(
  baseDelayMs: number,
  group?: string | null,
  accountPaceMultiplier = 1,
): number {
  const base = Math.max(0, Number(baseDelayMs) || 0);
  if (base <= 0) return 0;
  const gKey = group?.trim() || '';
  const groupPace = gKey ? (getState().groups.get(gKey)?.paceMultiplier ?? 1) : 1;
  const mult = Math.max(1, groupPace, Number(accountPaceMultiplier) || 1);
  const jitter = 0.7 + Math.random() * 0.6;
  return Math.max(0, Math.round(base * mult * jitter));
}

export type TrafficGuardBlock = {
  ok: false;
  blockedBy: 'cooldown' | 'busy';
  scope: 'group' | 'account' | 'source';
  retryAfterSeconds: number;
  message: string;
};

export type TrafficGuardResult =
  | {
      ok: true;
      paceMultiplier: number;
      release: () => void;
    }
  | TrafficGuardBlock;

/**
 * Lightweight pre-check called BEFORE reserving an account lease so blocked calls never create phantom leases.
 */
export function precheckTrafficGuard(input: {
  sourceId: string;
  lane: 'list' | 'enrich';
  group?: string | null;
  forceBypassCooldown?: boolean;
  alreadyReservedByScheduler?: boolean;
}): { ok: true } | TrafficGuardBlock {
  if (input.alreadyReservedByScheduler) return { ok: true };
  const st = getState();
  const now = Date.now();
  const slotKey = `${input.lane}:${input.sourceId}`;
  if (st.runningSources.has(slotKey)) {
    return {
      ok: false,
      blockedBy: 'busy',
      scope: 'source',
      retryAfterSeconds: 5,
      message: `该数据源正在执行 ${input.lane === 'list' ? '列表采集' : '正文充实'}，请稍后再试。`,
    };
  }
  const group = input.group?.trim() || '';
  const gs = group ? st.groups.get(group) : undefined;
  if (!input.forceBypassCooldown && gs && gs.antiBotCooldownUntil > now) {
    const retrySec = Math.max(1, Math.ceil((gs.antiBotCooldownUntil - now) / 1000));
    return {
      ok: false,
      blockedBy: 'cooldown',
      scope: 'group',
      retryAfterSeconds: retrySec,
      message: `站点分组 "${group}" 因反爬/限流正在冷却中，预计 ${retrySec} 秒后恢复（可在系统设置重置或显式 forceBypassCooldown）。`,
    };
  }
  return { ok: true };
}

/**
 * Unified in-memory anti-bot admission & mutual-exclusion guard shared by:
 *   - Scheduler List Lane & Auto-Enrich Lane
 *   - Manual UI clicks & MCP calls (`run_source`, `enrich_pending`, `enrich_item`)
 */
export async function acquireTrafficGuard(
  ctx: AppContext,
  input: {
    sourceId: string;
    lane: 'list' | 'enrich';
    isBrowser: boolean;
    group?: string | null;
    connectionId?: string | null;
    forceBypassCooldown?: boolean;
    alreadyReservedByScheduler?: boolean;
  },
): Promise<TrafficGuardResult> {
  const pre = precheckTrafficGuard(input);
  if (!pre.ok) return pre;

  const st = getState();
  const now = Date.now();
  const slotKey = `${input.lane}:${input.sourceId}`;
  const group = input.group?.trim() || '';
  const connId = input.connectionId?.trim() || '';
  const gs = group ? st.groups.get(group) : undefined;
  let paceMultiplier = Math.max(1, gs?.paceMultiplier ?? 1);

  if (!input.alreadyReservedByScheduler) {
    if (connId) {
      if (st.runningAccounts.has(connId)) {
        return {
          ok: false,
          blockedBy: 'busy',
          scope: 'account',
          retryAfterSeconds: 5,
          message: '当前绑定账号正在执行另一项采集任务，请稍后再试以避免触发并发风控。',
        };
      }
      const accSnap = await get_pool_topology(ctx).catch(() => null);
      const conn = (accSnap?.connections ?? []).find((c) => String(c.connection_id) === connId);
      if (conn) {
        paceMultiplier = Math.max(paceMultiplier, Number(conn.pace_multiplier ?? 1) || 1);
        const cdUntil = Number(conn.cooldown_until ?? 0) || 0;
        const outcomeKind = conn.last_outcome_kind ? String(conn.last_outcome_kind) : null;
        if (!input.forceBypassCooldown && cdUntil > now && outcomeKind && outcomeKind !== 'ok') {
          const retrySec = Math.max(1, Math.ceil((cdUntil - now) / 1000));
          return {
            ok: false,
            blockedBy: 'cooldown',
            scope: 'account',
            retryAfterSeconds: retrySec,
            message: `当前账号因反爬/限流正在冷却中，预计 ${retrySec} 秒后恢复（可重置冷却或切换其他账号）。`,
          };
        }
      }
    }

    st.runningSources.set(slotKey, input.isBrowser ? 'browser' : 'http');
    if (connId) st.runningAccounts.add(connId);
  }

  let released = false;
  return {
    ok: true,
    paceMultiplier,
    release: () => {
      if (released) return;
      released = true;
      if (!input.alreadyReservedByScheduler) {
        st.runningSources.delete(slotKey);
        if (connId) st.runningAccounts.delete(connId);
        scheduleWakeup(ctx, 250);
      }
    },
  };
}

export function computeWaterFillingSitePlan(
  accounts: Array<{
    connectionId: string;
    siteKey: string;
    siteName: string;
    identity: string;
    status: string;
    pinnedCount: number;
    pinnedRatePerSec: number;
    cooldownUntil?: number;
    remainingCooldownSec?: number;
    paceMultiplier?: number;
    lastOutcomeKind?: string | null;
    lastOutcomeMessage?: string | null;
    lastAcquiredAt?: number | null;
    totalAcquires?: number;
  }>,
  sitePoolRatePerSec: number,
  poolSourceCount: number,
): WaterFillingAccountPlan[] {
  const valid = accounts
    .filter((a) => a.status === 'valid')
    .sort((a, b) => (a.pinnedRatePerSec - b.pinnedRatePerSec) || a.connectionId.localeCompare(b.connectionId));

  const poolShares = new Map<string, number>();
  if (valid.length > 0 && sitePoolRatePerSec > 0) {
    let waterLevel = valid[valid.length - 1].pinnedRatePerSec;
    let rem = sitePoolRatePerSec;
    for (let i = 0; i < valid.length; i++) {
      const width = i + 1;
      const curH = valid[i].pinnedRatePerSec;
      const nextH = i + 1 < valid.length ? valid[i + 1].pinnedRatePerSec : Number.POSITIVE_INFINITY;
      const cap = (nextH - curH) * width;
      if (rem <= cap) {
        waterLevel = curH + rem / width;
        rem = 0;
        break;
      }
      rem -= cap;
    }
    if (rem > 0) {
      waterLevel = valid[valid.length - 1].pinnedRatePerSec + rem / valid.length;
    }
    for (const v of valid) {
      poolShares.set(v.connectionId, Math.max(0, waterLevel - v.pinnedRatePerSec));
    }
  }

  return accounts.map((a) => {
    const share = a.status === 'valid' ? (poolShares.get(a.connectionId) ?? 0) : 0;
    const totalRate = a.status === 'valid' ? a.pinnedRatePerSec + share : a.pinnedRatePerSec;
    const baseSpacingMs = totalRate > 0 ? Math.max(250, Math.round(1000 / totalRate)) : 0;
    return {
      connectionId: a.connectionId,
      siteKey: a.siteKey,
      siteName: a.siteName,
      identity: a.identity,
      status: a.status,
      pinnedCount: a.pinnedCount,
      poolSourceCount,
      pinnedRatePerSec: a.pinnedRatePerSec,
      poolShareRatePerSec: share,
      totalRatePerSec: totalRate,
      baseSpacingMs,
      cooldownUntil: Number(a.cooldownUntil ?? 0) || 0,
      remainingCooldownSec: Number(a.remainingCooldownSec ?? 0) || 0,
      paceMultiplier: Number(a.paceMultiplier ?? 1) || 1,
      lastOutcomeKind: a.lastOutcomeKind ?? null,
      lastOutcomeMessage: a.lastOutcomeMessage ?? null,
      lastAcquiredAt: a.lastAcquiredAt ?? null,
      totalAcquires: Number(a.totalAcquires ?? 0) || 0,
    };
  });
}

type PacingTopology = {
  groupBaseMs: Map<string, { count: number; ratePerSec: number; baseMs: number }>;
  accountPlans: Map<string, WaterFillingAccountPlan>;
  siteValidPlans: Map<string, WaterFillingAccountPlan[]>;
  sitePoolStats: Map<string, { siteKey: string; siteName: string; poolSourceCount: number; pinnedSourceCount: number; validAccounts: number; totalAccounts: number; poolRatePerSec: number }>;
};

async function computeTwoDimensionalTopology(ctx: AppContext): Promise<PacingTopology> {
  const st = getState();
  const [srcRes, accSnap] = await Promise.all([
    ctx.db.query(
      `SELECT source_id, schedule_group, interval_seconds, allow_anonymous, auth_mode, auth_site_key, auth_connection_id
       FROM ingest_sources
       WHERE enabled = true AND type <> 'push'`,
      [],
      500,
    ),
    get_pool_topology(ctx),
  ]);
  const connRes = { rows: accSnap.connections ?? [] };

  const groupAgg = new Map<string, { count: number; rate: number }>();
  const pinnedByConn = new Map<string, { count: number; rate: number }>();
  const poolBySite = new Map<string, { count: number; rate: number }>();
  const pinnedCountBySite = new Map<string, number>();

  for (const r of srcRes.rows) {
    const srcId = String(r.source_id);
    if (isKnownStreamSource(srcId)) continue;
    const rate = 1.0 / Math.max(60, Number(r.interval_seconds) || 3600);
    const grp = r.schedule_group ? String(r.schedule_group).trim() : '';
    if (grp) {
      const cur = groupAgg.get(grp) ?? { count: 0, rate: 0 };
      cur.count += 1;
      cur.rate += rate;
      groupAgg.set(grp, cur);
    }

    const mode = String(r.auth_mode || 'anonymous') as AuthMode;
    if (mode === 'pinned' && r.auth_connection_id) {
      const cid = String(r.auth_connection_id);
      const cur = pinnedByConn.get(cid) ?? { count: 0, rate: 0 };
      cur.count += 1;
      cur.rate += rate;
      pinnedByConn.set(cid, cur);
    } else if (mode === 'pool' && r.auth_site_key) {
      const sk = String(r.auth_site_key);
      const cur = poolBySite.get(sk) ?? { count: 0, rate: 0 };
      cur.count += 1;
      cur.rate += rate;
      poolBySite.set(sk, cur);
    }
  }

  const groupBaseMs = new Map<string, { count: number; ratePerSec: number; baseMs: number }>();
  for (const [grp, info] of groupAgg.entries()) {
    const baseMs = info.rate > 0 ? Math.max(250, Math.round(1000 / info.rate)) : 5000;
    groupBaseMs.set(grp, { count: info.count, ratePerSec: info.rate, baseMs });
    const gs = st.groups.get(grp);
    if (gs) gs.lastBaseSpacingMs = baseMs;
  }

  const rawBySite = new Map<string, Array<{
    connectionId: string;
    siteKey: string;
    siteName: string;
    identity: string;
    status: string;
    pinnedCount: number;
    pinnedRatePerSec: number;
    cooldownUntil: number;
    remainingCooldownSec: number;
    paceMultiplier: number;
    lastOutcomeKind: string | null;
    lastOutcomeMessage: string | null;
    lastAcquiredAt: number | null;
    totalAcquires: number;
  }>>();
  const siteNames = new Map<string, string>();
  for (const s of accSnap.sites ?? []) {
    siteNames.set(String(s.site_key), String(s.name || s.site_key));
  }

  for (const c of connRes.rows) {
    const cid = String(c.connection_id);
    const sk = String(c.site_key);
    const sName = String(c.site_name || siteNames.get(sk) || sk);
    siteNames.set(sk, sName);
    const identity = String(c.identity_label || c.remark || cid.slice(0, 8));
    const status = String(c.status || 'needs_login');
    const pin = pinnedByConn.get(cid) ?? { count: 0, rate: 0 };
    if (pin.count > 0) {
      pinnedCountBySite.set(sk, (pinnedCountBySite.get(sk) ?? 0) + pin.count);
    }
    const list = rawBySite.get(sk) ?? [];
    list.push({
      connectionId: cid,
      siteKey: sk,
      siteName: sName,
      identity,
      status,
      pinnedCount: pin.count,
      pinnedRatePerSec: pin.rate,
      cooldownUntil: Number(c.cooldown_until ?? 0) || 0,
      remainingCooldownSec: Number(c.remaining_cooldown_sec ?? 0) || 0,
      paceMultiplier: Number(c.pace_multiplier ?? 1) || 1,
      lastOutcomeKind: typeof c.last_outcome_kind === 'string' ? c.last_outcome_kind : null,
      lastOutcomeMessage: typeof c.last_outcome_message === 'string' ? c.last_outcome_message : null,
      lastAcquiredAt: typeof c.last_acquired_at === 'number' ? c.last_acquired_at : null,
      totalAcquires: Number(c.total_acquires ?? 0) || 0,
    });
    rawBySite.set(sk, list);
  }

  const allSiteKeys = new Set<string>([...rawBySite.keys(), ...poolBySite.keys()]);
  const accountPlans = new Map<string, WaterFillingAccountPlan>();
  const siteValidPlans = new Map<string, WaterFillingAccountPlan[]>();
  const sitePoolStats = new Map<string, { siteKey: string; siteName: string; poolSourceCount: number; pinnedSourceCount: number; validAccounts: number; totalAccounts: number; poolRatePerSec: number }>();

  for (const sk of allSiteKeys) {
    const siteConns = rawBySite.get(sk) ?? [];
    const poolInfo = poolBySite.get(sk) ?? { count: 0, rate: 0 };
    const plans = computeWaterFillingSitePlan(siteConns, poolInfo.rate, poolInfo.count);
    const validList: WaterFillingAccountPlan[] = [];
    for (const p of plans) {
      accountPlans.set(p.connectionId, p);
      if (p.status === 'valid') validList.push(p);
    }
    siteValidPlans.set(sk, validList);
    sitePoolStats.set(sk, {
      siteKey: sk,
      siteName: siteNames.get(sk) ?? sk,
      poolSourceCount: poolInfo.count,
      pinnedSourceCount: pinnedCountBySite.get(sk) ?? 0,
      validAccounts: validList.length,
      totalAccounts: siteConns.length,
      poolRatePerSec: poolInfo.rate,
    });
  }

  return { groupBaseMs, accountPlans, siteValidPlans, sitePoolStats };
}

export async function loadSchedulerConfig(ctx: AppContext, force = false): Promise<SchedulerConfig> {
  const st = getState();
  if (!force && st.cachedConfig && Date.now() - st.cachedConfig.loadedAt < 15000) {
    return st.cachedConfig.value;
  }
  try {
    const res = await ctx.db.query(
      `SELECT http_concurrency, browser_concurrency, antibot_cooldown_minutes,
              adaptive_default_enabled, adaptive_min_http_seconds, adaptive_min_browser_seconds,
              adaptive_max_seconds, adaptive_empty_streak_threshold, adaptive_diurnal_enabled,
              COALESCE(default_retention_days, 0) AS default_retention_days,
              COALESCE(auto_enrich_enabled, true) AS auto_enrich_enabled,
              COALESCE(enrich_batch_size_http, 10) AS enrich_batch_size_http,
              COALESCE(enrich_batch_size_browser, 3) AS enrich_batch_size_browser,
              COALESCE(enrich_delay_ms_http, 500) AS enrich_delay_ms_http,
              COALESCE(enrich_delay_ms_browser, 6000) AS enrich_delay_ms_browser,
              COALESCE(enrich_max_attempts, 3) AS enrich_max_attempts
       FROM ingest_config WHERE config_id=$1`,
      ['default'],
      1,
    );
    const r = res.rows[0];
    const minHttp = r ? Math.min(86400, Math.max(30, Number(r.adaptive_min_http_seconds) || 60)) : 60;
    const minBrowser = r ? Math.min(86400, Math.max(60, Number(r.adaptive_min_browser_seconds) || 900)) : 900;
    const maxSec = r ? Math.min(604800, Math.max(Math.max(minHttp, minBrowser), Number(r.adaptive_max_seconds) || 86400)) : 86400;
    const cfg: SchedulerConfig = r
      ? {
          httpConcurrency: Math.min(64, Math.max(1, Number(r.http_concurrency) || DEFAULT_SCHEDULER_CONFIG.httpConcurrency)),
          browserConcurrency: Math.min(16, Math.max(1, Number(r.browser_concurrency) || DEFAULT_SCHEDULER_CONFIG.browserConcurrency)),
          antibotCooldownMinutes: Math.min(240, Math.max(1, Number(r.antibot_cooldown_minutes) || DEFAULT_SCHEDULER_CONFIG.antibotCooldownMinutes)),
          adaptiveDefaultEnabled: r.adaptive_default_enabled !== false,
          adaptiveMinHttpSeconds: minHttp,
          adaptiveMinBrowserSeconds: minBrowser,
          adaptiveMaxSeconds: maxSec,
          adaptiveEmptyStreakThreshold: Math.min(20, Math.max(1, Number(r.adaptive_empty_streak_threshold) || 3)),
          adaptiveDiurnalEnabled: r.adaptive_diurnal_enabled !== false,
          defaultRetentionDays: Math.min(3650, Math.max(0, Math.trunc(Number(r.default_retention_days ?? 0) || 0))),
          autoEnrichEnabled: r.auto_enrich_enabled !== false,
          enrichBatchSizeHttp: Math.max(1, Math.trunc(Number(r.enrich_batch_size_http ?? 10) || 10)),
          enrichBatchSizeBrowser: Math.max(1, Math.trunc(Number(r.enrich_batch_size_browser ?? 3) || 3)),
          enrichDelayMsHttp: Math.max(0, Math.trunc(Number(r.enrich_delay_ms_http ?? 500))),
          enrichDelayMsBrowser: Math.max(0, Math.trunc(Number(r.enrich_delay_ms_browser ?? 6000))),
          enrichMaxAttempts: Math.max(1, Math.trunc(Number(r.enrich_max_attempts ?? 3) || 3)),
        }
      : { ...DEFAULT_SCHEDULER_CONFIG };
    st.cachedConfig = { value: cfg, loadedAt: Date.now() };
    return cfg;
  } catch {
    return { ...DEFAULT_SCHEDULER_CONFIG };
  }
}

export async function saveSchedulerConfig(
  ctx: AppContext,
  input: Partial<SchedulerConfig>,
): Promise<SchedulerConfig> {
  const cur = await loadSchedulerConfig(ctx, true);
  const minHttp = Math.min(86400, Math.max(30, Math.trunc(Number(input.adaptiveMinHttpSeconds ?? cur.adaptiveMinHttpSeconds) || cur.adaptiveMinHttpSeconds)));
  const minBrowser = Math.min(86400, Math.max(60, Math.trunc(Number(input.adaptiveMinBrowserSeconds ?? cur.adaptiveMinBrowserSeconds) || cur.adaptiveMinBrowserSeconds)));
  const maxSec = Math.min(604800, Math.max(Math.max(minHttp, minBrowser), Math.trunc(Number(input.adaptiveMaxSeconds ?? cur.adaptiveMaxSeconds) || cur.adaptiveMaxSeconds)));
  const next: SchedulerConfig = {
    httpConcurrency: Math.min(64, Math.max(1, Math.trunc(Number(input.httpConcurrency ?? cur.httpConcurrency) || cur.httpConcurrency))),
    browserConcurrency: Math.min(16, Math.max(1, Math.trunc(Number(input.browserConcurrency ?? cur.browserConcurrency) || cur.browserConcurrency))),
    antibotCooldownMinutes: Math.min(240, Math.max(1, Math.trunc(Number(input.antibotCooldownMinutes ?? cur.antibotCooldownMinutes) || cur.antibotCooldownMinutes))),
    adaptiveDefaultEnabled: input.adaptiveDefaultEnabled !== undefined ? Boolean(input.adaptiveDefaultEnabled) : cur.adaptiveDefaultEnabled,
    adaptiveMinHttpSeconds: minHttp,
    adaptiveMinBrowserSeconds: minBrowser,
    adaptiveMaxSeconds: maxSec,
    adaptiveEmptyStreakThreshold: Math.min(20, Math.max(1, Math.trunc(Number(input.adaptiveEmptyStreakThreshold ?? cur.adaptiveEmptyStreakThreshold) || cur.adaptiveEmptyStreakThreshold))),
    adaptiveDiurnalEnabled: input.adaptiveDiurnalEnabled !== undefined ? Boolean(input.adaptiveDiurnalEnabled) : cur.adaptiveDiurnalEnabled,
    defaultRetentionDays: input.defaultRetentionDays !== undefined ? Math.min(3650, Math.max(0, Math.trunc(Number(input.defaultRetentionDays) || 0))) : cur.defaultRetentionDays,
    autoEnrichEnabled: input.autoEnrichEnabled !== undefined ? Boolean(input.autoEnrichEnabled) : cur.autoEnrichEnabled,
    enrichBatchSizeHttp: input.enrichBatchSizeHttp !== undefined ? Math.max(1, Math.trunc(Number(input.enrichBatchSizeHttp) || 10)) : cur.enrichBatchSizeHttp,
    enrichBatchSizeBrowser: input.enrichBatchSizeBrowser !== undefined ? Math.max(1, Math.trunc(Number(input.enrichBatchSizeBrowser) || 3)) : cur.enrichBatchSizeBrowser,
    enrichDelayMsHttp: input.enrichDelayMsHttp !== undefined ? Math.max(0, Math.trunc(Number(input.enrichDelayMsHttp) || 0)) : cur.enrichDelayMsHttp,
    enrichDelayMsBrowser: input.enrichDelayMsBrowser !== undefined ? Math.max(0, Math.trunc(Number(input.enrichDelayMsBrowser) || 0)) : cur.enrichDelayMsBrowser,
    enrichMaxAttempts: input.enrichMaxAttempts !== undefined ? Math.max(1, Math.trunc(Number(input.enrichMaxAttempts) || 3)) : cur.enrichMaxAttempts,
  };
  await ctx.db.exec(
    `INSERT INTO ingest_config (
       config_id, http_concurrency, browser_concurrency, antibot_cooldown_minutes,
       adaptive_default_enabled, adaptive_min_http_seconds, adaptive_min_browser_seconds,
       adaptive_max_seconds, adaptive_empty_streak_threshold, adaptive_diurnal_enabled,
       default_retention_days, auto_enrich_enabled,
       enrich_batch_size_http, enrich_batch_size_browser,
       enrich_delay_ms_http, enrich_delay_ms_browser, enrich_max_attempts,
       updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,clock_timestamp())
     ON CONFLICT (config_id) DO UPDATE SET
       http_concurrency=EXCLUDED.http_concurrency,
       browser_concurrency=EXCLUDED.browser_concurrency,
       antibot_cooldown_minutes=EXCLUDED.antibot_cooldown_minutes,
       adaptive_default_enabled=EXCLUDED.adaptive_default_enabled,
       adaptive_min_http_seconds=EXCLUDED.adaptive_min_http_seconds,
       adaptive_min_browser_seconds=EXCLUDED.adaptive_min_browser_seconds,
       adaptive_max_seconds=EXCLUDED.adaptive_max_seconds,
       adaptive_empty_streak_threshold=EXCLUDED.adaptive_empty_streak_threshold,
       adaptive_diurnal_enabled=EXCLUDED.adaptive_diurnal_enabled,
       default_retention_days=EXCLUDED.default_retention_days,
       auto_enrich_enabled=EXCLUDED.auto_enrich_enabled,
       enrich_batch_size_http=EXCLUDED.enrich_batch_size_http,
       enrich_batch_size_browser=EXCLUDED.enrich_batch_size_browser,
       enrich_delay_ms_http=EXCLUDED.enrich_delay_ms_http,
       enrich_delay_ms_browser=EXCLUDED.enrich_delay_ms_browser,
       enrich_max_attempts=EXCLUDED.enrich_max_attempts,
       updated_at=clock_timestamp()`,
    [
      'default',
      next.httpConcurrency,
      next.browserConcurrency,
      next.antibotCooldownMinutes,
      next.adaptiveDefaultEnabled,
      next.adaptiveMinHttpSeconds,
      next.adaptiveMinBrowserSeconds,
      next.adaptiveMaxSeconds,
      next.adaptiveEmptyStreakThreshold,
      next.adaptiveDiurnalEnabled,
      next.defaultRetentionDays,
      next.autoEnrichEnabled,
      next.enrichBatchSizeHttp,
      next.enrichBatchSizeBrowser,
      next.enrichDelayMsHttp,
      next.enrichDelayMsBrowser,
      next.enrichMaxAttempts,
    ],
  );
  getState().cachedConfig = { value: next, loadedAt: Date.now() };
  return next;
}

export function classifyAntiBotError(errMsg: string): 'auth' | 'hard_block' | 'rate_limit' | 'transient' {
  const k = classifyIngestError(errMsg);
  if (k === 'auth') return 'auth';
  if (k === 'hard_block') return 'hard_block';
  if (k === 'rate_limit') return 'rate_limit';
  return 'transient';
}

/**
 * Reports outcome to BOTH:
 *   1) Universal `accounts` session lease pool (per-account rate-limit/anti-bot cooldown shared across ALL apps);
 *   2) Outbound IP `Group Clock` (escalating to group cooldown ONLY when anonymous OR >= 2 distinct accounts fail within 10m).
 */
export async function recordRunOutcome(
  ctx: AppContext,
  input: {
    group?: string | null;
    connectionId?: string | null;
    ok: boolean;
    errMsg?: string;
    isManual?: boolean;
    reportAccount?: boolean;
  },
): Promise<void> {
  const st = getState();
  const now = Date.now();
  const group = input.group?.trim() || null;
  const connId = input.connectionId?.trim() || null;

  if (input.ok) {
    if (connId && input.reportAccount !== false) {
      await report_session_outcome(ctx, {
        connectionId: connId,
        outcome: 'ok',
        isManual: input.isManual,
      }).catch(() => {});
    }
    if (group) {
      const gs = getOrCreateGroup(st, group);
      gs.paceMultiplier = Math.max(1, Number((gs.paceMultiplier * 0.85).toFixed(2)));
      gs.hardBlockStreak = 0;
      gs.lastErrorKind = null;
      gs.lastErrorMessage = null;
      if (connId) gs.recentBlockedAccounts.delete(connId);
      if (input.isManual) gs.antiBotCooldownUntil = 0;
    }
    return;
  }

  const kind = classifyAntiBotError(input.errMsg || '');
  if (kind === 'transient') return;
  const cfg = await loadSchedulerConfig(ctx);
  const msgShort = (input.errMsg || '').slice(0, 180);

  if (connId && input.reportAccount !== false && (kind === 'rate_limit' || kind === 'hard_block')) {
    await report_session_outcome(ctx, {
      connectionId: connId,
      outcome: kind,
      error: msgShort,
      isManual: input.isManual,
    }).catch(() => {});
  }

  if (!group || kind === 'auth') return;

  const gs = getOrCreateGroup(st, group);
  if (connId) {
    const windowCutoff = now - 10 * 60_000;
    for (const [k, ts] of gs.recentBlockedAccounts.entries()) {
      if (ts < windowCutoff) gs.recentBlockedAccounts.delete(k);
    }
    gs.recentBlockedAccounts.set(connId, now);
    if (gs.recentBlockedAccounts.size < 2) {
      return;
    }
  }

  gs.paceMultiplier = Math.min(16, Number((gs.paceMultiplier * 2).toFixed(2)));
  gs.lastErrorKind = kind;
  gs.lastErrorMessage = msgShort;
  if (kind === 'rate_limit') {
    const baseMs = Math.max(2000, gs.lastBaseSpacingMs || 5000);
    gs.antiBotCooldownUntil = Math.max(gs.antiBotCooldownUntil, now + Math.min(baseMs * gs.paceMultiplier, 30 * 60_000));
  } else {
    gs.hardBlockStreak += 1;
    const baseCooldownMs = cfg.antibotCooldownMinutes * 60_000;
    const backoffMs = Math.min(baseCooldownMs * Math.pow(2, gs.hardBlockStreak - 1), 6 * 3600_000);
    gs.antiBotCooldownUntil = Math.max(gs.antiBotCooldownUntil, now + backoffMs);
  }
}

export function resetGroupCooldown(group: string): { ok: boolean; group: string } {
  const st = getState();
  const g = st.groups.get(group);
  if (g) {
    g.paceMultiplier = 1;
    g.antiBotCooldownUntil = 0;
    g.listSpacingUntil = 0;
    g.enrichSpacingUntil = 0;
    g.hardBlockStreak = 0;
    g.lastErrorKind = null;
    g.lastErrorMessage = null;
    g.recentBlockedAccounts.clear();
  }
  return { ok: true, group };
}

export async function resetAccountCooldown(ctx: AppContext, connectionId: string): Promise<{ ok: boolean; connectionId: string }> {
  await reset_connection_cooldown(ctx, { connectionId }).catch(() => {});
  return { ok: true, connectionId };
}

function isBrowserSource(row: Record<string, unknown>): boolean {
  return Boolean(typeof row.browser_provider === 'string' && row.browser_provider.trim());
}

function countPools(st: SchedulerRuntime): { http: number; browser: number } {
  let http = 0;
  let browser = 0;
  for (const kind of st.runningSources.values()) {
    if (kind === 'browser') browser += 1;
    else http += 1;
  }
  return { http, browser };
}

function scheduleWakeup(ctx: AppContext, delayMs: number) {
  const st = getState();
  const clamped = Math.max(200, Math.min(60_000, Math.round(delayMs)));
  if (st.timer) clearTimeout(st.timer);
  st.timer = setTimeout(() => {
    st.timer = null;
    void dispatch(ctx).catch(() => {});
  }, clamped);
}

export async function dispatch(ctx: AppContext): Promise<{ checked: number; launched: string[] }> {
  const st = getState();
  if (st.dispatching) return { checked: 0, launched: [] };
  st.dispatching = true;

  try {
    const cfg = await loadSchedulerConfig(ctx);
    const now = Date.now();
    const topo = await computeTwoDimensionalTopology(ctx);

    // Separate true anti-bot cooldowns (shared across BOTH lanes) from lane-specific pacing gaps
    const antiBotCoolingGroups: string[] = [];
    const listBlockedGroups: string[] = [];
    const enrichBlockedGroups: string[] = [];
    let earliestWakeMs = 60_000;
    let hasPendingCooldown = false;

    for (const [grp, gs] of st.groups.entries()) {
      if (gs.antiBotCooldownUntil > now) {
        antiBotCoolingGroups.push(grp);
        listBlockedGroups.push(grp);
        enrichBlockedGroups.push(grp);
        earliestWakeMs = Math.min(earliestWakeMs, gs.antiBotCooldownUntil - now);
        hasPendingCooldown = true;
      } else {
        if (gs.listSpacingUntil > now) {
          listBlockedGroups.push(grp);
          earliestWakeMs = Math.min(earliestWakeMs, gs.listSpacingUntil - now);
          hasPendingCooldown = true;
        }
        if (gs.enrichSpacingUntil > now) {
          enrichBlockedGroups.push(grp);
          earliestWakeMs = Math.min(earliestWakeMs, gs.enrichSpacingUntil - now);
          hasPendingCooldown = true;
        }
      }
    }
    for (const plan of topo.accountPlans.values()) {
      if (plan.cooldownUntil > now) {
        earliestWakeMs = Math.min(earliestWakeMs, plan.cooldownUntil - now);
        hasPendingCooldown = true;
      }
    }

    const runningListIds = [...st.runningSources.keys()]
      .filter((k) => k.startsWith('list:'))
      .map((k) => k.slice('list:'.length));
    const runningEnrichIds = [...st.runningSources.keys()]
      .filter((k) => k.startsWith('enrich:'))
      .map((k) => k.slice('enrich:'.length));
    ensureIngestHostHooks(ctx);
    const dueRes = await ctx.db.query(
      `SELECT s.source_id, s.schedule_group, s.adapter_id, s.browser_provider,
              s.allow_anonymous, s.auth_mode, s.auth_site_key, s.auth_connection_id,
              st.last_status, st.last_error_kind, COALESCE(st.next_run_at, now()) AS next_run_at
       FROM ingest_sources s
       LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
       WHERE s.enabled = true
         AND s.type <> 'push'
         AND COALESCE(st.next_run_at, now()) <= clock_timestamp()
         AND NOT (s.source_id::text = ANY($1::text[]))
         AND (s.schedule_group IS NULL OR s.schedule_group = '' OR NOT (s.schedule_group = ANY($2::text[])))
       ORDER BY CASE WHEN s.auth_mode = 'pinned' THEN 0 ELSE 1 END ASC, COALESCE(st.next_run_at, now()) ASC`,
      [runningListIds, listBlockedGroups],
      200,
    );

    const pools = countPools(st);
    const launched: string[] = [];
    const launchedListGroups = new Set<string>();
    const launchedEnrichGroups = new Set<string>();
    const launchedAccountsThisTick = new Set<string>();

    // Helper: pick and reserve account honoring Water-Filling + anti-bot cooldown.
    // For 'enrich', skip periodic list baseSpacingMs so a 10m poll cadence never starves listed items.
    async function tryReserveAccountForRow(
      row: Record<string, unknown>,
      lane: 'list' | 'enrich',
    ): Promise<{ ok: true; connectionId: string | null; baseMs: number } | { ok: false }> {
      const allowAnon = row.allow_anonymous !== false;
      const authMode = String(row.auth_mode || 'anonymous') as AuthMode;
      let resolvedConnectionId: string | null = null;
      let resolvedAccountBaseMs = 0;

      const isAccountBlocked = (plan: WaterFillingAccountPlan) => {
        if (plan.cooldownUntil <= now) return false;
        if (lane === 'list') return true;
        // Enrich lane only respects genuine error/anti-bot cooldowns, not normal List polling gaps
        return Boolean(plan.lastOutcomeKind && plan.lastOutcomeKind !== 'ok');
      };

      if (authMode === 'anonymous') {
        if (!allowAnon && row.last_status === 'failed') return { ok: false };
      } else if (authMode === 'pinned') {
        const cid = row.auth_connection_id ? String(row.auth_connection_id) : '';
        const plan = cid ? topo.accountPlans.get(cid) : undefined;
        if (!cid || !plan || plan.status !== 'valid') {
          if (row.last_status === 'failed' && row.last_error_kind === 'auth') return { ok: false };
          resolvedConnectionId = cid || null;
        } else {
          if (st.runningAccounts.has(cid) || launchedAccountsThisTick.has(cid)) return { ok: false };
          if (isAccountBlocked(plan)) {
            earliestWakeMs = Math.min(earliestWakeMs, plan.cooldownUntil - now);
            hasPendingCooldown = true;
            return { ok: false };
          }
          resolvedConnectionId = cid;
          resolvedAccountBaseMs = lane === 'list' ? plan.baseSpacingMs : 0;
        }
      } else if (authMode === 'pool') {
        const sk = row.auth_site_key ? String(row.auth_site_key) : '';
        const validPlans = sk ? (topo.siteValidPlans.get(sk) ?? []) : [];
        if (validPlans.length === 0) {
          if (!allowAnon && row.last_status === 'failed' && row.last_error_kind === 'auth') return { ok: false };
          resolvedConnectionId = null;
        } else {
          const poolEligible = validPlans.some((p) => p.poolShareRatePerSec > 0)
            ? validPlans.filter((p) => p.poolShareRatePerSec > 0)
            : validPlans;
          const openPlans = poolEligible.filter((p) => {
            if (st.runningAccounts.has(p.connectionId) || launchedAccountsThisTick.has(p.connectionId)) return false;
            if (isAccountBlocked(p)) {
              earliestWakeMs = Math.min(earliestWakeMs, p.cooldownUntil - now);
              hasPendingCooldown = true;
              return false;
            }
            return true;
          });
          if (openPlans.length === 0) return { ok: false };
          openPlans.sort((a, b) => {
            const lastA = a.lastAcquiredAt ?? 0;
            const lastB = b.lastAcquiredAt ?? 0;
            if (lastA !== lastB) return lastA - lastB;
            return b.poolShareRatePerSec - a.poolShareRatePerSec;
          });
          resolvedConnectionId = openPlans[0].connectionId;
          resolvedAccountBaseMs = lane === 'list' ? openPlans[0].baseSpacingMs : 0;
        }
      }

      if (resolvedConnectionId) {
        const leased = await acquire_session(ctx, {
          siteKey: row.auth_site_key ? String(row.auth_site_key) : null,
          mode: authMode,
          connectionId: authMode === 'pinned' ? resolvedConnectionId : null,
          preferredConnectionId: resolvedConnectionId,
          allowAnonymous: allowAnon,
          respectCooldown: lane === 'list',
          reserve: true,
          spacingFloorMs: resolvedAccountBaseMs,
        }).catch(() => null);

        if (leased?.cooling) {
          earliestWakeMs = Math.min(earliestWakeMs, leased.retryAfterMs ?? 5000);
          hasPendingCooldown = true;
          return { ok: false };
        }
        if (leased?.connectionId) {
          resolvedConnectionId = leased.connectionId;
          launchedAccountsThisTick.add(resolvedConnectionId);
          st.runningAccounts.add(resolvedConnectionId);
          if (resolvedAccountBaseMs > 0) {
            earliestWakeMs = Math.min(earliestWakeMs, resolvedAccountBaseMs);
          }
        }
      }
      return { ok: true, connectionId: resolvedConnectionId, baseMs: resolvedAccountBaseMs };
    }

    // ===== Lane 1 (High Priority): List Lane =====
    for (const row of dueRes.rows) {
      if (pools.browser >= cfg.browserConcurrency && pools.http >= cfg.httpConcurrency) break;

      const sourceId = String(row.source_id);
      if (isKnownStreamSource(sourceId)) continue;
      const group = row.schedule_group ? String(row.schedule_group).trim() : '';
      if (group && launchedListGroups.has(group)) continue;

      const poolKind: 'http' | 'browser' = isBrowserSource(row) ? 'browser' : 'http';
      if (poolKind === 'browser' && pools.browser >= cfg.browserConcurrency) continue;
      if (poolKind === 'http' && pools.http >= cfg.httpConcurrency) continue;

      const acc = await tryReserveAccountForRow(row, 'list');
      if (!acc.ok) continue;

      const slotKey = `list:${sourceId}`;
      st.runningSources.set(slotKey, poolKind);
      if (poolKind === 'browser') pools.browser += 1;
      else pools.http += 1;
      launched.push(slotKey);

      const jitter = 0.9 + Math.random() * 0.2;
      if (group) {
        launchedListGroups.add(group);
        const gs = getOrCreateGroup(st, group);
        const baseMs = topo.groupBaseMs.get(group)?.baseMs ?? 5000;
        gs.lastBaseSpacingMs = baseMs;
        gs.lastLaunchAt = now;
        const spacingMs = Math.round(baseMs * gs.paceMultiplier * jitter);
        gs.listSpacingUntil = now + spacingMs;
        earliestWakeMs = Math.min(earliestWakeMs, spacingMs);
      }

      const activeConnId = acc.connectionId;
      void run_source(ctx, {
        sourceId,
        trigger: 'cron',
        ...(activeConnId ? { connectionId: activeConnId } : {}),
      })
        .catch((err) => ctx.log(`source ${sourceId} failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          st.runningSources.delete(slotKey);
          if (activeConnId) st.runningAccounts.delete(activeConnId);
          scheduleWakeup(ctx, 250);
        });
    }

    // ===== Lane 2 (Elastic Lower Priority): Auto-Enrich Lane =====
    // Independent from List polling gaps; shares ONLY anti-bot cooldown, runningAccounts, and slot reservations.
    if (cfg.autoEnrichEnabled) {
      const maxEnrichBrowser = Math.max(1, cfg.browserConcurrency - 1);
      const maxEnrichHttp = Math.max(1, cfg.httpConcurrency - 1);
      if (pools.browser < maxEnrichBrowser || pools.http < maxEnrichHttp) {
        const enrichRes = await ctx.db.query(
          `SELECT s.source_id, s.schedule_group, s.adapter_id, s.browser_provider,
                  s.allow_anonymous, s.auth_mode, s.auth_site_key, s.auth_connection_id,
                  st.last_status, st.last_error_kind,
                  (SELECT max(COALESCE(i.published_at, i.first_seen_at))
                   FROM ingest_items i
                   WHERE i.source_id = s.source_id AND i.deleted_at IS NULL AND i.enrich_status = 'listed') AS newest_listed_at
           FROM ingest_sources s
           LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
           WHERE s.enabled = true
             AND s.type <> 'push'
             AND COALESCE(s.config_json->>'autoEnrich', 'true') <> 'false'
             AND NOT (s.source_id::text = ANY($1::text[]))
             AND (s.schedule_group IS NULL OR s.schedule_group = '' OR NOT (s.schedule_group = ANY($2::text[])))
             AND EXISTS (
               SELECT 1 FROM ingest_items i
               WHERE i.source_id = s.source_id AND i.deleted_at IS NULL AND i.enrich_status = 'listed'
             )
           ORDER BY CASE WHEN s.auth_mode = 'pinned' THEN 0 ELSE 1 END ASC, newest_listed_at DESC NULLS LAST`,
          [runningEnrichIds, enrichBlockedGroups],
          100,
        );

        for (const row of enrichRes.rows) {
          if (pools.browser >= maxEnrichBrowser && pools.http >= maxEnrichHttp) break;

          const sourceId = String(row.source_id);
          const group = row.schedule_group ? String(row.schedule_group).trim() : '';
          if (group && launchedEnrichGroups.has(group)) continue;

          const poolKind: 'http' | 'browser' = isBrowserSource(row) ? 'browser' : 'http';
          if (poolKind === 'browser' && pools.browser >= maxEnrichBrowser) continue;
          if (poolKind === 'http' && pools.http >= maxEnrichHttp) continue;

          const acc = await tryReserveAccountForRow(row, 'enrich');
          if (!acc.ok) continue;

          const slotKey = `enrich:${sourceId}`;
          st.runningSources.set(slotKey, poolKind);
          if (poolKind === 'browser') pools.browser += 1;
          else pools.http += 1;
          launched.push(slotKey);

          if (group) {
            launchedEnrichGroups.add(group);
            const gs = getOrCreateGroup(st, group);
            gs.lastLaunchAt = now;
            const enrichSpaceMs = Math.max(
              poolKind === 'browser' ? cfg.enrichDelayMsBrowser : cfg.enrichDelayMsHttp,
              1000,
            );
            const spacingMs = Math.round(enrichSpaceMs * gs.paceMultiplier * (0.9 + Math.random() * 0.2));
            gs.enrichSpacingUntil = Math.max(gs.enrichSpacingUntil, now + spacingMs);
            earliestWakeMs = Math.min(earliestWakeMs, spacingMs);
          }

          const activeConnId = acc.connectionId;
          void enrich_pending(ctx, {
            sourceId,
            trigger: 'cron',
            order: 'newest',
            ...(activeConnId ? { connectionId: activeConnId } : {}),
          })
            .catch((err) => ctx.log(`enrich_pending ${sourceId} failed: ${err instanceof Error ? err.message : String(err)}`))
            .finally(() => {
              st.runningSources.delete(slotKey);
              if (activeConnId) st.runningAccounts.delete(activeConnId);
              scheduleWakeup(ctx, 500);
            });
        }
      }
    }

    if (hasPendingCooldown || antiBotCoolingGroups.length > 0 || launched.length > 0) {
      scheduleWakeup(ctx, earliestWakeMs);
    }
    return { checked: dueRes.rows.length, launched };
  } finally {
    st.dispatching = false;
  }
}

export async function getSchedulerStatus(ctx: AppContext) {
  const st = getState();
  const cfg = await loadSchedulerConfig(ctx);
  const pools = countPools(st);
  const now = Date.now();
  const topo = await computeTwoDimensionalTopology(ctx);

  const groups = [...topo.groupBaseMs.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .map(([group, info]) => {
      const baseSpacingSec = Number((info.baseMs / 1000).toFixed(1));
      const gs = st.groups.get(group);
      const effectiveUntil = gs ? Math.max(gs.antiBotCooldownUntil, gs.listSpacingUntil) : 0;
      const remainingCooldownSec = effectiveUntil > now ? Math.ceil((effectiveUntil - now) / 1000) : 0;
      const isAntiBotCooling = Boolean(gs && gs.antiBotCooldownUntil > now);
      const status = isAntiBotCooling
        ? 'cooling'
        : (gs && gs.paceMultiplier > 1 ? 'throttled' : 'normal');
      return {
        group,
        sourceCount: info.count,
        baseSpacingSec,
        paceMultiplier: gs?.paceMultiplier ?? 1,
        hardBlockStreak: gs?.hardBlockStreak ?? 0,
        remainingCooldownSec,
        status,
        lastErrorKind: gs?.lastErrorKind ?? null,
        lastErrorMessage: gs?.lastErrorMessage ?? null,
      };
    });

  const accounts = [...topo.accountPlans.values()]
    .filter((p) => p.pinnedCount > 0 || p.poolSourceCount > 0)
    .sort((a, b) => a.siteKey.localeCompare(b.siteKey) || b.totalRatePerSec - a.totalRatePerSec)
    .map((p) => {
      const remainingCooldownSec = p.remainingCooldownSec;
      const isErrorCooling = p.lastOutcomeKind && p.lastOutcomeKind !== 'ok' && remainingCooldownSec > 0;
      const status = p.status !== 'valid'
        ? p.status
        : (isErrorCooling ? 'cooling' : (p.paceMultiplier > 1 ? 'throttled' : 'normal'));
      return {
        connectionId: p.connectionId,
        siteKey: p.siteKey,
        siteName: p.siteName,
        identity: p.identity,
        accountStatus: p.status,
        pinnedCount: p.pinnedCount,
        poolSourceCount: p.poolSourceCount,
        pinnedRatePerHour: Number((p.pinnedRatePerSec * 3600).toFixed(2)),
        poolShareRatePerHour: Number((p.poolShareRatePerSec * 3600).toFixed(2)),
        totalRatePerHour: Number((p.totalRatePerSec * 3600).toFixed(2)),
        baseSpacingSec: p.baseSpacingMs > 0 ? Number((p.baseSpacingMs / 1000).toFixed(1)) : 0,
        paceMultiplier: p.paceMultiplier,
        remainingCooldownSec,
        totalRuns: p.totalAcquires,
        status,
        lastErrorKind: p.lastOutcomeKind,
        lastErrorMessage: p.lastOutcomeMessage,
      };
    });

  const sitePools = [...topo.sitePoolStats.values()].filter(
    (s) => s.poolSourceCount > 0 || s.pinnedSourceCount > 0,
  );

  return {
    config: cfg,
    pools: {
      httpActive: pools.http,
      httpMax: cfg.httpConcurrency,
      browserActive: pools.browser,
      browserMax: cfg.browserConcurrency,
    },
    streams: listAllStreamStatuses(),
    sitePools,
    accounts,
    groups,
  };
}

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

export async function pruneStaleRuns(ctx: AppContext, force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  await ctx.db.exec(
    `DELETE FROM ingest_runs
     WHERE started_at < clock_timestamp() - interval '7 days'
        OR run_id IN (
          SELECT run_id FROM (
            SELECT run_id, row_number() OVER (PARTITION BY source_id ORDER BY started_at DESC) AS rn
            FROM ingest_runs
          ) ranked WHERE ranked.rn > 50
        )`,
    [],
  );
}

export default async function tick(ctx: AppContext) {
  await pruneStaleRuns(ctx, false).catch(() => {});
  return dispatch(ctx);
}

