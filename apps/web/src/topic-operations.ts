import { taskTrigger } from './task-trigger';
import {
  workflowConnections,
  workflowInputs,
  workflowOutputs,
} from './workflow-projection';
import type { WorkflowSummary } from './workflow-map';
import { WorkflowMap } from './workflow-map';
import type { SourceSummary } from '@omniweaver/collector-engine/contracts';
import { activeLanguage } from './i18n';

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
  'overview' | 'inputs' | 'discovery' | 'flows' | 'runs' | 'publish';

/** Topic operations describe saved bindings and observed states, without inferring dynamic code behavior. */
export class TopicOperations {
  private request = 0;
  private sourceQuery = '';
  private sourceStatus = 'all';
  private topicId = '';
  constructor(
    private api: <T>(path: string) => Promise<T>,
    private openWorkflow: (id: string, runId?: string) => void,
  ) {}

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
    root.innerHTML = `<p class="topic-loading" role="status">${tr('正在读取专题配置与运行状态…', 'Loading topic configuration and activity…')}</p>`;
    const responses = await Promise.allSettled([
      ['overview', 'inputs', 'runs'].includes(panel)
        ? this.api<{ sources: SourceSummary[] }>('/overview')
        : Promise.resolve({ sources: [] as SourceSummary[] }),
      ['overview', 'discovery', 'runs'].includes(panel)
        ? this.api<{ items: Discovery[] }>('/research/tasks')
        : Promise.resolve({ items: [] as Discovery[] }),
      ['overview', 'inputs', 'runs', 'publish'].includes(panel)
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
    const bindings = workflows.filter((task) => task.onTable);
    const linked =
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
      `<div class="topic-operation-empty"><p>${text}</p><button class="button secondary" data-topic-edit>${tr('编辑关联', 'Edit connections')}</button></div>`;
    const errors =
      (!sources &&
        (panel === 'overview' || panel === 'inputs' || panel === 'runs')) ||
      (!discoveries &&
        (panel === 'overview' || panel === 'discovery' || panel === 'runs'));
    const notice = errors
      ? `<div class="topic-operation-notice" role="alert">${tr('部分状态暂时无法读取，已保留专题中声明的关联。', 'Some status information is unavailable. Saved connections are still shown.')}<button class="text-button" data-topic-refresh>${tr('重试', 'Retry')}</button></div>`
      : '';
    const heading = (name: string, detail: string) =>
      `<div class="topic-operation-heading"><div><h2>${name}</h2><p>${detail}</p></div><button class="button secondary" data-topic-refresh>${tr('刷新状态', 'Refresh')}</button></div>`;
    let body = '';
    if (panel === 'overview') {
      const scope = all
        ? tr('全部来源', 'All sources')
        : collecting.length
          ? number(explicit.size) + tr(' 个来源', ' sources')
          : bindings.length
            ? tr('数据表输入', 'Table inputs')
            : tr('尚未连接输入', 'No inputs connected');
      body = `${heading(tr('这个专题如何更新', 'How this topic updates'), tr('来源负责采集，工作流负责整理，内容视图展示处理结果。', 'Sources collect, workflows process, and views present the results.'))}
        <div class="topic-process-map" aria-label="${tr('专题内容链路', 'Topic content flow')}"><button data-topic-panel="inputs"><span>${tr('数据来源', 'Data sources')}</span><strong>${scope}</strong><small>${bindings.length ? number(bindings.length) + tr(' 个数据表订阅', ' table subscriptions') : tr('查看输入范围与采集状态', 'Input scope and collection status')}</small></button><span class="topic-process-connector" aria-hidden="true">→</span><button data-topic-panel="flows"><span>${tr('整理与分析', 'Processing')}</span><strong>${workflows.length} ${tr('个工作流', 'workflows')}</strong><small>${tr('查看触发条件与处理步骤', 'Triggers and processing steps')}</small></button><span class="topic-process-connector" aria-hidden="true">→</span><button data-topic-panel="results"><span>${tr('内容呈现', 'Content views')}</span><strong>${topic.views.length} ${tr('个展示视图', 'views')}</strong><small>${esc(topic.views.map((view) => view.title).join('、')) || tr('尚未配置', 'Not configured')}</small></button></div>
        <div class="topic-overview-grid"><section><h3>${tr('来源发现', 'Source discovery')}</h3><p>${linked.length ? tr('已关联 ', 'Connected to ') + linked.length + tr(' 个发现任务，独立寻找和评估新来源。', ' discovery tasks that find and assess new sources independently.') : tr('尚未关联发现任务，当前来源可独立采集。', 'No discovery tasks are linked. Existing sources can collect independently.')}</p><button class="text-button" data-topic-panel="discovery">${tr('查看来源发现', 'View discovery')}</button></section><section><h3>${tr('运行情况', 'Activity')}</h3><p>${tr('查看采集、发现和工作流的最近运行证据。单次失败不停止自动运行。', 'Inspect recent runs. A failed run does not stop automation.')}</p><button class="text-button" data-topic-panel="runs">${tr('查看运行记录', 'View activity')}</button></section></div>
        ${topic.objective ? `<section class="topic-goal"><h3>${tr('关注目标', 'Topic goal')}</h3><p>${esc(topic.objective)}</p></section>` : ''}`;
    } else if (panel === 'inputs') {
      body = heading(
        tr('数据来源', 'Data sources'),
        all
          ? tr(
              '关联工作流订阅全部来源；实际收录范围由各工作流的整理规则决定。',
              'Linked workflows subscribe to all sources. Their processing rules determine which content appears.',
            )
          : tr(
              '这里展示关联工作流明确声明的采集来源和数据表输入。',
              'Collection sources and table inputs declared by the linked workflows.',
            ),
      );
      if (collecting.length)
        body += `<div class="topic-input-scope">${collecting.map((task) => `<div><button class="topic-object-link" data-topic-workflow="${esc(task.id)}">${esc(task.name)}</button>${!workflows.some((own) => own.id === task.id) ? `<small>${tr('专题外上游', 'External upstream')}</small>` : ''}<span>${task.onCollection!.sourceIds.length ? tr('指定来源', 'Selected sources') : tr('全部来源', 'All sources')} · ${task.onCollection!.contentKinds.map((kind) => (({ document: tr('文档', 'Documents'), message: tr('消息', 'Messages'), record: tr('记录', 'Records') }) as Record<string, string>)[kind] ?? esc(kind)).join('、')}</span></div>`).join('')}</div>`;
      body += selected.length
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
            )}</select><span data-topic-source-count></span></div><div class="topic-source-table"><div class="topic-source-table-head"><span>${tr('来源', 'Source')}</span><span>${tr('采集状态', 'Collection')}</span><span>${tr('内容数量', 'Items')}</span><span>${tr('最近采集', 'Latest collection')}</span></div><div data-topic-source-rows></div></div>`
        : collecting.length && !sources
          ? `<p>${tr('来源状态暂未加载。', 'Source status is unavailable.')}</p>`
          : collecting.length
            ? `<p>${all ? tr('平台当前还没有数据源。', 'No sources have been added to the platform yet.') : tr('已声明来源目前未出现在来源索引中。', 'Declared sources are currently missing from the source index.')}</p>`
            : `<p class="topic-operation-empty">${tr('关联工作流未声明直接采集输入。请查看数据表输入或编辑关联。', 'Linked workflows declare no direct collection inputs. Check table inputs or edit connections.')}</p>`;
      const tableInputs = workflows.flatMap((task) =>
        workflowInputs(task).map((id) => ({ task, id })),
      );
      if (tableInputs.length)
        body += `<section class="topic-input-tables"><h3>${tr('数据表输入', 'Table inputs')}</h3>${tableInputs.map(({ task, id }) => `<div class="topic-row"><div><strong>${esc(title(id))}</strong><p>${esc(task.onTable?.tableId === id ? tr('变化触发', 'On change') : tr('读取已保存的数据', 'Reads saved data'))} · ${esc(task.name)}</p></div><button class="button secondary" data-topic-workflow="${esc(task.id)}">${tr('查看工作流', 'Open workflow')}</button></div>`).join('')}</section>`;
      body += `<div class="topic-operation-footer"><button class="button secondary" data-topic-edit>${tr('编辑关联', 'Edit connections')}</button></div>`;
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
        ? '<div class="workflow-map" data-topic-flow-map></div>'
        : empty(
            tr(
              '这个专题尚未关联工作流。',
              'No workflows are connected to this topic.',
            ),
          );
    } else if (panel === 'runs') {
      body =
        heading(
          tr('最近运行', 'Latest activity'),
          tr(
            '按关联对象展示最近一次运行，进入对应对象可查看完整历史。',
            'Latest run for each connected object. Open an object for its full history.',
          ),
        ) +
        `<h3 class="topic-operation-group">${tr('工作流', 'Workflows')}</h3>` +
        (workflows.length
          ? flowRows(true)
          : `<p>${tr('尚未关联工作流。', 'No workflows connected.')}</p>`);
      if (linked.length)
        body +=
          `<h3 class="topic-operation-group">${tr('来源发现', 'Source discovery')}</h3>` +
          discoveryRows();
      if (selected.length)
        body += `<h3 class="topic-operation-group">${tr('采集', 'Collection')}</h3>${selected.map((source) => `<article class="topic-flow-row"><div class="topic-operation-main"><button class="topic-object-link" data-topic-source="${esc(source.id)}"${source.lastRun?.id ? ` data-topic-source-run="${esc(source.lastRun.id)}"` : ''}>${esc(source.name)}</button></div><span class="topic-state">${status(source.lastRun?.status)}</span><span class="topic-operation-time">${time(source.lastRun?.startedAt)}</span><button class="button secondary" data-topic-source="${esc(source.id)}"${source.lastRun?.id ? ` data-topic-source-run="${esc(source.lastRun.id)}"` : ''}>${tr('查看记录', 'View run')}</button></article>`).join('')}`;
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
              `<div class="topic-row"><div><strong>${esc(view.title)}</strong><p>${esc(title(view.tableId))}</p></div><button class="button secondary" data-result-view="${esc(view.id)}">${tr('查看内容', 'Open content')}</button></div>`,
          )
          .join('') +
        `<button class="button secondary" data-topic-edit>${tr('配置展示视图', 'Configure views')}</button>`;
    }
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
          topic: { ...topic, taskIds: workflows.map((task) => task.id) },
        },
      );
      void map.load();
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
        root.querySelector('[data-topic-source-rows]')!.innerHTML =
          filtered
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
                )}">${esc(source.type.toUpperCase())} · ${esc(sourceHost(source.url))}</small></span><span class="topic-state ${['failed', 'interrupted'].includes(source.lastRun?.status ?? '') ? 'warning' : ''}">${source.running ? tr('采集中', 'Collecting') : !source.enabled ? tr('已暂停', 'Paused') : ['failed', 'interrupted'].includes(source.lastRun?.status ?? '') ? tr('采集异常', 'Failed') : tr('已启用', 'Enabled')}</span><span>${number(source.itemCount)}</span><span class="topic-operation-time">${time(source.lastRun?.startedAt)}</span></button>`,
            )
            .join('') ||
          `<p class="topic-operation-empty">${tr('没有匹配的来源。', 'No matching sources.')}</p>`;
      };
      search.addEventListener('input', () => {
        this.sourceQuery = search.value;
        render();
      });
      filter.addEventListener('change', () => {
        this.sourceStatus = filter.value;
        render();
      });
      render();
    }
  }
}
