import { probeWithCredentials } from '@omniweaver/apps/browser';
import type { Json, AppContext } from '@omniweaver/sdk';
import {
  cookieMatchesTargetDomains,
  extractCookieHeader,
  mergeCookieCredentials,
  parseCookieMap,
} from '../cookies.ts';
import {
  collectAllowedDomains,
  collectSecretValues,
  invokeSiteDriver,
  loadConnAndSite,
  loadRawCredentials,
  redactWithSecrets,
  siteDriverExports,
  type ConnRow,
  type SiteRow,
} from './helpers.ts';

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

export async function inspect_package_auth(
  ctx: AppContext,
  input: {
    op: 'check_sites' | 'resolve_oauth_token';
    refs?: Array<{ target?: string; key?: string; recordId?: string }>;
    siteKey?: string;
  },
) {
  if (input.op === 'resolve_oauth_token') {
    const sk = String(input.siteKey || '').trim();
    if (!sk) return { token: null };
    const connRes = await ctx.db.query(
      `SELECT secret_name FROM account_connections
       WHERE site_key = $1 AND status = 'valid'
       ORDER BY last_verified_at DESC NULLS LAST LIMIT 1`,
      [sk],
      1,
    );
    const secretName = connRes.rows[0]?.secret_name ? String(connRes.rows[0].secret_name).trim() : '';
    if (!secretName) return { token: null };
    const rawCred = await ctx.secrets.get(secretName);
    if (!rawCred) return { token: null };
    try {
      const parsed = JSON.parse(rawCred) as { token?: string; access_token?: string };
      const tok = typeof parsed.token === 'string' ? parsed.token.trim() : typeof parsed.access_token === 'string' ? parsed.access_token.trim() : '';
      return { token: tok || null };
    } catch {
      return { token: null };
    }
  }

  const targetPrefix = `${ctx.appId}:site`;
  const siteKeys = [
    ...new Set(
      (Array.isArray(input.refs) ? input.refs : [])
        .filter((r) => r && r.target === targetPrefix && typeof r.key === 'string' && r.key.trim())
        .map((r) => String(r.key).trim()),
    ),
  ].sort();

  if (siteKeys.length === 0) return { sites: [] };

  const validRes = await ctx.db.query(
    `SELECT DISTINCT site_key FROM account_connections WHERE site_key = ANY($1::text[]) AND status = 'valid'`,
    [siteKeys as unknown as Json],
    siteKeys.length,
  );
  const connectedSet = new Set(validRes.rows.map((r) => String(r.site_key)));

  return {
    sites: siteKeys.map((siteKey) => ({
      siteKey,
      connected: connectedSet.has(siteKey),
      connectModal: {
        appId: ctx.appId,
        entry: 'ui/connect.html',
        params: { siteKey },
      },
    })),
  };
}



