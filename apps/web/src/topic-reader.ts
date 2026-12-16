import { activeLanguage } from './i18n';
import { copyText } from './copy-text';
import { textPreview } from './text-preview';
import { distinctReadingFields } from './reading-fields';
import {
  contentBody,
  managedMarkdown,
  previewAsset,
  translatedDocument,
  translationLabel,
} from './content-view';
import type { StoredItem } from '@omniweaver/collector-engine/contracts';
import './topic-reader.css';
import { topicHref } from './topic-location';
import type {
  TopicReadingContext,
  TopicReadingSurface,
} from './topic-location';

export type ReaderOptions = {
  mode?: 'feed' | 'ranking' | 'briefing';
  identity?: string;
  date?: string;
  recentHours?: number;
  summary?: string;
  note?: string;
  byline?: string;
  media?: { images?: string; avatar?: string };
  metric?: { field: string; label: string };
  coverageCount?: string;
  original?: string;
  filter?: { field: string; label: string; values: string[] };
  presets?: {
    id: string;
    label: string;
    where: Record<string, string | number | boolean>;
  }[];
  highlight?: string;
  catalog?: CatalogOptions;
  related?: { view: string; localField: string; remoteField: string };
};
export type Value = Record<string, unknown>;
export type Field = {
  key: string;
  label: string;
  format?:
    | 'text'
    | 'metadata'
    | 'date'
    | 'markdown'
    | 'number'
    | 'link'
    | 'prose'
    | 'badge';
};
type Order = { field: string; direction: 'asc' | 'desc' };
export type CatalogOptions = {
  columns: string[];
  layout?: 'list' | 'media';
  durationField?: string;
  info?: { tableId: string; key: string };
  filters?: {
    field: string;
    label: string;
    options: { label: string; value: string | number | boolean }[];
  }[];
  sorts?: (Order & { label: string })[];
  exportName?: string;
  exportSheet?: string;
  exportFields?: string[];
  action?: {
    taskId: string;
    inputField: string;
    label: string;
    input: Value;
    where: Value;
    hideWhen?: Value;
  };
};
export type View = {
  id: string;
  title: string;
  tableId: string;
  layout: 'list' | 'table' | 'timeline';
  requiredField?: string;
  itemField?: string;
  orderBy?: Order;
  where: Value;
  fields: Field[];
  reader?: ReaderOptions;
};
export type Topic = { id: string; name: string; views: View[] };
export type Row = { key: string; value: Value };
type Page = { items: Row[]; nextOffset: number | null };
type Bookmark = { view: string; item: string; title: string };
const pageSize = 20;
const savedView = '~saved';
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
export const esc = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character]!,
  );
const scalar = (value: unknown) =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const field = (row: Row, name?: string) =>
  name && Object.hasOwn(row.value, name) ? row.value[name] : undefined;

export function safeUrl(input: unknown) {
  try {
    const url = new URL(scalar(input));
    if (
      ['https:', 'http:'].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
      return url;
  } catch {
    /* Missing or invalid original URL. */
  }
}
function link(url: URL, text: string) {
  return `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${esc(text)} ↗</a>`;
}
function dateText(input: string, withTime = false) {
  const date = new Date(input);
  if (!Number.isFinite(date.valueOf())) return input;
  return new Intl.DateTimeFormat(tr('zh-CN', 'en-US'), {
    month: 'short',
    day: 'numeric',
    ...(/^\d{4}-\d{2}-\d{2}$/.test(input) ? { timeZone: 'UTC' } : {}),
    ...(withTime && input.includes('T')
      ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
      : {}),
  }).format(date);
}
function timeText(input: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) return '';
  const date = new Date(input);
  return Number.isFinite(date.valueOf())
    ? new Intl.DateTimeFormat(tr('zh-CN', 'en-US'), {
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(date)
    : '';
}
function when(view: View, row: Row) {
  return scalar(
    field(
      row,
      view.reader?.date ??
        view.fields.find((entry) => entry.format === 'date')?.key,
    ),
  );
}
function title(view: View, row: Row) {
  return scalar(field(row, view.fields[0].key)) || tr('无标题', 'Untitled');
}
function summaryField(view: View) {
  return (
    view.reader?.summary ??
    view.fields
      .slice(1)
      .find(
        (entry) =>
          !['date', 'metadata', 'badge'].includes(entry.format ?? '') &&
          entry.key !== view.reader?.original,
      )?.key
  );
}
function summary(view: View, row: Row) {
  const name = summaryField(view);
  const value = scalar(field(row, name));
  const plain =
    view.fields.find((entry) => entry.key === name)?.format === 'markdown'
      ? value.replace(/^ {0,3}#{1,6}[ \t]+/gm, '')
      : value;
  return plain.replace(/\s+/g, ' ').trim();
}
function identity(view: View, row: Row) {
  return scalar(field(row, view.reader?.identity)) || row.key;
}
function storageKey(view: View, id: string) {
  return JSON.stringify([view.tableId, id]);
}
function href(
  view: string,
  options: {
    item?: string;
    q?: string;
    offset?: number;
    unread?: boolean;
    facet?: string;
    preset?: string;
  } = {},
) {
  const { item, q, offset, unread, facet, preset } = options;
  return (
    '#' +
    new URLSearchParams({
      view,
      ...(item && { item }),
      ...(q && { q }),
      ...(offset && { offset: String(offset) }),
      ...(unread && { unread: '1' }),
      ...(facet && { facet }),
      ...(preset && { preset }),
    }).toString()
  );
}

export async function api<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch('/api' + path, {
    signal,
    headers: { 'x-omniweaver-ui': '1' },
  });
  if (!response.ok)
    throw Error(tr('读取失败，请重试。', 'Loading failed. Try again.'));
  return response.json() as Promise<T>;
}

function rows(
  view: View,
  signal: AbortSignal,
  options: {
    filter?: Value;
    key?: string;
    q?: string;
    offset?: number;
    limit?: number;
    recent?: boolean;
  } = {},
) {
  const { filter, key, q, offset = 0, limit = pageSize } = options;
  const { date, recentHours } = view.reader ?? {};
  if (
    filter &&
    Object.keys(filter).some(
      (key) =>
        Object.hasOwn(view.where, key) && view.where[key] !== filter[key],
    )
  )
    return Promise.resolve({ items: [], nextOffset: null } as Page);
  const query = new URLSearchParams({
    where: JSON.stringify({ ...view.where, ...filter }),
    offset: String(offset),
    limit: String(limit),
    ...(key && { key }),
    ...(q && { query: q }),
    ...(options.recent &&
      date &&
      recentHours && {
        sinceField: date,
        since: new Date(Date.now() - recentHours * 3_600_000).toISOString(),
      }),
    ...(view.requiredField && { requiredField: view.requiredField }),
    ...(view.itemField && { itemField: view.itemField }),
    ...(view.orderBy && {
      sortField: view.orderBy.field,
      sortDirection: view.orderBy.direction,
    }),
  });
  return api<Page>(`/tables/${view.tableId}/rows?${query}`, signal);
}

export function present(
  data: unknown,
  format: Field['format'],
  topicId?: string,
): string {
  if (Array.isArray(data))
    return (
      '<ul>' +
      data.map((item) => '<li>' + present(item, 'text') + '</li>').join('') +
      '</ul>'
    );
  const text = scalar(data);
  if (format === 'date' && text) {
    const date = new Date(text);
    const calendarDay = /^\d{4}-\d{2}-\d{2}$/.test(text);
    const timestamp =
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(text);
    const calendar = new Date(text.slice(0, 10));
    if (
      (calendarDay || timestamp) &&
      Number.isFinite(date.valueOf()) &&
      Number.isFinite(calendar.valueOf()) &&
      calendar.toISOString().slice(0, 10) === text.slice(0, 10)
    )
      return esc(
        new Intl.DateTimeFormat(tr('zh-CN', 'en-US'), {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          ...(calendarDay
            ? { timeZone: 'UTC' }
            : { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
        }).format(date),
      );
  }
  if (format === 'markdown')
    return managedMarkdown(text, topicId ? { topicId } : undefined);
  const url = safeUrl(text);
  return url ? link(url, url.hostname) : esc(text).replace(/\n/g, '<br>');
}

function local<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback;
  } catch {
    return fallback;
  }
}
function remember(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Reading still works without browser storage. */
  }
}

export class Reader implements TopicReadingSurface {
  private readonly lifetime = new AbortController();
  private saved: Map<string, Bookmark>;
  private read: Set<string>;
  private request?: AbortController;
  private originalRequest?: AbortController;
  private listHash = '';
  private listPosition = 0;
  private listTarget = '';
  private mediaObserver?: IntersectionObserver;
  private mediaCache = new Map<
    string,
    Promise<{ imageAssetIds: string[]; avatarAssetId: string | null }>
  >();
  private collapsedDays = new Set<string>();
  constructor(
    private root: HTMLElement,
    private topic: Topic,
    private context: TopicReadingContext,
    private navigation?: HTMLElement,
  ) {
    this.saved = new Map(local<[string, Bookmark][]>(this.savedKey, []));
    this.read = new Set(local<string[]>(this.readKey, []));
    window.addEventListener(
      'keydown',
      (event) => {
        if (!this.root.isConnected) return;
        if (
          event.key === '/' &&
          !(event.target instanceof HTMLInputElement) &&
          !(event.target instanceof HTMLTextAreaElement)
        ) {
          event.preventDefault();
          this.root.querySelector<HTMLInputElement>('[name="q"]')?.focus();
        }
      },
      { signal: this.lifetime.signal },
    );
    window.addEventListener(
      'scroll',
      () => {
        const button =
          this.root.querySelector<HTMLButtonElement>('[data-reader-top]');
        if (button) button.hidden = window.scrollY < 500;
      },
      { passive: true, signal: this.lifetime.signal },
    );
    root.addEventListener(
      'toggle',
      (event) => {
        const element = event.target;
        if (
          element instanceof HTMLDetailsElement &&
          element.open &&
          element.classList.contains('reader-feed-menu')
        ) {
          const button = element.querySelector('[data-reader-copy-feed]');
          if (button) button.textContent = tr('复制订阅链接', 'Copy feed link');
          return;
        }
        if (
          element instanceof HTMLDetailsElement &&
          element.open &&
          element.hasAttribute('data-reader-coverage')
        ) {
          void this.coverage(element);
          return;
        }
        if (!(element instanceof HTMLDetailsElement) || !element.dataset.day)
          return;
        if (element.open) this.collapsedDays.delete(element.dataset.day);
        else this.collapsedDays.add(element.dataset.day);
      },
      { capture: true, signal: this.lifetime.signal },
    );
    root.addEventListener(
      'click',
      (event) => {
        if (!(event.target instanceof HTMLElement)) return;
        const preview = event.target.closest<HTMLElement>(
          '[data-asset-preview]',
        );
        const asset = preview?.dataset.assetPreview;
        if (asset && /^[a-f0-9]{64}$/.test(asset)) {
          event.preventDefault();
          event.stopPropagation();
          previewAsset(
            asset,
            preview?.dataset.assetGallery?.split(','),
            preview,
          );
          return;
        }
        const anchor = event.target.closest<HTMLAnchorElement>('a[href^="#"]');
        if (
          anchor &&
          !this.state().has('item') &&
          new URLSearchParams(anchor.hash.split('?')[1]).has('item')
        ) {
          this.listHash = topicHref(this.topic.id, this.state());
          this.listPosition = window.scrollY;
          this.listTarget = anchor.hash;
        }
        if (
          anchor &&
          (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
        )
          return;
        if (anchor && anchor.hash !== '#reader-main') {
          event.preventDefault();
          const next = new URLSearchParams(anchor.hash.split('?')[1]);
          const current = this.state();
          if (
            this.context.openOriginal &&
            anchor.hash.split('?')[0] === '#topic/' + this.topic.id &&
            next.has('original') &&
            current.get('item') &&
            next.get('item') === current.get('item') &&
            (next.get('view') ?? this.topic.views[0]?.id) ===
              (current.get('view') ?? this.topic.views[0]?.id) &&
            this.root.querySelector('.reader-detail')
          )
            void this.openCitedOriginal(next, anchor);
          else this.context.navigate(next);
          return;
        }
        const button = event.target.closest('button');
        if (button?.hasAttribute('data-coverage-retry')) {
          const panel = button.closest<HTMLDetailsElement>(
            '[data-reader-coverage]',
          );
          if (panel) void this.coverage(panel);
        }
        if (button?.hasAttribute('data-media-retry')) {
          const box = button.closest<HTMLElement>('[data-reader-media]');
          if (box && this.request)
            void this.loadCardMedia(box, this.request.signal);
        }
        if (button?.hasAttribute('data-reader-top'))
          window.scrollTo({ top: 0, behavior: 'smooth' });
        if (button?.dataset.jump)
          this.root
            .querySelector<HTMLElement>(
              '[data-section="' + button.dataset.jump + '"]',
            )
            ?.scrollIntoView({ block: 'start', behavior: 'smooth' });
        if (button?.dataset.readerFeed)
          void this.download(button, button.dataset.readerFeed);
        if (button?.dataset.readerCopyFeed) {
          const input = button.closest('details')?.querySelector('input');
          if (input)
            void copyText(input.value, button).then((copied) => {
              button.textContent = copied
                ? tr('订阅链接已复制', 'Feed link copied')
                : tr('链接已选中，请复制', 'Link selected; copy it manually');
              if (!copied) {
                input.focus();
                input.select();
              }
            });
        }
        if (button?.hasAttribute('data-copy-link')) {
          void copyText(location.href, button).then((copied) => {
            button.textContent = copied
              ? tr('链接已复制', 'Link copied')
              : tr(
                  '请复制地址栏中的链接',
                  'Copy the link from the address bar',
                );
          });
        }
        const { save, view, item, title } = button?.dataset ?? {};
        if (button?.hasAttribute('data-retry')) void this.show();
        if (!button || !save || !view || !item || !title) return;
        if (this.saved.has(save)) this.saved.delete(save);
        else this.saved.set(save, { view, item, title });
        remember(this.savedKey, [...this.saved].slice(-500));
        button.setAttribute('aria-pressed', String(this.saved.has(save)));
        button.setAttribute(
          'aria-label',
          this.saved.has(save)
            ? tr('已加入稍后阅读', 'Saved')
            : tr('加入稍后阅读', 'Save for later'),
        );
        button.innerHTML = `<span aria-hidden="true">${this.saved.has(save) ? '★' : '☆'}</span>`;
      },
      { signal: this.lifetime.signal },
    );
    root.addEventListener(
      'submit',
      (event) => {
        if (
          !(event.target instanceof HTMLFormElement) ||
          !event.target.hasAttribute('data-search')
        )
          return;
        event.preventDefault();
        const state = this.state();
        const hash = href(state.get('view') ?? this.topic.views[0]?.id ?? '', {
          q: String(new FormData(event.target).get('q') ?? '').trim(),
          facet: state.get('facet') ?? undefined,
          preset: state.get('preset') ?? undefined,
          unread: state.get('unread') === '1',
        });
        if (this.context)
          this.context.navigate(new URLSearchParams(hash.slice(1)));
        else location.hash = hash;
      },
      { signal: this.lifetime.signal },
    );
  }

  private href(view: string, options?: Parameters<typeof href>[1]) {
    return topicHref(
      this.topic.id,
      new URLSearchParams(href(view, options).slice(1)),
    );
  }

  private state() {
    return this.context.state();
  }

  dispose() {
    this.request?.abort();
    this.originalRequest?.abort();
    this.lifetime.abort();
    this.mediaObserver?.disconnect();
  }

  private async openCitedOriginal(state: URLSearchParams, trigger?: HTMLElement) {
    const original = state.get('original');
    if (!original || !this.context.openOriginal) return;
    const next = new URLSearchParams(this.state());
    next.delete('original');
    this.context.navigate(next, true);
    this.originalRequest?.abort();
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(original)) return;
    const controller = new AbortController();
    this.originalRequest = controller;
    const target = this.root.querySelector<HTMLElement>('[data-reader-content]')!;
    target.querySelector('[data-original-error]')?.remove();
    try {
      await this.context.openOriginal(
        original.toLowerCase(),
        trigger ?? target.querySelector<HTMLElement>('h2') ?? target,
        controller.signal,
      );
    } catch (error) {
      if (!controller.signal.aborted)
        target.insertAdjacentHTML(
          'afterbegin',
          `<p role="alert" data-original-error class="reader-status">${esc((error as Error).message)} <a href="${esc(topicHref(this.topic.id, state))}">${tr('重试打开原文', 'Retry opening original')}</a></p>`,
        );
    } finally {
      if (this.originalRequest === controller) this.originalRequest = undefined;
    }
  }

  private get savedKey() {
    return 'ow-reader-saved:' + this.topic.id;
  }

  private get readKey() {
    return 'ow-reader-read:' + this.topic.id;
  }

  private async download(button: HTMLButtonElement, view: string) {
    button.disabled = true;
    try {
      const response = await fetch(
        `/api/topics/${this.topic.id}/views/${view}/rss`,
        {
          headers: { 'x-omniweaver-ui': '1' },
        },
      );
      if (!response.ok) throw Error('feed');
      const url = URL.createObjectURL(await response.blob());
      const file = document.createElement('a');
      file.href = url;
      file.download = view + '.rss';
      file.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      button.textContent = tr('已下载 RSS', 'RSS downloaded');
    } catch {
      button.textContent = tr('下载失败，重试', 'Download failed, retry');
    } finally {
      button.disabled = false;
    }
  }

  private feed(view: View) {
    const url = new URL(
      `/api/topics/${this.topic.id}/views/${view.id}/rss`,
      location.origin,
    ).href;
    return `<details class="reader-feed-menu"><summary class="reader-feed" aria-label="${tr('RSS 订阅', 'RSS subscription')}">RSS ⌄</summary>
      <div class="reader-feed-options"><label>${tr('订阅此视图的更新', 'Subscribe to this view')}<input aria-label="${tr('RSS 订阅地址', 'RSS feed URL')}" readonly value="${esc(url)}"></label>
      <button type="button" data-reader-copy-feed="${esc(view.id)}">${tr('复制订阅链接', 'Copy feed link')}</button>
      <a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${tr('打开订阅地址', 'Open feed URL')} ↗</a>
      <button type="button" data-reader-feed="${esc(view.id)}" aria-label="${tr('下载此视图的 RSS', 'Download this view as RSS')}">${tr('下载 RSS 文件', 'Download RSS file')}</button></div></details>`;
  }

  private metadata(view: View, row: Row) {
    const time = when(view, row);
    const display = view.fields
      .filter(
        (entry) =>
          entry.format === 'metadata' &&
          entry.key !== view.reader?.metric?.field,
      )
      .map((entry) => {
        const data = field(row, entry.key);
        return typeof data === 'number'
          ? entry.label + ' ' + data
          : scalar(data);
      });
    return [time && dateText(time, true), ...display]
      .filter(Boolean)
      .map(esc)
      .join(' <span aria-hidden="true">·</span> ');
  }

  private saveButton(view: View, row: Row) {
    const item = identity(view, row),
      key = storageKey(view, item),
      saved = this.saved.has(key);
    const label = saved
      ? tr('已加入稍后阅读', 'Saved')
      : tr('加入稍后阅读', 'Save for later');
    return `<button type="button" class="reader-bookmark" aria-pressed="${saved}" aria-label="${label}" title="${label}"
      data-save="${esc(key)}" data-view="${esc(view.id)}" data-item="${esc(item)}" data-title="${esc(title(view, row))}">
      <span aria-hidden="true">${saved ? '★' : '☆'}</span></button>`;
  }

  private badges(view: View, row: Row, byline?: string) {
    return view.fields
      .filter((entry) => entry.format === 'badge' && entry.key !== byline)
      .map((entry) => {
        const value = scalar(field(row, entry.key));
        const label = `${entry.label}: ${value}`;
        return value
          ? `<span class="reader-badge" title="${esc(label)}" aria-label="${esc(label)}">${esc(value)}</span>`
          : '';
      })
      .join('');
  }

  private metric(view: View, row: Row) {
    const metric = view.reader?.metric;
    const value = metric && field(row, metric.field);
    return metric && typeof value === 'number' && Number.isFinite(value)
      ? `<span class="reader-metric" title="${esc(metric.label)}">${esc(metric.label)} <strong>${value}</strong></span>`
      : '';
  }

  private actions(view: View, row: Row) {
    const original = safeUrl(field(row, view.reader?.original));
    return `<div class="reader-actions">${original ? link(original, tr('阅读原文', 'Read original')) : ''}
      ${this.saveButton(view, row)}</div>`;
  }

  private card(view: View, row: Row, index?: number) {
    const item = identity(view, row);
    const fullSummary = summary(view, row);
    const normalizedTitle = title(view, row).replace(/\s+/g, ' ').trim();
    const text =
      fullSummary === normalizedTitle ? '' : textPreview(fullSummary, 300);
    const fullNote = scalar(field(row, view.reader?.note))
      .replace(/\s+/g, ' ')
      .trim();
    const note =
      fullNote === fullSummary || fullNote === normalizedTitle
        ? ''
        : textPreview(fullNote, 180);
    const label = view.fields.find(
      (entry) => entry.key === view.reader?.note,
    )?.label;
    const date = when(view, row),
      byline = scalar(field(row, view.reader?.byline));
    const coverage = Number(field(row, view.reader?.coverageCount));
    const mode = view.reader?.mode ?? 'feed';
    const original = safeUrl(field(row, view.reader?.original));
    const avatar = scalar(field(row, view.reader?.media?.avatar));
    const portrait = /^[a-f0-9]{64}$/.test(avatar)
      ? `<img src="/api/assets/${avatar}" alt="" loading="lazy" decoding="async">`
      : esc(Array.from(byline)[0] ?? '');
    const meta = byline
      ? `<span class="reader-avatar" data-reader-avatar aria-hidden="true">${portrait}</span>${esc(byline)}<time class="reader-mobile-time" datetime="${esc(date)}">${esc(timeText(date))}</time>`
      : this.metadata(view, row);
    const rawImages = field(row, view.reader?.media?.images);
    const images = Array.isArray(rawImages)
      ? [
          ...new Set(
            rawImages.filter(
              (id): id is string =>
                typeof id === 'string' && /^[a-f0-9]{64}$/.test(id),
            ),
          ),
        ].slice(0, 100)
      : [];
    const collectedId = scalar(field(row, view.itemField));
    const collectedMedia =
      !view.reader?.media?.images && /^[0-9a-f-]{36}$/.test(collectedId);
    const gallery = collectedMedia
      ? `<div data-reader-media data-item-id="${esc(collectedId)}"></div>`
      : this.gallery(images);
    const relation = view.reader?.related;
    return `<article class="reader-card reader-card-${mode}${this.read.has(storageKey(view, item)) ? ' is-read' : ''}">
      <div class="reader-gutter">${index ? `<span class="reader-rank">${String(index).padStart(2, '0')}</span>` : `<time datetime="${esc(date)}">${esc(timeText(date))}</time>`}</div>
      <div class="reader-card-body"><div class="reader-card-top"><p class="reader-meta">${meta}${this.badges(view, row, view.reader?.byline)}</p>
        <div>${this.metric(view, row)}${this.saveButton(view, row)}</div></div>
        <h2><a href="${esc(this.href(view.id, { item }))}">${esc(title(view, row))}</a></h2>
        ${text ? `<p class="reader-summary">${esc(text)}</p>` : ''}
        ${gallery}
        ${note ? `<p class="reader-note">${label ? `<span>${esc(label)}</span>` : ''}${esc(note)}</p>` : ''}
        ${coverage > 1 && relation && scalar(field(row, relation.localField)) ? `<details class="reader-coverage" data-reader-coverage data-view="${esc(view.id)}" data-match="${esc(scalar(field(row, relation.localField)))}" data-current="${esc(item)}"><summary>${tr(`另有 ${coverage - 1} 篇报道`, `${coverage - 1} other reports`)}</summary><div data-coverage-content></div></details>` : ''}
        ${original ? `<div class="reader-card-footer">${link(original, tr('原文', 'Original'))}</div>` : ''}
      </div></article>`;
  }

  private gallery(values: unknown[]) {
    const images = [
      ...new Set(
        values.filter(
          (id): id is string =>
            typeof id === 'string' && /^[a-f0-9]{64}$/.test(id),
        ),
      ),
    ].slice(0, 100);
    return images.length
      ? `<div class="reader-images" aria-label="${tr('图片预览', 'Image previews')}">${images
          .slice(0, 4)
          .map(
            (id, i) =>
              `<button type="button" data-asset-preview="${id}" data-asset-gallery="${images.join(',')}" aria-label="${tr(`查看图片 ${i + 1}，共 ${images.length} 张`, `View image ${i + 1} of ${images.length}`)}"><img src="/api/assets/${id}" alt="" loading="lazy" decoding="async">${i === 3 && images.length > 4 ? `<span>+${images.length - 4}</span>` : ''}</button>`,
          )
          .join('')}</div>`
      : '';
  }

  private async loadCardMedia(box: HTMLElement, signal: AbortSignal) {
    const id = box.dataset.itemId;
    if (!id || box.dataset.loading || box.dataset.loaded || signal.aborted)
      return;
    box.dataset.loading = 'true';
    try {
      let request = this.mediaCache.get(id);
      if (!request) {
        request = api<{
          imageAssetIds: string[];
          avatarAssetId: string | null;
        }>(`/items/${id}/media`, signal);
        this.mediaCache.set(id, request);
      }
      const media = await request;
      if (signal.aborted || !box.isConnected) return;
      box.innerHTML = this.gallery(
        Array.isArray(media.imageAssetIds) ? media.imageAssetIds : [],
      );
      const avatar = box
        .closest('.reader-card')
        ?.querySelector('[data-reader-avatar]');
      if (
        avatar &&
        typeof media.avatarAssetId === 'string' &&
        /^[a-f0-9]{64}$/.test(media.avatarAssetId)
      )
        avatar.innerHTML = `<img src="/api/assets/${media.avatarAssetId}" alt="" loading="lazy" decoding="async">`;
      box.dataset.loaded = 'true';
    } catch {
      this.mediaCache.delete(id);
      if (!signal.aborted && box.isConnected)
        box.innerHTML = `<button type="button" class="reader-media-retry" data-media-retry>${tr('图片预览未加载，重试', 'Retry image preview')}</button>`;
    } finally {
      delete box.dataset.loading;
    }
  }

  private observeMedia(signal: AbortSignal) {
    this.mediaObserver?.disconnect();
    this.mediaObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries)
          if (entry.isIntersecting) {
            this.mediaObserver?.unobserve(entry.target);
            const box = entry.target.querySelector<HTMLElement>(
              '[data-reader-media]',
            );
            if (box) void this.loadCardMedia(box, signal);
          }
      },
      { rootMargin: '160px' },
    );
    for (const box of this.root.querySelectorAll<HTMLElement>(
      '[data-reader-media]:not([data-loaded])',
    )) {
      const card = box.closest('.reader-card');
      if (card) this.mediaObserver.observe(card);
    }
  }

  private async coverage(panel: HTMLDetailsElement) {
    if (panel.dataset.loaded === 'true' || panel.dataset.loading === 'true')
      return;
    const view = this.topic.views.find(
      (entry) => entry.id === panel.dataset.view,
    );
    const relation = view?.reader?.related;
    const related =
      relation && this.topic.views.find((entry) => entry.id === relation.view);
    const signal = this.request?.signal;
    if (!view || !related || !relation || !signal || signal.aborted) return;
    const content = panel.querySelector<HTMLElement>(
      '[data-coverage-content]',
    )!;
    panel.dataset.loading = 'true';
    content.innerHTML = `<p role="status">${tr('正在读取报道…', 'Loading reports…')}</p>`;
    try {
      const page = await rows(related, signal, {
        filter: { [relation.remoteField]: panel.dataset.match! },
        limit: 12,
      });
      if (signal.aborted || !panel.isConnected) return;
      const reports = page.items.filter(
        (row) => identity(related, row) !== panel.dataset.current,
      );
      content.innerHTML = `<ul>${reports.map((row) => `<li><div class="reader-meta">${esc(scalar(field(row, related.reader?.byline)))} · ${esc(dateText(when(related, row), true))}</div><a href="${esc(this.href(related.id, { item: identity(related, row) }))}">${esc(title(related, row))}</a></li>`).join('')}</ul>${!reports.length ? `<p>${tr('暂无其他可显示的报道。', 'No other reports are available.')}</p>` : ''}<a class="reader-coverage-more" href="${esc(this.href(view.id, { item: panel.dataset.current }))}">${tr('查看事件与完整报道时间线', 'View the full coverage timeline')} →</a>`;
      panel.dataset.loaded = 'true';
    } catch {
      if (!signal.aborted && panel.isConnected)
        content.innerHTML = `<p role="alert">${tr('报道暂时无法读取。', 'Reports could not be loaded.')}</p><button type="button" data-coverage-retry>${tr('重试', 'Retry')}</button>`;
    } finally {
      delete panel.dataset.loading;
    }
  }

  private shell(view: View | undefined, selected: string, q: string) {
    const { name } = this.topic;
    this.root.classList.add('topic-reader-embedded');
    this.root.innerHTML = `      <section id="reader-main" tabindex="-1" aria-busy="true"><div class="reader-toolbar">
      ${this.navigation ? '' : `<h1>${esc(selected === savedView ? tr('稍后阅读', 'Saved') : (view?.title ?? name))}</h1>`}
      ${
        view && selected !== savedView
          ? `<div class="reader-controls"><form role="search" data-search>
        <input type="search" aria-label="${tr('搜索此视图', 'Search this view')}" name="q" value="${esc(q)}" maxlength="300" placeholder="${tr('搜索标题、摘要、来源…', 'Search stories and sources…')}">
        <button type="submit" aria-label="${tr('搜索', 'Search')}">⌕</button><kbd>/</kbd></form>
        <button type="button" class="reader-refresh" data-retry aria-label="${tr('刷新此视图', 'Refresh this view')}" title="${tr('刷新此视图', 'Refresh this view')}">↻</button>
        ${!this.navigation && this.topic.views.length === 1 ? `<a class="reader-saved-link" href="${this.href(savedView)}">${tr('稍后阅读', 'Saved')}</a>` : ''}${this.feed(view)}</div>`
          : ''
      }
      </div><div data-reader-content><p role="status" class="reader-status">${tr('正在读取…', 'Loading…')}</p></div></section><button type="button" class="reader-to-top" data-reader-top aria-label="${tr('回到顶部', 'Back to top')}"${window.scrollY < 500 ? ' hidden' : ''}>↑</button>`;
    if (this.navigation) {
      for (const button of this.navigation.querySelectorAll<HTMLElement>(
        '[data-result-view]',
      ))
        button.setAttribute(
          'aria-pressed',
          String(button.dataset.resultView === selected),
        );
      const more = this.navigation.querySelector('.topic-more-views');
      const current = more?.querySelector<HTMLElement>('[aria-pressed="true"]');
      const summary = more?.querySelector('summary');
      if (summary)
        summary.textContent =
          (current?.textContent ?? tr('更多视图', 'Other views')) + ' ⌄';
      this.root.querySelector('.reader-toolbar')!.prepend(this.navigation);
    }
  }

  private async detail(
    view: View,
    item: string,
    target: HTMLElement,
    signal: AbortSignal,
  ) {
    const entryFocus = document.activeElement;
    const candidate = view.reader?.identity;
    let page = await rows(
      view,
      signal,
      candidate
        ? { filter: { [candidate]: item }, limit: 1 }
        : { key: item, limit: 1 },
    );
    if (candidate && !page.items.length)
      page = await rows(view, signal, { key: item, limit: 1 });
    const selected = page.items.find((row) => identity(view, row) === item);
    if (signal.aborted) return;
    if (!selected) {
      target.innerHTML = `<p class="reader-status">${tr('这条内容已移出此视图。', 'This entry is no longer in this view.')}</p><a href="${this.href(view.id)}">${tr('返回列表', 'Back to list')}</a>`;
      return;
    }
    const key = storageKey(view, item);
    this.read.add(key);
    remember(this.readKey, [...this.read].slice(-1000));
    const summaryEntry = view.fields.find(
      (entry) => entry.key === view.reader?.summary,
    );
    const summaryValue = field(selected, view.reader?.summary);
    const showSummary =
      view.reader?.summary &&
      scalar(summaryValue).trim() &&
      scalar(summaryValue).trim() !== title(view, selected).trim();
    const primaryDate =
      view.reader?.date ??
      view.fields.find((entry) => entry.format === 'date')?.key;
    const fields = distinctReadingFields(
      view.fields
        .slice(1)
        .filter(
          (entry) =>
            !['metadata', 'badge'].includes(entry.format ?? '') &&
            !(entry.format === 'date' && entry.key === primaryDate) &&
            entry.key !== view.reader?.original &&
            entry.key !== view.reader?.metric?.field,
        ),
      selected.value,
      view.reader?.summary,
    ).filter((entry) => entry.key !== view.reader?.summary);
    const back = this.listHash || this.href(view.id);
    const collectedId = scalar(field(selected, view.itemField));
    const hasCollectedItem =
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(collectedId);
    const metadata =
      this.metadata(view, selected) + this.badges(view, selected);
    target.innerHTML = `<article class="reader-detail" data-section="overview"><a class="reader-back" href="${esc(back)}">← ${tr('返回列表', 'Back to list')}</a>
      <header>${metadata ? `<p class="reader-meta">${metadata}</p>` : ''}<h2 tabindex="-1">${esc(title(view, selected))}</h2>
      <div class="reader-detail-actions">${this.metric(view, selected)}${this.actions(view, selected)}
      <button type="button" class="reader-share" data-copy-link>${tr('复制链接', 'Copy link')}</button></div></header>
      ${showSummary ? `<div class="reader-lead">${present(summaryValue, summaryEntry?.format, this.topic.id)}</div>` : ''}
      ${view.reader?.related ? `<nav class="reader-section-nav" aria-label="${tr('内容导航', 'Content navigation')}"><button type="button" data-jump="overview">${tr('概览', 'Overview')}</button><button type="button" data-jump="reports">${tr('报道时间线', 'Coverage timeline')}</button></nav>` : ''}
      ${fields
        .map((entry) => {
          const data = field(selected, entry.key);
          return scalar(data) !== title(view, selected) &&
            (scalar(data) || (Array.isArray(data) && data.length))
            ? `<section class="reader-field"><h3>${esc(entry.label)}</h3><div>${present(data, entry.format, this.topic.id)}</div></section>`
            : '';
        })
        .join(
          '',
        )}${hasCollectedItem ? `<details class="reader-original"><summary>${tr('阅读全文与图片', 'Read full text and images')}</summary><div class="article-html" data-collected-body></div></details>` : ''}</article><section data-reader-related data-section="reports"></section>`;
    if (hasCollectedItem) {
      const original =
        target.querySelector<HTMLDetailsElement>('.reader-original')!;
      const body = original.querySelector<HTMLElement>(
        '[data-collected-body]',
      )!;
      let loaded = false,
        loading = false;
      const load = async () => {
        if (loaded || loading || signal.aborted || !original.open) return;
        loading = true;
        body.textContent = tr('正在读取原文…', 'Loading original content…');
        try {
          const collected = await api<StoredItem>(
            '/items/' + encodeURIComponent(collectedId),
            signal,
          );
          if (signal.aborted) return;
          const translated = Boolean(collected.translation?.content);
          const renderBody = (showOriginal = false) => {
            body.innerHTML = `${translated ? `<div class="article-translation"><span>${translationLabel(collected, showOriginal)}</span><button type="button" class="button secondary" data-reader-language>${showOriginal ? tr('查看译文', 'View translation') : tr('查看原文与图片', 'View original and images')}</button></div>` : ''}<div data-reader-copy>${contentBody(translated && !showOriginal ? translatedDocument(collected) : collected)}</div>`;
            body
              .querySelector<HTMLButtonElement>('[data-reader-language]')
              ?.addEventListener('click', () => {
                renderBody(!showOriginal);
                body
                  .querySelector<HTMLButtonElement>('[data-reader-language]')
                  ?.focus();
              });
          };
          renderBody();
          loaded = true;
        } catch {
          if (signal.aborted) return;
          body.textContent = tr(
            '原文读取失败。',
            'Original content could not be loaded.',
          );
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.textContent = tr('重试', 'Retry');
          retry.onclick = () => void load();
          body.append(retry);
        } finally {
          loading = false;
        }
      };
      original.addEventListener(
        'toggle',
        () => {
          void load();
        },
        { signal },
      );
    }
    if (document.activeElement === entryFocus) {
      target
        .querySelector<HTMLElement>('.reader-detail header h2')
        ?.focus({ preventScroll: true });
      window.scrollTo({ top: 0 });
    }
    if (view.reader?.mode === 'briefing') {
      const headers = [
        ...target.querySelectorAll<HTMLElement>(
          '.reader-field h3, .reader-field h4',
        ),
      ].filter(
        (heading) =>
          heading.parentElement?.classList.contains('reader-field') === false,
      );
      if (headers.length > 1) {
        const toc = document.createElement('nav');
        toc.className = 'reader-toc';
        toc.setAttribute('aria-label', tr('本期目录', 'In this issue'));
        for (const header of headers) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = header.textContent;
          button.onclick = () => header.scrollIntoView({ block: 'start' });
          toc.append(button);
        }
        target.querySelector('.reader-detail header')?.after(toc);
      }
    }
    await this.timeline(
      view,
      selected,
      target.querySelector<HTMLElement>('[data-reader-related]')!,
      signal,
    );
  }

  private async timeline(
    view: View,
    selected: Row,
    container: HTMLElement,
    signal: AbortSignal,
  ) {
    const key = storageKey(view, identity(view, selected));
    const relation = view.reader?.related;
    const related =
      relation && this.topic.views.find((entry) => entry.id === relation.view);
    const match = relation && scalar(field(selected, relation.localField));
    if (!relation || !related || !match) return;
    let timeline: Page;
    try {
      timeline = await rows(related, signal, {
        filter: { [relation.remoteField]: match },
        limit: 50,
      });
    } catch {
      if (!signal.aborted && container.isConnected) {
        container.innerHTML = `<p role="alert" class="reader-status">${tr('报道暂时无法读取，正文仍可阅读。', 'Reports could not be loaded. The article is still available.')}</p><button type="button">${tr('重试', 'Retry')}</button>`;
        container.querySelector('button')!.addEventListener(
          'click',
          (event) => {
            (event.currentTarget as HTMLButtonElement).disabled = true;
            void this.timeline(view, selected, container, signal);
          },
          { once: true, signal },
        );
      }
      return;
    }
    const reports = timeline.items.filter(
      (row) => storageKey(related, identity(related, row)) !== key,
    );
    if (!signal.aborted && reports.length) {
      const sources = [
        ...new Set(
          reports
            .map((row) => scalar(field(row, related.reader?.byline)))
            .filter(Boolean),
        ),
      ];
      container.innerHTML = `<div class="reader-report-heading"><h2>${tr('报道时间线', 'Coverage timeline')} <span>${reports.length}</span></h2>
        <div>${sources.length > 1 ? `<select aria-label="${tr('报道来源', 'Report source')}" data-report-source><option value="">${tr('全部来源', 'All sources')}</option>${sources.map((source) => `<option value="${esc(source)}">${esc(source)}</option>`).join('')}</select>` : ''}
        <select aria-label="${tr('报道排序', 'Report order')}" data-report-sort><option value="desc">${tr('最新在前', 'Newest first')}</option><option value="asc">${tr('最早在前', 'Oldest first')}</option></select></div></div><div data-reports></div>`;
      const render = () => {
        const source = container.querySelector<HTMLSelectElement>(
          '[data-report-source]',
        )?.value;
        const order =
          container.querySelector<HTMLSelectElement>(
            '[data-report-sort]',
          )!.value;
        const filtered = reports
          .filter(
            (row) =>
              !source || scalar(field(row, related.reader?.byline)) === source,
          )
          .sort((a, b) =>
            order === 'asc'
              ? when(related, a).localeCompare(when(related, b))
              : when(related, b).localeCompare(when(related, a)),
          );
        container.querySelector('[data-reports]')!.innerHTML = filtered
          .map((row) => this.card(related, row))
          .join('');
        this.observeMedia(signal);
      };
      container.addEventListener('change', render);
      render();
    } else if (!signal.aborted) container.innerHTML = '';
  }

  private async list(
    view: View,
    target: HTMLElement,
    signal: AbortSignal,
    q: string,
    offset: number,
    unread: boolean,
    facet: string,
    preset: string,
  ) {
    const config = view.reader?.filter;
    if (!config?.values.includes(facet)) facet = '';
    const presets = view.reader?.presets ?? [];
    const activePreset = presets.find(({ id }) => id === preset);
    preset = activePreset?.id ?? '';
    const filter = {
      ...activePreset?.where,
      ...(facet && config ? { [config.field]: facet } : {}),
    };
    const featured =
      !q &&
      !offset &&
      !unread &&
      !facet &&
      !preset &&
      this.topic.views.find((entry) => entry.id === view.reader?.highlight);
    const [page, highlights] = await Promise.all([
      rows(view, signal, { q, offset, filter, recent: true }),
      featured
        ? rows(featured, signal, { limit: 5, recent: true }).catch(
            () => undefined,
          )
        : undefined,
    ]);
    if (signal.aborted) return;
    const mode =
      view.reader?.mode ?? (view.layout === 'timeline' ? 'briefing' : 'feed');
    const items = unread
      ? page.items.filter(
          (row) => !this.read.has(storageKey(view, identity(view, row))),
        )
      : page.items;
    if (
      mode === 'briefing' &&
      !q &&
      !facet &&
      !preset &&
      !unread &&
      page.items.length
    ) {
      await this.issues(view, target, signal, offset, page);
      return;
    }
    const groups = new Map<string, Row[]>();
    for (const row of items) {
      const key = dateText(when(view, row));
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
    const cards =
      mode === 'feed'
        ? [...groups]
            .map(
              ([
                date,
                entries,
              ]) => `<details class="reader-day" data-day="${esc(date)}"${this.collapsedDays.has(date) ? '' : ' open'}>
        <summary><h2>${esc(date || tr('日期未知', 'Date unknown'))}</h2><span>${entries.length} ${tr('条', 'entries')}</span><span aria-hidden="true">⌄</span></summary>
        <div class="reader-day-items">${entries.map((row) => this.card(view, row)).join('')}</div></details>`,
            )
            .join('')
        : mode === 'ranking' && !offset && !q
          ? `<section class="reader-ranking-podium" aria-label="${tr('排名前三', 'Top three')}">${items
              .slice(0, 3)
              .map((row, index) => this.card(view, row, index + 1))
              .join('')}</section>${
              items.length > 3
                ? `<h2 class="reader-ranking-more">${tr('继续看', 'More rankings')} · 04–${items.length}</h2><div class="reader-ranking">${items
                    .slice(3)
                    .map((row, index) => this.card(view, row, index + 4))
                    .join('')}</div>`
                : ''
            }`
          : `<div class="reader-ranking">${items.map((row, index) => this.card(view, row, offset + index + 1)).join('')}</div>`;
    target.innerHTML = `<div class="reader-filter-bar">${
      presets.length
        ? `<nav class="reader-facets" aria-label="${tr('筛选预设', 'Filter presets')}">${[
            { id: '', label: tr('全部', 'All') },
            ...presets,
          ]
            .map(
              (option) =>
                `<a href="${esc(this.href(view.id, { q, unread, facet, preset: option.id }))}"${option.id === preset ? ' aria-current="true"' : ''}>${esc(option.label)}</a>`,
            )
            .join('')}</nav>`
        : ''
    }${
      config
        ? `<nav class="reader-facets" aria-label="${esc(config.label)}">${[
            '',
            ...config.values,
          ]
            .map(
              (option) =>
                `<a href="${esc(this.href(view.id, { q, unread, facet: option, preset }))}"${option === facet ? ' aria-current="true"' : ''}>${esc(option || tr('全部分类', 'All categories'))}</a>`,
            )
            .join('')}</nav>`
        : ''
    }${
      mode === 'feed'
        ? `<a class="reader-unread" href="${esc(this.href(view.id, { q, facet, preset, unread: !unread }))}"${unread ? ' aria-current="true"' : ''}>
      <span class="reader-unread-indicator" aria-hidden="true"></span>
      ${unread ? tr('显示全部', 'Show all') : tr('只看未读', 'Unread only')}</a>`
        : ''
    }</div><div class="reader-feed-layout">${
      featured && highlights?.items.length
        ? `<details class="reader-highlight"${this.root.clientWidth > 640 ? ' open' : ''}><summary><h2>${esc(featured.title)}</h2>
      <a href="${this.href(featured.id)}">${tr('查看全部', 'View all')} →</a></summary><ol>${highlights.items
        .map((row, index) => {
          const count = Number(field(row, featured.reader?.coverageCount));
          return `<li><span class="reader-hot-rank">${index + 1}</span><a href="${esc(this.href(featured.id, { item: identity(featured, row) }))}">${esc(title(featured, row))}</a>${Number.isSafeInteger(count) && count > 1 ? `<span class="reader-hot-coverage">${tr(`${count} 篇报道`, `${count} reports`)}</span>` : ''}${this.metric(featured, row)}</li>`;
        })
        .join('')}</ol></details>`
        : ''
    }
      <div class="reader-feed-stream">${view.reader?.recentHours ? `<p class="reader-meta">${tr(`过去 ${view.reader.recentHours} 小时`, `Past ${view.reader.recentHours} hours`)}</p>` : ''}

      ${cards || `<div class="reader-status" role="status"><p>${q ? tr('没有匹配的结果。', 'No matches.') : tr('此页暂无内容。', 'Nothing on this page.')}</p>${q || facet || preset || unread || offset ? `<a href="${esc(this.href(view.id))}">${tr('清除筛选，查看全部', 'Clear filters and show all')}</a>` : ''}</div>`}
      ${
        offset || page.nextOffset !== null
          ? `<nav class="reader-pages" aria-label="${tr('分页', 'Pagination')}">
        ${offset ? `<a href="${esc(this.href(view.id, { q, unread, facet, preset, offset: Math.max(0, offset - pageSize) }))}">${tr('上一页', 'Previous')}</a>` : ''}
        ${page.nextOffset !== null ? `<a href="${esc(this.href(view.id, { q, unread, facet, preset, offset: page.nextOffset }))}">${tr('下一页', 'Next')}</a>` : ''}</nav>`
          : ''
      }</div></div>`;
    this.observeMedia(signal);
  }

  private async issues(
    view: View,
    target: HTMLElement,
    signal: AbortSignal,
    offset: number,
    page?: Page,
  ) {
    page ??= await rows(view, signal, { offset });
    if (signal.aborted) return;
    const selected =
      this.state().get('item') ??
      (page.items[0] && identity(view, page.items[0]));
    if (!selected) {
      target.innerHTML = `<p class="reader-status">${tr('暂无刊物。', 'No issues yet.')}</p>`;
      return;
    }
    const months = new Map<string, Row[]>();
    for (const row of page.items) {
      const stamp = new Date(when(view, row));
      const month = Number.isFinite(stamp.valueOf())
        ? new Intl.DateTimeFormat(tr('zh-CN', 'en-US'), {
            year: 'numeric',
            month: 'long',
          }).format(stamp)
        : tr('日期未知', 'Unknown date');
      months.set(month, [...(months.get(month) ?? []), row]);
    }
    target.innerHTML = `<div class="reader-issue-layout"><aside><details class="reader-archive-panel"${window.matchMedia('(max-width: 850px)').matches ? '' : ' open'}><summary>${tr('往期刊物', 'Issue archive')}</summary><nav class="reader-archive" aria-label="${tr('往期刊物', 'Issue archive')}">${[...months].map(([month, entries], index) => `<details${index === 0 || entries.some((row) => identity(view, row) === selected) ? ' open' : ''}><summary>${esc(month)} <span>${entries.length}</span></summary>${entries.map((row) => `<a href="${esc(this.href(view.id, { item: identity(view, row), offset }))}"${identity(view, row) === selected ? ' aria-current="true"' : ''}><time>${esc(dateText(when(view, row)))}</time><span>${esc(title(view, row))}</span></a>`).join('')}</details>`).join('')}</nav>${offset || page.nextOffset !== null ? `<nav class="reader-pages" aria-label="${tr('往期分页', 'Archive pages')}">${offset ? `<a href="${esc(this.href(view.id, { offset: Math.max(0, offset - pageSize) }))}">${tr('较新刊期', 'Newer issues')}</a>` : ''}${page.nextOffset !== null ? `<a href="${esc(this.href(view.id, { offset: page.nextOffset }))}">${tr('更早刊期', 'Older issues')}</a>` : ''}</nav>` : ''}</details></aside><div class="reader-issue-current"></div></div>`;
    await this.detail(
      view,
      selected,
      target.querySelector<HTMLElement>('.reader-issue-current')!,
      signal,
    );
  }

  async show() {
    this.originalRequest?.abort();
    this.request?.abort();
    this.mediaObserver?.disconnect();
    this.mediaCache.clear();
    const controller = new AbortController();
    this.request = controller;
    const state = this.state();
    const picked = state.get('view') ?? this.topic.views[0]?.id;
    const view =
      this.topic.views.find((entry) => entry.id === picked) ??
      this.topic.views[0];
    const selected = picked === savedView ? picked : (view?.id ?? '');
    const item = state.get('item');
    const returning =
      !item &&
      topicHref(this.topic.id, state) === this.listHash &&
      Boolean(this.root.querySelector('.reader-detail')) &&
      (this.root.contains(document.activeElement) ||
        document.activeElement === document.body);
    const q = (state.get('q') ?? '').trim().slice(0, 300);
    const offset = Math.max(
      0,
      Math.min(100000, Number.parseInt(state.get('offset') ?? '', 10) || 0),
    );
    this.shell(view, selected, q);
    const entryFocus = document.activeElement;
    const target = this.root.querySelector<HTMLElement>(
      '[data-reader-content]',
    )!;
    try {
      if (selected === savedView) {
        target.innerHTML = this.saved.size
          ? `<ul class="reader-saved">${[...this.saved.values()]
              .reverse()
              .map(
                (entry) =>
                  `<li><a href="${esc(this.href(entry.view, { item: entry.item }))}">${esc(entry.title)}</a></li>`,
              )
              .join('')}</ul>`
          : `<p class="reader-status">${tr('还没有添加稍后阅读的内容。', 'No saved entries.')}</p>`;
      } else if (view) {
        if (item) {
          if (view.reader?.mode === 'briefing' && !q)
            await this.issues(view, target, controller.signal, offset);
          else await this.detail(view, item, target, controller.signal);
        } else
          await this.list(
            view,
            target,
            controller.signal,
            q,
            offset,
            state.get('unread') === '1',
            state.get('facet') ?? '',
            state.get('preset') ?? '',
          );
      } else target.textContent = tr('暂无阅读视图。', 'No reading views.');
      if (
        !item &&
        !controller.signal.aborted &&
        document.activeElement === entryFocus
      ) {
        window.scrollTo({
          top:
            topicHref(this.topic.id, this.state()) === this.listHash
              ? this.listPosition
              : 0,
        });
        if (returning) {
          const origin = [
            ...this.root.querySelectorAll<HTMLAnchorElement>('a[href]'),
          ].find((link) => link.hash === this.listTarget);
          const destination =
            origin ??
            this.root.querySelector<HTMLInputElement>('input[type="search"]');
          destination?.focus({ preventScroll: true });
          if (destination) {
            const bounds = destination.getBoundingClientRect();
            const top = Math.max(
              0,
              document
                .querySelector('.platform-mobile-navigation')
                ?.getBoundingClientRect().bottom ?? 0,
            );
            if (bounds.top < top || bounds.bottom > window.innerHeight)
              destination.scrollIntoView({ block: 'center' });
          }
        }
      }
      if (state.has('original') && !controller.signal.aborted)
        await this.openCitedOriginal(state);
    } catch (error) {
      if (!controller.signal.aborted)
        target.innerHTML = `<p role="alert" class="reader-status">${esc((error as Error).message)}</p><button type="button" data-retry>${tr('重试', 'Retry')}</button>`;
    } finally {
      if (!controller.signal.aborted)
        this.root
          .querySelector<HTMLElement>('#reader-main')
          ?.removeAttribute('aria-busy');
    }
  }
}
