import type { SourceCatalogEntry as SourceSummary } from '@omniweaver/collector-engine/contracts';
import type { WorkflowSummary } from './workflow-map';
import {
  workflowConnections,
  workflowOutputs,
  type ConnectionTable,
} from './workflow-projection';
import { activeLanguage } from './i18n';

export interface ManagedTopic {
  id: string;
  name: string;
  objective: string;
  taskIds: string[];
  researchTaskId?: string | null;
  researchTaskIds?: string[];
  views: { id: string; title: string; tableId: string }[];
}
type Workflow = Pick<
  WorkflowSummary,
  | 'id'
  | 'name'
  | 'enabled'
  | 'onCollection'
  | 'onTable'
  | 'onSchedule'
  | 'intervalSeconds'
  | 'lastRun'
  | 'dataFlow'
>;
interface Discovery {
  id: string;
  name: string;
  enabled: boolean;
  lastRun?: { id?: string; status: string; startedAt: string } | null;
}
type Read<T> = { state: 'loading' | 'error' } | { state: 'ready'; value: T };
type Activity = {
  kind: 'source' | 'workflow' | 'discovery';
  id: string;
  name: string;
  runId?: string;
  status: string;
  startedAt: string;
};
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const esc = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
const date = (value?: string | null) =>
  value && Number.isFinite(Date.parse(value))
    ? new Intl.DateTimeFormat(activeLanguage() === 'en' ? 'en' : 'zh-CN', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(value))
    : tr('尚未更新', 'Not updated yet');
const status = (value: string) =>
  ({
    succeeded: tr('已完成', 'Completed'),
    failed: tr('未完成', 'Unsuccessful'),
    partial: tr('部分完成', 'Partly completed'),
    running: tr('正在更新', 'Updating'),
    queued: tr('等待更新', 'Waiting'),
    cancelled: tr('已取消', 'Cancelled'),
    interrupted: tr('已中断', 'Interrupted'),
  })[value] ?? tr('状态待确认', 'Status unavailable');
const markup = (root: HTMLElement, html: string) => {
  if (root.innerHTML === html) return;
  const active = document.activeElement;
  const selector =
    active instanceof HTMLElement && root.contains(active)
      ? [
          'data-manager-source',
          'data-manager-activity',
          'data-object-id',
          'data-run-id',
          'data-topic-help',
          'data-manager-refresh',
        ]
          .filter((attribute) => active.hasAttribute(attribute))
          .map(
            (attribute) =>
              `[${attribute}="${CSS.escape(active.getAttribute(attribute)!)}"]`,
          )
          .join('')
      : '';
  root.innerHTML = html;
  if (
    selector &&
    !active?.isConnected &&
    document.activeElement === document.body
  )
    root.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
};
const hostname = (value: string) => {
  try {
    return new URL(value).hostname;
  } catch {
    return '';
  }
};
const needsAttention = (value?: string) =>
  ['failed', 'partial', 'interrupted'].includes(value ?? '');

/** Explain the owner's topic in everyday language; advanced changes use Chat. */
export class TopicManager {
  private visit = 0;
  private reload?: () => Promise<void>;
  refresh() {
    return this.reload?.();
  }
  private drafts = new Map<string, string>();

  constructor(
    private options: {
      enabled?: (id:string) => boolean;
      api: <T>(path: string) => Promise<T>;
      refresh?: () => void;
      loaded?: () => void;
      partial?: () => void;
      askAI: (topic: ManagedTopic, request: string) => void;
      openSource: (id: string, runId?: string) => void;
      openWorkflow: (id: string, runId?: string) => void;
      openDiscovery: (id: string) => void;
    },
  ) {}

  invalidate() {
    this.visit++;
  }

  render(root: HTMLElement, topic: ManagedTopic) {
    const visit = ++this.visit;
    const current = () => this.visit === visit && root.isConnected;
    const researchIds = this.options.enabled?.('research') === false ? [] :
      topic.researchTaskIds ??
      (topic.researchTaskId ? [topic.researchTaskId] : []);
    let workflows: Read<Workflow[]> = { state: 'loading' };
    let tables: Read<ConnectionTable[]> = { state: 'loading' };
    let sources: Read<SourceSummary[]> = { state: 'loading' };
    let discoveries: Read<Discovery[]> = { state: 'loading' };
    let expanded = false;
    let query = '';
    const objective =
      topic.objective ||
      tr(
        '还没有说明想关注什么。写下关注的内容，AI 就能更有针对性地帮你整理。',
        'Describe what you want to follow so AI can help organize the right information.',
      );
    const segments = Array.from(
      new Intl.Segmenter(activeLanguage(), { granularity: 'grapheme' }).segment(
        objective,
      ),
      (item) => item.segment,
    );
    const interest =
      segments.length > 180
        ? `<p class="topic-interest-text topic-interest-excerpt">${esc(segments.slice(0, 96).join(''))}…</p><details class="topic-interest-details"><summary><span class="topic-interest-expand">${tr('查看完整关注目标', 'Read the full goal')}</span><span class="topic-interest-collapse">${tr('收起关注目标', 'Show less')}</span></summary><p class="topic-interest-text">${esc(objective)}</p></details>`
        : `<p class="topic-interest-text">${esc(objective)}</p>`;
    root.innerHTML = `<div class="topic-manager-layout">
      <div class="topic-manager-main"><div class="topic-overview-connections" role="group" aria-label="${tr('专题关联', 'Topic connections')}"><button type="button" data-topic-panel="flows"><span>${tr('工作流', 'Workflows')}</span><strong>${topic.taskIds.length} ${tr('个关联流程', 'linked workflows')}</strong></button><button type="button" data-topic-panel="discovery"><span>${tr('来源发现', 'Source discovery')}</span><strong>${researchIds.length} ${tr('个发现任务', 'discovery tasks')}</strong></button><button type="button" data-topic-panel="publish"><span>${tr('内容展示', 'Content presentation')}</span><strong>${topic.views.length} ${tr('个内容视图', 'content views')}</strong></button></div>
        <section class="topic-manager-section topic-interest"><header><h2>${tr('关注内容', 'What you follow')}</h2><button type="button" class="text-button" data-topic-edit aria-label="${tr('修改关注内容', 'Edit interests')}">${tr('修改', 'Edit')}</button></header>${interest}</section>
        <section class="topic-manager-section"><header><h2>${tr('信息来源', 'Information sources')}</h2><button type="button" class="text-button" data-topic-help="sources">${tr('添加来源', 'Add sources')} <span aria-hidden="true">↗</span></button></header><div data-topic-source-state></div><div class="topic-manager-source-search" hidden><input type="search" aria-label="${tr('查找信息来源', 'Find a source')}" placeholder="${tr('按名称或网址查找…', 'Search by name or address…')}"></div><div data-topic-source-list></div><button type="button" class="text-button topic-source-more" data-topic-source-more hidden></button></section>
        <section class="topic-manager-section"><header><h2>${tr('更新情况', 'Updates')}</h2><button type="button" class="text-button" data-manager-refresh>${tr('刷新状态', 'Refresh status')}</button></header><div data-topic-update-state role="status"></div><details class="topic-recent-updates"><summary>${tr('最近更新记录', 'Recent update activity')}</summary><div data-topic-recent></div></details></section>
      </div>
      <aside class="topic-manager-assistant" aria-label="${tr('通过 AI 调整专题', 'Adjust this topic with AI')}"><span class="topic-ai-mark" aria-hidden="true">✦</span><h2>${tr('想调整什么？', 'What would you like to change?')}</h2><p>${tr('直接说你的想法，AI 会结合这个专题帮你调整。', 'Describe what you need. AI will work with this topic’s existing setup.')}</p><form data-topic-ai-form><label class="sr-only" for="topic-ai-${topic.id}">${tr('告诉 AI 你想怎么调整', 'Tell AI what to change')}</label><textarea id="topic-ai-${topic.id}" name="request" rows="4" maxlength="4000" required placeholder="${tr('例如：只关注原创内容，每天整理一份简报…', 'For example: focus on original reporting and prepare a daily briefing…')}">${esc(this.drafts.get(topic.id) ?? '')}</textarea><button type="submit" class="button primary">${tr('与 AI 讨论', 'Discuss with AI')} <span aria-hidden="true">↗</span></button></form><div class="topic-ai-suggestions"><button type="button" data-topic-help="updates">${tr('调整更新方式', 'Change how it updates')} <span aria-hidden="true">↗</span></button><button type="button" data-topic-help="page">${tr('改变页面样式', 'Change the page design')} <span aria-hidden="true">↗</span></button></div></aside>
    </div>`;
    if (this.options.enabled?.('research') === false)
      root.querySelector('[data-topic-panel="discovery"]')?.remove();
    if (this.options.enabled?.('collection') === false)
      root.querySelector('[data-topic-help="sources"]')?.remove();
    const help = (intent: string) => {
      const requests: Record<string, string> = {
        sources: tr(
          '我想为这个专题添加或调整信息来源。请先查看现有来源和关注目标，再帮我找到合适的来源。',
          'Help me add or adjust information sources for this topic. First inspect its existing sources and interests.',
        ),
        updates: tr(
          '我想调整这个专题的更新方式。请先用通俗的话说明目前如何更新，再帮我调整。',
          'Help me change how this topic updates. First explain its current behavior in plain language.',
        ),
        page: tr(
          '我想调整这个专题的内容页面。请先查看当前页面和可用内容，再帮我设计。平台管理功能留在内容页面之外。',
          'Help me redesign this topic’s content page. Inspect the current presentation and available content first. Keep platform controls outside the content page.',
        ),
        repair: tr(
          '这个专题有信息未能完成更新。请读取当前实际记录，帮我检查原因，并用通俗的话说明影响和下一步。',
          'Some updates for this topic did not finish. Inspect the current evidence and explain the impact and next steps in plain language.',
        ),
      };
      this.options.askAI(topic, requests[intent] ?? intent);
    };
    const form = root.querySelector<HTMLFormElement>('[data-topic-ai-form]')!;
    form.addEventListener('input', () =>
      this.drafts.set(topic.id, form.querySelector('textarea')!.value),
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const request = form.querySelector('textarea')!.value.trim();
      if (request) this.options.askAI(topic, request);
    });
    root.addEventListener('click', (event) => {
      const button = (event.target as Element).closest<HTMLButtonElement>(
        'button',
      );
      if (!button) return;
      if (button.dataset.topicHelp) help(button.dataset.topicHelp);
      if (button.dataset.managerSource)
        this.options.openSource(button.dataset.managerSource);
      if (button.dataset.managerActivity) {
        const { managerActivity: kind, objectId, runId } = button.dataset;
        if (kind === 'source') this.options.openSource(objectId!, runId);
        if (kind === 'workflow') this.options.openWorkflow(objectId!, runId);
        if (kind === 'discovery') this.options.openDiscovery(objectId!);
      }
      if (button.hasAttribute('data-topic-source-more')) {
        expanded = !expanded;
        paintSources();
      }
      if (button.hasAttribute('data-manager-refresh')) void load(button);
    });
    root
      .querySelector<HTMLInputElement>('input[type="search"]')!
      .addEventListener('input', (event) => {
        query = (event.target as HTMLInputElement).value
          .trim()
          .toLocaleLowerCase();
        paintSources();
      });
    const unavailable = (message: string) =>
      `<p class="topic-manager-muted">${message} <button type="button" class="text-button" data-manager-refresh>${tr('重试', 'Retry')}</button></p>`;
    const scopedWorkflows = (): Workflow[] | undefined => {
      if (workflows.state !== 'ready' || tables.state !== 'ready') return;
      const tasks = workflows.value;
      const connections = tables.value;
      if (topic.taskIds.some((id) => !tasks.some((task) => task.id === id)))
        return;
      const upstream = new Set([
        ...topic.taskIds,
        ...tasks
          .filter((task) =>
            topic.views.some((view) =>
              workflowOutputs(task, connections).includes(view.tableId),
            ),
          )
          .map((task) => task.id),
      ]);
      const edges = workflowConnections(workflows.value, tables.value);
      let changed = true;
      while (changed) {
        changed = false;
        for (const edge of edges)
          if (upstream.has(edge.to) && !upstream.has(edge.from)) {
            upstream.add(edge.from);
            changed = true;
          }
      }
      return tasks.filter((task) => upstream.has(task.id));
    };
    const scopedSources = ():
      { items: SourceSummary[]; all: boolean } | undefined => {
      const tasks = scopedWorkflows();
      if (!tasks || sources.state !== 'ready') return;
      const inputs = tasks
        .filter((task) => task.onCollection)
        .map((task) => task.onCollection!);
      return {
        items: sources.value.filter((source) =>
          inputs.some(
            (input) =>
              !input.sourceIds.length || input.sourceIds.includes(source.id),
          ),
        ),
        all: inputs.some((input) => !input.sourceIds.length),
      };
    };
    const paintSources = () => {
      if (!current()) return;
      const note = root.querySelector<HTMLElement>(
        '[data-topic-source-state]',
      )!;
      const list = root.querySelector<HTMLElement>('[data-topic-source-list]')!;
      const search = root.querySelector<HTMLElement>(
        '.topic-manager-source-search',
      )!;
      const more = root.querySelector<HTMLButtonElement>(
        '[data-topic-source-more]',
      )!;
      const scope = scopedSources();
      const selected = scope?.items;
      if (!selected) {
        const loading = [workflows, tables, sources].some(
          (read) => read.state === 'loading',
        );
        note.innerHTML = loading
          ? `<p class="topic-manager-muted" role="status">${tr('正在读取信息来源…', 'Loading information sources…')}</p>`
          : unavailable(
              tr(
                '暂时无法确认信息来源。',
                'Information sources could not be confirmed.',
              ),
            );
        list.replaceChildren();
        search.hidden = true;
        more.hidden = true;
        return;
      }
      const all = scope!.all;
      const noteMarkup = !selected.length
        ? `<p class="topic-manager-muted">${tr('这里还没有可查看的信息来源。可以让 AI 帮你添加或确认来源。', 'There are no information sources to show yet. Ask AI to add or check sources for this topic.')}</p>`
        : all
          ? `<p class="topic-manager-muted">${tr('内容会从平台已连接的来源中筛选，实际收录由专题的整理方式决定。', 'This topic selects content from connected platform sources according to its saved processing rules.')}</p>`
          : '';
      markup(note, noteMarkup);
      search.hidden = selected.length <= 8;
      const matching = selected.filter((source) =>
        (source.name + ' ' + hostname(source.url))
          .toLocaleLowerCase()
          .includes(query),
      );
      const visible = expanded || query ? matching : matching.slice(0, 6);
      const listMarkup =
        visible
          .map((source) => {
            const state = source.running
              ? tr('正在更新', 'Updating')
              : !source.enabled
                ? tr('已暂停', 'Paused')
                : needsAttention(source.lastRun?.status)
                  ? tr('需要检查', 'Needs attention')
                  : tr('已连接', 'Connected');
            return `<article class="topic-simple-source"><span class="topic-source-initial" aria-hidden="true">${esc(Array.from(source.name)[0] ?? '•')}</span><div><button type="button" data-manager-source="${esc(source.id)}">${esc(source.name)}</button><p>${esc(hostname(source.url))}${source.lastSuccessAt ? ' · ' + tr('最近获取 ', 'Last collected ') + date(source.lastSuccessAt) : ''}</p></div><span class="topic-source-status${needsAttention(source.lastRun?.status) && source.enabled ? ' attention' : ''}">${state}</span></article>`;
          })
          .join('') ||
        (query
          ? `<p class="topic-manager-muted">${tr('没有找到匹配的来源。', 'No matching sources.')}</p>`
          : '');
      markup(list, listMarkup);
      more.hidden = matching.length <= 6 || Boolean(query);
      more.textContent = expanded
        ? tr('收起来源', 'Show fewer sources')
        : tr(
            `查看全部 ${matching.length} 个来源`,
            `Show all ${matching.length} sources`,
          );
    };
    const paintUpdates = () => {
      if (!current()) return;
      const target = root.querySelector<HTMLElement>(
        '[data-topic-update-state]',
      )!;
      if (
        workflows.state !== 'ready' ||
        tables.state !== 'ready' ||
        discoveries.state !== 'ready'
      ) {
        target.innerHTML = [workflows, tables, discoveries].some(
          (read) => read.state === 'loading',
        )
          ? `<p class="topic-manager-muted">${tr('正在读取更新情况…', 'Loading update status…')}</p>`
          : unavailable(
              tr(
                '暂时无法确认更新情况。',
                'Update status could not be confirmed.',
              ),
            );
        return;
      }
      const tasks = scopedWorkflows();
      const research = discoveries.value.filter((task) =>
        researchIds.includes(task.id),
      );
      if (!tasks || research.length !== researchIds.length) {
        target.innerHTML = unavailable(
          tr(
            '部分更新设置暂时无法读取。',
            'Some update settings are unavailable.',
          ),
        );
        return;
      }
      const failed =
        tasks.some((task) => needsAttention(task.lastRun?.status)) ||
        research.some((task) => needsAttention(task.lastRun?.status)) ||
        scopedSources()?.items.some(
          (source) => source.enabled && needsAttention(source.lastRun?.status),
        );
      const active = tasks.some(
        (task) =>
          task.enabled &&
          (task.onCollection ||
            task.onTable ||
            task.onSchedule ||
            task.intervalSeconds),
      );
      const finding = research.some((task) => task.enabled);
      const title = failed
        ? tr('有更新需要检查', 'Some updates need attention')
        : active
          ? tr('已开启自动整理', 'Automatic processing is on')
          : finding
            ? tr('正在持续寻找信息来源', 'Ongoing source discovery is on')
            : tr('尚未安排自动更新', 'Automatic updates are not configured');
      const detail = failed
        ? tr(
            '部分信息未能完成更新，已有内容仍可查看。',
            'Some updates did not finish. Existing content remains available.',
          )
        : active
          ? tr(
              '专题会按已有安排整理新信息。',
              'New information is processed according to this topic’s saved setup.',
            )
          : finding
            ? tr(
                'AI 会按已有安排寻找合适的新来源。',
                'AI looks for suitable sources according to the saved schedule.',
              )
            : tr(
                '可以让 AI 按你的需要安排更新。',
                'Ask AI to arrange updates that suit your needs.',
              );
      markup(
        target,
        `<div class="topic-update-summary${failed ? ' attention' : ''}"><span class="topic-update-dot" aria-hidden="true"></span><div><strong>${title}</strong><p>${detail}</p></div></div>${failed ? `<button type="button" class="text-button" data-topic-help="repair">${tr('请 AI 帮我检查', 'Ask AI to check')} <span aria-hidden="true">↗</span></button>` : ''}`,
      );
    };
    const paintActivity = () => {
      if (!current()) return;
      const entries: Activity[] = [];
      const selected = scopedSources()?.items;
      for (const task of scopedWorkflows() ?? [])
        if (task.lastRun?.startedAt)
          entries.push({
            kind: 'workflow',
            id: task.id,
            name: task.name,
            runId: task.lastRun.id,
            status: task.lastRun.status,
            startedAt: task.lastRun.startedAt,
          });
      if (discoveries.state === 'ready')
        for (const task of discoveries.value.filter((task) =>
          researchIds.includes(task.id),
        ))
          if (task.lastRun)
            entries.push({
              kind: 'discovery',
              id: task.id,
              name: task.name,
              status: task.lastRun.status,
              startedAt: task.lastRun.startedAt,
            });
      for (const source of selected ?? [])
        if (source.lastRun?.startedAt)
          entries.push({
            kind: 'source',
            id: source.id,
            name: source.name,
            runId: source.lastRun.id,
            status: source.lastRun.status,
            startedAt: source.lastRun.startedAt,
          });
      entries.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
      const unknown =
        workflows.state !== 'ready' ||
        discoveries.state !== 'ready' ||
        !selected;
      markup(
        root.querySelector<HTMLElement>('[data-topic-recent]')!,
        (unknown
          ? `<p class="topic-manager-muted">${tr('部分记录仍在读取或暂不可用。', 'Some records are loading or unavailable.')}</p>`
          : '') +
          entries
            .slice(0, 10)
            .map(
              (entry) =>
                `<article class="topic-update-entry"><div><strong>${esc(entry.name)}</strong><p>${date(entry.startedAt)} · ${status(entry.status)}</p></div><button type="button" class="text-button" data-manager-activity="${entry.kind}" data-object-id="${esc(entry.id)}"${entry.runId ? ` data-run-id="${esc(entry.runId)}"` : ''} aria-label="${tr('查看详情：', 'View details: ')}${esc(entry.name)}">${tr('详情', 'Details')}</button></article>`,
            )
            .join('') +
          (!unknown && !entries.length
            ? `<p class="topic-manager-muted">${tr('还没有更新记录。', 'No updates have been recorded yet.')}</p>`
            : ''),
      );
    };
    const paint = () => {
      paintSources();
      paintUpdates();
      paintActivity();
    };
    let generation = 0;
    const load = async (button?: HTMLButtonElement) => {
      const run = ++generation;
      if (button) this.options.refresh?.();
      const label = button?.textContent ?? '';
      const refresh = root.querySelector<HTMLButtonElement>(
        '.topic-manager-section > header [data-manager-refresh]',
      )!;
      button?.focus({ preventScroll: true });
      const ownsFocus = button === document.activeElement;
      const valid = () => current() && run === generation;
      if (button) {
        button.disabled = true;
        button.textContent = tr('正在刷新…', 'Refreshing…');
        refresh.disabled = true;
        refresh.textContent = tr('正在刷新…', 'Refreshing…');
      }
      const connected = Boolean(topic.taskIds.length || topic.views.length);
      workflows = connected
        ? workflows.state === 'ready'
          ? workflows
          : { state: 'loading' }
        : { state: 'ready', value: [] };
      tables = connected
        ? tables.state === 'ready'
          ? tables
          : { state: 'loading' }
        : { state: 'ready', value: [] };
      sources = connected
        ? sources.state === 'ready'
          ? sources
          : { state: 'loading' }
        : { state: 'ready', value: [] };
      discoveries = researchIds.length
        ? discoveries.state === 'ready'
          ? discoveries
          : { state: 'loading' }
        : { state: 'ready', value: [] };
      paint();
      const read = async <T>(
        path: string,
        unwrap: (data: T) => void,
        fail: () => void,
      ) => {
        try {
          const data = await this.options.api<T>(path);
          if (valid()) unwrap(data);
        } catch {
          if (valid()) fail();
        } finally {
          if (valid()) {
            paint();
            this.options.partial?.();
          }
        }
      };
      await Promise.allSettled([
        connected
          ? read<{ items: Workflow[] }>(
              '/tasks',
              (data) => {
                if (!Array.isArray(data.items)) throw Error();
                workflows = { state: 'ready', value: data.items };
              },
              () => (workflows = { state: 'error' }),
            )
          : Promise.resolve(),
        connected
          ? read<{ items: ConnectionTable[] }>(
              '/tables',
              (data) => {
                if (!Array.isArray(data.items)) throw Error();
                tables = { state: 'ready', value: data.items };
              },
              () => (tables = { state: 'error' }),
            )
          : Promise.resolve(),
        connected
          ? read<{ sources: SourceSummary[] }>(
              '/sources/catalog',
              (data) => {
                if (!Array.isArray(data.sources)) throw Error();
                sources = { state: 'ready', value: data.sources };
              },
              () => (sources = { state: 'error' }),
            )
          : Promise.resolve(),
        researchIds.length
          ? read<{ items: Discovery[] }>(
              '/research/tasks',
              (data) => {
                if (!Array.isArray(data.items)) throw Error();
                discoveries = { state: 'ready', value: data.items };
              },
              () => (discoveries = { state: 'error' }),
            )
          : Promise.resolve(),
      ]);
      if (valid()) this.options.loaded?.();
      if (valid()) {
        if (button?.isConnected) {
          button.disabled = false;
          button.textContent = label;
        }
        refresh.disabled = false;
        refresh.textContent = tr('刷新状态', 'Refresh status');
      }
      if (
        valid() &&
        ownsFocus &&
        (document.activeElement === button ||
          document.activeElement === document.body)
      )
        root
          .querySelector<HTMLButtonElement>('[data-manager-refresh]')
          ?.focus({ preventScroll: true });
    };
    this.reload = () => load();
    void load();
  }
}
