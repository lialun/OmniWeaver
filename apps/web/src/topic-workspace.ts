import { createWorkflow } from './workflow-create';
import type { WorkflowStarter } from './applications';
import { TopicSession } from './topic-session';
import {
  TopicOperations,
  type OperationPanel,
  type TopicWorkflow,
} from './topic-operations';
import { TopicManager } from './topic-manager';
import { activeLanguage } from './i18n';
import {
  topicHref,
  topicLocation,
  type TopicReadingSurface,
} from './topic-location';
import { Reader } from './topic-reader';
import { TopicCatalog } from './topic-catalog';
import { TopicPage, type CustomTopicPage } from './topic-page';

const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const esc = (value: string) =>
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

interface ResultView {
  id: string;
  title: string;
  layout: 'list' | 'table' | 'timeline';
  tableId: string;
  itemField?: string;
  requiredField?: string;
  orderBy?: { field: string; direction: 'asc' | 'desc' };
  reader?: import('./topic-reader').ReaderOptions;
  fields: ResultField[];
  where: Record<string, unknown>;
}
type ResultField = import('./topic-reader').Field;
type ResultRow = { value: Record<string, unknown> };
interface TopicSummary {
  id: string;
  name: string;
  objective: string;
  revision: number;
  researchTaskId: string | null;
  researchTaskIds?: string[];
  taskIds: string[];
  viewCount: number;
}
type DiscoveryTask = { id: string; name: string; enabled?: boolean };
type Topic = Omit<TopicSummary, 'viewCount'> & {
  views: ResultView[];
  page?: CustomTopicPage | null;
  researchTasks?: DiscoveryTask[];
};
type Panel = 'results' | 'settings' | 'overview' | OperationPanel;
interface Options {
  managementRoot: HTMLElement;
  starters?: () => WorkflowStarter[];
  enabled?: (id: string) => boolean;
  onManagementChange: (open: boolean) => void;
  askAI: (topic: { id: string; name: string }, request: string) => void;
  api: <T>(path: string, method?: string, data?: unknown) => Promise<T>;
  startChat: () => void;
  openNative: (section: 'sources' | 'tasks' | 'research') => void;
  openWorkflow: (id: string, runId?: string) => void;
  openDiscovery: (id: string) => void;
  openSource: (id: string, runId?: string) => void;
  openItem: (
    id: string,
    trigger: HTMLElement,
    signal?: AbortSignal,
  ) => Promise<void>;
  sourceName: (id: string) => string | undefined;
  markdown: (text: string) => string;
  onTopicChange: (topic?: Pick<Topic, 'id' | 'name' | 'views'>) => void;
  onSaved: () => void;
}
const empty = () => tr('还没有结果。', 'No results yet.');
const pageSize = 12;

function fieldValue(row: ResultRow, field: ResultField) {
  return Object.hasOwn(row.value, field.key) ? row.value[field.key] : undefined;
}

function hasValue(value: unknown) {
  return value != null && (typeof value !== 'string' || !!value.trim());
}

function fieldText(value: unknown, field: ResultField) {
  if (field.format === 'date' && typeof value === 'string') {
    const date = new Date(value);
    if (Number.isFinite(date.getTime()))
      return new Intl.DateTimeFormat(
        activeLanguage() === 'en' ? 'en' : 'zh-CN',
        {
          dateStyle: 'medium',
        },
      ).format(date);
  }
  return valueText(value);
}

function valueText(value: unknown): string {
  if (value == null) return '—';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function linkMarkup(value: unknown) {
  if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (
        ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password
      )
        return `<a class="topic-result-link" href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${esc(value)}</a>`;
    } catch {
      // Keep invalid URL values readable as text.
    }
  }
  return '';
}

function valueMarkup(value: unknown) {
  if (Array.isArray(value) && value.length) {
    const links = value.map(linkMarkup);
    if (links.every(Boolean)) return links.join('<br>');
  }
  return linkMarkup(value) || esc(valueText(value));
}

export class TopicWorkspace {
  private topic?: Topic;
  private panel: Panel = 'results';
  private resultId = '';
  private resultQuery = '';
  private resultPage?: { view: ResultView; items: ResultRow[] };
  private selectedResult = 0;
  private request = 0;
  private resultRequest = 0;
  private visible = false;
  private saving = false;
  private editor = false;
  private editorBaseline = '';
  private editorLocation = '';
  private reading?: TopicReadingSurface;
  private manager: TopicManager;
  private session: TopicSession;
  private operationViews = new Map<Panel, TopicOperations>();
  private managementSignature = '';
  private overviewSignature = '';
  private panelRoots = new Map<Panel, HTMLElement>();
  private panelTimes = new Map<Panel, number>();
  private panelScroll = new Map<Panel, number>();
  private shownPanel?: Panel;
  private stalePanels = new Set<Panel>();
  private panelVersion = new Map<Panel, number>();
  private savedNotice = false;
  private contentSignature = '';
  private managementRequest = 0;

  private get root() {
    return this.editor || this.panel !== 'results'
      ? this.options.managementRoot
      : this.contentRoot;
  }

  private syncManagement() {
    const open = this.visible && this.panel !== 'results';
    this.options.managementRoot.hidden = !open;
    document.documentElement.classList.toggle('topic-management-open', open);
    this.options.onManagementChange(open);
  }

  async manage(id: string) {
    if (
      !this.visible ||
      this.topic?.id !== id ||
      this.contentRoot.querySelector('[data-topic-loading]')
    )
      await this.show(id);
    if (!this.visible || this.topic?.id !== id || topicLocation()?.id !== id)
      return;
    await this.navigatePanel(this.editor ? 'settings' : 'overview');
  }

  private async navigatePanel(panel: Panel, viewId?: string) {
    if (this.editor && panel !== 'results' && panel !== 'settings') {
      if (!this.discardEditor()) return;
      this.editor = false;
      this.panelRoots.get('settings')?.replaceChildren();
      this.managementRequest++;
    }
    this.panel = panel;
    const state = new URLSearchParams(topicLocation()?.state);
    if (viewId) {
      this.resultId = viewId;
      state.set('view', viewId);
    }
    if (panel === 'results') state.delete('panel');
    else state.set('panel', panel);
    const href = topicHref(this.topic!.id, state);
    if (location.hash !== href) history.pushState(null, '', href);
    this.remember('ow-topic-state:' + this.topic!.id, state.toString());
    this.renderTopic();
    if (panel !== 'results')
      this.options.managementRoot
        .querySelector<HTMLElement>(
          panel === 'settings'
            ? '.topic-editor input[name="name"]'
            : '.topic-management-heading h1',
        )
        ?.focus({ preventScroll: true });
    else {
      const trigger = document.querySelector<HTMLElement>(
        `[data-manage-topic="${this.topic!.id}"]`,
      );
      (trigger?.checkVisibility()
        ? trigger
        : document.querySelector<HTMLElement>('.platform-navigation-toggle')
      )?.focus({ preventScroll: true });
    }
  }

  constructor(
    private contentRoot: HTMLElement,
    private options: Options,
  ) {
    this.session = new TopicSession(async <T>(path: string) => {
      if(path === '/research/tasks' && options.enabled?.('research') === false) return {items:[]} as T;
      if(path === '/sources/catalog' && options.enabled?.('collection') === false) return {sources:[]} as T;
      return options.api<T>(path);
    });
    this.manager = new TopicManager({
      ...options,
      api: this.session.read,
      refresh: () => this.session.refresh(),
      partial: () => {
        if (
          this.panel !== 'overview' ||
          !this.session.failed([
            '/tasks',
            '/tables',
            '/sources/catalog',
            '/research/tasks',
          ])
        )
          return;
        this.sessionStatus(false, true);
        const retry =
          this.options.managementRoot.querySelector<HTMLButtonElement>(
            '[data-manager-refresh]',
          );
        if (retry) {
          retry.disabled = false;
          retry.textContent = tr('重试更新', 'Retry update');
        }
      },
      loaded: () => {
        this.panelTimes.set('overview', Date.now());
        if (this.panel === 'overview')
          this.sessionStatus(
            false,
            this.session.failed([
              '/tasks',
              '/tables',
              '/sources/catalog',
              '/research/tasks',
            ]),
          );
      },
    });
    for (const root of [contentRoot, options.managementRoot]) {
      root.addEventListener('keydown', (event) => {
        const tab =
          event.target instanceof Element
            ? event.target.closest<HTMLButtonElement>(
                '.topic-management-tabs [role="tab"]',
              )
            : null;
        if (
          tab &&
          ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)
        ) {
          event.preventDefault();
          const tabs = [
            ...root.querySelectorAll<HTMLButtonElement>(
              '.topic-management-tabs [role="tab"]',
            ),
          ];
          const index = tabs.indexOf(tab);
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? tabs.length - 1
                : (index +
                    (event.key === 'ArrowRight' ? 1 : -1) +
                    tabs.length) %
                  tabs.length;
          tabs[next].click();
          return;
        }

        if (
          event.key === 'Escape' &&
          root === options.managementRoot &&
          !event.defaultPrevented
        ) {
          event.preventDefault();
          void this.navigatePanel('results');
        }
      });
      root.addEventListener('click', (event) => {
        const button = (event.target as Element).closest<HTMLButtonElement>(
          'button',
        );
        if (button && (!this.saving || button.hasAttribute('data-topic-close')))
          void this.click(button).catch((error) => this.error(error));
      });
      root.addEventListener('submit', (event) => {
        event.preventDefault();
        if (!(event.target instanceof HTMLFormElement) || this.saving) return;
        if (event.target.hasAttribute('data-topic-search')) {
          this.resultQuery = String(
            new FormData(event.target).get('query') ?? '',
          ).trim();
          const view = this.topic?.views.find(
            (view) => view.id === this.resultId,
          );
          if (view) void this.results(view);
        } else if (event.target.matches('.topic-editor'))
          void this.save(event.target).catch((error) => this.error(error));
      });
      root.addEventListener('input', ({ target }) => {
        if (
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement
        )
          target.setCustomValidity('');
      });
      root.addEventListener(
        'invalid',
        (event) => {
          if (
            event.target instanceof HTMLElement &&
            event.target.closest('.topic-editor')?.querySelector(':invalid') ===
              event.target
          )
            event.target.focus();
        },
        true,
      );
    }
  }

  async create() {
    this.options.startChat();
  }

  private remember(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* Navigation works without storage. */
    }
  }

  private recall(key: string) {
    try {
      return localStorage.getItem(key) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private routePanel(state: URLSearchParams): Panel {
    const panel = state.get('panel');
    if (panel === 'discovery' && this.options.enabled?.('research') === false) return 'overview';
    if (panel === 'settings') return 'settings';
    return [
      'overview',
      'inputs',
      'discovery',
      'flows',
      'runs',
      'publish',
    ].includes(panel ?? '')
      ? (panel as Panel)
      : 'results';
  }

  async route() {
    if (!this.visible) return;
    const route = topicLocation();
    if (!route) return;
    const canonical = this.routePanel(route.state);
    if (canonical !== 'results' && route.state.get('panel') !== canonical) {
      route.state.set('panel', canonical);
      history.replaceState(null, '', topicHref(route.id, route.state));
    }
    if (this.editor && route.id === this.topic?.id) {
      const panel = this.routePanel(route.state);
      if (panel === 'results' || panel === 'settings') {
        this.panel = panel;
        const view = route.state.get('view') ?? this.topic.views[0]?.id ?? '';
        if (view !== this.resultId) {
          this.resultId = view;
          this.ensureContent();
        } else if (this.reading) await this.reading.show();
        this.syncManagement();
        return;
      }
      if (!this.discardEditor()) {
        history.replaceState(null, '', this.editorLocation);
        return;
      }
      this.editor = false;
    }
    if (route.id !== this.topic?.id) return this.show(route.id);
    this.remember('ow-topic-state:' + route.id, route.state.toString());
    const view = route.state.get('view') ?? this.topic.views[0]?.id ?? '';
    const panel = this.routePanel(route.state);
    const destination = this.topic.views.find((entry) => entry.id === view);
    if (
      panel === 'results' &&
      this.panel === panel &&
      this.reading instanceof Reader &&
      (view === '~saved' ||
        (destination?.reader && !destination.reader.catalog))
    ) {
      this.resultId = view;
      await this.reading.show();
      return;
    }
    if (view !== this.resultId || this.panel !== panel) {
      this.resultId = view;
      this.panel = panel;
      this.renderTopic();
    } else if (this.reading) await this.reading.show();
  }

  async show(topicId?: string) {
    const wasVisible = this.visible;
    this.visible = true;
    if (
      topicId &&
      wasVisible &&
      topicId === this.topic?.id &&
      !this.editor &&
      !this.contentRoot.querySelector('[data-topic-loading]')
    ) {
      await this.route();
      return;
    }
    if (this.editor && this.root.querySelector('.topic-editor')) {
      if (!topicId || topicId === this.topic?.id) {
        this.options.onTopicChange(this.topic);
        this.panel = this.routePanel(
          topicLocation()?.state ?? new URLSearchParams(),
        );
        this.renderTopic();
        return;
      }
      if (!this.saving && !this.discardEditor()) {
        history.replaceState(null, '', this.editorLocation);
        this.options.onTopicChange(this.topic);
        return;
      }
    }
    if (topicId && topicId !== this.topic?.id) window.scrollTo({ top: 0 });
    if (!topicId && this.editor && this.root.querySelector('form')) return;
    this.reading?.dispose();
    this.reading = undefined;
    this.resultRequest++;
    this.options.managementRoot.hidden = true;
    document.documentElement.classList.remove('topic-management-open');
    this.options.onManagementChange(false);
    this.contentSignature = '';
    this.contentRoot.innerHTML = `<div class="topic-loading" data-topic-loading role="status">${tr('正在打开专题…', 'Opening topic…')}</div>`;
    try {
      if (topicId) {
        await this.open(topicId, topicId !== this.topic?.id);
        return;
      }
      const request = ++this.request;
      const { items } = await this.options.api<{ items: TopicSummary[] }>(
        '/topics',
      );
      if (!this.visible || request !== this.request) return;
      const previous = this.topic?.id ?? this.recall('ow-last-topic');
      const id =
        topicId ??
        items.find((topic) => topic.id === previous)?.id ??
        items.find((entry) => entry.viewCount > 0)?.id ??
        items[0]?.id;
      if (id) await this.open(id, id !== this.topic?.id);
      else this.empty();
    } catch (error) {
      this.error(error);
    }
  }

  hide() {
    this.visible = false;
    this.session.refresh();
    for (const panel of this.panelTimes.keys()) this.stalePanels.add(panel);
    this.contentSignature = '';
    this.managementRequest++;
    this.syncManagement();
    this.request++;
    this.resultRequest++;
    this.reading?.dispose();
    this.reading = undefined;
  }

  private error(error: unknown, target = this.root) {
    if (!this.visible) return;
    if (this.contentRoot.querySelector('[data-topic-loading]')) {
      this.panel = 'results';
      this.editor = false;
      this.syncManagement();
      target = this.contentRoot;
      this.contentRoot.innerHTML = `<section class="topic-load-error"><h1>${tr('暂时无法打开专题', 'Could not open the topic')}</h1><p data-topic-error></p><button type="button" class="button secondary" data-topic-retry>${tr('重新加载', 'Try again')}</button></section>`;
    }
    const message =
      target.querySelector<HTMLElement>(
        '[data-topic-error], [data-topic-content-error]',
      ) ?? target.appendChild(document.createElement('p'));
    if (!message.hasAttribute('data-topic-content-error'))
      message.setAttribute('data-topic-error', '');
    message.setAttribute('role', 'alert');
    const detail = error instanceof Error ? error.message : String(error);
    message.textContent = detail;
    if (this.editor) {
      const conflict = /TOPIC_REVISION_CONFLICT/.test(detail);
      message.textContent = conflict
        ? tr(
            '专题已在其他地方更新，你的编辑仍保留。重新加载已保存内容后再修改。',
            'This topic changed elsewhere. Your draft is retained. Reload the saved content before editing again.',
          )
        : tr(
            '暂时无法确认保存结果，你的修改仍保留。可以稍后重试，或重新加载已保存内容进行核对。',
            'The save result could not be confirmed. Your draft is retained. Retry later or reload the saved topic to check.',
          );
      const diagnostics = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = tr('技术信息', 'Technical details');
      const code = document.createElement('pre');
      code.textContent = detail;
      diagnostics.append(summary, code);
      const reload = document.createElement('button');
      reload.type = 'button';
      reload.className = 'button secondary';
      reload.dataset.topicReloadEditor = '';
      reload.textContent = tr('重新加载已保存内容', 'Reload saved content');
      message.append(diagnostics, reload);
    }
    if (
      this.panel === 'settings' &&
      !this.editor &&
      !message.querySelector('[data-topic-settings-retry]')
    ) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'button secondary';
      retry.dataset.topicSettingsRetry = '';
      retry.textContent = tr('重新读取专题设置', 'Retry topic settings');
      message.append(retry);
    }
    if (this.editor && !target.querySelector('.topic-editor :invalid')) {
      message.tabIndex = -1;
      message.scrollIntoView({ block: 'nearest' });
      message.focus({ preventScroll: true });
    }
  }

  private empty() {
    this.options.onTopicChange();
    this.reading?.dispose();
    this.reading = undefined;
    this.topic = undefined;
    this.editor = false;
    this.panel = 'results';
    this.contentSignature = '';
    this.contentRoot.classList.remove('topic-has-custom-page');
    this.syncManagement();
    this.resultRequest++;
    this.root.innerHTML = `<section class="topic-onboarding"><span class="topic-onboarding-mark" aria-hidden="true">◒</span><h1>${tr('把关注的内容，汇集成专题', 'Bring the content you follow together')}</h1><p>${tr('连接信息来源，持续收集和整理，在专题中阅读与查看。', 'Connect sources, collect and organize information, and read it in your topics.')}</p><button type="button" class="button primary" data-topic-edit>${tr('新建专题', 'New topic')}</button><p data-topic-error></p></section>`;
  }

  private async open(id: string, reset = true) {
    this.editor = false;
    this.reading?.dispose();
    this.resultRequest++;
    const request = ++this.request;
    const { topic } = await this.options.api<{ topic: Topic }>(`/topics/${id}`);
    if (!this.visible || request !== this.request) return;
    if (this.topic?.id !== topic.id) this.savedNotice = false;
    this.topic = topic;
    this.contentSignature = '';
    if (reset) {
      this.panel = 'results';
      this.resultId = '';
      this.resultQuery = '';
    }
    const location = topicLocation();
    const state =
      location?.id === id && location.state.size
        ? location.state
        : new URLSearchParams(this.recall('ow-topic-state:' + id));
    if (location?.id !== id || !location.state.size) state.delete('panel');
    this.panel = this.routePanel(state);
    if (this.panel !== 'results') state.set('panel', this.panel);
    this.resultId = state.get('view') ?? topic.views[0]?.id ?? '';
    if (
      !topic.views.some((view) => view.id === this.resultId) &&
      this.resultId !== '~saved'
    )
      this.resultId = topic.views[0]?.id ?? '';
    state.set('view', this.resultId);
    history.replaceState(null, '', topicHref(id, state));
    this.remember('ow-topic-state:' + id, state.toString());
    this.remember('ow-last-topic', id);
    this.renderTopic();
  }

  private disposeOperationViews() {
    for (const view of this.operationViews.values()) view.invalidate();
    this.operationViews.clear();
  }
  private clearManagement() {
    this.manager.invalidate();
    this.disposeOperationViews();
    this.panelRoots.clear();
    this.panelTimes.clear();
    this.panelScroll.clear();
    this.panelVersion.clear();
    this.stalePanels.clear();
    this.shownPanel = undefined;
    this.session.clear();
  }
  private operationView(panel: Panel) {
    let view = this.operationViews.get(panel);
    if (!view) {
      view = new TopicOperations(this.session.read, this.options.openWorkflow, this.options.enabled);
      this.operationViews.set(panel, view);
    }
    return view;
  }
  refreshApplications() {
    // Preserve an in-progress edit. Rebuild the other panels when it closes.
    if (this.visible && this.panel !== 'settings' && this.panel !== 'results')
      this.renderTopic();
  }

  private renderTopic() {
    const topic = this.topic;
    if (!topic) return;
    this.options.onTopicChange(topic);
    this.syncManagement();
    if (this.panel === 'results') {
      this.ensureContent();
      return;
    }
    if (this.contentRoot.querySelector('[data-topic-loading]'))
      this.contentRoot.replaceChildren();
    const discovery = this.options.enabled?.('research') !== false;
    if (!discovery && this.panel === 'discovery') this.panel='overview';
    const signature = JSON.stringify([
      discovery,
      topic.revision, this.options.enabled?.('workflows'), this.options.enabled?.('chat'),
      this.options.enabled?.('collection') !== false,
      topic.id,
      topic.taskIds,
      topic.researchTaskIds,
      topic.views,
    ]);
    const manager = this.options.managementRoot;
    if (signature !== this.managementSignature) {
      this.clearManagement();
      this.managementSignature = signature;
      const tabs = [
        ['overview', tr('概览', 'Overview')],
        ['inputs', tr('数据来源', 'Sources')],
        ['discovery', tr('来源发现', 'Discovery')],
        ['flows', tr('工作流', 'Workflows')],
        ['runs', tr('运行记录', 'Activity')],
      ] as const;
      manager.innerHTML = `<header class="topic-management-heading"><div><span>${tr('专题管理', 'Topic management')}</span><h1 tabindex="-1">${esc(topic.name)}</h1><p class="topic-management-context">${tr('查看连接、跟踪更新，并调整这个专题的运行方式。', 'Inspect connections, follow updates and manage this topic.')}</p></div><div class="topic-manager-heading-actions"><button type="button" class="button secondary" aria-label="${tr('让 AI 调整', 'Ask AI')}" data-topic-ai-focus>${tr('让 AI 调整', 'Ask AI')}</button><button type="button" class="button secondary topic-management-back" data-topic-close><span aria-hidden="true">←</span> ${tr('返回内容', 'Back to content')}</button></div></header>
      <nav class="topic-management-tabs" role="tablist" aria-label="${tr('专题管理功能', 'Topic management sections')}">${tabs.filter(([key])=>key!=='discovery'||discovery).map(([key, label]) => `<button type="button" role="tab" id="topic-tab-${topic.id}-${key}" aria-controls="topic-management-panel-${topic.id}-${key}" data-topic-panel="${key}">${label}</button>`).join('')}</nav>
      <div class="topic-management-sessionbar"><span data-topic-session-status role="status"></span><span>${tr('详细调整可进入对象详情，也可交给 AI。', 'Open an object for detailed controls, or ask AI.')}</span></div>
      <div class="topic-management-body"><div data-topic-error></div>${this.savedNotice ? `<p class="topic-saved-notice" role="status">${tr('已保存', 'Saved')}</p>` : ''}<div data-topic-panels></div></div>`;
      const host = manager.querySelector<HTMLElement>('[data-topic-panels]')!;
      for (const key of [
        'overview',
        'inputs',
        'discovery',
        'flows',
        'runs',
        'publish',
        'settings',
      ] as Panel[]) {
        if (key==='discovery' && !discovery) continue;
        const root = document.createElement('section');
        root.id = `topic-management-panel-${topic.id}-${key}`;
        root.setAttribute('role', 'tabpanel');
        root.setAttribute(
          'aria-labelledby',
          `topic-tab-${topic.id}-${['settings', 'publish'].includes(key) ? 'overview' : key}`,
        );
        root.hidden = true;
        host.append(root);
        this.panelRoots.set(key, root);
      }
      this.session.prefetch();
    }
    manager.querySelector('h1')!.textContent = topic.name;
    if (this.savedNotice && !manager.querySelector('.topic-saved-notice')) {
      const notice = document.createElement('p');
      notice.className = 'topic-saved-notice';
      notice.setAttribute('role', 'status');
      notice.textContent = tr('已保存', 'Saved');
      manager
        .querySelector('.topic-management-body')!
        .insertBefore(notice, manager.querySelector('[data-topic-panels]'));
    }

    const summarySignature = JSON.stringify([topic.name, topic.objective]);
    if (this.overviewSignature !== summarySignature) {
      this.overviewSignature = summarySignature;
      this.panelTimes.delete('overview');
    }
    const body = manager.querySelector<HTMLElement>('.topic-management-body')!;
    if (this.shownPanel && this.shownPanel !== this.panel)
      this.panelScroll.set(this.shownPanel, body.scrollTop);
    const changed = this.shownPanel !== this.panel;
    this.shownPanel = this.panel;
    for (const [key, root] of this.panelRoots) {
      root.hidden = key !== this.panel;
      root.toggleAttribute('data-topic-management-content', key === this.panel);
    }
    for (const tab of manager.querySelectorAll<HTMLButtonElement>(
      '[role=tab]',
    )) {
      const selected =
        tab.dataset.topicPanel === this.panel ||
        (['settings', 'publish'].includes(this.panel) &&
          tab.dataset.topicPanel === 'overview');
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    manager
      .querySelector<HTMLElement>('[role=tab][aria-selected=true]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (changed) body.scrollTop = this.panelScroll.get(this.panel) ?? 0;
    const root = this.panelRoots.get(this.panel)!;
    if (this.panel === 'settings') {
      if (!root.querySelector('.topic-editor')) void this.edit();
      else this.editor = true;
    } else if (this.panel === 'overview') {
      if (!this.panelTimes.has('overview')) {
        this.panelTimes.set('overview', Date.now());
        this.manager.render(root, topic);
      } else if (this.stalePanels.delete('overview'))
        void this.manager.refresh();
    } else void this.renderOperations();
    this.sessionStatus();
  }
  private sessionStatus(loading = false, failed = false) {
    const status = this.options.managementRoot.querySelector<HTMLElement>(
      '[data-topic-session-status]',
    );
    if (!status) return;
    status.closest<HTMLElement>('.topic-management-sessionbar')!.dataset.state =
      failed ? 'stale' : loading ? 'loading' : 'ready';
    const time = this.panelTimes.get(this.panel);
    status.textContent = loading
      ? tr(
          '正在更新，已读取的内容仍可使用…',
          'Updating; loaded content remains usable…',
        )
      : failed
        ? tr(
            '部分数据暂不可用，仍可使用已读取的内容。',
            'Some data is unavailable; loaded content remains usable.',
          )
        : time
          ? tr('读取于 ', 'Loaded at ') +
            new Intl.DateTimeFormat(
              activeLanguage() === 'en' ? 'en' : 'zh-CN',
              { hour: '2-digit', minute: '2-digit' },
            ).format(time)
          : tr('正在读取…', 'Loading…');
  }
  private async renderOperations(trigger?: HTMLButtonElement) {
    const topic = this.topic;
    const panel = this.panel;
    if (!topic || ['results', 'settings', 'overview'].includes(panel)) return;
    const root = this.panelRoots.get(panel);
    if (!root) return;
    const previous = this.panelTimes.get(panel);
    if (
      !trigger &&
      !this.stalePanels.has(panel) &&
      previous &&
      (panel === 'flows' || Date.now() - previous < this.session.lifetime)
    )
      return;
    if (trigger) {
      this.session.refresh();
      this.operationView(panel).refresh();
    }
    const version = (this.panelVersion.get(panel) ?? 0) + 1;
    this.panelVersion.set(panel, version);
    const signature = this.managementSignature;
    const epoch = this.managementRequest;
    const current = () =>
      epoch === this.managementRequest &&
      signature === this.managementSignature &&
      this.panelVersion.get(panel) === version &&
      root.isConnected;
    const ownsFocus = trigger === document.activeElement;
    root.classList.add('topic-operation-panel');
    root.setAttribute('aria-busy', 'true');
    if (!previous)
      root.innerHTML = `<div class="topic-section-skeleton" role="status"><p>${tr('正在读取专题配置与运行状态…', 'Loading topic configuration and activity…')}</p><i></i><i></i><i></i></div>`;
    if (trigger) trigger.disabled = true;
    this.sessionStatus(true);
    try {
      const { items } =
        panel === 'discovery'
          ? { items: [] as TopicWorkflow[] }
          : await this.session.read<{ items: TopicWorkflow[] }>('/tasks');
      if (!current()) return;
      if (!Array.isArray(items)) throw Error('Unavailable');
      await this.operationView(panel).render(
        root,
        panel as OperationPanel,
        topic,
        items.filter((task) => topic.taskIds.includes(task.id)),
        items,
      );
      if (!current()) return;
      if (panel === 'flows' && this.options.starters?.().length && !root.querySelector('[data-topic-new-workflow]')) {
        const add = document.createElement('button');
        add.className='button secondary';
        add.dataset.topicNewWorkflow='';
        add.textContent=tr('新建工作流','New workflow');
        add.onclick=()=>createWorkflow(this.options.api,this.options.starters!(),id=>{
          this.session.refresh();
          this.options.onSaved();
          if (current() && this.topic?.id===topic.id) this.options.openWorkflow(id);
        },topic);
        (root.querySelector('.topic-flow-toolbar, .topic-operation-empty') ?? root).append(add);
      }
      const stale = this.session.failed(
        panel === 'discovery'
          ? ['/research/tasks']
          : panel === 'publish'
            ? ['/tasks', '/tables']
            : ['/tasks', '/tables', '/sources/catalog', '/research/tasks'],
      );
      if (!stale) {
        this.panelTimes.set(panel, Date.now());
        this.stalePanels.delete(panel);
      }
      if (this.panel === panel) this.sessionStatus(false, stale);
      if (
        this.visible &&
        this.panel === panel &&
        ownsFocus &&
        (document.activeElement === trigger ||
          document.activeElement === document.body)
      )
        root
          .querySelector<HTMLButtonElement>('[data-topic-refresh]')
          ?.focus({ preventScroll: true });
    } catch {
      if (current()) {
        root.querySelector('[data-topic-panel-error]')?.remove();
        const banner = document.createElement('div');
        banner.className = 'topic-operation-notice';
        banner.dataset.topicPanelError = '';
        banner.setAttribute('role', 'alert');
        banner.innerHTML = `<p>${tr('暂时无法读取当前页面的数据，已保存的关联不会改变。', 'This section could not be loaded. Saved connections are unchanged.')}</p><button type="button" class="button secondary" data-topic-refresh>${tr('重试', 'Retry')}</button>`;
        if (!previous) root.replaceChildren(banner);
        else root.prepend(banner);
        if (this.panel === panel) this.sessionStatus(false, true);
      }
    } finally {
      if (current()) root.removeAttribute('aria-busy');
      if (trigger?.isConnected) trigger.disabled = false;
    }
  }

  private ensureContent() {
    const topic = this.topic!;
    const signature = JSON.stringify([
      topic.id,
      this.resultId,
      topic.views,
      topic.page,
    ]);
    if (signature !== this.contentSignature) {
      this.contentSignature = signature;
      this.reading?.dispose();
      this.reading = undefined;
      this.resultRequest++;
      this.contentRoot.innerHTML = `<header class="topic-workspace-heading"><h1>${esc(topic.name)}</h1></header><p data-topic-content-error></p><section class="panel topic-panel" data-topic-content></section>`;
      this.renderContent();
    }
  }

  private renderContent() {
    const topic = this.topic!;
    const target = this.contentRoot.querySelector<HTMLElement>(
      '[data-topic-content]',
    )!;
    this.contentRoot.classList.toggle(
      'topic-has-custom-page',
      Boolean(topic.page),
    );
    if (topic.page) {
      this.reading = new TopicPage(
        target,
        { ...topic, page: topic.page },
        this.options.api,
        this.options.markdown,
        (section, id) => {
          if (!id) this.options.openNative(section);
          else if (section === 'tasks') this.options.openWorkflow(id);
          else if (section === 'research') this.options.openDiscovery(id);
          else this.options.openSource(id);
        },
      );
      void this.reading
        .show()
        .catch((error) => this.error(error, this.contentRoot));
      return;
    }
    const view =
      topic.views.find((entry) => entry.id === this.resultId) ?? topic.views[0];
    if (!view) {
      target.innerHTML = `<div class="topic-content-empty"><p>${tr('暂无内容。', 'No content yet.')}</p></div>`;
      return;
    }
    const selected = this.resultId === '~saved' ? '~saved' : view.id;
    this.resultId = selected;
    const catalogs = topic.views.filter((entry) => entry.reader?.catalog);
    const primary = catalogs.length ? catalogs : topic.views;
    const secondary = catalogs.length
      ? topic.views.filter((entry) => !entry.reader?.catalog)
      : [];
    const button = (entry: ResultView) =>
      `<button type="button" aria-pressed="${entry.id === selected}" data-result-view="${esc(entry.id)}">${esc(entry.title)}</button>`;
    const hasSaved = topic.views.some(
      (view) => view.reader && !view.reader.catalog,
    );
    const picker =
      topic.views.length < 2 && !hasSaved
        ? ''
        : `<nav class="topic-view-picker" aria-label="${tr('结果视图', 'Result views')}"><div class="topic-primary-views">${primary.map(button).join('')}</div>
        ${secondary.length ? `<details class="topic-more-views"><summary>${esc(secondary.find((entry) => entry.id === selected)?.title ?? tr('更多视图', 'Other views'))} ⌄</summary><div>${secondary.map(button).join('')}</div></details>` : ''}
        ${hasSaved ? `<button type="button" aria-pressed="${selected === '~saved'}" data-result-view="~saved">${tr('稍后阅读', 'Saved')}</button>` : ''}</nav>`;
    if (view.reader || selected === '~saved') {
      target.classList.add('topic-reading-panel');
      target.innerHTML = picker + '<div data-topic-reading></div>';
      if (!view.reader?.catalog)
        target
          .querySelector('.topic-view-picker')
          ?.classList.add('topic-reading-view-picker');
      const root = target.querySelector<HTMLElement>('[data-topic-reading]')!;
      const context = {
        openOriginal: (id: string, trigger: HTMLElement, signal: AbortSignal) =>
          this.options.openItem(id, trigger, signal),
        state: () =>
          topicLocation()?.state ?? new URLSearchParams({ view: selected }),
        navigate: (state: URLSearchParams, replace = false) => {
          if (!this.visible || this.topic?.id !== topic.id) return;
          history[replace ? 'replaceState' : 'pushState'](
            null,
            '',
            topicHref(topic.id, state),
          );
          this.remember('ow-topic-state:' + topic.id, state.toString());
          // Item selection is rendered by the surface without refetching its list.
          if (!replace) void this.route();
        },
      };
      this.reading =
        selected !== '~saved' && view.reader?.catalog
          ? new TopicCatalog(
              root,
              topic,
              context,
              target.querySelector<HTMLElement>('.topic-view-picker') ??
                undefined,
            )
          : new Reader(
              root,
              topic,
              context,
              target.querySelector<HTMLElement>('.topic-view-picker') ??
                undefined,
            );
      void this.reading
        .show()
        .catch((error) => this.error(error, this.contentRoot));
      return;
    }
    target.classList.remove('topic-reading-panel');
    target.innerHTML = `<div class="topic-result-toolbar"><div class="topic-view-picker" role="group" aria-label="${tr('结果视图', 'Result views')}">${topic.views.map((entry) => `<button type="button" aria-pressed="${entry.id === view.id}" data-result-view="${esc(entry.id)}">${esc(entry.title)}</button>`).join('')}</div>
        <form class="topic-search" role="search" data-topic-search>
          <input type="search" name="query" aria-label="${tr('搜索当前视图', 'Search current view')}" placeholder="${tr('搜索当前视图', 'Search current view')}" value="${esc(this.resultQuery)}" maxlength="300">
          <button type="submit" class="button secondary">${tr('搜索', 'Search')}</button>
        </form></div>
        <div data-topic-rows><p role="status">${tr('正在加载…', 'Loading…')}</p></div>`;
    void this.results(view).catch((error) =>
      this.error(error, this.contentRoot),
    );
  }

  private resultTitle(view: ResultView, row: ResultRow) {
    const field = view.fields[0];
    const value = fieldValue(row, field);
    return hasValue(value) ? fieldText(value, field) : tr('无标题', 'Untitled');
  }

  private resultMetadata(view: ResultView, row: ResultRow) {
    return view.fields
      .slice(1)
      .filter(
        (field) =>
          (field.format === 'date' || field.format === 'metadata') &&
          hasValue(fieldValue(row, field)),
      );
  }

  private showResult(index: number, focus = false) {
    const page = this.resultPage;
    const row = page?.items[index];
    const detail = this.contentRoot.querySelector<HTMLElement>(
      '[data-topic-detail]',
    );
    if (!page || !row || !detail) return;
    const { view } = page;
    this.selectedResult = index;
    for (const button of this.contentRoot.querySelectorAll<HTMLButtonElement>(
      '[data-topic-result]',
    ))
      button.setAttribute(
        'aria-pressed',
        String(Number(button.dataset.topicResult) === index),
      );
    const metadata = this.resultMetadata(view, row);
    const fields = view.fields
      .slice(1)
      .filter(
        (field) =>
          !metadata.includes(field) && hasValue(fieldValue(row, field)),
      );
    const id =
      view.itemField && Object.hasOwn(row.value, view.itemField)
        ? row.value[view.itemField]
        : undefined;
    const item =
      typeof id === 'string' &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
    detail.innerHTML = `
      <button type="button" class="text-button topic-back" data-topic-back>‹ ${tr('返回结果列表', 'Back to results')}</button>
      <header class="topic-reader-heading">
        <h2 tabindex="-1">${valueMarkup(this.resultTitle(view, row))}</h2>
        ${
          metadata.length
            ? `<dl class="topic-reader-meta">${metadata
                .map(
                  (field) =>
                    `<div><dt>${esc(field.label)}</dt><dd>${esc(fieldText(fieldValue(row, field), field))}</dd></div>`,
                )
                .join('')}</dl>`
            : ''
        }
        ${item ? `<button type="button" class="button secondary topic-open-item" data-topic-item="${esc(id)}">${tr('查看原条目', 'Open source item')} <span aria-hidden="true">›</span></button>` : ''}
      </header>
      ${fields
        .map((field) => {
          const value = fieldValue(row, field);
          const markdown =
            field.format === 'markdown' && typeof value === 'string';
          return `<section class="topic-reader-section"><h3>${esc(field.label)}</h3><div class="${markdown ? 'chat-markdown' : 'topic-reader-text'}">${markdown ? this.options.markdown(value) : valueMarkup(value)}</div></section>`;
        })
        .join('')}`;
    detail.scrollTop = 0;
    if (focus) {
      detail.closest('.topic-results-layout')?.setAttribute('data-reading', '');
      detail.querySelector('h2')?.focus({ preventScroll: true });
      if (window.matchMedia('(max-width: 840px)').matches)
        detail.scrollIntoView({ block: 'start' });
    }
  }

  private resultList(view: ResultView, rows: ResultRow[]) {
    const renderTitle = (row: ResultRow, index: number, extras = '') =>
      `<button type="button" class="topic-result-button" data-topic-result="${index}" aria-pressed="false"><strong>${esc(this.resultTitle(view, row))}</strong>${extras}</button>`;
    if (view.layout === 'table') {
      return `<div class="topic-table"><table><thead><tr>${view.fields
        .map((field) => `<th scope="col">${esc(field.label)}</th>`)
        .join('')}</tr></thead><tbody>${rows
        .map(
          (row, index) =>
            `<tr><th scope="row">${renderTitle(row, index)}</th>${view.fields
              .slice(1)
              .map(
                (field) =>
                  `<td><div class="topic-table-cell">${esc(fieldText(fieldValue(row, field), field))}</div></td>`,
              )
              .join('')}</tr>`,
        )
        .join('')}</tbody></table></div>`;
    }
    const tag = view.layout === 'timeline' ? 'ol' : 'ul';
    return `<${tag} class="topic-result-list${view.layout === 'timeline' ? ' topic-timeline' : ''}">${rows
      .map((row, index) => {
        const meta = this.resultMetadata(view, row);
        const preview = view.fields
          .slice(1)
          .find(
            (field) =>
              !meta.includes(field) && hasValue(fieldValue(row, field)),
          );
        const excerpt =
          preview &&
          fieldText(fieldValue(row, preview), preview)
            .replace(/\*\*|^\s*[-#]+\s*/gm, '')
            .replace(/\s+/g, ' ')
            .slice(0, 240);
        return `<li>${renderTitle(
          row,
          index,
          `
        ${
          meta.length
            ? `<span class="topic-result-meta">${meta
                .map(
                  (field) =>
                    `<span>${esc(fieldText(fieldValue(row, field), field))}</span>`,
                )
                .join('')}</span>`
            : ''
        }
        ${excerpt ? `<span class="topic-excerpt">${esc(excerpt)}</span>` : ''}
      `,
        )}</li>`;
      })
      .join('')}</${tag}>`;
  }

  private async results(view: ResultView, offset = 0) {
    const request = ++this.resultRequest;
    this.resultPage = undefined;
    const params = new URLSearchParams({
      where: JSON.stringify(view.where),
      offset: String(offset),
      limit: String(pageSize),
      ...(this.resultQuery && { query: this.resultQuery }),
      ...(view.requiredField && { requiredField: view.requiredField }),
      ...(view.itemField && { itemField: view.itemField }),
      ...(view.orderBy && {
        sortField: view.orderBy.field,
        sortDirection: view.orderBy.direction,
      }),
    });
    const target =
      this.contentRoot.querySelector<HTMLElement>('[data-topic-rows]');
    if (!target) return;
    target.innerHTML = `<p class="topic-result-message" role="status">${tr('正在加载…', 'Loading…')}</p>`;
    try {
      const data = await this.options.api<{
        items: ResultRow[];
        nextOffset: number | null;
      }>(`/tables/${view.tableId}/rows?${params}`);
      if (!this.visible || request !== this.resultRequest) return;
      if (!data.items.length) {
        target.innerHTML = `<p class="topic-result-message" role="status">${this.resultQuery ? tr('没有匹配的结果。', 'No matching results.') : empty()}</p>`;
        return;
      }
      this.resultPage = { view, items: data.items };
      target.innerHTML = `<div class="topic-results-layout${view.layout === 'table' ? ' topic-results-table' : ''}">
        <div class="topic-results-browse">
          <div class="topic-results-scroll">${this.resultList(view, data.items)}</div>
          ${
            offset || data.nextOffset !== null
              ? `<footer class="topic-pagination">
            ${offset ? `<button type="button" class="button secondary" data-topic-offset="${Math.max(0, offset - pageSize)}">${tr('上一页', 'Previous')}</button>` : ''}
            <span>${offset + 1}–${offset + data.items.length}</span>
            ${data.nextOffset !== null ? `<button type="button" class="button secondary" data-topic-offset="${data.nextOffset}">${tr('下一页', 'Next')}</button>` : ''}
          </footer>`
              : ''
          }
        </div>
        <article class="topic-reader" data-topic-detail></article>
      </div>`;
      this.showResult(0);
    } catch (error) {
      if (!this.visible || request !== this.resultRequest) return;
      target.textContent = '';
      this.error(error, this.contentRoot);
    }
  }

  private async edit() {
    const topic = this.topic;
    if (!topic) return;
    this.editor = true;
    this.savedNotice = false;
    this.options.managementRoot.querySelector('.topic-saved-notice')?.remove();
    const body = this.options.managementRoot.querySelector<HTMLElement>(
      '[data-topic-management-content]',
    )!;
    body.innerHTML = `<form class="topic-editor topic-basic-editor"><h2>${tr('关注内容', 'What you follow')}</h2><label>${tr('专题名称', 'Topic name')}<input name="name" required maxlength="120" value="${esc(topic.name)}"></label><label>${tr('关注目标', 'Goal')}<textarea name="objective" maxlength="4000" rows="5" placeholder="${tr('你想持续了解什么？哪些内容对你有用？', 'What would you like to follow? What information is useful to you?')}">${esc(topic.objective ?? '')}</textarea></label><div class="topic-basic-actions"><button type="submit" class="button primary">${tr('保存专题', 'Save topic')}</button><button type="button" class="button secondary" data-cancel-topic>${tr('取消', 'Cancel')}</button></div><div class="topic-basic-ai"><p>${tr('想调整来源、更新方式或页面？直接告诉 AI。', 'Want to change sources, updates or the page? Just ask AI.')}</p><button type="button" class="text-button" data-topic-ask>${tr('与 AI 讨论', 'Discuss with AI')} <span aria-hidden="true">↗</span></button></div></form>`;
    this.editorBaseline = this.editorSnapshot();
    this.editorLocation = location.hash;
    body
      .querySelector<HTMLInputElement>('input[name="name"]')
      ?.focus({ preventScroll: true });
    body
      .querySelector<HTMLInputElement>('input[name="name"]')
      ?.scrollIntoView({ block: 'nearest' });
  }

  private editorSnapshot() {
    const form = this.root.querySelector<HTMLFormElement>('.topic-editor');
    if (!form) return '';
    return JSON.stringify([...new FormData(form)]);
  }

  hasUnsavedChanges() {
    return this.editor && this.editorSnapshot() !== this.editorBaseline;
  }
  private discardEditor() {
    return (
      this.editorSnapshot() === this.editorBaseline ||
      window.confirm(
        tr('放弃专题中未保存的更改？', 'Discard unsaved topic changes?'),
      )
    );
  }

  private async save(form: HTMLFormElement) {
    const editingTopic = this.topic;
    if (!editingTopic) return;
    const saveVisit = this.managementRequest;
    const data = new FormData(form);
    const definition = {
      name: String(data.get('name') ?? '').trim(),
      objective: String(data.get('objective') ?? '').trim(),
      researchTaskIds:
        editingTopic.researchTaskIds ??
        (editingTopic.researchTaskId ? [editingTopic.researchTaskId] : []),
      taskIds: [...editingTopic.taskIds],
      views: structuredClone(editingTopic.views),
      page: editingTopic.page ? structuredClone(editingTopic.page) : null,
    };
    if (!definition.name) {
      const name = form.querySelector<HTMLInputElement>('[name="name"]')!;
      name.setCustomValidity(tr('请填写专题名称。', 'Enter a topic name.'));
      name.reportValidity();
      name.focus();
      return;
    }
    const controls = [
      ...form.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement
      >('input,textarea,button'),
    ];
    const disabled = controls.map((control) => control.disabled);
    const submit = form.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    this.saving = true;
    this.request++;
    controls.forEach((control) => (control.disabled = true));
    submit.textContent = tr('正在保存…', 'Saving…');
    try {
      const { topic } = await this.options.api<{ topic: Topic }>(
        '/topics',
        'POST',
        { id: editingTopic.id, revision: editingTopic.revision, definition },
      );
      if (
        !topic ||
        topic.id !== editingTopic.id ||
        !Number.isInteger(topic.revision) ||
        topic.revision <= editingTopic.revision
      )
        throw new Error(
          tr(
            '保存结果暂时无法确认，请重新加载已保存内容后核对。',
            'The save result is unconfirmed. Reload the saved topic to check.',
          ),
        );
      this.options.onSaved();
      if (
        !this.options.managementRoot.contains(form) ||
        this.topic?.id !== editingTopic.id
      )
        return;
      Object.assign(editingTopic, topic);
      this.topic = editingTopic;
      this.contentRoot
        .querySelector('h1')
        ?.replaceChildren(document.createTextNode(topic.name));
      this.panelRoots.get('settings')?.replaceChildren();
      this.editor = false;
      this.savedNotice = true;
      if (this.panel !== 'results' && saveVisit === this.managementRequest)
        this.panel = 'overview';
      const state = new URLSearchParams(topicLocation()?.state);
      if (this.panel === 'results') state.delete('panel');
      else state.set('panel', this.panel);
      if (this.visible && topicLocation()?.id === topic.id) {
        history.replaceState(null, '', topicHref(topic.id, state));
        this.remember('ow-topic-state:' + topic.id, state.toString());
        this.renderTopic();
      }
    } catch (error) {
      if (
        this.options.managementRoot.contains(form) &&
        this.topic?.id === editingTopic.id
      )
        throw error;
    } finally {
      this.saving = false;
      controls.forEach((control, i) => (control.disabled = disabled[i]));
      submit.textContent = tr('保存专题', 'Save topic');
    }
  }

  private async click(button: HTMLButtonElement) {
    if (button.dataset.topicPanel) {
      const panel = this.routePanel(
        new URLSearchParams({ panel: button.dataset.topicPanel }),
      );
      await this.navigatePanel(panel);
      this.options.managementRoot
        .querySelector<HTMLButtonElement>(
          `[role="tab"][data-topic-panel="${panel}"]`,
        )
        ?.focus({ preventScroll: true });
      return;
    }
    if (button.dataset.topicContentView) {
      await this.navigatePanel('results', button.dataset.topicContentView);
      return;
    }
    if (button.dataset.topicWorkflow) {
      this.options.openWorkflow(
        button.dataset.topicWorkflow,
        button.dataset.topicRun,
      );
      return;
    }
    if (button.dataset.topicDiscovery) {
      if (this.options.enabled?.('research') === false) return;
      this.options.openDiscovery(button.dataset.topicDiscovery);
      return;
    }
    if (button.dataset.topicSource) {
      if (this.options.enabled?.('collection') === false) return;
      this.options.openSource(
        button.dataset.topicSource,
        button.dataset.topicSourceRun,
      );
      return;
    }
    if (button.hasAttribute('data-topic-refresh')) {
      await this.renderOperations(button);
      return;
    }
    if (button.hasAttribute('data-topic-adjust') && this.topic) {
      const intent = button.dataset.topicAdjust;
      const request =
        intent === 'add-source'
          ? tr(
              '我想为这个专题添加信息来源。请先读取当前目标、来源与订阅范围，优先复用已有资源，补齐合适来源并纳入专题的处理与展示链路。验证新增内容能够进入现有页面，保留已有内容和无关配置。',
              'Help me add suitable sources to this topic. Read its interests and current subscriptions first, reuse existing resources and preserve its content.',
            )
          : intent === 'add-discovery'
            ? tr(
                '我想为这个专题添加或调整来源发现任务。先读取当前目标和已有关联，避免重复创建，再帮我安排寻找与核验新来源。',
                'Help me add or adjust source discovery for this topic. Inspect its current interests and links, avoid duplicates, and arrange discovery and verification.',
              )
            : intent === 'inspect-runs'
              ? tr(
                  '请检查当前专题真实的更新记录，说明哪些失败仍影响内容、哪些只是历史记录，以及下一步怎样处理。不要把单次失败当作自动更新已经停止。',
                  'Review this topic’s actual run evidence. Explain current impact, historical issues and next steps; do not mistake one failed run for disabled automation.',
                )
              : tr(
                  '请先读取这个专题当前的来源、发现任务、工作流和内容视图关联，再和我讨论需要调整的关联。保留现有数据和无关配置。',
                  'Read this topic’s current source, discovery, workflow and view connections. Discuss changes and preserve unrelated data and settings.',
                );
      this.options.askAI(this.topic, request);
      return;
    }
    if (button.hasAttribute('data-topic-ai-focus')) {
      const input =
        this.options.managementRoot.querySelector<HTMLTextAreaElement>(
          '[data-topic-management-content] [data-topic-ai-form] textarea',
        );
      if (input) {
        input.scrollIntoView({ block: 'center' });
        input.focus({ preventScroll: true });
      } else if (this.topic)
        this.options.askAI(
          this.topic,
          tr(
            `我正在查看这个专题的${{ inputs: '数据来源', discovery: '来源发现', flows: '工作流', runs: '运行记录', publish: '内容展示', settings: '关注内容', overview: '概览', results: '内容' }[this.panel]}。请结合当前关联、真实运行结果和我的目标，帮我讨论并调整。保留无关的配置和已有内容。`,
            `Help me adjust this topic from its ${this.panel} management section. Inspect its saved connections and actual evidence, and preserve unrelated settings and content.`,
          ),
        );
      return;
    }
    if (button.hasAttribute('data-topic-ask')) {
      if (this.topic)
        this.options.askAI(
          this.topic,
          tr(
            '我想进一步调整这个专题。请先读取当前专题，再和我讨论想修改的内容。',
            'I would like to adjust this topic. Read its current setup and discuss the changes with me.',
          ),
        );
      return;
    }
    if (button.hasAttribute('data-topic-close')) {
      this.managementRequest++;
      await this.navigatePanel('results');
      return;
    }
    const { topicOpen, resultView, topicOffset, topicItem, topicResult } =
      button.dataset;
    if (topicOpen) {
      if (topicOpen !== this.topic?.id)
        history.pushState(null, '', topicHref(topicOpen));
      await this.open(topicOpen);
    } else if (topicItem) await this.options.openItem(topicItem, button);
    else if (topicResult !== undefined)
      this.showResult(Number(topicResult), true);
    else if (button.hasAttribute('data-topic-back')) {
      button.closest('.topic-results-layout')?.removeAttribute('data-reading');
      this.contentRoot
        .querySelector<HTMLButtonElement>(
          `[data-topic-result="${this.selectedResult}"]`,
        )
        ?.focus();
    } else if (button.hasAttribute('data-topic-retry'))
      await this.show(topicLocation()?.id);
    else if (button.hasAttribute('data-topic-reload-editor')) {
      if (!this.discardEditor()) return;
      const id = this.topic?.id;
      this.editor = false;
      this.panelRoots.get('settings')?.replaceChildren();
      this.options.managementRoot
        .querySelector('[data-topic-error]')
        ?.replaceChildren();
      if (id) await this.open(id, false);
    } else if (button.hasAttribute('data-topic-edit')) {
      if (this.topic) await this.navigatePanel('settings');
      else await this.create();
    } else if (button.hasAttribute('data-cancel-topic')) {
      if (!this.discardEditor()) return;
      this.editor = false;
      this.panelRoots.get('settings')?.replaceChildren();
      if (this.topic) await this.navigatePanel('overview');
      else await this.show();
    } else if (resultView) {
      if (this.resultId !== resultView) this.resultQuery = '';
      this.resultId = resultView;
      history.pushState(
        null,
        '',
        topicHref(
          this.topic!.id,
          new URLSearchParams({
            ...(this.panel !== 'results' ? { panel: this.panel } : {}),
            view: resultView,
          }),
        ),
      );
      this.remember(
        'ow-topic-state:' + this.topic!.id,
        new URLSearchParams({ view: resultView }).toString(),
      );
      this.contentSignature = '';
      this.renderTopic();
      this.options.onTopicChange(this.topic);
      this.contentRoot
        .querySelector<HTMLButtonElement>(
          `[data-result-view="${CSS.escape(resultView)}"]`,
        )
        ?.focus();
    } else if (topicOffset) {
      const view = this.topic?.views.find(
        (entry) => entry.id === this.resultId,
      );
      if (view) {
        await this.results(view, Number(topicOffset));
        this.contentRoot
          .querySelector<HTMLButtonElement>('[data-topic-result]')
          ?.focus();
      }
    }
  }
}
