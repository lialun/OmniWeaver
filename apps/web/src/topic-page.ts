import { pageDocument } from './page-document';
import {
  bindServiceActions,
  type ServiceAction,
} from './topic-service-actions';
import DOMPurify from 'dompurify';
import { activeLanguage } from './i18n';
import type { TopicReadingSurface } from './topic-location';

type Workspace = 'sources' | 'tasks' | 'research';
function workspace(value: string | undefined): Workspace | undefined {
  return value === 'sources' || value === 'tasks' || value === 'research'
    ? value
    : undefined;
}
export interface CustomTopicPage {
  entry?: Workspace;
  actions?: ServiceAction[];
  html: string;
  css: string;
}
interface PageView {
  id: string;
  tableId: string;
  fields: { key: string }[];
  where: Record<string, unknown>;
  requiredField?: string;
  orderBy?: { field: string; direction: 'asc' | 'desc' };
}
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);

/** The page owns its markup and styles; bindings use the saved view scope only. */
export class TopicPage implements TopicReadingSurface {
  private frame: HTMLIFrameElement;
  private disposed = false;
  private cleanups: (() => void)[] = [];

  constructor(
    root: HTMLElement,
    private topic: { name: string; page: CustomTopicPage; views: PageView[] },
    private api: <T>(
      path: string,
      method?: string,
      data?: unknown,
      signal?: AbortSignal,
    ) => Promise<T>,
    private markdown: (text: string) => string,
    private open?: (section: Workspace, id?: string) => void,
    private service?: ServiceAction & { invalidate: () => void },
  ) {
    this.frame = document.createElement('iframe');
    this.frame.className = 'topic-custom-page';
    this.frame.title = this.service
      ? topic.name
      : topic.name + tr(' · 专题内容', ' · Topic content');
    // No scripts, forms, downloads or top navigation. Parent-owned bindings do
    // not pass an API token, host objects or arbitrary request capabilities.
    this.frame.setAttribute(
      'sandbox',
      this.service
        ? 'allow-same-origin'
        : 'allow-same-origin allow-popups allow-popups-to-escape-sandbox',
    );
    this.frame.referrerPolicy = 'no-referrer';
    this.frame.addEventListener('load', () => this.bind());
    root.replaceChildren(this.frame);
  }

  async show() {
    if (this.disposed || this.frame.hasAttribute('srcdoc')) return;
    const doc = pageDocument(this.topic.name, this.topic.page);
    this.prepareContent(doc);
    this.frame.srcdoc = '<!doctype html>' + doc.documentElement.outerHTML;
  }

  private bind() {
    if (this.disposed) return;
    // A user-followed link must never acquire new bindings in another document.
    let doc: Document | null;
    try {
      doc = this.frame.contentDocument;
    } catch {
      return;
    }
    if (!doc || doc.URL !== 'about:srcdoc') return;
    const updateTheme = () => {
      const theme = getComputedStyle(document.documentElement);
      doc.documentElement.style.setProperty(
        '--topic-text',
        theme.getPropertyValue('--theme-text'),
      );
      doc.documentElement.style.setProperty(
        '--topic-surface',
        theme.getPropertyValue('--theme-surface'),
      );
      doc.documentElement.style.setProperty(
        '--topic-color-scheme',
        document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
      );
    };
    updateTheme();
    this.cleanups.push(
      bindServiceActions(doc, this.topic.page.actions ?? [], this.api),
    );
    const themeObserver = new MutationObserver(updateTheme);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    this.cleanups.push(() => themeObserver.disconnect());
    // Bind only authored controls, before any row or Markdown is inserted.
    for (const button of doc.querySelectorAll<HTMLButtonElement>(
      'button[data-workspace-open]',
    )) {
      const target = workspace(button.dataset.workspaceOpen);
      if (target && this.open && !this.service)
        button.onclick = () => this.open?.(target);
      else button.disabled = true;
    }
    const sections = '[data-topic-view],[data-workspace-list]';
    for (const section of doc.querySelectorAll<HTMLElement>(sections)) {
      if (section.parentElement?.closest(sections)) continue;
      if (this.service && section.hasAttribute('data-workspace-list')) {
        section.remove();
        continue;
      }
      const directory = workspace(section.dataset.workspaceList);
      const view: PageView | undefined = directory
        ? {
            id: directory,
            tableId: '',
            where: {},
            fields: [
              'id',
              'name',
              'enabled',
              'status',
              'startedAt',
              'updatedAt',
            ].map((key) => ({ key })),
          }
        : this.topic.views.find(
            (view) => view.id === section.dataset.topicView,
          );
      const template = section.querySelector('template');
      if (!view || !template) {
        const message = doc.createElement('p');
        message.setAttribute('role', 'status');
        message.textContent = tr(
          '此内容区的数据视图或模板不可用。',
          'The data view or template for this section is unavailable.',
        );
        section.append(message);
        continue;
      }
      const list = doc.createElement('div');
      list.dataset.topicEntries = '';
      template.after(list);
      const status =
        section.querySelector<HTMLElement>('[data-topic-status]') ??
        section.appendChild(doc.createElement('p'));
      status.setAttribute('role', 'status');
      const search = section.querySelector<HTMLInputElement>(
        'input[data-topic-search]',
      );
      const previous = section.querySelector<HTMLButtonElement>(
        'button[data-topic-previous]',
      );
      const next = section.querySelector<HTMLButtonElement>(
        'button[data-topic-next]',
      );
      if (
        search &&
        !search.getAttribute('aria-label') &&
        !search.labels?.length
      )
        search.setAttribute('aria-label', tr('搜索内容', 'Search content'));
      const visibleFields = new Set(view.fields.map((field) => field.key));
      const filters = [
        ...section.querySelectorAll<HTMLSelectElement>(
          'select[data-topic-filter]',
        ),
      ];
      const used = new Set<string>();
      for (const field of filters) {
        const key = field.dataset.topicFilter!;
        if (
          directory ||
          !visibleFields.has(key) ||
          Object.hasOwn(view.where, key) ||
          used.has(key) ||
          ['constructor', '__proto__', 'prototype'].includes(key)
        ) {
          field.disabled = true;
          continue;
        }
        used.add(key);
        if (!field.labels?.length && !field.getAttribute('aria-label'))
          field.setAttribute('aria-label', tr('筛选', 'Filter') + ' ' + key);
      }
      const sort = section.querySelector<HTMLSelectElement>(
        'select[data-topic-sort]',
      );
      const order = () => {
        const match = /^(.+):(asc|desc)$/.exec(sort?.value ?? '');
        if (match && visibleFields.has(match[1]))
          return { field: match[1], direction: match[2] };
        return this.service ? undefined : view.orderBy;
      };
      if (sort) {
        if (directory) sort.disabled = true;
        if (!sort.labels?.length && !sort.getAttribute('aria-label'))
          sort.setAttribute('aria-label', tr('排序', 'Sort'));
        for (const option of sort.options) {
          const match = /^(.+):(asc|desc)$/.exec(option.value);
          if (option.value && (!match || !visibleFields.has(match[1])))
            option.disabled = true;
        }
      }
      let current: AbortController | undefined;
      let offset = 0,
        nextOffset: number | null = null,
        request = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const load = async () => {
        if (this.disposed) return;
        clearTimeout(timer);
        current?.abort();
        const controller = (current = new AbortController());
        const visit = ++request;
        // Workspace services enforce their own saved filters and sort. Send
        // only user-selected refinements, never a table ID or fixed scope.
        const where: Record<string, unknown> = this.service
          ? {}
          : { ...view.where };
        for (const field of filters) {
          if (!field.disabled && field.value)
            where[field.dataset.topicFilter!] = field.value;
        }
        const ordered = order();
        section.setAttribute('aria-busy', 'true');
        status.textContent = tr('正在加载…', 'Loading…');
        if (previous) previous.disabled = true;
        if (next) next.disabled = true;
        const params = new URLSearchParams({
          where: JSON.stringify(where),
          limit: '20',
          offset: String(offset),
          ...(search?.value.trim() && {
            query: search.value.trim().slice(0, 300),
          }),
          ...(view.requiredField && { requiredField: view.requiredField }),
          ...(ordered && {
            sortField: ordered.field,
            sortDirection: ordered.direction,
          }),
        });
        try {
          const result = await this.api<{
            items: { value: Record<string, unknown> }[];
            nextOffset: number | null;
          }>(
            this.service
              ? `/services/${this.service.name}/views/${encodeURIComponent(view.id)}`
              : directory
                ? `/topics/directory?section=${directory}&${params}`
                : `/tables/${view.tableId}/rows?${params}`,
            this.service ? 'POST' : 'GET',
            this.service
              ? {
                  release: this.service.release,
                  offset,
                  limit: 20,
                  ...(params.has('query') && { query: params.get('query') }),
                  ...(Object.keys(where).length && { where }),
                  ...(ordered && { orderBy: ordered }),
                }
              : undefined,
            controller.signal,
          );
          if (this.disposed || visit !== request) return;
          const fragment = doc.createDocumentFragment();
          for (const row of result.items) {
            const entry = template.content.cloneNode(true) as DocumentFragment;
            if (
              directory &&
              typeof row.value.id === 'string' &&
              /^[0-9a-f-]{36}$/i.test(row.value.id)
            ) {
              const id = row.value.id;
              for (const button of entry.querySelectorAll<HTMLButtonElement>(
                'button[data-workspace-item]',
              ))
                button.onclick = () => this.open?.(directory, id);
            }
            for (const field of entry.querySelectorAll<HTMLElement>(
              '[data-field]',
            )) {
              const key = field.dataset.field!;
              const value =
                view.fields.some((f) => f.key === key) &&
                Object.hasOwn(row.value, key)
                  ? row.value[key]
                  : null;
              const text =
                directory && key === 'enabled'
                  ? value
                    ? tr('已启用', 'Enabled')
                    : tr('已暂停', 'Paused')
                  : directory && key === 'status' && !value
                    ? tr('暂无运行', 'No runs yet')
                    : value == null
                      ? ''
                      : typeof value === 'object'
                        ? JSON.stringify(value)
                        : String(value);
              if (field.dataset.format === 'link' && field.tagName === 'A') {
                field.removeAttribute('href');
                try {
                  const url = new URL(text);
                  if (['https:', 'http:'].includes(url.protocol))
                    field.setAttribute('href', url.href);
                } catch {
                  /* Invalid links remain plain content. */
                }
                if (!field.textContent?.trim()) field.textContent = text;
              } else if (field.dataset.format === 'markdown')
                field.innerHTML = DOMPurify.sanitize(
                  this.markdown(text),
                  this.service ? { FORBID_ATTR: ['data-topic-service'] } : {},
                );
              else field.textContent = text;
            }
            this.prepareContent(entry);
            fragment.append(entry);
          }
          list.replaceChildren(fragment);
          nextOffset = result.nextOffset;
          status.textContent = result.items.length
            ? ''
            : tr('暂无内容。', 'No content yet.');
        } catch (error) {
          if (this.disposed || visit !== request) return;
          if (
            this.service &&
            [
              'TASK_REVISION_CONFLICT',
              'TASK_SERVICE_NOT_FOUND',
              'APPLICATION_DISABLED',
            ].includes((error as { code?: string })?.code ?? '')
          ) {
            this.service.invalidate();
            return;
          }
          status.textContent = tr(
            '内容暂时无法加载。',
            'Content could not be loaded.',
          );
          const retry = doc.createElement('button');
          retry.textContent = tr('重试', 'Retry');
          retry.onclick = () => void load();
          status.append(' ', retry);
        } finally {
          if (!this.disposed && visit === request) {
            section.setAttribute('aria-busy', 'false');
            if (previous) previous.disabled = offset === 0;
            if (next) next.disabled = nextOffset === null;
          }
        }
      };
      function firstPage() {
        offset = 0;
        void load();
      }
      for (const field of filters)
        if (!field.disabled) field.addEventListener('change', firstPage);
      sort?.addEventListener('change', firstPage);
      section
        .querySelector('button[data-topic-refresh]')
        ?.addEventListener('click', () => void load());
      section
        .querySelector('button[data-topic-reset]')
        ?.addEventListener('click', () => {
          if (search) search.value = '';
          if (sort) sort.value = '';
          for (const field of filters) if (!field.disabled) field.value = '';
          firstPage();
        });
      search?.addEventListener('input', () => {
        current?.abort();
        nextOffset = null;
        if (next) next.disabled = true;
        if (previous) previous.disabled = true;
        clearTimeout(timer);
        request++;
        offset = 0;
        timer = setTimeout(() => void load(), 250);
      });
      previous?.addEventListener('click', () => {
        offset = Math.max(0, offset - 20);
        void load();
      });
      next?.addEventListener('click', () => {
        if (nextOffset !== null) {
          offset = nextOffset;
          void load();
        }
      });
      this.cleanups.push(() => {
        current?.abort();
        request++;
        clearTimeout(timer);
      });
      void load();
    }
  }

  private prepareContent(root: ParentNode) {
    if (this.service) {
      for (const button of root.querySelectorAll<HTMLButtonElement>(
        'button[data-topic-service]',
      )) {
        if (
          !this.topic.page.actions?.some(
            (action) => action.name === button.dataset.topicService,
          )
        )
          button.disabled = true;
      }
    }
    for (const link of root.querySelectorAll('a')) {
      if (this.service) {
        link.removeAttribute('href');
        continue;
      }
      const href = link.getAttribute('href') ?? '';
      const local = href.startsWith('#') || href.startsWith('about:srcdoc#');
      if (href.startsWith('#'))
        link.setAttribute('href', 'about:srcdoc' + href);
      link.setAttribute('target', local ? '_self' : '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    }
  }

  dispose() {
    this.disposed = true;
    this.cleanups.forEach((cleanup) => cleanup());
    this.cleanups = [];
    this.frame.remove();
  }
}
