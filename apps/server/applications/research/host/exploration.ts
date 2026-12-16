import { usageScope } from '../../../src/ai/usage.ts';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { textPrefix } from '@omniweaver/runtime';
import type { SearchProvider } from './search.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import {
  candidateInput,
  channelReview,
  researchPageResult,
  researchPageKey,
  researchPlan,
  researchUrl,
  researchSearchInput,
  type ResearchSearchResult,
  type CandidateInput,
  type ResearchRun,
} from '../../../src/research/contracts.ts';
import type { LlmClient, LlmChatRequest } from '../../../src/ai/llm/client.ts';

const followup = researchPlan.shape.searches.unwrap().element;
const judgment = z.object({
  url: z.string().url(),
  name: z.string().min(1).max(200),
  kind: z.enum(['channel', 'article', 'hub']),
  verdict: z.enum(['accept', 'reject', 'uncertain', 'blocked']),
  reason: z.string().min(1).max(2000),
  updateMechanism: z.string().min(12).max(1200).optional(),
  quotes: z
    .array(
      z.object({
        pageUrl: z.string().url(),
        text: z.string().min(12).max(1200),
      }),
    )
    .max(4),
  samples: z
    .array(
      z.object({
        url: z.string().url(),
        title: z.string().min(1).max(300),
      }),
    )
    .max(5),
});
const assessment = z.object({
  decisions: z.array(judgment).max(12),
  reads: z.array(followup).max(8),
  gaps: z.array(z.string().max(600)).max(8),
  complete: z.boolean(),
  queries: z.array(researchSearchInput).max(6).default([]),
  contextReads: z
    .array(
      z.object({
        tool: z.enum(['items_list', 'table_rows_list']),
        arguments: z.record(z.string(), z.unknown()),
      }),
    )
    .max(2)
    .default([]),
});
type Page = NonNullable<ResearchRun['details']['pages']>[number];
const coverage = z.object({
  complete: z.boolean(),
  reason: z.string().min(1).max(800),
  gaps: z.array(z.string().min(1).max(600)).max(8),
  nextRoutes: z.array(followup).max(6),
  nextQueries: z.array(researchSearchInput).max(6).default([]),
  priority: z.array(z.string().url()).max(20).default([]),
});
type Visit = {
  url: string;
  purpose: string;
  outcome: 'read' | 'failed';
  errorCode?: string;
  retryAt?: string;
  request?: Record<string, unknown>;
  responseUrl?: string;
};
export type Exploration = {
  version: 1;
  pass?: 'initial' | 'incremental';
  searchLimit?: number;
  visits: Visit[];
  frontier: z.output<typeof researchPlan>['searches'];
  accepted: string[];
  rejected: string[];
  gaps: string[];
  assessments: number;
  modelCalls: number;
  pendingQueries?: z.output<typeof researchSearchInput>[];
  queries?: Array<{
    input: z.output<typeof researchSearchInput>;
    errorCode?: string;
  }>;
  complete?: boolean;
  coverage?: { complete: boolean; reason: string; checkedAt: string };
  priority?: string[];
  deferred?: Array<{
    url: string;
    at: string;
    retryAt: string;
    errorCode: string;
  }>;
};
type Input = {
  pass?: 'initial' | 'incremental';
  objective: string;
  guidance: string;
  seeds: string[];
  inventory: Array<{ id: string; name: string; url: string }>;
  searchProvider?: SearchProvider | null;
  searchLimit?: number;
  search?: (
    input: z.output<typeof researchSearchInput>,
    signal: AbortSignal,
  ) => Promise<ResearchSearchResult>;
  memory: unknown;
  run: ResearchRun;
  llm: LlmClient;
  model: Omit<LlmChatRequest, 'messages'>;
  planPrompt: string;
  assessmentPrompt: string;
  reviewPrompt: string;
  progressPrompt: string;
  signal: AbortSignal;
  deadline: number;
  read: (
    input: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>;
  save: (input: CandidateInput) => Promise<void>;
  progress: () => Promise<void>;
  previous?: Exploration;
  resume?: boolean;
  contextTools?: unknown;
  contextEvidence?: () => unknown;
  readContext?: (
    name: 'items_list' | 'table_rows_list',
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  rateLimitedOrigins?: Set<string>;
  recall?: (query: string) => Promise<
    Array<{
      url: string;
      name: string;
      checkedAt: string;
      samples: unknown;
      evidence: unknown;
    }>
  >;
};

const compact = (value: string) => value.replace(/\s+/g, ' ').trim();
function safeUrl(value: string) {
  try {
    return researchUrl(value);
  } catch {
    return undefined;
  }
}
const routeKey = (route: Record<string, unknown>) =>
  researchPageKey({
    ...route,
    url:
      typeof route.url === 'string'
        ? (safeUrl(route.url) ?? route.url)
        : route.url,
    transport:
      route.format === 'text' ? undefined : (route.transport ?? 'auto'),
  });

export function groundChannel(
  decision: z.output<typeof judgment>,
  pages: Page[],
): CandidateInput | undefined {
  const url = safeUrl(decision.url);
  const page = pages.findLast((item) => safeUrl(item.url) === url);
  if (!url || !page || decision.kind !== 'channel') return;
  const evidence = decision.quotes.flatMap((quote) => {
    const original = pages.findLast(
      (item) => safeUrl(item.url) === safeUrl(quote.pageUrl),
    );
    return original && compact(original.text).includes(compact(quote.text))
      ? [{ url: original.url, observation: quote.text }]
      : [];
  });
  const channelEvidence = evidence.some((quote) => safeUrl(quote.url) === url);
  if (!channelEvidence) return;
  const links = new Map(
    page.links.map((link) => [safeUrl(link.href), link.text]),
  );
  const samples = decision.samples.filter((sample) => {
    const label = links.get(safeUrl(sample.url));
    return (
      label &&
      compact(label).toLowerCase().includes(compact(sample.title).toLowerCase())
    );
  });
  const mechanism =
    decision.updateMechanism &&
    compact(page.text).includes(compact(decision.updateMechanism))
      ? decision.updateMechanism
      : undefined;
  const sampleCount = new Set(samples.map((sample) => safeUrl(sample.url)))
    .size;
  if (
    decision.verdict === 'accept' &&
    (sampleCount === 0 || (sampleCount < 2 && !mechanism))
  )
    return;
  return candidateInput.parse({
    url,
    name: decision.name,
    discoveredFrom: page.purpose,
    reason: decision.reason,
    evidence,
    status:
      decision.verdict === 'blocked'
        ? 'needs_user'
        : decision.verdict === 'reject'
          ? 'rejected'
          : 'pending',
    assessment: {
      verdict:
        decision.verdict === 'accept'
          ? 'unresolved'
          : decision.verdict === 'reject'
            ? 'unsuitable'
            : 'unresolved',
      samples,
      ...(mechanism && { updateMechanism: mechanism }),
      checkedAt: new Date().toISOString(),
    },
  });
}

/** Quotes establish provenance; the reviewer supplies task-specific judgments. */
export function groundChannelReview(
  candidate: CandidateInput,
  review: z.output<typeof channelReview>,
  pages: Page[],
  sampleUrls: string[],
): CandidateInput {
  const grounded = (item: { url: string; quote: string }) =>
    pages.some(
      (page) =>
        safeUrl(page.url) === safeUrl(item.url) &&
        compact(page.title + '\n' + page.text).includes(compact(item.quote)),
    );
  const valid =
    sampleUrls.length > 0 &&
    sampleUrls.every((url) =>
      review.samples.some(
        (sample) => safeUrl(sample.url) === safeUrl(url) && grounded(sample),
      ),
    ) &&
    review.samples.every(grounded) &&
    review.checks.every((check) => check.evidence.every(grounded));
  const checked = valid
    ? review
    : {
        ...review,
        verdict: 'unknown' as const,
        reason: '原文证据不足或引用未能核实。' + review.reason,
      };
  return candidateInput.parse({
    ...candidate,
    status: checked.verdict === 'fail' ? 'rejected' : 'pending',
    reason: checked.reason,
    evidence: [
      ...candidate.evidence,
      ...review.samples.filter(grounded).map((sample) => ({
        url: sample.url,
        observation: sample.quote,
      })),
    ].slice(0, 10),
    assessment: {
      ...candidate.assessment,
      verdict:
        checked.verdict === 'pass'
          ? 'qualified'
          : checked.verdict === 'fail'
            ? 'unsuitable'
            : 'unresolved',
      review: checked,
      checkedAt: new Date().toISOString(),
    },
  });
}

export function equivalentLanguageChannel(
  candidate: Pick<CandidateInput, 'url' | 'assessment'>,
  previous: Pick<CandidateInput, 'url' | 'assessment'>,
) {
  const url = new URL(candidate.url);
  const other = new URL(previous.url);
  const localePath = (value: URL) =>
    value.pathname.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/)/i, '');
  if (
    url.origin !== other.origin ||
    url.pathname === other.pathname ||
    localePath(url) !== localePath(other)
  )
    return false;
  const titles = new Set(
    previous.assessment?.samples.map(({ title }) =>
      compact(title).toLowerCase(),
    ),
  );
  return (
    (candidate.assessment?.samples.filter(
      ({ title }) =>
        title.length >= 20 && titles.has(compact(title).toLowerCase()),
    ).length ?? 0) >= 2
  );
}

/** Independent reads share a deadline, but no model transcript or mutable page session. */
export async function exploreChannels(input: Input) {
  const state: Exploration =
    input.resume && input.previous
      ? structuredClone(input.previous)
      : {
          version: 1,
          visits: [],
          frontier: [],
          accepted: [],
          rejected: [],
          gaps: [],
          assessments: 0,
          modelCalls: 0,
          deferred: input.previous?.deferred?.filter(
            (item) => Date.parse(item.retryAt) > Date.now(),
          ),
        };
  input.run.details.exploration = state;
  const pages = (input.run.details.pages ??= []);
  const observed = new Map<string, Page>();
  const inFlightPages = new Map<string, Promise<Page | undefined>>();
  for (const visit of state.visits) {
    const page = pages.findLast(
      (page) => safeUrl(page.url) === safeUrl(visit.responseUrl ?? visit.url),
    );
    if (visit.outcome === 'read' && page)
      observed.set(routeKey(visit.request ?? { url: visit.url }), page);
  }
  const seen = new Set<string>(
    input.resume
      ? state.visits
          .filter(({ outcome }) => outcome === 'read')
          .map((visit) => routeKey(visit.request ?? { url: visit.url }))
      : [],
  );
  const limited = input.rateLimitedOrigins ?? new Set<string>();
  function interruption() {
    return new CollectionError(
      input.signal.reason instanceof CollectionError
        ? input.signal.reason.code
        : 'RESEARCH_CANCELLED',
    );
  }
  function throwIfInterrupted() {
    if (input.signal.aborted) throw interruption();
  }
  for (const visit of input.previous?.visits ?? [])
    if (
      visit.errorCode === 'HTTP_STATUS_429' &&
      visit.retryAt &&
      Date.parse(visit.retryAt) > Date.now()
    )
      limited.add(new URL(visit.url).origin);
  let saveChain = Promise.resolve();
  let checkpointChain = Promise.resolve();
  const reviewing = new Set<string>();
  const contextReads = new Set<string>();
  const contextResults: unknown[] = [];
  const reviews = new Map<string, Promise<z.output<typeof channelReview>>>();
  state.pendingQueries ??= [];
  state.queries ??= [];
  const searches = (input.run.details.searches ??= []);
  function queueSearchLeads(result: ResearchSearchResult) {
    const leads = [
      ...new Set(
        result.links.flatMap((link) => {
          const url = safeUrl(link);
          return url ? [url] : [];
        }),
      ),
    ];
    const origins = new Set<string>();
    const first: string[] = [],
      rest: string[] = [];
    for (const url of leads) {
      const origin = new URL(url).origin;
      if (origins.has(origin)) rest.push(url);
      else {
        origins.add(origin);
        first.push(url);
      }
    }
    // This schedules bounded public reads, not source admission or relevance.
    // Keep native evidence and every other link in the saved search result.
    for (const url of [...first, ...rest].slice(0, 24)) {
      const route = { url, query: result.query, purpose: result.purpose };
      if (
        !seen.has(routeKey(route)) &&
        !limited.has(new URL(url).origin) &&
        !state.frontier.some((item) => routeKey(item) === routeKey(route))
      )
        state.frontier.push(route);
    }
  }
  function searchEvidence(results: typeof searches) {
    return results.map((result) => ({
      ...result,
      content: result.content.map((part) => ({
        ...part,
        text: textPrefix(part.text, 4000),
      })),
      structuredContent:
        JSON.stringify(result.structuredContent ?? null).length <= 4000
          ? result.structuredContent
          : undefined,
      inputExcerpt: true,
    }));
  }
  const searchLimit = input.searchLimit ?? 6;
  state.pass =
    input.pass ?? (input.previous?.accepted.length ? 'incremental' : 'initial');
  state.searchLimit = searchLimit;
  let searchTool =
    input.search && searchLimit > 0 ? input.searchProvider : null;
  let searchUnavailable = false;
  let searchFailures = 0;
  function enqueueQueries(queries: z.output<typeof researchSearchInput>[]) {
    for (const query of queries) {
      if (
        !searchTool ||
        searchUnavailable ||
        state.queries!.length + state.pendingQueries!.length >= searchLimit
      )
        break;
      if (
        state.queries!.some((q) =>
          isDeepStrictEqual(q.input.arguments, query.arguments),
        ) ||
        state.pendingQueries!.some((q) =>
          isDeepStrictEqual(q.arguments, query.arguments),
        )
      )
        continue;
      state.pendingQueries!.push(query);
    }
  }
  const progress = () => {
    saveChain = saveChain.then(input.progress);
    return saveChain;
  };
  async function search(query: z.output<typeof researchSearchInput>) {
    if (searchUnavailable) return;
    const step: ResearchRun['details']['steps'][number] = {
      tool: 'research_search',
      target: query.query,
      at: new Date().toISOString(),
    };
    const observation: NonNullable<Exploration['queries']>[number] = {
      input: query,
    };
    state.queries!.push(observation);
    input.run.details.steps.push(step);
    input.run.toolCalls++;
    await progress();
    const started = Date.now();
    try {
      if (!input.search || !searchTool)
        throw new CollectionError('RESEARCH_SEARCH_UNAVAILABLE');
      const signal = AbortSignal.any([
        input.signal,
        AbortSignal.timeout(
          Math.max(1, Math.min(45000, input.deadline - Date.now())),
        ),
      ]);
      const result = await input.search(query, signal);
      searches.push({ ...result, at: step.at! });
      queueSearchLeads(result);
      searchFailures = 0;
      step.resultCount = result.links.length;
    } catch (error) {
      if (input.signal.aborted) {
        const stopped = interruption();
        step.errorCode = stopped.code;
        observation.errorCode = stopped.code;
        throw stopped;
      }
      step.errorCode =
        error instanceof Error && 'code' in error
          ? String(error.code)
          : 'RESEARCH_SEARCH_FAILED';
      observation.errorCode = step.errorCode;
      if (step.errorCode !== 'RESEARCH_SEARCH_ARGUMENT_INVALID')
        searchFailures++;
      if (
        [
          'HTTP_STATUS_429',
          'HTTP_STATUS_401',
          'HTTP_STATUS_403',
          'RESEARCH_SEARCH_RATE_LIMITED',
          'RESEARCH_SEARCH_TOOL_INVALID',
          'RESEARCH_SEARCH_UNAVAILABLE',
          'TASK_MCP_NOT_FOUND',
          'TASK_MCP_CREDENTIAL_UNAVAILABLE',
          'NETWORK_DENIED',
          'NETWORK_REDIRECT_DENIED',
        ].includes(step.errorCode) ||
        searchFailures >= 2
      ) {
        searchUnavailable = true;
        searchTool = null;
        state.pendingQueries!.length = 0;
      }
      state.gaps.push('Structured search: ' + step.errorCode);
    } finally {
      step.durationMs = Date.now() - started;
      await progress();
    }
  }
  async function checkpoint(candidate: CandidateInput) {
    checkpointChain = checkpointChain.then(async () => {
      const equivalent = input.run.details.findings?.find(
        (finding) =>
          finding.url !== candidate.url &&
          finding.assessment?.verdict === 'qualified' &&
          equivalentLanguageChannel(candidate, finding),
      );
      if (equivalent && candidate.assessment)
        candidate.assessment.equivalentTo =
          equivalent.assessment?.equivalentTo ?? equivalent.url;
      await input.save(candidate);
      if (
        candidate.assessment?.verdict === 'qualified' &&
        !candidate.assessment.equivalentTo
      )
        state.accepted.push(candidate.url);
      else
        state.accepted = state.accepted.filter((url) => url !== candidate.url);
      if (candidate.status === 'rejected') state.rejected.push(candidate.url);
      state.accepted = [...new Set(state.accepted)];
      state.rejected = [...new Set(state.rejected)];
      await progress();
    });
    await checkpointChain;
  }
  async function model<T>(
    prompt: string,
    data: unknown,
    schema: z.ZodType<T>,
    timeoutMs = 65_000,
    stage = 'research_assessment',
  ) {
    throwIfInterrupted();
    const remaining = input.deadline - Date.now();
    if (remaining < 1200) throw new CollectionError('RESEARCH_TIMEOUT');
    // timeoutMs may bound each transport attempt. This signal bounds the
    // entire stage, including provider retries, inside the run deadline.
    const stageDeadline = AbortSignal.timeout(
      Math.max(1, Math.min(remaining, timeoutMs)),
    );
    const started = Date.now();
    const step = {
      tool: stage,
      at: new Date().toISOString(),
      durationMs: 0,
      errorCode: undefined as string | undefined,
      target: undefined as string | undefined,
      invalidFields: undefined as
        Array<{ path: string; message: string }> | undefined,
    };
    input.run.details.steps.push(step);
    state.modelCalls++;
    await progress();
    try {
      const response = await input.llm.chat({
        ...input.model,
        ...usageScope(input.model, {
          module: 'research',
          phase: stage,
          operationId: input.run.id,
          taskId: input.run.taskId,
          runId: input.run.id,
          trigger: input.run.trigger,
        }),
        sessionId: input.run.id,
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: JSON.stringify(data) },
        ],
        maxTokens: 12000,
        tools: [
          {
            type: 'function',
            function: {
              name: 'record_research_result',
              description:
                'Return the completed structured result for this investigation stage.',
              parameters: z.toJSONSchema(schema, { target: 'draft-7' }),
            },
          },
        ],
        toolChoice: 'required',
        timeoutMs: Math.max(1, Math.min(remaining, timeoutMs)),
        signal: AbortSignal.any([input.signal, stageDeadline]),
        onRetry: async ({ code, transportCode }) => {
          input.run.usageEstimated = true;
          input.run.details.steps.push({
            tool: 'model_retry',
            errorCode: code,
            target: transportCode,
            at: new Date().toISOString(),
          });
          await progress();
        },
      });
      const usage = response.usage;
      input.run.usageEstimated ||= !usage?.inputTokens;
      input.run.tokens +=
        usage?.inputTokens != null && usage?.outputTokens != null
          ? usage.inputTokens + usage.outputTokens
          : Math.ceil(
              (JSON.stringify(data).length +
                prompt.length +
                response.content.length) /
                2,
            );
      const content =
        response.toolCalls?.find(
          (call) => call.function.name === 'record_research_result',
        )?.function.arguments ?? response.content;
      try {
        const payload: unknown = JSON.parse(
          content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''),
        );
        try {
          return schema.parse(payload);
        } catch (error) {
          // A failed plan format does not make its independently valid public
          // routes unsafe. Retain only strictly typed entries, never move a
          // malformed tool request into another slot or execute reply text.
          if (
            stage === 'research_plan' &&
            payload &&
            typeof payload === 'object'
          ) {
            const proposed = payload as Record<string, unknown>;
            const searches = (
              Array.isArray(proposed.searches) ? proposed.searches : []
            ).flatMap((item) => {
              const route = followup.safeParse(item);
              return route.success ? [route.data] : [];
            });
            const queries = (
              Array.isArray(proposed.queries) ? proposed.queries : []
            ).flatMap((item) => {
              const query = researchSearchInput.safeParse(item);
              return query.success ? [query.data] : [];
            });
            if (searches.length || queries.length)
              partialPlans.push({
                question: textPrefix(input.objective, 1200),
                searches: searches.slice(0, 12),
                queries: queries.slice(0, 12),
              });
          }
          throw error;
        }
      } catch (error) {
        step.target =
          response.finishReason === 'length'
            ? 'OUTPUT_LIMIT'
            : content.trim()
              ? 'INVALID_RESPONSE'
              : 'EMPTY_RESPONSE';
        throw error;
      }
    } catch (error) {
      input.run.usageEstimated = true;
      if (input.signal.aborted) {
        const stopped = interruption();
        step.errorCode = stopped.code;
        throw stopped;
      }
      if (stageDeadline.aborted) {
        step.errorCode = 'LLM_TIMEOUT';
        throw new CollectionError('LLM_TIMEOUT');
      }
      if (error instanceof z.ZodError)
        step.invalidFields = error.issues.slice(0, 12).map((issue) => ({
          path: issue.path.join('.'),
          message: 'Structured result field: ' + issue.code,
        }));
      step.errorCode =
        error instanceof z.ZodError || error instanceof SyntaxError
          ? 'RESEARCH_OUTPUT_INVALID'
          : error instanceof Error && 'code' in error
            ? String(error.code)
            : 'RESEARCH_MODEL_FAILED';
      throw error;
    } finally {
      step.durationMs = Date.now() - started;
      await progress();
    }
  }
  async function assess(data: Record<string, unknown>) {
    const until = Math.min(input.deadline, Date.now() + 65_000);
    try {
      return await model(
        input.assessmentPrompt,
        data,
        assessment,
        until - Date.now(),
      );
    } catch (error) {
      throwIfInterrupted();
      if (
        !(error instanceof z.ZodError || error instanceof SyntaxError) ||
        until - Date.now() < 15_000
      )
        throw error;
      return model(
        input.assessmentPrompt,
        {
          ...data,
          formatCorrection: {
            code: 'RESEARCH_OUTPUT_INVALID',
            fields: input.run.details.steps.findLast(
              (s) => s.tool === 'research_assessment',
            )?.invalidFields,
          },
        },
        assessment,
        until - Date.now(),
      );
    }
  }
  async function read(
    route: z.output<typeof followup>,
    publication = false,
  ): Promise<Page | undefined> {
    const key = routeKey(route);
    const pending = inFlightPages.get(key);
    if (pending) return pending;
    const request = readPage(route, publication);
    inFlightPages.set(key, request);
    try {
      return await request;
    } finally {
      inFlightPages.delete(key);
    }
  }
  async function readPage(
    route: z.output<typeof followup>,
    publication = false,
  ): Promise<Page | undefined> {
    const url = safeUrl(route.url);
    if (!url) return;
    const key = routeKey({ ...route, url });
    const { query: _query, ...request } = route;
    const args = { ...request, url, useProxy: route.useProxy ?? false };
    const deferred = state.deferred?.find(
      (item) =>
        safeUrl(item.url) === url && Date.parse(item.retryAt) > Date.now(),
    );
    if (deferred) {
      input.run.details.steps.push({
        tool: 'research_route_deferred',
        target: url,
        errorCode: deferred.errorCode,
        reused: true,
        at: new Date().toISOString(),
      });
      await progress();
      return;
    }
    if (limited.has(new URL(url).origin)) {
      if (!state.visits.some((visit) => visit.url === url))
        state.visits.push({
          url,
          purpose: route.purpose,
          outcome: 'failed',
          errorCode: 'HTTP_STATUS_429',
          retryAt:
            input.run.details.rateLimits?.find(
              (item) => item.origin === new URL(url).origin,
            )?.retryAt ?? new Date(Date.now() + 3_600_000).toISOString(),
        });
      input.run.details.steps.push({
        tool: 'research_route_deferred',
        target: url,
        errorCode: 'RESEARCH_RATE_LIMITED',
        reused: true,
        at: new Date().toISOString(),
      });
      await progress();
      return;
    }
    if (publication) {
      const responseUrl = state.visits.findLast(
        (visit) => visit.url === url && visit.outcome === 'read',
      )?.responseUrl;
      const page = pages.findLast(
        (page) => safeUrl(page.url) === safeUrl(responseUrl ?? url),
      );
      if (page) return page;
    }
    if (seen.has(key)) return observed.get(key);
    if (Date.now() >= input.deadline - 1000) return;
    const previous = input.previous?.visits.findLast(
      (visit) =>
        visit.url === url &&
        routeKey(visit.request ?? { url: visit.url }) === key,
    );
    if (previous?.retryAt && Date.parse(previous.retryAt) > Date.now()) {
      if (!state.visits.some((visit) => visit.url === url))
        state.visits.push(previous);
      input.run.details.steps.push({
        tool: 'research_route_deferred',
        target: url,
        errorCode: previous.errorCode,
        reused: true,
        at: new Date().toISOString(),
      });
      await progress();
      return;
    }
    seen.add(key);
    const step = {
      tool: 'research_open_page',
      target: url,
      at: new Date().toISOString(),
      durationMs: 0,
      errorCode: undefined as string | undefined,
      resultCount: 0,
    };
    input.run.details.steps.push(step);
    input.run.toolCalls++;
    await progress();
    const controller = new AbortController();
    const timeout = Math.max(1, Math.min(18_000, input.deadline - Date.now()));
    const timer = setTimeout(
      () => controller.abort(new CollectionError('HTTP_TIMEOUT')),
      timeout,
    );
    const signal = AbortSignal.any([input.signal, controller.signal]);
    let cancel: () => void = () => {};
    const stopped = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    const started = Date.now();
    try {
      signal.throwIfAborted();
      let raw: z.output<typeof researchPageResult>;
      try {
        raw = researchPageResult.parse(
          await Promise.race([
            input.read(
              route.format === 'text' || route.transport
                ? args
                : { ...args, transport: 'http' },
              signal,
            ),
            stopped,
          ]),
        );
      } catch (error) {
        if (
          signal.aborted ||
          route.transport ||
          route.format === 'text' ||
          (error instanceof Error &&
            'code' in error &&
            [
              'HTTP_STATUS_429',
              'NETWORK_DENIED',
              'NETWORK_REDIRECT_DENIED',
            ].includes(String(error.code)))
        )
          throw error;
        raw = researchPageResult.parse(
          await Promise.race([
            input.read(
              { ...args, ...(route.provider && { provider: route.provider }) },
              signal,
            ),
            stopped,
          ]),
        );
      }
      if (
        raw.via !== 'browser' &&
        !route.transport &&
        route.format !== 'text' &&
        (!raw.text.trim() || (!publication && raw.links.length < 2))
      ) {
        raw = researchPageResult.parse(
          await Promise.race([
            input.read(
              { ...args, ...(route.provider && { provider: route.provider }) },
              signal,
            ),
            stopped,
          ]),
        );
      }
      if (
        raw.requests?.some(
          (request) =>
            request.status === 429 && safeUrl(request.url) === safeUrl(raw.url),
        )
      ) {
        limited.add(new URL(raw.url).origin);
        throw new CollectionError('HTTP_STATUS_429');
      }
      const page = { ...raw, purpose: route.purpose, at: step.at };
      pages.push(page);
      observed.set(key, page);
      step.resultCount = raw.links.length;
      state.visits.push({
        url,
        purpose: route.purpose,
        outcome: 'read',
        request: args,
        responseUrl: raw.url,
      });
      return page;
    } catch (error) {
      if (input.signal.aborted) {
        const stopped = interruption();
        step.errorCode = stopped.code;
        throw stopped;
      }
      step.errorCode =
        error instanceof Error && 'code' in error
          ? String(error.code)
          : 'HTTP_FAILED';
      if (step.errorCode === 'HTTP_STATUS_429')
        limited.add(new URL(url).origin);
      state.visits.push({
        url,
        purpose: route.purpose,
        outcome: 'failed',
        errorCode: step.errorCode,
        request: args,
        retryAt: new Date(
          Date.now() +
            (step.errorCode === 'HTTP_STATUS_429' ? 3_600_000 : 900_000),
        ).toISOString(),
      });
    } finally {
      signal.removeEventListener('abort', cancel);
      clearTimeout(timer);
      step.durationMs = Date.now() - started;
      await progress();
    }
  }
  async function reviewCandidate(candidate: CandidateInput) {
    const requested = candidate.assessment!.samples.slice(0, 2);
    const samplePages = (
      await Promise.all(
        requested.map((sample) =>
          read(
            {
              url: sample.url,
              query: sample.title,
              purpose: '核实代表性原文：' + textPrefix(sample.title, 200),
            },
            true,
          ),
        ),
      )
    ).filter((page): page is Page => Boolean(page));
    if (
      samplePages.length !== requested.length ||
      new Set(samplePages.map((page) => safeUrl(page.url))).size !==
        requested.length
    ) {
      state.gaps.push(candidate.name + '：代表性原文仍未全部核实');
      return candidate;
    }
    const channel = pages.findLast(
      (page) => safeUrl(page.url) === safeUrl(candidate!.url),
    )!;
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          candidate.url,
          channel.text,
          samplePages.map(({ url, text }) => ({ url, text })),
        ]),
      )
      .digest('hex');
    if (!reviews.has(key))
      reviews.set(
        key,
        (async () => {
          const reviewDeadline = Math.min(input.deadline, Date.now() + 90_000);
          const review = (correction?: { code: string; fields?: unknown }) =>
            model(
              input.reviewPrompt,
              {
                asOf: new Date().toISOString(),
                objective: input.objective,
                guidance: input.guidance,
                proposal: candidate,
                contextEvidence: input.contextEvidence?.(),
                existingChannelNames: input.inventory.map(({ name }) => name),
                existing: input.inventory
                  .filter((item) => {
                    const url = safeUrl(item.url);
                    if (!url) return false;
                    const host = new URL(url).hostname.replace(/^www\./, '');
                    const publisher = new URL(candidate.url).hostname.replace(
                      /^www\./,
                      '',
                    );
                    return (
                      host === publisher ||
                      host.endsWith('.' + publisher) ||
                      publisher.endsWith('.' + host)
                    );
                  })
                  .map(({ name, url }) => [name, url]),
                alreadySelected: input.run.details.findings
                  ?.filter(
                    (finding) => finding.assessment?.verdict === 'qualified',
                  )
                  .map(({ url, name, reason }) => ({ url, name, reason })),
                requestedSamples: samplePages.map(({ url }) => url),
                ...(correction && { formatCorrection: correction }),
                evidence: [channel, ...samplePages].map(
                  ({ url, title, text }) => ({
                    url,
                    title,
                    text: textPrefix(text, 14000),
                  }),
                ),
              },
              channelReview,
              Math.max(1, reviewDeadline - Date.now()),
              'research_channel_review',
            );
          try {
            return await review();
          } catch (error) {
            throwIfInterrupted();
            const code =
              error instanceof z.ZodError || error instanceof SyntaxError
                ? 'RESEARCH_OUTPUT_INVALID'
                : error instanceof Error && 'code' in error
                  ? String(error.code)
                  : '';
            if (
              ![
                'LLM_TIMEOUT',
                'LLM_NETWORK_FAILED',
                'LLM_INVALID_RESPONSE',
                'RESEARCH_OUTPUT_INVALID',
              ].includes(code) ||
              reviewDeadline - Date.now() < 30_000
            )
              throw error;
            return review({
              code,
              fields: input.run.details.steps.findLast(
                (step) => step.tool === 'research_channel_review',
              )?.invalidFields,
            });
          }
        })(),
      );
    const review = await reviews.get(key)!;
    return groundChannelReview(
      candidate,
      review,
      pages,
      samplePages.map(({ url }) => url),
    );
  }
  const facts = {
    pass: state.pass,
    searchTool,
    remainingSearches: searchLimit - state.queries.length,
    asOf: new Date().toISOString(),
    objective: input.objective,
    guidance: input.guidance,
    existingChannelNames: input.inventory.map(({ name }) => name),
    existingChannels: input.inventory
      .slice(0, 30)
      .map(({ name, url }) => ({ name, url })),
    memory: input.memory,
    previous: input.previous && {
      ...input.previous,
      visits: input.previous.visits
        .slice(-16)
        .map(
          ({
            url,
            purpose,
            outcome,
            errorCode,
            retryAt,
            responseUrl,
            request,
          }) => {
            const { url: _url, purpose: _purpose, ...options } = request ?? {};
            return {
              url,
              purpose: textPrefix(purpose, 200),
              outcome,
              errorCode,
              retryAt,
              responseUrl,
              request: options,
            };
          },
        ),
      frontier: input.previous.frontier
        .slice(0, 12)
        .map((route) => ({ ...route, purpose: textPrefix(route.purpose, 200) })),
      gaps: input.previous.gaps.slice(-12).map((gap) => textPrefix(gap, 300)),
      deferred: input.previous.deferred?.slice(-20),
      queries: input.previous.queries
        ?.slice(-6)
        .map(({ input: { query, purpose }, errorCode }) => ({
          query,
          purpose: textPrefix(purpose, 200),
          errorCode,
        })),
    },
    seeds: input.seeds,
  };
  const partialPlans: z.output<typeof researchPlan>[] = [];
  async function planRoutes() {
    if (input.resume && (state.frontier.length || state.pendingQueries!.length))
      return {
        question: input.objective,
        searches: state.frontier.slice(0, 6),
        queries: state.pendingQueries!.slice(0, 6),
      };
    const timeout = Math.min(
      90_000,
      Math.max(20_000, Math.floor((input.deadline - Date.now()) / 3)),
    );
    try {
      return await model(
        input.planPrompt,
        facts,
        researchPlan,
        timeout,
        'research_plan',
      );
    } catch (error) {
      throwIfInterrupted();
      const retryable =
        error instanceof z.ZodError ||
        error instanceof SyntaxError ||
        (error instanceof Error &&
          'code' in error &&
          [
            'LLM_TIMEOUT',
            'LLM_NETWORK_FAILED',
            'LLM_INVALID_RESPONSE',
          ].includes(String(error.code)));
      if (!retryable || input.deadline - Date.now() < 60_000) throw error;
      input.run.details.steps.push({
        tool: 'research_plan_retry',
        at: new Date().toISOString(),
      });
      await progress();
      try {
        return await model(
          input.planPrompt,
          {
            ...facts,
            ...((error instanceof z.ZodError ||
              error instanceof SyntaxError) && {
              formatCorrection: {
                code: 'RESEARCH_OUTPUT_INVALID',
                problem:
                  error instanceof SyntaxError
                    ? 'invalid_json'
                    : 'invalid_plan_fields',
                expected: {
                  searches:
                    'Public page routes: query, url, purpose. Do not put arguments here.',
                  queries:
                    'Structured search tool requests: query, purpose, arguments. Do not put url here.',
                },
                response:
                  'Call record_research_result with one valid JSON object, not explanatory text or a code fence.',
              },
            }),
            ...(error instanceof z.ZodError && {
              previousOutputIssues: error.issues.slice(0, 12).map((issue) => ({
                path: issue.path.join('.'),
                code: issue.code,
              })),
            }),
          },
          researchPlan,
          timeout,
          'research_plan',
        );
      } catch (retryError) {
        throwIfInterrupted();
        if (
          !(
            retryError instanceof z.ZodError ||
            retryError instanceof SyntaxError
          ) ||
          !partialPlans.length
        )
          throw retryError;
        const searches = [
          ...new Map(
            partialPlans
              .flatMap((p) => p.searches)
              .map((route) => [routeKey(route), route]),
          ).values(),
        ].slice(0, 12);
        const queries = [
          ...new Map(
            partialPlans
              .flatMap((p) => p.queries ?? [])
              .map((query) => [JSON.stringify(query.arguments), query]),
          ).values(),
        ].slice(0, 12);
        const retained = researchPlan.parse({
          question: textPrefix(input.objective, 1200),
          searches,
          queries,
        });
        input.run.details.steps.push({
          tool: 'research_plan_partial',
          at: new Date().toISOString(),
          resultCount: searches.length + queries.length,
        });
        await progress();
        return retained;
      }
    }
  }
  const plan = await planRoutes();
  input.run.details.plan ??= plan;
  const knownChannels = input.recall
    ? await input.recall(textPrefix(input.objective, 600))
    : [];
  if (!input.resume) {
    enqueueQueries(plan.queries ?? []);
    const leads = [...new Set(input.seeds)].map((url) => ({
      url,
      query: 'Saved channel lead',
      purpose:
        'Reassess a saved or user-supplied channel lead against the current objective',
    }));
    state.frontier = [
      ...new Map(
        [
          ...leads.slice(0, 3),
          ...plan.searches.slice(0, 3),
          ...leads.slice(3),
          ...plan.searches.slice(3),
        ].map((route) => [routeKey(route), route]),
      ).values(),
    ];
  }
  // Preserve unfinished work ahead of fresh broad searches. Guidance changes
  // drop this memory in the owning service.
  if (!input.resume && input.previous?.frontier.length) {
    const combined = [
      ...state.frontier.filter((route) => input.seeds.includes(route.url)),
      ...input.previous.frontier.slice(0, 3),
      ...state.frontier.slice(0, 3),
      ...input.previous.frontier.slice(3),
      ...state.frontier.slice(3),
    ];
    state.frontier = [
      ...new Map(combined.map((route) => [routeKey(route), route])).values(),
    ];
  }
  input.run.details.phase = 'searching';
  await progress();
  let failure: string | undefined;
  let contextChanged = false;
  while (Date.now() < input.deadline - 5000) {
    const contextOnly = contextChanged;
    contextChanged = false;
    const queryBatch = state.pendingQueries.splice(
      0,
      state.frontier.length && searches.length > 0
        ? 0
        : Math.min(2, Math.max(0, searchLimit - state.queries.length)),
    );
    const batch = state.frontier.splice(0, 6 - queryBatch.length);
    if (!batch.length && !queryBatch.length && !contextOnly) break;
    const visitsBefore = state.visits.length;
    const pageOffset = pages.length;
    const searchOffset = searches.length;
    let nextRoute = 0;
    await Promise.all([
      ...batch.slice(0, 4).map(async () => {
        while (nextRoute < batch.length) {
          const route = batch[nextRoute++]!;
          await read(route);
        }
      }),
      (async () => {
        for (const query of queryBatch) await search(query);
      })(),
    ]);
    throwIfInterrupted();
    if (
      state.visits.length === visitsBefore &&
      !queryBatch.length &&
      !contextOnly
    )
      continue;
    const fresh = pages.slice(pageOffset);
    const observed: Array<{ pages: Page[]; searches: typeof searches }> = [
      ...fresh.map((p) => ({ pages: [p], searches: [] })),
      // Successful search links enter the read frontier directly. Do not spend
      // an entire large model turn merely re-listing which URLs to open.
      ...searches
        .slice(searchOffset)
        .filter((s) => !s.links.some((link) => safeUrl(link)))
        .map((s) => ({ pages: [], searches: [s] })),
    ];
    if (
      !observed.length &&
      !fresh.length &&
      state.frontier.length &&
      !contextOnly
    )
      continue;
    const groups: typeof observed = [];
    for (let offset = 0; offset < observed.length; offset += 2)
      groups.push({
        pages: observed.slice(offset, offset + 2).flatMap((o) => o.pages),
        searches: observed.slice(offset, offset + 2).flatMap((o) => o.searches),
      });
    if (!groups.length) groups.push({ pages: [], searches: [] });
    const previousGaps = state.gaps;
    state.gaps = [];
    const reviewQueue: CandidateInput[] = [];
    const completed = await Promise.all(
      groups.map(async ({ pages: evidence, searches: searchResults }) => {
        try {
          const evaluated = await assess({
            objective: input.objective,
            asOf: new Date().toISOString(),
            guidance: input.guidance,
            pass: state.pass,
            searchTool,
            remainingSearches:
              searchLimit -
              state.queries!.length -
              state.pendingQueries!.length,
            searchResults: searchEvidence(
              searchResults.length
                ? searchResults
                : searches
                    .filter((result) =>
                      result.links.some((url) =>
                        evidence.some(
                          (page) => safeUrl(page.url) === safeUrl(url),
                        ),
                      ),
                    )
                    .slice(-2),
            ),
            searched: state.queries,
            queuedQueries: state.pendingQueries,
            contextTools: input.contextTools,
            contextEvidence: input.contextEvidence?.(),
            contextResults: contextResults.slice(-6),
            existing: input.inventory.filter((item) => {
              const url = safeUrl(item.url);
              return (
                url &&
                pages.some(
                  (page) =>
                    new URL(page.url).hostname === new URL(url).hostname ||
                    new URL(page.url).hostname.endsWith(
                      '.' + new URL(url).hostname,
                    ) ||
                    new URL(url).hostname.endsWith(
                      '.' + new URL(page.url).hostname,
                    ),
                )
              );
            }),
            existingChannelNames: input.inventory.map(({ name }) => name),
            knownChannels,
            alreadySelected: input.run.details.findings
              ?.filter((finding) => finding.assessment?.verdict === 'qualified')
              .map(({ url, name, reason, assessment }) => ({
                url,
                name,
                reason: textPrefix(reason, 600),
                priority: assessment?.review?.priority,
              })),
            unresolvedCandidates: input.run.details.findings
              ?.filter(
                (finding) => finding.assessment?.verdict === 'unresolved',
              )
              .slice(-10)
              .map(({ url, name, reason, assessment }) => ({
                url,
                name,
                reason: textPrefix(reason, 600),
                samples: assessment?.samples,
              })),
            inspected: state.visits,
            evidence: evidence.map((page) => ({
              url: page.url,
              title: page.title,
              text: page.resource ? page.text : textPrefix(page.text, 7000),
              textMayBeTruncated: !page.resource && page.text.length > 7000,
              html: page.html == null ? undefined : textPrefix(page.html, 6000),
              htmlTruncated:
                page.htmlTruncated || (page.html?.length ?? 0) > 6000,
              ancestors: page.ancestors,
              resource: page.resource,
              via: page.via,
              links: page.links.slice(0, 80),
              requests: page.requests?.slice(0, 12),
            })),
            gaps: previousGaps,
            remainingMs: input.deadline - Date.now(),
          });
          state.assessments++;
          for (const request of evaluated.contextReads) {
            const key = JSON.stringify(request);
            if (!input.readContext || contextReads.has(key)) continue;
            contextReads.add(key);
            try {
              await input.readContext(request.tool, request.arguments);
              contextResults.push({
                tool: request.tool,
                arguments: request.arguments,
                read: true,
              });
            } catch (error) {
              contextResults.push({
                tool: request.tool,
                arguments: request.arguments,
                error:
                  error instanceof Error && 'code' in error
                    ? String(error.code)
                    : 'RESEARCH_CONTEXT_UNAVAILABLE',
              });
            }
            contextChanged = true;
          }
          state.gaps = [...new Set([...state.gaps, ...evaluated.gaps])].slice(
            -12,
          );
          // Preserve follow-up work before slower, independently fallible reviews.
          enqueueQueries(evaluated.queries);
          for (const route of evaluated.reads) {
            const url = safeUrl(route.url);
            if (
              url &&
              !seen.has(routeKey(route)) &&
              !limited.has(new URL(url).origin) &&
              !state.frontier.some((item) => routeKey(item) === routeKey(route))
            )
              state.frontier.push(route);
          }
          await progress();
          for (const decision of evaluated.decisions) {
            let candidate = groundChannel(decision, pages);
            if (!candidate) {
              input.run.details.steps.push({
                tool: 'research_evidence_rejected',
                target: safeUrl(decision.url),
                errorCode: 'RESEARCH_EVIDENCE_REQUIRED',
                at: new Date().toISOString(),
              });
              // A failed acceptance proof must not erase a grounded channel
              // lead. Keep it unresolved; snippets and unobserved URLs still
              // cannot enter the ledger through this fallback.
              if (decision.verdict === 'accept') {
                candidate = groundChannel(
                  { ...decision, verdict: 'uncertain' },
                  pages,
                );
                if (candidate) {
                  candidate.reason =
                    '频道已观察，但发布样本或持续机制证据尚未核实。' +
                    candidate.reason;
                  await checkpoint(candidate);
                }
              }
              continue;
            }
            if (reviewing.has(candidate.url)) continue;
            if (decision.verdict === 'accept') reviewing.add(candidate.url);
            // Checkpoint the observed lead before slower article reads or model calls.
            await checkpoint(candidate);
            if (decision.verdict !== 'accept') continue;
            reviewQueue.push(candidate);
          }
          await progress();
          return evaluated.complete && !evaluated.gaps.length;
        } catch (error) {
          failure =
            error instanceof Error && 'code' in error
              ? String(error.code)
              : 'RESEARCH_OUTPUT_INVALID';
          state.gaps.push(...previousGaps, failure);
          await progress();
          return false;
        }
      }),
    );
    // Save the entire observed batch before deep article review. A shared,
    // bounded set of workers prevents one slow assessment group from holding
    // all of its other publishers behind a serial review chain.
    let nextReview = 0;
    await Promise.all(
      reviewQueue.slice(0, 3).map(async () => {
        while (nextReview < reviewQueue.length) {
          let candidate = reviewQueue[nextReview++]!;
          try {
            candidate = await reviewCandidate(candidate);
          } catch (error) {
            throwIfInterrupted();
            const code =
              error instanceof Error && 'code' in error
                ? String(error.code)
                : 'RESEARCH_OUTPUT_INVALID';
            failure = code;
            state.gaps.push(candidate.name + '：' + code);
          } finally {
            reviewing.delete(candidate.url);
          }
          await checkpoint(candidate);
          if (candidate.assessment?.verdict === 'unresolved')
            state.gaps.push(
              candidate.name + '：' + textPrefix(candidate.reason, 300),
            );
        }
      }),
    );
    state.gaps = [...new Set(state.gaps)].slice(-12);
    if (
      (state.accepted.length ||
        (!state.frontier.length && !state.pendingQueries.length)) &&
      Date.now() < input.deadline - 5000
    ) {
      try {
        const judged = await model(
          input.progressPrompt,
          {
            objective: input.objective,
            guidance: input.guidance,
            pass: state.pass,
            searchTool,
            remainingSearches:
              searchLimit - state.queries.length - state.pendingQueries.length,
            searched: state.queries,
            queuedQueries: state.pendingQueries,
            qualified: input.run.details.findings
              ?.filter((finding) => finding.assessment?.verdict === 'qualified')
              .map(({ url, name, reason, assessment }) => ({
                url,
                name,
                reason: textPrefix(reason, 800),
                checks: assessment?.review?.checks.map(
                  ({ criterion, verdict, reason }) => ({
                    criterion,
                    verdict,
                    reason: textPrefix(reason, 300),
                  }),
                ),
              })),
            acceptedUrls: state.accepted,
            unresolved: input.run.details.findings
              ?.filter(
                (finding) => finding.assessment?.verdict === 'unresolved',
              )
              .slice(-10)
              .map(({ url, name, reason }) => ({
                url,
                name,
                reason: textPrefix(reason, 500),
              })),
            proposedGaps: state.gaps,
            workerCompletion: completed.every(Boolean),
            frontier: state.frontier.slice(0, 18),
            remainingMs: input.deadline - Date.now(),
          },
          coverage,
          Math.min(
            45_000,
            Math.max(1000, Math.floor((input.deadline - Date.now()) / 2)),
          ),
          'research_progress',
        );
        state.gaps = judged.gaps;
        state.priority = [
          ...new Set(
            judged.priority.flatMap((url) => {
              const key = safeUrl(url);
              return key && state.accepted.includes(key) ? [key] : [];
            }),
          ),
        ];
        state.complete =
          state.accepted.length > 0 &&
          judged.complete &&
          !judged.gaps.length &&
          !judged.nextRoutes.some(
            (route) =>
              !seen.has(routeKey(route)) &&
              !limited.has(new URL(route.url).origin),
          ) &&
          !judged.nextQueries.some(
            (query) =>
              !state.queries!.some((done) =>
                isDeepStrictEqual(done.input.arguments, query.arguments),
              ),
          ) &&
          !contextChanged;
        state.coverage = {
          complete: state.complete,
          reason: judged.reason,
          checkedAt: new Date().toISOString(),
        };
        state.frontier = [
          ...new Map(
            [...judged.nextRoutes, ...state.frontier].map((route) => [
              routeKey(route),
              route,
            ]),
          ).values(),
        ];
        enqueueQueries(judged.nextQueries);
        await progress();
        if (state.complete) break;
      } catch (error) {
        failure =
          error instanceof Error && 'code' in error
            ? String(error.code)
            : 'RESEARCH_OUTPUT_INVALID';
      }
    }
  }
  const names =
    input.run.details.findings
      ?.filter(
        (finding) =>
          finding.assessment?.verdict === 'qualified' &&
          !finding.assessment.equivalentTo,
      )
      .map((finding) => finding.name) ?? [];
  return {
    plan,
    summary: names.length
      ? '已核实 ' +
        names.length +
        ' 个持续发布频道。' +
        names.join('、') +
        '。' +
        (state.coverage?.reason ?? '')
      : '本轮尚未核实持续发布频道。',
    nextActions: [
      ...state.gaps,
      ...state.frontier.map((route) => route.purpose + ' ' + route.url),
      ...state.pendingQueries.map(
        (query) => query.purpose + ' · ' + query.query,
      ),
    ].slice(0, 12),
    errorCode: state.complete
      ? undefined
      : (failure ??
        (!state.complete
          ? Date.now() >= input.deadline - 5000
            ? 'RESEARCH_TIMEOUT'
            : 'RESEARCH_INCOMPLETE'
          : undefined)),
  };
}
