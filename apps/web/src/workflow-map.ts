import {
  projectTopicWorkflows,
  contentWriterIds,
  crossesPlatformBoundary,
  workflowInputs,
  workflowOutputs,
  workflowConnections,
} from './workflow-projection';
import { activeLanguage } from './i18n';
import { FlowCanvas, type FlowNode, type FlowEdge } from './flow-canvas';
import { openTables } from './table-ui';
import { topicHref } from './topic-location';
import {
  taskTrigger,
  calendarDateLabel,
  type CalendarSchedule,
} from './task-trigger';
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const esc = (s: unknown) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
/** Display the saved action's first sentence; full context remains in node/edge details. */
const actionSummary = (description: string | undefined, fallback: string) =>
  description?.split(/[；;。\n]/)[0].trim() || fallback;

export interface WorkflowSummary {
  scope?: 'platform' | 'other' | 'example';
  id: string;
  name: string;
  description?: string;
  dataFlow?: {
    inputs: string[];
    datasetInputs?: { taskId: string; dataset: string; title?: string }[];
    outputs: string[];
    inputDescription?: string;
    outputDescription?: string;
  };
  lastAutomaticRun?: {
    retryAt?: string | null;
    retryAttempt?: number;
    id: string;
    status: string;
    trigger: string;
    startedAt: string;
    errorCode?: string | null;
  } | null;
  revision: number;
  enabled: boolean;
  nodeCount: number;
  topic?: { id: string; name: string };
  intervalSeconds?: number;
  onSchedule?: CalendarSchedule;
  nextRunAt?: string;
  onSourceFailure?:{sourceIds:string[]};
  onCollection?: {
    sourceIds: string[];
    contentKinds: string[];
    onlyNew?: boolean;
  };
  onTable?: { tableId: string; operations?: string[] };
  lastRun?: {
    retryAt?: string | null;
    retryAttempt?: number;
    id?: string;
    status: string;
    startedAt?: string;
    trigger?: string;
    errorCode?: string | null;
  } | null;
}
interface Table {
  id: string;
  title: string;
  description?: string;
  publisherTaskId?: string;
}
interface Topic {
  id: string;
  name: string;
  taskIds: string[];
  researchTaskIds?: string[];
  views?: { id: string; title: string; tableId: string }[];
}
interface Definition {
  nodes: {
    dependsOn?: string[];
    id: string;
    name: string;
    tables?: { id: string; access: string }[];
    outputFields?: string[];
  }[];
  datasets?: { name: string; title: string }[];
}
interface MapNode extends FlowNode {
  description: string;
  task?: WorkflowSummary;
  table?: Table;
  topic?: Topic;
  members?: string[];
}
interface Options {
  api: <T>(path: string) => Promise<T>;
  open: (id: string, runId?: string) => void;
  topic?: Topic;
  focus?: string;
}
const status = (task: WorkflowSummary) =>
  task.enabled && task.lastRun?.retryAt
    ? tr('等待自动重试', 'Waiting for automatic retry')
    : task.lastRun?.status === 'running' && task.lastRun.trigger === 'retry'
      ? tr('自动重试中', 'Retrying automatically')
      : task.enabled &&
          task.lastRun?.status !== 'running' &&
          task.lastAutomaticRun?.status === 'failed'
        ? tr('上次自动失败', 'Last automatic run failed')
        : ((
            {
              running: tr('运行中', 'Running'),
              failed: tr('失败', 'Failed'),
              succeeded: tr('最近成功', 'Last run succeeded'),
              interrupted: tr('已中断', 'Interrupted'),
              cancelled: tr('已取消', 'Cancelled'),
            } as Record<string, string>
          )[task.lastRun?.status ?? ''] ?? tr('尚未运行', 'Not run yet'));

/** The complete graph uses declared connections; topic scopes retain external boundaries. */
export class WorkflowMap {
  private nodes: MapNode[] = [];
  private tasks: WorkflowSummary[] = [];
  private tables: Table[] = [];
  private sourceNames = new Map<string, string>();
  private sourcesAvailable = false;
  private topics: Topic[] = [];
  private discoveryReaders: {
    id: string;
    name: string;
    contextTables: string[];
    enabled?: boolean;
  }[] = [];
  private definitions = new Map<string, Definition>();
  private canvas?: FlowCanvas;
  private tools?: HTMLElement;
  private selected = '';
  private scope = 'all';
  private showDataDestinations = false;
  private diagramNodes: MapNode[] = [];
  private diagramEdges: FlowEdge[] = [];
  private loadingDefinitions = new Set<string>();
  private definitionErrors = new Set<string>();
  private loaded = false;
  private disposed = false;
  private serial = 0;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private statusRequest = 0;
  private statusNotice = '';
  private errors: string[] = [];
  constructor(
    readonly root: HTMLElement,
    readonly options: Options,
  ) {
    this.scope = options.topic?.id ?? 'all';
    this.selected = options.focus ? 'task:' + options.focus : '';
  }
  get selectedWorkflow() {
    return this.selected.startsWith('task:')
      ? this.selected.slice(5)
      : undefined;
  }
  destroy() {
    this.disposed = true;
    this.serial++;
    clearTimeout(this.pollTimer);
    this.canvas?.destroy();
    this.canvas = undefined;
  }
  async load() {
    clearTimeout(this.pollTimer);
    const serial = ++this.serial;
    const trigger = document.activeElement;
    const ownsFocus =
      trigger instanceof HTMLButtonElement &&
      this.root.contains(trigger) &&
      trigger.matches('[data-map-refresh], [data-map-retry]');
    this.canvas?.destroy();
    this.canvas = undefined;
    this.loaded = false;
    this.loadingDefinitions.clear();
    this.statusNotice = '';
    this.root.innerHTML = `<p class="workflow-map-loading" role="status">${tr('正在读取工作流、发布表与专题连接…', 'Loading workflows, publishing tables and topic connections…')}</p>`;
    try {
      const results = await Promise.allSettled([
        this.options.api<{ items: WorkflowSummary[] }>('/tasks'),
        this.options.api<{ items: Table[] }>('/tables'),
        this.options.api<{ items: Topic[] }>('/topics'),
        this.options.api<{
          items: {
            id: string;
            name: string;
            contextTables?: string[];
            enabled?: boolean;
          }[];
        }>('/research/tasks'),
        this.options.api<{ sources: { id: string; name: string }[] }>(
          '/sources/catalog',
        ),
      ]);
      if (serial !== this.serial || !this.root.isConnected) return;
      if (
        results[0].status === 'rejected' ||
        !Array.isArray(results[0].value.items)
      )
        throw Error(tr('无法读取工作流。', 'Could not load workflows.'));
      this.tasks = results[0].value.items;
      this.errors = [];
      const sourceResult = results[4];
      this.sourcesAvailable =
        sourceResult.status === 'fulfilled' &&
        Array.isArray(sourceResult.value.sources);
      this.sourceNames = new Map(
        this.sourcesAvailable && sourceResult.status === 'fulfilled'
          ? sourceResult.value.sources.map((source) => [source.id, source.name])
          : [],
      );
      if (!this.sourcesAvailable)
        this.errors.push(
          tr(
            '渠道名称未加载，绑定范围仍以已保存的渠道标识为准。',
            'Channel names are unavailable; saved channel IDs still define the scope.',
          ),
        );
      this.tables =
        results[1].status === 'fulfilled' &&
        Array.isArray(results[1].value.items)
          ? results[1].value.items
          : [];
      if (
        results[1].status === 'rejected' ||
        (results[1].status === 'fulfilled' &&
          !Array.isArray(results[1].value.items))
      )
        this.errors.push(
          tr(
            '发布表未加载，表连接可能缺失。',
            'Publishing tables unavailable; table connections may be missing.',
          ),
        );
      const index =
        results[2].status === 'fulfilled' &&
        Array.isArray(results[2].value.items)
          ? results[2].value.items
          : [];
      const detail = await Promise.allSettled(
        index.map((t) =>
          this.options.topic?.id === t.id
            ? Promise.resolve({ topic: this.options.topic })
            : this.options.api<{ topic: Topic }>(
                `/topics/${encodeURIComponent(t.id)}`,
              ),
        ),
      );
      if (serial !== this.serial || !this.root.isConnected) return;
      this.topics = detail.flatMap((r) =>
        r.status === 'fulfilled' && r.value.topic ? [r.value.topic] : [],
      );
      if (
        this.options.topic &&
        !this.topics.some((t) => t.id === this.options.topic!.id)
      )
        this.topics.push(this.options.topic);
      if (
        results[2].status === 'rejected' ||
        detail.some((r) => r.status === 'rejected')
      )
        this.errors.push(
          tr('部分专题视图未加载。', 'Some topic views are unavailable.'),
        );

      this.discoveryReaders =
        results[3].status === 'fulfilled' &&
        Array.isArray(results[3].value.items)
          ? results[3].value.items.map((task) => ({
              ...task,
              contextTables: task.contextTables ?? [],
            }))
          : [];
      if (results[3].status === 'rejected')
        this.errors.push(
          tr(
            '来源发现读取关系未加载。',
            'Discovery reader references are unavailable.',
          ),
        );

      this.definitions.clear();
      this.definitionErrors.clear();
      this.loaded = true;
      this.build();
      this.render();
      if (this.selected.startsWith('task:'))
        void this.loadDefinition(this.selected.slice(5));
      this.poll();
    } catch (error) {
      if (serial !== this.serial || !this.root.isConnected) return;
      this.root.innerHTML = `<div class="workflow-map-empty" role="alert"><p>${esc(error instanceof Error ? error.message : String(error))}</p><button type="button" class="button secondary" data-map-retry>${tr('重试', 'Retry')}</button></div>`;
      this.root.querySelector('button')!.onclick = (event) => {
        (event.currentTarget as HTMLButtonElement).focus({
          preventScroll: true,
        });
        void this.load();
      };
    } finally {
      if (
        ownsFocus &&
        serial === this.serial &&
        !this.disposed &&
        this.root.checkVisibility() &&
        (document.activeElement === trigger ||
          document.activeElement === document.body)
      )
        this.root
          .querySelector<HTMLButtonElement>(
            '[data-map-refresh], [data-map-retry]',
          )
          ?.focus({ preventScroll: true });
    }
  }
  private build() {
    this.nodes = this.tasks.map((task) => ({
      id: 'task:' + task.id,
      label: task.name,
      kind: 'workflow',
      description: task.description ?? '',
      html: '',
      task,
    }));
  }
  private render() {
    this.root.innerHTML = `<div data-map-notice></div><div class="workflow-map-stage"><div class="workflow-map-diagram"><div class="workflow-map-canvas-area"><div class="workflow-map-tools">${this.options.topic ? '' : `<select data-map-scope aria-label="${tr('关系图范围', 'Map scope')}"><option value="all">${tr('全平台工作流', 'All platform workflows')}</option><option value="platform">${tr('平台通用处理', 'Shared platform processing')}</option><option value="other">${tr('其他任务', 'Other tasks')}</option><option value="example">${tr('示例与验收', 'Examples and checks')}</option>${this.topics.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')}</select>`}<button type="button" class="button secondary" data-map-relations aria-pressed="${this.showDataDestinations}">${this.showDataDestinations ? tr('隐藏数据去向', 'Hide data destinations') : tr('显示数据去向', 'Show data destinations')}</button><button type="button" class="button secondary" data-map-refresh>${tr('刷新关系', 'Refresh')}</button></div><div data-map-canvas></div></div><div class="workflow-map-legend"><span><i class="legend-start"></i>${tr('开始与触发条件', 'Start condition')}</span><span><i></i>${tr('变化触发', 'Change triggers')}</span><span><i class="legend-read"></i>${tr('虚线：数据写入与展示', 'Dashed: data writes and presentation')}</span><span><i class="legend-final"></i>${tr('结束与保存去向', 'Final destination')}</span><span>${tr('拖动空白处平移，拖动节点调整位置', 'Drag the background to pan; drag nodes to arrange')}</span></div></div><aside class="workflow-map-inspector" aria-label="${tr('连接详情', 'Connection details')}" data-map-inspector></aside></div>`;
    this.tools = this.root.querySelector<HTMLElement>('.workflow-map-tools')!;
    this.root
      .querySelector('[data-map-relations]')!
      .addEventListener('click', () => {
        this.showDataDestinations = !this.showDataDestinations;
        this.draw();
      });
    this.root
      .querySelector('[data-map-refresh]')!
      .addEventListener('click', (event) => {
        (event.currentTarget as HTMLButtonElement).focus({
          preventScroll: true,
        });
        void this.load();
      });
    this.root
      .querySelector('[data-map-scope]')
      ?.addEventListener('change', (e) => {
        this.setScope((e.target as HTMLSelectElement).value);
      });
    this.root
      .querySelector('[data-map-inspector]')!
      .addEventListener('click', (e) => {
        const button = (e.target as Element).closest<HTMLElement>('button');
        if (!button) return;
        if (button.dataset.mapJump) this.select(button.dataset.mapJump, true);
        if (button.dataset.mapOpen) {
          this.options.open(button.dataset.mapOpen, button.dataset.mapRun);
        }
        if (button.dataset.mapTable) void openTables(button.dataset.mapTable);
        if (button.hasAttribute('data-map-clear')) {
          this.selected = '';
          this.canvas?.focus('');
          this.inspect();
        }
      });
    const scope =
      this.root.querySelector<HTMLSelectElement>('[data-map-scope]');
    if (scope) scope.value = this.scope;
    this.draw();
    this.renderNotice();
  }
  private renderNotice() {
    const host = this.root.querySelector('[data-map-notice]');
    const notices = [...this.errors, this.statusNotice].filter(Boolean);
    if (host)
      host.innerHTML = notices.length
        ? `<p class="workflow-map-notice" role="status">${notices.map(esc).join(' ')}</p>`
        : '';
  }
  async refreshStatus() {
    const serial = this.serial;
    const request = ++this.statusRequest;
    if (!this.root.isConnected || this.disposed) return;
    try {
      const { items } = await this.options.api<{
        items: WorkflowSummary[];
      }>('/tasks');
      if (
        request !== this.statusRequest ||
        serial !== this.serial ||
        !this.root.isConnected
      )
        return;
      if (!Array.isArray(items)) throw Error('Invalid workflow index');
      const signature = (tasks: WorkflowSummary[]) =>
        JSON.stringify(
          tasks
            .map((t) => [
              t.id,
              t.revision,
              t.name,
              t.enabled,
              t.onTable,
              t.onCollection, t.onSourceFailure,
              t.onSchedule,
            ])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        );
      if (signature(items) !== signature(this.tasks))
        this.statusNotice = tr(
          '工作流配置已变更，请刷新关系图查看最新连接。',
          'Workflow configuration changed. Refresh the map for updated connections.',
        );
      else {
        this.statusNotice = '';
        const previous = JSON.stringify(
          this.tasks.find((t) => 'task:' + t.id === this.selected),
        );
        this.tasks = items;
        this.build();
        this.refreshDiagramData();
        if (
          previous !==
          JSON.stringify(items.find((t) => 'task:' + t.id === this.selected))
        )
          this.inspect();
      }
    } catch {
      this.statusNotice = tr(
        '运行状态刷新失败，当前保留上次读取的状态。',
        'Status refresh failed; showing the last known state.',
      );
    }
    this.renderNotice();
  }
  private poll() {
    const serial = this.serial;
    this.pollTimer = setTimeout(async () => {
      if (!this.root.isConnected || serial !== this.serial) return;
      if (!document.hidden && !this.root.closest('[hidden]'))
        await this.refreshStatus();
      if (this.root.isConnected && serial === this.serial) this.poll();
    }, 5000);
  }
  private setScope(scope: string) {
    this.scope = scope;
    this.selected = '';
    const select =
      this.root.querySelector<HTMLSelectElement>('[data-map-scope]');
    if (select) select.value = scope;
    this.draw();
  }
  private workflowNode(id: string): MapNode | undefined {
    const raw = this.nodes.find((node) => node.id === 'task:' + id),
      task = raw?.task;
    if (!raw || !task) return;
    const external = this.isExternal(id);
    return {
      ...raw,
      width: 256,
      height: 156,
      external,
      inactive: !task.enabled,
      secondary: !task.enabled,
      html: `<span class="flow-object-kind"><span>${tr('处理步骤', 'PROCESS')} · ${task.nodeCount} ${tr('步', 'steps')}</span><span class="flow-node-state" title="${esc(status(task))}" aria-label="${esc(status(task))}" data-status="${esc(task.enabled && task.lastRun?.retryAt ? 'pending' : task.enabled && task.lastRun?.status !== 'running' && task.lastAutomaticRun?.status === 'failed' ? 'failed' : (task.lastRun?.status ?? 'idle'))}">${esc(status(task))}</span></span><strong>${esc(task.name)}</strong><p class="flow-node-description" title="${esc(task.description || tr('用途说明尚未填写', 'Purpose description not provided'))}">${esc(task.description?.trim() || tr('用途说明尚未填写，点击查看配置', 'Purpose description missing; select to inspect configuration'))}</p>${!task.enabled ? `<small class="flow-manual-note">${tr('自动运行未启用', 'Automatic runs off')}</small>` : ''}`,
    };
  }
  private isExternal(id: string) {
    if (this.scope === 'all') return false;
    if (this.scope === 'platform')
      return this.tasks.find((task) => task.id === id)?.scope !== 'platform';
    if (this.scope === 'example')
      return this.tasks.find((task) => task.id === id)?.scope !== 'example';
    if (this.scope === 'other')
      return (
        ['platform', 'example'].includes(
          this.tasks.find((task) => task.id === id)?.scope ?? '',
        ) || this.topics.some((topic) => topic.taskIds.includes(id))
      );
    return !(
      this.topics.find((topic) => topic.id === this.scope) ?? this.options.topic
    )?.taskIds.includes(id);
  }
  private channelNames(task: WorkflowSummary) {
    return (task.onSourceFailure?.sourceIds ?? task.onCollection?.sourceIds ?? []).map(
      (id) =>
        this.sourceNames.get(id) ??
        (this.sourcesAvailable
          ? tr('未找到渠道 · ', 'Missing channel · ')
          : tr('名称未加载 · ', 'Name unavailable · ')) + id,
    );
  }
  private channelScope(task: WorkflowSummary) {
    if (!task.onCollection && !task.onSourceFailure) return '';
    const names = this.channelNames(task);
    return `<section class="workflow-inspector-io" data-flow-source-scope><h4>${names.length ? tr('仅以下指定渠道', 'Only these selected channels') + ' · ' + names.length : tr('全部渠道', 'All channels')}</h4>${names.length ? `<ul class="workflow-source-list">${names.map((name) => `<li>${esc(name)}</li>`).join('')}</ul><p>${tr('其他渠道的采集变化不会进入此订阅。', 'Changes from other channels do not enter this subscription.')}</p>` : `<p>${tr('未限制渠道，接收全部渠道的采集变化，包括以后新增的渠道。', 'No channel restriction: includes all channels and channels added later.')}</p>`}</section>`;
  }
  private collectionStart(
    task: WorkflowSummary,
    subscriptions = 1,
    onlyNew = task.onCollection?.onlyNew ?? false,
  ) {
    const condition = this.trigger(task),
      names = this.channelNames(task);
    const title =
      (names.length
        ? tr('指定渠道', 'Selected channels')
        : tr('全部渠道', 'All channels')) +
      (!onlyNew
        ? tr('内容新增或更新', ' · new or updated content')
        : tr('首次采集成功', ' · first collection'));
    const scope = names.length
      ? names.length + tr(' 个指定渠道', ' selected channels')
      : tr('全部渠道（含以后新增）', 'All channels, including future channels');
    return {
      label: title + ' · ' + scope,
      width: 264,
      height: names.length
        ? 88 + Math.min(names.length, 5) * 20 + (names.length > 5 ? 20 : 0)
        : 88,
      html: `<span class="flow-start-label"><strong>${esc(title)}</strong><small>${esc(scope)} · ${esc(condition.detail)}${subscriptions > 1 ? ` · ${subscriptions} ${tr('条订阅', 'subscriptions')}` : ''}</small></span><span class="flow-start-dot" aria-hidden="true"></span>${
        names.length
          ? `<ul class="flow-start-channels" aria-label="${tr('绑定渠道', 'Bound channels')}">${names
              .slice(0, 5)
              .map((name) => `<li title="${esc(name)}">${esc(name)}</li>`)
              .join(
                '',
              )}${names.length > 5 ? `<li>${tr('另有 ', 'Plus ')}${names.length - 5}${tr(' 个，点击查看全部', ' more; select to see all')}</li>` : ''}</ul>`
          : ''
      }`,
    };
  }
  private trigger(task: WorkflowSummary) {
    const trigger = taskTrigger(
      task,
      task.onTable
        ? this.tables.find((table) => table.id === task.onTable!.tableId)?.title
        : undefined,
    );
    return {
      label: trigger.title,
      detail: trigger.detail,
      automation: trigger.automation,
    };
  }
  private projection() {
    const topic =
      this.topics.find((topic) => topic.id === this.scope) ??
      this.options.topic;
    const scoped =
      this.scope === 'all'
        ? {
            workflowIds: this.tasks
              .filter((task) => task.scope !== 'example')
              .map((task) => task.id),
            publisherIds: [] as string[],
            edges: workflowConnections(this.tasks, this.tables),
          }
        : projectTopicWorkflows(
            this.tasks,
            this.tables,
            topic ?? {
              id: this.scope,
              name:
                this.scope === 'platform'
                  ? tr('平台通用处理', 'Shared platform processing')
                  : this.scope === 'example'
                    ? tr('示例与验收', 'Examples and checks')
                    : tr('其他任务', 'Other tasks'),
              taskIds: this.tasks
                .filter((task) =>
                  this.scope === 'platform'
                    ? task.scope === 'platform'
                    : this.scope === 'example'
                      ? task.scope === 'example'
                      : task.scope !== 'platform' &&
                        task.scope !== 'example' &&
                        !this.topics.some((topic) =>
                          topic.taskIds.includes(task.id),
                        ),
                )
                .map((task) => task.id),
            },
            this.scope === 'platform',
          );
    const visibleIds = scoped.workflowIds;
    const visible = new Set(visibleIds);
    const tasksById = new Map(this.tasks.map((task) => [task.id, task]));
    const automatic = new Set(
      this.tasks.filter((task) => task.enabled).map((task) => task.id),
    );
    const shownEdges = scoped.edges.filter(
      (edge) =>
        visible.has(edge.from) &&
        visible.has(edge.to) &&
        automatic.has(edge.to) &&
        edge.triggered &&
        !crossesPlatformBoundary(
          tasksById.get(edge.from),
          tasksById.get(edge.to),
        ),
    );
    const nodes = visibleIds.flatMap((id) => {
        const node = this.workflowNode(id);
        return node ? [node] : [];
      }),
      edges: FlowEdge[] = shownEdges.map((edge) => ({
        ...edge,
        from: 'task:' + edge.from,
        to: 'task:' + edge.to,
        label: this.showDataDestinations
          ? actionSummary(
              this.tasks.find((task) => task.id === edge.to)?.dataFlow
                ?.inputDescription,
              edge.label,
            )
          : edge.label,
      }));
    const visibleTopics =
      this.scope === 'all' ? this.topics : topic ? [topic] : [];
    const dataTables = new Map<string, Table>();
    for (const table of this.tables) {
      const producer = this.tasks.find(
        (task) =>
          task.scope === 'platform' &&
          visible.has(task.id) &&
          workflowOutputs(task, this.tables).includes(table.id),
      );
      if (
        producer &&
        this.tasks.some(
          (task) =>
            crossesPlatformBoundary(producer, task) &&
            workflowInputs(task).includes(table.id),
        )
      )
        dataTables.set(table.id, table);
    }
    for (const target of visibleTopics) {
      if (!target.views?.length) continue;
      const id = 'content:' + target.id;
      nodes.push({
        id,
        label:
          this.scope === 'all'
            ? target.name + tr(' · 内容视图', ' · content views')
            : tr('专题内容', 'Topic content'),
        kind: 'view',
        width: 248,
        height: 152,
        html: `<span class="flow-object-kind">${tr('内容呈现', 'CONTENT')}</span><strong>${esc(target.name)}</strong><p class="flow-node-description">${tr('按阅读视图浏览入库内容与处理结果。', 'Browse saved content and processing results through reading views.')}</p><span class="flow-object-meta">${target.views.length} ${tr('个视图', 'views')} · ${esc(
          target.views
            .map((view) => view.title)
            .slice(0, 3)
            .join(' / '),
        )}</span>`,
        description: tr(
          '按此专题配置的阅读视图展示已发布的内容。',
          'Presents published content through this topic’s configured reading views.',
        ),
        topic: target,
      });
      for (const view of target.views) {
        const table = this.tables.find((table) => table.id === view.tableId);
        if (!table) continue;
        const producers = this.tasks.filter(
          (task) =>
            visible.has(task.id) &&
            workflowOutputs(task, this.tables).includes(table.id),
        );
        const writers = contentWriterIds(
          producers.map((task) => task.id),
          shownEdges,
        );
        if (this.showDataDestinations) {
          dataTables.set(table.id, table);
          if (
            !edges.some(
              (edge) => edge.from === 'table:' + table.id && edge.to === id,
            )
          )
            edges.push({
              from: 'table:' + table.id,
              to: id,
              label: tr('读取展示', 'Reads for display'),
              tentative: true,
            });
          continue;
        }
        for (const producer of producers) {
          if (!writers.has(producer.id)) {
            continue;
          }
          const previous = edges.find(
            (edge) => edge.from === 'task:' + producer.id && edge.to === id,
          );
          if (!previous)
            edges.push({
              from: 'task:' + producer.id,
              to: id,
              label: table.title,
            });
          else if (!previous.label.split(' / ').includes(table.title))
            previous.label += ' / ' + table.title;
        }
      }
    }
    // Shared handoffs are destinations even when the optional data overlay is off.
    {
      if (
        this.showDataDestinations &&
        !visibleTopics.some((target) => target.views?.length)
      )
        for (const task of this.tasks.filter((task) => visible.has(task.id)))
          for (const tableId of workflowOutputs(task, this.tables)) {
            const table = this.tables.find((table) => table.id === tableId);
            if (table) dataTables.set(table.id, table);
          }
      for (const table of dataTables.values()) {
        nodes.push({
          id: 'table:' + table.id,
          label: table.title,
          kind: 'table',
          width: 232,
          height: 160,
          table,
          description:
            table.description ||
            tr(
              '保存工作流写入的数据，供配置的阅读视图展示。',
              'Stores workflow output for configured reading views.',
            ),
          html: `<svg class="flow-storage-shape" viewBox="0 0 232 160" preserveAspectRatio="none" aria-hidden="true"><path d="M1 20 C1 -5 231 -5 231 20 L231 139 C231 165 1 165 1 139 Z"/><ellipse cx="116" cy="20" rx="115" ry="19"/></svg><div class="flow-storage-body"><span class="flow-object-kind">${tr('数据表', 'DATA TABLE')}</span><strong>${esc(table.title)}</strong><p class="flow-node-description">${esc(table.description || tr('保存工作流写入的数据，供阅读视图使用。', 'Stores workflow output for reading views.'))}</p></div>`,
        });
        for (const task of this.tasks.filter(
          (task) =>
            visible.has(task.id) &&
            workflowOutputs(task, this.tables).includes(table.id),
        ))
          edges.push({
            from: 'task:' + task.id,
            to: 'table:' + table.id,
            label: actionSummary(
              task.dataFlow?.outputDescription,
              tr('保存处理结果', 'Saves processing results'),
            ),
            details: [
              { label: tr('保存位置', 'Storage'), value: table.title },
              ...(task.dataFlow?.outputDescription
                ? [
                    {
                      label: tr('写入说明', 'Write purpose'),
                      value: task.dataFlow.outputDescription,
                    },
                  ]
                : []),
            ],
            tentative: this.showDataDestinations,
          });
      }
    }
    const collectionStarts = new Map<string, MapNode>();
    for (const id of visibleIds) {
      const task = this.tasks.find((task) => task.id === id)!;
      if (!task.enabled) {
        const manual = 'manual:' + id;
        const manualLabel = tr('手动触发', 'Manual trigger');
        const manualDetail = tr(
          '通过工作流详情发起运行',
          'Launch from workflow details',
        );
        nodes.push({
          id: manual,
          label: manualLabel,
          kind: 'start',
          width: 192,
          height: 82,
          external: this.isExternal(id),
          secondary: true,
          description: manualDetail,
          html: `<span class="flow-start-label"><strong>${manualLabel}</strong><small>${manualDetail}</small></span><span class="flow-start-dot" aria-hidden="true"></span>`,
        });
        edges.push({
          from: manual,
          to: 'task:' + id,
          label: manualLabel,
          active:
            task.lastRun?.status === 'running' &&
            task.lastRun.trigger === 'manual',
        });
        continue;
      }
      if (!shownEdges.some((edge) => edge.to === id)) {
        const condition = this.trigger(task),
          start = 'start:' + id;
        const startNode: MapNode = {
          id: start,
          label: condition.label + ' · ' + condition.detail,
          kind: 'start',
          width: 192,
          height: 82,
          external: this.isExternal(id),
          members: [id],
          description:
            condition.label +
            ' · ' +
            condition.detail +
            ' · ' +
            condition.automation,
          html: `<span class="flow-start-label"><strong>${esc(condition.label)}</strong><small>${esc(condition.detail)}</small></span><span class="flow-start-dot" aria-hidden="true"></span>`,
          ...(task.onCollection ? this.collectionStart(task) : {}),
        };
        const eventKey = task.onCollection
          ? JSON.stringify({
              platform: task.scope === 'platform',
              sources: [...task.onCollection.sourceIds].sort(),
              kinds: [...task.onCollection.contentKinds].sort(),
            })
          : undefined;
        const shared = eventKey ? collectionStarts.get(eventKey) : undefined;
        if (shared) {
          shared.members!.push(id);
          Object.assign(
            shared,
            this.collectionStart(
              task,
              shared.members!.length,
              shared.members!.every(
                (id) =>
                  this.tasks.find((member) => member.id === id)?.onCollection
                    ?.onlyNew === true,
              ),
            ),
          );
          shared.description = tr(
            '共享采集事件入口；每条订阅仍保留独立的筛选条件和消费进度。',
            'Shared collection events; each subscription keeps its own filters and cursor.',
          );
        } else {
          nodes.push(startNode);
          if (eventKey) collectionStarts.set(eventKey, startNode);
        }
        edges.push({
          from: shared?.id ?? start,
          to: 'task:' + id,
          label: tr('触发', 'Triggers'),
          active:
            task.lastRun?.status === 'running' &&
            task.lastRun.trigger !== 'manual',
        });
      }
    }
    return {
      nodes,
      edges,
    };
  }
  private refreshDiagramData() {
    if (!this.loaded) return;
    const projected = this.projection();
    this.diagramNodes = projected.nodes;
    this.diagramEdges = projected.edges;
    this.canvas?.updateNodes(this.diagramNodes);
    this.canvas?.updateEdges(this.diagramEdges);
  }
  private draw() {
    if (!this.loaded) return;
    const { nodes, edges } = this.projection();
    this.diagramNodes = nodes;
    this.diagramEdges = edges;
    const host = this.root.querySelector<HTMLElement>('[data-map-canvas]');
    if (!host) return;
    this.canvas?.destroy();
    this.canvas = undefined;
    const relationsButton = this.tools!.querySelector<HTMLButtonElement>(
      '[data-map-relations]',
    )!;
    relationsButton.textContent = this.showDataDestinations
      ? tr('隐藏数据去向', 'Hide data destinations')
      : tr('显示数据去向', 'Show data destinations');
    relationsButton.setAttribute(
      'aria-pressed',
      String(this.showDataDestinations),
    );
    relationsButton.hidden = !nodes.length;
    this.root.querySelector<HTMLElement>('.workflow-map-legend')!.hidden =
      !nodes.length;
    const scope =
      this.tools!.querySelector<HTMLSelectElement>('[data-map-scope]');
    if (scope)
      scope.hidden =
        !nodes.length && !this.tasks.length && this.scope === 'all';
    for (const legend of this.root.querySelectorAll<HTMLElement>(
      '.legend-read',
    ))
      legend.parentElement!.hidden = !this.showDataDestinations;
    if (!nodes.length) {
      this.root.querySelector('.workflow-map-canvas-area')!.append(this.tools!);
      host.innerHTML = `<p class="workflow-map-empty">${tr('当前范围还没有工作流。', 'No workflows in this scope yet.')}</p>`;
      this.inspect();
      return;
    }
    this.canvas = new FlowCanvas(host, nodes, edges, {
      label: tr('工作流全局关系图', 'Global workflow map'),
      labelsOnDemand: true,
      fitInitialChain: true,
      toolbar: this.tools,
      select: (id) => this.select(id, true),
      controls: {
        zoomIn: tr('放大关系图', 'Zoom in'),
        zoomOut: tr('缩小关系图', 'Zoom out'),
        fit: tr('适应画布', 'Fit'),
        actual: tr('原始比例', '100%'),
      },
    });
    this.canvas.focus(
      nodes.some((n) => n.id === this.selected) ? this.selected : '',
      Boolean(this.selected),
    );
    void this.loadVisibleDefinitions();
    this.inspect();
  }
  private async loadVisibleDefinitions() {
    const serial = this.serial;
    const ids = this.diagramNodes
      .flatMap((node) => (node.task ? [node.task.id] : []))
      .filter(
        (id) =>
          !this.tasks.find((task) => task.id === id)?.dataFlow &&
          !this.definitions.has(id) &&
          !this.loadingDefinitions.has(id),
      );
    let index = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, ids.length) }, async () => {
        while (index < ids.length && !this.disposed && serial === this.serial) {
          const id = ids[index++];
          await this.loadDefinition(id);
        }
      }),
    );
  }
  private async loadDefinition(id: string) {
    if (
      this.disposed ||
      this.definitions.has(id) ||
      this.loadingDefinitions.has(id)
    )
      return;
    const serial = this.serial;
    this.loadingDefinitions.add(id);
    try {
      const value = await this.options.api<{
        task: { definition: Definition };
      }>('/tasks/' + encodeURIComponent(id));
      if (this.disposed || serial !== this.serial) return;
      if (value.task?.definition) {
        this.definitionErrors.delete(id);
        this.definitions.set(id, value.task.definition);
        this.refreshDiagramData();
        if (this.selected === 'task:' + id && this.root.isConnected)
          this.inspect();
      } else throw Error('Output declarations unavailable');
    } catch {
      if (this.disposed || serial !== this.serial) return;
      this.definitionErrors.add(id);
      if (this.selected === 'task:' + id && this.root.isConnected) {
        const host = this.root.querySelector('[data-map-inspector]');
        host?.insertAdjacentHTML(
          'beforeend',
          `<p class="task-muted">${tr('输出与权限声明暂未加载，可进入工作流检查。', 'Output and access declarations are unavailable. Open the workflow to inspect.')}</p>`,
        );
      }
    } finally {
      if (!this.disposed && serial === this.serial) {
        this.loadingDefinitions.delete(id);
        this.refreshDiagramData();
      }
    }
  }
  private select(id: string, center = false) {
    this.selected = id;
    // A detail link must never silently widen the topic's graph scope.
    this.inspect();
    const inspector = this.root.querySelector<HTMLElement>(
      '[data-map-inspector]',
    );
    const diagram = this.root.querySelector<HTMLElement>(
      '.workflow-map-diagram',
    );
    if (
      center &&
      inspector &&
      diagram &&
      !inspector.hidden &&
      inspector.getBoundingClientRect().top >=
        diagram.getBoundingClientRect().bottom - 1
    )
      inspector.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.canvas?.focus(
      this.diagramNodes.some((node) => node.id === id) ? id : '',
      center,
    );
    if (id.startsWith('task:')) void this.loadDefinition(id.slice(5));
  }
  private inspect() {
    const node =
      this.diagramNodes.find((n) => n.id === this.selected) ??
      this.nodes.find((n) => n.id === this.selected);
    const host = this.root.querySelector<HTMLElement>('[data-map-inspector]')!;
    host.hidden = !node;
    if (!node) {
      host.innerHTML = '';
      delete host.dataset.inspectorNode;
      return;
    }
    const sameSelection = host.dataset.inspectorNode === node.id;
    const scrollTop = sameSelection ? host.scrollTop : 0;
    const opened = sameSelection
      ? [
          ...host.querySelectorAll<HTMLDetailsElement>(
            'details[data-inspector-section]',
          ),
        ]
          .filter((d) => d.open)
          .map((d) => d.dataset.inspectorSection)
      : [];
    const render = (html: string) => {
      host.innerHTML = html;
      host.dataset.inspectorNode = node.id;
      for (const details of host.querySelectorAll<HTMLDetailsElement>(
        'details[data-inspector-section]',
      ))
        if (opened.includes(details.dataset.inspectorSection))
          details.open = true;
      host.scrollTop = scrollTop;
    };
    const heading = (kind: string, title: string, purpose: string) =>
      `<div class="workflow-map-inspector-head"><span class="workflow-map-kicker">${esc(kind)}</span><button type="button" class="text-button" data-map-clear aria-label="${tr('清除节点选择', 'Clear node selection')}">×</button></div><h3>${esc(title)}</h3>${purpose ? `<p class="workflow-description">${esc(purpose)}</p>` : ''}`;
    const section = (title: string, content: string, attrs = '') =>
      `<section class="workflow-inspector-io" ${attrs}><h4>${esc(title)}</h4>${content}</section>`;
    const tableLink = (id: string, label: string) =>
      `<button type="button" class="workflow-map-relation" data-map-table="${esc(id)}"><span>${esc(label)}</span><strong>${esc(this.tables.find((t) => t.id === id)?.title ?? id)}</strong><b>↗</b></button>`;
    const taskLink = (id: string, label: string) => {
      const task = this.tasks.find((t) => t.id === id);
      return task
        ? `<button type="button" class="workflow-map-relation workflow-inspector-task-link" data-map-jump="task:${esc(id)}"><span>${esc(label)}${this.isExternal(id) ? ' · ' + tr('专题外流程', 'External workflow') : ''}</span><strong>${esc(task.name)}</strong><b>→</b></button>`
        : '';
    };
    const viewLinks = (
      views: {
        topic: Topic;
        view: { id: string; title: string; tableId: string };
      }[],
    ) =>
      views
        .map(
          ({ topic, view }) =>
            `<a class="workflow-inspector-view" aria-label="${esc(topic.name + ' · ' + view.title)}" href="${esc(topicHref(topic.id, new URLSearchParams({ view: view.id })))}"><span>${views.some((other) => other.topic.id !== topic.id) ? esc(topic.name) + ' · ' : ''}<strong>${esc(view.title)}</strong></span><b>↗</b></a>`,
        )
        .join('');
    const scopedTopics =
      this.scope === 'all'
        ? this.topics
        : this.topics.filter((t) => t.id === this.scope);
    if (node.table) {
      const writers = this.diagramNodes.flatMap((n) =>
        n.task && workflowOutputs(n.task, this.tables).includes(node.table!.id)
          ? [n.task]
          : [],
      );
      const views = scopedTopics.flatMap((topic) =>
        (topic.views ?? [])
          .filter((view) => view.tableId === node.table!.id)
          .map((view) => ({ topic, view })),
      );
      render(
        heading(
          tr('数据保存', 'SAVED DATA'),
          node.table.title,
          node.description,
        ) +
          `<div class="workflow-inspector-actions"><button type="button" class="button primary" data-map-table="${esc(node.table.id)}">${tr('查看数据', 'View data')} ↗</button></div>` +
          section(
            tr('由哪些流程写入', 'Written by'),
            writers
              .map((t) =>
                taskLink(
                  t.id,
                  actionSummary(
                    t.dataFlow?.outputDescription,
                    tr('保存处理结果', 'Saves results'),
                  ),
                ),
              )
              .join('') ||
              `<p>${tr('当前范围未显示写入流程。', 'No writer is shown in this scope.')}</p>`,
          ) +
          (views.length
            ? section(
                tr('在哪里查看', 'Where to read'),
                `<details class="workflow-inspector-disclosure" data-inspector-section="views"><summary>${tr('查看内容的阅读视图', 'Reading views')} · ${views.length}</summary>${viewLinks(views)}</details>`,
              )
            : '') +
          `<p class="workflow-inspector-note">${tr('这是保存位置，不是一个执行步骤。', 'This is a storage destination, not an execution step.')}</p>`,
      );
      return;
    }
    if (node.id.startsWith('manual:')) {
      const task = this.tasks.find((task) => task.id === node.id.slice(7))!;
      render(
        heading(tr('触发入口', 'TRIGGER'), node.label, node.description) +
          section(
            tr('此入口触发的工作流', 'Workflow triggered by this entry'),
            taskLink(task.id, ''),
            'data-trigger-workflows',
          ) +
          `<div class="workflow-inspector-actions"><button type="button" class="button primary" data-map-open="${esc(task.id)}">${tr('进入工作流', 'Open workflow')} ↗</button></div>`,
      );
      return;
    }
    if (node.members) {
      const first = this.tasks.find((t) => t.id === node.members![0]);
      render(
        heading(
          tr('触发入口', 'TRIGGER'),
          node.label.split(' · ')[0],
          tr(
            '满足以下条件时，启动关联工作流。',
            'Starts the linked workflows when the conditions below are met.',
          ),
        ) +
          (first
            ? section(
                tr('输入与触发', 'INPUT & TRIGGER'),
                `<p class="workflow-inspector-trigger">${esc(this.trigger(first).detail)}</p>${first.onSchedule && first.nextRunAt ? `<p>${tr('下次计划', 'Next scheduled time')} · ${esc(calendarDateLabel(first.nextRunAt, first.onSchedule.timeZone))} · ${esc(first.onSchedule.timeZone)}</p>` : ''}${node.members.length === 1 && first.dataFlow?.inputDescription ? `<p>${esc(first.dataFlow.inputDescription)}</p>` : ''}${
                  node.members.length === 1
                    ? workflowInputs(first)
                        .map((id) =>
                          tableLink(id, tr('读取输入表', 'Input table')),
                        )
                        .join('')
                    : ''
                }${this.channelScope(first)}`,
                'data-flow-input',
              )
            : '') +
          section(
            tr('此入口触发的工作流', 'Workflows triggered by this entry'),
            `<p>${tr('点击名称查看用途、处理步骤和配置。', 'Select a workflow to inspect its purpose, steps and configuration.')}</p>` +
              node.members.map((id) => taskLink(id, '')).join(''),
            'data-trigger-workflows',
          ) +
          `<details class="workflow-inspector-disclosure" data-inspector-section="subscription"><summary>${tr('订阅说明', 'Subscription details')}</summary><p>${esc(node.description)}</p></details>`,
      );
      return;
    }
    if (node.topic) {
      render(
        heading(
          tr('页面展示', 'CONTENT VIEW'),
          node.topic.name,
          tr(
            '通过以下阅读视图查看已保存的内容与处理结果。',
            'Browse saved content and processing results through these reading views.',
          ),
        ) +
          section(
            tr('选择阅读视图', 'Choose a reading view'),
            viewLinks(
              (node.topic.views ?? []).map((view) => ({
                topic: node.topic!,
                view,
              })),
            ),
          ),
      );
      return;
    }
    const task = node.task;
    if (!task) {
      render(
        heading(tr('节点信息', 'NODE DETAILS'), node.label, node.description),
      );
      return;
    }
    const definition = this.definitions.get(task.id);
    const outputs = workflowOutputs(task, this.tables);
    const connections = workflowConnections(this.tasks, this.tables);
    const incoming = connections.filter((e) => e.to === task.id),
      outgoing = connections.filter((e) => e.from === task.id);
    const views = this.topics.flatMap((topic) =>
      (topic.views ?? [])
        .filter((view) => outputs.includes(view.tableId))
        .map((view) => ({ topic, view })),
    );
    const trueOutgoing = outgoing.filter((e) => e.triggered);
    const reads = [
      ...incoming
        .filter((e) => !e.triggered)
        .map((e) =>
          taskLink(e.from, tr('从此流程读取', 'Reads from') + ' · ' + e.label),
        ),
      ...outgoing
        .filter((e) => !e.triggered)
        .map((e) =>
          taskLink(
            e.to,
            tr('读取此流程的结果', 'Reads these results') + ' · ' + e.label,
          ),
        ),
    ];
    const discovery = this.discoveryReaders.filter((r) =>
      r.contextTables.some((id) => outputs.includes(id)),
    );
    const discoveryLink = (reader: (typeof discovery)[number]) => {
      const topic = this.topics.find((t) =>
        t.researchTaskIds?.includes(reader.id),
      );
      return topic
        ? `<a class="workflow-inspector-view" href="${esc(topicHref(topic.id, new URLSearchParams({ panel: 'overview' })))}"><span>${esc(topic.name)} · <strong>${esc(reader.name)}</strong></span><b>↗</b></a>`
        : `<p>${esc(reader.name)}</p>`;
    };
    const leaf =
      definition?.nodes.filter(
        (n) => !definition.nodes.some((next) => next.dependsOn?.includes(n.id)),
      ) ?? [];
    const fields = [...new Set(leaf.flatMap((n) => n.outputFields ?? []))];
    const technical = definition
      ? `${fields.length ? `<h5>${tr('返回字段', 'Returned fields')}</h5><p>${esc(fields.join(' · '))}</p>` : ''}<div class="workflow-map-permissions"><h5>${tr('资源权限', 'Resource permissions')}</h5>${definition.nodes.flatMap((n) => (n.tables ?? []).map((g) => `<p>${esc(n.name)} · ${esc(this.tables.find((t) => t.id === g.id)?.title ?? g.id)} · ${esc(g.access)}</p>`)).join('') || tr('未声明数据表权限', 'No table grants declared')}</div>`
      : `<p>${tr('配置正在读取；加载失败时可进入工作流检查。', 'Configuration is loading; open the workflow if loading fails.')}</p>`;
    render(
      heading(
        tr('工作流', 'WORKFLOW'),
        task.name,
        task.description?.trim() ||
          tr('用途说明尚未填写。', 'Purpose description not provided.'),
      ) +
        `<div class="workflow-inspector-state"><span class="topic-state">${esc(status(task))}</span><span>${task.enabled ? tr('自动运行已开启', 'Automatic runs on') : tr('自动运行已关闭，可手动启动', 'Automatic runs off; manual launch available')}</span>${this.isExternal(task.id) ? `<span>${tr('专题外工作流', 'External workflow')} · ${esc(this.topics.find((t) => t.taskIds.includes(task.id))?.name ?? tr('未关联专题', 'Unassigned'))}</span>` : ''}</div>` +
        `<div class="workflow-inspector-actions"><button type="button" class="button primary" data-map-open="${esc(task.id)}" aria-label="${tr('进入工作流', 'Open workflow')}">${tr('进入工作流', 'Open workflow')} ↗</button>${task.lastRun?.id ? `<button type="button" class="button secondary" data-map-open="${esc(task.id)}" data-map-run="${esc(task.lastRun.id)}">${tr('查看最近运行', 'Inspect latest run')}</button>` : ''}</div>` +
        section(
          tr('输出与保存', 'OUTPUT & STORAGE'),
          `${task.dataFlow?.outputDescription ? `<p>${esc(task.dataFlow.outputDescription)}</p>` : ''}${outputs.map((id) => tableLink(id, tr('写入数据表', 'Output table'))).join('')}${definition?.datasets?.length ? `<h5>${tr('持久结果集', 'Persistent datasets')}</h5><div class="workflow-map-datasets">${definition.datasets.map((d) => `<span><strong>${esc(d.title || d.name)}</strong></span>`).join('')}</div>` : ''}${!outputs.length && !definition?.datasets?.length && !task.dataFlow?.outputDescription ? `<p>${tr('步骤返回值保存在对应运行记录中。', 'Step return values are stored in run history.')}</p>` : ''}${views.length ? `<details class="workflow-inspector-disclosure" data-inspector-section="views"><summary>${tr('查看内容的阅读视图', 'Reading views')} · ${views.length}</summary>${viewLinks(views)}</details>` : ''}`,
          'data-flow-output',
        ) +
        (trueOutgoing.length || reads.length || discovery.length
          ? `<section data-flow-consumers>${trueOutgoing.length ? section(tr('接下来触发', 'TRIGGERS NEXT'), trueOutgoing.map((e) => taskLink(e.to, tr('数据变化后触发', 'Triggered by data changes'))).join(''), 'data-flow-next') : ''}${
              reads.length || discovery.length
                ? `<details class="workflow-inspector-disclosure" data-inspector-section="relations"><summary>${tr('其他关联', 'Other associations')} · ${reads.length + discovery.length}</summary>${reads.length ? `<h4>${tr('数据读取关系', 'Data reads')}</h4>${reads.join('')}` : ''}${
                    discovery.length
                      ? `<section data-flow-discovery-readers><h4>${tr('来源发现读取方', 'Discovery readers')}</h4>${discovery
                          .filter((r) => r.enabled !== false)
                          .map(discoveryLink)
                          .join('')}${
                          discovery.some((r) => r.enabled === false)
                            ? `<details><summary>${tr('另有 ' + discovery.filter((r) => r.enabled === false).length + ' 个未启用的读取声明', discovery.filter((r) => r.enabled === false).length + ' inactive reader declarations')}</summary>${discovery
                                .filter((r) => r.enabled === false)
                                .map(discoveryLink)
                                .join('')}</details>`
                            : ''
                        }</section>`
                      : ''
                  }<p class="workflow-inspector-note">${tr('读取关联按接收方自己的触发条件运行，不代表本流程直接调用。', 'Readers use their own triggers; these associations are not direct calls.')}</p></details>`
                : ''
            }</section>`
          : '') +
        `<details class="workflow-inspector-disclosure" data-inspector-section="technical"><summary>${tr('技术配置', 'Technical configuration')}</summary>${technical}</details>`,
    );
  }
}
