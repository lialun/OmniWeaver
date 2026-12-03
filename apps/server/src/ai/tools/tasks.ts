import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import {
  collectionSelection,
  taskDefinitionSchema,
  taskDeclarations,
} from '../../tasks/contracts.ts';
import { taskPlatformTools } from '../../tasks/service.ts';
import { taskMcpInput } from '../../tasks/mcp.ts';
import {
  dataQuery,
  datasetName,
  dataKey,
  taskDataLimits,
} from '../../tasks/data.ts';
import type { PlatformServices, ToolAdder } from './index.ts';
export function registerTaskTools(
  options: PlatformServices,
  register: ToolAdder,
) {
  const add: ToolAdder = (
    name,
    title,
    description,
    input,
    annotations,
    effect,
    guidance,
    handler,
    output,
  ) =>
    register(
      name,
      title,
      description,
      input,
      annotations,
      effect,
      guidance,
      handler,
      output ?? z.object({}).passthrough(),
    );
  const tasks = () => {
    if (!options.tasks) throw new CollectionError('TASK_UNAVAILABLE');
    return options.tasks;
  };
  const mcp = () => {
    if (!options.taskMcp) throw new CollectionError('TASK_MCP_UNAVAILABLE');
    return options.taskMcp;
  };
  const guidance = { skills: ['omniweaver-overview'] };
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
    'task_data_list',
    'Search durable task data',
    'Read a task dataset across runs. query searches stored full text and title; where uses JSON containment (for example {tags:["robotics"]}). Defaults to dataset/key order. orderBy:{field:"updatedAt",direction:"desc"} reads recently changed records without scanning all data; ties use dataset/key. Pagination reflects live data, not a frozen snapshot. Results include run/node provenance. Empty dataset searches all datasets owned by that task.',
    dataQuery,
    read,
    'read',
    guidance,
    async (input) => tasks().dataList(input),
  );
  add(
    'task_data_get',
    'Read durable task record',
    'Read one task-owned dataset record and its producing run/node. Missing records return null. Dynamic tasks can read other tasks only through explicitly granted read tools.',
    z.object({ taskId: z.uuid(), dataset: datasetName, key: dataKey }).strict(),
    read,
    'read',
    guidance,
    async ({ taskId, dataset, key }) => ({
      record: await tasks().dataGet(taskId, dataset, key),
    }),
  );
  add(
    'tasks_contract',
    'Read processing task contract',
    'Read executable graph schema, guest API, allowed platform tools and an example. Read omniweaver-overview references/tasks.md before authoring. Verified negative business outcomes return normal JSON and do not trigger fault retries; ctx.fail declares execution/validation failure. Each node is typed TypeScript; graph edges are dependsOn. Single-node tasks may call AI with tools autonomously.',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({
      definition: z.toJSONSchema(taskDefinitionSchema, { io: 'input' }),
      declarations: taskDeclarations,
      platformTools: taskPlatformTools,
      dataLimits: taskDataLimits,
      componentDiscovery: 'platform_components',
      tableContract: 'tables_contract',
      bindingSources: ['input', 'event', 'step', 'item'],
      iterationOutput: {
        items: '[{index,status,output,errorCode,errorMessage?}]',
        succeeded: 'number',
        failed: 'number',
      },
      execution:
        'Eligible nodes execute serially in dependency order. when/equals controls routing, join all/any controls branch merges, and bounded forEach records per-item evidence within the same node budget. inputSchema/outputSchema and bindings enforce invocation data contracts. ctx.steps contains only direct dependencies. onCollection opts into new/changed content (enabled controls automatic dispatch); ctx.event contains item IDs and version hashes. New tasks start at the current change position, without historical backfill. Automatic batches are claimed atomically with their durable run snapshot. Failure never pauses automation. Failed automatic attempts receive up to two delayed retries (1 minute, then 5 minutes), alternating with new inputs. Pending retries survive restart and respect enabled and cancellation. Ordinary manual/debug runs do not retry automatically; an explicit failed retryRunId attempt does. Verified negative business outcomes finish normally without fault retries; guard dependent work using their outputs. ctx.fail declares execution/validation failure. ctx.retryOfRunId identifies any retry so old execution-failure markers cannot silently skip it; validated terminal business outcomes remain reusable. Use task_runs_get for retryAt, retryAttempt and retryOfRunId; enabled is the only automatic-run switch. An explicit manual input bypasses batch consumption for debugging. Data writes are task-owned and durable across runs; read them with task_data_list/get. Only declared conditions route branches. onTable subscribes to committed logical table changes with immutable row snapshots in ctx.tableEvent. Read tables_contract and platform_components for reusable resources and task-runtime grants. MCP calls need node.mcp grants; AI can call only node.tools.',
      example: {
        name: '总结指定来源的已采集条目',
        input: {
          sourceId: 'replace-with-a-real-source-uuid-from-sources_list',
        },
        nodes: [
          {
            id: 'read',
            name: '读取条目',
            tools: ['items_list'],
            code: "import type { TaskContext } from '@omniweaver/task'; export default async function(ctx: TaskContext) { const input = ctx.input as { sourceId: string }; return ctx.tools.call('items_list', { sourceId: input.sourceId, includeContent: true, limit: 20 }); }",
          },
          {
            id: 'summarize',
            name: '生成摘要',
            dependsOn: ['read'],
            code: "import type { TaskContext } from '@omniweaver/task'; export default async function(ctx: TaskContext) { return ctx.ai.run('用中文总结以下条目并保留原文链接：' + JSON.stringify(ctx.steps.read), { modelPurpose: 'general', modelUsage: 'content_summary' }); }",
          },
          {
            id: 'save',
            name: '保存结果',
            dependsOn: ['summarize'],
            code: "import type { TaskContext } from '@omniweaver/task'; export default async function(ctx: TaskContext) { return ctx.results.save('briefing', '信息摘要', ctx.steps.summarize); }",
          },
        ],
      },
    }),
  );
  add(
    'tasks_list',
    'List processing tasks',
    'List saved processing tasks, schedules and declared data handoffs. lastRun is the latest run of any trigger; lastAutomaticRun is the latest non-manual run and is not replaced by a later manual check. Use trigger, startedAt and run ID when explaining status. Separate from source discovery research tasks.',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({ items: await tasks().list() }),
  );
  add(
    'tasks_get',
    'Read processing task',
    'Read the current definition, latest runs and matching unacknowledged collection/table event backlogs. Verify sourceIds and trigger settings here; resolve channel names through source summaries. Use tasks_list for the latest automatic-run summary and task_runs_get for evidence from a specific run. Counts above 1000 are reported as 1000 plus more. Pending counts exclude batches already claimed by durable runs, including failed runs.',
    z.object({ taskId: z.uuid() }).strict(),
    read,
    'read',
    guidance,
    async ({ taskId }) => ({ taskId, ...(await tasks().get(taskId)) }),
  );
  add(
    'tasks_validate',
    'Validate processing task',
    'Validate graph IDs, dependencies, acyclicity, tool grants and compile every node without executing effects. Invalid definitions return valid=false and safe diagnostics for correction.',
    z.object({ definition: taskDefinitionSchema }).strict(),
    read,
    'read',
    guidance,
    async ({ definition }) => tasks().validate(definition),
  );
  add(
    'tasks_save',
    'Save processing task',
    'Create or replace a validated executable task. Updates require the current revision. enabled opts into automatic execution. onCollection selects committed content events. Failed runs remain in history while later inputs continue automatically. Expanding an existing collection scope retains its pending cursor and receipts; wait for any running batch to finish first. Narrowing or replacing the scope starts at the current position. Saving does not run a task.',
    z
      .object({
        taskId: z.uuid().optional(),
        revision: z.number().int().positive().optional(),
        resumeFromRunId: z
          .uuid()
          .optional()
          .describe(
            'Restore the collection cursor from this task’s own historical collection run before saving. Retained events may be processed again; pruned events are not recovered. Wait for active runs to finish.',
          ),
        definition: taskDefinitionSchema,
      })
      .strict(),
    { ...write, idempotentHint: false },
    'write',
    guidance,
    async ({ taskId, revision, definition, resumeFromRunId }) => {
      const saved = await tasks().save(
        definition,
        taskId,
        revision,
        resumeFromRunId,
      );
      return { taskId: saved.taskId, revision: saved.revision };
    },
  );
  add(
    'tasks_delete',
    'Delete processing task',
    'Delete a task and its history/results/datasets. Active runs must finish or be cancelled first.',
    z.object({ taskId: z.uuid() }).strict(),
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async ({ taskId }) => tasks().delete(taskId),
  );
  add(
    'tasks_run',
    'Run processing task',
    'Start a background run for the specified revision. Use a fresh UUID requestId; reuse it for the same submission to avoid duplicate effects. Input defaults to saved input. retryRunId explicitly retries this same task’s failed/cancelled/interrupted run with current code and its saved input; it never moves the automatic cursor and cannot be combined with other input overrides. Table and collection retry snapshots retain their original inputs; current scope and grants are checked again. A prior host-admitted collection cutoff proves only the same or a weaker cutoff after queue cleanup. Failed manual retries may receive the same bounded automatic follow-ups. collectionItemIds selects pending events without moving the automatic cursor. Set replayAcknowledged:true with an explicit selection to rerun retained acknowledged events under the current workflow and subscription scope, including this same task’s verifiable run snapshots after queue cleanup. A snapshot cannot establish a missing commit-time cutoff. The bound article-translation workflow can also accept explicit input:{itemIds:[...]} for eligible committed documents without old queue events; its code must support manual input, and current source, document-kind, activation and batch limits still apply. This is a manual run with no collection event or cursor acknowledgement. Saved data and external effects are not rolled back. Poll task_runs_get. Schedule and task continue independently of chat.',
    z
      .object({
        taskId: z.uuid(),
        revision: z.number().int().positive(),
        requestId: z.uuid(),
        collectionItemIds: collectionSelection.optional(),
        replayAcknowledged: z.boolean().optional(),
        retryRunId: z.uuid().optional(),
        input: z
          .json()
          .describe(
            'Actual JSON input value. Pass arrays and objects directly; do not JSON.stringify them. Omit to use saved input.',
          )
          .optional(),
      })
      .strict(),
    { ...write, openWorldHint: true },
    'write',
    guidance,
    async ({ taskId, ...input }) => tasks().start(taskId, input),
  );
  add(
    'task_runs_get',
    'Read processing run',
    'Read exact definition snapshot, per-node input/output/status/timing, tool trace and committed results. Cancellation/failure does not roll back saved results or external MCP effects.',
    z.object({ runId: z.uuid() }).strict(),
    read,
    'read',
    guidance,
    async ({ runId }) => {
      const value = await tasks().getRun(runId);
      return { taskId: value.run.taskId, runId, ...value };
    },
  );
  add(
    'task_runs_cancel',
    'Cancel processing run',
    'Cancel an active run or its pending automatic retry. Poll an active run until final. Cancelling does not roll back committed effects or disable automation; cancelled attempts do not automatically retry.',
    z.object({ runId: z.uuid() }).strict(),
    write,
    'write',
    guidance,
    async ({ runId }) => tasks().cancel(runId),
  );
  add(
    'task_mcp_list',
    'List task MCP connections',
    'List configured external Streamable HTTP MCP servers, without credentials.',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({ items: await mcp().list() }),
  );
  add(
    'task_mcp_save',
    'Save task MCP connection',
    'Create or update an external Streamable HTTP MCP connection. Changing its URL clears its token. Bearer credentials are entered only through the dedicated workbench form; never paste them in chat or task code. Network policy still applies.',
    z
      .object({ connectionId: z.uuid().optional(), input: taskMcpInput })
      .strict(),
    { ...write, idempotentHint: false },
    'write',
    guidance,
    async ({ connectionId, input }) => mcp().save(input, connectionId),
  );
  add(
    'task_mcp_tools',
    'Inspect external MCP tools',
    'Connect and list external tool schemas before declaring node.mcp grants. No remote tool is executed. OAuth/stdio servers are not supported by this connection type.',
    z.object({ connectionId: z.uuid() }).strict(),
    { ...read, openWorldHint: true },
    'read',
    guidance,
    async ({ connectionId }) => mcp().tools(connectionId),
  );
  add(
    'task_mcp_delete',
    'Delete task MCP connection',
    'Remove an external MCP connection and encrypted credential. Tasks referring to it will fail on their next call.',
    z.object({ connectionId: z.uuid() }).strict(),
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async ({ connectionId }) => mcp().delete(connectionId),
  );
}
