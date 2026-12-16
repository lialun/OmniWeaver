import { taskModelSettings } from './task-model-settings';
import { taskTrigger } from './task-trigger';
import { WorkflowMap, type WorkflowSummary } from './workflow-map';
import { openTables, openComponents } from './table-ui';
import { activeLanguage } from './i18n';
import {
  mountTaskCards,
  openMcpConnections,
  taskCardContext,
  taskCardHasEdits,
  taskCardHasUnsavedChanges,
  refreshTaskCard,
  openTaskCardRun,
  showTaskCardWorkflow,
  type TaskCardOptions,
} from './task-ui';

const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const esc = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
type Summary = WorkflowSummary;
interface WorkspaceOptions extends TaskCardOptions {
  select: (id: string) => void;
  location?: (id?: string, runId?: string, push?: boolean) => void;
  continueChat: () => void;
}

/** The browser and stage stay mounted; only the selected card is moved. */
export class TaskWorkspace {
  selected = '';
  creating = false;
  items: Summary[] = [];
  hosts = new Map<string, HTMLElement>();
  category = 'all';
  query = '';
  schedule = 'all';
  runStatus = 'all';
  topicScope = 'all';
  visible = false;
  private showRequest = 0;
  mode: 'map' | 'detail' = 'map';
  private map?: WorkflowMap;
  private modelHosts = new Map<string, HTMLElement>();
  timer?: ReturnType<typeof setTimeout>;
  loading?: Promise<void>;
  private listLoaded = false;

  constructor(
    readonly root: HTMLElement,
    readonly options: WorkspaceOptions,
  ) {
    root.innerHTML = `<div class="task-page-heading"><div><h1>${tr('工作流', 'Workflows')}</h1></div><div class="task-page-actions"><details class="task-resource-menu"><summary>${tr('资源与工具', 'Resources & tools')}</summary><div><button class="text-button" data-new-from-template>${tr('从模板新建工作流','Create from template')}</button><button class="text-button" data-task-tables>${tr('数据表', 'Data tables')}</button><button class="text-button" data-task-components>${tr('组件能力', 'Components')}</button><button class="text-button" data-task-connections>${tr('外部 MCP 连接', 'MCP connections')}</button><button class="text-button" data-task-reload>${tr('刷新任务列表', 'Refresh task list')}</button></div></details></div></div>
    <nav class="workflow-workspace-tabs" aria-label="${tr('工作流导航', 'Workflow navigation')}"><button type="button" data-workspace-mode="map" aria-pressed="true">${tr('全局关系', 'Global map')}</button><button type="button" data-workspace-mode="detail" aria-pressed="false">${tr('工作流详情', 'Workflow detail')}</button></nav><div class="task-load-notice" data-task-list-notice hidden><p role="status" data-task-list-error></p><button type="button" class="button secondary" data-task-list-retry>${tr('重试', 'Retry')}</button></div><section class="panel workflow-map" data-workspace-map aria-label="${tr('全局工作流', 'Global workflows')}"></section><div class="task-workbench" hidden><details class="task-browser panel"><summary>${tr('切换工作流', 'Switch workflow')}</summary><div class="task-browser-tools"><label class="search"><input type="search" data-task-search aria-label="${tr('搜索任务', 'Search tasks')}" placeholder="${tr('搜索名称或描述', 'Search name or description')}"></label><div class="task-categories" role="group" aria-label="${tr('任务分类', 'Task categories')}">${[
      ['all', tr('全部任务', 'All tasks')],
      ['flow', tr('多步骤流程', 'Multi-step flows')],
      ['single', tr('单步任务', 'Single-step tasks')],
    ]
      .map(
        ([key, label]) =>
          `<button type="button" data-task-category="${key}" aria-pressed="${key === 'all'}"><span>${label}</span><span data-count="${key}">0</span></button>`,
      )
      .join(
        '',
      )}</div><div class="task-browser-filters"><select data-task-schedule aria-label="${tr('运行方式', 'Run mode')}"><option value="all">${tr('所有运行方式', 'All run modes')}</option><option value="collection">${tr('采集后自动运行', 'After collection')}</option><option value="table">${tr('数据表变化', 'Table changes')}</option><option value="scheduled">${tr('定时运行', 'Scheduled')}</option><option value="disabled">${tr('自动运行未启用', 'Automatic runs off')}</option></select><select data-task-status aria-label="${tr('最近运行状态', 'Latest run status')}">${[
      ['all', tr('所有运行状态', 'All statuses')],
      ['running', tr('运行中', 'Running')],
      ['failed', tr('失败或中断', 'Failed or interrupted')],
      ['succeeded', tr('已完成', 'Succeeded')],
      ['idle', tr('尚未运行', 'Not run yet')],
    ]
      .map(([value, label]) => `<option value="${value}">${label}</option>`)
      .join(
        '',
      )}</select></div></div><div class="task-browser-list" data-task-list></div></details>
    <div class="task-stage"><section class="task-flow-pane panel" data-task-flow aria-label="${tr('任务流程与调试', 'Task flow and debugging')}"></section><section class="task-assistant panel"><header class="task-assistant-head"><div><strong>${tr('AI 助手', 'AI assistant')}</strong><p data-task-scope></p></div><button type="button" class="text-button" data-task-continue>${tr('在 AI 对话中继续', 'Continue in AI chat')}</button><button type="button" class="text-button" data-task-assistant-toggle aria-expanded="false" aria-controls="task-chat-host">${tr('展开助手', 'Expand assistant')}</button></header><div id="task-chat-host" data-task-chat-host hidden></div></section></div></div>`;
    root
      .querySelectorAll<HTMLElement>('[data-workspace-mode]')
      .forEach((button) =>
        button.addEventListener('click', () => {
          if (button.dataset.workspaceMode === 'map') this.showMap();
          else {
            this.setMode('detail');
            if (this.selected)
              this.options.location?.(
                this.selected,
                this.context()?.runId,
                true,
              );
            if (!this.listLoaded)
              void this.reload().then(() => {
                if (this.visible && this.mode === 'detail')
                  this.openDefaultDetail();
              });
            else if (!this.loading) this.openDefaultDetail();
          }
        }),
      );
    const resources = root.querySelector<HTMLDetailsElement>(
      '.task-resource-menu',
    )!;
    resources.addEventListener(
      'click',
      (event) => {
        if ((event.target as HTMLElement).closest('button')) {
          // The native dialog must return to a visible owner after this menu closes.
          resources
            .querySelector<HTMLElement>('summary')!
            .focus({ preventScroll: true });
          resources.open = false;
        }
      },
      { capture: true },
    );
    root
      .querySelector('[data-task-assistant-toggle]')!
      .addEventListener('click', () => {
        const host = root.querySelector<HTMLElement>('[data-task-chat-host]')!;
        host.hidden = !host.hidden;
        this.syncAssistant();
      });
    root
      .querySelector('[data-task-tables]')!
      .addEventListener('click', () => void openTables());
    root
      .querySelector('[data-task-components]')!
      .addEventListener('click', () => void openComponents());
    root
      .querySelector('[data-task-connections]')!
      .addEventListener('click', () => void openMcpConnections());
    root
      .querySelector('[data-task-list-retry]')!
      .addEventListener('click', () => {
        void this.reload().then(() => {
          if (this.mode === 'detail') this.openDefaultDetail();
        });
      });
    root.querySelector('[data-task-reload]')!.addEventListener('click', () => {
      void this.reload();
      const host = this.hosts.get(this.selected);
      if (host) void refreshTaskCard(host);
    });
    const scope = document.createElement('select');
    scope.className = 'task-scope-filter';
    scope.setAttribute('aria-label', tr('工作流范围', 'Workflow scope'));
    scope.dataset.taskTopicScope = '';
    scope.addEventListener('change', () => {
      this.topicScope = scope.value;
      this.renderList();
    });
    root.querySelector('.task-browser-filters')!.append(scope);
    root
      .querySelector('[data-task-continue]')!
      .addEventListener('click', options.continueChat);
    root
      .querySelector<HTMLInputElement>('[data-task-search]')!
      .addEventListener('input', (e) => {
        this.query = (e.target as HTMLInputElement).value;
        this.renderList();
      });
    root
      .querySelector('[data-task-schedule]')!
      .addEventListener('change', (e) => {
        this.schedule = (e.target as HTMLSelectElement).value;
        this.renderList();
      });
    root
      .querySelector('[data-task-status]')!
      .addEventListener('change', (e) => {
        this.runStatus = (e.target as HTMLSelectElement).value;
        this.renderList();
      });
    root.querySelector('.task-categories')!.addEventListener('click', (e) => {
      const key = (e.target as HTMLElement).closest<HTMLElement>(
        '[data-task-category]',
      )?.dataset.taskCategory;
      if (key) {
        this.category = key;
        this.renderList();
      }
    });
    root.querySelector('[data-task-list]')!.addEventListener('click', (e) => {
      const id = (e.target as HTMLElement).closest<HTMLElement>(
        '[data-open-task]',
      )?.dataset.openTask;
      if (id) this.select(id);
    });
    this.root.querySelector('[data-task-flow]')!.textContent = tr(
      '正在加载任务…',
      'Loading tasks…',
    );
  }
  async show(id?: string, runId?: string, fromTopic = false) {
    const request = ++this.showRequest;
    this.visible = true;
    const sameDetail =
      fromTopic && id === this.selected && this.mode === 'detail';
    this.root.toggleAttribute('data-from-topic', fromTopic);
    if (fromTopic && !sameDetail) {
      this.root.querySelector<HTMLDetailsElement>('.task-browser')!.open =
        false;
      this.root.querySelector<HTMLElement>('[data-task-chat-host]')!.hidden =
        true;
      this.syncAssistant();
    }
    if (id) {
      this.setMode('detail');
      this.topicScope = 'all';
      this.select(id, runId ?? '');
      const host = this.hosts.get(id);
      if (!runId && host && taskCardContext(host)?.runId)
        await showTaskCardWorkflow(host);
    } else {
      this.showMap();
    }
    await this.reload();
    if (!this.visible || request !== this.showRequest) return false;
    if (runId && id && id === this.selected) {
      const host = this.hosts.get(id);
      if (host && taskCardContext(host)?.runId !== runId)
        await openTaskCardRun(host, runId);
    }
    if (!this.visible || request !== this.showRequest) return false;
    if (this.mode === 'detail') {
      this.openDefaultDetail();
      if (this.selected)
        this.options.location?.(this.selected, this.context()?.runId);
    }
    return true;
  }
  private openDefaultDetail() {
    if (this.selected || this.creating || !this.listLoaded) return;
    const remembered = localStorage.getItem('omniweaver.selectedTask');
    const next =
      this.items.find((item) => item.id === remembered) ?? this.items[0];
    if (next) this.select(next.id);
    else this.create(false);
  }
  hasUnsavedChanges() {
    return (
      [...this.hosts.values()].some(taskCardHasUnsavedChanges) ||
      [...this.modelHosts.values()].some((panel) =>
        panel.hasAttribute('data-model-edited'),
      )
    );
  }
  hide() {
    this.visible = false;
    this.showRequest++;
    clearTimeout(this.timer);
  }
  select(id: string, runId?: string) {
    this.setMode('detail');
    if (id === this.selected && !this.creating) {
      this.options.location?.(id, runId ?? this.context()?.runId, true);
      return;
    }
    this.selected = id;
    this.creating = false;
    localStorage.setItem('omniweaver.selectedTask', id);
    const pane = this.root.querySelector<HTMLElement>('[data-task-flow]')!;
    let host = this.hosts.get(id);
    if (!host) {
      host = document.createElement('section');
      host.className = 'task-card-host';
      host.dataset.taskId = id;
      host.dataset.taskRun = '';
      this.hosts.set(id, host);
    }
    const modelSettings = document.createElement('details');
    modelSettings.className = 'task-workflow-model';
    modelSettings.hidden = true;
    const modelLabel = document.createElement('summary');
    modelLabel.textContent = tr('工作流模型设置', 'Workflow model settings');
    modelSettings.append(modelLabel);
    pane.replaceChildren(host, modelSettings);
    this.options.select(id);
    mountTaskCards(pane, {
      ...this.options,
      open: (id) => {
        this.select(id);
        window.scrollTo({ top: 0 });
      },
      relations: (id) => this.showMap(id),
      context: (value) => {
        if (id !== this.selected || !this.visible) return;
        this.options.context(value);
        if (this.mode === 'detail') this.options.location?.(id, value.runId);
        this.scope();
      },
      updated: () => {
        if (id === this.selected) this.scope();
      },
    });
    this.renderList();
    this.scope();
    this.options.location?.(id, runId ?? taskCardContext(host)?.runId, true);
  }
  create(focus = true) {
    this.setMode('detail');
    this.selected = '';
    this.creating = true;
    this.renderEmpty();
    this.options.select('new');
    this.renderList();
    this.scope();
    if (focus) this.options.prompt('');
  }
  refreshCurrent() {
    const host = this.hosts.get(this.selected);
    if (host) void refreshTaskCard(host);
  }
  showAssistant() {
    this.root.querySelector<HTMLElement>('[data-task-chat-host]')!.hidden =
      false;
    this.syncAssistant();
  }

  private syncAssistant() {
    const open = !this.root.querySelector<HTMLElement>('[data-task-chat-host]')!
      .hidden;
    const button = this.root.querySelector<HTMLButtonElement>(
      '[data-task-assistant-toggle]',
    )!;
    const revealed = open && button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', String(open));
    button.textContent = open
      ? tr('收起', 'Collapse')
      : tr('展开助手', 'Expand assistant');
    if (revealed) {
      const host = this.root.querySelector<HTMLElement>(
        '[data-task-chat-host]',
      )!;
      if (host.checkVisibility()) host.scrollIntoView({ block: 'nearest' });
    }
  }

  private setMode(mode: 'map' | 'detail') {
    const changed = this.mode !== mode;
    this.mode = mode;
    this.root.querySelector<HTMLElement>('[data-workspace-map]')!.hidden =
      mode !== 'map';
    this.root.querySelector<HTMLElement>('.task-workbench')!.hidden =
      mode !== 'detail';
    this.root
      .querySelectorAll<HTMLElement>('[data-workspace-mode]')
      .forEach((b) =>
        b.setAttribute(
          'aria-pressed',
          String(b.dataset.workspaceMode === mode),
        ),
      );
    if (changed) window.scrollTo({ top: 0 });
  }
  showMap(focus?: string) {
    this.root.removeAttribute('data-from-topic');
    const changed = this.mode !== 'map';
    this.setMode('map');
    if (this.visible) this.options.location?.(undefined, undefined, changed);
    if (this.map && !focus) return;
    this.map?.destroy();
    this.map = new WorkflowMap(
      this.root.querySelector<HTMLElement>('[data-workspace-map]')!,
      {
        api: async <T>(path: string): Promise<T> => {
          const response = await fetch('/api' + path, {
            headers: { 'x-omniweaver-ui': '1' },
          });
          if (!response.ok)
            throw Error(tr('关系读取失败', 'Could not load connections'));
          return response.json() as Promise<T>;
        },
        open: (id, runId) => {
          this.select(id);
          const host = this.hosts.get(id);
          if (host) {
            if (runId) void openTaskCardRun(host, runId);
            else void showTaskCardWorkflow(host);
          }
        },
        focus,
      },
    );
    void this.map.load();
  }

  context() {
    const host = this.hosts.get(this.selected);
    return host ? taskCardContext(host) : undefined;
  }
  hasEdits() {
    const host = this.hosts.get(this.selected);
    return host ? taskCardHasEdits(host) : false;
  }
  scope() {
    const context = this.context();
    this.root.querySelector<HTMLElement>('.task-assistant')!.hidden = Boolean(
      this.selected && !context,
    );
    const modelSettings = this.root.querySelector<HTMLElement>(
      '.task-workflow-model',
    );
    if (modelSettings) {
      modelSettings.hidden = !context;
      if (context && !modelSettings.querySelector('.task-model-settings')) {
        let panel = this.modelHosts.get(this.selected);
        if (!panel) {
          panel = taskModelSettings(this.selected);
          this.modelHosts.set(this.selected, panel);
        }
        modelSettings.append(panel);
      }
    }
    const title = this.hosts
      .get(this.selected)
      ?.querySelector('[data-task-title]')?.textContent;
    this.root.querySelector('[data-task-scope]')!.textContent = this.selected
      ? `${title ?? tr('加载任务…', 'Loading task…')}${context ? ` · ${tr('整条工作流', 'Whole workflow')} · v${context.revision}${context.runId ? tr(' · 附运行记录', ' · With run evidence') : ''}` : ''}`
      : tr(
          '描述目标即可创建任务，例如“每天汇总新内容并保存”。',
          'Describe your goal to create a task, e.g. “Summarize and save new items every day.”',
        );
  }
  renderEmpty() {
    this.root.querySelector('[data-task-flow]')!.innerHTML =
      `<div class="task-stage-empty"><span class="task-empty-symbol">◇</span><h2>${tr('从一个目标开始', 'Start with a goal')}</h2><p class="no-chat-workflow" hidden>${tr('请从资源与工具中选择「从模板新建工作流」。','Choose Create from template in Resources & tools.')}</p><p class="with-chat-workflow">${tr('在下方描述需要完成的事，AI 创建后，真实可执行的步骤会显示在这里。', 'Describe what you need below. The executable steps will appear here after AI creates the task.')}</p><div>${[tr('把最新内容整理成摘要并保存', 'Summarize and save new content'), tr('创建一个可重复执行的 AI 任务', 'Create a reusable AI task')].map((text) => `<button type="button" class="text-button" data-task-example="${esc(text)}">${esc(text)} ↗</button>`).join('')}</div></div>`;
    this.root
      .querySelectorAll<HTMLElement>('[data-task-example]')
      .forEach((button) =>
        button.addEventListener('click', () =>
          this.options.prompt(button.dataset.taskExample!),
        ),
      );
  }
  renderList() {
    const scope = this.root.querySelector<HTMLSelectElement>(
      '[data-task-topic-scope]',
    )!;
    const topics = new Map(
      this.items.flatMap((task) =>
        task.topic ? [[task.topic.id, task.topic.name] as const] : [],
      ),
    );
    const scopeOptions = [
      ['all', tr('全部工作流', 'All workflows')],
      ['platform', tr('平台通用处理', 'Shared platform processing')],
      ['other', tr('其他任务', 'Other tasks')],
      [
        'example',
        tr('示例与验收（默认收起）', 'Examples and checks (hidden by default)'),
      ],
      ...topics,
    ];
    const markup = scopeOptions
      .map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`)
      .join('');
    if (scope.dataset.key !== markup) {
      scope.innerHTML = markup;
      scope.dataset.key = markup;
    }
    if (!scopeOptions.some(([id]) => id === this.topicScope))
      this.topicScope = 'all';
    scope.value = this.topicScope;
    const inScope = (task: Summary) =>
      (this.topicScope === 'all' &&
        (task.scope !== 'example' || Boolean(this.query.trim()))) ||
      (this.topicScope === 'platform'
        ? task.scope === 'platform'
        : this.topicScope === 'example'
          ? task.scope === 'example'
          : this.topicScope === 'other'
            ? !task.topic &&
              task.scope !== 'platform' &&
              task.scope !== 'example'
            : this.topicScope === task.topic?.id);
    const matchesCategory = (task: Summary, key: string) =>
      key === 'all' ||
      (key === 'flow' ? task.nodeCount > 1 : task.nodeCount === 1);
    this.root
      .querySelectorAll<HTMLElement>('[data-task-category]')
      .forEach((button) => {
        button.setAttribute(
          'aria-pressed',
          String(button.dataset.taskCategory === this.category),
        );
        button.querySelector('[data-count]')!.textContent = String(
          this.items.filter(
            (t) =>
              inScope(t) && matchesCategory(t, button.dataset.taskCategory!),
          ).length,
        );
      });
    const query = this.query.trim().toLocaleLowerCase();
    const items = this.items.filter(
      (t) =>
        inScope(t) &&
        matchesCategory(t, this.category) &&
        (!query ||
          `${t.name} ${t.description ?? ''}`
            .toLocaleLowerCase()
            .includes(query)) &&
        (this.schedule === 'all' ||
          (this.schedule === 'collection'
            ? t.enabled && Boolean(t.onCollection||t.onSourceFailure)
            : this.schedule === 'table'
              ? t.enabled && Boolean(t.onTable)
              : this.schedule === 'scheduled'
                ? t.enabled && !t.onCollection && !t.onSourceFailure && !t.onTable
                : !t.enabled)) &&
        (this.runStatus === 'all' ||
          (this.runStatus === 'idle'
            ? !t.lastRun
            : this.runStatus === 'failed'
              ? ['failed', 'interrupted'].includes(t.lastRun?.status ?? '')
              : t.lastRun?.status === this.runStatus)),
    );
    const labels: Record<string, string> = {
      running: tr('运行中', 'Running'),
      failed: tr('失败', 'Failed'),
      interrupted: tr('已中断', 'Interrupted'),
      cancelled: tr('已取消', 'Cancelled'),
      succeeded: tr('已完成', 'Succeeded'),
    };
    const html =
      items
        .map(
          (t) =>
            `<button type="button" class="task-browser-item${t.id === this.selected ? ' selected' : ''}" data-open-task="${esc(t.id)}" aria-pressed="${t.id === this.selected}"><strong>${esc(t.name)}</strong>${t.description ? `<p>${esc(t.description)}</p>` : ''}<span>${t.nodeCount} ${tr('个步骤', 'steps')} · v${t.revision} · ${t.enabled ? (t.onSourceFailure ? taskTrigger(t).title : t.onTable ? tr('数据表变化', 'Table changes') : t.onCollection ? tr('采集后自动运行', 'After collection') : t.onSchedule ? taskTrigger(t).title + ' · ' + t.onSchedule.timeZone : tr('定时', 'Scheduled')) : tr('自动未启用', 'Auto off')}</span><small data-status="${esc(t.lastRun?.status ?? 'idle')}">${labels[t.lastRun?.status ?? ''] ?? tr('尚未运行', 'Not run yet')}</small></button>`,
        )
        .join('') ||
      `<div class="task-list-empty">${this.items.length ? tr('没有符合筛选条件的任务', 'No tasks match these filters') : tr('还没有工作流，请在 AI 对话中描述希望如何处理信息。', 'No workflows yet. Describe how you want to process information in AI chat.')}</div>`;
    const list = this.root.querySelector<HTMLElement>('[data-task-list]')!;
    if (list.dataset.key !== html) {
      const focusedId = list.contains(document.activeElement)
        ? (document.activeElement as HTMLElement).dataset.openTask
        : undefined;
      list.innerHTML = html;
      list.dataset.key = html;
      if (focusedId)
        (
          list.querySelector<HTMLElement>(
            `[data-open-task="${CSS.escape(focusedId)}"]`,
          ) ?? this.root.querySelector<HTMLElement>('[data-task-search]')
        )?.focus({ preventScroll: true });
    }
  }
  async reload() {
    if (this.loading) return this.loading;
    if (!this.listLoaded) {
      this.root.querySelector<HTMLElement>('[data-task-list-notice]')!.hidden =
        true;
      if (this.mode === 'detail' && !this.selected)
        this.root.querySelector('[data-task-flow]')!.innerHTML =
          `<p class="task-stage-empty" role="status">${tr('正在读取工作流…', 'Loading workflows…')}</p>`;
    }
    this.loading = (async () => {
      try {
        const response = await fetch('/api/tasks', {
          headers: { 'x-omniweaver-ui': '1' },
        });
        if (!response.ok)
          throw new Error(
            tr(
              '任务加载失败，请点击刷新重试。',
              'Could not load tasks. Select Refresh to retry.',
            ),
          );
        const value = (await response.json()) as { items: Summary[] };
        this.items = value.items;
        this.listLoaded = true;
        this.root.querySelector<HTMLElement>(
          '[data-task-list-notice]',
        )!.hidden = true;
        this.root.querySelector('[data-task-list-error]')!.textContent = '';
        this.renderList();
        if (
          this.visible &&
          this.selected &&
          !this.items.some((t) => t.id === this.selected)
        ) {
          const host = this.hosts.get(this.selected);
          if (host && taskCardHasEdits(host)) {
            this.root.querySelector<HTMLElement>(
              '[data-task-list-notice]',
            )!.hidden = false;
            this.root.querySelector('[data-task-list-error]')!.textContent = tr(
              '当前工作流已不在列表中。未保存的更改仍保留，请先复制需要保留的内容。',
              'This workflow is no longer listed. Your edits are retained; copy anything you need to keep.',
            );
          } else {
            this.hosts.delete(this.selected);
            this.create(false);
          }
        }
      } catch (e) {
        if (!this.listLoaded && !this.selected)
          this.root.querySelector('[data-task-flow]')!.innerHTML =
            `<div class="task-stage-empty"><h2>${tr('暂时无法读取工作流', 'Workflows unavailable')}</h2><p>${tr('请重试以读取已有工作流。', 'Retry to load your existing workflows.')}</p></div>`;
        this.root.querySelector<HTMLElement>(
          '[data-task-list-notice]',
        )!.hidden = false;
        this.root.querySelector('[data-task-list-error]')!.textContent =
          e instanceof Error ? e.message : String(e);
      } finally {
        this.loading = undefined;
        clearTimeout(this.timer);
        if (this.visible)
          this.timer = setTimeout(() => {
            if (!document.hidden) void this.reload();
            else this.resumePolling();
          }, 5000);
      }
    })();
    return this.loading;
  }
  resumePolling() {
    if (this.visible) this.timer = setTimeout(() => void this.reload(), 5000);
  }
}
