// Content script bridging an authenticated OmniWeaver Web Shell page with the
// OmniWeaver Assistant background worker & toolbar popup. Inert on all non-OmniWeaver pages.
(function () {
  var EXT_VER = '1.2.1';
  var runtimeId = '';
  try {
    runtimeId = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) || '';
  } catch (_) {}
  if (!runtimeId) return;

  if (window.__omniweaverAssistantRuntimeId === runtimeId && window.__omniweaverAssistantVer === EXT_VER) {
    return;
  }
  if (typeof window.__omniweaverAssistantCleanup === 'function') {
    try { window.__omniweaverAssistantCleanup(); } catch (_) {}
  }
  window.__omniweaverAssistantRuntimeId = runtimeId;
  window.__omniweaverAssistantVer = EXT_VER;

  function isOmniWeaverHostPage() {
    var shell = document.getElementById('shell');
    var brand = document.querySelector('#sidebar .brand');
    if (shell && brand && (brand.textContent || '').indexOf('OmniWeaver') !== -1) return true;
    var desc = document.querySelector('meta[name="description"]');
    return Boolean(desc && (desc.getAttribute('content') || '').indexOf('OmniWeaver') !== -1 && document.getElementById('app'));
  }

  function announceIfOmniWeaver() {
    if (!isOmniWeaverHostPage()) return;
    try {
      document.documentElement.setAttribute('data-omniweaver-assistant', EXT_VER);
      window.postMessage({ source: 'omniweaver-extension-ready', version: EXT_VER }, window.location.origin);
      chrome.runtime.sendMessage({
        type: 'omniweaver:register-host',
        origin: window.location.origin,
        url: window.location.href,
      }, function () { void chrome.runtime.lastError; });
    } catch (_) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', announceIfOmniWeaver, { once: true });
  } else {
    announceIfOmniWeaver();
  }

  function onFocusOrVisible() {
    if (document.visibilityState === 'visible') {
      announceIfOmniWeaver();
    }
  }
  window.addEventListener('focus', onFocusOrVisible);
  document.addEventListener('visibilitychange', onFocusOrVisible);

  // 1. Page -> Extension RPC (triggered by OmniWeaver Login Studio)
  function onWindowMessage(ev) {
    if (ev.source !== window || ev.origin !== window.location.origin) return;
    var msg = ev.data;
    if (!msg || msg.source !== 'omniweaver-host' || typeof msg.reqId !== 'string') return;
    if (!isOmniWeaverHostPage()) return;

    try {
      document.documentElement.setAttribute('data-omniweaver-assistant', EXT_VER);
      chrome.runtime.sendMessage(
        {
          type: 'omniweaver:ext-call',
          action: msg.action,
          payload: msg.payload || {},
          hostOrigin: window.location.origin,
        },
        function (resp) {
          var runtimeErr = chrome.runtime.lastError;
          if (runtimeErr) {
            window.postMessage(
              {
                source: 'omniweaver-extension',
                reqId: msg.reqId,
                ok: false,
                error: runtimeErr.message || ((typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getMessage('bgCommErr')) || 'Extension background communication error'),
              },
              window.location.origin,
            );
            return;
          }
          window.postMessage(
            {
              source: 'omniweaver-extension',
              reqId: msg.reqId,
              ok: resp ? resp.ok !== false : true,
              result: resp ? resp.result : null,
              error: resp ? resp.error : undefined,
            },
            window.location.origin,
          );
        },
      );
    } catch (err) {
      window.postMessage(
        {
          source: 'omniweaver-extension',
          reqId: msg.reqId,
          ok: false,
          error: err && err.message ? err.message : ((typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getMessage('extReloaded')) || 'Extension was updated. Please refresh this page.'),
        },
        window.location.origin,
      );
    }
  }
  window.addEventListener('message', onWindowMessage);

  // 2. Extension Popup -> Page RPC (triggered by user clicking inside toolbar popup)
  function onRuntimeMessage(msg, _sender, sendResponse) {
    if (!msg || msg.type !== 'omniweaver:host-rpc') return false;
    if (!isOmniWeaverHostPage()) {
      sendResponse({ ok: false, notOmniHost: true });
      return false;
    }

    var reqId = 'ext_rpc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onReply);
      sendResponse({ ok: false, error: ((typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getMessage('wsTimeout')) || 'Workspace page timed out') });
    }, 12000);

    function onReply(ev) {
      if (ev.source !== window || ev.origin !== window.location.origin) return;
      var d = ev.data;
      if (!d || d.source !== 'omniweaver-host-rpc-reply' || d.reqId !== reqId) return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener('message', onReply);
      sendResponse({ ok: d.ok !== false, result: d.result, error: d.error });
    }

    window.addEventListener('message', onReply);
    window.postMessage(
      {
        source: 'omniweaver-extension-rpc',
        reqId: reqId,
        method: msg.method,
        params: msg.params || {},
      },
      window.location.origin,
    );
    return true;
  }
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  window.__omniweaverAssistantCleanup = function () {
    window.removeEventListener('focus', onFocusOrVisible);
    document.removeEventListener('visibilitychange', onFocusOrVisible);
    window.removeEventListener('message', onWindowMessage);
    try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch (_) {}
  };
})();
