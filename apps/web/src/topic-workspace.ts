import {
  TopicOperations,
  type TopicWorkflow,
  type OperationPanel,
} from './topic-operations';
import { createClientId } from './client-id';
import { activeLanguage } from './i18n';
import {
  topicHref,
  topicLocation,
  type TopicReadingSurface,
} from './topic-location';
import { Reader } from './topic-reader';
import { TopicCatalog } from './topic-catalog';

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
type DiscoveryDraft = {
  name: string;
  objective: string;
  guidance?: string;
  mode: 'find' | 'collect';
  intervalSeconds: number;
  enabled?: boolean;
};
type Topic = Omit<TopicSummary, 'viewCount'> & {
  views: ResultView[];
  researchTasks?: DiscoveryTask[];
};
type Workflow = TopicWorkflow;
interface Table {
  id: string;
  title: string;
  schema: { properties?: Record<string, unknown> };
}
type Panel = 'results' | OperationPanel;
interface Options {
  api: <T>(path: string, method?: string, data?: unknown) => Promise<T>;
  startChat: () => void;
  openWorkflow: (id: string, runId?: string) => void;
  openDiscovery: (id: string) => void;
  openSource: (id: string, runId?: string) => void;
  openItem: (id: string, trigger: HTMLElement) => Promise<void>;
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
  private topics: TopicSummary[] = [];
  private workflows: Workflow[] = [];
  private workflowState: 'loading' | 'ready' | 'error' = 'loading';
  private workflowError = '';
  private workflowOwner = -1;
  private discovery: { id: string; name: string }[] = [];
  private tables: Table[] = [];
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
  private operations: TopicOperations;

  constructor(
    private root: HTMLElement,
    private options: Options,
  ) {
    this.operations = new TopicOperations(options.api, options.openWorkflow);
    root.addEventListener('keydown', (event) => {
      const tab =
        event.target instanceof Element
          ? event.target.closest<HTMLButtonElement>(
              '.topic-navigation [role="tab"]',
            )
          : null;
      if (
        !tab ||
        !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)
      )
        return;
      event.preventDefault();
      const tabs = [
        ...root.querySelectorAll<HTMLButtonElement>(
          '.topic-navigation [role="tab"]',
        ),
      ];
      const index = tabs.indexOf(tab);
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? tabs.length - 1
            : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) %
              tabs.length;
      tabs[next].click();
    });
    root.addEventListener('click', (event) => {
      const warning = root.querySelector<HTMLDetailsElement>(
        '.topic-workflow-warning[open]',
      );
      if (warning && !warning.contains(event.target as Node))
        warning.open = false;
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
        'button',
      );
      if (button && !this.saving)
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
          (entry) => entry.id === this.resultId,
        );
        if (view) void this.results(view);
      } else if (event.target.matches('.topic-editor')) {
        void this.save(event.target).catch((error) => this.error(error));
      }
    });
    root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && event.target instanceof Element) {
        const warning = event.target.closest<HTMLDetailsElement>(
          '.topic-workflow-warning[open]',
        );
        if (warning) {
          event.preventDefault();
          event.stopPropagation();
          warning.open = false;
          warning.querySelector('summary')?.focus({ preventScroll: true });
        }
      }
      if (
        event.key === 'Enter' &&
        event.target instanceof HTMLInputElement &&
        event.target.hasAttribute('data-topic-link-search')
      )
        event.preventDefault();
    });
    root.addEventListener('input', ({ target }) => {
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement
      )
        target.setCustomValidity('');
      if (target instanceof HTMLInputElement && target.name === 'viewTitle') {
        const summary = target
          .closest('.topic-view-editor')
          ?.querySelector('[data-view-title]');
        if (summary)
          summary.textContent =
            target.value.trim() || tr('未命名视图', 'Untitled view');
      }
      if (
        !(target instanceof HTMLInputElement) ||
        !target.hasAttribute('data-topic-link-search')
      )
        return;
      const picker = target.closest('.topic-link-picker')!;
      const query = target.value.trim().toLocaleLowerCase();
      let matches = 0;
      picker
        .querySelectorAll<HTMLLabelElement>('.topic-checkbox')
        .forEach((label) => {
          label.hidden = !(label.textContent ?? '')
            .toLocaleLowerCase()
            .includes(query);
          if (!label.hidden) matches++;
        });
      const empty = picker.querySelector<HTMLElement>('[data-link-empty]');
      if (empty) empty.hidden = matches > 0;
    });
    // Native validation must reveal invalid fields before the browser focuses them.
    root.addEventListener(
      'invalid',
      (event) => {
        if (event.target instanceof HTMLElement)
          this.revealEditorField(event.target);
      },
      true,
    );
    root.addEventListener('change', ({ target }) => {
      if (!(target instanceof HTMLSelectElement)) return;
      const fieldset = target.closest<HTMLFieldSetElement>(
        'fieldset[data-view-config]',
      );
      if (!fieldset) return;
      if (target.name === 'table') {
        target.setCustomValidity('');
        this.setFieldOptions(fieldset);
      }
      if (target.name === 'field') this.renderFormats(fieldset);
      if (target.dataset.fieldFormat) {
        const option = Array.from(
          fieldset.querySelectorAll<HTMLOptionElement>(
            'select[name="field"] option',
          ),
        ).find((entry) => entry.value === target.dataset.fieldFormat);
        if (option) option.dataset.format = target.value;
      }
    });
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
    return [
      'overview',
      'inputs',
      'discovery',
      'flows',
      'runs',
      'publish',
    ].includes(panel ?? '')
      ? (panel as OperationPanel)
      : 'results';
  }

  async route() {
    if (!this.visible) return;
    const route = topicLocation();
    if (!route) return;
    if (this.editor) return this.show(route.id);
    if (route.id !== this.topic?.id) return this.show(route.id);
    this.remember('ow-topic-state:' + route.id, route.state.toString());
    const view = route.state.get('view') ?? this.topic.views[0]?.id ?? '';
    const panel = this.routePanel(route.state);
    if (view !== this.resultId || this.panel !== panel) {
      this.resultId = view;
      this.panel = panel;
      this.renderTopic();
    } else if (this.reading) await this.reading.show();
  }

  async show(topicId?: string, resume = false) {
    this.visible = true;
    if (this.editor && this.root.querySelector('.topic-editor')) {
      if (!topicId || topicId === this.topic?.id) {
        this.options.onTopicChange(this.topic);
        return;
      }
      if (!this.saving && !this.discardEditor()) {
        history.replaceState(null, '', this.editorLocation);
        this.options.onTopicChange(this.topic);
        return;
      }
    }
    const route = topicLocation();
    if (
      resume &&
      this.topic &&
      route?.id === this.topic.id &&
      this.panel === 'flows' &&
      this.routePanel(route.state) === 'flows' &&
      this.root.querySelector('[data-map-canvas]')
    ) {
      this.options.onTopicChange(this.topic);
      this.root
        .querySelector<HTMLElement>('[data-map-inspector] [data-map-open]')
        ?.focus();
      return;
    }
    if (topicId && topicId !== this.topic?.id) window.scrollTo({ top: 0 });
    if (!topicId && this.editor && this.root.querySelector('form')) return;
    this.reading?.dispose();
    this.reading = undefined;
    this.resultRequest++;
    this.root.innerHTML = `<div class="topic-loading" data-topic-loading role="status">${tr('正在打开专题…', 'Opening topic…')}</div>`;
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
      this.topics = items;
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
    const warning = this.root.querySelector<HTMLDetailsElement>(
      '.topic-workflow-warning[open]',
    );
    if (warning) warning.open = false;
    this.request++;
    this.resultRequest++;
    this.reading?.dispose();
    this.reading = undefined;
  }

  private error(error: unknown) {
    if (!this.visible) return;
    if (this.root.querySelector('[data-topic-loading]'))
      this.root.innerHTML = `<section class="topic-load-error"><h1>${tr('暂时无法打开专题', 'Could not open the topic')}</h1><p data-topic-error></p><button type="button" class="button secondary" data-topic-retry>${tr('重新加载', 'Try again')}</button></section>`;
    const message =
      this.root.querySelector<HTMLElement>('[data-topic-error]') ??
      this.root.appendChild(document.createElement('p'));
    message.setAttribute('data-topic-error', '');
    message.setAttribute('role', 'alert');
    message.textContent =
      error instanceof Error ? error.message : String(error);
    if (this.editor && /TOPIC_REVISION_CONFLICT/.test(message.textContent)) {
      const detail = message.textContent;
      message.textContent = tr(
        '专题已在其他地方更新，你的编辑仍保留。重新加载已保存内容后再修改。',
        'This topic changed elsewhere. Your draft is retained. Reload the saved content before editing again.',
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
    if (this.editor && !this.root.querySelector('.topic-editor :invalid')) {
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
    this.topic = topic;
    this.workflows = [];
    this.workflowState = 'loading';
    this.workflowError = '';
    this.workflowOwner = this.request;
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
    this.panel = this.routePanel(state);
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
    void this.loadWorkflowState();
  }

  private async loadWorkflowState(retry?: HTMLButtonElement) {
    const id = this.topic?.id;
    if (!id) return;
    const request = this.request;
    this.workflowOwner = request;
    const panel = this.panel;
    const ownsFocus = retry === document.activeElement;
    this.workflowState = 'loading';
    this.renderWorkflowHealth();
    if (this.panel !== 'results' && this.panel !== 'discovery')
      this.renderPanel();
    try {
      const { items } = await this.options.api<{ items: Workflow[] }>('/tasks');
      if (
        !this.visible ||
        this.editor ||
        request !== this.request ||
        this.topic?.id !== id
      )
        return;
      if (!Array.isArray(items)) throw new Error('INVALID_WORKFLOW_LIST');
      this.workflows = items;
      this.workflowState = 'ready';
      this.workflowError = '';
    } catch (error) {
      if (
        !this.visible ||
        this.editor ||
        request !== this.request ||
        this.topic?.id !== id
      )
        return;
      this.workflowState = 'error';
      this.workflowError =
        error instanceof Error ? error.message : String(error);
    }
    const restoreFocus =
      ownsFocus &&
      this.panel === panel &&
      (document.activeElement === retry ||
        document.activeElement === document.body);
    this.renderWorkflowHealth();
    if (this.panel !== 'results' && this.panel !== 'discovery')
      this.renderPanel();
    if (restoreFocus) {
      const target =
        this.root.querySelector<HTMLButtonElement>(
          '[data-topic-workflow-retry]',
        ) ??
        this.root.querySelector<HTMLButtonElement>(
          '.topic-navigation [aria-selected="true"]',
        );
      target?.focus();
    }
  }

  private renderWorkflowHealth() {
    const topic = this.topic;
    const target = this.root.querySelector<HTMLElement>('[data-topic-health]');
    if (!topic || !target) return;
    const failed = topic.taskIds.flatMap((id) =>
      this.workflows.filter(
        (task) => task.id === id && task.lastRun?.status === 'failed',
      ),
    );
    const html =
      this.workflowError && this.panel === 'results'
        ? `<details class="topic-workflow-warning"><summary>${tr('运行状态暂不可用', 'Workflow status unavailable')}</summary><div><p>${tr('专题内容仍可阅读，请重新读取工作流状态。', 'Topic content is available. Retry loading workflow status.')}</p><button type="button" class="button secondary" data-topic-workflow-retry ${this.workflowState === 'loading' ? 'disabled' : ''}>${this.workflowState === 'loading' ? tr('正在读取…', 'Loading…') : tr('重新读取运行状态', 'Retry workflow status')}</button><details><summary>${tr('技术信息', 'Technical details')}</summary><pre>${esc(this.workflowError)}</pre></details></div></details>`
        : this.workflowState === 'ready' && failed.length
          ? `<details class="topic-workflow-warning"><summary>${tr('有运行失败', 'Some runs failed')}</summary><div><p>${tr('单次失败不停止后续自动处理，可查看记录并单独重跑。', 'Failed runs do not stop automation. Inspect a run to retry its input.')}</p>${failed.map((task) => `<button type="button" class="text-button" data-topic-workflow="${esc(task.id)}">${esc(task.name)} · ${tr('查看记录', 'View run')} →</button>`).join('')}</div></details>`
          : '';
    if (target.dataset.markup === html) return;
    const open = target.querySelector('details')?.open;
    target.innerHTML = html;
    target.dataset.markup = html;
    if (open && target.querySelector('details'))
      target.querySelector('details')!.open = true;
  }

  private renderTopic() {
    const topic = this.topic;
    if (!topic) return;
    this.reading?.dispose();
    this.reading = undefined;
    const tabs: [Panel, string][] = [
      ['results', tr('内容', 'Content')],
      ['overview', tr('概览', 'Overview')],
      ['inputs', tr('数据来源', 'Sources')],
      ['discovery', tr('来源发现', 'Discovery')],
      ['flows', tr('工作流', 'Workflows')],
      ['runs', tr('运行记录', 'Activity')],
    ];
    this.options.onTopicChange(topic);
    this.root.innerHTML = `<header class="topic-workspace-heading"><h1>${esc(topic.name)}</h1><div class="topic-heading-actions"><div data-topic-health></div><button type="button" class="button secondary" data-topic-edit>${tr('编辑专题', 'Edit topic')}</button></div></header>
      <nav class="topic-tabs topic-navigation" role="tablist" aria-label="${tr('专题导航', 'Topic navigation')}">${tabs.map(([key, label]) => `<button type="button" role="tab" id="topic-tab-${topic.id}-${key}" aria-controls="topic-panel-${topic.id}" class="tab${key === this.panel ? ' active' : ''}" aria-selected="${key === this.panel}" tabindex="${key === this.panel ? '0' : '-1'}" data-topic-panel="${key}">${label}</button>`).join('')}</nav>
      <p data-topic-error></p><section class="panel topic-panel" id="topic-panel-${topic.id}" role="tabpanel" aria-labelledby="topic-tab-${topic.id}-${this.panel}" tabindex="0" data-topic-content></section>`;
    this.renderPanel();
  }

  private renderPanel() {
    if (
      this.workflowState === 'loading' &&
      this.workflowOwner !== this.request
    ) {
      void this.loadWorkflowState();
      if (this.panel !== 'results' && this.panel !== 'discovery') return;
    }
    const topic = this.topic!;
    this.resultRequest++;
    this.reading?.dispose();
    this.reading = undefined;
    const target = this.root.querySelector<HTMLElement>(
      '[data-topic-content]',
    )!;
    target.classList.remove('topic-reading-panel');
    const workflows = topic.taskIds.flatMap((id) =>
      this.workflows.filter((task) => task.id === id),
    );
    this.renderWorkflowHealth();
    for (const button of this.root.querySelectorAll<HTMLElement>(
      '.topic-navigation [data-topic-panel]',
    )) {
      const selected = button.dataset.topicPanel === this.panel;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    if (this.panel === 'results') {
      const view =
        topic.views.find((entry) => entry.id === this.resultId) ??
        topic.views[0];
      if (!view) {
        target.innerHTML = `<div class="workbench-empty"><h3>${tr('还没有结果视图', 'No result views yet')}</h3><p>${tr('连接工作流的输出数据，为这个专题配置阅读视图。', 'Connect workflow output and configure a reading view for this topic.')}</p><button type="button" class="button secondary" data-topic-edit>${tr('配置结果视图', 'Configure result views')}</button></div>`;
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
        void this.reading.show().catch((error) => this.error(error));
        return;
      }
      target.classList.remove('topic-reading-panel');
      target.innerHTML = `<div class="topic-result-toolbar"><div class="topic-view-picker" role="group" aria-label="${tr('结果视图', 'Result views')}">${topic.views.map((entry) => `<button type="button" aria-pressed="${entry.id === view.id}" data-result-view="${esc(entry.id)}">${esc(entry.title)}</button>`).join('')}</div>
        <form class="topic-search" role="search" data-topic-search>
          <input type="search" name="query" aria-label="${tr('搜索当前视图', 'Search current view')}" placeholder="${tr('搜索当前视图', 'Search current view')}" value="${esc(this.resultQuery)}" maxlength="300">
          <button type="submit" class="button secondary">${tr('搜索', 'Search')}</button>
        </form></div>
        <div data-topic-rows><p role="status">${tr('正在加载…', 'Loading…')}</p></div>`;
      void this.results(view).catch((error) => this.error(error));
    } else if (this.panel !== 'discovery' && this.workflowState !== 'ready') {
      target.innerHTML =
        this.workflowState === 'loading'
          ? `<p role="status">${tr('正在读取工作流状态…', 'Loading workflow status…')}</p>`
          : `<div class="workbench-empty"><h2>${tr('暂时无法读取工作流状态', 'Workflow status unavailable')}</h2><p>${tr('已有配置未更改。重新读取后可查看此页面。', 'Saved settings are unchanged. Retry to view this page.')}</p><button type="button" class="button secondary" data-topic-workflow-retry>${tr('重新读取运行状态', 'Retry workflow status')}</button><details><summary>${tr('技术信息', 'Technical details')}</summary><pre>${esc(this.workflowError)}</pre></details></div>`;
    } else {
      void this.operations
        .render(target, this.panel, topic, workflows, this.workflows)
        .catch((error) => this.error(error));
    }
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
    const detail = this.root.querySelector<HTMLElement>('[data-topic-detail]');
    if (!page || !row || !detail) return;
    const { view } = page;
    this.selectedResult = index;
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(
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
    const target = this.root.querySelector<HTMLElement>('[data-topic-rows]');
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
      this.error(error);
    }
  }

  private async edit() {
    this.options.onTopicChange(this.topic);
    this.reading?.dispose();
    this.reading = undefined;
    const request = ++this.request;
    this.resultRequest++;
    const [workflows, tables, discovery, topics] = await Promise.all([
      this.options.api<{ items: Workflow[] }>('/tasks'),
      this.options.api<{ items: Table[] }>('/tables'),
      this.options.api<{ items: { id: string; name: string }[] }>(
        '/research/tasks',
      ),
      this.options.api<{ items: TopicSummary[] }>('/topics'),
    ]);
    if (!this.visible || request !== this.request) return;
    this.workflows = workflows.items;
    this.workflowState = 'ready';
    this.workflowError = '';
    this.tables = tables.items;
    this.discovery = discovery.items;
    this.topics = topics.items;
    this.editor = true;
    const topic = this.topic;
    const linked = new Set(
      topic?.researchTaskIds ??
        (topic?.researchTaskId ? [topic.researchTaskId] : []),
    );
    const discoveries = new Map(
      (topic?.researchTasks ?? []).map((item) => [item.id, item]),
    );
    for (const item of this.discovery) discoveries.set(item.id, item);
    const elsewhere = new Set(
      this.topics
        .filter((entry) => entry.id !== topic?.id)
        .flatMap(({ taskIds }) => taskIds),
    );
    this.root.innerHTML = `<div class="page-heading"><h1>${topic ? tr('编辑专题', 'Edit topic') : tr('新建专题', 'New topic')}</h1></div><div data-topic-error></div><p class="topic-editor-intro">${tr('选择关注的内容，再连接信息来源、整理流程与展示视图。', 'Choose what to follow, then connect sources, processing workflows, and content views.')}</p><form class="panel topic-panel topic-editor">
      <div class="topic-editor-section"><h2>${tr('关注内容', 'Topic interests')}</h2><label>${tr('专题名称', 'Topic name')}<input name="name" placeholder="${tr('例如：开源 AI 进展', 'e.g. Open-source AI')}" required maxlength="120" value="${esc(topic?.name ?? '')}"></label>
      <label>${tr('关注目标', 'Goal')}<textarea name="objective" maxlength="4000" rows="3" placeholder="${tr('你想持续了解什么？哪些信息对你有价值？', 'What do you want to follow? Which information matters to you?')}">${esc(topic?.objective ?? '')}</textarea></label></div>
      <fieldset><legend>${tr('来源发现任务', 'Source discovery tasks')}</legend><p class="topic-editor-help">${tr('持续寻找与目标相关的新来源。采集与后续分析可分别配置。', 'Find new sources for your goal. Collection and analysis can be configured separately.')}</p>
        ${!topic ? `<label class="topic-checkbox"><input type="checkbox" name="autoDiscovery" checked>${tr('根据目标自动配置持续发现', 'Configure ongoing discovery from the goal')}</label><p class="subtle">${tr('未手动选择任务时，保存会按目标配置定时发现任务，并安排首轮调查。', 'If no tasks are selected manually, saving configures scheduled discovery from the goal and arranges the first investigation.')}</p>` : ''}
        <div class="topic-link-picker">${discoveries.size > 8 ? `<input type="search" data-topic-link-search aria-label="${tr('搜索可关联的发现任务', 'Search discovery tasks to link')}" placeholder="${tr('搜索发现任务…', 'Search discovery tasks…')}">` : ''}<div class="topic-link-choices">${[
          ...discoveries.values(),
        ]
          .map(
            (item) =>
              `<label class="topic-checkbox"><input type="checkbox" name="discovery" value="${esc(item.id)}"${linked.has(item.id) ? ' checked' : ''}>${esc(item.name)}</label>`,
          )
          .join(
            '',
          )}</div><p class="subtle" data-link-empty role="status" hidden>${tr('没有匹配的任务。', 'No matching tasks.')}</p></div>
        <div data-discovery-drafts></div>
        <div class="topic-tabs">
          <button type="button" class="button secondary" data-suggest-discovery>${tr('根据目标建议任务', 'Suggest tasks from goal')}</button>
          <button type="button" class="button secondary" data-add-discovery>${tr('添加新发现任务', 'Add new discovery task')}</button>
        </div><p class="subtle" role="status" data-discovery-suggestions hidden></p>
      </fieldset>
      <fieldset><legend>${tr('关联工作流', 'Linked workflows')}</legend><p class="topic-editor-help">${tr('选择负责整理、提炼或分析内容的已有工作流。', 'Choose existing workflows that organize or analyze your content.')}</p><div class="topic-link-picker">${this.workflows.length > 8 ? `<input type="search" data-topic-link-search aria-label="${tr('搜索可关联的工作流', 'Search workflows to link')}" placeholder="${tr('搜索工作流…', 'Search workflows…')}">` : ''}<div class="topic-link-choices">${
        this.workflows
          .filter((task) => !elsewhere.has(task.id))
          .map(
            (task) =>
              `<label class="topic-checkbox"><input type="checkbox" name="workflow" value="${esc(task.id)}"${topic?.taskIds.includes(task.id) ? ' checked' : ''}>${esc(task.name)}</label>`,
          )
          .join('') ||
        `<p>${tr('还没有可关联的工作流。', 'There are no workflows available to link.')}</p>`
      }</div><p class="subtle" data-link-empty role="status" hidden>${tr('没有匹配的任务。', 'No matching tasks.')}</p></div></fieldset>
      <h2 class="topic-view-heading">${tr('结果视图', 'Result views')}</h2><div data-view-editor>${(topic?.views ?? []).map((view) => this.viewEditor(view, topic?.views.length === 1)).join('')}</div>
      <div class="topic-tabs"><button type="button" class="button secondary" data-add-view${this.tables.length ? '' : ' disabled'}>${tr('添加结果视图', 'Add result view')}</button><button type="submit" class="button primary">${tr('保存专题', 'Save topic')}</button><button type="button" class="text-button" data-cancel-topic>${tr('取消', 'Cancel')}</button></div></form>`;
    if (!topic)
      this.root.querySelector<HTMLInputElement>('input[name="name"]')?.focus();
    for (const select of this.root.querySelectorAll<HTMLSelectElement>(
      'select[name="table"]',
    ))
      if (select.selectedOptions[0]?.disabled)
        select.setCustomValidity(
          tr(
            '已保存的数据表当前不可用，请选择其他数据表。',
            'The saved data table is unavailable. Choose another table.',
          ),
        );
    this.editorBaseline = this.editorSnapshot();
    this.editorLocation = location.hash;
  }

  private editorSnapshot() {
    const form = this.root.querySelector<HTMLFormElement>('.topic-editor');
    if (!form) return '';
    return JSON.stringify([
      [...new FormData(form)],
      [...form.querySelectorAll<HTMLElement>('[data-view-config]')].map(
        (view) => [view.dataset.viewConfig, this.selectedFields(view)],
      ),
    ]);
  }

  private discardEditor() {
    return (
      this.editorSnapshot() === this.editorBaseline ||
      window.confirm(
        tr('放弃专题中未保存的更改？', 'Discard unsaved topic changes?'),
      )
    );
  }

  private discoveryEditor(draft: Partial<DiscoveryDraft> = {}) {
    const interval = draft.intervalSeconds ?? 604800;
    const intervals = [
      [604800, tr('每周', 'Weekly')],
      [86400, tr('每天', 'Daily')],
      [3600, tr('每小时', 'Hourly')],
    ] as Array<[number, string]>;
    if (!intervals.some(([value]) => value === interval))
      intervals.push([
        interval,
        tr(`每 ${interval} 秒`, `Every ${interval} seconds`),
      ]);
    return `<fieldset data-discovery-config><legend>${tr('新发现任务', 'New discovery task')}</legend>
      <label>${tr('任务名称', 'Task name')}<input name="discoveryName" required maxlength="200" value="${esc(draft.name ?? '')}"></label>
      <label>${tr('要找什么', 'What to find')}<textarea name="discoveryObjective" required maxlength="12000" rows="2">${esc(draft.objective ?? '')}</textarea></label>
      <details><summary>${tr('发现指导', 'Discovery brief')}</summary><label>${tr('来源与证据要求', 'Source and evidence requirements')}<textarea name="discoveryGuidance" maxlength="6000" rows="3">${esc(draft.guidance ?? '')}</textarea></label></details>
      <label>${tr('处理方式', 'Discovery mode')}<select name="discoveryMode"><option value="collect">${tr('发现并验证接入', 'Discover and verify collection')}</option><option value="find"${draft.mode === 'find' ? ' selected' : ''}>${tr('仅调查来源', 'Find sources only')}</option></select></label>
      <label class="topic-checkbox"><input type="checkbox" name="discoveryEnabled"${draft.enabled ? ' checked' : ''}>${tr('启用定时发现', 'Enable scheduled discovery')}</label>
      <label>${tr('定时间隔', 'Schedule interval')}<select name="discoveryInterval">${intervals.map(([seconds, label]) => `<option value="${seconds}"${seconds === interval ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
      <button type="button" class="text-button" data-remove-discovery>${tr('移除此草稿', 'Remove draft')}</button>
    </fieldset>`;
  }

  private async suggestDiscovery(button: HTMLButtonElement) {
    const form = button.closest('form')!;
    const nameField = form.querySelector<HTMLInputElement>('[name="name"]')!;
    const objectiveField =
      form.querySelector<HTMLTextAreaElement>('[name="objective"]')!;
    const name = nameField.value.trim();
    const objective = objectiveField.value.trim();
    const status = form.querySelector<HTMLElement>(
      '[data-discovery-suggestions]',
    )!;
    status.hidden = false;
    if (!name || !objective) {
      status.textContent = tr(
        '请先填写专题名称和关注目标。',
        'Enter the topic name and goal first.',
      );
      return;
    }
    button.disabled = true;
    status.textContent = tr(
      '正在按目标拟定发现任务…',
      'Drafting discovery tasks for the goal…',
    );
    try {
      const plan = await this.options.api<{
        reuse: string[];
        drafts: DiscoveryDraft[];
      }>('/research/topic-plan', 'POST', { name, objective });
      if (!button.isConnected) return;
      if (
        name !== nameField.value.trim() ||
        objective !== objectiveField.value.trim()
      ) {
        status.textContent = tr(
          '目标已更新，可重新生成建议。',
          'The goal changed. Generate a fresh draft.',
        );
        return;
      }
      const choices = Array.from(
        form.querySelectorAll<HTMLInputElement>('[name="discovery"]'),
      );
      for (const choice of choices)
        if (plan.reuse.includes(choice.value)) choice.checked = true;
      const target = form.querySelector('[data-discovery-drafts]')!;
      const names = new Set(
        Array.from(
          target.querySelectorAll<HTMLInputElement>('[name="discoveryName"]'),
          (input) => input.value.trim(),
        ),
      );
      let added = 0;
      for (const draft of plan.drafts) {
        if (names.has(draft.name) || target.childElementCount >= 30) continue;
        target.insertAdjacentHTML('beforeend', this.discoveryEditor(draft));
        names.add(draft.name);
        added++;
      }
      const reused = choices.filter((choice) =>
        plan.reuse.includes(choice.value),
      ).length;
      status.textContent =
        added || reused
          ? tr(
              `新增 ${added} 个草稿，建议复用 ${reused} 个已有任务。保存专题前可以修改。`,
              `Added ${added} drafts and selected ${reused} existing tasks. Review before saving.`,
            )
          : tr(
              '没有新增建议。可以编辑目标或手动添加任务。',
              'No new suggestions. Edit the goal or add a task manually.',
            );
    } catch (error) {
      if (button.isConnected) {
        status.textContent = tr(
          '暂时无法生成建议。',
          'Suggestions are unavailable.',
        );
        this.error(error);
      }
    } finally {
      button.disabled = false;
    }
  }

  private viewEditor(view?: ResultView, open = !view) {
    const table = view?.tableId ?? this.tables[0]?.id ?? '';
    return `<details class="topic-view-editor"${open ? ' open' : ''}><summary><strong data-view-title>${esc(view?.title || tr('未命名视图', 'Untitled view'))}</strong></summary><fieldset data-view-config="${esc(view?.id ?? createClientId().replace(/^/, 'v'))}"><legend class="sr-only">${tr('结果视图', 'Result view')}</legend>
      <label>${tr('标题', 'Title')}<input name="viewTitle" maxlength="120" required value="${esc(view?.title ?? '')}"></label>
      <label>${tr('数据表', 'Data table')}<select name="table" required>${table && !this.tables.some((entry) => entry.id === table) ? `<option value="${esc(table)}" disabled selected>${tr('已保存的数据表（当前不可用）', 'Saved data table (unavailable)')}</option>` : ''}${this.tables.map((entry) => `<option value="${esc(entry.id)}"${entry.id === table ? ' selected' : ''}>${esc(entry.title)}</option>`).join('')}</select></label>
      <label>${tr('布局', 'Layout')}<select name="layout">${[
        ['list', tr('列表', 'List')],
        ['table', tr('表格', 'Table')],
        ['timeline', tr('时间线', 'Timeline')],
      ]
        .map(
          ([key, label]) =>
            `<option value="${key}"${view?.layout === key ? ' selected' : ''}>${label}</option>`,
        )
        .join('')}</select></label>
      <label>${tr('显示字段', 'Display fields')}<select name="field" multiple size="4" required>${this.fieldOptions(table, view?.fields ?? [])}</select></label>
      <label>${tr('关联条目字段', 'Collected item field')}<select name="itemField">${this.optionalFields(table, view?.itemField)}</select></label>
      <details><summary>${tr('字段显示方式', 'Field formatting')}</summary><div data-result-formats>${this.formatOptions(view?.fields ?? [])}</div></details>
      <details><summary>${tr('筛选条件', 'Filter')}</summary>
        <label>${tr('仅显示此字段有内容的记录', 'Require a value in this field')}<select name="requiredField">${this.optionalFields(table, view?.requiredField)}</select></label>
        <label>${tr('排序字段', 'Sort field')}<select name="sortField">${this.optionalFields(table, view?.orderBy?.field)}</select></label>
        <label>${tr('排序顺序', 'Sort direction')}<select name="sortDirection"><option value="desc">${tr('降序', 'Descending')}</option><option value="asc"${view?.orderBy?.direction === 'asc' ? ' selected' : ''}>${tr('升序', 'Ascending')}</option></select></label>
        <label>${tr('JSON 字段匹配', 'JSON field match')}<textarea name="where" rows="2" maxlength="4000">${esc(JSON.stringify(view?.where ?? {}))}</textarea></label>
      </details>
      <details><summary>${tr('阅读页设置', 'Reader settings')}</summary><label>${tr('阅读页配置 JSON', 'Reader configuration JSON')}<textarea name="readerConfig" rows="6" maxlength="4000">${esc(view?.reader ? JSON.stringify(view.reader, null, 2) : '')}</textarea></label><small>${tr('可配置卡片布局、原文链接、日期和同专题关联视图。留空使用默认布局。', 'Configure the layout, original link, date and related views. Leave blank for defaults.')}</small></details>
      <button type="button" class="text-button" data-remove-view>${tr('移除视图', 'Remove view')}</button></fieldset></details>`;
  }

  private revealEditorField(field: HTMLElement) {
    if (!field.closest('.topic-editor')) return;
    for (
      let details = field.closest('details');
      details;
      details = details.parentElement?.closest('details') ?? null
    )
      details.open = true;
  }

  private parseEditorJson(field: HTMLTextAreaElement, label: string) {
    if (!field.value.trim()) return undefined;
    try {
      const value: unknown = JSON.parse(field.value);
      if (value && typeof value === 'object' && !Array.isArray(value))
        return value;
    } catch {
      /* Report a field-specific message without echoing the input. */
    }
    const message = tr(
      `${label}必须是有效的 JSON 对象。`,
      `${label} must be a valid JSON object.`,
    );
    field.setCustomValidity(message);
    this.revealEditorField(field);
    field.reportValidity();
    throw new Error(message);
  }

  private fieldOptions(tableId: string, selected: ResultView['fields']) {
    const fields = new Map(selected.map((field) => [field.key, field]));
    for (const key of Object.keys(
      this.tables.find((table) => table.id === tableId)?.schema.properties ??
        {},
    ))
      if (!fields.has(key)) fields.set(key, { key, label: key });
    return [...fields]
      .map(
        ([key, { label, format }]) =>
          `<option value="${esc(key)}"${format ? ` data-format="${esc(format)}"` : ''}${selected.some((field) => field.key === key) ? ' selected' : ''}>${esc(label)}</option>`,
      )
      .join('');
  }

  private setFieldOptions(fieldset: HTMLFieldSetElement) {
    const table = fieldset.querySelector<HTMLSelectElement>(
      'select[name="table"]',
    )!.value;
    fieldset.querySelector('select[name="field"]')!.innerHTML =
      this.fieldOptions(table, []);
    for (const name of ['itemField', 'requiredField', 'sortField'])
      fieldset.querySelector(`select[name="${name}"]`)!.innerHTML =
        this.optionalFields(table);
    this.renderFormats(fieldset);
  }

  private optionalFields(table: string, selected?: string) {
    const fields = new Set(
      Object.keys(
        this.tables.find((entry) => entry.id === table)?.schema.properties ??
          {},
      ),
    );
    if (selected) fields.add(selected);
    return (
      `<option value="">${tr('无', 'None')}</option>` +
      [...fields]
        .map(
          (key) =>
            `<option value="${esc(key)}"${key === selected ? ' selected' : ''}>${esc(key)}</option>`,
        )
        .join('')
    );
  }

  private formatOptions(fields: ResultField[]) {
    const formats = [
      ['text', tr('纯文本', 'Text')],
      ['metadata', tr('概要信息', 'Metadata')],
      ['date', tr('日期', 'Date')],
      ['markdown', 'Markdown'],
      ['number', tr('数字', 'Number')],
      ['link', tr('链接', 'Link')],
      ['prose', tr('长文本', 'Long text')],
      ['badge', tr('状态标签', 'Badge')],
    ];
    return fields
      .map(
        ({ key, label, format }) =>
          `<label>${esc(label)}<select data-field-format="${esc(key)}">${formats
            .map(
              ([value, name]) =>
                `<option value="${value}"${format === value ? ' selected' : ''}>${name}</option>`,
            )
            .join('')}</select></label>`,
      )
      .join('');
  }

  private selectedFields(fieldset: Element): ResultField[] {
    return [
      ...fieldset.querySelector<HTMLSelectElement>('select[name="field"]')!
        .selectedOptions,
    ].map((option) => ({
      key: option.value,
      label: option.textContent || option.value,
      ...(option.dataset.format && {
        format: option.dataset.format as ResultField['format'],
      }),
    }));
  }

  private renderFormats(fieldset: Element) {
    fieldset.querySelector('[data-result-formats]')!.innerHTML =
      this.formatOptions(this.selectedFields(fieldset));
  }

  private async save(form: HTMLFormElement) {
    const editingTopic = this.topic;
    const data = new FormData(form);
    const views = [
      ...form.querySelectorAll<HTMLFieldSetElement>('[data-view-config]'),
    ].map((entry) => {
      const readerConfig = this.parseEditorJson(
        entry.querySelector<HTMLTextAreaElement>(
          'textarea[name="readerConfig"]',
        )!,
        tr('阅读页配置', 'Reader configuration'),
      );
      const sortField = entry.querySelector<HTMLSelectElement>(
        'select[name="sortField"]',
      )!.value;
      const where =
        this.parseEditorJson(
          entry.querySelector<HTMLTextAreaElement>('textarea[name="where"]')!,
          tr('筛选条件', 'Filter'),
        ) ?? {};
      return {
        id: entry.dataset.viewConfig,
        title: entry.querySelector<HTMLInputElement>('input[name="viewTitle"]')!
          .value,
        tableId: entry.querySelector<HTMLSelectElement>('select[name="table"]')!
          .value,
        layout: entry.querySelector<HTMLSelectElement>('select[name="layout"]')!
          .value,
        itemField:
          entry.querySelector<HTMLSelectElement>('select[name="itemField"]')!
            .value || undefined,
        requiredField:
          entry.querySelector<HTMLSelectElement>(
            'select[name="requiredField"]',
          )!.value || undefined,
        orderBy: sortField
          ? {
              field: sortField,
              direction: entry.querySelector<HTMLSelectElement>(
                'select[name="sortDirection"]',
              )!.value,
            }
          : undefined,
        fields: this.selectedFields(entry),
        ...(readerConfig && { reader: readerConfig }),
        where,
      };
    });
    const taskIds = data.getAll('workflow').map(String);
    const researchTaskIds = data.getAll('discovery').map(String);
    const newResearchTasks = [
      ...form.querySelectorAll<HTMLFieldSetElement>('[data-discovery-config]'),
    ].map((draft) => {
      const guidance = draft
        .querySelector<HTMLTextAreaElement>('[name="discoveryGuidance"]')!
        .value.trim();
      return {
        name: draft.querySelector<HTMLInputElement>('[name="discoveryName"]')!
          .value,
        objective: draft.querySelector<HTMLTextAreaElement>(
          '[name="discoveryObjective"]',
        )!.value,
        ...(guidance && { guidance }),
        mode: draft.querySelector<HTMLSelectElement>('[name="discoveryMode"]')!
          .value,
        enabled: draft.querySelector<HTMLInputElement>(
          '[name="discoveryEnabled"]',
        )!.checked,
        intervalSeconds: Number(
          draft.querySelector<HTMLSelectElement>('[name="discoveryInterval"]')!
            .value,
        ),
      };
    });
    this.saving = true;
    this.request++;
    const submit = form.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    const controls = [
      ...form.querySelectorAll<
        | HTMLInputElement
        | HTMLSelectElement
        | HTMLTextAreaElement
        | HTMLButtonElement
      >('input,select,textarea,button'),
    ];
    const disabled = controls.map((control) => control.disabled);
    controls.forEach((control) => (control.disabled = true));
    submit.textContent = tr('正在保存…', 'Saving…');
    try {
      if (
        !editingTopic &&
        data.has('autoDiscovery') &&
        String(data.get('objective') ?? '').trim() &&
        !researchTaskIds.length &&
        !newResearchTasks.length
      ) {
        const status = form.querySelector<HTMLElement>(
          '[data-discovery-suggestions]',
        )!;
        status.hidden = false;
        status.textContent = tr(
          '正在按目标配置持续发现…',
          'Configuring ongoing discovery from the goal…',
        );
        const plan = await this.options.api<{
          reuse: string[];
          drafts: DiscoveryDraft[];
        }>('/research/topic-plan', 'POST', {
          name: data.get('name'),
          objective: data.get('objective'),
          scheduled: true,
        });
        if (!plan.reuse.length && !plan.drafts.length)
          throw new Error(
            tr(
              '尚未生成可用的发现任务，请调整目标或手动添加。',
              'No usable discovery tasks were proposed. Adjust the goal or add tasks manually.',
            ),
          );
        researchTaskIds.push(...plan.reuse);
        for (const draft of plan.drafts)
          newResearchTasks.push({
            ...draft,
            enabled: true,
            guidance: draft.guidance ?? '',
          });
      }
      const { topic } = await this.options.api<{ topic: Topic }>(
        '/topics',
        'POST',
        {
          ...(editingTopic
            ? { id: editingTopic.id, revision: editingTopic.revision }
            : {}),
          ...(newResearchTasks.length && { newResearchTasks }),
          definition: {
            name: data.get('name'),
            objective: data.get('objective'),
            researchTaskIds,
            taskIds,
            views,
          },
        },
      );
      this.options.onSaved();
      if (!this.root.contains(form)) return;
      this.topic = topic;
      const summary = { ...topic, viewCount: topic.views.length };
      this.topics = [
        ...this.topics.filter((entry) => entry.id !== topic.id),
        summary,
      ];
      this.remember('ow-last-topic', topic.id);
      this.editor = false;
      if (
        newResearchTasks.length ||
        (!topic.views.length && researchTaskIds.length)
      )
        this.panel = 'discovery';
      if (
        !topic.views.some((view) => view.id === this.resultId) &&
        this.resultId !== '~saved'
      )
        this.resultId = topic.views[0]?.id ?? '';
      const routeState = new URLSearchParams();
      if (this.resultId) routeState.set('view', this.resultId);
      if (this.panel !== 'results') routeState.set('panel', this.panel);
      history.replaceState(null, '', topicHref(topic.id, routeState));
      this.remember('ow-topic-state:' + topic.id, routeState.toString());
      if (this.visible) this.renderTopic();
    } catch (error) {
      if (this.root.contains(form)) throw error;
    } finally {
      this.saving = false;
      controls.forEach(
        (control, index) => (control.disabled = disabled[index]),
      );
      submit.textContent = tr('保存专题', 'Save topic');
    }
  }

  private async click(button: HTMLButtonElement) {
    if (button.hasAttribute('data-topic-workflow-retry')) {
      await this.loadWorkflowState(button);
      return;
    }
    const {
      topicOpen,
      topicPanel,
      resultView,
      topicOffset,
      topicWorkflow,
      topicDiscovery,
      topicItem,
      topicResult,
    } = button.dataset;
    if (topicOpen) {
      if (topicOpen !== this.topic?.id)
        history.pushState(null, '', topicHref(topicOpen));
      await this.open(topicOpen);
    } else if (topicItem) await this.options.openItem(topicItem, button);
    else if (topicResult !== undefined)
      this.showResult(Number(topicResult), true);
    else if (button.hasAttribute('data-topic-back')) {
      button.closest('.topic-results-layout')?.removeAttribute('data-reading');
      this.root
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
      await this.show(id);
      if (
        this.topic?.id === id &&
        this.root.querySelector('.topic-workspace-heading')
      )
        await this.edit();
    } else if (button.hasAttribute('data-topic-edit')) {
      if (this.topic) await this.edit();
      else await this.create();
    } else if (button.hasAttribute('data-cancel-topic')) {
      if (!this.discardEditor()) return;
      this.editor = false;
      if (this.topic) this.renderTopic();
      else await this.show();
    } else if (button.dataset.topicSource)
      this.options.openSource(
        button.dataset.topicSource,
        button.dataset.topicSourceRun,
      );
    else if (button.hasAttribute('data-topic-refresh')) {
      if (this.panel === 'discovery') this.renderPanel();
      else await this.loadWorkflowState(button);
    } else if (topicPanel) {
      this.resultRequest++;
      this.panel = topicPanel as Panel;
      const state = new URLSearchParams(topicLocation()?.state);
      if (this.panel === 'results') state.delete('panel');
      else state.set('panel', this.panel);
      const href = topicHref(this.topic!.id, state);
      if (location.hash !== href) history.pushState(null, '', href);
      this.remember('ow-topic-state:' + this.topic!.id, state.toString());
      this.renderTopic();
      this.root
        .querySelector<HTMLButtonElement>(
          `.topic-navigation [data-topic-panel="${CSS.escape(topicPanel)}"]`,
        )
        ?.focus();
      window.scrollTo({ top: 0 });
    } else if (resultView) {
      if (this.resultId !== resultView) this.resultQuery = '';
      this.resultId = resultView;
      history.pushState(
        null,
        '',
        topicHref(this.topic!.id, new URLSearchParams({ view: resultView })),
      );
      this.remember(
        'ow-topic-state:' + this.topic!.id,
        new URLSearchParams({ view: resultView }).toString(),
      );
      this.renderPanel();
      this.options.onTopicChange(this.topic);
      this.root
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
        this.root
          .querySelector<HTMLButtonElement>('[data-topic-result]')
          ?.focus();
      }
    } else if (topicWorkflow)
      this.options.openWorkflow(topicWorkflow, button.dataset.topicRun);
    else if (topicDiscovery) this.options.openDiscovery(topicDiscovery);
    else if (button.hasAttribute('data-suggest-discovery'))
      await this.suggestDiscovery(button);
    else if (button.hasAttribute('data-add-discovery')) {
      const form = button.closest('form')!;
      const drafts = form.querySelector('[data-discovery-drafts]')!;
      const name = form
        .querySelector<HTMLInputElement>('[name="name"]')!
        .value.trim();
      const first = !drafts.childElementCount;
      drafts.insertAdjacentHTML(
        'beforeend',
        this.discoveryEditor(
          first
            ? {
                name: name
                  ? name + tr(' · 信源发现', ' · Source discovery')
                  : '',
                objective: form
                  .querySelector<HTMLTextAreaElement>('[name="objective"]')!
                  .value.trim(),
              }
            : undefined,
        ),
      );
      drafts.lastElementChild?.querySelector('input')?.focus();
    } else if (button.hasAttribute('data-remove-discovery'))
      button.closest('fieldset')?.remove();
    else if (button.hasAttribute('data-add-view')) {
      this.root
        .querySelector('[data-view-editor]')!
        .insertAdjacentHTML('beforeend', this.viewEditor());
      this.root
        .querySelector<HTMLElement>(
          '[data-view-editor] > details:last-child input',
        )
        ?.focus();
    } else if (button.hasAttribute('data-remove-view')) {
      const view = button.closest('.topic-view-editor');
      const next = view?.nextElementSibling ?? view?.previousElementSibling;
      view?.remove();
      (
        next?.querySelector<HTMLElement>('summary') ??
        this.root.querySelector<HTMLElement>('[data-add-view]')
      )?.focus();
    }
  }
}
