import type { Json, AppContext } from '@omniweaver/sdk';
import { parseCookieMap, type DriverRefreshResult, type DriverVerifyResult } from '../cookies.ts';
import type { CredentialFieldSpec, QrLoginSpec } from '../qr_login.ts';
import type { WebLoginInteractInput, WebLoginSpec } from '../web_login.ts';

export type { DriverRefreshResult, DriverVerifyResult, CredentialFieldSpec, QrLoginSpec, WebLoginInteractInput, WebLoginSpec };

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

export type SiteRow = {
  site_key: string;
  name: string;
  description: string;
  driver_code: string;
  login_methods: string[];
  site_config: Record<string, Json>;
};

export type ConnRow = {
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

export type RefreshOutcome = {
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

export type RefreshSharedState = {
  inFlight: Map<string, Promise<RefreshOutcome>>;
  recentOkAt: Map<string, { at: number; identityLabel: string | null }>;
};

const REFRESH_STATE_KEY = '__omniweaver_accounts_refresh_state__';
const LEASE_POOL_STATE_KEY = '__omniweaver_accounts_lease_pool_v1__';
export const RECENT_DEDUP_MS = 15_000;

export function getRefreshState(): RefreshSharedState {
  const g = globalThis as Record<string, unknown>;
  if (!g[REFRESH_STATE_KEY]) {
    g[REFRESH_STATE_KEY] = {
      inFlight: new Map<string, Promise<RefreshOutcome>>(),
      recentOkAt: new Map<string, { at: number; identityLabel: string | null }>(),
    } satisfies RefreshSharedState;
  }
  return g[REFRESH_STATE_KEY] as RefreshSharedState;
}

export function getLeasePoolMap(): Map<string, AccountLeaseRuntimeState> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[LEASE_POOL_STATE_KEY] instanceof Map)) {
    g[LEASE_POOL_STATE_KEY] = new Map<string, AccountLeaseRuntimeState>();
  }
  return g[LEASE_POOL_STATE_KEY] as Map<string, AccountLeaseRuntimeState>;
}

export function getOrCreateLeaseState(connectionId: string): AccountLeaseRuntimeState {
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

export function clearAuthBlockOnLease(connectionId: string): void {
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

export function secretKeyFor(connectionId: string): string {
  const safe = connectionId.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 50);
  return `accounts_${safe}`;
}

export async function loadConnAndSite(ctx: AppContext, connectionId: string): Promise<{ conn: ConnRow; site: SiteRow }> {
  const cRes = await ctx.db.query('SELECT * FROM account_connections WHERE connection_id=$1', [connectionId], 1);
  if (!cRes.rows[0]) throw new Error(`账号连接不存在: ${connectionId}`);
  const conn = cRes.rows[0] as unknown as ConnRow;
  const sRes = await ctx.db.query('SELECT site_key, name, description, driver_code, login_methods, site_config FROM account_sites WHERE site_key=$1', [conn.site_key], 1);
  if (!sRes.rows[0]) throw new Error(`站点未注册: ${conn.site_key}`);
  return { conn, site: sRes.rows[0] as unknown as SiteRow };
}

export async function siteDriverExports(ctx: AppContext, site: SiteRow): Promise<string[]> {
  if (!site.driver_code?.trim()) return [];
  return ctx.runtime.exports(site.driver_code, { cacheKey: `site_${site.site_key}` });
}

export async function invokeSiteDriver<T>(ctx: AppContext, site: SiteRow, exportName: string, payload: Record<string, Json>): Promise<T> {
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

export async function loadRawCredentials(ctx: AppContext, secretName: string): Promise<Record<string, Json>> {
  const raw = await ctx.secrets.get(secretName);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, Json>;
  } catch {
    return {};
  }
}

export function collectAllowedDomains(siteConfig: unknown, creds?: Record<string, Json>): string[] {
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

export function collectSecretValues(creds: Record<string, Json>): string[] {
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

export function redactWithSecrets(text: string, secrets: string[]): string {
  let out = String(text ?? '');
  if (!out) return out;
  for (const s of secrets) {
    if (s.length >= 6 && out.includes(s)) out = out.split(s).join('<REDACTED>');
  }
  return out;
}
