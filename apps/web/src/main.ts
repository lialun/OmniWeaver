import './shell.css';
import {
  cycleThemeMode,
  getThemeState,
  initTheme,
  setThemeMode,
  subscribeTheme,
  type ThemeMode,
} from './theme';
import {
  getLocaleState,
  initLocale,
  REGISTERED_WEB_LOCALES,
  setLocale,
  subscribeLocale,
  t,
} from './locale';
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
  language: string;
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

initTheme();
initLocale();

const appEl = document.getElementById('app')!;
appEl.innerHTML = `
  <div class="shell" id="shell">
    <header class="mobile-bar">
      <button type="button" class="menu-btn" id="menu-btn" aria-label="${esc(t('shell.nav.menu'))}">☰</button>
      <span class="mobile-title" id="mobile-title">OmniWeaver</span>
      <button type="button" class="menu-btn mobile-theme-btn" id="mobile-theme-btn" aria-label="${esc(t('theme.toggle'))}" title="${esc(t('theme.toggle'))}"></button>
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
        <button type="button" class="nav-btn" data-nav="apps"><span class="nav-icon">◫</span><span id="nav-label-apps">${esc(t('shell.nav.apps'))}</span></button>
        <button type="button" class="nav-btn" data-nav="settings"><span class="nav-icon">⚙</span><span id="nav-label-settings">${esc(t('shell.nav.settings'))}</span></button>
        <div class="theme-switcher" role="radiogroup" aria-label="${esc(t('theme.aria'))}">
          <button type="button" class="theme-seg-btn" data-theme-opt="light" role="radio" aria-checked="false" title="${esc(t('theme.light'))}">☀ ${esc(t('theme.lightShort'))}</button>
          <button type="button" class="theme-seg-btn" data-theme-opt="system" role="radio" aria-checked="false" title="${esc(t('theme.system'))}">◐ ${esc(t('theme.systemShort'))}</button>
          <button type="button" class="theme-seg-btn" data-theme-opt="dark" role="radio" aria-checked="false" title="${esc(t('theme.dark'))}">☾ ${esc(t('theme.darkShort'))}</button>
        </div>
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
const mobileThemeBtn = document.getElementById('mobile-theme-btn') as HTMLButtonElement;
const sidebarSlot = document.getElementById('sidebar-slot')!;
const mainPane = document.getElementById('main-pane')!;
const dialogBackdrop = document.getElementById('shell-dialog') as HTMLDivElement;
const dialogBody = document.getElementById('shell-dialog-body') as HTMLDivElement;
const toastEl = document.getElementById('shell-toast') as HTMLDivElement;

function syncShellLocaleChrome() {
  const appsLbl = document.getElementById('nav-label-apps');
  const setLbl = document.getElementById('nav-label-settings');
  if (appsLbl) appsLbl.textContent = t('shell.nav.apps');
  if (setLbl) setLbl.textContent = t('shell.nav.settings');
  const menuBtn = document.getElementById('menu-btn');
  if (menuBtn) menuBtn.setAttribute('aria-label', t('shell.nav.menu'));
  const lightBtn = document.querySelector<HTMLButtonElement>('[data-theme-opt="light"]');
  const sysBtn = document.querySelector<HTMLButtonElement>('[data-theme-opt="system"]');
  const darkBtn = document.querySelector<HTMLButtonElement>('[data-theme-opt="dark"]');
  if (lightBtn) { lightBtn.textContent = `☀ ${t('theme.lightShort')}`; lightBtn.title = t('theme.light'); }
  if (sysBtn) { sysBtn.textContent = `◐ ${t('theme.systemShort')}`; sysBtn.title = t('theme.system'); }
  if (darkBtn) { darkBtn.textContent = `☾ ${t('theme.darkShort')}`; darkBtn.title = t('theme.dark'); }
  syncThemeControls();
}

function syncThemeControls() {
  const { mode, resolved } = getThemeState();
  document.querySelectorAll<HTMLButtonElement>('[data-theme-opt]').forEach((btn) => {
    const active = btn.dataset.themeOpt === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  const modeLabel = mode === 'light' ? t('theme.light') : mode === 'dark' ? t('theme.dark') : `${t('theme.system')} (${resolved === 'dark' ? t('theme.darkShort') : t('theme.lightShort')})`;
  mobileThemeBtn.textContent = mode === 'light' ? '☀' : mode === 'dark' ? '☾' : '◐';
  mobileThemeBtn.title = `${t('theme.group')}: ${modeLabel}`;
  mobileThemeBtn.setAttribute('aria-label', `${t('theme.group')}: ${modeLabel}`);
}

syncThemeControls();
subscribeLocale(() => syncShellLocaleChrome());
subscribeTheme(() => {
  syncThemeControls();
  if (activeRoute === 'settings' && activeSettingsTab === 'general') {
    const { mode } = getThemeState();
    const rowEl = document.querySelector<HTMLElement>('[data-row-id="theme"]');
    if (rowEl) {
      rowEl.querySelectorAll<HTMLButtonElement>('.oset-seg button').forEach((b) => {
        b.classList.toggle('active', b.dataset.val === mode);
      });
    }
  }
});

document.querySelectorAll<HTMLButtonElement>('[data-theme-opt]').forEach((btn) => {
  btn.onclick = () => {
    const opt = btn.dataset.themeOpt as ThemeMode;
    setThemeMode(opt);
  };
});
mobileThemeBtn.onclick = () => {
  const next = cycleThemeMode();
  const label = next.mode === 'light' ? t('theme.light') : next.mode === 'dark' ? t('theme.dark') : t('theme.system');
  showToast(label);
};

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
  const [settings, secrets, localeInfo] = await Promise.all([
    api<{ language: string; locale?: string; proxy: string }>('/settings'),
    api<{ items: Array<{ key: string; updatedAt: string }> }>('/secrets'),
    api<{ locale: string; locales: Array<{ code: string; nativeName: string; englishName: string; dir: string }> }>('/locales').catch(() => ({
      locale: getLocaleState().locale,
      locales: REGISTERED_WEB_LOCALES.map((p) => ({ code: p.code, nativeName: p.nativeName, englishName: p.englishName, dir: p.dir })),
    })),
  ]);
  const activeLocale = settings.locale || settings.language || localeInfo.locale || getLocaleState().locale;
  if (activeLocale && activeLocale !== getLocaleState().locale) setLocale(activeLocale);

  const allTabs = [
    { key: 'general', title: t('shell.settings.generalTab') },
    { key: 'vault', title: t('shell.settings.vaultTab') },
    ...contributions.settingsGroups.map((g) => ({ key: g.id, title: g.title })),
  ];
  if (!allTabs.some((tItem) => tItem.key === activeSettingsTab)) activeSettingsTab = 'general';

  mainPane.innerHTML = `
    <div class="settings-shell">
      <div class="settings-header">
        <div class="settings-header-inner">
          <h1>${esc(t('shell.nav.settings'))}</h1>
          <div class="settings-tabs">${allTabs
            .map(
              (tItem) =>
                `<button type="button" class="tab ${tItem.key === activeSettingsTab ? 'active' : ''}" data-stab="${esc(tItem.key)}">${esc(tItem.title)}</button>`,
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
        sectionTitle: t('shell.settings.generalTitle'),
        rows: [
          {
            id: 'theme',
            kind: 'segmented',
            label: t('shell.settings.themeLabel'),
            description: t('shell.settings.themeDesc'),
            value: getThemeState().mode,
            options: [
              { value: 'light', label: t('theme.lightShort') },
              { value: 'system', label: t('theme.systemShort') },
              { value: 'dark', label: t('theme.darkShort') },
            ],
          },
          {
            id: 'language',
            kind: 'select',
            label: t('shell.settings.languageLabel'),
            description: t('shell.settings.languageDesc'),
            value: activeLocale,
            options: localeInfo.locales.map((l) => ({
              value: l.code,
              label: l.nativeName === l.englishName ? l.nativeName : `${l.nativeName} (${l.englishName})`,
            })),
          },
          {
            id: 'proxy',
            kind: 'text',
            label: t('shell.settings.proxyLabel'),
            description: t('shell.settings.proxyDesc'),
            value: settings.proxy || '',
            placeholder: t('shell.settings.proxyPlaceholder'),
          },
        ],
      },
      {
        id: 'platform_mcp',
        sectionTitle: 'MCP Endpoints',
        rows: [
          {
            id: 'dev_mcp',
            kind: 'info',
            label: 'Dev MCP (/mcp)',
            description: 'Authorization: Bearer <API_TOKEN>',
            badge: `${origin}/mcp`,
          },
          {
            id: 'app_mcp',
            kind: 'info',
            label: 'Business MCP (/api/mcp)',
            description: 'discover / read_skill / invoke',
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
        if (row.id === 'theme') {
          setThemeMode(String(nextVal) as ThemeMode);
        } else if (row.id === 'language') {
          const saved = await api<{ locale: string }>('/settings/language', 'PUT', { locale: String(nextVal) });
          setLocale(saved.locale || String(nextVal));
          await refreshSidebarContributions();
          await renderSettingsPage();
        } else if (row.id === 'proxy') {
          await api('/settings/proxy', 'PUT', { proxyUrl: String(nextVal ?? '') });
        }
      },
    });
  } else if (activeSettingsTab === 'vault') {
    body.classList.remove('is-iframe');
    const dtFmt = new Intl.DateTimeFormat(getLocaleState().locale, { dateStyle: 'medium', timeStyle: 'short' });
    body.innerHTML = `
      <div class="settings-builtin-wrap">
        <div class="card">
          <div class="card-title">${esc(t('shell.settings.vaultTitle'))}</div>
          <p class="card-desc">${esc(t('shell.settings.vaultDesc'))}</p>
          <div class="form-row" style="flex-wrap:wrap;margin-top:4px;margin-bottom:4px;">
            <input class="input" id="secret-key" placeholder="${esc(t('shell.settings.vaultKeyPlaceholder'))}" style="min-width:200px;flex:1;" />
            <input class="input" id="secret-val" type="password" placeholder="${esc(t('shell.settings.vaultValPlaceholder'))}" style="min-width:220px;flex:1.4;" />
            <button type="button" class="btn primary" id="save-secret">${esc(t('shell.settings.vaultAdd'))}</button>
          </div>
          <div style="margin-top:8px;border-top:1px solid var(--border);padding-top:10px;">${
            secrets.items.length
              ? secrets.items
                  .map(
                    (s) =>
                      `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px dashed var(--border);gap:8px;flex-wrap:wrap;">` +
                      `<span class="card-meta" style="color:var(--text);font-weight:500;">🔑 ${esc(s.key)}</span>` +
                      `<span class="card-meta">${esc(t('shell.settings.vaultUpdated'))}: ${esc(dtFmt.format(new Date(s.updatedAt)))}</span>` +
                      `</div>`,
                  )
                  .join('')
              : `<p class="card-desc">${esc(t('shell.settings.vaultEmpty'))}</p>`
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
        showToast(t('shell.settings.vaultSaved'));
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
    body.innerHTML = `<div class="canvas-loading">${esc(t('common.loading'))}</div>`;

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
                      label: t('common.loadFailed'),
                      description: err instanceof Error ? err.message : String(err),
                      badge: t('common.error'),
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
    mobileTitle.textContent = t('shell.nav.apps');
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
    mobileTitle.textContent = t('shell.nav.settings');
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
      if (msg.method === 'host_info') {
        reply({ ok: true, result: { origin: window.location.origin, route: activeRoute } });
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
