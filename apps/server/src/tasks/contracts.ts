import { resourceBindings } from './resource-bindings.ts';
import {instanceSkillId} from '../ai/guidance.ts';
import { serviceDefinition, appSettings } from './services.ts';
import {modelPurpose, modelUsage} from '../ai/llm/settings.ts';
import { calendarSchedule } from './schedule.ts';
import { z } from 'zod';
import type { CompileContract, JsonValue } from '@omniweaver/runtime';
import { datasetName } from './data.ts';
import { jsonSchema } from './json-schema.ts';
import { tableId, resultField } from '../tables/service.ts';
import { browserOriginSchema } from '@omniweaver/collector-sdk/contracts';

/** External names are opaque identities, shared with exact MCP inspection. */
export const taskMcpToolName = z.string().min(1).max(200);

export const taskBinding = z
  .object({
    source: z.enum(['input', 'event', 'step', 'item']),
    nodeId: z.string().optional(),
    path: z.string().max(300).default(''),
  })
  .strict();

export const collectionSelection = z
  .array(z.uuid().toLowerCase())
  .min(1)
  .max(20)
  .refine((ids) => new Set(ids).size === ids.length)
  .describe(
    'Run only committed changes for these item IDs, pending by default. Leaves the automatic subscription cursor unchanged. replayAcknowledged explicitly includes retained acknowledged events within the current subscription scope.',
  );

/** One ingress contract for host, HTTP and tool admission. UUID identity is
 * canonical before locks, in-memory state and persisted request comparison. */
export const taskStartInput = z.strictObject({
  revision: z.number().int().positive(),
  requestId: z.uuid().toLowerCase(),
  input: z
    .json()
    .describe(
      'Actual JSON input value. Pass arrays and objects directly; do not JSON.stringify them. Omit to use saved input.',
    )
    .optional(),
  collectionItemIds: collectionSelection.optional(),
  replayAcknowledged: z.boolean().optional(),
  retryRunId: z.uuid().toLowerCase().optional(),
});
export type TaskStartInput = z.infer<typeof taskStartInput>;

export const taskModelOptions = z.strictObject({
  maxSteps: z.number().int().min(1).max(16).default(8),
  useTools: z.boolean().default(true),
  maxTokens: z.number().int().min(1).default(8192),
  responseFormat: z.literal('json_object').optional(),
  imageAssetIds: z
    .array(z.string().regex(/^[0-9a-f]{64}$/))
    .max(16)
    .default([]),
  modelProfileId: z.uuid().toLowerCase().optional(),
  modelPurpose: modelPurpose.optional(),
  modelUsage: modelUsage.optional(),
});

export const topicBinding = z.strictObject({
  id: z.uuid().toLowerCase(),
  revision: z.number().int().positive(),
}).describe('Only on creation. Attach the new workflow to this topic atomically using its current revision.');
export type TopicBinding = z.infer<typeof topicBinding>;

export const taskDefinitionSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z
      .string()
      .max(4000)
      .default('')
      .describe(
        'Concise business purpose: what input this workflow handles, what it does and what result it produces. Do not merely repeat its name.',
      ),
    scope: z
      .enum(['platform', 'other', 'example'])
      .optional()
      .describe(
        'Explicit shared platform capability or other workflow. Topic association is independent. Never infer platform ownership from a name or missing topic.',
      ),
    resourceBindings:resourceBindings.optional(),
    appSettings: appSettings.optional(),
    service: serviceDefinition.optional().describe('Publish this revision as an authenticated business API and native operator tool. Omit on full replacement to withdraw. Independent of automatic scheduling.'),
    enabled: z.boolean().default(false),
    dataFlow: z
      .object({
        inputs: z.array(tableId).max(32).default([]),
        datasetInputs: z
          .array(
            z
              .object({
                taskId: z.uuid().toLowerCase(),
                dataset: datasetName,
                title: z.string().trim().min(1).max(120).optional(),
              })
              .strict(),
          )
          .max(16)
          .optional(),
        outputs: z.array(tableId).max(32).default([]),
        inputDescription: z
          .string()
          .trim()
          .max(1000)
          .default('')
          .describe(
            'Business meaning of the actual input and trigger condition. Start with a concise condition or action for the map caption; keep source scope and prerequisites grounded in the saved configuration. This description does not create a trigger.',
          ),
        outputDescription: z
          .string()
          .trim()
          .max(1000)
          .default('')
          .describe(
            'Business meaning of what this workflow saves or supplements and where it is read. Start with a concise action for the map caption; distinguish initial availability from later enrichment. This description does not perform writes or prove execution.',
          ),
      })
      .strict()
      .optional()
      .describe(
        'Declared business data flow for graph/inspection. Table inputs describe reads, outputs describe writes; does not grant access, establish exclusive publisher ownership, change triggers or prove execution. Omit internal checkpoint tables unless they are an intended business handoff.',
      ),
    onSchedule: calendarSchedule.optional(),
    onSourceFailure:z.strictObject({
      sourceIds:z.array(z.uuid().toLowerCase()).max(1000).default([]).transform(ids=>[...new Set(ids)].sort()),
    }).optional().describe('Observe new failed collection runs after enabling. Empty sourceIds covers all sources. ctx.input receives sourceId, sourceRunId and failureCode only. No logs, credentials or extra tool permissions.'),
    inputSchema: jsonSchema.optional(),
    onTable: z
      .object({
        tableId,
        where: z.record(resultField, z.json()).refine(
          value=>Object.keys(value).length>0 && JSON.stringify(value).length<=4000,
        ).optional().describe('Match JSON containment against each committed event value before select projection. For example {"kind":"order.paid"}. Filter edits start a new subscription at the current table change position.'),
        select:z.array(resultField).min(1).max(40).optional(),
        operations: z
          .array(z.enum(['put', 'delete']))
          .min(1)
          .default(['put', 'delete']),
        batchSize: z.number().int().min(1).max(20).default(5),
        recentWindowSeconds: z
          .number()
          .int()
          .min(60)
          .max(604800)
          .optional()
          .describe(
            'Prefer recent committed table changes for three batches, then one oldest pending batch. Durable receipts preserve older work and successful priority consumption across restarts.',
          ),
      })
      .strict()
      .optional(),
    onCollection: z
      .object({
        sourceIds: z
          .array(z.uuid().toLowerCase())
          .max(200)
          .default([])
          .describe(
            'Collection source filter. Use verified source UUIDs for selected channels. Empty or omitted accepts all sources, including sources added later. Topic membership does not restrict this filter.',
          ),
        prioritySourceIds: z
          .array(z.uuid().toLowerCase())
          .max(200)
          .transform((ids) => [...new Set(ids)].sort())
          .optional()
          .describe(
            'Process these sources ahead of ordinary unacknowledged collection events.',
          ),
        recentWindowSeconds: z
          .number()
          .int()
          .min(60)
          .max(604800)
          .optional()
          .describe(
            'Prefer commits from this recent window for three batches, then process one oldest pending batch. Keeps the same cursor and durable receipts; mutually exclusive with prioritySourceIds.',
          ),
        committedSince: z.iso
          .datetime({ offset: true })
          .optional()
          .describe(
            'Only consume collection changes committed at or after this timestamp. Explicit runs may still process older items.',
          ),
        onlyNew: z.boolean().optional(),
        contentKinds: z
          .array(z.enum(['document', 'message', 'record']))
          .min(1)
          .default(['document']),
        batchSize: z.number().int().min(1).max(20).default(5),
      })
      .strict()
      .refine(
        (value) =>
          !value.recentWindowSeconds || !value.prioritySourceIds?.length,
        {
          path: ['recentWindowSeconds'],
          message:
            'Choose a recent window or explicit source priority, not both.',
        },
      )
      .optional(),
    retryMinutes:z.array(z.number().int().min(5).max(1440)).max(2).optional().describe(
      'Automatic follow-up delays after execution failure or interruption, counted from each failure. Omit for [5,25], [] for none. Does not retry ordinary manual runs or change the input cursor.'
    ),
    intervalSeconds: z.number().int().min(60).max(31_536_000).default(86400),
    timeoutSeconds: z.number().int().min(1).max(3600).default(600),
    input: z
      .json()
      .describe(
        'Actual default JSON input. Pass arrays and objects directly, not JSON-encoded strings.',
      )
      .default(null),
    datasets: z
      .array(
        z
          .object({
            name: datasetName,
            title: z.string().trim().min(1).max(100),
            description: z.string().max(500).default(''),
            columns: z
              .array(
                z
                  .object({
                    field: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_.]{0,100}$/),
                    label: z.string().min(1).max(80),
                    valueLabels: z
                      .record(z.string().max(100), z.string().max(100))
                      .optional(),
                  })
                  .strict(),
              )
              .max(8)
              .default([]),
          })
          .strict(),
      )
      .max(16)
      .default([]),
    nodes: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/),
            name: z.string().trim().min(1).max(120),
            description: z
              .string()
              .max(2000)
              .default('')
              .describe(
                'Short explanation of the node input, action and result, grounded in its code and dependencies. Do not merely repeat its name.',
              ),
            inputSchema: jsonSchema.optional(),
            outputSchema: jsonSchema.optional(),
            bindings: z
              .record(z.string().min(1).max(100), taskBinding)
              .optional(),
            when: z
              .object({
                nodeId: z.string(),
                path: z.string().max(300).default(''),
                equals: z.json(),
              })
              .strict()
              .optional(),
            join: z.enum(['all', 'any']).default('all'),
            forEach: z
              .object({
                source: taskBinding,
                maxItems: z.number().int().min(1).max(100).default(20),
                onError: z.enum(['stop', 'continue']).default('stop'),
              })
              .strict()
              .optional(),
            tables: z
              .array(
                z
                  .object({
                    id: tableId,
                    access: z.enum(['read', 'write', 'manage']),
                  })
                  .strict(),
              )
              .max(32)
              .default([]),
            createTables: z.boolean().default(false),
            outputFields: z
              .array(z.string().min(1).max(100))
              .max(12)
              .default([]),
            dependsOn: z.array(z.string()).max(32).default([]),
            code: z.string().min(1).max(65536).optional().describe('TypeScript entry. Supply exactly one of code or modelCall.'),
            modelCall: taskModelOptions.extend({
              skills:z.array(z.strictObject({id:instanceSkillId,revision:z.uuid()})).min(1).max(12)
                .refine(entries=>new Set(entries.map(entry=>entry.id)).size===entries.length)
                .optional().describe('Exact approved instance Skill revisions for this assistant step. Resolve IDs through settings_guidance_get. Changes require explicit rebinding. Skills grant no tools.'),
              prompt:z.string().trim().min(1).max(65536),
              includeInput:z.boolean().default(false),
              useTools:z.boolean().default(false),
            }).optional().describe('Host model step, no workflow guest while waiting. Set includeInput to send the resolved step input only. Bind dependent fields explicitly. responseFormat json_object returns a parsed object.'),

            tools: z.array(z.string().min(1).max(120)).max(24).default([]),
            browserSourceIds: z
              .array(z.uuid().toLowerCase())
              .max(20)
              .optional()
              .describe(
                'Explicit source-authenticated browser grant for collection or table subscriptions. Collection grants must also appear in onCollection.sourceIds. Runs with a collection event, including manual launches and retries, may use only sources in that event; table rows cannot expand the declared grant. Sessions stay on the source origin and allow page interaction and snapshots only.',
              ),
            httpAuthConnectionIds: z
              .array(z.uuid().toLowerCase())
              .max(8)
              .optional()
              .describe(
                'Explicit managed connection grants for authenticated HTTP. Connection network policy and credential destinations still apply; credentials stay host-owned.',
              ),
            browserFrameOrigins: z
              .array(browserOriginSchema)
              .max(8)
              .optional()
              .describe(
                'Additional origins allowed only for embedded frames in source-authenticated browser sessions. Requires browserSourceIds; top-level navigation remains source-bound.',
              ),
            mcp: z
              .array(
                z
                  .object({
                    connectionId: z.uuid().toLowerCase(),
                    bindingId: z.uuid().toLowerCase().optional().describe(
                      'Stable ID used by ctx.mcp.call when moving a workflow. Set connectionId to the owner-approved local destination. Without bindingId the code calls connectionId directly.',
                    ),
                    tools: z.array(taskMcpToolName).min(1).max(24),
                  })
                  .strict(),
              )
              .max(8)
              .default([]),
            timeoutSeconds: z.number().int().min(1).max(600).default(300),
            maxCalls:z.number().int().min(1).max(512).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(32),
  })
  .strict();
export type TaskDefinition = z.output<typeof taskDefinitionSchema>;
export type TaskToolRun = {
  id: string;
  taskId: string;
  itemIds: string[];
  replayAcknowledged?: boolean;
  manualSelection?: boolean;
};

export interface ProcessingTask {
  id: string;
  revision: number;
  definition: TaskDefinition;
  nextRunAt: string;
  createdAt: string;
  updatedAt: string;
  collectionCursor: string;
  tableCursor: string;
}
export interface TableEvent {
  kind: 'table';
  tableId: string;
  after: string;
  through: string;
  priority?: boolean;
  changes: Array<{
    sequence: string;
    key: string;
    operation: 'put' | 'delete';
    value: JsonValue;
  }>;
}
export interface CollectionEvent {
  after: string;
  through: string;
  priority?: boolean;
  selection?: string[];
  replayAcknowledged?: boolean;
  changes: Array<{
    sequence: string;
    itemId: string;
    sourceId: string;
    contentHash: string;
    contentKind: string;
    isNew?: boolean;
  }>;
}
export type StepStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'skipped';
export interface TaskEvent {
  name: string;
  status: 'running' | 'succeeded' | 'failed';
  startedAt: string;
  finishedAt: string | null;
}
export interface TaskStep {
  nodeId: string;
  status: StepStatus;
  input: JsonValue | null;
  output: JsonValue | null;
  startedAt: string | null;
  finishedAt: string | null;
  errorCode: string | null;
  errorMessage?: string | null;
  skipReason?: string;
  iterations?: Array<{
    index: number;
    status: 'succeeded' | 'failed';
    input: JsonValue;
    output: JsonValue | null;
    errorCode: string | null;
    errorMessage?: string;
  }>;
  events: TaskEvent[];
}
export interface TaskRun {
  itemFailures?: number;
  id: string;
  taskId: string;
  revision: number;
  definition: TaskDefinition;
  requestId: string;
  retryOfRunId?: string;
  retryAttempt?: number;
  retryLimit?:number;
  retryAt?: string | null;
  trigger: 'manual' | 'schedule' | 'collection' | 'table' | 'retry' | 'source_failure';
  collectionEvent: CollectionEvent | null;
  tableEvent?: TableEvent | null;
  scheduleEvent?: { scheduledAt: string; timeZone: string } | null;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  input: JsonValue;
  steps: TaskStep[];
  errorCode: string | null;
  startedAt: string;
  finishedAt: string | null;
}
export interface TaskResult {
  id: string;
  runId: string;
  taskId: string;
  nodeId: string;
  key: string;
  title: string;
  content: JsonValue;
  createdAt: string;
}

/** Both the graph and the executor use these edges; array order only breaks ties. */
export function orderedNodes(definition: TaskDefinition) {
  const ids = new Set(definition.nodes.map((n) => n.id));
  if (ids.size !== definition.nodes.length)
    throw new Error('TASK_GRAPH_INVALID');
  for (const n of definition.nodes) {
    const bindings = [
      ...Object.values(n.bindings ?? {}),
      ...(n.forEach ? [n.forEach.source] : []),
    ];
    if (
      (n.when && !n.dependsOn.includes(n.when.nodeId)) ||
      bindings.some(
        (b) =>
          b.source === 'step' && (!b.nodeId || !n.dependsOn.includes(b.nodeId)),
      ) ||
      bindings.some((b) => b.source !== 'step' && b.nodeId) ||
      n.forEach?.source.source === 'item'
    )
      throw new Error('TASK_GRAPH_INVALID');
    if (
      new Set(n.dependsOn).size !== n.dependsOn.length ||
      n.dependsOn.some((id) => !ids.has(id) || id === n.id)
    )
      throw new Error('TASK_GRAPH_INVALID');
  }
  const done = new Set<string>();
  const ordered: TaskDefinition['nodes'] = [];
  while (ordered.length < definition.nodes.length) {
    const next = definition.nodes.find(
      (n) => !done.has(n.id) && n.dependsOn.every((id) => done.has(id)),
    );
    if (!next) throw new Error('TASK_GRAPH_INVALID');
    ordered.push(next);
    done.add(next.id);
  }
  return ordered;
}
export const taskDeclarations = `
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface TaskContext {
  /** Workflow admission identity. Stable on repeated submission, new for explicit retries. */
  requestId: string;
  input: Json;
  runInput: Json;
  settings: Readonly<Record<string, string | number | boolean>>;
  retryOfRunId: string | null;
  item: Json;
  index: number | null;
  steps: Record<string, Json>;
  event: { after: string; through: string; priority?: boolean; selection?: string[]; replayAcknowledged?: boolean; changes: { sequence: string; itemId: string; sourceId: string; contentHash: string; contentKind: string; isNew?: boolean }[] } | null;
  scheduleEvent: {scheduledAt:string;timeZone:string} | null;
  tableEvent: {kind:'table';tableId:string;after:string;through:string;priority?:boolean;changes:{sequence:string;key:string;operation:'put'|'delete';value:Json}[]} | null;
  ai: { run(prompt: string, options?: { maxSteps?: number; useTools?: boolean; maxTokens?: number; responseFormat?: 'json_object'; imageAssetIds?: string[]; modelProfileId?: string; modelPurpose?: 'general' | 'advanced' | 'decision'; modelUsage?: string }): Promise<string> };
  /** Execution/validation failure; automatic attempts may retry. Return verified negative business outcomes as normal JSON instead. */
  fail(code: string, message: string): Promise<never>;
  tools: { call(name: string, input: Json): Promise<Json> };
  mcp: { call(connectionId: string, name: string, input: Record<string, Json>): Promise<Json> };
  results: { save(key: string, title: string, content: Json): Promise<Json> };
  data: {
    get(dataset: string, key: string): Promise<Json>;
    list(query?: { dataset?: string; query?: string; where?: { [key: string]: Json }; limit?: number; offset?: number; orderBy?: {field: 'updatedAt'; direction?: 'asc' | 'desc'} }): Promise<Json>;
    put(dataset: string, key: string, entry: { title: string; value: Json; text?: string }): Promise<Json>;
    delete(dataset: string, key: string): Promise<Json>;
  };
}
`;
export const taskContract: CompileContract = {
  moduleName: '@omniweaver/task',
  declarations: taskDeclarations,
  entryCheck: `import run from './entry.js'; import type { TaskContext, Json } from '@omniweaver/task'; const check: (ctx: TaskContext) => Json | Promise<Json> = run;`,
};
export const taskContextFactory = `(input, call) => ({
  settings: Object.freeze(input.settings ?? {}),
  requestId: input.requestId, retryOfRunId: input.retryOfRunId ?? null, input: input.input, runInput: Object.hasOwn(input,'runInput') ? input.runInput : input.input, item: Object.hasOwn(input,'item') ? input.item : input.index === null || input.index === undefined ? null : input.input, index: input.index ?? null, steps: input.steps, event: input.event ?? null, tableEvent: input.tableEvent ?? null, scheduleEvent: input.scheduleEvent ?? null,
  ai: { run: (prompt, options) => call('ai', [prompt, options ?? {}]) },
  fail: (code, message) => call('fail', [code, message]),
  tools: { call: (name, args) => call('tool', [name, args]) },
  mcp: { call: (connectionId, name, args) => call('mcp', [connectionId, name, args]) },
  results: { save: (key, title, content) => call('result', [key, title, content]) },
  data: {
    get: (dataset, key) => call('dataGet', [dataset, key]),
    list: (query) => call('dataList', [query ?? {}]),
    put: (dataset, key, entry) => call('dataPut', [dataset, key, entry]),
    delete: (dataset, key) => call('dataDelete', [dataset, key])
  }
})`;

export const taskSelectionSchema = z
  .object({
    taskId: z.uuid().toLowerCase(),
    revision: z.number().int().positive(),
    runId: z.uuid().toLowerCase().optional(),
    nodeId: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,47}$/)
      .optional(),
    action: z.string().max(40),
  })
  .strict();
export type TaskSelection = z.infer<typeof taskSelectionSchema>;

export type TaskRunSummary = Pick<
  TaskRun,
  | 'id'
  | 'taskId'
  | 'revision'
  | 'status'
  | 'trigger'
  | 'errorCode'
  | 'startedAt'
  | 'finishedAt'
  | 'itemFailures'
  | 'retryOfRunId'
  | 'retryLimit'
  | 'retryAttempt'
  | 'retryAt'
>;
export interface TaskSummary {
  scope?: TaskDefinition['scope'];
  lastRun: Pick<
    TaskRun,
    | 'id'
    | 'status'
    | 'startedAt'
    | 'itemFailures'
    | 'trigger'
    | 'errorCode'
    | 'retryAt'
    | 'retryLimit'
  | 'retryAttempt'
    | 'retryOfRunId'
  > | null;
  lastAutomaticRun: Pick<
    TaskRun,
    | 'id'
    | 'status'
    | 'startedAt'
    | 'trigger'
    | 'errorCode'
    | 'retryAt'
    | 'retryLimit'
  | 'retryAttempt'
  > | null;
  dataFlow?: TaskDefinition['dataFlow'];
  id: string;
  revision: number;
  name: string;
  topic?: { id: string; name: string };
  description: string;
  enabled: boolean;
  nodeCount: number;
  intervalSeconds: number;
  nextRunAt: string;
  updatedAt: string;
  onCollection?: TaskDefinition['onCollection'];
  onTable?: TaskDefinition['onTable'];
  onSourceFailure?: TaskDefinition['onSourceFailure'];
  onSchedule?: TaskDefinition['onSchedule'];
}
