import type { Json } from '@omniweaver/sdk';

export type SessionKind = 'static_token' | 'refresh_token' | 'sliding_cookie' | 'browser_session';

export interface DriverVerifyResult {
  valid: boolean;
  identityLabel?: string;
  credentials?: Record<string, Json>;
  transient?: boolean;
  pendingInteractiveAuth?: boolean;
  error?: string;
}

export interface DriverRefreshResult {
  refreshed: boolean;
  credentials?: Record<string, Json>;
  identityLabel?: string;
  transient?: boolean;
  invalid?: boolean;
  error?: string;
}

export interface NormalizedBrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  expires?: number;
}

export interface CookieSatisfactionSpec {
  requiredCookies?: string[];
  anyOfCookies?: string[];
  rotatingSessionCookies?: string[];
}

export interface RawBrowserCookieLike {
  name: string;
  value: string;
  domain: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  expires?: number;
}

export function parseCookieMap(cookieHeader: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;
  for (const seg of cookieHeader.split(';')) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (name && val) map.set(name, val);
  }
  return map;
}

export function serializeCookieMap(map: Map<string, string>): string {
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

export function normalizeCookieDomainRoot(raw: unknown): string {
  return String(raw || '').trim().toLowerCase().replace(/^\.+/, '').replace(/\/.*$/, '');
}

export function cookieMatchesTargetDomains(cookieDomain: string, targetDomains: string[]): boolean {
  const cd = normalizeCookieDomainRoot(cookieDomain);
  if (!cd) return false;
  for (const raw of targetDomains) {
    const td = normalizeCookieDomainRoot(raw);
    if (!td) continue;
    if (cd === td || cd.endsWith('.' + td)) return true;
  }
  return false;
}

export function rankDomainByPriority(cookieDomain: unknown, targetDomains: string[]): number {
  const cd = normalizeCookieDomainRoot(cookieDomain);
  if (!cd) return 999;
  const domOrder = targetDomains.map(normalizeCookieDomainRoot).filter(Boolean);
  for (let i = 0; i < domOrder.length; i++) {
    const td = domOrder[i];
    if (cd === td || cd.endsWith('.' + td)) return i;
  }
  return 500;
}

export function satisfiesLoginCookieSpec(
  cookieMap: Map<string, string>,
  spec: CookieSatisfactionSpec,
): boolean {
  const reqList = Array.isArray(spec.requiredCookies) ? spec.requiredCookies.filter(Boolean) : [];
  const anyList = Array.isArray(spec.anyOfCookies) ? spec.anyOfCookies.filter(Boolean) : [];
  const rotList = Array.isArray(spec.rotatingSessionCookies) ? spec.rotatingSessionCookies.filter(Boolean) : [];
  for (const k of reqList) {
    if (!cookieMap.get(k)) return false;
  }
  if (anyList.length > 0 || rotList.length > 0) {
    const hitAny = anyList.some((k) => Boolean(cookieMap.get(k)));
    const hitRot = rotList.some((k) => Boolean(cookieMap.get(k)));
    if (!hitAny && !hitRot) return false;
  }
  return cookieMap.size > 0;
}

export function selectDomainMatchedCookies(
  allCookies: RawBrowserCookieLike[],
  targetDomains: string[],
): {
  deduped: NormalizedBrowserCookie[];
  headerMap: Map<string, string>;
  cookieHeader: string;
} {
  const matched = allCookies
    .filter((c) => c.name && c.value && cookieMatchesTargetDomains(c.domain, targetDomains))
    .sort((a, b) =>
      rankDomainByPriority(a.domain, targetDomains) - rankDomainByPriority(b.domain, targetDomains) ||
      b.value.length - a.value.length,
    )
    .map((c): NormalizedBrowserCookie => ({
      name: c.name,
      value: c.value,
      domain: !c.domain.startsWith('.') && c.domain.split('.').length === 2 ? `.${c.domain}` : c.domain,
      path: c.path || '/',
      ...(typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {}),
      ...(typeof c.secure === 'boolean' ? { secure: c.secure } : {}),
      ...(c.sameSite ? { sameSite: c.sameSite } : {}),
      ...(typeof c.expires === 'number' && Number.isFinite(c.expires) && c.expires > 0 ? { expires: c.expires } : {}),
    }));

  const deduped: NormalizedBrowserCookie[] = [];
  const headerMap = new Map<string, string>();
  for (const c of matched) {
    if (headerMap.has(c.name)) continue;
    headerMap.set(c.name, c.value);
    deduped.push(c);
  }
  return {
    deduped,
    headerMap,
    cookieHeader: serializeCookieMap(headerMap),
  };
}

export function buildCanonicalCookiePayload(
  rawCookieHeader: string,
  browserCookies: Array<Record<string, Json>>,
  preferredDomains: string[],
): { cookieHeader: string; sortedBrowserCookies: Array<Record<string, Json>> } {
  if (!browserCookies.length) {
    return { cookieHeader: rawCookieHeader, sortedBrowserCookies: [] };
  }
  const sorted = [...browserCookies].sort((a, b) => {
    const ra = rankDomainByPriority(a.domain, preferredDomains);
    const rb = rankDomainByPriority(b.domain, preferredDomains);
    if (ra !== rb) return ra - rb;
    const pa = String(a.path || '/') === '/' ? 0 : 1;
    const pb = String(b.path || '/') === '/' ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const va = String(a.value || '');
    const vb = String(b.value || '');
    if (vb.length !== va.length) return vb.length - va.length;
    return (Number(b.expires) || 0) - (Number(a.expires) || 0);
  });
  const dedupedCookies: Array<Record<string, Json>> = [];
  const seenNames = new Set<string>();
  for (const c of sorted) {
    const name = String(c.name || '').trim();
    const val = String(c.value || '').trim();
    if (!name || !val || seenNames.has(name)) continue;
    seenNames.add(name);
    dedupedCookies.push(c);
  }
  const map = parseCookieMap(rawCookieHeader);
  for (let i = dedupedCookies.length - 1; i >= 0; i--) {
    const name = String(dedupedCookies[i].name || '').trim();
    const val = String(dedupedCookies[i].value || '').trim();
    if (name && val) map.set(name, val);
  }
  return {
    cookieHeader: serializeCookieMap(map),
    sortedBrowserCookies: dedupedCookies,
  };
}

export function extractCookieHeader(credentials?: Record<string, Json>): string {
  if (!credentials) return '';
  if (typeof credentials.cookie === 'string' && credentials.cookie.trim()) {
    return credentials.cookie.trim();
  }
  if (Array.isArray(credentials.browser_cookies)) {
    const pairs: string[] = [];
    const seen = new Set<string>();
    for (const item of credentials.browser_cookies) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      const value = typeof item.value === 'string' ? item.value.trim() : '';
      if (!name || !value || seen.has(name)) continue;
      seen.add(name);
      pairs.push(`${name}=${value}`);
    }
    return pairs.join('; ');
  }
  return '';
}

export function extractBrowserCookies(
  credentials?: Record<string, Json>,
  defaultDomain = '',
): NormalizedBrowserCookie[] {
  if (!credentials) return [];
  const rawList: unknown[] = Array.isArray(credentials.browser_cookies)
    ? [...credentials.browser_cookies]
    : [];
  if (!rawList.length) {
    const header = extractCookieHeader(credentials);
    if (header && defaultDomain) {
      for (const [name, value] of parseCookieMap(header).entries()) {
        rawList.push({ name, value, domain: defaultDomain, path: '/' });
      }
    }
  }
  const out: NormalizedBrowserCookie[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const c = item as Record<string, unknown>;
    if (typeof c.name !== 'string' || typeof c.value !== 'string' || !c.name || !c.value) continue;
    let domain = typeof c.domain === 'string' && c.domain ? c.domain.trim() : defaultDomain;
    if (!domain) continue;
    if (defaultDomain.startsWith('.') && domain === defaultDomain.slice(1)) {
      domain = defaultDomain;
    }
    const sameSite = c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None' ? c.sameSite : undefined;
    out.push({
      name: c.name,
      value: c.value,
      domain,
      path: typeof c.path === 'string' && c.path ? c.path : '/',
      ...(typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {}),
      ...(typeof c.secure === 'boolean' ? { secure: c.secure } : {}),
      ...(sameSite ? { sameSite } : {}),
      ...(typeof c.expires === 'number' && Number.isFinite(c.expires) && c.expires > 0 ? { expires: c.expires } : {}),
    });
  }
  return out;
}

export function extractBearerToken(credentials?: Record<string, Json>): string {
  if (!credentials) return '';
  if (typeof credentials.access_token === 'string' && credentials.access_token.trim()) {
    return credentials.access_token.trim();
  }
  if (typeof credentials.token === 'string' && credentials.token.trim()) {
    return credentials.token.trim();
  }
  return '';
}

export function getResponseSetCookies(res: Response): string[] {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') {
    return anyHeaders.getSetCookie().filter(Boolean);
  }
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

export function formatBrowserCookiesForAbsorb(
  cookies: RawBrowserCookieLike[],
  domainFilter?: string | string[],
): string[] {
  if (!Array.isArray(cookies) || !cookies.length) return [];
  const targets = Array.isArray(domainFilter)
    ? domainFilter.filter(Boolean)
    : typeof domainFilter === 'string' && domainFilter.trim()
      ? [domainFilter.trim()]
      : [];
  const out: string[] = [];
  for (const c of cookies) {
    if (!c || !c.name || !c.value || !c.domain) continue;
    if (targets.length > 0 && !cookieMatchesTargetDomains(c.domain, targets)) continue;
    out.push(`${c.name}=${c.value}; Domain=${c.domain}; Path=${c.path || '/'}`);
  }
  return out;
}

/**
 * Safely merges HTTP Set-Cookie headers into stored native credentials (`cookie` and `browser_cookies` array).
 * Anti-pollution rule: ignores empty values, "deleted", or Max-Age<=0 clearing directives so WAF/error pages
 * never wipe out valid long-lived refresh tokens (such as `wr_rt`, `sessionid`, `xq_a_token`).
 */
export function mergeCookieCredentials(
  credentials: Record<string, Json>,
  setCookieHeaders: string[],
): { changed: boolean; updatedKeys: string[]; credentials: Record<string, Json> } {
  const existingHeader = extractCookieHeader(credentials);
  const map = parseCookieMap(existingHeader);
  const updates = new Map<string, { value: string; domain?: string; path?: string }>();

  for (const raw of setCookieHeaders || []) {
    if (!raw || typeof raw !== 'string') continue;
    const parts = raw.split(';').map((p) => p.trim()).filter(Boolean);
    if (!parts.length) continue;
    const eq = parts[0].indexOf('=');
    if (eq <= 0) continue;
    const name = parts[0].slice(0, eq).trim();
    const value = parts[0].slice(eq + 1).trim();
    if (!name || !value || value.toLowerCase() === 'deleted') continue;

    let isClearing = false;
    let domain: string | undefined;
    let path: string | undefined;
    for (let i = 1; i < parts.length; i += 1) {
      const attr = parts[i];
      const lower = attr.toLowerCase();
      if (lower.startsWith('max-age=')) {
        const ma = Number(attr.slice(8).trim());
        if (!Number.isNaN(ma) && ma <= 0) isClearing = true;
      } else if (lower.startsWith('expires=') && lower.includes('1970')) {
        isClearing = true;
      } else if (lower.startsWith('domain=')) {
        domain = attr.slice(7).trim();
      } else if (lower.startsWith('path=')) {
        path = attr.slice(5).trim();
      }
    }
    if (isClearing) continue;

    if (map.get(name) !== value) {
      map.set(name, value);
      updates.set(name, { value, domain, path });
    }
  }

  if (updates.size === 0) {
    return { changed: false, updatedKeys: [], credentials };
  }

  const nextCookieStr = serializeCookieMap(map);
  const next: Record<string, Json> = { ...credentials, cookie: nextCookieStr };

  if (Array.isArray(credentials.browser_cookies)) {
    const arr = credentials.browser_cookies
      .filter((item): item is Record<string, Json> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
      .map((item) => ({ ...item }));
    const seen = new Set<string>();
    for (const item of arr) {
      const n = typeof item.name === 'string' ? item.name : '';
      const u = updates.get(n);
      if (u) {
        item.value = u.value;
        seen.add(n);
      }
    }
    const fallbackDomain = typeof arr[0]?.domain === 'string' ? String(arr[0].domain) : '';
    for (const [n, u] of updates.entries()) {
      if (!seen.has(n) && (u.domain || fallbackDomain)) {
        arr.push({
          name: n,
          value: u.value,
          domain: (u.domain || fallbackDomain) as Json,
          path: (u.path || '/') as Json,
        });
      }
    }
    next.browser_cookies = arr;
  }

  return { changed: true, updatedKeys: [...updates.keys()], credentials: next };
}

export function isTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? '');
  return /fetch failed|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR_|AbortError|TimeoutError|socket hang up|network|HTTP (?:408|425|429|5\d\d)/i.test(msg);
}

/**
 * Standard one-stop helper for `sliding_cookie` sites:
 * sends an authenticated request, guards against transient network/5xx/429 errors,
 * safely merges any new `Set-Cookie` headers, and validates session health.
 */
export async function slidingCookieRefresh(options: {
  credentials: Record<string, Json>;
  url: string;
  init?: RequestInit;
  validate?: (res: Response, bodyText: string, cookieHeader: string) => { valid: boolean; identityLabel?: string; error?: string };
}): Promise<DriverRefreshResult> {
  const cookie = extractCookieHeader(options.credentials);
  if (!cookie) {
    return { refreshed: false, invalid: true, error: '缺少 Cookie 凭据' };
  }
  try {
    const headers = new Headers(options.init?.headers || {});
    if (!headers.has('cookie')) headers.set('cookie', cookie);
    if (!headers.has('user-agent')) {
      headers.set('user-agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
    }
    const res = await fetch(options.url, { ...options.init, headers });
    if (isTransientStatus(res.status)) {
      return { refreshed: false, transient: true, error: `上游临时不可用 (HTTP ${res.status})` };
    }
    const setCookies = getResponseSetCookies(res);
    const merged = mergeCookieCredentials(options.credentials, setCookies);
    const activeCookie = extractCookieHeader(merged.credentials);
    const bodyText = options.init?.method === 'HEAD' ? '' : await res.text();

    if (options.validate) {
      const v = options.validate(res, bodyText, activeCookie);
      if (!v.valid) {
        return { refreshed: false, invalid: res.status === 401 || res.status === 403 || res.ok, error: v.error || '会话已失效' };
      }
      return { refreshed: true, credentials: merged.credentials, identityLabel: v.identityLabel };
    }

    if (!res.ok) {
      return { refreshed: false, invalid: res.status === 401 || res.status === 403, error: `HTTP ${res.status}` };
    }
    return { refreshed: true, credentials: merged.credentials };
  } catch (err) {
    if (isTransientError(err)) {
      return { refreshed: false, transient: true, error: err instanceof Error ? err.message : String(err) };
    }
    return { refreshed: false, error: err instanceof Error ? err.message : String(err) };
  }
}
