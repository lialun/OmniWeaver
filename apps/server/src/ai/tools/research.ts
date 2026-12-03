import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import {
  candidateInput,
  researchGuidanceInput,
  researchChannelSearchInput,
  researchGuidanceResult,
  researchPageInput,
  researchPageResult,
  researchTaskInput,
  researchTaskPatch,
  researchTopicPlanInput,
  researchTopicPlanResult,
  researchSearchBinding,
  researchSearchInput,
} from '../../research/contracts.ts';
import type { PlatformServices, ToolAdder } from './index.ts';

export function registerResearchTools(
  options: PlatformServices,
  add: ToolAdder,
) {
  const service = () => {
    if (!options.research) throw new CollectionError('RESEARCH_UNAVAILABLE');
    return options.research;
  };
  const guidance = { skills: ['omniweaver-topic-research'] };
  add(
    'research_tasks_delete',
    'Delete a source discovery task',
    'Permanently delete an unreferenced, inactive discovery task with its candidates and run history. Unlink topics first; running tasks must finish or be cancelled and settled. Integrated sources and their collected data remain independent.',
    z.object({ taskId: z.uuid() }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: false,
    },
    'write',
    guidance,
    async ({ taskId }) => service().delete(taskId),
  );
  const read = {
    readOnlyHint: true,
    openWorldHint: false,
    idempotentHint: true,
  };
  const write = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  };
  add(
    'research_search_provider',
    'Read discovery search configuration',
    'Read the owner-selected external read-only MCP search tool and its native input schema. Null means no structured search is configured. Results are leads requiring independent first-party verification.',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({ provider: await service().getSearchProvider() }),
  );
  add(
    'research_search_configure',
    'Configure discovery search',
    'Select one existing external MCP connection and explicitly read-only tool for discovery search, or set binding:null to disable it. Native provider schemas and responses remain provider-owned; no credentials go in arguments. New discovery passes use this binding, active passes keep their snapshot.',
    z.object({ binding: researchSearchBinding.nullable() }).strict(),
    write,
    'write',
    guidance,
    async ({ binding }) => ({
      provider: await service().configureSearchProvider(binding),
    }),
  );
  add(
    'research_search',
    'Search through the configured discovery provider',
    'Invoke only the owner-configured read-only search tool. Inspect research_search_provider for its native schema and supply exact native arguments. query and purpose describe the investigation; arguments are the actual provider input. Returns bounded native evidence and public URL leads, never qualified publishers. Read original channels and representative publications before accepting them.',
    researchSearchInput,
    { ...read, openWorldHint: true, idempotentHint: false },
    'read',
    guidance,
    async (input, ctx) => service().search(input, ctx?.signal),
  );
  add(
    'research_channels_search',
    'Search observed publisher channels',
    'Retrieve matching public channel facts and quoted publication samples from earlier verified discovery reviews across tasks. Lexical retrieval, not a complete directory or current relevance verdict. Does not expose other task objectives, feedback, collector code or grant source access. Recheck current evidence and the new objective before accepting or integrating a channel.',
    researchChannelSearchInput,
    read,
    'read',
    guidance,
    async (input) => service().searchChannels(input),
  );
  add(
    'research_open_page',
    'Read a public research page',
    'Read a public page, links and sanitized request metadata in an anonymous browser. Set provider to compare installed browsers and useProxy to explicitly select the configured platform proxy. A bounded anonymous HTTP read after a browser timeout or operational failure uses the same selected proxy route and network policy. The result records browser/http provenance, up to 30 prioritized document/JSON/XML/error request metadata records with content types, observed-record count and a possible-truncation flag. Network observations omit bodies and arbitrary headers. Use format:text to GET a public HTML/JavaScript/JSON/XML/text resource directly, including inert embedded data omitted from the DOM view; no credentials, cookies, custom headers or writes. Text resources use the existing 2 MiB research response ceiling and bounded UTF-16 offset/limit slices; follow resource.nextOffset with resource.contentHash to avoid mixed versions. Text mode is mutually exclusive with selector/includeHtml/provider. Use explicit public query URLs for searches. Before choosing CSS selectors, set includeHtml:true; selector scopes the text, links and HTML excerpt; an unmatched explicit selector fails with RESEARCH_SELECTOR_NOT_FOUND instead of returning the whole page. Scripts, form inputs and SVG decoration are removed while form-wrapped content is retained. HTML reports its total length and truncation; ancestors exposes parent tags, IDs and classes for refining a matched link or heading. Set transport:http to parse a complete bounded public HTML response directly through the same network policy, including feed links and publication titles. Text format uses its own resource contract. Sessions close after reading.',
    researchPageInput,
    { ...read, openWorldHint: true, idempotentHint: false },
    'read',
    { skills: ['omniweaver-topic-research', 'omniweaver-repair-source'] },
    async (input, ctx) =>
      service().openPage(
        input,
        ctx?.authInfo?.clientId ?? 'owner',
        ctx?.signal,
      ),
    researchPageResult,
  );
  add(
    'research_guidance_draft',
    'Discuss discovery guidance',
    'Continue a guidance conversation for a new topic or an existing topic and selected run. Returns a clarification or a draft for the user to review. Does not save, schedule, or run a topic.',
    researchGuidanceInput,
    { ...read, openWorldHint: true, idempotentHint: false },
    'read',
    guidance,
    async (input) => service().draftGuidance(input),
    researchGuidanceResult,
  );
  add(
    'research_topic_plan',
    'Suggest topic discovery tasks',
    'Suggest independently scoped discovery tasks and matching existing tasks for a workbench topic goal. Returns editable drafts. Apply chosen drafts with topics_save.',
    researchTopicPlanInput,
    { ...read, openWorldHint: true, idempotentHint: false },
    'read',
    guidance,
    async (input) => service().draftTopicPlan(input),
    researchTopicPlanResult,
  );
  add(
    'research_tasks_list',
    'List discovery tasks',
    'List up to 100 independent discovery tasks, including schedules, budgets and next actions.',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({ items: await service().list() }),
  );
  add(
    'research_tasks_get',
    'Read discovery task',
    'Read a task, its candidate ledger and up to 10 discovery runs. Use candidateUrl for exact canonical channel lookup independent of ledger order; limit 1 returns its complete saved draft. Otherwise limit/offset page candidates and runOffset pages runs. Candidate evidence is model/operator-authored; integrated status has host collection verification or reuses an existing source.',
    z
      .object({
        taskId: z.uuid(),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
        runOffset: z.number().int().min(0).default(0),
        candidateUrl: z.string().url().max(2048).optional(),
      })
      .strict(),
    read,
    'read',
    guidance,
    async ({ taskId, limit, offset, runOffset, candidateUrl }) =>
      service().get(taskId, limit, offset, runOffset, candidateUrl),
  );
  add(
    'research_tasks_save',
    'Save discovery task',
    'Create or replace an independent discovery task with input. Use mode find for an evidence-backed source directory with no collector execution, or collect for verified integration. You can patch guidance, mode, enabled, intervalSeconds or contextTables. contextTables explicitly grants discovery read-only access to dynamic workflow outputs or user feedback tables; host does not prescribe their schema or scoring. Source samples are restricted to associated or verified sources. Guidance applies on the next pass and is the only field editable during an active pass. Defaults: schedule disabled, weekly interval, 600 seconds and up to 2 new source integrations per pass. Complete replacement must preserve unchanged fields.',
    z
      .object({
        taskId: z.uuid().optional(),
        input: researchTaskInput.optional(),
        patch: researchTaskPatch.optional(),
      })
      .strict()
      .refine(({ taskId, input, patch }) =>
        patch !== undefined
          ? Boolean(taskId) && input === undefined
          : input !== undefined,
      ),
    { ...write, idempotentHint: false },
    'write',
    guidance,
    async (request) =>
      request.patch !== undefined && request.taskId
        ? service().update(request.taskId, request.patch)
        : service().save(request.input, request.taskId),
  );
  add(
    'research_tasks_run',
    'Run discovery pass',
    'Start a background AI discovery pass with the saved guidance. Returns a run ID for research_runs_get. A pass finishes on completion, repeated lack of evidence, time limit, or cancellation. It may legitimately find zero new sources.',
    z.object({ taskId: z.uuid() }).strict(),
    { ...write, openWorldHint: true, idempotentHint: false },
    'write',
    guidance,
    async ({ taskId }) => service().start(taskId),
  );
  add(
    'research_runs_get',
    'Read discovery run',
    'Read running/final discovery status, budget usage, verified outcomes and committed source IDs. Partial/failed runs may still have saved candidates or created sources. Tokens are estimated when provider usage is missing.',
    z.object({ runId: z.uuid() }).strict(),
    read,
    'read',
    guidance,
    async ({ runId }) => service().getRun(runId),
  );
  add(
    'research_runs_cancel',
    'Cancel discovery run',
    'Request cancellation of an active discovery pass. Poll research_runs_get until finished. Already committed candidates/sources are retained; cancellation does not disable the task schedule.',
    z.object({ runId: z.uuid() }).strict(),
    write,
    'write',
    guidance,
    async ({ runId }) => service().cancel(runId),
  );
  add(
    'research_candidates_save',
    'Checkpoint source candidate',
    'Upsert a candidate by task and channel URL. Confirmed existing channels are linked by scoped URL or unambiguous publisher/channel identity. Use existingSourceId for an explicitly confirmed channel/alias; background discovery can reference only sources in its approved read scope. This associates an existing source without running, enabling or modifying it and is not new collection verification. An explicit same-source association can reconcile a previous candidate failure; its run history and source definition remain intact. Committed associations cannot be rebound to another source. New ready candidates require a collector definition; article bodies are mandatory.',
    z.object({ taskId: z.uuid(), input: candidateInput }).strict(),
    write,
    'write',
    guidance,
    async ({ taskId, input }) => service().saveCandidate(taskId, input),
  );
}
