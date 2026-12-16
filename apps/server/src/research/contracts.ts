import { z } from 'zod';
import { createHash } from 'node:crypto';
import { sourceInputSchema } from '@omniweaver/collector-engine';
import { tableId } from '../tables/service.ts';
import { browserProviderSchema } from '@omniweaver/collector-sdk/contracts';
import { taskMcpToolName } from '../tasks/contracts.ts';

export const researchTaskInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    objective: z.string().trim().min(1).max(12000),
    guidance: z.string().trim().max(6000).default(''),
    mode: z.enum(['find', 'collect']).default('collect'),
    modelProfileId: z.uuid().toLowerCase().nullable().default(null),
    seedUrls: z.array(z.string().url().max(2048)).max(30).default([]),
    sourceIds: z.array(z.uuid().toLowerCase()).max(100).default([]),
    contextTables: z.array(tableId).max(10).default([]),
    enabled: z.boolean().default(false),
    intervalSeconds: z.number().int().min(3600).max(31536000).default(604800),
    budget: z
      .object({
        timeoutSeconds: z.number().int().min(30).max(1800).default(600),
        newSources: z.number().int().min(0).max(5).default(2),
        searches: z.number().int().min(0).max(30).optional(),
      })
      .default({
        timeoutSeconds: 600,
        newSources: 2,
      }),
  })
  .strict();
export const researchTaskDraft = researchTaskInput.pick({
  name: true,
  objective: true,
  guidance: true,
  mode: true,
  enabled: true,
  intervalSeconds: true,
  budget: true,
});
export const researchTopicPlanInput = z
  .object({
    name: z.string().trim().min(1).max(120),
    objective: z.string().trim().min(1).max(4000),
    scheduled: z.boolean().default(false),
  })
  .strict();
export const researchChannelSearchInput = z
  .object({
    query: z.string().trim().min(1).max(600),
    limit: z.number().int().min(1).max(20).default(10),
  })
  .strict();
export const researchTopicPlanResult = z
  .object({
    reuse: z.array(z.uuid().toLowerCase()).max(10),
    drafts: z.array(researchTaskDraft).max(6),
  })
  .strict();

export type ResearchTaskInput = z.output<typeof researchTaskInput>;
/** A persisted discussion reference. It grants no additional tool/read scope. */
export const researchSelection = z
  .object({
    taskId: z.uuid().toLowerCase(),
    runId: z.uuid().toLowerCase().optional(),
    candidateUrl: z.string().url().max(2048).optional(),
    itemId: z.uuid().toLowerCase().optional(),
    articleUrl: z.string().url().max(2048).optional(),
    label: z.string().trim().min(1).max(600),
    scope: z.enum(['direction', 'source', 'item', 'similar']),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.scope !== 'direction' && !value.candidateUrl)
      ctx.addIssue({
        code: 'custom',
        message: 'Source/content feedback needs a candidate URL.',
      });
    if (
      ['item', 'similar'].includes(value.scope) &&
      !value.itemId &&
      !value.articleUrl
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Content feedback needs an item or article reference.',
      });
  });
export type ResearchSelection = z.output<typeof researchSelection>;
export function researchTaskFingerprint(input: ResearchTaskInput) {
  const task = researchTaskInput.strip().parse(input);
  return createHash('sha256')
    .update(
      JSON.stringify({
        objective: task.objective,
        modelProfileId: task.modelProfileId,
        guidance: task.guidance,
        mode: task.mode,
        seeds: [...task.seedUrls].sort(),
        sources: [...task.sourceIds].sort(),
        tables: [...task.contextTables].sort(),
      }),
    )
    .digest('hex');
}
export const researchTaskPatch = z
  .object({
    guidance: researchTaskInput.shape.guidance.unwrap().optional(),
    enabled: z.boolean().optional(),
    mode: researchTaskInput.shape.mode.unwrap().optional(),
    modelProfileId: z.uuid().toLowerCase().nullable().optional(),
    intervalSeconds: researchTaskInput.shape.intervalSeconds
      .unwrap()
      .optional(),
    contextTables: researchTaskInput.shape.contextTables.unwrap().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.guidance !== undefined ||
      value.enabled !== undefined ||
      value.mode !== undefined ||
      value.modelProfileId !== undefined ||
      value.intervalSeconds !== undefined ||
      value.contextTables !== undefined,
  );
export type ResearchTaskPatch = z.output<typeof researchTaskPatch>;
export type ResearchTask = ResearchTaskInput & {
  revision:number;
  id: string;
  nextRunAt: string;
  summary: string;
  nextActions: string[];
  createdAt: string;
  updatedAt: string;
};

const guidanceDraft = z
  .object({
    name: researchTaskInput.shape.name,
    objective: researchTaskInput.shape.objective,
    guidance: z.string().trim().min(1).max(6000),
  })
  .strict();
export const researchPageInput = z
  .object({
    url: z.string().url().max(2048),
    purpose: z.string().trim().min(1).max(600),
    includeHtml: z.boolean().optional(),
    selector: z.string().min(1).max(1024).optional(),
    provider: browserProviderSchema.optional(),
    useProxy: z.boolean().optional(),
    format: z.enum(['page', 'text']).default('page'),
    transport: z.enum(['http', 'browser']).optional(),
    offset: z
      .number()
      .int()
      .min(0)
      .max(2 * 1024 * 1024)
      .default(0),
    limit: z.number().int().min(2).max(32_000).default(32_000),
    contentHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      (value.format === 'text' &&
        (value.selector ||
          value.includeHtml ||
          value.provider ||
          value.transport)) ||
      (value.format === 'page' &&
        (value.offset !== 0 || value.limit !== 32_000 || value.contentHash))
    )
      ctx.addIssue({
        code: 'custom',
        message:
          'Text resources use offset/limit/contentHash; browser pages use selector/includeHtml/provider.',
      });
  });
export const researchSearchBinding = z
  .object({
    connectionId: z.uuid().toLowerCase(),
    toolName: taskMcpToolName,
  })
  .strict();
export const researchSearchInput = z
  .object({
    query: z.string().trim().min(1).max(300),
    purpose: z.string().trim().min(1).max(600),
    arguments: z.record(z.string().min(1).max(100), z.json()),
  })
  .strict()
  .refine(
    (v) => JSON.stringify(v.arguments).length <= 16000,
    'Search arguments exceed the request limit.',
  );
export type ResearchSearchResult = {
  query: string;
  purpose: string;
  arguments: z.output<typeof researchSearchInput>['arguments'];
  provider: z.output<typeof researchSearchBinding>;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: unknown;
  links: string[];
  truncated: boolean;
};
export const researchPlan = z
  .object({
    question: z.string().trim().min(1).max(1200),
    searches: z
      .array(
        z
          .object({
            query: z.string().trim().min(1).max(300),
            url: researchPageInput.shape.url,
            purpose: researchPageInput.shape.purpose,
            provider: researchPageInput.shape.provider,
            useProxy: researchPageInput.shape.useProxy,
            transport: researchPageInput.shape.transport,
            selector: researchPageInput.shape.selector,
            includeHtml: researchPageInput.shape.includeHtml,
            format: researchPageInput.shape.format.unwrap().optional(),
            offset: researchPageInput.shape.offset.unwrap().optional(),
            limit: researchPageInput.shape.limit.unwrap().optional(),
            contentHash: researchPageInput.shape.contentHash,
          })
          .strict(),
      )
      .max(12)
      .default([]),
    queries: z.array(researchSearchInput).max(12).optional(),
  })
  .strict()
  .refine(
    (v) => v.searches.length + (v.queries?.length ?? 0) > 0,
    'Provide a page route or a structured search query.',
  );

/** One cache identity for native read parameters; purpose is descriptive only. */
export function researchPageKey(args: Record<string, unknown>) {
  return JSON.stringify({
    url: args.url,
    includeHtml: args.includeHtml ?? false,
    selector: args.selector,
    provider: args.provider,
    transport:
      args.transport ?? (args.format === 'text' ? undefined : 'browser'),
    useProxy: args.useProxy ?? false,
    format: args.format ?? 'page',
    offset: args.offset ?? 0,
    limit: args.limit ?? 32_000,
    contentHash: args.contentHash,
  });
}
export const researchPageResult = z.object({
  url: z.string().url(),
  title: z.string(),
  text: z.string(),
  html: z.string().optional(),
  htmlTotalChars: z.number().int().nonnegative().optional(),
  htmlTruncated: z.boolean().optional(),
  ancestors: z
    .array(
      z.object({
        tag: z.string(),
        id: z.string(),
        classes: z.array(z.string()),
      }),
    )
    .max(5)
    .optional(),
  provider: browserProviderSchema.optional(),
  useProxy: z.boolean().optional(),
  via: z.enum(['browser', 'http']).optional(),
  links: z.array(z.object({ text: z.string(), href: z.string() })),
  networkRecordsObserved: z.number().int().nonnegative().max(100).optional(),
  networkMayBeTruncated: z.boolean().optional(),
  resource: z
    .object({
      offset: z.number().int().nonnegative(),
      totalChars: z.number().int().nonnegative(),
      nextOffset: z.number().int().nonnegative().nullable(),
      contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
  requests: z
    .array(
      z.object({
        url: z.string(),
        method: z.string().optional(),
        status: z.number().optional(),
        contentType: z.string().max(300).optional(),
      }),
    )
    .optional(),
});
export const researchGuidanceInput = z
  .object({
    taskId: z.uuid().toLowerCase().optional(),
    runId: z.uuid().toLowerCase().optional(),
    previousDraft: guidanceDraft.optional(),
    messages: z
      .array(
        z
          .object({
            role: z.enum(['user', 'assistant']),
            content: z.string().trim().min(1).max(3000),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict()
  .refine(
    (value) =>
      (!value.runId || Boolean(value.taskId)) &&
      value.messages.at(-1)?.role === 'user',
  );

export const researchGuidanceResult = z
  .object({
    reply: z.string().trim().min(1).max(3000),
    draft: guidanceDraft.nullable(),
  })
  .strict();

export const channelReview = z
  .object({
    verdict: z.enum(['pass', 'fail', 'unknown']),
    priority: z.enum(['high', 'normal', 'low']),
    reason: z.string().min(1).max(2000),
    checks: z
      .array(
        z.object({
          criterion: z.enum([
            'relevance',
            'identity',
            'currency',
            'contribution',
          ]),
          verdict: z.enum(['pass', 'fail', 'unknown']),
          reason: z.string().min(1).max(1200),
          evidence: z
            .array(
              z.object({
                url: z.string().url().max(2048),
                quote: z.string().min(12).max(1200),
              }),
            )
            .max(4),
        }),
      )
      .length(4),
    samples: z
      .array(
        z.object({
          url: z.string().url().max(2048),
          quote: z.string().min(12).max(1200),
        }),
      )
      .min(1)
      .max(2),
  })
  .superRefine((value, ctx) => {
    if (
      new Set(value.checks.map(({ criterion }) => criterion)).size !== 4 ||
      (value.verdict === 'pass' &&
        value.checks.some(
          (check) => check.verdict !== 'pass' || !check.evidence.length,
        ))
    )
      ctx.addIssue({
        code: 'custom',
        message: 'A passing review requires four distinct supported checks',
      });
  });

const channelAssessment = z
  .object({
    verdict: z.enum(['qualified', 'unsuitable', 'unresolved']),
    checkedAt: z.iso.datetime(),
    equivalentTo: z.string().url().max(2048).optional(),
    updateMechanism: z.string().min(12).max(1200).optional(),
    review: channelReview.optional(),
    samples: z
      .array(
        z.object({
          url: z.string().url().max(2048),
          title: z.string().min(1).max(300),
        }),
      )
      .max(5),
  })
  .strict();

export const candidateInput = z
  .object({
    url: z.string().url().max(2048),
    name: z.string().trim().min(1).max(200),
    discoveredFrom: z.string().min(1).max(4000),
    reason: z.string().min(1).max(4000),
    evidence: z
      .array(
        z
          .object({
            url: z.string().url().max(2048),
            observation: z.string().min(1).max(4000),
          })
          .strict(),
      )
      .min(1)
      .max(10),
    status: z
      .enum(['pending', 'ready', 'rejected', 'needs_user'])
      .default('pending'),
    contentKind: z.enum(['article', 'structured']).default('article'),
    assessment: channelAssessment.optional(),
    existingSourceId: z.uuid().toLowerCase().optional(),
    definition: sourceInputSchema.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.status === 'ready' && !v.definition && !v.existingSourceId)
      ctx.addIssue({
        code: 'custom',
        message: 'ready requires a collector definition or existingSourceId',
      });
  });
export type CandidateInput = z.output<typeof candidateInput>;
export type ResearchCandidate = Omit<CandidateInput, 'status'> & {
  taskFingerprint?: string;
  sourceRevision?: string;
  id: string;
  taskId: string;
  status: CandidateInput['status'] | 'integrated' | 'failed';
  sourceId: string | null;
  sourceRunId: string | null;
  errorCode: string | null;
  updatedAt: string;
};
export type ResearchFinding = Omit<ResearchCandidate, 'definition'> & {
  codeReview?: { verdict: 'pass' | 'fail' | 'unknown'; reason: string };
  diagnostic?: string;
  contentReview?: ResearchContentReview;
  previewCoverage?: ResearchContentCoverage;
  verification?: {
    previewItems: number;
    persistedItems: number;
    collectionRunId: string;
    repeatRunId: string;
    identityStable: true;
    schedule?: 'enabled' | 'held' | 'paused';
    persistedCoverage?: ResearchContentCoverage;
  };
  itemsOrigin?: 'collected' | 'existing';
  itemCount?: number;
  items?: Array<{
    id: string;
    title: string;
    url?: string;
    publishedAt?: string;
  }>;
};
export type ResearchContentReview = {
  verdict: 'pass' | 'fail' | 'unknown';
  reason: string;
  sampleUrl: string;
  originalUrl?: string;
};
export type ResearchContentCoverage = {
  items: number;
  textBodies: number;
  richBodies: number;
  textOnlyBodies: number;
  managedResourceRefs: number;
};
export type ResearchRun = {
  id: string;
  taskId: string;
  trigger: 'manual' | 'scheduled';
  status: 'running' | 'succeeded' | 'partial' | 'failed' | 'interrupted';
  summary: string;
  errorCode: string | null;
  toolCalls: number;
  tokens: number;
  usageEstimated: boolean;
  sourceIds: string[];
  startedAt: string;
  finishedAt: string | null;
  details: {
    searches?: Array<ResearchSearchResult & { at: string }>;
    searchProvider?: {
      connectionId: string;
      toolName: string;
      inputSchema: unknown;
    };
    phase?: 'planning' | 'searching' | 'authoring' | 'verifying' | 'review';
    plan?: z.output<typeof researchPlan>;
    pages?: Array<
      z.output<typeof researchPageResult> & { purpose: string; at: string }
    >;
    model?: string;
    contextHash?: string;
    taskFingerprint?: string;
    rateLimits?: Array<{ origin: string; retryAt: string }>;
    availableAdapters?: string[];
    budget?: ResearchTaskInput['budget'];
    guidance?: string;
    objective?: string;
    contextTables?: string[];
    contextEvidence?: Array<{
      tool: string;
      target: string;
      links: string[];
      at: string;
      sample?: unknown;
    }>;
    findings?: ResearchFinding[];
    mode?: ResearchTaskInput['mode'];
    flow?: {
      revision: string | null;
      plan: import('../policies/flow.ts').ResearchPlan;
      started: Array<'verify'|'discover'>;
      resumed?: boolean;
      authorOrder?: string[];
    };
    exploration?: import('./host.ts').Exploration;
    steps: Array<{
      tool: string;
      target?: string;
      errorCode?: string;
      at?: string;
      reused?: boolean;
      resultCount?: number;
      durationMs?: number;
      invalidFields?: Array<{ path: string; message: string }>;
      route?: {
        provider?: z.output<typeof browserProviderSchema>;
        useProxy: boolean;
      };
    }>;
  };
};

/** Preserve channel paths, meaningful query parameters and entry fragments. */
export function researchUrl(value: string) {
  const url = new URL(value);
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error('INVALID_RESEARCH_URL');
  for (const key of [...url.searchParams.keys()])
    if (/^utm_/i.test(key) || ['fbclid', 'gclid'].includes(key))
      url.searchParams.delete(key);
  url.searchParams.sort();
  return url.href;
}
