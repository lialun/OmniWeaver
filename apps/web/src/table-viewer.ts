import type { ApiClient } from './bridge';
import type { AppDetail } from './apps-view';
import { t } from './locale';

type TableColumn = {
  name: string;
  type: string;
  nullable: boolean;
  comment: string;
};

type TableBrowseResponse = {
  table: string;
  comment: string;
  primaryKey: string[];
  columns: TableColumn[];
  total: number;
  page: number;
  pageSize: number;
  rows: Array<Record<string, unknown>>;
  ownerApp: { id: string; name: string } | null;
};

const LONG_COL_NAME_RE = /(code|html|script|sql|prompt|body|content|template|markdown|json|config|payload|source|raw|spec|schema)/i;

const esc = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

function isCodeLikeColumn(col: TableColumn): boolean {
  const t = col.type.toLowerCase();
  return t === 'jsonb' || t === 'json' || t.endsWith('[]') || LONG_COL_NAME_RE.test(col.name);
}

function defaultColumnWidth(col: TableColumn): number {
  const t = col.type.toLowerCase();
  if (isCodeLikeColumn(col)) return 260;
  if (t === 'boolean' || t === 'smallint' || t === 'integer') return 104;
  if (t === 'bigint' || t === 'date' || t.startsWith('numeric') || t === 'real' || t === 'double precision') return 132;
  if (t.includes('timestamp')) return 174;
  if (col.name === 'id' || col.name.endsWith('_id') || col.name.endsWith('_key')) return 160;
  return 176;
}

function formatCellPreview(val: unknown): { text: string; isNull: boolean; isLong: boolean } {
  if (val === null || val === undefined) {
    return { text: 'NULL', isNull: true, isLong: false };
  }
  const raw = typeof val === 'object' ? JSON.stringify(val) : String(val);
  const hasNewline = raw.includes('\n');
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  const isLong = hasNewline || singleLine.length > 60;
  return {
    text: singleLine.length > 220 ? singleLine.slice(0, 220) + '…' : singleLine,
    isNull: false,
    isLong,
  };
}

function formatFullValue(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'object') {
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val);
    }
  }
  const str = String(val);
  // Pretty-print JSON strings cleanly when valid object/array JSON
  const trimmed = str.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return str;
    }
  }
  return str;
}

function isLongInspectorField(col: TableColumn, val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (isCodeLikeColumn(col)) return true;
  if (typeof val === 'object') return true;
  const s = String(val);
  return s.includes('\n') || s.length > 80;
}

function formatRowLabel(row: Record<string, unknown>, primaryKey: string[], rowIndex: number): string {
  if (primaryKey.length > 0) {
    const parts = primaryKey
      .map((pk) => row[pk])
      .filter((v) => v !== null && v !== undefined && String(v).trim() !== '')
      .map((v) => String(v));
    if (parts.length > 0) {
      const joined = parts.join(' / ');
      return joined.length > 48 ? joined.slice(0, 48) + '…' : joined;
    }
  }
  return t('table.rowIndex', { n: rowIndex + 1 });
}

export type TableViewerDeps = {
  api: ApiClient;
  container: HTMLElement;
  appId: string;
  tableName: string;
  dialogBackdrop: HTMLDivElement;
  dialogBody: HTMLDivElement;
  closeDialog: () => void;
  showToast: (text: string, isError?: boolean) => void;
  onBackToApps: (openDetailAppId?: string) => void;
  onSwitchTable: (appId: string, tableName: string) => void;
};

export async function mountTableViewer(deps: TableViewerDeps): Promise<() => void> {
  const { api, container, appId, tableName, dialogBackdrop, dialogBody, closeDialog, showToast, onBackToApps, onSwitchTable } =
    deps;

  let page = 1;
  let pageSize = 50;
  let searchQuery = '';
  let data: TableBrowseResponse | null = null;
  let selectedIndex = -1;
  let focusField: string | null = null;
  let colWidths: number[] = [];
  let inspectorWidth = 460;
  let wrapMap = new Map<string, boolean>();
  let searchTimer: number | undefined;
  let destroyed = false;

  container.innerHTML = `
    <div class="tv-shell">
      <div class="tv-toolbar">
        <div class="tv-toolbar-left">
          <button type="button" class="btn tv-back-btn" id="tv-back">${esc(t('table.back'))}</button>
          <div class="tv-crumb" id="tv-crumb">
            <span class="tv-crumb-app" id="tv-crumb-app">${esc(appId)}</span>
            <span class="tv-crumb-sep">/</span>
            <span class="tv-crumb-table" id="tv-crumb-table">${esc(tableName)}</span>
          </div>
          <select class="input tv-table-select" id="tv-table-select" hidden aria-label="${esc(t('table.switchTableAria'))}"></select>
        </div>
        <div class="tv-toolbar-right">
          <input type="search" class="input tv-search" id="tv-search" placeholder="${esc(t('table.searchPlaceholder'))}" autocomplete="off" />
          <button type="button" class="btn" id="tv-refresh">${esc(t('common.refresh'))}</button>
        </div>
      </div>
      <div class="tv-subbar" id="tv-subbar" hidden></div>
      <div class="tv-workspace" id="tv-workspace">
        <div class="tv-grid-wrap" id="tv-grid-wrap">
          <div class="tv-state-msg">${esc(t('common.loading'))}</div>
        </div>
        <div class="tv-split-resizer" id="tv-split-resizer" hidden></div>
        <aside class="tv-inspector" id="tv-inspector" hidden></aside>
      </div>
      <div class="tv-footer" id="tv-footer">
        <div class="tv-footer-left" id="tv-footer-info">${esc(t('common.loading'))}</div>
        <div class="tv-footer-right">
          <label class="tv-pagesize-label">${esc(t('table.perPagePrefix'))}
            <select class="input tv-pagesize" id="tv-pagesize">
              <option value="20">20</option>
              <option value="50" selected>50</option>
              <option value="100">100</option>
            </select>
            ${esc(t('table.perPageSuffix'))}
          </label>
          <div class="tv-pager">
            <button type="button" class="btn" id="tv-prev" disabled>${esc(t('common.prev'))}</button>
            <span class="tv-page-num" id="tv-page-num">1 / 1</span>
            <button type="button" class="btn" id="tv-next" disabled>${esc(t('common.next'))}</button>
          </div>
        </div>
      </div>
    </div>
  `;

  const backBtn = container.querySelector<HTMLButtonElement>('#tv-back')!;
  const crumbAppEl = container.querySelector<HTMLSpanElement>('#tv-crumb-app')!;
  const crumbTableEl = container.querySelector<HTMLSpanElement>('#tv-crumb-table')!;
  const tableSelect = container.querySelector<HTMLSelectElement>('#tv-table-select')!;
  const searchInput = container.querySelector<HTMLInputElement>('#tv-search')!;
  const refreshBtn = container.querySelector<HTMLButtonElement>('#tv-refresh')!;
  const subbarEl = container.querySelector<HTMLDivElement>('#tv-subbar')!;
  const gridWrap = container.querySelector<HTMLDivElement>('#tv-grid-wrap')!;
  const splitResizer = container.querySelector<HTMLDivElement>('#tv-split-resizer')!;
  const inspectorEl = container.querySelector<HTMLElement>('#tv-inspector')!;
  const footerInfo = container.querySelector<HTMLDivElement>('#tv-footer-info')!;
  const pageSizeSelect = container.querySelector<HTMLSelectElement>('#tv-pagesize')!;
  const prevBtn = container.querySelector<HTMLButtonElement>('#tv-prev')!;
  const nextBtn = container.querySelector<HTMLButtonElement>('#tv-next')!;
  const pageNumEl = container.querySelector<HTMLSpanElement>('#tv-page-num')!;

  async function copyText(text: string, label = t('common.copied')) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(label);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      showToast(label);
    }
  }

  function openCodeExpandModal(fieldName: string, comment: string, content: string) {
    let wrapped = wrapMap.get(fieldName) ?? false;
    dialogBody.classList.add('code-modal');
    const renderCodeModal = () => {
      dialogBody.innerHTML = `
        <div class="detail-head" style="margin-bottom:10px;">
          <div>
            <div class="detail-title-row">
              <h3 style="margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${esc(fieldName)}</h3>
              ${comment ? `<span class="tv-field-comment">${esc(comment)}</span>` : ''}
            </div>
          </div>
          <div style="display:flex;gap:6px;align-items:center;">
            <button type="button" class="btn" id="cm-wrap">${wrapped ? t('table.unwrap') : t('table.wrap')}</button>
            <button type="button" class="btn" id="cm-copy">${esc(t('common.copy'))}</button>
            <button type="button" class="icon-close-btn" id="cm-close" aria-label="${esc(t('common.close'))}">✕</button>
          </div>
        </div>
        <pre class="tv-code-pre expanded ${wrapped ? 'wrap' : ''}">${esc(content)}</pre>
      `;
      dialogBody.querySelector<HTMLButtonElement>('#cm-wrap')!.onclick = () => {
        wrapped = !wrapped;
        wrapMap.set(fieldName, wrapped);
        renderCodeModal();
      };
      dialogBody.querySelector<HTMLButtonElement>('#cm-copy')!.onclick = () =>
        void copyText(content, t('table.copiedField', { field: fieldName }));
      dialogBody.querySelector<HTMLButtonElement>('#cm-close')!.onclick = () => {
        dialogBody.classList.remove('code-modal');
        closeDialog();
      };
    };
    renderCodeModal();
    dialogBackdrop.hidden = false;
  }

  function closeInspector() {
    selectedIndex = -1;
    focusField = null;
    inspectorEl.hidden = true;
    splitResizer.hidden = true;
    inspectorEl.innerHTML = '';
    gridWrap.querySelectorAll('.tv-row.selected').forEach((tr) => tr.classList.remove('selected'));
  }

  function renderInspector() {
    if (!data || selectedIndex < 0 || selectedIndex >= data.rows.length) {
      closeInspector();
      return;
    }
    const row = data.rows[selectedIndex];
    const rowLabel = formatRowLabel(row, data.primaryKey, selectedIndex);

    const shortFields: Array<{ col: TableColumn; val: unknown }> = [];
    const longFields: Array<{ col: TableColumn; val: unknown; fullText: string }> = [];

    for (const col of data.columns) {
      const val = row[col.name];
      if (isLongInspectorField(col, val)) {
        longFields.push({ col, val, fullText: formatFullValue(val) });
      } else {
        shortFields.push({ col, val });
      }
    }

    const shortHtml = shortFields.length
      ? `<div class="tv-kv-list">
          ${shortFields
            .map(({ col, val }) => {
              const isNull = val === null || val === undefined;
              const isFocused = focusField === col.name;
              return `<div class="tv-kv-row ${isFocused ? 'focused' : ''}" data-insp-field="${esc(col.name)}">
                <div class="tv-kv-key">
                  <span class="tv-kv-name">${esc(col.name)}</span>
                  ${col.comment ? `<span class="tv-kv-comment">${esc(col.comment)}</span>` : ''}
                </div>
                <div class="tv-kv-val ${isNull ? 'tv-null' : ''}">${isNull ? 'NULL' : esc(String(val))}</div>
              </div>`;
            })
            .join('')}
        </div>`
      : '';

    const longHtml = longFields.length
      ? `<div class="tv-long-list">
          ${longFields
            .map(({ col, fullText }) => {
              const wrapped = wrapMap.get(col.name) ?? false;
              const isFocused = focusField === col.name;
              const lineCount = fullText ? fullText.split('\n').length : 0;
              return `<section class="tv-code-block ${isFocused ? 'focused' : ''}" data-insp-field="${esc(col.name)}">
                <div class="tv-code-head">
                  <div class="tv-code-title">
                    <span class="tv-kv-name">${esc(col.name)}</span>
                    ${col.comment ? `<span class="tv-field-comment">${esc(col.comment)}</span>` : ''}
                    ${lineCount > 1 ? `<span class="tv-line-count">${esc(t('table.lineCount', { n: lineCount }))}</span>` : ''}
                  </div>
                  <div class="tv-code-tools">
                    <button type="button" class="tv-mini-btn" data-toggle-wrap="${esc(col.name)}">${wrapped ? t('table.unwrap') : t('table.wrap')}</button>
                    <button type="button" class="tv-mini-btn" data-expand-field="${esc(col.name)}">${esc(t('table.expand'))}</button>
                    <button type="button" class="tv-mini-btn" data-copy-field="${esc(col.name)}">${esc(t('common.copy'))}</button>
                  </div>
                </div>
                <pre class="tv-code-pre ${wrapped ? 'wrap' : ''}">${esc(fullText)}</pre>
              </section>`;
            })
            .join('')}
        </div>`
      : '';

    inspectorEl.style.width = `${inspectorWidth}px`;
    inspectorEl.hidden = false;
    splitResizer.hidden = false;
    inspectorEl.innerHTML = `
      <div class="tv-insp-head">
        <div class="tv-insp-title-wrap">
          <div class="tv-insp-title" title="${esc(rowLabel)}">${esc(rowLabel)}</div>
          <div class="tv-insp-pos">${esc(t('table.inspPos', { pos: (page - 1) * pageSize + selectedIndex + 1, total: data.total }))}</div>
        </div>
        <div class="tv-insp-actions">
          <button type="button" class="tv-mini-btn" id="insp-prev" ${selectedIndex <= 0 ? 'disabled' : ''} title="${esc(t('table.prevRow'))}">↑</button>
          <button type="button" class="tv-mini-btn" id="insp-next" ${selectedIndex >= data.rows.length - 1 ? 'disabled' : ''} title="${esc(t('table.nextRow'))}">↓</button>
          <button type="button" class="tv-mini-btn" id="insp-copy-row">${esc(t('table.copyJson'))}</button>
          <button type="button" class="icon-close-btn" id="insp-close" aria-label="${esc(t('common.close'))}">✕</button>
        </div>
      </div>
      <div class="tv-insp-body" id="tv-insp-body">
        ${shortHtml}
        ${longHtml}
      </div>
    `;

    inspectorEl.querySelector<HTMLButtonElement>('#insp-close')!.onclick = closeInspector;
    inspectorEl.querySelector<HTMLButtonElement>('#insp-prev')!.onclick = () => selectRow(selectedIndex - 1, focusField);
    inspectorEl.querySelector<HTMLButtonElement>('#insp-next')!.onclick = () => selectRow(selectedIndex + 1, focusField);
    inspectorEl.querySelector<HTMLButtonElement>('#insp-copy-row')!.onclick = () =>
      void copyText(JSON.stringify(row, null, 2), t('table.copiedRowJson'));

    inspectorEl.querySelectorAll<HTMLButtonElement>('[data-toggle-wrap]').forEach((btn) => {
      btn.onclick = () => {
        const f = btn.dataset.toggleWrap!;
        wrapMap.set(f, !(wrapMap.get(f) ?? false));
        renderInspector();
      };
    });
    inspectorEl.querySelectorAll<HTMLButtonElement>('[data-copy-field]').forEach((btn) => {
      btn.onclick = () => {
        const f = btn.dataset.copyField!;
        const found = longFields.find((x) => x.col.name === f);
        if (found) void copyText(found.fullText, t('table.copiedField', { field: f }));
      };
    });
    inspectorEl.querySelectorAll<HTMLButtonElement>('[data-expand-field]').forEach((btn) => {
      btn.onclick = () => {
        const f = btn.dataset.expandField!;
        const found = longFields.find((x) => x.col.name === f);
        if (found) openCodeExpandModal(f, found.col.comment, found.fullText);
      };
    });

    if (focusField) {
      const target = inspectorEl.querySelector<HTMLElement>(`[data-insp-field="${CSS.escape(focusField)}"]`);
      if (target) {
        target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }
  }

  function selectRow(idx: number, field: string | null = null) {
    if (!data || idx < 0 || idx >= data.rows.length) return;
    selectedIndex = idx;
    focusField = field;
    gridWrap.querySelectorAll<HTMLTableRowElement>('.tv-row').forEach((tr) => {
      const isSel = Number(tr.dataset.rowIdx) === idx;
      tr.classList.toggle('selected', isSel);
      if (isSel) tr.scrollIntoView({ block: 'nearest' });
    });
    renderInspector();
  }

  function bindColumnResize() {
    const colEls = gridWrap.querySelectorAll<HTMLTableColElement>('colgroup col');
    gridWrap.querySelectorAll<HTMLSpanElement>('.tv-col-resizer').forEach((handle) => {
      handle.onmousedown = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const colIdx = Number(handle.dataset.colIdx);
        const startX = ev.clientX;
        const startW = colWidths[colIdx] ?? 160;
        document.body.style.cursor = 'col-resize';
        const onMove = (m: MouseEvent) => {
          const nextW = Math.min(720, Math.max(72, startW + (m.clientX - startX)));
          colWidths[colIdx] = nextW;
          const colEl = colEls[colIdx];
          if (colEl) colEl.style.width = `${nextW}px`;
        };
        const onUp = () => {
          document.body.style.cursor = '';
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      };
    });
  }

  function renderGrid() {
    if (!data) return;
    if (colWidths.length !== data.columns.length) {
      colWidths = data.columns.map(defaultColumnWidth);
    }

    const totalPages = Math.max(1, Math.ceil(data.total / pageSize));
    footerInfo.textContent = searchQuery.trim()
      ? t('table.filteredSummary', { n: data.total })
      : t('table.totalSummary', { n: data.total });
    pageNumEl.textContent = `${page} / ${totalPages}`;
    prevBtn.disabled = page <= 1;
    nextBtn.disabled = page >= totalPages;

    if (data.rows.length === 0) {
      gridWrap.innerHTML = `<div class="tv-state-msg">${esc(t('table.empty'))}</div>`;
      closeInspector();
      return;
    }

    const colgroupHtml = `<colgroup>${colWidths.map((w) => `<col style="width:${w}px;" />`).join('')}</colgroup>`;
    const theadHtml = `<thead><tr>${data.columns
      .map(
        (col, idx) =>
          `<th title="${esc(col.comment ? `${col.name} (${col.type}) — ${col.comment}` : `${col.name} (${col.type})`)}">
            <span class="tv-th-text">${esc(col.name)}</span>
            <span class="tv-col-resizer" data-col-idx="${idx}"></span>
          </th>`,
      )
      .join('')}</tr></thead>`;

    const tbodyHtml = `<tbody>${data.rows
      .map((row, rIdx) => {
        const isSel = rIdx === selectedIndex;
        const cells = data!.columns
          .map((col) => {
            const p = formatCellPreview(row[col.name]);
            const codeLike = !p.isNull && (isCodeLikeColumn(col) || p.isLong);
            return `<td class="${p.isNull ? 'tv-null' : ''} ${codeLike ? 'tv-cell-code' : ''}" data-col-name="${esc(col.name)}">${esc(p.text)}</td>`;
          })
          .join('');
        return `<tr class="tv-row ${isSel ? 'selected' : ''}" data-row-idx="${rIdx}">${cells}</tr>`;
      })
      .join('')}</tbody>`;

    gridWrap.innerHTML = `<table class="tv-grid">${colgroupHtml}${theadHtml}${tbodyHtml}</table>`;
    bindColumnResize();

    gridWrap.querySelectorAll<HTMLTableRowElement>('.tv-row').forEach((tr) => {
      tr.onclick = (ev) => {
        const td = (ev.target as HTMLElement).closest<HTMLTableCellElement>('td');
        const colName = td?.dataset.colName ?? null;
        selectRow(Number(tr.dataset.rowIdx), colName);
      };
    });

    if (selectedIndex >= data.rows.length) {
      closeInspector();
    } else if (selectedIndex >= 0) {
      renderInspector();
    }
  }

  async function loadRows() {
    gridWrap.innerHTML = `<div class="tv-state-msg">${esc(t('common.loading'))}</div>`;
    try {
      const qs = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
      });
      if (searchQuery.trim()) qs.set('q', searchQuery.trim());
      const res = await api<TableBrowseResponse>(`/db/tables/${encodeURIComponent(tableName)}/rows?${qs.toString()}`);
      if (destroyed) return;
      data = res;
      if (res.comment) {
        subbarEl.textContent = `${res.comment} (app_data.${res.table})`;
        subbarEl.hidden = false;
      } else {
        subbarEl.hidden = true;
      }
      if (res.ownerApp) {
        crumbAppEl.textContent = res.ownerApp.name;
      }
      selectedIndex = -1;
      focusField = null;
      closeInspector();
      renderGrid();
    } catch (err) {
      if (destroyed) return;
      const msg = err instanceof Error ? err.message : String(err);
      gridWrap.innerHTML = `<div class="tv-state-msg err">${esc(t('common.loadFailed'))}${esc(msg)}</div>`;
      showToast(msg, true);
    }
  }

  // Resizable split divider between Grid and Inspector
  splitResizer.onmousedown = (ev) => {
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = inspectorWidth;
    document.body.style.cursor = 'col-resize';
    const onMove = (m: MouseEvent) => {
      inspectorWidth = Math.min(760, Math.max(320, startW - (m.clientX - startX)));
      inspectorEl.style.width = `${inspectorWidth}px`;
    };
    const onUp = () => {
      document.body.style.cursor = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // Keyboard navigation (↑ / ↓ switch selected row, Esc closes modal/inspector)
  const onKeyDown = (ev: KeyboardEvent) => {
    const tag = (ev.target as HTMLElement | null)?.tagName;
    if (ev.key === 'Escape') {
      if (!dialogBackdrop.hidden) {
        dialogBody.classList.remove('code-modal');
        closeDialog();
      } else if (!inspectorEl.hidden) {
        closeInspector();
      }
      return;
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !dialogBackdrop.hidden) return;
    if (!data || data.rows.length === 0) return;
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      const next = selectedIndex < 0 ? 0 : Math.min(data.rows.length - 1, selectedIndex + 1);
      selectRow(next, focusField);
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      const prev = selectedIndex <= 0 ? 0 : selectedIndex - 1;
      selectRow(prev, focusField);
    }
  };
  window.addEventListener('keydown', onKeyDown);

  backBtn.onclick = () => onBackToApps(appId);
  crumbAppEl.onclick = () => onBackToApps(appId);
  crumbAppEl.title = t('table.backToAppDetail');
  refreshBtn.onclick = () => void loadRows();

  searchInput.oninput = () => {
    if (searchTimer) window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      searchQuery = searchInput.value;
      page = 1;
      void loadRows();
    }, 240);
  };

  pageSizeSelect.onchange = () => {
    pageSize = Number(pageSizeSelect.value) || 50;
    page = 1;
    void loadRows();
  };
  prevBtn.onclick = () => {
    if (page > 1) {
      page -= 1;
      void loadRows();
    }
  };
  nextBtn.onclick = () => {
    if (data && page < Math.ceil(data.total / pageSize)) {
      page += 1;
      void loadRows();
    }
  };

  // Load sibling tables of this app for instant Navicat-like table switching
  const loadAppContext = api<AppDetail>(`/apps/${encodeURIComponent(appId)}/detail`)
    .then((detail) => {
      if (destroyed) return;
      crumbAppEl.textContent = detail.app.name;
      if (detail.tables.length > 1) {
        tableSelect.innerHTML = detail.tables
          .map(
            (t) =>
              `<option value="${esc(t.table)}" ${t.table === tableName ? 'selected' : ''}>${esc(t.datasetTitle || t.comment ? `${t.datasetTitle || t.comment} (${t.table})` : t.table)}</option>`,
          )
          .join('');
        tableSelect.hidden = false;
        crumbTableEl.hidden = true;
        tableSelect.onchange = () => {
          if (tableSelect.value && tableSelect.value !== tableName) {
            onSwitchTable(appId, tableSelect.value);
          }
        };
      }
    })
    .catch(() => {
      // keep fallback breadcrumb when app detail unavailable
    });

  await Promise.all([loadRows(), loadAppContext]);

  return () => {
    destroyed = true;
    if (searchTimer) window.clearTimeout(searchTimer);
    window.removeEventListener('keydown', onKeyDown);
    dialogBody.classList.remove('code-modal');
  };
}
