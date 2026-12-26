import { mountAppCanvas, subscribeHostEvents, type ApiClient, type ShellRouteSnapshot } from './bridge';
import { getLocaleState, t } from './locale';

export type AppPrimaryEntry = {
  kind: 'sidebar' | 'page' | 'settings';
  label: string;
  route: string;
  params: Record<string, unknown>;
  publicUrl?: string;
};

export type AppRecordGroupSummary = {
  hostApp: string;
  recordType: string;
  typeLabel: string;
  count: number;
  createsDynamicTable?: boolean;
};

export type AppSummary = {
  id: string;
  name: string;
  description: string;
  version: string;
  origin: 'builtin' | 'local' | 'store';
  protected: boolean;
  preinstalled?: boolean;
  autoInstalled: boolean;
  revision: number;
  library: boolean;
  tables: string[];
  skills: Array<{ id: string; title: string }>;
  actionsCount: number;
  publicActionsCount?: number;
  recordsCount?: number;
  recordGroups?: AppRecordGroupSummary[];
  primaryEntry?: AppPrimaryEntry | null;
  files: string[];
  installedAt: string;
  updatedAt: string;
  manifestError?: string;
};

export type AppDetailTable = {
  table: string;
  comment: string;
  source: 'owned' | 'dataset';
  datasetTitle?: string;
  columns: Array<{ name: string; type: string; nullable: boolean; comment: string }>;
};

export type AppDetailSkill = {
  skillId: string;
  title: string;
  whenToUse: string;
  file: string;
};

export type AppDetailRecord = {
  id: string;
  hostApp: string;
  recordType: string;
  recordKey?: string;
  typeLabel?: string;
  title: string;
  tableName: string;
  dynamicTable?: string;
  inspectTarget?: { route: string; params: Record<string, unknown> } | null;
};

export type AppDetail = {
  app: Omit<AppSummary, 'library' | 'tables' | 'skills' | 'actionsCount' | 'files' | 'manifestError'>;
  library: boolean;
  publicActionsCount?: number;
  primaryEntry?: AppPrimaryEntry | null;
  recordGroups?: AppRecordGroupSummary[];
  tables: AppDetailTable[];
  skills: AppDetailSkill[];
  records: AppDetailRecord[];
  dependencies: Array<{ id: string; name: string }>;
  canRollback?: boolean;
  rollbackTarget?: {
    revision: number;
    version: string;
    createdAt: string;
  } | null;
};

export type RegistryRecordGroup = {
  hostApp: string;
  recordType: string;
  typeLabel: string;
  count: number;
  titles: string[];
  createsDynamicTable?: boolean;
};

export type RegistryAppItem = {
  id: string;
  preinstalled: boolean;
  name: string;
  description: string;
  version: string;
  installedVersion: string | null;
  status: 'not_installed' | 'installed' | 'update_available';
  maintainers: string[];
  minPlatformVersion: string | null;
  library: boolean;
  dependencies: string[];
  dependenciesDetailed?: Array<{ id: string; name: string; installed: boolean }>;
  tablesCount: number;
  skillsCount: number;
  actionsCount: number;
  publicActionsCount?: number;
  recordsCount: number;
  filesCount?: number;
  totalBytes?: number;
  recordGroups?: RegistryRecordGroup[];
};

type RegistryCatalogResponse = {
  baseUrl: string;
  repo: string;
  generatedAt: string;
  updatesCount: number;
  items: RegistryAppItem[];
};

type UninstallPreview = {
  app: { id: string; name: string; version?: string; description?: string };
  canUninstall: boolean;
  warningMessage: string;
  confirmToken: string | null;
  blockers: Array<{ fromKind: string; fromId: string; via: string }>;
  tablesToDrop: Array<{ table: string; rowCount: number }>;
  hostedRecordsCount: number;
  filesUsage: { filesCount: number; totalBytes: number };
  recordChoices: Array<{
    recordId: string;
    title: string;
    hostApp: string;
    recordType: string;
    typeLabel?: string;
    origin: 'package' | 'local';
    forcedDeleteWithHostApp: boolean;
    selectable: boolean;
    defaultChecked: boolean;
    lockedBy: string[];
  }>;
};

export type AppsTabId = 'installed' | 'market';

export type PackageCopilotUiContribution = {
  appId: string;
  entry: string;
  title?: string;
  fullscreenRoute?: string;
};

export type AppsViewDeps = {
  api: ApiClient;
  container: HTMLElement;
  dialogBackdrop: HTMLDivElement;
  dialogBody: HTMLDivElement;
  closeDialog: () => void;
  showToast: (text: string, isError?: boolean) => void;
  onRefreshShell: () => Promise<void>;
  onOpenTable: (appId: string, tableName: string) => void;
  onNavigate?: (route: string, params?: Record<string, unknown>) => void;
  getShellState?: () => ShellRouteSnapshot;
  getPackageCopilotUi?: () => PackageCopilotUiContribution | null;
  initialDetailAppId?: string;
  initialTab?: AppsTabId;
};

const esc = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDateShort(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return d.toLocaleDateString(getLocaleState().locale || undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

function recordTypeLabel(rec: { recordType: string; typeLabel?: string }): string {
  return rec.typeLabel && rec.typeLabel.trim() ? rec.typeLabel.trim() : rec.recordType;
}

function getAppOriginBadgeHtml(
  app: Pick<AppSummary, 'id' | 'origin'> & { preinstalled?: boolean; library?: boolean },
): string {
  const tags: string[] = [];
  if (app.id === 'workspace') {
    tags.push(`<span class="app-tag neutral">${esc(t('apps.badge.workspace'))}</span>`);
  } else if (app.preinstalled) {
    tags.push(`<span class="app-tag system">${esc(t('apps.badge.preinstalled'))}</span>`);
  } else if (app.origin === 'store') {
    tags.push(`<span class="app-tag store">${esc(t('apps.badge.store'))}</span>`);
  } else {
    tags.push(`<span class="app-tag custom">${esc(t('apps.badge.local'))}</span>`);
  }
  if (app.library) {
    tags.push(`<span class="app-tag neutral">${esc(t('apps.badge.library'))}</span>`);
  }
  return tags.join('');
}

function buildInstalledCapabilityChips(app: AppSummary): string[] {
  if (app.library) {
    return [t('apps.meta.statelessLib')];
  }
  const chips: string[] = [];
  const hasTables = app.tables.length > 0;
  for (const grp of app.recordGroups ?? []) {
    // Dynamic physical tables are already counted in `app.tables`, avoid double counting
    if (hasTables && grp.createsDynamicTable) continue;
    chips.push(t('apps.meta.groupCount', { n: grp.count, label: recordTypeLabel(grp) }));
  }
  if (hasTables) {
    chips.push(t('apps.meta.tables', { n: app.tables.length }));
  }
  const pubTools = app.publicActionsCount ?? 0;
  if (pubTools > 0) {
    chips.push(t('apps.meta.publicTools', { n: pubTools }));
  }
  if (app.skills.length > 0) {
    chips.push(t('apps.meta.skills', { n: app.skills.length }));
  }
  if (chips.length === 0 && app.id !== 'workspace') {
    chips.push(t('apps.meta.emptyApp'));
  }
  return chips;
}

function buildRegistryCapabilityChips(item: RegistryAppItem): string[] {
  if (item.library) {
    return [t('apps.meta.statelessLib')];
  }
  const chips: string[] = [];
  for (const grp of item.recordGroups ?? []) {
    if (item.tablesCount > 0 && grp.createsDynamicTable) continue;
    chips.push(t('apps.meta.groupCount', { n: grp.count, label: recordTypeLabel(grp) }));
  }
  if (item.tablesCount > 0) {
    chips.push(t('apps.meta.tables', { n: item.tablesCount }));
  }
  const pubTools = item.publicActionsCount ?? 0;
  if (pubTools > 0) {
    chips.push(t('apps.meta.publicTools', { n: pubTools }));
  }
  if (item.skillsCount > 0) {
    chips.push(t('apps.meta.skills', { n: item.skillsCount }));
  }
  if (item.totalBytes && item.totalBytes > 0) {
    chips.push(formatBytes(item.totalBytes));
  }
  return chips;
}

export async function renderAppsView(deps: AppsViewDeps): Promise<() => void> {
  const {
    api,
    container,
    dialogBackdrop,
    dialogBody,
    closeDialog,
    showToast,
    onRefreshShell,
    onOpenTable,
    onNavigate,
    getShellState,
  } = deps;

  let apps: AppSummary[] = [];
  let registry: RegistryCatalogResponse | null = null;
  let registryError: { code?: string; url?: string; status?: number; raw: string } | null = null;
  let registryById = new Map<string, RegistryAppItem>();

  let activeTab: AppsTabId = deps.initialTab === 'market' ? 'market' : 'installed';
  let searchQuery = '';
  let activeDrawerConvId = '';
  let drawerUnmount: (() => void) | null = null;
  let disposed = false;

  async function loadData(refreshRegistry = false) {
    const appsPromise = api<{ items: AppSummary[] }>('/apps');
    const regPromise =
      refreshRegistry || (!registry && !registryError)
        ? api<RegistryCatalogResponse>('/registry')
            .then((res) => {
              registry = res;
              registryError = null;
            })
            .catch((err: unknown) => {
              registry = null;
              const typed = err as { code?: string; details?: { url?: unknown; status?: unknown }; message?: string };
              registryError = {
                code: typeof typed?.code === 'string' ? typed.code : undefined,
                url: typeof typed?.details?.url === 'string' ? typed.details.url : undefined,
                status: typeof typed?.details?.status === 'number' ? typed.details.status : undefined,
                raw: err instanceof Error ? err.message : String(err),
              };
            })
        : Promise.resolve();
    const [appsRes] = await Promise.all([appsPromise, regPromise]);
    apps = appsRes.items;
    registryById = new Map((registry?.items ?? []).map((it) => [it.id, it]));
  }

  await loadData(true);

  const getCopilotUi = () => deps.getPackageCopilotUi?.() ?? null;
  const hasCopilotUi = () => Boolean(getCopilotUi());

  container.innerHTML = `
    <div class="apps-split" id="apps-split">
      <div class="apps-drop-overlay" id="apps-drop-overlay" hidden>
        <div class="apps-drop-card">
          <div class="apps-drop-text">${esc(t('apps.dropZipHint'))}</div>
        </div>
      </div>

      <div class="apps-pane" id="apps-pane">
        <div class="page">
          <div class="apps-header">
            <div class="apps-header-titles">
              <h1>${esc(t('apps.title'))}</h1>
              <p class="page-sub">${esc(t('apps.subtitle'))}</p>
            </div>
            <div class="apps-header-actions">
              <input type="file" id="apps-zip-input" accept=".zip,application/zip" hidden />
              <button type="button" class="btn" id="btn-import-zip">${esc(t('apps.importZip'))}</button>
              <button type="button" class="btn" id="btn-open-copilot" ${hasCopilotUi() ? '' : 'hidden'}>${esc(t('apps.btn.copilot'))}</button>
              <button type="button" class="btn primary" id="btn-new-app">${esc(t('apps.newApp'))}</button>
            </div>
          </div>

          <div class="apps-toolbar">
            <div class="oset-seg apps-tab-seg" role="tablist">
              <button type="button" id="tab-btn-installed" class="${activeTab === 'installed' ? 'active' : ''}" data-apps-tab="installed"></button>
              <button type="button" id="tab-btn-market" class="${activeTab === 'market' ? 'active' : ''}" data-apps-tab="market"></button>
            </div>
            <div class="apps-toolbar-right">
              <div class="apps-market-meta" id="apps-market-meta"></div>
              <input
                type="search"
                class="input apps-search"
                id="apps-search"
                placeholder="${esc(t('apps.searchPlaceholder'))}"
                autocomplete="off"
              />
            </div>
          </div>

          <div id="apps-sections"></div>
        </div>
      </div>

      <div class="apps-drawer-mask" id="apps-drawer-mask" hidden></div>
      <aside class="apps-copilot-drawer" id="apps-copilot-drawer" hidden>
        <div class="apps-drawer-resizer" id="apps-drawer-resizer"></div>
        <header class="apps-drawer-head">
          <div class="apps-drawer-title">
            <span class="apps-drawer-ai-pill">AI</span>
            <span id="apps-drawer-heading">${esc(t('apps.drawer.title'))}</span>
          </div>
          <div class="apps-drawer-ctrls">
            <button type="button" class="apps-drawer-icon-btn" id="apps-drawer-expand" title="${esc(t('apps.drawer.fullscreen'))}">⤢</button>
            <button type="button" class="apps-drawer-icon-btn" id="apps-drawer-close" title="${esc(t('apps.drawer.close'))}">✕</button>
          </div>
        </header>
        <div class="apps-drawer-canvas" id="apps-drawer-canvas"></div>
      </aside>
    </div>
  `;

  const splitEl = container.querySelector<HTMLDivElement>('#apps-split')!;
  const dropOverlay = container.querySelector<HTMLDivElement>('#apps-drop-overlay')!;
  const sectionsEl = container.querySelector<HTMLDivElement>('#apps-sections')!;
  const marketMetaEl = container.querySelector<HTMLDivElement>('#apps-market-meta')!;
  const tabInstalledBtn = container.querySelector<HTMLButtonElement>('#tab-btn-installed')!;
  const tabMarketBtn = container.querySelector<HTMLButtonElement>('#tab-btn-market')!;
  const copilotBtn = container.querySelector<HTMLButtonElement>('#btn-open-copilot')!;
  const searchInput = container.querySelector<HTMLInputElement>('#apps-search')!;
  const zipInput = container.querySelector<HTMLInputElement>('#apps-zip-input')!;
  const importZipBtn = container.querySelector<HTMLButtonElement>('#btn-import-zip')!;
  const drawerEl = container.querySelector<HTMLElement>('#apps-copilot-drawer')!;
  const drawerMaskEl = container.querySelector<HTMLDivElement>('#apps-drawer-mask')!;
  const drawerCanvasEl = container.querySelector<HTMLDivElement>('#apps-drawer-canvas')!;
  const drawerResizerEl = container.querySelector<HTMLDivElement>('#apps-drawer-resizer')!;

  function resetModalChrome() {
    dialogBody.classList.remove('wide', 'inspector');
    closeDialog();
  }

  async function openCopilotDrawer(conversationId?: string, headingLabel?: string) {
    const ui = getCopilotUi();
    if (!ui) return;
    if (conversationId) activeDrawerConvId = conversationId;
    if (headingLabel) {
      container.querySelector<HTMLElement>('#apps-drawer-heading')!.textContent = headingLabel;
    }
    const expandBtn = container.querySelector<HTMLButtonElement>('#apps-drawer-expand');
    if (expandBtn) expandBtn.hidden = !ui.fullscreenRoute;
    drawerEl.hidden = false;
    drawerMaskEl.hidden = false;
    splitEl.classList.add('drawer-open');
    copilotBtn.classList.add('active');

    const existingFrame = drawerCanvasEl.querySelector<HTMLIFrameElement>('iframe');
    if (drawerUnmount && existingFrame?.contentWindow) {
      if (conversationId) {
        existingFrame.contentWindow.postMessage(
          {
            type: 'omni:open_conversation',
            channel: 'packages',
            conversationId,
          },
          '*',
        );
      }
      return;
    }

    if (drawerUnmount) {
      try {
        drawerUnmount();
      } catch {
        // ignore
      }
      drawerUnmount = null;
    }
    drawerCanvasEl.innerHTML = '';

    drawerUnmount = await mountAppCanvas(drawerCanvasEl, ui.appId, ui.entry, api, {
      slot: 'sidebar',
      storageScope: `app:${ui.appId}`,
      navParams: {
        embed: 'drawer',
        channel: 'packages',
        ...(activeDrawerConvId ? { conversationId: activeDrawerConvId } : {}),
      },
      getShellState,
      onNavigate: (route, params) => {
        if (route === 'apps' && params && typeof params.detail === 'string' && params.detail) {
          void openDetailModal(params.detail);
          return;
        }
        onNavigate?.(route, params);
      },
    });
  }

  function closeCopilotDrawer() {
    splitEl.classList.remove('drawer-open');
    copilotBtn.classList.remove('active');
    drawerEl.hidden = true;
    drawerMaskEl.hidden = true;
  }

  container.querySelector<HTMLButtonElement>('#apps-drawer-close')!.onclick = closeCopilotDrawer;
  drawerMaskEl.onclick = closeCopilotDrawer;
  container.querySelector<HTMLButtonElement>('#apps-drawer-expand')!.onclick = () => {
    const ui = getCopilotUi();
    if (!ui?.fullscreenRoute) return;
    onNavigate?.(ui.fullscreenRoute, {
      channel: 'packages',
      ...(activeDrawerConvId ? { conversationId: activeDrawerConvId } : {}),
    });
  };
  copilotBtn.onclick = () => {
    if (!drawerEl.hidden) {
      closeCopilotDrawer();
    } else {
      void openCopilotDrawer(activeDrawerConvId || undefined, t('apps.drawer.title'));
    }
  };

  drawerResizerEl.addEventListener('pointerdown', (e) => {
    if (window.innerWidth < 1024) return;
    e.preventDefault();
    drawerResizerEl.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = drawerEl.getBoundingClientRect().width || 440;
    splitEl.classList.add('is-resizing');
    const onMove = (ev: PointerEvent) => {
      const nextW = Math.max(360, Math.min(680, Math.round(startW + (startX - ev.clientX))));
      splitEl.style.setProperty('--copilot-w', `${nextW}px`);
    };
    const onUp = () => {
      splitEl.classList.remove('is-resizing');
      drawerResizerEl.removeEventListener('pointermove', onMove);
      drawerResizerEl.removeEventListener('pointerup', onUp);
      drawerResizerEl.removeEventListener('pointercancel', onUp);
    };
    drawerResizerEl.addEventListener('pointermove', onMove);
    drawerResizerEl.addEventListener('pointerup', onUp);
    drawerResizerEl.addEventListener('pointercancel', onUp);
  });

  async function triggerPackageCopilotTask(payload: {
    task: 'install' | 'upgrade' | 'import' | 'pack' | 'publish';
    appId?: string;
    stagedPackageId?: string;
    displayTitle?: string;
  }) {
    try {
      const started = await api<{
        ok: boolean;
        mode?: 'copilot' | 'direct';
        committed?: boolean;
        appId: string;
        displayTitle?: string;
        version?: string;
        conversationId?: string;
        download?: { url: string; filename: string };
        published?: { prUrl?: string; prNumber?: number };
      }>('/packages/assistant-task', 'POST', {
        task: payload.task,
        appId: payload.appId,
        stagedPackageId: payload.stagedPackageId,
      });
      if (started.mode === 'direct' || !hasCopilotUi()) {
        if (started.download?.url) {
          const a = document.createElement('a');
          a.href = started.download.url;
          a.download = started.download.filename || `${started.appId}.zip`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          showToast(t('apps.direct.exported', { name: started.displayTitle || payload.displayTitle || started.appId }));
          return;
        }
        if (started.published?.prUrl) {
          window.open(started.published.prUrl, '_blank', 'noopener');
        }
        await loadData(true);
        await onRefreshShell();
        renderCurrentView();
        showToast(
          t('apps.direct.done', {
            name: started.displayTitle || payload.displayTitle || started.appId,
          }),
        );
        return;
      }
      await openCopilotDrawer(
        started.conversationId,
        payload.displayTitle ? `${t('apps.drawer.title')} · ${payload.displayTitle}` : t('apps.drawer.title'),
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleZipFileUpload(file: File) {
    if (!file.name.toLowerCase().endsWith('.zip') && file.type !== 'application/zip') {
      showToast(t('apps.onlyZipAllowed'), true);
      return;
    }
    const origText = importZipBtn.textContent;
    importZipBtn.disabled = true;
    importZipBtn.textContent = t('apps.importingZip');
    try {
      const buf = await file.arrayBuffer();
      const res = await fetch(`/api/packages/stage-zip?filename=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        headers: {
          'x-omniweaver-ui': '1',
          'content-type': 'application/zip',
        },
        body: buf,
      });
      const data = (await res.json().catch(() => ({}))) as {
        stagedPackageId?: string;
        appId?: string;
        name?: string | Record<string, string>;
        message?: string;
        error?: string;
      };
      if (!res.ok || !data.stagedPackageId) {
        throw new Error(data.message || data.error || `HTTP ${res.status}`);
      }
      await triggerPackageCopilotTask({
        task: 'import',
        stagedPackageId: data.stagedPackageId,
        displayTitle: typeof data.name === 'string' ? data.name : data.appId,
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      importZipBtn.disabled = false;
      importZipBtn.textContent = origText;
      zipInput.value = '';
    }
  }

  importZipBtn.onclick = () => zipInput.click();
  zipInput.onchange = () => {
    const file = zipInput.files?.[0];
    if (file) void handleZipFileUpload(file);
  };

  let dragDepth = 0;
  splitEl.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    dragDepth += 1;
    dropOverlay.hidden = false;
  });
  splitEl.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
  });
  splitEl.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.hidden = true;
  });
  splitEl.addEventListener('drop', (e) => {
    dragDepth = 0;
    dropOverlay.hidden = true;
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    e.preventDefault();
    void handleZipFileUpload(file);
  });

  function updateHeaderTabs() {
    copilotBtn.hidden = !hasCopilotUi();
    const installedCount = apps.filter((a) => a.id !== 'workspace').length;
    const updatesCount = registry?.updatesCount ?? 0;

    tabInstalledBtn.innerHTML = `${esc(t('apps.tab.installed'))} <span class="apps-tab-count">${installedCount}</span>`;
    tabInstalledBtn.classList.toggle('active', activeTab === 'installed');

    const updatesBadge =
      updatesCount > 0
        ? ` <span class="apps-tab-badge">${esc(t('apps.tab.updatesBadge', { n: updatesCount }))}</span>`
        : '';
    tabMarketBtn.innerHTML = `${esc(t('apps.tab.market'))}${updatesBadge}`;
    tabMarketBtn.classList.toggle('active', activeTab === 'market');

    if (activeTab === 'market') {
      marketMetaEl.innerHTML = `
        ${
          registry
            ? `<span class="apps-source-pill online">${esc(
                t('apps.market.sourceOnline', { repo: registry.repo || 'GitHub' }),
              )}</span>`
            : ''
        }
        <button type="button" class="btn btn-sm apps-refresh-btn" id="btn-refresh-registry" title="${esc(t('apps.market.refresh'))}">↻ ${esc(t('apps.market.refresh'))}</button>
      `;
      marketMetaEl.querySelector<HTMLButtonElement>('#btn-refresh-registry')!.onclick = async (ev) => {
        const btn = ev.currentTarget as HTMLButtonElement;
        btn.disabled = true;
        try {
          await loadData(true);
          renderCurrentView();
        } finally {
          btn.disabled = false;
        }
      };
    } else if (updatesCount > 0) {
      marketMetaEl.innerHTML = `
        <button type="button" class="apps-updates-callout" id="btn-jump-updates">
          ↑ ${esc(t('apps.tab.updatesBadge', { n: updatesCount }))}
        </button>
      `;
      marketMetaEl.querySelector<HTMLButtonElement>('#btn-jump-updates')!.onclick = () => {
        activeTab = 'market';
        renderCurrentView();
      };
    } else {
      marketMetaEl.innerHTML = '';
    }
  }

  tabInstalledBtn.onclick = () => {
    activeTab = 'installed';
    renderCurrentView();
  };
  tabMarketBtn.onclick = () => {
    activeTab = 'market';
    renderCurrentView();
  };

  async function runRollback(appId: string, appName: string, targetVersion: string) {
    if (!window.confirm(t('apps.rollback.confirm', { name: appName, version: targetVersion }))) return;
    try {
      const res = await api<{ version: string }>(`/apps/${encodeURIComponent(appId)}/rollback`, 'POST', {});
      showToast(t('apps.rollback.done', { name: appName, version: res.version }));
      await onRefreshShell();
      await loadData(false);
      renderCurrentView();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  function openMarketplacePreviewModal(item: RegistryAppItem) {
    if (item.status === 'installed') {
      void openDetailModal(item.id);
      return;
    }

    dialogBody.classList.remove('wide');
    dialogBody.classList.add('inspector');

    const groups = item.recordGroups ?? [];
    const deps = item.dependenciesDetailed ?? item.dependencies.map((id) => ({ id, name: id, installed: true }));
    const sections: string[] = [];

    if (groups.length > 0) {
      sections.push(`
        <div class="insp-section">
          <div class="insp-section-title">${esc(t('apps.market.includedComponents'))}</div>
          <div class="insp-group-stack">
            ${groups
              .map(
                (grp) => `
              <div class="insp-group-box">
                <div class="insp-group-head">
                  <span class="insp-group-name">${esc(recordTypeLabel(grp))}</span>
                  <span class="insp-group-count">${grp.count}</span>
                </div>
                <div class="insp-comp-grid">
                  ${grp.titles
                    .map(
                      (title) => `
                    <div class="insp-comp-chip">
                      <span class="insp-comp-label">${esc(title)}</span>
                    </div>`,
                    )
                    .join('')}
                </div>
              </div>`,
              )
              .join('')}
          </div>
        </div>
      `);
    }

    const extraCaps: string[] = [];
    if (item.tablesCount > 0) extraCaps.push(t('apps.meta.tables', { n: item.tablesCount }));
    if ((item.publicActionsCount ?? 0) > 0) extraCaps.push(t('apps.meta.publicTools', { n: item.publicActionsCount! }));
    if (item.skillsCount > 0) extraCaps.push(t('apps.meta.skills', { n: item.skillsCount }));
    if (extraCaps.length > 0 && groups.length === 0) {
      sections.push(`
        <div class="insp-section">
          <div class="insp-section-title">${esc(t('apps.market.includedComponents'))}</div>
          <div class="insp-dep-pills">
            ${extraCaps.map((c) => `<span class="insp-dep-pill">${esc(c)}</span>`).join('')}
          </div>
        </div>
      `);
    }

    if (deps.length > 0) {
      sections.push(`
        <div class="insp-section">
          <div class="insp-section-title">${esc(t('apps.market.requiredBase'))}</div>
          <div class="insp-dep-pills">
            ${deps
              .map(
                (d) => `
              <span class="insp-dep-pill ${d.installed ? 'ok' : ''}">
                <span class="insp-dep-dot">${d.installed ? '✓' : '＋'}</span>
                <span>${esc(d.name)}</span>
              </span>`,
              )
              .join('')}
          </div>
        </div>
      `);
    }

    const metaParts: string[] = [
      `${t('apps.detail.metaId')}: ${item.id}`,
      ...(item.maintainers.length > 0 ? [`@${item.maintainers.join(', @')}`] : []),
      ...(item.filesCount
        ? [
            t('apps.market.pureSourceBadge', {
              files: item.filesCount,
              size: formatBytes(item.totalBytes ?? 0),
            }),
          ]
        : []),
      ...(item.minPlatformVersion ? [t('apps.market.minPlatform', { v: item.minPlatformVersion })] : []),
    ];

    const isUpgrade = item.status === 'update_available';
    const ctaLabel = isUpgrade
      ? t('apps.btn.upgrade', { v: item.version })
      : t('apps.btn.installVer', { v: item.version });

    dialogBody.innerHTML = `
      <div class="insp-head">
        <div class="insp-head-top">
          <div class="insp-title-wrap">
            <div class="detail-title-row">
              <h3>${esc(item.name)}</h3>
              <span class="app-version">${
                isUpgrade && item.installedVersion
                  ? `v${esc(item.installedVersion)} → v${esc(item.version)}`
                  : `v${esc(item.version)}`
              }</span>
              <span class="app-tag ${item.preinstalled ? 'system' : 'store'}">${esc(
                item.preinstalled ? t('apps.badge.preinstalled') : t('apps.badge.store'),
              )}</span>
            </div>
            <p class="detail-sub">${esc(item.description || t('apps.noDescription'))}</p>
            <div class="insp-meta-line">${metaParts.map((p) => `<span>${esc(p)}</span>`).join('<span class="insp-dot">·</span>')}</div>
          </div>
          <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="${esc(t('common.close'))}">✕</button>
        </div>
      </div>
      <div class="insp-body">
        ${sections.join('')}
      </div>
      <div class="insp-foot">
        <div class="detail-footer-left"></div>
        <div class="detail-footer-right">
          <button type="button" class="btn" id="dlg-cancel-btn">${esc(t('common.close'))}</button>
          <button type="button" class="btn primary" id="dlg-install-cta">${esc(ctaLabel)}</button>
        </div>
      </div>
    `;
    dialogBackdrop.hidden = false;

    dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = resetModalChrome;
    dialogBody.querySelector<HTMLButtonElement>('#dlg-cancel-btn')!.onclick = resetModalChrome;
    dialogBody.querySelector<HTMLButtonElement>('#dlg-install-cta')!.onclick = () => {
      resetModalChrome();
      void triggerPackageCopilotTask({
        task: isUpgrade ? 'upgrade' : 'install',
        appId: item.id,
        displayTitle: item.name,
      });
    };
  }

  async function openDetailModal(appId: string) {
    const summary = apps.find((a) => a.id === appId);
    dialogBody.classList.remove('wide');
    dialogBody.classList.add('inspector');
    dialogBody.innerHTML = `
      <div class="insp-head">
        <div class="insp-head-top">
          <div class="insp-title-wrap">
            <div class="detail-title-row">
              <h3>${esc(summary?.name ?? appId)}</h3>
              ${summary?.version ? `<span class="app-version">v${esc(summary.version)}</span>` : ''}
              ${summary ? getAppOriginBadgeHtml(summary) : ''}
            </div>
            ${summary?.description ? `<p class="detail-sub">${esc(summary.description)}</p>` : ''}
          </div>
          <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="${esc(t('common.close'))}">✕</button>
        </div>
      </div>
      <div class="insp-body">
        <div class="detail-loading">${esc(t('apps.detail.loading'))}</div>
      </div>
    `;
    dialogBackdrop.hidden = false;
    dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = resetModalChrome;

    try {
      const detail = await api<AppDetail>(`/apps/${encodeURIComponent(appId)}/detail`);
      const sections: string[] = [];

      // Filter out records whose dynamic physical table is already rendered in Data Tables
      const datasetTableNames = new Set(detail.tables.map((tb) => tb.table));
      const nonDatasetRecords = detail.records.filter((r) => {
        if (r.dynamicTable && datasetTableNames.has(r.dynamicTable)) return false;
        return true;
      });

      if (nonDatasetRecords.length > 0) {
        const grouped = new Map<string, { label: string; items: AppDetailRecord[] }>();
        for (const rec of nonDatasetRecords) {
          const gKey = `${rec.hostApp}:${rec.recordType}`;
          let g = grouped.get(gKey);
          if (!g) {
            g = { label: recordTypeLabel(rec), items: [] };
            grouped.set(gKey, g);
          }
          g.items.push(rec);
        }

        sections.push(`
          <div class="insp-section">
            <div class="insp-section-title">${esc(t('apps.detail.components', { n: nonDatasetRecords.length }))}</div>
            <div class="insp-group-stack">
              ${[...grouped.values()]
                .sort((a, b) => b.items.length - a.items.length)
                .map(
                  (grp) => `
                <div class="insp-group-box">
                  <div class="insp-group-head">
                    <span class="insp-group-name">${esc(grp.label)}</span>
                    <span class="insp-group-count">${grp.items.length}</span>
                  </div>
                  <div class="insp-comp-grid">
                    ${grp.items
                      .map((rec, idx) =>
                        rec.inspectTarget
                          ? `<button type="button" class="insp-comp-chip clickable" data-jump-rec="${esc(rec.id)}" data-rec-idx="${idx}">
                              <span class="insp-comp-label">${esc(rec.title)}</span>
                              <span class="insp-comp-arrow">↗</span>
                            </button>`
                          : `<div class="insp-comp-chip">
                              <span class="insp-comp-label">${esc(rec.title)}</span>
                            </div>`,
                      )
                      .join('')}
                  </div>
                </div>`,
                )
                .join('')}
            </div>
          </div>
        `);
      }

      if (detail.tables.length > 0) {
        sections.push(`
          <div class="insp-section">
            <div class="insp-section-title">${esc(t('apps.detail.tables', { n: detail.tables.length }))}</div>
            <div class="detail-table-list">
              ${detail.tables
                .map((tbl) => {
                  const titleText = tbl.datasetTitle || tbl.comment || tbl.table;
                  const subName =
                    titleText !== tbl.table ? `<span class="detail-table-phys">${esc(tbl.table)}</span>` : '';
                  const colBadge =
                    tbl.columns.length > 0
                      ? `<span class="detail-table-cols">${esc(t('apps.meta.columns', { n: tbl.columns.length }))}</span>`
                      : '';
                  return `<button type="button" class="detail-table-row" data-open-table="${esc(tbl.table)}">
                    <span class="detail-table-name">
                      <span class="detail-table-title">${esc(titleText)}</span>
                      ${subName}
                      ${colBadge}
                    </span>
                    <span class="detail-table-action">${esc(t('apps.detail.browseRows'))}</span>
                  </button>`;
                })
                .join('')}
            </div>
          </div>
        `);
      }

      if (detail.skills.length > 0) {
        sections.push(`
          <div class="insp-section">
            <div class="insp-section-title">${esc(t('apps.detail.skills', { n: detail.skills.length }))}</div>
            <div class="detail-skill-list">
              ${detail.skills
                .map(
                  (sk) => `
                <div class="detail-skill-card" data-skill-card="${esc(sk.skillId)}">
                  <button type="button" class="detail-skill-head" data-toggle-skill="${esc(sk.skillId)}">
                    <div class="detail-skill-meta">
                      <span class="detail-skill-title">${esc(sk.title)}</span>
                      <span class="detail-skill-when">${esc(sk.whenToUse)}</span>
                    </div>
                    <span class="detail-table-action" data-skill-arrow="${esc(sk.skillId)}">${esc(t('apps.detail.expandSkill'))}</span>
                  </button>
                  <div class="detail-skill-body" data-skill-body="${esc(sk.skillId)}" hidden></div>
                </div>`,
                )
                .join('')}
            </div>
          </div>
        `);
      }

      if (detail.dependencies.length > 0) {
        sections.push(`
          <div class="insp-section">
            <div class="insp-section-title">${esc(t('apps.detail.depsSection'))}</div>
            <div class="insp-dep-pills">
              ${detail.dependencies
                .map(
                  (d) => `
                <span class="insp-dep-pill ok">
                  <span class="insp-dep-dot">✓</span>
                  <span>${esc(d.name)}</span>
                </span>`,
                )
                .join('')}
            </div>
          </div>
        `);
      }

      const bodyHtml =
        sections.length > 0
          ? sections.join('')
          : `<div class="detail-empty">${esc(t('apps.detail.empty'))}</div>`;

      const canPackOrPublish = detail.app.id !== 'workspace';
      const rollbackVer = detail.canRollback && detail.rollbackTarget ? detail.rollbackTarget.version : null;
      const regItem = registryById.get(detail.app.id);
      const hasUpdate = regItem?.status === 'update_available';
      const entry = detail.primaryEntry ?? null;

      const updatedDate = formatDateShort(detail.app.updatedAt);
      const metaItems: string[] = [
        `${t('apps.detail.metaId')}: ${detail.app.id}`,
        ...(updatedDate ? [t('apps.detail.metaUpdated', { date: updatedDate })] : []),
      ];

      let primaryBtnHtml = '';
      if (hasUpdate && regItem) {
        primaryBtnHtml = `<button type="button" class="btn primary" id="dlg-upgrade-btn">${esc(
          t('apps.btn.upgrade', { v: regItem.version }),
        )}</button>`;
      } else if (entry) {
        const entryLabel =
          entry.kind === 'settings'
            ? t('apps.btn.configureNamed', { label: entry.label })
            : t('apps.btn.openNamed', { label: entry.label });
        primaryBtnHtml = `<button type="button" class="btn primary" id="dlg-open-entry-btn">${esc(entryLabel)}</button>`;
      } else {
        primaryBtnHtml = `<button type="button" class="btn" id="dlg-close-btn">${esc(t('common.close'))}</button>`;
      }

      dialogBody.innerHTML = `
        <div class="insp-head">
          <div class="insp-head-top">
            <div class="insp-title-wrap">
              <div class="detail-title-row">
                <h3>${esc(detail.app.name)}</h3>
                <span class="app-version">v${esc(detail.app.version)}</span>
                ${getAppOriginBadgeHtml({ ...detail.app, library: detail.library })}
              </div>
              <p class="detail-sub">${esc(detail.app.description || t('apps.noDescription'))}</p>
              <div class="insp-meta-line">
                ${metaItems.map((m) => `<span>${esc(m)}</span>`).join('<span class="insp-dot">·</span>')}
                ${
                  entry?.publicUrl
                    ? `<span class="insp-dot">·</span><a href="${esc(entry.publicUrl)}" target="_blank" rel="noopener" class="insp-ext-link">${esc(t('apps.btn.publicSite'))}</a>`
                    : ''
                }
              </div>
            </div>
            <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="${esc(t('common.close'))}">✕</button>
          </div>
        </div>
        <div class="insp-body">
          ${bodyHtml}
        </div>
        <div class="insp-foot">
          <div class="detail-footer-left">
            ${
              !detail.app.protected
                ? `<button type="button" class="btn-outline-danger" id="dlg-uninstall-btn">${esc(t('apps.detail.uninstall'))}</button>`
                : ''
            }
            ${
              rollbackVer
                ? `<button type="button" class="btn" id="dlg-rollback-btn">${esc(t('apps.btn.rollback', { v: rollbackVer }))}</button>`
                : ''
            }
          </div>
          <div class="detail-footer-right">
            ${
              canPackOrPublish
                ? `<button type="button" class="btn" id="dlg-pack-btn">${esc(t('apps.btn.pack'))}</button>
                   <button type="button" class="btn" id="dlg-publish-btn">${esc(t('apps.btn.publish'))}</button>`
                : ''
            }
            ${primaryBtnHtml}
          </div>
        </div>
      `;

      dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = resetModalChrome;
      const closeBtn = dialogBody.querySelector<HTMLButtonElement>('#dlg-close-btn');
      if (closeBtn) closeBtn.onclick = resetModalChrome;

      const openEntryBtn = dialogBody.querySelector<HTMLButtonElement>('#dlg-open-entry-btn');
      if (openEntryBtn && entry) {
        openEntryBtn.onclick = () => {
          resetModalChrome();
          onNavigate?.(entry.route, entry.params);
        };
      }

      const upgBtn = dialogBody.querySelector<HTMLButtonElement>('#dlg-upgrade-btn');
      if (upgBtn) {
        upgBtn.onclick = () => {
          resetModalChrome();
          void triggerPackageCopilotTask({
            task: 'upgrade',
            appId: detail.app.id,
            displayTitle: detail.app.name,
          });
        };
      }

      const uninstBtn = dialogBody.querySelector<HTMLButtonElement>('#dlg-uninstall-btn');
      if (uninstBtn) {
        uninstBtn.onclick = () => void openUninstallModal(detail.app.id);
      }

      const rbBtn = dialogBody.querySelector<HTMLButtonElement>('#dlg-rollback-btn');
      if (rbBtn && rollbackVer) {
        rbBtn.onclick = async () => {
          resetModalChrome();
          await runRollback(detail.app.id, detail.app.name, rollbackVer);
        };
      }

      const packBtn = dialogBody.querySelector<HTMLButtonElement>('#dlg-pack-btn');
      if (packBtn) {
        packBtn.onclick = () => {
          resetModalChrome();
          void triggerPackageCopilotTask({
            task: 'pack',
            appId: detail.app.id,
            displayTitle: detail.app.name,
          });
        };
      }

      const pubBtn = dialogBody.querySelector<HTMLButtonElement>('#dlg-publish-btn');
      if (pubBtn) {
        pubBtn.onclick = () => {
          resetModalChrome();
          void triggerPackageCopilotTask({
            task: 'publish',
            appId: detail.app.id,
            displayTitle: detail.app.name,
          });
        };
      }

      const recById = new Map(nonDatasetRecords.map((r) => [r.id, r]));
      dialogBody.querySelectorAll<HTMLButtonElement>('[data-jump-rec]').forEach((btn) => {
        btn.onclick = () => {
          const rec = recById.get(btn.dataset.jumpRec!);
          if (!rec?.inspectTarget) return;
          resetModalChrome();
          if (
            rec.inspectTarget.route === 'app-table' &&
            typeof rec.inspectTarget.params.appId === 'string' &&
            typeof rec.inspectTarget.params.table === 'string'
          ) {
            onOpenTable(rec.inspectTarget.params.appId, rec.inspectTarget.params.table);
          } else {
            onNavigate?.(rec.inspectTarget.route, rec.inspectTarget.params);
          }
        };
      });

      dialogBody.querySelectorAll<HTMLButtonElement>('[data-open-table]').forEach((btn) => {
        btn.onclick = () => {
          const tableName = btn.dataset.openTable!;
          resetModalChrome();
          onOpenTable(detail.app.id, tableName);
        };
      });

      const skillCache = new Map<string, string>();
      dialogBody.querySelectorAll<HTMLButtonElement>('[data-toggle-skill]').forEach((btn) => {
        btn.onclick = async () => {
          const skId = btn.dataset.toggleSkill!;
          const bodyEl = dialogBody.querySelector<HTMLDivElement>(`[data-skill-body="${CSS.escape(skId)}"]`)!;
          const arrowEl = dialogBody.querySelector<HTMLSpanElement>(`[data-skill-arrow="${CSS.escape(skId)}"]`)!;
          if (!bodyEl.hidden) {
            bodyEl.hidden = true;
            arrowEl.textContent = t('apps.detail.expandSkill');
            return;
          }
          bodyEl.hidden = false;
          arrowEl.textContent = t('apps.detail.collapseSkill');
          if (skillCache.has(skId)) {
            bodyEl.innerHTML = `<pre class="detail-skill-pre">${esc(skillCache.get(skId)!)}</pre>`;
            return;
          }
          bodyEl.innerHTML = `<div class="detail-skill-loading">${esc(t('apps.detail.loadingSkill'))}</div>`;
          try {
            const res = await api<{ content: string }>(
              `/apps/${encodeURIComponent(detail.app.id)}/skills/${encodeURIComponent(skId)}`,
            );
            skillCache.set(skId, res.content);
            bodyEl.innerHTML = `<pre class="detail-skill-pre">${esc(res.content)}</pre>`;
          } catch (err) {
            bodyEl.innerHTML = `<div class="detail-skill-err">${esc(err instanceof Error ? err.message : String(err))}</div>`;
          }
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      dialogBody.innerHTML = `
        <div class="insp-head">
          <div class="insp-head-top">
            <div class="detail-title-row">
              <h3>${esc(summary?.name ?? appId)}</h3>
            </div>
            <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="${esc(t('common.close'))}">✕</button>
          </div>
        </div>
        <div class="insp-body">
          <div class="dialog-box err" style="margin:0;">${esc(t('apps.detail.loadFailed', { msg }))}</div>
        </div>
        <div class="insp-foot">
          <div></div>
          <div class="detail-footer-right">
            <button type="button" class="btn" id="dlg-retry">${esc(t('apps.detail.retry'))}</button>
            <button type="button" class="btn primary" id="dlg-close-btn">${esc(t('common.close'))}</button>
          </div>
        </div>
      `;
      dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = resetModalChrome;
      dialogBody.querySelector<HTMLButtonElement>('#dlg-close-btn')!.onclick = resetModalChrome;
      dialogBody.querySelector<HTMLButtonElement>('#dlg-retry')!.onclick = () => void openDetailModal(appId);
    }
  }

  async function openUninstallModal(appId: string) {
    try {
      const preview = await api<UninstallPreview>(`/apps/${encodeURIComponent(appId)}/uninstall-preview`, 'POST');
      dialogBody.classList.remove('wide');
      dialogBody.classList.add('inspector');

      const selectableTotal = preview.recordChoices.filter((r) => r.selectable).length;
      const defaultCheckedCount = preview.recordChoices.filter((r) => r.defaultChecked).length;

      dialogBody.innerHTML = `
        <div class="insp-head">
          <div class="insp-head-top">
            <div class="insp-title-wrap">
              <div class="detail-title-row">
                <h3>${esc(t('apps.uninstall.title', { name: preview.app.name }))}</h3>
                ${preview.app.version ? `<span class="app-version">v${esc(preview.app.version)}</span>` : ''}
              </div>
              <p class="detail-sub ${preview.canUninstall ? '' : 'text-danger'}">${esc(preview.warningMessage)}</p>
            </div>
            <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="${esc(t('common.close'))}">✕</button>
          </div>
        </div>
        <div class="insp-body">
          ${
            preview.blockers.length > 0
              ? `<div class="dialog-box err" style="margin:0;">
                  <div style="font-weight:600;margin-bottom:6px;">${esc(t('apps.uninstall.blocked'))}</div>
                  <ul style="margin:0;padding-left:18px;">
                    ${preview.blockers
                      .map((b) => `<li><code>${esc(b.fromKind)}:${esc(b.fromId)}</code> (${esc(b.via)})</li>`)
                      .join('')}
                  </ul>
                </div>`
              : ''
          }
          ${
            preview.tablesToDrop.length > 0 || preview.filesUsage.filesCount > 0
              ? `<div class="uninst-impact-box">
                  ${
                    preview.tablesToDrop.length > 0
                      ? `<div class="uninst-impact-title">${esc(t('apps.uninstall.tablesTitle'))}</div>
                         <div class="uninst-table-pills">
                           ${preview.tablesToDrop
                             .map(
                               (tb) =>
                                 `<span class="uninst-table-pill"><code>${esc(tb.table)}</code> · ${esc(
                                   t('apps.uninstall.tableRows', { n: tb.rowCount }),
                                 )}</span>`,
                             )
                             .join('')}
                         </div>`
                      : ''
                  }
                  ${
                    preview.filesUsage.filesCount > 0
                      ? `<div class="uninst-files-note">${esc(
                          t('apps.uninstall.files', {
                            count: preview.filesUsage.filesCount,
                            size: formatBytes(preview.filesUsage.totalBytes),
                          }),
                        )}</div>`
                      : ''
                  }
                </div>`
              : ''
          }
          ${
            preview.recordChoices.length > 0
              ? `<div class="insp-section">
                  <div class="uninst-rec-head">
                    <div>
                      <div class="insp-section-title" id="uninst-rec-counter" style="margin:0;">
                        ${esc(
                          t('apps.uninstall.recordsTitle', {
                            checked: defaultCheckedCount,
                            total: preview.recordChoices.length,
                          }),
                        )}
                      </div>
                      <div class="uninst-rec-sub">${esc(t('apps.uninstall.recordsHint'))}</div>
                    </div>
                    ${
                      selectableTotal > 1
                        ? `<div class="uninst-bulk-btns">
                            <button type="button" class="rdel-link-btn" id="btn-uninst-all">${esc(t('apps.uninstall.selectAll'))}</button>
                            <span class="insp-dot">·</span>
                            <button type="button" class="rdel-link-btn" id="btn-uninst-none">${esc(t('apps.uninstall.deselectAll'))}</button>
                          </div>`
                        : ''
                    }
                  </div>
                  <div class="uninst-rec-list">
                    ${preview.recordChoices
                      .map((r) => {
                        const originBadge = r.forcedDeleteWithHostApp
                          ? t('apps.uninstall.tagHost')
                          : r.lockedBy.length > 0
                            ? t('apps.uninstall.tagLocked', { list: r.lockedBy.join(', ') })
                            : r.origin === 'package'
                              ? t('apps.uninstall.tagPkg')
                              : t('apps.uninstall.tagLocal');
                        return `
                          <label class="uninst-rec-item ${r.selectable ? '' : 'is-disabled'}">
                            <input
                              type="checkbox"
                              class="rdel-ref-check"
                              data-rec-check="${esc(r.recordId)}"
                              ${r.defaultChecked ? 'checked' : ''}
                              ${r.selectable ? '' : 'disabled'}
                            />
                            <span class="uninst-rec-title">${esc(r.title)}</span>
                            <span class="uninst-rec-tags">
                              <span class="app-tag neutral">${esc(recordTypeLabel(r))}</span>
                              <span class="uninst-origin-text">${esc(originBadge)}</span>
                            </span>
                          </label>`;
                      })
                      .join('')}
                  </div>
                </div>`
              : ''
          }
        </div>
        <div class="insp-foot">
          <div></div>
          <div class="detail-footer-right">
            <button type="button" class="btn" id="dlg-cancel">${
              preview.canUninstall ? esc(t('common.cancel')) : esc(t('common.close'))
            }</button>
            ${
              preview.canUninstall && preview.confirmToken
                ? `<button type="button" class="btn danger" id="dlg-confirm-uninstall">${esc(t('apps.uninstall.confirmBtn'))}</button>`
                : ''
            }
          </div>
        </div>
      `;
      dialogBackdrop.hidden = false;

      dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = resetModalChrome;
      dialogBody.querySelector<HTMLButtonElement>('#dlg-cancel')!.onclick = resetModalChrome;

      const counterEl = dialogBody.querySelector<HTMLElement>('#uninst-rec-counter');
      const syncCounter = () => {
        if (!counterEl) return;
        let checked = 0;
        dialogBody.querySelectorAll<HTMLInputElement>('[data-rec-check]').forEach((cb) => {
          if (cb.checked) checked += 1;
        });
        counterEl.textContent = t('apps.uninstall.recordsTitle', {
          checked,
          total: preview.recordChoices.length,
        });
      };

      dialogBody.querySelectorAll<HTMLInputElement>('[data-rec-check]').forEach((cb) => {
        cb.onchange = syncCounter;
      });
      const selAllBtn = dialogBody.querySelector<HTMLButtonElement>('#btn-uninst-all');
      if (selAllBtn) {
        selAllBtn.onclick = () => {
          dialogBody.querySelectorAll<HTMLInputElement>('[data-rec-check]').forEach((cb) => {
            if (!cb.disabled) cb.checked = true;
          });
          syncCounter();
        };
      }
      const selNoneBtn = dialogBody.querySelector<HTMLButtonElement>('#btn-uninst-none');
      if (selNoneBtn) {
        selNoneBtn.onclick = () => {
          dialogBody.querySelectorAll<HTMLInputElement>('[data-rec-check]').forEach((cb) => {
            if (!cb.disabled) cb.checked = false;
          });
          syncCounter();
        };
      }

      const confirmBtn = dialogBody.querySelector<HTMLButtonElement>('#dlg-confirm-uninstall');
      if (confirmBtn && preview.confirmToken) {
        confirmBtn.onclick = async () => {
          confirmBtn.disabled = true;
          confirmBtn.textContent = t('apps.uninstall.deletingBtn');
          const selected: string[] = [];
          dialogBody.querySelectorAll<HTMLInputElement>('[data-rec-check]').forEach((cb) => {
            if (!cb.disabled && cb.checked) selected.push(cb.dataset.recCheck!);
          });
          try {
            await api(`/apps/${encodeURIComponent(appId)}/uninstall`, 'POST', {
              confirmToken: preview.confirmToken,
              deleteRecordIds: selected,
            });
            resetModalChrome();
            showToast(t('apps.uninstall.success', { name: preview.app.name }));
            await onRefreshShell();
            await loadData(false);
            renderCurrentView();
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err), true);
            await openUninstallModal(appId);
          }
        };
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  function openCreateAppModal() {
    dialogBody.classList.remove('wide');
    dialogBody.classList.add('inspector');
    dialogBody.innerHTML = `
      <div class="insp-head">
        <div class="insp-head-top">
          <div class="insp-title-wrap">
            <h3>${esc(t('apps.create.title'))}</h3>
            <p class="detail-sub">${esc(t('apps.create.sub'))}</p>
          </div>
          <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="${esc(t('common.close'))}">✕</button>
        </div>
      </div>
      <div class="insp-body">
        <div class="dialog-field" style="margin:0;">
          <label for="new-app-name">${esc(t('apps.create.name'))}</label>
          <input class="input" id="new-app-name" placeholder="${esc(t('apps.create.namePlaceholder'))}" style="width:100%;" />
        </div>
        <div class="dialog-field" style="margin:0;">
          <label for="new-app-id">${esc(t('apps.create.id'))}</label>
          <input class="input" id="new-app-id" placeholder="${esc(t('apps.create.idPlaceholder'))}" style="width:100%;" />
        </div>
        <div class="dialog-field" style="margin:0;">
          <label for="new-app-desc">${esc(t('apps.create.desc'))}</label>
          <input class="input" id="new-app-desc" placeholder="${esc(t('apps.create.descPlaceholder'))}" style="width:100%;" />
        </div>
      </div>
      <div class="insp-foot">
        <div></div>
        <div class="detail-footer-right">
          <button type="button" class="btn" id="dlg-cancel">${esc(t('common.cancel'))}</button>
          <button type="button" class="btn primary" id="dlg-confirm">${esc(t('apps.create.submit'))}</button>
        </div>
      </div>
    `;
    dialogBackdrop.hidden = false;
    dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = resetModalChrome;
    dialogBody.querySelector<HTMLButtonElement>('#dlg-cancel')!.onclick = resetModalChrome;
    dialogBody.querySelector<HTMLButtonElement>('#dlg-confirm')!.onclick = async () => {
      const name = (document.getElementById('new-app-name') as HTMLInputElement).value.trim();
      let id = (document.getElementById('new-app-id') as HTMLInputElement).value.trim();
      const description = (document.getElementById('new-app-desc') as HTMLInputElement).value.trim();
      if (!name) {
        showToast(t('apps.create.nameRequired'), true);
        return;
      }
      if (!id) {
        const slug = name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '');
        id = slug && /^[a-z]/.test(slug) ? slug : `app_${Date.now().toString(36)}`;
      }
      try {
        await api('/apps', 'POST', { id, name, description });
        resetModalChrome();
        showToast(t('apps.create.created', { name }));
        await loadData(false);
        activeTab = 'installed';
        renderCurrentView();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    };
  }

  function renderInstalledRow(app: AppSummary, matchHint: string): string {
    const regItem = registryById.get(app.id);
    const hasUpdate = regItem?.status === 'update_available';
    const entry = app.primaryEntry ?? null;
    const capChips = buildInstalledCapabilityChips(app);

    let primaryActionHtml = '';
    if (hasUpdate && regItem) {
      primaryActionHtml = `<button type="button" class="btn primary" data-app-upgrade="${esc(app.id)}" data-app-title="${esc(app.name)}">${esc(
        t('apps.btn.upgrade', { v: regItem.version }),
      )}</button>`;
    } else if (entry) {
      const label = entry.kind === 'settings' ? t('apps.btn.configure') : t('apps.btn.open');
      primaryActionHtml = `<button type="button" class="btn ${entry.kind !== 'settings' ? 'btn-soft' : ''}" data-app-open="${esc(app.id)}">${esc(label)}</button>`;
    }

    const secondaryLabel = t('apps.btn.manage');

    return `
      <div class="app-row" data-app-row="${esc(app.id)}">
        <div class="app-row-main" data-app-detail="${esc(app.id)}" role="button" tabindex="0">
          <div class="app-row-head">
            <span class="app-row-name">${esc(app.name)}</span>
            ${app.id !== 'workspace' ? `<span class="app-version">v${esc(app.version)}</span>` : ''}
            ${getAppOriginBadgeHtml(app)}
            ${
              hasUpdate && regItem
                ? `<span class="app-tag update">↑ ${esc(t('apps.badge.updateAvail', { v: regItem.version }))}</span>`
                : ''
            }
          </div>
          <p class="app-row-desc">${esc(app.description || t('apps.noDescription'))}</p>
          ${
            capChips.length > 0
              ? `<div class="app-row-caps">${capChips.map((c) => `<span>${esc(c)}</span>`).join('<span class="insp-dot">·</span>')}</div>`
              : ''
          }
          ${matchHint ? `<div class="app-row-match">${esc(matchHint)}</div>` : ''}
        </div>
        <div class="app-row-actions">
          ${primaryActionHtml}
          <button type="button" class="btn" data-app-detail="${esc(app.id)}">${esc(secondaryLabel)}</button>
        </div>
      </div>
    `;
  }

  function renderMarketplaceRow(item: RegistryAppItem): string {
    const capChips = buildRegistryCapabilityChips(item);

    const actionHtml =
      item.status === 'not_installed'
        ? `<button type="button" class="btn primary" data-reg-install="${esc(item.id)}" data-app-title="${esc(item.name)}">${esc(
            t('apps.btn.install'),
          )}</button>`
        : item.status === 'update_available'
          ? `<button type="button" class="btn primary" data-app-upgrade="${esc(item.id)}" data-app-title="${esc(item.name)}">${esc(
              t('apps.btn.upgrade', { v: item.version }),
            )}</button>`
          : `<button type="button" class="btn" data-app-detail="${esc(item.id)}">${esc(t('apps.badge.installed'))}</button>`;

    return `
      <div class="app-row" data-reg-row="${esc(item.id)}">
        <div class="app-row-main" data-reg-preview="${esc(item.id)}" role="button" tabindex="0">
          <div class="app-row-head">
            <span class="app-row-name">${esc(item.name)}</span>
            <span class="app-version">${
              item.installedVersion && item.installedVersion !== item.version
                ? `v${esc(item.installedVersion)} → v${esc(item.version)}`
                : `v${esc(item.version)}`
            }</span>
            ${
              item.preinstalled
                ? `<span class="app-tag system">${esc(t('apps.badge.preinstalled'))}</span>`
                : ''
            }
            ${
              item.maintainers.length > 0
                ? `<span class="app-maintainer">@${esc(item.maintainers[0])}</span>`
                : ''
            }
          </div>
          <p class="app-row-desc">${esc(item.description || t('apps.noDescription'))}</p>
          ${
            capChips.length > 0
              ? `<div class="app-row-caps">${capChips.map((m) => `<span>${esc(m)}</span>`).join('<span class="insp-dot">·</span>')}</div>`
              : ''
          }
        </div>
        <div class="app-row-actions">
          ${actionHtml}
        </div>
      </div>
    `;
  }

  function bindRowEvents() {
    const appById = new Map(apps.map((a) => [a.id, a]));
    sectionsEl.querySelectorAll<HTMLElement>('[data-app-detail]').forEach((el) => {
      el.onclick = () => void openDetailModal(el.dataset.appDetail!);
      if (el.classList.contains('app-row-main')) {
        el.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            void openDetailModal(el.dataset.appDetail!);
          }
        };
      }
    });
    sectionsEl.querySelectorAll<HTMLElement>('[data-reg-preview]').forEach((el) => {
      const openPreview = () => {
        const item = registryById.get(el.dataset.regPreview!);
        if (item) openMarketplacePreviewModal(item);
      };
      el.onclick = openPreview;
      el.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openPreview();
        }
      };
    });
    sectionsEl.querySelectorAll<HTMLButtonElement>('[data-app-open]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const target = appById.get(btn.dataset.appOpen!);
        if (target?.primaryEntry) {
          onNavigate?.(target.primaryEntry.route, target.primaryEntry.params);
        }
      };
    });
    sectionsEl.querySelectorAll<HTMLButtonElement>('[data-app-upgrade]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        void triggerPackageCopilotTask({
          task: 'upgrade',
          appId: btn.dataset.appUpgrade!,
          displayTitle: btn.dataset.appTitle,
        });
      };
    });
    sectionsEl.querySelectorAll<HTMLButtonElement>('[data-reg-install]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        void triggerPackageCopilotTask({
          task: 'install',
          appId: btn.dataset.regInstall!,
          displayTitle: btn.dataset.appTitle,
        });
      };
    });
  }

  function matchAppAgainstQuery(app: AppSummary, q: string): { app: AppSummary; hint: string } | null {
    if (!q) return { app, hint: '' };
    const baseHit =
      app.name.toLowerCase().includes(q) ||
      app.id.toLowerCase().includes(q) ||
      app.description.toLowerCase().includes(q) ||
      (app.recordGroups ?? []).some((g) => g.typeLabel.toLowerCase().includes(q));
    const skillHits = app.skills.filter(
      (s) => s.id.toLowerCase().includes(q) || s.title.toLowerCase().includes(q),
    );
    const tableHits = app.tables.filter((tb) => tb.toLowerCase().includes(q));
    if (!baseHit && skillHits.length === 0 && tableHits.length === 0) return null;
    const hintParts: string[] = [];
    if (!baseHit && skillHits.length > 0) {
      hintParts.push(t('apps.matchSkill', { list: skillHits.map((s) => s.title).join(', ') }));
    }
    if (!baseHit && tableHits.length > 0) {
      hintParts.push(t('apps.matchTable', { list: tableHits.join(', ') }));
    }
    return { app, hint: hintParts.join(' · ') };
  }

  function renderInstalledSection() {
    const q = searchQuery.trim().toLowerCase();
    const installedApps = apps
      .filter((a) => a.id !== 'workspace')
      .map((a) => matchAppAgainstQuery(a, q))
      .filter((x): x is { app: AppSummary; hint: string } => x !== null);

    const workspaceApp = apps.find((a) => a.id === 'workspace');
    const workspaceHasContent =
      Boolean(workspaceApp) &&
      ((workspaceApp!.tables?.length ?? 0) > 0 || (workspaceApp!.recordsCount ?? 0) > 0);
    const workspaceMatch =
      workspaceApp && workspaceHasContent ? matchAppAgainstQuery(workspaceApp, q) : null;

    if (installedApps.length === 0 && !workspaceMatch) {
      if (q) {
        sectionsEl.innerHTML = `<div class="app-list"><div class="empty">${esc(t('apps.empty'))}</div></div>`;
        return;
      }
      sectionsEl.innerHTML = `
        <div class="apps-empty-hero">
          <div class="apps-empty-title">${esc(t('apps.emptyMyAppsTitle'))}</div>
          <p class="apps-empty-sub">${esc(t('apps.emptyMyAppsSub'))}</p>
          <div class="apps-empty-actions">
            <button type="button" class="btn primary" id="btn-empty-market">${esc(t('apps.emptyBrowseMarket'))}</button>
            <button type="button" class="btn" id="btn-empty-create">${esc(t('apps.newApp'))}</button>
          </div>
        </div>
      `;
      sectionsEl.querySelector<HTMLButtonElement>('#btn-empty-market')!.onclick = () => {
        activeTab = 'market';
        renderCurrentView();
      };
      sectionsEl.querySelector<HTMLButtonElement>('#btn-empty-create')!.onclick = openCreateAppModal;
      return;
    }

    const blocks: string[] = [];
    if (installedApps.length > 0) {
      blocks.push(`<div class="app-list">${installedApps.map(({ app, hint }) => renderInstalledRow(app, hint)).join('')}</div>`);
    }
    if (workspaceMatch) {
      blocks.push(`
        <div class="market-group" style="margin-top:18px;">
          <div class="market-group-title">${esc(t('apps.workspaceSection'))} · <span style="font-weight:400;color:var(--muted);">${esc(t('apps.workspaceHint'))}</span></div>
          <div class="app-list">${renderInstalledRow(workspaceMatch.app, workspaceMatch.hint)}</div>
        </div>
      `);
    }

    sectionsEl.innerHTML = blocks.join('');
    bindRowEvents();
  }

  function formatRegistryError(err: NonNullable<typeof registryError>): string {
    const url = err.url || 'https://raw.githubusercontent.com/lialun/OmniWeaver/main/registry/index.json';
    if (err.code === 'REGISTRY_NOT_PUBLISHED') {
      return t('apps.market.errNotPublished', { url });
    }
    if (err.code === 'REGISTRY_UNREACHABLE') {
      return t('apps.market.errUnreachable', { url });
    }
    if (err.code === 'REGISTRY_HTTP_ERROR') {
      return t('apps.market.errHttp', { url, status: err.status ?? 502 });
    }
    if (err.code === 'REGISTRY_INDEX_INVALID') {
      return t('apps.market.errInvalid', { url });
    }
    return err.raw;
  }

  function renderMarketplaceSection() {
    if (registryError || !registry) {
      const reasonText = registryError ? formatRegistryError(registryError) : '';
      sectionsEl.innerHTML = `
        <div class="app-list">
          <div class="apps-offline-card">
            <div class="apps-offline-title">${esc(t('apps.market.offlineTitle'))}</div>
            ${reasonText ? `<div class="apps-offline-reason">${esc(reasonText)}</div>` : ''}
            <p class="apps-offline-hint">${esc(t('apps.market.offlineHint'))}</p>
            <div class="apps-offline-actions">
              <button type="button" class="btn primary" id="btn-retry-market">${esc(t('apps.market.refresh'))}</button>
              <button type="button" class="btn" id="btn-market-settings">${esc(t('apps.market.openSettings'))}</button>
            </div>
          </div>
        </div>
      `;
      sectionsEl.querySelector<HTMLButtonElement>('#btn-retry-market')!.onclick = async (ev) => {
        const btn = ev.currentTarget as HTMLButtonElement;
        btn.disabled = true;
        try {
          await loadData(true);
          renderCurrentView();
        } finally {
          btn.disabled = false;
        }
      };
      sectionsEl.querySelector<HTMLButtonElement>('#btn-market-settings')!.onclick = () => {
        onNavigate?.('settings', { tab: 'general' });
      };
      return;
    }

    const q = searchQuery.trim().toLowerCase();
    const filtered = registry.items.filter((it) => {
      if (!q) return true;
      const compText = (it.recordGroups ?? [])
        .flatMap((g) => [g.typeLabel, ...g.titles])
        .join(' ');
      return `${it.id} ${it.name} ${it.description} ${it.maintainers.join(' ')} ${compText}`
        .toLowerCase()
        .includes(q);
    });

    const updates = filtered.filter((it) => it.status === 'update_available');
    const catalogPackages = filtered.filter((it) => it.status !== 'update_available');

    if (updates.length === 0 && catalogPackages.length === 0) {
      sectionsEl.innerHTML = `<div class="app-list"><div class="empty">${esc(
        q ? t('apps.market.empty') : t('apps.market.emptyCatalog'),
      )}</div></div>`;
      return;
    }

    const blocks: string[] = [];
    if (updates.length > 0) {
      blocks.push(`
        <div class="market-group">
          <div class="market-group-title">${esc(t('apps.market.sectionUpdates', { n: updates.length }))}</div>
          <div class="app-list">${updates.map(renderMarketplaceRow).join('')}</div>
        </div>
      `);
    }
    if (catalogPackages.length > 0) {
      blocks.push(`
        <div class="market-group">
          ${
            updates.length > 0
              ? `<div class="market-group-title">${esc(t('apps.market.sectionCommunity'))}</div>`
              : ''
          }
          <div class="app-list">${catalogPackages.map(renderMarketplaceRow).join('')}</div>
        </div>
      `);
    }

    sectionsEl.innerHTML = blocks.join('');
    bindRowEvents();
  }

  function renderCurrentView() {
    updateHeaderTabs();
    if (activeTab === 'market') {
      renderMarketplaceSection();
    } else {
      renderInstalledSection();
    }
  }

  container.querySelector<HTMLButtonElement>('#btn-new-app')!.onclick = openCreateAppModal;
  searchInput.oninput = () => {
    searchQuery = searchInput.value;
    renderCurrentView();
  };

  renderCurrentView();

  let refreshTimer: number | undefined;
  const unsubEvents = subscribeHostEvents('platform.app_changed', () => {
    if (disposed) return;
    if (refreshTimer) window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => {
      if (disposed) return;
      void (async () => {
        await onRefreshShell().catch(() => {});
        await loadData(true).catch(() => {});
        if (!disposed) renderCurrentView();
      })();
    }, 180);
  });

  if (deps.initialDetailAppId) {
    void openDetailModal(deps.initialDetailAppId);
  }

  return () => {
    disposed = true;
    if (refreshTimer) window.clearTimeout(refreshTimer);
    unsubEvents();
    if (drawerUnmount) {
      try {
        drawerUnmount();
      } catch {
        // ignore
      }
      drawerUnmount = null;
    }
  };
}
