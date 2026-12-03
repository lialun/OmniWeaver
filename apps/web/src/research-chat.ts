import { activeLanguage } from './i18n';
import { researchErrorMessage } from './research-workspace';

export interface ResearchContext {
  taskId: string;
  runId?: string;
  candidateUrl?: string;
  itemId?: string;
  articleUrl?: string;
  label: string;
  scope: 'direction' | 'source' | 'item' | 'similar';
}
type Sample = { id?: string; title: string; url?: string };
interface Candidate {
  id: string;
  name: string;
  url: string;
  status: string;
  reason: string;
  errorCode?: string | null;
  sourceId?: string | null;
  itemsOrigin?: string;
  items?: Sample[];
  assessment?: {
    verdict: string;
    equivalentTo?: string;
    samples: Sample[];
  };
  evidence: Array<{ url: string; observation: string }>;
}
interface Run {
  id: string;
  taskId: string;
  startedAt: string;
  finishedAt?: string | null;
  status: string;
  summary: string;
  errorCode: string | null;
  details: {
    guidance?: string;
    phase?: string;
    findings?: Candidate[];
    pages?: Array<{ url: string; title: string; text: string }>;
    searches?: Array<{ query: string; links: string[] }>;
    steps: Array<{ tool: string; target?: string; errorCode?: string }>;
  };
}
interface Detail {
  task: { id: string; name: string; objective: string; guidance: string };
  runs: Run[];
  candidates: Candidate[];
  moreCandidates: boolean;
}
interface Options {
  api<T>(path: string, method?: string, body?: unknown): Promise<T>;
  feedback(context: ResearchContext, prompt: string): void;
  openItem(id: string, trigger: HTMLElement): void;
  openSource(id: string): void;
  openTask(id: string): void;
}
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const esc = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const object = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
function publicUrl(value: string) {
  try {
    const u = new URL(value);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password
      ? u.href
      : undefined;
  } catch {
    return undefined;
  }
}
function link(url: string, title = url) {
  const safe = publicUrl(url);
  return safe
    ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${esc(title)}</a>`
    : esc(title);
}
function contentSamples(candidate: Candidate, extra: Sample[] = []) {
  const samples = new Map<string, Sample>();
  for (const item of [
    ...(candidate.assessment?.samples ?? []),
    ...(candidate.items ?? []),
    ...extra,
  ]) {
    const key = item.url ?? item.id ?? item.title;
    samples.set(key, { ...samples.get(key), ...item });
  }
  return [...samples.values()];
}

/** Only actual named tool outputs establish a research reference. Prose never does. */
export function researchCardPlaceholders(parts: readonly unknown[]) {
  const refs = new Map<string, string>();
  for (const raw of parts) {
    const part = object(raw);
    if (part?.state !== 'output-available') continue;
    const name =
      part.type === 'dynamic-tool'
        ? part.toolName
        : typeof part.type === 'string' && part.type.startsWith('tool-')
          ? part.type.slice(5)
          : undefined;
    const actual =
      name === 'platform_tool_call' ? object(part.input)?.name : name;
    const args =
      name === 'platform_tool_call'
        ? object(object(part.input)?.input)
        : object(part.input);
    if (
      ![
        'research_tasks_save',
        'research_tasks_get',
        'research_tasks_run',
        'research_runs_get',
      ].includes(String(actual))
    )
      continue;
    let out = part.output;
    if (typeof out === 'string') {
      try {
        out = JSON.parse(out);
      } catch {
        continue;
      }
    }
    const value = object(out);
    if (!value || value.error || value.isError) continue;
    const task = object(value.task);
    const id =
      actual === 'research_tasks_save'
        ? value.id
        : actual === 'research_tasks_get'
          ? (task?.id ?? (value.truncated === true ? args?.taskId : undefined))
          : value.taskId;
    const runId = ['research_tasks_run', 'research_runs_get'].includes(
      String(actual),
    )
      ? value.id
      : undefined;
    if (typeof id === 'string' && uuid.test(id))
      refs.set(
        id,
        typeof runId === 'string' && uuid.test(runId)
          ? runId
          : (refs.get(id) ?? ''),
      );
  }
  return [...refs]
    .map(
      ([taskId, runId]) =>
        `<section class="research-chat-host" data-research-task="${esc(taskId)}" data-research-run="${esc(runId)}"></section>`,
    )
    .join('');
}

export function preserveResearchCards(
  previous: HTMLElement,
  replacement: HTMLElement,
) {
  const focused =
    document.activeElement instanceof HTMLElement &&
    document.activeElement.closest('.research-chat-host') &&
    previous.contains(document.activeElement)
      ? document.activeElement
      : undefined;
  for (const host of previous.querySelectorAll<HTMLElement>(
    '.research-chat-host',
  )) {
    const next = [
      ...replacement.querySelectorAll<HTMLElement>('.research-chat-host'),
    ].find((el) => el.dataset.researchTask === host.dataset.researchTask);
    if (next) {
      host.dataset.researchRun = next.dataset.researchRun;
      next.replaceWith(host);
    }
  }
  return () => {
    if (focused?.isConnected) focused.focus({ preventScroll: true });
  };
}
const instances = new WeakMap<HTMLElement, ResearchCard>();
export function mountResearchCards(root: ParentNode, options: Options) {
  for (const host of root.querySelectorAll<HTMLElement>(
    '.research-chat-host',
  )) {
    let card = instances.get(host);
    if (!card) {
      card = new ResearchCard(host, options);
      instances.set(host, card);
    }
    card.sync();
  }
}
class ResearchCard {
  private detail?: Detail;
  private run?: Run;
  private reference = '';
  private loading = false;
  private request = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private view: 'run' | 'all' = 'run';
  private offset = 0;
  private runOffset = 0;
  private leadLimit = 12;
  private error = '';
  private busy = false;
  private stopping = false;
  private markup = '';
  private initialSourceOpened = false;
  private opened = new Set<string>();
  private samples = new Map<
    string,
    { items: Sample[]; error?: string; loaded: boolean }
  >();
  constructor(
    private host: HTMLElement,
    private options: Options,
  ) {
    host.addEventListener('click', (event) => this.click(event));
    host.addEventListener(
      'toggle',
      (event) => {
        const detail = event.target as HTMLDetailsElement;
        if (!host.contains(detail)) return;
        if (detail.dataset.reviewKey)
          detail.open
            ? this.opened.add(detail.dataset.reviewKey)
            : this.opened.delete(detail.dataset.reviewKey);
      },
      true,
    );
  }
  sync() {
    const key =
      this.host.dataset.researchTask + ':' + this.host.dataset.researchRun;
    if (this.reference === key) return;
    this.reference = key;
    void this.load();
  }
  private async load() {
    clearTimeout(this.timer);
    const request = ++this.request;
    this.loading = !this.detail;
    this.render();
    try {
      const detail = await this.options.api<Detail>(
        `/research/tasks/${this.host.dataset.researchTask}?limit=20&offset=${this.offset}`,
      );
      const id = this.host.dataset.researchRun;
      const run = id
        ? (detail.runs.find((r) => r.id === id) ??
          (await this.options.api<Run>(`/research/runs/${id}`)))
        : detail.runs[0];
      if (request !== this.request || !this.host.isConnected) return;
      if (run && run.taskId !== detail.task.id)
        throw new Error(
          tr(
            '运行不属于这个发现任务。',
            'The run does not belong to this discovery task.',
          ),
        );
      this.detail = detail;
      this.run = run;
      if (run?.status !== 'running') this.stopping = false;
      this.error = '';
    } catch (error) {
      if (request === this.request)
        this.error =
          error instanceof Error
            ? error.message
            : tr('结果暂时不可用。', 'Results are unavailable.');
    } finally {
      if (request === this.request) {
        this.loading = false;
        if (this.host.isConnected) {
          this.render();
          if (this.run?.status === 'running')
            this.timer = setTimeout(() => {
              if (this.host.isConnected) void this.load();
            }, 3000);
        }
      }
    }
  }
  private rows() {
    return this.view === 'all'
      ? (this.detail?.candidates ?? [])
      : (this.run?.details.findings?.slice(
          this.runOffset,
          this.runOffset + 20,
        ) ?? []);
  }
  private context(candidate?: Candidate, sample?: Sample): ResearchContext {
    return {
      taskId: this.detail!.task.id,
      ...(this.run && this.view === 'run' ? { runId: this.run.id } : {}),
      ...(candidate ? { candidateUrl: candidate.url } : {}),
      ...(sample?.id ? { itemId: sample.id } : {}),
      ...(sample?.url ? { articleUrl: sample.url } : {}),
      label: sample
        ? `${sample.title} / ${candidate!.name}`
        : (candidate?.name ?? this.detail!.task.name),
      scope: sample ? 'item' : candidate ? 'source' : 'direction',
    };
  }
  private candidateStatus(c: Candidate) {
    if (c.assessment?.equivalentTo)
      return tr('同频道入口', 'Equivalent channel');
    if (c.status === 'integrated')
      return tr('已关联采集源', 'Linked collection source');
    if (c.status === 'needs_user')
      return tr('需要处理访问条件', 'Access prerequisite');
    if (c.status === 'rejected') return tr('本轮未采用', 'Not selected');
    if (c.status === 'failed')
      return tr('接入未通过', 'Integration unverified');
    if (c.assessment?.verdict === 'qualified')
      return tr('频道已核实 · 尚未接入', 'Channel checked · not integrated');
    return tr('已发现 · 待核实', 'Found · needs review');
  }
  private candidate(c: Candidate) {
    const samples = contentSamples(c, this.samples.get(c.id)?.items);
    const key = `source:${c.id}`;
    const open = this.opened.has(key);
    const loaded = this.samples.get(c.id);
    return `<details class="research-chat-source" data-review-key="${esc(key)}"${open ? ' open' : ''}><summary><span><strong>${esc(c.name)}</strong><small>${esc(c.url)}</small></span><span class="research-chat-state">${esc(this.candidateStatus(c))}</span></summary><div class="research-chat-source-body"><p>${esc(c.reason)}</p>${c.errorCode ? `<p class="research-chat-warning">${tr('尚待处理', 'Needs attention')} · ${esc(researchErrorMessage(c.errorCode))}</p>` : ''}${c.assessment?.equivalentTo ? `<p class="subtle">${tr('对应已发现频道', 'Equivalent channel')}: ${link(c.assessment.equivalentTo)}</p>` : ''}<div class="research-chat-actions"><button type="button" class="text-button" data-review-feedback="${esc(c.id)}">${tr('对这个来源提意见', 'Discuss this source')}</button>${c.status !== 'integrated' && c.status !== 'rejected' ? `<button type="button" class="text-button" data-review-integrate="${esc(c.id)}">${tr('讨论接入这个来源', 'Discuss integrating this source')}</button>` : ''}${c.sourceId ? `<button type="button" class="text-button" data-review-source="${esc(c.sourceId)}">${tr('打开采集源', 'Open collection source')}</button>` : ''}</div><h4>${tr('这个来源的内容', 'Content from this source')}</h4>${samples.length ? samples.map((s, i) => this.sample(c, s, i)).join('') : `<p class="subtle">${tr('尚无经过检查的内容样本；不能据此认定采集可用。', 'No checked content samples. Collection is unverified.')}</p>`}${c.sourceId && !loaded?.loaded ? `<button type="button" class="text-button" data-review-samples="${esc(c.id)}">${tr('查看来源当前已采集内容', 'Read current collected content')}</button>` : ''}${loaded?.error ? `<p role="alert">${esc(loaded.error)}</p>` : ''}${loaded?.loaded ? `<p class="subtle">${tr('显示来源最近 5 条采集记录；不代表本轮新增。完整内容可打开采集源查看。', 'Latest 5 collected records, not necessarily new this pass. Open the source for all content.')}</p>` : ''}<details data-review-key="evidence:${esc(c.id)}"${this.opened.has('evidence:' + c.id) ? ' open' : ''}><summary>${tr('查看选取依据与原始入口', 'Selection evidence and original links')}</summary>${link(c.url)}${c.evidence.map((e) => `<p class="research-chat-excerpt">${esc(e.observation)}</p>${link(e.url)}`).join('')}</details></div></details>`;
  }
  private sample(c: Candidate, s: Sample, index: number) {
    const page = this.run?.details.pages?.find((p) => p.url === s.url);
    const key = `article:${c.id}:${s.url ?? s.id ?? index}`;
    const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
    const text = page ? normalize(page.text) : '';
    // Show only quotations that actually occur in the saved page. Keep the raw
    // investigation available, including navigation; never manufacture a body.
    const quotes = [
      ...new Set(
        c.evidence
          .filter((e) => e.url === s.url)
          .map((e) => normalize(e.observation))
          .filter((quote) => quote && text.includes(quote)),
      ),
    ].slice(0, 3);
    const rawKey = 'raw:' + key;
    const investigation = page
      ? `${quotes.length ? `<p class="subtle">${tr('原文引用节选 · 核实状态见来源', 'Original excerpts · see source review status')}</p>${quotes.map((quote) => `<p class="research-chat-excerpt">${esc(quote.slice(0, 1600))}${quote.length > 1600 ? '…' : ''}</p>`).join('')}` : `<p class="subtle">${tr('尚无可对应的正文引用，可查看完整网页调查记录或打开原文。', 'No matched body quotation yet. Read the full investigation or open the original.')}</p>`}<details data-review-key="${esc(rawKey)}"${this.opened.has(rawKey) ? ' open' : ''}><summary>${tr('完整网页调查记录（可能包含导航）', 'Full web investigation (may include navigation)')}</summary><p class="research-chat-excerpt">${esc(page.text)}</p></details>`
      : '';
    return `<article class="research-chat-sample"><details data-review-key="${esc(key)}"${this.opened.has(key) ? ' open' : ''}><summary>${esc(s.title)}</summary><p class="subtle">${s.id ? tr('已入库内容，可打开完整阅读', 'Stored content, available for full reading') : page ? tr('网页调查样本 · 尚非采集入库', 'Web investigation sample · not collected') : tr('原站列出的文章 · 正文尚待检查', 'Publication link · body not yet checked')}</p>${investigation}${s.url ? link(s.url, tr('打开原文', 'Open original')) : ''}${s.id ? `<button type="button" class="text-button" data-review-item="${esc(s.id)}">${tr('阅读已入库正文', 'Read stored body')}</button>` : ''}</details><button type="button" class="text-button" data-review-article="${esc(c.id)}" data-sample-index="${index}">${tr('对这条内容提意见', 'Discuss this item')}</button></article>`;
  }
  private render() {
    if (!this.host.isConnected) return;
    if (!this.detail) {
      this.host.innerHTML = `<p role="status">${this.loading ? tr('读取来源发现结果…', 'Loading discovery results…') : esc(this.error)}</p>${!this.loading ? `<button type="button" class="text-button" data-review-refresh>${tr('重试读取', 'Retry')}</button>` : ''}`;
      return;
    }
    const { task } = this.detail;
    if (!this.initialSourceOpened && this.rows().length) {
      this.opened.add('source:' + this.rows()[0]!.id);
      this.initialSourceOpened = true;
    }
    const run = this.run;
    const findings = run?.details.findings ?? [];
    const counts = {
      checked: findings.filter(
        (c) =>
          c.assessment?.verdict === 'qualified' && !c.assessment.equivalentTo,
      ).length,
      linked: findings.filter((c) => c.status === 'integrated').length,
    };
    const labels: Record<string, string> = {
      running: tr('调查进行中', 'Investigating'),
      succeeded: tr('本轮已完成', 'Pass completed'),
      partial: tr('本轮部分完成', 'Pass partially completed'),
      failed: tr('本轮未完成', 'Pass failed'),
      interrupted: tr('本轮已中断', 'Pass interrupted'),
    };
    const known = new Set(findings.map((c) => c.url));
    const leads = [
      ...new Set(run?.details.searches?.flatMap((s) => s.links) ?? []),
    ].filter((url) => publicUrl(url) && !known.has(url));
    const previousOpen = new Set(
      [...this.host.querySelectorAll<HTMLDetailsElement>('details[open]')]
        .map((el) => el.dataset.reviewKey)
        .filter((s): s is string => !!s),
    );
    previousOpen.forEach((key) => this.opened.add(key));
    const markup = `<div class="research-chat-card"><header><div><span class="subtle">${tr('来源发现 · 实际结果', 'Source discovery · observed results')}</span><h3>${esc(task.name)}</h3></div><button type="button" class="text-button" data-review-open>${tr('完整调查记录', 'Full investigation')}</button></header><p class="research-chat-status" role="status">${run ? `${esc(labels[run.status] ?? run.status)} · ${esc(new Date(run.startedAt).toLocaleString())}` : tr('方向已保存 · 尚未运行', 'Direction saved · not run yet')}</p>${run ? `<p class="research-chat-counts">${tr(`本轮记录 ${findings.length} 个候选，核实频道 ${counts.checked} 个，关联采集源 ${counts.linked} 个。`, `This pass: ${findings.length} candidates, ${counts.checked} checked channels, ${counts.linked} linked collection sources.`)}</p>` : ''}${run?.summary ? `<p>${esc(run.summary)}</p>` : ''}${run?.errorCode ? `<p class="research-chat-warning">${tr('本轮未解决的问题', 'Unresolved this pass')}: ${esc(researchErrorMessage(run.errorCode))}</p>` : ''}<details data-review-key="guidance"${this.opened.has('guidance') ? ' open' : ''}><summary>${tr('查看本轮依据与当前指导', 'Pass basis and current guidance')}</summary><p>${esc(task.objective)}</p><h4>${tr('本轮运行采用的指导', 'Guidance used for this run')}</h4><p class="research-chat-excerpt">${esc(run?.details.guidance ?? task.guidance) || tr('未附加指导', 'No extra guidance')}</p>${run?.details.guidance !== undefined && run.details.guidance !== task.guidance ? `<h4>${tr('下一轮将采用的指导', 'Guidance for the next run')}</h4><p class="research-chat-excerpt">${esc(task.guidance)}</p>` : ''}</details><div class="research-chat-actions"><button type="button" class="text-button" data-review-direction>${tr('调整整体方向', 'Discuss the direction')}</button><button type="button" class="text-button" data-review-refresh>${tr('刷新现状', 'Refresh')}</button><button type="button" class="button secondary" data-review-run${this.busy || run?.status === 'running' ? ' disabled' : ''}>${run ? tr('安排下一轮调查', 'Plan another pass') : tr('安排首轮调查', 'Plan the first pass')}</button>${run?.status === 'running' ? `<button type="button" class="text-button" data-review-cancel${this.stopping ? ' disabled' : ''}>${this.stopping ? tr('正在停止…', 'Stopping…') : tr('停止本轮调查', 'Stop this pass')}</button>` : ''}</div><nav class="research-chat-actions" aria-label="${tr('来源范围', 'Result scope')}"><button type="button" class="text-button" data-review-view="run" aria-pressed="${this.view === 'run'}">${tr('本轮候选', 'This pass')}</button><button type="button" class="text-button" data-review-view="all" aria-pressed="${this.view === 'all'}">${tr('累计来源账本', 'All saved candidates')}</button></nav>${this.view === 'all' ? `<p class="subtle">${tr('累计记录可能来自不同轮次；每条保留自身核实状态。', 'Saved across passes; each retains its own review status.')}</p>` : ''}${
      this.rows()
        .map((c) => this.candidate(c))
        .join('') ||
      `<p class="subtle">${run?.status === 'running' ? tr('正在调查，候选会陆续出现。', 'Investigating; candidates will appear as observed.') : tr('这个范围内还没有来源候选，可检查调查记录或调整方向后继续。', 'No candidates in this scope. Review the investigation or revise the direction.')}</p>`
    }<div class="research-chat-actions">${(this.view === 'all' ? this.offset : this.runOffset) > 0 ? `<button type="button" class="text-button" data-review-page="back">${tr('上一页', 'Previous')}</button>` : ''}${this.view === 'all' ? (this.detail.moreCandidates ? `<button type="button" class="text-button" data-review-page="next">${tr('下一页来源', 'Next candidates')}</button>` : '') : findings.length > this.runOffset + 20 ? `<button type="button" class="text-button" data-review-page="next">${tr('下一页来源', 'Next candidates')}</button>` : ''}</div>${
      leads.length
        ? `<details data-review-key="leads"${this.opened.has('leads') ? ' open' : ''}><summary>${tr(`检索线索 ${leads.length} 条 · 尚未逐一核实`, `Search leads: ${leads.length} · not individually verified`)}</summary><p class="subtle">${tr('以下仅是搜索返回的入口，可能重复、不相关或不是持续来源。', 'Search links may be duplicate, irrelevant or non-recurring.')}</p><ul>${leads
            .slice(0, this.leadLimit)
            .map((url) => `<li>${link(url)}</li>`)
            .join(
              '',
            )}</ul>${leads.length > this.leadLimit ? `<button type="button" class="text-button" data-review-more-leads>${tr('展开更多线索', 'More leads')}</button>` : ''}</details>`
        : ''
    }${this.error ? `<p role="alert">${esc(this.error)}</p>` : ''}</div>`;
    if (this.markup !== markup) {
      this.markup = markup;
      const active = document.activeElement;
      const summaryKey =
        active?.tagName === 'SUMMARY'
          ? (active.parentElement as HTMLElement).dataset.reviewKey
          : undefined;
      const buttonData =
        active instanceof HTMLButtonElement && this.host.contains(active)
          ? JSON.stringify(active.dataset)
          : undefined;
      this.host.innerHTML = markup;
      if (summaryKey)
        [...this.host.querySelectorAll<HTMLDetailsElement>('details')]
          .find((el) => el.dataset.reviewKey === summaryKey)
          ?.querySelector('summary')
          ?.focus({ preventScroll: true });
      else if (buttonData)
        [...this.host.querySelectorAll('button')]
          .find((el) => JSON.stringify(el.dataset) === buttonData)
          ?.focus({ preventScroll: true });
    }
  }
  private async click(event: Event) {
    const b = (event.target as HTMLElement).closest<HTMLButtonElement>(
      'button',
    );
    if (!b || b.disabled || !this.detail) return;
    const d = b.dataset;
    if (d.reviewCancel !== undefined && this.run?.status === 'running') {
      this.stopping = true;
      this.render();
      try {
        await this.options.api(`/research/runs/${this.run.id}/cancel`, 'POST');
        await this.load();
      } catch (error) {
        this.stopping = false;
        this.error = error instanceof Error ? error.message : '';
        this.render();
      }
      return;
    }
    if (d.reviewRefresh !== undefined) {
      void this.load();
      return;
    }
    if (d.reviewOpen !== undefined) {
      this.options.openTask(this.detail.task.id);
      return;
    }
    if (d.reviewView === 'run' || d.reviewView === 'all') {
      this.view = d.reviewView;
      this.render();
      return;
    }
    if (d.reviewPage) {
      const n = d.reviewPage === 'next' ? 20 : -20;
      if (this.view === 'run') {
        this.runOffset = Math.max(0, this.runOffset + n);
        this.render();
      } else {
        this.offset = Math.max(0, this.offset + n);
        void this.load();
      }
      return;
    }
    if (d.reviewMoreLeads !== undefined) {
      this.leadLimit += 20;
      this.render();
      return;
    }
    if (d.reviewDirection !== undefined) {
      this.options.feedback(
        this.context(),
        tr(
          '关于来源发现方向，我希望：',
          'For the discovery direction, I would like: ',
        ),
      );
      return;
    }
    if (d.reviewSource) {
      this.options.openSource(d.reviewSource);
      return;
    }
    if (d.reviewItem) {
      this.options.openItem(d.reviewItem, b);
      return;
    }
    if (d.reviewRun !== undefined) {
      this.options.feedback(
        this.context(),
        tr(
          '请依据当前已确认的指导继续调查来源。先检查上轮结果和已有候选，补充独立方向，并保留未验证线索。',
          'Continue source discovery using the saved guidance. Inspect previous results and candidates, expand independent directions, and retain unverified leads.',
        ),
      );
      return;
    }
    const id =
      d.reviewFeedback ??
      d.reviewIntegrate ??
      d.reviewArticle ??
      d.reviewSamples;
    const candidate = this.rows().find((c) => c.id === id);
    if (!candidate) return;
    if (d.reviewSamples) {
      this.samples.set(candidate.id, { items: [], loaded: true });
      try {
        const data = await this.options.api<{ items: Sample[] }>(
          `/items?sourceId=${candidate.sourceId}&limit=5`,
        );
        this.samples.set(candidate.id, { items: data.items, loaded: true });
      } catch (error) {
        this.samples.set(candidate.id, {
          items: [],
          loaded: false,
          error: error instanceof Error ? error.message : '',
        });
      }
      this.render();
      return;
    }
    const samples = contentSamples(
      candidate,
      this.samples.get(candidate.id)?.items,
    );
    const sample = d.reviewArticle ? samples[Number(d.sampleIndex)] : undefined;
    this.options.feedback(
      this.context(candidate, sample),
      d.reviewIntegrate
        ? tr(
            '请评估并接入这个来源；先检查已有采集与访问条件，展示接入方案和实际验证结果。',
            'Evaluate and integrate this source; inspect existing collection and access requirements, then show the plan and actual verification.',
          )
        : sample
          ? tr(
              '这条内容需要调整，原因是：',
              'This item needs adjustment because: ',
            )
          : tr('关于这个来源，我希望：', 'For this source, I would like: '),
    );
  }
}
