/**
 * Platform injects CSS design variables ONLY — zero global resets or opinionated utility classes,
 * granting Topic and App pages 100% visual freedom while giving System pages shared tokens.
 */
export const THEME_VARS_STYLE = `<style>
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

export const BRIDGE_SCRIPT = `<script>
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
      var points = Array.isArray(pointId) ? pointId.filter(Boolean) : [pointId].filter(Boolean);
      var resList = await Promise.all(
        points.map(function (pt) {
          return rpc('extensions.blocks', { point: pt, payload: payload === undefined ? {} : payload }).catch(function () {
            return { items: [] };
          });
        })
      );
      var list = [];
      resList.forEach(function (res) {
        var arr = Array.isArray(res && res.items) ? res.items : (Array.isArray(res) ? res : []);
        arr.forEach(function (it) { list.push(it); });
      });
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
    var injectAutoHeightStyle = function () {
      if (!document.head || document.getElementById('omni-auto-height-style')) return;
      var st = document.createElement('style');
      st.id = 'omni-auto-height-style';
      st.textContent = 'html,body{min-height:0!important;height:auto!important;}';
      document.head.appendChild(st);
    };
    if (document.head) injectAutoHeightStyle();
    else window.addEventListener('DOMContentLoaded', injectAutoHeightStyle, { once: true });

    var lastReportedH = 0;
    var reportHeight = function () {
      injectAutoHeightStyle();
      var bodyH = document.body ? Math.ceil(document.body.getBoundingClientRect().height) : 0;
      var docH = document.documentElement ? Math.ceil(document.documentElement.offsetHeight) : 0;
      var h = bodyH > 0 ? bodyH : docH;
      if (h > 0 && Math.abs(h - lastReportedH) >= 2) {
        lastReportedH = h;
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
