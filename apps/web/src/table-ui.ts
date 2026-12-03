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
  const v = await r.json();
  if (!r.ok) throw new Error(v.message ?? v.error);
  return v;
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
    <div class="task-toolbar"><input type="search" data-query aria-label="${tr('搜索表记录', 'Search table rows')}" placeholder="${tr('搜索记录', 'Search rows')}"><button type="button" class="button secondary" data-search>${tr('查询', 'Search')}</button></div><p data-info role="status"></p><div data-rows tabindex="0" role="region" aria-label="${tr('数据表记录', 'Table rows')}"></div><button type="button" data-next class="text-button" hidden>${tr('下一页', 'Next page')}</button>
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
  let catalogSelection = initialTableId ?? '';
  let selectedId = '',
    schemaBaseline = '',
    rowBaseline = '',
    busy = false,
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
    q<HTMLButtonElement>('[data-search]').disabled = locked || !selectedId;
    q<HTMLButtonElement>('[data-next]').disabled = locked;
    for (const button of dialog.querySelectorAll<HTMLButtonElement>(
      '[data-edit-row]',
    ))
      button.disabled = locked;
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
  const populate = (resetRow = false) => {
    if (resetRow) {
      rowForm.reset();
      rowBaseline = snapshot(rowForm);
    }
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
  async function load(id = select.value) {
    const v = await request<{ items: Table[] }>('/tables');
    if (!dialog.isConnected) return;
    tables = v.items;
    select.innerHTML =
      '<option value="">' +
      tr('选择数据表', 'Select table') +
      '</option>' +
      tables
        .map((t) => `<option value="${esc(t.id)}">${esc(t.title)}</option>`)
        .join('');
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
  async function search(offset = 0) {
    const id = select.value,
      serial = ++requestId;
    next = null;
    q('[data-next]').hidden = true;
    if (!id) {
      q('[data-rows]').innerHTML = '';
      q('[data-info]').textContent = '';
      q('[data-rows]').removeAttribute('aria-busy');
      return;
    }
    q('[data-info]').textContent = tr('正在读取记录…', 'Loading rows…');
    q('[data-error]').textContent = '';
    q('[data-rows]').replaceChildren();
    q('[data-rows]').setAttribute('aria-busy', 'true');
    const params = new URLSearchParams({
      query: q<HTMLInputElement>('[data-query]').value,
      offset: String(offset),
    });
    try {
      const v = await request<{
        items: Array<{ key: string; value: unknown; version: string }>;
        nextOffset: number | null;
      }>('/tables/' + id + '/rows?' + params);
      if (serial !== requestId || !dialog.isConnected) return;
      next = v.nextOffset;
      q('[data-info]').textContent =
        `${tr('本页记录', 'Rows on this page')}: ${v.items.length}`;
      q('[data-rows]').innerHTML =
        v.items
          .map(
            (r, i) =>
              `<details class="task-data-record task-table-record"><summary><span>${tr('记录', 'Record')} ${offset + i + 1}</span><code title="${esc(r.key)}">${esc(r.key)}</code></summary>${taskValue(r.value, 0, true)}<p class="task-muted">${tr('记录版本', 'Record version')} ${esc(r.version)}</p>${tables.some((table) => table.id === id && table.publisherTaskId) ? '' : `<button type="button" class="text-button" data-edit-row="${i}">${tr('编辑记录', 'Edit row')}</button>`}</details>`,
          )
          .join('') || tr('没有匹配的记录', 'No matching rows');
      q('[data-next]').hidden = next === null;
      for (const b of dialog.querySelectorAll<HTMLButtonElement>(
        '[data-edit-row]',
      ))
        b.onclick = () => {
          if (busy) return;
          const r = v.items[Number(b.dataset.editRow)];
          (rowForm.elements.namedItem('key') as HTMLInputElement).value = r.key;
          (rowForm.elements.namedItem('value') as HTMLTextAreaElement).value =
            JSON.stringify(r.value, null, 2);
          rowBaseline = snapshot(rowForm);
          rowForm.closest('details')!.open = true;
          rowForm.scrollIntoView({ block: 'nearest' });
        };
    } catch (e) {
      if (serial === requestId) error(e);
    } finally {
      if (serial === requestId) q('[data-rows]').removeAttribute('aria-busy');
    }
  }
  const close = () => {
    if (
      !busy &&
      dirty() &&
      !window.confirm(
        tr(
          '关闭窗口会放弃未保存的更改，是否继续？',
          'Discard unsaved changes and close?',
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
  q('[data-next]').onclick = () => void search(next ?? 0);
  form.onsubmit = (e) => {
    e.preventDefault();
    if (busy || catalogLoading) return;
    busy = true;
    const button = form.querySelector<HTMLButtonElement>(
      'button[type=submit]',
    )!;
    button.textContent = tr('正在保存…', 'Saving…');
    setControls();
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
        catalogSelection = v.table.id;
        status(tr('表结构已保存', 'Schema saved'));
        try {
          await load(v.table.id);
        } catch {
          catalogLoading = true;
          q('[data-catalog-retry]').hidden = false;
          error(
            tr(
              '表结构已保存，但列表未能刷新。请重新加载数据表。',
              'Schema saved, but the list could not refresh. Reload tables.',
            ),
          );
        }
        if (!catalogLoading) {
          await search();
          if (!q('[data-error]').textContent)
            status(tr('表结构已保存', 'Schema saved'));
        }
      } catch (e) {
        error(
          e instanceof SyntaxError
            ? tr(
                'JSON Schema 格式不正确，请检查后再保存。',
                'Check the JSON Schema syntax before saving.',
              )
            : e,
        );
      } finally {
        busy = false;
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
    const button = rowForm.querySelector<HTMLButtonElement>(
      'button[type=submit]',
    )!;
    button.textContent = tr('正在保存…', 'Saving…');
    setControls();
    void (async () => {
      try {
        if (!tableId)
          throw new Error(tr('请先选择数据表', 'Select a table first'));
        await request('/tables/' + tableId + '/rows', 'PUT', {
          key: (rowForm.elements.namedItem('key') as HTMLInputElement).value,
          value: JSON.parse(
            (rowForm.elements.namedItem('value') as HTMLTextAreaElement).value,
          ),
        });
        rowBaseline = snapshot(rowForm);
        await search();
        if (!q('[data-error]').textContent)
          status(tr('记录已保存', 'Row saved'));
      } catch (e) {
        error(
          e instanceof SyntaxError
            ? tr(
                '记录 JSON 格式不正确，请检查后再保存。',
                'Check the row JSON syntax before saving.',
              )
            : e,
        );
      } finally {
        busy = false;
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
