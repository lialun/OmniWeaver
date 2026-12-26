import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { ProxyAgent } from 'undici';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { AppContext } from '@omniweaver/sdk';

export type BrowserProvider = 'obscura' | 'chrome' | 'cdp';

export const BROWSER_PROVIDERS: readonly BrowserProvider[] = ['obscura', 'chrome', 'cdp'] as const;

export function isBrowserProvider(v: unknown): v is BrowserProvider {
  return v === 'obscura' || v === 'chrome' || v === 'cdp';
}

export interface BrowserConfig {
  obscuraExecutablePath: string | null;
  chromeExecutablePath: string | null;
  cdpUrl: string | null;
  headless: boolean;
  idleCloseSeconds: number;
  defaultTimeoutMs: number;
  allowPrivateNetwork: boolean;
}

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  expires?: number;
}

export interface BrowserPageOptions {
  provider: BrowserProvider;
  useProxy?: boolean;
  cookies?: BrowserCookie[];
  viewport?: { width: number; height: number };
  userAgent?: string;
  timeoutMs?: number;
}

type EngineSlot = {
  browser: Browser | null;
  nativeCleanUa: string | null;
  obscuraProc: ChildProcess | null;
  launching: Promise<Browser> | null;
  activeContexts: number;
  totalContextsServed: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastLaunchAt: string | null;
  lastError: string | null;
};

type PoolState = {
  engines: Record<BrowserProvider, EngineSlot>;
  shutdownRegistered: boolean;
};

function createEmptySlot(): EngineSlot {
  return {
    browser: null,
    nativeCleanUa: null,
    obscuraProc: null,
    launching: null,
    activeContexts: 0,
    totalContextsServed: 0,
    idleTimer: null,
    lastLaunchAt: null,
    lastError: null,
  };
}

const POOL_STATE_KEY = '__omniweaver_browser_pool_state__';

function getPoolState(): PoolState {
  const g = globalThis as Record<string, unknown>;
  if (!g[POOL_STATE_KEY]) {
    g[POOL_STATE_KEY] = {
      engines: {
        obscura: createEmptySlot(),
        chrome: createEmptySlot(),
        cdp: createEmptySlot(),
      },
      shutdownRegistered: false,
    } satisfies PoolState;
  }
  return g[POOL_STATE_KEY] as PoolState;
}

const DEFAULT_CONFIG: BrowserConfig = {
  obscuraExecutablePath: null,
  chromeExecutablePath: null,
  cdpUrl: null,
  headless: true,
  idleCloseSeconds: 300,
  defaultTimeoutMs: 30000,
  allowPrivateNetwork: false,
};

const OBSCURA_FALLBACKS = ['/usr/local/bin/obscura', '/opt/homebrew/bin/obscura', '/usr/bin/obscura'];
const CHROME_FALLBACKS = [
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

function probeBinary(customPath: string | null, fallbacks: string[]): string | null {
  const candidates = [customPath, ...fallbacks].filter((p): p is string => Boolean(p && p.trim()));
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function requireBinary(customPath: string | null, fallbacks: string[], label: string): string {
  const found = probeBinary(customPath, fallbacks);
  if (found) return found;
  const candidates = [customPath, ...fallbacks].filter((p): p is string => Boolean(p && p.trim()));
  throw new Error(`未找到 ${label} 可执行文件（已检查：${candidates.join(', ')}）。请检查容器构建参数或填写自定义路径。`);
}

function assertProvider(provider: unknown): BrowserProvider {
  if (!isBrowserProvider(provider)) {
    throw new Error(
      `BROWSER_PROVIDER_REQUIRED: 调用浏览器引擎必须显式指定 provider ("obscura" | "chrome" | "cdp")，收到 ${JSON.stringify(provider)}。平台不设全局默认浏览器，请在数据源或适配器/驱动中持久化绑定经测试确认的引擎。`,
    );
  }
  return provider;
}

function normalizeCookieDomain(rawDomain: string): string {
  const d = rawDomain.trim();
  if (!d || d.startsWith('.') || d === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(d) || d.includes(':')) {
    return d;
  }
  const parts = d.split('.');
  // 2-label apex domain (e.g. douyin.com, x.com, github.com) -> prepend '.' so subdomains like www.* inherit cookie
  if (parts.length === 2 && parts[0].length > 0 && parts[1].length > 0) {
    return `.${d}`;
  }
  return d;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForCdpReady(cdpUrl: string, proc: ChildProcess, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let stderr = '';
  proc.stderr?.on('data', (chunk) => {
    stderr += String(chunk).slice(-500);
  });
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`obscura 进程提前退出 (code=${proc.exitCode}): ${stderr.trim()}`);
    }
    try {
      const res = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`等待 obscura CDP 就绪超时 (${cdpUrl}): ${stderr.trim()}`);
}

async function loadConfig(ctx: AppContext): Promise<BrowserConfig> {
  const res = await ctx.db.query(
    'SELECT obscura_executable_path, chrome_executable_path, cdp_url, headless, idle_close_seconds, default_timeout_ms, allow_private_network FROM browser_config WHERE config_id=$1',
    ['default'],
    1,
  );
  const row = res.rows[0];
  if (!row) return { ...DEFAULT_CONFIG };
  return {
    obscuraExecutablePath: row.obscura_executable_path ? String(row.obscura_executable_path) : null,
    chromeExecutablePath: row.chrome_executable_path ? String(row.chrome_executable_path) : null,
    cdpUrl: row.cdp_url ? String(row.cdp_url) : null,
    headless: Boolean(row.headless ?? true),
    idleCloseSeconds: Number(row.idle_close_seconds ?? 300),
    defaultTimeoutMs: Number(row.default_timeout_ms ?? 30000),
    allowPrivateNetwork: Boolean(row.allow_private_network ?? false),
  };
}

async function closeEngineSlot(provider: BrowserProvider) {
  const slot = getPoolState().engines[provider];
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
  const b = slot.browser;
  slot.browser = null;
  slot.nativeCleanUa = null;
  if (b) {
    await b.close().catch(() => {});
  }
  const proc = slot.obscuraProc;
  slot.obscuraProc = null;
  if (proc && proc.exitCode === null) {
    proc.kill('SIGTERM');
  }
}

async function closeAllEngines() {
  await Promise.all(BROWSER_PROVIDERS.map((p) => closeEngineSlot(p)));
}

function scheduleIdleClose(provider: BrowserProvider, seconds: number) {
  const slot = getPoolState().engines[provider];
  if (slot.idleTimer) clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => {
    if (slot.activeContexts === 0) {
      void closeEngineSlot(provider);
    }
  }, Math.max(30, seconds) * 1000);
  slot.idleTimer.unref?.();
}

async function ensureEngineBrowser(provider: BrowserProvider, cfg: BrowserConfig): Promise<Browser> {
  const state = getPoolState();
  if (!state.shutdownRegistered) {
    state.shutdownRegistered = true;
    const cleanup = () => {
      void closeAllEngines();
    };
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);
  }

  const slot = state.engines[provider];
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
  if (slot.browser && slot.browser.isConnected()) {
    return slot.browser;
  }
  if (slot.launching) {
    return slot.launching;
  }

  slot.launching = (async () => {
    let browser: Browser;
    try {
      if (provider === 'cdp') {
        if (!cfg.cdpUrl) {
          throw new Error('BROWSER_CDP_URL_MISSING: 使用 provider="cdp" 时必须在浏览器引擎配置中填写 cdpUrl。');
        }
        browser = await chromium.connectOverCDP(cfg.cdpUrl);
      } else if (provider === 'obscura') {
        const bin = requireBinary(cfg.obscuraExecutablePath, OBSCURA_FALLBACKS, 'Obscura');
        const port = await getFreePort();
        const cdpUrl = `http://127.0.0.1:${port}`;
        const args = ['serve', '--stealth', '--host', '127.0.0.1', '--port', String(port)];
        if (cfg.allowPrivateNetwork) {
          args.push('--allow-private-network');
        }
        const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        slot.obscuraProc = proc;
        try {
          await waitForCdpReady(cdpUrl, proc);
          browser = await chromium.connectOverCDP(cdpUrl);
        } catch (err) {
          if (proc.exitCode === null) proc.kill('SIGTERM');
          slot.obscuraProc = null;
          throw err;
        }
      } else {
        const chromeBin = requireBinary(cfg.chromeExecutablePath, CHROME_FALLBACKS, 'Google Chrome');
        browser = await chromium.launch({
          headless: cfg.headless,
          executablePath: chromeBin,
          args: [
            '--no-sandbox',
            '--disable-dev-shm-usage',
            '--disable-blink-features=AutomationControlled',
          ],
        });
      }
      browser.on('disconnected', () => {
        if (slot.browser === browser) slot.browser = null;
      });
      slot.browser = browser;
      slot.lastLaunchAt = new Date().toISOString();
      slot.lastError = null;
      return browser;
    } catch (err) {
      slot.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  })();

  try {
    return await slot.launching;
  } finally {
    slot.launching = null;
  }
}

export async function withBrowserPage<T>(
  ctx: AppContext,
  options: BrowserPageOptions,
  fn: (page: Page, context: BrowserContext) => Promise<T>,
): Promise<T> {
  const provider = assertProvider(options?.provider);
  const cfg = await loadConfig(ctx);
  const browser = await ensureEngineBrowser(provider, cfg);
  const slot = getPoolState().engines[provider];
  if (!options.userAgent && provider === 'chrome' && !slot.nativeCleanUa) {
    const probeCtx = await browser.newContext();
    try {
      const p = await probeCtx.newPage();
      const rawUa = await p.evaluate(() => navigator.userAgent).catch(() => '');
      if (rawUa) slot.nativeCleanUa = rawUa.replace(/HeadlessChrome\//g, 'Chrome/');
    } finally {
      await probeCtx.close().catch(() => {});
    }
  }
  slot.activeContexts += 1;
  slot.totalContextsServed += 1;

  const effectiveUa = options.userAgent || slot.nativeCleanUa || undefined;
  const contextOpts: Record<string, unknown> = {
    viewport: options.viewport ?? { width: 1366, height: 860 },
    ...(effectiveUa ? { userAgent: effectiveUa } : {}),
    ...(options.useProxy && ctx.proxyUrl ? { proxy: { server: ctx.proxyUrl } } : {}),
  };

  const context = await browser.newContext(contextOpts);
  const timeout = options.timeoutMs ?? cfg.defaultTimeoutMs;
  context.setDefaultTimeout(timeout);
  context.setDefaultNavigationTimeout(timeout);

  const startedAt = Date.now();
  let callOk = true;
  let callErr: string | null = null;
  try {
    if (options.cookies?.length) {
      await context.addCookies(
        options.cookies.map((c) => ({
          name: c.name,
          value: c.value,
          domain: normalizeCookieDomain(c.domain),
          path: c.path ?? '/',
          httpOnly: c.httpOnly,
          secure: c.secure,
          sameSite: c.sameSite,
          expires: c.expires,
        })),
      );
    }
    const page = await context.newPage();
    return await fn(page, context);
  } catch (err) {
    callOk = false;
    callErr = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
    throw err;
  } finally {
    await context.close().catch(() => {});
    const callerKey = ctx.caller
      ? (ctx.caller.kind === 'record' && ctx.caller.recordId ? `record:${ctx.caller.recordId}` : `app:${ctx.caller.appId}`)
      : 'app:browser';
    void ctx.db
      .exec(
        'INSERT INTO browser_usage(call_id, caller_key, provider, ok, latency_ms, error_message) VALUES ($1,$2,$3,$4,$5,$6)',
        [randomUUID(), callerKey, provider, callOk, Math.max(0, Date.now() - startedAt), callErr],
      )
      .catch(() => {});
    slot.activeContexts = Math.max(0, slot.activeContexts - 1);
    if (slot.activeContexts === 0) {
      scheduleIdleClose(provider, cfg.idleCloseSeconds);
    }
  }
}

function detectAntiBotSignals(input: {
  status: number;
  title: string;
  text: string;
  html: string;
  blockedApiCount: number;
}): { suspected: boolean; hint: string | null } {
  const titleLower = input.title.toLowerCase();
  const textSample = input.text.slice(0, 3000);
  const htmlSample = input.html.slice(0, 12000);

  if (input.status === 403 || input.status === 429 || input.status === 503) {
    return { suspected: true, hint: `HTTP ${input.status} 访问受限或触发挑战页` };
  }
  if (input.blockedApiCount > 0) {
    return { suspected: true, hint: `检测到 ${input.blockedApiCount} 个页面 XHR/Fetch 接口返回风控拦截 (blocked / verifycenter)` };
  }
  if (/just a moment|attention required|cloudflare|cf-browser-verification/i.test(titleLower) || /cf-chl-bypass|turnstile/i.test(htmlSample)) {
    return { suspected: true, hint: '检测到 Cloudflare 挑战拦截页' };
  }
  if (/验证码中间页|安全验证|人机验证|滑动验证|verifycenter|rmc-nocaptcha|secsdk-captcha/i.test(titleLower + ' ' + htmlSample)) {
    return { suspected: true, hint: '检测到站点验证码 / 指纹风控拦截组件' };
  }
  if (/access denied|request blocked|bot detected/i.test(titleLower) && textSample.length < 600) {
    return { suspected: true, hint: '检测到 WAF / Access Denied 拒绝页' };
  }
  if (input.html.length > 0 && textSample.trim().length === 0 && input.title.trim().length === 0) {
    return { suspected: true, hint: '页面正文与标题均为空白，可能未能通过前端指纹初始化' };
  }
  return { suspected: false, hint: null };
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '::1') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^0\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  const m172 = /^172\.(\d{1,3})\./.exec(h);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^(fc|fd|fe80:)/i.test(h)) return true;
  return false;
}

function sanitizeUrlForTrace(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    for (const k of Array.from(u.searchParams.keys())) {
      if (/^(token|access_token|auth|cookie|secret|key|apikey|api_key|sig|signature|session|sid|password|pwd)$/i.test(k)) {
        u.searchParams.set(k, '***');
      }
    }
    return u.toString();
  } catch {
    return rawUrl.slice(0, 300);
  }
}

function sliceHtmlSnippet(html: string, htmlQuery?: string, maxLen = 20000): string {
  const q = typeof htmlQuery === 'string' ? htmlQuery.trim() : '';
  if (!q) return html.slice(0, maxLen);
  const lower = html.toLowerCase();
  const qLower = q.toLowerCase();
  const windows: string[] = [];
  let pos = 0;
  let total = 0;
  while (windows.length < 6 && total < maxLen) {
    const idx = lower.indexOf(qLower, pos);
    if (idx < 0) break;
    const start = Math.max(0, idx - 600);
    const end = Math.min(html.length, idx + q.length + 1400);
    const chunk = html.slice(start, end);
    windows.push(`/* @offset ${start} */\n${chunk}`);
    total += chunk.length;
    pos = end;
  }
  return windows.length ? windows.join('\n\n---\n\n') : `/* 未找到匹配 "${q}"，返回头部片段 */\n` + html.slice(0, Math.min(8000, maxLen));
}

function extractHtmlMetaAndLinks(html: string, baseUrl: string) {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  const feeds: Array<{ href: string; type: string; title: string }> = [];
  const feedSeen = new Set<string>();
  const linkTagRe = /<link\b([^>]+)>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = linkTagRe.exec(html)) !== null) {
    const attrs = lm[1];
    const rel = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ?? '';
    if (!/\balternate\b/i.test(rel)) continue;
    const type = /\btype\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ?? '';
    if (!/rss|atom|xml|feed\+json/i.test(type)) continue;
    const rawHref = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ?? '';
    if (!rawHref) continue;
    try {
      const href = new URL(rawHref, baseUrl).toString();
      if (!feedSeen.has(href)) {
        feedSeen.add(href);
        const fTitle = /\btitle\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ?? '';
        feeds.push({ href, type, title: fTitle });
      }
    } catch {
      // ignore invalid URL
    }
  }
  const links: Array<{ href: string; text: string }> = [];
  const seen = new Set<string>();
  const aRe = /<a\b[^>]*\bhref\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let am: RegExpExecArray | null;
  while ((am = aRe.exec(html)) !== null && links.length < 40) {
    const rawHref = am[1].trim();
    if (!rawHref || /^javascript:/i.test(rawHref) || /^mailto:/i.test(rawHref)) continue;
    try {
      const href = new URL(rawHref, baseUrl).toString();
      if (!/^https?:\/\//i.test(href) || seen.has(href)) continue;
      seen.add(href);
      const txt = am[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
      links.push({ href, text: txt });
    } catch {
      // ignore invalid URL
    }
  }
  return { title, feeds, links };
}

export interface FetchPageResult {
  provider: BrowserProvider | 'http';
  url: string;
  status: number;
  title: string;
  text: string;
  htmlLength: number;
  antiBotSuspected: boolean;
  antiBotHint: string | null;
  durationMs: number;
  screenshotBase64?: string;
  contentType?: string;
  headers?: Record<string, string>;
  redirectChain?: Array<{ url: string; status: number; location: string }>;
  htmlSnippet?: string;
  feeds?: Array<{ href: string; type: string; title: string }>;
  links?: Array<{ href: string; text: string }>;
  networkRequests?: Array<{
    url: string;
    method: string;
    status: number;
    contentType: string;
    bodySnippet: string;
  }>;
}

async function fetchPageViaHttp(
  ctx: AppContext,
  input: {
    url: string;
    useProxy?: boolean;
    timeoutMs?: number;
    includeHtml?: boolean;
    htmlQuery?: string;
    includeLinks?: boolean;
  },
): Promise<FetchPageResult> {
  const startedAt = Date.now();
  const cfg = await loadConfig(ctx);
  const timeoutMs = Math.min(60000, Math.max(3000, Number(input.timeoutMs ?? 20000)));
  let currentUrl = String(input.url || '').trim();
  if (!/^https?:\/\//i.test(currentUrl)) {
    throw new Error('INVALID_URL: 仅支持 http/https 地址');
  }
  const redirectChain: Array<{ url: string; status: number; location: string }> = [];
  const extra: Record<string, unknown> =
    input.useProxy && ctx.proxyUrl ? { dispatcher: new ProxyAgent(ctx.proxyUrl) } : {};
  let resp: Response | null = null;

  for (let hop = 0; hop <= 6; hop++) {
    const parsed = new URL(currentUrl);
    if (!cfg.allowPrivateNetwork && isPrivateOrLocalHostname(parsed.hostname)) {
      throw new Error(`PRIVATE_NETWORK_BLOCKED: 当前禁止访问内网或本机地址 (${parsed.hostname})`);
    }
    resp = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(timeoutMs),
      ...extra,
    } as RequestInit);
    const loc = resp.headers.get('location');
    if (resp.status >= 300 && resp.status < 400 && loc && hop < 6) {
      const nextUrl = new URL(loc, currentUrl).toString();
      redirectChain.push({ url: currentUrl, status: resp.status, location: nextUrl });
      await resp.arrayBuffer().catch(() => {});
      currentUrl = nextUrl;
      continue;
    }
    break;
  }

  if (!resp) throw new Error('HTTP_FETCH_EMPTY');
  const contentType = resp.headers.get('content-type') || '';
  const rawBody = await resp.text();
  const isHtml = /html/i.test(contentType) || /<!doctype html|<html\b/i.test(rawBody.slice(0, 500));
  const meta = isHtml ? extractHtmlMetaAndLinks(rawBody, currentUrl) : { title: '', feeds: [], links: [] };
  const plainText = isHtml
    ? rawBody
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : rawBody.trim();
  const diag = detectAntiBotSignals({
    status: resp.status,
    title: meta.title,
    text: plainText,
    html: rawBody,
    blockedApiCount: 0,
  });

  const safeHeaders: Record<string, string> = {};
  for (const hk of ['content-type', 'server', 'cache-control', 'etag', 'last-modified', 'cf-ray', 'x-powered-by']) {
    const hv = resp.headers.get(hk);
    if (hv) safeHeaders[hk] = hv;
  }

  return {
    provider: 'http' as const,
    url: currentUrl,
    status: resp.status,
    contentType,
    headers: safeHeaders,
    redirectChain,
    title: meta.title,
    text: plainText.slice(0, 30000),
    htmlLength: rawBody.length,
    antiBotSuspected: diag.suspected,
    antiBotHint: diag.hint,
    durationMs: Date.now() - startedAt,
    ...(input.includeHtml || input.htmlQuery ? { htmlSnippet: sliceHtmlSnippet(rawBody, input.htmlQuery) } : {}),
    ...(input.includeLinks ? { feeds: meta.feeds, links: meta.links } : {}),
  };
}

export async function fetch_page(
  ctx: AppContext,
  input: {
    provider: BrowserProvider | 'http';
    url: string;
    useProxy?: boolean;
    waitUntil?: 'domcontentloaded' | 'load' | 'networkidle';
    waitForSelector?: string;
    screenshot?: boolean;
    timeoutMs?: number;
    includeHtml?: boolean;
    htmlQuery?: string;
    includeLinks?: boolean;
    captureNetwork?: boolean;
  },
): Promise<FetchPageResult> {
  if (input?.provider === 'http') {
    return fetchPageViaHttp(ctx, input);
  }
  const provider = assertProvider(input?.provider);
  const startedAt = Date.now();
  const captureNetwork = Boolean(input.captureNetwork);
  return withBrowserPage(
    ctx,
    { provider, useProxy: input.useProxy, timeoutMs: input.timeoutMs },
    async (page) => {
      let blockedApiCount = 0;
      const networkRequests: Array<{
        url: string;
        method: string;
        status: number;
        contentType: string;
        bodySnippet: string;
      }> = [];

      page.on('response', async (res) => {
        try {
          const u = res.url();
          if (u.includes('verifycenter') || u.includes('rmc-nocaptcha')) {
            blockedApiCount += 1;
            return;
          }
          const ct = res.headers()['content-type'] || '';
          const reqType = res.request().resourceType();
          const isApiLike =
            reqType === 'xhr' ||
            reqType === 'fetch' ||
            ct.includes('application/json') ||
            ct.includes('application/xml') ||
            ct.includes('rss') ||
            ct.includes('atom');
          let bodyText: string | null = null;
          if (res.status() === 200 && (ct.includes('text/plain') || ct.includes('application/json'))) {
            bodyText = await res.text().catch(() => '');
            if (bodyText.trim() === 'blocked') blockedApiCount += 1;
          }
          if (captureNetwork && isApiLike && networkRequests.length < 20) {
            if (bodyText === null) {
              bodyText = await res.text().catch(() => '');
            }
            networkRequests.push({
              url: sanitizeUrlForTrace(u),
              method: res.request().method(),
              status: res.status(),
              contentType: ct.split(';')[0].trim(),
              bodySnippet: (bodyText || '').slice(0, 1200),
            });
          }
        } catch {
          // ignore
        }
      });

      const resp = await page.goto(input.url, { waitUntil: input.waitUntil ?? 'domcontentloaded' });
      if (input.waitForSelector) {
        await page.waitForSelector(input.waitForSelector, { timeout: input.timeoutMs ?? 15000 });
      } else {
        await page.waitForTimeout(captureNetwork ? 2500 : 1500);
      }
      const title = await page.title();
      const text = await page.evaluate(() => (document.body?.innerText || '').trim()).catch(() => '');
      const html = await page.content().catch(() => '');
      const finalUrl = page.url();
      const diag = detectAntiBotSignals({
        status: resp?.status() ?? 0,
        title,
        text,
        html,
        blockedApiCount,
      });
      let screenshotBase64: string | undefined;
      if (input.screenshot) {
        const buf = await page.screenshot({ type: 'png', fullPage: false });
        screenshotBase64 = buf.toString('base64');
      }
      const linksExtra = input.includeLinks ? extractHtmlMetaAndLinks(html, finalUrl) : null;
      return {
        provider,
        url: finalUrl,
        status: resp?.status() ?? 0,
        title,
        text: text.slice(0, 50000),
        htmlLength: html.length,
        antiBotSuspected: diag.suspected,
        antiBotHint: diag.hint,
        durationMs: Date.now() - startedAt,
        ...(screenshotBase64 ? { screenshotBase64 } : {}),
        ...(input.includeHtml || input.htmlQuery ? { htmlSnippet: sliceHtmlSnippet(html, input.htmlQuery) } : {}),
        ...(linksExtra ? { feeds: linksExtra.feeds, links: linksExtra.links } : {}),
        ...(captureNetwork ? { networkRequests } : {}),
      };
    },
  );
}

export async function test_engines(
  ctx: AppContext,
  input: {
    url: string;
    providers?: BrowserProvider[];
    useProxy?: boolean;
    waitUntil?: 'domcontentloaded' | 'load' | 'networkidle';
    screenshot?: boolean;
    timeoutMs?: number;
  },
) {
  const targetUrl = String(input.url || '').trim();
  if (!/^https?:\/\//i.test(targetUrl)) {
    throw new Error('请输入以 http:// 或 https:// 开头的有效测试 URL');
  }
  const cfg = await loadConfig(ctx);
  const defaultProviders: BrowserProvider[] = [];
  if (probeBinary(cfg.obscuraExecutablePath, OBSCURA_FALLBACKS)) defaultProviders.push('obscura');
  if (probeBinary(cfg.chromeExecutablePath, CHROME_FALLBACKS)) defaultProviders.push('chrome');
  if (cfg.cdpUrl) defaultProviders.push('cdp');

  const providers = (Array.isArray(input.providers) && input.providers.length > 0
    ? input.providers.filter(isBrowserProvider)
    : defaultProviders
  );
  if (providers.length === 0) {
    throw new Error('当前环境未检测到可用的 Obscura / Chrome 二进制或 CDP 地址。');
  }

  const results: Array<{
    provider: BrowserProvider;
    ok: boolean;
    status: number;
    title: string;
    finalUrl: string;
    textLength: number;
    textPreview: string;
    htmlLength: number;
    antiBotSuspected: boolean;
    antiBotHint: string | null;
    durationMs: number;
    screenshotBase64?: string;
    error?: string;
  }> = [];

  for (const p of providers) {
    const t0 = Date.now();
    try {
      const r = await fetch_page(ctx, {
        provider: p,
        url: targetUrl,
        useProxy: input.useProxy,
        waitUntil: input.waitUntil ?? 'domcontentloaded',
        screenshot: input.screenshot ?? false,
        timeoutMs: input.timeoutMs ?? 25000,
      });
      results.push({
        provider: p,
        ok: (r.status >= 200 && r.status < 400 || r.status === 0) && !r.antiBotSuspected && r.htmlLength > 100,
        status: r.status,
        title: r.title,
        finalUrl: r.url,
        textLength: r.text.length,
        textPreview: r.text.slice(0, 1000),
        htmlLength: r.htmlLength,
        antiBotSuspected: r.antiBotSuspected,
        antiBotHint: r.antiBotHint,
        durationMs: r.durationMs,
        ...(r.screenshotBase64 ? { screenshotBase64: r.screenshotBase64 } : {}),
      });
    } catch (err) {
      results.push({
        provider: p,
        ok: false,
        status: 0,
        title: '',
        finalUrl: targetUrl,
        textLength: 0,
        textPreview: '',
        htmlLength: 0,
        antiBotSuspected: false,
        antiBotHint: null,
        durationMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Recommend an engine that passed cleanly without anti-bot flags, preferring richer rendered text (or faster if similar)
  const cleanPassing = results.filter((r) => r.ok && !r.antiBotSuspected);
  cleanPassing.sort((a, b) => {
    if (a.textLength > 0 && b.textLength === 0) return -1;
    if (b.textLength > 0 && a.textLength === 0) return 1;
    // If one extracted >2x text, prefer fuller render; otherwise prefer lower latency
    if (a.textLength > b.textLength * 2 && a.textLength > 200) return -1;
    if (b.textLength > a.textLength * 2 && b.textLength > 200) return 1;
    return a.durationMs - b.durationMs;
  });
  const recommendedProvider: BrowserProvider | null = cleanPassing[0]?.provider ?? null;

  return {
    url: targetUrl,
    recommendedProvider,
    recommendationNote: recommendedProvider
      ? `Passed: bind "${recommendedProvider}" explicitly as browser_provider on the source or adapter.`
      : 'No engine passed cleanly (anti-bot or connection failure). Check proxy settings, account cookies, or retry with screenshot: true.',
    results,
  };
}

export async function save_config(
  ctx: AppContext,
  input: {
    obscuraExecutablePath?: string;
    chromeExecutablePath?: string;
    cdpUrl?: string;
    headless?: boolean;
    idleCloseSeconds?: number;
    defaultTimeoutMs?: number;
    allowPrivateNetwork?: boolean;
  },
) {
  const current = await loadConfig(ctx);
  const idleCloseSeconds = Math.max(30, Math.min(3600, Number(input.idleCloseSeconds ?? current.idleCloseSeconds ?? 300)));
  const defaultTimeoutMs = Math.max(5000, Math.min(120000, Number(input.defaultTimeoutMs ?? current.defaultTimeoutMs ?? 30000)));
  const obscuraPath = input.obscuraExecutablePath !== undefined
    ? (input.obscuraExecutablePath.trim() || null)
    : current.obscuraExecutablePath;
  const chromePath = input.chromeExecutablePath !== undefined
    ? (input.chromeExecutablePath.trim() || null)
    : current.chromeExecutablePath;
  const cdpUrl = input.cdpUrl !== undefined
    ? (input.cdpUrl.trim() || null)
    : current.cdpUrl;
  const headless = input.headless ?? current.headless ?? true;
  const allowPrivateNetwork = input.allowPrivateNetwork ?? current.allowPrivateNetwork ?? false;

  await ctx.db.exec(
    `INSERT INTO browser_config(config_id, obscura_executable_path, chrome_executable_path, cdp_url, headless, idle_close_seconds, default_timeout_ms, allow_private_network, updated_at)
     VALUES ('default',$1,$2,$3,$4,$5,$6,$7,clock_timestamp())
     ON CONFLICT (config_id) DO UPDATE SET
       obscura_executable_path=EXCLUDED.obscura_executable_path,
       chrome_executable_path=EXCLUDED.chrome_executable_path,
       cdp_url=EXCLUDED.cdp_url,
       headless=EXCLUDED.headless,
       idle_close_seconds=EXCLUDED.idle_close_seconds,
       default_timeout_ms=EXCLUDED.default_timeout_ms,
       allow_private_network=EXCLUDED.allow_private_network,
       updated_at=clock_timestamp()`,
    [obscuraPath, chromePath, cdpUrl, headless, idleCloseSeconds, defaultTimeoutMs, allowPrivateNetwork],
  );
  // Only recycle idle engines so in-flight scrapes are not abruptly aborted
  const state = getPoolState();
  for (const p of BROWSER_PROVIDERS) {
    if (state.engines[p].activeContexts === 0) {
      await closeEngineSlot(p);
    }
  }
  return { ok: true, config: await loadConfig(ctx) };
}

export async function status(ctx: AppContext) {
  const state = getPoolState();
  const config = await loadConfig(ctx);
  const obscuraBin = probeBinary(config.obscuraExecutablePath, OBSCURA_FALLBACKS);
  const chromeBin = probeBinary(config.chromeExecutablePath, CHROME_FALLBACKS);

  const buildEngineStatus = (provider: BrowserProvider, available: boolean, binaryOrEndpoint: string | null) => {
    const slot = state.engines[provider];
    return {
      provider,
      available,
      binaryOrEndpoint,
      running: Boolean(slot.browser && slot.browser.isConnected()),
      activeContexts: slot.activeContexts,
      totalContextsServed: slot.totalContextsServed,
      lastLaunchAt: slot.lastLaunchAt,
      lastError: slot.lastError,
    };
  };

  const engines = {
    obscura: buildEngineStatus('obscura', Boolean(obscuraBin), obscuraBin),
    chrome: buildEngineStatus('chrome', Boolean(chromeBin), chromeBin),
    cdp: buildEngineStatus('cdp', Boolean(config.cdpUrl), config.cdpUrl),
  };

  return {
    runningCount: Object.values(engines).filter((e) => e.running).length,
    activeContexts: Object.values(engines).reduce((s, e) => s + e.activeContexts, 0),
    totalContextsServed: Object.values(engines).reduce((s, e) => s + e.totalContextsServed, 0),
    engines,
    config,
  };
}

export async function close_browser(_ctx: AppContext, input?: { provider?: BrowserProvider }) {
  if (input?.provider) {
    const p = assertProvider(input.provider);
    await closeEngineSlot(p);
    return { closed: true, provider: p };
  }
  await closeAllEngines();
  return { closed: true, provider: 'all' };
}


export async function list_providers(ctx: AppContext) {
  const st = await status(ctx);
  return {
    settingsLink: { label: ctx.t('manageLink'), route: 'settings', params: { tab: 'browser' } },
    providers: [
      {
        id: 'chrome' as BrowserProvider,
        label: 'Google Chrome',
        description: '兼容性最好，适合复杂交互与强风控站点',
        available: Boolean(st.engines.chrome.available),
        hint: st.engines.chrome.available ? undefined : '未检测到本地 Chrome 可执行文件',
      },
      {
        id: 'obscura' as BrowserProvider,
        label: 'Obscura',
        description: '轻量低占用，适合常态化并发网页抓取',
        available: Boolean(st.engines.obscura.available),
        hint: st.engines.obscura.available ? undefined : '未检测到 Obscura 可执行文件',
      },
      {
        id: 'cdp' as BrowserProvider,
        label: '远程浏览器（CDP）',
        description: '连接外部自建远程浏览器实例',
        available: Boolean(st.engines.cdp.available),
        hint: st.engines.cdp.available ? undefined : '需先在「系统设置 → 浏览器引擎」配置 CDP 地址',
      },
    ],
  };
}

export async function consumers_overview(ctx: AppContext, input: { days?: number } = {}) {
  const days = Math.max(1, Math.min(90, Number(input.days ?? 7)));
  const [dependents, statsRes] = await Promise.all([
    ctx.graph.dependents().catch(() => []),
    ctx.db
      .query(
        `SELECT caller_key,
                count(*)::int AS calls,
                count(*) FILTER (WHERE ok)::int AS ok_calls,
                coalesce(avg(latency_ms), 0)::int AS avg_latency_ms,
                array_agg(DISTINCT provider) AS providers,
                max(created_at) AS last_used_at
         FROM browser_usage
         WHERE created_at >= now() - ($1::int || ' days')::interval
         GROUP BY caller_key`,
        [days],
        200,
      )
      .catch(() => ({ rows: [] as Record<string, unknown>[] })),
  ]);

  const statByKey = new Map<string, Record<string, unknown>>();
  for (const r of statsRes.rows) {
    statByKey.set(String(r.caller_key || ''), r);
  }

  const seen = new Set<string>();
  const items: Array<Record<string, unknown>> = [];
  for (const dep of dependents) {
    const key = dep.fromKind === 'record' ? `record:${dep.fromId}` : `app:${dep.fromId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const st = statByKey.get(key);
    const calls = Number(st?.calls ?? 0);
    const okCalls = Number(st?.ok_calls ?? 0);
    items.push({
      key,
      fromKind: dep.fromKind,
      fromId: dep.fromId,
      appId: dep.appId,
      recordType: dep.recordType ?? null,
      title: dep.title || dep.fromId,
      via: dep.via,
      calls,
      okCalls,
      successRate: calls > 0 ? Math.round((okCalls / calls) * 100) : null,
      avgLatencyMs: Number(st?.avg_latency_ms ?? 0),
      providers: Array.isArray(st?.providers) ? (st.providers as unknown[]) : [],
      lastUsedAt: st?.last_used_at ?? null,
    });
  }

  // Also include runtime-only callers if any (e.g. browser self test bench)
  for (const [k, st] of statByKey.entries()) {
    if (seen.has(k)) continue;
    const calls = Number(st.calls ?? 0);
    const okCalls = Number(st.ok_calls ?? 0);
    items.push({
      key: k,
      fromKind: k.startsWith('record:') ? 'record' : 'app',
      fromId: k.replace(/^(app|record):/, ''),
      appId: k === 'app:browser' ? 'browser' : k.replace(/^(app|record):/, '').split(':')[0],
      recordType: null,
      title: k === 'app:browser' ? '浏览器兼容性测试台' : k,
      via: 'runtime',
      calls,
      okCalls,
      successRate: calls > 0 ? Math.round((okCalls / calls) * 100) : null,
      avgLatencyMs: Number(st.avg_latency_ms ?? 0),
      providers: Array.isArray(st.providers) ? (st.providers as unknown[]) : [],
      lastUsedAt: st.last_used_at ?? null,
    });
  }

  return { days, items };
}


export interface RedactedSetCookieMeta {
  name: string;
  valueLength: number;
  domain: string | null;
  path: string | null;
  maxAge: number | null;
  expires: string | null;
  httpOnly: boolean;
  secure: boolean;
  isClearing: boolean;
}

export interface ProbeWithCredentialsInput {
  url: string;
  method?: 'GET' | 'HEAD';
  cookieHeader?: string;
  allowedDomains?: string[];
  extraHeaders?: Record<string, string>;
  useProxy?: boolean;
  timeoutMs?: number;
  includeHtml?: boolean;
  htmlQuery?: string;
  redactValues?: string[];
}

export interface ProbeWithCredentialsResult {
  url: string;
  method: 'GET' | 'HEAD';
  status: number;
  contentType: string;
  headers: Record<string, string>;
  redirectChain: Array<{ url: string; status: number; location: string; droppedCookies?: boolean }>;
  title: string;
  text: string;
  htmlLength: number;
  htmlSnippet?: string;
  antiBotSuspected: boolean;
  antiBotHint: string | null;
  durationMs: number;
  setCookiesMeta: RedactedSetCookieMeta[];
  rawSetCookies: string[];
}

function hostMatchesAllowedDomains(hostname: string, allowedDomains: string[]): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\.+/, '');
  if (!h) return false;
  for (const raw of allowedDomains) {
    const d = String(raw || '').trim().toLowerCase().replace(/^\.+/, '').replace(/\/.*$/, '');
    if (!d) continue;
    if (h === d || h.endsWith('.' + d)) return true;
  }
  return false;
}

function parseSetCookieMeta(rawSetCookies: string[]): RedactedSetCookieMeta[] {
  const out: RedactedSetCookieMeta[] = [];
  for (const sc of rawSetCookies) {
    const parts = String(sc || '').split(';').map((p) => p.trim()).filter(Boolean);
    if (!parts.length) continue;
    const eq = parts[0].indexOf('=');
    if (eq <= 0) continue;
    const name = parts[0].slice(0, eq).trim();
    const val = parts[0].slice(eq + 1).trim();
    let domain: string | null = null;
    let path: string | null = null;
    let maxAge: number | null = null;
    let expires: string | null = null;
    let httpOnly = false;
    let secure = false;
    for (let i = 1; i < parts.length; i += 1) {
      const attr = parts[i];
      const lower = attr.toLowerCase();
      if (lower.startsWith('domain=')) domain = attr.slice(7).trim() || null;
      else if (lower.startsWith('path=')) path = attr.slice(5).trim() || null;
      else if (lower.startsWith('max-age=')) {
        const n = Number(attr.slice(8).trim());
        if (Number.isFinite(n)) maxAge = n;
      } else if (lower.startsWith('expires=')) expires = attr.slice(8).trim() || null;
      else if (lower === 'httponly') httpOnly = true;
      else if (lower === 'secure') secure = true;
    }
    const isClearing =
      !val ||
      val.toLowerCase() === 'deleted' ||
      (maxAge !== null && maxAge <= 0) ||
      Boolean(expires && expires.includes('1970'));
    out.push({
      name,
      valueLength: val.length,
      domain,
      path,
      maxAge,
      expires,
      httpOnly,
      secure,
      isClearing,
    });
  }
  return out;
}

function redactStrings(input: string, secrets: string[]): string {
  let out = String(input ?? '');
  if (!out) return out;
  for (const s of secrets) {
    if (!s || s.length < 6) continue;
    if (out.includes(s)) out = out.split(s).join('<REDACTED>');
  }
  return out;
}

/**
 * Internal credential-bound read-only HTTP probe helper (intentionally NOT declared as a public action).
 * Consumers (e.g. accounts.probe_endpoint) MUST enforce domain allowlists and strip rawSetCookies before returning to callers.
 */
export async function probeWithCredentials(
  ctx: AppContext,
  input: ProbeWithCredentialsInput,
): Promise<ProbeWithCredentialsResult> {
  const method = (input.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    throw new Error('INVALID_PROBE_METHOD: 仅允许只读方法 GET 或 HEAD');
  }
  const startedAt = Date.now();
  const cfg = await loadConfig(ctx);
  const timeoutMs = Math.min(60000, Math.max(3000, Number(input.timeoutMs ?? 20000)));
  let currentUrl = String(input.url || '').trim();
  if (!/^https?:\/\//i.test(currentUrl)) {
    throw new Error('INVALID_URL: 仅支持 http/https 地址');
  }
  const allowedDomains = Array.isArray(input.allowedDomains)
    ? input.allowedDomains.map((d) => String(d || '').trim()).filter(Boolean)
    : [];
  const initialHost = new URL(currentUrl).hostname;
  if (allowedDomains.length > 0 && !hostMatchesAllowedDomains(initialHost, allowedDomains)) {
    throw new Error(`PROBE_DOMAIN_NOT_ALLOWED: 目标域名 ${initialHost} 不在站点白名单内`);
  }

  const redirectChain: Array<{ url: string; status: number; location: string; droppedCookies?: boolean }> = [];
  const extra: Record<string, unknown> =
    input.useProxy && ctx.proxyUrl ? { dispatcher: new ProxyAgent(ctx.proxyUrl) } : {};
  let resp: Response | null = null;
  let sendCookie = Boolean(input.cookieHeader);

  for (let hop = 0; hop <= 6; hop += 1) {
    const parsed = new URL(currentUrl);
    if (!cfg.allowPrivateNetwork && isPrivateOrLocalHostname(parsed.hostname)) {
      throw new Error(`PRIVATE_NETWORK_BLOCKED: 当前禁止访问内网或本机地址 (${parsed.hostname})`);
    }
    const headers: Record<string, string> = {
      'user-agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      accept: 'application/json, text/html, application/xhtml+xml, text/plain, */*',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      ...(input.extraHeaders ?? {}),
    };
    if (sendCookie && input.cookieHeader) {
      headers.cookie = input.cookieHeader;
    }
    resp = await fetch(currentUrl, {
      method,
      redirect: 'manual',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      ...extra,
    } as RequestInit);
    const loc = resp.headers.get('location');
    if (resp.status >= 300 && resp.status < 400 && loc && hop < 6) {
      const nextUrl = new URL(loc, currentUrl).toString();
      const nextHost = new URL(nextUrl).hostname;
      let droppedCookies = false;
      if (sendCookie && allowedDomains.length > 0 && !hostMatchesAllowedDomains(nextHost, allowedDomains)) {
        sendCookie = false;
        droppedCookies = true;
      }
      redirectChain.push({
        url: currentUrl,
        status: resp.status,
        location: nextUrl,
        ...(droppedCookies ? { droppedCookies: true } : {}),
      });
      await resp.arrayBuffer().catch(() => {});
      currentUrl = nextUrl;
      continue;
    }
    break;
  }

  if (!resp) throw new Error('HTTP_FETCH_EMPTY');
  const anyHeaders = resp.headers as unknown as { getSetCookie?: () => string[] };
  const rawSetCookies = typeof anyHeaders.getSetCookie === 'function'
    ? anyHeaders.getSetCookie().filter(Boolean)
    : (resp.headers.get('set-cookie') ? [String(resp.headers.get('set-cookie'))] : []);
  const setCookiesMeta = parseSetCookieMeta(rawSetCookies);

  // Collect newly issued cookie values for redaction too
  const redactList = [...(input.redactValues ?? [])];
  for (const sc of rawSetCookies) {
    const first = sc.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      const val = first.slice(eq + 1).trim();
      if (val.length >= 6) redactList.push(val);
    }
  }

  const contentType = resp.headers.get('content-type') || '';
  const rawBody = method === 'HEAD' ? '' : await resp.text();
  const isHtml = method !== 'HEAD' && (/html/i.test(contentType) || /<!doctype html|<html\b/i.test(rawBody.slice(0, 500)));
  const meta = isHtml ? extractHtmlMetaAndLinks(rawBody, currentUrl) : { title: '', feeds: [], links: [] };
  const plainText = method === 'HEAD'
    ? ''
    : isHtml
      ? rawBody
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : rawBody.trim();
  const diag = detectAntiBotSignals({
    status: resp.status,
    title: meta.title,
    text: plainText,
    html: rawBody,
    blockedApiCount: 0,
  });

  const safeHeaders: Record<string, string> = {};
  for (const hk of ['content-type', 'server', 'cache-control', 'etag', 'last-modified', 'cf-ray', 'x-powered-by', 'location']) {
    const hv = resp.headers.get(hk);
    if (hv) safeHeaders[hk] = redactStrings(hv, redactList);
  }

  return {
    url: redactStrings(currentUrl, redactList),
    method,
    status: resp.status,
    contentType,
    headers: safeHeaders,
    redirectChain: redirectChain.map((r) => ({
      ...r,
      url: redactStrings(r.url, redactList),
      location: redactStrings(r.location, redactList),
    })),
    title: redactStrings(meta.title, redactList),
    text: redactStrings(plainText.slice(0, 30000), redactList),
    htmlLength: rawBody.length,
    ...(input.includeHtml || input.htmlQuery
      ? { htmlSnippet: redactStrings(sliceHtmlSnippet(rawBody, input.htmlQuery), redactList) }
      : {}),
    antiBotSuspected: diag.suspected,
    antiBotHint: diag.hint,
    durationMs: Date.now() - startedAt,
    setCookiesMeta,
    rawSetCookies,
  };
}
