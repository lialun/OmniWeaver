import { mountAppCanvas, type ApiClient, type ShellRouteSnapshot } from './bridge';
import { t } from './locale';

export type AppSummary = {
  id: string;
  name: string;
  description: string;
  version: string;
  origin: 'builtin' | 'local' | 'store';
  protected: boolean;
  autoInstalled: boolean;
  revision: number;
  library: boolean;
  tables: string[];
  skills: Array<{ id: string; title: string }>;
  actionsCount: number;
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
  title: string;
  tableName: string;
};

export type AppDetail = {
  app: Omit<AppSummary, 'library' | 'tables' | 'skills' | 'actionsCount' | 'files' | 'manifestError'>;
  library: boolean;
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

export type RegistryAppItem = {
  id: string;
  tier: 'system' | 'app';
  name: string;
  description: string;
  version: string;
  installedVersion: string | null;
  status: 'not_installed' | 'installed' | 'update_available';
  maintainers: string[];
  minPlatformVersion: string | null;
  library: boolean;
  dependencies: string[];
  tablesCount: number;
  skillsCount: number;
  actionsCount: number;
  recordsCount: number;
};

type RegistryCatalogResponse = {
  baseUrl: string;
  repo: string;
  generatedAt: string;
  updatesCount: number;
  items: RegistryAppItem[];
};

type UninstallPreview = {
  app: { id: string; name: string };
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
    origin: 'package' | 'local';
    forcedDeleteWithHostApp: boolean;
    selectable: boolean;
    defaultChecked: boolean;
    lockedBy: string[];
  }>;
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

function isSystemApp(app: Pick<AppSummary, 'id' | 'origin'>): boolean {
  return app.origin === 'builtin' && app.id !== 'workspace';
}

function getAppBadgesHtml(app: Pick<AppSummary, 'id' | 'origin'> & { library?: boolean }): string {
  const tags: string[] = [];
  if (app.id === 'workspace') {
    tags.push(`<span class="app-tag custom">${esc(t('apps.badge.workspace'))}</span>`);
  } else if (isSystemApp(app)) {
    tags.push(`<span class="app-tag system">${esc(t('apps.badge.system'))}</span>`);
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

function recordTypeLabel(rec: AppDetailRecord): string {
  const key = `apps.rec.${rec.recordType}`;
  const translated = t(key);
  return translated !== key ? translated : `${rec.hostApp}:${rec.recordType}`;
}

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
  initialDetailAppId?: string;
  initialTab?: 'installed' | 'market';
};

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

  let activeTab: 'installed' | 'market' = deps.initialTab === 'market' ? 'market' : 'installed';
  let searchQuery = '';
  let systemExpanded = false;
  let marketSystemExpanded = false;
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
    // Auto-expand system apps when one of them has an update available
    if (apps.some((a) => isSystemApp(a) && registryById.get(a.id)?.status === 'update_available')) {
      systemExpanded = true;
    }
  }

  await loadData(true);

  container.innerHTML = `
    <div class="apps-split" id="apps-split">
      <div class="apps-drop-overlay" id="apps-drop-overlay" hidden>
        <div class="apps-drop-card">
          <div class="apps-drop-icon">📦</div>
          <div class="apps-drop-text">${esc(t('apps.dropZipHint'))}</div>
        </div>
      </div>

      <div class="apps-pane" id="apps-pane">
        <div class="page">
          <div class="apps-header">
            <div>
              <h1>${esc(t('apps.title'))}</h1>
              <p class="page-sub">${esc(t('apps.subtitle'))}</p>
            </div>
            <div class="apps-header-actions">
              <input
                type="search"
                class="input apps-search"
                id="apps-search"
                placeholder="${esc(t('apps.searchPlaceholder'))}"
                autocomplete="off"
              />
              <input type="file" id="apps-zip-input" accept=".zip,application/zip" hidden />
              <button type="button" class="btn" id="btn-import-zip">${esc(t('apps.importZip'))}</button>
              <button type="button" class="btn" id="btn-open-copilot">${esc(t('apps.btn.copilot'))}</button>
              <button type="button" class="btn primary" id="btn-new-app">${esc(t('apps.newApp'))}</button>
            </div>
          </div>

          <div class="apps-subbar">
            <div class="oset-seg apps-tab-seg" role="tablist">
              <button type="button" id="tab-btn-installed" class="${activeTab === 'installed' ? 'active' : ''}" data-apps-tab="installed"></button>
              <button type="button" id="tab-btn-market" class="${activeTab === 'market' ? 'active' : ''}" data-apps-tab="market"></button>
            </div>
            <div class="apps-subbar-right" id="apps-subbar-right"></div>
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
  const subbarRightEl = container.querySelector<HTMLDivElement>('#apps-subbar-right')!;
  const tabInstalledBtn = container.querySelector<HTMLButtonElement>('#tab-btn-installed')!;
  const tabMarketBtn = container.querySelector<HTMLButtonElement>('#tab-btn-market')!;
  const searchInput = container.querySelector<HTMLInputElement>('#apps-search')!;
  const zipInput = container.querySelector<HTMLInputElement>('#apps-zip-input')!;
  const importZipBtn = container.querySelector<HTMLButtonElement>('#btn-import-zip')!;
  const drawerEl = container.querySelector<HTMLElement>('#apps-copilot-drawer')!;
  const drawerMaskEl = container.querySelector<HTMLDivElement>('#apps-drawer-mask')!;
  const drawerCanvasEl = container.querySelector<HTMLDivElement>('#apps-drawer-canvas')!;
  const drawerResizerEl = container.querySelector<HTMLDivElement>('#apps-drawer-resizer')!;

  async function openCopilotDrawer(conversationId?: string, headingLabel?: string) {
    if (conversationId) activeDrawerConvId = conversationId;
    if (headingLabel) {
      container.querySelector<HTMLElement>('#apps-drawer-heading')!.textContent = headingLabel;
    }
    drawerEl.hidden = false;
    drawerMaskEl.hidden = false;
    splitEl.classList.add('drawer-open');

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

    const agentInstalled = apps.some((a) => a.id === 'agent');
    if (!agentInstalled) return;

    drawerUnmount = await mountAppCanvas(drawerCanvasEl, 'agent', 'ui/assistant.html', api, {
      slot: 'sidebar',
      storageScope: 'app:agent',
      navParams: {
        embed: 'drawer',
        channel: 'packages',
        ...(activeDrawerConvId ? { conversationId: activeDrawerConvId } : {}),
      },
      getShellState,
      onNavigate: (route, params) => {
        onNavigate?.(route, params);
      },
    });
  }

  function closeCopilotDrawer() {
    splitEl.classList.remove('drawer-open');
    drawerEl.hidden = true;
    drawerMaskEl.hidden = true;
  }

  container.querySelector<HTMLButtonElement>('#apps-drawer-close')!.onclick = closeCopilotDrawer;
  drawerMaskEl.onclick = closeCopilotDrawer;
  container.querySelector<HTMLButtonElement>('#apps-drawer-expand')!.onclick = () => {
    onNavigate?.('app:agent:assistant', {
      channel: 'packages',
      ...(activeDrawerConvId ? { conversationId: activeDrawerConvId } : {}),
    });
  };
  container.querySelector<HTMLButtonElement>('#btn-open-copilot')!.onclick = () => {
    if (!drawerEl.hidden) {
      closeCopilotDrawer();
    } else {
      void openCopilotDrawer(activeDrawerConvId || undefined, t('apps.drawer.title'));
    }
  };

  // Smooth desktop horizontal drag-resize for Right AI Copilot Drawer (360px - 680px)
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
        appId: string;
        conversationId: string;
      }>('/packages/assistant-task', 'POST', {
        task: payload.task,
        appId: payload.appId,
        stagedPackageId: payload.stagedPackageId,
      });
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

  // Full-page `.zip` drag-and-drop import support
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
    tabInstalledBtn.textContent = t('apps.tab.installed', { n: apps.length });
    tabInstalledBtn.classList.toggle('active', activeTab === 'installed');

    const updatesCount = registry?.updatesCount ?? 0;
    const updatesBadge =
      updatesCount > 0
        ? ` <span class="apps-tab-badge">${esc(t('apps.tab.updatesBadge', { n: updatesCount }))}</span>`
        : '';
    tabMarketBtn.innerHTML = `${esc(t('apps.tab.market'))}${updatesBadge}`;
    tabMarketBtn.classList.toggle('active', activeTab === 'market');

    if (activeTab === 'market') {
      subbarRightEl.innerHTML = `
        ${
          registry
            ? `<span class="apps-source-pill online">${esc(
                t('apps.market.sourceOnline', { repo: registry.repo || 'GitHub' }),
              )}</span>`
            : ''
        }
        <button type="button" class="btn btn-sm" id="btn-refresh-registry">${esc(t('apps.market.refresh'))}</button>
      `;
      subbarRightEl.querySelector<HTMLButtonElement>('#btn-refresh-registry')!.onclick = async (ev) => {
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
      subbarRightEl.innerHTML = `
        <button type="button" class="apps-updates-callout" id="btn-jump-updates">
          ↑ ${esc(t('apps.tab.updatesBadge', { n: updatesCount }))}
        </button>
      `;
      subbarRightEl.querySelector<HTMLButtonElement>('#btn-jump-updates')!.onclick = () => {
        activeTab = 'market';
        renderCurrentView();
      };
    } else {
      subbarRightEl.innerHTML = '';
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

  async function openDetailModal(appId: string) {
    const summary = apps.find((a) => a.id === appId);
    dialogBody.classList.add('wide');
    dialogBody.innerHTML = `
      <div class="detail-head">
        <div>
          <div class="detail-title-row">
            <h3>${esc(summary?.name ?? appId)}</h3>
            ${summary?.version ? `<span class="app-version">v${esc(summary.version)}</span>` : ''}
            ${summary ? getAppBadgesHtml(summary) : ''}
          </div>
          ${summary?.description ? `<p class="detail-sub">${esc(summary.description)}</p>` : ''}
        </div>
        <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="${esc(t('common.close'))}">✕</button>
      </div>
      <div class="detail-loading">${esc(t('apps.detail.loading'))}</div>
    `;
    dialogBackdrop.hidden = false;
    const closeDetail = () => {
      dialogBody.classList.remove('wide');
      closeDialog();
    };
    dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = closeDetail;

    try {
      const detail = await api<AppDetail>(`/apps/${encodeURIComponent(appId)}/detail`);
      const sections: string[] = [];

      if (detail.tables.length > 0) {
        sections.push(`
          <div class="detail-block">
            <div class="detail-section-label">${esc(t('apps.detail.tables', { n: detail.tables.length }))}</div>
            <div class="detail-table-list">
              ${detail.tables
                .map((tbl) => {
                  const titleText = tbl.datasetTitle || tbl.comment || tbl.table;
                  const subName =
                    titleText !== tbl.table ? `<span class="detail-table-phys">${esc(tbl.table)}</span>` : '';
                  return `<button type="button" class="detail-table-row" data-open-table="${esc(tbl.table)}">
                    <span class="detail-table-name">
                      <span>${esc(titleText)}</span>
                      ${subName}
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
          <div class="detail-block">
            <div class="detail-section-label">${esc(t('apps.detail.skills', { n: detail.skills.length }))}</div>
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

      if (detail.records.length > 0) {
        const previewLimit = 30;
        const shown = detail.records.slice(0, previewLimit);
        const hiddenCount = detail.records.length - shown.length;
        sections.push(`
          <div class="detail-block">
            <div class="detail-section-label">${esc(t('apps.detail.records', { n: detail.records.length }))}</div>
            <div class="detail-rec-list">
              ${shown
                .map(
                  (rec) => `
                <div class="detail-rec-row">
                  <span class="detail-rec-title">${esc(rec.title)}</span>
                  <span class="app-tag neutral">${esc(recordTypeLabel(rec))}</span>
                </div>`,
                )
                .join('')}
              ${
                hiddenCount > 0
                  ? `<div class="detail-rec-more">${esc(t('apps.detail.moreRecords', { n: hiddenCount }))}</div>`
                  : ''
              }
            </div>
          </div>
        `);
      }

      const bodyHtml =
        sections.length > 0
          ? sections.join('')
          : `<div class="detail-empty">${esc(t('apps.detail.empty'))}</div>`;

      const depsHtml = detail.dependencies.length
        ? `<div class="detail-deps">${esc(t('apps.detail.deps', { list: detail.dependencies.map((d) => d.name).join(', ') }))}</div>`
        : '';

      const canPackOrPublish = detail.app.id !== 'workspace' && !isSystemApp(detail.app);
      const rollbackVer = detail.canRollback && detail.rollbackTarget ? detail.rollbackTarget.version : null;

      dialogBody.innerHTML = `
        <div class="detail-head">
          <div>
            <div class="detail-title-row">
              <h3>${esc(detail.app.name)}</h3>
              <span class="app-version">v${esc(detail.app.version)}</span>
              ${getAppBadgesHtml({ ...detail.app, library: detail.library })}
            </div>
            <p class="detail-sub">${esc(detail.app.description || t('apps.noDescription'))}</p>
          </div>
          <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="${esc(t('common.close'))}">✕</button>
        </div>
        ${bodyHtml}
        ${depsHtml}
        <div class="dialog-actions detail-footer-actions">
          <div class="detail-footer-left">
            ${
              rollbackVer
                ? `<button type="button" class="btn danger" id="dlg-rollback-btn">⏪ ${esc(t('apps.btn.rollback', { v: rollbackVer }))}</button>`
                : ''
            }
          </div>
          <div class="detail-footer-right">
            ${
              canPackOrPublish
                ? `<button type="button" class="btn" id="dlg-pack-btn">📦 ${esc(t('apps.btn.pack'))}</button>
                   <button type="button" class="btn" id="dlg-publish-btn">🚀 ${esc(t('apps.btn.publish'))}</button>`
                : ''
            }
            <button type="button" class="btn primary" id="dlg-close-btn">${esc(t('common.close'))}</button>
          </div>
        </div>
      `;

      dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = closeDetail;
      dialogBody.querySelector<HTMLButtonElement>('#dlg-close-btn')!.onclick = closeDetail;

      const rbBtn = dialogBody.querySelector<HTMLButtonElement>('#dlg-rollback-btn');
      if (rbBtn && rollbackVer) {
        rbBtn.onclick = async () => {
          closeDetail();
          await runRollback(detail.app.id, detail.app.name, rollbackVer);
        };
      }

      const packBtn = dialogBody.querySelector<HTMLButtonElement>('#dlg-pack-btn');
      if (packBtn) {
        packBtn.onclick = () => {
          closeDetail();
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
          closeDetail();
          void triggerPackageCopilotTask({
            task: 'publish',
            appId: detail.app.id,
            displayTitle: detail.app.name,
          });
        };
      }

      dialogBody.querySelectorAll<HTMLButtonElement>('[data-open-table]').forEach((btn) => {
        btn.onclick = () => {
          const tableName = btn.dataset.openTable!;
          closeDetail();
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
        <div class="detail-head">
          <div>
            <div class="detail-title-row">
              <h3>${esc(summary?.name ?? appId)}</h3>
              ${summary?.version ? `<span class="app-version">v${esc(summary.version)}</span>` : ''}
              ${summary ? getAppBadgesHtml(summary) : ''}
            </div>
          </div>
          <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="${esc(t('common.close'))}">✕</button>
        </div>
        <div class="dialog-box err">${esc(t('apps.detail.loadFailed', { msg }))}</div>
        <div class="dialog-actions">
          <button type="button" class="btn" id="dlg-retry">${esc(t('apps.detail.retry'))}</button>
          <button type="button" class="btn primary" id="dlg-close-btn">${esc(t('common.close'))}</button>
        </div>
      `;
      dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = closeDetail;
      dialogBody.querySelector<HTMLButtonElement>('#dlg-close-btn')!.onclick = closeDetail;
      dialogBody.querySelector<HTMLButtonElement>('#dlg-retry')!.onclick = () => void openDetailModal(appId);
      showToast(msg, true);
    }
  }

  async function openUninstallModal(appId: string) {
    try {
      const preview = await api<UninstallPreview>(`/apps/${encodeURIComponent(appId)}/uninstall-preview`, 'POST');
      dialogBody.classList.remove('wide');
      dialogBody.innerHTML = `
        <div class="detail-head" style="margin-bottom:10px;">
          <h3 style="margin:0;">${esc(t('apps.uninstall.title', { name: preview.app.name }))}</h3>
          <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="${esc(t('common.close'))}">✕</button>
        </div>
        <p class="card-desc" style="margin-bottom:12px;color:${preview.canUninstall ? 'var(--text)' : 'var(--danger)'};">${esc(preview.warningMessage)}</p>
        ${
          preview.blockers.length
            ? `<div class="dialog-box err"><strong>${esc(t('apps.uninstall.blocked'))}</strong><ul style="margin:6px 0 0;padding-left:18px;">${preview.blockers
                .map((b) => `<li><code>${esc(b.fromKind)}:${esc(b.fromId)}</code> (${esc(b.via)})</li>`)
                .join('')}</ul></div>`
            : ''
        }
        ${
          preview.tablesToDrop.length || preview.filesUsage.filesCount
            ? `<div class="dialog-box">
                <div>${
                  preview.tablesToDrop.length
                    ? esc(t('apps.uninstall.tables', { list: preview.tablesToDrop.map((tb) => tb.table).join(', ') }))
                    : esc(t('apps.uninstall.tables', { list: t('apps.uninstall.none') }))
                }</div>
                ${
                  preview.filesUsage.filesCount
                    ? `<div style="margin-top:4px;">${esc(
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
          preview.recordChoices.length
            ? `<div class="dialog-box">
                <div style="font-weight:600;margin-bottom:6px;">${esc(t('apps.uninstall.records'))}</div>
                ${preview.recordChoices
                  .map(
                    (r) => `
                  <label style="display:flex;align-items:flex-start;gap:8px;padding:4px 0;font-size:13px;opacity:${r.selectable ? '1' : '0.65'};">
                    <input type="checkbox" data-rec-check="${esc(r.recordId)}"
                      ${r.defaultChecked ? 'checked' : ''}
                      ${r.selectable ? '' : 'disabled'} />
                    <span>
                      <strong>${esc(r.title)}</strong> <code>${esc(r.recordId)}</code>
                      ${
                        r.forcedDeleteWithHostApp
                          ? ` <span class="app-tag neutral">${esc(t('apps.uninstall.tagHost'))}</span>`
                          : r.lockedBy.length
                            ? ` <span class="app-tag neutral">${esc(t('apps.uninstall.tagLocked', { list: r.lockedBy.join(', ') }))}</span>`
                            : r.origin === 'package'
                              ? ` <span class="app-tag neutral">${esc(t('apps.uninstall.tagPkg'))}</span>`
                              : ` <span class="app-tag neutral">${esc(t('apps.uninstall.tagLocal'))}</span>`
                      }
                    </span>
                  </label>`,
                  )
                  .join('')}
              </div>`
            : ''
        }
        <div class="dialog-actions">
          <button type="button" class="btn" id="dlg-cancel">${preview.canUninstall ? esc(t('common.cancel')) : esc(t('common.ok'))}</button>
          ${
            preview.canUninstall && preview.confirmToken
              ? `<button type="button" class="btn danger" id="dlg-confirm-uninstall">${esc(t('apps.uninstall.confirmBtn'))}</button>`
              : ''
          }
        </div>
      `;
      dialogBackdrop.hidden = false;
      dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = closeDialog;
      dialogBody.querySelector<HTMLButtonElement>('#dlg-cancel')!.onclick = closeDialog;
      const confirmBtn = dialogBody.querySelector<HTMLButtonElement>('#dlg-confirm-uninstall');
      if (confirmBtn && preview.confirmToken) {
        confirmBtn.onclick = async () => {
          confirmBtn.disabled = true;
          const selected: string[] = [];
          dialogBody.querySelectorAll<HTMLInputElement>('[data-rec-check]').forEach((cb) => {
            if (!cb.disabled && cb.checked) selected.push(cb.dataset.recCheck!);
          });
          try {
            await api(`/apps/${encodeURIComponent(appId)}/uninstall`, 'POST', {
              confirmToken: preview.confirmToken,
              deleteRecordIds: selected,
            });
            closeDialog();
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
    dialogBody.innerHTML = `
      <div class="detail-head" style="margin-bottom:12px;">
        <h3 style="margin:0;">${esc(t('apps.create.title'))}</h3>
        <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="${esc(t('common.close'))}">✕</button>
      </div>
      <div class="dialog-field">
        <label for="new-app-name">${esc(t('apps.create.name'))}</label>
        <input class="input" id="new-app-name" placeholder="${esc(t('apps.create.namePlaceholder'))}" style="width:100%;" />
      </div>
      <div class="dialog-field">
        <label for="new-app-id">${esc(t('apps.create.id'))}</label>
        <input class="input" id="new-app-id" placeholder="${esc(t('apps.create.idPlaceholder'))}" style="width:100%;" />
      </div>
      <div class="dialog-field">
        <label for="new-app-desc">${esc(t('apps.create.desc'))}</label>
        <input class="input" id="new-app-desc" placeholder="${esc(t('apps.create.descPlaceholder'))}" style="width:100%;" />
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn" id="dlg-cancel">${esc(t('common.cancel'))}</button>
        <button type="button" class="btn primary" id="dlg-confirm">${esc(t('apps.create.submit'))}</button>
      </div>
    `;
    dialogBackdrop.hidden = false;
    dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = closeDialog;
    dialogBody.querySelector<HTMLButtonElement>('#dlg-cancel')!.onclick = closeDialog;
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
        closeDialog();
        showToast(t('apps.create.created', { name }));
        await loadData(false);
        renderCurrentView();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    };
  }

  function renderInstalledRow(app: AppSummary, matchHint: string): string {
    const regItem = registryById.get(app.id);
    const hasUpdate = regItem?.status === 'update_available';
    const canPack = app.id !== 'workspace' && !isSystemApp(app);

    return `
      <div class="app-row" data-app-row="${esc(app.id)}">
        <div class="app-row-main" data-app-detail="${esc(app.id)}" role="button" tabindex="0">
          <div class="app-row-head">
            <span class="app-row-name">${esc(app.name)}</span>
            <span class="app-version">v${esc(app.version)}</span>
            ${getAppBadgesHtml(app)}
            ${
              hasUpdate && regItem
                ? `<span class="app-tag update">↑ ${esc(t('apps.badge.updateAvail', { v: regItem.version }))}</span>`
                : ''
            }
          </div>
          <p class="app-row-desc">${esc(app.description || t('apps.noDescription'))}</p>
          ${matchHint ? `<div class="app-row-match">${esc(matchHint)}</div>` : ''}
        </div>
        <div class="app-row-actions">
          ${
            hasUpdate && regItem
              ? `<button type="button" class="btn primary" data-app-upgrade="${esc(app.id)}" data-app-title="${esc(app.name)}">${esc(
                  t('apps.btn.upgrade', { v: regItem.version }),
                )}</button>`
              : ''
          }
          ${
            canPack
              ? `<button type="button" class="btn" data-app-pack="${esc(app.id)}" data-app-title="${esc(app.name)}">${esc(
                  t('apps.btn.pack'),
                )}</button>`
              : ''
          }
          <button type="button" class="btn" data-app-detail="${esc(app.id)}">${esc(t('apps.detail.btn'))}</button>
          ${
            app.protected
              ? ''
              : `<button type="button" class="btn-text-danger" data-app-uninstall="${esc(app.id)}">${esc(
                  t('apps.detail.uninstall'),
                )}</button>`
          }
        </div>
      </div>
    `;
  }

  function renderMarketplaceRow(item: RegistryAppItem): string {
    const metaChips: string[] = [];
    if (item.tablesCount > 0) metaChips.push(t('apps.meta.tables', { n: item.tablesCount }));
    if (item.recordsCount > 0) metaChips.push(t('apps.meta.records', { n: item.recordsCount }));
    if (item.skillsCount > 0) metaChips.push(t('apps.meta.skills', { n: item.skillsCount }));
    if (item.actionsCount > 0) metaChips.push(t('apps.meta.actions', { n: item.actionsCount }));

    const actionHtml =
      item.status === 'not_installed'
        ? `<button type="button" class="btn primary" data-reg-install="${esc(item.id)}" data-app-title="${esc(item.name)}">${esc(
            t('apps.btn.install'),
          )}</button>`
        : item.status === 'update_available'
          ? `<button type="button" class="btn primary" data-app-upgrade="${esc(item.id)}" data-app-title="${esc(item.name)}">${esc(
              t('apps.btn.upgrade', { v: item.version }),
            )}</button>`
          : `<button type="button" class="btn" data-app-detail="${esc(item.id)}">${esc(t('apps.badge.installed'))} ✓</button>`;

    return `
      <div class="app-row" data-reg-row="${esc(item.id)}">
        <div class="app-row-main" ${item.installedVersion ? `data-app-detail="${esc(item.id)}" role="button" tabindex="0"` : ''}>
          <div class="app-row-head">
            <span class="app-row-name">${esc(item.name)}</span>
            <span class="app-version">${
              item.installedVersion && item.installedVersion !== item.version
                ? `v${esc(item.installedVersion)} → v${esc(item.version)}`
                : `v${esc(item.version)}`
            }</span>
            <span class="app-tag ${item.tier === 'system' ? 'system' : 'store'}">${esc(
              item.tier === 'system' ? t('apps.badge.system') : t('apps.badge.store'),
            )}</span>
            ${item.library ? `<span class="app-tag neutral">${esc(t('apps.badge.library'))}</span>` : ''}
            ${
              item.maintainers.length > 0
                ? `<span class="app-version">@${esc(item.maintainers[0])}</span>`
                : ''
            }
          </div>
          <p class="app-row-desc">${esc(item.description || t('apps.noDescription'))}</p>
          ${
            metaChips.length > 0
              ? `<div class="app-row-meta">${metaChips.map((m) => `<span>${esc(m)}</span>`).join(' · ')}</div>`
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
    sectionsEl.querySelectorAll<HTMLButtonElement>('[data-app-uninstall]').forEach((btn) => {
      btn.onclick = () => void openUninstallModal(btn.dataset.appUninstall!);
    });
    sectionsEl.querySelectorAll<HTMLButtonElement>('[data-app-pack]').forEach((btn) => {
      btn.onclick = () =>
        void triggerPackageCopilotTask({
          task: 'pack',
          appId: btn.dataset.appPack!,
          displayTitle: btn.dataset.appTitle,
        });
    });
    sectionsEl.querySelectorAll<HTMLButtonElement>('[data-app-upgrade]').forEach((btn) => {
      btn.onclick = () =>
        void triggerPackageCopilotTask({
          task: 'upgrade',
          appId: btn.dataset.appUpgrade!,
          displayTitle: btn.dataset.appTitle,
        });
    });
    sectionsEl.querySelectorAll<HTMLButtonElement>('[data-reg-install]').forEach((btn) => {
      btn.onclick = () =>
        void triggerPackageCopilotTask({
          task: 'install',
          appId: btn.dataset.regInstall!,
          displayTitle: btn.dataset.appTitle,
        });
    });
  }

  function renderInstalledSection() {
    const q = searchQuery.trim().toLowerCase();
    const matched = apps
      .map((app) => {
        if (!q) return { app, hint: '' };
        const baseHit =
          app.name.toLowerCase().includes(q) ||
          app.id.toLowerCase().includes(q) ||
          app.description.toLowerCase().includes(q);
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
      })
      .filter((x): x is { app: AppSummary; hint: string } => x !== null);

    const userApps = matched.filter((x) => !isSystemApp(x.app));
    const sysApps = matched.filter((x) => isSystemApp(x.app));

    if (matched.length === 0) {
      sectionsEl.innerHTML = `<div class="app-list"><div class="empty">${esc(
        q ? t('apps.empty') : t('apps.emptyInstalled'),
      )}</div></div>`;
      return;
    }

    const showSysList = Boolean(q) || systemExpanded;
    const userHtml =
      userApps.length > 0
        ? `<div class="app-list">${userApps.map(({ app, hint }) => renderInstalledRow(app, hint)).join('')}</div>`
        : '';

    const sysHtml =
      sysApps.length > 0
        ? `
        <div class="sys-apps-section">
          <button type="button" class="sys-apps-toggle" id="sys-apps-toggle" aria-expanded="${showSysList}">
            <span class="sys-apps-caret">${showSysList ? '▾' : '▸'}</span>
            <span class="sys-apps-label">${esc(t('apps.systemToggle', { n: sysApps.length }))}</span>
            <span class="sys-apps-note">${esc(t('apps.systemNote'))}</span>
          </button>
          ${
            showSysList
              ? `<div class="app-list">${sysApps.map(({ app, hint }) => renderInstalledRow(app, hint)).join('')}</div>`
              : ''
          }
        </div>`
        : '';

    sectionsEl.innerHTML = `${userHtml}${sysHtml}`;

    const toggleBtn = sectionsEl.querySelector<HTMLButtonElement>('#sys-apps-toggle');
    if (toggleBtn && !q) {
      toggleBtn.onclick = () => {
        systemExpanded = !systemExpanded;
        renderInstalledSection();
      };
    }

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
      return `${it.id} ${it.name} ${it.description} ${it.maintainers.join(' ')}`.toLowerCase().includes(q);
    });

    if (filtered.length === 0) {
      sectionsEl.innerHTML = `<div class="app-list"><div class="empty">${esc(t('apps.market.empty'))}</div></div>`;
      return;
    }

    const updates = filtered.filter((it) => it.status === 'update_available');
    const community = filtered.filter((it) => it.tier === 'app' && it.status !== 'update_available');
    const system = filtered.filter((it) => it.tier === 'system' && it.status !== 'update_available');

    const blocks: string[] = [];

    if (updates.length > 0) {
      blocks.push(`
        <div class="market-group">
          <div class="market-group-title">${esc(t('apps.market.sectionUpdates', { n: updates.length }))}</div>
          <div class="app-list">${updates.map(renderMarketplaceRow).join('')}</div>
        </div>
      `);
    }

    if (community.length > 0) {
      blocks.push(`
        <div class="market-group">
          ${updates.length > 0 ? `<div class="market-group-title">${esc(t('apps.market.sectionCommunity', { n: community.length }))}</div>` : ''}
          <div class="app-list">${community.map(renderMarketplaceRow).join('')}</div>
        </div>
      `);
    }

    if (system.length > 0) {
      const showMarketSys = Boolean(q) || community.length === 0 || marketSystemExpanded;
      blocks.push(`
        <div class="sys-apps-section">
          <button type="button" class="sys-apps-toggle" id="market-sys-toggle" aria-expanded="${showMarketSys}">
            <span class="sys-apps-caret">${showMarketSys ? '▾' : '▸'}</span>
            <span class="sys-apps-label">${esc(t('apps.market.sectionSystem', { n: system.length }))}</span>
          </button>
          ${showMarketSys ? `<div class="app-list">${system.map(renderMarketplaceRow).join('')}</div>` : ''}
        </div>
      `);
    }

    sectionsEl.innerHTML = blocks.join('');

    const toggleBtn = sectionsEl.querySelector<HTMLButtonElement>('#market-sys-toggle');
    if (toggleBtn && !q && community.length > 0) {
      toggleBtn.onclick = () => {
        marketSystemExpanded = !marketSystemExpanded;
        renderMarketplaceSection();
      };
    }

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

  // Live SSE auto-refresh when background Zero-Token Fast-Path or AI Merge commits inside the drawer
  const sse = new EventSource('/api/events/stream?prefix=platform.app_changed');
  let refreshTimer: number | undefined;
  sse.onmessage = () => {
    if (disposed) return;
    if (refreshTimer) window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => {
      if (disposed) return;
      void (async () => {
        await onRefreshShell().catch(() => {});
        await loadData(false).catch(() => {});
        if (!disposed) renderCurrentView();
      })();
    }, 180);
  };

  if (deps.initialDetailAppId) {
    void openDetailModal(deps.initialDetailAppId);
  }

  return () => {
    disposed = true;
    if (refreshTimer) window.clearTimeout(refreshTimer);
    sse.close();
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
