import { getThemeState, subscribeTheme, type ResolvedTheme, type ThemeMode } from './theme';
import { getBridgeStrings, getLocaleState, subscribeLocale, t } from './locale';

export type ApiClient = <T = unknown>(
  path: string,
  method?: string,
  body?: unknown,
) => Promise<T>;

export type ModalOpenSpec = {
  appId: string;
  entry: string;
  params?: Record<string, unknown>;
};

export type ConfirmDeleteRecordSpec = {
  recordId?: string;
  recordType?: string;
  recordKey?: string;
  subtitle?: string;
  metrics?: Array<{ value: string; label: string }>;
  notes?: string[];
  impactAction?: {
    action: string;
    input?: Record<string, unknown>;
  };
};

export type ConfirmDeleteRecordResult = {
  deleted: boolean;
  navigated?: boolean;
  recordId?: string;
  detachedRecordIds?: string[];
  cascadedRecordIds?: string[];
};

export type ShellRouteSnapshot = {
  route: string;
  params: Record<string, unknown>;
};

export type ExtensionSectionContribution = {
  id: string;
  appId: string;
  appName: string;
  title: string;
  width: 'half' | 'full';
  order: number;
  entry?: string;
  action?: string;
};

/**
 * Platform injects CSS design variables ONLY — zero global resets or opinionated utility classes,
 * granting Topic and App pages 100% visual freedom while giving System pages shared tokens.
 */
const THEME_VARS_STYLE = `<style>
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

const BRIDGE_SCRIPT = `<script>
(function () {
  var pending = new Map();
  var subs = new Map();
  var childFrameByReqId = new Map();
  var childFrameBySubId = new Map();
  var mountedChildFrames = new Map();
  var seq = Math.floor(Math.random() * 1000000) * 1000;
  var extReadyListeners = new Set();
  var themeListeners = new Set();
  var localeListeners = new Set();
  var currentTheme = window.__OMNI_THEME__ === 'dark' ? 'dark' : 'light';
  var currentThemeMode = window.__OMNI_THEME_MODE__ || 'system';
  var currentLocale = String(window.__OMNI_LOCALE__ || 'en');
  var currentDir = window.__OMNI_LOCALE_DIR__ === 'rtl' ? 'rtl' : 'ltr';
  var bridgeStrings = window.__OMNI_BRIDGE_STRINGS__ || {};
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
  function normLoc(raw) {
    var s = String(raw || '').trim().replace(/_/g, '-');
    if (!s) return 'en';
    if (s.toLowerCase() === 'zh') return 'zh-CN';
    return s;
  }
  function baseOfLoc(loc) { return normLoc(loc).split('-')[0].toLowerCase(); }
  function dirOfLoc(loc) {
    var b = baseOfLoc(loc);
    return (b === 'ar' || b === 'he' || b === 'fa' || b === 'ur') ? 'rtl' : 'ltr';
  }
  function locLookupOrder(keys, loc, defLoc) {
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
  function locInterp(tpl, params) {
    if (!params) return tpl;
    return String(tpl).replace(/\\{([a-zA-Z0-9_.-]+)\\}/g, function (_, k) {
      return params[k] === undefined || params[k] === null ? '' : String(params[k]);
    });
  }
  function i18nT(key, params, fallback) {
    syncAppLocaleBundles();
    var order = locLookupOrder(Object.keys(appLocaleBundles), currentLocale, appDefaultLocale);
    for (var i = 0; i < order.length; i++) {
      var v = appLocaleBundles[order[i]] && appLocaleBundles[order[i]][key];
      if (typeof v === 'string' && v.length > 0) return locInterp(v, params);
    }
    return locInterp(fallback !== undefined ? fallback : key, params);
  }
  function i18nLocalize(val, fallback) {
    syncAppLocaleBundles();
    if (val === undefined || val === null) return fallback || '';
    if (typeof val === 'string') return val.trim() || fallback || '';
    var keys = Object.keys(val);
    var order = locLookupOrder(keys, currentLocale, appDefaultLocale);
    for (var i = 0; i < order.length; i++) {
      var s = val[order[i]];
      if (typeof s === 'string' && s.trim()) return s.trim();
    }
    return fallback || '';
  }
  function i18nApplyDom(root) {
    syncAppLocaleBundles();
    var el = root || document;
    el.querySelectorAll('[data-i18n]').forEach(function (n) { n.textContent = i18nT(n.getAttribute('data-i18n')); });
    el.querySelectorAll('[data-i18n-placeholder]').forEach(function (n) { n.setAttribute('placeholder', i18nT(n.getAttribute('data-i18n-placeholder'))); });
    el.querySelectorAll('[data-i18n-title]').forEach(function (n) { n.setAttribute('title', i18nT(n.getAttribute('data-i18n-title'))); });
    el.querySelectorAll('[data-i18n-aria-label]').forEach(function (n) { n.setAttribute('aria-label', i18nT(n.getAttribute('data-i18n-aria-label'))); });
  }
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', function () { syncAppLocaleBundles(); i18nApplyDom(document); });
  } else {
    syncAppLocaleBundles();
    i18nApplyDom(document);
  }
  var SCOPE_ID = window.__OMNI_STORAGE_SCOPE__ || 'default';
  var IS_AUTO_HEIGHT = Boolean(window.__OMNI_AUTO_HEIGHT__);

  // Shim window.localStorage inside opaque-origin sandboxed srcdoc iframes backed by platform storage
  (function installStorageShim() {
    var nativeOk = false;
    try {
      var k = '__omni_ls_probe__';
      window.localStorage.setItem(k, '1');
      window.localStorage.removeItem(k);
      nativeOk = true;
    } catch (_e) {
      nativeOk = false;
    }
    if (nativeOk) return;
    var mem = new Map();
    var shim = {
      get length() { return mem.size; },
      key: function (i) { return Array.from(mem.keys())[i] || null; },
      getItem: function (k) { return mem.has(String(k)) ? mem.get(String(k)) : null; },
      setItem: function (k, v) {
        var sk = String(k);
        var sv = String(v);
        mem.set(sk, sv);
        if (window.omni && window.omni.storage) {
          window.omni.storage.set(sk, sv).catch(function () {});
        }
      },
      removeItem: function (k) {
        var sk = String(k);
        mem.delete(sk);
        if (window.omni && window.omni.storage) {
          window.omni.storage.remove(sk).catch(function () {});
        }
      },
      clear: function () { mem.clear(); }
    };
    try {
      Object.defineProperty(window, 'localStorage', { get: function () { return shim; }, configurable: true });
    } catch (_e) {}
  })();

  window.addEventListener('message', function (ev) {
    var msg = ev.data;
    if (!msg || typeof msg !== 'object') return;

    // 1. Messages coming DOWN from window.parent
    if (ev.source === window.parent) {
      if (msg.type === 'omni:locale') {
        currentLocale = normLoc(msg.locale || currentLocale);
        currentDir = msg.dir === 'rtl' ? 'rtl' : dirOfLoc(currentLocale);
        if (msg.bridgeStrings && typeof msg.bridgeStrings === 'object') bridgeStrings = msg.bridgeStrings;
        document.documentElement.lang = currentLocale;
        document.documentElement.dir = currentDir;
        i18nApplyDom(document);
        localeListeners.forEach(function (fn) {
          try { fn({ locale: currentLocale, base: baseOfLoc(currentLocale), dir: currentDir }); } catch (e) { console.error(e); }
        });
        mountedChildFrames.forEach(function (frame) {
          try { frame.contentWindow && frame.contentWindow.postMessage(msg, '*'); } catch (_e) {}
        });
        return;
      }
      if (msg.type === 'omni:theme') {
        var nextTheme = msg.theme === 'dark' ? 'dark' : 'light';
        var nextMode = msg.mode === 'light' || msg.mode === 'dark' || msg.mode === 'system' ? msg.mode : currentThemeMode;
        currentTheme = nextTheme;
        currentThemeMode = nextMode;
        document.documentElement.setAttribute('data-theme', nextTheme);
        document.documentElement.setAttribute('data-theme-mode', nextMode);
        document.documentElement.style.colorScheme = nextTheme;
        themeListeners.forEach(function (fn) {
          try { fn({ theme: nextTheme, mode: nextMode }); } catch (e) { console.error(e); }
        });
        mountedChildFrames.forEach(function (frame) {
          try { frame.contentWindow && frame.contentWindow.postMessage(msg, '*'); } catch (_e) {}
        });
        return;
      }
      if (msg.type === 'omni:extension-ready') {
        extReadyListeners.forEach(function (fn) {
          try { fn(msg); } catch (e) { console.error(e); }
        });
        mountedChildFrames.forEach(function (frame) {
          try { frame.contentWindow && frame.contentWindow.postMessage(msg, '*'); } catch (_e) {}
        });
        return;
      }
      if (msg.type === 'omni:event') {
        if (subs.has(msg.subId)) {
          try { subs.get(msg.subId)(msg.event); } catch (e) { console.error(e); }
          return;
        }
        var subTarget = childFrameBySubId.get(msg.subId);
        if (subTarget && subTarget.contentWindow) {
          subTarget.contentWindow.postMessage(msg, '*');
        }
        return;
      }
      if (msg.type === 'omni:response') {
        if (pending.has(msg.id)) {
          var entry = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error));
          else entry.resolve(msg.result);
          return;
        }
        var reqTarget = childFrameByReqId.get(msg.id);
        if (reqTarget) {
          childFrameByReqId.delete(msg.id);
          if (reqTarget.contentWindow) {
            reqTarget.contentWindow.postMessage(msg, '*');
          }
        }
        return;
      }
      return;
    }

    // 2. Messages coming UP from nested child section iframes mounted via window.omni.mountSections
    var senderFrame = null;
    mountedChildFrames.forEach(function (frame) {
      if (frame.contentWindow === ev.source) senderFrame = frame;
    });
    if (!senderFrame) return;

    if (msg.type === 'omni:resize' && typeof msg.height === 'number') {
      senderFrame.style.height = Math.max(48, Math.ceil(msg.height)) + 'px';
      return;
    }
    if (msg.type === 'omni:request' && typeof msg.id === 'number') {
      childFrameByReqId.set(msg.id, senderFrame);
      window.parent.postMessage(msg, '*');
      return;
    }
    if (msg.type === 'omni:subscribe' && typeof msg.subId === 'number') {
      childFrameBySubId.set(msg.subId, senderFrame);
      window.parent.postMessage(msg, '*');
      return;
    }
    if (msg.type === 'omni:unsubscribe' && typeof msg.subId === 'number') {
      childFrameBySubId.delete(msg.subId);
      window.parent.postMessage(msg, '*');
      return;
    }
    if (
      msg.type === 'omni:navigate' ||
      msg.type === 'omni:modal-close' ||
      msg.type === 'omni:download' ||
      msg.type === 'omni:reload-resume' ||
      msg.type === 'omni:sync-route'
    ) {
      window.parent.postMessage(msg, '*');
    }
  });

  function rpc(method, params) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending.set(id, { resolve: resolve, reject: reject });
      window.parent.postMessage({ type: 'omni:request', id: id, method: method, params: params || {} }, '*');
    });
  }

  window.omni = {
    isStandalone: false,
    isModal: Boolean(window.__OMNI_IS_MODAL__),
    slot: window.__OMNI_SLOT__ || 'sidebar',
    theme: {
      get: function () { return currentTheme; },
      getMode: function () { return currentThemeMode; },
      onChange: function (cb) {
        themeListeners.add(cb);
        return function () { themeListeners.delete(cb); };
      },
    },
    i18n: {
      get locale() { return currentLocale; },
      get: function () { return currentLocale; },
      getBase: function () { return baseOfLoc(currentLocale); },
      getDir: function () { return currentDir; },
      register: function (bundles, opts) {
        syncAppLocaleBundles();
        if (bundles && typeof bundles === 'object') {
          for (var k in bundles) appLocaleBundles[k] = Object.assign({}, appLocaleBundles[k] || {}, bundles[k]);
        }
        if (opts && opts.defaultLocale) appDefaultLocale = opts.defaultLocale;
        i18nApplyDom(document);
      },
      t: i18nT,
      localize: i18nLocalize,
      applyDom: i18nApplyDom,
      onChange: function (cb) {
        localeListeners.add(cb);
        return function () { localeListeners.delete(cb); };
      },
    },
    action: function (actionId, input) {
      return rpc('action.call', { actionId: actionId, input: input === undefined ? {} : input });
    },
    extensionBlocks: function (pointId, payload) {
      return rpc('extensions.blocks', { point: pointId, payload: payload === undefined ? {} : payload });
    },
    runAction: async function (spec, options) {
      if (!spec || typeof spec !== 'object') return null;
      var opts = options && typeof options === 'object' ? options : {};
      var btn = opts.button || null;
      if (spec.download && spec.download.url) {
        window.omni.download(String(spec.download.url), spec.download.filename ? String(spec.download.filename) : '');
        return { downloaded: true };
      }
      if (spec.externalUrl) {
        window.open(String(spec.externalUrl), '_blank', 'noopener,noreferrer');
        return { opened: true };
      }
      if (spec.navigate && spec.navigate.route) {
        window.omni.navigate(String(spec.navigate.route), spec.navigate.params || {});
        return { navigated: true };
      }
      if (spec.modal && spec.modal.appId && spec.modal.entry) {
        var modalRes = await window.omni.openModal({
          appId: String(spec.modal.appId),
          entry: String(spec.modal.entry),
          params: spec.modal.params || {},
        });
        return { modalResult: modalRes };
      }
      if (!spec.action) return null;
      var origLabel = btn ? btn.textContent : '';
      if (btn) {
        btn.disabled = true;
        if (spec.pendingLabel) btn.textContent = i18nLocalize(spec.pendingLabel, origLabel);
      }
      try {
        var res = await window.omni.action(String(spec.action), spec.input || {});
        var nav = res && res.output && res.output.navigate;
        if (nav && nav.route && opts.followNavigate !== false) {
          window.omni.navigate(String(nav.route), nav.params || {});
        }
        return res;
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = origLabel;
        }
      }
    },
    mountControls: async function (containerOrSelector, pointId, payload, options) {
      var hostEl = typeof containerOrSelector === 'string'
        ? document.querySelector(containerOrSelector)
        : containerOrSelector;
      if (!hostEl) return { count: 0 };
      var opts = options && typeof options === 'object' ? options : {};
      var layout = opts.layout === 'inline' ? 'inline' : 'stack';
      var isSm = opts.size === 'sm';
      var res = await rpc('extensions.blocks', { point: pointId, payload: payload === undefined ? {} : payload });
      var list = Array.isArray(res && res.items) ? res.items : (Array.isArray(res) ? res : []);
      var controls = [];
      list.forEach(function (entry) {
        var blk = entry && entry.blocks;
        if (!blk || typeof blk !== 'object') return;
        if (Array.isArray(blk.controls)) {
          blk.controls.forEach(function (c) { if (c && typeof c === 'object') controls.push(c); });
        }
        if (Array.isArray(blk.actions)) {
          blk.actions.forEach(function (a) {
            if (a && typeof a === 'object') controls.push(Object.assign({ kind: 'action' }, a));
          });
        }
      });
      hostEl.innerHTML = '';
      if (!controls.length) {
        if (opts.hideWhenEmpty !== false) hostEl.style.display = 'none';
        return { count: 0 };
      }
      // Keep declarative config controls grouped cleanly before action CTA buttons
      controls.sort(function (a, b) {
        var wa = String(a && a.kind || 'action') === 'action' ? 1 : 0;
        var wb = String(b && b.kind || 'action') === 'action' ? 1 : 0;
        return wa - wb;
      });
      hostEl.style.display = layout === 'inline' ? 'inline-flex' : 'flex';
      if (layout === 'inline') {
        hostEl.style.alignItems = 'center';
        hostEl.style.gap = isSm ? '6px' : '8px';
        hostEl.style.flexWrap = 'wrap';
      } else {
        hostEl.style.flexDirection = 'column';
        hostEl.style.gap = '8px';
      }

      function applyBadgeTone(el, tone) {
        el.style.cssText = 'display:inline-flex;align-items:center;padding:1.5px 7px;border-radius:999px;font-size:11px;font-weight:600;white-space:nowrap;border:1px solid transparent;';
        if (tone === 'ok' || tone === 'positive') { el.style.background = 'var(--omni-ok-soft)'; el.style.color = 'var(--omni-ok)'; el.style.borderColor = 'var(--omni-ok-border)'; }
        else if (tone === 'warn') { el.style.background = 'var(--omni-warn-soft)'; el.style.color = 'var(--omni-warn)'; el.style.borderColor = 'var(--omni-warn-border)'; }
        else if (tone === 'danger') { el.style.background = 'var(--omni-danger-soft)'; el.style.color = 'var(--omni-danger)'; el.style.borderColor = 'var(--omni-danger-border)'; }
        else if (tone === 'accent') { el.style.background = 'var(--omni-accent-soft)'; el.style.color = 'var(--omni-accent)'; el.style.borderColor = 'var(--omni-accent-border)'; }
        else if (tone === 'purple' || tone === 'ai') { el.style.background = 'var(--omni-ai-soft)'; el.style.color = 'var(--omni-ai)'; el.style.borderColor = 'var(--omni-ai-border)'; }
        else { el.style.background = 'var(--omni-surface-2)'; el.style.color = 'var(--omni-text-3)'; el.style.borderColor = 'var(--omni-border)'; }
      }

      controls.forEach(function (ctrl) {
        var kind = String(ctrl.kind || 'action');
        if (kind === 'select') {
          var sel = document.createElement('select');
          sel.style.cssText = layout === 'inline'
            ? 'padding:7px 10px;border-radius:8px;border:1px solid var(--omni-border);background:var(--omni-surface);color:var(--omni-text);font-size:12.5px;max-width:300px;outline:none;font-family:inherit;'
            : 'width:100%;padding:6px 8px;border-radius:7px;border:1px solid var(--omni-border);background:var(--omni-surface);color:var(--omni-text);font-size:12px;outline:none;font-family:inherit;';
          if (ctrl.title || ctrl.description) sel.title = i18nLocalize(ctrl.title || ctrl.description);
          (Array.isArray(ctrl.options) ? ctrl.options : []).forEach(function (o) {
            var opt = document.createElement('option');
            opt.value = String(o.value);
            opt.textContent = i18nLocalize(o.label, String(o.value));
            if (String(o.value) === String(ctrl.value ?? '')) opt.selected = true;
            sel.appendChild(opt);
          });
          var subEl = null;
          sel.onchange = async function () {
            if (!ctrl.action) return;
            sel.disabled = true;
            try {
              var extra = ctrl.input && typeof ctrl.input === 'object' ? ctrl.input : {};
              var paramKey = String(ctrl.valueParam || 'value');
              var saveBody = Object.assign({}, extra);
              saveBody[paramKey] = sel.value;
              var saved = await window.omni.action(String(ctrl.action), saveBody);
              var nextRoute = saved && saved.output && saved.output.route;
              if (nextRoute && subEl && nextRoute.effectiveLabel) {
                subEl.textContent = (bridgeStrings.activePrefix || 'Active: ') + String(nextRoute.effectiveLabel);
              }
              if (nextRoute && nextRoute.effectiveLabel) {
                sel.title = (bridgeStrings.activePrefix || 'Active: ') + String(nextRoute.effectiveLabel);
              }
              if (typeof opts.onSaved === 'function') opts.onSaved(ctrl, saved);
            } catch (err) {
              if (typeof opts.onError === 'function') opts.onError(ctrl, err);
              else alert((bridgeStrings.saveFailed || 'Save failed: ') + (err && err.message ? err.message : String(err)));
            } finally {
              sel.disabled = false;
            }
          };
          if (layout === 'inline') {
            hostEl.appendChild(sel);
            return;
          }
          var card = document.createElement('div');
          card.style.cssText = 'border:1px solid var(--omni-border);border-radius:9px;padding:10px 11px;background:var(--omni-surface-2);display:flex;flex-direction:column;gap:6px;';
          var hd = document.createElement('div');
          hd.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:12px;font-weight:600;color:var(--omni-text);';
          var lbl = document.createElement('span');
          lbl.textContent = i18nLocalize(ctrl.label, bridgeStrings.configItem || 'Setting');
          hd.appendChild(lbl);
          if (ctrl.badge) {
            var bdg = document.createElement('span');
            applyBadgeTone(bdg, ctrl.badgeTone || 'accent');
            bdg.textContent = i18nLocalize(ctrl.badge);
            hd.appendChild(bdg);
          }
          card.appendChild(hd);
          if (ctrl.description) {
            subEl = document.createElement('div');
            subEl.style.cssText = 'font-size:11.5px;color:var(--omni-muted);line-height:1.45;';
            subEl.textContent = i18nLocalize(ctrl.description);
            card.appendChild(subEl);
          }
          card.appendChild(sel);
          hostEl.appendChild(card);
          return;
        }
        if (kind === 'badge') {
          var pill = document.createElement('span');
          applyBadgeTone(pill, ctrl.tone || 'neutral');
          var badgeLabel = i18nLocalize(ctrl.label);
          pill.textContent = (badgeLabel ? badgeLabel + '：' : '') + i18nLocalize(ctrl.value);
          hostEl.appendChild(pill);
          return;
        }
        if (kind === 'action') {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.style.cssText = isSm
            ? 'display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:4px 10px;border-radius:7px;font-size:12px;font-weight:550;cursor:pointer;font-family:inherit;border:1px solid var(--omni-border);background:var(--omni-surface);color:var(--omni-text);'
            : 'display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:7px 12px;border-radius:8px;font-size:12.5px;font-weight:550;cursor:pointer;font-family:inherit;border:1px solid var(--omni-border);background:var(--omni-surface);color:var(--omni-text);';
          if (ctrl.fullWidth && layout !== 'inline') btn.style.width = '100%';
          if (ctrl.tone === 'purple' || ctrl.tone === 'ai') {
            btn.style.background = 'var(--omni-ai-soft)';
            btn.style.color = 'var(--omni-ai)';
            btn.style.borderColor = 'var(--omni-ai-border)';
          } else if (ctrl.tone === 'primary') {
            btn.style.background = 'var(--omni-accent-solid)';
            btn.style.color = 'var(--omni-on-solid)';
            btn.style.borderColor = 'var(--omni-accent-solid)';
          } else if (ctrl.tone === 'warn') {
            btn.style.background = 'var(--omni-warn-soft)';
            btn.style.color = 'var(--omni-warn)';
            btn.style.borderColor = 'var(--omni-warn-border)';
          } else if (ctrl.tone === 'danger') {
            btn.style.background = 'var(--omni-surface)';
            btn.style.color = 'var(--omni-danger)';
            btn.style.borderColor = 'var(--omni-danger-border)';
          }
          btn.textContent = i18nLocalize(ctrl.label, bridgeStrings.action || 'Action');
          btn.onclick = async function () {
            try {
              var r = await window.omni.runAction(ctrl, { button: btn });
              if (typeof opts.onSaved === 'function') opts.onSaved(ctrl, r);
            } catch (err) {
              if (typeof opts.onError === 'function') opts.onError(ctrl, err);
              else alert((bridgeStrings.actionFailed || 'Action failed: ') + (err && err.message ? err.message : String(err)));
            }
          };
          hostEl.appendChild(btn);
        }
      });
      return { count: controls.length };
    },
    mountSections: async function (containerOrSelector, pointId, params) {
      var hostEl = typeof containerOrSelector === 'string'
        ? document.querySelector(containerOrSelector)
        : containerOrSelector;
      if (!hostEl) throw new Error('mountSections container not found');
      var res = await rpc('extensions.sections', { point: pointId, params: params || {} });
      var sections = Array.isArray(res && res.sections) ? res.sections : [];
      hostEl.innerHTML = '';
      if (!sections.length) return { count: 0, unmount: function () {} };

      var grid = document.createElement('div');
      grid.style.cssText = 'display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:16px;width:100%;';
      var createdIds = [];
      sections.forEach(function (sec, idx) {
        var cell = document.createElement('div');
        cell.style.gridColumn = sec.width === 'half' ? 'span 6' : 'span 12';
        cell.style.minWidth = '0';
        var frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads');
        frame.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen');
        frame.setAttribute('allowfullscreen', 'true');
        frame.style.cssText = 'width:100%;border:0;min-height:64px;display:block;background:transparent;';
        frame.srcdoc = sec.srcdoc;
        var fid = pointId + ':' + idx + ':' + Date.now();
        mountedChildFrames.set(fid, frame);
        createdIds.push(fid);
        cell.appendChild(frame);
        grid.appendChild(cell);
      });
      hostEl.appendChild(grid);
      return {
        count: sections.length,
        unmount: function () {
          createdIds.forEach(function (fid) { mountedChildFrames.delete(fid); });
          hostEl.innerHTML = '';
        }
      };
    },
    storage: {
      get: function (key) { return rpc('storage.get', { scope: SCOPE_ID, key: String(key) }); },
      set: function (key, value) { return rpc('storage.set', { scope: SCOPE_ID, key: String(key), value: value }); },
      remove: function (key) { return rpc('storage.remove', { scope: SCOPE_ID, key: String(key) }); },
    },
    openModal: function (spec) {
      return rpc('modal.open', spec || {});
    },
    confirmDeleteRecord: function (spec) {
      return rpc('record.confirmDelete', spec || {});
    },
    closeModal: function (result) {
      window.parent.postMessage({ type: 'omni:modal-close', result: result === undefined ? null : result }, '*');
    },
    navigate: function (route, params) {
      window.parent.postMessage({ type: 'omni:navigate', route: route, params: params || {} }, '*');
    },
    syncRoute: function (params, replace) {
      window.parent.postMessage({ type: 'omni:sync-route', params: params || {}, replace: replace !== false }, '*');
    },
    download: function (url, filename) {
      window.parent.postMessage({ type: 'omni:download', url: url, filename: filename || '' }, '*');
    },
    reloadAndResume: function (resume) {
      window.parent.postMessage({ type: 'omni:reload-resume', resume: resume || {} }, '*');
    },
    extension: {
      ping: function (timeoutMs) {
        return rpc('extension.request', { action: 'ping', payload: {}, timeoutMs: timeoutMs || 2000 });
      },
      request: function (action, payload, timeoutMs) {
        return rpc('extension.request', { action: action, payload: payload || {}, timeoutMs: timeoutMs || 180000 });
      },
      onReady: function (cb) {
        extReadyListeners.add(cb);
        return function () { extReadyListeners.delete(cb); };
      },
    },
    events: {
      recent: function (typePrefix, limit) { return rpc('events.recent', { typePrefix: typePrefix, limit: limit }); },
      subscribe: function (typePrefix, onEvent) {
        var subId = ++seq;
        subs.set(subId, onEvent);
        window.parent.postMessage({ type: 'omni:subscribe', subId: subId, prefix: typePrefix || '*' }, '*');
        return function () {
          subs.delete(subId);
          window.parent.postMessage({ type: 'omni:unsubscribe', subId: subId }, '*');
        };
      },
    },
    fileUrl: function (relPath, targetAppId) {
      var raw = String(relPath || '').trim();
      var wt = String(window.__OMNI_FILE_TOKEN__ || '');
      if (raw.indexOf('/files/apps/') === 0) {
        if (!wt || /[?&](?:wt|pt|token)=/.test(raw)) return raw;
        return raw + (raw.indexOf('?') >= 0 ? '&' : '?') + 'wt=' + encodeURIComponent(wt);
      }
      var clean = raw.replace(/^\\/+/, '');
      var ownerApp = String(targetAppId || window.__OMNI_APP_ID__ || '').trim();
      var base = '/files/apps/' + encodeURIComponent(ownerApp) + '/' + clean;
      return wt ? (base + '?wt=' + encodeURIComponent(wt)) : base;
    },
  };

  (function installFileTokenDomDecorator() {
    var wt = String(window.__OMNI_FILE_TOKEN__ || '');
    if (!wt || typeof MutationObserver !== 'function') return;
    function upgradeAttr(el, attr) {
      if (!el || !el.getAttribute) return;
      var val = el.getAttribute(attr);
      if (!val || val.indexOf('/files/apps/') !== 0 || /[?&](?:wt|pt|token)=/.test(val)) return;
      var hashIdx = val.indexOf('#');
      var base = hashIdx >= 0 ? val.slice(0, hashIdx) : val;
      var hash = hashIdx >= 0 ? val.slice(hashIdx) : '';
      el.setAttribute(attr, base + (base.indexOf('?') >= 0 ? '&' : '?') + 'wt=' + encodeURIComponent(wt) + hash);
    }
    function scanNode(node) {
      if (!node || node.nodeType !== 1) return;
      upgradeAttr(node, 'src');
      upgradeAttr(node, 'href');
      upgradeAttr(node, 'poster');
      if (node.querySelectorAll) {
        node.querySelectorAll('[src^="/files/apps/"],[href^="/files/apps/"],[poster^="/files/apps/"]').forEach(function (child) {
          upgradeAttr(child, 'src');
          upgradeAttr(child, 'href');
          upgradeAttr(child, 'poster');
        });
      }
    }
    var mo = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var rec = records[i];
        if (rec.type === 'attributes' && rec.attributeName) {
          upgradeAttr(rec.target, rec.attributeName);
        } else if (rec.addedNodes) {
          for (var j = 0; j < rec.addedNodes.length; j++) scanNode(rec.addedNodes[j]);
        }
      }
    });
    var startObserve = function () {
      if (!document.documentElement) return;
      scanNode(document.documentElement);
      mo.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['src', 'href', 'poster'],
      });
    };
    if (document.documentElement) startObserve();
    else window.addEventListener('DOMContentLoaded', startObserve, { once: true });
  })();

  if (IS_AUTO_HEIGHT) {
    var reportHeight = function () {
      var h = Math.max(
        document.documentElement ? document.documentElement.scrollHeight : 0,
        document.body ? document.body.scrollHeight : 0
      );
      if (h > 0) {
        window.parent.postMessage({ type: 'omni:resize', height: h }, '*');
      }
    };
    window.addEventListener('load', reportHeight);
    if (typeof ResizeObserver === 'function') {
      var ro = new ResizeObserver(reportHeight);
      if (document.documentElement) ro.observe(document.documentElement);
      window.addEventListener('DOMContentLoaded', function () {
        if (document.body) ro.observe(document.body);
        reportHeight();
      });
    } else {
      setInterval(reportHeight, 400);
    }
  }

  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[download]') : null;
    if (!a || !a.href) return;
    ev.preventDefault();
    window.omni.download(a.href, a.getAttribute('download') || '');
  });
})();
</script>`;

let workbenchFileToken = '';

export function appendWorkbenchFileToken(rawUrl: string, token = workbenchFileToken): string {
  if (!token || !rawUrl.startsWith('/files/apps/')) return rawUrl;
  const hashIdx = rawUrl.indexOf('#');
  const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
  if (/[?&](?:wt|pt|token)=/.test(base)) return rawUrl;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}wt=${encodeURIComponent(token)}${hash}`;
}

export function decorateFileUrlsInString(input: string, token = workbenchFileToken): string {
  if (!token || !input.includes('/files/apps/')) return input;
  if (/^\/files\/apps\/[a-zA-Z0-9_-]{1,64}\/\S+$/.test(input)) {
    return appendWorkbenchFileToken(input, token);
  }
  let out = input.replace(
    /\b(src|href|poster)=(["'])(\/files\/apps\/[a-zA-Z0-9_-]{1,64}\/[^"'<>\\\s]+)\2/gi,
    (_m, attr: string, quote: string, url: string) =>
      `${attr}=${quote}${appendWorkbenchFileToken(url, token)}${quote}`,
  );
  if (out.includes('](/files/apps/')) {
    out = out.replace(
      /(\]\()(\/files\/apps\/[a-zA-Z0-9_-]{1,64}\/[^)\s]+)(\))/g,
      (_m, open: string, url: string, close: string) =>
        `${open}${appendWorkbenchFileToken(url, token)}${close}`,
    );
  }
  if (out.includes('/files/apps/') && /\burl\(/i.test(out)) {
    out = out.replace(
      /(\burl\(\s*["']?)(\/files\/apps\/[a-zA-Z0-9_-]{1,64}\/[^"')\s]+)(["']?\s*\))/gi,
      (_m, open: string, url: string, close: string) =>
        `${open}${appendWorkbenchFileToken(url, token)}${close}`,
    );
  }
  return out;
}

export function decorateFileUrlsInValue<T>(value: T, token = workbenchFileToken): T {
  if (!token || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return decorateFileUrlsInString(value, token) as unknown as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const decorated = decorateFileUrlsInValue(item, token);
      if (decorated !== item) changed = true;
      return decorated;
    });
    return (changed ? next : value) as unknown as T;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const decorated = decorateFileUrlsInValue(v, token);
      if (decorated !== v) changed = true;
      next[k] = decorated;
    }
    return (changed ? next : value) as unknown as T;
  }
  return value;
}

export function injectBridge(
  html: string,
  options?: {
    appId?: string;
    fileToken?: string;
    navParams?: Record<string, unknown>;
    isModal?: boolean;
    slot?: 'sidebar' | 'settings' | 'modal' | 'section';
    storageScope?: string;
    autoHeight?: boolean;
    theme?: ResolvedTheme;
    themeMode?: ThemeMode;
  },
): string {
  const isModal = Boolean(options?.isModal);
  const slot = isModal ? 'modal' : (options?.slot ?? 'sidebar');
  const storageScope = options?.storageScope ?? 'default';
  const appOwnerId =
    options?.appId ?? (storageScope.startsWith('app:') ? storageScope.slice(4) : '');
  const fileToken = options?.fileToken ?? workbenchFileToken;
  const autoHeight = Boolean(options?.autoHeight);
  const navParams = options?.navParams;
  const themeState = getThemeState();
  const theme = options?.theme ?? themeState.resolved;
  const themeMode = options?.themeMode ?? themeState.mode;
  const locState = getLocaleState();
  const bridgeStringsJson = JSON.stringify(getBridgeStrings()).replace(/</g, '\\u003c');
  const decoratedHtml = decorateFileUrlsInString(html, fileToken);

  const hasViewport = /<meta[^>]+name=["']viewport["']/i.test(decoratedHtml);
  const viewportTag = hasViewport ? '' : '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">';
  const baseTag = `<base href="${window.location.origin}/">`;
  const bootFlagsScript = `<script>window.__OMNI_IS_MODAL__=${isModal ? 'true' : 'false'};window.__OMNI_SLOT__=${JSON.stringify(slot)};window.__OMNI_STORAGE_SCOPE__=${JSON.stringify(storageScope)};window.__OMNI_APP_ID__=${JSON.stringify(appOwnerId)};window.__OMNI_FILE_TOKEN__=${JSON.stringify(fileToken)};window.__OMNI_AUTO_HEIGHT__=${autoHeight ? 'true' : 'false'};window.__OMNI_THEME__=${JSON.stringify(theme)};window.__OMNI_THEME_MODE__=${JSON.stringify(themeMode)};window.__OMNI_LOCALE__=${JSON.stringify(locState.locale)};window.__OMNI_LOCALE_DIR__=${JSON.stringify(locState.dir)};window.__OMNI_BRIDGE_STRINGS__=${bridgeStringsJson};document.documentElement.setAttribute('data-omni-slot',${JSON.stringify(slot)});document.documentElement.setAttribute('data-theme',${JSON.stringify(theme)});document.documentElement.setAttribute('data-theme-mode',${JSON.stringify(themeMode)});document.documentElement.style.colorScheme=${JSON.stringify(theme)};document.documentElement.lang=${JSON.stringify(locState.locale)};document.documentElement.dir=${JSON.stringify(locState.dir)};</script>`;
  const paramsScript = navParams && Object.keys(navParams).length
    ? `<script>window.__OMNI_NAV_PARAMS__=${JSON.stringify(navParams).replace(/</g, '\\u003c')};</script>`
    : `<script>window.__OMNI_NAV_PARAMS__={};</script>`;
  const headPayload = viewportTag + baseTag + THEME_VARS_STYLE + bootFlagsScript + paramsScript + BRIDGE_SCRIPT;
  if (/<head[^>]*>/i.test(decoratedHtml)) {
    return decoratedHtml.replace(/<head[^>]*>/i, (m) => m + '\n' + headPayload);
  }
  if (/<html[^>]*>/i.test(decoratedHtml)) {
    return decoratedHtml.replace(/<html[^>]*>/i, (m) => m + '\n<head>' + headPayload + '</head>');
  }
  return `<!doctype html><html><head><meta charset="utf-8">${headPayload}</head><body>${decoratedHtml}</body></html>`;
}

type SharedSubscriber = {
  prefix: string;
  deliver: (event: { type?: string }) => void;
};

const sharedSubscribers = new Map<string, SharedSubscriber>();
let sharedStreamController: AbortController | null = null;
let sharedCanvasSeq = 0;
const mountedFrames = new Set<HTMLIFrameElement>();
let themeSyncAttached = false;

function ensureThemeBroadcast(): void {
  if (themeSyncAttached) return;
  themeSyncAttached = true;
  subscribeTheme(({ mode, resolved }) => {
    const msg = { type: 'omni:theme', theme: resolved, mode };
    for (const frame of mountedFrames) {
      try {
        frame.contentWindow?.postMessage(msg, '*');
      } catch {
        // ignore detached frames
      }
    }
  });
  subscribeLocale(({ locale, base, dir }) => {
    const msg = { type: 'omni:locale', locale, base, dir, bridgeStrings: getBridgeStrings() };
    for (const frame of mountedFrames) {
      try {
        frame.contentWindow?.postMessage(msg, '*');
      } catch {
        // ignore detached frames
      }
    }
  });
}

type ActiveModalState = {
  overlay: HTMLElement;
  unmount: () => void;
  resolve: (result: unknown) => void;
  closed: boolean;
};

let activeModalState: ActiveModalState | null = null;

export function closeActiveHostModal(result: unknown = null): void {
  const cur = activeModalState;
  if (!cur || cur.closed) return;
  cur.closed = true;
  activeModalState = null;
  try {
    cur.unmount();
  } catch {
    // ignore unmount errors
  }
  cur.overlay.remove();
  cur.resolve(result);
}

export async function openHostModal(
  spec: ModalOpenSpec,
  api: ApiClient,
  context?: {
    onNavigate?: (route: string, params: Record<string, unknown>) => void;
    getShellState?: () => ShellRouteSnapshot;
  },
): Promise<unknown> {
  const targetAppId = String(spec?.appId ?? '').trim();
  const targetEntry = String(spec?.entry ?? '').trim();
  if (!targetAppId || !targetEntry) {
    throw new Error('openModal requires { appId, entry }');
  }
  if (activeModalState) {
    closeActiveHostModal({ replaced: true });
  }

  return new Promise<unknown>((resolve, reject) => {
    const overlay = document.createElement('div');
    overlay.className = 'omni-modal-overlay';
    document.body.appendChild(overlay);

    const state: ActiveModalState = {
      overlay,
      unmount: () => {},
      resolve,
      closed: false,
    };
    activeModalState = state;

    mountAppCanvas(overlay, targetAppId, targetEntry, api, {
      isModal: true,
      navParams: spec.params ?? {},
      getShellState: context?.getShellState,
      onCloseModal: (res) => {
        if (activeModalState === state) {
          closeActiveHostModal(res);
        }
      },
      onNavigate: (route, params) => {
        if (activeModalState === state) {
          closeActiveHostModal({ navigated: true, route });
        }
        context?.onNavigate?.(route, params);
      },
    })
      .then((unmount) => {
        if (state.closed) {
          unmount();
          overlay.remove();
          return;
        }
        state.unmount = unmount;
      })
      .catch((err) => {
        if (activeModalState === state) {
          activeModalState = null;
        }
        state.closed = true;
        overlay.remove();
        reject(err);
      });
  });
}

type RecordPreviewRefItem = {
  fromKind: 'app' | 'record';
  fromId: string;
  appId: string;
  appTitle: string;
  recordType?: string;
  recordTypeTitle?: string;
  recordKey?: string;
  title: string;
  via: string;
  reasonKind:
    | 'subscription_multi'
    | 'subscription_exclusive'
    | 'ref_multi'
    | 'ref_nullable'
    | 'ref_cascade'
    | 'ref_required'
    | 'code_import'
    | 'app_trigger';
  resolution: 'detach' | 'set_null' | 'cascade' | 'restrict';
  defaultChecked: boolean;
  totalTargetsCount?: number;
  field?: string;
  lockedDownstreamCount?: number;
  inspectNavigate: { route: string; params: Record<string, unknown> } | null;
};

type RecordDeletePreviewPayload = {
  canDelete: boolean;
  record: {
    id: string;
    hostApp: string;
    hostAppTitle?: string;
    recordType: string;
    recordTypeTitle?: string;
    recordKey: string;
    title: string;
  };
  containedInApps?: Array<{ appId: string; title: string }>;
  references?: RecordPreviewRefItem[];
  blockers?: Array<{ fromKind: string; fromId: string; via: string }>;
  warningMessage?: string;
  confirmToken: string | null;
};

function escHtml(v: unknown): string {
  return String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

function describeRefReason(ref: RecordPreviewRefItem): string {
  const total = Number(ref.totalTargetsCount ?? 0);
  const rest = Math.max(0, total - 1);
  const field = ref.field || ref.via;
  switch (ref.reasonKind) {
    case 'subscription_multi':
      return t('rdel.reason.subscription_multi', { total, rest });
    case 'subscription_exclusive':
      return ref.resolution === 'cascade'
        ? t('rdel.reason.subscription_exclusive_cascade')
        : t('rdel.reason.subscription_exclusive_locked', {
            downstream: Number(ref.lockedDownstreamCount ?? 1),
          });
    case 'ref_multi':
      return t('rdel.reason.ref_multi', { field, total, rest });
    case 'ref_nullable':
      return t('rdel.reason.ref_nullable', { field });
    case 'ref_cascade':
      return t('rdel.reason.ref_cascade', { field });
    case 'ref_required':
      return t('rdel.reason.ref_required', { field });
    case 'app_trigger':
      return t('rdel.reason.app_trigger', { field });
    case 'code_import':
    default:
      return t('rdel.reason.code_import', { field });
  }
}

function describeRefActionTag(ref: RecordPreviewRefItem): { text: string; cls: string } {
  if (ref.resolution === 'restrict') {
    return { text: t('rdel.tag.restrict'), cls: 'rdel-act-tag danger' };
  }
  if (ref.resolution === 'cascade') {
    return { text: t('rdel.tag.cascade'), cls: 'rdel-act-tag warn' };
  }
  if (ref.resolution === 'set_null') {
    return { text: t('rdel.tag.setNull'), cls: 'rdel-act-tag' };
  }
  return {
    text: ref.reasonKind === 'subscription_multi' ? t('rdel.tag.detachSub') : t('rdel.tag.detachRef'),
    cls: 'rdel-act-tag',
  };
}

export async function openRecordDeleteModal(
  recordId: string,
  api: ApiClient,
  options?: {
    subtitle?: string;
    metrics?: Array<{ value: string; label: string }>;
    notes?: string[];
    impactPromise?: Promise<{
      subtitle?: string;
      metrics?: Array<{ value: string; label: string }>;
      notes?: string[];
    } | null>;
    onNavigate?: (route: string, params: Record<string, unknown>) => void;
  },
): Promise<ConfirmDeleteRecordResult> {
  return new Promise<ConfirmDeleteRecordResult>((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'rdel-backdrop';
    const card = document.createElement('div');
    card.className = 'rdel-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    backdrop.appendChild(card);

    let busy = false;
    let finished = false;
    const finish = (result: ConfirmDeleteRecordResult) => {
      if (finished) return;
      finished = true;
      window.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
      resolve(result);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) finish({ deleted: false });
    };
    window.addEventListener('keydown', onKeyDown);
    backdrop.onclick = (e) => {
      if (e.target === backdrop && !busy) finish({ deleted: false });
    };

    card.innerHTML = `
      <div class="rdel-head">
        <div class="rdel-head-main"><div class="rdel-title">${escHtml(t('rdel.titleFallback'))}</div></div>
        <button type="button" class="icon-close-btn" data-rdel-close="1">✕</button>
      </div>
      <div class="rdel-body"><div style="color:var(--muted);">${escHtml(t('rdel.loading'))}</div></div>
    `;
    card.querySelector<HTMLButtonElement>('[data-rdel-close]')!.onclick = () => {
      if (!busy) finish({ deleted: false });
    };
    document.body.appendChild(backdrop);

    const loadAndRender = async (noticeMessage?: string) => {
      try {
        const locale = getLocaleState().locale;
        const [preview, extraImpact] = await Promise.all([
          api<RecordDeletePreviewPayload>('/records/delete-preview', 'POST', { recordId, locale }),
          options?.impactPromise ? options.impactPromise.catch(() => null) : Promise.resolve(null),
        ]);
        if (finished) return;

        const refs = Array.isArray(preview.references) ? preview.references : [];
        const contained = Array.isArray(preview.containedInApps) ? preview.containedInApps : [];
        const checkedMap = new Map<string, boolean>();
        for (const r of refs) {
          if (r.resolution !== 'restrict') {
            checkedMap.set(r.fromId, Boolean(r.defaultChecked));
          }
        }

        const subtitle = extraImpact?.subtitle ?? options?.subtitle ?? '';
        const metrics = extraImpact?.metrics ?? options?.metrics ?? [];
        const notes = extraImpact?.notes ?? options?.notes ?? [];
        const typeLabel = preview.record.recordTypeTitle || preview.record.recordType;
        const recTitle = preview.record.title || preview.record.recordKey;

        card.innerHTML = `
          <div class="rdel-head">
            <div class="rdel-head-main">
              <div class="rdel-title">${escHtml(t('rdel.title', { type: typeLabel, name: recTitle }))}</div>
              ${
                contained.length > 0
                  ? `<div class="rdel-contain-pill">${escHtml(
                      t('rdel.containedIn', { apps: contained.map((a) => a.title).join('、') }),
                    )}</div>`
                  : ''
              }
            </div>
            <button type="button" class="icon-close-btn" id="rdel-close-x">✕</button>
          </div>
          <div class="rdel-body">
            <div class="rdel-target">
              <div class="rdel-target-top">
                <span class="rdel-target-name">${escHtml(recTitle)}</span>
                <span class="rdel-target-key">${escHtml(preview.record.recordKey)}</span>
              </div>
              ${subtitle ? `<div class="rdel-target-sub">${escHtml(subtitle)}</div>` : ''}
            </div>
            ${
              metrics.length > 0
                ? `<div class="rdel-metrics">${metrics
                    .map(
                      (m) =>
                        `<div class="rdel-metric-cell"><b>${escHtml(m.value)}</b><span>${escHtml(m.label)}</span></div>`,
                    )
                    .join('')}</div>`
                : ''
            }
            ${
              notes.length > 0
                ? `<ul class="rdel-notes">${notes.map((n) => `<li>${escHtml(n)}</li>`).join('')}</ul>`
                : ''
            }
            ${
              refs.length > 0
                ? `<div class="rdel-sec-title">${escHtml(t('rdel.refsTitle', { n: refs.length }))}</div>
                   <div class="rdel-ref-list" id="rdel-ref-list"></div>`
                : `<div style="font-size:12.5px;color:var(--muted);">${escHtml(t('rdel.noRefsNotice'))}</div>`
            }
            <div class="rdel-err" id="rdel-err" ${noticeMessage ? '' : 'hidden'}>${
              noticeMessage ? escHtml(noticeMessage) : ''
            }</div>
          </div>
          <div class="rdel-foot">
            <div class="rdel-status" id="rdel-status"></div>
            <div class="rdel-foot-btns">
              <button type="button" class="btn" id="rdel-cancel">${escHtml(t('common.cancel'))}</button>
              <button type="button" class="btn danger" id="rdel-confirm"></button>
            </div>
          </div>
        `;

        const closeX = card.querySelector<HTMLButtonElement>('#rdel-close-x')!;
        const cancelBtn = card.querySelector<HTMLButtonElement>('#rdel-cancel')!;
        const confirmBtn = card.querySelector<HTMLButtonElement>('#rdel-confirm')!;
        const statusEl = card.querySelector<HTMLElement>('#rdel-status')!;
        const errEl = card.querySelector<HTMLElement>('#rdel-err')!;
        const listEl = card.querySelector<HTMLElement>('#rdel-ref-list');

        closeX.onclick = () => {
          if (!busy) finish({ deleted: false });
        };
        cancelBtn.onclick = () => {
          if (!busy) finish({ deleted: false });
        };

        const renderRefsAndFooter = () => {
          if (listEl) {
            listEl.innerHTML = refs
              .map((r, idx) => {
                const isRestrict = r.resolution === 'restrict';
                const isCascade = r.resolution === 'cascade';
                const isChecked = !isRestrict && Boolean(checkedMap.get(r.fromId));
                const badgeText = r.recordTypeTitle || r.appTitle || r.appId;
                const techKey = r.recordKey || r.fromId;
                const tag = describeRefActionTag(r);
                const navLabel = isRestrict ? t('rdel.goEdit') : t('rdel.inspect');
                return `
                  <div class="rdel-ref-item ${isCascade ? 'is-cascade' : ''} ${isRestrict ? 'is-restrict' : ''}">
                    <label class="rdel-ref-label">
                      ${
                        isRestrict
                          ? `<span class="rdel-ref-lock" aria-hidden="true">🔒</span>`
                          : `<input type="checkbox" class="rdel-ref-check" data-ref-id="${escHtml(r.fromId)}" ${
                              isChecked ? 'checked' : ''
                            } ${busy ? 'disabled' : ''} />`
                      }
                      <span class="rdel-ref-info">
                        <span class="rdel-ref-head">
                          <span class="rdel-type-badge">${escHtml(badgeText)}</span>
                          <span class="rdel-ref-title">${escHtml(r.title)}</span>
                          <span class="rdel-ref-id">${escHtml(techKey)}</span>
                        </span>
                        <span class="rdel-ref-reason">${escHtml(describeRefReason(r))}</span>
                      </span>
                    </label>
                    <div class="rdel-ref-actions">
                      <span class="${tag.cls}">${escHtml(tag.text)}</span>
                      ${
                        r.inspectNavigate && options?.onNavigate
                          ? `<button type="button" class="rdel-link-btn" data-ref-nav="${idx}">${escHtml(navLabel)}</button>`
                          : ''
                      }
                    </div>
                  </div>
                `;
              })
              .join('');

            listEl.querySelectorAll<HTMLInputElement>('[data-ref-id]').forEach((cb) => {
              cb.onchange = () => {
                checkedMap.set(cb.dataset.refId!, cb.checked);
                renderRefsAndFooter();
              };
            });
            listEl.querySelectorAll<HTMLButtonElement>('[data-ref-nav]').forEach((btn) => {
              btn.onclick = (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                if (busy) return;
                const ref = refs[Number(btn.dataset.refNav)];
                if (ref?.inspectNavigate && options?.onNavigate) {
                  const nav = ref.inspectNavigate;
                  finish({ deleted: false, navigated: true });
                  options.onNavigate(nav.route, nav.params || {});
                }
              };
            });
          }

          const hardCount = refs.filter((r) => r.resolution === 'restrict').length;
          const uncheckedCount = refs.filter(
            (r) => r.resolution !== 'restrict' && !checkedMap.get(r.fromId),
          ).length;
          const detachCount = refs.filter(
            (r) => (r.resolution === 'detach' || r.resolution === 'set_null') && checkedMap.get(r.fromId),
          ).length;
          const cascadeCount = refs.filter(
            (r) => r.resolution === 'cascade' && checkedMap.get(r.fromId),
          ).length;

          if (hardCount > 0 || !preview.canDelete || !preview.confirmToken) {
            statusEl.textContent = t('rdel.status.hardBlocked', { n: Math.max(1, hardCount) });
            confirmBtn.disabled = true;
            confirmBtn.textContent = t('rdel.btn.hardBlocked');
            return;
          }
          if (uncheckedCount > 0) {
            statusEl.textContent = t('rdel.status.unchecked', { n: uncheckedCount });
            confirmBtn.disabled = true;
            confirmBtn.textContent = t('rdel.btn.unchecked');
            return;
          }

          confirmBtn.disabled = busy;
          if (detachCount > 0 && cascadeCount > 0) {
            statusEl.textContent = t('rdel.status.readyDetachAndCascade', {
              detach: detachCount,
              cascade: cascadeCount,
            });
            confirmBtn.textContent = t('rdel.btn.confirmBoth');
          } else if (cascadeCount > 0) {
            statusEl.textContent = t('rdel.status.readyCascade', { cascade: cascadeCount });
            confirmBtn.textContent = t('rdel.btn.confirmCascade');
          } else if (detachCount > 0) {
            statusEl.textContent = t('rdel.status.readyDetach', { detach: detachCount });
            confirmBtn.textContent = t('rdel.btn.confirmDetach');
          } else {
            statusEl.textContent = '';
            confirmBtn.textContent = t('rdel.btn.confirmClean');
          }
        };

        renderRefsAndFooter();

        confirmBtn.onclick = async () => {
          if (busy || confirmBtn.disabled || !preview.confirmToken) return;
          busy = true;
          confirmBtn.disabled = true;
          cancelBtn.disabled = true;
          closeX.disabled = true;
          confirmBtn.textContent = t('rdel.btn.deleting');
          errEl.hidden = true;
          errEl.textContent = '';

          const detachRecordIds = refs
            .filter((r) => (r.resolution === 'detach' || r.resolution === 'set_null') && checkedMap.get(r.fromId))
            .map((r) => r.fromId);
          const cascadeDeleteRecordIds = refs
            .filter((r) => r.resolution === 'cascade' && checkedMap.get(r.fromId))
            .map((r) => r.fromId);

          try {
            const delOut = await api<{
              deleted: boolean;
              recordId: string;
              detachedRecordIds: string[];
              cascadedRecordIds: string[];
            }>('/records/delete', 'POST', {
              recordId,
              confirmToken: preview.confirmToken,
              detachRecordIds,
              cascadeDeleteRecordIds,
            });
            busy = false;
            finish({
              deleted: true,
              recordId: delOut.recordId,
              detachedRecordIds: delOut.detachedRecordIds,
              cascadedRecordIds: delOut.cascadedRecordIds,
            });
          } catch (err) {
            busy = false;
            const msg = err instanceof Error ? err.message : String(err);
            await loadAndRender(msg);
          }
        };
      } catch (err) {
        if (finished) return;
        card.innerHTML = `
          <div class="rdel-head">
            <div class="rdel-head-main"><div class="rdel-title">${escHtml(t('rdel.titleFallback'))}</div></div>
            <button type="button" class="icon-close-btn" id="rdel-err-close">✕</button>
          </div>
          <div class="rdel-body"><div class="rdel-err">${escHtml(err instanceof Error ? err.message : String(err))}</div></div>
          <div class="rdel-foot">
            <div class="rdel-foot-btns"><button type="button" class="btn" id="rdel-err-ok">${escHtml(t('common.ok'))}</button></div>
          </div>
        `;
        card.querySelector<HTMLButtonElement>('#rdel-err-close')!.onclick = () => finish({ deleted: false });
        card.querySelector<HTMLButtonElement>('#rdel-err-ok')!.onclick = () => finish({ deleted: false });
      }
    };

    void loadAndRender();
  });
}

function matchesEventTypePrefix(rawPrefix: string, eventType: string): boolean {
  if (!rawPrefix || rawPrefix === '*') return true;
  const clean = rawPrefix.endsWith('*') ? rawPrefix.slice(0, -1) : rawPrefix;
  return eventType.startsWith(clean);
}

function ensureSharedEventStream(): void {
  if (sharedStreamController || sharedSubscribers.size === 0) return;
  const ac = new AbortController();
  sharedStreamController = ac;

  void (async () => {
    while (!ac.signal.aborted && sharedSubscribers.size > 0) {
      try {
        const resp = await fetch('/api/events/stream?prefix=*', {
          headers: { 'x-omniweaver-ui': '1' },
          signal: ac.signal,
        });
        if (!resp.ok || !resp.body) {
          throw new Error(`SSE HTTP ${resp.status}`);
        }
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (!ac.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            for (const line of block.split('\n')) {
              if (!line.startsWith('data: ')) continue;
              try {
                const event = JSON.parse(line.slice(6)) as { type?: string };
                const evType = typeof event?.type === 'string' ? event.type : '';
                for (const sub of sharedSubscribers.values()) {
                  if (matchesEventTypePrefix(sub.prefix, evType)) {
                    sub.deliver(event);
                  }
                }
              } catch {
                // ignore malformed frame
              }
            }
          }
        }
      } catch {
        // aborted or disconnected
      }
      if (ac.signal.aborted || sharedSubscribers.size === 0) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1500);
        ac.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
    }
    if (sharedStreamController === ac) {
      sharedStreamController = null;
    }
  })();
}

function addSharedSubscriber(key: string, sub: SharedSubscriber): void {
  sharedSubscribers.set(key, sub);
  ensureSharedEventStream();
}

function removeSharedSubscriber(key: string): void {
  sharedSubscribers.delete(key);
  if (sharedSubscribers.size === 0 && sharedStreamController) {
    sharedStreamController.abort();
    sharedStreamController = null;
  }
}

async function fetchAppEntryHtml(appId: string, entry: string): Promise<string> {
  const entryPath = entry
    .replace(/^\/+/, '')
    .split('/')
    .map(encodeURIComponent)
    .join('/');
  const htmlRes = await fetch(`/api/apps/${encodeURIComponent(appId)}/${entryPath}`, {
    headers: { 'X-OmniWeaver-UI': '1' },
  });
  const fileTokenHeader = htmlRes.headers.get('x-omni-file-token');
  if (fileTokenHeader) {
    workbenchFileToken = fileTokenHeader;
  }
  if (!htmlRes.ok) {
    throw new Error(t('bridge.loadViewFailed', { msg: String(htmlRes.status) }));
  }
  return htmlRes.text();
}

/**
 * Mounts an app's UI inside a sandboxed iframe with CSS variables only, platform-backed storage,
 * nested extension section forwarding, and Action-only RPC.
 */
export async function mountAppCanvas(
  container: HTMLElement,
  appId: string,
  entry: string,
  api: ApiClient,
  options?: {
    isModal?: boolean;
    slot?: 'sidebar' | 'settings' | 'modal' | 'section';
    autoHeight?: boolean;
    storageScope?: string;
    navParams?: Record<string, unknown>;
    onNavigate?: (route: string, params: Record<string, unknown>) => void;
    onSyncRoute?: (params: Record<string, unknown>, replace: boolean) => void;
    onCloseModal?: (result: unknown) => void;
    getShellState?: () => ShellRouteSnapshot;
  },
): Promise<() => void> {
  container.innerHTML = `<div class="canvas-loading">${t('bridge.loadingPage')}</div>`;
  const html = await fetchAppEntryHtml(appId, entry);

  const iframe = document.createElement('iframe');
  iframe.className = options?.autoHeight ? 'app-canvas-frame auto-height' : 'app-canvas-frame';
  iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads');
  iframe.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen');
  iframe.setAttribute('allowfullscreen', 'true');
  iframe.setAttribute('title', `${appId}:${entry}`);
  if (options?.isModal) {
    iframe.setAttribute('allowtransparency', 'true');
  }
  const slot = options?.isModal ? 'modal' : (options?.slot ?? 'sidebar');
  iframe.srcdoc = injectBridge(html, {
    navParams: options?.navParams,
    isModal: Boolean(options?.isModal),
    slot,
    storageScope: options?.storageScope ?? `app:${appId}`,
    autoHeight: Boolean(options?.autoHeight),
  });

  const canvasId = ++sharedCanvasSeq;
  const activeSubKeys = new Set<string>();

  function requestHostExtension<T = unknown>(extAction: string, payload: unknown, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const reqId = `omni_ext_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      const timer = window.setTimeout(() => {
        window.removeEventListener('message', onExtReply);
        if (extAction === 'ping') resolve({ installed: false } as unknown as T);
        else reject(new Error(`EXTENSION_NOT_INSTALLED: ${t('bridge.extNotDetected')}`));
      }, timeoutMs);
      function onExtReply(e: MessageEvent) {
        if (e.source !== window) return;
        const d = e.data as { source?: string; reqId?: string; ok?: boolean; result?: unknown; error?: string } | null;
        if (!d || d.source !== 'omniweaver-extension' || d.reqId !== reqId) return;
        window.clearTimeout(timer);
        window.removeEventListener('message', onExtReply);
        if (d.ok === false) reject(new Error(d.error || t('bridge.extFailed', { msg: 'unknown' })));
        else resolve(d.result as T);
      }
      window.addEventListener('message', onExtReply);
      window.postMessage(
        {
          source: 'omniweaver-host',
          reqId,
          action: extAction,
          payload: payload ?? {},
        },
        window.location.origin,
      );
    });
  }

  async function probeHostExtension(timeoutMs: number): Promise<{ installed: boolean; version?: string }> {
    const firstTryMs = document.readyState === 'complete' ? timeoutMs : Math.min(450, timeoutMs);
    const first = await requestHostExtension<{ installed?: boolean; version?: string }>('ping', {}, firstTryMs);
    if (first && first.installed) return { installed: true, version: first.version };
    if (document.readyState !== 'complete') {
      await new Promise<void>((resolve) => {
        window.addEventListener('load', () => setTimeout(resolve, 140), { once: true });
        setTimeout(resolve, 1200);
      });
      const second = await requestHostExtension<{ installed?: boolean; version?: string }>('ping', {}, Math.max(1200, timeoutMs));
      if (second && second.installed) return { installed: true, version: second.version };
    } else if (document.documentElement.hasAttribute('data-omniweaver-assistant')) {
      const retry = await requestHostExtension<{ installed?: boolean; version?: string }>('ping', {}, Math.max(2200, timeoutMs));
      if (retry && retry.installed) return { installed: true, version: retry.version };
    }
    return { installed: false };
  }

  let hostExtAnnounced = false;
  const announceExtIfInstalled = async () => {
    if (hostExtAnnounced) return;
    const res = await requestHostExtension<{ installed?: boolean; version?: string }>('ping', {}, 1200).catch(
      (): { installed?: boolean; version?: string } => ({ installed: false }),
    );
    if (res && res.installed) {
      hostExtAnnounced = true;
      iframe.contentWindow?.postMessage({ type: 'omni:extension-ready', version: res.version || '1.0.0' }, '*');
    }
  };
  const onHostWindowMessage = (e: MessageEvent) => {
    if (e.source !== window) return;
    const d = e.data as { source?: string; version?: string } | null;
    if (d && d.source === 'omniweaver-extension-ready') {
      hostExtAnnounced = true;
      iframe.contentWindow?.postMessage({ type: 'omni:extension-ready', version: d.version || '1.1.0' }, '*');
    }
  };
  const onHostVisibilityOrFocus = () => {
    if (document.visibilityState === 'visible') {
      void announceExtIfInstalled();
    }
  };
  window.addEventListener('message', onHostWindowMessage);
  window.addEventListener('focus', onHostVisibilityOrFocus);
  document.addEventListener('visibilitychange', onHostVisibilityOrFocus);

  const onMessage = async (ev: MessageEvent) => {
    if (ev.source !== iframe.contentWindow) return;
    const msg = ev.data as {
      type?: string;
      id?: number;
      subId?: number;
      prefix?: string;
      method?: string;
      height?: number;
      params?: Record<string, unknown>;
      replace?: boolean;
      result?: unknown;
    };
    if (!msg) return;

    if (msg.type === 'omni:resize' && options?.autoHeight && typeof msg.height === 'number') {
      iframe.style.height = `${Math.max(80, Math.ceil(msg.height))}px`;
      return;
    }

    if (msg.type === 'omni:modal-close') {
      options?.onCloseModal?.(msg.result ?? null);
      return;
    }

    if (msg.type === 'omni:navigate' && typeof (msg as { route?: unknown }).route === 'string') {
      const m = msg as { route: string; params?: Record<string, unknown> };
      options?.onNavigate?.(m.route, m.params ?? {});
      return;
    }

    if (msg.type === 'omni:sync-route') {
      options?.onSyncRoute?.(msg.params ?? {}, msg.replace !== false);
      return;
    }

    if (msg.type === 'omni:reload-resume') {
      const m = msg as { resume?: Record<string, unknown> };
      const rawResume = m.resume ?? {};
      let toPersist: Record<string, unknown> = rawResume;
      if (options?.isModal && !('route' in rawResume)) {
        const shellState = options.getShellState?.();
        toPersist = {
          ...(shellState ? { route: shellState.route, params: shellState.params } : {}),
          modal: {
            appId,
            entry,
            params: { ...(options.navParams ?? {}), ...rawResume },
          },
        };
      }
      try {
        sessionStorage.setItem('omniweaver_resume_nav', JSON.stringify(toPersist));
      } catch {
        // ignore storage quota errors
      }
      window.location.reload();
      return;
    }

    if (msg.type === 'omni:download' && typeof (msg as { url?: unknown }).url === 'string') {
      const m = msg as { url: string; filename?: string };
      let resolvedUrl: URL;
      try {
        resolvedUrl = new URL(m.url, window.location.origin);
      } catch {
        return;
      }
      if (!['http:', 'https:', 'blob:', 'data:'].includes(resolvedUrl.protocol)) return;
      const a = document.createElement('a');
      a.href = resolvedUrl.toString();
      a.download = typeof m.filename === 'string' && m.filename ? m.filename : '';
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 200);
      return;
    }

    if (msg.type === 'omni:subscribe' && typeof msg.subId === 'number') {
      const subId = msg.subId;
      const key = `${canvasId}:${subId}`;
      activeSubKeys.add(key);
      addSharedSubscriber(key, {
        prefix: String(msg.prefix ?? '*'),
        deliver: (event) => {
          iframe.contentWindow?.postMessage(
            { type: 'omni:event', subId, event: decorateFileUrlsInValue(event) },
            '*',
          );
        },
      });
      return;
    }

    if (msg.type === 'omni:unsubscribe' && typeof msg.subId === 'number') {
      const key = `${canvasId}:${msg.subId}`;
      activeSubKeys.delete(key);
      removeSharedSubscriber(key);
      return;
    }

    if (msg.type !== 'omni:request' || typeof msg.id !== 'number') return;

    const reply = (payload: { result?: unknown; error?: string }) => {
      const decorated =
        payload.result !== undefined
          ? { ...payload, result: decorateFileUrlsInValue(payload.result) }
          : payload;
      iframe.contentWindow?.postMessage(
        { type: 'omni:response', id: msg.id, ...decorated },
        '*',
      );
    };

    try {
      const p = msg.params ?? {};
      switch (msg.method) {
        case 'modal.open': {
          const modalRes = await openHostModal(
            {
              appId: String(p.appId ?? ''),
              entry: String(p.entry ?? ''),
              params:
                p.params && typeof p.params === 'object' && !Array.isArray(p.params)
                  ? (p.params as Record<string, unknown>)
                  : {},
            },
            api,
            {
              onNavigate: options?.onNavigate,
              getShellState: options?.getShellState,
            },
          );
          reply({ result: modalRes });
          break;
        }
        case 'record.confirmDelete': {
          const recType = typeof p.recordType === 'string' ? p.recordType.trim() : '';
          const recKey = typeof p.recordKey === 'string' ? p.recordKey.trim() : '';
          const rawRecId = typeof p.recordId === 'string' ? p.recordId.trim() : '';
          const targetRecId = recType && recKey ? `${appId}:${recType}:${recKey}` : rawRecId;
          if (!targetRecId || !targetRecId.startsWith(`${appId}:`)) {
            throw new Error(`RECORD_DELETE_HOST_MISMATCH: app "${appId}" can only delete its own hosted records.`);
          }
          let impactPromise:
            | Promise<{
                subtitle?: string;
                metrics?: Array<{ value: string; label: string }>;
                notes?: string[];
              } | null>
            | undefined;
          if (p.impactAction && typeof p.impactAction === 'object' && !Array.isArray(p.impactAction)) {
            const ia = p.impactAction as { action?: unknown; input?: unknown };
            const actStr = typeof ia.action === 'string' ? ia.action.trim() : '';
            if (actStr) {
              if (!actStr.startsWith(`${appId}.`)) {
                throw new Error(`CROSS_APP_IMPACT_ACTION_DENIED: "${actStr}" does not belong to "${appId}".`);
              }
              const actName = actStr.slice(appId.length + 1);
              impactPromise = api<{ output?: Record<string, unknown> }>(
                `/actions/${encodeURIComponent(appId)}/${encodeURIComponent(actName)}`,
                'POST',
                { input: ia.input ?? {} },
              ).then((r) => {
                const o = r?.output ?? {};
                return {
                  subtitle: typeof o.subtitle === 'string' ? o.subtitle : undefined,
                  metrics: Array.isArray(o.metrics)
                    ? (o.metrics as Array<{ value: string; label: string }>)
                    : undefined,
                  notes: Array.isArray(o.notes) ? (o.notes as string[]) : undefined,
                };
              });
            }
          }
          const delRes = await openRecordDeleteModal(targetRecId, api, {
            subtitle: typeof p.subtitle === 'string' ? p.subtitle : undefined,
            metrics: Array.isArray(p.metrics)
              ? (p.metrics as Array<{ value: string; label: string }>)
              : undefined,
            notes: Array.isArray(p.notes) ? (p.notes as string[]) : undefined,
            impactPromise,
            onNavigate: (route, navParams) => {
              if (options?.isModal) {
                closeActiveHostModal({ navigated: true, route });
              }
              options?.onNavigate?.(route, navParams);
            },
          });
          reply({ result: delRes });
          break;
        }
        case 'action.call': {
          const actionId = String(p.actionId ?? '');
          const dot = actionId.indexOf('.');
          if (dot <= 0) throw new Error(`Invalid actionId: ${actionId}`);
          const targetApp = actionId.slice(0, dot);
          const targetAct = actionId.slice(dot + 1);
          const result = await api(
            `/actions/${encodeURIComponent(targetApp)}/${encodeURIComponent(targetAct)}`,
            'POST',
            { input: p.input ?? {} },
          );
          reply({ result });
          break;
        }
        case 'extensions.blocks': {
          const point = String(p.point ?? '');
          const res = await api<{ items: unknown[] }>(
            `/extensions/${encodeURIComponent(point)}/blocks`,
            'POST',
            { payload: p.payload ?? {} },
          );
          reply({ result: res.items });
          break;
        }
        case 'extensions.sections': {
          const point = String(p.point ?? '');
          const sectionParams =
            p.params && typeof p.params === 'object' && !Array.isArray(p.params)
              ? (p.params as Record<string, unknown>)
              : {};
          const contribs = await api<{ extensions: Record<string, ExtensionSectionContribution[]> }>('/contributions');
          const list = (contribs.extensions?.[point] ?? []).filter((c) => Boolean(c.entry));
          const compiledSections = await Promise.all(
            list.map(async (sec) => {
              const rawHtml = await fetchAppEntryHtml(sec.appId, sec.entry!);
              const srcdoc = injectBridge(rawHtml, {
                navParams: sectionParams,
                slot: 'section',
                storageScope: `app:${sec.appId}`,
                autoHeight: true,
              });
              return {
                id: sec.id,
                appId: sec.appId,
                title: sec.title,
                width: sec.width,
                srcdoc,
              };
            }),
          );
          reply({ result: { sections: compiledSections } });
          break;
        }
        case 'storage.get': {
          const scope = encodeURIComponent(String(p.scope ?? `app:${appId}`));
          const key = encodeURIComponent(String(p.key ?? ''));
          const r = await api<{ value: unknown }>(`/storage/${scope}/${key}`);
          reply({ result: r.value });
          break;
        }
        case 'storage.set': {
          const scope = encodeURIComponent(String(p.scope ?? `app:${appId}`));
          const key = encodeURIComponent(String(p.key ?? ''));
          await api(`/storage/${scope}/${key}`, 'PUT', { value: p.value ?? null });
          reply({ result: { ok: true } });
          break;
        }
        case 'storage.remove': {
          const scope = encodeURIComponent(String(p.scope ?? `app:${appId}`));
          const key = encodeURIComponent(String(p.key ?? ''));
          await api(`/storage/${scope}/${key}`, 'DELETE');
          reply({ result: { ok: true } });
          break;
        }
        case 'events.recent': {
          const qs = new URLSearchParams();
          const pref = typeof p.typePrefix === 'string' ? p.typePrefix : '';
          if (pref) qs.set('prefix', pref);
          if (typeof p.limit === 'number') qs.set('limit', String(p.limit));
          const res = await api<{ items: unknown[] }>(`/events/recent?${qs.toString()}`);
          reply({ result: res.items });
          break;
        }
        case 'extension.request': {
          const extAction = String(p.action ?? '');
          const timeoutMs = typeof p.timeoutMs === 'number' && p.timeoutMs > 0 ? p.timeoutMs : 5000;
          const extResult =
            extAction === 'ping'
              ? await probeHostExtension(timeoutMs)
              : await requestHostExtension(extAction, p.payload ?? {}, timeoutMs);
          if (extAction === 'ping' && (extResult as { installed?: boolean })?.installed) {
            hostExtAnnounced = true;
          }
          reply({ result: extResult });
          break;
        }
        default:
          reply({ error: `Unknown bridge method: ${String(msg.method)}` });
      }
    } catch (error) {
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  window.addEventListener('message', onMessage);
  ensureThemeBroadcast();
  mountedFrames.add(iframe);
  iframe.addEventListener('load', () => {
    const { mode, resolved } = getThemeState();
    iframe.contentWindow?.postMessage({ type: 'omni:theme', theme: resolved, mode }, '*');
    const loc = getLocaleState();
    iframe.contentWindow?.postMessage({ type: 'omni:locale', locale: loc.locale, base: loc.base, dir: loc.dir, bridgeStrings: getBridgeStrings() }, '*');
  });
  container.replaceChildren(iframe);

  return () => {
    mountedFrames.delete(iframe);
    for (const key of activeSubKeys) {
      removeSharedSubscriber(key);
    }
    activeSubKeys.clear();
    window.removeEventListener('message', onMessage);
    window.removeEventListener('message', onHostWindowMessage);
    window.removeEventListener('focus', onHostVisibilityOrFocus);
    document.removeEventListener('visibilitychange', onHostVisibilityOrFocus);
    iframe.remove();
  };
}
