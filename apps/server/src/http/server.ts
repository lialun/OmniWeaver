import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { JsonValue } from '../apps/contracts.ts';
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
import { createAppMcpGateway } from '../mcp/app-gateway.ts';
import { createDevMcpServer, mcpSessionStore, SkillGate } from '../mcp/dev-server.ts';
import {
  baseLanguageOf,
  isValidBcp47,
  localeDirectionOf,
  normalizeLocaleTag,
  PLATFORM_LOCALES,
} from '../apps/i18n.ts';

export type ServerDeps = {
  apiToken: string;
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

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

async function readRawBodyText(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<string> {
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
  return chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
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
  --omni-bg: #f8fafc;
  --omni-surface: #ffffff;
  --omni-surface-2: #f1f5f9;
  --omni-surface-3: #e2e8f0;
  --omni-text: #0f172a;
  --omni-text-2: #334155;
  --omni-muted: #64748b;
  --omni-border: #e2e8f0;
  --omni-border-soft: #eef2f6;
  --omni-border-strong: #cbd5e1;
  --omni-accent: #2563eb;
  --omni-accent-soft: #eff6ff;
  --omni-ok: #16a34a;
  --omni-ok-soft: #dcfce7;
  --omni-warn: #d97706;
  --omni-warn-soft: #fef3c7;
  --omni-danger: #dc2626;
  --omni-danger-soft: #fee2e2;
  --omni-shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.05);
  --omni-shadow-md: 0 8px 24px rgba(15, 23, 42, 0.08);
  --omni-radius: 12px;
  --omni-page-max: 1080px;
  --omni-font: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --omni-safe-bottom: env(safe-area-inset-bottom, 0px);
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --omni-bg: #0b1120;
  --omni-surface: #111827;
  --omni-surface-2: #1a2335;
  --omni-surface-3: #243044;
  --omni-text: #f1f5f9;
  --omni-text-2: #cbd5e1;
  --omni-muted: #94a3b8;
  --omni-border: rgba(148, 163, 184, 0.2);
  --omni-border-soft: rgba(148, 163, 184, 0.12);
  --omni-border-strong: rgba(148, 163, 184, 0.34);
  --omni-accent: #60a5fa;
  --omni-accent-soft: rgba(59, 130, 246, 0.18);
  --omni-ok: #4ade80;
  --omni-ok-soft: rgba(34, 197, 94, 0.16);
  --omni-warn: #fbbf24;
  --omni-warn-soft: rgba(245, 158, 11, 0.16);
  --omni-danger: #f87171;
  --omni-danger-soft: rgba(239, 68, 68, 0.18);
  --omni-shadow-sm: 0 1px 2px rgba(2, 6, 23, 0.4);
  --omni-shadow-md: 0 10px 28px rgba(2, 6, 23, 0.55);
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
    return String(tpl).replace(/\{([a-zA-Z0-9_.-]+)\}/g, function (_, k) {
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

  const appMcpHandler = toNodeHandler(
    createMcpHandler(
      () =>
        createAppMcpGateway({
          apps: deps.apps,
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

  function signPageToken(appId: string, pageRecordId: string): string {
    const payload = Buffer.from(JSON.stringify({ appId, pageRecordId })).toString('base64url');
    const sig = createHmac('sha256', deps.apiToken).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  function verifyPageToken(token: string | undefined | null): { appId: string; pageRecordId: string } | null {
    if (!token || typeof token !== 'string') return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = createHmac('sha256', deps.apiToken).update(payload).digest('base64url');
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

  async function isAuthorized(req: IncomingMessage, url?: URL): Promise<boolean> {
    const auth = req.headers.authorization;
    const token =
      auth?.startsWith('Bearer ')
        ? auth.slice(7).trim()
        : url?.searchParams.get('token')?.trim() ?? '';
    if (!token) return false;
    if (safeEqual(token, deps.apiToken)) return true;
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
        sendJson(res, 200, { ok: true });
        return;
      }

      // --- 1. Standalone Public App Page Route (`/p/:appId/:pageId`) ---
      const publicPageMatch = /^\/p\/([a-z][a-z0-9_-]{0,63})\/([a-zA-Z0-9_-]{1,80})$/.exec(path);
      if (publicPageMatch && method === 'GET') {
        const [, appId, pageKey] = publicPageMatch;
        const pageRecordId = `pages:page:${pageKey}`;
        const exists = await deps.records.exists(pageRecordId);
        if (!exists) {
          sendJson(res, 404, { error: 'PAGE_NOT_FOUND', message: `页面不存在: ${appId}/${pageKey}` });
          return;
        }
        const rec = await deps.records.get(pageRecordId);
        const recAppId = String(rec.snapshot.row.app_id ?? 'workspace');
        if (recAppId !== appId) {
          sendJson(res, 404, { error: 'PAGE_APP_MISMATCH', message: '页面所属应用不匹配。' });
          return;
        }
        const rawHtml = String(rec.snapshot.row.html ?? '');
        const compiled = await deps.apps.compiler.compileHtmlPage(rawHtml, `${pageRecordId}@${rec.meta.revision}`);
        const pageToken = signPageToken(appId, pageRecordId);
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
        const authed = await isAuthorized(req, url);
        if (!authed) {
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
        if (hook.auth !== 'none' && !(await isAuthorized(req, url))) {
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

      // All `/mcp`, `/api/mcp`, and `/api/*` routes require authentication
      if (!(await isAuthorized(req, url))) {
        sendJson(res, 401, { error: 'UNAUTHORIZED' });
        return;
      }

      if (path === '/mcp') {
        const sid = extractMcpSessionId(req);
        await mcpSessionStore.run(sid, () => devMcpHandler(req, res));
        return;
      }

      if (path === '/api/mcp') {
        const sid = extractMcpSessionId(req);
        await mcpSessionStore.run(sid, () => appMcpHandler(req, res));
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
        const body = (await readJsonBody(req)) as { recordId: string };
        sendJson(res, 200, await deps.records.previewDelete(body.recordId));
        return;
      }
      if (path === '/api/records/delete' && method === 'POST') {
        const body = (await readJsonBody(req)) as { recordId: string; confirmToken: string };
        sendJson(res, 200, await deps.records.delete(body.recordId, { confirmToken: body.confirmToken, actor: 'ui' }));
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
      const actionVisMatch = /^\/api\/actions\/([a-z][a-z0-9_-]{0,63})\/([a-z][a-z0-9_-]{0,63})\/visibility$/.exec(path);
      if (actionVisMatch && method === 'PUT') {
        const [, appId, actionName] = actionVisMatch;
        const body = (await readJsonBody(req)) as { public?: boolean | null };
        const value = body.public === null ? null : Boolean(body.public);
        sendJson(res, 200, await deps.apps.setActionVisibility(`${appId}.${actionName}`, value));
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
        sendJson(res, 200, { language, locale: language, proxy });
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
      deps.onError?.(error);
      const code =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'INTERNAL_ERROR';
      const status =
        error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
          ? error.status
          : code.includes('NOT_FOUND')
            ? 404
            : code.includes('DENIED') || code.includes('FORBIDDEN') || code.includes('NOT_OWNED') || code.includes('NOT_DECLARED')
              ? 403
              : code.includes('CONFLICT') || code.includes('EXISTS') || code.includes('IN_USE') || code.includes('PROTECTED')
                ? 409
                : 400;
      const message = error instanceof Error ? error.message : String(error);
      const details =
        error && typeof error === 'object' && 'details' in error
          ? (error as { details?: unknown }).details
          : undefined;
      sendJson(res, status, details !== undefined ? { error: code, message, details } : { error: code, message });
    }
  });
}
