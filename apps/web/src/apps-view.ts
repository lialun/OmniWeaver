import type { ApiClient } from './bridge';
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
    tags.push(`<span class="app-tag custom">${esc(t('apps.badge.local'))}</span>`);
  } else if (isSystemApp(app)) {
    tags.push(`<span class="app-tag system">${esc(t('apps.badge.system'))}</span>`);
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
  initialDetailAppId?: string;
};

export async function renderAppsView(deps: AppsViewDeps): Promise<void> {
  const { api, container, dialogBackdrop, dialogBody, closeDialog, showToast, onRefreshShell, onOpenTable } = deps;
  const { items: apps } = await api<{ items: AppSummary[] }>('/apps');

  let searchQuery = '';
  let systemExpanded = false;

  container.innerHTML = `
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
          <button type="button" class="btn primary" id="btn-new-app">${esc(t('apps.newApp'))}</button>
        </div>
      </div>
      <div id="apps-sections"></div>
    </div>
  `;

  const sectionsEl = container.querySelector<HTMLDivElement>('#apps-sections')!;
  const searchInput = container.querySelector<HTMLInputElement>('#apps-search')!;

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
        <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="关闭">✕</button>
      </div>
      <div class="detail-loading">正在加载应用详情...</div>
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

      // 1. Data Tables (owned + dynamic dataset tables)
      if (detail.tables.length > 0) {
        sections.push(`
          <div class="detail-block">
            <div class="detail-section-label">数据表（${detail.tables.length}）</div>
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
                    <span class="detail-table-action">查看数据 ›</span>
                  </button>`;
                })
                .join('')}
            </div>
          </div>
        `);
      }

      // 2. Skills (AI skill documents, expandable inline)
      if (detail.skills.length > 0) {
        sections.push(`
          <div class="detail-block">
            <div class="detail-section-label">Skills（${detail.skills.length}）</div>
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
                    <span class="detail-table-action" data-skill-arrow="${esc(sk.skillId)}">展开 ›</span>
                  </button>
                  <div class="detail-skill-body" data-skill-body="${esc(sk.skillId)}" hidden></div>
                </div>`,
                )
                .join('')}
            </div>
          </div>
        `);
      }

      // 3. Contained Records (pipelines, pages, datasets, sources, channels...)
      if (detail.records.length > 0) {
        const previewLimit = 30;
        const shown = detail.records.slice(0, previewLimit);
        const hiddenCount = detail.records.length - shown.length;
        sections.push(`
          <div class="detail-block">
            <div class="detail-section-label">关联配置与页面（${detail.records.length}）</div>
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
                  ? `<div class="detail-rec-more">另有 ${hiddenCount} 项配置记录</div>`
                  : ''
              }
            </div>
          </div>
        `);
      }

      const bodyHtml =
        sections.length > 0
          ? sections.join('')
          : '<div class="detail-empty">该应用暂未包含数据表、Skills 或关联配置。</div>';

      const depsHtml = detail.dependencies.length
        ? `<div class="detail-deps">依赖应用：${detail.dependencies.map((d) => esc(d.name)).join('、')}</div>`
        : '';

      dialogBody.innerHTML = `
        <div class="detail-head">
          <div>
            <div class="detail-title-row">
              <h3>${esc(detail.app.name)}</h3>
              <span class="app-version">v${esc(detail.app.version)}</span>
              ${getAppBadgesHtml({ ...detail.app, library: detail.library })}
            </div>
            <p class="detail-sub">${esc(detail.app.description || '暂无描述')}</p>
          </div>
          <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="关闭">✕</button>
        </div>
        ${bodyHtml}
        ${depsHtml}
        <div class="dialog-actions">
          <button type="button" class="btn" id="dlg-close-btn">关闭</button>
        </div>
      `;

      dialogBody.querySelector<HTMLButtonElement>('#dlg-close-x')!.onclick = closeDetail;
      dialogBody.querySelector<HTMLButtonElement>('#dlg-close-btn')!.onclick = closeDetail;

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
            arrowEl.textContent = '展开 ›';
            return;
          }
          bodyEl.hidden = false;
          arrowEl.textContent = '收起 ▾';
          if (skillCache.has(skId)) {
            bodyEl.innerHTML = `<pre class="detail-skill-pre">${esc(skillCache.get(skId)!)}</pre>`;
            return;
          }
          bodyEl.innerHTML = '<div class="detail-skill-loading">正在读取 Skill 内容...</div>';
          try {
            const res = await api<{ content: string }>(
              `/apps/${encodeURIComponent(detail.app.id)}/skills/${encodeURIComponent(skId)}`,
            );
            skillCache.set(skId, res.content);
            bodyEl.innerHTML = `<pre class="detail-skill-pre">${esc(res.content)}</pre>`;
          } catch (err) {
            bodyEl.innerHTML = `<div class="detail-skill-err">读取失败：${esc(err instanceof Error ? err.message : String(err))}</div>`;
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
          <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="关闭">✕</button>
        </div>
        <div class="dialog-box err">加载应用详情失败：${esc(msg)}</div>
        <div class="dialog-actions">
          <button type="button" class="btn" id="dlg-retry">重试</button>
          <button type="button" class="btn primary" id="dlg-close-btn">关闭</button>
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
          <h3 style="margin:0;">卸载应用：${esc(preview.app.name)}</h3>
          <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="关闭">✕</button>
        </div>
        <p class="card-desc" style="margin-bottom:12px;color:${preview.canUninstall ? 'var(--text)' : 'var(--danger)'};">${esc(preview.warningMessage)}</p>
        ${
          preview.blockers.length
            ? `<div class="dialog-box err"><strong>以下资源正依赖此应用，请先处理后再卸载：</strong><ul style="margin:6px 0 0;padding-left:18px;">${preview.blockers
                .map((b) => `<li><code>${esc(b.fromKind)}:${esc(b.fromId)}</code>（${esc(b.via)}）</li>`)
                .join('')}</ul></div>`
            : ''
        }
        ${
          preview.tablesToDrop.length || preview.filesUsage.filesCount
            ? `<div class="dialog-box">
                <div>将一并清理自有数据表：${
                  preview.tablesToDrop.length
                    ? preview.tablesToDrop.map((t) => `<code>${esc(t.table)}</code>`).join('、')
                    : '无'
                }</div>
                ${
                  preview.filesUsage.filesCount
                    ? `<div style="margin-top:4px;">应用专属文件：${preview.filesUsage.filesCount} 个（${formatBytes(preview.filesUsage.totalBytes)}）</div>`
                    : ''
                }
              </div>`
            : ''
        }
        ${
          preview.recordChoices.length
            ? `<div class="dialog-box">
                <div style="font-weight:600;margin-bottom:6px;">关联配置处理（未勾选的将保留在「自定义应用」中）：</div>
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
                          ? ' <span class="app-tag neutral">随宿主应用移除</span>'
                          : r.lockedBy.length
                            ? ` <span class="app-tag neutral">仍被 ${esc(r.lockedBy.join(', '))} 使用</span>`
                            : r.origin === 'package'
                              ? ' <span class="app-tag neutral">随包安装</span>'
                              : ' <span class="app-tag neutral">本地新增</span>'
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
            await renderAppsView({ ...deps, initialDetailAppId: undefined });
          } catch (err) {
            confirmBtn.disabled = false;
            showToast(err instanceof Error ? err.message : String(err), true);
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
        <button type="button" class="icon-close-btn" id="dlg-close-x" aria-label="关闭">✕</button>
      </div>
      <div class="dialog-field">
        <label for="new-app-name">应用名称</label>
        <input class="input" id="new-app-name" placeholder="如：订单数据清洗、行业情报追踪" style="width:100%;" />
      </div>
      <div class="dialog-field">
        <label for="new-app-id">应用标识（小写英文与下划线，留空自动生成）</label>
        <input class="input" id="new-app-id" placeholder="如：order_clean" style="width:100%;" />
      </div>
      <div class="dialog-field">
        <label for="new-app-desc">应用描述</label>
        <input class="input" id="new-app-desc" placeholder="一句话说明该应用处理什么数据或提供什么能力" style="width:100%;" />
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
        showToast('请填写应用名称', true);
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
        await renderAppsView({ ...deps, initialDetailAppId: undefined });
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    };
  }

  function renderAppRow(app: AppSummary, matchHint: string): string {
    return `
      <div class="app-row" data-app-row="${esc(app.id)}">
        <div class="app-row-main" data-app-detail="${esc(app.id)}" role="button" tabindex="0">
          <div class="app-row-head">
            <span class="app-row-name">${esc(app.name)}</span>
            <span class="app-version">v${esc(app.version)}</span>
            ${getAppBadgesHtml(app)}
          </div>
          <p class="app-row-desc">${esc(app.description || '暂无描述')}</p>
          ${matchHint ? `<div class="app-row-match">${esc(matchHint)}</div>` : ''}
        </div>
        <div class="app-row-actions">
          <button type="button" class="btn" data-app-detail="${esc(app.id)}">详情</button>
          ${
            app.protected
              ? ''
              : `<button type="button" class="btn-text-danger" data-app-uninstall="${esc(app.id)}">卸载</button>`
          }
        </div>
      </div>
    `;
  }

  function renderRows() {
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
        const tableHits = app.tables.filter((t) => t.toLowerCase().includes(q));
        if (!baseHit && skillHits.length === 0 && tableHits.length === 0) return null;
        const hintParts: string[] = [];
        if (!baseHit && skillHits.length > 0) {
          hintParts.push(`匹配 Skill：${skillHits.map((s) => s.title).join('、')}`);
        }
        if (!baseHit && tableHits.length > 0) {
          hintParts.push(`匹配数据表：${tableHits.join('、')}`);
        }
        return { app, hint: hintParts.join(' · ') };
      })
      .filter((x): x is { app: AppSummary; hint: string } => x !== null);

    const userApps = matched.filter((x) => !isSystemApp(x.app));
    const sysApps = matched.filter((x) => isSystemApp(x.app));

    if (matched.length === 0) {
      sectionsEl.innerHTML = `<div class="app-list"><div class="empty">${q ? '没有找到匹配的应用、Skill 或数据表。' : '当前暂无已安装的应用。'}</div></div>`;
      return;
    }

    const showSysList = Boolean(q) || systemExpanded;
    const userHtml =
      userApps.length > 0
        ? `<div class="app-list">${userApps.map(({ app, hint }) => renderAppRow(app, hint)).join('')}</div>`
        : '';

    const sysHtml =
      sysApps.length > 0
        ? `
        <div class="sys-apps-section">
          <button type="button" class="sys-apps-toggle" id="sys-apps-toggle" aria-expanded="${showSysList}">
            <span class="sys-apps-caret">${showSysList ? '▾' : '▸'}</span>
            <span class="sys-apps-label">系统应用（${sysApps.length}）</span>
            <span class="sys-apps-note">平台内置基础能力，不可卸载</span>
          </button>
          ${
            showSysList
              ? `<div class="app-list">${sysApps.map(({ app, hint }) => renderAppRow(app, hint)).join('')}</div>`
              : ''
          }
        </div>`
        : '';

    sectionsEl.innerHTML = `${userHtml}${sysHtml}`;

    const toggleBtn = sectionsEl.querySelector<HTMLButtonElement>('#sys-apps-toggle');
    if (toggleBtn && !q) {
      toggleBtn.onclick = () => {
        systemExpanded = !systemExpanded;
        renderRows();
      };
    }

    sectionsEl.querySelectorAll<HTMLElement>('[data-app-detail]').forEach((el) => {
      el.onclick = () => void openDetailModal(el.dataset.appDetail!);
      if (el.getAttribute('role') === 'button') {
        el.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            void openDetailModal(el.dataset.appDetail!);
          }
        };
      }
    });

    sectionsEl.querySelectorAll<HTMLButtonElement>('[data-app-uninstall]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        void openUninstallModal(btn.dataset.appUninstall!);
      };
    });
  }

  container.querySelector<HTMLButtonElement>('#btn-new-app')!.onclick = openCreateAppModal;
  searchInput.oninput = () => {
    searchQuery = searchInput.value;
    renderRows();
  };

  renderRows();

  if (deps.initialDetailAppId && apps.some((a) => a.id === deps.initialDetailAppId)) {
    void openDetailModal(deps.initialDetailAppId);
  }
}
