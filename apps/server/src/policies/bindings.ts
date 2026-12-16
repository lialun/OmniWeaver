import type {
  Input as Exchange,
  Decision as ExchangeDecision,
} from './contracts/accounts-exchange.ts';
import type {
  Input as Renewal,
  Decision as RenewalDecision,
} from './contracts/accounts-renewal.ts';
import type {
  Input as TopicPage,
  Decision as PageDraft,
} from './contracts/topics-page.ts';
import { templateInput } from '../topics/workbench.ts';
import type {
  Input as CatalogInput,
  Decision as CatalogDecision,
  State as CatalogState,
} from './contracts/collection-catalog.ts';
import type { Input as CollectionRetry } from './contracts/collection-retry.ts';
import type {
  Input as ReportRetry,
  Decision as ReportDecision,
} from './contracts/report-retry.ts';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type {
  Input as Repair,
  Decision as Admission,
} from './contracts/repair.ts';
import type {
  Input as Research,
  VerificationPlan as Selection,
} from './contracts/research.ts';

import type {
  Input as RepairFlow,
  Decision as RepairDecision,
} from './contracts/repair-flow.ts';
import type {
  Input as ResearchFlow,
  Decision as ResearchDecision,
} from './contracts/research-flow.ts';
import {
  repairFacts,
  researchFacts,
  repairDecision,
  researchDecision,
  flowExamples,
} from './flow.ts';
export const policyId = z.enum([
  'accounts-exchange',
  'accounts-renewal',
  'collection-retry',
  'collection-catalog',
  'topics-page',
  'report-retry',
  'repair',
  'research',
  'repair-flow',
  'research-flow',
]);
export type Id = z.infer<typeof policyId>;
const candidate = z.strictObject({
  id: z.uuid(),
  name: z.string().max(200),
  host: z.string().max(253),
  contentKind: z.string().max(64),
  evidenceCount: z.number().int().nonnegative(),
  hasSource: z.boolean(),
});
const collectionExamples: CollectionRetry[] = [1, 2, 8, 100].map(
  (attempt, index) => ({
    sourceId: '11111111-1111-4111-8111-111111111111',
    sourceType: 'rss',
    intervalSeconds: index === 3 ? 90000 : 600,
    attempt,
    failureCode: index === 1 ? 'HTTP_STATUS_429' : 'HTTP_TIMEOUT',
  }),
);
const pageExamples: TopicPage[] = templateInput.shape.section.options.flatMap(
  (section) =>
    (['zh', 'en'] as const).map((language) => ({ section, language })),
);
const reportExamples: ReportRetry[] = [
  { phase: 'parse', attempt: 1 },
  { phase: 'delivery', attempt: 1 },
  { phase: 'delivery', attempt: 7 },
];
const renewalExamples: Renewal[] = [240, 30, 0].flatMap((remainingSeconds) =>
  [true, false].map((hasRefreshToken) => ({
    tokenHost: 'login.example.invalid',
    profileId: 'primary',
    remainingSeconds,
    hasRefreshToken,
  })),
);
const exchangeExamples: Exchange[] = [
  {
    tokenHost: 'login.example.invalid',
    profileId: 'primary',
    grant: 'authorization_code',
  },
  {
    tokenHost: 'login.example.invalid',
    profileId: 'device',
    grant: 'device_code',
  },
];
const tokenEncoding = z.enum(['form', 'json']);
function credentialField(expected: string) {
  return z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
    .refine(
      (key) =>
        key === expected ||
        !/^(state|nonce|grant_type|client_id|client_secret|scope|redirect_uri|code|code_verifier|code_challenge|code_challenge_method|response_type|resource|audience|device_code|refresh_token|access_token|id_token|constructor|prototype)$/i.test(
          key,
        ),
    );
}
const catalogState = z.strictObject({
  status: z.enum(['never', 'running', 'succeeded', 'failed', 'interrupted']),
  enabled: z.boolean(),
  persistentFailure: z.boolean(),
  repairing: z.boolean(),
  running: z.boolean(),
});
export function catalogIndex(state: CatalogState) {
  return (
    catalogState.shape.status.options.indexOf(state.status) * 16 +
    Number(state.enabled) * 8 +
    Number(state.persistentFailure) * 4 +
    Number(state.repairing) * 2 +
    Number(state.running)
  );
}
export const catalogInput: CatalogInput = {
  states: catalogState.shape.status.options.flatMap((status) =>
    Array.from({ length: 16 }, (_, bits) => ({
      status,
      enabled: !!(bits & 8),
      persistentFailure: !!(bits & 4),
      repairing: !!(bits & 2),
      running: !!(bits & 1),
    })),
  ),
};
export const facts = {
  'collection-catalog': z.strictObject({
    states: z.array(catalogState).min(1).max(catalogInput.states.length),
  }),
  'topics-page': templateInput,
  'accounts-exchange': z.strictObject({
    tokenHost: z.string().min(1).max(253),
    profileId: z.string().min(1).max(128),
    grant: z.enum(['authorization_code', 'device_code']),
  }),
  'accounts-renewal': z.strictObject({
    tokenHost: z.string().min(1).max(253),
    profileId: z.string().min(1).max(128),
    remainingSeconds: z.number().int().min(0).max(900),
    hasRefreshToken: z.boolean(),
  }),
  'collection-retry': z.strictObject({
    sourceId: z.uuid(),
    sourceType: z.string().min(1).max(80),
    intervalSeconds: z.number().int().min(1).max(31536000),
    attempt: z.number().int().positive(),
    failureCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,199}$/),
  }),
  'report-retry': z.strictObject({
    phase: z.enum(['parse', 'delivery']),
    attempt: z.number().int().min(1).max(7),
  }),
  'repair-flow': repairFacts,
  'research-flow': researchFacts,
  repair: z.strictObject({
    sourceId: z.uuid(),
    sourceType: z.string().max(80),
    failureCode: z.string().max(200),
    consecutiveFailures: z.number().int().nonnegative(),
    failingMinutes: z.number().nonnegative(),
    changedCodeMinutes: z.number().nonnegative().optional(),
    retry: z
      .strictObject({
        attempts: z.number().int().min(1).max(4),
        modelInterrupted: z.boolean(),
        elapsedMinutes: z.number().nonnegative(),
      })
      .optional(),
  }),
  research: z.strictObject({
    taskId: z.uuid(),
    candidates: z.array(candidate).max(5),
  }),
};
export const code = z.string().min(1).max(65536);
function trial<K extends Id>(id: K) {
  return z.strictObject({ id: z.literal(id), code, sample: facts[id] });
}
export const policyTrial = z.discriminatedUnion('id', [
  trial('accounts-exchange'),
  trial('accounts-renewal'),
  trial('collection-retry'),
  trial('collection-catalog'),
  trial('topics-page'),
  trial('report-retry'),
  trial('repair-flow'),
  trial('research-flow'),
  trial('repair'),
  trial('research'),
]);
export const examples = {
  'topics-page': pageExamples[0],
  'collection-retry': collectionExamples[0],
  'collection-catalog': catalogInput,
  'accounts-exchange': exchangeExamples[0],
  'accounts-renewal': renewalExamples[0],
  'report-retry': reportExamples[0],
  'repair-flow': flowExamples['repair-flow'][0],
  'research-flow': flowExamples['research-flow'][0],
  repair: {
    sourceId: '11111111-1111-4111-8111-111111111111',
    sourceType: 'custom',
    failureCode: 'PARSE_ERROR',
    consecutiveFailures: 2,
    failingMinutes: 240,
  },
  research: {
    taskId: '11111111-1111-4111-8111-111111111111',
    candidates: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        name: 'Channel',
        host: 'example.invalid',
        contentKind: 'article',
        evidenceCount: 2,
        hasSource: false,
      },
    ],
  },
};
const retryExamples = [false, true].map((modelInterrupted) => ({
  ...examples.repair,
  retry: { attempts: 1, modelInterrupted, elapsedMinutes: 90 },
}));
export type Input = {
  'topics-page': TopicPage;
  'accounts-exchange': Exchange;
  'accounts-renewal': Renewal;
  'collection-retry': CollectionRetry;
  'collection-catalog': CatalogInput;
  'report-retry': ReportRetry;
  repair: Repair;
  research: Research;
  'repair-flow': RepairFlow;
  'research-flow': ResearchFlow;
};
export type Decision = {
  'topics-page': PageDraft;
  'accounts-exchange': ExchangeDecision;
  'accounts-renewal': RenewalDecision;
  'collection-retry': number;
  'collection-catalog': CatalogDecision;
  'report-retry': ReportDecision;
  repair: Admission;
  research: Selection;
  'repair-flow': RepairDecision;
  'research-flow': ResearchDecision;
};
export const invalid = () =>
  new CollectionError(
    'POLICY_INVALID',
    '规则执行失败或返回的决策无效，请用合成样本检查规则，或恢复上一版。',
  );

// These checks belong to named host slots. An overlapping field in two
// applications must never determine which decision contract is enforced.
export const validators: {
  [K in Id]: (input: Input[K], value: unknown) => Decision[K];
} = {
  'accounts-exchange': (current, value) => {
    return z
      .strictObject({
        encoding: tokenEncoding,
        codeField: credentialField(
          current.grant === 'device_code' ? 'device_code' : 'code',
        ),
      })
      .parse(value);
  },
  'accounts-renewal': (current, value) => {
    const choice = z
      .discriminatedUnion('action', [
        z.strictObject({ action: z.literal('reuse') }),
        z.strictObject({ action: z.literal('reauthorize') }),
        z.strictObject({
          action: z.literal('refresh'),
          refreshField: credentialField('refresh_token'),
          encoding: tokenEncoding.optional(),
        }),
      ])
      .parse(value);
    if (
      (choice.action === 'reuse' && current.remainingSeconds === 0) ||
      (choice.action === 'refresh' && !current.hasRefreshToken)
    )
      throw invalid();
    return choice;
  },
  'collection-catalog': (current, value) =>
    z
      .strictObject({
        failing: z.array(z.boolean()).length(current.states.length),
        searchFields: z
          .array(
            z.enum([
              'name',
              'url',
              'description',
              'type',
              'contentKind',
              'scheduleGroup',
            ]),
          )
          .min(1)
          .max(6)
          .refine((keys) => keys.length === new Set(keys).size),
        order: z.enum(['stored', 'name', 'failures']),
      })
      .parse(value),
  'collection-retry': (current, value) => {
    return z
      .number()
      .int()
      .min(current.intervalSeconds)
      .max(Math.max(current.intervalSeconds, 86400))
      .parse(value);
  },
  'topics-page': (_, value) =>
    z
      .strictObject({
        name: z.string().trim().min(1).max(120),
        html: z.string().trim().min(1).max(32000),
        css: z.string().max(16000),
      })
      .parse(value),
  'report-retry': (_, value) => {
    return z
      .union([z.number().int().min(10).max(3600), z.literal('stop')])
      .parse(value);
  },
  research: (current, value) => {
    const choices = z
      .array(
        z.union([
          z.string(),
          z.strictObject({
            id: z.string(),
            holdAfterVerification: z.literal(true),
          }),
        ]),
      )
      .max(current.candidates.length)
      .parse(value);
    const available = new Set(current.candidates.map((c) => c.id));
    for (const choice of choices)
      if (!available.delete(typeof choice === 'string' ? choice : choice.id))
        throw invalid();
    return choices;
  },
  'research-flow': researchDecision,
  'repair-flow': repairDecision,
  repair: (current, value) => {
    if (typeof value !== 'boolean') {
      const minutes = z.number().int().min(60).max(43200);
      const result = z
        .union([
          z.strictObject({
            retryAfterMinutes: minutes,
            changedCodeAfterMinutes: minutes.optional(),
          }),
          z.strictObject({
            retryAfterMinutes: minutes.optional(),
            changedCodeAfterMinutes: minutes,
          }),
        ])
        .parse(value);
      if (
        (result.retryAfterMinutes !== undefined && !current.retry) ||
        (result.changedCodeAfterMinutes !== undefined &&
          current.changedCodeMinutes === undefined)
      )
        throw invalid();
      return result;
    }
    return z.boolean().parse(value);
  },
};
export function policySamples(id: Id) {
  if (id === 'accounts-exchange') return exchangeExamples;
  if (id === 'accounts-renewal') return renewalExamples;
  if (id === 'collection-retry') return collectionExamples;
  if (id === 'collection-catalog')
    return [catalogInput, { states: [catalogInput.states[0]] }];
  if (id === 'topics-page') return pageExamples;
  if (id === 'report-retry') return reportExamples;
  if (id === 'repair')
    return [
      examples.repair,
      ...retryExamples,
      { ...examples.repair, changedCodeMinutes: 90 },
      { ...retryExamples[0], changedCodeMinutes: 30 },
    ];
  if (id === 'repair-flow' || id === 'research-flow') return flowExamples[id];
  const [candidate] = examples.research.candidates;
  return [
    examples.research,
    {
      taskId: examples.research.taskId,
      candidates: [
        candidate,
        {
          ...candidate,
          id: '33333333-3333-4333-8333-333333333333',
          name: 'New channel',
          host: 'new.example.invalid',
          evidenceCount: 1,
        },
      ],
    },
  ];
}
