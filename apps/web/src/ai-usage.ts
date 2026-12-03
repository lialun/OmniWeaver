import {
  modules,
  moduleLabel,
  phaseLabel,
  statusLabel,
  reasonLabel,
  tr,
  n,
  fmt,
  compact,
  divide,
  pct,
  total,
  known,
  cacheRate,
  coverage,
  cacheState,
  extraTokens,
  failureTokens,
  localDate,
  dateLabel,
  timeline,
  type Metrics,
  type Group,
  type Summary,
  type Calls,
  type Metric,
} from './ai-usage-view';
import './ai-usage.css';
type Dimension = 'task' | 'node' | 'source' | 'phase' | 'operation' | 'model';
type View = 'consumption' | 'cache' | 'reliability';
type Focus = 'all' | 'failed' | 'extra' | 'missing' | 'cache_miss';
interface Scope {
  module: string;
  taskId?: string;
  nodeId?: string;
  sourceId?: string;
  phase?: string;
  operationId?: string;
  model?: string;
}
interface UsageLevel {
  scope: Scope;
  dimension: Dimension;
  detail: Summary;
}
interface ExpandedLevel extends UsageLevel {
  key: string;
  label: string;
}
const dimensionLabel = (key: Dimension) =>
  ({
    task: tr('任务', 'Tasks'),
    node: tr('节点', 'Nodes'),
    source: tr('数据源', 'Sources'),
    phase: tr('调用场景', 'Scenes'),
    operation: tr('单次运行', 'Operations'),
    model: tr('模型', 'Models'),
  })[key];
export class AiUsageWorkspace {
  private summary?: Summary;
  private detail?: Summary;
  private calls?: Calls;
  private scope: Scope | undefined = { module: 'task' };
  private parents: ExpandedLevel[] = [];
  private dimension: Dimension = 'task';
  private view: View = 'consumption';
  private focus: Focus = 'all';
  private showRequests = false;
  private openDetails = new Set<string>();
  private offset = 0;
  private sort = 'time';
  private days: number | null = 7;
  private from = new Date(Date.now() - 7 * 86400000).toISOString();
  private to = new Date().toISOString();
  private model = '';
  private customRange = false;
  private loading = false;
  private error = '';
  private request = 0;
  private timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  constructor(
    private root: HTMLElement,
    private api: <T>(path: string) => Promise<T>,
    private escape: (value: unknown) => string,
  ) {
    root.addEventListener(
      'toggle',
      (event) => {
        if (
          event.target instanceof HTMLDetailsElement &&
          event.target.classList.contains('au-scope-details')
        )
          if (event.target.open)
            this.openDetails.add(event.target.dataset.detailsKey ?? '');
          else this.openDetails.delete(event.target.dataset.detailsKey ?? '');
      },
      true,
    );
    root.addEventListener('click', (event) => {
      const b = (event.target as Element).closest<HTMLButtonElement>('button');
      if (
        !b ||
        b.disabled ||
        (this.loading && b.dataset.usageCollapse === undefined)
      )
        return;
      if (b.dataset.usageCollapse !== undefined) {
        this.collapse(Number(b.dataset.usageCollapse));
        return;
      }
      if (b.dataset.usageView) {
        this.view = b.dataset.usageView as View;
        this.render();
        this.restoreFocus(`[data-usage-view="${this.view}"]`);
        return;
      }
      if (b.dataset.usageDays) {
        this.days = Number(b.dataset.usageDays);
        this.customRange = false;
        this.offset = 0;
        void this.refresh(true);
        return;
      }
      if (b.dataset.usageType) {
        this.selectType(
          b.dataset.usageType,
          b.dataset.usageInvestigate as Focus | undefined,
        );
        return;
      }
      if (b.dataset.usageGroup) {
        const depth = Number(b.dataset.usageDepth ?? this.parents.length);
        const parent = this.parents[depth];
        const level =
          parent ??
          (this.scope && this.detail
            ? {
                scope: this.scope,
                dimension: this.dimension,
                detail: this.detail,
              }
            : undefined);
        const g = level?.detail.groups.find(
          (g) => g.key === b.dataset.usageGroup,
        );
        if (g && level) {
          if (parent?.key === g.key) this.collapse(depth);
          else {
            if (parent) this.restoreLevel(depth);
            this.drill(g);
          }
        }
        return;
      }
      if (b.dataset.usagePage) {
        this.offset = Math.max(0, this.offset + Number(b.dataset.usagePage));
        void this.refresh();
        return;
      }
      if (b.dataset.usageAction === 'overview') {
        this.parents = [];
        this.scope = undefined;
        this.resetCalls();
        this.loadScope();
        return;
      }
      if (b.dataset.usageAction === 'refresh') void this.refresh(true);
      if (b.dataset.usageAction === 'custom') {
        this.customRange = !this.customRange;
        this.render();
      }
    });
    root.addEventListener('change', (event) => {
      const el = event.target;
      if (!(el instanceof HTMLSelectElement) || this.loading) return;
      if (el.name === 'dimension') {
        if (this.parents.length) this.restoreLevel(0);
        this.dimension = el.value as Dimension;
        this.resetCalls();
        void this.refresh();
      }
      if (el.name === 'model') {
        this.model = el.value;
        if (this.scope?.model) {
          const modelParent = this.parents.findIndex((p) => p.scope.model);
          this.restoreLevel(
            modelParent >= 0 ? modelParent - 1 : this.parents.length - 1,
          );
        }
        this.resetCalls();
        this.offset = 0;
        void this.refresh();
      }
    });
    root.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!(event.target instanceof HTMLFormElement)) return;
      const data = new FormData(event.target);
      const from = new Date(String(data.get('from'))),
        to = new Date(String(data.get('to')));
      if (
        !Number.isFinite(+from) ||
        !Number.isFinite(+to) ||
        from >= to ||
        +to - +from > 366 * 86400000
      ) {
        this.error = tr(
          '请选择有效的时间范围，最长 366 天。',
          'Choose a valid range of up to 366 days.',
        );
        this.render();
        return;
      }
      this.from = from.toISOString();
      this.to = to.toISOString();
      this.days = null;
      this.customRange = false;
      this.offset = 0;
      void this.refresh();
    });
  }
  private restoreFocus(selector: string) {
    this.root
      .querySelector<HTMLElement>(selector)
      ?.focus({ preventScroll: true });
  }
  private resetCalls() {
    this.calls = undefined;
    this.focus = 'all';
    this.offset = 0;
    this.showRequests = this.dimension === 'operation';
  }
  private selectType(module: string, focus?: Focus) {
    this.scope = { module };
    this.dimension =
      module === 'task' || module === 'research'
        ? 'task'
        : module === 'repair'
          ? 'source'
          : 'phase';
    this.parents = [];
    this.resetCalls();
    if (focus) {
      this.focus = focus;
      this.showRequests = true;
    }
    this.loadScope();
  }
  private loadScope() {
    void this.refresh();
  }
  private restoreLevel(index: number) {
    const parent = this.parents[Math.max(0, index)];
    if (!parent) return;
    this.scope = { ...parent.scope };
    this.dimension = parent.dimension;
    this.detail = parent.detail;
    this.parents = this.parents.slice(0, Math.max(0, index));
    this.resetCalls();
  }
  private collapse(index: number) {
    const key = this.parents[index]?.key;
    this.restoreLevel(index);
    ++this.request; // A collapsed branch cannot be reopened by a late response.
    this.loading = false;
    this.error = '';
    this.render();
    if (key)
      this.restoreFocus(
        `.au-drill-link[data-usage-depth="${index}"][data-usage-group="${CSS.escape(key)}"]`,
      );
  }
  private groupName(g: Group, dimension = this.dimension) {
    if (dimension === 'phase') return phaseLabel(g.key);
    if (dimension === 'operation')
      return g.latest_at
        ? tr(
            `${g.label ? g.label + ' · ' : ''}${dateLabel(g.latest_at)} 的操作`,
            `${g.label ? g.label + ' · ' : ''}Operation at ${dateLabel(g.latest_at)}`,
          )
        : tr('运行记录', 'Operation');
    if (g.label) return g.label;
    return g.key === 'unassigned'
      ? tr('未关联记录', 'Unlinked calls')
      : tr(
          `${dimensionLabel(dimension)}记录已删除`,
          `Deleted ${dimensionLabel(dimension).toLowerCase()} record`,
        );
  }
  private drill(g: Group) {
    if (!this.scope || this.scope.operationId || g.key === 'unassigned') return;
    const label = this.groupName(g);
    const scope = { ...this.scope };
    if (!this.detail) return;
    this.parents.push({
      scope: { ...this.scope },
      dimension: this.dimension,
      detail: this.detail,
      key: g.key,
      label,
    });
    if (this.dimension === 'task') {
      scope.taskId = g.key;
      this.dimension = scope.module === 'task' ? 'node' : 'phase';
    } else if (this.dimension === 'node') {
      scope.nodeId = g.key;
      this.dimension = 'operation';
    } else if (this.dimension === 'source') {
      scope.sourceId = g.key;
      this.dimension = 'phase';
    } else if (this.dimension === 'phase') {
      scope.phase = g.key.slice(g.key.indexOf('.') + 1);
      this.dimension = 'operation';
    } else if (this.dimension === 'model') {
      scope.model = g.key;
      this.dimension = scope.phase ? 'operation' : 'phase';
    } else {
      scope.operationId = g.key;
    }
    this.scope = scope;
    this.resetCalls();
    if (this.dimension === 'operation') this.showRequests = true;
    this.loadScope();
  }
  async refresh(updateWindow = false) {
    const active = document.activeElement;
    const focusAttribute =
      active instanceof HTMLElement && this.root.contains(active)
        ? active
            .getAttributeNames()
            .find((name) => name.startsWith('data-usage-') || name === 'name')
        : undefined;
    const focusSelector =
      focusAttribute && active instanceof HTMLElement
        ? `[${focusAttribute}="${CSS.escape(active.getAttribute(focusAttribute)!)}"]`
        : undefined;
    const request = ++this.request;
    if (updateWindow && this.days !== null) {
      this.to = new Date().toISOString();
      this.from = new Date(
        Date.parse(this.to) - this.days * 86400000,
      ).toISOString();
    }
    const base = new URLSearchParams({
      from: this.from,
      to: this.to,
      timezone: this.timezone,
      bucket: this.bucket(),
    });
    if (this.model) base.set('model', this.model);
    const scoped = new URLSearchParams(base);
    for (const [key, value] of Object.entries(this.scope ?? {}))
      if (value) scoped.set(key, value);
    const calls = new URLSearchParams(scoped);
    calls.set('offset', String(this.offset));
    calls.set('limit', '20');
    calls.set('sort', this.sort);
    if (this.focus === 'failed') calls.set('status', 'failed');
    if (this.focus === 'extra') calls.set('extra', 'only');
    if (this.focus === 'missing') calls.set('usage', 'missing');
    if (this.focus === 'cache_miss') calls.set('cache', 'miss');
    this.loading = true;
    this.error = '';
    this.detail = undefined;
    this.calls = undefined;
    this.render();
    try {
      const [summary, detail, records, parentDetails] = await Promise.all([
        this.api<Summary>(`/ai/usage/summary?${base}&groupBy=module`),
        this.scope
          ? this.api<Summary>(
              `/ai/usage/summary?${scoped}&groupBy=${this.dimension}`,
            )
          : undefined,
        this.scope && this.showRequests
          ? this.api<Calls>(`/ai/usage/calls?${calls}`)
          : undefined,
        Promise.all(
          this.parents.map((parent) => {
            const params = new URLSearchParams(base);
            for (const [key, value] of Object.entries(parent.scope))
              if (value) params.set(key, value);
            params.set('groupBy', parent.dimension);
            return this.api<Summary>(`/ai/usage/summary?${params}`);
          }),
        ),
      ]);
      if (request !== this.request) return;
      this.summary = summary;
      this.detail = detail;
      this.calls = records;
      this.parents.forEach((p, i) => (p.detail = parentDetails[i]));
      const missing = this.parents.findIndex(
        (p) => !p.detail.groups.some((g) => g.key === p.key),
      );
      if (missing >= 0) this.restoreLevel(missing);
    } catch {
      if (request === this.request) {
        if (!this.parents.length) this.summary = undefined;
        this.detail = undefined;
        this.calls = undefined;
        this.error = tr(
          '用量数据暂时无法读取，请重试。',
          'Usage data could not be loaded. Please retry.',
        );
      }
    } finally {
      if (request === this.request) {
        this.loading = false;
        this.render();
        if (focusSelector) this.restoreFocus(focusSelector);
      }
    }
  }
  private bucket(): 'hour' | 'day' {
    return Date.parse(this.to) - Date.parse(this.from) <= 2 * 86400000
      ? 'hour'
      : 'day';
  }
  private rows() {
    const groups = this.summary?.groups ?? [];
    return Object.keys(modules)
      .filter(
        (key) =>
          key !== 'unclassified' ||
          groups.some((g) => g.key === key && n(g, 'requests')),
      )
      .map(
        (key) =>
          groups.find((g) => g.key === key) ?? {
            key,
            requests: 0,
            operations: 0,
          },
      )
      .sort(
        (a, b) =>
          Number(Boolean(n(b, 'requests'))) -
            Number(Boolean(n(a, 'requests'))) ||
          (total(b) ?? -1) - (total(a) ?? -1) ||
          n(b, 'requests') - n(a, 'requests'),
      );
  }
  private detailsAttributes(scope?: Scope) {
    const key = JSON.stringify(scope ?? {});
    return `data-details-key="${this.escape(key)}" ${this.openDetails.has(key) ? 'open' : ''}`;
  }
  private metricValue(m: Metrics, key: Metric, reported: Metric) {
    return fmt(known(m, key, reported));
  }
  private cell(main: string, sub = '', className = '') {
    return `<span class="au-value ${className}">${main}</span>${sub ? `<small>${sub}</small>` : ''}`;
  }
  private viewTabs() {
    return `<div class="au-tabs" role="group" aria-label="${tr('排名指标', 'Ranking metrics')}">${(['consumption', 'cache', 'reliability'] as View[]).map((view) => `<button type="button" data-usage-view="${view}" aria-pressed="${this.view === view}">${{ consumption: tr('消耗', 'Tokens'), cache: tr('缓存', 'Cache'), reliability: tr('可靠性', 'Reliability') }[view]}</button>`).join('')}</div>`;
  }
  private rankingTable(
    groups: Group[],
    types = false,
    level?: UsageLevel,
    depth = 0,
  ) {
    const scope = level?.scope ?? this.scope;
    const dimension = level?.dimension ?? this.dimension;
    const detail = level?.detail ?? this.detail;
    const parent = types ? this.summary?.totals : detail?.totals;
    const parentTotal = parent ? total(parent) : null;
    const headings =
      this.view === 'consumption'
        ? [
            tr('已知 token', 'Reported tokens'),
            tr('用量占比', 'Usage share'),
            tr('模型请求', 'Requests'),
          ]
        : this.view === 'cache'
          ? [
              tr('缓存读取', 'Cache read'),
              tr('Token 命中率', 'Token hit rate'),
              tr('上报覆盖率', 'Reporting coverage'),
            ]
          : [
              tr('失败请求', 'Failed calls'),
              tr('失败率', 'Failure rate'),
              tr('用量不完整', 'Incomplete usage'),
            ];
    const rows = groups
      .map((g) => {
        const name = types ? moduleLabel(g.key) : this.groupName(g, dimension);
        const sum = total(g);
        const share =
          sum !== null && parentTotal !== null
            ? divide(sum, parentTotal)
            : null;
        const primary =
          this.view === 'consumption'
            ? compact(sum)
            : this.view === 'cache'
              ? compact(
                  known(g, 'cache_read_tokens', 'cache_reported_requests'),
                )
              : fmt(n(g, 'failed'));
        const ratio =
          this.view === 'consumption'
            ? share
            : this.view === 'cache'
              ? cacheRate(g)
              : divide(n(g, 'failed'), n(g, 'requests'));
        const last =
          this.view === 'consumption'
            ? fmt(n(g, 'requests'))
            : this.view === 'cache'
              ? pct(coverage(g))
              : fmt(n(g, 'unknown_requests'));
        const next: Dimension | undefined =
          dimension === 'task'
            ? scope?.module === 'task'
              ? 'node'
              : 'phase'
            : dimension === 'operation'
              ? undefined
              : dimension === 'model' || dimension === 'source'
                ? scope?.phase
                  ? 'operation'
                  : 'phase'
                : 'operation';
        const action = types
          ? this.nextLabel(g.key)
          : next
            ? this.nextLabel(scope!.module, next)
            : tr('查看请求', 'View requests');
        const attr = types
          ? `data-usage-type="${this.escape(g.key)}"`
          : `data-usage-group="${this.escape(g.key)}" data-usage-depth="${depth}" aria-expanded="${this.parents[depth]?.key === g.key}" aria-controls="au-inline-${depth}"`;
        const linked = types || g.key !== 'unassigned';
        const warning = n(g, 'unknown_requests')
          ? tr(
              `${fmt(n(g, 'unknown_requests'))} 次无完整用量`,
              `${fmt(n(g, 'unknown_requests'))} incomplete calls`,
            )
          : '';
        return `<tr ${types ? `data-usage-row="${this.escape(g.key)}"` : ''}><th scope="row">${linked ? `<button type="button" class="au-name" ${attr}>${types ? `<i style="--type-color:${modules[g.key].color}"></i>` : ''}<span>${this.escape(name)}</span></button>` : this.escape(name)}${warning ? `<small class="au-row-note">${warning}</small>` : ''}</th><td class="au-token-cell"><span class="au-number" title="${sum === null ? tr('用量未上报', 'Usage unreported') : this.view === 'consumption' ? fmt(sum) : ''}">${primary}</span><small class="au-mobile-share">${ratio === null ? tr('占比未知', 'Share unknown') : pct(ratio) + (this.view === 'consumption' ? tr(' 占比', ' share') : '')}</small></td><td class="au-ratio-cell"><span>${pct(ratio)}</span>${ratio !== null ? `<span class="au-share"><i style="width:${Math.min(100, Math.max(0, ratio * 100))}%"></i></span>` : `<small>${tr('无法计算', 'Unavailable')}</small>`}</td><td class="au-count-cell">${last}</td><td class="au-action-cell">${linked ? `<button type="button" class="au-drill-link" ${attr} aria-label="${this.escape((this.parents[depth]?.key === g.key && !types ? tr('收起', 'Collapse') : tr('展开', 'Expand')) + ' · ' + action + '：' + name)}"><span>${this.parents[depth]?.key === g.key && !types ? tr('收起', 'Collapse') : tr('展开', 'Expand')}</span><b aria-hidden="true">${this.parents[depth]?.key === g.key && !types ? '−' : '+'}</b></button>` : `<span class="au-row-note">${tr('未关联', 'Unlinked')}</span>`}</td></tr>${!types && this.parents[depth]?.key === g.key ? `<tr class="au-inline-row"><td colspan="5">${this.inlinePanel(depth)}</td></tr>` : ''}`;
      })
      .join('');
    return `<div class="au-table-scroll ${dimension === 'operation' && !types ? 'au-run-list' : ''}"><table class="au-ranking-table ${types ? 'au-comparison' : 'au-breakdown-table'}"><colgroup><col class="au-col-name"><col class="au-col-token"><col class="au-col-ratio"><col class="au-col-count"><col class="au-col-action"></colgroup><thead><tr>${[types ? tr('调用类型', 'Call type') : dimensionLabel(dimension), ...headings, tr('明细', 'Details')].map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${rows || `<tr><td colspan="5" class="au-empty">${tr('当前范围没有模型调用，可返回上一级或调整时间与模型筛选。', 'No model calls in this scope. Go back or adjust the time range and model filter.')}</td></tr>`}</tbody></table></div>`;
  }
  private inlinePanel(depth: number): string {
    const selected = this.parents[depth];
    const child =
      this.parents[depth + 1] ??
      (this.scope && this.detail
        ? { scope: this.scope, dimension: this.dimension, detail: this.detail }
        : undefined);
    const latest = depth === this.parents.length - 1;
    const title =
      latest && this.showRequests
        ? tr('请求明细', 'Request details')
        : child
          ? dimensionLabel(child.dimension) + tr('消耗排名', ' usage ranking')
          : tr('用量明细', 'Usage details');
    return `<section class="au-inline-panel" id="au-inline-${depth}" aria-label="${this.escape(selected.label)}${tr('的明细', ' details')}"><div class="au-inline-heading"><div><span>${this.escape(selected.label)}</span><h4>${title}</h4></div><button type="button" class="au-drill-link" data-usage-collapse="${depth}" aria-label="${this.escape(tr('收起', 'Collapse') + '：' + selected.label)}">${tr('收起', 'Collapse')} ×</button></div>${latest && this.loading ? `<p role="status">${tr('正在读取明细…', 'Loading details…')}</p>` : latest && this.error ? `<p role="status">${this.escape(this.error)} <button type="button" data-usage-action="refresh">${tr('重试', 'Retry')}</button></p>` : child ? `${latest && this.showRequests ? this.requestTable() : this.rankingTable(child.detail.groups, false, child, depth + 1)}${latest && !this.showRequests ? `<details class="au-scope-details" ${this.detailsAttributes(child.scope)}><summary>${tr('查看完整指标与趋势', 'Full metrics and trend')}</summary>${this.metrics(child.detail.totals)}${this.trend(child.detail)}</details>` : ''}` : ''}</section>`;
  }
  private notices() {
    if (!this.summary) return '';
    const m = this.summary.totals;
    const missingSuccess = n(m, 'succeeded_unknown_requests');
    const group = this.rows()
      .filter((g) =>
        missingSuccess
          ? n(g, 'succeeded_unknown_requests')
          : n(g, 'unmetered_failed_requests'),
      )
      .sort((a, b) =>
        missingSuccess
          ? n(b, 'succeeded_unknown_requests') -
            n(a, 'succeeded_unknown_requests')
          : n(b, 'unmetered_failed_requests') -
            n(a, 'unmetered_failed_requests'),
      )[0];
    const failed = n(m, 'unmetered_failed_requests'),
      limited = n(m, 'unmetered_rate_limited_requests'),
      interrupted = n(m, 'unmetered_interrupted_requests'),
      running = n(m, 'unmetered_running_requests');
    if (!missingSuccess && !failed && !interrupted && !running) return '';
    const notes: string[] = [];
    if (failed)
      notes.push(
        tr(
          `${fmt(failed)} 次失败未返回完整用量${limited ? `（其中 ${fmt(limited)} 次限流）` : ''}`,
          `${fmt(failed)} failed calls returned no complete usage${limited ? ` (${fmt(limited)} rate-limited)` : ''}`,
        ),
      );
    if (interrupted)
      notes.push(
        tr(
          `${fmt(interrupted)} 次取消或中断`,
          `${fmt(interrupted)} cancelled or interrupted`,
        ),
      );
    if (running)
      notes.push(tr(`${fmt(running)} 次进行中`, `${fmt(running)} running`));
    const title = missingSuccess
      ? tr('成功响应缺少计量', 'Successful responses missing usage')
      : tr('请求状态', 'Request status');
    const explanation = missingSuccess
      ? tr(
          `${fmt(missingSuccess)} 次成功响应缺少完整用量，需要检查渠道响应或框架计量链路。`,
          `${fmt(missingSuccess)} successful responses lack complete usage. Check the channel response and metering path.`,
        )
      : notes.join(' · ');
    return `<aside class="au-notice ${missingSuccess ? 'au-notice-warning' : ''}"><span><strong>${title}</strong> · ${explanation}</span>${group ? `<button type="button" class="au-drill-link" data-usage-type="${group.key}" data-usage-investigate="${missingSuccess ? 'all' : 'failed'}">${missingSuccess ? tr('检查计量请求', 'Inspect metering') : tr('查看失败请求', 'Inspect failed calls')} →</button>` : ''}</aside>`;
  }
  private metrics(m: Metrics) {
    const count = n(m, 'requests');
    const row = (label: string, value: string, note = '') =>
      `<div><dt>${label}${note ? `<small>${note}</small>` : ''}</dt><dd>${value}</dd></div>`;
    const reported = (counter: Metric) =>
      count
        ? tr(
            `${n(m, counter)}/${count} 次请求上报`,
            `${n(m, counter)}/${count} calls reported`,
          )
        : tr('本期无调用', 'No calls');
    return `<div class="au-metric-groups">
      <section><h4>${tr('Token 构成', 'Token breakdown')}</h4><dl>${row(tr('已知总量', 'Reported total'), compact(total(m)))}${row(tr('输入', 'Input'), this.metricValue(m, 'input_tokens', 'input_known_requests'), reported('input_known_requests'))}${row(tr('输出', 'Output'), this.metricValue(m, 'output_tokens', 'output_known_requests'), reported('output_known_requests'))}${row(tr('其中：推理', 'Including reasoning'), this.metricValue(m, 'reasoning_tokens', 'reasoning_known_requests'), reported('reasoning_known_requests'))}${row(tr('缓存读取', 'Cache read'), this.metricValue(m, 'cache_read_tokens', 'cache_reported_requests'))}${row(tr('缓存写入', 'Cache write'), this.metricValue(m, 'cache_write_tokens', 'cache_write_known_requests'), reported('cache_write_known_requests'))}${row(tr('非缓存输入', 'Uncached input'), this.metricValue(m, 'uncached_tokens', 'uncached_known_requests'), reported('uncached_known_requests'))}</dl></section>
      <section><h4>${tr('缓存效率', 'Cache efficiency')}</h4><dl>${row(tr('Token 命中率', 'Token hit rate'), pct(cacheRate(m)), tr('按 token 加权，只计算分母已知的请求', 'Weighted by tokens, with known denominators'))}${row(tr('请求命中率', 'Request hit rate'), pct(divide(n(m, 'cache_hit_requests'), n(m, 'cache_known_requests'))), tr(`${n(m, 'cache_hit_requests')}/${n(m, 'cache_known_requests')} 次可评估请求命中`, `${n(m, 'cache_hit_requests')}/${n(m, 'cache_known_requests')} evaluable calls hit`))}${row(tr('缓存字段覆盖率', 'Cache reporting coverage'), pct(coverage(m)), reported('cache_reported_requests'))}${row(tr('用量不完整的请求', 'Incomplete usage'), fmt(n(m, 'unknown_requests')), tr('未上报不等于未命中，也不等于零消耗', 'Unreported does not mean a cache miss or zero usage'))}</dl><p class="au-caption">${count && !n(m, 'cache_reported_requests') ? tr('该类型尚未返回缓存数据，当前无法评价缓存效果。', 'This type has not reported cache data; cache effectiveness cannot be evaluated.') : tr('首次调用、模型差异和缓存有效期都可能影响命中率，需结合请求上下文判断。', 'First calls, model differences and cache lifetimes affect hit rates. Inspect request context before drawing conclusions.')}</p></section>
      <section><h4>${tr('调用效率与额外消耗', 'Execution & extra usage')}</h4><dl>${row(tr('操作次数 / 模型请求', 'Operations / requests'), `${fmt(n(m, 'operations'))} / ${fmt(count)}`)}${row(tr('每次操作已知 token', 'Reported tokens / operation'), compact(total(m) === null ? null : divide(total(m)!, n(m, 'operations'))))}${row(tr('每次操作请求数', 'Requests / operation'), fmt(divide(count, n(m, 'operations'))))}${row(tr('重试 / 纠正请求', 'Retry / correction calls'), fmt(n(m, 'extra_requests')))}${row(tr('追加调用已知 token', 'Reported extra-call tokens'), compact(extraTokens(m)))}${row(tr('失败 / 取消或中断', 'Failed / cancelled or interrupted'), `${n(m, 'failed')} / ${n(m, 'interrupted')}`)}${row(tr('失败 / 中断已知 token', 'Reported failed / interrupted tokens'), compact(failureTokens(m)))}${row(tr('请求耗时 P50 / P95', 'Latency P50 / P95'), `${fmt(m.latency_p50_ms)} / ${fmt(m.latency_p95_ms)} ms`)}</dl></section>
    </div>`;
  }
  private trend(s: Summary) {
    const rows = timeline(s, this.bucket());
    if (!rows.length) return '';
    const max = Math.max(
      1,
      ...rows.map((g) => n(g, 'input_tokens') + n(g, 'output_tokens')),
    );
    return `<section class="au-trend"><div class="au-section-heading"><h3>${tr('用量变化', 'Usage over time')}</h3><span class="au-legend"><i class="input"></i>${tr('输入', 'Input')}<i class="cached"></i>${tr('缓存读取（输入内）', 'Cached (within input)')}<i class="output"></i>${tr('输出', 'Output')}</span></div><div class="au-chart" role="img" aria-label="${tr('各时间段输入、输出及缓存读取 token', 'Input, output and cache-read tokens over time')}">${rows
      .map((g) => {
        const input = n(g, 'input_tokens'),
          output = n(g, 'output_tokens'),
          read = Math.min(input, n(g, 'cache_hit_tokens'));
        const missing =
          n(g, 'requests') &&
          !n(g, 'input_known_requests') &&
          !n(g, 'output_known_requests');
        const title = `${g.key}: ${tr('输入', 'Input')} ${fmt(input)}, ${tr('输出', 'Output')} ${fmt(output)}, ${tr('缓存', 'Cache')} ${fmt(read)}; ${fmt(n(g, 'requests'))} ${tr('次请求', 'requests')}${missing ? `; ${tr('用量未上报', 'usage unreported')}` : ''}`;
        return `<div class="au-chart-column" title="${this.escape(title)}"><div class="au-chart-track">${missing ? '<span class="au-chart-unknown">?</span>' : `<i class="output" style="height:${(output / max) * 100}%"></i><i class="input" style="height:${((input - read) / max) * 100}%"></i><i class="cached" style="height:${(read / max) * 100}%"></i>`}</div><small>${this.escape(this.bucket() === 'hour' ? g.key.slice(11, 13) + ':00' : g.key.slice(5, 10))}</small></div>`;
      })
      .join(
        '',
      )}</div><p class="au-caption">${tr('图中仅展示已上报量；“?” 表示有请求但用量未知。输入已包含缓存读取，图形不会重复累加。', 'The chart shows reported usage only. “?” means requests with unknown usage. Cached tokens are part of input, not additional usage.')}</p></section>`;
  }
  private nextLabel(module: string, dimension?: Dimension) {
    const next =
      dimension ??
      (module === 'task' || module === 'research'
        ? 'task'
        : module === 'repair'
          ? 'source'
          : 'phase');
    return {
      task: tr('查看任务', 'View tasks'),
      node: tr('查看节点', 'View nodes'),
      source: tr('查看数据源', 'View sources'),
      phase: tr('查看调用场景', 'View scenes'),
      operation: tr('查看请求列表', 'View requests'),
      model: tr('查看模型', 'View models'),
    }[next];
  }
  private summaryStrip(m: Metrics, scoped = false) {
    const sum = total(m);
    const item = (label: string, value: string, note: string) =>
      `<div><span>${label}</span><strong>${value}</strong><small>${note}</small></div>`;
    return `<div class="au-overview">${item(scoped ? tr('当前范围已知 token', 'Reported tokens in scope') : tr('已知消耗 token', 'Reported tokens'), compact(sum), tr(`输入 ${compact(known(m, 'input_tokens', 'input_known_requests'))} · 输出 ${compact(known(m, 'output_tokens', 'output_known_requests'))}`, `Input ${compact(known(m, 'input_tokens', 'input_known_requests'))} · Output ${compact(known(m, 'output_tokens', 'output_known_requests'))}`))}${item(tr('模型请求', 'Model requests'), fmt(n(m, 'requests')), tr(`${fmt(n(m, 'operations'))} 次操作 · ${fmt(n(m, 'failed'))} 次请求失败`, `${fmt(n(m, 'operations'))} operations · ${fmt(n(m, 'failed'))} failed calls`))}${item(tr('成功响应计量率', 'Successful response metering'), pct(divide(n(m, 'succeeded_complete_requests'), n(m, 'succeeded'))), tr(`${fmt(n(m, 'succeeded_complete_requests'))} / ${fmt(n(m, 'succeeded'))} 次成功响应已完整计量`, `${fmt(n(m, 'succeeded_complete_requests'))} / ${fmt(n(m, 'succeeded'))} successful responses fully metered`))}</div>`;
  }
  private breakdown(level?: UsageLevel) {
    const scope = level?.scope ?? this.scope,
      detail = level?.detail ?? this.detail,
      dimension = level?.dimension ?? this.dimension;
    if (!scope || !detail || scope.operationId) return '';
    const dimensions: Dimension[] = [
      ...((scope.module === 'task' || scope.module === 'research') &&
      !scope.taskId
        ? ['task' as const]
        : []),
      ...(scope.module === 'task' && scope.taskId && !scope.nodeId
        ? ['node' as const]
        : []),
      ...(scope.module === 'repair' && !scope.sourceId
        ? ['source' as const]
        : []),
      ...(!scope.phase ? ['phase' as const] : []),
      ...(!scope.model ? ['model' as const] : []),
    ];
    const value = total(detail.totals),
      global = total(this.summary!.totals);
    return `<section class="au-breakdown"><div class="au-section-heading"><div><h3 tabindex="-1">${dimensionLabel(dimension)}${tr('消耗排名', ' usage ranking')}</h3><p>${moduleLabel(scope.module)} · ${tr(`已知 ${compact(value)} token · 占全部已知用量 ${pct(value !== null && global !== null ? divide(value, global) : null)}`, `${compact(value)} reported tokens · ${pct(value !== null && global !== null ? divide(value, global) : null)} of all reported usage`)}</p></div><div class="au-ranking-tools">${this.viewTabs()}<label class="au-dimension"><span class="au-sr-only">${tr('细分维度', 'Breakdown dimension')}</span><select name="dimension" aria-label="${tr('细分维度', 'Breakdown dimension')}">${dimensions.map((d) => `<option value="${d}" ${d === dimension ? 'selected' : ''}>${dimensionLabel(d)}</option>`).join('')}</select></label></div></div>${this.rankingTable(detail.groups, false, { scope, dimension, detail })}<p class="au-caption">${this.view === 'consumption' ? tr('按已知 token 降序排列，占比相对于当前范围。', 'Sorted by reported tokens. Shares are relative to this scope.') : tr('保留消耗排名顺序，便于比较同一批记录。', 'Keeps token ranking order for comparison.')}${(detail.groupCount ?? 0) > 100 ? tr(' 仅展示前 100 项，可缩小时间范围继续定位。', ' Top 100 shown; narrow the time range to investigate further.') : ''}</p></section>`;
  }
  private moduleTabs() {
    return `<nav class="au-module-tabs" aria-label="${tr('用量类型', 'Usage categories')}"><button type="button" data-usage-action="overview" aria-current="${!this.scope ? 'page' : 'false'}">${tr('全部类型', 'All types')}</button>${this.rows()
      .sort(
        (a, b) =>
          Object.keys(modules).indexOf(a.key) -
          Object.keys(modules).indexOf(b.key),
      )
      .map(
        (g) =>
          `<button type="button" data-usage-type="${g.key}" aria-current="${this.scope?.module === g.key ? 'page' : 'false'}">${moduleLabel(g.key)}<small>${compact(total(g))}</small></button>`,
      )
      .join('')}</nav>`;
  }
  private requestTable() {
    if (!this.showRequests || !this.calls) return '';
    const e = this.escape;
    const headers = [
      tr('时间 / 场景', 'Time / scene'),
      tr('模型', 'Model'),
      tr('输入 / 输出', 'Input / output'),
      tr('缓存读取 / 命中率', 'Cached / hit rate'),
      tr('状态 / 调用原因', 'Status / cause'),
    ];
    return `<section class="au-requests"><div class="au-table-scroll"><table class="au-request-table"><thead><tr>${headers.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${this.calls.calls.map((c) => `<tr><td>${this.cell(e(dateLabel(c.started_at)), e(phaseLabel(c.phase)))}</td><td>${e(c.requested_model)}</td><td>${fmt(c.input_tokens)} / ${fmt(c.output_tokens)}</td><td>${this.cell(fmt(c.cache_read_tokens), c.cache_read_tokens !== null && c.input_tokens !== null ? pct(divide(c.cache_read_tokens, c.input_tokens)) : tr('无法评估', 'Cannot evaluate'))}</td><td>${this.cell(e(statusLabel(c.status)), `${e(reasonLabel(c.reason))}${c.error_code ? ` · ${e(c.error_code)}` : ''}`, c.status === 'failed' ? 'au-danger' : '')}</td></tr>`).join('') || `<tr><td colspan="5" class="au-empty">${tr('没有符合条件的请求。', 'No matching requests.')}</td></tr>`}</tbody></table></div>${this.calls.total > this.calls.limit ? `<div class="au-pagination"><span>${this.offset + 1}–${this.offset + this.calls.calls.length} / ${fmt(this.calls.total)}</span><button type="button" class="button" data-usage-page="-20" ${!this.offset ? 'disabled' : ''}>${tr('上一页', 'Previous')}</button><button type="button" class="button" data-usage-page="20" ${this.offset + this.calls.calls.length >= this.calls.total ? 'disabled' : ''}>${tr('下一页', 'Next')}</button></div>` : ''}</section>`;
  }
  private render() {
    const e = this.escape,
      global = this.summary?.totals;
    const m = global;
    const rootLevel =
      this.parents[0] ??
      (this.scope && this.detail
        ? { scope: this.scope, dimension: this.dimension, detail: this.detail }
        : undefined);
    const rootDetail = rootLevel?.detail;
    const scroll = window.scrollY;
    this.root.setAttribute('aria-busy', String(this.loading));
    this.root.innerHTML = `<header class="au-heading"><h2 tabindex="-1">${tr('AI 用量', 'AI usage')}</h2><div class="au-toolbar"><div class="au-range" role="group" aria-label="${tr('统计时间', 'Time range')}">${[
      [1, tr('近 24 小时', '24 hours')],
      [7, tr('近 7 天', '7 days')],
      [30, tr('近 30 天', '30 days')],
    ]
      .map(
        ([value, label]) =>
          `<button type="button" data-usage-days="${value}" aria-pressed="${this.days === value}">${label}</button>`,
      )
      .join(
        '',
      )}<button type="button" data-usage-action="custom" aria-expanded="${this.customRange}" aria-pressed="${this.days === null}">${tr('自定义', 'Custom')}</button></div><select name="model" aria-label="${tr('模型筛选', 'Model filter')}"><option value="">${tr('全部模型', 'All models')}</option>${[...new Set([...(this.summary?.models ?? []), ...(this.model ? [this.model] : [])])].map((model) => `<option value="${e(model)}" ${model === this.model ? 'selected' : ''}>${e(model)}</option>`).join('')}</select><button type="button" class="button au-refresh" data-usage-action="refresh">${tr('刷新数据', 'Refresh')}</button></div></header>
    ${this.customRange ? `<form class="au-custom-range"><label>${tr('开始时间', 'From')}<input name="from" type="datetime-local" step="1" value="${localDate(new Date(this.from))}" required></label><label>${tr('结束时间（不含）', 'To (exclusive)')}<input name="to" type="datetime-local" step="1" value="${localDate(new Date(this.to))}" required></label><button class="button primary">${tr('应用范围', 'Apply range')}</button></form>` : ''}
    <div class="au-range-note">${e(dateLabel(this.from))} — ${e(dateLabel(this.to))}<span>${e(this.timezone)}</span></div>
    <div class="au-status" role="status" aria-live="polite">${this.loading ? tr('正在更新统计…', 'Updating usage…') : this.error ? `${e(this.error)} <button type="button" data-usage-action="refresh">${tr('重试', 'Retry')}</button>` : ''}</div>
    ${
      m && this.summary
        ? `${this.summaryStrip(m)}${this.notices() + this.moduleTabs()}
    ${!n(global, 'requests') ? `<div class="au-empty-state"><h3>${tr('这个时间范围还没有 AI 调用', 'No AI calls in this range')}</h3><p>${tr('调整时间范围，或在任务运行后查看。', 'Change the time range or return after a task runs.')}</p></div>` : ''}
    ${this.scope ? `<section class="au-analysis" id="ai-usage-analysis">${rootDetail ? `${this.breakdown(rootLevel)}${!this.parents.length && this.showRequests ? this.requestTable() : ''}<details class="au-scope-details" ${this.detailsAttributes(rootLevel?.scope)}><summary>${tr('查看完整指标与趋势', 'Full metrics and trend')}</summary>${this.metrics(rootDetail.totals)}${this.trend(rootDetail)}</details>` : `<p class="au-caption">${tr('正在读取用量明细…', 'Loading usage details…')}</p>`}</section>` : `<section class="au-type-section"><div class="au-section-heading"><div><h3 tabindex="-1">${tr('类型消耗排名', 'Usage by category')}</h3><p>${tr('选择类型，继续查看任务或调用场景。', 'Select a category to inspect tasks or scenes.')}</p></div>${this.viewTabs()}</div>${this.rankingTable(this.rows(), true)}<details class="au-scope-details" ${this.detailsAttributes()}><summary>${tr('查看完整指标与趋势', 'Full metrics and trend')}</summary>${this.metrics(global!)}${this.trend(this.summary)}</details></section>`}
    <p class="au-footnote">${tr('每次请求均记录状态；token 按上游返回用量计入。失败或中断后未返回的用量保持未知，不代表零消耗。缓存属于输入，推理属于输出。', 'Every request has a recorded status; tokens use upstream-reported usage. Missing usage after failure or interruption remains unknown, not zero. Cache is within input; reasoning is within output.')}${this.summary.integrity.unfinished ? tr(` ${this.summary.integrity.unfinished} 次请求尚未结束，用量可能继续更新。`, ` ${this.summary.integrity.unfinished} requests are unfinished; usage may still update.`) : ''}</p>`
        : ''
    }`;
    if (this.loading)
      this.root
        .querySelectorAll<
          HTMLButtonElement | HTMLSelectElement | HTMLInputElement
        >('button,select,input')
        .forEach(
          (el) => (el.disabled = !el.hasAttribute('data-usage-collapse')),
        );
    window.scrollTo({ top: scroll, behavior: 'instant' });
  }
}
