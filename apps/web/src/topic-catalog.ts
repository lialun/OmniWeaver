import { mountMedia, mountVideo, type MediaAttachment } from './catalog-media';
import { createClientId } from './client-id';
import { textPreview } from './text-preview';
import { distinctReadingFields } from './reading-fields';
import { activeLanguage } from './i18n';
import {
  api,
  esc,
  present,
  safeUrl,
  type CatalogOptions,
  type Field,
  type Row,
  type Topic,
  type Value,
  type View,
} from './topic-reader';
import './topic-catalog.css';
import type {
  TopicReadingContext,
  TopicReadingSurface,
} from './topic-location';

const pageSize = 20;
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const locale = () => tr('zh-CN', 'en-US');
const number = (value: number) => new Intl.NumberFormat(locale()).format(value);
const raw = (value: unknown): string => {
  if (Array.isArray(value)) return value.map(raw).filter(Boolean).join(' · ');
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : '';
};
function cardExcerpt(text: string, label?: string) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const lead =
    lines.find(
      (line) =>
        line !== label &&
        !/^(?:核心结论|内容纪要|视频内容纪要|摘要|summary|key takeaway)[:：]?$/i.test(
          line,
        ),
    ) ?? '';
  const content = lead.replace(
    /^(?:核心结论|内容纪要|摘要|summary|key takeaway)[:：]\s*/i,
    '',
  );
  const firstSentence = content.split(
    /(?<=[。！？][”’」』]?)\s*|(?<=[.!?])\s+/,
    1,
  )[0];
  return textPreview(firstSentence, 112);
}

function readingParagraphs(value: unknown): string {
  const paragraphs: string[] = [];
  const segmenter = new Intl.Segmenter(locale(), { granularity: 'sentence' });
  for (const paragraph of raw(value).split(/\r?\n(?:[ \t]*\r?\n)*/)) {
    if (!paragraph.trim()) continue;
    if (paragraph.length <= 240) {
      paragraphs.push(paragraph);
      continue;
    }
    let group = '';
    for (const { segment } of segmenter.segment(paragraph)) {
      group += segment;
      if (group.length >= 140) {
        paragraphs.push(group);
        group = '';
      }
    }
    if (group.trim()) paragraphs.push(group);
  }
  return paragraphs
    .map((paragraph) => '<p>' + esc(paragraph.trim()) + '</p>')
    .join('');
}

const arrow = '<span aria-hidden="true">↗</span>';
const chevron = '<span aria-hidden="true">›</span>';
const icon = (path: string) =>
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
  path +
  '</svg>';
const searchIcon = icon(
  '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/>',
);
const downloadIcon = icon('<path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/>');
const borderIcon = icon(
  '<rect x="5" y="4" width="14" height="16" rx="2"/><path d="M9 9h6m-6 4h6"/>',
);

type Page = { items: Row[]; nextOffset: number | null; total?: number };
type Info = { label: string; value: unknown };
type Input = {
  where?: Value;
  q?: string;
  offset?: number;
  limit?: number;
  sort?: View['orderBy'];
  key?: string;
  count?: boolean;
  requiredField?: string;
  itemField?: string;
};

function rows(
  tableId: string,
  signal: AbortSignal,
  {
    where,
    q,
    offset = 0,
    limit = pageSize,
    sort,
    key,
    count,
    requiredField,
    itemField,
  }: Input = {},
) {
  const query = new URLSearchParams({
    offset: String(offset),
    limit: String(limit),
    ...(where && { where: JSON.stringify(where) }),
    ...(q && { query: q }),
    ...(sort && { sortField: sort.field, sortDirection: sort.direction }),
    ...(key && { key }),
    ...(count && { includeTotal: 'true' }),
    ...(requiredField && { requiredField }),
    ...(itemField && { itemField }),
  });
  return api<Page>(
    '/tables/' + encodeURIComponent(tableId) + '/rows?' + query,
    signal,
  );
}

function formatCell(data: unknown, format: Field['format']): string {
  if (typeof data === 'boolean')
    return data
      ? '<span class="tc-available"><i></i>' +
          tr('可播放', 'Available') +
          '</span>'
      : '<span class="tc-unavailable">' +
          tr('无本地视频', 'No local video') +
          '</span>';
  if (data == null || data === '')
    return '<span class="tc-unavailable">—</span>';
  if (format === 'date') {
    const date = new Date(raw(data));
    if (Number.isFinite(date.valueOf())) {
      return (
        '<time datetime="' +
        esc(date.toISOString()) +
        '">' +
        new Intl.DateTimeFormat(locale(), {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        }).format(date) +
        '</time>'
      );
    }
  }
  if (format === 'number' && typeof data === 'number') return number(data);
  if (format === 'badge')
    return (
      '<span class="tc-badge" title="' +
      esc(raw(data)) +
      '">' +
      esc(raw(data)) +
      '</span>'
    );
  if (format === 'link') {
    const url = safeUrl(data);
    if (url)
      return (
        '<a href="' +
        esc(url.href) +
        '" target="_blank" rel="noopener noreferrer">' +
        esc(url.href) +
        '</a>'
      );
  }
  if (format === 'markdown') return present(data, format);
  return esc(raw(data));
}

function catalogInfo(view: View, signal: AbortSignal): Promise<Info[]> {
  const info = view.reader?.catalog?.info;
  if (!info) return Promise.resolve([]);
  return rows(info.tableId, signal, { key: info.key, limit: 1 }).then(
    (result) => {
      const data = result.items[0]?.value.info;
      return Array.isArray(data)
        ? data.filter(
            (record): record is Info =>
              record && typeof record.label === 'string',
          )
        : [];
    },
  );
}

export class TopicCatalog implements TopicReadingSurface {
  private readonly lifetime = new AbortController();
  private mediaOpener?: HTMLElement;
  private mediaNativeReturn: Element | null = null;
  private recordRequest?: AbortController;
  private mediaObserver?: IntersectionObserver;
  private moreObserver?: IntersectionObserver;
  private loadingMore = false;
  private nextPage?: Promise<void>;
  private mediaQueue: (() => Promise<void>)[] = [];
  private mediaActive = 0;
  private mediaCache = new Map<
    string,
    Promise<{ attachments?: MediaAttachment[] }>
  >();
  private returnKey?: string;
  private listPosition = 0;
  private openedFromList = false;
  private recordEntry = '';
  private page?: { view: View; data: Page; offset: number };
  private pageQuery = '';
  private request?: AbortController;
  private dialogRequest?: AbortController;
  private state = new URLSearchParams();
  private readonly sources: View[];
  private readonly list: HTMLElement;
  private readonly dialog: HTMLDialogElement;

  constructor(
    private root: HTMLElement,
    private topic: Topic,
    private context: TopicReadingContext,
    private viewNavigation?: HTMLElement,
  ) {
    this.sources = topic.views.filter((view) => view.reader?.catalog);
    root.innerHTML = `<div class="tc-shell tc-embedded"><div class="tc-main" id="catalog-main"></div>
      <dialog class="tc-dialog" aria-label="${tr('记录详情', 'Record details')}"></dialog></div>`;
    this.list = root.querySelector('.tc-main')!;
    this.dialog = root.querySelector('dialog')!;
    this.dialog.addEventListener('click', (event) => {
      if (event.target !== this.dialog) return;
      const rect = this.dialog.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
        this.dialog.close();
    });
    this.dialog.addEventListener('close', () => {
      if (this.dialog.open) return;
      const returnFocus = this.mediaOpener;
      const ownsFocus = document.activeElement === document.body ||
        document.activeElement === this.mediaNativeReturn ||
        this.dialog.contains(document.activeElement);
      this.mediaOpener = undefined;
      this.mediaNativeReturn = null;
      this.dialogRequest?.abort();
      if (this.dialog.classList.contains('tc-media-dialog')) {
        this.recordRequest?.abort();
        window.scrollTo({ top: this.listPosition });
      }
      this.dialog.querySelectorAll('video').forEach((video) => video.pause());
      this.dialog.classList.remove('tc-media-dialog');
      this.dialog.replaceChildren();
      if (ownsFocus && returnFocus?.isConnected && returnFocus.checkVisibility())
        returnFocus.focus();
    });
    root.addEventListener(
      'submit',
      (event) => {
        if (
          !(event.target instanceof HTMLFormElement) ||
          !event.target.matches('.tc-search')
        )
          return;
        event.preventDefault();
        this.navigate(
          'q',
          String(new FormData(event.target).get('q') ?? '')
            .trim()
            .slice(0, 160),
        );
      },
      { signal: this.lifetime.signal },
    );
    root.addEventListener(
      'change',
      (event) => {
        const select = event.target;
        if (
          select instanceof HTMLSelectElement &&
          select.closest('.tc-controls')
        )
          this.navigate(select.name, select.value);
      },
      { signal: this.lifetime.signal },
    );
    root.addEventListener(
      'click',
      (event) => {
        if (!(event.target instanceof Element)) return;
        const button = event.target.closest<HTMLButtonElement>('button');
        const view = this.activeView();
        if (!button) return;
        if (button.dataset.density)
          this.navigate('display', button.dataset.density);
        if (button.matches('[data-clear-filters]')) {
          const state = new URLSearchParams(this.state);
          for (const key of [...state.keys()]) {
            if (key === 'q' || key === 'offset' || key.startsWith('filter-'))
              state.delete(key);
          }
          this.writeState(state);
        }
        if (button.matches('[data-close]')) this.dialog.close();
        if (button.matches('[data-info]')) void this.openInfo(view);
        if (button.matches('[data-export]')) void this.export(view, button);
        if (button.matches('[data-reload]')) void this.route();
        if (button.dataset.offset != null)
          this.navigate('offset', button.dataset.offset);
        if (button.hasAttribute('data-record-back')) this.backToList();
        if (button.dataset.adjacent)
          void this.adjacent(button.dataset.adjacent === 'next' ? 1 : -1);
        if (button.hasAttribute('data-media-more'))
          void this.mediaNeighbor(view, button);
        if (button.dataset.mediaNeighbor) {
          const key = button.dataset.mediaNeighbor;
          void this.openMediaRecord(view, key);
        }
        if (button.dataset.record && view.reader?.catalog?.layout === 'media') {
          void this.openMediaRecord(view, button.dataset.record, button);
          return;
        }
        if (button.dataset.record) {
          this.returnKey = button.dataset.record;
          this.listPosition = window.scrollY;
          this.openedFromList = true;
          this.state.set('item', button.dataset.record);
          this.recordEntry = this.state.toString();
          this.writeState(this.state);
        }
      },
      { signal: this.lifetime.signal },
    );
  }

  show() {
    return this.route();
  }

  dispose() {
    this.mediaObserver?.disconnect();
    this.moreObserver?.disconnect();
    this.mediaQueue = [];
    this.lifetime.abort();
    this.request?.abort();
    this.dialogRequest?.abort();
    this.recordRequest?.abort();
    if (this.dialog.open) this.dialog.close();
    this.root.querySelectorAll('video').forEach((video) => video.pause());
  }

  private writeState(state: URLSearchParams, replace = false) {
    this.context.navigate(new URLSearchParams(state), replace);
  }

  private activeView() {
    return (
      this.sources.find((view) => view.id === this.state.get('view')) ??
      this.sources[0]
    );
  }

  private navigate(name: string, value: string) {
    const state = new URLSearchParams(this.state);
    state.set('view', this.activeView().id);
    state.delete('item');
    if (name !== 'offset') state.delete('offset');
    if (value && value !== '0') state.set(name, value);
    else state.delete(name);
    this.writeState(state);
  }

  private query(view: View) {
    const catalog = view.reader!.catalog!;
    const where = { ...view.where };
    for (const filter of catalog.filters ?? []) {
      const position = Number(this.state.get('filter-' + filter.field)) - 1;
      if (filter.options[position])
        where[filter.field] = filter.options[position].value;
    }
    const sort =
      catalog.sorts?.[Number(this.state.get('sort')) - 1] ?? view.orderBy;
    return {
      where,
      sort,
      requiredField: view.requiredField,
      itemField: view.itemField,
      q: (this.state.get('q') ?? '').slice(0, 160),
    };
  }

  async route() {
    this.mediaObserver?.disconnect();
    this.mediaObserver = undefined;
    this.moreObserver?.disconnect();
    this.mediaQueue = [];
    this.mediaCache.clear();
    this.loadingMore = false;
    this.nextPage = undefined;
    const next = this.context.state();
    this.state = next;
    if (this.dialog.open) this.dialog.close();
    this.recordRequest?.abort();
    this.root.querySelectorAll('video').forEach((video) => video.pause());
    this.request?.abort();
    this.request = new AbortController();
    const signal = this.request.signal;
    const view = this.activeView();
    const catalog = view.reader!.catalog!;
    const query = this.query(view);
    const rawOffset = Number(this.state.get('offset'));
    const offset =
      Number.isSafeInteger(rawOffset) && rawOffset > 0 && rawOffset <= 1000000
        ? rawOffset
        : 0;
    const queryKey = JSON.stringify({ view: view.id, ...query, offset });
    const key = next.get('item');
    if (!key || this.recordEntry !== next.toString())
      this.openedFromList = false;
    if (key) {
      this.list.innerHTML = `<div class="tc-record-toolbar"><button type="button" data-record-back>← ${tr('返回列表', 'Back to list')}</button><span>${esc(view.title)}</span><div data-neighbors></div></div>
        <article class="tc-record-page" aria-label="${tr('内容详情', 'Content details')}"><p class="tc-message">${tr('正在读取…', 'Loading…')}</p></article>`;
      window.scrollTo({ top: 0 });
      const adjacentPage =
        this.pageQuery === queryKey && this.page
          ? Promise.resolve(this.page.data)
          : rows(view.tableId, signal, { ...query, offset, count: true });
      await Promise.all([
        this.openRecord(view, key, true),
        adjacentPage
          .then((data) => {
            if (signal.aborted) return;
            this.page = { view, data, offset };
            this.pageQuery = queryKey;
            this.neighbors(key);
          })
          .catch(() => {}),
      ]);
      return;
    }
    const filters = catalog.filters ?? [];
    this.list.innerHTML = `<div class="tc-title">
      ${this.viewNavigation ? '' : `<h1>${esc(this.topic.name)}</h1>`}
      <div class="tc-actions"><div class="tc-density" role="group" aria-label="${tr('显示方式', 'Display mode')}">
        <button type="button" data-density="reading" aria-pressed="${this.state.get('display') !== 'table'}">${catalog.layout === 'media' ? tr('卡片', 'Cards') : tr('列表', 'List')}</button>
        <button type="button" data-density="table" aria-pressed="${this.state.get('display') === 'table'}">${tr('表格', 'Table')}</button></div>
        ${
          catalog.info || catalog.exportName
            ? `<details class="tc-more-actions"><summary>${tr('更多', 'More')} ···</summary><div>
        ${catalog.info ? `<button type="button" data-info>${borderIcon}${tr('来源说明', 'Source notes')}</button>` : ''}
        ${catalog.exportName ? `<button type="button" data-export>${downloadIcon}${tr('导出 Excel', 'Export Excel')}</button>` : ''}</div></details>`
            : ''
        }
      </div></div>
      <div data-catalog-navigation></div><section class="tc-results" aria-label="${tr('记录清单', 'Records')}">
        <div class="tc-controls">
          <form class="tc-search" role="search"><label>${searchIcon}<input name="q" type="search" maxlength="160" placeholder="${tr('搜索当前来源', 'Search this source')}" aria-label="${tr('搜索当前来源', 'Search this source')}" value="${esc(query.q)}"></label><button type="submit">${tr('搜索', 'Search')}</button></form>
          <details class="tc-filter-menu"><summary>${tr('筛选与排序', 'Filter and sort')}${[...this.state.keys()].some((key) => key.startsWith('filter-') || key === 'sort') ? ' · ' + [...this.state.keys()].filter((key) => key.startsWith('filter-') || key === 'sort').length : ''}</summary><div class="tc-selects">
          ${filters
            .map((filter) =>
              this.select(
                'filter-' + filter.field,
                filter.label,
                filter.options.map((option) => option.label),
              ),
            )
            .join('')}
          ${
            catalog.sorts?.length
              ? this.select(
                  'sort',
                  tr('排序', 'Sort'),
                  catalog.sorts.map((sort) => sort.label),
                  tr('默认', 'Default'),
                )
              : ''
          }
          </div></details></div>
        <div class="tc-data" aria-live="polite" aria-busy="true"><p class="tc-message">${tr('正在读取记录…', 'Loading records…')}</p></div>
      </section>`;
    if (this.viewNavigation)
      this.list
        .querySelector('[data-catalog-navigation]')!
        .append(this.viewNavigation);
    const data = this.list.querySelector<HTMLElement>('.tc-data')!;
    try {
      const result = await rows(view.tableId, signal, {
        ...query,
        offset,
        count: true,
      });
      if (!signal.aborted) {
        this.renderRows(data, view, result, offset);
        this.page = { view, data: result, offset };
        this.pageQuery = queryKey;
        if (this.returnKey) {
          this.list
            .querySelector<HTMLElement>(
              '[data-record="' + CSS.escape(this.returnKey) + '"]',
            )
            ?.focus({ preventScroll: true });
          window.scrollTo({ top: this.listPosition });
          this.returnKey = undefined;
        }
      }
    } catch {
      if (!signal.aborted) data.innerHTML = this.error();
    } finally {
      data.setAttribute('aria-busy', 'false');
    }
  }

  private sameText(a: string, b: string) {
    const normalize = (s: string) =>
      s.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
    return !!normalize(a) && normalize(a) === normalize(b);
  }

  private cardTitle(title: string) {
    const first = title.split(/\n|(?<=[。！？])/, 1)[0].trim();
    return textPreview(first, 72);
  }

  private pumpMedia() {
    while (this.mediaActive < 4 && this.mediaQueue.length) {
      const job = this.mediaQueue.shift()!;
      this.mediaActive++;
      void job().finally(() => {
        this.mediaActive--;
        this.pumpMedia();
      });
    }
  }

  private appendMediaRows(target: HTMLElement, view: View, page: Page) {
    const signal = this.request!.signal;
    const grid = target.querySelector<HTMLElement>('.tc-media-grid')!;
    const catalog = view.reader!.catalog!;
    const heading = view.fields[0];
    const newCards: HTMLElement[] = [];
    const known = new Set(
      [...grid.children].map((child) => (child as HTMLElement).dataset.key),
    );
    for (const row of page.items) {
      if (known.has(row.key)) continue;
      known.add(row.key);
      const title = raw(row.value[heading.key]) || tr('无标题', 'Untitled');
      const summaryKey = raw(row.value[view.reader?.summary ?? '']).trim()
        ? view.reader?.summary
        : view.reader?.note;
      const preview = document.createElement('template');
      preview.innerHTML = present(row.value[summaryKey ?? ''], 'markdown');
      preview.content
        .querySelectorAll('br, p, li, h1, h2, h3, h4')
        .forEach((block) => block.after(document.createTextNode('\n')));
      const plain = preview.content.textContent ?? '';
      const duplicate = this.sameText(plain, title);
      const label = view.fields.find(
        (field) => field.key === summaryKey,
      )?.label;
      const excerpt = cardExcerpt(plain, label);
      const card = document.createElement('li');
      card.dataset.key = row.key;
      card.className = 'tc-media-card';
      const date = view.reader?.date;
      const byline = view.reader?.byline;
      const titleId = 'catalog-title-' + createClientId();
      const actionId = 'catalog-action-' + createClientId();
      card.innerHTML = `<article><div class="tc-visual"><div class="tc-visual-empty">${tr('正在读取媒体…', 'Loading media…')}</div></div>
        <div class="tc-media-copy"><div class="tc-media-byline">${byline ? `<span>${esc(raw(row.value[byline]))}</span>` : ''}${date && row.value[date] ? formatCell(row.value[date], 'date') : ''}</div>
        <h2 id="${titleId}">${esc(this.cardTitle(title))}</h2>
        ${excerpt && !duplicate ? `<p class="tc-insight"><span>${esc(excerpt)}</span></p>` : ''}
        <div class="tc-card-footer"><span>${catalog.columns
          .filter(
            (key) =>
              key !== heading.key &&
              key !== date &&
              key !== byline &&
              key !== catalog.durationField,
          )
          .map((key) => view.fields.find((f) => f.key === key)!)
          .filter(
            (f) =>
              f.format === 'number' && typeof row.value[f.key] === 'number',
          )
          .slice(0, 2)
          .map((f) => esc(f.label) + ' ' + number(row.value[f.key] as number))
          .join(
            ' · ',
          )}</span><button type="button" data-record="${esc(row.key)}" aria-labelledby="${actionId} ${titleId}"><span id="${actionId}">${tr('展开阅读', 'Read more')}</span> <span aria-hidden="true">↗</span></button></div></div></article>`;
      grid.append(card);
      newCards.push(card);
    }
    if (!this.mediaObserver) {
      this.mediaObserver = new IntersectionObserver(
        (entries, observer) => {
          if (signal.aborted) return;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            observer.unobserve(entry.target);
            const card = entry.target as HTMLElement;
            const row =
              this.page?.data.items.find((r) => r.key === card.dataset.key) ??
              page.items.find((r) => r.key === card.dataset.key);
            this.mediaQueue.push(async () => {
              if (signal.aborted || !row) return;
              const media = card.querySelector<HTMLElement>('.tc-visual')!;
              const id = row.value[view.itemField ?? ''];
              try {
                let attachments: MediaAttachment[] = [];
                if (typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)) {
                  let pending = this.mediaCache.get(id);
                  if (!pending) {
                    pending = api<{ attachments?: MediaAttachment[] }>(
                      '/items/' + id,
                      signal,
                    );
                    this.mediaCache.set(id, pending);
                  }
                  attachments = (await pending).attachments ?? [];
                }
                if (!signal.aborted && card.isConnected)
                  mountMedia(media, attachments, {
                    title: this.cardTitle(raw(row.value[heading.key])),
                    duration: row.value[catalog.durationField ?? ''],
                    open: row.key,
                  });
              } catch {
                if (!signal.aborted && card.isConnected) {
                  media.innerHTML = `<div class="tc-visual-empty">${tr('媒体读取失败', 'Could not load media')}<button type="button" data-record="${esc(row.key)}">${tr('展开重试', 'Open to retry')}</button></div>`;
                }
              }
            });
          }
          this.pumpMedia();
        },
        { rootMargin: '200px' },
      );
    }
    newCards.forEach((card) => this.mediaObserver!.observe(card));
    this.moreObserver?.disconnect();
    const more = target.querySelector<HTMLElement>('.tc-load-more')!;
    more.innerHTML =
      page.nextOffset == null
        ? `<span>${tr('已展示全部', 'All loaded')} ${number(grid.children.length)} ${tr('条内容', 'records')}</span>`
        : `<button type="button">${tr('加载更多', 'Load more')}</button>`;
    if (page.nextOffset != null) {
      const load = async () => {
        if (this.loadingMore || signal.aborted) return;
        this.loadingMore = true;
        this.moreObserver?.disconnect();
        const button = more.querySelector<HTMLButtonElement>('button')!;
        button.disabled = true;
        button.textContent = tr('正在加载…', 'Loading…');
        try {
          await this.loadNextMediaPage(view);
        } catch {
          if (!signal.aborted) {
            button.disabled = false;
            button.textContent = tr('加载失败，点击重试', 'Load failed. Retry');
          }
        } finally {
          if (!signal.aborted) this.loadingMore = false;
        }
      };
      more
        .querySelector('button')!
        .addEventListener('click', () => void load());
      this.moreObserver = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) void load();
        },
        { rootMargin: '300px' },
      );
      this.moreObserver.observe(more);
    }
  }

  private loadNextMediaPage(view: View): Promise<void> {
    if (this.nextPage) return this.nextPage;
    const signal = this.request!.signal;
    const offset = this.page?.data.nextOffset;
    if (offset == null || signal.aborted) return Promise.resolve();
    const pending = (async () => {
      const next = await rows(view.tableId, signal, {
        ...this.query(view),
        offset,
        count: true,
      });
      if (signal.aborted) return;
      if (
        next.nextOffset != null &&
        (next.nextOffset <= offset || !next.items.length)
      )
        throw new Error('Invalid pagination');
      const items = new Map(
        (this.page?.data.items ?? []).map((row) => [row.key, row]),
      );
      next.items.forEach((row) => items.set(row.key, row));
      this.page = {
        view,
        offset: 0,
        data: { ...next, items: [...items.values()] },
      };
      const target = this.list.querySelector<HTMLElement>('.tc-media-data');
      if (target) this.appendMediaRows(target, view, next);
    })().finally(() => {
      if (this.nextPage === pending) this.nextPage = undefined;
    });
    this.nextPage = pending;
    return pending;
  }

  private async mediaNeighbor(view: View, button: HTMLButtonElement) {
    const signal = this.dialogRequest?.signal;
    const key = button.dataset.mediaMore;
    button.disabled = true;
    try {
      await this.loadNextMediaPage(view);
      const items = this.page?.data.items ?? [];
      const next = items[items.findIndex((row) => row.key === key) + 1];
      if (next && !signal?.aborted && this.dialog.open)
        await this.openMediaRecord(view, next.key);
    } catch {
      if (!signal?.aborted) {
        button.disabled = false;
        button.textContent = tr('加载失败，重试', 'Load failed. Retry');
      }
    }
  }

  private async openMediaRecord(view: View, key: string, opener?: HTMLElement) {
    if (!this.dialog.open) {
      this.listPosition = window.scrollY;
      this.mediaOpener = opener;
      this.mediaNativeReturn = document.activeElement;
    }
    this.root.querySelectorAll('video').forEach((video) => video.pause());
    const { body } = this.openDialog(view.title);
    this.dialog.classList.add('tc-media-dialog');
    const items = this.page?.data.items ?? [];
    const index = items.findIndex((row) => row.key === key);
    const neighbors = `<div class="tc-overlay-neighbors">${index >= 0 ? `<span>${index + 1} / ${this.page?.data.total ?? items.length}</span>` : ''}${[
      [-1, tr('上一篇', 'Previous')],
      [1, tr('下一篇', 'Next')],
    ]
      .map(([delta, label]) => {
        const row = items[index + Number(delta)];
        return `<button type="button" ${row ? `data-media-neighbor="${esc(row.key)}"` : index >= 0 && delta === 1 && this.page?.data.nextOffset != null ? `data-media-more="${esc(key)}"` : 'disabled'}>${label}</button>`;
      })
      .join('')}</div>`;
    this.dialog
      .querySelector('[data-close]')!
      .insertAdjacentHTML('beforebegin', neighbors);
    body.innerHTML =
      '<article class="tc-record-page" aria-busy="true"></article>';
    await this.openRecord(
      view,
      key,
      true,
      body.querySelector<HTMLElement>('.tc-record-page')!,
    );
  }

  private select(
    name: string,
    label: string,
    options: string[],
    fallback = tr('全部', 'All'),
  ) {
    const selected = this.state.get(name) ?? '';
    return `<label><span>${esc(label)}</span><select aria-label="${esc(label)}" name="${esc(name)}"><option value="">${fallback}</option>
      ${options.map((option, index) => `<option value="${index + 1}"${selected === String(index + 1) ? ' selected' : ''}>${esc(option)}</option>`).join('')}</select></label>`;
  }

  private renderRows(
    target: HTMLElement,
    view: View,
    page: Page,
    offset: number,
  ) {
    const fields = view.reader!.catalog!.columns.map((key) =>
      view.fields.find((field) => field.key === key)!,
    );
    const total = page.total ?? offset + page.items.length;
    const footer = `<footer class="tc-pagination"><span>${page.items.length ? number(offset + 1) + '–' + number(offset + page.items.length) + ' / ' : ''}${number(total)} ${tr('条记录', 'records')}</span>
      <div><button type="button" data-offset="${Math.max(0, offset - pageSize)}"${offset ? '' : ' disabled'}>${tr('上一页', 'Previous')}</button>
      <button type="button" data-offset="${page.nextOffset ?? 0}"${page.nextOffset == null ? ' disabled' : ''}>${tr('下一页', 'Next')}</button></div></footer>`;
    if (!page.items.length) {
      target.innerHTML = `<p class="tc-message">${tr('没有符合当前条件的记录。', 'No records match these filters.')}</p>${[...this.state.keys()].some((key) => key === 'q' || key === 'offset' || key.startsWith('filter-')) ? `<button type="button" class="button secondary" data-clear-filters>${tr('清除筛选，查看全部', 'Clear filters and show all')}</button>` : ''}${footer}`;
      return;
    }
    if (
      this.state.get('display') !== 'table' &&
      view.reader?.catalog?.layout === 'media'
    ) {
      target.classList.add('tc-media-data');
      target.innerHTML =
        '<ul class="tc-media-grid"></ul><div class="tc-load-more" aria-live="polite"></div>';
      this.appendMediaRows(target, view, page);
      return;
    }
    if (this.state.get('display') !== 'table') {
      const summaryKey = view.reader?.summary;
      const heading = view.fields[0];
      const preview = (row: Row) => {
        const node = document.createElement('div');
        // present sanitizes Markdown before it reaches the DOM.
        const key = raw(row.value[summaryKey ?? '']).trim()
          ? summaryKey
          : view.reader?.note;
        node.innerHTML = present(row.value[key ?? ''], 'markdown');
        const label =
          key && raw(row.value[key]).trim() && key !== summaryKey
            ? view.fields.find((field) => field.key === key)?.label
            : '';
        return (
          (label ? label + ' · ' : '') +
          (node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)
        );
      };
      target.innerHTML = `<ul class="tc-card-list">
        ${page.items
          .map((row) => {
            const title =
              raw(row.value[heading.key]) || tr('无标题', 'Untitled');
            const excerpt = this.sameText(preview(row), title)
              ? ''
              : preview(row);
            const meta = fields
              .slice(1)
              .filter(
                (field) =>
                  row.value[field.key] != null && row.value[field.key] !== '',
              );
            return `<li><button type="button" class="tc-card" data-record="${esc(row.key)}">
            <strong>${esc(title)}</strong><span class="tc-card-meta">${meta
              .filter(
                (field) =>
                  field.format !== 'badge' &&
                  typeof row.value[field.key] !== 'boolean',
              )
              .map(
                (field) =>
                  `<span>${field.format === 'number' ? esc(field.label) + ' ' : ''}${formatCell(row.value[field.key], field.format === 'link' ? 'text' : field.format)}</span>`,
              )
              .join('')}</span>
            <span class="tc-card-state">${meta
              .filter(
                (field) =>
                  field.format === 'badge' ||
                  typeof row.value[field.key] === 'boolean',
              )
              .map((field) => formatCell(row.value[field.key], field.format))
              .join(
                '',
              )}</span>${excerpt ? `<span class="tc-card-excerpt">${esc(excerpt)}</span>` : ''}</button></li>`;
          })
          .join('')}</ul>${footer}`;
      return;
    }
    target.innerHTML = `<div class="tc-table-scroll"><table>
      <thead><tr>${fields.map((field) => `<th scope="col">${esc(field.label)}</th>`).join('')}</tr></thead>
      <tbody>${page.items
        .map(
          (row) =>
            `<tr>${fields
              .map((field, index) => {
                const rawValue = row.value[field.key];
                const value =
                  field.key === view.reader?.catalog?.durationField &&
                  (typeof rawValue !== 'number' || rawValue <= 0)
                    ? null
                    : rawValue;
                const role = field.format ?? 'text';
                if (!index)
                  return `<td class="tc-record-cell"><button class="tc-record" type="button" data-record="${esc(row.key)}"><span>${esc(raw(value) || tr('无标题', 'Untitled'))}</span>${chevron}</button></td>`;
                const empty = value == null || value === '';
                return `<td class="tc-cell-${role}${empty ? ' tc-cell-empty' : ''}" data-label="${esc(field.label)}">${formatCell(value, role)}</td>`;
              })
              .join('')}</tr>`,
        )
        .join('')}</tbody>
      </table></div>${footer}`;
  }

  private error(reload = true) {
    return `<p class="tc-message" role="alert">${tr('读取失败，请重试。', 'Loading failed. Try again.')}
      ${reload ? `<button type="button" data-reload>${tr('重试', 'Retry')}</button>` : ''}</p>`;
  }

  private openDialog(title: string) {
    this.recordRequest?.abort();
    this.dialogRequest?.abort();
    this.dialog.querySelectorAll('video').forEach((video) => video.pause());
    this.dialog.classList.remove('tc-media-dialog');
    this.dialogRequest = new AbortController();
    this.dialog.innerHTML = `<header class="tc-dialog-header"><p>${esc(title)}</p><button type="button" data-close autofocus aria-label="${tr('关闭', 'Close')}">×</button></header>
      <div class="tc-dialog-content"><p class="tc-message">${tr('正在读取…', 'Loading…')}</p></div>`;
    if (!this.dialog.open) this.dialog.showModal();
    return {
      body: this.dialog.querySelector<HTMLElement>('.tc-dialog-content')!,
      signal: this.dialogRequest.signal,
    };
  }

  private async openInfo(view: View) {
    const { body, signal } = this.openDialog(tr('来源说明', 'Source notes'));
    try {
      const info = await catalogInfo(view, signal);
      if (signal.aborted) return;
      const prose = (entry: Info) =>
        typeof entry.value === 'string' && entry.value.includes('\n');
      body.innerHTML = `<h2>${esc(view.title)}</h2>
        <dl class="tc-facts">${info
          .filter((entry) => !prose(entry))
          .map(
            ({ label, value }) =>
              `<div><dt>${esc(label)}</dt><dd>${formatCell(value, typeof value === 'number' ? 'number' : 'text')}</dd></div>`,
          )
          .join('')}</dl>
        ${info
          .filter(prose)
          .map(
            ({ label, value }) =>
              `<details class="tc-prompt"><summary>${esc(label)}</summary><div class="tc-prose">${esc(raw(value))}</div></details>`,
          )
          .join('')}`;
    } catch {
      if (!signal.aborted) body.innerHTML = this.error(false);
    }
  }

  private backToList() {
    if (this.openedFromList) {
      this.openedFromList = false;
      history.back();
      return;
    }
    this.state.delete('item');
    this.state.delete('section');
    this.writeState(this.state, true);
    void this.route();
  }

  private neighbors(key: string) {
    const target = this.list.querySelector('[data-neighbors]');
    const page = this.page;
    if (!target || !page) return;
    const index = page.data.items.findIndex((row) => row.key === key);
    if (index < 0) return;
    target.innerHTML = `<span>${number(page.offset + index + 1)} / ${number(page.data.total ?? page.offset + page.data.items.length)}</span>
      <button type="button" data-adjacent="previous" ${index > 0 || page.offset ? '' : 'disabled'}>${tr('上一篇', 'Previous entry')}</button>
      <button type="button" data-adjacent="next" ${index < page.data.items.length - 1 || page.data.nextOffset != null ? '' : 'disabled'}>${tr('下一篇', 'Next entry')}</button>`;
  }

  private async adjacent(direction: 1 | -1) {
    const page = this.page;
    if (!page || !this.request) return;
    const signal = this.request.signal;
    const index = page.data.items.findIndex(
      (row) => row.key === this.state.get('item'),
    );
    let row = page.data.items[index + direction];
    let offset = page.offset;
    try {
      if (!row) {
        offset =
          direction === 1
            ? (page.data.nextOffset ?? -1)
            : Math.max(0, page.offset - pageSize);
        if (offset < 0 || offset === page.offset) return;
        const result = await rows(page.view.tableId, signal, {
          ...this.query(page.view),
          offset,
          count: true,
        });
        row = direction === 1 ? result.items[0] : result.items.at(-1)!;
      }
      if (!row || signal.aborted) return;
      this.state.set('item', row.key);
      if (offset) this.state.set('offset', String(offset));
      else this.state.delete('offset');
      this.recordEntry = this.state.toString();
      this.writeState(this.state, true);
      void this.route();
    } catch {
      if (!signal.aborted)
        this.list
          .querySelector('[data-neighbors]')
          ?.insertAdjacentHTML('beforeend', this.error(false));
    }
  }

  private async openRecord(
    view: View,
    key: string,
    focus = false,
    overlay?: HTMLElement,
  ) {
    this.recordRequest?.abort();
    this.recordRequest = new AbortController();
    const signal = this.recordRequest.signal;
    const body =
      overlay ?? this.list.querySelector<HTMLElement>('.tc-record-page')!;
    const retryHadFocus = body.contains(document.activeElement);
    body.innerHTML = `<p class="tc-message" role="status" tabindex="-1">${tr('正在读取…', 'Loading…')}</p>`;
    if (retryHadFocus)
      body
        .querySelector<HTMLElement>('[role="status"]')!
        .focus({ preventScroll: true });
    try {
      const { items } = await rows(view.tableId, signal, {
        key,
        where: view.where,
        requiredField: view.requiredField,
        itemField: view.itemField,
        limit: 1,
      });
      const row = items[0];
      if (signal.aborted) return;
      if (!row) {
        body.removeAttribute('aria-busy');
        body.innerHTML = `<p class="tc-message">${tr('当前来源没有这条记录。', 'This record is unavailable in this source.')}</p>`;
        return;
      }
      const [heading, ...fields] = view.fields;
      const title = raw(row.value[heading.key]) || tr('无标题', 'Untitled');
      const textFields = fields.filter(
        (field) => field.format === 'prose' || field.format === 'markdown',
      );
      const availableText = textFields.filter((field) =>
        raw(row.value[field.key]).trim(),
      );
      const parts = distinctReadingFields(
        availableText.filter(
          (field) => !this.sameText(raw(row.value[field.key]), title),
        ),
        row.value,
        view.reader?.summary,
      );
      const details = fields.filter(
        (field) =>
          !textFields.includes(field) &&
          (!overlay || field.key !== view.reader?.catalog?.durationField),
      );
      const original = safeUrl(row.value[view.reader!.original ?? '']);
      const identifier = view.itemField && row.value[view.itemField];
      const hasMediaReference =
        typeof identifier === 'string' &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(identifier);
      const action = view.reader!.catalog!.action;
      const canRun =
        action &&
        typeof identifier === 'string' &&
        /^[a-f0-9-]{36}$/.test(identifier) &&
        Object.entries(action.where).every(
          ([field, value]) => row.value[field] === value,
        ) &&
        !Object.entries(action.hideWhen ?? {}).some(
          ([field, value]) => row.value[field] === value,
        );
      const summary = parts.find((field) => field.key === view.reader?.summary);
      const primary =
        summary && raw(row.value[summary.key])
          ? summary
          : (parts.find((field) => raw(row.value[field.key])) ??
            summary ??
            parts[0]);
      const section = parts.some(
        (field) => field.key === this.state.get('section'),
      )
        ? this.state.get('section')
        : primary?.key;
      const text = (field: Field, headingId?: string) => {
        const value = row.value[field.key];
        let content =
          overlay && field.format === 'prose'
            ? readingParagraphs(value)
            : formatCell(value, field.format);
        let heading = headingId
          ? `<h2 id="${headingId}" tabindex="-1">${esc(field.label)}</h2>`
          : '';
        if (headingId && field.format === 'markdown') {
          const template = document.createElement('template');
          template.innerHTML = content;
          const first = template.content.firstElementChild;
          if (
            first instanceof HTMLElement &&
            first.matches('h1, h2, h3, h4, h5, h6') &&
            this.sameText(first.textContent ?? '', field.label)
          ) {
            first.id = headingId;
            first.tabIndex = -1;
            content = template.innerHTML;
            heading = '';
          }
        }
        return `${heading}<div class="tc-prose${field.format === 'markdown' ? ' is-markdown' : ''}">${content}</div>`;
      };
      const date = view.reader?.date;
      const statusField = fields.find((field) => field.format === 'badge');
      const byline = raw(row.value[view.reader?.byline ?? '']);
      const originalLink = original
        ? `<a href="${esc(original.href)}" target="_blank" rel="noopener noreferrer">${tr('打开原页面', 'Open original')} ${arrow}</a>`
        : '';
      const runAction = canRun
        ? `<button type="button" data-run-action>${esc(action.label)}</button>`
        : '';
      const actionStatus = runAction
        ? '<span class="tc-action-status" role="status"></span>'
        : '';
      const facts = details.filter(
        (field) =>
          !overlay ||
          (row.value[field.key] != null &&
            row.value[field.key] !== '' &&
            field.key !== view.reader?.byline &&
            field.key !== date &&
            field !== statusField),
      );
      const recordFacts = facts.length
        ? `<details class="tc-expander" ${!overlay && !primary ? 'open' : ''}><summary>${tr('作品信息', 'Record information')}</summary>
            <dl class="tc-facts">${facts.map((field) => `<div><dt>${esc(field.label)}</dt><dd>${formatCell(row.value[field.key], field.format)}</dd></div>`).join('')}</dl>
          </details>`
        : '';
      const dateLabel =
        date && row.value[date] ? formatCell(row.value[date], 'date') : '';
      const statusLabel =
        statusField && row.value[statusField.key]
          ? formatCell(row.value[statusField.key], statusField.format)
          : '';
      const noText = availableText.length
        ? ''
        : `<p class="tc-empty-text">${tr('尚无正文内容', 'No readable text yet')}</p>`;

      if (overlay) {
        const ordered = summary
          ? [summary, ...parts.filter((field) => field !== summary)]
          : parts;
        body.innerHTML = `
          <aside class="tc-reading-stage" aria-label="${tr('作品媒体', 'Record media')}"><div data-media aria-live="polite"></div></aside>
          <div class="tc-reading-scroll" role="region" aria-label="${tr('正文', 'Reading text')}" tabindex="0">
            <header class="tc-reading-heading">
              <h1 tabindex="-1">${esc(title)}</h1>
              ${byline || dateLabel || originalLink ? `<div class="tc-record-context">${byline ? `<span>${esc(byline)}</span>` : ''}${dateLabel}${originalLink}</div>` : ''}
            </header>
            ${ordered.length > 1 ? `<nav class="tc-reading-nav" aria-label="${tr('跳转到正文段落', 'Jump to section')}">${ordered.map((field, index) => `<button type="button" data-section-jump="${index}">${esc(field.label)}</button>`).join('')}</nav>` : ''}
            <div class="tc-reading-copy">
              ${noText}
              ${ordered
                .map(
                  (
                    field,
                    index,
                  ) => `<section class="tc-reading-section${field === summary ? ' is-summary' : ''}">
                ${text(field, 'tc-reading-section-' + index)}
              </section>`,
                )
                .join('')}
              ${recordFacts}
              ${statusLabel || runAction ? `<footer class="tc-record-actions">${statusLabel}${runAction}${actionStatus}</footer>` : ''}
            </div>
          </div>`;
        const rememberPosition = this.preserveReadingPosition(body, signal);
        body
          .querySelectorAll<HTMLButtonElement>('[data-section-jump]')
          .forEach((button) => {
            button.addEventListener('click', () => {
              const heading = body.querySelector<HTMLElement>(
                '#tc-reading-section-' + button.dataset.sectionJump,
              )!;
              heading.scrollIntoView({ block: 'start' });
              heading.focus({ preventScroll: true });
              rememberPosition();
            });
          });
      } else {
        body.innerHTML = `<header class="tc-record-heading"><h1 tabindex="-1">${esc(title)}</h1>
          ${dateLabel || statusLabel ? `<div class="tc-record-context">${dateLabel}${statusLabel}</div>` : ''}</header>
          <div class="tc-record-layout"><div class="tc-article-body">
          ${originalLink || runAction ? `<div class="tc-record-actions">${originalLink}${runAction}${actionStatus}</div>` : ''}
          ${noText}
          ${parts.length > 1 ? `<nav class="tc-text-tabs" role="tablist" aria-label="${tr('正文内容', 'Content sections')}">${parts.map((field, index) => `<button type="button" role="tab" id="tc-text-tab-${index}" aria-controls="tc-text-panel-${index}" aria-selected="${field.key === section}" tabindex="${field.key === section ? '0' : '-1'}" data-text-field="${esc(field.key)}">${esc(field.label)}</button>`).join('')}</nav>` : ''}
          ${parts.map((field, index) => `<section class="tc-section" ${parts.length > 1 ? `role="tabpanel" aria-labelledby="tc-text-tab-${index}"` : 'aria-labelledby="tc-text-section-0"'} id="tc-text-panel-${index}" ${field.key === section ? '' : 'hidden'}>${text(field, parts.length === 1 ? 'tc-text-section-0' : undefined)}</section>`).join('')}
          ${recordFacts}
          </div>${hasMediaReference ? `<aside class="tc-media-column"><div data-media aria-live="polite"></div></aside>` : ''}</div>`;
      }
      body.removeAttribute('aria-busy');
      const tabs = [
        ...body.querySelectorAll<HTMLButtonElement>('[data-text-field]'),
      ];
      const selectTab = (tab: HTMLButtonElement) => {
        this.state.set('section', tab.dataset.textField!);
        this.recordEntry = this.state.toString();
        this.writeState(this.state, true);
        tabs.forEach((candidate) => {
          const selected = candidate === tab;
          candidate.setAttribute('aria-selected', String(selected));
          candidate.tabIndex = selected ? 0 : -1;
          body.querySelector<HTMLElement>(
            '#' + candidate.getAttribute('aria-controls'),
          )!.hidden = !selected;
        });
      };
      tabs.forEach((tab, index) => {
        tab.addEventListener('click', () => selectTab(tab));
        tab.addEventListener('keydown', (event) => {
          const direction =
            event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
          const next =
            event.key === 'Home'
              ? tabs[0]
              : event.key === 'End'
                ? tabs.at(-1)
                : direction
                  ? tabs[(index + direction + tabs.length) % tabs.length]
                  : undefined;
          if (!next) return;
          event.preventDefault();
          selectTab(next);
          next.focus();
        });
      });
      if (focus)
        body.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
      if (canRun) {
        const button =
          body.querySelector<HTMLButtonElement>('[data-run-action]')!;
        const status = body.querySelector<HTMLElement>('.tc-action-status')!;
        button.addEventListener(
          'click',
          () =>
            void this.runAction(
              action,
              identifier,
              view,
              key,
              button,
              status,
              signal,
            ),
        );
      }
      const media = body.querySelector<HTMLElement>('[data-media]');
      if (overlay && media) {
        media.classList.add('tc-visual');
        media.innerHTML = `<p class="tc-visual-empty">${tr('正在读取媒体…', 'Loading media…')}</p>`;
        if (!hasMediaReference) {
          mountMedia(media, [], { title });
          return;
        }
      }
      if (media && hasMediaReference)
        await this.loadRecordMedia(media, {
          id: identifier,
          title: overlay ? this.cardTitle(title) : title,
          duration: row.value[view.reader?.catalog?.durationField ?? ''],
          signal,
          overlay: !!overlay,
        });
    } catch {
      if (signal.aborted) return;
      body.removeAttribute('aria-busy');
      body.innerHTML = this.error(!overlay);
      if (overlay) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'tc-reading-retry';
        retry.textContent = tr('重试读取', 'Retry loading');
        retry.addEventListener(
          'click',
          () => void this.openRecord(view, key, true, overlay),
        );
        body.append(retry);
        if (retryHadFocus) retry.focus({ preventScroll: true });
      }
    }
  }

  private preserveReadingPosition(body: HTMLElement, signal: AbortSignal) {
    const reading = body.querySelector<HTMLElement>('.tc-reading-scroll')!;
    const content = body.closest<HTMLElement>('.tc-dialog-content')!;
    const layout = matchMedia('(max-width: 760px)');
    let compact = layout.matches;
    let anchor: { node: HTMLElement; offset: number } | undefined;
    const blocks = [
      ...reading.querySelectorAll<HTMLElement>(
        'h1, h2, p, li, pre, table, summary',
      ),
    ];
    const owner = () => (compact ? content : reading);
    const remember = () => {
      if (signal.aborted || compact !== layout.matches || !this.dialog.open)
        return;
      // WebKit can apply the new CSS before updating matchMedia and dispatching
      // its change event. Do not overwrite the old owner's reading anchor then.
      if (compact !== (getComputedStyle(reading).overflowY === 'visible')) return;
      const bounds = owner().getBoundingClientRect();
      const nav = reading
        .querySelector('.tc-reading-nav')
        ?.getBoundingClientRect();
      const top = nav && nav.top <= bounds.top + 1 ? nav.bottom : bounds.top;
      for (const node of blocks) {
        const rect = node.getBoundingClientRect();
        if (rect.height && rect.bottom > top && rect.top < bounds.bottom) {
          anchor = { node, offset: rect.top - bounds.top };
          break;
        }
      }
    };
    reading.addEventListener('scroll', remember, { passive: true, signal });
    content.addEventListener('scroll', remember, { passive: true, signal });
    layout.addEventListener(
      'change',
      () => {
        const saved = anchor;
        compact = layout.matches;
        requestAnimationFrame(() => {
          if (signal.aborted || !saved?.node.isConnected) return;
          const scroll = owner();
          scroll.scrollTop +=
            saved.node.getBoundingClientRect().top -
            scroll.getBoundingClientRect().top -
            saved.offset;
          remember();
        });
      },
      { signal },
    );
    remember();
    return remember;
  }

  private async loadRecordMedia(
    media: HTMLElement,
    options: {
      id: string;
      title: string;
      duration: unknown;
      signal: AbortSignal;
      overlay: boolean;
    },
    retry = false,
  ) {
    const { id, title, signal, overlay } = options;
    if (signal.aborted || !media.isConnected) return;
    media.classList.remove('is-empty');
    media.setAttribute('aria-busy', 'true');
    media.innerHTML = `<p class="tc-visual-empty" role="status" tabindex="-1">${tr('正在读取媒体…', 'Loading media…')}</p>`;
    const loading = media.querySelector<HTMLElement>('[role="status"]')!;
    if (retry) loading.focus({ preventScroll: true });

    try {
      const source = await api<{ attachments?: MediaAttachment[] }>(
        '/items/' + id,
        signal,
      );
      if (signal.aborted || !media.isConnected) return;
      const hadFocus = document.activeElement === loading;
      if (overlay) {
        mountMedia(media, source.attachments ?? [], {
          title,
          duration: options.duration,
        });
      } else {
        media.replaceChildren();
        const asset = source.attachments?.find(
          (item) =>
            item.contentType?.startsWith('video/') &&
            /^[a-f0-9]{64}$/.test(item.assetId),
        );
        if (asset && !signal.aborted) {
          media.innerHTML = `<div class="tc-playback"></div>`;
          mountVideo(
            media.querySelector<HTMLElement>('.tc-playback')!,
            asset.assetId,
            title,
          );
        }
        const images =
          source.attachments?.filter(
            (item) =>
              item.contentType?.startsWith('image/') &&
              /^[a-f0-9]{64}$/.test(item.assetId),
          ) ?? [];
        if (!asset && !images.length && !signal.aborted) {
          const article = media
            .closest('.tc-record-page')
            ?.querySelector('.tc-article-body');
          const active = document.activeElement;
          const top =
            document
              .querySelector('.platform-mobile-navigation')
              ?.getBoundingClientRect().bottom ?? 0;
          const visible = (node: HTMLElement) => {
            const rect = node.getBoundingClientRect();
            return (
              node.checkVisibility() &&
              rect.height > 0 &&
              rect.bottom > top &&
              rect.top < innerHeight
            );
          };
          const focused =
            active instanceof HTMLElement &&
            !!article?.contains(active) &&
            visible(active);
          const reading =
            !hadFocus &&
            !document.querySelector('dialog[open]') &&
            article &&
            (focused
              ? active
              : window.scrollY > 0
                ? ([
                    ...article.querySelectorAll<HTMLElement>(
                      'p, h2, h3, li, pre, summary',
                    ),
                  ].find(visible) ??
                  [...article.querySelectorAll<HTMLElement>('.tc-prose')].find(
                    visible,
                  ))
                : undefined);
          const saved = reading
            ? {
                node: reading,
                rect: reading.getBoundingClientRect(),
                hash: location.hash,
                viewport: `${innerWidth}:${innerHeight}`,
              }
            : undefined;
          media.classList.add('is-empty');
          media.textContent = tr('暂无本地媒体', 'No local media');
          if (saved)
            requestAnimationFrame(() => {
              if (
                signal.aborted ||
                !saved.node.isConnected ||
                !saved.node.checkVisibility() ||
                saved.hash !== location.hash ||
                document.querySelector('dialog[open]') ||
                saved.viewport !== `${innerWidth}:${innerHeight}` ||
                document.activeElement !== active
              )
                return;
              if (focused) saved.node.scrollIntoView({ block: 'nearest' });
              else {
                const rect = saved.node.getBoundingClientRect();
                const offset =
                  saved.rect.top < top
                    ? top +
                      ((saved.rect.top - top) * rect.height) / saved.rect.height
                    : Math.min(saved.rect.top, innerHeight - 44);
                window.scrollBy(0, rect.top - offset);
              }
            });
        }
        if (images.length && !signal.aborted) {
          media.insertAdjacentHTML(
            'beforeend',
            `<details class="tc-expander tc-images">
            <summary>${tr('查看图片', 'View images')} (${images.length})</summary>
            ${images
              .map(
                (
                  item,
                ) => `<a href="/api/assets/${item.assetId}" target="_blank" rel="noopener noreferrer">
              <img loading="lazy" src="/api/assets/${item.assetId}" alt="${esc(tr('作品图片', 'Attached image'))}"></a>`,
              )
              .join('')}</details>`,
          );
        }
      }
      if (hadFocus) {
        const target = media.querySelector<HTMLElement>(
          'video, button, summary, a',
        );
        if (target) target.focus({ preventScroll: true });
        else {
          media.tabIndex = -1;
          media.focus({ preventScroll: true });
          if (!overlay && media.classList.contains('is-empty'))
            media.scrollIntoView({ block: 'nearest' });
        }
      }
    } catch {
      if (signal.aborted || !media.isConnected) return;
      const hadFocus = document.activeElement === loading;
      media.innerHTML = `<div class="tc-visual-empty"><p role="status">${tr('媒体暂时无法读取', 'Media is temporarily unavailable')}</p><button type="button" class="tc-reading-retry">${tr('重试读取', 'Retry loading')}</button></div>`;
      const button = media.querySelector<HTMLButtonElement>('button')!;
      button.addEventListener(
        'click',
        () => void this.loadRecordMedia(media, options, true),
      );
      if (hadFocus) button.focus({ preventScroll: true });
    } finally {
      if (!signal.aborted) media.removeAttribute('aria-busy');
    }
  }

  private async runAction(
    action: NonNullable<CatalogOptions['action']>,
    itemId: string,
    view: View,
    key: string,
    button: HTMLButtonElement,
    message: HTMLElement,
    signal: AbortSignal,
  ) {
    button.disabled = true;
    message.textContent = tr('正在提交…', 'Starting…');
    try {
      const path = '/tasks/' + action.taskId;
      const { task } = await api<{ task: { revision: number } }>(path, signal);
      const result = await fetch('/api' + path + '/run', {
        method: 'POST',
        signal,
        headers: { 'x-omniweaver-ui': '1', 'content-type': 'application/json' },
        body: JSON.stringify({
          revision: task.revision,
          requestId: createClientId(),
          input: { ...action.input, [action.inputField]: itemId },
        }),
      });
      if (!result.ok) {
        const error = (await result.json()) as { error?: string };
        message.textContent =
          error.error === 'TASK_BUSY'
            ? tr(
                '工作流正在执行，请稍后重试。',
                'The workflow is busy. Try again shortly.',
              )
            : tr('启动失败，请重试。', 'Could not start. Try again.');
        return;
      }
      const { runId } = (await result.json()) as { runId: string };
      message.textContent = tr(
        '处理中，可关闭详情等待完成。',
        'Processing. You can close this panel.',
      );
      for (let attempt = 0; attempt < 90 && !signal.aborted; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (signal.aborted) return;
        const { run } = await api<{ run: { status: string } }>(
          '/task-runs/' + encodeURIComponent(runId),
          signal,
        );
        if (run.status === 'running') continue;
        const complete = run.status === 'succeeded';
        const record = message.closest<HTMLElement>('.tc-record-page');
        const refreshing = this.openRecord(
          view,
          key,
          false,
          this.dialog.open && this.dialog.classList.contains('tc-media-dialog')
            ? this.dialog.querySelector<HTMLElement>('.tc-record-page')!
            : undefined,
        );
        const refreshRequest = this.recordRequest;
        await refreshing;
        if (
          refreshRequest !== this.recordRequest ||
          refreshRequest?.signal.aborted ||
          !record?.isConnected
        )
          return;
        let status = record.querySelector<HTMLElement>('.tc-action-status');
        if (!status) {
          const copy = record.querySelector(
            '.tc-article-body, .tc-reading-copy',
          );
          if (copy) {
            status = document.createElement('p');
            status.className = 'tc-action-status';
            status.setAttribute('role', 'status');
            copy.prepend(status);
          }
        }
        if (status)
          status.textContent = complete
            ? tr('已完成。', 'Completed.')
            : tr(
                '处理未完成，请查看记录状态。',
                'Processing did not complete. See the record status.',
              );
        return;
      }
    } catch {
      if (!signal.aborted)
        message.textContent = tr(
          '暂时无法读取处理状态。',
          'Could not load the run status.',
        );
    } finally {
      if (!signal.aborted) button.disabled = false;
    }
  }

  private async export(view: View, button: HTMLButtonElement) {
    const catalog = view.reader!.catalog!;
    const query = this.query(view);
    const original = button.innerHTML;
    button.disabled = true;
    button.textContent = tr('正在导出…', 'Exporting…');
    const signal = AbortSignal.any([
      this.lifetime.signal,
      AbortSignal.timeout(120000),
    ]);
    try {
      const [{ exportWorkbook }, info] = await Promise.all([
        import('./topic-catalog-export'),
        catalogInfo(view, signal),
      ]);
      const fields =
        catalog.exportFields?.map((key) =>
          view.fields.find((field) => field.key === key)!,
        ) ?? view.fields;
      const records: Value[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const page: Page = await rows(view.tableId, signal, {
          ...query,
          offset,
          limit: 100,
        });
        records.push(...page.items.map((item) => item.value));
        offset = page.nextOffset;
      }
      await exportWorkbook(
        catalog.exportName ?? view.title,
        fields,
        records,
        info,
        catalog.exportSheet,
      );
    } catch {
      button.textContent = tr('导出失败，点击重试', 'Export failed. Retry');
      return;
    } finally {
      button.disabled = false;
      if (button.textContent === tr('正在导出…', 'Exporting…'))
        button.innerHTML = original;
    }
  }
}
