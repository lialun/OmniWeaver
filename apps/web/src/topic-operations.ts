import { taskTrigger } from './task-trigger';
import {
  workflowConnections,
  workflowInputs,
  workflowOutputs,
} from './workflow-projection';
import type { WorkflowSummary } from './workflow-map';
import { WorkflowMap } from './workflow-map';
import type {
  SourceCatalogEntry,
  SourceSummary,
} from '@omniweaver/collector-engine/contracts';
import { activeLanguage } from './i18n';

type OperationalSource = SourceCatalogEntry &
  Partial<Pick<SourceSummary, 'itemCount' | 'recentItemCount'>>;
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const esc = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
const number = (value: number) =>
  value.toLocaleString(activeLanguage() === 'en' ? 'en' : 'zh-CN');
const time = (value?: string | null) =>
  value
    ? new Date(value).toLocaleString(
        activeLanguage() === 'en' ? 'en' : 'zh-CN',
        {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        },
      )
    : '—';
const status = (value?: string) =>
  (
    ({
      running: tr('运行中', 'Running'),
      succeeded: tr('已完成', 'Completed'),
      failed: tr('失败', 'Failed'),
      interrupted: tr('已中断', 'Interrupted'),
      cancelled: tr('已取消', 'Cancelled'),
      partial: tr('部分完成', 'Partial'),
    }) as Record<string, string>
  )[value ?? ''] ?? tr('尚未运行', 'Not run yet');
const sourceHost = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};
export interface TopicWorkflow {
  id: string;
  revision?: number;
  name: string;
  description?: string;
  dataFlow?: WorkflowSummary['dataFlow'];
  onSchedule?: WorkflowSummary['onSchedule'];
  lastAutomaticRun?: WorkflowSummary['lastAutomaticRun'];
  enabled: boolean;
  intervalSeconds?: number;
  nodeCount?: number;
  onCollection?: { sourceIds: string[]; contentKinds: string[] };
  onTable?: { tableId: string };
  lastRun?: { id: string; status: string; startedAt?: string } | null;
}
export interface OperationalTopic {
  id: string;
  name: string;
  objective: string;
  researchTaskId?: string | null;
  researchTaskIds?: string[];
  researchTasks?: Array<{ id: string; name: string; enabled?: boolean }>;
  views: Array<{
    id: string;
    title: string;
    tableId: string;
    layout: string;
    reader?: { mode?: string; catalog?: { layout?: string } };
  }>;
}
type Discovery = {
  id: string;
  name: string;
  enabled?: boolean;
  intervalSeconds?: number;
  nextRunAt?: string;
  mode?: 'find' | 'collect';
  lastRun?: { status: string; startedAt: string; savedSources?: number } | null;
};
type Table = { id: string; title: string; publisherTaskId?: string };
export type OperationPanel =
  'inputs' | 'discovery' | 'flows' | 'runs' | 'publish';

/** Topic operations describe saved bindings and observed states, without inferring dynamic code behavior. */
export class TopicOperations {
  private request = 0;
  private map?: WorkflowMap;
  private sourceQuery = '';
  private sourceStatus = 'all';
  private topicId = '';
  private sourcePage = 0;
  private flowMode: 'map' | 'list' = 'map';
  private metrics = new Map<string, { itemCount: number; at: number }>();
  private metricRound = 0;
  private metricTimer?: ReturnType<typeof setTimeout>;
  private activityQuery = '';
  private activityKind = 'all';
  private activityStatus = 'all';
  private activityPage = 0;
  private signature = '';
  constructor(
    private api: <T>(path: string) => Promise<T>,
    private openWorkflow: (id: string, runId?: string) => void,
    private enabled?: (id: string) => boolean,
  ) {}

  refresh() {
    this.signature = '';
    this.metrics.clear();
  }

  invalidate() {
    this.request++;
    this.metricRound++;
    clearTimeout(this.metricTimer);
    this.map?.destroy();
    this.map = undefined;
  }

  async render(
    root: HTMLElement,
    panel: OperationPanel,
    topic: OperationalTopic,
    workflows: TopicWorkflow[],
    allWorkflows: TopicWorkflow[] = workflows,
  ) {
    if (topic.id !== this.topicId) {
      this.topicId = topic.id;
      this.sourceQuery = '';
      this.sourceStatus = 'all';
    }
    const request = ++this.request;
    clearTimeout(this.metricTimer);
    this.metricRound++;
    if (!root.hasAttribute('data-loaded'))
      root.innerHTML = `<p class="topic-loading" role="status">${tr('正在读取专题配置与运行状态…', 'Loading topic configuration and activity…')}</p>`;
    const collection = this.enabled?.('collection') !== false;
    const research = this.enabled?.('research') !== false;
    const responses = await Promise.allSettled([
      collection && ['inputs', 'runs', 'flows'].includes(panel)
        ? this.api<{ sources: OperationalSource[] }>('/sources/catalog')
        : Promise.resolve({ sources: [] as OperationalSource[] }),
      research && ['discovery', 'runs'].includes(panel)
        ? this.api<{ items: Discovery[] }>('/research/tasks')
        : Promise.resolve({ items: [] as Discovery[] }),
      panel !== 'discovery'
        ? this.api<{ items: Table[] }>('/tables')
        : Promise.resolve({ items: [] as Table[] }),
    ]);
    if (request !== this.request || !root.isConnected) return;
    const sourcesResult = responses[0];
    const sources =
      sourcesResult.status === 'fulfilled' &&
      Array.isArray(sourcesResult.value.sources)
        ? sourcesResult.value.sources
        : undefined;
    const discoveryResult = responses[1];
    const discoveries =
      discoveryResult.status === 'fulfilled' &&
      Array.isArray(discoveryResult.value.items)
        ? discoveryResult.value.items
        : undefined;
    const tablesResult = responses[2];
    const tablesAvailable =
      tablesResult.status === 'fulfilled' &&
      Array.isArray(tablesResult.value.items);
    const tables =
      tablesResult.status === 'fulfilled' &&
      Array.isArray(tablesResult.value.items)
        ? tablesResult.value.items
        : [];
    const title = (id: string) =>
      tables.find((table) => table.id === id)?.title || id;
    const ancestors = new Set([
      ...workflows.map((task) => task.id),
      ...allWorkflows
        .filter((task) =>
          topic.views.some((view) =>
            workflowOutputs(task, tables).includes(view.tableId),
          ),
        )
        .map((task) => task.id),
    ]);
    const connections = workflowConnections(allWorkflows, tables);
    let changed = true;
    while (changed) {
      changed = false;
      for (const edge of connections)
        if (ancestors.has(edge.to) && !ancestors.has(edge.from)) {
          ancestors.add(edge.from);
          changed = true;
        }
    }
    const collecting = allWorkflows.filter(
      (task) => ancestors.has(task.id) && task.onCollection,
    );
    const all = collecting.some(
      (task) => task.onCollection!.sourceIds.length === 0,
    );
    const explicit = new Set(
      collecting.flatMap((task) => task.onCollection!.sourceIds),
    );
    const sourceIds = all
      ? new Set(sources?.map((source) => source.id) ?? [])
      : explicit;
    const selected = (sources ?? []).filter((source) =>
      sourceIds.has(source.id),
    );
    const linked = !research ? [] :
      topic.researchTasks ??
      (
        topic.researchTaskIds ??
        (topic.researchTaskId ? [topic.researchTaskId] : [])
      ).map((id) => ({ id, name: id }));
    const linkedDiscoveries: Discovery[] = linked.map(
      (entry) => discoveries?.find((task) => task.id === entry.id) ?? entry,
    );
    const flowInput = (task: TopicWorkflow) =>
      task.onCollection
        ? `${tr('采集后触发', 'After collection')} · ${task.onCollection.sourceIds.length ? task.onCollection.sourceIds.map((id) => sources?.find((source) => source.id === id)?.name ?? id).join('、') : tr('全部来源', 'All sources')}`
        : task.onTable
          ? `${tr('数据变化触发', 'On data change')} · ${title(task.onTable.tableId)}`
          : task.onSchedule
            ? `${taskTrigger(task).title} · ${task.onSchedule.timeZone}`
            : task.enabled
              ? `${tr('定时运行', 'Scheduled')}${task.intervalSeconds ? ' · ' + tr('每 ', 'Every ') + number(task.intervalSeconds / 60) + tr(' 分钟', ' min') : ''}`
              : tr('自动未启用', 'Automatic off');
    const flowRows = (runs = false) =>
      workflows
        .map(
          (task) =>
            `<article class="topic-flow-row"><div class="topic-operation-main"><button class="topic-object-link" data-topic-workflow="${esc(task.id)}"${runs && task.lastRun?.id ? ` data-topic-run="${esc(task.lastRun.id)}"` : ''}>${esc(task.name)}</button><p>${esc(flowInput(task))}</p>${!runs && task.description ? `<small>${esc(task.description)}</small>` : ''}</div><span class="topic-state ">${runs ? status(task.lastRun?.status) : task.enabled ? tr('自动运行', 'Automatic') : tr('自动未启用', 'Automatic off')}</span><span class="topic-operation-time">${task.lastRun ? status(task.lastRun.status) + ' · ' + time(task.lastRun.startedAt) : tr('尚未运行', 'Not run yet')}</span><button class="button secondary" data-topic-workflow="${esc(task.id)}"${runs && task.lastRun?.id ? ` data-topic-run="${esc(task.lastRun.id)}"` : ''}>${runs ? tr('查看记录', 'View run') : tr('打开流程', 'Open workflow')}</button></article>`,
        )
        .join('');
    const discoveryRows = () =>
      linkedDiscoveries
        .map(
          (task) =>
            `<article class="topic-flow-row"><div class="topic-operation-main"><button class="topic-object-link" data-topic-discovery="${esc(task.id)}">${esc(task.name)}</button><p>${task.mode === 'collect' ? tr('发现并验证接入', 'Discover and verify collection') : task.mode === 'find' ? tr('调查与筛选来源', 'Find and assess sources') : tr('处理方式未加载', 'Mode unavailable')}${task.intervalSeconds ? ' · ' + number(task.intervalSeconds / 3600) + tr(' 小时一轮', ' hours per pass') : ''}</p></div><span class="topic-state">${task.enabled === undefined ? tr('状态未加载', 'State unavailable') : task.enabled ? tr('定时发现', 'Scheduled') : tr('手动发现', 'Manual')}</span><div class="topic-operation-time">${task.lastRun ? status(task.lastRun.status) + ' · ' + time(task.lastRun.startedAt) : discoveries?.some((entry) => entry.id === task.id) ? tr('尚无运行记录', 'No runs recorded') : tr('运行状态未加载', 'Run status unavailable')}<small>${task.enabled && task.nextRunAt ? tr('下次 ', 'Next ') + time(task.nextRunAt) : ''}</small></div><button class="button secondary" data-topic-discovery="${esc(task.id)}">${tr('查看发现任务', 'Open discovery')}</button></article>`,
        )
        .join('');
    const empty = (text: string) =>
      `<div class="topic-operation-empty"><p>${text}</p><button class="button secondary" data-topic-adjust>${tr('调整关联', 'Adjust connections')}</button></div>`;
    const errors =
      (!sources &&
        (panel === 'inputs' || panel === 'runs')) ||
      (!discoveries &&
        (panel === 'discovery' || panel === 'runs')) ||
      (!tablesAvailable && ['inputs', 'runs', 'publish'].includes(panel));
    const notice = errors
      ? `<div class="topic-operation-notice" role="alert">${tr('部分状态暂时无法读取，已保留专题中声明的关联。', 'Some status information is unavailable. Saved connections are still shown.')}<button class="text-button" data-topic-refresh>${tr('重试', 'Retry')}</button></div>`
      : '';
    const addSource = collection
      ? `<button type="button" class="button primary" data-topic-adjust="add-source">${tr('添加来源', 'Add source')} <span aria-hidden="true">↗</span></button>`
      : '';
    const heading = (name: string, detail: string) =>
      `<div class="topic-operation-heading"><div><h2>${name}</h2><p>${detail}</p></div><div class="topic-section-actions">${panel === 'inputs' ? `${addSource}<button type="button" class="button secondary" data-topic-adjust="connections">${tr('调整关联', 'Adjust connections')}</button>` : panel === 'discovery' ? `<button type="button" class="button primary" data-topic-adjust="add-discovery">${tr('添加发现任务', 'Add discovery task')} <span aria-hidden="true">↗</span></button>` : panel === 'runs' ? `<button type="button" class="button secondary" data-topic-adjust="inspect-runs">${tr('检查更新', 'Check updates')} <span aria-hidden="true">↗</span></button>` : ''}<button class="button secondary" data-topic-refresh>${tr('刷新状态', 'Refresh')}</button></div></div>`;
    let body = '';
    if (panel === 'inputs') {
      body = heading(
        tr('数据来源', 'Data sources'),
        !collection
          ? tr('此处显示工作流的数据表输入。','This section shows table inputs for linked workflows.')
          : all
          ? tr(
              '关联工作流订阅全部来源；实际收录范围由各工作流的整理规则决定。',
              'Linked workflows subscribe to all sources. Their processing rules determine which content appears.',
            )
          : tr(
              '这里展示关联工作流明确声明的采集来源和数据表输入。',
              'Collection sources and table inputs declared by the linked workflows.',
            ),
      );
      if (collection && collecting.length) {
        // Keep explicit disclosure choice through refreshed metadata; compact first
        // entry gives the source directory priority over upstream explanations.
        const manager = root.closest('.topic-management');
        const scopeOpen =
          root.querySelector<HTMLDetailsElement>(
            '.topic-input-scope-disclosure',
          )?.open ??
          ((manager?.clientWidth ?? innerWidth) > 700 &&
            (manager?.clientHeight ?? innerHeight) > 540);
        body += `<details class="topic-input-scope-disclosure"${scopeOpen ? ' open' : ''}><summary data-topic-input-scope>${tr('工作流的采集范围', 'Workflow collection scope')} (${collecting.length})</summary><div class="topic-input-scope">${collecting.map((task) => `<div><button class="topic-object-link" data-topic-workflow="${esc(task.id)}">${esc(task.name)}</button>${!workflows.some((own) => own.id === task.id) ? `<small>${tr('专题外上游', 'External upstream')}</small>` : ''}<span>${task.onCollection!.sourceIds.length ? tr('指定来源', 'Selected sources') : tr('全部来源', 'All sources')} · ${task.onCollection!.contentKinds.map((kind) => (({ document: tr('文档', 'Documents'), message: tr('消息', 'Messages'), record: tr('记录', 'Records') }) as Record<string, string>)[kind] ?? esc(kind)).join('、')}</span></div>`).join('')}</div></details>`;
      }
      if (collection) body +=
        !tablesAvailable && !selected.length
          ? `<p class="topic-operation-empty">${tr('数据表关联暂时无法读取，无法确认全部来源范围。请重试。', 'Table connections are unavailable, so the complete source scope cannot be confirmed. Retry to recover.')}</p>`
          : selected.length
            ? `<div class="topic-source-tools"><label class="search"><input type="search" data-topic-source-search aria-label="${tr('搜索本专题来源', 'Search topic sources')}" placeholder="${tr('搜索名称或地址', 'Search name or URL')}" value="${esc(this.sourceQuery)}"></label><select data-topic-source-status aria-label="${tr('来源状态', 'Source status')}">${[
                ['all', tr('全部状态', 'All statuses')],
                ['failed', tr('采集异常', 'Failed')],
                ['paused', tr('已暂停', 'Paused')],
                ['running', tr('采集中', 'Collecting')],
              ]
                .map(
                  ([value, label]) =>
                    `<option value="${value}"${this.sourceStatus === value ? ' selected' : ''}>${label}</option>`,
                )
                .join(
                  '',
                )}</select><span data-topic-source-count></span></div><div class="topic-source-table"><div class="topic-source-table-head"><span>${tr('来源', 'Source')}</span><span>${tr('采集状态', 'Collection')}</span><span>${tr('内容数量', 'Items')}</span><span>${tr('最近采集', 'Latest collection')}</span></div><div data-topic-source-rows></div></div><div class="topic-list-pagination"><button type="button" class="button secondary" data-topic-source-prev>${tr('上一页', 'Previous')}</button><span data-topic-source-range role="status"></span><button type="button" class="button secondary" data-topic-source-next>${tr('下一页', 'Next')}</button><button type="button" class="text-button" data-topic-metrics-retry hidden>${tr('重试数量', 'Retry counts')}</button></div>`
            : collecting.length && !sources
              ? `<p>${tr('来源状态暂未加载。', 'Source status is unavailable.')}</p>`
              : collecting.length
                ? `<p>${all ? tr('平台当前还没有数据源。', 'No sources have been added to the platform yet.') : tr('已声明来源目前未出现在来源索引中。', 'Declared sources are currently missing from the source index.')}</p>`
                : `<p class="topic-operation-empty">${tr('关联工作流未声明直接采集输入。请查看数据表输入或编辑关联。', 'Linked workflows declare no direct collection inputs. Check table inputs or edit connections.')}</p>`;
      if (!collection && collecting.length)
        body += `<p class="topic-operation-empty">${tr('采集应用未启用，已保留来源关联。','Collection is inactive. Source links are preserved.')}</p>`;
      const tableInputs = workflows.flatMap((task) =>
        workflowInputs(task).map((id) => ({ task, id })),
      );
      if (tableInputs.length)
        body += `<section class="topic-input-tables"><h3>${tr('数据表输入', 'Table inputs')}</h3>${tableInputs.map(({ task, id }) => `<div class="topic-row"><div><strong>${esc(title(id))}</strong><p>${esc(task.onTable?.tableId === id ? tr('变化触发', 'On change') : tr('读取已保存的数据', 'Reads saved data'))} · ${esc(task.name)}</p></div><button class="button secondary" data-topic-workflow="${esc(task.id)}">${tr('查看工作流', 'Open workflow')}</button></div>`).join('')}</section>`;
    } else if (panel === 'discovery') {
      body =
        heading(
          tr('来源发现', 'Source discovery'),
          tr(
            '发现任务独立寻找、评估新来源；现有来源的采集在后台单独运行。',
            'Discovery tasks find and assess new sources independently of existing collection.',
          ),
        ) +
        (linked.length
          ? discoveryRows()
          : empty(
              tr(
                '这个专题尚未关联来源发现任务。',
                'No source discovery tasks are connected to this topic.',
              ),
            ));
    } else if (panel === 'flows') {
      body = workflows.length
        ? `<div class="topic-flow-toolbar" data-flow-overlay><div class="topic-flow-mode" role="group" aria-label="${tr('工作流显示方式', 'Workflow presentation')}"><button type="button" data-topic-flow-mode="map" aria-pressed="${this.flowMode === 'map'}">${tr('关系图', 'Map')}</button><button type="button" data-topic-flow-mode="list" aria-pressed="${this.flowMode === 'list'}">${tr('流程列表', 'Workflow list')}</button></div></div><div class="workflow-map" data-topic-flow-map ${this.flowMode === 'map' ? '' : 'hidden'}></div><div data-topic-flow-list ${this.flowMode === 'list' ? '' : 'hidden'}>${flowRows()}</div>`
        : `<div class="topic-operation-empty"><h2>${tr('还没有关联工作流', 'No workflows connected yet')}</h2><p>${tr('告诉 AI 希望怎样整理信息，先检查可复用流程，再把输入、结果与更新方式连接起来。', 'Tell AI how information should be organized. Reuse existing workflows where appropriate and connect inputs, useful results and updates.')}</p></div>`;
    } else if (panel === 'runs') {
      body =
        heading(
          tr('最近运行', 'Latest activity'),
          tr(
            '每个关联对象的最近一次运行；进入详情可查看完整历史。',
            'Latest run per connected object. Open a record for its complete history.',
          ),
        ) +
        `<div class="topic-activity-tools"><input type="search" data-topic-activity-search aria-label="${tr('查找运行记录', 'Find activity')}" placeholder="${tr('查找来源或流程…', 'Find a source or workflow…')}" value="${esc(this.activityQuery)}"><select data-topic-activity-kind aria-label="${tr('运行类型', 'Activity type')}">${[
          ['all', tr('全部类型', 'All types')],
          ['workflow', tr('工作流', 'Workflow')],
          ...(research ? [['discovery', tr('来源发现', 'Discovery')]] : []),
          ...(collection ? [['source', tr('采集', 'Collection')]] : []),
        ]
          .map(
            ([value, label]) =>
              `<option value="${value}" ${this.activityKind === value ? 'selected' : ''}>${label}</option>`,
          )
          .join(
            '',
          )}</select><select data-topic-activity-status aria-label="${tr('运行结果', 'Activity outcome')}">${[
          ['all', tr('全部结果', 'All outcomes')],
          ['attention', tr('需要关注', 'Needs attention')],
          ['succeeded', tr('已完成', 'Completed')],
          ['running', tr('运行中', 'Running')],
          ['idle', tr('尚未运行', 'Not run yet')],
        ]
          .map(
            ([value, label]) =>
              `<option value="${value}" ${this.activityStatus === value ? 'selected' : ''}>${label}</option>`,
          )
          .join(
            '',
          )}</select></div><div data-topic-activity-list></div><div class="topic-list-pagination"><button type="button" class="button secondary" data-topic-activity-prev>${tr('上一页', 'Previous')}</button><span data-topic-activity-range role="status"></span><button type="button" class="button secondary" data-topic-activity-next>${tr('下一页', 'Next')}</button></div>`;
    } else {
      body =
        heading(
          tr('展示视图', 'Content views'),
          tr(
            '各视图读取工作流输出的数据，展示形式和字段由专题配置决定。',
            'Views read workflow output. Their layout and fields are configured on the topic.',
          ),
        ) +
        topic.views
          .map(
            (view) =>
              `<div class="topic-row"><div><strong>${esc(view.title)}</strong><p>${esc(title(view.tableId))}</p></div><button class="button secondary" data-topic-content-view="${esc(view.id)}">${tr('查看内容', 'Open content')}</button></div>`,
          )
          .join('') +
        `<button class="button secondary" data-topic-adjust>${tr('配置展示视图', 'Configure views')}</button>`;
    }
    const topology = (task: TopicWorkflow) => [
      task.id,
      task.revision,
      task.nodeCount,
      task.name,
      task.description,
      task.enabled,
      task.onCollection,
      task.onTable,
      task.onSchedule,
      task.dataFlow,
    ];
    const signature =
      panel === 'flows'
        ? JSON.stringify([
            [topic.id, topic.name, topic.views],
            workflows.map(topology),
            allWorkflows.map(topology),
            sources?.map((source) => [source.id, source.name]),
            tables,
          ])
        : JSON.stringify([
            panel,
            [topic.id, topic.researchTaskIds, topic.views],
            workflows,
            allWorkflows,
            sources?.map(({ nextRunAt: _next, ...source }) => source),
            discoveries,
            tables,
          ]);
    if (root.hasAttribute('data-loaded') && signature === this.signature) {
      if (panel === 'flows') await this.map?.refreshStatus();
      return;
    }
    const selectedWorkflow = this.map?.selectedWorkflow;
    this.map?.destroy();
    this.map = undefined;
    this.signature = signature;
    const focus = document.activeElement;
    const focusSelector =
      focus instanceof HTMLElement && root.contains(focus)
        ? [
            'data-topic-source-search',
            'data-topic-source-status',
            'data-topic-input-scope',
            'data-topic-activity-search',
            'data-topic-activity-kind',
            'data-topic-activity-status',
          ].find((key) => focus.hasAttribute(key))
        : undefined;
    root.setAttribute('data-loaded', '');
    root.innerHTML =
      notice +
      (panel === 'discovery'
        ? `<section aria-label="${tr('来源发现', 'Source discovery')}">${body}</section>`
        : body);
    if (panel === 'flows' && workflows.length) {
      const map = new WorkflowMap(
        root.querySelector<HTMLElement>('[data-topic-flow-map]')!,
        {
          api: this.api,
          open: this.openWorkflow,
          focus: selectedWorkflow,
          topic: { ...topic, taskIds: workflows.map((task) => task.id) },
        },
      );
      this.map = map;
      void map.load();
    }
    if (panel === 'flows')
      for (const button of root.querySelectorAll<HTMLButtonElement>(
        '[data-topic-flow-mode]',
      ))
        button.onclick = () => {
          this.flowMode = button.dataset.topicFlowMode as 'map' | 'list';
          root.querySelector<HTMLElement>('[data-topic-flow-map]')!.hidden =
            this.flowMode !== 'map';
          root.querySelector<HTMLElement>('[data-topic-flow-list]')!.hidden =
            this.flowMode !== 'list';
          for (const option of root.querySelectorAll('[data-topic-flow-mode]'))
            option.setAttribute(
              'aria-pressed',
              String(
                (option as HTMLElement).dataset.topicFlowMode === this.flowMode,
              ),
            );
        };
    if (panel === 'runs') {
      const entries = [
        ...workflows.map((task) => ({
          kind: 'workflow',
          id: task.id,
          name: task.name,
          run: task.lastRun,
          detail: flowInput(task),
        })),
        ...linkedDiscoveries.map((task) => ({
          kind: 'discovery',
          id: task.id,
          name: task.name,
          run: task.lastRun,
          detail: task.enabled
            ? tr('定时发现', 'Scheduled discovery')
            : tr('手动发现', 'Manual discovery'),
        })),
        ...selected.map((source) => ({
          kind: 'source',
          id: source.id,
          name: source.name,
          run: source.lastRun,
          detail: sourceHost(source.url),
        })),
      ].sort(
        (a, b) =>
          Date.parse(b.run?.startedAt ?? '1970-01-01') -
            Date.parse(a.run?.startedAt ?? '1970-01-01') ||
          a.name.localeCompare(b.name),
      );
      const render = () => {
        const matching = entries.filter(
          (entry) =>
            (this.activityKind === 'all' || entry.kind === this.activityKind) &&
            entry.name
              .toLocaleLowerCase()
              .includes(this.activityQuery.trim().toLocaleLowerCase()) &&
            (this.activityStatus === 'all' ||
              (this.activityStatus === 'attention'
                ? ['failed', 'partial', 'interrupted'].includes(
                    entry.run?.status ?? '',
                  )
                : this.activityStatus === 'idle'
                  ? !entry.run
                  : entry.run?.status === this.activityStatus)),
        );
        this.activityPage = Math.min(
          this.activityPage,
          Math.max(0, Math.ceil(matching.length / 50) - 1),
        );
        const start = this.activityPage * 50;
        root.querySelector('[data-topic-activity-list]')!.innerHTML =
          matching
            .slice(start, start + 50)
            .map((entry) => {
              const runId =
                entry.run && 'id' in entry.run
                  ? String(entry.run.id)
                  : undefined;
              const attr =
                entry.kind === 'source'
                  ? `data-topic-source="${esc(entry.id)}"${runId ? ` data-topic-source-run="${esc(runId)}"` : ''}`
                  : entry.kind === 'workflow'
                    ? `data-topic-workflow="${esc(entry.id)}"${runId ? ` data-topic-run="${esc(runId)}"` : ''}`
                    : `data-topic-discovery="${esc(entry.id)}"`;
              return `<article class="topic-flow-row topic-activity-row"><div class="topic-operation-main"><span class="topic-activity-kind">${entry.kind === 'source' ? tr('采集', 'Collection') : entry.kind === 'workflow' ? tr('工作流', 'Workflow') : tr('来源发现', 'Discovery')}</span><button type="button" class="topic-object-link" ${attr}>${esc(entry.name)}</button><p>${esc(entry.detail)}</p></div><span class="topic-state ${['failed', 'partial', 'interrupted'].includes(entry.run?.status ?? '') ? 'warning' : ''}">${status(entry.run?.status)}</span><time class="topic-operation-time">${time(entry.run?.startedAt)}</time><button type="button" class="button secondary" ${attr}>${tr('查看记录', 'View run')}</button></article>`;
            })
            .join('') ||
          `<p class="topic-operation-empty">${tr('没有匹配的运行记录。', 'No matching activity.')}</p>`;
        root.querySelector('[data-topic-activity-range]')!.textContent =
          matching.length
            ? `${start + 1}–${Math.min(start + 50, matching.length)} / ${matching.length}`
            : '0';
        root.querySelector<HTMLButtonElement>(
          '[data-topic-activity-prev]',
        )!.disabled = this.activityPage === 0;
        root.querySelector<HTMLButtonElement>(
          '[data-topic-activity-next]',
        )!.disabled = start + 50 >= matching.length;
      };
      root.querySelector<HTMLInputElement>(
        '[data-topic-activity-search]',
      )!.oninput = (event) => {
        this.activityQuery = (event.target as HTMLInputElement).value;
        this.activityPage = 0;
        render();
      };
      for (const kind of ['kind', 'status'] as const)
        root.querySelector<HTMLSelectElement>(
          `[data-topic-activity-${kind}]`,
        )!.onchange = (event) => {
          if (kind === 'kind')
            this.activityKind = (event.target as HTMLSelectElement).value;
          else this.activityStatus = (event.target as HTMLSelectElement).value;
          this.activityPage = 0;
          render();
        };
      root.querySelector<HTMLButtonElement>(
        '[data-topic-activity-prev]',
      )!.onclick = () => {
        this.activityPage--;
        render();
      };
      root.querySelector<HTMLButtonElement>(
        '[data-topic-activity-next]',
      )!.onclick = () => {
        this.activityPage++;
        render();
      };
      render();
    }
    if (panel === 'inputs' && selected.length) {
      const search = root.querySelector<HTMLInputElement>(
        '[data-topic-source-search]',
      )!;
      const filter = root.querySelector<HTMLSelectElement>(
        '[data-topic-source-status]',
      )!;
      const render = () => {
        const query = this.sourceQuery.trim().toLocaleLowerCase();
        const filtered = selected.filter(
          (source) =>
            (!query ||
              `${source.name} ${source.url}`
                .toLocaleLowerCase()
                .includes(query)) &&
            (this.sourceStatus === 'all' ||
              (this.sourceStatus === 'failed' &&
                ['failed', 'interrupted'].includes(
                  source.lastRun?.status ?? '',
                )) ||
              (this.sourceStatus === 'paused' && !source.enabled) ||
              (this.sourceStatus === 'running' && source.running)),
        );
        root.querySelector('[data-topic-source-count]')!.textContent =
          `${number(filtered.length)} / ${number(selected.length)}`;
        this.sourcePage = Math.min(
          this.sourcePage,
          Math.max(0, Math.ceil(filtered.length / 50) - 1),
        );
        const start = this.sourcePage * 50;
        const visible = filtered.slice(start, start + 50);
        root.querySelector('[data-topic-source-range]')!.textContent =
          filtered.length
            ? `${start + 1}–${Math.min(start + 50, filtered.length)} / ${filtered.length}`
            : '0';
        root.querySelector<HTMLButtonElement>(
          '[data-topic-source-prev]',
        )!.disabled = this.sourcePage === 0;
        root.querySelector<HTMLButtonElement>(
          '[data-topic-source-next]',
        )!.disabled = start + 50 >= filtered.length;
        root.querySelector('[data-topic-source-rows]')!.innerHTML =
          visible
            .map(
              (source) =>
                `<button class="topic-source-row" data-topic-source="${esc(source.id)}"><span><strong>${esc(source.name)}</strong><small title="${esc(
                  collecting
                    .filter(
                      (task) =>
                        task.onCollection!.sourceIds.length === 0 ||
                        task.onCollection!.sourceIds.includes(source.id),
                    )
                    .map((task) => task.name)
                    .join('、'),
                )}">${esc(source.type.toUpperCase())} · ${esc(sourceHost(source.url))}</small></span><span class="topic-state ${['failed', 'interrupted'].includes(source.lastRun?.status ?? '') ? 'warning' : ''}">${source.running ? tr('采集中', 'Collecting') : !source.enabled ? tr('已暂停', 'Paused') : ['failed', 'interrupted'].includes(source.lastRun?.status ?? '') ? tr('采集异常', 'Failed') : tr('已启用', 'Enabled')}</span><span><span class="topic-mobile-label">${tr('内容数量：', 'Items: ')}</span><span data-source-item-count="${esc(source.id)}">${this.metrics.get(source.id)?.itemCount !== undefined ? number(this.metrics.get(source.id)!.itemCount) : source.itemCount !== undefined ? number(source.itemCount) : '…'}</span></span><span class="topic-operation-time"><span class="topic-mobile-label">${tr('最近采集：', 'Last collection: ')}</span>${time(source.lastRun?.startedAt)}</span></button>`,
            )
            .join('') ||
          `<p class="topic-operation-empty">${tr('没有匹配的来源。', 'No matching sources.')}</p>`;
      };
      const fetchMetrics = () => {
        clearTimeout(this.metricTimer);
        const round = ++this.metricRound;
        this.metricTimer = setTimeout(async () => {
          const cells = [
            ...root.querySelectorAll<HTMLElement>('[data-source-item-count]'),
          ];
          const ids = cells
            .map((cell) => cell.dataset.sourceItemCount!)
            .filter((id) => {
              const value = this.metrics.get(id);
              return (
                !selected.find(
                  (source) =>
                    source.id === id && source.itemCount !== undefined,
                ) &&
                (!value || Date.now() - value.at > 20_000)
              );
            });
          if (!ids.length) return;
          try {
            const { items } = await this.api<{
              items: { id: string; itemCount: number }[];
            }>('/sources/metrics?ids=' + ids.join(','));
            if (
              round !== this.metricRound ||
              request !== this.request ||
              !root.isConnected
            )
              return;
            if (!Array.isArray(items)) throw Error('Unavailable');
            for (const id of ids)
              if (!items.some((item) => item.id === id)) {
                const cell = root.querySelector<HTMLElement>(
                  `[data-source-item-count="${CSS.escape(id)}"]`,
                );
                if (cell) cell.textContent = tr('暂不可用', 'Unavailable');
              }
            for (const item of items) {
              this.metrics.set(item.id, {
                itemCount: item.itemCount,
                at: Date.now(),
              });
              const cell = root.querySelector<HTMLElement>(
                `[data-source-item-count="${CSS.escape(item.id)}"]`,
              );
              if (cell) cell.textContent = number(item.itemCount);
            }
            root.querySelector<HTMLElement>(
              '[data-topic-metrics-retry]',
            )!.hidden = false;
            root.querySelector<HTMLElement>(
              '[data-topic-metrics-retry]',
            )!.textContent = tr('更新数量', 'Refresh counts');
          } catch {
            if (
              round !== this.metricRound ||
              request !== this.request ||
              !root.isConnected
            )
              return;
            for (const cell of cells)
              if (cell.textContent === '…')
                cell.textContent = tr('暂不可用', 'Unavailable');
            root.querySelector<HTMLElement>(
              '[data-topic-metrics-retry]',
            )!.hidden = false;
          }
        }, 120);
      };
      root.querySelector<HTMLButtonElement>(
        '[data-topic-source-prev]',
      )!.onclick = () => {
        this.sourcePage--;
        render();
        fetchMetrics();
      };
      root.querySelector<HTMLButtonElement>(
        '[data-topic-source-next]',
      )!.onclick = () => {
        this.sourcePage++;
        render();
        fetchMetrics();
      };
      root.querySelector<HTMLButtonElement>(
        '[data-topic-metrics-retry]',
      )!.onclick = () => {
        this.metrics.clear();
        fetchMetrics();
      };
      search.addEventListener('input', () => {
        this.sourceQuery = search.value;
        this.sourcePage = 0;
        render();
        fetchMetrics();
      });
      filter.addEventListener('change', () => {
        this.sourceStatus = filter.value;
        this.sourcePage = 0;
        render();
        fetchMetrics();
      });
      render();
      fetchMetrics();
    }
    if (
      focusSelector &&
      !focus?.isConnected &&
      document.activeElement === document.body
    )
      root
        .querySelector<HTMLElement>(`[${focusSelector}]`)
        ?.focus({ preventScroll: true });
  }
}
