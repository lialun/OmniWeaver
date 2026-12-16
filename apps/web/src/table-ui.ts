import { escapeTaskText as esc, taskValue } from './task-presentation';
import { activeLanguage } from './i18n';
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
async function request<T>(
  path: string,
  method = 'GET',
  value?: unknown,
): Promise<T> {
  const r = await fetch('/api' + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-omniweaver-ui': '1' },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });
  const v = await r.json().catch(() => {
    throw Object.assign(
      new Error(
        tr(
          '服务返回的结果无法读取，请稍后重试。',
          'The service response could not be read. Try again later.',
        ),
      ),
      { responseInvalid: true },
    );
  });
  if (!r.ok) throw new Error(v.message ?? v.error);
  return v;
}
function unconfirmedWrite(failure: unknown) {
  return (
    failure instanceof TypeError ||
    (failure instanceof Error && 'responseInvalid' in failure)
  );
}
function unconfirmedSaveMessage() {
  return tr(
    '保存结果尚未确认，当前输入已保留。请核对已保存的数据后再重试。',
    'The save result is unconfirmed. Your input is retained; check saved data before retrying.',
  );
}

export async function openComponents() {
  const dialog = document.createElement('dialog');
  dialog.className = 'task-resource-dialog';
  dialog.setAttribute('aria-label', tr('组件能力', 'Component capabilities'));
  dialog.innerHTML = `<header><h2>${tr('组件能力', 'Component capabilities')}</h2><button type="button" data-close aria-label="${tr('关闭', 'Close')}">×</button></header><div data-components>${tr('加载中…', 'Loading…')}</div>`;
  document.body.append(dialog);
  dialog.showModal();
  dialog.addEventListener('close', () => dialog.remove());
  dialog
    .querySelector('[data-close]')!
    .addEventListener('click', () => dialog.close());
  const load = async () => {
    dialog.querySelector('[data-components]')!.textContent = tr(
      '加载中…',
      'Loading…',
    );
    try {
      const v = await request<{
        components: Array<{
          id: string;
          available: boolean;
          runtime: string[];
          authoring: string[];
          limits: string;
        }>;
      }>('/components');
      if (!dialog.isConnected) return;
      dialog.querySelector('[data-components]')!.innerHTML = v.components
        .map(
          (c) =>
            `<article class="task-data-record"><h3>${esc(c.id)} · ${c.available ? tr('已接入', 'Available') : tr('未接入', 'Unavailable')}</h3><p>${esc(c.limits)}</p><dl><dt>${tr('AI 管理工具', 'Authoring tools')}</dt><dd>${esc(c.authoring.join(', ') || '—')}</dd><dt>${tr('流水线能力', 'Runtime access')}</dt><dd>${esc(c.runtime.join(', ') || '—')}</dd></dl></article>`,
        )
        .join('');
    } catch (e) {
      const target = dialog.querySelector('[data-components]')!;
      target.innerHTML = `<p role="alert">${esc(e instanceof Error ? e.message : tr('暂时无法读取组件能力。', 'Component capabilities unavailable.'))}</p><button type="button" class="button secondary" data-component-retry>${tr('重试', 'Retry')}</button>`;
      target
        .querySelector('[data-component-retry]')!
        .addEventListener('click', () => void load());
    }
  };
  await load();
}
interface Table {
  id: string;
  title: string;
  description: string;
  schema: unknown;
  revision: number;
  publisherTaskId?: string;
}
export async function openTables(initialTableId?: string) {
  const dialog = document.createElement('dialog');
  dialog.className = 'task-resource-dialog';
  dialog.setAttribute('aria-label', tr('数据表', 'Data tables'));
  dialog.innerHTML = `<header><div><h2>${tr('数据表', 'Data tables')}</h2><p>${tr('独立于任务保存，可由 AI 创建并供流程读写、订阅变化。', 'Reusable structured tables, independent of task lifetime.')}</p></div><button type="button" data-close aria-label="${tr('关闭', 'Close')}">×</button></header>
    <div class="task-toolbar"><select data-table-select aria-label="${tr('选择数据表', 'Select table')}"></select><button type="button" class="button secondary" data-new>${tr('新建表', 'New table')}</button></div><p data-error role="status" class="task-error"></p><button type="button" class="button secondary" data-catalog-retry hidden>${tr('重新加载数据表', 'Reload tables')}</button>
    <details data-definition><summary>${tr('表结构与设置', 'Schema & settings')}</summary><form data-table-form><label>${tr('表标识', 'Table ID')}<input name="id" pattern="[a-z][a-z0-9_-]{0,63}" required maxlength="64"></label><label>${tr('名称', 'Name')}<input name="title" required maxlength="120"></label><label>${tr('说明', 'Description')}<input name="description" maxlength="2000"></label><label>JSON Schema<textarea class="task-code" name="schema" aria-label="JSON Schema" spellcheck="false" required></textarea></label><p class="task-muted">${tr('结构变更会校验所有已有记录；原始数据不会自动删除或转换。', 'Schema edits validate all existing rows and do not transform or delete them.')}</p><button class="button secondary" type="submit">${tr('保存表结构', 'Save schema')}</button></form></details>
    <div class="task-toolbar"><input type="search" data-query aria-label="${tr('搜索表记录', 'Search table rows')}" placeholder="${tr('搜索记录', 'Search rows')}"><button type="button" class="button secondary" data-search>${tr('查询', 'Search')}</button></div><p data-info role="status" tabindex="-1"></p><div data-rows tabindex="0" role="region" aria-label="${tr('数据表记录', 'Table rows')}"></div><nav data-pagination class="task-toolbar" aria-label="${tr('记录翻页', 'Row pages')}" hidden><button type="button" data-prev class="button secondary" hidden>${tr('上一页', 'Previous page')}</button><button type="button" data-next class="button secondary" hidden>${tr('下一页', 'Next page')}</button></nav><button type="button" data-row-retry class="button secondary" hidden>${tr('重新读取记录', 'Retry loading rows')}</button>
    <details><summary>${tr('写入或编辑记录', 'Write or edit a row')}</summary><form data-row-form><label>${tr('稳定记录标识', 'Stable row key')}<input name="key" required maxlength="200"></label><label>JSON<textarea class="task-code" name="value" aria-label="${tr('记录数据', 'Row data')}" spellcheck="false" required>{}</textarea></label><button class="button secondary" type="submit">${tr('保存记录', 'Save row')}</button></form></details>`;
  document.body.append(dialog);
  dialog.showModal();
  dialog.addEventListener('close', () => dialog.remove());
  const q = <T extends HTMLElement>(s: string) => dialog.querySelector<T>(s)!;
  const form = q<HTMLFormElement>('[data-table-form]'),
    rowForm = q<HTMLFormElement>('[data-row-form]'),
    select = q<HTMLSelectElement>('[data-table-select]');
  const field = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement;
  const publisher = document.createElement('select');
  publisher.name = 'publisher';
  const publisherLabel = document.createElement('label');
  publisherLabel.append(tr('发布工作流', 'Publishing workflow'), publisher);
  form.insertBefore(publisherLabel, form.querySelector('button'));
  let workflows: { id: string; name: string }[] = [];
  let workflowsLoaded = false;
  let tables: Table[] = [],
    revision: number | undefined,
    next: number | null = null,
    requestId = 0;
  let rowsLoading = false,
    rowsTableId = '',
    appliedQuery = '',
    pageOffset = 0,
    pageInfo = '';
  let previousOffsets: number[] = [];
  let catalogSelection = initialTableId ?? '';
  let selectedId = '',
    schemaBaseline = '',
    rowBaseline = '',
    busy = false,
    writePending = false,
    catalogLoading = true;
  const snapshot = (target: HTMLFormElement) =>
    JSON.stringify(
      [...target.elements]
        .filter(
          (
            element,
          ): element is
            HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement =>
            element instanceof HTMLInputElement ||
            element instanceof HTMLTextAreaElement ||
            element instanceof HTMLSelectElement,
        )
        .map((element) => [element.name, element.value]),
    );
  const dirty = () =>
    snapshot(form) !== schemaBaseline || snapshot(rowForm) !== rowBaseline;
  const setControls = () => {
    const locked = busy || catalogLoading;
    select.disabled = locked;
    q<HTMLButtonElement>('[data-new]').disabled = locked;
    q<HTMLInputElement>('[data-query]').disabled = locked || !selectedId;
    q<HTMLButtonElement>('[data-search]').disabled =
      locked || !selectedId || rowsLoading;
    for (const selector of ['[data-next]', '[data-prev]', '[data-row-retry]'])
      q<HTMLButtonElement>(selector).disabled = locked || rowsLoading;
    for (const button of dialog.querySelectorAll<HTMLButtonElement>(
      '[data-edit-row]',
    )) {
      button.hidden = Boolean(
        tables.find((table) => table.id === selectedId)?.publisherTaskId,
      );
      button.disabled = locked || rowsLoading;
    }
    for (const control of form.querySelectorAll<
      HTMLInputElement | HTMLButtonElement
    >('input, textarea, select, button'))
      control.disabled = locked;
    publisher.disabled = locked || !workflowsLoaded;
    for (const control of rowForm.querySelectorAll<
      HTMLInputElement | HTMLButtonElement
    >('input, textarea, button'))
      control.disabled = locked || !selectedId;
  };
  const error = (e: unknown) => {
    const note = q('[data-error]');
    note.textContent = e instanceof Error ? e.message : String(e);
    note.classList.toggle('task-error', Boolean(note.textContent));
  };
  const status = (text: string) => {
    q('[data-error]').classList.remove('task-error');
    q('[data-error]').textContent = text;
  };
  const savingFeedback = () => {
    status(tr('正在保存…', 'Saving…'));
    const note = q('[data-error]');
    note.tabIndex = -1;
    note.scrollIntoView({ block: 'nearest' });
    note.focus({ preventScroll: true });
  };
  const populate = (resetRow = false) => {
    if (resetRow) {
      rowForm.reset();
      rowBaseline = snapshot(rowForm);
    }
    if (selectedId !== select.value)
      q<HTMLInputElement>('[data-query]').value = '';
    selectedId = select.value;
    catalogSelection = selectedId;
    const t = tables.find((t) => t.id === select.value);
    revision = t?.revision;
    field('id').value = t?.id ?? '';
    field('id').readOnly = Boolean(t);
    field('title').value = t?.title ?? '';
    field('description').value = t?.description ?? '';
    publisher.replaceChildren(
      new Option(tr('普通数据表', 'Regular table'), ''),
    );
    for (const workflow of workflows)
      publisher.add(new Option(workflow.name, workflow.id));
    if (
      t?.publisherTaskId &&
      !workflows.some((workflow) => workflow.id === t.publisherTaskId)
    )
      publisher.add(new Option(t.publisherTaskId, t.publisherTaskId));
    publisher.value = t?.publisherTaskId ?? '';
    publisher.disabled = !workflowsLoaded;
    rowForm.closest('details')!.hidden = !t || Boolean(t.publisherTaskId);
    field('schema').value = JSON.stringify(
      t?.schema ?? {
        type: 'object',
        properties: {},
        additionalProperties: true,
      },
      null,
      2,
    );
    schemaBaseline = snapshot(form);
    setControls();
  };
  const renderOptions = () => {
    select.innerHTML =
      '<option value="">' +
      tr('选择数据表', 'Select table') +
      '</option>' +
      tables
        .map((t) => `<option value="${esc(t.id)}">${esc(t.title)}</option>`)
        .join('');
  };
  async function load(id = select.value) {
    const v = await request<{ items: Table[] }>('/tables');
    if (!dialog.isConnected) return;
    tables = v.items;
    renderOptions();
    select.value = tables.some((t) => t.id === id) ? id : '';
    catalogLoading = false;
    q('[data-catalog-retry]').hidden = true;
    populate(selectedId !== select.value);
    if (!selectedId)
      q('[data-info]').textContent = tables.length
        ? tr('选择数据表后查看记录。', 'Select a table to browse rows.')
        : tr(
            '还没有数据表，可点击“新建表”开始。',
            'No tables yet. Select New table to begin.',
          );
  }
  const syncPagination = () => {
    q('[data-prev]').hidden = previousOffsets.length === 0;
    q('[data-next]').hidden = next === null;
    q('[data-pagination]').hidden =
      previousOffsets.length === 0 && next === null;
  };
  async function search(
    offset = 0,
    query = q<HTMLInputElement>('[data-query]').value,
    previous: number[] = [],
    focusResult = false,
  ) {
    const id = select.value,
      serial = ++requestId;
    const keepRows = Boolean(id && id === rowsTableId);
    const info = q('[data-info]');
    const previousInfo = keepRows ? pageInfo : '';
    q('[data-row-retry]').hidden = true;
    if (!keepRows) {
      rowsTableId = '';
      appliedQuery = '';
      pageOffset = 0;
      pageInfo = '';
      next = null;
      previousOffsets = [];
      q('[data-rows]').replaceChildren();
      syncPagination();
    }
    if (!id) {
      rowsLoading = false;
      info.textContent = '';
      q('[data-rows]').removeAttribute('aria-busy');
      setControls();
      return;
    }
    rowsLoading = true;
    info.textContent = tr('正在读取记录…', 'Loading rows…');
    if (!busy) q('[data-error]').textContent = '';
    q('[data-rows]').setAttribute('aria-busy', 'true');
    if (focusResult) info.focus({ preventScroll: true });
    setControls();
    const params = new URLSearchParams({ query, offset: String(offset) });
    let loaded = false;
    try {
      const v = await request<{
        items: Array<{ key: string; value: unknown; version: string }>;
        nextOffset: number | null;
      }>('/tables/' + id + '/rows?' + params);
      if (serial !== requestId || !dialog.isConnected) return;
      rowsTableId = id;
      appliedQuery = query;
      pageOffset = offset;
      previousOffsets = previous;
      next = v.nextOffset;
      pageInfo = `${tr('记录', 'Rows')} ${v.items.length ? `${offset + 1}–${offset + v.items.length}` : '0'}${query ? ` · ${tr('搜索', 'Search')}: ${query}` : ''}`;
      info.textContent = pageInfo;
      q('[data-rows]').innerHTML =
        v.items
          .map(
            (r, i) =>
              `<details class="task-data-record task-table-record"><summary><span>${tr('记录', 'Record')} ${offset + i + 1}</span><code title="${esc(r.key)}">${esc(r.key)}</code></summary>${taskValue(r.value, 0, true)}<p class="task-muted">${tr('记录版本', 'Record version')} ${esc(r.version)}</p>${tables.some((table) => table.id === id && table.publisherTaskId) ? '' : `<button type="button" class="text-button" data-edit-row="${i}">${tr('编辑记录', 'Edit row')}</button>`}</details>`,
          )
          .join('') || tr('没有匹配的记录', 'No matching rows');
      syncPagination();
      for (const b of dialog.querySelectorAll<HTMLButtonElement>(
        '[data-edit-row]',
      ))
        b.onclick = () => {
          if (busy || rowsLoading) return;
          const r = v.items[Number(b.dataset.editRow)];
          (rowForm.elements.namedItem('key') as HTMLInputElement).value = r.key;
          (rowForm.elements.namedItem('value') as HTMLTextAreaElement).value =
            JSON.stringify(r.value, null, 2);
          rowBaseline = snapshot(rowForm);
          rowForm.closest('details')!.open = true;
          rowForm.scrollIntoView({ block: 'nearest' });
          (rowForm.elements.namedItem('key') as HTMLInputElement).focus();
        };
      loaded = true;
    } catch (e) {
      if (serial !== requestId || !dialog.isConnected) return;
      info.textContent = previousInfo;
      error(e);
      q('[data-row-retry]').hidden = false;
      q('[data-row-retry]').onclick = () =>
        void search(offset, query, previous, true);
    } finally {
      if (serial === requestId && dialog.isConnected) {
        rowsLoading = false;
        q('[data-rows]').removeAttribute('aria-busy');
        setControls();
        if (focusResult && document.activeElement === info) {
          if (loaded)
            (
              dialog.querySelector<HTMLElement>(
                '.task-table-record > summary',
              ) ?? q('[data-rows]')
            ).focus();
          else q('[data-row-retry]').focus();
        }
      }
    }
    return loaded;
  }
  const close = () => {
    if (
      writePending
        ? !window.confirm(
            tr(
              '保存请求仍在处理。关闭窗口不会撤销请求，结果请稍后重新打开查看。是否关闭？',
              'The save request is still being processed. Closing does not undo it; reopen later to check the result. Close now?',
            ),
          )
        : dirty() &&
          !window.confirm(
            tr(
              '关闭窗口会清除当前草稿，是否继续？',
              'Discard the current draft and close?',
            ),
          )
    )
      return;
    dialog.close();
  };
  q('[data-close]').onclick = close;
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  q('[data-new]').onclick = () => {
    if (
      dirty() &&
      !window.confirm(
        tr(
          '新建数据表会放弃当前未保存的更改，是否继续？',
          'Discard unsaved changes and create a new table?',
        ),
      )
    )
      return;
    select.value = '';
    populate(true);
    q<HTMLDetailsElement>('[data-definition]').open = true;
    void search();
  };
  select.onchange = () => {
    if (
      dirty() &&
      !window.confirm(
        tr(
          '切换数据表会放弃当前未保存的更改，是否继续？',
          'Discard unsaved changes and switch tables?',
        ),
      )
    ) {
      select.value = selectedId;
      return;
    }
    populate(true);
    void search();
  };
  q('[data-search]').onclick = () => void search();
  q('[data-query]').addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Enter') {
      event.preventDefault();
      void search();
    }
  });
  q('[data-next]').onclick = () => {
    if (!rowsLoading && next !== null)
      void search(next, appliedQuery, [...previousOffsets, pageOffset], true);
  };
  q('[data-prev]').onclick = () => {
    const offset = previousOffsets.at(-1);
    if (!rowsLoading && offset !== undefined)
      void search(offset, appliedQuery, previousOffsets.slice(0, -1), true);
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    if (busy || catalogLoading) return;
    busy = true;
    writePending = true;
    const button = form.querySelector<HTMLButtonElement>(
      'button[type=submit]',
    )!;
    button.textContent = tr('正在保存…', 'Saving…');
    setControls();
    savingFeedback();
    void (async () => {
      try {
        const v = await request<{ table: Table }>('/tables', 'POST', {
          definition: {
            id: field('id').value,
            title: field('title').value,
            description: field('description').value,
            schema: JSON.parse(field('schema').value),
            ...(publisher.value ? { publisherTaskId: publisher.value } : {}),
          },
          ...(revision === undefined ? {} : { revision }),
        });
        if (
          !v.table ||
          v.table.id !== field('id').value ||
          !Number.isInteger(v.table.revision) ||
          v.table.revision < 1 ||
          typeof v.table.title !== 'string' ||
          typeof v.table.description !== 'string' ||
          !v.table.schema ||
          typeof v.table.schema !== 'object'
        )
          throw new Error(
            tr(
              '保存结果尚未确认，当前输入已保留。请核对已保存的数据表后再重试。',
              'The save result is unconfirmed. Your input is retained; check the saved table before retrying.',
            ),
          );
        writePending = false;
        if (!dialog.isConnected) return;
        const changedTarget = selectedId !== v.table.id;
        if (tables.some((table) => table.id === v.table.id))
          tables = tables.map((table) =>
            table.id === v.table.id ? v.table : table,
          );
        else tables.push(v.table);
        renderOptions();
        select.value = v.table.id;
        populate(changedTarget);
        status(tr('表结构已保存', 'Schema saved'));
        const refreshed = await search(
          pageOffset,
          appliedQuery,
          previousOffsets,
        );
        if (!dialog.isConnected) return;
        if (refreshed) status(tr('表结构已保存', 'Schema saved'));
        else
          error(
            tr(
              '表结构已保存，但记录列表未能刷新。请重新读取记录。',
              'Schema saved, but rows could not refresh. Retry loading rows.',
            ),
          );
      } catch (e) {
        error(
          e instanceof SyntaxError
            ? tr(
                'JSON Schema 格式不正确，请检查后再保存。',
                'Check the JSON Schema syntax before saving.',
              )
            : unconfirmedWrite(e)
              ? unconfirmedSaveMessage()
              : e,
        );
      } finally {
        busy = false;
        writePending = false;
        button.textContent = tr('保存表结构', 'Save schema');
        setControls();
      }
    })();
  };
  rowForm.onsubmit = (e) => {
    e.preventDefault();
    if (busy || catalogLoading) return;
    const tableId = selectedId;
    busy = true;
    writePending = true;
    const button = rowForm.querySelector<HTMLButtonElement>(
      'button[type=submit]',
    )!;
    button.textContent = tr('正在保存…', 'Saving…');
    setControls();
    savingFeedback();
    void (async () => {
      try {
        if (!tableId)
          throw new Error(tr('请先选择数据表', 'Select a table first'));
        const key = (rowForm.elements.namedItem('key') as HTMLInputElement)
          .value;
        const saved = await request<{ row?: { key: string; version: string } }>(
          '/tables/' + tableId + '/rows',
          'PUT',
          {
            key,
            value: JSON.parse(
              (rowForm.elements.namedItem('value') as HTMLTextAreaElement)
                .value,
            ),
          },
        );
        if (
          !saved.row ||
          saved.row.key !== key ||
          typeof saved.row.version !== 'string' ||
          !saved.row.version
        )
          throw new Error(unconfirmedSaveMessage());
        writePending = false;
        if (!dialog.isConnected) return;
        rowBaseline = snapshot(rowForm);
        status(tr('记录已保存', 'Row saved'));
        const refreshed = await search(
          pageOffset,
          appliedQuery,
          previousOffsets,
        );
        if (!dialog.isConnected) return;
        if (refreshed) status(tr('记录已保存', 'Row saved'));
        else
          error(
            tr(
              '记录已保存，但记录列表未能刷新。请重新读取记录。',
              'Row saved, but rows could not refresh. Retry loading rows.',
            ),
          );
      } catch (e) {
        error(
          e instanceof SyntaxError
            ? tr(
                '记录 JSON 格式不正确，请检查后再保存。',
                'Check the row JSON syntax before saving.',
              )
            : unconfirmedWrite(e)
              ? unconfirmedSaveMessage()
              : e,
        );
      } finally {
        busy = false;
        writePending = false;
        button.textContent = tr('保存记录', 'Save row');
        setControls();
      }
    })();
  };
  rowBaseline = snapshot(rowForm);
  schemaBaseline = snapshot(form);
  setControls();
  status(tr('正在读取数据表…', 'Loading tables…'));
  const reloadCatalog = async () => {
    catalogLoading = true;
    setControls();
    status(tr('正在读取数据表…', 'Loading tables…'));
    try {
      await load(catalogSelection);
      error('');
    } catch (failure) {
      error(failure);
      q('[data-catalog-retry]').hidden = false;
    } finally {
      setControls();
    }
  };
  q('[data-catalog-retry]').onclick = () => void reloadCatalog();
  try {
    workflows = (await request<{ items: typeof workflows }>('/tasks')).items;
    workflowsLoaded = true;
  } catch {
    // Keep the current publisher when the workflow list is unavailable.
  }
  await reloadCatalog();
  if (initialTableId) await search();
}
