import { pageDocument } from './page-document';
import { createClientId } from './client-id';
import { activeLanguage } from './i18n';
import './topic-service-actions.css';

export interface ServiceAction {
  name: string;
  release: string;
  /** Set only on host-rendered buttons, never taken from a custom document. */
  operation?: true;
}
export type OperationEntry = ServiceAction & {
  title: string;
  englishTitle?: string;
  target: 'workspace' | 'source';
  when?: 'always' | 'failed' | 'succeeded' | 'neverRun';
};
interface Field {
  items?: Field;
  required?: string[];
  minItems?: number;
  maxItems?: number;
  oneOf?: unknown;
  anyOf?: unknown;
  allOf?: unknown;
  additionalProperties?: boolean | Field;
  minProperties?: number;
  properties?: Record<string, Field>;
  type?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}
interface Contract extends ServiceAction {
  target?: 'source' | 'workspace';
  taskId: string;
  title: string;
  description: string;
  inputSchema: { properties?: Record<string, Field>; required?: string[] };
  outputSchema?: Field;
  resultPage?: { html: string; css?: string };
}
interface Receipt {
  release?: string;
  status: string;
  errorCode: string | null;
  itemFailures: number;
  output?: unknown;
  runId: string;
}
type Api = <T>(
  path: string,
  method?: string,
  data?: unknown,
  signal?: AbortSignal,
) => Promise<T>;
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}
function fieldControl(schema: Field, required: boolean) {
  const choices =
    schema.enum ?? (schema.type === 'boolean' ? [true, false] : undefined);
  const numeric = schema.type === 'number' || schema.type === 'integer';
  const json = !['string', 'boolean', 'number', 'integer'].includes(
    schema.type ?? '',
  );
  const control = choices
    ? node('select')
    : json || Number(schema.maxLength) > 250
      ? node('textarea')
      : node('input');
  if (control instanceof HTMLSelectElement) {
    control.add(new Option(tr('请选择', 'Choose'), ''));
    choices?.forEach((value, i) =>
      control.add(
        new Option(
          typeof value === 'boolean'
            ? value
              ? tr('是', 'Yes')
              : tr('否', 'No')
            : String(value),
          String(i),
        ),
      ),
    );
  } else if (numeric && control instanceof HTMLInputElement) {
    control.type = 'number';
    control.step = schema.type === 'integer' ? '1' : 'any';
    if (schema.minimum !== undefined) control.min = String(schema.minimum);
    if (schema.maximum !== undefined) control.max = String(schema.maximum);
  } else {
    if (schema.maxLength !== undefined) control.maxLength = schema.maxLength;
    if (schema.minLength !== undefined) control.minLength = schema.minLength;
    if (json) control.placeholder = tr('填写 JSON 值', 'Enter a JSON value');
  }
  control.required = required;
  return {
    control,
    read: () => {
      if (!control.value) return undefined;
      if (choices) return choices[Number(control.value)];
      if (numeric) return Number(control.value);
      if (json) return JSON.parse(control.value);
      return control.value;
    },
  };
}
// Render only declared object fields and homogeneous lists. The server still
// validates the entire submitted value against the pinned workflow schema.
class FormError extends Error {}

function inputFields(parent: HTMLElement, schema: Field, omit?: string) {
  const entries = Object.entries(schema.properties ?? {})
    .filter(([key]) => key !== omit)
    .map(
      ([key, field]) =>
        [
          key,
          inputField(
            parent,
            field.title || key,
            field,
            schema.required?.includes(key) ?? false,
          ),
        ] as const,
    );
  return () => {
    const input: Record<string, unknown> = Object.create(null);
    for (const [key, field] of entries) {
      const value = field.read();
      if (value !== undefined) input[key] = value;
    }
    return input;
  };
}

interface FormField {
  label: Text;
  read: () => unknown;
}

function inputField(
  parent: HTMLElement,
  title: string,
  schema: Field,
  required: boolean,
): FormField {
  const simple =
    !schema.enum && !schema.oneOf && !schema.anyOf && !schema.allOf;
  const object =
    simple &&
    schema.type === 'object' &&
    typeof schema.additionalProperties !== 'object' &&
    Object.keys(schema.properties ?? {}).length > 0 &&
    (schema.minProperties ?? 0) <=
      Object.keys(schema.properties ?? {}).length &&
    schema.required?.every((key) => Object.hasOwn(schema.properties!, key)) !==
      false;
  const list =
    simple && schema.type === 'array' && typeof schema.items === 'object';
  const label = document.createTextNode(title);
  const container = node(object || list ? 'fieldset' : 'label');
  parent.append(container);
  const heading =
    container instanceof HTMLFieldSetElement ? node('legend') : container;
  if (heading !== container) {
    container.className = 'service-group';
    container.append(heading);
  }
  heading.append(label, required ? ' *' : '');
  if (schema.description) container.append(node('small', schema.description));
  // An omitted group is distinct from a deliberately empty object or list.
  // Keep edits in the form when unchecked, out of validation and submission.
  let group = container;
  if ((object || list) && !required) {
    const toggle = node('input');
    toggle.type = 'checkbox';
    const include = node('label');
    include.className = 'service-include';
    include.append(toggle, tr('填写', 'Include ') + title);
    const body = node('fieldset');
    body.hidden = body.disabled = true;
    toggle.onchange = () => {
      body.hidden = body.disabled = !toggle.checked;
    };
    container.append(include, body);
    group = body;
  }
  const omitted = () => group instanceof HTMLFieldSetElement && group.disabled;
  if (object) {
    const read = inputFields(group, schema);
    return { label, read: () => (omitted() ? undefined : read()) };
  }
  if (list) {
    const rows: {
      root: HTMLElement;
      field: FormField;
      remove: HTMLButtonElement;
    }[] = [];
    const add = node('button', tr('添加一项 · ', 'Add item · ') + title);
    add.type = 'button';
    add.className = 'button secondary';
    group.append(add);
    const sync = () => {
      rows.forEach(({ field, remove }, index) => {
        field.label.data = (schema.items?.title || title) + ' ' + (index + 1);
        remove.setAttribute(
          'aria-label',
          tr(
            '删除第 ' + (index + 1) + ' 项 · ',
            'Remove item ' + (index + 1) + ' · ',
          ) + title,
        );
      });
      add.disabled = rows.length >= (schema.maxItems ?? Infinity);
    };
    sync();
    add.onclick = () => {
      const root = node('div');
      root.className = 'service-row';
      const field = inputField(root, title, schema.items!, true);
      const remove = node('button', tr('删除此项', 'Remove item'));
      remove.type = 'button';
      remove.className = 'text-button';
      root.append(remove);
      const row = { root, field, remove };
      rows.push(row);
      add.before(root);
      sync();
      root.querySelector<HTMLElement>('input,select,textarea,button')?.focus();
      remove.onclick = () => {
        rows.splice(rows.indexOf(row), 1);
        root.remove();
        sync();
        add.focus();
      };
    };
    return {
      label,
      read: () => {
        if (omitted()) return undefined;
        const min = schema.minItems ?? 0;
        if (rows.length < min) {
          add.focus();
          throw new FormError(
            title +
              tr(
                '至少需要 ' + min + ' 项。',
                ' requires at least ' + min + ' items.',
              ),
          );
        }
        return rows.map((row) => row.field.read());
      },
    };
  }
  const field = fieldControl(schema, required);
  container.append(field.control);
  return {
    label,
    read: () => {
      try {
        return field.read();
      } catch {
        field.control.focus();
        throw new FormError(tr('请检查输入格式。', 'Check the input format.'));
      }
    },
  };
}

function display(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

// Output is already authorized for this receipt. Derive the table only from
// its own schema, without another query, new grants or executable markup.
function resultValue(value: unknown, schema?: Field) {
  const columns = Object.entries(schema?.items?.properties ?? {});
  if (
    !Array.isArray(value) ||
    !columns.length ||
    columns.length > 24 ||
    !value.every((row) => row && typeof row === 'object' && !Array.isArray(row))
  )
    return node('dd', display(value));
  const body = node('dd');
  if (!value.length) {
    body.textContent = tr('没有匹配的记录', 'No matching records');
    return body;
  }
  const title = schema?.title || tr('结果明细', 'Result details');
  const viewport = node('div');
  viewport.className = 'service-table';
  viewport.tabIndex = 0;
  viewport.setAttribute('role', 'region');
  viewport.setAttribute('aria-label', title);
  const table = node('table');
  table.setAttribute('aria-label', title);
  const head = table.createTHead().insertRow();
  const keys = new Set(columns.map(([key]) => key));
  const extras = value.some((row) =>
    Object.keys(row).some((key) => !keys.has(key)),
  );
  const labels = columns.map(([key, field]) => field?.title || key);
  if (extras) labels.push(tr('其他字段', 'Other fields'));
  for (const text of labels) {
    const cell = node('th', text);
    cell.scope = 'col';
    head.append(cell);
  }
  const rows = table.createTBody();
  const controls = node('div');
  controls.className = 'service-pager';
  const previous = node('button', tr('上一页', 'Previous'));
  const next = node('button', tr('下一页', 'Next'));
  const range = node('span');
  range.setAttribute('role', 'status');
  const size = 20;
  const show = (start: number) => {
    const end = Math.min(value.length, start + size);
    rows.replaceChildren();
    for (const row of value.slice(start, end)) {
      const line = rows.insertRow();
      for (const [key] of columns)
        line.insertCell().textContent = Object.hasOwn(row, key)
          ? display(row[key])
          : '—';
      if (extras) {
        const other = Object.entries(row).filter(([key]) => !keys.has(key));
        line.insertCell().textContent = other.length
          ? display(Object.fromEntries(other))
          : '—';
      }
    }
    range.textContent = start + 1 + '–' + end + ' / ' + value.length;
    previous.disabled = start === 0;
    next.disabled = end === value.length;
    previous.onclick = () => show(start - size);
    next.onclick = () => show(end);
    viewport.scrollTop = 0;
  };
  for (const button of [previous, next]) {
    button.type = 'button';
    button.className = 'text-button';
  }
  if (value.length > size) controls.append(previous, range, next);
  else controls.append(range);
  viewport.append(table);
  body.append(viewport, controls);
  show(0);
  return body;
}

// The custom document supplies only the name of an explicitly bound action.
// Inputs, submit controls and responses live in a separate host-owned dialog.
export function bindServiceActions(
  doc: Document | HTMLElement,
  actions: ServiceAction[],
  api: Api,
  source?: { id: string; name: string },
) {
  let dismiss: (() => void) | undefined;
  const click = (event: MouseEvent) => {
    const target = event.target as Element | null;
    const button = target?.closest?.<HTMLButtonElement>(
      'button[data-topic-service]',
    );
    if (!button || button.disabled || dismiss) return;
    const action = actions.find((a) => a.name === button.dataset.topicService);
    if (!action) return;
    if (action.operation) {
      if (
        !(doc instanceof HTMLElement) ||
        !/^[a-z][a-z0-9_]{0,63}$/.test(action.name)
      )
        return;
    } else if (!/^biz_[a-z][a-z0-9_]{0,58}$/.test(action.name)) return;
    event.preventDefault();
    const path =
      (action.operation ? '/applications/operations/' : '/services/') +
      action.name;
    const abort = new AbortController();
    const dialog = node('dialog');
    dialog.className = 'compact-dialog topic-service';
    const title = node('h2', tr('正在读取操作…', 'Loading action…'));
    title.id = 'topic-service-' + createClientId();
    dialog.setAttribute('aria-labelledby', title.id);
    const info = node('p');
    const form = node('form');
    form.className = 'config-form';
    const fields = node('fieldset');
    const status = node('p');
    status.setAttribute('role', 'status');
    const result = node('dl');
    const footer = node('div');
    footer.className = 'chat-dialog-actions';
    const submit = node('button', tr('确认执行', 'Run now'));
    submit.type = 'submit';
    submit.className = 'button primary';
    submit.hidden = true;
    const close = node('button', tr('关闭', 'Close'));
    close.className = 'button secondary';
    close.type = 'button';
    footer.append(close, submit);
    form.append(fields, status, result, footer);
    dialog.setAttribute('aria-describedby', title.id + '-description');
    info.id = title.id + '-description';
    dialog.append(title, info, form);
    document.body.append(dialog);
    dismiss = () => {
      abort.abort();
      dialog.close();
      dialog.remove();
      dismiss = undefined;
    };
    close.onclick = dismiss;
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      dismiss?.();
    });
    dialog.showModal();
    const { signal } = abort;
    if (action.operation) {
      const stale = () => {
        fields.disabled = submit.hidden = true;
        result.replaceChildren();
        status.textContent = tr(
          '工具已变更或停用，请重新打开。',
          'This tool has changed or was disabled. Reopen to refresh.',
        );
      };
      const failed = (error: unknown) => {
        if (signal.aborted) return;
        const code = (error as { code?: string })?.code;
        if (code === 'APPLICATION_DISABLED' || code === 'APPLICATION_CONFLICT')
          stale();
        else
          status.textContent = tr(
            '未能获取结果，请检查输入或重试。',
            'Could not obtain a result. Check the inputs or retry.',
          );
      };
      void api<OperationEntry & { description: string; inputSchema: Field }>(
        path,
        'GET',
        undefined,
        signal,
      )
        .then((item) => {
          if (signal.aborted) return;
          if (
            item.release !== action.release ||
            item.name !== action.name ||
            Boolean(source) !== (item.target === 'source')
          ) {
            title.textContent = tr('工具已变更', 'Tool changed');
            stale();
            return;
          }
          title.textContent =
            activeLanguage() === 'en'
              ? (item.englishTitle ?? item.title)
              : item.title;
          info.textContent = item.description;
          if (source)
            fields.append(
              node('p', tr('当前数据源 · ', 'Current source · ') + source.name),
            );
          if (source) {
            const props = item.inputSchema.properties;
            if (props?.limit && !props.limit.title)
              props.limit.title = tr('最多读取条数', 'Maximum records');
            if (props?.offset && !props.offset.title)
              props.offset.title = tr('跳过条数', 'Records to skip');
            if (props?.includeContent && !props.includeContent.title)
              props.includeContent.title = tr('读取正文', 'Include content');
          }
          const read = inputFields(
            fields,
            item.inputSchema,
            source ? 'sourceId' : undefined,
          );
          submit.textContent = tr('运行工具', 'Run tool');
          submit.hidden = false;
          form.addEventListener('input', () => {
            result.replaceChildren();
            status.textContent = '';
          });
          form.onsubmit = async (event) => {
            event.preventDefault();
            if (signal.aborted || submit.hidden || submit.disabled) return;
            let input;
            try {
              input = read();
            } catch (error) {
              status.textContent =
                error instanceof FormError
                  ? error.message
                  : tr('请检查输入。', 'Check the input.');
              return;
            }
            if (source) input.sourceId = source.id;
            fields.disabled = submit.disabled = true;
            result.replaceChildren();
            status.textContent = tr('正在处理…', 'Working…');
            try {
              const output = await api<{ result: unknown }>(
                path,
                'POST',
                { release: item.release, input },
                signal,
              );
              if (signal.aborted) return;
              status.textContent = tr('运行完成', 'Completed');
              const value = output.result;
              if (
                value !== null &&
                typeof value === 'object' &&
                !Array.isArray(value) &&
                Object.keys(value).length > 0 &&
                Object.keys(value).length <= 32
              ) {
                for (const [label, part] of Object.entries(value))
                  result.append(node('dt', label), resultValue(part));
              } else
                result.append(
                  node('dt', tr('结果', 'Result')),
                  resultValue(value),
                );
            } catch (error) {
              failed(error);
            } finally {
              if (!submit.hidden) fields.disabled = submit.disabled = false;
            }
          };
        })
        .catch((error) => {
          title.textContent = tr('无法打开工具', 'Unable to open tool');
          failed(error);
        });
      return;
    }
    void api<{ item: Contract }>(path, 'GET', undefined, signal)
      .then(({ item }) => {
        if (signal.aborted) return;
        if (
          item.name !== action.name ||
          item.release !== action.release ||
          (source && item.target !== 'source')
        ) {
          title.textContent = tr('此操作已更新', 'Action changed');
          info.textContent = tr(
            '请让 AI 核对新版本并更新页面绑定。',
            'Ask your assistant to review the new version and update the page binding.',
          );
          return;
        }
        title.textContent = item.title;
        info.textContent = item.description;
        if (source)
          fields.append(
            node('p', tr('当前数据源 · ', 'Current source · ') + source.name),
          );
        const readInput = inputFields(
          fields,
          item.inputSchema,
          source ? 'sourceId' : undefined,
        );
        // A pause or upgrade issues a new release but cannot undo the prior
        // request. Look it up using the stable task, operation and source.
        const scope = source ? ':' + source.id : '';
        const storageKey =
          'ow-service:' + item.taskId + ':' + item.name + scope;
        const oldKey = 'ow-service:' + action.release + scope;
        let requestId: string | null = null;
        // Retain only the receipt identity. A timeout or a closed dialog must
        // offer a read before another potentially effectful submission.
        try {
          requestId =
            sessionStorage.getItem(storageKey) ??
            sessionStorage.getItem(oldKey);
        } catch {}
        function remember(id: string | null) {
          requestId = id;
          try {
            if (id) sessionStorage.setItem(storageKey, id);
            else sessionStorage.removeItem(storageKey);
            sessionStorage.removeItem(oldKey);
          } catch {}
        }
        function pending() {
          fields.disabled = true;
          submit.textContent = tr('查询结果', 'Check result');
          status.textContent =
            tr(
              '正在等待结果，查询不会重复提交。',
              'Waiting for a result. Checking will not repeat the action.',
            ) +
            ' ' +
            requestId;
        }
        if (requestId) pending();
        submit.hidden = false;
        form.onsubmit = async (event) => {
          event.preventDefault();
          if (submit.disabled || signal.aborted) return;
          const query = fields.disabled && requestId !== null;
          let input: Record<string, unknown> | undefined;
          if (!query) {
            try {
              input = readInput();
              if (source) input.sourceId = source.id;
            } catch (error) {
              status.textContent =
                error instanceof FormError
                  ? error.message
                  : tr('请检查输入格式。', 'Check the input format.');
              return;
            }
            if (!requestId) remember(createClientId());
          }
          fields.disabled = true;
          submit.disabled = true;
          status.textContent = tr('正在处理…', 'Working…');
          try {
            const receipt = query
              ? await api<Receipt>(
                  path +
                    '/requests/' +
                    encodeURIComponent(requestId!) +
                    '?taskId=' +
                    encodeURIComponent(item.taskId),
                  'GET',
                  undefined,
                  signal,
                )
              : await api<Receipt>(
                  path,
                  'POST',
                  { release: item.release, requestId, input },
                  signal,
                );
            if (signal.aborted) return;
            if (receipt.status === 'running') {
              pending();
              return;
            }
            remember(null);
            submit.hidden = true;
            if (receipt.status !== 'succeeded') {
              status.textContent =
                tr(
                  '未完成，请查看运行记录。',
                  'Not completed. Check the run history.',
                ) +
                ' ' +
                (receipt.errorCode || receipt.status) +
                ' · ' +
                receipt.runId;
              return;
            }
            status.textContent = receipt.itemFailures
              ? tr('部分条目失败', 'Some items failed') +
                ' · ' +
                receipt.itemFailures
              : tr('执行完成', 'Completed');
            const oldRelease =
              receipt.release && receipt.release !== item.release;
            if (oldRelease)
              status.textContent += tr(
                ' · 来自之前的版本，未重新提交。',
                ' · From a previous release. No new submission.',
              );
            const output = receipt.output;
            if (
              output &&
              typeof output === 'object' &&
              !Array.isArray(output)
            ) {
              if (!oldRelease && item.resultPage) {
                const doc = pageDocument(
                  item.title,
                  {
                    html: item.resultPage.html,
                    css: item.resultPage.css ?? '',
                  },
                  true,
                );
                for (const field of doc.body.querySelectorAll<HTMLElement>(
                  '[data-field]',
                )) {
                  const key = field.dataset.field!;
                  const value =
                    Object.hasOwn(item.outputSchema?.properties ?? {}, key) &&
                    Object.hasOwn(output, key)
                      ? (output as Record<string, unknown>)[key]
                      : undefined;
                  field.textContent =
                    value != null && typeof value !== 'object'
                      ? String(value)
                      : '—';
                }
                const frame = node('iframe');
                frame.className = 'service-result-page';
                frame.title =
                  item.title + tr(' · 结果摘要', ' · Result summary');
                frame.setAttribute('sandbox', '');
                frame.referrerPolicy = 'no-referrer';
                frame.srcdoc =
                  '<!doctype html>' + doc.documentElement.outerHTML;
                const summary = node('dd');
                summary.append(frame);
                result.append(
                  node('dt', tr('应用摘要', 'App summary')),
                  summary,
                );
              }
              for (const [key, value] of Object.entries(output)) {
                result.append(
                  node(
                    'dt',
                    (!oldRelease &&
                      item.outputSchema?.properties?.[key]?.title) ||
                      key,
                  ),
                  resultValue(
                    value,
                    oldRelease
                      ? undefined
                      : item.outputSchema?.properties?.[key],
                  ),
                );
              }
            } else
              result.append(
                resultValue(output, oldRelease ? undefined : item.outputSchema),
              );
          } catch (e) {
            if (signal.aborted) return;
            const code = (e as { code?: string })?.code;
            if (query && code === 'TASK_RUN_NOT_FOUND') {
              // A request lost before admission has no run. Reuse its key
              // even if an earlier, delayed POST is still in flight.
              fields.disabled = false;
              submit.textContent = tr('按原请求重试', 'Retry same request');
              status.textContent =
                tr(
                  '未查到运行记录。请核对原输入后使用同一请求编号重试。',
                  'No run was found. Check the original input and retry with the same request ID.',
                ) +
                ' ' +
                requestId;
            } else if (
              !query &&
              [
                'TASK_INPUT_INVALID',
                'INVALID_ARGUMENT',
                'TASK_BUSY',
                'TASK_CAPACITY',
              ].includes(code ?? '')
            ) {
              fields.disabled = false;
              status.textContent =
                tr(
                  '未提交。请核对输入或稍后重试。',
                  'Not submitted. Check the input or try later.',
                ) +
                ' ' +
                code;
            } else if (
              code === 'GUIDANCE_CHANGED' ||
              code === 'TASK_REVISION_CONFLICT' ||
              code === 'TASK_SERVICE_NOT_FOUND'
            ) {
              remember(null);
              submit.hidden = true;
              status.textContent = tr(
                '操作已变更，请让 AI 核对版本。',
                'Action changed. Ask the assistant to check the release.',
              );
            } else {
              pending();
              status.textContent =
                tr(
                  '结果尚未确认，请查询或让 AI 核对请求。',
                  'Result unconfirmed. Check again or ask the assistant to inspect this request.',
                ) +
                ' ' +
                requestId;
            }
          } finally {
            submit.disabled = false;
          }
        };
      })
      .catch(() => {
        if (!signal.aborted)
          title.textContent = tr(
            '暂时无法读取此操作，请检查服务或刷新页面。',
            'Cannot load this action. Check the service or refresh the page.',
          );
      });
  };
  doc.addEventListener('click', click as EventListener);
  return () => {
    doc.removeEventListener('click', click as EventListener);
    dismiss?.();
  };
}
