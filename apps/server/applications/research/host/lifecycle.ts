import {availableReads,permitsEvidence} from './scope.ts';
import {captureProgram} from '../../../src/applications/program.ts';
import type {PolicyService} from '../../../src/policies/service.ts';
import {loadGuidance} from '../../../src/ai/guidance.ts';
import type { SettingsStore } from '../../../src/persistence/settings.ts';
import { usageScope } from '../../../src/ai/usage.ts';
import {
  CollectionError,
  collectorContract,
  sourceInputSchema,
  toCollectionError,
  failureCodeOf,
  type SourceSummary,
  type SourceInput,
} from '@omniweaver/collector-engine';
import type { CollectedItem } from '@omniweaver/collector-sdk';
import { decodeText, type HttpRequester } from '@omniweaver/collector-sdk/host';
import { CompilationError, textPrefix } from '@omniweaver/runtime';
import { redact } from '../../../src/ai/redaction.ts';
import type { ResearchStore } from '../../../src/persistence/research-store.ts';
import { createLockManager, type LockManager } from '../../../src/persistence/locks.ts';
import type { SourceService } from '../../../src/source/service.ts';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { load } from 'cheerio';
import { z, ZodError } from 'zod';
import { LlmError, type LlmClient } from '../../../src/ai/llm/client.ts';
import type { LlmSettings } from '../../../src/ai/llm/settings.ts';
import type { OmniToolRegistry } from '../../../src/ai/tools/index.ts';
import { discoverSources } from './agent.ts';
import { reviewResearchContent } from '../../../src/ai/research-content-review.ts';
import { reviewCollector } from '../../../src/ai/research-collector-review.ts';
import type { TableService } from '../../../src/tables/service.ts';
import type { ResearchSearch, SearchProvider } from './search.ts';
import {
  defaultSkillsRoot,
  readOperatorSkill,
  readPrompt,
  researchContext,
} from '../../../src/ai/context.ts';
import {
  candidateInput,
  researchChannelSearchInput,
  researchGuidanceInput,
  researchGuidanceResult,
  researchPageInput,
  researchPageResult,
  researchTaskInput,
  researchTaskPatch,
  researchTaskFingerprint,
  researchTopicPlanInput,
  researchTopicPlanResult,
  researchUrl,
  type ResearchCandidate,
  type ResearchContentCoverage,
  type ResearchContentReview,
  type ResearchFinding,
  type ResearchRun,
  type ResearchTaskInput,
  type ResearchTask,
} from '../../../src/research/contracts.ts';

const codeOf = (error: unknown) => {
  if (error instanceof LlmError) return error.code;
  const failure = toCollectionError(error);
  return failure.code === 'COLLECTION_FAILED'
    ? 'RESEARCH_FAILED'
    : failure.code;
};
function hasResearchProgress(run: ResearchRun) {
  return (
    run.sourceIds.length > 0 ||
    Boolean(
      run.details.findings?.some(
        (finding) =>
          finding.status === 'integrated' ||
          (run.details.mode === 'find' &&
            finding.assessment?.verdict === 'qualified'),
      ),
    )
  );
}
function parse<T>(
  schema: {
    safeParse(v: unknown): { success: true; data: T } | { success: false };
  },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CollectionError('INVALID_ARGUMENT');
  return parsed.data;
}
function publicDefinition(input: unknown) {
  const definition = parse(sourceInputSchema, input);
  if (definition.auth) throw new CollectionError('RESEARCH_ACCESS_REQUIRED');
  return definition;
}
function existingSource(
  sources: SourceSummary[],
  entry: { name: string; url: string },
) {
  const url = researchUrl(entry.url);
  const target = new URL(url);
  const name = (value: string) =>
    value
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s·•|]+/g, '');
  const publisher = sources.filter((source) => {
    try {
      return new URL(source.url).origin === target.origin;
    } catch {
      return false;
    }
  });
  const homepage = (value: URL) =>
    value.pathname === '/' && !value.search && !value.hash;
  const named = publisher.filter((source) => {
    const sourceUrl = new URL(researchUrl(source.url));
    return (
      name(source.name) === name(entry.name) &&
      (homepage(target) || homepage(sourceUrl) || sourceUrl.href === url)
    );
  });
  if (named.length > 1) throw new CollectionError('RESEARCH_SOURCE_AMBIGUOUS');
  if (named.length === 1) return named[0];
  const exact = publisher.filter((source) => researchUrl(source.url) === url);
  const scoped =
    target.pathname !== '/' || Boolean(target.search || target.hash);
  if (scoped && exact.length > 1)
    throw new CollectionError('RESEARCH_SOURCE_AMBIGUOUS');
  return scoped && exact.length === 1 ? exact[0] : undefined;
}
// Only host validation and public SOURCE_* collector diagnostics from an
// observed run may become feedback; transport/internal errors remain code-only.
class ResearchVerificationError extends CollectionError {}

function contentCoverage(items: CollectedItem[]): ResearchContentCoverage {
  return {
    items: items.length,
    textBodies: items.filter((item) => item.content?.trim()).length,
    richBodies: items.filter((item) => item.contentHtml?.trim()).length,
    textOnlyBodies: items.filter(
      (item) => item.content?.trim() && !item.contentHtml?.trim(),
    ).length,
    managedResourceRefs: items.reduce(
      (count, item) =>
        count + (item.contentHtml?.match(/data-asset-id=/g)?.length ?? 0),
      0,
    ),
  };
}

// Rank only the evidence already present in this verified batch. Keep the
// original sequence intact for collection, display and duplicate detection.
function reviewSample(
  items: CollectedItem[],
  order: import('../../../src/policies/flow.ts').ResearchPlan['reviewOrder'],
) {
  if (!order?.length || items.length < 2) return items[0]!;
  const scores = (item: CollectedItem) => order.map(field => {
    if (field === 'textCharacters') return item.content?.length ?? 0;
    if (field === 'managedResources') return item.contentHtml?.match(/data-asset-id=/g)?.length ?? 0;
    const stamp = Date.parse(item.publishedAt ?? '');
    return Number.isFinite(stamp) ? stamp : -Infinity;
  });
  let best = items[0]!;
  let rank = scores(best);
  for (let index = 1; index < items.length; index++) {
    const next = scores(items[index]!);
    const key = next.findIndex((score, i) => score !== rank[i]);
    if (key >= 0 && next[key]! > rank[key]!) {
      best = items[index]!;
      rank = next;
    }
  }
  return best;
}

function verify(
  items: CollectedItem[],
  kind: ResearchCandidate['contentKind'],
) {
  if (!items.length)
    throw new ResearchVerificationError(
      'RESEARCH_EMPTY_SAMPLE',
      'Collector output contains no items.',
    );
  const ids = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    const key = item.externalId || item.url;
    const missing = !item.title?.trim()
      ? 'title'
      : !item.url
        ? 'url'
        : !key
          ? 'externalId'
          : undefined;
    if (missing)
      throw new ResearchVerificationError(
        'RESEARCH_ITEMS_INVALID',
        `items[${index}].${missing} is missing or empty.`,
      );
    if (ids.has(key!))
      throw new ResearchVerificationError(
        'RESEARCH_ITEMS_INVALID',
        `items[${index}].externalId duplicates items[${ids.get(key!)}].externalId.`,
      );
    ids.set(key!, index);
    researchUrl(item.url!);
    if (
      kind === 'article' &&
      ![item.content, item.contentHtml].some((body) =>
        body?.replace(/<[^>]*>/g, '').trim(),
      )
    )
      throw new ResearchVerificationError(
        'RESEARCH_BODY_MISSING',
        `items[${index}] has neither nonempty content nor readable contentHtml.`,
      );
    if (kind === 'article' && item.contentHtml) {
      const html = load(item.contentHtml, {}, false);
      for (const [imageIndex, image] of html('img').toArray().entries())
        if (!/^[a-f0-9]{64}$/.test(html(image).attr('data-asset-id') ?? ''))
          throw new ResearchVerificationError(
            'RESEARCH_MEDIA_INCOMPLETE',
            `items[${index}].contentHtml img[${imageIndex}] lacks a managed data-asset-id. Archive inline bytes with assets.put or remote images with assets.download.`,
          );
    }
  }
}

export function createResearchService(options: {
  enabled?: () => boolean;
  scheduleEnabled?: () => boolean;
  policies:PolicyService;
  store: ResearchStore;
  locks?: LockManager;
  sources: SourceService;
  tables?: Pick<TableService, 'get'>;
  llm: LlmClient;
  settings: LlmSettings;
  settingsStore?:SettingsStore;
  publicRequest: (
    ...args: [...Parameters<HttpRequester>, useProxy?: boolean]
  ) => ReturnType<HttpRequester>;
  tools: () => OmniToolRegistry | undefined;
  cleanup: (clientId: string) => Promise<void>;
  skillsRoot?: string;
  methodBodies?: import('../../../src/ai/guidance.ts').MethodSource;
  promptsRoot?: import('../../../src/ai/context.ts').PromptSource;
  discover?: typeof discoverSources;
  search?: ResearchSearch;
}) {
  let active:
    | {
        taskId: string;
        runId: string;
        controller: AbortController;
        promise: Promise<void>;
        createdSourceIds: Set<string>;
        taskFingerprint: string;
      }
    | undefined;
  const locks = options.locks ?? createLockManager();
  async function guardTask<T>(
    id: string | undefined,
    action: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const lock = id ? locks.acquire(`research:${id}`, action) : undefined;
    try {
      return await work();
    } finally {
      lock?.release();
    }
  }
  let stopping = false;
  const drafts = new Map<AbortController, Promise<unknown>>();
  function runDraft<T>(
    caller: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (stopping)
      return Promise.reject(new CollectionError('RESEARCH_INTERRUPTED'));
    const controller = new AbortController();
    const signal = caller
      ? AbortSignal.any([caller, controller.signal])
      : controller.signal;
    const pending = Promise.resolve()
      .then(async () => {
        signal.throwIfAborted();
        const result = await work(signal);
        signal.throwIfAborted();
        return result;
      })
      .catch((error) => {
        signal.throwIfAborted();
        throw error;
      })
      .finally(() => drafts.delete(controller));
    drafts.set(controller, pending);
    return pending;
  }
  let ticking: Promise<void> | undefined;
  let starting: { taskId: string; done: Promise<ResearchRun> } | undefined;
  const requireTask = async (id: string) => {
    const task = await options.store.get(id);
    if (!task) throw new CollectionError('RESEARCH_TASK_NOT_FOUND');
    return task;
  };
  const requireModel = async (profileId?: string) => {
    const settings = await options.settings.getPrivate(profileId, {
      purpose: 'advanced',
      usages: ['research'],
    });
    if (!(settings.backgroundEnabled ?? settings.enabled) || !settings.endpoint || !settings.model)
      throw new CollectionError('RESEARCH_LLM_DISABLED');
    return settings;
  };
  async function currentNextActions(taskId: string, actions: string[]) {
    const reviews = await options.store.failedReviews(taskId);
    return [
      ...actions.filter(
        (action) =>
          !/^Review candidate [0-9a-f-]{36}: [A-Z0-9_]+$/.test(action),
      ),
      ...reviews.map(
        ({ id, errorCode }) => `Review candidate ${id}: ${errorCode}`,
      ),
    ].slice(0, 20);
  }
  async function execute(
    record: ResearchRun,
    controller: AbortController,
    createdSourceIds: Set<string>,
    task: ResearchTask,
  ) {
    const signal = controller.signal;
    const findOnly = task.mode === 'find';
    const {promptsRoot, guidance, policies:{decideFlow, selectReady}} = await captureProgram(
      options,
      ['research','research-plan','research-assessment','research-authoring','research-channel-review','research-progress',
       ...(findOnly ? [] : ['research-content-review','research-collector-review'] as const)],
      async()=>({
        decideFlow: await options.policies.snapshot('research-flow'),
        selectReady: findOnly ? undefined : await options.policies.snapshot('research'),
      }),
    );
    const modelSettings = await requireModel(task.modelProfileId ?? undefined);
    record.details.model = modelSettings.model;
    const fingerprint = researchTaskFingerprint(task);
    record.details.taskFingerprint = fingerprint;
    const recentRuns = await options.store.runs(task.id, 4, 1);
    const rateLimits = new Map(
      (recentRuns[0]?.details.rateLimits ?? [])
        .filter((item) => Date.parse(item.retryAt) > Date.now())
        .map((item) => [item.origin, item.retryAt]),
    );
    const rateLimitedOrigins = new Set<string>(rateLimits.keys());
    const progress = () => {
      for (const origin of rateLimitedOrigins)
        if (!rateLimits.has(origin))
          rateLimits.set(
            origin,
            new Date(Date.now() + 3_600_000).toISOString(),
          );
      record.details.rateLimits = [...rateLimits].map(([origin, retryAt]) => ({
        origin,
        retryAt,
      }));
      return options.store.progress(record);
    };
    const saveCandidate: ResearchStore['saveCandidate'] = (
      taskId,
      input,
      sourceId,
      revisable,
    ) =>
      options.store.saveCandidate(
        taskId,
        input,
        sourceId,
        revisable,
        fingerprint,
      );
    const contentReviews = new Map<string, ResearchContentReview>();
    const failedPreviews = new Map<string, number>();
    const deferredVerifications = new Set<string>();
    let contentReviewPrompt = '';
    let codeReviewPrompt = '';
    const codeReviewKey = (definition: SourceInput) =>
      createHash('sha256').update(JSON.stringify(definition)).digest('hex');
    const codeReviews = new Map<string, true | CollectionError>();
    async function checkCode(
      definition: SourceInput,
      jobSignal = signal,
      jobDeadline = deadline,
    ) {
      const key = codeReviewKey(definition);
      const cached = codeReviews.get(key);
      if (cached instanceof CollectionError) throw cached;
      if (cached) return;
      try {
        await reviewCollector({
          definition,
          objective: task.objective,
          prompt: codeReviewPrompt,
          standard: readOperatorSkill(
            options.skillsRoot ?? defaultSkillsRoot,
            'omniweaver-overview',
            'references/source-standard.md',
          ).content,
          llm: options.llm,
          model: modelSettings,
          run: record,
          signal: jobSignal,
          deadline: jobDeadline,
          progress: () => progress(),
        });
        codeReviews.set(key, true);
      } catch (error) {
        const failure = toCollectionError(error);
        codeReviews.set(key, failure);
        throw failure;
      }
    }
    async function previewSource(
      definition: SourceInput,
      jobSignal = signal,
      jobDeadline = deadline,
      sourceId?: string,
    ) {
      const rejectedCode = codeReviews.get(codeReviewKey(definition));
      if (rejectedCode instanceof CollectionError) throw rejectedCode;
      const channel = researchUrl(definition.url);
      if ((failedPreviews.get(channel) ?? 0) >= 3)
        throw new CollectionError('RESEARCH_CANDIDATE_DEFERRED');
      const origin = new URL(definition.url).origin;
      if (rateLimitedOrigins.has(origin))
        throw new CollectionError('RESEARCH_RATE_LIMITED');
      const admissionDeadline = Math.min(jobDeadline, Date.now() + 120_000);
      for (;;) {
        try {
          jobSignal.throwIfAborted();
          return await options.sources.preview(definition, jobSignal, sourceId);
        } catch (error) {
          if (
            ['HTTP_STATUS_429', 'SOURCE_RATE_LIMITED'].includes(codeOf(error))
          )
            rateLimitedOrigins.add(origin);
          if (
            Date.now() + 1000 >= admissionDeadline ||
            !['EXECUTION_LIMIT', 'SOURCE_BUSY'].includes(codeOf(error))
          ) {
            if (
              ![
                'TYPE_ERROR',
                'EXECUTION_LIMIT',
                'SOURCE_BUSY',
                'HTTP_STATUS_429',
                'SOURCE_RATE_LIMITED',
                'RESEARCH_RATE_LIMITED',
              ].includes(codeOf(error))
            )
              failedPreviews.set(
                channel,
                (failedPreviews.get(channel) ?? 0) + 1,
              );
            throw error;
          }
          await delay(1000, undefined, { signal: jobSignal });
        }
      }
    }
    async function collectSource(
      id: string,
      revision:string,
      jobSignal: AbortSignal,
      jobDeadline: number,
    ) {
      const admissionDeadline = Math.min(jobDeadline, Date.now() + 120_000);
      let observedWait = false;
      for (;;) {
        try {
          jobSignal.throwIfAborted();
          const run = await options.sources.run(id, jobSignal,undefined,revision);
          if (
            run.status === 'failed' &&
            ['EXECUTION_LIMIT', 'SOURCE_BUSY'].includes(
              failureCodeOf(run.error) ?? '',
            )
          ) {
            throw new CollectionError(failureCodeOf(run.error)!);
          }
          return run;
        } catch (error) {
          if (
            Date.now() + 1000 >= admissionDeadline ||
            !['EXECUTION_LIMIT', 'SOURCE_BUSY'].includes(codeOf(error))
          )
            throw error;
          if (!observedWait) {
            observedWait = true;
            record.details.steps.push({
              tool: 'source_capacity_wait',
              target: id,
              errorCode: codeOf(error),
              at: new Date().toISOString(),
            });
            await progress();
          }
          await delay(1000, undefined, { signal: jobSignal });
        }
      }
    }
    const stopCode = () =>
      signal.reason instanceof CollectionError
        ? signal.reason.code
        : 'RESEARCH_CANCELLED';
    const timeoutMs = task.budget.timeoutSeconds * 1000;
    const deadline = Date.now() + timeoutMs;
    const timer = setTimeout(
      () => controller.abort(new CollectionError('RESEARCH_TIMEOUT')),
      timeoutMs,
    );
    timer.unref?.();
    let summary = task.summary;
    let hasConclusion = false;
    let nextActions = task.nextActions;
    const outcomes: string[] = [];
    record.details.findings = [];
    record.details.pages = [];
    record.details.phase = 'planning';
    record.details.mode = task.mode;
    function track(
      entry: ResearchCandidate,
      items?: Awaited<ReturnType<SourceService['items']>>,
    ) {
      const { definition: _definition, ...candidate } = entry;
      const findings = record.details.findings!;
      const index = findings.findIndex((finding) => finding.id === entry.id);
      const finding: ResearchFinding = { ...findings[index], ...candidate };
      if (entry.status !== 'failed') delete finding.diagnostic;
      if (items) {
        finding.itemsOrigin = 'collected';
        finding.itemCount = items.length;
        finding.items = items
          .slice(0, 20)
          .map(({ id, title, url, publishedAt }) => ({
            id,
            title: title ?? id,
            url,
            publishedAt,
          }));
      }
      if (index < 0) findings.push(finding);
      else findings[index] = finding;
      return finding;
    }
    async function checkContent(
      entry: ResearchCandidate,
      definition: SourceInput,
      items: CollectedItem[],
      jobSignal = signal,
      jobDeadline = deadline,
    ) {
      jobSignal.throwIfAborted();
      if (entry.contentKind !== 'article') return;
      if (!contentReviewPrompt)
        throw new CollectionError('AGENT_PROMPT_MISSING');
      const sample = reviewSample(items, record.details.flow?.plan.reviewOrder);
      const key = createHash('sha256')
        .update(
          JSON.stringify({
            source: definition.url,
            useProxy: definition.useProxy,
            sample: {
              url: sample.url,
              title: sample.title,
              publishedAt: sample.publishedAt,
              author: sample.author,
              content: sample.content,
              contentHtml: sample.contentHtml,
              attachments: sample.attachments?.length
                ? sample.attachments
                : undefined,
            },
          }),
        )
        .digest('hex');
      let review = contentReviews.get(key);
      if (!review) {
        const step: ResearchRun['details']['steps'][number] = {
          tool: 'source_content_review',
          target: new URL(sample.url!).origin + new URL(sample.url!).pathname,
          at: new Date().toISOString(),
        };
        record.details.steps.push(step);
        await progress();
        try {
          const origin = new URL(sample.url!).origin;
          if (rateLimitedOrigins.has(origin))
            throw new CollectionError('RESEARCH_RATE_LIMITED');
          const route = [...(record.details.pages ?? [])]
            .reverse()
            .find((page) => new URL(page.url).origin === origin);
          const original = researchPageResult.parse(
            await options.tools()!.invoke(
              'research_open_page',
              {
                url: sample.url,
                purpose: '独立核对采集样本的原生标题、正文、日期与图片',
                selector: 'html',
                includeHtml: true,
                ...(route?.via === 'http'
                  ? { transport: 'http' }
                  : route?.provider && { provider: route.provider }),
                useProxy: definition.useProxy ?? false,
              },
              {
                authInfo: { clientId: `research:${record.id}` },
                signal: jobSignal,
              },
            ),
          );
          if (
            original.requests?.some(
              (request) =>
                request.status === 429 &&
                researchUrl(request.url) === researchUrl(original.url),
            )
          ) {
            rateLimitedOrigins.add(origin);
            throw new CollectionError('HTTP_STATUS_429');
          }
          record.details.pages!.push({
            ...original,
            purpose: '独立核对采集样本的原生内容',
            at: step.at!,
          });
          review = await reviewResearchContent({
            prompt: contentReviewPrompt,
            objective: task.objective,
            sample,
            original,
            settings: modelSettings,
            llm: options.llm,
            signal: jobSignal,
            deadline: jobDeadline,
            run: record,
            progress: () => progress(),
          });
        } catch (error) {
          step.errorCode = codeOf(error);
          if (
            ['HTTP_STATUS_429', 'SOURCE_RATE_LIMITED'].includes(step.errorCode)
          ) {
            rateLimitedOrigins.add(new URL(definition.url).origin);
            throw error;
          }
          review = {
            verdict: 'unknown',
            reason: step.errorCode,
            sampleUrl: sample.url!,
          };
        }
        if (review.verdict !== 'unknown') contentReviews.set(key, review);
        if (review.verdict !== 'pass')
          step.errorCode ??= 'RESEARCH_CONTENT_UNVERIFIED';
      }
      jobSignal.throwIfAborted();
      track(entry).contentReview = review;
      await progress();
      if (review.verdict !== 'pass') {
        const channel = researchUrl(definition.url);
        failedPreviews.set(channel, (failedPreviews.get(channel) ?? 0) + 1);
        throw new CollectionError('RESEARCH_CONTENT_UNVERIFIED');
      }
      return sample;
    }
    async function reuse(entry: ResearchCandidate, sourceId: string) {
      const previous = record.details.findings!.find(
        (finding) => finding.id === entry.id,
      );
      const finding = track(
        { ...entry, sourceId, sourceRunId: null },
        previous?.items ? undefined : await options.sources.items(sourceId, 20),
      );
      finding.itemsOrigin = 'existing';
      if (!previous) {
        outcomes.push(`${entry.name}: linked existing source ${sourceId}`);
        record.details.steps.push({
          tool: 'source_reused',
          target: entry.name,
          at: new Date().toISOString(),
        });
      }
      await progress();
      return { ...finding, alreadyCollected: (finding.itemCount ?? 0) > 0 };
    }
    let outcome: ResearchRun['status'] = 'succeeded';
    let verifyAtEnd = false;
    try {
      if (!findOnly) {
        contentReviewPrompt = await readPrompt(
          'research-content-review',
          promptsRoot,
          guidance,
        );
        codeReviewPrompt = await readPrompt(
          'research-collector-review',
          promptsRoot,
          guidance,
        );
      }
      record.details.guidance = task.guidance;
      record.details.objective = task.objective;
      record.details.budget = task.budget;
      record.details.contextTables = task.contextTables;
      await progress();
      const permittedReads=availableReads(options.tools(),task.mode);
      const decision = await decideFlow(
        {
          stage: 'plan',
          taskId: task.id,
          mode: task.mode,
          previousRuns: recentRuns.length,
          newSourceBudget: task.budget.newSources,
          availableReads:permittedReads,
        },
        signal,
      );
      if (!('steps' in decision)) throw new CollectionError('POLICY_INVALID');
      // Older releases omitted readTools. They may only use bindings that
      // existed at the beginning of this pass.
      const plan={...decision,readTools:decision.readTools??permittedReads};
      const started: Array<'verify' | 'discover'> = [];
      record.details.flow = { revision: decideFlow.revision, plan, started };
      const discoverAt = plan.steps.indexOf('discover');
      verifyAtEnd = discoverAt >= 0 && plan.steps.at(-1) === 'verify';
      await options.store.reopenReady(task.id, fingerprint);
      if (plan.steps[0] === 'verify') {
        started.push('verify');
        await integrateReady(
          undefined,
          discoverAt < 0 ? deadline : Date.now() + Math.floor(timeoutMs * (plan.initialVerificationPercent ?? 25) / 100),
        );
      }
      nextActions = await currentNextActions(task.id, nextActions);
      if (discoverAt < 0) {
        summary = '本轮按实例流程仅处理待验证候选，未启动新来源探索。';
        hasConclusion = true;
      } else {
        started.push('discover');
        await runDiscovery(plan);
      }
    } catch (error) {
      record.errorCode = signal.aborted ? stopCode() : codeOf(error);
      outcome = 'partial';
      summary = `本轮发现未完整结束：${record.errorCode}。已保存的候选会保留，下一轮继续。`;
    }
    async function runDiscovery(
      plan: import('../../../src/policies/flow.ts').ResearchPlan,
    ) {
      const tools = options.tools();
      if (!tools) throw new CollectionError('RESEARCH_UNAVAILABLE');
      const installedAdapters = findOnly||!permitsEvidence(plan,'platform_adapters_list')
        ? []
        : (
            (await tools.invoke('platform_adapters_list', {}, { signal })) as {
              items: Array<{ key: string; name: string; description: string }>;
            }
          ).items;
      record.details.availableAdapters = installedAdapters.map(
        ({ key }) => key,
      );
      const existingSources = (await options.sources.list()).map(
        ({ id, name, url, enabled }) => ({ id, name, url, enabled }),
      );
      const sourceCountAtStart = existingSources.length;
      const associatedSourceIds = await options.store.sourceIds(task.id);
      const context = await researchContext(
        options.skillsRoot,
        promptsRoot, guidance,
      );
      const [
        planContext,
        assessmentContext,
        collectorContext,
        channelReviewContext,
        progressContext,
      ] = await Promise.all([
        readPrompt('research-plan', promptsRoot, guidance),
        readPrompt('research-assessment', promptsRoot, guidance),
        readPrompt('research-authoring', promptsRoot, guidance),
        readPrompt('research-channel-review', promptsRoot, guidance),
        readPrompt('research-progress', promptsRoot, guidance),
      ]);
      const settings = modelSettings;
      record.details.model = settings.model;
      record.details.contextHash = createHash('sha256')
        .update(context.hash)
        .update(contentReviewPrompt)
        .update(codeReviewPrompt)
        .update(planContext)
        .update(assessmentContext)
        .update(collectorContext)
        .update(channelReviewContext)
        .update(progressContext)
        .digest('hex');
      let searchProvider: SearchProvider | null = null;
      if (options.search) {
        try {
          searchProvider = await options.search.snapshot(signal);
        } catch (error) {
          record.details.steps.push({
            tool: 'research_search_unavailable',
            errorCode: codeOf(error),
            at: new Date().toISOString(),
          });
        }
      }
      if (searchProvider) {
        record.details.searchProvider = searchProvider;
        record.details.contextHash = createHash('sha256')
          .update(record.details.contextHash!)
          .update(JSON.stringify(searchProvider))
          .digest('hex');
      }
      await progress();
      const result = await (options.discover ?? discoverSources)({
        flow:decideFlow,
        plan,
        searchProvider,
        search:
          searchProvider && options.search
            ? (input, searchSignal) =>
                options.search!.query(searchProvider!, input, searchSignal)
            : undefined,
        rateLimitedOrigins,
        seedSourceIds: !permitsEvidence(plan,'items_list') || plan.sourceSamples === 0 ? [] : (
          await options.store.recentVerifiedSourceIds(task.id)
        ).filter((id) => associatedSourceIds.includes(id)),
        task: {
          ...task,
          sourceIds: [...new Set([...task.sourceIds, ...associatedSourceIds])],
        },
        existingSources,
        run: record,
        context: context.content,
        planContext,
        assessmentContext,
        collectorContext,
        channelReviewContext,
        progressContext,
        authoringContext: (focused = false) =>
          JSON.stringify({
            availableAdapters: installedAdapters.map(
              ({ key, name, description }) => ({ key, name, description }),
            ),
            contract: collectorContract(),
            sourceStandard: readOperatorSkill(
              options.skillsRoot ?? defaultSkillsRoot,
              'omniweaver-overview',
              'references/source-standard.md',
            ).content,
            guide: readOperatorSkill(
              options.skillsRoot ?? defaultSkillsRoot,
              'omniweaver-add-source',
              'references/background-authoring.md',guidance,
            ).content,
            errorReference: readOperatorSkill(
              options.skillsRoot ?? defaultSkillsRoot,
              'omniweaver-overview',
              'references/error-codes.md',
            ).content,
            ...(!focused && {
              collectorReference: readOperatorSkill(
                options.skillsRoot ?? defaultSkillsRoot,
                'omniweaver-overview',
                'references/collector.md',
              ).content,
              rssStarter: readOperatorSkill(
                options.skillsRoot ?? defaultSkillsRoot,
                'omniweaver-add-source',
                'assets/rss.ts',
              ).content,
            }),
          }),
        memory: {
          contextOffsets: Object.fromEntries(
            task.contextTables.map((tableId) => [
              tableId,
              recentRuns[0]?.details.taskFingerprint === fingerprint
                ? ((
                    recentRuns[0]?.details.contextEvidence?.find(
                      (e) =>
                        e.tool === 'table_rows_list' && e.target === tableId,
                    )?.sample as { nextOffset?: number | null } | undefined
                  )?.nextOffset ?? 0)
                : 0,
            ]),
          ),
          guidanceMatches:
            recentRuns[0]?.details.taskFingerprint === fingerprint,
          coverageEstablished: recentRuns.some(
            (run) =>
              run.details.taskFingerprint === fingerprint &&
              run.details.exploration?.coverage?.complete === true,
          ),
          exploration:
            recentRuns[0]?.details.taskFingerprint === fingerprint
              ? recentRuns[0]?.details.exploration
              : undefined,
          summary:
            recentRuns[0] && hasResearchProgress(recentRuns[0])
              ? recentRuns[0].summary
              : task.summary,
          sourceCountAtStart,
          verifiedThisRun: outcomes,
          recentRuns: recentRuns.map((r) => ({
            id: r.id,
            status: r.status,
            errorCode: r.errorCode,
            sourceIds: r.sourceIds,
            finishedAt: r.finishedAt,
            summary: textPrefix(r.summary, 1200),
            routes: r.details.plan?.searches.map(({ query, url, purpose }) => {
              const visits = r.details.exploration?.visits.filter(
                (visit) => researchUrl(visit.url) === researchUrl(url),
              );
              const visit =
                visits?.findLast((visit) => visit.outcome === 'read') ??
                visits?.at(-1);
              const page = r.details.pages?.findLast(
                (page) =>
                  researchUrl(page.url) ===
                  researchUrl(visit?.responseUrl ?? url),
              );
              return {
                query,
                url,
                purpose,
                pageRead: visit ? visit.outcome === 'read' : Boolean(page),
                errorCode: visit?.errorCode,
                qualifiedChannels: (r.details.findings ?? [])
                  .filter(
                    (finding) =>
                      finding.assessment?.verdict === 'qualified' &&
                      !finding.assessment.equivalentTo &&
                      (finding.url === page?.url ||
                        page?.links.some((link) => link.href === finding.url)),
                  )
                  .map(({ url }) => url),
              };
            }),
            searches: r.details.exploration?.queries?.map(
              ({ input, errorCode }) => {
                const result = r.details.searches?.find((search) =>
                  isDeepStrictEqual(search.arguments, input.arguments),
                );
                return {
                  query: input.query,
                  purpose: input.purpose,
                  errorCode,
                  leadCount: result?.links.length ?? 0,
                  qualifiedChannels: (r.details.findings ?? [])
                    .filter(
                      (finding) =>
                        finding.assessment?.verdict === 'qualified' &&
                        !finding.assessment.equivalentTo &&
                        result?.links.includes(finding.url),
                    )
                    .map(({ url }) => url),
                };
              },
            ),
          })),
          nextActions,
          candidates: (
            await options.store.candidates(task.id, 20, 0, true)
          ).map(({ definition: _code, evidence, reason, ...rest }) => ({
            ...rest,
            assessment: rest.assessment
              ? { ...rest.assessment, review: undefined }
              : undefined,
            hasDraft: Boolean(
              _code &&
              rest.status !== 'integrated' &&
              (!rest.sourceId || createdSourceIds.has(rest.sourceId)),
            ),
            reason: textPrefix(reason, 1200),
            evidence: evidence.slice(0, 2).map((e) => ({
              ...e,
              observation: textPrefix(e.observation, 500),
            })),
          })),
        },
        settings,
        llm: options.llm,
        tools,
        signal,
        deadline,
        progress: () => progress(),
        cleanup: options.cleanup,
        checkpoints: async () => ({
          sourceCountAtStart,
          remainingNewSources: Math.max(
            0,
            findOnly ? 0 : task.budget.newSources - record.sourceIds.length,
          ),
          verifiedThisRun: outcomes,
          candidates: (
            await options.store.candidates(task.id, 20, 0, true)
          ).map((c) => ({
            id: c.id,
            name: c.name,
            url: c.url,
            status: c.status,
            sourceId: c.sourceId,
            sourceRunId: c.sourceRunId,
            errorCode: c.errorCode,
            hasDraft: Boolean(
              c.definition &&
              c.status !== 'integrated' &&
              (!c.sourceId || createdSourceIds.has(c.sourceId)),
            ),
          })),
        }),
        afterCheckpoint: async (url) => {
          const candidate = await options.store.candidate(task.id, url);
          if (!candidate)
            throw new CollectionError('RESEARCH_CANDIDATE_NOT_FOUND');
          if (candidate.status === 'integrated' && candidate.sourceId)
            return reuse(candidate, candidate.sourceId);
          const finding = track(candidate);
          if (!findOnly && plan.verifyOnReady && candidate.status === 'ready') {
            record.details.phase = 'verifying';
            await progress();
            await integrateReady(candidate);
          }
          return (
            record.details.findings!.find((entry) => entry.id === finding.id) ??
            finding
          );
        },
        preview: async (value) => {
          const definition = publicDefinition(value);
          const page = record.details.pages!.find(
            (page) => researchUrl(page.url) === researchUrl(definition.url),
          );
          if (!page) throw new CollectionError('RESEARCH_EVIDENCE_REQUIRED');
          const existing = existingSource(
            await options.sources.list(),
            definition,
          );
          let candidate = await options.store.candidate(
            task.id,
            definition.url,
          );
          if (!candidate || (!candidate.sourceId && existing)) {
            candidate = await saveCandidate(
              task.id,
              parse(candidateInput, {
                url: definition.url,
                name: existing?.name ?? (page.title || definition.name),
                status: 'pending',
                definition,
                discoveredFrom: page.purpose,
                reason: '已阅读频道，正在核实采集方案与内容。',
                evidence: [
                  {
                    url: page.url,
                    observation:
                      page.title + '\n' + textPrefix(page.text, 1200),
                  },
                ],
              }),
              existing?.id,
            );
            track(candidate);
            await progress();
          } else if (
            !candidate.sourceId ||
            createdSourceIds.has(candidate.sourceId)
          ) {
            const {
              id: _id,
              taskId: _taskId,
              sourceId: _sourceId,
              sourceRunId: _runId,
              errorCode: _errorCode,
              updatedAt: _updatedAt,
              ...proposal
            } = candidate;
            candidate = await saveCandidate(
              task.id,
              {
                ...proposal,
                status: 'pending',
                definition,
              },
              undefined,
              candidate.sourceId ?? undefined,
            );
          }
          if (candidate.status === 'integrated' && candidate.sourceId)
            return reuse(candidate, candidate.sourceId);
          try {
            delete track(candidate).contentReview;
            // Reproduce the next unfinished items after partial commits rather
            // than repeatedly previewing the already successful first batch.
            // Only this pass's own disabled draft can supply history here.
            const result = await previewSource(
              definition,
              signal,
              deadline,
              candidate.sourceId && createdSourceIds.has(candidate.sourceId)
                ? candidate.sourceId
                : undefined,
            );
            verify(result.items, candidate.contentKind);
            await checkCode(definition);
            const coverage = contentCoverage(result.items);
            track(candidate).previewCoverage = coverage;
            await checkContent(candidate, definition, result.items);
            return {
              coverage,
              contentReview: track(candidate).contentReview,
              items: result.items.slice(0, 3).map((item) => ({
                externalId: item.externalId,
                title: item.title,
                url: item.url,
                publishedAt: item.publishedAt,
                author: item.author,
                contentKind: item.contentKind,
                content:
                  item.content === undefined
                    ? undefined
                    : textPrefix(item.content, 750),
                contentHtml:
                  item.contentHtml === undefined
                    ? undefined
                    : textPrefix(item.contentHtml, 750),
                textCharacters: item.content?.length ?? 0,
                htmlCharacters: item.contentHtml?.length ?? 0,
                managedResources: (
                  item.contentHtml?.match(/data-asset-id=/g) ?? []
                ).length,
                ...(item.extra && {
                  extraSample: textPrefix(JSON.stringify(item.extra), 1000),
                }),
              })),
              itemCount: result.items.length,
              samplesTruncated:
                result.items.length > 3 ||
                result.items.some(
                  (item) =>
                    (item.content?.length ?? 0) > 750 ||
                    (item.contentHtml?.length ?? 0) > 750,
                ),
              logs: result.logs.join('\n').slice(-2000),
            };
          } catch (error) {
            if (!candidate.sourceId) {
              await options.store.markCandidate(candidate.id, {
                status: 'failed',
                errorCode: codeOf(error),
              });
              const failed = await options.store.candidate(
                task.id,
                definition.url,
              );
              if (failed) track(failed);
            }
            outcome = 'partial';
            await progress();
            throw error;
          }
        },
      });
      summary = result.summary;
      hasConclusion = true;
      nextActions = result.nextActions;
      if (record.errorCode) outcome = 'partial';
    }
    async function integrateReady(
      selected?: ResearchCandidate,
      phaseDeadline = deadline,
    ) {
      if (findOnly) return;
      try {
        const readItems = async (sourceId: string, jobSignal: AbortSignal) => {
          const items = [];
          for (let offset = 0; ; offset += 100) {
            jobSignal.throwIfAborted();
            const page = await options.sources.items(sourceId, 100, offset);
            items.push(...page);
            if (page.length < 100) return items;
          }
        };
        // A deferred page must not block the following candidates. Read
        // the next window only if the current one yields no work. Admission
        // still gets at most one selected page and the original deadline.
        const candidates = async () => {
          let after: string | undefined;
          while (!signal.aborted && Date.now() < phaseDeadline) {
            const ready = selected
              ? [selected]
              : await options.store.ready(task.id, after);
            if (!ready.length) break;
            const facts = {
              taskId: task.id,
              candidates: ready.map((entry) => ({
                id: entry.id,
                name: entry.name,
                host: new URL(entry.url).hostname,
                contentKind: entry.contentKind,
                evidenceCount: entry.evidence.length,
                hasSource: Boolean(entry.sourceId),
              })),
            };
            if (!selectReady) throw new CollectionError('POLICY_INVALID');
            const order = await selectReady(facts, signal);
            const retained = new Map(ready.map((entry) => [entry.id, entry]));
            const chosen = order.flatMap((choice) => {
              const id = typeof choice === 'string' ? choice : choice.id;
              if (deferredVerifications.has(id)) return [];
              return [{
                entry: retained.get(id)!,
                hold: typeof choice !== 'string' && choice.holdAfterVerification,
              }];
            });
            if (chosen.length || selected) return chosen;
            after = ready.at(-1)!.id;
          }
          return [];
        };
        for (const { entry, hold } of await candidates()) {
          if (signal.aborted || Date.now() >= phaseDeadline) break;
          if (deferredVerifications.has(entry.id)) continue;
          const jobDeadline = Math.min(
            phaseDeadline,
            deadline,
            Date.now() + 180_000,
          );
          const controller = new AbortController();
          const jobSignal = AbortSignal.any([signal, controller.signal]);
          const timer = setTimeout(
            () =>
              controller.abort(
                new CollectionError('RESEARCH_VERIFICATION_BUDGET'),
              ),
            Math.max(1, jobDeadline - Date.now()),
          );
          timer.unref?.();
          let createdId: string | undefined;
          let activatedRevision:string|undefined;
          try {
            record.details.phase = 'verifying';
            track(entry);
            record.details.steps.push({
              tool: 'source_verifying',
              target: entry.name,
              at: new Date().toISOString(),
            });
            await progress();
            const existing = existingSource(
              await options.sources.list(),
              entry,
            );
            if (existing && !entry.sourceId) {
              await options.store.markCandidate(entry.id, {
                status: 'integrated',
                sourceId: existing.id,
              });
              outcomes.push(
                `${entry.name}: reused ${existing.id}; existing settings preserved`,
              );
              record.details.steps.push({
                tool: 'source_reused',
                target: entry.name,
                at: new Date().toISOString(),
              });
              const finding = track(
                { ...entry, status: 'integrated', sourceId: existing.id },
                await options.sources.items(existing.id, 20),
              );
              finding.itemsOrigin = 'existing';
              await progress();
              continue; // Reuse without enabling, changing or running an unrelated source.
            }
            if (
              !entry.sourceId &&
              record.sourceIds.length >= task.budget.newSources
            )
              break;
            const definition = publicDefinition(entry.definition);
            if (researchUrl(definition.url) !== researchUrl(entry.url))
              throw new CollectionError('RESEARCH_URL_MISMATCH');
            const preview = await previewSource(
              definition,
              jobSignal,
              jobDeadline,
            );
            verify(preview.items, entry.contentKind);
            await checkCode(definition, jobSignal, jobDeadline);
            track(entry).previewCoverage = contentCoverage(preview.items);
            const previewSample = await checkContent(
              entry,
              definition,
              preview.items,
              jobSignal,
              jobDeadline,
            );
            let source = entry.sourceId
              ? await options.sources.get(entry.sourceId)
              : await options.sources.create(
                  { ...definition, enabled: false },
                  jobSignal,
                );
            if (!source) throw new CollectionError('SOURCE_NOT_FOUND');
            if (entry.sourceId && (source.enabled || source.updatedAt!==entry.sourceRevision))
              throw new CollectionError('SOURCE_REVISION_CONFLICT');
            if (!entry.sourceId) createdSourceIds.add(source.id);
            else if (createdSourceIds.has(source.id)) {
              source=await options.sources.update(
                source.id,
                { ...definition, enabled: false },
                jobSignal,
                source.updatedAt,
              );
            }
            createdId = source.id;
            if (!record.sourceIds.includes(source.id))
              record.sourceIds.push(source.id);
            // Save the commit immediately; a later timeout must not report "no writes".
            await options.store.markCandidate(entry.id, {
              status: 'ready',
              sourceId: source.id,
              sourceRevision:source.updatedAt,
            });
            track({ ...entry, status: 'ready', sourceId: source.id });
            await progress();
            const collected = await collectSource(
              source.id,
              source.updatedAt,
              jobSignal,
              jobDeadline,
            );
            await options.store.markCandidate(entry.id, {
              status: 'ready',
              sourceId: source.id,
              sourceRunId: collected.id,
            });
            if (collected.status !== 'succeeded') {
              const code = failureCodeOf(collected.error);
              const detail = code?.startsWith('SOURCE_')
                ? textPrefix(String(redact(collected.error)), 3000)
                : (code ?? 'RESEARCH_COLLECTION_FAILED');
              throw new ResearchVerificationError(
                code && code !== 'COLLECTION_FAILED'
                  ? code
                  : 'RESEARCH_COLLECTION_FAILED',
                `Collection run ${collected.id} failed after committing ${collected.itemCount} items: ${detail}`,
              );
            }
            const stored = await readItems(source.id, jobSignal);
            const collectedItems = stored.filter(
              (item) =>
                Date.parse(item.firstSeenAt) >= Date.parse(collected.startedAt),
            );
            track(
              { ...entry, sourceId: source.id, sourceRunId: collected.id },
              collectedItems,
            );
            await progress();
            verify(stored, entry.contentKind);
            if (previewSample) {
              const persistedSample = stored.find(item => previewSample.externalId
                ? item.externalId === previewSample.externalId
                : item.url === previewSample.url);
              await checkContent(
                entry, definition, persistedSample ? [persistedSample] : stored,
                jobSignal, jobDeadline,
              );
            }
            if (stored.length < preview.items.length)
              throw new CollectionError('RESEARCH_PERSISTENCE_INCOMPLETE');
            const repeated = await collectSource(
              source.id,
              source.updatedAt,
              jobSignal,
              jobDeadline,
            );
            if (repeated.status !== 'succeeded') {
              await options.store.markCandidate(entry.id, {
                status: 'ready',
                sourceRunId: repeated.id,
              });
              const code = failureCodeOf(repeated.error);
              const detail = code?.startsWith('SOURCE_')
                ? textPrefix(String(redact(repeated.error)), 3000)
                : (code ?? 'RESEARCH_REPEAT_FAILED');
              throw new ResearchVerificationError(
                code && code !== 'COLLECTION_FAILED'
                  ? code
                  : 'RESEARCH_REPEAT_FAILED',
                `Repeat collection run ${repeated.id} failed after committing ${repeated.itemCount} items: ${detail}`,
              );
            }
            const after = await readItems(source.id, jobSignal);
            const beforeByKey = new Map(
              stored.map((item) => [item.externalId, item]),
            );
            if (
              after.some((item) => {
                const previous = beforeByKey.get(item.externalId);
                if (previous) return previous.id !== item.id;
                return stored.some(
                  (old) =>
                    old.url === item.url &&
                    old.title === item.title &&
                    old.contentHash === item.contentHash,
                );
              })
            )
              throw new CollectionError('RESEARCH_IDENTITY_UNSTABLE');
            const repeatNewItems = after.filter(
              (item) => !beforeByKey.has(item.externalId),
            );
            if (repeatNewItems.length)
              await checkContent(
                entry,
                definition,
                repeatNewItems,
                jobSignal,
                jobDeadline,
              );
            jobSignal.throwIfAborted();
            const schedule = !definition.enabled ? 'paused' :
              hold || record.details.flow?.plan.holdAfterVerification ? 'held' : 'enabled';
            if (schedule==='enabled') {
              const activated=await options.sources.update(
                source.id,
                { enabled: true },
                jobSignal,
                source.updatedAt,
              );
              activatedRevision=activated.updatedAt;
            } else if ((await options.sources.get(source.id,false))?.updatedAt!==source.updatedAt) {
              throw new CollectionError('SOURCE_REVISION_CONFLICT');
            }
            await options.store.markCandidate(entry.id, {
              status: 'integrated',
              sourceId: source.id,
              sourceRunId: collected.id,
            });
            outcomes.push(
              `${entry.name}: verified ${source.id}, run ${collected.id}, ${after.length} persisted samples`,
            );
            record.details.steps.push({
              tool: 'source_verified',
              target: entry.name,
              at: new Date().toISOString(),
            });
            const verified = track(
              {
                ...entry,
                status: 'integrated',
                sourceId: source.id,
                sourceRunId: collected.id,
              },
              after,
            );
            verified.verification = {
              previewItems: preview.items.length,
              persistedItems: after.length,
              collectionRunId: collected.id,
              repeatRunId: repeated.id,
              identityStable: true,
              schedule,
              persistedCoverage: contentCoverage(after),
            };
            await progress();
          } catch (error) {
            const failureCode = signal.aborted
              ? stopCode()
              : controller.signal.aborted
                ? 'RESEARCH_VERIFICATION_BUDGET'
                : codeOf(error);
            const waitingForCapacity = [
              'EXECUTION_LIMIT',
              'SOURCE_BUSY',
              'RESEARCH_VERIFICATION_BUDGET',
            ].includes(failureCode);
            if (failureCode === 'RESEARCH_VERIFICATION_BUDGET')
              deferredVerifications.add(entry.id);
            if (
              ['HTTP_STATUS_429', 'SOURCE_RATE_LIMITED'].includes(failureCode)
            )
              rateLimitedOrigins.add(new URL(entry.url).origin);
            // Compensate only an activation this job actually performed.
            if (createdId && activatedRevision) {
              try {
                await options.sources.update(createdId,{enabled:false},undefined,activatedRevision);
              } catch (cleanupError) {
                if(codeOf(cleanupError)!=='SOURCE_REVISION_CONFLICT') throw cleanupError;
              }
            }
            await options.store.markCandidate(entry.id, {
              status: waitingForCapacity ? 'ready' : 'failed',
              errorCode: failureCode,
            });
            record.details.steps.push({
              tool: waitingForCapacity
                ? 'source_verification_waiting'
                : 'source_verification_failed',
              target: entry.name,
              errorCode: failureCode,
              at: new Date().toISOString(),
            });
            const failed = await options.store.candidate(task.id, entry.url);
            if (failed) {
              const finding = track(failed);
              delete finding.diagnostic;
              if (
                error instanceof CompilationError ||
                error instanceof ResearchVerificationError
              )
                finding.diagnostic = textPrefix(
                  String(redact(error.message)),
                  4000,
                );
            }
            await progress();
            outcomes.push(
              `${entry.name}: ${failureCode}${createdId ? `; source ${createdId} retained for ${waitingForCapacity ? 'verification' : 'repair'}` : ''}`,
            );
            outcome = 'partial';
          } finally {
            clearTimeout(timer);
          }
        }
      } catch (error) {
        outcome = 'failed';
        record.errorCode = codeOf(error);
      }
    }
    try {
      if (verifyAtEnd && !signal.aborted && Date.now()<deadline) {
        record.details.flow!.started.push('verify');
        await integrateReady();
      }
    } finally {
      clearTimeout(timer);
      if (signal.aborted) {
        outcome = 'partial';
        record.errorCode = stopCode();
      }
      const findings = record.details.findings ?? [];
      if (
        outcome === 'partial' &&
        hasConclusion &&
        !record.errorCode &&
        findings.length > 0 &&
        findings.every(
          (finding) =>
            finding.status === 'integrated' || finding.status === 'rejected',
        )
      )
        outcome = 'succeeded';
      record.status = outcome;
      record.details.phase = 'review';
      record.summary = [summary, ...outcomes].join('\n');
      nextActions = await currentNextActions(task.id, nextActions);
      await options.store.memory(
        task.id,
        hasConclusion || hasResearchProgress(record)
          ? record.summary
          : task.summary || summary,
        nextActions,
      );
      record.finishedAt = new Date().toISOString();
      await progress();
    }
  }
  return {
    getSearchProvider: () => options.search?.get() ?? Promise.resolve(null),
    async configureSearchProvider(input: unknown, signal?: AbortSignal) {
      if (!options.search)
        throw new CollectionError('RESEARCH_SEARCH_UNAVAILABLE');
      return options.search.configure(input, signal);
    },
    async search(input: unknown, signal = new AbortController().signal) {
      const provider = await options.search?.snapshot(signal);
      if (!provider || !options.search)
        throw new CollectionError('RESEARCH_SEARCH_UNAVAILABLE');
      return options.search.query(provider, input, signal);
    },
    list: () => options.store.list(),
    async searchChannels(input: unknown) {
      const { query, limit } = parse(researchChannelSearchInput, input);
      return { items: await options.store.searchChannels(query, limit) };
    },
    async openPage(input: unknown, clientId: string, signal?: AbortSignal) {
      const {
        url,
        includeHtml,
        selector,
        provider,
        useProxy,
        format,
        transport,
        offset,
        limit,
        contentHash,
      } = parse(researchPageInput, input);
      if (format === 'text') {
        const response = await options.publicRequest(
          url,
          { method: 'GET', maxBytes: 2 * 1024 * 1024, timeoutMs: 30_000 },
          signal ?? AbortSignal.timeout(30_000),
          useProxy ?? false,
        );
        if (response.status === 429)
          throw new CollectionError('HTTP_STATUS_429');
        const contentType = response.headers['content-type'] ?? '';
        if (
          contentType &&
          !/^(?:text\/|application\/(?:[\w.+-]*(?:json|xml)|(?:x-)?javascript)(?:[;\s]|$))/i.test(
            contentType,
          )
        )
          throw new CollectionError(
            'RESEARCH_RESOURCE_UNSUPPORTED',
            '此读取方式只支持公开文本、HTML、JavaScript、JSON 或 XML。',
          );
        const hash = createHash('sha256')
          .update(contentType)
          .update('\0')
          .update(response.body)
          .digest('hex');
        if (contentHash && contentHash !== hash)
          throw new CollectionError(
            'RESEARCH_RESOURCE_CHANGED',
            '资源已更新，请从开头重新读取，不能混用不同版本的片段。',
          );
        const text = decodeText(response.body, contentType);
        if (offset > 0 && (text.codePointAt(offset - 1) ?? 0) > 0xffff)
          throw new CollectionError(
            'INVALID_ARGUMENT',
            'offset 位于 Unicode 字符中间，请使用上一页返回的 nextOffset。',
          );
        let end = Math.min(text.length, offset + limit);
        if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1] ?? ''))
          end--;
        return researchPageResult.parse({
          url: response.url,
          title: '',
          text: text.slice(offset, end),
          links: [],
          via: 'http',
          useProxy: useProxy ?? false,
          requests: [
            {
              url: response.url,
              method: 'GET',
              status: response.status,
              contentType: contentType.slice(0, 300),
            },
          ],
          networkRecordsObserved: 1,
          networkMayBeTruncated: false,
          resource: {
            offset,
            totalChars: text.length,
            nextOffset: end < text.length ? end : null,
            contentHash: hash,
          },
        });
      }
      const tools = options.tools();
      if (!tools) throw new CollectionError('RESEARCH_UNAVAILABLE');
      const ctx = { authInfo: { clientId }, signal };
      async function readHttp(
        error: unknown = new CollectionError('RESEARCH_RESOURCE_UNSUPPORTED'),
      ) {
        const response = await options.publicRequest(
          url,
          { method: 'GET' },
          signal ?? AbortSignal.timeout(30_000),
          useProxy ?? false,
        );
        if (response.status === 429)
          throw new CollectionError('HTTP_STATUS_429');
        const contentType = response.headers['content-type'] ?? '';
        const xml = /(?:rss|atom|xml)/i.test(contentType);
        if (
          response.status !== 200 ||
          (!xml && !/text\/html/i.test(contentType))
        )
          throw error;
        const $ = load(decodeText(response.body, contentType), {
          xmlMode: xml,
        });
        const title = $('title').first().text().trim();
        let linkBase = response.url;
        try {
          const declared = $('base[href]').first().attr('href');
          if (declared)
            linkBase = researchUrl(new URL(declared, response.url).href);
        } catch {
          /* Invalid document bases leave the response URL in effect. */
        }
        $(
          'script,style,noscript,input,textarea,select,iframe,object,svg',
        ).remove();
        const root = $(
          selector ?? (xml ? 'channel,feed' : 'main, [role="main"]'),
        ).first();
        if (selector !== undefined && !root.length)
          throw new CollectionError(
            'RESEARCH_SELECTOR_NOT_FOUND',
            '指定的页面区域不存在，请检查选择器；未用整页代替。',
          );
        const content = root.length ? root : $('body');
        const ancestors = content
          .parents()
          .toArray()
          .slice(0, 5)
          .map((node) => ({
            tag: String($(node).prop('tagName') ?? '').toLowerCase(),
            id: textPrefix(String($(node).attr('id') ?? ''), 256),
            classes: String($(node).attr('class') ?? '')
              .split(/\s+/)
              .filter(Boolean)
              .slice(0, 20)
              .map((value) => textPrefix(value, 256)),
          }));
        content.find('br, p, div, h1, h2, h3, li').append('\n');
        // Full-content feeds must expose their publication index before one
        // long entry consumes the bounded channel excerpt. Raw XML remains
        // available through the existing versioned text-resource read.
        const feedOverview =
          xml && content.is('channel,feed')
            ? textPrefix(
                [
                  ...content
                    .children('title,description,subtitle')
                    .toArray()
                    .map((node) => textPrefix($(node).text().trim(), 1200)),
                  ...content
                    .children('item,entry')
                    .toArray()
                    .slice(0, 100)
                    .map((node) =>
                      [
                        textPrefix(
                          $(node).children('title').first().text().trim(),
                          300,
                        ),
                        ...$(node)
                          .children('pubDate,published,updated')
                          .toArray()
                          .map((date) =>
                            textPrefix($(date).text().trim(), 100),
                          ),
                        ...$(node)
                          .children('link')
                          .toArray()
                          .slice(0, 2)
                          .map((link) =>
                            textPrefix(
                              ($(link).attr('href') ?? $(link).text()).trim(),
                              2048,
                            ),
                          ),
                      ]
                        .filter(Boolean)
                        .join('\n'),
                    ),
                ]
                  .filter(Boolean)
                  .join('\n'),
                12000,
              )
            : '';
        const text = (feedOverview + '\n' + content.text())
          .replace(/[\t ]+/g, ' ')
          .replace(/\n\s*\n/g, '\n')
          .trim();
        if (
          (selector === undefined &&
            text.length < 100 &&
            content.find('a[href],item > link,entry > link').length < 2) ||
          /captcha|verify (?:you are|that you)|just a moment|access denied/i.test(
            title,
          )
        )
          throw error;
        const linkCandidates: Array<{
          text: string;
          href: string;
          priority: number;
        }> = [];
        for (const element of [
          ...$('link[rel~="alternate"][href]')
            .toArray()
            .filter((node) =>
              /rss|atom|feed\+json/i.test($(node).attr('type') ?? ''),
            ),
          ...(content.is('a[href]') ? content.toArray() : []),
          ...content.find('a[href],item > link,entry > link').toArray(),
        ]) {
          try {
            const node = $(element);
            const target = new URL(node.attr('href') ?? node.text(), linkBase);
            if (
              !['http:', 'https:'].includes(target.protocol) ||
              target.username ||
              target.password
            )
              continue;
            let label = xml
              ? node.parent().find('title').first().text()
              : node.is('link')
                ? 'Feed: ' + node.attr('type')
                : node.text().trim();
            if (!xml && !node.is('link') && label.length < 20) {
              const supplied = node.attr('aria-label') ?? node.attr('title');
              if (supplied) label = supplied;
              let card = node.parent();
              for (let level = 0; level < 4 && card.length; level++) {
                const headings = card.find('h1,h2,h3,h4');
                const anchors = card.find('a[href]').length;
                if (headings.length === 1 && anchors <= 2) {
                  label = headings.first().text().trim() + ' ' + label;
                  break;
                }
                const native = card.text().replace(/\s+/g, ' ').trim();
                if (
                  anchors === 1 &&
                  native.length > label.length + 8 &&
                  native.length < 900
                ) {
                  label = native;
                  break;
                }
                card = card.parent();
              }
            }
            linkCandidates.push({
              text: textPrefix(label.replace(/\s+/g, ' ').trim(), 300),
              href: target.href,
              priority: node.is('link')
                ? 20
                : (node.parents('nav,header,footer,aside').length ? -5 : 0) +
                  (node.closest('article').length ? 3 : 0) +
                  (label.length >= 35 ? 1 : 0),
            });
          } catch {
            /* A malformed publisher link supplies no discovery evidence. */
          }
          if (linkCandidates.length === 500) break;
        }
        const seenLinks = new Set<string>();
        const links = linkCandidates
          .sort((a, b) => b.priority - a.priority)
          .filter(({ href }) => {
            if (seenLinks.has(href)) return false;
            seenLinks.add(href);
            return true;
          })
          .slice(0, 100)
          .map(({ text, href }) => ({ text, href }));
        return researchPageResult.parse({
          url: response.url,
          title,
          useProxy: useProxy ?? false,
          via: 'http',
          text: textPrefix(text, 16000),
          links,
          ancestors,
          ...(includeHtml && {
            html: textPrefix($.html(content), 32000),
            htmlTotalChars: $.html(content).length,
            htmlTruncated: $.html(content).length > 32000,
          }),
          requests: [
            {
              url: response.url,
              method: 'GET',
              status: response.status,
              contentType: response.headers['content-type']?.slice(0, 300),
            },
          ],
          networkRecordsObserved: 1,
          networkMayBeTruncated: false,
        });
      }
      if (transport === 'http') return readHttp();
      let session: { sessionId: string } | undefined;
      try {
        session = (await tools.invoke(
          'browser_session_open',
          {
            url,
            ...(provider && { provider }),
            ...(useProxy !== undefined && { useProxy }),
          },
          ctx,
        )) as { sessionId: string };
        await tools.invoke(
          'browser_wait_for',
          { sessionId: session.sessionId, timeMs: 1200 },
          ctx,
        );
        const page = researchPageResult.parse(
          await tools.invoke(
            'browser_snapshot',
            { sessionId: session.sessionId },
            ctx,
          ),
        );
        const requests = await tools.invoke(
          'browser_network_requests',
          { sessionId: session.sessionId, limit: 100 },
          ctx,
        );
        const observedNetwork = researchPageResult.shape.requests.parse(
          Array.isArray(requests) ? requests : [],
        )!;
        const mainPath = page.url.split(/[?#]/)[0];
        const networkRank = (request: (typeof observedNetwork)[number]) =>
          request.url.split(/[?#]/)[0] === mainPath
            ? 0
            : /json|xml/i.test(request.contentType ?? '')
              ? 1
              : (request.status ?? 0) >= 400
                ? 2
                : 3;
        const network = [...observedNetwork]
          .sort((a, b) => networkRank(a) - networkRank(b))
          .slice(0, 30);
        const inspected = (await tools.invoke(
          'browser_evaluate',
          {
            sessionId: session.sessionId,
            expression: `(() => {
              const prefix = ${textPrefix.toString()};
              const selected = document.querySelector(${JSON.stringify(selector ?? 'main, [role="main"]')});
              if (${selector !== undefined} && !selected) return {matched:false};
              const root = selected || document.body;
              const feeds = [...document.querySelectorAll('link[rel~="alternate"][href]')].filter(node => /rss|atom|feed\\+json/i.test(node.type));
              const anchors = [...(root?.matches('a[href]') ? [root] : []),...(root?.querySelectorAll('a[href]') || [])];
              const links = []; const seen = new Set();
              for (const node of [...feeds,...anchors]) { try {
                const url = new URL(node.getAttribute('href'),location.href);
                if(!['http:','https:'].includes(url.protocol)||url.username||url.password||seen.has(url.href)) continue;
                seen.add(url.href); links.push({href:url.href,text:prefix(node.tagName==='LINK' ? 'Feed: '+node.type : node.textContent.trim(),300)});
                if(links.length===60) break;
              } catch {} }
              const ancestors=[];
              for(let parent=root?.parentElement;parent && ancestors.length<5;parent=parent.parentElement)
                ancestors.push({tag:parent.tagName.toLowerCase(),id:prefix(parent.getAttribute('id')||'',256),classes:(parent.getAttribute('class')||'').split(/\\s+/).filter(Boolean).slice(0,20).map(value=>prefix(value,256))});
              let html,htmlTotalChars,htmlTruncated;
              if (${Boolean(includeHtml)} && root) {
                const copy = root.cloneNode(true);
                for (const node of copy.querySelectorAll('script,style,noscript,input,textarea,select,iframe,object,svg')) node.remove();
                const complete=copy.outerHTML;htmlTotalChars=complete.length;htmlTruncated=complete.length>32000;
                html=prefix(complete,32000);
              }
              return {matched:true,text:prefix((root?.innerText || root?.textContent || '').trim(),12000),links,html,htmlTotalChars,htmlTruncated,ancestors};
            })()`,
          },
          ctx,
        )) as {
          matched?: boolean;
          text?: unknown;
          links?: unknown;
          html?: unknown;
          htmlTotalChars?: unknown;
          htmlTruncated?: unknown;
          ancestors?: unknown;
        };
        if (inspected?.matched === false)
          throw new CollectionError(
            'RESEARCH_SELECTOR_NOT_FOUND',
            '指定的页面区域不存在，请检查选择器；未用整页代替。',
          );
        const extraLinks = researchPageResult.shape.links.safeParse(
          inspected?.links,
        );
        const links = [
          ...(extraLinks.success ? extraLinks.data : []),
          ...(selector === undefined ? page.links : []),
        ]
          .filter(
            (link, index, all) =>
              all.findIndex((other) => other.href === link.href) === index,
          )
          .slice(0, 60);
        return {
          ...page,
          provider,
          useProxy: useProxy ?? false,
          via: 'browser' as const,
          ...(typeof inspected?.html === 'string'
            ? { html: inspected.html }
            : {}),
          ...(typeof inspected?.htmlTotalChars === 'number'
            ? { htmlTotalChars: inspected.htmlTotalChars }
            : {}),
          ...(typeof inspected?.htmlTruncated === 'boolean'
            ? { htmlTruncated: inspected.htmlTruncated }
            : {}),
          ...(Array.isArray(inspected?.ancestors)
            ? {
                ancestors: researchPageResult.shape.ancestors.parse(
                  inspected.ancestors,
                ),
              }
            : {}),
          requests: network,
          networkRecordsObserved: observedNetwork.length,
          networkMayBeTruncated:
            observedNetwork.length >= 100 ||
            observedNetwork.length > network.length,
          text:
            typeof inspected?.text === 'string'
              ? textPrefix(inspected.text, 12000)
              : textPrefix(page.text, 12000),
          links,
        };
      } catch (error) {
        if (
          signal?.aborted ||
          ![
            'BROWSER_TIMEOUT',
            'BROWSER_OPERATION_FAILED',
            'BROWSER_UNAVAILABLE',
          ].includes(codeOf(error))
        )
          throw error;
        return readHttp(error);
      } finally {
        if (session)
          await tools
            .invoke(
              'browser_session_close',
              { sessionId: session.sessionId },
              ctx,
            )
            .catch(() => {});
      }
    },
    async draftTopicPlan(input: unknown, caller?: AbortSignal) {
      return runDraft(caller, async (signal) => {
        const definition = parse(researchTopicPlanInput, input);
        const settings = await requireModel();
        const tasks = (await options.store.list())
          .filter((task) => !definition.scheduled || task.enabled)
          .map(({ id, name, objective, mode }) => ({
            id,
            name,
            objective: textPrefix(objective, 480),
            mode,
          }));
        const [base, prompt] = await Promise.all([
          readPrompt('base', options.promptsRoot),
          readPrompt('research-topic-plan', options.promptsRoot,await loadGuidance(options.settingsStore,options.methodBodies)),
        ]);
        const payload = { topic: definition, availableTasks: tasks };
        let correction = '';
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            signal.throwIfAborted();
            const response = await options.llm.chat({
              ...settings,
              signal,
              ...usageScope(settings, {
                module: 'research',
                phase: 'topic_plan',
                reason: attempt ? 'output_correction' : 'initial',
              }),
              temperature: 0.2,
              maxTokens: attempt === 0 ? 8192 : 16384,
              responseFormat: 'json_object',
              timeoutMs: settings.timeoutSeconds * 1000,
              messages: [
                { role: 'system', content: base + '\n\n' + prompt },
                { role: 'user', content: JSON.stringify(payload) },
                ...(correction
                  ? [{ role: 'user' as const, content: correction }]
                  : []),
              ],
            });
            const plan = researchTopicPlanResult.parse(
              JSON.parse(
                response.content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''),
              ),
            );
            const knownIds = new Set(tasks.map(({ id }) => id));
            return {
              reuse: [...new Set(plan.reuse)].filter((id) => knownIds.has(id)),
              drafts: plan.drafts.map((draft) => ({
                ...draft,
                enabled: definition.scheduled,
              })),
            };
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof CollectionError || error instanceof LlmError)
              throw new CollectionError(error.code);
            const fields =
              error instanceof ZodError
                ? error.issues
                    .map(({ path, code }) => path.join('.') + ' (' + code + ')')
                    .join(', ')
                : 'invalid JSON';
            correction =
              'The previous proposal was invalid at ' +
              fields +
              '. Output the exact JSON object in the instructions. Use [] for an empty list.';
          }
        }
        throw new CollectionError('RESEARCH_GUIDANCE_INVALID');
      });
    },
    async draftGuidance(input: unknown, caller?: AbortSignal) {
      return runDraft(caller, async (signal) => {
        const { taskId, runId, messages, previousDraft } = parse(
          researchGuidanceInput,
          input,
        );
        const task = taskId ? await requireTask(taskId) : undefined;
        const run = runId ? await options.store.getRun(runId) : undefined;
        if (runId && (!run || run.taskId !== taskId))
          throw new CollectionError('RESEARCH_RUN_NOT_FOUND');
        const settings = await requireModel();
        const context = task
          ? {
              name: task.name,
              objective: task.objective,
              guidance: task.guidance,
              lastObservations: textPrefix(run?.summary ?? task.summary, 4000),
              run: run
                ? {
                    status: run.status,
                    reason: run.errorCode,
                    guidance: run.details.guidance,
                    plan: run.details.plan,
                    failures: run.details.steps
                      .filter((step) => step.errorCode)
                      .slice(-8)
                      .map(({ tool, target, errorCode }) => ({
                        tool,
                        target,
                        errorCode,
                      })),
                    pages: run.details.pages
                      ?.slice(-6)
                      .map(({ url, title, purpose, text }) => ({
                        url,
                        title,
                        purpose,
                        excerpt: textPrefix(text, 700),
                      })),
                    findings: run.details.findings
                      ?.slice(0, 12)
                      .map((finding) => ({
                        name: finding.name,
                        url: finding.url,
                        status: finding.status,
                        errorCode: finding.errorCode,
                        sourceRunId: finding.sourceRunId,
                        reason: textPrefix(finding.reason, 400),
                        items: finding.items
                          ?.slice(0, 5)
                          .map((item) => item.title),
                      })),
                    contextTables: run.details.contextTables,
                    contextEvidence: run.details.contextEvidence
                      ?.slice(-3)
                      .map(({ tool, target, sample, links }) => ({
                        tool,
                        target,
                        sample,
                        links: links.slice(0, 10),
                      })),
                  }
                : undefined,
              nextActions: task.nextActions.slice(0, 5),
            }
          : null;
        try {
          const [base, prompt] = await Promise.all([
            readPrompt('base', options.promptsRoot),
            readPrompt('research-guidance', options.promptsRoot,await loadGuidance(options.settingsStore,options.methodBodies)),
          ]);
          signal.throwIfAborted();
          const response = await options.llm.chat({
            ...settings,
            signal,
            ...usageScope(settings, {
              module: 'research',
              phase: 'guidance',
              taskId,
            }),
            temperature: 0.2,
            maxTokens: 4500,
            timeoutMs: settings.timeoutSeconds * 1000,
            messages: [
              { role: 'system', content: base + '\n\n' + prompt },
              {
                role: 'user',
                content: JSON.stringify({ savedContext: context, previousDraft }),
              },
              ...messages,
            ],
          });
          const result = researchGuidanceResult.parse(
            JSON.parse(
              response.content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''),
            ),
          );
          if (task && result.draft)
            result.draft = {
              ...result.draft,
              name: task.name,
              objective: task.objective,
            };
          return result;
        } catch (error) {
          if (error instanceof CollectionError || error instanceof LlmError)
            throw new CollectionError(error.code);
          throw new CollectionError('RESEARCH_GUIDANCE_INVALID');
        }
      });
    },
    async get(
      taskId: string,
      limit = 100,
      offset = 0,
      runOffset = 0,
      candidateUrl?: string,
    ) {
      const task = await requireTask(taskId);
      const [candidates, runs] = await Promise.all([
        candidateUrl
          ? options.store
              .candidate(taskId, researchUrl(candidateUrl))
              .then((value) => (value ? [value] : []))
          : options.store.candidates(taskId, limit + 1, offset),
        options.store.runs(taskId, 11, runOffset),
      ]);
      return {
        task,
        candidates: candidates.slice(0, limit),
        runs: runs.slice(0, 10),
        moreCandidates: !candidateUrl && candidates.length > limit,
        moreRuns: runs.length > 10,
      };
    },
    async getPage(
      taskId: string,
      limit = 100,
      offset = 0,
      runOffset = 0,
      candidateUrl?: string,
    ) {
      const task = await requireTask(taskId);
      const [candidates, runs] = await Promise.all([
        candidateUrl
          ? options.store
              .candidate(taskId, researchUrl(candidateUrl))
              .then((value) => (value ? [value] : []))
          : options.store.candidates(taskId, limit + 1, offset),
        options.store.runSummaries(taskId, 11, runOffset),
      ]);
      return {
        task,
        candidates: candidates.slice(0, limit),
        runs: runs.slice(0, 10),
        moreCandidates: !candidateUrl && candidates.length > limit,
        moreRuns: runs.length > 10,
      };
    },
    async delete(taskId: string,revision:number) {
      taskId = parse(z.uuid().toLowerCase(), taskId);
      return guardTask(taskId, 'delete', async () => {
        if (active?.taskId === taskId || starting?.taskId === taskId)
          throw new CollectionError('RESEARCH_BUSY');
        return options.store.delete(taskId,revision);
      });
    },
    async update(id: string, input: unknown,revision:number) {
      id = id.toLowerCase();
      return guardTask(id, 'update', async () => {
        const patch = parse(researchTaskPatch, input);
        if (
          (active?.taskId === id || starting?.taskId === id) &&
          Object.keys(patch).some((key) => key !== 'guidance')
        )
          throw new CollectionError('RESEARCH_BUSY');
        for (const id of patch.contextTables ?? []) {
          if (!options.tables) throw new CollectionError('TABLE_NOT_FOUND');
          await options.tables.get(id);
        }
        const save = () => options.store.update(id, patch,revision);
        return Object.hasOwn(patch, 'modelProfileId')
          ? await options.settings.guardProfileReference(
              patch.modelProfileId ?? null,
              save,
            )
          : await save();
      });
    },
    async save(input: unknown, id?: string,revision?:number) {
      id = id?.toLowerCase();
      return guardTask(id, 'save', async () => {
        const current = id ? await requireTask(id) : undefined;
        if(current && current.revision!==revision)
          throw new CollectionError('RESEARCH_REVISION_CONFLICT','调研任务已修改，请先核对最新内容。');
        const definition = parse(researchTaskInput, input);
        for (const id of definition.contextTables) {
          if (!options.tables) throw new CollectionError('TABLE_NOT_FOUND');
          await options.tables.get(id);
        }
        // Feedback can be saved during a pass; its current execution snapshot stays
        // intact. Other definition changes still wait until that pass finishes.
        if (
          current &&
          (active?.taskId === id || starting?.taskId === id) &&
          Object.entries(definition).some(
            ([key, value]) =>
              key !== 'guidance' &&
              !isDeepStrictEqual(
                value,
                current[key as keyof ResearchTaskInput],
              ),
          )
        )
          throw new CollectionError('RESEARCH_BUSY');
        try {
          definition.seedUrls = definition.seedUrls.map(researchUrl);
        } catch {
          throw new CollectionError('INVALID_ARGUMENT');
        }
        return options.settings.guardProfileReference(
          definition.modelProfileId,
          () => options.store.save(id, definition,revision),
        );
      });
    },
    async saveCandidate(taskId: string, input: unknown) {
      taskId = taskId.toLowerCase();
      const task = await requireTask(taskId);
      const fingerprint =
        active?.taskId === taskId
          ? active.taskFingerprint
          : researchTaskFingerprint(task);
      const entry = parse(candidateInput, input);
      try {
        researchUrl(entry.url);
      } catch {
        throw new CollectionError('INVALID_ARGUMENT');
      }
      if (entry.definition) publicDefinition(entry.definition);
      const candidate = await options.store.candidate(taskId, entry.url);
      const revisableSourceId =
        active?.taskId === taskId &&
        candidate?.sourceId &&
        candidate.status !== 'integrated' &&
        active.createdSourceIds.has(candidate.sourceId) &&
        (await options.sources.get(candidate.sourceId))?.enabled === false
          ? candidate.sourceId
          : undefined;
      if (revisableSourceId && !entry.existingSourceId)
        return options.store.saveCandidate(
          taskId,
          entry,
          undefined,
          revisableSourceId,
          fingerprint,
        );
      const inventory = await options.sources.list();
      const existing = entry.existingSourceId
        ? inventory.find((source) => source.id === entry.existingSourceId)
        : existingSource(inventory, entry);
      if (entry.existingSourceId) {
        if (!existing) throw new CollectionError('SOURCE_NOT_FOUND');
      }
      return options.store.saveCandidate(
        taskId,
        existing ? { ...entry, name: existing.name } : entry,
        existing?.id,
        undefined,
        fingerprint,
      );
    },
    async start(taskId: string, trigger: ResearchRun['trigger'] = 'manual') {
      taskId = taskId.toLowerCase();
      if (stopping || active || starting)
        throw new CollectionError('RESEARCH_BUSY');
      const preparation = (async () => {
        const taskLock = locks.acquire(`research:${taskId}`, 'run');
        try {
          const task = await requireTask(taskId);
          await requireModel(task.modelProfileId ?? undefined);
          if (stopping) throw new CollectionError('RESEARCH_BUSY');
          if (options.enabled?.() === false || (trigger==='scheduled' && options.scheduleEnabled?.()===false)) throw new CollectionError('APPLICATION_DISABLED');
          let record: ResearchRun;
          try {
            record = await options.store.start(taskId, trigger);
          } catch (error) {
            if (error instanceof CollectionError) throw error;
            throw new CollectionError(
              error &&
                typeof error === 'object' &&
                'code' in error &&
                error.code === '23505'
                ? 'RESEARCH_BUSY'
                : 'RESEARCH_STORE_FAILED',
            );
          }
          if (stopping) {
            record.status = 'interrupted';
            record.errorCode = 'RESEARCH_INTERRUPTED';
            record.finishedAt = new Date().toISOString();
            await options.store.progress(record);
            return { ...record };
          }
          const controller = new AbortController();
          const createdSourceIds = new Set<string>();
          const promise = execute(record, controller, createdSourceIds, task)
            .catch(async (error) => {
              record.status = controller.signal.aborted
                ? stopping
                  ? 'interrupted'
                  : 'partial'
                : 'failed';
              record.errorCode = controller.signal.aborted
                ? controller.signal.reason instanceof CollectionError
                  ? controller.signal.reason.code
                  : 'RESEARCH_CANCELLED'
                : codeOf(error);
              record.finishedAt = new Date().toISOString();
              await options.store.progress(record);
            })
            .finally(() => {
              active = undefined;
            });
          active = {
            taskId,
            runId: record.id,
            controller,
            promise,
            createdSourceIds,
            taskFingerprint: researchTaskFingerprint(task),
          };
          return { ...record };
        } finally {
          taskLock.release();
        }
      })();
      starting = { taskId, done: preparation };
      try {
        return await preparation;
      } finally {
        if (starting?.done === preparation) starting = undefined;
      }
    },
    async getRun(id: string) {
      id = id.toLowerCase();
      let run = await options.store.getRun(id);
      const owner = active;
      // Another connection can read the commit before its local acknowledgement.
      // Keep terminal reads behind the same owner that releases admission.
      if (run && run.status !== 'running' && owner?.runId === id) {
        await owner.promise;
        run = await options.store.getRun(id);
      }
      if (!run) throw new CollectionError('RESEARCH_RUN_NOT_FOUND');
      return run;
    },
    async cancel(id: string) {
      id = id.toLowerCase();
      const run = await options.store.getRun(id);
      if (!run) throw new CollectionError('RESEARCH_RUN_NOT_FOUND');
      const requested = active?.runId === id;
      if (requested) active!.controller.abort();
      return { runId: id, cancellationRequested: requested };
    },
    recover: () => options.store.recover(),
    tick(): Promise<void> {
      if (stopping || active || starting || ticking) return Promise.resolve();
      ticking = Promise.resolve()
        .then(async () => {
          if (stopping) return;
          const task = await options.store.nextDue();
          if (task && !stopping && options.enabled?.() !== false && options.scheduleEnabled?.() !== false) {
            try {
              await this.start(task.id, 'scheduled');
            } catch (error) {
              if (
                codeOf(error) !== 'APPLICATION_DISABLED' &&
                codeOf(error) !== 'RESEARCH_LLM_DISABLED' &&
                codeOf(error) !== 'RESEARCH_BUSY'
              )
                throw error;
            }
          }
        })
        .finally(() => {
          ticking = undefined;
        });
      return ticking;
    },
    async close() {
      stopping = true;
      for (const controller of drafts.keys())
        controller.abort(new CollectionError('RESEARCH_INTERRUPTED'));
      active?.controller.abort(new CollectionError('RESEARCH_INTERRUPTED'));
      try {
        await ticking?.catch(() => {});
        // Preparation may still be awaiting settings or committing a run. Drain
        // it before bootstrap closes storage; no new model work starts afterward.
        if (starting) await Promise.allSettled([starting.done]);
        if (active) {
          active.controller.abort(new CollectionError('RESEARCH_INTERRUPTED'));
          await active.promise;
        }
      } finally {
        await Promise.allSettled([...drafts.values()]);
      }
    },
  };
}
export type ResearchService = ReturnType<typeof createResearchService>;
