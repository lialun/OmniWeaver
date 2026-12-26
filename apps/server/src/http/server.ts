import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { PLATFORM_VERSION, type JsonValue } from '../apps/contracts.ts';
import type { AppService } from '../apps/service.ts';
import type { EventBus } from '../events/bus.ts';
import type { DbService } from '../db/service.ts';
import type { AuditService } from '../kernel/audit.ts';
import type { FileService } from '../kernel/files.ts';
import type { GraphService } from '../kernel/graph.ts';
import type { Principal } from '../kernel/principal.ts';
import type { RecordService } from '../kernel/records.ts';
import type { ExecutionKind, TelemetryService } from '../kernel/telemetry.ts';
import type { Vault } from '../persistence/vault.ts';
import type { SettingsStore } from '../persistence/settings.ts';
import type { McpStore } from '../persistence/mcp-store.ts';
import { createDevMcpServer, mcpSessionStore, SkillGate } from '../mcp/dev-server.ts';
import {
  baseLanguageOf,
  isValidBcp47,
  localeDirectionOf,
  normalizeLocaleTag,
  PLATFORM_LOCALES,
} from '../apps/i18n.ts';

export type ServerDeps = {
  signingSecret: string;
  apiToken?: string;
  publicBaseUrl?: string;
  webAllowedHosts?: string;
  webDistDir?: string;
  apps: AppService;
  records: RecordService;
  graph: GraphService;
  files: FileService;
  audit: AuditService;
  dbService: DbService;
  eventBus: EventBus;
  vault: Vault;
  settings: SettingsStore;
  mcpStore: McpStore;
  telemetry?: TelemetryService;
  onError?: (error: unknown) => void;
};

const WEB_STATIC_MIMES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function normalizeHostEntry(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s.includes(':')) {
    const bare = s.replace(/^\[|\]$/g, '');
    return /^[0-9a-f:]+$/.test(bare) ? `[${bare}]` : null;
  }
  return /^[a-z0-9][a-z0-9.-]*$/.test(s) ? s : null;
}

export function buildAllowedWorkbenchHosts(options?: {
  publicBaseUrl?: string;
  webAllowedHosts?: string;
}): Set<string> {
  const hosts = new Set<string>(['localhost', '127.0.0.1', '[::1]']);
  if (options?.publicBaseUrl?.trim()) {
    let parsed: URL;
    try {
      parsed = new URL(options.publicBaseUrl.trim());
    } catch {
      throw new Error('INVALID_WORKBENCH_PUBLIC_HOST');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('INVALID_WORKBENCH_PUBLIC_HOST');
    }
    const norm = normalizeHostEntry(parsed.hostname);
    if (!norm) throw new Error('INVALID_WORKBENCH_PUBLIC_HOST');
    hosts.add(norm);
  }
  if (options?.webAllowedHosts?.trim()) {
    for (const part of options.webAllowedHosts.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const norm = normalizeHostEntry(trimmed);
      if (!norm) throw new Error('INVALID_WORKBENCH_ALLOWED_HOST');
      hosts.add(norm);
    }
  }
  return hosts;
}

function extractRequestHostname(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw) return null;
  if (raw.startsWith('[')) {
    const m = /^(\[[0-9a-f:]+\])(?::\d+)?$/.exec(raw);
    return m ? m[1]! : null;
  }
  const m = /^([a-z0-9][a-z0-9.-]*)(?::\d+)?$/.exec(raw);
  return m ? m[1]! : null;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

async function readRawBodyBuffer(req: IncomingMessage, maxBytes = 32 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Request body too large'), { status: 413, code: 'BODY_TOO_LARGE' });
    }
    chunks.push(buf);
  }
  return chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
}

async function readRawBodyText(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const buf = await readRawBodyBuffer(req, maxBytes);
  return buf.length ? buf.toString('utf8') : '';
}

async function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  const text = (await readRawBodyText(req, maxBytes)).trim();
  if (!text) return {};
  return JSON.parse(text);
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

const STANDALONE_PAGE_STYLE = `<style>
:root {
  color-scheme: light;
  --omni-brand: #14b8a6;
  --omni-bg: #f8fafc;
  --omni-surface: #ffffff;
  --omni-surface-subtle: #fafbfc;
  --omni-surface-2: #f1f5f9;
  --omni-surface-3: #e2e8f0;
  --omni-backdrop: rgba(15, 23, 42, 0.45);
  --omni-text: #0f172a;
  --omni-text-2: #334155;
  --omni-text-3: #475569;
  --omni-muted: #64748b;
  --omni-muted-weak: #94a3b8;
  --omni-on-solid: #ffffff;
  --omni-border-soft: #eef2f6;
  --omni-border: #e2e8f0;
  --omni-border-strong: #cbd5e1;
  --omni-hover: rgba(15, 23, 42, 0.05);
  --omni-active: rgba(15, 23, 42, 0.08);
  --omni-ring: rgba(37, 99, 235, 0.16);
  --omni-accent: #2563eb;
  --omni-accent-solid: #2563eb;
  --omni-accent-solid-hover: #1d4ed8;
  --omni-accent-soft: #eff6ff;
  --omni-accent-border: #bfdbfe;
  --omni-ok: #15803d;
  --omni-ok-solid: #16a34a;
  --omni-ok-soft: #dcfce7;
  --omni-ok-border: #86efac;
  --omni-warn: #b45309;
  --omni-warn-solid: #b45309;
  --omni-warn-soft: #fef3c7;
  --omni-warn-border: #fcd34d;
  --omni-danger: #b91c1c;
  --omni-danger-solid: #dc2626;
  --omni-danger-soft: #fee2e2;
  --omni-danger-border: #fecaca;
  --omni-ai: #6d28d9;
  --omni-ai-soft: #f5f3ff;
  --omni-ai-border: #ddd6fe;
  --omni-chart-1: #2563eb;
  --omni-chart-2: #0d9488;
  --omni-chart-3: #7c3aed;
  --omni-chart-4: #d97706;
  --omni-chart-5: #059669;
  --omni-chart-6: #e11d48;
  --omni-shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.05);
  --omni-shadow-md: 0 8px 24px rgba(15, 23, 42, 0.08);
  --omni-shadow-lg: 0 20px 44px rgba(15, 23, 42, 0.22);
  --omni-radius: 12px;
  --omni-page-max: 1080px;
  --omni-font: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --omni-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --omni-safe-bottom: env(safe-area-inset-bottom, 0px);
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --omni-brand: #2dd4bf;
  --omni-bg: #0e131d;
  --omni-surface: #151c28;
  --omni-surface-subtle: #121823;
  --omni-surface-2: #1c2534;
  --omni-surface-3: #253042;
  --omni-backdrop: rgba(2, 6, 23, 0.68);
  --omni-text: #f1f5f9;
  --omni-text-2: #cbd5e1;
  --omni-text-3: #a8b6c8;
  --omni-muted: #8b9bb0;
  --omni-muted-weak: #64748b;
  --omni-on-solid: #ffffff;
  --omni-border-soft: rgba(148, 163, 184, 0.11);
  --omni-border: rgba(148, 163, 184, 0.18);
  --omni-border-strong: rgba(148, 163, 184, 0.32);
  --omni-hover: rgba(148, 163, 184, 0.1);
  --omni-active: rgba(148, 163, 184, 0.16);
  --omni-ring: rgba(96, 165, 250, 0.24);
  --omni-accent: #60a5fa;
  --omni-accent-solid: #2563eb;
  --omni-accent-solid-hover: #2f6de5;
  --omni-accent-soft: rgba(59, 130, 246, 0.16);
  --omni-accent-border: rgba(96, 165, 250, 0.34);
  --omni-ok: #4ade80;
  --omni-ok-solid: #22c55e;
  --omni-ok-soft: rgba(34, 197, 94, 0.15);
  --omni-ok-border: rgba(74, 222, 128, 0.32);
  --omni-warn: #fbbf24;
  --omni-warn-solid: #d97706;
  --omni-warn-soft: rgba(245, 158, 11, 0.15);
  --omni-warn-border: rgba(251, 191, 36, 0.34);
  --omni-danger: #f87171;
  --omni-danger-solid: #dc2626;
  --omni-danger-soft: rgba(239, 68, 68, 0.16);
  --omni-danger-border: rgba(248, 113, 113, 0.36);
  --omni-ai: #c084fc;
  --omni-ai-soft: rgba(168, 85, 247, 0.16);
  --omni-ai-border: rgba(192, 132, 252, 0.34);
  --omni-chart-1: #60a5fa;
  --omni-chart-2: #2dd4bf;
  --omni-chart-3: #a78bfa;
  --omni-chart-4: #fbbf24;
  --omni-chart-5: #34d399;
  --omni-chart-6: #fb7185;
  --omni-shadow-sm: 0 1px 2px rgba(2, 6, 23, 0.42);
  --omni-shadow-md: 0 10px 28px rgba(2, 6, 23, 0.56);
  --omni-shadow-lg: 0 22px 52px rgba(2, 6, 23, 0.68);
}
</style>`;

function buildStandalonePageBridge(appId: string, pageId: string, pageToken: string): string {
  return `<script>
(function () {
  var APP_ID = ${JSON.stringify(appId)};
  var PAGE_ID = ${JSON.stringify(pageId)};
  var PAGE_TOKEN = ${JSON.stringify(pageToken)};
  var THEME_KEY = 'omniweaver.theme';
  var themeListeners = new Set();
  function readThemeMode() {
    try {
      var v = localStorage.getItem(THEME_KEY);
      if (v === 'light' || v === 'dark' || v === 'system') return v;
    } catch (_e) {}
    return 'system';
  }
  function resolveTheme(mode) {
    if (mode === 'light' || mode === 'dark') return mode;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  var currentThemeMode = readThemeMode();
  var currentTheme = resolveTheme(currentThemeMode);
  function applyTheme(mode) {
    currentThemeMode = mode;
    currentTheme = resolveTheme(mode);
    document.documentElement.setAttribute('data-theme', currentTheme);
    document.documentElement.setAttribute('data-theme-mode', currentThemeMode);
    document.documentElement.style.colorScheme = currentTheme;
    themeListeners.forEach(function (fn) {
      try { fn({ theme: currentTheme, mode: currentThemeMode }); } catch (_e) {}
    });
  }
  applyTheme(currentThemeMode);
  if (window.matchMedia) {
    var mql = window.matchMedia('(prefers-color-scheme: dark)');
    if (mql.addEventListener) mql.addEventListener('change', function () { if (currentThemeMode === 'system') applyTheme('system'); });
  }
  window.addEventListener('storage', function (ev) {
    if (ev.key === THEME_KEY) applyTheme(readThemeMode());
    if (ev.key === LOCALE_KEY) applyLocale(readLocale());
  });
  var LOCALE_KEY = 'omniweaver.locale';
  var localeListeners = new Set();
  var appLocaleBundles = {};
  var appDefaultLocale = 'en';
  var syncedAppLocalesRef = null;
  function syncAppLocaleBundles() {
    var src = window.__OMNI_APP_LOCALES__;
    if (!src || src === syncedAppLocalesRef) return;
    syncedAppLocalesRef = src;
    if (src.defaultLocale) appDefaultLocale = String(src.defaultLocale);
    var msgs = src.messages && typeof src.messages === 'object' ? src.messages : null;
    if (msgs) {
      for (var loc in msgs) {
        appLocaleBundles[loc] = Object.assign({}, msgs[loc], appLocaleBundles[loc] || {});
      }
    }
  }
  function normLocale(raw) {
    var s = String(raw || '').trim().replace(/_/g, '-');
    if (!s) return 'en';
    if (s.toLowerCase() === 'zh') return 'zh-CN';
    return s;
  }
  function baseOf(loc) { return normLocale(loc).split('-')[0].toLowerCase(); }
  function dirOf(loc) {
    var b = baseOf(loc);
    return (b === 'ar' || b === 'he' || b === 'fa' || b === 'ur') ? 'rtl' : 'ltr';
  }
  function readLocale() {
    try {
      var v = localStorage.getItem(LOCALE_KEY);
      if (v) return normLocale(v);
    } catch (_e) {}
    return normLocale(navigator.language || 'en');
  }
  var currentLocale = readLocale();
  function lookupOrder(keys, loc, defLoc) {
    var map = {};
    for (var i = 0; i < keys.length; i++) map[keys[i].replace(/_/g, '-').toLowerCase()] = keys[i];
    var out = [], seen = {};
    function push(k) { if (map[k] && !seen[map[k]]) { seen[map[k]] = true; out.push(map[k]); } }
    function fam(tag) {
      if (!tag) return;
      var n = String(tag).trim().replace(/_/g, '-').toLowerCase();
      var b = n.split('-')[0];
      push(n);
      if (b !== n) push(b);
      for (var lk in map) {
        if ((lk === b || lk.indexOf(b + '-') === 0) && !seen[map[lk]]) { seen[map[lk]] = true; out.push(map[lk]); }
      }
    }
    fam(loc); fam(defLoc); fam('en'); fam('zh-CN');
    for (var j = 0; j < keys.length; j++) if (!seen[keys[j]]) { seen[keys[j]] = true; out.push(keys[j]); }
    return out;
  }
  function interp(tpl, params) {
    if (!params) return tpl;
    return String(tpl).replace(/\\{([a-zA-Z0-9_.-]+)\\}/g, function (_, k) {
      return params[k] === undefined || params[k] === null ? '' : String(params[k]);
    });
  }
  function tFn(key, params, fallback) {
    syncAppLocaleBundles();
    var order = lookupOrder(Object.keys(appLocaleBundles), currentLocale, appDefaultLocale);
    for (var i = 0; i < order.length; i++) {
      var v = appLocaleBundles[order[i]] && appLocaleBundles[order[i]][key];
      if (typeof v === 'string' && v.length > 0) return interp(v, params);
    }
    return interp(fallback !== undefined ? fallback : key, params);
  }
  function localizeFn(val, fallback) {
    syncAppLocaleBundles();
    if (val === undefined || val === null) return fallback || '';
    if (typeof val === 'string') return val.trim() || fallback || '';
    var keys = Object.keys(val);
    var order = lookupOrder(keys, currentLocale, appDefaultLocale);
    for (var i = 0; i < order.length; i++) {
      var s = val[order[i]];
      if (typeof s === 'string' && s.trim()) return s.trim();
    }
    return fallback || '';
  }
  function applyDom(root) {
    syncAppLocaleBundles();
    var el = root || document;
    el.querySelectorAll('[data-i18n]').forEach(function (n) { n.textContent = tFn(n.getAttribute('data-i18n')); });
    el.querySelectorAll('[data-i18n-placeholder]').forEach(function (n) { n.setAttribute('placeholder', tFn(n.getAttribute('data-i18n-placeholder'))); });
    el.querySelectorAll('[data-i18n-title]').forEach(function (n) { n.setAttribute('title', tFn(n.getAttribute('data-i18n-title'))); });
    el.querySelectorAll('[data-i18n-aria-label]').forEach(function (n) { n.setAttribute('aria-label', tFn(n.getAttribute('data-i18n-aria-label'))); });
  }
  function applyLocale(next) {
    currentLocale = normLocale(next);
    document.documentElement.lang = currentLocale;
    document.documentElement.dir = dirOf(currentLocale);
    applyDom(document);
    localeListeners.forEach(function (fn) { try { fn({ locale: currentLocale, base: baseOf(currentLocale), dir: dirOf(currentLocale) }); } catch (_e) {} });
  }
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', function () { syncAppLocaleBundles(); applyDom(document); });
  }
  applyLocale(currentLocale);
  async function callApi(path, method, body) {
    var resp = await fetch(path, {
      method: method || 'GET',
      headers: {
        'content-type': 'application/json',
        'x-omni-page-token': PAGE_TOKEN
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    var data = await resp.json().catch(function () { return {}; });
    if (!resp.ok) throw new Error(data.message || data.error || ('HTTP ' + resp.status));
    return data;
  }
  window.omni = {
    isStandalone: true,
    isModal: false,
    appId: APP_ID,
    pageId: PAGE_ID,
    slot: 'standalone',
    theme: {
      get: function () { return currentTheme; },
      getMode: function () { return currentThemeMode; },
      onChange: function (cb) {
        themeListeners.add(cb);
        return function () { themeListeners.delete(cb); };
      }
    },
    i18n: {
      get locale() { return currentLocale; },
      get: function () { return currentLocale; },
      getBase: function () { return baseOf(currentLocale); },
      getDir: function () { return dirOf(currentLocale); },
      register: function (bundles, opts) {
        syncAppLocaleBundles();
        if (bundles && typeof bundles === 'object') {
          for (var k in bundles) appLocaleBundles[k] = Object.assign({}, appLocaleBundles[k] || {}, bundles[k]);
        }
        if (opts && opts.defaultLocale) appDefaultLocale = opts.defaultLocale;
        applyDom(document);
      },
      t: tFn,
      localize: localizeFn,
      applyDom: applyDom,
      onChange: function (cb) {
        localeListeners.add(cb);
        return function () { localeListeners.delete(cb); };
      }
    },
    action: async function (actionId, input) {
      var dot = String(actionId).indexOf('.');
      var app = actionId.slice(0, dot);
      var act = actionId.slice(dot + 1);
      return callApi('/p/_rpc/action/' + encodeURIComponent(app) + '/' + encodeURIComponent(act), 'POST', { input: input || {} });
    },
    storage: {
      get: async function (key) {
        var r = await callApi('/p/_rpc/storage/' + encodeURIComponent(key), 'GET');
        return r.value;
      },
      set: async function (key, value) {
        return callApi('/p/_rpc/storage/' + encodeURIComponent(key), 'PUT', { value: value });
      },
      remove: async function (key) {
        return callApi('/p/_rpc/storage/' + encodeURIComponent(key), 'DELETE');
      }
    },
    fileUrl: function (relPath) {
      var clean = String(relPath || '').replace(/^\\/+/, '');
      return '/files/apps/' + encodeURIComponent(APP_ID) + '/' + clean + '?pt=' + encodeURIComponent(PAGE_TOKEN);
    }
  };
})();
</script>`;
}

export function createApiServer(deps: ServerDeps) {
  const skillGate = new SkillGate();

  const devMcpHandler = toNodeHandler(
    createMcpHandler(
      () =>
        createDevMcpServer({
          apps: deps.apps,
          records: deps.records,
          graph: deps.graph,
          audit: deps.audit,
          dbService: deps.dbService,
          eventBus: deps.eventBus,
          vault: deps.vault,
          telemetry: deps.telemetry,
          skillGate,
        }),
      {
        legacy: 'stateless',
        onerror: deps.onError,
        responseMode: 'auto',
        maxRequestBodySize: 4 * 1024 * 1024,
      },
    ),
  );

  const allowedWorkbenchHosts = buildAllowedWorkbenchHosts({
    publicBaseUrl: deps.publicBaseUrl,
    webAllowedHosts: deps.webAllowedHosts,
  });
  const resolvedWebDistDir = deps.webDistDir ? resolve(deps.webDistDir) : undefined;

  function isAllowedWorkbenchHost(req: IncomingMessage): boolean {
    const hostname = extractRequestHostname(req.headers.host);
    return Boolean(hostname && allowedWorkbenchHosts.has(hostname));
  }

  function isSameOriginBrowserRequest(req: IncomingMessage, requireUiHeader: boolean): boolean {
    if (!isAllowedWorkbenchHost(req)) return false;
    if (req.headers['sec-fetch-site'] === 'cross-site') return false;
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.length > 0) {
      const host = (req.headers.host ?? '').trim().toLowerCase();
      const lowerOrigin = origin.trim().toLowerCase();
      if (lowerOrigin !== `http://${host}` && lowerOrigin !== `https://${host}`) {
        return false;
      }
    }
    if (requireUiHeader && req.headers['x-omniweaver-ui'] !== '1') {
      return false;
    }
    return true;
  }

  async function tryServeWebStatic(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    method: string,
  ): Promise<boolean> {
    if (!resolvedWebDistDir || (method !== 'GET' && method !== 'HEAD')) {
      return false;
    }
    const indexFile = join(resolvedWebDistDir, 'index.html');
    const indexStat = await stat(indexFile).catch(() => undefined);
    if (!indexStat?.isFile()) {
      return false;
    }
    if (!isAllowedWorkbenchHost(req)) {
      const reqHost = extractRequestHostname(req.headers.host) ?? 'unknown';
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(
        `403 Forbidden — Host "${reqHost}" is not in OmniWeaver's allowed workbench hosts (DNS-rebinding protection).\n\n` +
          `To access the Web Workbench via LAN IP, NAS hostname, Tailscale, or a reverse-proxy domain, add "${reqHost}" to WEB_ALLOWED_HOSTS (comma-separated) or set PUBLIC_BASE_URL in your .env / compose.yaml and restart the container.`,
      );
      return true;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      sendJson(res, 400, { error: 'INVALID_PATH' });
      return true;
    }
    if (decodedPath.includes('\0')) {
      sendJson(res, 400, { error: 'INVALID_PATH' });
      return true;
    }

    const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const candidate = resolve(resolvedWebDistDir, rel);
    const withinDist =
      candidate === indexFile || candidate.startsWith(`${resolvedWebDistDir}${sep}`);

    let targetPath = indexFile;
    let targetStat = indexStat;
    let immutableAsset = false;

    if (withinDist && candidate !== indexFile) {
      const st = await stat(candidate).catch(() => undefined);
      if (st?.isFile()) {
        targetPath = candidate;
        targetStat = st;
        immutableAsset = decodedPath.startsWith('/assets/');
      } else if (decodedPath.startsWith('/assets/')) {
        return false;
      }
    } else if (!withinDist) {
      sendJson(res, 403, { error: 'FORBIDDEN' });
      return true;
    }

    const ext = extname(targetPath).toLowerCase();
    const contentType =
      targetPath.endsWith(`${sep}LICENSE`)
        ? 'text/plain; charset=utf-8'
        : WEB_STATIC_MIMES[ext] ?? 'application/octet-stream';
    const etag = `W/"${targetStat.size.toString(16)}-${Math.trunc(targetStat.mtimeMs).toString(16)}"`;
    const cacheControl = immutableAsset
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';

    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': cacheControl });
      res.end();
      return true;
    }

    res.writeHead(200, {
      'content-type': contentType,
      'content-length': targetStat.size,
      etag,
      'cache-control': cacheControl,
    });
    if (method === 'HEAD') {
      res.end();
      return true;
    }
    await new Promise<void>((resolveStream, rejectStream) => {
      const stream = createReadStream(targetPath);
      stream.on('error', rejectStream);
      res.on('close', resolveStream);
      stream.on('end', resolveStream);
      stream.pipe(res);
    });
    return true;
  }

  function signPageToken(appId: string, pageRecordId: string): string {
    const payload = Buffer.from(JSON.stringify({ appId, pageRecordId })).toString('base64url');
    const sig = createHmac('sha256', deps.signingSecret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  const workbenchFileToken = (() => {
    const payload = Buffer.from(JSON.stringify({ scope: 'workbench_files' })).toString('base64url');
    const sig = createHmac('sha256', deps.signingSecret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  })();

  function verifyWorkbenchFileToken(token: string | undefined | null): boolean {
    if (!token || typeof token !== 'string') return false;
    return safeEqual(token, workbenchFileToken);
  }

  function verifyPageToken(token: string | undefined | null): { appId: string; pageRecordId: string } | null {
    if (!token || typeof token !== 'string') return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = createHmac('sha256', deps.signingSecret).update(payload).digest('base64url');
    if (!safeEqual(expected, sig)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        appId?: string;
        pageRecordId?: string;
      };
      if (typeof parsed.appId === 'string' && typeof parsed.pageRecordId === 'string') {
        return { appId: parsed.appId, pageRecordId: parsed.pageRecordId };
      }
      return null;
    } catch {
      return null;
    }
  }

  async function resolvePagePrincipal(token: string | undefined): Promise<Principal | null> {
    const verified = verifyPageToken(token);
    if (!verified) return null;
    const targets = await deps.graph.getAllowedTargets('record', verified.pageRecordId);
    return {
      kind: 'page',
      pageId: verified.pageRecordId,
      appId: verified.appId,
      allowedApps: targets.apps,
      allowedRecords: targets.records,
    };
  }

  async function authenticateBearer(req: IncomingMessage, url?: URL): Promise<boolean> {
    const auth = req.headers.authorization;
    const token =
      auth?.startsWith('Bearer ')
        ? auth.slice(7).trim()
        : url?.searchParams.get('token')?.trim() ?? '';
    if (!token) return false;
    if (deps.apiToken && safeEqual(token, deps.apiToken)) return true;
    const client = await deps.mcpStore.authenticate(token).catch(() => undefined);
    return Boolean(client);
  }

  function extractMcpSessionId(req: IncomingMessage): string {
    return typeof req.headers['mcp-session-id'] === 'string' && req.headers['mcp-session-id'].trim()
      ? `sid:${req.headers['mcp-session-id'].trim()}`
      : `tok:${createHash('sha256').update(String(req.headers.authorization ?? '')).digest('hex').slice(0, 16)}`;
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname;
      const method = req.method ?? 'GET';

      if (path === '/api/health' && method === 'GET') {
        sendJson(res, 200, { ok: true, version: PLATFORM_VERSION });
        return;
      }

      // --- 1. Standalone Public App Page Route (`/p/:appId/:pageId`) ---
      const publicPageMatch = /^\/p\/([a-z][a-z0-9_-]{0,63})\/([a-zA-Z0-9_-]{1,80})$/.exec(path);
      if (publicPageMatch && method === 'GET') {
        const [, appId, pageKey] = publicPageMatch;
        const extItems = await deps.apps.evaluateBlockExtensions('platform.page_host', {
          appId,
          pageKey,
        });
        let resolvedPage: { recordId: string; html: string } | null = null;
        for (const item of extItems) {
          const b = item.blocks;
          if (
            b &&
            typeof b === 'object' &&
            !Array.isArray(b) &&
            typeof (b as { recordId?: unknown }).recordId === 'string' &&
            typeof (b as { html?: unknown }).html === 'string'
          ) {
            resolvedPage = {
              recordId: (b as { recordId: string }).recordId,
              html: (b as { html: string }).html,
            };
            break;
          }
        }
        if (!resolvedPage) {
          sendJson(res, 404, { error: 'PAGE_NOT_FOUND', message: `Page not found: ${appId}/${pageKey}` });
          return;
        }
        const htmlDigest = createHash('sha256').update(resolvedPage.html).digest('hex').slice(0, 16);
        const compiled = await deps.apps.compiler.compileHtmlPage(
          resolvedPage.html,
          `${resolvedPage.recordId}@${htmlDigest}`,
        );
        const pageToken = signPageToken(appId, resolvedPage.recordId);
        const injected = `${STANDALONE_PAGE_STYLE}${buildStandalonePageBridge(appId, pageKey, pageToken)}`;
        const finalHtml = /<head[^>]*>/i.test(compiled.html)
          ? compiled.html.replace(/<head[^>]*>/i, (m) => `${m}\n<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">\n${injected}`)
          : `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">${injected}</head><body>${compiled.html}</body></html>`;
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'set-cookie': `omni_pt=${encodeURIComponent(pageToken)}; Path=/files/apps/${encodeURIComponent(appId)}; HttpOnly; SameSite=Lax`,
        });
        res.end(finalHtml);
        return;
      }

      // --- 2. Standalone Page Scoped RPC & Storage Endpoints (`/p/_rpc/*`, public mode, strictly allowlist-enforced) ---
      const publicActionMatch = /^\/p\/_rpc\/action\/([a-z][a-z0-9_-]{0,63})\/([a-z][a-z0-9_-]{0,63})$/.exec(path);
      if (publicActionMatch && method === 'POST') {
        const [, appId, actionName] = publicActionMatch;
        const pageToken = typeof req.headers['x-omni-page-token'] === 'string' ? req.headers['x-omni-page-token'] : undefined;
        const principal = await resolvePagePrincipal(pageToken);
        if (!principal) {
          sendJson(res, 401, { error: 'PAGE_TOKEN_INVALID' });
          return;
        }
        const body = (await readJsonBody(req)) as { input?: JsonValue };
        const result = await deps.apps.callAction(
          `${appId}.${actionName}`,
          (body?.input ?? {}) as JsonValue,
          { callerPrincipal: principal },
        );
        sendJson(res, 200, result);
        return;
      }

      const publicStorageMatch = /^\/p\/_rpc\/storage\/([^/]+)$/.exec(path);
      if (publicStorageMatch) {
        const pageToken = typeof req.headers['x-omni-page-token'] === 'string' ? req.headers['x-omni-page-token'] : undefined;
        const verified = verifyPageToken(pageToken);
        if (!verified) {
          sendJson(res, 401, { error: 'PAGE_TOKEN_INVALID' });
          return;
        }
        const storageKey = `page_storage:${verified.appId}:${decodeURIComponent(publicStorageMatch[1]).slice(0, 120)}`;
        if (method === 'GET') {
          const raw = await deps.settings.get(storageKey);
          sendJson(res, 200, { value: raw ? JSON.parse(raw) : null });
          return;
        }
        if (method === 'PUT') {
          const body = (await readJsonBody(req, 256 * 1024)) as { value?: JsonValue };
          await deps.settings.set(storageKey, JSON.stringify(body?.value ?? null));
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === 'DELETE') {
          await deps.settings.set(storageKey, 'null');
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // --- 3. Streaming Media & Isolated File Gateway (`/files/apps/:appId/*`) ---
      const filesMatch = /^\/files\/apps\/([a-zA-Z0-9_-]{1,64})\/(.+)$/.exec(path);
      if (filesMatch && (method === 'GET' || method === 'HEAD')) {
        const [, appId, encodedRel] = filesMatch;
        const relPath = encodedRel.split('/').map(decodeURIComponent).join('/');
        const authedByBearer = await authenticateBearer(req, url);
        const authedByWorkbench =
          isSameOriginBrowserRequest(req, false) ||
          (isAllowedWorkbenchHost(req) && verifyWorkbenchFileToken(url.searchParams.get('wt')));
        if (!authedByBearer && !authedByWorkbench) {
          const rawCookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : '';
          const cookiePt = rawCookie
            .split(';')
            .map((c) => c.trim())
            .find((c) => c.startsWith('omni_pt='))
            ?.slice('omni_pt='.length);
          const pt =
            url.searchParams.get('pt') ??
            (typeof req.headers['x-omni-page-token'] === 'string' ? req.headers['x-omni-page-token'] : null) ??
            (cookiePt ? decodeURIComponent(cookiePt) : null);
          const verifiedPage = verifyPageToken(pt);
          const allowedByPage = Boolean(verifiedPage && verifiedPage.appId === appId);
          if (!allowedByPage) {
            sendJson(res, 401, { error: 'UNAUTHORIZED' });
            return;
          }
        }
        await deps.files.serveHttp(req, res, appId, relPath);
        return;
      }

      // --- 4. Inbound App Webhooks (`/hooks/:appId/:hookId`) ---
      const hookMatch = /^\/hooks\/([a-z][a-z0-9_-]{0,63})\/([a-z][a-z0-9_-]{0,63})$/.exec(path);
      if (hookMatch) {
        const [, appId, hookId] = hookMatch;
        const app = await deps.apps.get(appId);
        const hook = app.manifest.triggers?.webhooks?.find((w) => w.id === hookId);
        if (!hook) {
          sendJson(res, 404, { error: 'WEBHOOK_NOT_FOUND' });
          return;
        }
        if (hook.auth !== 'none' && !(await authenticateBearer(req, url))) {
          sendJson(res, 401, { error: 'UNAUTHORIZED' });
          return;
        }
        const rawBody = method === 'GET' || method === 'HEAD' ? '' : await readRawBodyText(req);
        let body: unknown = null;
        if (rawBody.trim()) {
          try {
            body = JSON.parse(rawBody);
          } catch {
            body = rawBody;
          }
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers[k] = v;
        }
        const result = await deps.apps.handleWebhook(appId, hookId, {
          method,
          headers,
          query: Object.fromEntries(url.searchParams.entries()),
          body: (body ?? null) as JsonValue,
          rawBody,
        });
        const out = result.output;
        if (
          out &&
          typeof out === 'object' &&
          !Array.isArray(out) &&
          ('status' in out || 'headers' in out || 'body' in out)
        ) {
          const resp = out as {
            status?: number;
            headers?: Record<string, string>;
            body?: unknown;
          };
          const status = typeof resp.status === 'number' ? resp.status : 200;
          const respHeaders: Record<string, string> = {
            'cache-control': 'no-store',
            ...(resp.headers ?? {}),
          };
          if (typeof resp.body === 'string') {
            if (!respHeaders['content-type']) {
              respHeaders['content-type'] = 'text/plain; charset=utf-8';
            }
            res.writeHead(status, respHeaders);
            res.end(resp.body);
          } else if (resp.body instanceof Uint8Array || Buffer.isBuffer(resp.body)) {
            if (!respHeaders['content-type']) {
              respHeaders['content-type'] = 'application/octet-stream';
            }
            if (!respHeaders['content-length']) {
              respHeaders['content-length'] = String(resp.body.byteLength);
            }
            res.writeHead(status, respHeaders);
            res.end(Buffer.from(resp.body));
          } else if (resp.body === undefined || resp.body === null) {
            res.writeHead(status, respHeaders);
            res.end();
          } else {
            const payload = JSON.stringify(resp.body);
            if (!respHeaders['content-type']) {
              respHeaders['content-type'] = 'application/json; charset=utf-8';
            }
            res.writeHead(status, respHeaders);
            res.end(payload);
          }
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // --- 5. Unified External MCP Gateway (`/mcp`) — strictly Bearer token authenticated ---
      if (path === '/mcp') {
        if (!(await authenticateBearer(req))) {
          sendJson(res, 401, {
            error: 'UNAUTHORIZED',
            message: 'Missing or invalid MCP Bearer token. Generate one in Settings -> MCP Access.',
          });
          return;
        }
        const sid = extractMcpSessionId(req);
        await mcpSessionStore.run(sid, () => devMcpHandler(req, res));
        return;
      }

      // --- 6. Static Web Workbench Shell (`/` & SPA History Routes) ---
      if (!path.startsWith('/api/')) {
        if (await tryServeWebStatic(req, res, path, method)) {
          return;
        }
        sendJson(res, 404, { error: 'NOT_FOUND' });
        return;
      }

      // --- 6b. Exported Package `.zip` Download Stream (`/api/packages/download/:token`) ---
      const pkgDownloadMatch = /^\/api\/packages\/download\/([a-zA-Z0-9_-]{8,96})$/.exec(path);
      if (pkgDownloadMatch && method === 'GET') {
        if (!isSameOriginBrowserRequest(req, false) && !(await authenticateBearer(req, url))) {
          sendJson(res, 401, { error: 'UNAUTHORIZED' });
          return;
        }
        const exported = deps.apps.consumeExportedZip(pkgDownloadMatch[1]!);
        if (!exported) {
          sendJson(res, 404, { error: 'PACKAGE_DOWNLOAD_EXPIRED', message: 'Download token expired or not found.' });
          return;
        }
        const safeName = exported.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-length': exported.zip.byteLength,
          'content-disposition': `attachment; filename="${safeName}"`,
          'cache-control': 'no-store',
        });
        res.end(exported.zip);
        return;
      }

      // All `/api/*` Workbench routes require either a same-origin Workbench UI request or a valid MCP Bearer token
      if (!isSameOriginBrowserRequest(req, true) && !(await authenticateBearer(req, url))) {
        sendJson(res, 401, { error: 'UNAUTHORIZED' });
        return;
      }
      res.setHeader('x-omni-file-token', workbenchFileToken);

      // --- MCP Access Tokens API (`public.mcp_clients`) ---
      if (path === '/api/mcp-clients' && method === 'GET') {
        sendJson(res, 200, { items: await deps.mcpStore.list() });
        return;
      }
      if (path === '/api/mcp-clients' && method === 'POST') {
        const body = (await readJsonBody(req)) as { name?: string };
        const created = await deps.mcpStore.create({
          name: typeof body?.name === 'string' ? body.name : '',
        });
        sendJson(res, 201, created);
        return;
      }
      if (path.startsWith('/api/mcp-clients/') && method === 'DELETE') {
        const id = decodeURIComponent(path.slice('/api/mcp-clients/'.length)).trim();
        const revoked = await deps.mcpStore.revoke(id);
        if (!revoked) {
          sendJson(res, 404, { error: 'MCP_CLIENT_NOT_FOUND' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // --- UI Contributions & Extension Points API ---
      if (path === '/api/contributions' && method === 'GET') {
        sendJson(res, 200, await deps.apps.listContributions());
        return;
      }
      const extBlocksMatch = /^\/api\/extensions\/([a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_-]{0,63})\/blocks$/.exec(path);
      if (extBlocksMatch && method === 'POST') {
        const body = (await readJsonBody(req)) as { payload?: JsonValue };
        const items = await deps.apps.evaluateBlockExtensions(extBlocksMatch[1], (body?.payload ?? {}) as JsonValue);
        sendJson(res, 200, { items });
        return;
      }

      // --- Platform-Backed Iframe Storage Shim API ---
      const storageMatch = /^\/api\/storage\/([a-zA-Z0-9:_-]{1,80})\/([^/]+)$/.exec(path);
      if (storageMatch) {
        const scope = storageMatch[1];
        const itemKey = decodeURIComponent(storageMatch[2]).slice(0, 120);
        const fullKey = `ui_storage:${scope}:${itemKey}`;
        if (method === 'GET') {
          const raw = await deps.settings.get(fullKey);
          sendJson(res, 200, { value: raw ? JSON.parse(raw) : null });
          return;
        }
        if (method === 'PUT') {
          const body = (await readJsonBody(req, 512 * 1024)) as { value?: JsonValue };
          await deps.settings.set(fullKey, JSON.stringify(body?.value ?? null));
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === 'DELETE') {
          await deps.settings.set(fullKey, 'null');
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // --- Application Marketplace, `.zip` Staging & AI Package Copilot API ---
      if (path === '/api/registry' && method === 'GET') {
        const query = url.searchParams.get('query') ?? undefined;
        sendJson(res, 200, await deps.apps.listRegistry({ query }));
        return;
      }
      if (path === '/api/packages/stage-zip' && method === 'POST') {
        const ct = String(req.headers['content-type'] ?? '').toLowerCase();
        let zipBytes: Uint8Array;
        let filename =
          url.searchParams.get('filename')?.trim() ||
          (typeof req.headers['x-file-name'] === 'string' ? decodeURIComponent(req.headers['x-file-name']) : '') ||
          'package.zip';
        if (ct.includes('application/json')) {
          const body = (await readJsonBody(req, 48 * 1024 * 1024)) as { zipBase64?: string; filename?: string };
          if (!body?.zipBase64 || typeof body.zipBase64 !== 'string') {
            sendJson(res, 400, { error: 'ZIP_PAYLOAD_REQUIRED', message: 'zipBase64 is required.' });
            return;
          }
          zipBytes = Buffer.from(body.zipBase64, 'base64');
          if (typeof body.filename === 'string' && body.filename.trim()) filename = body.filename.trim();
        } else {
          zipBytes = await readRawBodyBuffer(req, 32 * 1024 * 1024);
        }
        sendJson(res, 200, deps.apps.stagePackageZip(zipBytes, filename));
        return;
      }
      if (path === '/api/packages/assistant-task' && method === 'POST') {
        const body = (await readJsonBody(req)) as {
          task: 'install' | 'upgrade' | 'import' | 'pack' | 'publish';
          appId?: string;
          stagedPackageId?: string;
          version?: string;
          changelog?: string;
        };
        sendJson(res, 200, await deps.apps.startPackageAssistantTask(body));
        return;
      }

      // --- Unified Applications API ---
      if (path === '/api/apps' && method === 'GET') {
        const query = url.searchParams.get('query') ?? undefined;
        sendJson(res, 200, await deps.apps.list({ query, limit: 200 }));
        return;
      }
      if (path === '/api/apps/schema' && method === 'GET') {
        sendJson(res, 200, deps.apps.schema());
        return;
      }
      if (path === '/api/apps' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 201, await deps.apps.create(body, 'ui'));
        return;
      }
      const appMatch = /^\/api\/apps\/([a-z][a-z0-9_-]{0,63})(?:\/(.*))?$/.exec(path);
      if (appMatch) {
        const [, appId, rest = ''] = appMatch;
        if (!rest && method === 'GET') {
          const app = await deps.apps.get(appId);
          sendJson(res, 200, {
            id: app.id,
            name: app.name,
            version: app.version,
            description: app.description,
            origin: app.origin,
            protected: app.protected,
            revision: app.revision,
            manifest: app.manifest,
            files: Object.keys(app.files).sort(),
            installedAt: app.installedAt,
            updatedAt: app.updatedAt,
          });
          return;
        }
        if (rest === 'detail' && method === 'GET') {
          sendJson(res, 200, await deps.apps.getDetail(appId));
          return;
        }
        if (rest === 'revisions' && method === 'GET') {
          sendJson(res, 200, { items: await deps.apps.listAppRevisions(appId) });
          return;
        }
        if (rest === 'rollback' && method === 'POST') {
          const body = (await readJsonBody(req)) as { targetRevision?: number };
          sendJson(
            res,
            200,
            await deps.apps.rollbackPackage({
              appId,
              targetRevision: typeof body?.targetRevision === 'number' ? body.targetRevision : undefined,
              actor: 'ui',
            }),
          );
          return;
        }
        if (rest === 'pack' && method === 'POST') {
          const body = (await readJsonBody(req)) as {
            version?: string;
            includeWorkspaceDeps?: boolean;
            excludeRecordIds?: string[];
            auditSummary?: string;
          };
          sendJson(
            res,
            200,
            await deps.apps.exportPackageZip({
              appId,
              version: body?.version,
              includeWorkspaceDeps: body?.includeWorkspaceDeps,
              excludeRecordIds: body?.excludeRecordIds,
              auditSummary: body?.auditSummary,
            }),
          );
          return;
        }
        if (rest === 'check' && method === 'POST') {
          sendJson(res, 200, await deps.apps.check({ appId }));
          return;
        }
        if (rest === 'uninstall-preview' && method === 'POST') {
          sendJson(res, 200, await deps.apps.previewUninstall(appId));
          return;
        }
        if (rest === 'uninstall' && method === 'POST') {
          const body = (await readJsonBody(req)) as { confirmToken: string; deleteRecordIds?: string[] };
          sendJson(
            res,
            200,
            await deps.apps.uninstall(appId, {
              confirmToken: body.confirmToken,
              deleteRecordIds: body.deleteRecordIds,
              actor: 'ui',
            }),
          );
          return;
        }
        if (rest === 'attach-record' && method === 'POST') {
          const body = (await readJsonBody(req)) as { recordId: string; origin?: 'package' | 'local' };
          sendJson(res, 200, await deps.apps.attachRecord(appId, body.recordId, body.origin ?? 'local', 'ui'));
          return;
        }
        if (rest === 'detach-record' && method === 'POST') {
          const body = (await readJsonBody(req)) as { recordId: string };
          sendJson(res, 200, await deps.apps.detachRecord(appId, body.recordId, 'ui'));
          return;
        }
        if (rest.startsWith('skills/') && method === 'GET') {
          const skillId = decodeURIComponent(rest.slice('skills/'.length));
          sendJson(res, 200, await deps.apps.readSkill(appId, skillId));
          return;
        }
        if (rest.startsWith('files/') && method === 'GET') {
          const filePath = decodeURIComponent(rest.slice('files/'.length));
          sendJson(res, 200, await deps.apps.readFile({ appId, path: filePath, startLine: 1, maxLines: 500 }));
          return;
        }
        if (rest.startsWith('files/') && method === 'PUT') {
          const filePath = decodeURIComponent(rest.slice('files/'.length));
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          sendJson(res, 200, await deps.apps.writeFile({ ...body, appId, path: filePath }));
          return;
        }
        if (rest.startsWith('files/') && method === 'DELETE') {
          const filePath = decodeURIComponent(rest.slice('files/'.length));
          const expectedRevision = Number(url.searchParams.get('revision'));
          sendJson(res, 200, await deps.apps.deleteFile({ appId, path: filePath, expectedRevision }));
          return;
        }
        if (rest.startsWith('ui/') && method === 'GET') {
          const filePath = decodeURIComponent(rest);
          const rendered = await deps.apps.renderUiHtml(appId, filePath);
          res.writeHead(200, { 'content-type': rendered.mime, 'cache-control': 'no-store' });
          res.end(rendered.content);
          return;
        }
        if (rest.startsWith('record-html/') && method === 'GET') {
          const parts = rest.slice('record-html/'.length).split('/').map(decodeURIComponent);
          if (parts.length < 2 || !parts[0] || !parts[1]) {
            sendJson(res, 400, { error: 'INVALID_RECORD_HTML_PATH' });
            return;
          }
          const recId = `${appId}:${parts[0]}:${parts.slice(1).join('/')}`;
          const rec = await deps.records.get(recId);
          const rawHtml = String(rec.snapshot.row.html ?? '');
          const compiled = await deps.apps.compiler.compileHtmlPage(rawHtml, `${recId}@${rec.meta.revision}`);
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(compiled.html);
          return;
        }
      }

      // --- Records, Graph & Audit API ---
      if (path === '/api/records' && method === 'GET') {
        const hostApp = url.searchParams.get('hostApp') ?? undefined;
        const recordType = url.searchParams.get('recordType') ?? undefined;
        const appId = url.searchParams.get('appId') ?? undefined;
        const query = url.searchParams.get('query') ?? undefined;
        sendJson(res, 200, { items: await deps.records.list({ hostApp, recordType, appId, query }) });
        return;
      }
      if (path === '/api/records/delete-preview' && method === 'POST') {
        const body = (await readJsonBody(req)) as { recordId: string; locale?: string };
        const savedLocale = (await deps.settings.get('language')) ?? 'zh-CN';
        const locale = typeof body?.locale === 'string' && body.locale.trim() ? body.locale : savedLocale;
        sendJson(res, 200, await deps.records.previewDelete(body.recordId, { locale }));
        return;
      }
      if (path === '/api/records/delete' && method === 'POST') {
        const body = (await readJsonBody(req)) as {
          recordId: string;
          confirmToken: string;
          detachRecordIds?: string[];
          cascadeDeleteRecordIds?: string[];
        };
        sendJson(
          res,
          200,
          await deps.records.delete(body.recordId, {
            confirmToken: body.confirmToken,
            detachRecordIds: body.detachRecordIds,
            cascadeDeleteRecordIds: body.cascadeDeleteRecordIds,
            actor: 'ui',
          }),
        );
        return;
      }
      if (path === '/api/graph/inspect' && method === 'GET') {
        const kind = (url.searchParams.get('kind') ?? 'app') as 'app' | 'record' | 'table';
        const id = url.searchParams.get('id') ?? '';
        sendJson(res, 200, await deps.graph.inspect(kind, id));
        return;
      }
      if (path === '/api/audit' && method === 'GET') {
        const targetKind = url.searchParams.get('targetKind') ?? undefined;
        const targetId = url.searchParams.get('targetId') ?? undefined;
        const limit = Number(url.searchParams.get('limit') ?? 50);
        sendJson(res, 200, { items: await deps.audit.list({ targetKind, targetId, limit }) });
        return;
      }

      // --- Read-Only Native PostgreSQL Inspection API (`app_data`) ---
      if (path === '/api/db/tables' && method === 'GET') {
        const query = url.searchParams.get('query') ?? undefined;
        const { items } = await deps.dbService.listTables(query);
        const enriched = await Promise.all(
          items.map(async (t) => ({
            ...t,
            ownerApp: (await deps.graph.getTableOwner(t.table)) ?? null,
          })),
        );
        sendJson(res, 200, { schema: 'app_data', items: enriched });
        return;
      }
      const tableRowsMatch = /^\/api\/db\/tables\/([a-z][a-z0-9_]{0,62})\/rows$/.exec(path);
      if (tableRowsMatch && method === 'GET') {
        const tableName = tableRowsMatch[1];
        const page = Number(url.searchParams.get('page') ?? 1);
        const pageSize = Number(url.searchParams.get('pageSize') ?? 50);
        const q = url.searchParams.get('q') ?? undefined;
        const result = await deps.dbService.browseTable(tableName, { page, pageSize, q });
        const ownerAppId = (await deps.graph.getTableOwner(tableName)) ?? null;
        let ownerApp: { id: string; name: string } | null = null;
        if (ownerAppId) {
          try {
            const app = await deps.apps.get(ownerAppId);
            ownerApp = { id: app.id, name: app.name };
          } catch {
            // ignore orphaned owner
          }
        }
        sendJson(res, 200, {
          ...result,
          ownerApp,
        });
        return;
      }
      if (path === '/api/db/query' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await deps.dbService.query(body));
        return;
      }
      if (path === '/api/db/explain' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await deps.dbService.explain(body));
        return;
      }

      // --- App Actions API (Sole UI -> Backend Mutation & Business Channel) ---
      if (path === '/api/actions' && method === 'GET') {
        const appId = url.searchParams.get('appId') ?? undefined;
        const publicOnly = url.searchParams.get('publicOnly') === 'true';
        const query = url.searchParams.get('query') ?? undefined;
        sendJson(res, 200, {
          items: await deps.apps.listActions({ appId, publicOnly, query }),
        });
        return;
      }
      const actionCallMatch = /^\/api\/actions\/([a-z][a-z0-9_-]{0,63})\/([a-z][a-z0-9_-]{0,63})$/.exec(path);
      if (actionCallMatch && method === 'POST') {
        const [, appId, actionName] = actionCallMatch;
        const body = (await readJsonBody(req)) as { input?: JsonValue; requirePublic?: boolean };
        const payload = body && typeof body === 'object' && 'input' in body ? (body.input ?? {}) : (body ?? {});
        sendJson(
          res,
          200,
          await deps.apps.callAction(`${appId}.${actionName}`, payload as JsonValue, {
            requirePublic: Boolean(body?.requirePublic),
          }),
        );
        return;
      }

      // --- Standard 8-Field Events API ---
      if (path === '/api/events/stream' && method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? '*';
        const pattern = prefix === '*' || prefix.endsWith('*') ? prefix : `${prefix}*`;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        const unsub = deps.eventBus.subscribe(
          pattern,
          (ev) => {
            res.write(`data: ${JSON.stringify(ev)}\n\n`);
          },
          { subscriberId: 'sse:web-shell', nonBlockingStream: true },
        );
        const ping = setInterval(() => {
          res.write(': ping\n\n');
        }, 25_000);
        ping.unref?.();
        req.on('close', () => {
          clearInterval(ping);
          unsub();
        });
        return;
      }
      if (path === '/api/events/recent' && method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? undefined;
        const limit = Number(url.searchParams.get('limit') ?? 30);
        sendJson(res, 200, {
          items: deps.eventBus.recent(prefix, limit),
          subscriptions: deps.eventBus.subscriptions(),
        });
        return;
      }
      if (path === '/api/events/publish' && method === 'POST') {
        const body = (await readJsonBody(req)) as { type: string; data?: JsonValue; record?: string; origin?: string };
        const dot = String(body.type ?? '').indexOf('.');
        const app = dot > 0 ? body.type.slice(0, dot) : 'platform';
        sendJson(
          res,
          200,
          deps.eventBus.publish(String(body.type), body.data ?? {}, {
            app,
            record: body.record ?? null,
            origin: body.origin ?? body.record ?? null,
          }),
        );
        return;
      }

      // --- Vault Secrets API ---
      if (path === '/api/secrets' && method === 'GET') {
        sendJson(res, 200, { items: await deps.vault.list() });
        return;
      }
      if (path === '/api/secrets' && method === 'POST') {
        const body = (await readJsonBody(req)) as { key: string; value: string };
        sendJson(res, 200, await deps.vault.set(body.key, body.value));
        return;
      }
      if (path.startsWith('/api/secrets/') && method === 'DELETE') {
        const key = decodeURIComponent(path.slice('/api/secrets/'.length));
        sendJson(res, 200, await deps.vault.delete(key));
        return;
      }

      // --- Base Settings API (locales, language, proxy) ---
      if (path === '/api/locales' && method === 'GET') {
        const rawLang = (await deps.settings.get('platform_language')) ?? 'zh-CN';
        const locale = normalizeLocaleTag(rawLang, 'zh-CN');
        sendJson(res, 200, {
          locale,
          language: baseLanguageOf(locale),
          dir: localeDirectionOf(locale),
          locales: PLATFORM_LOCALES,
        });
        return;
      }
      if (path === '/api/settings' && method === 'GET') {
        const rawLang = (await deps.settings.get('platform_language')) ?? 'zh-CN';
        const language = normalizeLocaleTag(rawLang, 'zh-CN');
        const proxy = (await deps.settings.get('proxy_url')) ?? '';
        const registryBaseUrl = (await deps.settings.get('registry_base_url')) ?? '';
        sendJson(res, 200, { version: PLATFORM_VERSION, language, locale: language, proxy, registryBaseUrl });
        return;
      }
      if (path === '/api/settings/registry' && method === 'PUT') {
        const body = (await readJsonBody(req)) as { registryBaseUrl?: string };
        const clean = String(body.registryBaseUrl ?? '').trim().replace(/\/+$/, '');
        await deps.settings.set('registry_base_url', clean);
        sendJson(res, 200, { registryBaseUrl: clean });
        return;
      }
      if (path === '/api/settings/language' && method === 'PUT') {
        const body = (await readJsonBody(req)) as { language?: string; locale?: string };
        const raw = String(body.locale ?? body.language ?? '').trim();
        if (!isValidBcp47(raw)) {
          sendJson(res, 400, { error: 'INVALID_LOCALE', message: 'Locale must be a valid BCP-47 tag (e.g. en, zh-CN, ja).' });
          return;
        }
        const locale = normalizeLocaleTag(raw, 'zh-CN');
        const base = baseLanguageOf(locale);
        await deps.settings.set('platform_language', locale);
        deps.eventBus.publish('platform.language_changed', { language: base, locale }, { app: 'platform' });
        sendJson(res, 200, { language: locale, locale, base, dir: localeDirectionOf(locale) });
        return;
      }
      if (path === '/api/settings/proxy' && method === 'PUT') {
        const body = (await readJsonBody(req)) as { proxyUrl?: string };
        await deps.settings.set('proxy_url', String(body.proxyUrl ?? '').trim());
        sendJson(res, 200, { proxy: String(body.proxyUrl ?? '').trim() });
        return;
      }

      // --- Platform Runtime Execution Logs (Read-Only, Redacted Ring Buffer) ---
      if (path === '/api/logs' && method === 'GET') {
        const kindParam = url.searchParams.get('kind') ?? undefined;
        const statusParam = url.searchParams.get('status') ?? undefined;
        const sinceRaw = url.searchParams.get('sinceMinutes');
        const limitRaw = url.searchParams.get('limit');
        sendJson(
          res,
          200,
          deps.telemetry?.query({
            appId: url.searchParams.get('appId') ?? undefined,
            kind:
              kindParam && ['action', 'cron', 'event', 'webhook', 'daemon'].includes(kindParam)
                ? (kindParam as ExecutionKind)
                : undefined,
            target: url.searchParams.get('target') ?? undefined,
            status: statusParam === 'ok' || statusParam === 'error' ? statusParam : undefined,
            traceId: url.searchParams.get('traceId') ?? undefined,
            sinceMinutes: sinceRaw ? Number(sinceRaw) : undefined,
            limit: limitRaw ? Number(limitRaw) : undefined,
          }) ?? { totalBuffered: 0, items: [] },
        );
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'INTERNAL_ERROR';
      const status =
        error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
          ? error.status
          : code.includes('NOT_FOUND') || code === 'REGISTRY_NOT_PUBLISHED'
            ? 404
            : code.includes('DENIED') || code.includes('FORBIDDEN') || code.includes('NOT_OWNED') || code.includes('NOT_DECLARED')
              ? 403
              : code.includes('CONFLICT') || code.includes('EXISTS') || code.includes('IN_USE') || code.includes('PROTECTED')
                ? 409
                : 400;
      if (code === 'INTERNAL_ERROR' || status >= 500) {
        deps.onError?.(error);
      }
      const message = error instanceof Error ? error.message : String(error);
      const details =
        error && typeof error === 'object' && 'details' in error
          ? (error as { details?: unknown }).details
          : undefined;
      sendJson(res, status, details !== undefined ? { error: code, message, details } : { error: code, message });
    }
  });
}
