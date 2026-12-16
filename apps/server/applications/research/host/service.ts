import type { BindingAdder } from '../../../src/applications/bindings/index.ts';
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
} from '../../../src/research/contracts.ts';
import type { PlatformServices } from '../../../src/ai/tools/index.ts';

export function registerResearchTools(
  options: PlatformServices,
  add: BindingAdder,
) {
  const service = () => {
    if (!options.research) throw new CollectionError('RESEARCH_UNAVAILABLE');
    return options.research;
  };
  const guidance = { skills: ['omniweaver-topic-research'] };
  add(
    'research_tasks_delete',
    z
      .object({
        taskId: z.uuid().toLowerCase(),
        revision: z.number().int().positive(),
      })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: false,
    },
    'write',
    guidance,
    async ({ taskId, revision }) => service().delete(taskId, revision),
    z.object({ deleted: z.literal(true) }),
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
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({ provider: await service().getSearchProvider() }),
    z.looseObject({}),
  );
  add(
    'research_search_configure',
    z.object({ binding: researchSearchBinding.nullable() }).strict(),
    write,
    'write',
    guidance,
    async ({ binding }, ctx) => ({
      provider: await service().configureSearchProvider(binding, ctx?.signal),
    }),
    z.looseObject({}),
  );
  add(
    'research_search',
    researchSearchInput,
    { ...read, openWorldHint: true, idempotentHint: false },
    'read',
    guidance,
    async (input, ctx) => service().search(input, ctx?.signal),
    z.looseObject({}),
  );
  add(
    'research_channels_search',
    researchChannelSearchInput,
    read,
    'read',
    guidance,
    async (input) => service().searchChannels(input),
    z.looseObject({}),
  );
  add(
    'research_open_page',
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
    researchGuidanceInput,
    { ...read, openWorldHint: true, idempotentHint: false },
    'read',
    guidance,
    async (input, ctx) => service().draftGuidance(input, ctx?.signal),
    researchGuidanceResult,
  );
  add(
    'research_topic_plan',
    researchTopicPlanInput,
    { ...read, openWorldHint: true, idempotentHint: false },
    'read',
    guidance,
    async (input, ctx) => service().draftTopicPlan(input, ctx?.signal),
    researchTopicPlanResult,
  );
  add(
    'research_tasks_list',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({ items: await service().list() }),
    z.looseObject({
      items: z.array(
        z.looseObject({
          id: z.string(),
          revision: z.number().int().positive(),
        }),
      ),
    }),
  );
  add(
    'research_tasks_get',
    z
      .object({
        taskId: z.uuid().toLowerCase(),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
        runOffset: z.number().int().min(0).default(0),
        history: z.enum(['full', 'summary']).default('full'),
        candidateUrl: z.string().url().max(2048).optional(),
      })
      .strict(),
    read,
    'read',
    guidance,
    async ({ taskId, limit, offset, runOffset, candidateUrl, history }) =>
      history === 'summary'
        ? service().getPage(taskId, limit, offset, runOffset, candidateUrl)
        : service().get(taskId, limit, offset, runOffset, candidateUrl),
    z.looseObject({
      task: z.looseObject({
        id: z.string(),
        revision: z.number().int().positive(),
      }),
    }),
  );
  add(
    'research_tasks_save',
    z
      .object({
        taskId: z.uuid().toLowerCase().optional(),
        revision: z.number().int().positive().optional(),
        input: researchTaskInput.optional(),
        patch: researchTaskPatch.optional(),
      })
      .strict()
      .refine(
        ({ taskId, revision }) => Boolean(taskId) === (revision !== undefined),
      )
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
        ? service().update(request.taskId, request.patch, request.revision!)
        : service().save(request.input, request.taskId, request.revision),
    z.looseObject({ id: z.string(), revision: z.number().int().positive() }),
  );
  add(
    'research_tasks_run',
    z.object({ taskId: z.uuid().toLowerCase() }).strict(),
    { ...write, openWorldHint: true, idempotentHint: false },
    'write',
    guidance,
    async ({ taskId }) => service().start(taskId),
    z.looseObject({}),
  );
  add(
    'research_runs_get',
    z.object({ runId: z.uuid().toLowerCase() }).strict(),
    read,
    'read',
    guidance,
    async ({ runId }) => service().getRun(runId),
    z.looseObject({}),
  );
  add(
    'research_runs_cancel',
    z.object({ runId: z.uuid().toLowerCase() }).strict(),
    write,
    'write',
    guidance,
    async ({ runId }) => service().cancel(runId),
    z.looseObject({}),
  );
  add(
    'research_candidates_save',
    z
      .object({ taskId: z.uuid().toLowerCase(), input: candidateInput })
      .strict(),
    write,
    'write',
    guidance,
    async ({ taskId, input }) => service().saveCandidate(taskId, input),
    z.looseObject({}),
  );
}
