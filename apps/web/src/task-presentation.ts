import { activeLanguage } from './i18n';

/** Safe, schema-independent views for task inputs, outputs and persisted records. */
export const escapeTaskText = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
export function taskValue(value: unknown, depth = 0, evidence = false): string {
  const esc = escapeTaskText;
  if (
    evidence &&
    (value === null ||
      value === '' ||
      (Array.isArray(value) && !value.length) ||
      (value && typeof value === 'object' && !Object.keys(value).length))
  )
    return `<code>${esc(JSON.stringify(value))}</code>`;
  if (value === null || value === undefined)
    return '<span class="task-muted">—</span>';
  if (typeof value === 'boolean' && !evidence)
    return `<span class="task-value-text">${value ? '✓' : '—'}</span>`;
  if (typeof value !== 'object')
    return `<span class="task-value-text">${esc(value)}</span>`;
  if (Array.isArray(value)) {
    if (!value.length) return '<span class="task-muted">—</span>';
    if (
      value.every(
        (v) =>
          (v === null || typeof v !== 'object') &&
          (!evidence || (typeof v === 'string' && v.length <= 80)),
      )
    )
      return `<div class="task-chips">${value.map((v) => `<span>${esc(v)}</span>`).join('')}</div>`;
  }
  if (depth >= (evidence ? 6 : 3))
    return `<details class="task-raw"><summary>${activeLanguage() === 'en' ? 'Expand nested data' : '展开嵌套数据'}</summary><pre>${esc(JSON.stringify(value, null, 2))}</pre></details>`;
  if (Array.isArray(value)) {
    return `<div class="task-value-list">${value
      .slice(0, 30)
      .map(
        (v, i) =>
          `<article><span class="task-value-index">${i + 1}</span>${taskValue(v, depth + 1, evidence)}</article>`,
      )
      .join(
        '',
      )}${value.length > 30 ? (evidence ? `<details class="task-raw"><summary>${activeLanguage() === 'en' ? 'Remaining records' : '其余记录'} · ${value.length - 30}</summary><pre>${esc(JSON.stringify(value.slice(30), null, 2))}</pre></details>` : `<p class="task-muted">+ ${value.length - 30}</p>`) : ''}</div>`;
  }
  return `<dl class="task-value-grid">${Object.entries(value)
    .map(
      ([k, v]) =>
        `<div><dt>${esc(k)}</dt><dd>${taskValue(v, depth + 1, evidence)}</dd></div>`,
    )
    .join('')}</dl>`;
}
export function taskEvidence(value: unknown, fields: string[] = []): string {
  if (
    fields.length &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    const record = value as Record<string, unknown>;
    const keys = [...new Set([...fields, ...Object.keys(record)])];
    value = Object.fromEntries(
      keys
        .filter((key) => Object.hasOwn(record, key))
        .map((key) => [key, record[key]]),
    );
  }
  return taskValue(value, 0, true);
}
export function taskMetrics(value: unknown): Array<[string, number]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value)
    .flatMap(([key, v]): Array<[string, number]> =>
      typeof v === 'number'
        ? [[key, v]]
        : v && typeof v === 'object' && !Array.isArray(v)
          ? Object.entries(v).filter(
              (entry): entry is [string, number] =>
                typeof entry[1] === 'number',
            )
          : [],
    )
    .slice(0, 8);
}
export function taskField(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const part of path.split('.')) {
    if (
      !current ||
      typeof current !== 'object' ||
      !Object.hasOwn(current, part)
    )
      return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}
