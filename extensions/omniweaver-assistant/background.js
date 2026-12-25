const EXT_VERSION = '1.2.1';
const activeWatchers = new Map();

const DEFAULT_WORKSPACE_CANDIDATES = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:3100',
  'http://127.0.0.1:3100',
  'http://localhost:3000',
];

function setBadge(text, color) {
  if (!chrome.action) return;
  chrome.action.setBadgeBackgroundColor({ color: color || '#0d9488' }).catch(() => {});
  chrome.action.setBadgeText({ text: text || '' }).catch(() => {});
}

async function getStoredOrigin() {
  if (!chrome.storage || !chrome.storage.local) return '';
  try {
    const res = await chrome.storage.local.get(['workspaceOrigin']);
    return typeof res.workspaceOrigin === 'string' ? res.workspaceOrigin : '';
  } catch {
    return '';
  }
}

async function saveStoredOrigin(origin) {
  if (!chrome.storage || !chrome.storage.local || !origin) return;
  try {
    await chrome.storage.local.set({ workspaceOrigin: origin });
  } catch {
    // ignore
  }
}

async function injectIntoExistingOmniTabs() {
  if (!chrome.scripting || !chrome.tabs) return;
  try {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    for (const t of tabs) {
      if (!t.id) continue;
      await chrome.scripting.executeScript({
        target: { tabId: t.id },
        files: ['content.js'],
      }).catch(() => {});
    }
  } catch {
    // ignore
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void injectIntoExistingOmniTabs();
});
if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    void injectIntoExistingOmniTabs();
  });
}

function normalizeRootDomain(raw) {
  return String(raw || '').trim().toLowerCase().replace(/^\.+/, '').replace(/\/.*$/, '');
}

function cookieMatchesDomains(cookieDomain, targetDomains) {
  const cd = normalizeRootDomain(cookieDomain);
  if (!cd) return false;
  for (const raw of targetDomains) {
    const td = normalizeRootDomain(raw);
    if (!td) continue;
    if (cd === td || cd.endsWith('.' + td)) return true;
  }
  return false;
}

function mapSameSite(ss) {
  const v = String(ss || '').toLowerCase();
  if (v === 'strict') return 'Strict';
  if (v === 'lax') return 'Lax';
  if (v === 'no_restriction') return 'None';
  return undefined;
}

function domainPriorityIndex(cookieDomain, targetDomains) {
  const cd = normalizeRootDomain(cookieDomain);
  for (let i = 0; i < targetDomains.length; i++) {
    const td = normalizeRootDomain(targetDomains[i]);
    if (td && (cd === td || cd.endsWith('.' + td))) return i;
  }
  return 999;
}

async function collectCookiesForDomains(cookieDomains, storeId) {
  const domains = Array.isArray(cookieDomains) ? cookieDomains.filter(Boolean) : [];
  if (!domains.length) return { cookieCount: 0, cookieNames: [], cookieHeader: '', browserCookies: [] };

  const all = await chrome.cookies.getAll(storeId ? { storeId } : {});
  const matched = all
    .filter((c) => c && c.name && c.value && cookieMatchesDomains(c.domain, domains))
    .sort((a, b) => {
      const pa = domainPriorityIndex(a.domain, domains);
      const pb = domainPriorityIndex(b.domain, domains);
      if (pa !== pb) return pa - pb;
      const pathA = (a.path || '/') === '/' ? 0 : 1;
      const pathB = (b.path || '/') === '/' ? 0 : 1;
      if (pathA !== pathB) return pathA - pathB;
      if (b.value.length !== a.value.length) return b.value.length - a.value.length;
      return (Number(b.expirationDate) || 0) - (Number(a.expirationDate) || 0);
    });

  const browserCookies = [];
  const headerMap = new Map();
  const seenKey = new Set();

  for (const c of matched) {
    const key = `${c.name}|${c.domain}|${c.path || '/'}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    const sameSite = mapSameSite(c.sameSite);
    const domain = c.domain.startsWith('.') || c.hostOnly
      ? c.domain
      : (c.domain.split('.').length === 2 ? '.' + c.domain : c.domain);
    browserCookies.push({
      name: c.name,
      value: c.value,
      domain,
      path: c.path || '/',
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      ...(sameSite ? { sameSite } : {}),
      ...(typeof c.expirationDate === 'number' && c.expirationDate > 0
        ? { expires: Math.floor(c.expirationDate) }
        : {}),
    });
    if (!headerMap.has(c.name)) {
      headerMap.set(c.name, c.value);
    }
  }

  const cookieHeader = [...headerMap.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  return {
    cookieCount: browserCookies.length,
    cookieNames: [...headerMap.keys()],
    cookieHeader,
    browserCookies,
  };
}

function checkLoginSatisfied(cookieHeaderMap, spec, baselineValues, requireFreshChange) {
  const reqList = Array.isArray(spec.requiredCookies) ? spec.requiredCookies.filter(Boolean) : [];
  const anyList = Array.isArray(spec.anyOfCookies) ? spec.anyOfCookies.filter(Boolean) : [];
  const rotList = Array.isArray(spec.rotatingSessionCookies) ? spec.rotatingSessionCookies.filter(Boolean) : [];

  for (const k of reqList) {
    if (!cookieHeaderMap.get(k)) return false;
  }
  if (anyList.length > 0 && !anyList.some((k) => Boolean(cookieHeaderMap.get(k)))) {
    return false;
  }
  if (reqList.length === 0 && anyList.length === 0) {
    if (rotList.length > 0) return false;
    return cookieHeaderMap.size > 0;
  }
  if (requireFreshChange && baselineValues && baselineValues.size > 0) {
    const watchKeys = [...reqList, ...anyList];
    const changed = watchKeys.some((k) => {
      const cur = cookieHeaderMap.get(k);
      return Boolean(cur && cur !== baselineValues.get(k));
    });
    if (!changed) return false;
  }
  return true;
}

async function resolveStoreIdForTab(tabId) {
  if (!tabId) return undefined;
  try {
    const stores = await chrome.cookies.getAllCookieStores();
    const found = stores.find((s) => Array.isArray(s.tabIds) && s.tabIds.includes(tabId));
    return found ? found.id : undefined;
  } catch {
    return undefined;
  }
}

function sendTabRpc(tabId, method, params) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(
        tabId,
        { type: 'omniweaver:host-rpc', method, params: params || {} },
        (resp) => {
          if (chrome.runtime.lastError || !resp) {
            resolve(null);
            return;
          }
          resolve(resp);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

async function probeTabAsOmniHost(tab) {
  if (!tab || !tab.id || !tab.url || !/^https?:\/\//i.test(tab.url)) return null;
  let resp = await sendTabRpc(tab.id, 'host_info', {});
  if (!resp && chrome.scripting) {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] }).catch(() => {});
    resp = await sendTabRpc(tab.id, 'host_info', {});
  }
  if (resp && resp.ok && resp.result && resp.result.origin) {
    return { tabId: tab.id, windowId: tab.windowId, origin: resp.result.origin };
  }
  return null;
}

async function findLiveOmniHostTab(preferredOrigin) {
  const allTabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }).catch(() => []);
  const candidateOrigins = new Set([
    ...(preferredOrigin ? [preferredOrigin] : []),
    ...DEFAULT_WORKSPACE_CANDIDATES,
  ]);

  const prioritized = [...allTabs].sort((a, b) => {
    const score = (t) => {
      let s = 0;
      try {
        const o = new URL(t.url || '').origin;
        if (preferredOrigin && o === preferredOrigin) s += 10;
        else if (candidateOrigins.has(o)) s += 5;
      } catch {}
      if ((t.title || '').includes('OmniWeaver')) s += 8;
      if (t.active) s += 1;
      return s;
    };
    return score(b) - score(a);
  });

  for (const t of prioritized.slice(0, 12)) {
    let likely = false;
    try {
      const o = new URL(t.url || '').origin;
      likely = candidateOrigins.has(o) || (t.title || '').includes('OmniWeaver');
    } catch {}
    if (!likely) continue;
    const hit = await probeTabAsOmniHost(t);
    if (hit) {
      await saveStoredOrigin(hit.origin);
      return hit;
    }
  }
  return null;
}

async function checkOriginReachable(originUrl) {
  try {
    const res = await fetch(originUrl, { method: 'GET', signal: AbortSignal.timeout(2200) });
    return res.ok;
  } catch {
    return false;
  }
}

async function handlePopupGetState() {
  const storedOrigin = await getStoredOrigin();
  const hostTab = await findLiveOmniHostTab(storedOrigin);
  const workspaceOrigin = (hostTab && hostTab.origin) || storedOrigin || DEFAULT_WORKSPACE_CANDIDATES[0];
  const reachable = hostTab ? true : await checkOriginReachable(workspaceOrigin);

  return {
    version: EXT_VERSION,
    workspaceOrigin,
    tabOpen: Boolean(hostTab),
    hostOnline: reachable,
  };
}

async function handlePopupOpenWorkspace() {
  const storedOrigin = await getStoredOrigin();
  const hostTab = await findLiveOmniHostTab(storedOrigin);
  if (hostTab) {
    await chrome.tabs.update(hostTab.tabId, { active: true });
    if (typeof hostTab.windowId === 'number' && chrome.windows) {
      await chrome.windows.update(hostTab.windowId, { focused: true }).catch(() => {});
    }
    return { opened: true, reused: true };
  }
  const targetOrigin = storedOrigin || DEFAULT_WORKSPACE_CANDIDATES[0];
  await chrome.tabs.create({ url: targetOrigin, active: true });
  return { opened: true, reused: false };
}

async function handleCloseWatchedTab(payload, senderTab) {
  const watchKey = senderTab && senderTab.id ? String(senderTab.id) : 'default';
  const active = activeWatchers.get(watchKey);
  if (!active) return { closed: false };
  await active.finishExternal(payload ? payload.closeTab !== false : true);
  return { closed: true };
}

async function handleOpenAndWatchLogin(payload, senderTab) {
  const loginUrl = String(payload.loginUrl || '').trim();
  const cookieDomains = Array.isArray(payload.cookieDomains) ? payload.cookieDomains : [];
  if (!loginUrl || !cookieDomains.length) {
    throw new Error(((typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getMessage('missingSiteCfg')) || 'Missing loginUrl or cookieDomains configuration for target site'));
  }
  const watchKey = senderTab && senderTab.id ? String(senderTab.id) : 'default';
  const prevWatcher = activeWatchers.get(watchKey);
  if (prevWatcher) {
    await prevWatcher.finishExternal(false).catch(() => {});
  }

  const storeId = await resolveStoreIdForTab(senderTab && senderTab.id);
  const initial = await collectCookiesForDomains(cookieDomains, storeId);
  const baselineMap = new Map();
  for (const c of initial.browserCookies) {
    if (!baselineMap.has(c.name)) baselineMap.set(c.name, c.value);
  }
  const alreadyHadNames = checkLoginSatisfied(baselineMap, payload, null, false);

  const createdTab = await chrome.tabs.create({
    url: loginUrl,
    active: true,
    ...(senderTab && typeof senderTab.windowId === 'number' ? { windowId: senderTab.windowId } : {}),
  });
  const loginTabId = createdTab.id;
  const timeoutMs = Math.min(300000, Math.max(30000, Number(payload.timeoutMs) || 180000));
  setBadge('SYNC', '#0d9488');

  return new Promise((resolve) => {
    let finished = false;
    let pollTimer = null;
    let deadlineTimer = null;

    async function cleanup(closeLoginTab) {
      if (activeWatchers.get(watchKey) === watcherEntry) {
        activeWatchers.delete(watchKey);
      }
      if (activeWatchers.size === 0) {
        setBadge('', '#0d9488');
      }
      if (pollTimer) clearInterval(pollTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      chrome.tabs.onRemoved.removeListener(onTabRemoved);
      if (closeLoginTab && loginTabId) {
        await chrome.tabs.remove(loginTabId).catch(() => {});
      }
      if (senderTab && senderTab.id && closeLoginTab) {
        await chrome.tabs.update(senderTab.id, { active: true }).catch(() => {});
      }
    }

    const watcherEntry = {
      async finishExternal(closeLoginTab) {
        if (finished) return;
        finished = true;
        const finalSnap = await collectCookiesForDomains(cookieDomains, storeId);
        await cleanup(Boolean(closeLoginTab));
        resolve({
          completed: finalSnap.cookieCount > 0,
          externalResolved: true,
          ...finalSnap,
        });
      },
    };
    activeWatchers.set(watchKey, watcherEntry);

    async function checkNow() {
      if (finished) return;
      const snap = await collectCookiesForDomains(cookieDomains, storeId);
      const curMap = new Map();
      for (const c of snap.browserCookies) {
        if (!curMap.has(c.name)) curMap.set(c.name, c.value);
      }
      if (checkLoginSatisfied(curMap, payload, baselineMap, alreadyHadNames)) {
        finished = true;
        await new Promise((r) => setTimeout(r, 1400));
        const finalSnap = await collectCookiesForDomains(cookieDomains, storeId);
        await cleanup(true);
        resolve({
          completed: true,
          ...finalSnap,
        });
      }
    }

    function onTabRemoved(closedId) {
      if (closedId !== loginTabId || finished) return;
      finished = true;
      void (async () => {
        const finalSnap = await collectCookiesForDomains(cookieDomains, storeId);
        await cleanup(false);
        resolve({
          completed: finalSnap.cookieCount > 0,
          cancelled: true,
          ...finalSnap,
        });
      })();
    }

    chrome.tabs.onRemoved.addListener(onTabRemoved);
    pollTimer = setInterval(() => {
      void checkNow();
    }, 1000);
    deadlineTimer = setTimeout(() => {
      if (finished) return;
      finished = true;
      void (async () => {
        await cleanup(false);
        resolve({ completed: false, timedOut: true, cookieCount: 0, cookieHeader: '', browserCookies: [] });
      })();
    }, timeoutMs);
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;

  if (msg.type === 'omniweaver:register-host' && typeof msg.origin === 'string') {
    void saveStoredOrigin(msg.origin);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'omniweaver:popup-call') {
    (async () => {
      switch (msg.action) {
        case 'get_state':
          return await handlePopupGetState();
        case 'open_workspace':
          return await handlePopupOpenWorkspace();
        case 'set_workspace_origin': {
          const raw = String((msg.payload && msg.payload.origin) || '').trim();
          const u = new URL(raw);
          await saveStoredOrigin(u.origin);
          return await handlePopupGetState();
        }
        default:
          throw new Error(((typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getMessage('unknownPopupCmd', [String(msg.action)])) || ('Unknown popup command: ' + String(msg.action))));
      }
    })()
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  if (msg.type !== 'omniweaver:ext-call') return false;
  const senderTab = sender && sender.tab ? sender.tab : null;
  if (msg.hostOrigin) {
    void saveStoredOrigin(msg.hostOrigin);
  }

  (async () => {
    switch (msg.action) {
      case 'ping':
        return { installed: true, version: EXT_VERSION };
      case 'read_cookies': {
        const storeId = await resolveStoreIdForTab(senderTab && senderTab.id);
        return await collectCookiesForDomains(msg.payload && msg.payload.cookieDomains, storeId);
      }
      case 'open_and_watch_login':
        return await handleOpenAndWatchLogin(msg.payload || {}, senderTab);
      case 'close_watched_tab':
        return await handleCloseWatchedTab(msg.payload || {}, senderTab);
      default:
        throw new Error(((typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getMessage('unknownHelperCmd', [String(msg.action)])) || ('Unknown assistant command: ' + String(msg.action))));
    }
  })()
    .then((result) => sendResponse({ ok: true, result }))
    .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));

  return true;
});
