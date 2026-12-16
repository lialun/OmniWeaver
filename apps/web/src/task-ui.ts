import type { StoredItem } from '@omniweaver/collector-engine/contracts';
import { taskModelSettings } from './task-model-settings';
import { workflowInputs, workflowOutputs } from './workflow-projection';
import type { WorkflowSummary } from './workflow-map';
import {
  taskTrigger,
  calendarDateLabel,
  type CalendarSchedule,
} from './task-trigger';
import { FlowCanvas, type FlowNode, type FlowEdge } from './flow-canvas';
import { openTables } from './table-ui';
import { createClientId } from './client-id';
import {
  taskValue,
  taskEvidence,
  taskMetrics,
  taskField,
} from './task-presentation';
import { activeLanguage } from './i18n';
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const esc = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
function parseRecentWindow(value: string) {
  const seconds = value.trim() ? Number(value) * 60 : undefined;
  if (
    seconds !== undefined &&
    (!Number.isInteger(seconds) || seconds < 60 || seconds > 604800)
  )
    throw new Error(
      tr(
        '近期优先窗口须为 1–10080 分钟，精确到整秒。',
        'Use a recent window from 1 to 10080 minutes, in whole seconds.',
      ),
    );
  return seconds;
}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const nodeContractFields = [
  'description',
  'inputSchema',
  'outputSchema',
  'bindings',
  'when',
  'join',
  'forEach',
  'tables',
  'createTables',
  'httpAuthConnectionIds',
  'browserSourceIds',
  'browserFrameOrigins',
  'tools',
  'mcp',
  'timeoutSeconds',
  'maxCalls',
  'outputFields',
];
interface Node {
  id: string;
  name: string;
  description: string;
  outputFields?: string[];
  inputSchema?: unknown;
  outputSchema?: unknown;
  bindings?: Record<string, unknown>;
  when?: { nodeId: string; path?: string; equals: unknown };
  join?: 'all' | 'any';
  forEach?: { source: unknown; maxItems: number; onError: string };
  tables?: Array<{ id: string; access: string }>;
  createTables?: boolean;
  browserSourceIds?: string[];
  httpAuthConnectionIds?: string[];
  browserFrameOrigins?: string[];
  code?: string;
  modelCall?: {prompt:string;includeInput?:boolean;useTools?:boolean;[key:string]:unknown};
  dependsOn: string[];
  tools: string[];
  mcp: Array<{ connectionId: string; bindingId?: string; tools: string[] }>;
  timeoutSeconds: number;
  maxCalls?: number;
}
interface Definition {
  name: string;
  description: string;
  nodes: Node[];
  enabled: boolean;
  intervalSeconds: number;
  retryMinutes?:number[];
  timeoutSeconds: number;
  input: unknown;
  datasets?: Array<{
    name: string;
    title: string;
    description: string;
    columns: Array<{
      field: string;
      label: string;
      valueLabels?: Record<string, string>;
    }>;
  }>;
  inputSchema?: unknown;
  onSchedule?: CalendarSchedule;
  dataFlow?: WorkflowSummary['dataFlow'];
  onTable?: {
    tableId: string;
    where?: Record<string, unknown>;
    operations: string[];
    batchSize: number;
    select?: string[];
    recentWindowSeconds?: number;
  };
  onSourceFailure?: {sourceIds:string[]};
  onCollection?: {
    committedSince?: string;
    prioritySourceIds?: string[];
    recentWindowSeconds?: number;
    onlyNew?: boolean;
    sourceIds: string[];
    contentKinds: string[];
    batchSize: number;
  };
}
interface Task {
  id: string;
  revision: number;
  definition: Definition;
  nextRunAt: string;
}
interface Step {
  nodeId: string;
  status: string;
  input: unknown;
  output: unknown;
  errorCode: string | null;
  errorMessage?: string | null;
  skipReason?: string;
  iterations?: Array<{
    index: number;
    status: string;
    input: unknown;
    output: unknown;
    errorCode: string | null;
    errorMessage?: string;
  }>;
  startedAt: string | null;
  finishedAt: string | null;
  events: Array<{
    name: string;
    status: string;
    startedAt?: string;
    finishedAt?: string | null;
  }>;
}
interface Run {
  retryOfRunId?: string;
  retryAttempt?: number;
  retryLimit?:number;
  retryAt?: string | null;
  itemFailures?: number;
  id: string;
  revision: number;
  definition: Definition;
  steps: Step[];
  status: string;
  errorCode: string | null;
  startedAt: string;
  finishedAt?: string | null;
  trigger?: string;
  input?: unknown;
  collectionEvent?: unknown;
  tableEvent?: unknown;
  scheduleEvent?: { scheduledAt: string; timeZone: string } | null;
}
type RunSummary = Pick<
  Run,
  | 'id'
  | 'revision'
  | 'status'
  | 'errorCode'
  | 'startedAt'
  | 'finishedAt'
  | 'trigger'
  | 'itemFailures'
  | 'retryOfRunId'
  | 'retryLimit'
  | 'retryAttempt'
  | 'retryAt'
>;
interface Result {
  id: string;
  nodeId?: string;
  title: string;
  content: unknown;
}
export interface TaskContext {
  taskId: string;
  revision: number;
  runId?: string;
  nodeId?: string;
  action: string;
}
export interface TaskCardOptions {
  prompt: (text?: string) => void;
  context: (value: TaskContext) => void;
  markdown: (text: string) => string;
  open?: (taskId: string) => void;
  updated?: () => void;
  relations?: (taskId: string) => void;
}
async function api<T>(
  path: string,
  method = 'GET',
  input?: unknown,
): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-omniweaver-ui': '1' },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  const v = await r.json().catch(() => ({
    error: tr(
      '服务暂时不可用，请稍后重试',
      'Service unavailable; try again shortly',
    ),
  }));
  if (!r.ok)
    throw Object.assign(new Error(v.message ?? v.error ?? `HTTP ${r.status}`), {
      code: typeof v.error === 'string' ? v.error : undefined,
      status: r.status,
    });
  return v as T;
}
const status = (s: string) =>
  ({
    pending: tr('等待', 'Pending'),
    running: tr('运行中', 'Running'),
    succeeded: tr('已完成', 'Succeeded'),
    failed: tr('失败', 'Failed'),
    cancelled: tr('已取消', 'Cancelled'),
    interrupted: tr('已中断', 'Interrupted'),
    skipped: tr('未执行', 'Skipped'),
  })[s] ?? s;
const runStatus = (r: RunSummary) =>
  r.retryAt
    ? tr('等待自动重试', 'Waiting for automatic retry')
    : r.trigger === 'retry' && r.status === 'running'
      ? tr(
          `自动重试中（${r.retryAttempt ?? 1}/${r.retryLimit??2}）`,
          `Automatic retry (${r.retryAttempt ?? 1}/${r.retryLimit??2})`,
        )
      : r.status === 'succeeded' && r.itemFailures
        ? tr(
            `已完成（${r.itemFailures} 条失败）`,
            `Completed (${r.itemFailures} item errors)`,
          )
        : status(r.status);
const jsonText = (v: unknown) =>
  v === null || v === undefined
    ? '—'
    : typeof v === 'string'
      ? v
      : JSON.stringify(v, null, 2);

/** Cards are derived only from named, structured platform tool results. */
export function taskCardPlaceholders(parts: ReadonlyArray<unknown>, resultView: (name:unknown)=>string|undefined) {
  const refs = new Map<string, string>();
  for (const raw of parts) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw as {
      type: string;
      toolName?: string;
      state?: string;
      input?: { name?: string };
      output?: unknown;
    };
    const name =
      p.type === 'dynamic-tool'
        ? p.toolName
        : p.type?.startsWith('tool-')
          ? p.type.slice(5)
          : '';
    const actual = name === 'platform_tool_call' ? p.input?.name : name;
    if (
      (resultView(actual)!=='workflow' && !['tasks_get', 'tasks_run', 'task_runs_get'].includes(actual ?? '')) ||
      p.state !== 'output-available'
    )
      continue;
    let out = p.output;
    if (typeof out === 'string') {
      try {
        out = JSON.parse(out);
      } catch {
        continue;
      }
    }
    if (!out || typeof out !== 'object') continue;
    const value = out as { taskId?: string; runId?: string };
    if (uuid.test(value.taskId ?? ''))
      refs.set(
        value.taskId!,
        uuid.test(value.runId ?? '')
          ? value.runId!
          : (refs.get(value.taskId!) ?? ''),
      );
  }
  return [...refs]
    .map(
      ([id, runId]) =>
        `<section class="task-card-host" data-task-id="${esc(id)}" data-task-run="${esc(runId)}"></section>`,
    )
    .join('');
}
export function preserveTaskCards(
  previous: HTMLElement,
  replacement: HTMLElement,
) {
  const active = document.activeElement;
  const focusedControl =
    active instanceof HTMLElement &&
    previous.contains(active) &&
    active.closest('.task-card-host')
      ? active
      : undefined;
  for (const host of previous.querySelectorAll<HTMLElement>(
    '.task-card-host',
  )) {
    const next = [
      ...replacement.querySelectorAll<HTMLElement>('.task-card-host'),
    ].find((n) => n.dataset.taskId === host.dataset.taskId);
    if (next) {
      host.dataset.taskRun = next.dataset.taskRun;
      next.replaceWith(host);
    }
  }
  // Reparenting into the detached replacement blurs the retained control.
  // Restore focus after the caller attaches that replacement to the document.
  return () => {
    if (focusedControl?.isConnected)
      focusedControl.focus({ preventScroll: true });
  };
}
const instances = new WeakMap<HTMLElement, TaskCard>();
export function mountTaskCards(scope: ParentNode, options: TaskCardOptions) {
  for (const host of scope.querySelectorAll<HTMLElement>('.task-card-host')) {
    let instance = instances.get(host);
    if (!instance) {
      instance = new TaskCard(host, options);
      instances.set(host, instance);
    }
    instance.sync();
  }
}
class TaskCard {
  host: HTMLElement;
  options: TaskCardOptions;
  task?: Task;
  run?: Run;
  runs: RunSummary[] = [];
  results: Result[] = [];
  latestRun?: Run;
  collectionBacklog?: {
    count: number;
    hasMore: boolean;
    oldestAt: string | null;
  };
  tableBacklog?: TaskCard['collectionBacklog'];
  private nodeModelPanels = new Map<string, HTMLElement>();
  selected = '@trigger';
  runId = '';
  requestedRun = '';
  busy = false;
  private savingEditor = false;
  private inspectorStacked?: boolean;
  private inspectorViewport = '';
  private inspectorAnchor?: {
    node: HTMLElement;
    offset: number;
    height: number;
    key: string;
    focus?: HTMLElement;
  };
  private readonly sourceHelpId = 'task-source-help-' + createClientId();
  private invalidEditorField?:
    HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  private refreshing?: Promise<void>;
  private readFailed = false;
  private runSelection = 0;
  dirty = false;
  timer?: ReturnType<typeof setTimeout>;
  editingKey = '';
  editorRevision = 0;
  graphKey = '';
  canvas?: FlowCanvas;
  routesLoading = false;
  routesLoaded = false;
  routeTables?: Array<{ id: string; title: string; publisherTaskId?: string }>;
  routeTasks?: WorkflowSummary[];
  requestId?: string;
  requestTarget = '';
  page = 'flow';
  inspectorTab = 'overview';
  dataOffset = 0;
  dataNext: number | null = null;
  dataLoaded = false;
  datasetKey = '';
  sources: Array<{ id: string; name: string }> = [];
  sourcesLoading = false;
  sourcesLoaded = false;
  sourcesError = false;
  constructor(host: HTMLElement, options: TaskCardOptions) {
    this.host = host;
    this.options = options;
    host.innerHTML = `<div class="task-card task-card-v2">
      <header class="task-card-heading"><div><span class="task-kicker">${tr('动态加工任务', 'PROCESSING TASK')}</span><h3 data-task-title>${tr('加载任务…', 'Loading task…')}</h3><p data-task-description></p><span data-task-meta></span></div><div class="task-heading-actions">${options.relations ? '' : `<button type="button" class="text-button" data-action="workspace">${tr('在任务管理中打开', 'Open in Tasks')}</button>`}<button type="button" class="text-button" data-action="refresh">${tr('刷新', 'Refresh')}</button></div></header>
      <div class="task-error" role="status" data-task-error></div><div data-task-banner></div>
      <div data-task-content hidden><div class="task-toolbar task-primary-actions"><button type="button" class="button primary" data-action="run" disabled>${tr('运行当前版本', 'Run current version')}</button><button type="button" class="button secondary" data-action="cancel" hidden>${tr('取消运行', 'Cancel run')}</button><button type="button" class="text-button" data-action="ask">${tr('提出工作流调整需求', 'Request a workflow change')}</button></div>
      <nav class="task-view-tabs" aria-label="${tr('任务视图', 'Task views')}">${[
        ['flow', tr('工作流程', 'Workflow')],
        ['history', tr('运行记录', 'Run history')],
      ]
        .map(
          ([id, label]) =>
            `<button type="button" data-task-page="${id}" aria-pressed="${id === 'flow'}">${label}</button>`,
        )
        .join('')}</nav>
      <section data-task-page-panel="flow"><header class="task-run-heading" data-run-heading hidden><button type="button" class="text-button" data-task-page="history">${tr('‹ 返回运行记录', '‹ Back to run history')}</button><strong data-task-state></strong></header>
      <div class="task-flow-destinations" data-flow-destinations><div><h4>${tr('输出去向', 'Output destinations')}</h4><div data-flow-destination-summary></div></div><button type="button" class="text-button" data-task-page="data" data-declared-datasets hidden>${tr('查看已保存内容', 'View saved content')} →</button></div>
      <div class="task-flow-layout"><div class="task-flow-canvas"><div class="task-flow-caption"><strong>${tr('触发 → 处理 → 输出', 'Trigger → Process → Output')}</strong><span data-task-flow-count></span>${options.relations ? `<button type="button" class="text-button" data-action="relations">${tr('查看全局关系', 'Global connections')} ↗</button>` : ''}</div><div class="task-graph" data-task-graph></div></div>
      <aside class="task-node-detail" data-task-detail aria-label="${tr('步骤详情', 'Step details')}"><div class="task-inspector-heading"><div><span class="task-kicker" data-task-step-kicker></span><h4 data-task-node-heading></h4></div><button type="button" class="text-button" data-action="close-detail" aria-label="${tr('关闭步骤详情', 'Close step details')}">×</button></div>
      <nav class="task-inspector-tabs" aria-label="${tr('步骤详情视图', 'Step detail views')}">${[
        ['evidence', tr('输入与输出', 'Input & output')],
        ['overview', tr('概览', 'Overview')],
        ['input', tr('输入', 'Input')],
        ['output', tr('输出', 'Output')],
        ['trace', tr('调用记录', 'Activity')],
        ['code', tr('代码与设置', 'Code & settings')],
      ]
        .map(
          ([id, label]) =>
            `<button type="button" data-inspector-tab="${id}" aria-pressed="${id === 'overview'}">${label}</button>`,
        )
        .join('')}</nav>
      <div class="task-draft" data-task-draft hidden><span role="status">${tr('有未保存的更改', 'Unsaved changes')}</span><button type="button" class="text-button" data-action="discard">${tr('放弃更改', 'Discard changes')}</button></div><div class="task-inspector-body"><section data-inspector-panel="overview"><div data-task-overview></div><div data-task-trigger-settings></div><details class="task-step-model"><summary>${tr('步骤模型设置', 'Step model settings')}</summary><div data-node-model-settings></div></details></section><section class="task-evidence-section" data-inspector-panel="input" hidden><h5>${tr('本步输入', 'Step input')}</h5><div data-task-input></div></section><section class="task-evidence-section" data-inspector-panel="output" hidden><h5>${tr('本步输出', 'Step output')}</h5><div data-task-output></div></section><section data-inspector-panel="trace" hidden><div data-task-trace></div></section><section data-inspector-panel="code" hidden><div data-task-editor></div></section></div>
      </aside></div><details class="task-flow-connections"><summary>${tr('输入与发布连接', 'Input and publishing connections')}</summary><div class="task-lineage" data-task-lineage></div><button type="button" class="text-button task-legacy-data" data-task-page="data" data-legacy-datasets>${tr('查看过去保存的结果集', 'View previously saved datasets')} →</button></details><details class="task-results" data-run-saved-results hidden><summary>${tr('本次保存的全部结果', 'All results saved in this run')}</summary><div data-task-results></div></details></section>
      <section data-task-page-panel="history" class="task-history-panel" hidden><div data-task-run-list></div></section>
      <section data-task-page-panel="data" class="task-data-panel" hidden><button type="button" class="text-button task-data-back" data-task-page="flow">${tr('‹ 返回工作流程', '‹ Back to workflow')}</button><div class="task-section-heading"><div><h4>${tr('已保存内容', 'Saved content')}</h4><p data-task-data-description>${tr('这里汇总工作流写入结果集的内容，可从每条内容回到生成它的运行。', 'Browse content written to datasets and trace each record to the run that produced it.')}</p></div></div><div class="task-data-controls"><label>${tr('结果集', 'Result set')}<select data-task-dataset-select aria-label="${tr('结果集', 'Result set')}" hidden></select><input data-task-dataset aria-label="${tr('数据集', 'Dataset')}" placeholder="${tr('所有数据集', 'All datasets')}" maxlength="64"></label><label class="task-data-search-label">${tr('搜索', 'Search')}<input type="search" data-task-data-query aria-label="${tr('搜索加工数据', 'Search task data')}" placeholder="${tr('搜索标题或正文', 'Search title or full text')}" maxlength="300"></label><button type="button" class="button secondary" data-action="data-search">${tr('查询', 'Search')}</button></div><p class="task-muted" data-task-data-info role="status"></p><div data-task-data role="region" tabindex="0" aria-label="${tr('已保存内容列表', 'Saved records')}"></div><button type="button" class="text-button" data-action="data-next" hidden>${tr('下一页', 'Next page')}</button></section>
    </div></div>`;
    host.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
      if (!b) return;
      if (b.dataset.taskPage) {
        void this.navigatePage(b.dataset.taskPage);
        return;
      }
      if (b.dataset.inspectorTab) {
        this.inspectorTab = b.dataset.inspectorTab;
        this.renderInspectorTabs();
        this.q<HTMLButtonElement>(
          `.task-inspector-tabs [data-inspector-tab="${this.inspectorTab}"]`,
        ).focus();
        this.rememberInspectorPosition();
        return;
      }
      if (b.dataset.runItem) {
        void this.loadRunItem(b);
        return;
      }
      if (b.dataset.openRun || b.dataset.dataRun) {
        void this.openRun(b.dataset.openRun ?? b.dataset.dataRun!);
        return;
      }
      if (b.dataset.routeTable) {
        void openTables(b.dataset.routeTable);
        return;
      }
      if (b.dataset.routeTask) {
        this.options.open?.(b.dataset.routeTask);
        return;
      }
      if (b.dataset.action === 'relations') {
        this.options.relations?.(this.task!.id);
        return;
      }
      if (b.dataset.action === 'route-refresh') {
        this.routesLoaded = false;
        void this.loadRoutes();
        return;
      }
      const selection = b.dataset.trigger ? '@trigger' : b.dataset.node;
      if (selection && !b.closest('.react-flow')) {
        if (this.savingEditor) return;
        if (this.dirty && selection !== this.selected) {
          this.unsaved();
          return;
        }
        if (selection !== this.selected) {
          this.selected = selection;
          this.inspectorTab = this.run ? 'evidence' : 'overview';
          this.editingKey = '';
        }
        this.render();
        this.emit();
        this.openStepInspector();
        return;
      }
      if (b.dataset.action === 'workspace') {
        this.options.open?.(this.host.dataset.taskId!);
        return;
      }
      if (b.matches('[data-source-retry]')) {
        void this.loadSources();
        return;
      }
      if (b.dataset.action) void this.action(b.dataset.action);
    });
    host.addEventListener('input', (e) => {
      const field = e.target;
      if (
        field instanceof HTMLInputElement &&
        field.matches('[data-source-query]')
      ) {
        this.filterSourceChoices(
          field.closest<HTMLElement>('[data-source-picker]')!,
        );
        return;
      }
      if (
        field instanceof HTMLInputElement ||
        field instanceof HTMLTextAreaElement ||
        field instanceof HTMLSelectElement
      )
        field.setCustomValidity('');
      if (
        (e.target as HTMLElement).closest(
          '[data-task-editor], [data-task-trigger-settings]',
        )
      )
        this.setDirty(true);
    });
    host.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement;
      if (target.matches('[data-trigger-mode], [data-calendar-frequency]'))
        this.triggerSections();
      if (target.matches('[data-collection-order]'))
        this.collectionOrderSections();
      if (target.matches('[data-source-query]')) return;
      if (target.closest('[data-source-picker]')) {
        this.filterSourceChoices(
          target.closest<HTMLElement>('[data-source-picker]')!,
        );
        if (target.closest('[data-source-picker="scope"]'))
          this.filterSourceChoices(this.q('[data-source-picker="priority"]'));
      }
      if (target.closest('[data-task-trigger-settings]')) this.setDirty(true);
      if (target.matches('[data-task-dataset-select]'))
        void this.searchData(false);
    });
    const revealFocusedInspector = () => {
      const focused = document.activeElement;
      // Keep the pre-resize anchor even if zoom arrives before the next frame.
      this.rememberInspectorPosition();
      requestAnimationFrame(() => {
        if (
          focused instanceof HTMLElement &&
          document.activeElement === focused &&
          this.q('[data-task-detail]')?.contains(focused) &&
          focused.checkVisibility()
        ) {
          const { owner, top, bottom } = this.inspectorScrollArea();
          const rect = focused.getBoundingClientRect();
          if (rect.height <= bottom - top) {
            if (rect.bottom > bottom)
              owner.scrollTop += rect.bottom - bottom + 8;
            else if (rect.top < top) owner.scrollTop += rect.top - top - 8;
          }
        }
        this.rememberInspectorPosition();
      });
    };
    host.addEventListener('focusin', revealFocusedInspector);
    host.addEventListener('keyup', revealFocusedInspector);
    host.addEventListener('keydown', (e) => {
      const source = e.target;
      if (
        source instanceof HTMLInputElement &&
        source.matches('[data-source-choice]') &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        this.moveSourceFocus(source, e.key)
      ) {
        e.preventDefault();
        return;
      }
      if (
        e.key === 'Escape' &&
        this.q('[data-task-detail]').classList.contains('is-open')
      )
        void this.action('close-detail');
      if (
        e.key === 'Enter' &&
        (e.target as HTMLElement).matches('[data-task-data-query]')
      ) {
        e.preventDefault();
        void this.searchData(false);
      }
    });
  }
  q<T extends HTMLElement = HTMLElement>(s: string) {
    return this.host.querySelector<T>(s)!;
  }
  set(s: string, html: string) {
    const el = this.q(s);
    if (el.dataset.renderKey !== html) {
      el.innerHTML = html;
      el.dataset.renderKey = html;
    }
  }
  error(text: string, focus = false) {
    this.readFailed = false;
    const target = this.q('[data-task-error]');
    const messages: Record<string, string> = {
      TASK_REVISION_CONFLICT: tr(
        '工作流已在其他位置更新。你的更改已保留；可先复制需要保留的内容，再放弃更改以载入最新版本。',
        'This workflow changed elsewhere. Your edits are retained. Copy anything you need, then discard changes to load the latest version.',
      ),
      TASK_NOT_FOUND: this.task
        ? tr(
            '这个工作流暂时不可用。已有编辑仍保留，请复制需要保留的内容后重试。',
            'This workflow is unavailable. Existing edits are retained; copy anything you need before retrying.',
          )
        : tr(
            '暂时无法读取这个工作流。请刷新重试，或切换到其他工作流。',
            'This workflow could not be loaded. Refresh to retry, or choose another workflow.',
          ),
      TASK_BUSY: tr(
        '工作流正在执行操作，请稍后重试。',
        'The workflow is busy. Try again shortly.',
      ),
    };
    target.textContent = messages[text] ?? text;
    if (messages[text]) {
      const detail = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = tr('错误代码', 'Error code');
      const code = document.createElement('code');
      code.textContent = text;
      detail.append(summary, code);
      target.append(detail);
    }
    if (text && focus && target.checkVisibility()) {
      target.tabIndex = -1;
      target.scrollIntoView({ block: 'nearest' });
      target.focus({ preventScroll: true });
    }
  }
  private invalidEditor(selector: string, message: string): never {
    const field = this.q<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >(selector);
    this.invalidEditorField = field;
    field.setCustomValidity(message);
    throw new Error(message);
  }
  private editorJson(selector: string, label: string): unknown {
    try {
      return JSON.parse(
        this.q<HTMLInputElement | HTMLTextAreaElement>(selector).value,
      );
    } catch {
      return this.invalidEditor(
        selector,
        tr(`${label}须为有效的 JSON。`, `${label} must contain valid JSON.`),
      );
    }
  }
  private editorRecentWindow(selector: string) {
    try {
      return parseRecentWindow(this.q<HTMLInputElement>(selector).value);
    } catch (error) {
      return this.invalidEditor(
        selector,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  private focusInvalidEditor() {
    const field = this.invalidEditorField;
    if (!field?.isConnected || !this.host.checkVisibility()) return;
    this.inspectorTab = field.closest('[data-task-editor]')
      ? 'code'
      : 'overview';
    this.renderInspectorTabs();
    for (
      let parent = field.parentElement;
      parent && parent !== this.host;
      parent = parent.parentElement
    )
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    this.openStepInspector();
    field.scrollIntoView({ block: 'nearest' });
    field.focus({ preventScroll: true });
    field.reportValidity();
  }
  setDirty(value: boolean) {
    this.dirty = value;
    this.q('[data-task-draft]').hidden = !value;
  }
  unsaved() {
    this.error(
      tr(
        '请先保存更改，或在编辑区选择“放弃更改”。刷新工作流数据会保留草稿。',
        'Save your changes or choose Discard changes in the editor. Refreshing workflow data keeps your draft.',
      ),
    );
    this.inspectorTab = this.selected === '@trigger' ? 'overview' : 'code';
    this.renderInspectorTabs();
    this.openStepInspector();
  }
  hasUnsavedChanges() {
    return this.dirty || this.savingEditor ||
      [...this.nodeModelPanels.values()].some(panel => panel.hasAttribute('data-model-edited'));
  }
  context(): TaskContext | undefined {
    if (!this.task) return;
    return {
      taskId: this.task.id,
      revision: this.task.revision,
      ...(this.run ? { runId: this.run.id } : {}),
      action: 'adjust-workflow',
    };
  }
  emit() {
    const context = this.context();
    if (context) this.options.context(context);
  }
  sync() {
    if (this.task && !this.canvas) this.render();
    const requested = this.host.dataset.taskRun ?? '';
    if (requested !== this.requestedRun) {
      this.requestedRun = requested;
      void this.openRun(requested);
      return;
    }
    if (!this.task && !this.busy) void this.refresh();
    else if (!this.timer && !this.busy) this.poll();
  }
  poll() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.host.isConnected && !document.hidden && !this.busy)
        void this.refresh();
      else if (this.host.isConnected) this.poll();
      else {
        this.canvas?.destroy();
        this.canvas = undefined;
        this.graphKey = '';
        this.inspectorAnchor = undefined;
      }
    }, 2500);
  }
  refresh() {
    if (this.refreshing) return this.refreshing;
    if (this.busy) return;
    this.refreshing = this.readTask().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }
  private async readTask() {
    this.busy = true;
    if (!this.task)
      this.q('[data-task-title]').textContent = tr(
        '加载任务…',
        'Loading task…',
      );
    try {
      const v = await api<{
        task: Task;
        runs: RunSummary[];
        collectionBacklog?: TaskCard['collectionBacklog'];
        tableBacklog?: TaskCard['tableBacklog'];
      }>(`/tasks/${this.host.dataset.taskId}`);
      this.runs = v.runs;
      this.collectionBacklog = v.collectionBacklog;
      this.tableBacklog = v.tableBacklog;
      if (
        this.runId &&
        (this.run?.id !== this.runId ||
          this.run.status === 'running' ||
          this.runs.some(
            (r) => r.id === this.runId && r.retryAt !== this.run?.retryAt,
          ))
      ) {
        const r = await api<{ run: Run; results: Result[] }>(
          `/task-runs/${this.runId}`,
        );
        if (r.run.id === this.runId) {
          this.run = r.run;
          this.results = r.results;
        }
      } else if (!this.runId) {
        this.run = undefined;
        this.results = [];
      }
      const latest = this.runs[0];
      if (
        !latest ||
        !['failed', 'cancelled', 'interrupted'].includes(latest.status)
      )
        this.latestRun = undefined;
      if (
        latest &&
        ['failed', 'cancelled', 'interrupted'].includes(latest.status) &&
        (this.latestRun?.id !== latest.id ||
          this.latestRun.status === 'running' ||
          this.latestRun.retryAt !== latest.retryAt)
      )
        this.latestRun =
          this.run?.id === latest.id
            ? this.run
            : (await api<{ run: Run }>(`/task-runs/${latest.id}`)).run;
      this.task = v.task;
      if (this.readFailed) this.error('');
      this.render();
      if (!this.routesLoaded && !this.routesLoading) void this.loadRoutes();
      this.options.updated?.();
    } catch (e) {
      if (!this.task)
        this.q('[data-task-title]').textContent = tr(
          '工作流暂不可用',
          'Workflow unavailable',
        );
      this.error(e instanceof Error ? e.message : String(e));
      this.readFailed = true;
    } finally {
      this.busy = false;
      if (this.host.isConnected) this.poll();
    }
  }
  definition() {
    return this.run?.definition ?? this.task!.definition;
  }
  async openRun(id: string) {
    const request = ++this.runSelection;
    await this.refreshing;
    if (request !== this.runSelection || this.busy) return;
    if (this.dirty) {
      this.unsaved();
      return;
    }
    this.error('');
    this.runId = id;
    this.run = undefined;
    this.results = [];
    this.editingKey = '';
    await this.refresh();
    if (request !== this.runSelection || this.runId !== id) return;
    const loaded = this.run as Run | undefined;
    if (id && !loaded) return;
    if (loaded)
      this.selected =
        loaded.steps.find(
          (s) => s.status === 'failed' || s.status === 'interrupted',
        )?.nodeId ??
        loaded.steps.findLast(
          (s) =>
            s.status === 'succeeded' ||
            s.status === 'running' ||
            s.input != null ||
            s.output != null,
        )?.nodeId ??
        '@trigger';
    this.inspectorTab = loaded ? 'evidence' : 'overview';
    await this.showPage(loaded ? 'run' : 'flow');
    this.render();
    this.emit();
    if (loaded) {
      this.openStepInspector();
      this.canvas?.focus(this.selected, true);
      this.q('[data-inspector-tab="evidence"]').focus({ preventScroll: true });
    }
  }
  async navigatePage(page: string) {
    if (this.savingEditor) return;
    const previousRun = this.runId;
    const previousPage = this.page;
    this.runSelection++;
    if (this.runId) {
      this.runId = '';
      this.run = undefined;
      this.results = [];
      this.inspectorTab = 'overview';
      this.editingKey = '';
      this.q('[data-task-detail]').classList.remove('is-open');
      this.render();
      this.emit();
    }
    await this.showPage(page);
    if (page === 'history' && previousRun) {
      Array.from(
        this.host.querySelectorAll<HTMLButtonElement>(
          '[data-task-run-list] [data-open-run]',
        ),
      )
        .find((button) => button.dataset.openRun === previousRun)
        ?.focus();
    }
    if (page === 'flow' && previousPage === 'data')
      this.q(
        this.task?.definition.datasets?.length
          ? '[data-declared-datasets]'
          : '[data-legacy-datasets]',
      ).focus();
  }
  async showPage(page: string) {
    this.page = page;
    this.q('.task-card').dataset.taskView = page;
    const readingRun = page === 'run';
    const panel = readingRun ? 'flow' : page;
    for (const el of this.host.querySelectorAll<HTMLElement>(
      '[data-task-page-panel]',
    ))
      el.hidden = el.dataset.taskPagePanel !== panel;
    const tab = readingRun ? 'history' : page === 'data' ? 'flow' : page;
    for (const button of this.host.querySelectorAll<HTMLButtonElement>(
      '.task-view-tabs [data-task-page]',
    ))
      button.setAttribute(
        'aria-pressed',
        String(button.dataset.taskPage === tab),
      );
    this.q('[data-run-heading]').hidden = !readingRun;
    this.q('[data-flow-destinations]').hidden = page !== 'flow';
    this.q<HTMLElement>('.task-flow-connections').hidden = readingRun;
    this.q('[data-action="run"]').hidden = page !== 'flow';
    this.q('[data-action="ask"]').hidden = page !== 'flow' && !readingRun;
    this.q('[data-task-banner]').hidden = page !== 'flow' && !readingRun;
    if (page === 'data') await this.searchData(false);
  }
  render() {
    if (!this.host.isConnected) return;
    if (!this.task) return;
    this.q('[data-task-content]').hidden = false;
    const task = this.task,
      d = this.definition();
    this.q('[data-task-title]').textContent = d.name;
    this.q('[data-task-description]').textContent = d.description;
    this.q('[data-task-description]').title = d.description;
    this.q('[data-task-meta]').textContent = this.runId
      ? ''
      : `${tr('版本', 'Revision')} ${task.revision} · ${d.nodes.length} ${tr('个处理步骤', 'processing steps')} · ${task.definition.enabled ? (task.definition.onSourceFailure ? tr('采集失败后运行','Run after collection failure') : task.definition.onTable ? tr('数据表变化后运行', 'Run after table changes') : task.definition.onCollection ? tr('采集后自动运行', 'Run after collection') : tr('定时已开启', 'Schedule on')) : task.definition.onSourceFailure || task.definition.onCollection || task.definition.onTable ? tr('自动运行已停用', 'Automatic processing off') : tr('手动运行', 'Manual')}${this.runs[0] ? ' · ' + tr('最近 ', 'Latest ') + runStatus(this.runs[0]) : ''}`;
    this.q<HTMLButtonElement>('[data-action="run"]').disabled = this.runs.some(
      (r) => r.status === 'running',
    );
    const pendingRetry = (this.run ?? this.latestRun)?.retryAt;
    this.q('[data-action="cancel"]').hidden =
      !pendingRetry && !this.runs.some((r) => r.status === 'running');
    this.q('[data-action="cancel"]').textContent =
      !this.runs.some((r) => r.status === 'running') && pendingRetry
        ? tr('取消自动重试', 'Cancel automatic retry')
        : tr('取消运行', 'Cancel run');
    const latest = this.runs[0];
    const shown = this.run ?? this.latestRun;
    const unsuccessful =
      shown && ['failed', 'cancelled', 'interrupted'].includes(shown.status);
    const failed = unsuccessful
      ? shown.steps.find(
          (s) => s.status === 'failed' || s.status === 'interrupted',
        )
      : undefined;
    const failedName = shown?.definition.nodes.find(
      (n) => n.id === failed?.nodeId,
    )?.name;
    let followup: RunSummary | undefined;
    if (shown) {
      let parent = shown.id;
      for (let count = 0; count < this.runs.length; count++) {
        const child = this.runs.find((r) => r.retryOfRunId === parent);
        if (!child) break;
        followup = child;
        parent = child.id;
      }
    }
    const retryPlan = shown?.retryAt
      ? task.definition.enabled
        ? tr('平台将在 ', 'Automatic retry at ') +
          new Date(shown.retryAt).toLocaleString() +
          tr(' 自动重试，无需手动操作。', '. No action needed.')
        : tr(
            '自动运行已关闭；重新开启后继续补跑。',
            'Automatic runs are off. Retries resume when enabled.',
          )
      : followup
        ? tr('后续重试：', 'Later retry: ') + runStatus(followup)
        : '';
    this.set(
      '[data-task-banner]',
      unsuccessful
        ? `<div class="task-status-banner is-error"><div><strong>${esc(runStatus(shown))}${failedName ? ` · ${esc(failedName)}` : ''}</strong>${failed?.errorMessage ? `<p>${esc(failed.errorMessage)}</p>` : ''}${retryPlan ? `<p data-auto-retry>${esc(retryPlan)}</p>` : ''}<p>${task.definition.enabled ? tr('后续内容继续自动处理。', 'Later content continues automatically.') : tr('自动运行已关闭。', 'Automatic runs are off.')}</p><small>${tr('重跑使用当前配置和该次输入，已保存结果不会回滚。', 'Retry uses current settings and this run’s input. Saved results are not rolled back.')}</small></div>${followup ? `<button type="button" class="button secondary" data-open-run="${esc(followup.id)}">${tr('查看重试记录', 'View retry')}</button>` : shown.retryAt ? '' : `<button type="button" class="button secondary" data-action="retry" ${this.runs.some((r) => r.status === 'running') ? 'disabled' : ''}>${tr('重跑这次输入', 'Retry this input')}</button>`}</div>`
        : latest
          ? `<div class="task-status-banner"><div><strong>${tr('最近运行', 'Latest run')} · ${esc(runStatus(latest))}</strong><span>${esc(new Date(latest.startedAt).toLocaleString())}</span></div><button type="button" class="text-button" data-open-run="${esc(latest.id)}">${tr('查看运行结果', 'View run')} →</button></div>`
          : '',
    );
    const activeRun = this.run;
    this.q('[data-task-state]').textContent = activeRun
      ? `${new Date(activeRun.startedAt).toLocaleString()} · ${runStatus(activeRun)} · ${tr('当时版本', 'Revision at run time')} ${activeRun.revision}`
      : this.runId
        ? tr('正在读取本次运行…', 'Loading this run…')
        : '';
    this.q('[data-task-flow-count]').textContent =
      `${d.nodes.length} ${tr('个步骤 · 点击检查输入输出', 'steps · select to inspect inputs and outputs')}`;
    if (
      this.selected !== '@trigger' &&
      !d.nodes.some((n) => n.id === this.selected)
    )
      this.selected = '@trigger';
    this.graph(d);
    this.renderRoutes(d);
    this.detail();
    this.renderHistory();
    this.renderDatasets();
  }
  triggerText(d: Definition) {
    const trigger = taskTrigger(
      d,
      d.onTable
        ? this.routeTables?.find((table) => table.id === d.onTable!.tableId)
            ?.title
        : undefined,
    );
    return d.enabled
      ? trigger
      : {
          ...trigger,
          title: tr('手动触发', 'Manual trigger'),
          detail: trigger.automation,
        };
  }
  graph(d: Definition) {
    const trigger = this.triggerText(d),
      g = this.q('[data-task-graph]');
    const key = JSON.stringify([
      d.onCollection,
      d.onTable,
      d.onSchedule,
      d.enabled,
      d.intervalSeconds,
      d.nodes.map((n) => [
        n.id,
        n.name,
        n.description,
        n.dependsOn,
        n.when,
        n.forEach,
        n.join,
        n.outputFields,
        n.outputSchema,
      ]),
      trigger,
    ]);
    const nodes: FlowNode[] = [
      {
        id: '@trigger',
        label: trigger.title,
        kind: 'start',
        width: 192,
        height: 82,
        html: `<span class="flow-start-label"><strong>${esc(trigger.title)}</strong><small>${esc(trigger.detail)}</small></span><span class="flow-start-dot" aria-hidden="true"></span>`,
      },
    ];
    const edges: FlowEdge[] = [];
    for (const [i, n] of d.nodes.entries()) {
      const fields =
        n.outputFields ??
        Object.keys(
          (
            n.outputSchema as
              { properties?: Record<string, unknown> } | undefined
          )?.properties ?? {},
        );
      const step = this.run?.steps.find((step) => step.nodeId === n.id);
      const stepStatus = step
        ? status(step.status) +
          (step.skipReason ? ' · ' + step.skipReason : '') +
          (step.iterations
            ? ' · ' +
              step.iterations.filter((item) => item.status === 'succeeded')
                .length +
              '/' +
              step.iterations.length +
              tr(' 条成功', ' items succeeded')
            : '')
        : tr('待运行', 'Ready');
      nodes.push({
        id: n.id,
        label: n.name,
        kind: 'step',
        status: step?.status ?? 'definition',
        height: n.when || n.forEach || n.dependsOn.length > 1 ? 176 : 140,
        html: `<span class="task-node-number">${String(i + 1).padStart(2, '0')}</span><div><strong>${esc(n.name)}</strong><p title="${esc(n.description || tr('用途说明尚未填写', 'Purpose description not provided'))}">${esc(n.description?.trim() || tr('用途说明尚未填写，点击查看配置', 'Purpose description missing; select to inspect configuration'))}</p><small data-node-status title="${esc(stepStatus)}">${esc(stepStatus)}</small><span class="flow-node-output">${tr('输出', 'Out')} · ${esc(fields.length ? fields.slice(0, 3).join(' · ') : tr('步骤返回值', 'Return value'))}</span>${
          n.when || n.forEach || n.dependsOn.length > 1
            ? `<span class="flow-step-rules">${[
                n.when ? tr('条件执行', 'Conditional') : '',
                n.forEach ? tr('逐条处理', 'For each') : '',
                n.dependsOn.length > 1
                  ? n.join === 'any'
                    ? tr('任一依赖成功', 'Any dependency succeeds')
                    : tr('全部依赖成功', 'All dependencies succeed')
                  : '',
              ]
                .filter(Boolean)
                .map((rule) => `<em>${rule}</em>`)
                .join('')}</span>`
            : ''
        }</div>`,
      });
      for (const parent of n.dependsOn.length ? n.dependsOn : ['@trigger']) {
        const entry = parent === '@trigger';
        const source = d.nodes.find((p) => p.id === parent);
        const label =
          n.when?.nodeId === parent
            ? `${n.when.path ?? ''} = ${JSON.stringify(n.when.equals)}`
            : source?.outputFields?.slice(0, 2).join(' · ') ||
              tr(
                entry ? '触发输入' : '步骤输出',
                entry ? 'Trigger input' : 'Step output',
              );
        edges.push({
          from: parent,
          to: n.id,
          label,
          details: [
            {
              label: tr('依赖', 'Dependency'),
              value: (source?.name ?? trigger.title) + ' → ' + n.name,
            },
            ...(n.when
              ? [
                  {
                    label: tr('执行条件', 'Condition'),
                    value:
                      (d.nodes.find((node) => node.id === n.when!.nodeId)
                        ?.name ?? n.when.nodeId) +
                      ' · ' +
                      (n.when.path || tr('完整输出', 'Entire output')) +
                      ' = ' +
                      JSON.stringify(n.when.equals),
                  },
                ]
              : []),
            ...(n.dependsOn.length > 1
              ? [
                  {
                    label: tr('汇合规则', 'Join'),
                    value:
                      n.join === 'any'
                        ? tr('任一依赖成功', 'Any dependency succeeds')
                        : tr('全部依赖成功', 'All dependencies succeed'),
                  },
                ]
              : []),
            {
              label: tr('执行顺序', 'Execution order'),
              value: tr(
                '按依赖顺序逐个执行；分叉不表示并行',
                'Steps run sequentially by dependency; branches do not imply parallel execution',
              ),
            },
          ],
          active: this.run?.steps.some(
            (s) => s.nodeId === n.id && s.status === 'running',
          ),
        });
      }
      if (!d.nodes.some((next) => next.dependsOn.includes(n.id))) {
        const id = '@output:' + n.id;
        nodes.push({
          id,
          label: tr('最终输出', 'Final output') + ' · ' + n.name,
          kind: 'end',
          width: 248,
          height: 112,
          html: `<span class="flow-final-dot" aria-hidden="true"></span><div><small>${tr('最终输出', 'FINAL OUTPUT')}</small><strong>${esc(n.name)}${tr('的输出', ' output')}</strong><span>${esc(fields.join(' · ') || tr('返回值保存在运行记录', 'Return values are kept in run history'))}</span></div>`,
        });
        edges.push({ from: n.id, to: id, label: tr('返回结果', 'Returns') });
      }
    }
    if (key !== this.graphKey) {
      this.canvas?.destroy();
      this.canvas = new FlowCanvas(g, nodes, edges, {
        label: tr('任务流程图', 'Task graph'),
        labelsOnDemand: true,
        resize: () => this.keepInspectorVisible(),
        scroll: () => this.rememberInspectorPosition(),
        select: (id) => {
          if (this.savingEditor) return;
          if (!id.startsWith('@output:')) {
            if (this.dirty && id !== this.selected) {
              this.unsaved();
              return;
            }
            this.selected = id;
            this.inspectorTab = this.run ? 'evidence' : 'overview';
            this.editingKey = '';
            this.render();
            this.emit();
            this.openStepInspector();
            this.canvas?.focus(this.selected, true);
            return;
          }
          if (this.dirty) {
            this.unsaved();
            return;
          }
          this.selected = id.slice(8);
          this.inspectorTab = 'output';
          this.render();
          this.openStepInspector();
          this.canvas?.focus('@output:' + this.selected, true);
          this.emit();
        },
        controls: {
          zoomIn: tr('放大流程图', 'Zoom in'),
          zoomOut: tr('缩小流程图', 'Zoom out'),
          fit: tr('适应画布', 'Fit'),
          actual: tr('原始比例', '100%'),
        },
      });
      g.querySelector('.flow-viewport')!.classList.add('task-graph-scroll');
      this.graphKey = key;
    } else {
      this.canvas?.updateNodes(nodes);
      this.canvas?.updateEdges(edges);
    }
    this.canvas?.focus(this.selected);
  }

  async loadRoutes() {
    this.routesLoading = true;
    const results = await Promise.allSettled([
      api<{ items: NonNullable<TaskCard['routeTables']> }>('/tables'),
      api<{ items: NonNullable<TaskCard['routeTasks']> }>('/tasks'),
    ]);
    this.routeTables =
      results[0].status === 'fulfilled' && Array.isArray(results[0].value.items)
        ? results[0].value.items
        : undefined;
    this.routeTasks =
      results[1].status === 'fulfilled' && Array.isArray(results[1].value.items)
        ? results[1].value.items
        : undefined;
    this.routesLoaded = true;
    this.routesLoading = false;
    if (this.host.isConnected && this.task) this.render();
  }
  renderRoutes(d: Definition) {
    const tableName = (id: string) =>
      this.routeTables?.find((t) => t.id === id)?.title ?? id;
    const openTable = (id: string) =>
      `<button type="button" class="text-button" data-route-table="${esc(id)}">${esc(tableName(id))} ↗</button>`;
    const outputIds = workflowOutputs(
      { id: this.task!.id, dataFlow: d.dataFlow },
      this.routeTables ?? [],
    );
    const outputs = outputIds.map(
      (id) =>
        this.routeTables?.find((table) => table.id === id) ?? { id, title: id },
    );
    const inputs = workflowInputs(d);
    const upstream = (this.routeTasks ?? []).filter(
      (task) =>
        task.id !== this.task!.id &&
        workflowOutputs(task, this.routeTables ?? []).some((id) =>
          inputs.includes(id),
        ),
    );
    const taskLink = (id: string) =>
      `<button type="button" class="text-button" data-route-task="${esc(id)}">${esc(this.routeTasks?.find((t) => t.id === id)?.name ?? id)} →</button>`;
    const destinations = outputs.map((table) => ({
      table,
      consumers: (this.routeTasks ?? []).filter(
        (task) =>
          task.id !== this.task!.id && workflowInputs(task).includes(table.id),
      ),
    }));
    this.set(
      '[data-flow-destination-summary]',
      [
        d.dataFlow?.outputDescription
          ? `<p>${esc(d.dataFlow.outputDescription)}</p>`
          : '',
        ...outputs.map((table) => openTable(table.id)),
        (d.datasets?.length ?? 0) > 3
          ? `<details class="task-output-datasets"><summary>${tr(`${d.datasets!.length} 个结果集`, `${d.datasets!.length} datasets`)}</summary><ul>${d.datasets!.map((dataset) => `<li>${esc(dataset.title || dataset.name)}</li>`).join('')}</ul></details>`
          : (d.datasets ?? [])
              .map(
                (dataset) =>
                  `<span>${esc(dataset.title || dataset.name)} · ${tr('结果集', 'Dataset')}</span>`,
              )
              .join(''),
      ].join('') ||
        `<span class="task-muted">${
          !this.routesLoaded
            ? tr('正在读取保存去向…', 'Loading output destinations…')
            : this.routeTables
              ? tr(
                  '流程未声明保存位置。单次返回值在运行记录里查看。',
                  'No destination is declared. See run history for returned values.',
                )
              : tr(
                  '暂时无法读取保存去向。',
                  'Output destinations are unavailable.',
                )
        }</span>`,
    );
    this.set(
      '[data-task-lineage]',
      `<div><span>${tr('触发输入', 'TRIGGER INPUT')}</span><strong>${esc(this.triggerText(d).title)}</strong>${d.dataFlow?.inputDescription ? `<small>${esc(d.dataFlow.inputDescription)}</small>` : ''}${inputs.map((id) => openTable(id)).join(' ')}${d.dataFlow?.datasetInputs?.length ? `<small>${tr('输入结果集', 'Input datasets')}: ${d.dataFlow.datasetInputs.map((source) => `${esc(source.title ?? source.dataset)} · ${taskLink(source.taskId)}`).join(' / ')}</small>` : ''}${upstream.length ? `<small>${tr('上游工作流', 'Upstream workflows')} ${upstream.map((task) => taskLink(task.id)).join(' ')}</small>` : ''}</div><b aria-hidden="true">→</b><div><span>${this.run ? tr('当前发布连接（非历史写入证据）', 'CURRENT CONNECTIONS, NOT HISTORICAL WRITES') : tr('发布与去向', 'PUBLISHING & DESTINATIONS')}</span>${d.dataFlow?.outputDescription ? `<small>${esc(d.dataFlow.outputDescription)}</small>` : ''}${!this.routesLoaded ? `<small>${tr('正在读取输出连接…', 'Loading output connections…')}</small>` : !this.routeTables ? `<small>${tr('输出连接暂未加载', 'Output connections unavailable')} <button type="button" class="text-button" data-action="route-refresh">${tr('重试', 'Retry')}</button></small>` : outputs.length ? `<div class="task-route-outputs">${destinations.map(({ table, consumers }) => `<span>${openTable(table.id)}${consumers.length ? `<small>${consumers.map((consumer) => `<span>${esc(consumer.onTable?.tableId === table.id ? tr('变化触发', 'On change') : tr('读取数据', 'Reads data'))} ${taskLink(consumer.id)}</span>`).join(' ')}</small>` : ''}</span>`).join('')}</div>${!this.routeTasks ? `<small>${tr('下游订阅未加载', 'Downstream subscriptions unavailable')}</small>` : ''}` : `<small>${d.dataFlow?.outputDescription ? '' : tr('无声明的输出表；步骤返回值见输出节点，其他写入由保存的代码决定。', 'No declared output table. See return values in output nodes; other writes depend on saved code.')}</small>`}${
        this.routeTasks
          ?.filter(
            (task) =>
              task.id !== this.task!.id &&
              task.dataFlow?.datasetInputs?.some(
                (source) => source.taskId === this.task!.id,
              ),
          )
          .map(
            (task) =>
              `<small>${tr('结果集读取方', 'Dataset consumer')}: ${taskLink(task.id)}</small>`,
          )
          .join('') ?? ''
      }${d.datasets?.length ? `<small>${tr('持久结果集', 'Saved datasets')}: ${esc(d.datasets.map((set) => set.title || set.name).join(' · '))}</small>` : ''}</div>`,
    );
  }

  renderInspectorTabs() {
    const trigger = this.selected === '@trigger';
    const evidence = this.inspectorTab === 'evidence' && Boolean(this.run);
    for (const b of this.host.querySelectorAll<HTMLButtonElement>(
      '[data-inspector-tab]',
    )) {
      const tab = b.dataset.inspectorTab;
      b.hidden = tab === 'evidence' ? !this.run : trigger && tab !== 'overview';
      b.setAttribute(
        'aria-pressed',
        String(b.dataset.inspectorTab === this.inspectorTab),
      );
    }
    for (const p of this.host.querySelectorAll<HTMLElement>(
      '[data-inspector-panel]',
    ))
      p.hidden =
        p.dataset.inspectorPanel !== this.inspectorTab &&
        !(
          evidence &&
          (p.dataset.inspectorPanel === 'input' ||
            (!trigger && p.dataset.inspectorPanel === 'output'))
        );
    this.q('[data-task-editor]').hidden = trigger;
    this.q('[data-task-trigger-settings]').hidden = !trigger;
  }
  detail() {
    if (!this.task) return;
    const d = this.definition();
    const isTrigger = this.selected === '@trigger';
    const modelHost = this.q('[data-node-model-settings]');
    modelHost.closest('details')!.hidden = isTrigger;
    if (!isTrigger && this.run) {
      this.set(
        '[data-node-model-settings]',
        `<p class="task-muted">${tr('当前查看的是历史运行。调整模型不会改变历史结果。', 'This is a historical run. Model settings do not change past results.')}</p><button type="button" class="button secondary" data-edit-current-model>${tr('切到当前配置，设置节点模型', 'Configure this node in the current workflow')}</button>`,
      );
      modelHost.querySelector<HTMLButtonElement>(
        '[data-edit-current-model]',
      )!.onclick = () => {
        void this.openRun('');
      };
    }
    if (
      !isTrigger &&
      !this.run &&
      d.nodes.some((node) => node.id === this.selected)
    ) {
      const key = `${this.task.id}:${this.selected}`;
      let panel = this.nodeModelPanels.get(key);
      if (!panel) {
        panel = taskModelSettings(this.task.id, this.selected);
        this.nodeModelPanels.set(key, panel);
      }
      if (modelHost.firstElementChild !== panel) {
        delete modelHost.dataset.renderKey;
        modelHost.replaceChildren(panel);
      }
    }
    const node = d.nodes.find((n) => n.id === this.selected);
    this.q('[data-task-detail]').hidden = !isTrigger && !node;
    if (!isTrigger && !node) return;
    this.q('[data-task-step-kicker]').textContent = isTrigger
      ? tr('流程起点', 'TRIGGER')
      : tr('处理步骤', 'PROCESSING STEP');
    this.q('[data-task-node-heading]').textContent = isTrigger
      ? this.triggerText(d).title
      : node!.name;
    if (isTrigger) {
      if (this.run) {
        this.set(
          '[data-task-input]',
          this.renderRunInput(
            {
              input: this.run.input,
              event: this.run.collectionEvent,
              tableEvent: this.run.tableEvent,
              scheduleEvent: this.run.scheduleEvent,
            },
            d,
          ),
        );
      } else this.inspectorTab = 'overview';
      this.triggerDetail(d);
      this.renderInspectorTabs();
      return;
    }
    const n = node!,
      s = this.run?.steps.find((s) => s.nodeId === n.id),
      metrics = taskMetrics(s?.output);
    this.set(
      '[data-task-overview]',
      `<p class="task-step-description">${esc(n.description || (n.modelCall?tr('直接调用模型，等待期间不占用工作流执行器。','Calls a model without holding a workflow executor while waiting.'):tr('此步骤执行任务中保存的动态代码。', 'This step runs the task’s saved dynamic code.')))}</p><div class="task-step-status" data-status="${esc(s?.status ?? 'definition')}">${esc(s ? status(s.status) : tr('当前配置', 'Current settings'))}${s ? `<span>${this.duration(s.startedAt, s.finishedAt)}</span>` : ''}</div>${s?.errorCode ? `<div class="task-step-error"><strong>${esc(s.errorMessage ?? tr('该步骤未完成，后续步骤没有执行。', 'This step did not complete; its successors were not run.'))}</strong><small>${esc(s.errorCode)}</small><button type="button" class="text-button" data-inspector-tab="input">${tr('检查输入', 'Inspect input')} →</button></div>` : ''}${s?.skipReason ? `<p class="task-muted">${esc(s.skipReason)}</p>` : ''}${n.when ? `<p class="task-muted">${tr('执行条件', 'Condition')}: ${esc(n.when.nodeId)}.${esc(n.when.path ?? '')} = ${esc(JSON.stringify(n.when.equals))}</p>` : ''}${n.forEach ? `<p class="task-muted">${tr('逐条处理', 'For each')} · ${tr('上限', 'Limit')} ${n.forEach.maxItems} · ${n.forEach.onError === 'continue' ? tr('记录单条失败并继续', 'Continue after item errors') : tr('失败即停止', 'Stop on error')}</p>` : ''}${n.tables?.length ? `<details><summary>${tr('数据表权限', 'Table grants')}</summary>${taskValue(n.tables)}</details>` : ''}<h5>${tr('输入来自', 'Input from')}</h5><div class="task-chips">${n.dependsOn.length ? n.dependsOn.map((id) => `<span>${esc(d.nodes.find((p) => p.id === id)?.name ?? id)}</span>`).join('') : `<span>${tr('触发器与任务输入', 'Trigger and task input')}</span>`}</div>${metrics.length ? `<h5>${tr('本次处理', 'This run')}</h5><div class="task-metrics">${metrics.map(([k, v]) => `<div><strong>${v}</strong><span>${esc(k)}</span></div>`).join('')}</div>` : ''}<p class="task-muted">${this.run ? tr('输入、输出和调用记录对应所选的这次运行。', 'Input, output and activity belong to the selected run.') : tr('选择运行记录后，可在这里查看真实输入、输出和处理数量。', 'Choose a run to see its actual input, output and counts.')}</p><div class="task-inspector-links"><button type="button" class="text-button" data-inspector-tab="output">${tr('查看输出', 'View output')} →</button><button type="button" class="text-button" data-inspector-tab="code">${tr('查看代码与设置', 'Code & settings')} →</button></div>`,
    );
    const key = `${this.runId}:${this.task.revision}:${n.id}`;
    if (key !== this.editingKey && !this.dirty && !this.savingEditor) {
      this.q('[data-task-editor]').innerHTML =
        `<p class="task-muted">${this.run ? tr('这是当时运行的配置快照。切换到当前配置后可以修改。', 'This is the saved run configuration. Switch to current settings to edit.') : n.modelCall ? (n.modelCall.includeInput ? tr('模型会同时收到这条指令和步骤输入。', 'The model receives these instructions and the step input.') : tr('只向模型发送这条指令，不附加步骤输入。', 'Only these instructions are sent to the model.')) : tr('代码、依赖和能力共同决定实际执行行为。', 'Code, dependencies and grants define the execution.')}</p><label>${tr('步骤名称', 'Step name')}<input data-edit-name required value="${esc(n.name)}" ${this.run ? 'readonly' : ''}></label><label>${tr('依赖步骤 ID（逗号分隔）', 'Dependency IDs (comma separated)')}<input data-edit-deps value="${esc(n.dependsOn.join(', '))}" ${this.run ? 'readonly' : ''}></label><label>${n.modelCall?tr('模型指令','Model instructions'):tr('执行代码', 'Code')}<textarea class="task-code" data-edit-code required spellcheck="false" aria-label="${n.modelCall?tr('模型指令','Model instructions'):tr('执行代码', 'Code')}" ${this.run ? 'readonly' : ''}>${esc(n.modelCall?n.modelCall.prompt:(n.code??''))}</textarea></label><details><summary>${tr('输入输出、分流与资源配置', 'Contracts, routing & resources')}</summary><textarea class="task-code" data-edit-contract aria-label="${tr('步骤协议配置', 'Step contract')}" ${this.run ? 'readonly' : ''}>${esc(JSON.stringify(Object.fromEntries(nodeContractFields.filter((k) => Object.hasOwn(n, k)).map((k) => [k, (n as unknown as Record<string, unknown>)[k]])), null, 2))}</textarea></details><details><summary>${tr('允许的能力', 'Allowed capabilities')}</summary><p>${tr('平台工具', 'Platform tools')}: ${esc(n.tools.join(', ') || '—')}</p><p>MCP: ${esc(n.mcp.map((c) => c.tools.join(', ')).join('; ') || '—')}</p></details>${this.run ? `<button type="button" class="button secondary" data-action="current">${tr('编辑当前版本', 'Edit current version')}</button>` : `<button type="button" class="button secondary" data-action="save-node">${tr('保存步骤', 'Save step')}</button>`}`;
      this.editingKey = key;
      this.editorRevision = this.task.revision;
    }
    this.set(
      '[data-task-input]',
      this.renderRunInput(s?.input, d, Boolean(s?.iterations)),
    );
    this.set('[data-task-output]', this.renderRunOutput(n, s));
    this.set(
      '[data-task-trace]',
      s?.events.length
        ? `<ol class="task-activity">${s.events
            .slice()
            .reverse()
            .map(
              (e) =>
                `<li data-status="${esc(e.status)}"><div><strong>${esc(e.name)}</strong><span>${esc(status(e.status))}</span></div><small>${e.startedAt ? esc(new Date(e.startedAt).toLocaleTimeString()) : ''}${e.startedAt ? ` · ${this.duration(e.startedAt, e.finishedAt ?? null)}` : ''}</small></li>`,
            )
            .join('')}</ol>`
        : `<p class="task-empty-hint">${tr('此步骤暂时没有能力调用记录。', 'No capability calls recorded for this step.')}</p>`,
    );
    this.renderInspectorTabs();
  }
  private evidenceSection(title: string, value: unknown, fields?: string[]) {
    return `<section class="task-evidence-group"><h6>${esc(title)}</h6>${taskEvidence(value, fields)}</section>`;
  }
  private renderRunInput(
    input: unknown,
    definition: Definition,
    perItem = false,
  ) {
    const empty = this.run
      ? tr(
          '这次运行没有保存此步骤的输入。',
          'No input was recorded for this step in this run.',
        )
      : tr('运行后显示实际输入。', 'Actual input appears after a run.');
    if (input == null) return `<p class="task-empty-hint">${empty}</p>`;
    const raw = `<details class="task-raw"><summary>${tr('完整原始输入', 'Complete raw input')}</summary><pre>${esc(jsonText(input))}</pre></details>`;
    const value = taskField(input, 'input');
    const runInput = taskField(input, 'runInput');
    const parents = taskField(input, 'steps');
    const collection = taskField(input, 'event');
    const table = taskField(input, 'tableEvent');
    const schedule = taskField(input, 'scheduleEvent');
    const entries =
      parents && typeof parents === 'object' ? Object.entries(parents) : [];
    const groups = [
      perItem
        ? `<p class="task-muted">${tr('展开「逐条处理」可查看每条记录的输入和输出。', 'Per-item processing shows the recorded input and output for each item.')}</p>`
        : '',
      value != null
        ? this.evidenceSection(tr('传入参数', 'Arguments'), value)
        : '',
      runInput != null
        ? this.evidenceSection(
            tr('原始运行参数', 'Original run arguments'),
            runInput,
          )
        : '',
      ...entries.map(([id, payload]) => {
        const parent = definition.nodes.find((node) => node.id === id);
        return this.evidenceSection(
          `${tr('上游', 'Upstream')} · ${parent?.name ?? id}`,
          payload,
          parent?.outputFields,
        );
      }),
      table != null
        ? this.evidenceSection(
            tr('触发本次运行的表记录', 'Table changes that triggered this run'),
            taskField(table, 'changes') ?? table,
          )
        : '',
      collection != null ? this.renderRunCollection(collection) : '',
      schedule != null
        ? this.evidenceSection(
            tr('本次计划时间', 'Time scheduled for this run'),
            schedule,
          )
        : '',
    ].join('');
    const contextKeys = [
      'input',
      'steps',
      'event',
      'tableEvent',
      'scheduleEvent',
    ];
    const hasContext =
      typeof input === 'object' &&
      contextKeys.some((key) => Object.hasOwn(input, key));
    return (
      (groups ||
        (hasContext
          ? `<p class="task-empty-hint">${tr('本次没有传入参数或上游数据。', 'No arguments or upstream data were passed.')}</p>`
          : taskEvidence(input))) + raw
    );
  }
  private renderRunCollection(event: unknown) {
    const changes = taskField(event, 'changes');
    const heading = tr(
      '触发本次运行的采集条目',
      'Collected items that triggered this run',
    );
    if (!Array.isArray(changes) || !changes.length)
      return this.evidenceSection(heading, changes ?? event);
    const rows = changes
      .map((change: unknown, index) => {
        const id = taskField(change, 'itemId');
        const hash = taskField(change, 'contentHash');
        if (
          typeof id !== 'string' ||
          !/^[0-9a-f-]{36}$/i.test(id) ||
          typeof hash !== 'string' ||
          !/^[0-9a-f]{64}$/i.test(hash)
        )
          return `<li>${taskEvidence(change)}</li>`;
        return `<li><button type="button" class="text-button" aria-expanded="false" data-run-item="${esc(id)}" data-run-item-hash="${esc(hash)}">${tr(`查看第 ${index + 1} 条采集内容`, `View collected item ${index + 1}`)}</button><div data-run-item-preview></div></li>`;
      })
      .join('');
    return `<section class="task-evidence-group"><h6>${heading} · ${changes.length}</h6><p class="task-muted">${tr('按运行记录中的版本核对采集内容。', 'Collected content is checked against the version recorded in this run.')}</p><ul class="task-run-items">${rows}</ul></section>`;
  }
  private async loadRunItem(button: HTMLButtonElement) {
    const target = button.parentElement!.querySelector<HTMLElement>(
      '[data-run-item-preview]',
    )!;
    if (target.dataset.loaded) {
      target.hidden = !target.hidden;
      button.setAttribute('aria-expanded', String(!target.hidden));
      return;
    }
    button.disabled = true;
    button.setAttribute('aria-expanded', 'true');
    target.textContent = tr(
      '正在核对条目版本…',
      'Checking the collected version…',
    );
    try {
      const item = await api<StoredItem>(
        `/items/${encodeURIComponent(button.dataset.runItem!)}`,
      );
      if (!target.isConnected) return;
      if (item.contentHash !== button.dataset.runItemHash) {
        target.textContent = tr(
          '该条目已更新，当前版本与本次运行记录不一致。',
          'This item was updated and no longer matches the version recorded in this run.',
        );
      } else {
        const content = {
          ...(item.title ? { [tr('标题', 'Title')]: item.title } : {}),
          ...(item.author ? { [tr('作者', 'Author')]: item.author } : {}),
          ...(item.content
            ? { [tr('正文', 'Body')]: item.content }
            : item.contentHtml
              ? { [tr('正文 HTML', 'Body HTML')]: item.contentHtml }
              : {}),
          ...(item.summary ? { [tr('摘要', 'Abstract')]: item.summary } : {}),
          ...(item.contentKind === 'record' && item.extra
            ? { [tr('记录数据', 'Record data')]: item.extra }
            : {}),
        };
        target.innerHTML = Object.keys(content).length
          ? taskEvidence(content)
          : `<p class="task-muted">${tr('此版本没有保存可查看的正文或记录数据。', 'This version has no recorded body or record data to display.')}</p>`;
      }
      target.dataset.loaded = 'true';
    } catch {
      target.textContent = tr(
        '暂时无法读取这个历史条目，可点击重试。',
        'This historical item could not be loaded. Select it again to retry.',
      );
    } finally {
      button.disabled = false;
    }
  }
  private renderRunOutput(
    node: Definition['nodes'][number],
    step: Step | undefined,
  ) {
    const empty = this.run
      ? tr(
          '这次运行没有保存此步骤的返回值。',
          'No return value was recorded for this step in this run.',
        )
      : tr('运行后显示实际输出。', 'Actual output appears after a run.');
    const results = this.results.filter((result) => result.nodeId === node.id);
    const saved = results.length
      ? `<section class="task-evidence-group"><h6>${tr('本步保存的结果', 'Results saved by this step')}</h6>${results.map((result) => `<article class="task-evidence-result"><strong>${esc(result.title)}</strong>${typeof result.content === 'string' ? `<div class="chat-markdown">${this.options.markdown(result.content)}</div>` : taskEvidence(result.content)}</article>`).join('')}</section>`
      : '';
    const failure = step?.errorMessage ?? step?.errorCode ?? step?.skipReason;
    const warning = failure
      ? `<p class="task-step-error">${esc(failure)}</p>`
      : '';
    if (step?.iterations?.length) {
      const first =
        step.iterations.find((item) => item.status === 'failed') ??
        step.iterations[0];
      return (
        warning +
        `<h6>${tr('逐条处理', 'Per-item processing')} · ${step.iterations.length}</h6>` +
        step.iterations
          .map(
            (item) =>
              `<details class="task-iteration" data-status="${esc(item.status)}" ${item === first || item.status === 'failed' ? 'open' : ''}><summary>${tr('第', 'Item ')}${item.index + 1}${tr('条', '')} · ${esc(status(item.status))}</summary>${item.errorCode ? `<p class="task-step-error">${esc(item.errorMessage ?? item.errorCode)}</p>` : ''}${this.evidenceSection(tr('输入', 'Input'), item.input)}${this.evidenceSection(tr('输出', 'Output'), item.output, node.outputFields)}</details>`,
          )
          .join('') +
        saved +
        this.rawRunOutput(step.output)
      );
    }
    const output =
      step?.output != null || step?.status === 'succeeded'
        ? taskEvidence(step.output, node.outputFields) +
          this.rawRunOutput(step.output)
        : `<p class="task-empty-hint">${empty}</p>`;
    return warning + saved + output;
  }
  private rawRunOutput(output: unknown) {
    return `<details class="task-raw"><summary>${tr('完整原始输出', 'Complete raw output')}</summary><pre>${esc(JSON.stringify(output, null, 2) ?? '—')}</pre></details>`;
  }
  duration(start: string | null | undefined, end: string | null | undefined) {
    if (!start) return '—';
    const seconds = Math.max(
      0,
      ((end ? new Date(end) : new Date()).getTime() -
        new Date(start).getTime()) /
        1000,
    );
    return seconds < 60
      ? `${seconds.toFixed(1)}s`
      : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  }
  triggerDetail(d: Definition) {
    const title = this.triggerText(d);
    const backlog = this.run
      ? undefined
      : d.onTable
        ? this.tableBacklog
        : this.collectionBacklog;
    const calendarPlan = this.run?.scheduleEvent
      ? `<p>${tr('本次计划时刻', 'Scheduled occurrence')}: ${esc(calendarDateLabel(this.run.scheduleEvent.scheduledAt, this.run.scheduleEvent.timeZone))} · ${esc(this.run.scheduleEvent.timeZone)}</p>`
      : !this.run && d.enabled && d.onSchedule
        ? `<p>${tr('下次计划', 'Next scheduled time')}: ${esc(calendarDateLabel(this.task!.nextRunAt, d.onSchedule.timeZone))} · ${esc(d.onSchedule.timeZone)}</p>`
        : '';
    const waiting =
      (d.onCollection || d.onTable) && backlog
        ? `<p ${d.onTable ? 'data-table-backlog' : 'data-collection-backlog'}>${tr('等待处理', 'Waiting inputs')} · ${esc(backlog.count.toLocaleString())}${backlog.hasMore ? '+' : ''}${backlog.oldestAt ? ` · ${tr('最早', 'Oldest')} ${esc(new Date(backlog.oldestAt).toLocaleString())}` : ''}</p>`
        : '';
    this.set(
      '[data-task-overview]',
      `<p class="task-step-description">${!d.enabled ? tr('自动运行未启用；可按需点击“运行当前版本”。下方保留自动运行配置，开启后才会生效。', 'Automatic runs are off; Run current version remains available. The saved automatic configuration takes effect when enabled.') : d.onSourceFailure ? tr('指定来源采集失败时，用失败运行的标识和错误码启动此流程。','Run this flow with the failed collection ID and error code.') : d.onTable ? tr('该数据表提交写入或删除后，变化记录进入此流程。', 'Committed table writes or deletes enter this flow.') : d.onCollection ? (d.onCollection.onlyNew ? tr('新内容首次采集成功入库后触发。已入库内容的更新不会触发此任务。', 'First collection commits enter this task.') : tr('采集内容成功入库后，符合范围的新增或更新内容进入此流程。相同内容重复抓取不会重复触发。', 'New or updated matching content enters this flow after collection is committed. Unchanged content does not trigger a run.')) : d.onSchedule ? tr('到达日历计划时，使用保存的输入执行；出刊窗口由工作流计算。', 'Runs at the configured calendar time using saved input; the workflow defines its reporting window.') : d.enabled ? tr('到达配置的时间间隔后，使用任务默认输入运行。', 'Runs with the saved input at the configured interval.') : tr('自动运行未启用；需要时可点击“运行当前版本”。这是运行操作，不是单独的自动触发器。', 'Automatic runs are off. Run current version remains available as an action, not an automatic trigger.')}</p>${d.onCollection ? `<div class="task-trigger-scope"><strong>${esc(title.detail)}</strong><p>${esc(d.onCollection.contentKinds.includes('message') ? tr('包含即时消息', 'Includes IM messages') : tr('不接收即时消息（IM）', 'IM messages are excluded'))} · ${esc(d.onCollection.contentKinds.includes('record') ? tr('包含结构化记录', 'Includes records') : tr('不接收结构化记录', 'Structured records are excluded'))}</p></div>` : ''}${waiting}${calendarPlan}`,
    );
    const key = `trigger:${this.runId}:${this.task!.revision}`;
    if (key !== this.editingKey && !this.dirty && !this.savingEditor) {
      const mode = d.onSchedule
        ? 'calendar'
        : d.onTable
          ? 'table'
          : d.onSourceFailure ? 'failure' : d.onCollection
            ? 'collection'
            : 'interval';
      const order = d.onCollection?.recentWindowSeconds
        ? 'recent'
        : d.onCollection?.prioritySourceIds?.length
          ? 'source'
          : 'oldest';
      this.q('[data-task-trigger-settings]').innerHTML =
        `<fieldset ${this.run ? 'disabled' : ''}><label>${tr('自动触发类型', 'Automatic trigger')}<select data-trigger-mode><option value="collection" ${mode === 'collection' ? 'selected' : ''}>${tr('采集后触发', 'After collection')}</option><option value="failure" ${mode === 'failure' ? 'selected' : ''}>${tr('采集失败后触发', 'After a collection failure')}</option><option value="table" ${mode === 'table' ? 'selected' : ''}>${tr('数据表变化后触发', 'After table changes')}</option><option value="calendar" ${mode === 'calendar' ? 'selected' : ''}>${tr('固定日历时间（日 / 周 / 月）', 'Calendar time (day / week / month)')}</option><option value="interval" ${mode === 'interval' ? 'selected' : ''}>${tr('按时间间隔', 'Time interval')}</option></select></label><div data-trigger-mode-section="failure"><p class="task-muted">${tr('只接收启用后的新失败。输入包含数据源标识、运行标识与错误码，不含日志。','Only new failures after activation are delivered. Input contains the source ID, run ID and error code without logs.')}</p></div><div data-trigger-mode-section="collection"><h5>${tr('接收的内容类型', 'Accepted content')}</h5><div class="task-kind-options">${[
          ['document', tr('文档', 'Documents')],
          ['message', tr('即时消息（IM）', 'IM messages')],
          ['record', tr('结构化记录', 'Records')],
        ]
          .map(
            ([value, label]) =>
              `<label><input type="checkbox" data-trigger-kind value="${value}" ${(d.onCollection?.contentKinds ?? ['document']).includes(value) ? 'checked' : ''}><span>${label}</span></label>`,
          )
          .join(
            '',
          )} </div></div><div data-source-scope-controls>${this.sourcePicker('scope', d.onSourceFailure?.sourceIds ?? d.onCollection?.sourceIds ?? [])}<p class="task-muted" data-source-load-state role="status"></p><button type="button" class="text-button" data-source-retry hidden>${tr('重新读取来源', 'Retry source list')}</button></div><div data-trigger-mode-section="collection"><label>${tr('处理顺序', 'Processing order')}<select data-collection-order>${[
          ['oldest', tr('按入库顺序', 'Collection commit order')],
          ['recent', tr('近期内容优先', 'Recent content first')],
          ['source', tr('指定来源优先', 'Specific sources first')],
        ]
          .map(
            ([value, label]) =>
              `<option value="${value}" ${order === value ? 'selected' : ''}>${label}</option>`,
          )
          .join(
            '',
          )}</select></label><label data-collection-recent ${order === 'recent' ? '' : 'hidden'}>${tr('近期窗口（分钟）', 'Recent window (minutes)')}<input data-trigger-recent-minutes type="number" min="1" max="10080" step="any" ${order === 'recent' ? 'required' : ''} value="${d.onCollection?.recentWindowSeconds ? d.onCollection.recentWindowSeconds / 60 : ''}"><small>${tr('窗口内新增内容先于更新，各自最新采集的优先；每四批至少一批处理最早待办。', 'Prefer new items before updates, newest first within this window; serve the oldest backlog at least every fourth batch.')}</small></label>${this.sourcePicker('priority', d.onCollection?.prioritySourceIds ?? [])}<label>${tr('每批处理数量', 'Items per batch')}<input data-trigger-batch type="number" min="1" max="20" value="${d.onCollection?.batchSize ?? 3}"></label><label class="task-auto-toggle"><input type="checkbox" data-trigger-only-new ${d.onCollection?.onlyNew ? 'checked' : ''}><span>${tr('仅新增内容', 'New items only')}</span></label><label>${tr('最早入库时间（可选）', 'Earliest collection commit (optional)')}<input data-trigger-committed-since value="${esc(d.onCollection?.committedSince ?? '')}" placeholder="2026-01-01T00:00:00+08:00"><small>${tr('填写含时区的时间。更早入库的原始数据仍可手动回放。', 'Use a timestamp with a timezone. Older items remain available to replay.')}</small></label><p class="task-muted">${tr('扩展范围会保留待办；缩小或替换范围从保存时开始。关闭自动运行仍可手动运行，等待处理会保留。', 'Expanding the scope retains pending work; narrowing or replacing it starts at save time. With automatic runs off, manual runs remain available and pending events are retained.')}</p></div><div data-trigger-mode-section="table"><label>${tr('数据表标识', 'Table ID')}<input data-trigger-table-id required value="${esc(d.onTable?.tableId ?? '')}" placeholder="${tr('在“数据表”中查看标识', 'Find the ID in Data tables')}"></label><div class="task-kind-options">${['put', 'delete'].map((operation) => `<label><input type="checkbox" data-trigger-operation value="${operation}" ${(d.onTable?.operations ?? ['put', 'delete']).includes(operation) ? 'checked' : ''}>${operation === 'put' ? tr('写入或更新', 'Write or update') : tr('删除', 'Delete')}</label>`).join('')}</div><label>${tr('每批变化数', 'Changes per batch')}<input data-trigger-table-batch type="number" min="1" max="20" value="${d.onTable?.batchSize ?? 5}"></label><label>${tr('近期数据优先（分钟，可留空）', 'Prefer recent data (minutes, optional)')}<input data-trigger-table-recent-minutes type="number" min="1" max="10080" step="any" value="${d.onTable?.recentWindowSeconds ? d.onTable.recentWindowSeconds / 60 : ''}"><small>${tr('窗口内最新提交的变化优先；每四批至少一批处理最早待办。适用于处理最新状态的流程；需要严格顺序时请留空。', 'Prefer newest commits in this window; serve the oldest backlog at least every fourth batch. Use for latest-state workflows; leave blank for strict commit order.')}</small></label><p class="task-muted">${tr('新订阅从保存时开始；相同记录未变更时不会触发。', 'Changing the table or operations starts a new scope at save time; ordering edits preserve pending work. Unchanged rows emit no changes.')}</p></div><details><summary>${tr('业务输入输出声明', 'Business inputs & outputs')}</summary><p>${tr('声明用于关系图和流程说明；读写权限与触发方式仍单独校验。', 'Declarations describe the graph; access grants and triggers are validated separately.')}</p><label>${tr('输入表标识（逗号分隔）', 'Input table IDs (comma separated)')}<input data-flow-input-tables value="${esc(d.dataFlow?.inputs.join(', ') ?? '')}"></label><label>${tr('输出表标识（逗号分隔）', 'Output table IDs (comma separated)')}<input data-flow-output-tables value="${esc(d.dataFlow?.outputs.join(', ') ?? '')}"></label><label>${tr('引用工作流结果集（JSON，可留空）', 'Input workflow datasets (JSON, optional)')}<textarea data-flow-dataset-inputs>${esc(d.dataFlow?.datasetInputs?.length ? JSON.stringify(d.dataFlow.datasetInputs, null, 2) : '')}</textarea></label><label>${tr('输入说明', 'Input description')}<textarea data-flow-input-description maxlength="1000">${esc(d.dataFlow?.inputDescription ?? '')}</textarea></label><label>${tr('输出与最终去向说明', 'Output & destination description')}<textarea data-flow-output-description maxlength="1000">${esc(d.dataFlow?.outputDescription ?? '')}</textarea></label></details><details><summary>${tr('默认输入与参数结构', 'Default input & schema')}</summary><label>JSON<input data-trigger-input value="${esc(JSON.stringify(d.input))}"></label><label>JSON Schema<textarea class="task-code" data-trigger-input-schema ${this.run ? 'readonly' : ''}>${esc(d.inputSchema === undefined ? '' : JSON.stringify(d.inputSchema, null, 2))}</textarea></label></details><div data-trigger-mode-section="calendar"><label>${tr('计划周期', 'Frequency')}<select data-calendar-frequency><option value="daily" ${!d.onSchedule || d.onSchedule.frequency === 'daily' ? 'selected' : ''}>${tr('每天', 'Daily')}</option><option value="weekly" ${d.onSchedule?.frequency === 'weekly' ? 'selected' : ''}>${tr('每周', 'Weekly')}</option><option value="monthly" ${d.onSchedule?.frequency === 'monthly' ? 'selected' : ''}>${tr('每月', 'Monthly')}</option></select></label><label data-calendar-weekday-row>${tr('星期', 'Day of week')}<select data-calendar-weekday>${[1, 2, 3, 4, 5, 6, 7].map((day) => `<option value="${day}" ${(d.onSchedule?.weekday ?? 1) === day ? 'selected' : ''}>${tr('周' + ['一', '二', '三', '四', '五', '六', '日'][day - 1], ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][day - 1])}</option>`).join('')}</select></label><label data-calendar-day-row>${tr('每月几日', 'Day of month')}<input data-calendar-day type="number" min="1" max="31" step="1" value="${d.onSchedule?.day ?? 1}"></label><label>${tr('执行时间', 'Time')}<input data-calendar-time type="time" step="60" value="${esc(d.onSchedule?.time ?? '08:00')}"></label><label>${tr('时区', 'Time zone')}<input data-calendar-zone value="${esc(d.onSchedule?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)}" placeholder="Asia/Shanghai"></label><small>${tr('使用完整时区名称，例如 Asia/Shanghai、Europe/London 或 UTC。计划按此时区计算；业务统计窗口由工作流定义。不存在的月内日期跳过，夏令时缺失时刻顺延，重复时刻每天只执行一次。', 'Use an IANA zone such as Asia/Shanghai, Europe/London or UTC. The workflow defines its reporting window. Missing month dates are skipped; DST gaps shift forward and repeated times run once per day.')}</small><p class="task-muted">${tr('停机错过多个时刻时，仅补执行最近一期；手动运行不改变下一次计划时间。', 'After downtime, run only the latest missed occurrence. Manual runs do not shift the next calendar time.')}</p></div><div data-trigger-mode-section="interval"><label>${tr('运行间隔（分钟）', 'Interval (minutes)')}<input data-trigger-interval type="number" min="1" value="${d.intervalSeconds / 60}"></label></div><label>${tr('失败后重试间隔（分钟）','Retry delays after failure (minutes)')}<input data-retry-minutes value="${esc(d.retryMinutes?.join(', ')??'5, 25')}" placeholder="${tr('留空不自动重试','Blank disables retries')}"></label><p class="task-muted">${tr('最多两次，每次 5–1440 分钟，用逗号分隔。留空关闭自动重试。外部写入可能重复，请先核对。','Up to two delays of 5–1440 minutes, separated by commas. Leave blank to disable. Check for duplicate external writes.')}</p><label class="task-auto-toggle"><input type="checkbox" data-trigger-enabled ${d.enabled ? 'checked' : ''}><span>${tr('启用工作流自动触发', 'Enable automatic triggers for this workflow')}</span></label>${!this.run ? `<button type="button" class="button secondary" data-action="save-trigger">${tr('保存触发方式', 'Save trigger')}</button>` : ''}</fieldset>${this.run ? `<p class="task-muted">${tr('当前显示历史配置，编辑请切回当前版本。', 'Historical settings are read only. Switch to the current version to edit.')}</p><button type="button" class="text-button" data-action="current">${tr('编辑当前版本', 'Edit current version')}</button>` : ''}`;
      this.editingKey = key;
      this.editorRevision = this.task!.revision;
      this.triggerSections();
      this.renderSourceChoices();
    }
    if (
      (d.onCollection||d.onSourceFailure) &&
      !this.sourcesLoaded &&
      !this.sourcesLoading &&
      !this.sourcesError
    )
      void this.loadSources();
  }
  triggerSections() {
    const mode = this.q<HTMLSelectElement>('[data-trigger-mode]')?.value;
    for (const s of this.host.querySelectorAll<HTMLElement>(
      '[data-trigger-mode-section]',
    ))
      s.hidden = s.dataset.triggerModeSection !== mode;
    this.q('[data-source-scope-controls]').hidden=mode!=='collection' && mode!=='failure';
    const frequency = this.q<HTMLSelectElement>(
      '[data-calendar-frequency]',
    )?.value;
    const weekday = this.q<HTMLElement>('[data-calendar-weekday-row]'),
      monthDay = this.q<HTMLElement>('[data-calendar-day-row]');
    if (weekday) weekday.hidden = frequency !== 'weekly';
    if (monthDay) monthDay.hidden = frequency !== 'monthly';
    const e = this.q<HTMLInputElement>('[data-trigger-enabled]');
    if (e) {
      e.disabled = Boolean(this.run);
    }
    if (
      (mode === 'collection' || mode==='failure') &&
      !this.sourcesLoaded &&
      !this.sourcesLoading &&
      !this.sourcesError
    )
      void this.loadSources();
  }
  private collectionOrderSections() {
    const order = this.q<HTMLSelectElement>('[data-collection-order]');
    const recent = this.q<HTMLInputElement>('[data-trigger-recent-minutes]');
    recent.setCustomValidity('');
    recent.required = order.value === 'recent';
    this.q('[data-collection-recent]').hidden = order.value !== 'recent';
    this.filterSourceChoices(this.q('[data-source-picker="priority"]'));
  }
  private sourcePicker(kind: 'scope' | 'priority', ids: string[]) {
    const label =
      kind === 'scope'
        ? tr('选择数据源', 'Choose sources')
        : tr('优先处理的来源', 'Priority sources');
    return `<div class="task-source-picker" data-source-picker="${kind}">
      ${kind === 'scope' ? `<label>${tr('数据源范围', 'Source scope')}<select data-source-scope><option value="all" ${!ids.length ? 'selected' : ''}>${tr('全部数据源（含以后新增）', 'All sources, including future additions')}</option><option value="selected" ${ids.length ? 'selected' : ''}>${tr('指定数据源', 'Specific sources')}</option></select></label>` : `<p class="task-muted">${tr('仅可选择当前订阅范围内的来源。持续有待办时，其他来源可能延后。', 'Choose sources within the current collection scope. Continuous priority work can delay others.')}</p><p class="task-muted" data-source-scope-warning role="status" hidden></p>`}
      <div data-source-options>
        <label>${kind === 'scope' ? tr('搜索数据源', 'Search sources') : tr('搜索优先来源', 'Search priority sources')}<input type="search" data-source-query maxlength="200" placeholder="${tr('按名称查找', 'Find by name')}"></label>
        <p class="task-muted" data-source-count role="status"></p>
        <p class="task-muted" id="${this.sourceHelpId}-${kind}">${tr('上下键移动，空格选择，Tab 继续其他设置。', 'Use arrow keys to move, Space to select and Tab to continue.')}</p>
        <fieldset class="task-source-options" aria-label="${label}" aria-describedby="${this.sourceHelpId}-${kind}" data-source-list>${ids.map((id) => this.sourceOption(kind, id, undefined, true)).join('')}</fieldset>
        <p class="task-muted" data-source-empty hidden>${tr('没有匹配的来源，请更换搜索词。', 'No matching sources. Try another search.')}</p>
      </div></div>`;
  }
  private sourceOption(
    kind: string,
    id: string,
    name: string | undefined,
    selected: boolean,
  ) {
    const unavailable =
      this.sourcesLoaded && !this.sourcesLoading && !this.sourcesError;
    const fallback = unavailable
      ? tr('不可用来源', 'Unavailable source')
      : tr('已绑定来源（名称未读取）', 'Saved source (name unavailable)');
    return `<label data-source-row data-source-search="${esc(name ?? id)}"><input type="checkbox" tabindex="-1" data-source-choice="${kind}" value="${esc(id)}" ${selected ? 'checked' : ''} ${this.run || this.savingEditor || !this.sourcesLoaded || this.sourcesLoading || this.sourcesError ? 'disabled' : ''}><span>${esc(name ?? `${fallback} · ${id.slice(0, 8)}…${id.slice(-4)}`)}${name ? '' : `<small title="${esc(id)}">${esc(id)}</small>`}${kind === 'priority' ? `<small data-source-scope-note hidden>${tr('不在当前订阅范围', 'Outside the current collection scope')}</small>` : ''}</span></label>`;
  }
  private renderSourceChoices() {
    if (this.savingEditor) return;
    for (const picker of this.host.querySelectorAll<HTMLElement>(
      '[data-source-picker]',
    )) {
      const kind = picker.dataset.sourcePicker!;
      const selected = new Set(
        [
          ...picker.querySelectorAll<HTMLInputElement>(
            '[data-source-choice]:checked',
          ),
        ].map((field) => field.value),
      );
      const choices = [
        ...this.sources,
        ...[...selected]
          .filter((id) => !this.sources.some((source) => source.id === id))
          .map((id) => ({ id, name: undefined })),
      ].sort((a, b) => Number(selected.has(b.id)) - Number(selected.has(a.id)));
      const list = picker.querySelector<HTMLElement>('[data-source-list]')!;
      const focusedId = list.contains(document.activeElement)
        ? (document.activeElement as HTMLInputElement).value
        : undefined;
      const html = choices
        .map((source) =>
          this.sourceOption(
            kind,
            source.id,
            source.name,
            selected.has(source.id),
          ),
        )
        .join('');
      if (list.dataset.renderKey !== html) {
        list.innerHTML = html;
        list.dataset.renderKey = html;
        if (focusedId)
          [...list.querySelectorAll<HTMLInputElement>('input')]
            .find((field) => field.value === focusedId)
            ?.focus({ preventScroll: true });
      }
      this.filterSourceChoices(picker);
    }
    const message = this.q('[data-source-load-state]');
    if (message)
      message.textContent = this.sourcesLoading
        ? tr('正在读取数据源列表…', 'Loading sources…')
        : this.sourcesError
          ? tr(
              '暂时无法读取来源列表，已保留当前绑定。',
              'Could not load sources. Saved selections are retained.',
            )
          : '';
    const retry = this.q<HTMLButtonElement>('[data-source-retry]');
    if (retry) {
      retry.hidden = !this.sourcesError;
      retry.disabled = this.sourcesLoading;
    }
  }
  private filterSourceChoices(picker: HTMLElement) {
    const scope = picker.querySelector<HTMLSelectElement>(
      '[data-source-scope]',
    );
    const options = picker.querySelector<HTMLElement>('[data-source-options]')!;
    options.hidden = scope?.value === 'all';
    const queryInput = picker.querySelector<HTMLInputElement>(
      '[data-source-query]',
    )!;
    const query = queryInput.value.trim().toLocaleLowerCase();
    const kind = picker.dataset.sourcePicker as 'scope' | 'priority';
    const hadFocus = picker.contains(document.activeElement);
    const globalScope = this.q<HTMLSelectElement>('[data-source-scope]');
    const allowed =
      kind === 'priority' && globalScope?.value === 'selected'
        ? new Set(this.sourceSelection('scope', false))
        : undefined;
    let visible = 0,
      selected = 0,
      candidates = 0,
      outsideCount = 0;
    const ids: string[] = [];
    const rows = [...picker.querySelectorAll<HTMLElement>('[data-source-row]')];
    for (const row of rows) {
      const field = row.querySelector<HTMLInputElement>('input')!;
      if (field.checked) {
        selected++;
        ids.push(field.value);
      }
      const eligible = !allowed || allowed.has(field.value);
      const outside = !eligible && field.checked;
      field.toggleAttribute('data-source-outside', outside);
      const note = row.querySelector<HTMLElement>('[data-source-scope-note]');
      if (note) note.hidden = !outside;
      if (outside) outsideCount++;
      if (eligible || outside) candidates++;
      row.hidden =
        !(eligible || outside) ||
        (!outside &&
          !row.dataset.sourceSearch!.toLocaleLowerCase().includes(query));
      if (!row.hidden) visible++;
    }
    (scope ?? queryInput).setCustomValidity(
      this.sourceSelectionError(kind, ids),
    );
    const warning = picker.querySelector<HTMLElement>(
      '[data-source-scope-warning]',
    );
    if (warning) {
      warning.hidden = !outsideCount;
      warning.textContent = outsideCount
        ? tr(
            `有 ${outsideCount} 个优先来源不在当前范围，请取消这些选择或扩大订阅范围。`,
            `${outsideCount} priority sources are outside the scope. Deselect them or expand the collection scope.`,
          )
        : '';
    }
    if (kind === 'priority') {
      const order = this.q<HTMLSelectElement>('[data-collection-order]');
      const unavailable =
        selected === 0 &&
        (allowed !== undefined
          ? allowed.size < 2
          : this.sourcesLoaded &&
            !this.sourcesLoading &&
            !this.sourcesError &&
            candidates === 0);
      order.querySelector<HTMLOptionElement>('[value="source"]')!.disabled =
        unavailable;
      if (unavailable && order.value === 'source') order.value = 'oldest';
      picker.hidden = order.value !== 'source';
      if (picker.hidden && hadFocus) order.focus();
    }
    if (
      document.activeElement instanceof HTMLInputElement &&
      !picker.hidden &&
      picker.contains(document.activeElement) &&
      document.activeElement.closest<HTMLElement>('[data-source-row]')?.hidden
    )
      queryInput.focus();
    const choices = rows
      .filter((row) => !row.hidden)
      .map((row) => row.querySelector<HTMLInputElement>('input')!)
      .filter((field) => !field.disabled);
    const entry =
      choices.find((field) => field === document.activeElement) ??
      choices.find((field) => field.tabIndex === 0) ??
      choices.find((field) => field.checked) ??
      choices[0];
    for (const field of picker.querySelectorAll<HTMLInputElement>(
      '[data-source-choice]',
    ))
      field.tabIndex = field === entry ? 0 : -1;
    picker.querySelector('[data-source-count]')!.textContent = tr(
      `已选 ${selected} 个 · 显示 ${visible} / ${candidates} 个来源`,
      `${selected} selected · ${visible} of ${candidates} sources shown`,
    );
    const empty = picker.querySelector<HTMLElement>('[data-source-empty]')!;
    empty.textContent =
      allowed?.size === 0
        ? tr(
            '请先在数据源范围中选择来源。',
            'Choose the collection source scope first.',
          )
        : !candidates
          ? tr(
              '当前范围暂无可选来源。',
              'No sources are available in the current scope.',
            )
          : tr(
              '没有匹配的来源，请更换搜索词。',
              'No matching sources. Try another search.',
            );
    empty.hidden =
      visible > 0 ||
      this.sourcesLoading ||
      this.sourcesError ||
      !this.sourcesLoaded;
  }
  private moveSourceFocus(field: HTMLInputElement, key: string) {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return false;
    const picker = field.closest<HTMLElement>('[data-source-picker]')!;
    const choices = [
      ...picker.querySelectorAll<HTMLInputElement>('[data-source-choice]'),
    ].filter(
      (choice) =>
        !choice.disabled &&
        !choice.closest<HTMLElement>('[data-source-row]')!.hidden,
    );
    const index = choices.indexOf(field);
    if (index < 0) return false;
    const target =
      choices[
        key === 'Home'
          ? 0
          : key === 'End'
            ? choices.length - 1
            : Math.max(
                0,
                Math.min(
                  choices.length - 1,
                  index + (key === 'ArrowDown' ? 1 : -1),
                ),
              )
      ];
    for (const choice of choices) choice.tabIndex = choice === target ? 0 : -1;
    target.focus();
    target
      .closest<HTMLElement>('[data-source-row]')!
      .scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return true;
  }
  private sourceSelectionError(kind: 'scope' | 'priority', ids: string[]) {
    const specific =
      this.q<HTMLSelectElement>('[data-source-scope]')?.value === 'selected';
    if (kind === 'scope' && !specific) return '';
    if (kind === 'scope' && !ids.length)
      return tr(
        '请选择至少一个数据源，或明确选择全部数据源。',
        'Choose at least one source or explicitly select all sources.',
      );
    if (ids.length > 200)
      return kind === 'priority'
        ? tr(
            '最多指定 200 个优先来源，请减少选择。',
            'Choose at most 200 priority sources.',
          )
        : tr(
            '最多指定 200 个来源，请减少选择；需要全部来源时请选择“全部数据源”。',
            'Choose at most 200 sources. Use All sources when you need the full collection scope.',
          );
    if (kind === 'priority' && specific) {
      const allowed = new Set(this.sourceSelection('scope', false));
      if (ids.some((id) => !allowed.has(id)))
        return tr(
          '优先来源须在当前订阅范围内，请取消超出范围的选择或扩大订阅范围。',
          'Priority sources must be within the current collection scope. Deselect out-of-scope choices or expand the scope.',
        );
    }
    return '';
  }
  private sourceSelection(kind: 'scope' | 'priority', validate = true) {
    const picker = this.q(`[data-source-picker="${kind}"]`);
    if (
      kind === 'scope' &&
      picker.querySelector<HTMLSelectElement>('[data-source-scope]')!.value ===
        'all'
    )
      return [];
    const ids = [
      ...picker.querySelectorAll<HTMLInputElement>(
        '[data-source-choice]:checked',
      ),
    ].map((field) => field.value);
    const error = validate ? this.sourceSelectionError(kind, ids) : '';
    if (error)
      this.invalidEditor(
        kind === 'scope'
          ? '[data-source-scope]'
          : '[data-source-picker="priority"] [data-source-query]',
        error,
      );
    return ids;
  }
  async loadSources() {
    if (this.sourcesLoading) return;
    const retry = this.q<HTMLButtonElement>('[data-source-retry]');
    const ownedRetry = document.activeElement === retry;
    this.sourcesLoading = true;
    this.sourcesError = false;
    this.renderSourceChoices();
    try {
      const v = await api<{ sources: Array<{ id: string; name: string }> }>(
        '/overview',
      );
      if (!Array.isArray(v.sources)) throw new Error('INVALID_SOURCE_CATALOG');
      this.sources = v.sources;
      this.sourcesLoaded = true;
    } catch {
      this.sourcesError = true;
    } finally {
      this.sourcesLoading = false;
      const returnFocus =
        ownedRetry &&
        (document.activeElement === retry ||
          document.activeElement === document.body);
      this.renderSourceChoices();
      if (returnFocus && !this.sourcesError && this.host.checkVisibility()) {
        const scope = this.q<HTMLSelectElement>('[data-source-scope]');
        const target =
          scope?.value === 'selected'
            ? this.q<HTMLInputElement>('[data-source-query]')
            : scope;
        target?.focus();
      }
    }
  }
  renderHistory() {
    this.set(
      '[data-task-run-list]',
      this.runs.length
        ? `<div class="task-run-cards">${this.runs.map((r) => `<button type="button" class="task-run-card" data-open-run="${esc(r.id)}"><span class="task-run-status" data-status="${esc(r.status)}">${esc(runStatus(r))}</span><div><strong>${esc(new Date(r.startedAt).toLocaleString())}</strong><small>${r.trigger === 'retry' ? tr(`自动重试 ${r.retryAttempt ?? 1}/${r.retryLimit??2}`, `Automatic retry ${r.retryAttempt ?? 1}/${r.retryLimit??2}`) : r.trigger === 'source_failure' ? tr('采集失败','Collection failed') : r.trigger === 'table' ? tr('数据表变化', 'Table changes') : r.trigger === 'collection' ? tr('采集后触发', 'Collection trigger') : r.trigger === 'schedule' ? tr('定时触发', 'Scheduled') : tr('手动触发', 'Manual')} · v${r.revision}</small></div><span>→</span></button>`).join('')}</div>`
        : `<p class="task-empty-hint">${tr('还没有运行记录。触发任务后，会在这里留下记录。', 'No runs yet. Trigger the task to create a record.')}</p>`,
    );
    this.q('[data-run-saved-results]').hidden =
      !this.runId || !this.results.length;
    this.set(
      '[data-task-results]',
      this.results
        .map(
          (r) =>
            `<article><h4>${esc(r.title)}</h4>${typeof r.content === 'string' ? `<div class="chat-markdown">${this.options.markdown(r.content)}</div>` : taskValue(r.content)}</article>`,
        )
        .join(''),
    );
  }
  renderDatasets() {
    const defs = this.task?.definition.datasets ?? [],
      key = JSON.stringify(defs);
    if (key !== this.datasetKey) {
      const select = this.q<HTMLSelectElement>('[data-task-dataset-select]'),
        old = select.value;
      select.innerHTML = defs
        .map((d) => `<option value="${esc(d.name)}">${esc(d.title)}</option>`)
        .join('');
      if (defs.some((d) => d.name === old)) select.value = old;
      this.datasetKey = key;
    }
    this.q('[data-declared-datasets]').hidden = !defs.length;
    this.q('[data-legacy-datasets]').hidden = Boolean(defs.length);
    this.q('[data-task-dataset-select]').hidden = !defs.length;
    this.q('[data-task-dataset]').hidden = Boolean(defs.length);
  }
  async searchData(next: boolean) {
    if (!this.task) return;
    const target = this.q('[data-task-data]');
    this.dataOffset = next ? (this.dataNext ?? 0) : 0;
    const defs = this.task.definition.datasets ?? [],
      dataset = defs.length
        ? this.q<HTMLSelectElement>('[data-task-dataset-select]').value
        : this.q<HTMLInputElement>('[data-task-dataset]').value.trim(),
      def = defs.find((d) => d.name === dataset);
    const query = this.q<HTMLInputElement>('[data-task-data-query]').value;
    const params = new URLSearchParams({
      query,
      offset: String(this.dataOffset),
    });
    if (dataset) params.set('dataset', dataset);
    this.q('[data-task-data-description]').textContent =
      def?.description ||
      tr(
        '这里汇总工作流写入结果集的内容，可从每条内容回到生成它的运行。',
        'Browse content written to datasets and trace each record to the run that produced it.',
      );
    target.setAttribute('aria-busy', 'true');
    try {
      const value = await api<{
        items: Array<{
          dataset: string;
          key: string;
          title: string;
          value: unknown;
          runId: string;
          nodeId: string;
          updatedAt: string;
        }>;
        nextOffset: number | null;
      }>(`/tasks/${this.task.id}/data?${params}`);
      // Ignore a late response after switching result sets or changing the query.
      const currentDataset = defs.length
        ? this.q<HTMLSelectElement>('[data-task-dataset-select]').value
        : this.q<HTMLInputElement>('[data-task-dataset]').value.trim();
      if (
        dataset !== currentDataset ||
        query !== this.q<HTMLInputElement>('[data-task-data-query]').value
      )
        return;
      this.dataLoaded = true;
      this.dataNext = value.nextOffset;
      this.q('[data-task-data-info]').textContent =
        `${tr('本页', 'This page')} ${value.items.length} ${tr('条记录', 'records')}`;
      target.innerHTML =
        value.items
          .map(
            (r) =>
              `<article class="task-data-record"><h4>${esc(r.title)}</h4>${def?.columns?.length ? `<dl class="task-record-fields">${def.columns.map((c) => `<div><dt>${esc(c.label)}</dt><dd>${taskValue(c.valueLabels?.[String(taskField(r.value, c.field))] ?? taskField(r.value, c.field))}</dd></div>`).join('')}</dl>` : ''}<details><summary>${tr('完整内容与生成依据', 'Content & provenance')}</summary>${taskValue(r.value)}<p class="task-muted">${esc(new Date(r.updatedAt).toLocaleString())} · ${esc(r.nodeId)}</p><button type="button" class="text-button" aria-label="${tr('查看生成记录', 'View producing run')}" data-data-run="${esc(r.runId)}">${tr('查看生成记录', 'View producing run')} →</button><details class="task-raw"><summary>${tr('原始数据', 'Raw data')}</summary><pre>${esc(jsonText(r.value))}</pre></details></details></article>`,
          )
          .join('') ||
        `<p class="task-empty-hint">${tr('没有匹配的结果。新内容处理完成后会出现在这里。', 'No matching results. Processed content will appear here.')}</p>`;
      this.q('[data-action="data-next"]').hidden = value.nextOffset === null;
    } catch (e) {
      target.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      target.removeAttribute('aria-busy');
    }
  }
  private openStepInspector() {
    const panel = this.q('[data-task-detail]');
    panel.classList.add('is-open');
    const canvas = this.q('[data-task-graph]');
    this.inspectorStacked =
      panel.getBoundingClientRect().top >=
      canvas.getBoundingClientRect().bottom - 1;
    this.inspectorViewport = `${innerWidth}:${innerHeight}`;
    this.q('.task-inspector-heading').scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
    });
    this.rememberInspectorPosition();
  }

  private inspectorScrollArea() {
    const viewportTop =
      document
        .querySelector<HTMLElement>('.platform-mobile-navigation')
        ?.getBoundingClientRect().bottom ?? 0;
    for (
      let parent = this.host.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      if (
        /(auto|scroll)/.test(getComputedStyle(parent).overflowY) &&
        parent.scrollHeight > parent.clientHeight + 1
      )
        return {
          owner: parent,
          top: Math.max(viewportTop, parent.getBoundingClientRect().top),
          bottom: Math.min(innerHeight, parent.getBoundingClientRect().bottom),
        };
    }
    return {
      owner: document.scrollingElement as HTMLElement,
      top: viewportTop,
      bottom: innerHeight,
    };
  }

  private rememberInspectorPosition() {
    if (this.inspectorViewport !== `${innerWidth}:${innerHeight}`) return;
    const panel = this.q('[data-task-detail]');
    if (!panel?.classList.contains('is-open') || !panel.checkVisibility()) {
      this.inspectorAnchor = undefined;
      return;
    }
    const { top, bottom } = this.inspectorScrollArea();
    const visible = (node: HTMLElement) => {
      const rect = node.getBoundingClientRect();
      if (
        !node.checkVisibility() ||
        !rect.height ||
        rect.bottom <= top ||
        rect.top >= bottom
      )
        return false;
      let clipTop = top,
        clipBottom = bottom;
      for (
        let parent = node.parentElement;
        parent && parent !== panel;
        parent = parent.parentElement
      )
        if (
          /(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowY)
        ) {
          const bounds = parent.getBoundingClientRect();
          clipTop = Math.max(clipTop, bounds.top);
          clipBottom = Math.min(clipBottom, bounds.bottom);
        }
      return rect.bottom > clipTop && rect.top < clipBottom;
    };
    const focus =
      document.activeElement instanceof HTMLElement &&
      panel.contains(document.activeElement) &&
      visible(document.activeElement)
        ? document.activeElement
        : undefined;
    const node =
      focus ??
      [
        ...panel.querySelectorAll<HTMLElement>(
          '.task-inspector-body p, .task-inspector-body h5, .task-inspector-body h6, .task-inspector-body label, .task-inspector-body .task-value-text, .task-inspector-body summary, .task-inspector-body pre',
        ),
      ].find(visible);
    if (!node) {
      this.inspectorAnchor = undefined;
      return;
    }
    const rect = node.getBoundingClientRect();
    this.inspectorAnchor = {
      node,
      offset: rect.top - top,
      height: rect.height,
      key: `${this.selected}:${this.inspectorTab}:${this.runId}`,
      focus,
    };
  }

  private keepInspectorVisible() {
    const panel = this.q('[data-task-detail]');
    if (!panel?.classList.contains('is-open') || !panel.checkVisibility())
      return;
    const canvas = this.q('[data-task-graph]');
    const stacked =
      panel.getBoundingClientRect().top >=
      canvas.getBoundingClientRect().bottom - 1;
    const changed =
      this.inspectorStacked !== undefined &&
      (this.inspectorStacked !== stacked ||
        this.inspectorViewport !== `${innerWidth}:${innerHeight}`);
    this.inspectorStacked = stacked;
    this.inspectorViewport = `${innerWidth}:${innerHeight}`;
    const saved = this.inspectorAnchor;
    if (changed && saved)
      requestAnimationFrame(() => {
        if (
          !this.host.checkVisibility() ||
          !saved.node.isConnected ||
          !saved.node.checkVisibility() ||
          saved.key !== `${this.selected}:${this.inspectorTab}:${this.runId}`
        )
          return;
        if (saved.focus && document.activeElement === saved.focus)
          saved.focus.scrollIntoView({ block: 'center', inline: 'nearest' });
        else {
          const { owner, top } = this.inspectorScrollArea();
          const rect = saved.node.getBoundingClientRect();
          const offset =
            saved.offset < 0
              ? (saved.offset * rect.height) / saved.height
              : saved.offset;
          owner.scrollTop += rect.top - top - offset;
        }
        this.rememberInspectorPosition();
      });
  }

  async action(action: string) {
    if (action === 'refresh') {
      if (this.busy && !this.refreshing) return;
      const button = this.q<HTMLButtonElement>('[data-action="refresh"]');
      button.focus({ preventScroll: true });
      const ownsFocus = document.activeElement === button;
      button.disabled = true;
      button.textContent = tr('刷新中…', 'Refreshing…');
      try {
        await this.refresh();
        if (this.task && this.page === 'data') await this.searchData(false);
      } finally {
        button.disabled = false;
        button.textContent = tr('刷新', 'Refresh');
        if (
          ownsFocus &&
          button.checkVisibility() &&
          (document.activeElement === button ||
            document.activeElement === document.body)
        )
          button.focus({ preventScroll: true });
      }
      return;
    }
    if (!this.task) return;
    if (action === 'data-search' || action === 'data-next') {
      await this.searchData(action === 'data-next');
      return;
    }
    if (action === 'close-detail') {
      const previousFocus = document.activeElement;
      this.q('[data-task-detail]').classList.remove('is-open');
      this.canvas?.focus(this.selected, true);
      requestAnimationFrame(() => {
        if (
          this.host.checkVisibility() &&
          !this.q('[data-task-detail]').classList.contains('is-open') &&
          (document.activeElement === previousFocus ||
            document.activeElement === document.body)
        )
          this.q<HTMLButtonElement>(
            `[data-task-graph] [data-flow-node="${CSS.escape(this.selected)}"]`,
          )?.focus();
      });
      return;
    }
    if (action === 'ask') {
      this.emit();
      this.options.prompt();
      return;
    }
    if (this.refreshing) await this.refreshing;
    if (this.busy) return;
    if (action === 'discard') {
      this.setDirty(false);
      this.editingKey = '';
      this.error('');
      this.render();
      await this.refresh();
      this.q<HTMLElement>(
        this.selected === '@trigger'
          ? '[data-trigger-mode]'
          : '[data-edit-name]',
      )?.focus({ preventScroll: true });
      return;
    }
    if (this.dirty && ['run', 'retry', 'current'].includes(action)) {
      this.unsaved();
      return;
    }
    if (action === 'current') {
      await this.openRun('');
      return;
    }
    this.busy = true;
    this.savingEditor = action === 'save-node' || action === 'save-trigger';
    this.invalidEditorField = undefined;
    this.error('');
    const task = this.task;
    const editor = this.q(
      this.selected === '@trigger'
        ? '[data-task-trigger-settings]'
        : '[data-task-editor]',
    );
    const controls = this.savingEditor
      ? [
          ...editor.querySelectorAll<
            | HTMLInputElement
            | HTMLTextAreaElement
            | HTMLSelectElement
            | HTMLButtonElement
          >('input, textarea, select, button'),
        ].map((field) => ({ field, disabled: field.disabled }))
      : [];
    let failed = false;
    let savedTask: Task | undefined;
    let restoreSaveFocus = false;
    const pendingButton = this.host.querySelector<HTMLButtonElement>(
      `button[data-action="${CSS.escape(action)}"]`,
    );
    const buttonMarkup = pendingButton?.innerHTML;
    const pendingLabels: Record<string, string> = {
      'save-node': tr('正在保存…', 'Saving…'),
      'save-trigger': tr('正在保存…', 'Saving…'),
      run: tr('正在启动…', 'Starting…'),
      retry: tr('正在启动…', 'Starting…'),
      cancel: tr('正在取消…', 'Cancelling…'),
    };
    if (pendingButton && pendingLabels[action]) {
      pendingButton.disabled = true;
      pendingButton.textContent = pendingLabels[action];
    }
    try {
      for (const { field } of controls) {
        if (
          field instanceof HTMLButtonElement ||
          field.closest('[hidden]') ||
          !field.willValidate
        )
          continue;
        field.setCustomValidity('');
        if (!field.checkValidity()) {
          this.invalidEditorField = field;
          throw new Error(field.validationMessage);
        }
      }
      for (const { field } of controls) field.disabled = true;
      if (action === 'run' || action === 'retry') {
        const retry =
          action === 'retry' ? (this.run ?? this.latestRun) : undefined;
        if (action === 'retry' && !retry)
          throw new Error(
            tr('请先选择失败记录。', 'Select an unsuccessful run first.'),
          );
        const target = `${task.revision}:${retry?.id ?? 'next'}`;
        if (this.requestTarget !== target) {
          this.requestId = undefined;
          this.requestTarget = target;
        }
        this.requestId ??= createClientId();
        const v = await api<{ runId: string }>(
          `/tasks/${task.id}/run`,
          'POST',
          {
            requestId: this.requestId,
            revision: task.revision,
            ...(retry ? { retryRunId: retry.id } : {}),
          },
        );
        this.requestId = undefined;
        this.runId = v.runId;
        this.run = undefined;
        this.selected = task.definition.nodes[0]?.id ?? '@trigger';
        this.inspectorTab = 'overview';
        this.editingKey = '';
        await this.showPage('run');
      } else if (action === 'cancel') {
        const id =
          this.runs.find((r) => r.status === 'running')?.id ??
          ((this.run ?? this.latestRun)?.retryAt
            ? (this.run ?? this.latestRun)?.id
            : undefined);
        if (id) await api(`/task-runs/${id}/cancel`, 'POST');
      } else if (action === 'save-node' && !this.run) {
        const d = structuredClone(task.definition),
          n = d.nodes.find((n) => n.id === this.selected)!;
        n.name = this.q<HTMLInputElement>('[data-edit-name]').value;
        n.dependsOn = this.q<HTMLInputElement>('[data-edit-deps]')
          .value.split(',')
          .map((v) => v.trim())
          .filter(Boolean);
        const program = this.q<HTMLTextAreaElement>('[data-edit-code]').value;
        if (n.modelCall) {
          if (!program.trim())
            this.invalidEditor('[data-edit-code]', tr('请提供模型指令。', 'Provide model instructions.'));
          n.modelCall.prompt = program;
        } else n.code = program;
        const contract = this.editorJson(
          '[data-edit-contract]',
          tr('步骤协议配置', 'Step contract'),
        );
        if (
          !contract ||
          typeof contract !== 'object' ||
          Array.isArray(contract) ||
          Object.keys(contract).some((k) => !nodeContractFields.includes(k))
        )
          this.invalidEditor(
            '[data-edit-contract]',
            tr(
              '步骤协议配置须为仅包含支持字段的对象。',
              'The step contract must be an object containing supported fields.',
            ),
          );
        const contractFields = contract as Record<string, unknown>;
        for (const key of nodeContractFields) {
          if (Object.hasOwn(contractFields, key))
            Object.assign(n, { [key]: contractFields[key] });
          else delete (n as unknown as Record<string, unknown>)[key];
        }
        const saved = await api<{ task: Task }>(`/tasks/${task.id}`, 'PUT', {
          revision: this.editorRevision,
          definition: d,
        });
        savedTask = saved.task;
      } else if (action === 'save-trigger' && !this.run) {
        const d = structuredClone(task.definition),
          mode = this.q<HTMLSelectElement>('[data-trigger-mode]').value;
        d.enabled = this.q<HTMLInputElement>('[data-trigger-enabled]').checked;
        const delays=this.q<HTMLInputElement>('[data-retry-minutes]').value.trim();
        const schedule=delays?delays.split(/[,，]/).map(s=>s.trim()):[];
        if(schedule.length>2||schedule.some(text=>!/^\d+$/.test(text)||+text<5||+text>1440))
          this.invalidEditor('[data-retry-minutes]',tr('请填写最多两个 5 至 1440 的整数，或留空。','Enter up to two whole numbers from 5 to 1440, or leave blank.'));
        if(d.retryMinutes!==undefined||schedule.join(',')!=='5,25')d.retryMinutes=schedule.map(Number);
        const list = (selector: string) => [
          ...new Set(
            this.q<HTMLInputElement>(selector)
              .value.split(',')
              .map((id) => id.trim())
              .filter(Boolean),
          ),
        ];
        const inputs = list('[data-flow-input-tables]'),
          outputs = list('[data-flow-output-tables]');
        const datasetJson = this.q<HTMLTextAreaElement>(
          '[data-flow-dataset-inputs]',
        ).value.trim();
        const datasetInputs = datasetJson
          ? (this.editorJson(
              '[data-flow-dataset-inputs]',
              tr('引用工作流结果集', 'Input workflow datasets'),
            ) as NonNullable<Definition['dataFlow']>['datasetInputs'])
          : undefined;
        const inputDescription = this.q<HTMLTextAreaElement>(
          '[data-flow-input-description]',
        ).value.trim();
        const outputDescription = this.q<HTMLTextAreaElement>(
          '[data-flow-output-description]',
        ).value.trim();
        if (
          d.dataFlow ||
          inputs.length ||
          outputs.length ||
          inputDescription ||
          outputDescription ||
          datasetInputs
        )
          d.dataFlow = {
            inputs,
            outputs,
            ...(datasetInputs ? { datasetInputs } : {}),
            inputDescription,
            outputDescription,
          };

        d.input = this.editorJson(
          '[data-trigger-input]',
          tr('默认输入', 'Default input'),
        );
        const schema = this.q<HTMLTextAreaElement>(
          '[data-trigger-input-schema]',
        ).value.trim();
        if (schema)
          d.inputSchema = this.editorJson(
            '[data-trigger-input-schema]',
            'JSON Schema',
          );
        else delete d.inputSchema;
        if (mode !== 'calendar') delete d.onSchedule;
        if (mode === 'calendar') {
          const frequency = this.q<HTMLSelectElement>(
            '[data-calendar-frequency]',
          ).value as CalendarSchedule['frequency'];
          const time = this.q<HTMLInputElement>('[data-calendar-time]').value;
          const timeZone = this.q<HTMLInputElement>(
            '[data-calendar-zone]',
          ).value.trim();
          if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
            this.invalidEditor(
              '[data-calendar-time]',
              tr('请选择有效执行时间。', 'Choose a valid time.'),
            );
          try {
            new Intl.DateTimeFormat('en', { timeZone }).format();
          } catch {
            this.invalidEditor(
              '[data-calendar-zone]',
              tr('请输入有效的时区名称。', 'Enter a valid time zone.'),
            );
          }
          const day = Number(
            this.q<HTMLInputElement>('[data-calendar-day]').value,
          );
          if (
            frequency === 'monthly' &&
            (!Number.isInteger(day) || day < 1 || day > 31)
          )
            this.invalidEditor(
              '[data-calendar-day]',
              tr('每月日期须为 1–31。', 'Use a day from 1 to 31.'),
            );
          d.onSchedule = {
            frequency,
            time,
            timeZone,
            ...(frequency === 'weekly'
              ? {
                  weekday: Number(
                    this.q<HTMLSelectElement>('[data-calendar-weekday]').value,
                  ),
                }
              : {}),
            ...(frequency === 'monthly' ? { day } : {}),
          };
        }
        if(mode==='failure')d.onSourceFailure={sourceIds:this.sourceSelection('scope')};
        else delete d.onSourceFailure;
        if (mode !== 'table') delete d.onTable;
        if (mode === 'table') {
          delete d.onCollection;
          const recentWindowSeconds = this.editorRecentWindow(
            '[data-trigger-table-recent-minutes]',
          );
          d.onTable = {
            ...(d.onTable?.where && { where: d.onTable.where }),
            ...(d.onTable?.select && { select: d.onTable.select }),
            ...(recentWindowSeconds !== undefined && { recentWindowSeconds }),
            tableId: this.q<HTMLInputElement>(
              '[data-trigger-table-id]',
            ).value.trim(),
            operations: [
              ...this.host.querySelectorAll<HTMLInputElement>(
                '[data-trigger-operation]:checked',
              ),
            ].map((e) => e.value),
            batchSize: Number(
              this.q<HTMLInputElement>('[data-trigger-table-batch]').value,
            ),
          };
        } else if (mode === 'collection') {
          const kinds = [
            ...this.host.querySelectorAll<HTMLInputElement>(
              '[data-trigger-kind]:checked',
            ),
          ].map((c) => c.value);
          if (!kinds.length)
            this.invalidEditor(
              '[data-trigger-kind]',
              tr('至少选择一种内容类型。', 'Select at least one content kind.'),
            );
          const committedSince = this.q<HTMLInputElement>(
            '[data-trigger-committed-since]',
          ).value.trim();
          if (
            committedSince &&
            (!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(committedSince) ||
              !Number.isFinite(Date.parse(committedSince)))
          )
            this.invalidEditor(
              '[data-trigger-committed-since]',
              tr(
                '请输入包含时区的 ISO 8601 时间。',
                'Enter an ISO 8601 timestamp with a timezone.',
              ),
            );
          const sourceIds = this.sourceSelection('scope');
          const order = this.q<HTMLSelectElement>(
            '[data-collection-order]',
          ).value;
          const prioritySourceIds =
            order === 'source' ? this.sourceSelection('priority') : [];
          if (order === 'source' && !prioritySourceIds.length)
            this.invalidEditor(
              '[data-source-picker="priority"] [data-source-query]',
              tr(
                '请选择至少一个优先来源，或改为按入库顺序处理。',
                'Choose at least one priority source or use collection commit order.',
              ),
            );
          const recentWindowSeconds =
            order === 'recent'
              ? this.editorRecentWindow('[data-trigger-recent-minutes]')
              : undefined;
          d.onCollection = {
            ...(prioritySourceIds.length && { prioritySourceIds }),
            ...(recentWindowSeconds !== undefined && { recentWindowSeconds }),
            ...(committedSince && { committedSince }),
            ...(this.q<HTMLInputElement>('[data-trigger-only-new]').checked && {
              onlyNew: true,
            }),
            contentKinds: kinds,
            sourceIds,
            batchSize: Number(
              this.q<HTMLInputElement>('[data-trigger-batch]').value,
            ),
          };
        } else {
          delete d.onCollection;
          if (mode === 'interval')
            d.intervalSeconds =
              Number(
                this.q<HTMLInputElement>('[data-trigger-interval]').value,
              ) * 60;
        }
        const saved = await api<{ task: Task }>(`/tasks/${task.id}`, 'PUT', {
          revision: this.editorRevision,
          definition: d,
        });
        savedTask = saved.task;
      }
    } catch (e) {
      failed = true;
      this.error(
        e instanceof Error ? e.message : String(e),
        !this.invalidEditorField,
      );
    } finally {
      this.busy = false;
      this.savingEditor = false;
      for (const { field, disabled } of controls) field.disabled = disabled;
      if (action === 'save-trigger') this.renderSourceChoices();
      if (
        pendingButton &&
        buttonMarkup !== undefined &&
        pendingLabels[action]
      ) {
        pendingButton.innerHTML = buttonMarkup;
        pendingButton.disabled = false;
      }
    }
    if (failed) {
      this.focusInvalidEditor();
      return;
    }
    if (action === 'save-node' || action === 'save-trigger') {
      if (
        !savedTask ||
        savedTask.id !== task.id ||
        !Number.isInteger(savedTask.revision)
      ) {
        this.error(
          tr(
            '保存结果暂时无法确认，请保留草稿并刷新核对。',
            'The save result could not be confirmed. Keep your draft and refresh to check.',
          ),
          true,
        );
        return;
      }
      restoreSaveFocus =
        this.host.checkVisibility() &&
        (document.activeElement === document.body ||
          document.activeElement === pendingButton);
      this.task = savedTask;
      this.setDirty(false);
      this.editingKey = '';
      this.render();
      this.emit();
      this.options.updated?.();
      if (restoreSaveFocus)
        this.q<HTMLElement>(`[data-action="${action}"]`)?.focus({
          preventScroll: true,
        });
      this.poll();
      return;
    }
    this.emit();
    await this.refresh();
  }
}
/** Read the current card selection at submission time, including polled revisions. */
export function taskCardContext(host: HTMLElement) {
  return instances.get(host)?.context();
}
export function taskCardHasEdits(host: HTMLElement) {
  return instances.get(host)?.dirty ?? false;
}
export function taskCardHasUnsavedChanges(host: HTMLElement) {
  return instances.get(host)?.hasUnsavedChanges() ?? false;
}
export function refreshTaskCard(host: HTMLElement) {
  return instances.get(host)?.refresh();
}
export function showTaskCardWorkflow(host: HTMLElement) {
  return instances.get(host)?.navigatePage('flow');
}
export function openTaskCardRun(host: HTMLElement, runId: string) {
  return instances.get(host)?.openRun(runId);
}
export async function openMcpConnections() {
  const tokenHelpId = `mcp-token-help-${createClientId()}`;
  const dialog = document.createElement('dialog');
  dialog.className = 'task-resource-dialog task-connection-dialog';
  dialog.setAttribute(
    'aria-label',
    tr('外部 MCP 连接', 'External MCP connections'),
  );
  dialog.innerHTML = `<header><div><h2>${tr('外部 MCP 连接', 'External MCP connections')}</h2><p>${tr('连接外部工具服务。支持 Streamable HTTP，凭据加密保存。', 'Connect an external tool service using Streamable HTTP. Credentials are encrypted.')}</p></div><button type="button" data-close aria-label="${tr('关闭', 'Close')}">×</button></header><select data-connection aria-label="${tr('选择连接', 'Select connection')}"></select><form><label>${tr('名称', 'Name')}<input name="name" required maxlength="120"></label><label>URL<input name="url" type="url" required></label><div class="task-connection-token"><label for="${tokenHelpId}-value">Bearer Token</label><input id="${tokenHelpId}-value" name="token" type="password" autocomplete="new-password" aria-describedby="${tokenHelpId}"><small id="${tokenHelpId}" data-token-help class="task-muted"></small></div><div class="task-toolbar"><button class="button primary" type="submit">${tr('保存连接', 'Save connection')}</button><button type="button" class="text-button" data-tools>${tr('检查工具', 'Inspect tools')}</button></div></form><pre data-output role="status"></pre><button type="button" class="button secondary" data-catalog-retry hidden>${tr('重新加载连接', 'Reload connections')}</button>`;
  document.body.append(dialog);
  dialog.showModal();
  dialog.addEventListener('close', () => {
    dialog
      .querySelectorAll<HTMLInputElement>('input[type=password]')
      .forEach((input) => {
        input.value = '';
      });
    dialog.remove();
  });
  const close = () => {
    if (
      saving
        ? !window.confirm(
            tr(
              '保存请求仍在处理。关闭窗口不会撤销请求，结果请稍后重新打开查看。是否关闭？',
              'The save request is still being processed. Closing does not undo it; reopen later to check the result. Close now?',
            ),
          )
        : dirty() &&
          !window.confirm(
            tr(
              '关闭窗口会清除当前草稿，是否继续？',
              'Discard the current draft and close?',
            ),
          )
    )
      return;
    dialog.close();
  };
  dialog.querySelector('[data-close]')!.addEventListener('click', close);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  const select = dialog.querySelector<HTMLSelectElement>('[data-connection]')!;
  const form = dialog.querySelector<HTMLFormElement>('form')!;
  const out = dialog.querySelector<HTMLElement>('[data-output]')!;
  const retry = dialog.querySelector<HTMLButtonElement>(
    '[data-catalog-retry]',
  )!;
  const save = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
  const tools = dialog.querySelector<HTMLButtonElement>('[data-tools]')!;
  const field = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement;
  let items: Array<{
    id: string;
    name: string;
    url: string;
    hasToken: boolean;
  }> = [];
  let pendingCreateId: string | undefined;
  let selectedId = '',
    baselineName = '',
    baselineUrl = '',
    busy = false,
    saving = false,
    loading = true;
  const dirty = () =>
    field('name').value !== baselineName ||
    field('url').value !== baselineUrl ||
    Boolean(field('token').value);
  const lock = () => {
    select.disabled = busy || loading;
    save.disabled = busy || loading;
    tools.disabled = busy || loading || !selectedId || dirty();
    tools.title = dirty()
      ? tr('请先保存更改后检查工具', 'Save changes before inspecting tools')
      : '';
    for (const input of form.querySelectorAll<HTMLInputElement>('input'))
      input.disabled = busy || loading;
    retry.disabled = busy || loading;
    const current = items.find((item) => item.id === selectedId);
    const changedUrl = Boolean(current && field('url').value !== baselineUrl);
    field('token').placeholder =
      current?.hasToken && !changedUrl
        ? tr('留空保留现有密钥', 'Leave blank to keep the current credential')
        : tr(
            '可选，外部服务要求授权时填写',
            'Optional, if the external service requires authorization',
          );
    dialog.querySelector<HTMLElement>('[data-token-help]')!.textContent =
      changedUrl && current?.hasToken
        ? tr(
            '更改地址会清除原密钥。如新服务需要授权，请填写对应密钥。',
            'Changing the address clears the stored credential. Enter the new service’s credential if required.',
          )
        : current?.hasToken
          ? tr(
              '已配置密钥。留空会保留当前密钥，填写新值会替换它。',
              'A credential is configured. Leave blank to retain it, or enter a new value to replace it.',
            )
          : tr(
              '密钥由外部服务提供；不需要授权的服务可留空。请参阅该服务的接入说明。',
              'Credentials come from the external service. Leave blank if authorization is not required; consult that service’s setup instructions.',
            );
  };
  const renderOptions = () => {
    select.innerHTML =
      `<option value="">${tr('新建连接', 'New connection')}</option>` +
      items
        .map(
          (c) =>
            `<option value="${esc(c.id)}">${esc(c.name)}${c.hasToken ? tr(' · 已配置密钥', ' · Credential configured') : ''}</option>`,
        )
        .join('');
    select.value = selectedId;
  };
  const populate = () => {
    pendingCreateId = undefined;
    selectedId = select.value;
    const item = items.find((c) => c.id === selectedId);
    field('name').value = baselineName = item?.name ?? '';
    field('url').value = baselineUrl = item?.url ?? '';
    field('token').value = '';
    out.textContent = '';
    lock();
  };
  async function load(confirmedSave = false) {
    loading = true;
    lock();
    out.textContent = confirmedSave
      ? tr(
          '连接已保存，正在刷新列表…',
          'Connection saved. Refreshing the list…',
        )
      : tr('正在读取连接…', 'Loading connections…');
    try {
      const value = await api<{ items: typeof items }>('/task-mcp');
      if (!dialog.isConnected) return false;
      items = value.items;
      if (selectedId && !items.some((item) => item.id === selectedId))
        items.push({
          id: selectedId,
          name: field('name').value + tr('（未出现在列表中）', ' (not listed)'),
          url: field('url').value,
          hasToken: false,
        });
      renderOptions();
      retry.hidden = true;
      out.textContent = '';
      return true;
    } catch (failure) {
      out.textContent =
        failure instanceof Error
          ? failure.message
          : tr('连接列表暂不可用，请重试。', 'Connections unavailable. Retry.');
      retry.hidden = false;
      return false;
    } finally {
      loading = false;
      lock();
    }
  }
  form.addEventListener('input', () => {
    out.textContent = '';
    lock();
  });
  retry.addEventListener('click', () => void load());
  select.addEventListener('change', () => {
    if (
      dirty() &&
      !window.confirm(
        tr(
          '切换连接会放弃当前未保存的更改，是否继续？',
          'Discard unsaved changes and switch connections?',
        ),
      )
    ) {
      select.value = selectedId;
      return;
    }
    populate();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy || loading) return;
    const snapshot = {
      id: selectedId,
      name: field('name').value,
      url: field('url').value,
      token: field('token').value,
    };
    busy = true;
    saving = true;
    lock();
    save.textContent = tr('正在保存…', 'Saving…');
    out.textContent = tr('正在保存连接…', 'Saving connection…');
    out.tabIndex = -1;
    out.scrollIntoView({ block: 'nearest' });
    out.focus({ preventScroll: true });
    void (async () => {
      let metadataSaved = false,
        credentialSaved = !snapshot.token;
      try {
        const id = snapshot.id || (pendingCreateId ??= createClientId());
        const value = await api<{ id: string }>(`/task-mcp/${id}`, 'PUT', {
          name: snapshot.name,
          url: snapshot.url,
        });
        if (!value || typeof value.id !== 'string' || value.id !== id)
          throw new Error(
            tr(
              '连接保存结果尚未确认。输入已保留，请先核对连接列表。',
              'The connection save result is unconfirmed. Your input is retained; check the connection list first.',
            ),
          );
        metadataSaved = true;
        pendingCreateId = undefined;
        selectedId = value.id;
        const entry = {
          id: value.id,
          name: snapshot.name,
          url: snapshot.url,
          hasToken: items.some(
            (item) =>
              item.id === value.id &&
              item.url === snapshot.url &&
              item.hasToken,
          ),
        };
        items = [...items.filter((item) => item.id !== value.id), entry];
        renderOptions();
        baselineName = snapshot.name;
        baselineUrl = snapshot.url;
        if (snapshot.token) {
          out.textContent = tr(
            '连接信息已保存，正在保存密钥…',
            'Connection details saved. Saving credential…',
          );
          const credential = await api<{ hasToken: boolean }>(
            `/task-mcp/${value.id}/token`,
            'PUT',
            { token: snapshot.token, url: snapshot.url },
          );
          if (credential.hasToken !== true)
            throw new Error('UNCONFIRMED_CREDENTIAL_RESPONSE');
          credentialSaved = true;
          entry.hasToken = true;
          renderOptions();
        }
        saving = false;
        field('token').value = '';
        if (!dialog.isConnected) return;
        const loaded = await load(true);
        if (!dialog.isConnected) return;
        if (loaded) out.textContent = tr('连接已保存', 'Connection saved');
        else
          out.textContent = tr(
            '连接已保存，但列表暂时无法刷新。可重新加载连接。',
            'Connection saved, but the list could not refresh. Reload connections.',
          );
      } catch (failure) {
        if (!dialog.isConnected) return;
        if (!metadataSaved) retry.hidden = false;
        const endpointChanged =
          metadataSaved &&
          !credentialSaved &&
          failure instanceof Error &&
          'code' in failure &&
          failure.code === 'INPUT_CONFLICT';
        out.textContent = endpointChanged
          ? tr(
              '连接地址已变化，密钥未保存。输入已保留，请重新读取连接并核对目标地址后再保存。',
              'The connection address changed. The credential was not saved. Your input is retained; reload the connection and verify its address before saving.',
            )
          : metadataSaved && !credentialSaved
            ? tr(
                '连接信息已保存，但密钥保存结果尚未确认。输入内容已保留，请核对后再重试保存。',
                'Connection details were saved, but the credential save result is unconfirmed. Your input is retained; check before saving again.',
              )
            : failure instanceof TypeError
              ? tr(
                  '连接保存结果尚未确认。输入已保留，请先核对连接列表。',
                  'The connection save result is unconfirmed. Your input is retained; check the connection list first.',
                )
              : failure instanceof Error
                ? failure.message
                : tr('保存失败，请重试。', 'Save failed. Retry.');
      } finally {
        busy = false;
        saving = false;
        snapshot.token = '';
        save.textContent = tr('保存连接', 'Save connection');
        lock();
      }
    })();
  });
  tools.addEventListener('click', () => {
    if (busy || loading || !selectedId) return;
    const id = selectedId;
    busy = true;
    lock();
    tools.textContent = tr('正在检查…', 'Inspecting…');
    out.textContent = tr('正在读取工具列表…', 'Loading tools…');
    void api(`/task-mcp/${id}/tools`)
      .then((value) => {
        out.textContent = JSON.stringify(value, null, 2);
      })
      .catch((failure) => {
        out.textContent =
          failure instanceof Error
            ? failure.message
            : tr('检查失败，请重试。', 'Inspection failed. Retry.');
      })
      .finally(() => {
        busy = false;
        tools.textContent = tr('检查工具', 'Inspect tools');
        lock();
      });
  });
  await load();
}
