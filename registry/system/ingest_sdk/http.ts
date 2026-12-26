import { ProxyAgent } from 'undici';
import type { Json, AppContext } from '@omniweaver/sdk';
import { getIngestHostHooks } from './hooks.ts';
import type { ExistingItemSnapshot, IngestErrorKind } from './types.ts';

const RETRYABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);

export function classifyIngestError(errMsg: string): IngestErrorKind {
  const s = String(errMsg || '');
  if (/source_auth_required|会话已失效|会话失效|会话未通过|授权已失效|登录已失效|缺少.*(?:cookie|token|授权)|请重新(?:扫码)?登录|\bhttp 401\b/i.test(s)) {
    return 'auth';
  }
  if (/source_rate_limited|\bhttp 429\b|\b429\b|\b503\b|rate.?limit|too many requests|操作频繁|访问过于频繁|触发频控|请求限流|频率过高|限流/i.test(s)) {
    return 'rate_limit';
  }
  if (/source_verification_required|source_access_denied|\bhttp 403\b|captcha|cloudflare|turnstile|安全验证|人机验证|环境异常|滑块|风控拦截/i.test(s)) {
    return 'hard_block';
  }
  if (/source_config_invalid|browser_provider_required|browser_provider_invalid|adapter_contract_invalid|cannot find package|syntaxerror|referenceerror/i.test(s)) {
    return 'config';
  }
  if (/source_body_unavailable|source_empty_response|缺少 #js_content|正文内容为空|未能读取.*正文/i.test(s)) {
    return 'parse';
  }
  return 'upstream';
}

export function isTransientError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (/source_auth_required|source_verification_required|source_access_denied|401|403|404|410|invalid/.test(msg)) {
    return false;
  }
  return /fetch failed|econnreset|etimedout|eai_again|socket|timeout|aborted|429|502|503|504|err_connection/.test(msg);
}

export function absorbResponseCookies(
  ctx: AppContext,
  authConnectionId: string | null | undefined,
  res: Response,
): void {
  if (!authConnectionId || !res.ok) return;
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  const setCookies = typeof anyHeaders.getSetCookie === 'function'
    ? anyHeaders.getSetCookie().filter(Boolean)
    : (res.headers.get('set-cookie') ? [String(res.headers.get('set-cookie'))] : []);
  if (!setCookies.length) return;
  const hooks = getIngestHostHooks();
  if (hooks) void hooks.absorbCookies(authConnectionId, setCookies).catch(() => {});
}

export async function fetchWithProxy(
  ctx: AppContext,
  targetUrl: string,
  init: RequestInit = {},
  useProxy = false,
  maxRetries = 2,
  authConnectionId?: string | null,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('user-agent')) {
    headers.set('user-agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
  }
  const extra: Record<string, unknown> =
    useProxy && ctx.proxyUrl ? { dispatcher: new ProxyAgent(ctx.proxyUrl) } : {};

  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(targetUrl, {
        ...init,
        headers,
        signal: init.signal ?? AbortSignal.timeout(25000),
        ...extra,
      } as RequestInit);
      if (RETRYABLE_HTTP_STATUS.has(res.status) && attempt < maxRetries) {
        const ra = Number(res.headers.get('retry-after') || 0);
        const delayMs = ra > 0 && ra <= 5 ? ra * 1000 : (attempt + 1) * 1000;
        await res.arrayBuffer().catch(() => {});
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      absorbResponseCookies(ctx, authConnectionId, res);
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isTransientError(err)) {
        await new Promise((r) => setTimeout(r, (attempt + 1) * 1000));
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export async function getSourceCredentials(
  _ctx: AppContext,
  authConnectionId: string | null | undefined,
): Promise<Record<string, Json>> {
  if (!authConnectionId) return {};
  const hooks = getIngestHostHooks();
  if (!hooks) return {};
  return hooks.getCredentials(authConnectionId);
}

export async function lookupExistingItems(
  _ctx: AppContext,
  sourceId: string,
  externalIds: string[],
): Promise<Map<string, ExistingItemSnapshot>> {
  if (!externalIds.length) return new Map();
  const hooks = getIngestHostHooks();
  if (!hooks) return new Map();
  const items = await hooks.lookupItems(sourceId, externalIds.slice(0, 200));
  return new Map((items ?? []).map((it) => [it.external_id, it]));
}
