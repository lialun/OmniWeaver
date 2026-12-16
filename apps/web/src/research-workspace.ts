import {recordSections} from './record-layout';
import { activeLanguage, t, toolLabel } from './i18n';
import { ResearchConversation, type GuidanceDraft } from './research-guidance';

type RunStatus = 'running' | 'succeeded' | 'partial' | 'failed' | 'interrupted';
interface RunSummary {
  status: RunStatus;
  startedAt: string;
  errorCode: string | null;
}
interface TopicSummary {
  revision:number;
  id: string;
  name: string;
  enabled: boolean;
  mode?: 'find' | 'collect';
  intervalSeconds: number;
  nextRunAt: string;
  lastRun: (RunSummary & { savedSources: number }) | null;
}
interface Topic extends Omit<TopicSummary, 'lastRun'> {
  objective: string;
  guidance: string;
  summary: string;
  nextActions: string[];
  contextTables?: string[];
  modelProfileId?: string | null;
}
interface Candidate {
  id: string;
  name: string;
  url: string;
  discoveredFrom: string;
  reason: string;
  status: string;
  sourceId: string | null;
  sourceRunId: string | null;
  errorCode: string | null;
  evidence: { url: string; observation: string }[];
  assessment?: {
    verdict: 'qualified' | 'unsuitable' | 'unresolved';
    checkedAt: string;
    equivalentTo?: string;
    samples: Array<{ url: string; title: string }>;
    review?: {
      verdict: 'pass' | 'fail' | 'unknown';
      checks: Array<{
        criterion: string;
        verdict: string;
        reason: string;
        evidence: Array<{ url: string; quote: string }>;
      }>;
    };
  };
}
interface Finding extends Candidate {
  codeReview?: { verdict: 'pass' | 'fail' | 'unknown'; reason: string };
  previewCoverage?: ContentCoverage;
  contentReview?: {
    verdict: 'pass' | 'fail' | 'unknown';
    reason: string;
    sampleUrl: string;
  };
  verification?: { persistedCoverage?: ContentCoverage; schedule?: 'enabled'|'held'|'paused' };
  itemsOrigin?: 'collected' | 'existing';
  itemCount?: number;
  items?: Array<{
    id: string;
    title: string;
    url?: string;
    publishedAt?: string;
  }>;
}
interface ContentCoverage {
  items: number;
  textBodies: number;
  richBodies: number;
  textOnlyBodies: number;
  managedResourceRefs: number;
}
interface Run extends RunSummary {
  id: string;
  taskId: string;
  trigger: 'manual' | 'scheduled';
  finishedAt: string | null;
  summary: string;
  sourceIds: string[];
  toolCalls: number;
  tokens: number;
  usageEstimated: boolean;
  details: {
    phase?: 'planning' | 'searching' | 'authoring' | 'verifying' | 'review';
    plan?: {
      question: string;
      searches: Array<{ query: string; url: string; purpose: string }>;
      queries?: Array<{ query: string; purpose: string }>;
    };
    searches?: Array<{
      query: string;
      purpose: string;
      at: string;
      content: Array<{ type: string; text: string }>;
      structuredContent?: unknown;
      links: string[];
      truncated: boolean;
    }>;
    pages?: Array<{
      url: string;
      title: string;
      text: string;
      purpose: string;
      at: string;
      links: Array<{ href: string; text: string }>;
    }>;
    guidance?: string;
    mode?: 'find' | 'collect';
    exploration?: {
      accepted: string[];
      rejected: string[];
      visits: Array<{ url: string; outcome: string }>;
      gaps: string[];
      modelCalls: number;
    };
    contextEvidence?: Array<{
      tool: string;
      target: string;
      links: string[];
      at: string;
      sample?: unknown;
    }>;
    model?: string;
    findings?: Finding[];
    steps: Array<{
      tool: string;
      target?: string;
      errorCode?: string;
      at?: string;
      reused?: boolean;
      resultCount?: number;
      invalidFields?: Array<{ path: string; message: string }>;
    }>;
  };
}
type RunEntry = Omit<Run, 'details'> & { details?: Run['details'] };
const completeRun = (run: RunEntry): run is Run => Boolean(run.details);
interface TopicDetail {
  task: Topic;
  candidates: Candidate[];
  runs: RunEntry[];
  moreCandidates: boolean;
  moreRuns: boolean;
}
interface Options {
  sections?:()=>string[]|undefined;
  api<T>(path: string, method?: string, body?: unknown): Promise<T>;
  openSource(id: string, runId?: string): void;
  openItem(id: string, trigger: HTMLElement): void;
  sourceName(id: string): string | undefined;
  location?(
    id: string,
    view: 'runs' | 'candidates',
    push: boolean,
    runId?: string,
  ): void;
}

const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const compactName = (name: string) => {
  const characters = Array.from(name);
  return characters.length > 32 ? characters.slice(0, 32).join('') + '…' : name;
};
const esc = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ]!,
  );
function safeLink(value: string) {
  try {
    const url = new URL(value);
    if (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
      return `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${esc(url.host + url.pathname)}</a>`;
  } catch {
    /* A malformed recorded URL remains unavailable as a link. */
  }
  return '';
}
function time(value: string) {
  return new Date(value).toLocaleString(
    activeLanguage() === 'en' ? 'en' : 'zh-CN',
    {
      year:
        new Date(value).getFullYear() !== new Date().getFullYear()
          ? 'numeric'
          : undefined,
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    },
  );
}
function status(run?: RunSummary | null) {
  if (run?.status !== 'running' && run?.errorCode === 'RESEARCH_CANCELLED')
    return tr('已停止', 'Stopped');
  return run
    ? {
        running: tr('挖掘中', 'Running'),
        succeeded: tr('已完成', 'Completed'),
        partial: tr('部分完成', 'Partially completed'),
        failed: tr('失败', 'Failed'),
        interrupted: tr('已中断', 'Interrupted'),
      }[run.status]
    : tr('尚未运行', 'Not run yet');
}
export function researchErrorMessage(code: string) {
  const copy: Record<string, string> = {
    SERVICE_UNAVAILABLE: tr(
      '服务暂时无法读取数据，请点击刷新重试。',
      'The service could not load this data. Select Refresh to retry.',
    ),
    RESEARCH_BUSY: tr(
      '正在进行一轮挖掘。请等这一轮结束。',
      'A discovery run is active. Wait for it to finish.',
    ),
    RESEARCH_LLM_DISABLED: tr(
      '请在系统设置 → AI 模型中选择模型，并允许应用调用模型。',
      'Select a model and allow apps to use it in Settings → AI models.',
    ),
    RESEARCH_TOKEN_LIMIT: tr(
      '旧版因模型用量上限停止',
      'Stopped at the former model usage limit',
    ),
    RESEARCH_TOOL_LIMIT: tr(
      '达到探索操作上限',
      'Research operation limit reached',
    ),
    RESEARCH_CANCELLED: tr('本轮已停止', 'Run stopped'),
    RESEARCH_INTERRUPTED: tr('运行被中断', 'Run interrupted'),
    RESEARCH_TIMEOUT: tr('达到本轮时间上限', 'Run time limit reached'),
    RESEARCH_SEARCH_ARGUMENT_INVALID: tr(
      '检索参数不符合搜索工具定义，需要修正。',
      'Correct search arguments to match the tool schema.',
    ),
    RESEARCH_SEARCH_TOOL_INVALID: tr(
      '所选搜索工具不可用或未声明只读，请检查搜索服务。',
      'Check the selected search tool and its read-only declaration.',
    ),
    RESEARCH_SEARCH_CONFIG_INVALID: tr(
      '搜索服务配置无效，请重新选择并保存。',
      'Select and save a valid search provider.',
    ),
    RESEARCH_SEARCH_RATE_LIMITED: tr(
      '搜索服务仍在限流冷却中，原站调查可继续。',
      'Search provider is cooling down after a rate limit. Original-site research can continue.',
    ),
    TASK_MCP_FAILED: tr(
      '外部搜索连接调用失败，已保留调查进展。',
      'The external search connection failed. Research progress is retained.',
    ),
    TASK_MCP_TOOL_FAILED: tr(
      '外部搜索工具未完成请求，已保留调查进展。',
      'The external search tool could not complete the request. Research progress is retained.',
    ),
    RESEARCH_INCOMPLETE: tr(
      '本轮尚未满足发现目标，已保留证据与待查方向。',
      'The discovery objective remains incomplete. Evidence and next routes are retained.',
    ),
    LLM_HTTP_429: tr(
      '模型服务限流或额度不足，请稍后重试，或到模型服务商处检查额度。',
      'The model service is rate limited or out of quota. Retry later or check your quota with the model provider.',
    ),
    LLM_HTTP_401: tr(
      '模型服务拒绝了登录凭据，请在 AI 模型设置中检查密钥。',
      'The model service rejected the credentials. Check the API key in AI model settings.',
    ),
    LLM_HTTP_503: tr(
      '模型服务暂时不可用，请稍后重试。',
      'The model service is temporarily unavailable. Retry later.',
    ),
    LLM_TIMEOUT: tr(
      '模型请求超时，本轮进展和草稿已保留。',
      'The model request timed out. Progress and drafts are retained.',
    ),
    RESEARCH_NO_PROGRESS: tr(
      '换路线后仍未找到新证据',
      'No new evidence after changing approach',
    ),
    RESEARCH_GUIDANCE_INVALID: tr(
      'AI 未返回可用的指导草案，请重试。',
      'AI did not return a usable draft. Try again.',
    ),
    RESEARCH_PLAN_INVALID: tr(
      'AI 没有生成可执行的搜索计划，请调整指导后重试。',
      'AI did not produce an executable search plan.',
    ),
    RESEARCH_BODY_MISSING: tr('没有取得正文', 'Article body missing'),
    RESEARCH_CONTENT_UNVERIFIED: tr(
      '原文核对未通过，需要修正采集方案或补充证据。',
      'Original-content check did not pass; correct extraction or supply evidence.',
    ),
    RESEARCH_COLLECTOR_UNVERIFIED: tr(
      '采集代码审查发现覆盖或失败处理问题，草稿需要修正。',
      'Collector review found a coverage or failure-handling issue. Correct the retained draft.',
    ),
    RESEARCH_COLLECTOR_REVIEW_INVALID: tr(
      '代码审查未取得有效结论，草稿保留，尚不能接入。',
      'Collector review did not return a valid conclusion. Draft retained; integration is unconfirmed.',
    ),
    RESEARCH_CONTENT_REVIEW_INVALID: tr(
      '核对模型没有返回有效结论，尚不能确认采集质量；草稿已保留。',
      'The review model did not return a valid conclusion. Draft retained; collection quality is unconfirmed.',
    ),
    RESEARCH_RATE_LIMITED: tr(
      '该网站本轮已限流，请保留线索并稍后再查。',
      'This origin is rate limited for this pass. Retain the lead for a later attempt.',
    ),
    RESEARCH_VERIFICATION_BUDGET: tr(
      '频道验证已用完本轮时间，草稿保留待复查。',
      'Verification time used up. The draft is saved for a later pass.',
    ),
    RESEARCH_AUTHORING_INCOMPLETE: tr(
      '已核实频道，采集接入尚未完成；证据和草稿保留待续。',
      'Channel evidence is checked; collector integration remains incomplete. Evidence and drafts are retained.',
    ),
    RESEARCH_OUTPUT_INVALID: tr(
      '模型没有提交有效的执行结果，本轮进展已保留。',
      'The model did not submit a valid action result. Progress is retained.',
    ),
    RESEARCH_AUTHORING_READ_LIMIT: tr(
      '页面调查阶段完成，等待编写和预览',
      'Page inspection completed; awaiting authoring and preview',
    ),
    RESEARCH_CANDIDATE_DEFERRED: tr(
      '该频道本轮已验证失败三次，保留草稿，转查其它频道；下一轮可继续。',
      'Three verification attempts failed. Draft retained; investigate another channel until the next pass.',
    ),
    RESEARCH_COLLECTION_FAILED: tr(
      '采集验证失败',
      'Collection verification failed',
    ),
    SOURCE_SCHEMA_CHANGED: tr(
      '页面结构与采集方案不匹配，需要调整采集方法。',
      'The page does not match the proposed collector.',
    ),
    RESEARCH_EVIDENCE_REQUIRED: tr(
      '需要先打开真实栏目，取得可核实的证据。',
      'Open the actual channel before proposing collection.',
    ),
    BROWSER_TIMEOUT: tr(
      '网页读取超时，需要换入口或稍后重试。',
      'Page reading timed out. Try another entry or retry later.',
    ),
    BROWSER_CANCELLED: tr('网页读取已停止。', 'Page reading stopped.'),
    SANDBOX_TIMEOUT: tr(
      '执行超时，尚未完成验证。可查看已有依据，稍后继续核对。',
      'Execution timed out before verification finished. Review the available evidence and check again later.',
    ),
    EXECUTION_LIMIT: tr(
      '执行资源繁忙，保留候选等待验证。',
      'Execution capacity is busy. Candidate retained for verification.',
    ),
    SOURCE_REVISION_CONFLICT: tr('来源已更改。请核对当前版本，重新验证后再启用。','The source changed. Check and verify the current version before enabling it.'),
    RESEARCH_REVISION_CONFLICT:tr('调研任务已在其他地方修改或删除。请核对最新内容后再保存。','This discovery task changed or was removed. Review the latest version before saving.'),
    SOURCE_BUSY: tr(
      '该来源仍在运行，等待空闲后继续验证。',
      'This source is running. Continue verification when it is idle.',
    ),
    NETWORK_DENIED: tr(
      '目标地址被平台网络策略阻止，尚未完成原文核对。',
      'Platform network policy blocked the destination. Original-content verification is incomplete.',
    ),
    SKILL_FILE_UNAVAILABLE: tr(
      '操作指导文件不可用。',
      'The required guidance file is unavailable.',
    ),
    INVALID_HTML_ARGUMENT: tr(
      '采集代码的 HTML 解析参数不正确，需要修正采集方案。',
      'The collector passed invalid HTML extraction arguments.',
    ),
    INVALID_ARGUMENT: tr(
      '请求参数不符合要求，需要修正后重试。',
      'Correct the request parameters before retrying.',
    ),
    RESEARCH_SOURCE_AMBIGUOUS: tr(
      '存在多个可能的已有频道，需要进一步核对。',
      'Several existing channels may match. Review their identity.',
    ),
  };
  return copy[code] ?? code;
}
function stepTarget(tool: string, target?: string) {
  if (tool === 'source_capacity_wait') return undefined;
  return tool === 'continuation_review' && target === 'independent_frontier'
    ? tr('独立拓展新渠道', 'Explore independent channels')
    : target;
}
function stepName(tool: string) {
  const labels: Record<string, string> = {
    browser_session_open: tr('打开网页', 'Opened a page'),
    browser_navigate: tr('访问网页', 'Visited a page'),
    browser_snapshot: tr('读取页面结构', 'Read page structure'),
    browser_find: tr('在页面中查找', 'Searched within a page'),
    browser_evaluate: tr('检查页面内容', 'Inspected page content'),
    browser_network_requests: tr('检查页面请求', 'Inspected page requests'),
    table_rows_list: tr(
      '读取加工结果与反馈',
      'Read workflow outputs and feedback',
    ),
    continuation_review: tr('检查剩余线索并继续', 'Review remaining leads'),
    conclusion_format_correction: tr('修正总结格式', 'Correct summary format'),
    model_retry: tr('重试当前模型请求', 'Retry current model request'),
    model_empty_response: tr('模型未返回正文', 'Model returned no content'),
    model_output_recovery: tr(
      '恢复被截断的模型步骤',
      'Resuming a truncated model step',
    ),
    skills_read: tr('读取操作指导', 'Read guidance'),
    platform_contract: tr('查看采集能力', 'Read collection contract'),
    source_reused: tr('关联已有来源', 'Linked an existing source'),
    research_route_deferred: tr(
      '按已有失败证据延期',
      'Deferred using previous failure evidence',
    ),
    research_assessment: tr('规划与频道评估', 'Plan and evaluate channels'),
    research_plan: tr('制定来源调查路线', 'Plan source investigation routes'),
    research_plan_retry: tr(
      '修正调查计划格式',
      'Correct investigation plan format',
    ),
    research_plan_partial: tr(
      '继续校验通过的调查路线',
      'Continue with validated investigation routes',
    ),
    research_search_unavailable: tr(
      '搜索服务暂不可用',
      'Search provider unavailable',
    ),
    research_channel_review: tr(
      '核实频道正文与价值',
      'Review channel content and value',
    ),
    research_progress: tr(
      '核对目标覆盖与接入顺序',
      'Review coverage and integration order',
    ),
    research_channel_resumed: tr(
      '复核后继续接入',
      'Rechecked and resumed channel',
    ),
    research_collector_review: tr('核查采集代码', 'Review collector code'),
    research_evidence_rejected: tr(
      '频道证据不足',
      'Insufficient channel evidence',
    ),
    source_authoring_deferred: tr('采集草稿待续', 'Resume collector draft'),
    source_verified: tr('通过采集验证', 'Verified collection'),
    source_verifying: tr('开始采集验证', 'Started collection verification'),
    source_capacity_wait: tr('等待执行资源', 'Waiting for execution capacity'),
    source_verification_waiting: tr(
      '保留来源，等待验证',
      'Source retained for verification',
    ),
    source_content_review: tr(
      '核对原文与采集结果',
      'Compare collected content with original',
    ),
    source_content_review_format_retry: tr(
      '修正核对结果格式',
      'Correct review response format',
    ),
    source_verification_failed: tr(
      '采集验证未通过',
      'Collection verification failed',
    ),
  };
  return toolLabel(tool,true) ?? labels[tool] ?? tool;
}

export class ResearchWorkspace {
  private visible = false;
  private selected = '';
  private selectionVersion = 0;
  private runId = '';
  private pinnedRun = '';
  private historicalRun?: Run;
  private runLoading = false;
  private runError?: string;
  private runRequest = 0;
  private view: 'runs' | 'candidates' = 'runs';
  private resultView = 'sources';
  private list: TopicSummary[] = [];
  private listState: 'loading' | 'ready' | 'error' = 'loading';
  private listQuery = '';
  private compactBrowserOpen = false;
  private detail?: TopicDetail;
  private modelProfiles: Array<{ id: string; name: string; model: string }> =
    [];
  private requested = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private busy = false;
  private stoppingRun = '';
  private searchSettingsRequest = 0;
  private searchToolsRequest = 0;
  private searchLoaded = false;
  private searchLoading = false;
  private searchToolsLoading = false;
  private searchSaving = false;
  private searchBaseline?: string;
  private searchEdited = false;
  private candidateOffset = 0;
  private markup = new WeakMap<HTMLElement, string>();
  private conversation: ResearchConversation;
  private contextOptions?: Array<{ id: string; title: string }>;

  constructor(
    private root: HTMLElement,
    private options: Options,
  ) {
    root.classList.add('research-studio');
    root.innerHTML = `
      <header class="task-page-heading"><div><h1>${t('nav.research')}</h1><p>${tr('从搜索证据到持续采集，让每一轮结果指导下一轮。', 'Discover sources, read the evidence, and improve the next pass.')}</p></div>
        <div class="research-actions">
          <button type="button" class="button secondary" data-research-action="refresh">${tr('刷新', 'Refresh')}</button>
          <button type="button" class="button primary" data-research-action="quick">${tr('直接找来源', 'Find sources now')}</button>
          <button type="button" class="button secondary" data-research-action="new">${tr('新建发现任务', 'New discovery task')}</button>
        </div></header>
      <p class="research-error" role="alert" hidden></p>
      <details class="panel research-search-settings" data-search-configuration><summary>${tr('搜索服务', 'Search provider')} · <span data-search-summary>${tr('正在读取…', 'Loading…')}</span></summary>
        <form data-search-settings class="research-brief topic-editor">
          <p class="subtle">${tr('选择已连接的只读搜索工具。结果作为线索，仍需读取原站核实。', 'Choose a connected read-only search tool. Results remain leads that need first-party verification.')}</p>
          <label>${tr('搜索连接', 'Search connection')}<select data-search-connection disabled><option value="">${tr('仅使用公开网页', 'Public pages only')}</option></select></label>
          <label>${tr('检索工具', 'Search tool')}<select data-search-tool disabled></select></label>
          <button type="submit" class="button secondary" disabled>${tr('保存搜索服务', 'Save search provider')}</button>
          <p data-search-feedback role="status"></p><button type="button" class="text-button" data-search-retry hidden>${tr('重新加载', 'Reload')}</button>
        </form>
      </details>
      <form class="panel topic-panel topic-editor" data-research-quick hidden>
        <label>${tr('想找什么来源？', 'What sources should we find?')}<textarea name="objective" rows="3" maxlength="12000" required></textarea></label>
        <div class="research-actions"><button type="submit" class="button primary">${tr('开始调查', 'Start investigation')}</button><button type="button" class="text-button" data-research-action="close-quick">${tr('取消', 'Cancel')}</button></div>
      </form>
      <div class="research-quick-status" data-research-quick-status role="status"></div>
      <p data-research-inventory-status role="status">${tr('正在读取发现任务…', 'Loading discovery tasks…')}</p>
      <div class="panel research-empty" data-research-empty hidden>
        <p>${tr('还没有发现任务。新建后先和 AI 确认第一轮要找什么。', 'Create a discovery task and agree with AI on what to find in the first pass.')}</p>
      </div>
      <div class="task-workbench research-layout" data-research-workbench hidden>
        <details class="task-browser panel" data-research-browser open aria-label="${tr('发现任务列表', 'Discovery tasks')}">
          <summary>${tr('切换发现任务', 'Switch discovery task')}</summary>
          <div class="research-browser-content"><div class="task-browser-tools"><label class="search"><input type="search" data-research-filter aria-label="${tr('搜索发现任务', 'Search discovery tasks')}" placeholder="${tr('搜索发现任务…', 'Search discovery tasks…')}" /></label></div>
          <div class="task-browser-list" data-research-list></div>
          </div>
        </details>
        <div class="research-desk"><section class="panel research-detail" data-research-detail hidden>
          <header class="research-head">
            <div><h2 data-research-name tabindex="-1"></h2><details class="research-brief" data-research-settings><summary>${tr('任务说明与设置', 'Task brief and settings')}</summary><p data-research-objective class="subtle research-prose"></p>
<p data-research-guidance class="research-prose"></p><div data-research-next></div><div class="research-task-settings">
              <label>${tr('处理方式', 'Discovery mode')} <select data-research-mode>
                <option value="find">${tr('仅调查来源', 'Find sources only')}</option>
                <option value="collect">${tr('发现并验证接入', 'Discover and verify collection')}</option>
              </select></label>
              <label>${tr('发现模型', 'Discovery model')} <select data-research-model><option value="">${tr('跟随默认模型', 'Use default model')}</option></select></label>
              <label class="research-schedule"><input type="checkbox" data-research-schedule> ${tr('定时挖掘', 'Scheduled discovery')}</label>
            </div></details></div>
            <div class="research-actions">
              <button type="button" class="button secondary" data-research-action="guide">${tr('指导下轮', 'Guide next run')}</button>
              <button type="button" class="button secondary" data-research-action="context">${tr('发现依据', 'Discovery inputs')}</button>
              <button type="button" class="button primary" data-research-action="run"></button>
            </div>
          </header>
          <section class="research-inputs" data-research-context hidden></section>
          <p class="subtle" data-research-notice role="status"></p>
          <nav class="research-tabs" aria-label="${tr('发现任务详情', 'Discovery task details')}">
            <button type="button" class="text-button" data-research-tab="runs" aria-controls="research-runs" aria-pressed="true">${tr('运行记录', 'Run history')}</button>
            <button type="button" class="text-button" data-research-tab="candidates" aria-controls="research-candidates" aria-pressed="false">${tr('候选来源', 'Candidates')}</button>
          </nav>
          <section class="research-body" id="research-runs">
            <div class="research-actions" data-research-history>
              <label for="research-run-select">${tr('选择运行', 'Select a run')}</label>
              <select id="research-run-select"></select>
              <button type="button" class="text-button" data-research-action="older" hidden>${tr('加载更早', 'Load older runs')}</button>
            </div>
            <div data-research-run-status role="status" hidden></div><div data-research-run></div>
          </section>
          <section class="research-body" id="research-candidates" hidden>
            <div data-research-candidates></div>
            <div class="research-actions">
              <button type="button" class="text-button" data-research-action="candidate-back" hidden>${tr('上一页', 'Previous page')}</button>
              <button type="button" class="text-button" data-research-action="candidate-next" hidden>${tr('下一页', 'Next page')}</button>
            </div>
          </section>
        </section></div>
        <p data-research-loading class="subtle" role="status" hidden>${tr('正在读取发现任务…', 'Loading discovery task…')}</p>
      </div>`;
    const browser = this.q<HTMLDetailsElement>('[data-research-browser]');
    const compactBrowser = matchMedia('(max-width: 1050px)');
    const syncBrowser = () => {
      // A desktop default is not a compact expansion request. Keep a focused
      // browser usable, and otherwise retain the user's compact disclosure choice.
      if (
        compactBrowser.matches &&
        browser.querySelector('.research-browser-content')!
          .contains(document.activeElement)
      )
        this.compactBrowserOpen = true;
      browser.open = !compactBrowser.matches || this.compactBrowserOpen;
    };
    browser.querySelector('summary')!.addEventListener('click', () => {
      if (compactBrowser.matches) this.compactBrowserOpen = !browser.open;
    });
    compactBrowser.addEventListener('change', syncBrowser);
    syncBrowser();
    this.conversation = new ResearchConversation(
      root,
      options.api,
      (scope, draft, run) => this.acceptGuidance(scope.taskId, draft, run,scope.revision),
      (error) =>
        researchErrorMessage(
          error instanceof Error ? error.message : String(error),
        ),
      () => this.render(),
    );
    root.addEventListener('click', (event) => this.click(event));
    this.q<HTMLInputElement>('[data-research-filter]').addEventListener(
      'input',
      (event) => {
        this.listQuery = (event.target as HTMLInputElement).value;
        this.render();
      },
    );
    this.q<HTMLDetailsElement>('[data-search-configuration]').addEventListener(
      'toggle',
      () => {
        if (
          this.q<HTMLDetailsElement>('[data-search-configuration]').open &&
          !this.searchLoaded &&
          !this.searchLoading
        )
          void this.loadSearchSettings();
      },
    );
    this.q('[data-search-connection]').addEventListener('change', () => {
      this.searchEdited = true;
      void this.loadSearchTools();
    });
    this.q('[data-search-tool]').addEventListener('change', () => {
      this.searchEdited = true;
      this.searchFeedback('');
      this.syncSearchControls();
    });
    this.q('[data-search-retry]').addEventListener('click', () => {
      if (!this.searchLoaded) void this.loadSearchSettings();
      else
        void this.loadSearchTools(
          this.q<HTMLSelectElement>('[data-search-tool]').value || undefined,
        );
    });
    this.q<HTMLFormElement>('[data-search-settings]').addEventListener(
      'submit',
      (event) => {
        event.preventDefault();
        void this.saveSearchSettings();
      },
    );
    this.q<HTMLSelectElement>('#research-run-select').addEventListener(
      'change',
      (event) => {
        this.selectRun((event.target as HTMLSelectElement).value, true);
        this.render();
        void this.loadPinnedRun();
      },
    );
    this.q<HTMLFormElement>('[data-research-quick]').addEventListener(
      'submit',
      (event) => {
        event.preventDefault();
        void this.quickFind(event.currentTarget as HTMLFormElement);
      },
    );
    this.q<HTMLSelectElement>('[data-research-mode]').addEventListener(
      'change',
      (event) => {
        const mode = (event.currentTarget as HTMLSelectElement).value;
        void this.action(async (id) => {
          await options.api(`/research/tasks/${id}`, 'PATCH', { revision:this.detail?.task.revision,mode });
        });
      },
    );
    this.q<HTMLSelectElement>('[data-research-model]').addEventListener(
      'change',
      (event) => {
        const modelProfileId =
          (event.currentTarget as HTMLSelectElement).value || null;
        void this.action(async (id) => {
          await options.api(`/research/tasks/${id}`, 'PATCH', {
            revision:this.detail?.task.revision,modelProfileId,
          });
        });
      },
    );
    this.q<HTMLInputElement>('[data-research-schedule]').addEventListener(
      'change',
      (event) => {
        const enabled = (event.target as HTMLInputElement).checked;
        const task = this.detail?.task;
        if (!task) return;
        const previous = task.enabled;
        task.enabled = enabled;
        void this.action(async (id) => {
          try {
            await options.api(`/research/tasks/${id}`, 'PATCH', { revision:task.revision,enabled });
          } catch (error) {
            task.enabled = previous;
            throw error;
          }
        });
      },
    );
  }

  hasUnsavedChanges() {
    const search = JSON.stringify([
      this.q<HTMLSelectElement>('[data-search-connection]').value,
      this.q<HTMLSelectElement>('[data-search-tool]').value,
    ]);
    return this.conversation.hasUnsavedChanges() || this.searchSaving ||
      Boolean(this.q<HTMLTextAreaElement>('[data-research-quick] textarea').value.trim()) ||
      Boolean(this.searchEdited && this.searchBaseline && search !== this.searchBaseline) ||
      [...this.root.querySelectorAll<HTMLInputElement>('[data-research-table]')].some(field => field.checked !== field.defaultChecked);
  }
  private q<T extends HTMLElement = HTMLElement>(selector: string) {
    return this.root.querySelector<T>(selector)!;
  }
  private searchFeedback(message: string, failed = false) {
    const note = this.q('[data-search-feedback]');
    note.textContent = message;
    note.classList.toggle('settings-error', failed);
    note.setAttribute('role', failed ? 'alert' : 'status');
  }
  private syncSearchControls() {
    const connection = this.q<HTMLSelectElement>('[data-search-connection]');
    const tool = this.q<HTMLSelectElement>('[data-search-tool]');
    const locked =
      this.searchLoading || this.searchSaving || !this.searchLoaded;
    connection.disabled = locked;
    tool.disabled =
      locked ||
      this.searchToolsLoading ||
      !connection.value ||
      !Array.from(tool.options).some((option) => !option.disabled);
    this.q<HTMLButtonElement>('[data-search-settings] [type=submit]').disabled =
      locked ||
      this.searchToolsLoading ||
      Boolean(
        connection.value &&
        (tool.disabled || !tool.value || tool.selectedOptions[0]?.disabled),
      );
    this.q<HTMLButtonElement>('[data-search-retry]').disabled =
      this.searchLoading || this.searchToolsLoading || this.searchSaving;
  }
  private async loadSearchSettings() {
    if (this.searchLoading || this.searchSaving) return;
    const request = ++this.searchSettingsRequest;
    this.searchLoading = true;
    this.q('[data-search-retry]').hidden = true;
    this.searchFeedback(tr('正在读取搜索服务…', 'Loading search settings…'));
    this.syncSearchControls();
    try {
      const [configuration, connections] = await Promise.all([
        this.options.api<{
          provider: { connectionId: string; toolName: string } | null;
        }>('/research/search-provider'),
        this.options.api<{ items: Array<{ id: string; name: string }> }>(
          '/task-mcp',
        ),
      ]);
      if (request !== this.searchSettingsRequest) return;
      const select = this.q<HTMLSelectElement>('[data-search-connection]');
      select.replaceChildren(
        new Option(tr('仅使用公开网页', 'Public pages only'), ''),
      );
      for (const connection of connections.items)
        select.add(new Option(connection.name, connection.id));
      const saved = configuration.provider;
      this.searchBaseline = JSON.stringify([saved?.connectionId ?? '', saved?.toolName ?? '']);
      this.searchEdited = false;
      if (
        saved &&
        !connections.items.some(
          (connection) => connection.id === saved.connectionId,
        )
      ) {
        const missing = new Option(
          tr('已保存连接（当前不可用）', 'Saved connection (unavailable)'),
          saved.connectionId,
        );
        missing.disabled = true;
        select.add(missing);
      }
      select.value = saved?.connectionId ?? '';
      this.q('[data-search-summary]').textContent = saved
        ? select.selectedOptions[0]!.textContent
        : tr('公开网页', 'Public pages');
      this.searchLoaded = true;
      this.searchLoading = false;
      await this.loadSearchTools(saved?.toolName);
    } catch (error) {
      if (request !== this.searchSettingsRequest) return;
      this.searchFeedback(
        tr(
          '搜索服务暂时无法读取，请重新加载。',
          'Could not load search settings. Reload to retry.',
        ) +
          ' ' +
          (error instanceof Error ? error.message : String(error)),
        true,
      );
      this.q('[data-search-retry]').hidden = false;
    } finally {
      if (request === this.searchSettingsRequest) this.searchLoading = false;
      this.syncSearchControls();
    }
  }
  private async loadSearchTools(selected?: string) {
    const request = ++this.searchToolsRequest;
    const connection = this.q<HTMLSelectElement>(
      '[data-search-connection]',
    ).value;
    const select = this.q<HTMLSelectElement>('[data-search-tool]');
    select.replaceChildren();
    this.q('[data-search-retry]').hidden = true;
    this.searchToolsLoading = Boolean(connection);
    this.searchFeedback(
      connection ? tr('正在读取检索工具…', 'Loading search tools…') : '',
    );
    this.syncSearchControls();
    if (!connection) return;
    try {
      const { items } = await this.options.api<{
        items: Array<{
          name: string;
          title?: string;
          annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
        }>;
      }>(`/task-mcp/${connection}/tools`);
      if (request !== this.searchToolsRequest) return;
      const tools = items.filter(
        (tool) =>
          tool.annotations?.readOnlyHint === true &&
          tool.annotations.destructiveHint !== true,
      );
      for (const tool of tools)
        select.add(new Option(tool.title ?? tool.name, tool.name));
      if (selected) {
        if (!tools.some((tool) => tool.name === selected)) {
          const missing = new Option(
            selected + tr('（当前不可用）', ' (unavailable)'),
            selected,
          );
          missing.disabled = true;
          select.add(missing);
        }
        select.value = selected;
      }
      const unavailable = Boolean(
        selected && !tools.some((tool) => tool.name === selected),
      );
      this.searchFeedback(
        unavailable
          ? tr(
              '已保存的工具当前不可用，请选择其他只读工具或重新加载。',
              'The saved tool is unavailable. Choose another read-only tool or reload.',
            )
          : tools.length
            ? ''
            : tr(
                '该连接没有可用的只读检索工具。',
                'This connection has no read-only search tool.',
              ),
        unavailable || !tools.length,
      );
      this.q('[data-search-retry]').hidden =
        !unavailable && Boolean(tools.length);
    } catch (error) {
      if (request !== this.searchToolsRequest) return;
      if (selected) {
        const missing = new Option(
          selected + tr('（尚未确认）', ' (unconfirmed)'),
          selected,
        );
        missing.disabled = true;
        select.add(missing);
        select.value = selected;
      }
      this.searchFeedback(
        tr(
          '检索工具暂时无法读取，请重新加载或选择其他连接。',
          'Could not load tools. Reload or choose another connection.',
        ) +
          ' ' +
          (error instanceof Error ? error.message : String(error)),
        true,
      );
      this.q('[data-search-retry]').hidden = false;
    } finally {
      if (request === this.searchToolsRequest) {
        this.searchToolsLoading = false;
        this.syncSearchControls();
      }
    }
  }
  private async saveSearchSettings() {
    const button = this.q<HTMLButtonElement>(
      '[data-search-settings] [type=submit]',
    );
    if (button.disabled || this.searchSaving) return;
    const connection = this.q<HTMLSelectElement>('[data-search-connection]');
    const connectionId = connection.value;
    const toolName = this.q<HTMLSelectElement>('[data-search-tool]').value;
    const label = connectionId
      ? connection.selectedOptions[0]!.textContent
      : tr('公开网页', 'Public pages');
    this.searchSaving = true;
    button.textContent = tr('正在保存…', 'Saving…');
    this.searchFeedback('');
    this.syncSearchControls();
    try {
      await this.options.api('/research/search-provider', 'PUT', {
        binding: connectionId ? { connectionId, toolName } : null,
      });
      this.searchBaseline = JSON.stringify([connectionId, connectionId ? toolName : '']);
      this.searchEdited = false;
      this.searchSettingsRequest++;
      this.q('[data-search-summary]').textContent = label;
      this.searchFeedback(tr('搜索服务已保存。', 'Search provider saved.'));
    } catch (error) {
      this.searchFeedback(
        error instanceof Error ? error.message : String(error),
        true,
      );
    } finally {
      this.searchSaving = false;
      button.textContent = tr('保存搜索服务', 'Save search provider');
      this.syncSearchControls();
    }
  }
  private setMarkup(selector: string, content: string) {
    const element = this.q(selector);
    if (this.markup.get(element) === content) return;
    const open = new Map(
      Array.from(
        element.querySelectorAll<HTMLDetailsElement>('details[data-key]'),
        (item) => [item.dataset.key, item.open],
      ),
    );
    element.innerHTML = content;
    for (const item of element.querySelectorAll<HTMLDetailsElement>(
      'details[data-key]',
    ))
      item.open = open.get(item.dataset.key) ?? item.open;
    this.markup.set(element, content);
  }
  show(id?: string, view?: string, runId?: string) {
    if (id && id !== this.selected) this.select(id, false);
    if (id) this.selectRun(runId ?? '', false);
    if (id) this.view = view === 'candidates' ? 'candidates' : 'runs';
    this.root.hidden = false;
    this.visible = true;
    this.syncLocation();
    this.render();
    const searchVersion = this.searchSettingsRequest;
    void this.options
      .api<{ provider: { toolName: string } | null }>(
        '/research/search-provider',
      )
      .then((data) => {
        if (
          this.visible &&
          searchVersion === this.searchSettingsRequest &&
          !this.searchLoaded
        )
          this.q('[data-search-summary]').textContent = data.provider
            ? tr('已连接外部搜索', 'External search connected')
            : tr('公开网页', 'Public pages');
      })
      .catch(() => {
        if (
          this.visible &&
          searchVersion === this.searchSettingsRequest &&
          !this.searchLoaded
        )
          this.q('[data-search-summary]').textContent = tr(
            '暂时无法读取，展开重试',
            'Unavailable; expand to retry',
          );
      });
    void this.options
      .api<{
        llm?: { profiles: Array<{ id: string; name: string; model: string }> };
      }>('/settings/llm')
      .then((data) => {
        this.modelProfiles = data.llm?.profiles ?? [];
        if (this.visible) this.render();
      })
      .catch((error) => {
        if (this.visible) this.error(error);
      });
    return this.reload();
  }
  hide() {
    this.conversation.close();
    this.q('[data-research-quick]').hidden = true;
    this.visible = false;
    this.root.hidden = true;
    this.requested++;
    this.selectionVersion++;
    this.runRequest++;
    this.runLoading = false;
    clearTimeout(this.timer);
  }
  private async quickFind(form: HTMLFormElement) {
    if (this.busy) return;
    const objective = String(new FormData(form).get('objective') ?? '').trim();
    if (!objective) return;
    this.busy = true;
    const selection = this.selectionVersion;
    this.requested++;
    clearTimeout(this.timer);
    const submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
    const field = form.querySelector<HTMLTextAreaElement>('[name=objective]')!;
    const close = form.querySelector<HTMLButtonElement>(
      '[data-research-action=close-quick]',
    )!;
    field.disabled = submit.disabled = true;
    submit.textContent = tr('正在创建任务…', 'Creating task…');
    close.textContent = tr('收起', 'Hide');
    this.error();
    this.quickStatus(tr('正在创建发现任务…', 'Creating a discovery task…'));
    this.render();
    let created: Topic | undefined;
    let failure: unknown;
    try {
      const task = await this.options.api<Topic>('/research/tasks', 'POST', {
        name: Array.from(objective.split(/\r?\n/, 1)[0]!).slice(0, 96).join(''),
        objective,
        mode: 'find',
      });
      created = task;
      this.list = [
        ...this.list.filter((item) => item.id !== task.id),
        { ...task, lastRun: null },
      ];
      if (this.visible && selection === this.selectionVersion)
        this.select(task.id);
      const adopted = this.selectionVersion;
      form.reset();
      form.hidden = true;
      this.quickStatus(
        tr(
          `「${compactName(task.name)}」已创建，正在启动调查…`,
          `“${compactName(task.name)}” created. Starting investigation…`,
        ),
        task.id,
      );
      this.render();
      const startLocation = location.hash;
      await this.options.api<Run>(`/research/tasks/${task.id}/run`, 'POST');
      if (
        this.visible &&
        this.selected === task.id &&
        adopted === this.selectionVersion &&
        startLocation === location.hash
      )
        this.selectRun('', true);
      this.quickStatus(
        tr(
          `已开始调查「${compactName(task.name)}」。`,
          `Investigation started: “${compactName(task.name)}”.`,
        ),
        task.id,
      );
    } catch (error) {
      failure = error;
    } finally {
      this.busy = false;
      field.disabled = submit.disabled = false;
      submit.textContent = tr('开始调查', 'Start investigation');
      close.textContent = tr('取消', 'Cancel');
      if (failure) {
        const reason = researchErrorMessage(
          failure instanceof Error ? failure.message : String(failure),
        );
        this.quickStatus(
          created
            ? tr(
                `「${compactName(created.name)}」已创建，但启动结果未确认。请打开任务检查运行记录后重试。`,
                `“${compactName(created.name)}” was created, but the start result is unconfirmed. Check its run history before retrying.`,
              )
            : tr(
                '创建结果未确认，输入已保留。请核对任务列表后再重试。',
                'Creation is unconfirmed. Your input is retained. Check the task list before retrying.',
              ),
          created?.id,
          true,
          reason,
        );
      }
      if (this.visible) {
        this.render();
        await this.reload();
        if (
          failure &&
          created &&
          this.detail?.task.id === created.id &&
          this.detail.runs.length &&
          this.q('[data-research-quick-status]').dataset.taskId === created.id
        )
          this.quickStatus(
            tr(
              `「${compactName(created.name)}」已有调查运行，请查看运行结果。`,
              `“${compactName(created.name)}” has a recorded investigation. Check its result.`,
            ),
            created.id,
          );
      }
    }
  }

  private quickStatus(
    message: string,
    id?: string,
    failed = false,
    reason?: string,
  ) {
    const notice = this.q('[data-research-quick-status]');
    notice.textContent = message;
    notice.classList.toggle('is-error', failed);
    notice.dataset.taskId = id ?? '';
    notice.setAttribute('role', failed ? 'alert' : 'status');
    if (reason) {
      const diagnostics = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = tr('错误详情', 'Error details');
      const content = document.createElement('p');
      content.textContent = reason;
      diagnostics.append(summary, content);
      notice.append(diagnostics);
    }
    if (id) {
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'text-button';
      open.dataset.researchTopic = id;
      open.textContent = tr('查看任务', 'View task');
      notice.append(open);
    }
  }

  private async acceptGuidance(
    id: string | undefined,
    draft: GuidanceDraft,
    run: boolean,
    revision?:number,
  ) {
    const task = id
      ? await this.options.api<Topic>(`/research/tasks/${id}`, 'PATCH', {
          revision,guidance: draft.guidance,
        })
      : await this.options.api<Topic>('/research/tasks', 'POST', draft);
    if (task.id !== this.selected) this.select(task.id);
    let startError: unknown;
    if (run) {
      try {
        const startLocation = location.hash;
        await this.options.api<Run>(`/research/tasks/${task.id}/run`, 'POST');
        if (
          this.visible &&
          this.selected === task.id &&
          location.hash === startLocation
        ) {
          this.view = 'runs';
          this.selectRun('', true);
        }
      } catch (error) {
        startError = error;
      }
    }
    await this.reload();
    this.q('[data-research-notice]').textContent = tr(
      '指导已确认。下次运行会采用这版。',
      'Guidance approved for the next run.',
    );
    if (startError) this.error(startError);
  }
  private select(id: string, push = true) {
    this.selectionVersion++;
    this.selected = id;
    this.detail = undefined;
    this.runId = '';
    this.pinnedRun = '';
    this.historicalRun = undefined;
    this.runLoading = false;
    this.runError = undefined;
    this.runRequest++;
    this.resultView = 'sources';
    this.view = 'runs';
    this.candidateOffset = 0;
    this.contextOptions = undefined;
    this.q('[data-research-context]').hidden = true;
    this.q('[data-research-notice]').textContent = '';
    this.q<HTMLDetailsElement>('[data-research-settings]').open = false;
    this.syncLocation(push);
  }
  private syncLocation(push = false) {
    if (this.selected && this.visible)
      this.options.location?.(
        this.selected,
        this.view,
        push,
        this.pinnedRun || undefined,
      );
  }
  private selectRun(id: string, push: boolean) {
    if (id !== this.pinnedRun) {
      this.runError = undefined;
      this.runLoading = false;
      this.runRequest++;
    }
    this.pinnedRun = id;
    this.runId = id || this.detail?.runs[0]?.id || '';
    this.syncLocation(push);
  }
  private currentRun() {
    const entry = this.detail?.runs.find((run) => run.id === this.runId);
    return entry && completeRun(entry)
      ? entry
      : this.historicalRun?.id === this.runId
        ? this.historicalRun
        : undefined;
  }
  private async loadPinnedRun(trigger?: HTMLElement, force = false) {
    const id = this.pinnedRun || this.runId;
    if (!id || !this.detail) return;
    const request = ++this.runRequest;
    const taskId = this.selected;
    const selection = this.selectionVersion;
    const href = location.hash;
    const ownsFocus = trigger && document.activeElement === trigger;
    const ownsRead = () =>
      this.visible &&
      request === this.runRequest &&
      selection === this.selectionVersion &&
      taskId === this.selected &&
      id === (this.pinnedRun || this.runId);
    if (this.detail.runs.some((run) => run.id === id && completeRun(run))) {
      this.runLoading = false;
      this.runError = undefined;
      this.render();
      return;
    }
    const cached = this.historicalRun;
    const summary = this.detail.runs.find((run) => run.id === id);
    if (
      !force &&
      !trigger &&
      cached?.id === id &&
      cached.status !== 'running' &&
      (!summary ||
        (['status', 'finishedAt', 'summary', 'toolCalls', 'tokens'].every(
          (key) => cached[key as keyof Run] === summary[key as keyof RunEntry],
        ) &&
          JSON.stringify(cached.sourceIds) ===
            JSON.stringify(summary.sourceIds)))
    ) {
      this.runLoading = false;
      return;
    }
    this.runLoading =
      Boolean(trigger) || (!this.currentRun() && !this.runError);
    this.render();
    try {
      const run = await this.options.api<Run>(`/research/runs/${id}`);
      if (!ownsRead()) return;
      if (run.id !== id || run.taskId !== taskId)
        throw new Error(
          tr(
            '这条运行记录不属于当前发现任务。',
            'This run does not belong to the selected discovery task.',
          ),
        );
      this.historicalRun = run;
      this.runError = undefined;
    } catch (error) {
      if (ownsRead())
        this.runError = error instanceof Error ? error.message : String(error);
    } finally {
      if (ownsRead()) {
        const active = document.activeElement;
        const recoverFocus =
          (ownsFocus && (active === trigger || active === document.body)) ||
          (!this.runError &&
            active instanceof HTMLElement &&
            this.q('[data-research-run-status]').contains(active));
        this.runLoading = false;
        this.render();
        if (
          recoverFocus &&
          location.hash === href &&
          this.root.checkVisibility() &&
          (document.activeElement === trigger ||
            document.activeElement === document.body)
        ) {
          const target =
            this.root.querySelector<HTMLElement>(
              '[data-research-action="retry-run"]',
            ) ?? this.q('#research-run-select');
          target.focus({ preventScroll: true });
          target.scrollIntoView({ block: 'nearest' });
        }
      }
    }
  }
  private detailPath(runOffset = 0) {
    return `/research/tasks/${this.selected}?history=summary&offset=${this.candidateOffset}&runOffset=${runOffset}`;
  }
  private error(error?: unknown) {
    const element = this.q('.research-error');
    element.hidden = !error;
    element.textContent =
      error instanceof Error ? researchErrorMessage(error.message) : '';
  }
  private async reload(forceRun = false) {
    clearTimeout(this.timer);
    const request = ++this.requested;
    const current = () => this.visible && request === this.requested;
    let inventoryError: unknown;
    let detailError: unknown;
    if (this.listState !== 'ready') {
      this.listState = 'loading';
      this.render();
    }
    const retainSelected = (items: TopicSummary[]) => {
      const data = this.detail;
      const newest = data?.runs[0];
      return data && !items.some((item) => item.id === data.task.id)
        ? [
            ...items,
            {
              ...data.task,
              lastRun: newest
                ? { ...newest, savedSources: newest.sourceIds.length }
                : null,
            },
          ]
        : items;
    };
    const inventory = this.options
      .api<{ items: TopicSummary[] }>('/research/tasks')
      .then(({ items }) => {
        if (!current()) return;
        if (!this.selected) this.select(items[0]?.id ?? '', false);
        this.list = retainSelected(items);
        this.listState = 'ready';
        this.render();
      })
      .catch((error) => {
        if (!current()) return;
        inventoryError = error;
        this.listState = 'error';
        this.error(error);
        this.render();
      });
    const loadDetail = async () => {
      if (!current() || !this.selected) return;
      const taskId = this.selected;
      try {
        const data = await this.options.api<TopicDetail>(this.detailPath());
        if (!current() || taskId !== this.selected) return;
        const previous = this.detail?.runs ?? [];
        const newest = data.runs[0];
        this.runId = this.pinnedRun || newest?.id || '';
        if (previous.length > data.runs.length) {
          const incoming = new Set(data.runs.map((run) => run.id));
          data.runs.push(...previous.filter((run) => !incoming.has(run.id)));
          data.moreRuns = this.detail!.moreRuns;
        }
        this.detail = data;
        this.list = retainSelected(this.list);
        if (newest?.status !== 'running') this.stoppingRun = '';
        this.render();
        if (this.runId) await this.loadPinnedRun(undefined, forceRun);
      } catch (error) {
        if (!current() || taskId !== this.selected) return;
        detailError = error;
        this.error(error);
        this.render();
        this.q('[data-research-loading]').hidden = true;
      }
    };
    // A direct task address can read its content immediately, independently of the inventory.
    await Promise.allSettled([
      inventory,
      this.selected ? loadDetail() : inventory.then(loadDetail),
    ]);
    if (current()) {
      this.error(detailError || inventoryError);
      this.render();
      if (!this.busy) {
        const polling = this.list.some(
          ({ lastRun }) => lastRun?.status === 'running',
        );
        this.timer = setTimeout(
          () => void this.reload(),
          polling ? 2500 : 15000,
        );
      }
    }
  }
  private async action(action: (id: string) => Promise<void>) {
    if (this.busy || !this.selected) return;
    const selected = this.selected;
    this.busy = true;
    this.requested++;
    clearTimeout(this.timer);
    this.error();
    this.render();
    let failure: unknown;
    try {
      await action(selected);
    } catch (error) {
      failure = error;
    } finally {
      this.busy = false;
      if (this.visible) {
        this.render();
        await this.reload();
        if (failure && this.selected === selected) this.error(failure);
      }
    }
  }
  private click(event: Event) {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      'button',
    );
    if (!button || button.disabled) return;
    const {
      researchAction: action,
      researchTopic: id,
      researchTab: tab,
      researchSource: source,
    } = button.dataset;
    if (action === 'quick' || action === 'close-quick') {
      if (action === 'quick') this.conversation.close();
      const form = this.q<HTMLFormElement>('[data-research-quick]');
      form.hidden = action !== 'quick';
      if (!form.hidden) form.querySelector('textarea')?.focus();
      return;
    }
    if (button.dataset.researchResult) {
      this.resultView = button.dataset.researchResult;
      this.renderRun();
    }
    if (button.dataset.researchFeedback && this.detail) {
      const run = button.closest('#research-runs')
        ? this.currentRun()
        : undefined;
      const finding =
        run?.details.findings?.find(
          (entry) => entry.id === button.dataset.researchFinding,
        ) ??
        this.detail.candidates.find(
          (entry) => entry.id === button.dataset.researchFinding,
        ) ??
        run?.details.pages
          ?.map((page, index) => ({
            id: `page-${index}`,
            name: page.title,
            url: page.url,
            reason: page.purpose,
          }))
          .find((entry) => entry.id === button.dataset.researchFinding);
      if (finding) {
        const judgment =
          button.dataset.researchFeedback === 'useful'
            ? tr(
                '这类内容有帮助，希望下轮多找类似来源。',
                'This is useful. Find more sources like this.',
              )
            : tr(
                '这类内容偏离了我的需求，请调整下轮选源标准。',
                'This misses my needs. Revise the source selection.',
              );
        const task = this.detail.task;
        this.conversation.open(
          {
            taskId: task.id,revision:task.revision,
            runId: run?.id,
            approved: {
              name: task.name,
              objective: task.objective,
              guidance: task.guidance,
            },
          },
          button,
          judgment +
            '\n' +
            finding.name +
            '\n' +
            finding.url +
            '\n' +
            (button.dataset.researchArticle ?? finding.reason),
        );
      }
    }
    const fromQuick = Boolean(button.closest('[data-research-quick-status]'));
    const compactChoice =
      Boolean(button.closest('[data-research-browser]')) &&
      matchMedia('(max-width: 1050px)').matches;
    const browser = this.q<HTMLDetailsElement>('[data-research-browser]');
    const browserSummary = browser.querySelector('summary')!;
    if (id && compactChoice) {
      this.compactBrowserOpen = false;
      browser.open = false;
      browserSummary.focus();
    }
    if (id && (id !== this.selected || fromQuick || compactChoice)) {
      if (id !== this.selected) this.select(id);
      const selection = this.selectionVersion;
      this.render();
      void this.reload().then(() => {
        if (
          (fromQuick ||
            (compactChoice && document.activeElement === browserSummary)) &&
          this.visible &&
          this.selectionVersion === selection &&
          this.selected === id &&
          this.detail?.task.id === id
        ) {
          this.q('[data-research-detail]').scrollIntoView({ block: 'start' });
          this.q('[data-research-name]').focus({ preventScroll: true });
        }
      });
    }
    if (tab === 'runs' || tab === 'candidates') {
      this.view = tab;
      this.syncLocation(true);
      this.render();
    }
    if (action === 'retry-run') {
      button.focus({ preventScroll: true });
      void this.loadPinnedRun(button);
    }
    if (source)
      this.options.openSource(source, button.dataset.researchSourceRun);
    if (button.dataset.researchItem)
      this.options.openItem(button.dataset.researchItem, button);
    if (action === 'new') this.conversation.open({}, button);
    if (action === 'refresh') void this.reload(true);
    if (action === 'context') {
      if (this.contextOptions) {
        const panel = this.q('[data-research-context]');
        panel.hidden = !panel.hidden;
        return;
      }
      const selected = this.selected;
      void this.options
        .api<{ items: Array<{ id: string; title: string }> }>('/tables')
        .then(({ items }) => {
          if (selected !== this.selected) return;
          this.contextOptions = items;
          this.q('[data-research-context]').hidden = false;
          this.render();
        })
        .catch((error) => this.error(error));
    }
    if (action === 'save-context') {
      const contextTables = Array.from(
        this.root.querySelectorAll<HTMLInputElement>(
          '[data-research-table]:checked',
        ),
        (el) => el.value,
      );
      void this.action(async (id) => {
        await this.options.api(`/research/tasks/${id}`, 'PATCH', {
          revision:this.detail?.task.revision,contextTables,
        });
      });
    }
    if (action === 'close-context')
      this.q('[data-research-context]').hidden = true;
    if ((action === 'guide' || action === 'review') && this.detail) {
      const { task } = this.detail;
      const reviewed = this.currentRun();
      if (action === 'review' && !reviewed) return;
      this.conversation.open(
        {
          taskId: task.id,revision:task.revision,
          runId: reviewed?.id,
          runTime: reviewed ? time(reviewed.startedAt) : undefined,
          approved: {
            name: task.name,
            objective: task.objective,
            guidance: task.guidance,
          },
        },
        button,
      );
    }
    if (action === 'run') {
      const startLocation = location.hash;
      const latest = this.detail?.runs[0];
      const name = compactName(this.detail?.task.name ?? '');
      void this.action(async (taskId) => {
        if (latest?.status === 'running') {
          const result = await this.options.api<{
            cancellationRequested: boolean;
          }>(`/research/runs/${latest.id}/cancel`, 'POST');
          if (result.cancellationRequested) this.stoppingRun = latest.id;
        } else {
          await this.options.api(`/research/tasks/${taskId}/run`, 'POST');
          if (this.q('[data-research-quick-status]').dataset.taskId === taskId)
            this.quickStatus(
              tr(
                `已开始调查「${name}」。`,
                `Investigation started: “${name}”.`,
              ),
              taskId,
            );
          if (taskId === this.selected && location.hash === startLocation) {
            this.view = 'runs';
            this.selectRun('', true);
          }
        }
      });
    }
    if (action === 'candidate-back' || action === 'candidate-next') {
      this.candidateOffset += action === 'candidate-back' ? -20 : 20;
      void this.reload();
    }
    if (action === 'older' && this.detail?.moreRuns) {
      const detail = this.detail;
      void this.action(async (taskId) => {
        const data = await this.options.api<TopicDetail>(
          this.detailPath(detail.runs.length),
        );
        if (taskId !== this.selected || this.detail !== detail) return;
        const known = new Set(detail.runs.map((run) => run.id));
        detail.runs.push(...data.runs.filter((run) => !known.has(run.id)));
        detail.moreRuns = data.moreRuns;
      });
    }
  }
  refreshLayout(){this.render();}
  private render() {
    const detail = this.detail;
    const editing = this.root.classList.contains('research-editing');
    this.q('[data-research-inventory-status]').hidden =
      this.listState !== 'loading' ||
      this.list.length > 0 ||
      editing ||
      !this.q('[data-research-quick]').hidden ||
      this.busy;
    this.q('[data-research-empty]').hidden =
      this.listState !== 'ready' ||
      this.list.length > 0 ||
      editing ||
      !this.q('[data-research-quick]').hidden ||
      this.busy;
    this.q('[data-research-workbench]').hidden = !this.list.length && !editing;
    this.q('[data-research-detail]').hidden = !detail;
    this.q('[data-research-loading]').hidden = Boolean(detail) || editing;
    this.setMarkup(
      '[data-research-list]',
      this.list
        .filter((topic) =>
          topic.name
            .toLocaleLowerCase()
            .includes(this.listQuery.trim().toLocaleLowerCase()),
        )
        .map((topic) => {
          const schedule = topic.enabled
            ? `${tr('下次', 'Next')} ${time(topic.nextRunAt)}`
            : topic.mode === 'find'
              ? tr('按需调查', 'On demand')
              : tr('定时已暂停', 'Schedule paused');
          const recent = topic.lastRun?.savedSources
            ? ` · ${tr(`已保存 ${topic.lastRun.savedSources} 个来源`, `${topic.lastRun.savedSources} sources saved`)}`
            : '';
          return `<button type="button" class="task-browser-item ${topic.id === this.selected ? 'selected' : ''}"
        data-research-topic="${esc(topic.id)}" title="${esc(topic.name)}" aria-pressed="${topic.id === this.selected}"><strong>${esc(topic.name)}</strong>
        <span>${esc(schedule)}</span><small data-status="${topic.lastRun?.status ?? 'idle'}">${status(topic.lastRun)}${recent}</small></button>`;
        })
        .join('') ||
        `<p class="research-filter-empty" role="status">${tr('没有匹配的发现任务，请换个关键词。', 'No matching tasks. Try another search.')}</p>`,
    );
    if (!detail) return;
    const { task, runs } = detail;
    const active = runs[0]?.status === 'running';
    const stopped = active && this.stoppingRun === runs[0]?.id;
    const elsewhere = this.list.some(
      (item) => item.id !== task.id && item.lastRun?.status === 'running',
    );
    this.q('[data-research-name]').textContent = task.name;
    this.q('[data-research-name]').title = task.name;
    this.q('[data-research-objective]').textContent = task.objective;
    this.q('[data-research-guidance]').textContent =
      task.guidance || tr('尚未填写指导。', 'No guidance saved yet.');
    if (this.contextOptions) {
      const chosen = task.contextTables ?? [];
      const tables = [
        ...this.contextOptions,
        ...chosen
          .filter((id) => !this.contextOptions!.some((t) => t.id === id))
          .map((id) => ({ id, title: id })),
      ];
      this.setMarkup(
        '[data-research-context]',
        `<h3>${tr('用实际结果指导发现', 'Learn from actual results')}</h3><p class="subtle">${tr('选择供下轮发现只读使用的数据表，例如文章评分、用户反馈或覆盖缺口。评分与探索策略由动态工作流和研究指导决定。', 'Choose read-only workflow outputs, feedback or coverage gaps for the next pass. Dynamic workflows and the research brief define evaluation and exploration.')}</p><div class="research-input-choices">${tables.map((table) => `<label class="research-input-choice"><input type="checkbox" data-research-table value="${esc(table.id)}" ${chosen.includes(table.id) ? 'checked' : ''} ${active || this.busy ? 'disabled' : ''}> ${esc(table.title)}</label>`).join('')}</div><button type="button" class="button secondary" data-research-action="save-context" ${active || this.busy ? 'disabled' : ''}>${tr('保存发现依据', 'Save discovery inputs')}</button> <button type="button" class="text-button" data-research-action="close-context">${tr('收起', 'Close')}</button>`,
      );
    }
    const next = task.nextActions.length
      ? `<details data-key="next"><summary>${tr('下一步', 'Next steps')}</summary><ul>${task.nextActions.map((item) => `<li>${esc(item)}</li>`).join('')}</ul></details>`
      : '';
    const memory =
      task.summary && task.summary !== runs[0]?.summary
        ? `<details data-key="memory"><summary>${tr('累计经验', 'Accumulated findings')}</summary><p class="research-prose">${esc(task.summary)}</p></details>`
        : '';
    this.setMarkup('[data-research-next]', next + memory);
    const schedule = this.q<HTMLInputElement>('[data-research-schedule]');
    schedule.checked = task.enabled;
    schedule.disabled = active || this.busy;
    const mode = this.q<HTMLSelectElement>('[data-research-mode]');
    mode.value = task.mode ?? 'collect';
    mode.disabled = active || this.busy;
    const options = [...this.modelProfiles];
    if (
      task.modelProfileId &&
      !options.some((profile) => profile.id === task.modelProfileId)
    )
      options.push({
        id: task.modelProfileId,
        name: tr('已绑定的模型配置', 'Bound model profile'),
        model: '',
      });
    this.setMarkup(
      '[data-research-model]',
      `<option value="">${tr('跟随平台高级模型（未配置则用日常模型）', 'Use platform advanced model (everyday if unassigned)')}</option>` +
        options
          .map(
            (profile) =>
              `<option value="${esc(profile.id)}">${esc(profile.name ? profile.name + (profile.model ? ' · ' + profile.model : '') : profile.model)}</option>`,
          )
          .join(''),
    );
    const model = this.q<HTMLSelectElement>('[data-research-model]');
    model.value = task.modelProfileId ?? '';
    model.disabled = active || this.busy;
    const run = this.q<HTMLButtonElement>('[data-research-action="run"]');
    run.textContent = stopped
      ? tr('正在停止…', 'Stopping…')
      : active
        ? tr('停止本轮', 'Stop this run')
        : elsewhere
          ? tr('其他发现任务正在运行', 'Another discovery task is running')
          : tr('立即挖掘', 'Discover now');
    run.disabled = this.busy || stopped || (elsewhere && !active);
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(
      '[data-research-tab]',
    ))
      button.setAttribute(
        'aria-pressed',
        String(button.dataset.researchTab === this.view),
      );
    this.q('#research-runs').hidden = this.view !== 'runs';
    this.q('#research-candidates').hidden = this.view !== 'candidates';
    this.q('[data-research-history]').hidden = !runs.length && !this.pinnedRun;
    const history =
      this.historicalRun &&
      !runs.some((run) => run.id === this.historicalRun!.id)
        ? [...runs, this.historicalRun]
        : runs;
    this.setMarkup(
      '#research-run-select',
      `<option value="">${tr('最新一轮 · 自动更新', 'Latest run · live updates')}</option>` +
        (this.pinnedRun && !history.some((run) => run.id === this.pinnedRun)
          ? `<option value="${esc(this.pinnedRun)}">${tr('指定的运行记录', 'Requested run')}</option>`
          : '') +
        history
          .map(
            (run) =>
              `<option value="${esc(run.id)}">${esc(time(run.startedAt))} · ${status(run)}</option>`,
          )
          .join(''),
    );
    this.q<HTMLSelectElement>('#research-run-select').value = this.pinnedRun;
    this.q<HTMLButtonElement>('[data-research-action="older"]').hidden =
      !detail.moreRuns;
    this.q<HTMLButtonElement>('[data-research-action="older"]').disabled =
      this.busy;
    this.q('[data-research-action="candidate-back"]').hidden =
      this.candidateOffset === 0;
    this.q('[data-research-action="candidate-next"]').hidden =
      !detail.moreCandidates;
    this.renderRun();
    this.renderCandidates();
  }
  private openSource(id: string, runId?: string) {
    return `<button type="button" class="text-button" data-research-source="${esc(id)}"
      ${runId ? `data-research-source-run="${esc(runId)}"` : ''}>${esc(this.options.sourceName(id) ?? tr('查看数据源', 'Open source'))}${runId ? ` · ${tr('采集记录', 'Collection run')}` : ''}</button>`;
  }
  private feedback(item: Pick<Candidate, 'id'>, article?: string) {
    return `<div class="research-feedback" aria-label="${tr('评价这条结果', 'Judge this result')}">
      <button type="button" class="text-button" data-research-feedback="useful" data-research-finding="${esc(item.id)}" ${article ? `data-research-article="${esc(article)}"` : ''}>${tr('有帮助，多找这类', 'Useful, find more')}</button>
      <button type="button" class="text-button" data-research-feedback="offtopic" data-research-finding="${esc(item.id)}" ${article ? `data-research-article="${esc(article)}"` : ''}>${tr('偏离方向', 'Off topic')}</button>
    </div>`;
  }
  private renderRun() {
    const run = this.currentRun();
    const notice = this.q('[data-research-run-status]');
    notice.hidden = !this.runError && (!this.runLoading || Boolean(run));
    this.setMarkup(
      '[data-research-run-status]',
      this.runError
        ? `<div class="research-issue"><h3>${run ? tr('记录更新暂不可用', 'Run update unavailable') : tr('运行记录暂不可用', 'Run unavailable')}</h3><p>${run ? tr('仍显示已读取的这次运行。可以重试更新。', 'The previously loaded run remains visible. Retry to update it.') : tr('请重试，或在“选择运行”中查看最新一轮。', 'Retry, or choose the latest run from the run selector.')}</p><button type="button" class="button secondary" data-research-action="retry-run">${tr('重试', 'Retry')}</button><details data-key="history-error-${esc(this.pinnedRun)}"><summary>${tr('错误详情', 'Error details')}</summary><p data-research-run-error></p></details></div>`
        : this.runLoading && !run
          ? `<div class="research-blank"><h3>${tr('正在读取这次运行…', 'Loading this run…')}</h3></div>`
          : '',
    );
    const retry = notice.querySelector<HTMLButtonElement>(
      '[data-research-action="retry-run"]',
    );
    if (retry) {
      retry.disabled = this.runLoading;
      retry.textContent = this.runLoading
        ? tr('正在读取…', 'Loading…')
        : tr('重试', 'Retry');
    }
    const diagnostic = notice.querySelector<HTMLElement>(
      '[data-research-run-error]',
    );
    if (diagnostic)
      diagnostic.textContent = researchErrorMessage(this.runError!);
    if (!run) {
      this.setMarkup(
        '[data-research-run]',
        this.pinnedRun || this.runId
          ? ''
          : `<div class="research-blank"><h3>${tr('从第一轮调查开始', 'Start the first investigation')}</h3><p>${tr('确认研究目标与指导后，开始搜索并验证真实来源。', 'Confirm the brief, then search and verify actual sources.')}</p><button class="button primary" data-research-action="guide">${tr('与 AI 制定计划', 'Plan with AI')}</button></div>`,
      );
      return;
    }
    const findOnly = run.details.mode === 'find';
    const findings = run.details.findings ?? [];
    const integrated = new Set(
      findings
        .filter(
          (finding) =>
            finding.status === 'integrated' &&
            finding.sourceId &&
            finding.itemsOrigin !== 'existing',
        )
        .map((finding) => finding.sourceId!),
    );
    const reused = new Set(
      findings
        .filter(
          (finding) =>
            finding.status === 'integrated' &&
            finding.sourceId &&
            finding.itemsOrigin === 'existing' &&
            !integrated.has(finding.sourceId),
        )
        .map((finding) => finding.sourceId!),
    );
    const pending = findings.filter((finding) =>
      ['pending', 'ready'].includes(finding.status),
    ).length;
    const failed = findings.filter(
      (finding) => finding.status === 'failed',
    ).length;
    const needsUser = findings.filter(
      (finding) => finding.status === 'needs_user',
    ).length;
    const articles = findings.flatMap((finding) =>
      (finding.items ?? []).map((item) => ({ ...item, finding })),
    );
    const articleCount = findings.reduce(
      (total, finding) =>
        total + (finding.itemCount ?? finding.items?.length ?? 0),
      0,
    );
    const pages = run.details.pages ?? [];
    const searches = run.details.searches ?? [];
    const phase =
      run.status === 'running' ? (run.details.phase ?? 'searching') : 'review';
    const stages = [
      ['planning', tr('制定搜索', 'Plan searches')],
      ['searching', tr('调查来源', 'Investigate')],
      ...(!findOnly
        ? [
            ['authoring', tr('编写采集', 'Author collector')],
            ['verifying', tr('验证采集', 'Verify collection')],
          ]
        : []),
      ['review', tr('复盘调整', 'Review')],
    ];
    const exploration = run.details.exploration;
    const plan = run.details.plan;
    const elapsedSeconds = Math.max(
      0,
      Math.round(
        ((run.finishedAt ? Date.parse(run.finishedAt) : Date.now()) -
          Date.parse(run.startedAt)) /
          1000,
      ),
    );
    const failures = run.details.steps.filter(
      (step) => step.errorCode && step.tool !== 'source_capacity_wait',
    );
    let results = '';
    if (this.resultView === 'articles') {
      results = articles.length
        ? articles
            .map(
              (item) => `<article class="research-article-card">
        <p class="subtle">${esc(item.finding.name)}${item.finding.itemsOrigin === 'existing' ? ' · ' + tr('已有文章样本', 'Existing article sample') : ''}${item.publishedAt ? ' · ' + esc(time(item.publishedAt)) : ''}</p>
        <h3><button type="button" class="text-button" data-research-item="${esc(item.id)}">${esc(item.title)}</button></h3>
        ${this.feedback(item.finding, item.title)}
      </article>`,
            )
            .join('')
        : `<div class="research-blank">${tr('还没有已入库文章。来源通过采集验证后，文章会出现在这里。', 'Articles appear here after collection is verified.')}</div>`;
      results += findings
        .filter(
          (finding) =>
            finding.sourceId &&
            (finding.itemCount ?? 0) > (finding.items?.length ?? 0),
        )
        .map(
          (finding) =>
            `<div class="research-blank"><p>${esc(finding.name)} · ${tr(`已入库 ${finding.itemCount} 篇，当前展示 ${finding.items?.length ?? 0} 篇。`, `Showing ${finding.items?.length ?? 0} of ${finding.itemCount} articles.`)}</p>${this.openSource(finding.sourceId!)}</div>`,
        )
        .join('');
    } else if (this.resultView === 'evidence') {
      results = searches
        .map(
          (search, index) =>
            `<article class="research-evidence"><p class="subtle">${esc(time(search.at))} · ${tr('检索线索，尚未核实', 'Search leads, not yet verified')}</p><h3>${esc(search.query)}</h3><p>${esc(search.purpose)}</p>${search.links
              .slice(0, 20)
              .map((url) => `<p>${safeLink(url)}</p>`)
              .join(
                '',
              )}<details data-key="search-${index}"><summary>${tr('查看搜索返回的证据', 'Read search evidence')}</summary><pre class="research-prose">${esc(search.content.map((c) => c.text).join('\n\n'))}${search.structuredContent !== undefined ? '\n' + esc(JSON.stringify(search.structuredContent, null, 2)) : ''}</pre>${search.truncated ? `<p>${tr('证据为有界摘录。', 'Evidence is a bounded excerpt.')}</p>` : ''}</details></article>`,
        )
        .join('');
      results += pages
        .map(
          (page, index) => `<article class="research-evidence">
        <p class="subtle">${esc(time(page.at))} · ${esc(page.purpose)}</p>
        <h3>${esc(page.title || page.url)}</h3>${safeLink(page.url)}
        <details data-key="page-${esc(page.url)}"><summary>${tr('查看实际读到的内容', 'Read observed content')}</summary>
          <p class="research-prose">${esc(page.text || tr('页面没有返回可读文本。', 'No readable text was returned.'))}</p>
        </details>${this.feedback({ id: `page-${index}` })}</article>`,
        )
        .join('');
      results += (run.details.contextEvidence ?? [])
        .map(
          (entry, index) =>
            `<article class="research-evidence"><p class="subtle">${esc(time(entry.at))} · ${esc(stepName(entry.tool))}</p><h3>${esc(entry.target)}</h3><details data-key="context-${index}"><summary>${tr('查看采用的样本与引用', 'Read the observed sample and references')}</summary><pre class="research-prose">${esc(JSON.stringify(entry.sample, null, 2))}</pre>${entry.links
              .slice(0, 20)
              .map((url) => `<p>${safeLink(url)}</p>`)
              .join('')}</details></article>`,
        )
        .join('');
      results += failures
        .map(
          (step) =>
            `<article class="research-evidence research-issue"><strong>${esc(stepName(step.tool))}</strong><p>${esc(stepTarget(step.tool, step.target))}</p><p>${esc(researchErrorMessage(step.errorCode!))}</p></article>`,
        )
        .join('');
      if (!results)
        results = `<div class="research-blank">${tr('搜索页和原始页面的阅读证据会保存在这里。', 'Search and publisher page evidence appears here.')}</div>`;
    } else {
      results = findings.length
        ? findings
            .map((finding) => this.candidateMarkup(finding, findOnly))
            .join('')
        : `<div class="research-blank"><h3>${phase === 'planning' ? tr('AI 正在制定搜索计划', 'AI is planning the searches') : tr(run.status === 'running' ? '正在调查真实来源' : '这一轮还没有得到可用来源', run.status === 'running' ? 'Investigating sources' : 'No usable sources in this pass')}</h3><p>${phase === 'planning' ? tr('正在根据已确认指导，确定本轮的问题和搜索路径。', 'Turning the approved brief into specific searches.') : tr(run.status === 'running' ? '可以切换到搜索证据，查看已打开的页面和结果。' : '查看搜索证据和失败原因，再与 AI 调整下一轮。', 'Review search evidence and blockers to guide the next pass.')}</p></div>`;
      if (!findings.length && run.sourceIds.length)
        results += run.sourceIds.map((id) => this.openSource(id)).join('');
    }
    this.setMarkup(
      '[data-research-run]',
      `
      <div class="research-run-top"><span class="badge ${run.status === 'running' ? 'teal' : run.status === 'succeeded' ? 'green' : 'amber'}">${status(run)}</span>
        <span class="subtle">${esc(time(run.startedAt))} · ${run.trigger === 'scheduled' ? tr('定时', 'Scheduled') : tr('手动', 'Manual')} · ${tr(`用时 ${elapsedSeconds} 秒`, `${elapsedSeconds}s elapsed`)}</span>
        <button class="button secondary" data-research-action="review">${tr('复盘并调整', 'Review and refine')}</button></div>
      <ol class="research-phases">${stages.map(([id, label]) => `<li aria-current="${id === phase ? 'step' : 'false'}">${label}</li>`).join('')}</ol>
      ${run.errorCode ? `<div class="research-issue"><strong>${esc(researchErrorMessage(run.errorCode))}</strong>${researchErrorMessage(run.errorCode) !== run.errorCode ? `<details><summary>${tr('错误代码', 'Error code')}</summary><code>${esc(run.errorCode)}</code></details>` : ''}</div>` : ''}
      ${plan ? `<section class="research-plan"><h3>${esc(plan.question)}</h3><details data-key="plan-${esc(run.id)}"><summary>${tr('本轮搜索计划', 'Search plan')}</summary><ul>${[...(plan.queries ?? []).map((q) => `<li><strong>${esc(q.query)}</strong><p>${esc(q.purpose)}</p></li>`), ...plan.searches.map((search) => `<li><strong>${esc(search.query)}</strong><p>${esc(search.purpose)}</p>${safeLink(search.url)}</li>`)].join('')}</ul></details></section>` : ''}
      ${
        findOnly
          ? `<p class="subtle">${tr(`仅调查来源 · 已查看 ${pending + reused.size} 个候选频道`, `Find sources only · ${pending + reused.size} candidate channels reviewed`)}</p>`
          : `<p class="subtle" aria-label="${tr('本轮接入结果', 'Integration outcomes')}">${tr(`已接入 ${integrated.size} · 复用关联 ${reused.size} · 待验证 ${pending}`, `Integrated ${integrated.size} · Reused ${reused.size} · Awaiting verification ${pending}`)}${failed ? tr(` · 验证失败 ${failed}`, ` · Verification failed ${failed}`) : ''}${needsUser ? tr(` · 待处理 ${needsUser}`, ` · Needs attention ${needsUser}`) : ''}</p>`
      }

      <nav class="research-result-tabs" aria-label="${tr('本轮发现', 'Findings')}">${[
        [
          'sources',
          findOnly
            ? tr('来源目录', 'Source directory')
            : tr('来源线索', 'Source leads'),
          findings.length,
        ],
        ...(!findOnly || articleCount
          ? [['articles', tr('文章', 'Articles'), articleCount]]
          : []),
        [
          'evidence',
          tr('搜索证据', 'Search evidence'),
          pages.length + searches.length,
        ],
      ]
        .map(
          ([value, label, count]) =>
            `<button type="button" data-research-result="${value}" aria-pressed="${this.resultView === value}">${label} <span>${count}</span></button>`,
        )
        .join('')}</nav>
      ${exploration ? `<p class="subtle">${tr(`核实频道 ${exploration.accepted.length} · 排除 ${exploration.rejected.length} · 已调查页面 ${exploration.visits.length}`, `Qualified ${exploration.accepted.length} · Rejected ${exploration.rejected.length} · Pages investigated ${exploration.visits.length}`)}</p>${exploration.gaps.length ? `<details><summary>${tr('待补充的证据', 'Outstanding evidence')}</summary><ul>${exploration.gaps.map((gap) => `<li>${esc(gap)}</li>`).join('')}</ul></details>` : ''}` : ''}
      <div class="research-results">${results}</div>
      ${run.summary ? `<details class="research-retrospective" data-key="summary-${esc(run.id)}"><summary>${tr('本轮结论与经验', 'Conclusions and lessons')}</summary><p class="research-prose">${esc(run.summary)}</p></details>` : ''}
      <details class="research-technical" data-key="steps-${esc(run.id)}"><summary>${tr('执行明细', 'Execution details')} (${run.details.steps.length})</summary>
        ${run.details.guidance !== undefined ? `<p class="research-prose"><strong>${tr('本轮采用的指导', 'Guidance used')}</strong><br>${esc(run.details.guidance)}</p>` : ''}
        <ol class="research-steps">${run.details.steps.map((step) => `<li><strong>${esc(stepName(step.tool))}</strong> <span>${esc(stepTarget(step.tool, step.target))}</span>${step.reused ? ' · ' + tr('复用结果', 'Reused result') : ''}${step.errorCode ? ` <span>${esc(researchErrorMessage(step.errorCode))}</span>` : ''}${step.invalidFields?.length ? `<p>${step.invalidFields.map((issue) => esc(issue.path + ': ' + issue.message)).join('<br>')}</p>` : ''}</li>`).join('')}</ol>
        <p class="subtle">${run.toolCalls} ${tr('次工具调用', 'tool calls')} · ${run.usageEstimated ? '~' : ''}${run.tokens.toLocaleString()} tokens</p>
      </details>`,
    );
  }
  private candidateMarkup(item: Finding, observedOnly = false) {
    const coverage =
      item.verification?.persistedCoverage ?? item.previewCoverage;
    const associated = !item.sourceId
      ? this.detail?.candidates.find(
          (candidate) =>
            candidate.id === item.id &&
            candidate.status === 'integrated' &&
            candidate.sourceId,
        )
      : undefined;
    const sourceId = item.sourceId ?? associated?.sourceId;
    const labels: Record<string, string> = {
      pending: observedOnly
        ? tr('已查看频道', 'Channel observed')
        : tr('待验证', 'Pending review'),
      ready: tr('待接入', 'Ready to integrate'),
      rejected: tr('已跳过', 'Skipped'),
      needs_user: tr('待你判断', 'Needs your input'),
      integrated: tr('已接入', 'Integrated'),
      failed: tr('验证失败', 'Verification failed'),
    };
    const criteria: Record<string, string> = {
      relevance: tr('内容相关性', 'Relevance'),
      identity: tr('发布者身份', 'Publisher identity'),
      currency: tr('更新情况', 'Currency'),
      contribution: tr('新增信息价值', 'Contribution'),
    };
    return `
      <article class="research-candidate">
        <div class="research-actions"><h3>${esc(item.name)}</h3><span class="badge neutral">${esc(associated ? tr('已关联已有来源', 'Linked to an existing source') : item.status === 'integrated' && !item.sourceRunId ? tr('已关联', 'Linked') : (labels[item.status] ?? item.status))}</span></div>
        ${associated ? `<p class="subtle">${tr('本轮后已确认与已有采集频道相同，现已关联复用。', 'This channel was subsequently matched to an existing collected source.')}</p>` : ''}
        ${item.assessment?.equivalentTo ? `<p class="subtle">${tr('同频道的另一语言入口', 'Another language entry for this channel')} · ${safeLink(item.assessment.equivalentTo)}</p>` : ''}
        ${item.assessment ? `<p class="subtle">${item.assessment.verdict === 'qualified' ? tr('已核对频道与发布样本', 'Channel and publication samples checked') : item.assessment.verdict === 'unsuitable' ? tr('本轮已排除，原因见下方', 'Excluded this pass for the reason below') : tr('频道证据待补充', 'More channel evidence needed')}</p>${item.assessment.samples.length ? `<ul>${item.assessment.samples.map((sample) => `<li>${safeLink(sample.url)}<span> · ${esc(sample.title)}</span></li>`).join('')}</ul>` : ''}` : ''}
        ${item.errorCode ? `<div class="research-issue"><p>${esc(researchErrorMessage(item.errorCode))}</p>${researchErrorMessage(item.errorCode) !== item.errorCode ? `<details><summary>${tr('错误代码', 'Error code')}</summary><code>${esc(item.errorCode)}</code></details>` : ''}</div>` : ''}
        ${item.verification?.schedule==='held'?`<p class="subtle">${tr('验证已通过，按调研规则保持暂停。确认后可在数据中心启用。','Verified and paused by discovery policy. Enable in the data center after review.')}</p>`:''}
        ${recordSections(this.options.sections?.(),{
          reason:()=>`<p class="research-prose">${esc(item.reason)}</p>`,
          quality:()=>item.assessment?.review ? `<details data-key="quality-${esc(item.id)}"><summary>${tr('查看来源质量核验', 'View source quality checks')}</summary><p class="subtle">${esc(time(item.assessment.checkedAt))}</p><ul>${item.assessment.review.checks.map((check) => `<li><strong>${esc(criteria[check.criterion] ?? check.criterion)} · ${check.verdict === 'pass' ? tr('有证据支持', 'Supported') : check.verdict === 'fail' ? tr('不符合要求', 'Does not meet requirements') : tr('尚不确定', 'Uncertain')}</strong><p>${esc(check.reason)}</p>${check.evidence.map((e) => `<p>${safeLink(e.url)} · ${esc(e.quote)}</p>`).join('')}</li>`).join('')}</ul></details>` : '',
          codeReview:()=>'codeReview' in item && item.codeReview ? `<p class="research-prose"><strong>${tr('代码审查', 'Collector review')} · ${item.codeReview.verdict === 'pass' ? tr('通过', 'Passed') : item.codeReview.verdict === 'fail' ? tr('需修正', 'Needs correction') : tr('证据不足', 'Insufficient evidence')}</strong><br>${esc(item.codeReview.reason)}</p>` : '',
          evidence:()=>`<details data-key="${esc(item.id)}"><summary>${tr('查看依据', 'View evidence')}</summary>
          <p class="research-prose">${esc(item.discoveredFrom)}</p>
          <ul>${item.evidence.map((e) => `<li>${safeLink(e.url)}<p class="research-prose">${esc(e.observation)}</p></li>`).join('')}</ul>
        </details>`,
          links:()=>`<div class="research-actions">${safeLink(item.url)}${sourceId ? this.openSource(sourceId, associated ? undefined : (item.sourceRunId ?? undefined)) : ''}</div>`,
          samples:()=>item.itemCount !== undefined ? `<p class="subtle">${item.itemsOrigin === 'existing' ? tr(`已有文章样本 ${item.itemCount} 篇`, `${item.itemCount} existing article samples`) : tr(`已入库 ${item.itemCount} 篇文章`, `${item.itemCount} articles collected`)}</p>` : '',
          coverage:()=>coverage ? `<p class="subtle">${esc(item.verification?.persistedCoverage ? tr('入库内容', 'Stored content') : tr('预览内容', 'Preview content'))}：${esc(tr(`文字 ${coverage.textBodies}/${coverage.items} · 富文本 ${coverage.richBodies}/${coverage.items} · 本地资源引用 ${coverage.managedResourceRefs}`, `Text ${coverage.textBodies}/${coverage.items} · Rich content ${coverage.richBodies}/${coverage.items} · Local resource references ${coverage.managedResourceRefs}`))}</p>` : '',
          contentReview:()=>item.contentReview ? `<p class="research-prose"><strong>${tr('原文核对', 'Original-content check')} · ${item.contentReview.verdict === 'pass' ? tr('通过', 'Passed') : item.contentReview.verdict === 'fail' ? tr('需修正', 'Needs correction') : tr('证据不足', 'Insufficient evidence')}</strong><br>${esc(researchErrorMessage(item.contentReview.reason))}</p>` : '',
          feedback:()=>this.feedback(item),
        })}
      </article>`;
  }
  private renderCandidates() {
    const candidates = this.detail?.candidates ?? [];
    this.setMarkup(
      '[data-research-candidates]',
      candidates.length
        ? candidates.map((item) => this.candidateMarkup(item)).join('')
        : `<p class="subtle">${tr('暂无候选来源。', 'No candidates yet.')}</p>`,
    );
  }
}
