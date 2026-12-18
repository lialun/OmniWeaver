import './shell.css';
import { mountModuleCanvas, type ApiClient } from './bridge';

type ModuleView = {
  id: string;
  slot: 'sidebar' | 'settings';
  title: string;
  icon?: string;
  entry: string;
};

type ModuleSummary = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  revision: number;
  library: boolean;
  views: ModuleView[];
  files: string[];
};

type NativeTableSummary = {
  table: string;
  comment: string;
  approxRows: number;
  columns: Array<{ name: string; type: string; nullable: boolean; comment: string }>;
  indexes: Array<{ name: string; definition: string }>;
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
    throw new Error((data as { message?: string; error?: string }).message || (data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
};

const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const app = document.getElementById('app')!;
app.innerHTML = `
  <div class="shell">
    <aside class="sidebar">
      <div class="brand">OmniWeaver</div>
      <div id="sidebar-slot"></div>
      <div class="sidebar-spacer"></div>
      <div class="nav-section-label">平台</div>
      <button type="button" class="nav-btn" data-nav="modules">模块管理</button>
      <button type="button" class="nav-btn" data-nav="tables">数据表</button>
      <button type="button" class="nav-btn" data-nav="settings">系统设置</button>
    </aside>
    <main class="main-pane" id="main-pane"></main>
  </div>
`;

const sidebarSlot = document.getElementById('sidebar-slot')!;
const mainPane = document.getElementById('main-pane')!;

let modules: ModuleSummary[] = [];
let activeRoute = 'modules';
let activeSettingsTab = 'general';
let unmountCanvas: (() => void) | undefined;

function clearCanvas() {
  unmountCanvas?.();
  unmountCanvas = undefined;
}

function updateNavActive() {
  document.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.nav === activeRoute);
  });
}

async function refreshModules() {
  const res = await api<{ items: ModuleSummary[] }>('/modules');
  modules = res.items;
  const sidebarViews = modules
    .filter((m) => m.enabled)
    .flatMap((m) =>
      m.views
        .filter((v) => v.slot === 'sidebar')
        .map((v) => ({ moduleId: m.id, view: v })),
    );

  if (sidebarViews.length) {
    sidebarSlot.innerHTML =
      `<div class="nav-section-label">应用</div>` +
      sidebarViews
        .map(
          ({ moduleId, view }) =>
            `<button type="button" class="nav-btn" data-nav="module:${esc(moduleId)}:${esc(view.id)}">${esc(view.title)}</button>`,
        )
        .join('');
  } else {
    sidebarSlot.innerHTML = '';
  }
  updateNavActive();
}

async function renderModulesPage() {
  clearCanvas();
  await refreshModules();
  mainPane.innerHTML = `
    <div class="page">
      <h1>模块管理</h1>
      <p class="page-sub">所有上层业务模块均通过 MCP 开发并托管在此，启用后自动挂载侧边栏/设置入口与触发器。</p>
      ${
        modules.length
          ? `<div class="card-grid">${modules
              .map(
                (m) => `
            <div class="card">
              <div class="card-head">
                <span class="card-title">${esc(m.name)}</span>
                <span class="badge ${m.enabled ? 'on' : ''}">${m.enabled ? '已启用' : '已停用'}</span>
              </div>
              <p class="card-desc">${esc(m.description || '无描述')}</p>
              <div class="card-meta">${esc(m.id)} · rev ${m.revision} · ${m.files.length} 个文件</div>
              <div class="card-actions">
                <button type="button" class="btn ${m.enabled ? '' : 'primary'}" data-toggle="${esc(m.id)}" data-next="${!m.enabled}">${m.enabled ? '停用' : '启用'}</button>
                <button type="button" class="btn" data-check="${esc(m.id)}">检查</button>
              </div>
            </div>`,
              )
              .join('')}</div>`
          : `<div class="empty">当前没有已安装的模块。连接平台 MCP 后，使用 <code>module_schema</code> 与 <code>module_create</code> 即可开发你的第一个模块。</div>`
      }
    </div>
  `;
  mainPane.querySelectorAll<HTMLButtonElement>('[data-toggle]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      await api(`/modules/${encodeURIComponent(btn.dataset.toggle!)}/toggle`, 'POST', {
        enabled: btn.dataset.next === 'true',
      });
      await renderModulesPage();
    };
  });
  mainPane.querySelectorAll<HTMLButtonElement>('[data-check]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      const res = await api<{ ok: boolean; diagnostics: Array<{ file: string; message: string }> }>(
        `/modules/${encodeURIComponent(btn.dataset.check!)}/check`,
        'POST',
      );
      alert(res.ok ? '检查通过，无错误。' : res.diagnostics.map((d) => `${d.file}: ${d.message}`).join('\n'));
      btn.disabled = false;
    };
  });
}

async function renderTablesPage(selectedTable?: string) {
  clearCanvas();
  const { items } = await api<{ items: NativeTableSummary[] }>('/db/tables');
  let detailHtml = '';
  if (selectedTable) {
    const meta = items.find((t) => t.table === selectedTable);
    const res = await api<{ rows: Array<Record<string, unknown>>; rowCount: number }>(
      '/db/query',
      'POST',
      { sql: `SELECT * FROM "${selectedTable}" ORDER BY updated_at DESC LIMIT 30` },
    );
    const cols = meta?.columns.map((c) => c.name) ?? (res.rows[0] ? Object.keys(res.rows[0]) : []);
    detailHtml = `
      <h2 style="margin-top:24px;font-size:17px;">app_data.${esc(selectedTable)}（抽样 ${res.rowCount} 条）</h2>
      ${
        meta?.indexes.length
          ? `<div class="card-meta" style="margin-bottom:10px;">索引：${meta.indexes.map((i) => esc(i.name)).join(' · ')}</div>`
          : ''
      }
      ${
        res.rows.length
          ? `<div style="overflow:auto;"><table class="data-table"><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${res.rows
              .map(
                (r) =>
                  `<tr>${cols.map((c) => `<td><code>${esc(typeof r[c] === 'object' ? JSON.stringify(r[c]) : r[c])}</code></td>`).join('')}</tr>`,
              )
              .join('')}</tbody></table></div>`
          : `<div class="empty">表中暂无记录。</div>`
      }
    `;
  }
  mainPane.innerHTML = `
    <div class="page">
      <h1>数据表（PostgreSQL · app_data）</h1>
      <p class="page-sub">底座直接托管在独立 <code>app_data</code> Schema 下的原生 PostgreSQL 表，强制表/列注释、主键、审计字段与索引治理。</p>
      ${
        items.length
          ? `<div class="card-grid">${items
              .map(
                (t) => `
            <div class="card">
              <div class="card-head">
                <span class="card-title">${esc(t.table)}</span>
                <span class="badge">${t.columns.length} 列 · ${t.indexes.length} 索引</span>
              </div>
              <p class="card-desc">${esc(t.comment || '无注释')}</p>
              <div class="card-meta">${t.columns.slice(0, 6).map((c) => `${esc(c.name)}:${esc(c.type)}`).join(', ')}${t.columns.length > 6 ? '…' : ''}</div>
              <div class="card-actions">
                <button type="button" class="btn primary" data-inspect-table="${esc(t.table)}">查看数据</button>
              </div>
            </div>`,
              )
              .join('')}</div>`
          : `<div class="empty">当前 <code>app_data</code> 下没有业务表。连接 MCP 后调用 <code>db_guide</code> 与 <code>db_table_create</code> 即可规范建表。</div>`
      }
      ${detailHtml}
    </div>
  `;
  mainPane.querySelectorAll<HTMLButtonElement>('[data-inspect-table]').forEach((btn) => {
    btn.onclick = () => void renderTablesPage(btn.dataset.inspectTable);
  });
}

async function renderSettingsPage() {
  clearCanvas();
  await refreshModules();
  const settings = await api<{ language: string; proxy: string }>('/settings');
  const secrets = await api<{ items: Array<{ key: string; updatedAt: string }> }>('/secrets');
  const moduleTabs = modules
    .filter((m) => m.enabled)
    .flatMap((m) =>
      m.views
        .filter((v) => v.slot === 'settings')
        .map((v) => ({ key: `mod:${m.id}:${v.id}`, moduleId: m.id, view: v })),
    );

  const allTabs = [
    { key: 'general', title: '常规与网络' },
    { key: 'vault', title: '凭据保险箱' },
    ...moduleTabs.map((t) => ({ key: t.key, title: t.view.title })),
  ];
  if (!allTabs.some((t) => t.key === activeSettingsTab)) activeSettingsTab = 'general';

  mainPane.innerHTML = `
    <div class="page" style="max-width:none;height:100%;display:flex;flex-direction:column;">
      <h1>系统设置</h1>
      <div class="tabs">${allTabs
        .map(
          (t) =>
            `<button type="button" class="tab ${t.key === activeSettingsTab ? 'active' : ''}" data-stab="${esc(t.key)}">${esc(t.title)}</button>`,
        )
        .join('')}</div>
      <div id="settings-body" style="flex:1;display:flex;flex-direction:column;"></div>
    </div>
  `;

  mainPane.querySelectorAll<HTMLButtonElement>('[data-stab]').forEach((btn) => {
    btn.onclick = () => {
      activeSettingsTab = btn.dataset.stab!;
      void renderSettingsPage();
    };
  });

  const body = document.getElementById('settings-body')!;
  if (activeSettingsTab === 'general') {
    body.innerHTML = `
      <div class="card" style="max-width:600px;">
        <div class="card-title">网络代理</div>
        <div class="form-row">
          <input class="input" id="proxy-input" value="${esc(settings.proxy)}" placeholder="http://127.0.0.1:7890" />
          <button type="button" class="btn primary" id="save-proxy">保存</button>
        </div>
        <p class="card-desc">MCP 端点：<code>/mcp</code>（Streamable HTTP，使用 Bearer API_TOKEN 鉴权）</p>
      </div>
    `;
    document.getElementById('save-proxy')!.onclick = async () => {
      const val = (document.getElementById('proxy-input') as HTMLInputElement).value;
      await api('/settings/proxy', 'PUT', { proxyUrl: val });
      alert('已保存代理设置');
    };
  } else if (activeSettingsTab === 'vault') {
    body.innerHTML = `
      <div class="card" style="max-width:680px;">
        <div class="card-title">加密凭据（仅宿主代注入，不暴露给模块沙箱）</div>
        <div class="form-row">
          <input class="input" id="secret-key" placeholder="凭据名，如 openai_key" style="min-width:180px;" />
          <input class="input" id="secret-val" type="password" placeholder="凭据值" />
          <button type="button" class="btn primary" id="save-secret">保存</button>
        </div>
        <div>${
          secrets.items.length
            ? secrets.items
                .map((s) => `<div class="card-meta" style="padding:4px 0;">• ${esc(s.key)}（更新于 ${esc(s.updatedAt)}）</div>`)
                .join('')
            : '<p class="card-desc">暂无已存凭据。</p>'
        }</div>
      </div>
    `;
    document.getElementById('save-secret')!.onclick = async () => {
      const key = (document.getElementById('secret-key') as HTMLInputElement).value.trim();
      const value = (document.getElementById('secret-val') as HTMLInputElement).value;
      if (!key || !value) return;
      await api('/secrets', 'POST', { key, value });
      await renderSettingsPage();
    };
  } else {
    const modTab = moduleTabs.find((t) => t.key === activeSettingsTab);
    if (modTab) {
      const host = document.createElement('div');
      host.className = 'canvas-host';
      body.replaceChildren(host);
      unmountCanvas = await mountModuleCanvas(host, modTab.moduleId, modTab.view.entry, api);
    }
  }
}

async function navigate(route: string) {
  activeRoute = route;
  updateNavActive();
  if (route === 'modules') return renderModulesPage();
  if (route === 'tables') return renderTablesPage();
  if (route === 'settings') return renderSettingsPage();
  if (route.startsWith('module:')) {
    const [, moduleId, viewId] = route.split(':');
    const mod = modules.find((m) => m.id === moduleId && m.enabled);
    const view = mod?.views.find((v) => v.id === viewId);
    if (!mod || !view) return renderModulesPage();
    clearCanvas();
    const host = document.createElement('div');
    host.className = 'canvas-host';
    mainPane.replaceChildren(host);
    unmountCanvas = await mountModuleCanvas(host, mod.id, view.entry, api);
  }
}

document.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-nav]');
  if (btn?.dataset.nav) void navigate(btn.dataset.nav);
});

void refreshModules().then(() => {
  const firstApp = modules.find((m) => m.enabled && m.views.some((v) => v.slot === 'sidebar'));
  if (firstApp) {
    const v = firstApp.views.find((v) => v.slot === 'sidebar')!;
    return navigate(`module:${firstApp.id}:${v.id}`);
  }
  return navigate('modules');
});
