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
    return String(tpl).replace(/\{([a-zA-Z0-9_.-]+)\}/g, function (_, k) {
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
    mountControls: async function (containerOrSelector, pointId, payload, options) {
      var hostEl = typeof containerOrSelector === 'string'
        ? document.querySelector(containerOrSelector)
        : containerOrSelector;
      if (!hostEl) return { count: 0 };
      var opts = options && typeof options === 'object' ? options : {};
      var layout = opts.layout === 'inline' ? 'inline' : 'stack';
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
        hostEl.style.gap = '8px';
        hostEl.style.flexWrap = 'wrap';
      } else {
        hostEl.style.flexDirection = 'column';
        hostEl.style.gap = '8px';
      }

      function applyBadgeTone(el, tone) {
        el.style.cssText = 'display:inline-flex;align-items:center;padding:1.5px 7px;border-radius:999px;font-size:11px;font-weight:600;white-space:nowrap;';
        if (tone === 'ok') { el.style.background = 'var(--omni-ok-soft)'; el.style.color = 'var(--omni-ok)'; }
        else if (tone === 'warn') { el.style.background = 'var(--omni-warn-soft)'; el.style.color = 'var(--omni-warn)'; }
        else if (tone === 'danger') { el.style.background = 'var(--omni-danger-soft)'; el.style.color = 'var(--omni-danger)'; }
        else if (tone === 'accent') { el.style.background = 'var(--omni-accent-soft)'; el.style.color = 'var(--omni-accent)'; }
        else { el.style.background = 'var(--omni-surface-3, var(--omni-surface-2))'; el.style.color = 'var(--omni-muted)'; }
      }

      controls.forEach(function (ctrl) {
        var kind = String(ctrl.kind || 'action');
        if (kind === 'select') {
          var sel = document.createElement('select');
          sel.style.cssText = layout === 'inline'
            ? 'padding:7px 10px;border-radius:8px;border:1px solid var(--omni-border);background:var(--omni-surface);color:var(--omni-text);font-size:12.5px;max-width:300px;outline:none;font-family:inherit;'
            : 'width:100%;padding:6px 8px;border-radius:7px;border:1px solid var(--omni-border);background:var(--omni-surface);color:var(--omni-text);font-size:12px;outline:none;font-family:inherit;';
          if (ctrl.title || ctrl.description) sel.title = String(ctrl.title || ctrl.description);
          (Array.isArray(ctrl.options) ? ctrl.options : []).forEach(function (o) {
            var opt = document.createElement('option');
            opt.value = String(o.value);
            opt.textContent = String(o.label);
            if (String(o.value) === String(ctrl.value ?? '')) opt.selected = true;
            sel.appendChild(opt);
          });
          var subEl = null;
          sel.onchange = async function () {
            if (!ctrl.saveAction) return;
            sel.disabled = true;
            try {
              var extra = ctrl.savePayload && typeof ctrl.savePayload === 'object' ? ctrl.savePayload : {};
              var saveBody = Object.assign({}, extra, { value: sel.value });
              var saved = await window.omni.action(String(ctrl.saveAction), saveBody);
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
          lbl.textContent = String(ctrl.label || bridgeStrings.configItem || 'Setting');
          hd.appendChild(lbl);
          if (ctrl.badge) {
            var bdg = document.createElement('span');
            applyBadgeTone(bdg, ctrl.badgeTone || 'accent');
            bdg.textContent = String(ctrl.badge);
            hd.appendChild(bdg);
          }
          card.appendChild(hd);
          if (ctrl.description) {
            subEl = document.createElement('div');
            subEl.style.cssText = 'font-size:11.5px;color:var(--omni-muted);line-height:1.45;';
            subEl.textContent = String(ctrl.description);
            card.appendChild(subEl);
          }
          card.appendChild(sel);
          hostEl.appendChild(card);
          return;
        }
        if (kind === 'badge') {
          var pill = document.createElement('span');
          applyBadgeTone(pill, ctrl.tone || 'neutral');
          pill.textContent = (ctrl.label ? String(ctrl.label) + '：' : '') + String(ctrl.value ?? '');
          hostEl.appendChild(pill);
          return;
        }
        if (kind === 'action') {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:7px 12px;border-radius:8px;font-size:12.5px;font-weight:550;cursor:pointer;font-family:inherit;border:1px solid var(--omni-border);background:var(--omni-surface);color:var(--omni-text);';
          if (ctrl.fullWidth && layout !== 'inline') btn.style.width = '100%';
          if (ctrl.tone === 'purple') {
            btn.style.background = 'rgba(139, 92, 246, 0.14)';
            btn.style.color = '#8b5cf6';
            btn.style.borderColor = 'rgba(139, 92, 246, 0.35)';
          } else if (ctrl.tone === 'primary') {
            btn.style.background = 'var(--omni-accent)';
            btn.style.color = '#fff';
            btn.style.borderColor = 'var(--omni-accent)';
          } else if (ctrl.tone === 'danger') {
            btn.style.color = 'var(--omni-danger)';
            btn.style.borderColor = 'var(--omni-danger)';
          }
          btn.textContent = String(ctrl.label || bridgeStrings.action || 'Action');
          btn.onclick = async function () {
            if (ctrl.navigate && ctrl.navigate.route) {
              window.omni.navigate(ctrl.navigate.route, ctrl.navigate.params || {});
              return;
            }
            if (ctrl.actionId) {
              btn.disabled = true;
              try {
                var r = await window.omni.action(String(ctrl.actionId), ctrl.payload || {});
                if (typeof opts.onSaved === 'function') opts.onSaved(ctrl, r);
              } catch (err) {
                if (typeof opts.onError === 'function') opts.onError(ctrl, err);
                else alert((bridgeStrings.actionFailed || 'Action failed: ') + (err && err.message ? err.message : String(err)));
              } finally {
                btn.disabled = false;
              }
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
  };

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

export function injectBridge(
  html: string,
  options?: {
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
  const autoHeight = Boolean(options?.autoHeight);
  const navParams = options?.navParams;
  const themeState = getThemeState();
  const theme = options?.theme ?? themeState.resolved;
  const themeMode = options?.themeMode ?? themeState.mode;
  const locState = getLocaleState();
  const bridgeStringsJson = JSON.stringify(getBridgeStrings()).replace(/</g, '\\u003c');

  const hasViewport = /<meta[^>]+name=["']viewport["']/i.test(html);
  const viewportTag = hasViewport ? '' : '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">';
  const baseTag = `<base href="${window.location.origin}/">`;
  const bootFlagsScript = `<script>window.__OMNI_IS_MODAL__=${isModal ? 'true' : 'false'};window.__OMNI_SLOT__=${JSON.stringify(slot)};window.__OMNI_STORAGE_SCOPE__=${JSON.stringify(storageScope)};window.__OMNI_AUTO_HEIGHT__=${autoHeight ? 'true' : 'false'};window.__OMNI_THEME__=${JSON.stringify(theme)};window.__OMNI_THEME_MODE__=${JSON.stringify(themeMode)};window.__OMNI_LOCALE__=${JSON.stringify(locState.locale)};window.__OMNI_LOCALE_DIR__=${JSON.stringify(locState.dir)};window.__OMNI_BRIDGE_STRINGS__=${bridgeStringsJson};document.documentElement.setAttribute('data-omni-slot',${JSON.stringify(slot)});document.documentElement.setAttribute('data-theme',${JSON.stringify(theme)});document.documentElement.setAttribute('data-theme-mode',${JSON.stringify(themeMode)});document.documentElement.style.colorScheme=${JSON.stringify(theme)};document.documentElement.lang=${JSON.stringify(locState.locale)};document.documentElement.dir=${JSON.stringify(locState.dir)};</script>`;
  const paramsScript = navParams && Object.keys(navParams).length
    ? `<script>window.__OMNI_NAV_PARAMS__=${JSON.stringify(navParams).replace(/</g, '\\u003c')};</script>`
    : `<script>window.__OMNI_NAV_PARAMS__={};</script>`;
  const headPayload = viewportTag + baseTag + THEME_VARS_STYLE + bootFlagsScript + paramsScript + BRIDGE_SCRIPT;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => m + '\n' + headPayload);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html[^>]*>/i, (m) => m + '\n<head>' + headPayload + '</head>');
  }
  return `<!doctype html><html><head><meta charset="utf-8">${headPayload}</head><body>${html}</body></html>`;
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
          iframe.contentWindow?.postMessage({ type: 'omni:event', subId, event }, '*');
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
      iframe.contentWindow?.postMessage(
        { type: 'omni:response', id: msg.id, ...payload },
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
