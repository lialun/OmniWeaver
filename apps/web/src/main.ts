import './shell.css';
import {
  closeActiveHostModal,
  mountAppCanvas,
  openHostModal,
  type ApiClient,
  type ModalOpenSpec,
  type ShellRouteSnapshot,
} from './bridge';
import { renderAppsView } from './apps-view';
import { mountTableViewer } from './table-viewer';
import {
  fetchDeclarativeSettingsSections,
  renderDeclarativeSettingsGroup,
  type DeclarativeSettingsSection,
} from './settings-renderer';

type SidebarItem = {
  id: string;
  appId: string;
  appName: string;
  title: string;
  icon?: string;
  order: number;
  entry?: string;
  targetAppId?: string;
  pageId?: string;
};

type SidebarGroup = {
  id: string;
  title: string;
  order: number;
  items: SidebarItem[];
};

type SettingsSection = {
  id: string;
  appId: string;
  appName: string;
  title: string;
  width: 'half' | 'full';
  order: number;
  entry?: string;
  action?: string;
};

type SettingsGroup = {
  id: string;
  title: string;
  order: number;
  sections: SettingsSection[];
};

type ContributionsResponse = {
  language: 'zh' | 'en';
  sidebarGroups: SidebarGroup[];
  settingsGroups: SettingsGroup[];
  extensions: Record<string, unknown[]>;
};

const api: ApiClient = async <T = unknown>(
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> => {
  const res = await fetch('/api' + path, {
    method,
    headers: {
      'x-omniweaver-ui': '1',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      (data as { message?: string; error?: string }).message ||
        (data as { error?: string }).error ||
        `HTTP ${res.status}`,
    );
  }
  return data as T;
};

const esc = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

const appEl = document.getElementById('app')!;
appEl.innerHTML = `
  <div class="shell" id="shell">
    <header class="mobile-bar">
      <button type="button" class="menu-btn" id="menu-btn" aria-label="打开导航">☰</button>
      <span class="mobile-title" id="mobile-title">OmniWeaver</span>
    </header>
    <div class="sidebar-mask" id="sidebar-mask"></div>
    <aside class="sidebar" id="sidebar">
      <div class="brand">
        <svg width="22" height="22" viewBox="0 0 40 40" aria-hidden="true" style="flex-shrink:0;border-radius:6px;">
          <rect width="40" height="40" rx="12" fill="#14b8a6"/>
          <path d="m10 13 10 17 10-17M10 23l10-13 10 13" fill="none" stroke="#102c32" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>
        </svg>
        <span>OmniWeaver</span>
      </div>
      <div class="sidebar-groups" id="sidebar-slot"></div>
      <div class="sidebar-bottom">
        <hr class="sidebar-divider" />
        <button type="button" class="nav-btn" data-nav="apps"><span class="nav-icon">◫</span><span>应用管理</span></button>
        <button type="button" class="nav-btn" data-nav="settings"><span class="nav-icon">⚙</span><span>系统设置</span></button>
      </div>
    </aside>
    <main class="main-pane" id="main-pane"></main>
  </div>
  <div class="shell-dialog-backdrop" id="shell-dialog" hidden>
    <div class="shell-dialog-card" id="shell-dialog-body"></div>
  </div>
  <div class="shell-toast" id="shell-toast"></div>
`;

const shellEl = document.getElementById('shell')!;
const mobileTitle = document.getElementById('mobile-title')!;
const sidebarSlot = document.getElementById('sidebar-slot')!;
const mainPane = document.getElementById('main-pane')!;
const dialogBackdrop = document.getElementById('shell-dialog') as HTMLDivElement;
const dialogBody = document.getElementById('shell-dialog-body') as HTMLDivElement;
const toastEl = document.getElementById('shell-toast') as HTMLDivElement;

let toastTimer: number | undefined;
function showToast(text: string, isError = false) {
  toastEl.textContent = text;
  toastEl.className = isError ? 'shell-toast show err' : 'shell-toast show';
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.classList.remove('show');
  }, 3600);
}

function closeShellDialog() {
  dialogBackdrop.hidden = true;
  dialogBody.className = 'shell-dialog-card';
  dialogBody.innerHTML = '';
}
dialogBackdrop.addEventListener('click', (e) => {
  if (e.target === dialogBackdrop) closeShellDialog();
});

function setSidebarOpen(open: boolean) {
  shellEl.classList.toggle('sidebar-open', open);
}
document.getElementById('menu-btn')!.onclick = () => setSidebarOpen(!shellEl.classList.contains('sidebar-open'));
document.getElementById('sidebar-mask')!.onclick = () => setSidebarOpen(false);

let contributions: ContributionsResponse = {
  language: 'zh',
  sidebarGroups: [],
  settingsGroups: [],
  extensions: {},
};
let activeRoute = 'apps';
let activeSettingsTab = 'general';
let activeNavParams: Record<string, unknown> = {};
let activeUnmountList: Array<() => void> = [];

function clearCanvases() {
  closeActiveHostModal({ navigated: true });
  while (activeUnmountList.length > 0) {
    try {
      activeUnmountList.pop()?.();
    } catch {
      // ignore unmount errors
    }
  }
}

function getShellState(): ShellRouteSnapshot {
  if (activeRoute === 'settings') {
    return { route: 'settings', params: { ...activeNavParams, tab: activeSettingsTab } };
  }
  return { route: activeRoute, params: { ...activeNavParams } };
}

function routeToUrlPath(route: string, params: Record<string, unknown>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (route === 'settings' && k === 'tab') continue;
    if (route === 'app-table' && (k === 'appId' || k === 'table')) continue;
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  let pathname = '/apps';
  if (route === 'apps') {
    pathname = '/apps';
  } else if (route === 'app-table') {
    const appId = typeof params.appId === 'string' ? params.appId : 'workspace';
    const table = typeof params.table === 'string' ? params.table : '';
    pathname = table
      ? `/apps/${encodeURIComponent(appId)}/tables/${encodeURIComponent(table)}`
      : '/apps';
  } else if (route === 'settings') {
    const tab = typeof params.tab === 'string' && params.tab ? params.tab : activeSettingsTab;
    pathname = tab && tab !== 'general' ? `/settings/${encodeURIComponent(tab)}` : '/settings';
  } else if (route.startsWith('app:')) {
    const parts = route.split(':');
    const aId = parts[1] ?? '';
    const entryId = parts.slice(2).join(':');
    pathname = `/a/${encodeURIComponent(aId)}/${encodeURIComponent(entryId)}`;
  }
  const query = qs.toString();
  return query ? `${pathname}?${query}` : pathname;
}

function parseUrlToRoute(loc: Location): { route: string; params: Record<string, unknown> } | null {
  const params: Record<string, unknown> = {};
  const sp = new URLSearchParams(loc.search);
  for (const [k, v] of sp.entries()) {
    params[k] = v;
  }
  const p = loc.pathname.replace(/\/+$/, '') || '/';
  if (p === '/apps') return { route: 'apps', params };
  const appTableMatch = /^\/apps\/([^/]+)\/tables\/([^/]+)$/.exec(p);
  if (appTableMatch) {
    return {
      route: 'app-table',
      params: {
        ...params,
        appId: decodeURIComponent(appTableMatch[1]),
        table: decodeURIComponent(appTableMatch[2]),
      },
    };
  }
  if (p === '/settings') return { route: 'settings', params: { ...params, tab: 'general' } };
  const settingsMatch = /^\/settings\/([^/]+)$/.exec(p);
  if (settingsMatch) {
    return { route: 'settings', params: { ...params, tab: decodeURIComponent(settingsMatch[1]) } };
  }
  const appMatch = /^\/a\/([^/]+)\/([^/]+)$/.exec(p);
  if (appMatch) {
    return {
      route: `app:${decodeURIComponent(appMatch[1])}:${decodeURIComponent(appMatch[2])}`,
      params,
    };
  }
  return null;
}

function syncBrowserHistory(route: string, params: Record<string, unknown>, replace = false) {
  const nextUrl = routeToUrlPath(route, params);
  const curUrl = `${window.location.pathname}${window.location.search}`;
  if (curUrl === nextUrl) return;
  if (replace) {
    window.history.replaceState({ route, params }, '', nextUrl);
  } else {
    window.history.pushState({ route, params }, '', nextUrl);
  }
}

function updateNavActive() {
  const navHighlight = activeRoute === 'app-table' ? 'apps' : activeRoute;
  document.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.nav === navHighlight);
  });
}

async function refreshSidebarContributions() {
  contributions = await api<ContributionsResponse>('/contributions');
  if (contributions.sidebarGroups.length > 0) {
    sidebarSlot.innerHTML = contributions.sidebarGroups
      .map(
        (grp) => `
        <div class="nav-group">
          <div class="nav-section-label">${esc(grp.title)}</div>
          ${grp.items
            .map((item) => {
              const navKey = `app:${item.id}`;
              return `<button type="button" class="nav-btn" data-nav="${esc(navKey)}">
                ${item.icon ? `<span class="nav-icon">${esc(item.icon)}</span>` : ''}
                <span class="nav-label">${esc(item.title)}</span>
                ${
                  item.targetAppId && item.pageId
                    ? `<a class="nav-ext-link" href="/p/${encodeURIComponent(item.targetAppId)}/${encodeURIComponent(item.pageId)}" target="_blank" rel="noopener" title="独立站点打开" onclick="event.stopPropagation()">↗</a>`
                    : ''
                }
              </button>`;
            })
            .join('')}
        </div>`,
      )
      .join('');
  } else {
    sidebarSlot.innerHTML = '';
  }
  updateNavActive();
}

function findSidebarEntry(routeKey: string): SidebarItem | undefined {
  const itemId = routeKey.startsWith('app:') ? routeKey.slice('app:'.length) : routeKey;
  for (const g of contributions.sidebarGroups) {
    for (const item of g.items) {
      if (item.id === itemId) return item;
    }
  }
  const appPrefix = itemId.split(':')[0];
  for (const g of contributions.sidebarGroups) {
    for (const item of g.items) {
      if (item.appId === appPrefix) return item;
    }
  }
  return undefined;
}

async function renderAppsPage(initialDetailAppId?: string) {
  clearCanvases();
  await refreshSidebarContributions();
  await renderAppsView({
    api,
    container: mainPane,
    dialogBackdrop,
    dialogBody,
    closeDialog: closeShellDialog,
    showToast,
    onRefreshShell: refreshSidebarContributions,
    onOpenTable: (appId, tableName) => {
      void navigate('app-table', { appId, table: tableName });
    },
    initialDetailAppId,
  });
}

async function renderAppTablePage(appId: string, tableName: string) {
  clearCanvases();
  await refreshSidebarContributions();
  const unmount = await mountTableViewer({
    api,
    container: mainPane,
    appId,
    tableName,
    dialogBackdrop,
    dialogBody,
    closeDialog: closeShellDialog,
    showToast,
    onBackToApps: (openDetailAppId) => {
      void navigate('apps', openDetailAppId ? { detail: openDetailAppId } : {});
    },
    onSwitchTable: (targetAppId, nextTable) => {
      void navigate('app-table', { appId: targetAppId, table: nextTable });
    },
  });
  activeUnmountList.push(unmount);
}

async function renderSettingsPage() {
  clearCanvases();
  await refreshSidebarContributions();
  const [settings, secrets] = await Promise.all([
    api<{ language: string; proxy: string }>('/settings'),
    api<{ items: Array<{ key: string; updatedAt: string }> }>('/secrets'),
  ]);

  const allTabs = [
    { key: 'general', title: '常规与网络' },
    { key: 'vault', title: '凭据保险箱' },
    ...contributions.settingsGroups.map((g) => ({ key: g.id, title: g.title })),
  ];
  if (!allTabs.some((t) => t.key === activeSettingsTab)) activeSettingsTab = 'general';

  mainPane.innerHTML = `
    <div class="settings-shell">
      <div class="settings-header">
        <div class="settings-header-inner">
          <h1>系统设置</h1>
          <div class="settings-tabs">${allTabs
            .map(
              (t) =>
                `<button type="button" class="tab ${t.key === activeSettingsTab ? 'active' : ''}" data-stab="${esc(t.key)}">${esc(t.title)}</button>`,
            )
            .join('')}</div>
        </div>
      </div>
      <div id="settings-body" class="settings-viewport"></div>
    </div>
  `;

  mainPane.querySelectorAll<HTMLButtonElement>('[data-stab]').forEach((btn) => {
    btn.onclick = () => {
      activeSettingsTab = btn.dataset.stab!;
      syncBrowserHistory('settings', { ...activeNavParams, tab: activeSettingsTab });
      void renderSettingsPage();
    };
  });

  const body = document.getElementById('settings-body')!;
  if (activeSettingsTab === 'general') {
    body.classList.remove('is-iframe');
    const origin = window.location.origin;
    const generalSections: DeclarativeSettingsSection[] = [
      {
        id: 'platform_general',
        sectionTitle: '语言与网络',
        rows: [
          {
            id: 'language',
            kind: 'segmented',
            label: '平台默认语言',
            description: '控制界面分组、自动翻译、内容提炼与 AI 助手默认目标语言',
            value: settings.language === 'en' ? 'en' : 'zh',
            options: [
              { value: 'zh', label: '简体中文' },
              { value: 'en', label: 'English' },
            ],
          },
          {
            id: 'proxy',
            kind: 'text',
            label: '全局出站网络代理',
            description: '供开启代理的数据源、浏览器引擎与外部 AI 网关使用，留空表示直连',
            value: settings.proxy || '',
            placeholder: '如 http://127.0.0.1:7890',
          },
        ],
      },
      {
        id: 'platform_mcp',
        sectionTitle: '外部接入端点（MCP）',
        rows: [
          {
            id: 'dev_mcp',
            kind: 'info',
            label: '研发 MCP 端点（IDE / 应用开发）',
            description: '携带 Authorization: Bearer <API_TOKEN> 接入以开发与治理平台应用',
            badge: `${origin}/mcp`,
          },
          {
            id: 'app_mcp',
            kind: 'info',
            label: '业务能力 MCP 网关（外部调用）',
            description: '供外部智能体通过 discover / read_skill / invoke 调用已公开业务方法',
            badge: `${origin}/api/mcp`,
          },
        ],
      },
    ];
    renderDeclarativeSettingsGroup(body, generalSections, {
      api,
      onNavigate: (r, p) => {
        void navigate(r, p);
      },
      onCustomSave: async (_sec, row, nextVal) => {
        if (row.id === 'language') {
          await api('/settings/language', 'PUT', { language: String(nextVal) });
          await refreshSidebarContributions();
        } else if (row.id === 'proxy') {
          await api('/settings/proxy', 'PUT', { proxyUrl: String(nextVal ?? '') });
        }
      },
    });
  } else if (activeSettingsTab === 'vault') {
    body.classList.remove('is-iframe');
    body.innerHTML = `
      <div class="settings-builtin-wrap">
        <div class="card">
          <div class="card-title">加密凭据保险箱（Vault）</div>
          <p class="card-desc">凭据采用对称加密存储在 <code>public.platform_secrets</code> 中，运行时按应用所有权命名空间（<code>&lt;应用ID&gt;:*</code> 或 <code>&lt;应用ID&gt;_*</code>）严格隔离。</p>
          <div class="form-row" style="flex-wrap:wrap;margin-top:4px;margin-bottom:4px;">
            <input class="input" id="secret-key" placeholder="命名空间键名，如 notify:feishu_webhook" style="min-width:200px;flex:1;" />
            <input class="input" id="secret-val" type="password" placeholder="凭据明文值（保存后不可回读明文）" style="min-width:220px;flex:1.4;" />
            <button type="button" class="btn primary" id="save-secret">加密存入</button>
          </div>
          <div style="margin-top:8px;border-top:1px solid var(--border);padding-top:10px;">${
            secrets.items.length
              ? secrets.items
                  .map(
                    (s) =>
                      `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px dashed var(--border);gap:8px;flex-wrap:wrap;">` +
                      `<span class="card-meta" style="color:var(--text);font-weight:500;">🔑 ${esc(s.key)}</span>` +
                      `<span class="card-meta">更新于 ${esc(new Date(s.updatedAt).toLocaleString('zh-CN'))}</span>` +
                      `</div>`,
                  )
                  .join('')
              : '<p class="card-desc">暂无已存加密凭据。</p>'
          }</div>
        </div>
      </div>
    `;
    document.getElementById('save-secret')!.onclick = async () => {
      const key = (document.getElementById('secret-key') as HTMLInputElement).value.trim();
      const value = (document.getElementById('secret-val') as HTMLInputElement).value;
      if (!key || !value) return;
      try {
        await api('/secrets', 'POST', { key, value });
        showToast(`✓ 已加密保存凭据 ${key}`);
        await renderSettingsPage();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    };
  } else {
    const grp = contributions.settingsGroups.find((g) => g.id === activeSettingsTab);
    if (!grp || grp.sections.length === 0) return;

    const actionSections = grp.sections.filter((s) => Boolean(s.action));
    const iframeSections = grp.sections.filter((s) => Boolean(s.entry));

    // Pure single full-width interactive studio (e.g. accounts / agent / browser / notify) mounts full-viewport directly
    if (actionSections.length === 0 && iframeSections.length === 1 && iframeSections[0].width === 'full') {
      body.classList.add('is-iframe');
      const sec = iframeSections[0];
      const host = document.createElement('div');
      host.className = 'canvas-host';
      body.replaceChildren(host);
      const unmount = await mountAppCanvas(host, sec.appId, sec.entry!, api, {
        slot: 'settings',
        navParams: activeNavParams,
        getShellState,
        onNavigate: (r, p) => { void navigate(r, p); },
        onSyncRoute: (subParams, replace) => {
          activeNavParams = { ...activeNavParams, ...subParams };
          syncBrowserHistory('settings', { ...activeNavParams, tab: activeSettingsTab }, replace);
        },
      });
      activeUnmountList.push(unmount);
      return;
    }

    // Declarative action-based sections (merged seamlessly into ONE Apple/Linear settings flow!) + optional studio iframes
    body.classList.remove('is-iframe');
    body.innerHTML = '<div class="canvas-loading">正在加载设置项…</div>';

    const renderGroupContent = async () => {
      const container = document.createElement('div');
      if (actionSections.length > 0) {
        const fetched = await Promise.all(
          actionSections.map(async (sec) => {
            try {
              const list = await fetchDeclarativeSettingsSections(api, sec.action!);
              return list.map((item, idx) => ({
                ...item,
                order: typeof item.order === 'number' ? item.order : sec.order * 100 + idx,
              }));
            } catch (err) {
              return [
                {
                  sectionTitle: sec.title,
                  rows: [
                    {
                      id: `${sec.id}_err`,
                      kind: 'info' as const,
                      label: '配置加载失败',
                      description: err instanceof Error ? err.message : String(err),
                      badge: '错误',
                      tone: 'danger' as const,
                    },
                  ],
                  order: sec.order * 100,
                },
              ];
            }
          }),
        );
        const merged = fetched.flat().sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
        const declHost = document.createElement('div');
        renderDeclarativeSettingsGroup(declHost, merged, {
          api,
          onNavigate: (r, p) => { void navigate(r, p); },
          onReloadAll: async () => { await renderGroupContent(); },
        });
        container.appendChild(declHost);
      }

      if (iframeSections.length > 0) {
        const wrap = document.createElement('div');
        wrap.className = 'settings-sections-grid';
        container.appendChild(wrap);
        for (const sec of iframeSections) {
          const cell = document.createElement('div');
          cell.className = sec.width === 'half' ? 'settings-section-cell half' : 'settings-section-cell full';
          wrap.appendChild(cell);
          const unmount = await mountAppCanvas(cell, sec.appId, sec.entry!, api, {
            slot: 'settings',
            autoHeight: true,
            navParams: activeNavParams,
            getShellState,
            onNavigate: (r, p) => { void navigate(r, p); },
          });
          activeUnmountList.push(unmount);
        }
      }
      body.replaceChildren(container);
    };

    await renderGroupContent();
  }
}

async function navigate(
  route: string,
  params: Record<string, unknown> = {},
  options?: { fromPopState?: boolean; replaceHistory?: boolean },
) {
  activeRoute = route;
  activeNavParams = params;
  setSidebarOpen(false);
  updateNavActive();

  if (route === 'apps') {
    mobileTitle.textContent = '应用管理';
    const detailAppId = typeof params.detail === 'string' && params.detail ? params.detail : undefined;
    if (!options?.fromPopState) syncBrowserHistory('apps', {}, options?.replaceHistory);
    return renderAppsPage(detailAppId);
  }
  if (route === 'app-table') {
    const appId = typeof params.appId === 'string' ? params.appId : '';
    const table = typeof params.table === 'string' ? params.table : '';
    if (!appId || !table) {
      return navigate('apps', {}, { replaceHistory: true });
    }
    mobileTitle.textContent = table;
    if (!options?.fromPopState) syncBrowserHistory('app-table', { appId, table }, options?.replaceHistory);
    return renderAppTablePage(appId, table);
  }
  if (route === 'settings') {
    mobileTitle.textContent = '系统设置';
    if (typeof params.tab === 'string' && params.tab) activeSettingsTab = params.tab;
    if (!options?.fromPopState) {
      syncBrowserHistory('settings', { ...params, tab: activeSettingsTab }, options?.replaceHistory);
    }
    return renderSettingsPage();
  }
  if (route.startsWith('app:')) {
    const sbItem = findSidebarEntry(route);
    if (!sbItem || !sbItem.entry) {
      return navigate('apps', {}, { replaceHistory: true });
    }
    activeRoute = `app:${sbItem.id}`;
    updateNavActive();
    mobileTitle.textContent = sbItem.title;
    if (!options?.fromPopState) {
      syncBrowserHistory(activeRoute, params, options?.replaceHistory);
    }
    clearCanvases();
    const host = document.createElement('div');
    host.className = 'canvas-host';
    mainPane.replaceChildren(host);
    const unmount = await mountAppCanvas(host, sbItem.appId, sbItem.entry, api, {
      slot: 'sidebar',
      storageScope: `app:${sbItem.targetAppId ?? sbItem.appId}`,
      navParams: activeNavParams,
      getShellState,
      onNavigate: (r, p) => { void navigate(r, p); },
      onSyncRoute: (subParams, replace) => {
        activeNavParams = { ...activeNavParams, ...subParams };
        syncBrowserHistory(activeRoute, activeNavParams, replace);
      },
    });
    activeUnmountList.push(unmount);
  }
}

document.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-nav]');
  if (btn?.dataset.nav) void navigate(btn.dataset.nav);
});

window.addEventListener('popstate', () => {
  const parsed = parseUrlToRoute(window.location);
  if (parsed) {
    void navigate(parsed.route, parsed.params, { fromPopState: true });
  }
});

window.addEventListener('message', (ev: MessageEvent) => {
  if (ev.source !== window || ev.origin !== window.location.origin) return;
  const msg = ev.data as {
    source?: string;
    reqId?: string;
    method?: string;
    params?: Record<string, unknown>;
  } | null;
  if (!msg || msg.source !== 'omniweaver-extension-rpc' || typeof msg.reqId !== 'string') return;

  const reply = (payload: { ok: boolean; result?: unknown; error?: string }) => {
    window.postMessage(
      { source: 'omniweaver-host-rpc-reply', reqId: msg.reqId, ...payload },
      window.location.origin,
    );
  };

  void (async () => {
    try {
      const p = msg.params ?? {};
      if (msg.method === 'host_info') {
        reply({ ok: true, result: { origin: window.location.origin, route: activeRoute } });
        return;
      }
      if (msg.method === 'navigate' && typeof p.route === 'string') {
        await navigate(
          p.route,
          p.params && typeof p.params === 'object' && !Array.isArray(p.params)
            ? (p.params as Record<string, unknown>)
            : {},
        );
        reply({ ok: true, result: { navigated: true } });
        return;
      }
      reply({ ok: false, error: `Unsupported method: ${String(msg.method)}` });
    } catch (err) {
      reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  })();
});

void refreshSidebarContributions().then(async () => {
  try {
    const rawResume = sessionStorage.getItem('omniweaver_resume_nav');
    if (rawResume) {
      sessionStorage.removeItem('omniweaver_resume_nav');
      const parsed = JSON.parse(rawResume) as {
        route?: string;
        params?: Record<string, unknown>;
        modal?: ModalOpenSpec;
      };
      if (typeof parsed?.route === 'string' && parsed.route) {
        await navigate(parsed.route, parsed.params ?? {}, { replaceHistory: true });
        if (parsed.modal?.appId && parsed.modal?.entry) {
          void openHostModal(parsed.modal, api, {
            getShellState,
            onNavigate: (r, p) => { void navigate(r, p); },
          });
        }
        return;
      }
    }
  } catch {
    // ignore malformed sessionStorage state
  }

  const fromUrl = parseUrlToRoute(window.location);
  if (fromUrl) {
    return navigate(fromUrl.route, fromUrl.params, { replaceHistory: true });
  }

  const firstItem = contributions.sidebarGroups[0]?.items.find((it) => Boolean(it.entry));
  if (firstItem) {
    return navigate(`app:${firstItem.id}`, {}, { replaceHistory: true });
  }
  return navigate('apps', {}, { replaceHistory: true });
});
