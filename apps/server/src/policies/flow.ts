import { researchReads, readScope, repairExampleTools } from '../applications/bindings/agent-scope.ts';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Input as Repair } from './contracts/repair-flow.ts';
import type { Input as Research } from './contracts/research-flow.ts';

const checks = z.array(z.enum(['network', 'proxy'])).max(2);
const tools = z.array(z.string().min(1).max(120)).max(64);
const kind = z.enum(['collector', 'adapter']);
const repair = {
  sourceId: z.uuid(),
  automatic: z.boolean(),
  sourceType: z.string().max(80),
  failureCode: z.string().max(200),
  importedAdapters: z.number().int().nonnegative(),
  availableChecks: checks,
  availableTools: tools,
};
export const repairFacts = z.discriminatedUnion('stage', [
  z.strictObject({ ...repair, stage: z.literal('plan') }),
  z.strictObject({
    ...repair,
    stage: z.literal('proposal'),
    kind,
    attempt: z.number().int().min(1).max(2),
  }),
  z.strictObject({
    ...repair,
    stage: z.literal('rejected'),
    kind: kind.or(z.literal('unchanged')),
    reason: z.string().max(200),
  }),
]);
const research = { taskId: z.uuid(), mode: z.enum(['find', 'collect']) };
export const researchFacts = z.discriminatedUnion('stage', [
  z.strictObject({
    ...research,
    stage: z.literal('plan'),
    availableReads: z
      .array(z.enum(researchReads))
      .max(researchReads.length)
      .optional(),
    previousRuns: z.number().int().nonnegative(),
    newSourceBudget: z.number().int().nonnegative(),
  }),
  z.strictObject({
    ...research,
    stage: z.literal('explored'),
    complete: z.boolean(),
    hasQualified: z.boolean(),
    pending: z.boolean(),
    remainingMs: z.number().nonnegative(),
  }),
  z.strictObject({
    ...research,
    stage: z.literal('author'),
    candidates: z.array(
      z.strictObject({
        id: z.string().min(1).max(100),
        name: z.string().max(200),
        host: z.string().max(253),
        rank: z.number().int().nonnegative().nullable(),
        priority: z.enum(['high', 'normal', 'low']),
        evidenceCount: z.number().int().nonnegative(),
      }),
    ),
  }),
]);
function subset(chosen: string[], available: string[]) {
  const allowed = new Set(available);
  if (!chosen.every((item) => allowed.delete(item)))
    throw new CollectionError('POLICY_INVALID');
}
const repairPlan = z.strictObject({
  checks,
  history: z.boolean(),
  lessons: z.boolean(),
  tools,
  investigate: z.boolean(),
  recentItems: z.number().int().min(0).max(5).optional(),
  recentRuns: z.number().int().min(0).max(3).optional(),
  siteLessons: z.number().int().min(0).max(4).optional(),
  proxyPreview: z.enum(['verify', 'hold']).optional(),
  proposals: z.union([z.literal(1), z.literal(2)]).optional(),
});
const researchPlan = z.strictObject({
  readTools: tools.optional(),
  steps: z
    .array(z.enum(['verify', 'discover']))
    .min(1)
    .max(3),
  verifyOnReady: z.boolean(),
  holdAfterVerification: z.boolean().optional(),
  explorationPercent: z.number().int().min(1).max(100),
  initialVerificationPercent: z.number().int().min(1).max(75).optional(),
  tableSampleRows: z.number().int().min(0).max(6).optional(),
  sourceSamples: z.number().int().min(0).max(2).optional(),
  itemsPerSource: z.number().int().min(1).max(2).optional(),
  reviewOrder: z
    .array(z.enum(['textCharacters', 'publishedAt', 'managedResources']))
    .max(3)
    .refine((keys) => new Set(keys).size === keys.length)
    .optional(),
});
export type RepairPlan = z.infer<typeof repairPlan>;
export type ResearchPlan = z.infer<typeof researchPlan>;
export function repairDecision(input: Repair, value: unknown) {
  if (input.stage === 'proposal')
    return z.strictObject({ action: z.enum(['verify', 'hold']) }).parse(value);
  if (input.stage === 'rejected')
    return z.strictObject({ action: z.enum(['revise', 'stop']) }).parse(value);
  const plan = repairPlan.parse(value);
  subset(plan.checks, input.availableChecks);
  subset(plan.tools, input.availableTools);
  return plan;
}
export function researchDecision(input: Research, value: unknown) {
  if (input.stage === 'author') {
    const answer = z.strictObject({ order: z.array(z.string()) }).parse(value);
    subset(
      answer.order,
      input.mode === 'find' ? [] : input.candidates.map((c) => c.id),
    );
    return answer;
  }
  if (input.stage === 'explored') {
    const { resume } = z.strictObject({ resume: z.boolean() }).parse(value);
    if (
      resume &&
      (input.mode === 'find' ||
        input.complete ||
        !input.pending ||
        input.remainingMs <= 100000)
    )
      throw new CollectionError('POLICY_INVALID');
    return { resume };
  }
  const plan = researchPlan.parse(value);
  if (plan.readTools) subset(plan.readTools, input.availableReads ?? []);
  if (
    ![
      'verify',
      'discover',
      'verify,discover',
      'discover,verify',
      'verify,discover,verify',
    ].includes(plan.steps.join(',')) ||
    (input.mode === 'find' &&
      (plan.steps.includes('verify') || plan.verifyOnReady))
  )
    throw new CollectionError('POLICY_INVALID');
  return plan;
}
export const flowExamples = {
  'repair-flow': [
    {
      stage: 'plan',
      sourceId: '11111111-1111-4111-8111-111111111111',
      automatic: true,
      sourceType: 'custom',
      failureCode: 'SOURCE_SCHEMA_CHANGED',
      importedAdapters: 0,
      availableChecks: [],
      availableTools: [...repairExampleTools],
    },
  ] as Repair[],
  'research-flow': [
    {
      stage: 'plan',
      taskId: '11111111-1111-4111-8111-111111111111',
      mode: 'collect',
      previousRuns: 0,
      newSourceBudget: 2,
      availableReads: [...researchReads],
    },
  ] as Research[],
};
const r = flowExamples['repair-flow'][0],
  d = flowExamples['research-flow'][0];
flowExamples['repair-flow'].push(
  { ...r, stage: 'proposal', kind: 'collector', attempt: 1 },
  {
    ...r,
    stage: 'rejected',
    kind: 'collector',
    reason: 'REPAIR_REVIEW_REJECTED',
  },
);
flowExamples['research-flow'].push(
  {
    taskId: d.taskId,
    mode: 'find',
    stage: 'plan',
    previousRuns: 0,
    newSourceBudget: 0,
    availableReads: readScope('find'),
  },
  {
    taskId: d.taskId,
    mode: 'collect',
    stage: 'explored',
    complete: false,
    hasQualified: false,
    pending: true,
    remainingMs: 180000,
  },
  {
    taskId: d.taskId,
    mode: 'collect',
    stage: 'author',
    candidates: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        host: 'example.invalid',
        name: 'Sample',
        rank: null,
        priority: 'normal',
        evidenceCount: 1,
      },
    ],
  },
);
