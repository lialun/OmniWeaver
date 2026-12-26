import { randomUUID } from 'node:crypto';
import { probeWithCredentials } from '@omniweaver/apps/browser';
import type { Json, AppContext, RecordHandle } from '@omniweaver/sdk';
import {
  buildCanonicalCookiePayload,
  cookieMatchesTargetDomains,
  extractCookieHeader,
  isTransientError,
  mergeCookieCredentials,
  parseCookieMap,
  type DriverRefreshResult,
  type DriverVerifyResult,
} from './cookies.ts';
import { cancelQrLoginJob, runDeclarativeQrLogin, type CredentialFieldSpec, type QrLoginSpec } from './qr_login.ts';
import { dispatchWebLoginInteract, runInteractiveWebLogin, type WebLoginInteractInput, type WebLoginSpec } from './web_login.ts';

export * from './cookies.ts';
export { cancelQrLoginJob, runDeclarativeQrLogin, type CredentialFieldSpec, type QrLoginSpec };
export type { WebLoginInteractInput, WebLoginSpec };

export type AccountAuthMode = 'anonymous' | 'pool' | 'pinned';
export type SessionOutcomeKind = 'ok' | 'auth_error' | 'rate_limit' | 'hard_block';

export interface SitePacingPolicy {
  minSpacingMs: number;
  maxConcurrency: number;
  rateLimitCooldownSeconds: number;
  antibotCooldownMinutes: number;
}

export interface AccountLeaseRuntimeState {
  paceMultiplier: number;
  cooldownUntil: number;
  rateLimitStreak: number;
  hardBlockStreak: number;
  lastOutcomeKind: SessionOutcomeKind | null;
  lastOutcomeMessage: string | null;
  lastAcquiredAt: number | null;
  lastBaseSpacingMs: number;
  totalAcquires: number;
  lastCaller: string | null;
}

type SiteRow = {
  site_key: string;
  name: string;
  description: string;
  driver_code: string;
  login_methods: string[];
  site_config: Record<string, Json>;
};

type ConnRow = {
  connection_id: string;
  site_key: string;
  remark: string;
  identity_label: string | null;
  method: string | null;
  secret_name: string;
  config_json: Record<string, Json>;
  status: string;
  last_verified_at: string | null;
  last_error: string | null;
};

type RefreshOutcome = {
  connectionId: string;
  siteKey: string;
  refreshed: boolean;
  supported: boolean;
  transient?: boolean;
  cached?: boolean;
  recoveredFromNonValid?: boolean;
  identityLabel?: string | null;
  error: string | null;
};

type RefreshSharedState = {
  inFlight: Map<string, Promise<RefreshOutcome>>;
  recentOkAt: Map<string, { at: number; identityLabel: string | null }>;
};

const REFRESH_STATE_KEY = '__omniweaver_accounts_refresh_state__';
const LEASE_POOL_STATE_KEY = '__omniweaver_accounts_lease_pool_v1__';
const RECENT_DEDUP_MS = 15_000;

function getRefreshState(): RefreshSharedState {
  const g = globalThis as Record<string, unknown>;
  if (!g[REFRESH_STATE_KEY]) {
    g[REFRESH_STATE_KEY] = {
      inFlight: new Map<string, Promise<RefreshOutcome>>(),
      recentOkAt: new Map<string, { at: number; identityLabel: string | null }>(),
    } satisfies RefreshSharedState;
  }
  return g[REFRESH_STATE_KEY] as RefreshSharedState;
}

function getLeasePoolMap(): Map<string, AccountLeaseRuntimeState> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[LEASE_POOL_STATE_KEY] instanceof Map)) {
    g[LEASE_POOL_STATE_KEY] = new Map<string, AccountLeaseRuntimeState>();
  }
  return g[LEASE_POOL_STATE_KEY] as Map<string, AccountLeaseRuntimeState>;
}

function getOrCreateLeaseState(connectionId: string): AccountLeaseRuntimeState {
  const map = getLeasePoolMap();
  let st = map.get(connectionId);
  if (!st) {
    st = {
      paceMultiplier: 1,
      cooldownUntil: 0,
      rateLimitStreak: 0,
      hardBlockStreak: 0,
      lastOutcomeKind: null,
      lastOutcomeMessage: null,
      lastAcquiredAt: null,
      lastBaseSpacingMs: 0,
      totalAcquires: 0,
      lastCaller: null,
    };
    map.set(connectionId, st);
  }
  return st;
}

function clearAuthBlockOnLease(connectionId: string): void {
  const st = getLeasePoolMap().get(connectionId);
  if (!st) return;
  if (st.lastOutcomeKind === 'auth_error') {
    st.cooldownUntil = 0;
    st.lastOutcomeKind = null;
    st.lastOutcomeMessage = null;
  }
}

export function resolveSitePacing(siteConfig: unknown): SitePacingPolicy {
  const cfg = siteConfig && typeof siteConfig === 'object' && !Array.isArray(siteConfig)
    ? (siteConfig as Record<string, unknown>)
    : {};
  const raw = cfg.pacing && typeof cfg.pacing === 'object' && !Array.isArray(cfg.pacing)
    ? (cfg.pacing as Record<string, unknown>)
    : {};
  return {
    minSpacingMs: Math.min(3600_000, Math.max(0, Math.trunc(Number(raw.minSpacingMs ?? 0) || 0))),
    maxConcurrency: Math.min(64, Math.max(1, Math.trunc(Number(raw.maxConcurrency ?? 4) || 4))),
    rateLimitCooldownSeconds: Math.min(3600, Math.max(5, Math.trunc(Number(raw.rateLimitCooldownSeconds ?? 30) || 30))),
    antibotCooldownMinutes: Math.min(240, Math.max(1, Math.trunc(Number(raw.antibotCooldownMinutes ?? 15) || 15))),
  };
}

function secretKeyFor(connectionId: string): string {
  const safe = connectionId.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 50);
  return `accounts_${safe}`;
}

async function loadConnAndSite(ctx: AppContext, connectionId: string): Promise<{ conn: ConnRow; site: SiteRow }> {
  const cRes = await ctx.db.query('SELECT * FROM account_connections WHERE connection_id=$1', [connectionId], 1);
  if (!cRes.rows[0]) throw new Error(`账号连接不存在: ${connectionId}`);
  const conn = cRes.rows[0] as unknown as ConnRow;
  const sRes = await ctx.db.query('SELECT site_key, name, description, driver_code, login_methods, site_config FROM account_sites WHERE site_key=$1', [conn.site_key], 1);
  if (!sRes.rows[0]) throw new Error(`站点未注册: ${conn.site_key}`);
  return { conn, site: sRes.rows[0] as unknown as SiteRow };
}

async function siteDriverExports(ctx: AppContext, site: SiteRow): Promise<string[]> {
  if (!site.driver_code?.trim()) return [];
  return ctx.runtime.exports(site.driver_code, { cacheKey: `site_${site.site_key}` });
}

async function invokeSiteDriver<T>(ctx: AppContext, site: SiteRow, exportName: string, payload: Record<string, Json>): Promise<T> {
  if (!site.driver_code?.trim()) {
    throw new Error(`站点 ${site.site_key} 缺少登录驱动代码 (driver_code)`);
  }
  return ctx.runtime.run<T>(site.driver_code, payload, {
    cacheKey: `site_${site.site_key}`,
    exportName,
    recordId: `accounts:site:${site.site_key}`,
    appId: 'system',
  });
}

async function loadRawCredentials(ctx: AppContext, secretName: string): Promise<Record<string, Json>> {
  const raw = await ctx.secrets.get(secretName);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, Json>;
  } catch {
    return {};
  }
}

export async function list_sites(ctx: AppContext) {
  const [res, deps] = await Promise.all([
    ctx.db.query(
      'SELECT site_key, name, description, login_methods, site_config, length(driver_code)::int AS driver_code_chars, updated_at FROM account_sites ORDER BY site_key',
      [],
      200,
    ),
    ctx.graph.dependents({ includeOwnedRecords: true }).catch(() => []),
  ]);
  const consumersBySite = new Map<string, Array<{ fromKind: string; fromId: string; recordType: string | null; title: string }>>();
  for (const d of deps) {
    if (d.targetKind !== 'record' || !d.targetId.startsWith('accounts:site:')) continue;
    const sk = d.targetId.slice('accounts:site:'.length);
    const list = consumersBySite.get(sk) ?? [];
    if (!list.some((x) => x.fromId === d.fromId)) {
      list.push({
        fromKind: d.fromKind,
        fromId: d.fromId,
        recordType: d.recordType ?? null,
        title: d.title || d.fromId,
      });
    }
    consumersBySite.set(sk, list);
  }
  const items = res.rows.map((r) => {
    const sk = String(r.site_key || '');
    const consumers = consumersBySite.get(sk) ?? [];
    return { ...r, consumers, consumerCount: consumers.length };
  });
  return { items };
}

export async function get_site(ctx: AppContext, input: { siteKey: string }) {
  const res = await ctx.db.query(
    'SELECT site_key, name, description, driver_code, login_methods, site_config, updated_at FROM account_sites WHERE site_key=$1',
    [input.siteKey],
    1,
  );
  if (!res.rows[0]) throw new Error(`站点未注册: ${input.siteKey}`);
  const site = res.rows[0] as unknown as SiteRow & { updated_at: string };
  const exports = await siteDriverExports(ctx, site).catch((): string[] => []);
  return { ...site, exports };
}

export async function register_site(
  ctx: AppContext,
  input: {
    siteKey: string;
    name: string;
    description?: string;
    driverCode?: string;
    loginMethods?: string[];
    siteConfig?: Record<string, Json>;
  },
) {
  const exRes = await ctx.db.query('SELECT driver_code, login_methods FROM account_sites WHERE site_key=$1', [input.siteKey], 1);
  const finalCode = input.driverCode !== undefined
    ? input.driverCode.trim()
    : String(exRes.rows[0]?.driver_code ?? '').trim();
  if (!finalCode) {
    throw new Error('SITE_DRIVER_REQUIRED: 注册新站点必须提供 driverCode（导出 verify、可选 refresh / qr_login 的 TypeScript 驱动代码）');
  }
  const checked = await ctx.runtime.check(finalCode);
  if (!checked.ok) {
    throw new Error('站点登录驱动代码类型检查失败:\n' + checked.diagnostics.join('\n'));
  }
  const exps = await ctx.runtime.exports(finalCode, { cacheKey: `check_${input.siteKey}` });
  if (!exps.includes('verify')) {
    throw new Error('SITE_DRIVER_INVALID: driverCode 必须导出 export async function verify(ctx, input)');
  }
  const existingMethods = Array.isArray(exRes.rows[0]?.login_methods) ? (exRes.rows[0].login_methods as string[]) : [];
  const methods = Array.isArray(input.loginMethods) && input.loginMethods.length
    ? input.loginMethods
    : (existingMethods.length ? existingMethods : ['token']);
  const savedRec = await ctx.records.save('site', input.siteKey, {
    row: {
      site_key: input.siteKey,
      name: input.name,
      description: input.description ?? '',
      driver_code: finalCode,
      login_methods: methods,
      site_config: input.siteConfig ?? {},
    },
    summary: `Register/update account site "${input.name}" (${input.siteKey})`,
  });
  return { ok: true, siteKey: input.siteKey, recordId: savedRec.recordId, revision: savedRec.revision, exports: exps };
}

export async function list_connections(ctx: AppContext, input: { siteKey?: string }) {
  const sql = input.siteKey
    ? `SELECT c.connection_id, c.site_key, s.name AS site_name, s.description AS site_description, s.login_methods, s.site_config,
              c.remark, c.identity_label, c.method, c.status, c.last_verified_at, c.last_error, c.updated_at
       FROM account_connections c LEFT JOIN account_sites s ON s.site_key = c.site_key
       WHERE c.site_key=$1 ORDER BY c.updated_at DESC`
    : `SELECT c.connection_id, c.site_key, s.name AS site_name, s.description AS site_description, s.login_methods, s.site_config,
              c.remark, c.identity_label, c.method, c.status, c.last_verified_at, c.last_error, c.updated_at
       FROM account_connections c LEFT JOIN account_sites s ON s.site_key = c.site_key
       ORDER BY c.site_key, c.updated_at DESC`;
  const res = await ctx.db.query(sql, input.siteKey ? [input.siteKey] : [], 200);
  return { items: res.rows };
}

export async function save_connection(
  ctx: AppContext,
  input: {
    connectionId?: string;
    siteKey: string;
    remark: string;
    method?: string;
    credentials?: Record<string, Json>;
    config?: Record<string, Json>;
    identityLabel?: string;
    status?: string;
    interactiveLogin?: boolean;
  },
) {
  const connectionId = input.connectionId?.trim() || randomUUID();
  const prevRes = input.connectionId
    ? await ctx.db.query('SELECT status, remark, identity_label FROM account_connections WHERE connection_id=$1', [connectionId], 1)
    : { rows: [] as Array<Record<string, unknown>> };
  const prevRow = prevRes.rows[0];
  const prevStatus = prevRow ? String(prevRow.status || '') : null;

  const secretName = secretKeyFor(connectionId);
  const hasCreds = Boolean(input.credentials && Object.keys(input.credentials).length > 0);
  if (hasCreds) {
    const prevCreds = input.connectionId ? await loadRawCredentials(ctx, secretName) : {};
    const incoming = input.credentials!;
    const nextCreds = ('cookie' in incoming || 'browser_cookies' in incoming)
      ? incoming
      : { ...prevCreds, ...incoming };
    await ctx.secrets.set(secretName, JSON.stringify(nextCreds));
  }
  const updateStatus = hasCreds || Boolean(input.status);
  const status = input.status || (hasCreds ? 'valid' : (prevStatus || 'needs_login'));

  await ctx.db.exec(
    `INSERT INTO account_connections(connection_id, site_key, remark, identity_label, method, secret_name, config_json, status, last_verified_at, last_error, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,CASE WHEN $8='valid' THEN clock_timestamp() ELSE NULL END,NULL,clock_timestamp())
     ON CONFLICT (connection_id) DO UPDATE SET
       remark=EXCLUDED.remark,
       identity_label=COALESCE(EXCLUDED.identity_label, account_connections.identity_label),
       method=COALESCE(EXCLUDED.method, account_connections.method),
       config_json=CASE WHEN $9 THEN EXCLUDED.config_json ELSE account_connections.config_json END,
       status=CASE WHEN $10 THEN EXCLUDED.status ELSE account_connections.status END,
       last_verified_at=CASE WHEN $10 AND EXCLUDED.status='valid' THEN clock_timestamp() ELSE account_connections.last_verified_at END,
       last_error=CASE WHEN $10 AND EXCLUDED.status='valid' THEN NULL ELSE account_connections.last_error END,
       updated_at=clock_timestamp()`,
    [
      connectionId,
      input.siteKey,
      input.remark,
      input.identityLabel ?? null,
      input.method ?? null,
      secretName,
      JSON.stringify(input.config ?? {}),
      status,
      input.config !== undefined,
      updateStatus,
    ],
  );

  if (status === 'valid' && updateStatus) {
    clearAuthBlockOnLease(connectionId);
    if (prevStatus !== 'valid' || input.interactiveLogin) {
      await ctx.events.publish('accounts.connection.available', {
        connectionId,
        siteKey: input.siteKey,
        previousStatus: prevStatus,
        status: 'valid',
        identityLabel: input.identityLabel ?? (prevRow?.identity_label ? String(prevRow.identity_label) : null),
      });
    } else {
      await ctx.events.publish('accounts.connection.profile_updated', {
        connectionId,
        siteKey: input.siteKey,
        status: 'valid',
        remark: input.remark,
        identityLabel: input.identityLabel ?? (prevRow?.identity_label ? String(prevRow.identity_label) : null),
      });
    }
  } else if (prevRow) {
    await ctx.events.publish('accounts.connection.profile_updated', {
      connectionId,
      siteKey: input.siteKey,
      status,
      remark: input.remark,
      identityLabel: input.identityLabel ?? (prevRow?.identity_label ? String(prevRow.identity_label) : null),
    });
  }

  return { ok: true, connectionId, siteKey: input.siteKey, status };
}

export async function delete_connection(ctx: AppContext, input: { connectionId: string }) {
  const res = await ctx.db.query('SELECT site_key, secret_name FROM account_connections WHERE connection_id=$1', [input.connectionId], 1);
  const siteKey = res.rows[0]?.site_key ? String(res.rows[0].site_key) : null;
  if (res.rows[0]?.secret_name) {
    await ctx.secrets.delete(String(res.rows[0].secret_name));
  }
  getLeasePoolMap().delete(input.connectionId);
  getRefreshState().recentOkAt.delete(input.connectionId);
  await ctx.db.exec('DELETE FROM account_connections WHERE connection_id=$1', [input.connectionId]);
  if (siteKey) {
    await ctx.events.publish('accounts.connection.deleted', {
      connectionId: input.connectionId,
      siteKey,
    });
  }
  return { deleted: true, connectionId: input.connectionId };
}

export async function get_credentials(ctx: AppContext, input: { connectionId: string }) {
  const { conn } = await loadConnAndSite(ctx, input.connectionId);
  const credentials = await loadRawCredentials(ctx, conn.secret_name);
  return {
    connectionId: conn.connection_id,
    siteKey: conn.site_key,
    status: conn.status,
    credentials,
    config: conn.config_json ?? {},
  };
}

export async function absorb_cookies(
  ctx: AppContext,
  input: { connectionId: string; setCookies: string[] },
) {
  if (!Array.isArray(input.setCookies) || input.setCookies.length === 0) {
    return { absorbed: false, updatedKeys: [] };
  }
  const { conn } = await loadConnAndSite(ctx, input.connectionId);
  const credentials = await loadRawCredentials(ctx, conn.secret_name);
  const merged = mergeCookieCredentials(credentials, input.setCookies);
  if (!merged.changed) {
    return { absorbed: false, updatedKeys: [] };
  }
  await ctx.secrets.set(conn.secret_name, JSON.stringify(merged.credentials));
  await ctx.db.exec('UPDATE account_connections SET updated_at=clock_timestamp() WHERE connection_id=$1', [conn.connection_id]);
  return { absorbed: true, updatedKeys: merged.updatedKeys };
}

export async function verify(ctx: AppContext, input: { connectionId: string }) {
  const { conn, site } = await loadConnAndSite(ctx, input.connectionId);
  const prevStatus = conn.status;
  const credentials = await loadRawCredentials(ctx, conn.secret_name);
  let result: DriverVerifyResult;
  try {
    result = await invokeSiteDriver<DriverVerifyResult>(ctx, site, 'verify', {
      credentials,
      siteConfig: site.site_config ?? {},
      connectionConfig: conn.config_json ?? {},
    });
  } catch (err) {
    if (isTransientError(err)) {
      return {
        connectionId: conn.connection_id,
        siteKey: conn.site_key,
        valid: conn.status === 'valid',
        transient: true,
        status: conn.status,
        identityLabel: conn.identity_label,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  }

  if (!result.valid && result.transient) {
    return {
      connectionId: conn.connection_id,
      siteKey: conn.site_key,
      valid: conn.status === 'valid',
      transient: true,
      status: conn.status,
      identityLabel: conn.identity_label,
      error: result.error ?? '上游临时不可用',
    };
  }

  if (result.valid && result.credentials && Object.keys(result.credentials).length > 0) {
    await ctx.secrets.set(conn.secret_name, JSON.stringify(result.credentials));
  }
  const isPendingInteractive = !result.valid && Boolean(result.pendingInteractiveAuth);
  const nextStatus = result.valid ? 'valid' : (isPendingInteractive ? 'needs_login' : 'expired');
  const dbErrorMsg = result.valid
    ? null
    : (result.error ?? (isPendingInteractive ? '前置密钥已配置，请继续完成交互式授权' : '校验未通过'));
  const nextIdent = result.identityLabel ?? conn.identity_label ?? null;

  await ctx.db.exec(
    `UPDATE account_connections
     SET status=$2,
         identity_label=COALESCE($3, identity_label),
         last_verified_at=CASE WHEN $2='valid' THEN clock_timestamp() ELSE last_verified_at END,
         last_error=$4,
         updated_at=clock_timestamp()
     WHERE connection_id=$1`,
    [conn.connection_id, nextStatus, result.identityLabel ?? null, dbErrorMsg],
  );

  // Strict Edge-Triggered Events: routine verification of an already-valid connection does NOT wake consumers!
  if (result.valid) {
    clearAuthBlockOnLease(conn.connection_id);
    if (prevStatus !== 'valid') {
      await ctx.events.publish('accounts.connection.available', {
        connectionId: conn.connection_id,
        siteKey: conn.site_key,
        previousStatus: prevStatus,
        status: 'valid',
        identityLabel: nextIdent,
      });
    } else if (result.identityLabel && result.identityLabel !== conn.identity_label) {
      await ctx.events.publish('accounts.connection.profile_updated', {
        connectionId: conn.connection_id,
        siteKey: conn.site_key,
        status: 'valid',
        identityLabel: nextIdent,
      });
    }
  } else if (nextStatus === 'expired' && prevStatus !== 'expired') {
    getRefreshState().recentOkAt.delete(conn.connection_id);
    await ctx.events.publish('accounts.connection.expired', {
      connectionId: conn.connection_id,
      siteKey: conn.site_key,
      error: dbErrorMsg,
    });
  }

  return {
    connectionId: conn.connection_id,
    siteKey: conn.site_key,
    valid: Boolean(result.valid),
    ...(isPendingInteractive ? { pendingInteractiveAuth: true } : {}),
    status: nextStatus,
    identityLabel: nextIdent,
    error: result.error ?? null,
  };
}

export async function refresh(
  ctx: AppContext,
  input: { connectionId: string; force?: boolean },
): Promise<RefreshOutcome> {
  const connectionId = String(input.connectionId || '').trim();
  if (!connectionId) throw new Error('缺少 connectionId');

  const state = getRefreshState();

  if (!input.force) {
    const recent = state.recentOkAt.get(connectionId);
    if (recent && Date.now() - recent.at < RECENT_DEDUP_MS) {
      const { conn } = await loadConnAndSite(ctx, connectionId);
      return {
        connectionId,
        siteKey: conn.site_key,
        refreshed: true,
        supported: true,
        cached: true,
        identityLabel: recent.identityLabel ?? conn.identity_label,
        error: null,
      };
    }
  }

  const existing = state.inFlight.get(connectionId);
  if (existing) {
    return existing;
  }

  const task = (async (): Promise<RefreshOutcome> => {
    const { conn, site } = await loadConnAndSite(ctx, connectionId);
    const prevStatus = conn.status;
    const credentials = await loadRawCredentials(ctx, conn.secret_name);
    if (!Object.keys(credentials).length) {
      return { connectionId, siteKey: conn.site_key, refreshed: false, supported: true, error: '尚未保存任何凭据' };
    }

    const exps = await siteDriverExports(ctx, site).catch((): string[] => []);
    if (!exps.includes('refresh')) {
      return { connectionId, siteKey: conn.site_key, refreshed: false, supported: false, error: null };
    }
    let result: DriverRefreshResult;
    try {
      result = await invokeSiteDriver<DriverRefreshResult>(ctx, site, 'refresh', {
        credentials,
        siteConfig: site.site_config ?? {},
        connectionConfig: conn.config_json ?? {},
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isTransientError(err)) {
        return { connectionId, siteKey: conn.site_key, refreshed: false, supported: true, transient: true, error: msg };
      }
      return { connectionId, siteKey: conn.site_key, refreshed: false, supported: true, error: msg };
    }

    if (result.refreshed) {
      if (result.credentials && Object.keys(result.credentials).length > 0) {
        await ctx.secrets.set(conn.secret_name, JSON.stringify(result.credentials));
      }
      const ident = result.identityLabel ?? conn.identity_label ?? null;
      await ctx.db.exec(
        `UPDATE account_connections
         SET status='valid',
             identity_label=COALESCE($2, identity_label),
             last_verified_at=clock_timestamp(),
             last_error=NULL,
             updated_at=clock_timestamp()
         WHERE connection_id=$1`,
        [conn.connection_id, ident],
      );
      state.recentOkAt.set(connectionId, { at: Date.now(), identityLabel: ident });
      clearAuthBlockOnLease(connectionId);

      // Routine silent keepalive on an already-valid session MUST NOT broadcast availability events!
      const recovered = prevStatus !== 'valid';
      if (recovered) {
        await ctx.events.publish('accounts.connection.available', {
          connectionId: conn.connection_id,
          siteKey: conn.site_key,
          previousStatus: prevStatus,
          status: 'valid',
          identityLabel: ident,
        });
      }
      return {
        connectionId: conn.connection_id,
        siteKey: conn.site_key,
        refreshed: true,
        supported: true,
        recoveredFromNonValid: recovered,
        identityLabel: ident,
        error: null,
      };
    }

    if (result.transient) {
      return {
        connectionId: conn.connection_id,
        siteKey: conn.site_key,
        refreshed: false,
        supported: true,
        transient: true,
        error: result.error ?? '续签遇到临时网络异常',
      };
    }

    if (result.invalid) {
      const errMsg = (result.error || '刷新凭据已失效，请重新登录').slice(0, 300);
      await ctx.db.exec(
        `UPDATE account_connections SET status='expired', last_error=$2, updated_at=clock_timestamp() WHERE connection_id=$1`,
        [conn.connection_id, errMsg],
      );
      state.recentOkAt.delete(conn.connection_id);
      if (prevStatus !== 'expired') {
        await ctx.events.publish('accounts.connection.expired', {
          connectionId: conn.connection_id,
          siteKey: conn.site_key,
          error: errMsg,
        });
      }
    }

    return {
      connectionId: conn.connection_id,
      siteKey: conn.site_key,
      refreshed: false,
      supported: true,
      error: result.error ?? null,
    };
  })();

  state.inFlight.set(connectionId, task);
  try {
    return await task;
  } finally {
    state.inFlight.delete(connectionId);
  }
}

export async function start_qr_login(ctx: AppContext, input: { connectionId: string; jobId: string }) {
  const { conn, site } = await loadConnAndSite(ctx, input.connectionId);
  const prevStatus = conn.status;
  const rawQrSpec = site.site_config && typeof site.site_config === 'object'
    ? (site.site_config as Record<string, unknown>).qrLogin
    : null;

  let result: { ok: boolean; cancelled?: boolean; credentials?: Record<string, Json>; identityLabel?: string; error?: string };
  if (rawQrSpec && typeof rawQrSpec === 'object') {
    result = await runDeclarativeQrLogin(ctx, {
      jobId: input.jobId,
      siteName: site.name,
      spec: rawQrSpec as unknown as QrLoginSpec,
      verifyCandidate: async (candidateCreds) => {
        try {
          const v = await invokeSiteDriver<DriverVerifyResult>(ctx, site, 'verify', {
            credentials: candidateCreds,
            siteConfig: site.site_config ?? {},
            connectionConfig: conn.config_json ?? {},
          });
          return { valid: Boolean(v.valid), identityLabel: v.identityLabel, credentials: v.credentials, error: v.error };
        } catch (err) {
          return { valid: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    });
  } else {
    const existingCreds = await loadRawCredentials(ctx, conn.secret_name);
    result = await invokeSiteDriver<{ ok: boolean; cancelled?: boolean; credentials?: Record<string, Json>; identityLabel?: string; error?: string }>(
      ctx,
      site,
      'qr_login',
      {
        jobId: input.jobId,
        credentials: existingCreds,
        siteConfig: site.site_config ?? {},
        connectionConfig: conn.config_json ?? {},
      },
    );
    if (result.ok && result.credentials) {
      result.credentials = { ...existingCreds, ...result.credentials };
    }
  }

  if (result.cancelled) {
    return { ok: false, cancelled: true };
  }

  if (result.ok && result.credentials) {
    await ctx.secrets.set(conn.secret_name, JSON.stringify(result.credentials));
    await ctx.db.exec(
      `UPDATE account_connections SET status='valid', method='qr', identity_label=COALESCE($2, identity_label), last_verified_at=clock_timestamp(), last_error=NULL, updated_at=clock_timestamp() WHERE connection_id=$1`,
      [conn.connection_id, result.identityLabel ?? null],
    );
    clearAuthBlockOnLease(conn.connection_id);
    await ctx.events.publish(`accounts.qr.${input.jobId}`, { type: 'done', ok: true, identityLabel: result.identityLabel ?? null });
    await ctx.events.publish('accounts.connection.available', {
      connectionId: conn.connection_id,
      siteKey: conn.site_key,
      previousStatus: prevStatus,
      status: 'valid',
      identityLabel: result.identityLabel ?? conn.identity_label ?? null,
    });
  } else {
    await ctx.events.publish(`accounts.qr.${input.jobId}`, { type: 'done', ok: false, error: result.error ?? '扫码未完成' });
  }
  return result;
}

export async function login_interact(
  ctx: AppContext,
  input: { jobId: string; command: string },
) {
  const jobId = String(input.jobId || '').trim();
  const command = String(input.command || '').trim();
  if (!jobId || !command) throw new Error('缺少 jobId 或 command');
  if (command === 'cancel') {
    cancelQrLoginJob(jobId);
  }
  await ctx.events.publish(`accounts.qr.cmd.${jobId}`, { command });
  return { ok: true, jobId, command };
}

export async function run_keepalive(ctx: AppContext, input?: { force?: boolean }) {
  const force = Boolean(input?.force);
  const res = await ctx.db.query(
    'SELECT c.connection_id, c.site_key, c.status, c.last_verified_at, s.site_config FROM account_connections c JOIN account_sites s ON s.site_key = c.site_key WHERE c.status IN ($1, $2) ORDER BY c.updated_at ASC',
    ['valid', 'expired'],
    200,
  );
  const now = Date.now();
  const checked: Array<{ connectionId: string; siteKey: string; refreshed: boolean; recovered?: boolean; transient?: boolean; error: string | null }> = [];
  for (const raw of res.rows) {
    const row = raw as unknown as { connection_id: string; site_key: string; status: string; last_verified_at: string | null; site_config: Record<string, Json> | null };
    const cfg = (row.site_config && typeof row.site_config === 'object') ? row.site_config : {};
    const intervalMin = Number(cfg.keepaliveIntervalMinutes ?? 0);
    const sessionKind = String(cfg.sessionKind ?? '');
    if (!intervalMin || intervalMin <= 0) continue;
    if (row.status === 'expired') {
      if (sessionKind !== 'refresh_token' || !row.last_verified_at) continue;
    }
    if (!force && row.status === 'valid' && row.last_verified_at) {
      const ageMin = (now - new Date(row.last_verified_at).getTime()) / 60_000;
      if (ageMin < intervalMin) continue;
    }
    const out = await refresh(ctx, { connectionId: row.connection_id, force });
    if (!out.supported) continue;
    checked.push({
      connectionId: row.connection_id,
      siteKey: row.site_key,
      refreshed: out.refreshed,
      ...(out.recoveredFromNonValid ? { recovered: true } : {}),
      ...(out.transient ? { transient: true } : {}),
      error: out.error,
    });
  }
  return { ok: true, checkedCount: checked.length, items: checked };
}

export async function start_web_login(ctx: AppContext, input: { connectionId: string; jobId: string }) {
  const { conn, site } = await loadConnAndSite(ctx, input.connectionId);
  const prevStatus = conn.status;
  const rawWeb = site.site_config && typeof site.site_config === 'object' ? (site.site_config as Record<string, unknown>).webLogin : null;
  if (!rawWeb || typeof rawWeb !== 'object') {
    const msg = `站点「${site.name}」未配置在线网页登录参数 (siteConfig.webLogin)`;
    await ctx.events.publish(`accounts.web.${input.jobId}`, { type: 'done', ok: false, error: msg });
    return { ok: false, error: msg };
  }
  const spec = rawWeb as unknown as WebLoginSpec;
  const result = await runInteractiveWebLogin(ctx, {
    jobId: input.jobId,
    siteName: site.name,
    spec,
    verifyCandidate: async (candidateCreds) => {
      try {
        const v = await invokeSiteDriver<DriverVerifyResult>(ctx, site, 'verify', {
          credentials: candidateCreds,
          siteConfig: site.site_config ?? {},
          connectionConfig: conn.config_json ?? {},
        });
        return { valid: Boolean(v.valid), identityLabel: v.identityLabel, credentials: v.credentials, error: v.error };
      } catch (err) {
        return { valid: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });

  if (result.ok && result.credentials) {
    await ctx.secrets.set(conn.secret_name, JSON.stringify(result.credentials));
    await ctx.db.exec(
      `UPDATE account_connections
       SET status='valid', method='web', identity_label=COALESCE($2, identity_label),
           last_verified_at=clock_timestamp(), last_error=NULL, updated_at=clock_timestamp()
       WHERE connection_id=$1`,
      [conn.connection_id, result.identityLabel ?? null],
    );
    clearAuthBlockOnLease(conn.connection_id);
    await ctx.events.publish(`accounts.web.${input.jobId}`, {
      type: 'done',
      ok: true,
      identityLabel: result.identityLabel ?? null,
    });
    await ctx.events.publish('accounts.connection.available', {
      connectionId: conn.connection_id,
      siteKey: conn.site_key,
      previousStatus: prevStatus,
      status: 'valid',
      identityLabel: result.identityLabel ?? conn.identity_label ?? null,
    });
  } else {
    await ctx.events.publish(`accounts.web.${input.jobId}`, {
      type: 'done',
      ok: false,
      error: result.error ?? '在线网页登录未完成',
    });
  }
  return result;
}

export async function web_login_interact(_ctx: AppContext, input: WebLoginInteractInput) {
  return dispatchWebLoginInteract(input);
}

export async function sync_browser_cookies(
  ctx: AppContext,
  input: {
    connectionId?: string;
    siteKey: string;
    remark?: string;
    cookieHeader: string;
    browserCookies?: Array<Record<string, Json>>;
    browserUserAgent?: string;
  },
) {
  const siteKey = String(input.siteKey || '').trim();
  const sRes = await ctx.db.query('SELECT site_key, name, description, driver_code, login_methods, site_config FROM account_sites WHERE site_key=$1', [siteKey], 1);
  if (!sRes.rows[0]) throw new Error(`站点未注册: ${siteKey}`);
  const site = sRes.rows[0] as unknown as SiteRow;

  const rawHeader = String(input.cookieHeader || '').trim();
  const rawBrowserCookies = Array.isArray(input.browserCookies) ? input.browserCookies : [];
  if (!rawHeader && !rawBrowserCookies.length) {
    return { ok: false, valid: false, siteKey, error: '当前浏览器尚未登录该网站' };
  }

  const scfg = site.site_config as Record<string, unknown> | undefined;
  const webDomains = (scfg?.webLogin as { cookieDomains?: string[] } | undefined)?.cookieDomains;
  const qrDomains = (scfg?.qrLogin as { cookieDomains?: string[] } | undefined)?.cookieDomains;
  const preferredDomains = Array.isArray(webDomains) ? webDomains : (Array.isArray(qrDomains) ? qrDomains : []);
  const { cookieHeader, sortedBrowserCookies } = buildCanonicalCookiePayload(rawHeader, rawBrowserCookies, preferredDomains);

  const candidateCreds: Record<string, Json> = {
    cookie: cookieHeader,
    ...(sortedBrowserCookies.length ? { browser_cookies: sortedBrowserCookies } : {}),
  };

  const diagCookieNames = [...parseCookieMap(cookieHeader).keys()];
  const diagDomains = [...new Set(sortedBrowserCookies.map((c) => String(c.domain || '')).filter(Boolean))];
  const connCfg: Record<string, Json> = {};
  if (typeof input.browserUserAgent === 'string' && input.browserUserAgent.trim()) {
    connCfg.userAgent = input.browserUserAgent.trim();
  }

  let vRes: DriverVerifyResult;
  try {
    vRes = await invokeSiteDriver<DriverVerifyResult>(ctx, site, 'verify', {
      credentials: candidateCreds,
      siteConfig: site.site_config ?? {},
      connectionConfig: connCfg,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await ctx.events.publish('accounts.sync.diagnostic', {
      siteKey,
      valid: false,
      cookieCount: diagCookieNames.length,
      cookieNames: diagCookieNames,
      cookieDomains: diagDomains,
      error: errMsg,
    }).catch(() => {});
    return {
      ok: false,
      valid: false,
      transient: isTransientError(err),
      siteKey,
      error: errMsg,
    };
  }

  if (!vRes.valid) {
    const failErr = vRes.error || '当前浏览器中的登录态未生效或已过期';
    await ctx.events.publish('accounts.sync.diagnostic', {
      siteKey,
      valid: false,
      transient: Boolean(vRes.transient),
      cookieCount: diagCookieNames.length,
      cookieNames: diagCookieNames,
      cookieDomains: diagDomains,
      error: failErr,
    }).catch(() => {});
    if (input.connectionId?.trim() && !vRes.transient) {
      await ctx.db.exec(
        'UPDATE account_connections SET last_error=$2, updated_at=clock_timestamp() WHERE connection_id=$1',
        [input.connectionId.trim(), failErr],
      ).catch(() => {});
    }
    return {
      ok: false,
      valid: false,
      transient: Boolean(vRes.transient),
      siteKey,
      error: failErr,
    };
  }

  let targetConnId = input.connectionId?.trim() || '';
  let targetRemark = input.remark?.trim() || '';
  if (!targetConnId) {
    const existing = await ctx.db.query(
      "SELECT connection_id, remark, status FROM account_connections WHERE site_key=$1 ORDER BY CASE WHEN status <> 'valid' THEN 0 ELSE 1 END ASC, updated_at DESC",
      [siteKey],
      5,
    );
    if (existing.rows[0]) {
      targetConnId = String(existing.rows[0].connection_id);
      targetRemark = targetRemark || String(existing.rows[0].remark || site.name);
    }
  }
  if (!targetRemark) targetRemark = vRes.identityLabel ? `${site.name} (${vRes.identityLabel})` : site.name;

  const finalCreds = (vRes.credentials && typeof vRes.credentials === 'object') ? vRes.credentials : candidateCreds;

  const saved = await save_connection(ctx, {
    connectionId: targetConnId || undefined,
    siteKey,
    remark: targetRemark,
    method: 'extension',
    credentials: finalCreds,
    identityLabel: vRes.identityLabel,
    status: 'valid',
    interactiveLogin: true,
  });

  return {
    ok: true,
    valid: true,
    connectionId: saved.connectionId,
    siteKey,
    identityLabel: vRes.identityLabel ?? null,
  };
}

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

function collectAllowedDomains(siteConfig: unknown, creds?: Record<string, Json>): string[] {
  const out = new Set<string>();
  const addHost = (raw: unknown) => {
    const s = String(raw || '').trim();
    if (!s) return;
    if (/^https?:\/\//i.test(s)) {
      try {
        const h = new URL(s).hostname.toLowerCase();
        if (h) out.add(h);
      } catch {
        // ignore invalid url
      }
      return;
    }
    const cleaned = s.toLowerCase().replace(/\/.*$/, '');
    if (cleaned) out.add(cleaned);
  };
  const cfg = siteConfig && typeof siteConfig === 'object' && !Array.isArray(siteConfig)
    ? (siteConfig as Record<string, unknown>)
    : {};
  const web = cfg.webLogin && typeof cfg.webLogin === 'object' && !Array.isArray(cfg.webLogin)
    ? (cfg.webLogin as Record<string, unknown>)
    : {};
  const qr = cfg.qrLogin && typeof cfg.qrLogin === 'object' && !Array.isArray(cfg.qrLogin)
    ? (cfg.qrLogin as Record<string, unknown>)
    : {};
  if (Array.isArray(web.cookieDomains)) web.cookieDomains.forEach(addHost);
  if (Array.isArray(qr.cookieDomains)) qr.cookieDomains.forEach(addHost);
  addHost(web.homeUrl);
  addHost(web.loginUrl);
  addHost(qr.url);
  if (creds && Array.isArray(creds.browser_cookies)) {
    for (const item of creds.browser_cookies) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        addHost((item as Record<string, unknown>).domain);
      }
    }
  }
  return [...out];
}

function collectSecretValues(creds: Record<string, Json>): string[] {
  const vals = new Set<string>();
  const addVal = (v: unknown) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (s.length >= 6) vals.add(s);
  };
  for (const [k, v] of Object.entries(creds)) {
    if (k === 'cookie' && typeof v === 'string') {
      for (const val of parseCookieMap(v).values()) addVal(val);
    } else if (k === 'browser_cookies' && Array.isArray(v)) {
      for (const item of v) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          addVal((item as Record<string, unknown>).value);
        }
      }
    } else if (typeof v === 'string') {
      addVal(v);
    }
  }
  return [...vals];
}

function redactWithSecrets(text: string, secrets: string[]): string {
  let out = String(text ?? '');
  if (!out) return out;
  for (const s of secrets) {
    if (s.length >= 6 && out.includes(s)) out = out.split(s).join('<REDACTED>');
  }
  return out;
}

export async function inspect_connection_meta(
  ctx: AppContext,
  input: { connectionId: string },
) {
  const connectionId = String(input.connectionId || '').trim();
  if (!connectionId) throw new Error('缺少 connectionId');
  const { conn, site } = await loadConnAndSite(ctx, connectionId);
  const creds = await loadRawCredentials(ctx, conn.secret_name);
  const cfg = site.site_config && typeof site.site_config === 'object' && !Array.isArray(site.site_config)
    ? (site.site_config as Record<string, unknown>)
    : {};
  const allowedDomains = collectAllowedDomains(site.site_config, creds);
  const nowMs = Date.now();
  const longLivedCutoffMs = nowMs + 24 * 3600 * 1000;

  const cookiesMap = new Map<string, {
    name: string;
    valueLength: number;
    domain: string | null;
    path: string | null;
    httpOnly: boolean | null;
    secure: boolean | null;
    expiresAt: string | null;
    isExpired: boolean | null;
  }>();

  if (Array.isArray(creds.browser_cookies)) {
    for (const item of creds.browser_cookies) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const c = item as Record<string, unknown>;
      const name = typeof c.name === 'string' ? c.name.trim() : '';
      if (!name) continue;
      const val = typeof c.value === 'string' ? c.value : '';
      const expNum = typeof c.expires === 'number' && Number.isFinite(c.expires) && c.expires > 0 ? c.expires : null;
      const expiresAt = expNum !== null ? new Date(expNum * 1000).toISOString() : null;
      const isExpired = expNum !== null ? expNum * 1000 <= nowMs : null;
      cookiesMap.set(name, {
        name,
        valueLength: val.length,
        domain: typeof c.domain === 'string' && c.domain ? c.domain : null,
        path: typeof c.path === 'string' && c.path ? c.path : null,
        httpOnly: typeof c.httpOnly === 'boolean' ? c.httpOnly : null,
        secure: typeof c.secure === 'boolean' ? c.secure : null,
        expiresAt,
        isExpired,
      });
    }
  }
  const cookieHeader = extractCookieHeader(creds);
  for (const [name, val] of parseCookieMap(cookieHeader).entries()) {
    if (!cookiesMap.has(name)) {
      cookiesMap.set(name, {
        name,
        valueLength: val.length,
        domain: null,
        path: null,
        httpOnly: null,
        secure: null,
        expiresAt: null,
        isExpired: null,
      });
    }
  }

  const nonCookieFields: Array<{ name: string; type: string; present: boolean; valueLength?: number }> = [];
  for (const [k, v] of Object.entries(creds)) {
    if (k === 'cookie' || k === 'browser_cookies') continue;
    const type = Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
    const present = v !== null && v !== undefined && v !== '';
    nonCookieFields.push({
      name: k,
      type,
      present,
      ...(typeof v === 'string' ? { valueLength: v.length } : {}),
    });
  }

  const cookies = [...cookiesMap.values()];
  const hasUnexpiredLongLivedCookie = cookies.some((c) => {
    if (!c.expiresAt || c.valueLength <= 0) return false;
    const expMs = new Date(c.expiresAt).getTime();
    if (!Number.isFinite(expMs) || expMs <= longLivedCutoffMs) return false;
    return c.httpOnly === true || /(?:^|_)rt$|refresh|token|auth|sid|session/i.test(c.name);
  });
  const hasNonCookieRefresh = nonCookieFields.some(
    (f) => f.present && /refresh_token|app_secret|client_secret|private_key/i.test(f.name),
  );

  return {
    connectionId: conn.connection_id,
    siteKey: conn.site_key,
    siteName: site.name,
    status: conn.status,
    identityLabel: conn.identity_label,
    method: conn.method,
    lastVerifiedAt: conn.last_verified_at,
    lastError: conn.last_error,
    sessionKind: String(cfg.sessionKind ?? ''),
    keepaliveIntervalMinutes: Number(cfg.keepaliveIntervalMinutes ?? 0),
    allowedDomains,
    hasCredentials: Object.keys(creds).length > 0,
    hasUnexpiredLongLivedCredential: hasUnexpiredLongLivedCookie || hasNonCookieRefresh,
    cookies,
    nonCookieFields,
  };
}

export async function probe_endpoint(
  ctx: AppContext,
  input: {
    connectionId: string;
    url: string;
    method?: 'GET' | 'HEAD';
    verifyWithUrl?: string;
    useProxy?: boolean;
    timeoutMs?: number;
    includeHtml?: boolean;
    htmlQuery?: string;
  },
) {
  const connectionId = String(input.connectionId || '').trim();
  const url = String(input.url || '').trim();
  if (!connectionId || !url) throw new Error('缺少 connectionId 或 url');
  const method = (input.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    throw new Error('INVALID_PROBE_METHOD: 仅允许只读方法 GET 或 HEAD');
  }

  const { conn, site } = await loadConnAndSite(ctx, connectionId);
  const creds = await loadRawCredentials(ctx, conn.secret_name);
  const allowedDomains = collectAllowedDomains(site.site_config, creds);
  if (!allowedDomains.length) {
    throw new Error(`PROBE_DOMAIN_NOT_ALLOWED: 站点 ${site.site_key} 未配置任何允许的 cookieDomains/homeUrl`);
  }

  const host1 = new URL(url).hostname;
  if (!cookieMatchesTargetDomains(host1, allowedDomains)) {
    throw new Error(`PROBE_DOMAIN_NOT_ALLOWED: 目标域名 ${host1} 不在站点 ${site.site_key} 白名单 (${allowedDomains.join(', ')}) 内`);
  }
  const verifyWithUrl = typeof input.verifyWithUrl === 'string' && input.verifyWithUrl.trim() ? input.verifyWithUrl.trim() : '';
  if (verifyWithUrl) {
    const host2 = new URL(verifyWithUrl).hostname;
    if (!cookieMatchesTargetDomains(host2, allowedDomains)) {
      throw new Error(`PROBE_DOMAIN_NOT_ALLOWED: 复验域名 ${host2} 不在站点 ${site.site_key} 白名单 (${allowedDomains.join(', ')}) 内`);
    }
  }

  const redactValues = collectSecretValues(creds);
  const origin1 = new URL(url).origin;
  const s1 = await probeWithCredentials(ctx, {
    url,
    method: method as 'GET' | 'HEAD',
    cookieHeader: extractCookieHeader(creds),
    allowedDomains,
    extraHeaders: { origin: origin1, referer: origin1 + '/' },
    useProxy: Boolean(input.useProxy),
    timeoutMs: input.timeoutMs,
    includeHtml: input.includeHtml,
    htmlQuery: input.htmlQuery,
    redactValues,
  });

  // Collect newly issued cookie values from step1 for step2 redaction
  for (const sc of s1.rawSetCookies) {
    const first = sc.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      const val = first.slice(eq + 1).trim();
      if (val.length >= 6 && !redactValues.includes(val)) redactValues.push(val);
    }
  }

  const formatStep = (s: typeof s1) => ({
    url: redactWithSecrets(s.url, redactValues),
    method: s.method,
    status: s.status,
    contentType: s.contentType,
    headers: s.headers,
    redirectChain: s.redirectChain,
    setCookiesMeta: s.setCookiesMeta,
    antiBotSuspected: s.antiBotSuspected,
    antiBotHint: s.antiBotHint,
    durationMs: s.durationMs,
    title: redactWithSecrets(s.title, redactValues),
    textSnippet: redactWithSecrets(s.text.slice(0, 4000), redactValues),
    ...(s.htmlSnippet ? { htmlSnippet: redactWithSecrets(s.htmlSnippet, redactValues) } : {}),
  });

  if (!verifyWithUrl) {
    return {
      connectionId: conn.connection_id,
      siteKey: site.site_key,
      allowedDomains,
      sideEffects: 'none',
      step1: formatStep(s1),
    };
  }

  const merged = mergeCookieCredentials(creds, s1.rawSetCookies);
  for (const v of collectSecretValues(merged.credentials)) {
    if (!redactValues.includes(v)) redactValues.push(v);
  }
  const origin2 = new URL(verifyWithUrl).origin;
  const s2 = await probeWithCredentials(ctx, {
    url: verifyWithUrl,
    method: 'GET',
    cookieHeader: extractCookieHeader(merged.credentials),
    allowedDomains,
    extraHeaders: { origin: origin2, referer: origin2 + '/' },
    useProxy: Boolean(input.useProxy),
    timeoutMs: input.timeoutMs,
    includeHtml: input.includeHtml,
    htmlQuery: input.htmlQuery,
    redactValues,
  });

  return {
    connectionId: conn.connection_id,
    siteKey: site.site_key,
    allowedDomains,
    sideEffects: 'none',
    mergedUpdatedKeys: merged.updatedKeys,
    step1: formatStep(s1),
    step2: formatStep(s2),
  };
}

export async function preview_driver(
  ctx: AppContext,
  input: {
    connectionId: string;
    action?: 'refresh' | 'verify';
    driverCodeOverride?: string;
  },
) {
  const connectionId = String(input.connectionId || '').trim();
  if (!connectionId) throw new Error('缺少 connectionId');
  const action = input.action === 'verify' ? 'verify' : 'refresh';
  const { conn, site } = await loadConnAndSite(ctx, connectionId);
  const creds = await loadRawCredentials(ctx, conn.secret_name);
  const clonedCreds = JSON.parse(JSON.stringify(creds)) as Record<string, Json>;
  const usedOverride = typeof input.driverCodeOverride === 'string' && input.driverCodeOverride.trim().length > 0;
  const code = usedOverride ? input.driverCodeOverride! : site.driver_code;
  if (!code?.trim()) {
    return {
      ok: false,
      action,
      siteKey: site.site_key,
      connectionId: conn.connection_id,
      usedOverride,
      error: '站点缺少登录驱动代码 (driver_code)',
    };
  }

  if (usedOverride) {
    const chk = await ctx.runtime.check(code);
    if (!chk.ok) {
      return {
        ok: false,
        action,
        siteKey: site.site_key,
        connectionId: conn.connection_id,
        usedOverride,
        diagnostics: chk.diagnostics,
        error: '候选驱动代码未通过静态校验',
      };
    }
  }

  const startedAt = Date.now();
  const redactValues = collectSecretValues(creds);
  let res: Record<string, unknown>;
  try {
    res = await ctx.runtime.run<Record<string, unknown>>(
      code,
      {
        credentials: clonedCreds,
        siteConfig: site.site_config ?? {},
        connectionConfig: conn.config_json ?? {},
      },
      {
        cacheKey: `preview_site_${site.site_key}_${Date.now()}`,
        exportName: action,
        recordId: `accounts:site:${site.site_key}`,
        appId: 'system',
      },
    );
  } catch (err) {
    return {
      ok: false,
      action,
      siteKey: site.site_key,
      connectionId: conn.connection_id,
      usedOverride,
      durationMs: Date.now() - startedAt,
      sideEffects: 'none',
      error: redactWithSecrets(err instanceof Error ? err.message : String(err), redactValues),
    };
  }

  const nextCreds =
    res?.credentials && typeof res.credentials === 'object' && !Array.isArray(res.credentials)
      ? (res.credentials as Record<string, Json>)
      : null;
  if (nextCreds) {
    for (const v of collectSecretValues(nextCreds)) {
      if (!redactValues.includes(v)) redactValues.push(v);
    }
  }

  const beforeMap = parseCookieMap(extractCookieHeader(creds));
  const afterMap = nextCreds ? parseCookieMap(extractCookieHeader(nextCreds)) : beforeMap;
  const updatedCookieKeys: string[] = [];
  if (nextCreds) {
    for (const [k, v] of afterMap.entries()) {
      if (beforeMap.get(k) !== v) updatedCookieKeys.push(k);
    }
  }

  const resultingCredentialsMeta = [...afterMap.entries()].map(([name, val]) => ({
    name,
    valueLength: val.length,
  }));

  const ok = action === 'refresh' ? Boolean(res?.refreshed) : Boolean(res?.valid);
  return {
    ok,
    action,
    siteKey: site.site_key,
    connectionId: conn.connection_id,
    usedOverride,
    sideEffects: 'none',
    durationMs: Date.now() - startedAt,
    ...(action === 'refresh' ? { refreshed: Boolean(res?.refreshed) } : { valid: Boolean(res?.valid) }),
    ...(res?.transient !== undefined ? { transient: Boolean(res.transient) } : {}),
    ...(res?.invalid !== undefined ? { invalid: Boolean(res.invalid) } : {}),
    ...(typeof res?.identityLabel === 'string'
      ? { identityLabel: redactWithSecrets(res.identityLabel, redactValues) }
      : {}),
    error: typeof res?.error === 'string' ? redactWithSecrets(res.error, redactValues) : null,
    updatedCookieKeys,
    resultingCredentialsMeta,
  };
}

