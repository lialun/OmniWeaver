import {workflowTools} from '../../applications/workflow-tools.ts';
import {toolAvailable} from '../../applications/catalog.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { taskQuestionInput, taskQuestionLookup, taskQuestionListInput } from '../../tasks/questions.ts';
import { z } from 'zod';
import {
  taskStartInput,
  taskDefinitionSchema,
  taskDeclarations,
  taskMcpToolName,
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
function workflowExample(options:PlatformServices){
  const starter=options.applications?.list().items.find(item=>item.id==='workflows' && item.state==='enabled')?.starters?.[0];
  if(starter)return {name:starter.title,input:{rows:[]},nodes:[{id:'start',name:starter.title,tools:[],code:starter.code}]};
  return {
        name:'计算销售总额',
        input:{units:4,price:3},
        nodes:[{
          id:'total',name:'合计',tools:[],
          code:"import type {TaskContext} from '@omniweaver/task'; export default function run(ctx: TaskContext){ const {units,price}=ctx.input as {units:number;price:number}; return {total:units*price}; }",
        }],
      };
}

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
  add('task_questions_ask', 'Ask workflow owner',
    'Persist one question per task/key and create a native AI conversation without calling a model. Supply previously extracted text evidence and optional original-image links; do not recognize the same images again just to ask. Repeated keys return the original question. Unknown identity is a normal waiting outcome, not ctx.fail. Notification and continuation belong to workflow code. Human chat replies are retained verbatim as replied, not confirmed facts.',
    taskQuestionInput, write, 'write', guidance,
    async (input, ctx) => {
      if (!options.taskQuestions) throw new CollectionError('TASK_UNAVAILABLE');
      return options.taskQuestions.ask(input, ctx?.taskRun);
    }, z.object({}).passthrough());
  add('task_questions_get', 'Read workflow question',
    'Read one task/key question and latest persisted human reply. Task execution may access only its own questions. Interpret the answer with its evidence and scope; a clarification or unknown answer does not confirm identity. Cache interpretation by answer.messageId and processing/context version. Reading does not run a model or resume work.',
    taskQuestionLookup, read, 'read', guidance,
    async ({taskId,key}, ctx) => {
      if (!options.taskQuestions) throw new CollectionError('TASK_UNAVAILABLE');
      return options.taskQuestions.get(taskId,key,ctx?.taskRun);
    }, z.object({}).passthrough());
  add('task_questions_list', 'List workflow questions',
    'List recent questions and human replies for a task. Workflow code may check these on its existing schedule to continue waiting work without retaining a sandbox. Waiting does not block other inputs. Reply status alone is not business resolution.',
    taskQuestionListInput, read, 'read', guidance,
    async ({taskId,limit}, ctx) => {
      if (!options.taskQuestions) throw new CollectionError('TASK_UNAVAILABLE');
      return options.taskQuestions.list(taskId,limit,ctx?.taskRun);
    }, z.object({}).passthrough());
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
    z.object({ taskId: z.uuid().toLowerCase(), dataset: datasetName, key: dataKey }).strict(),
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
    'Read the executable graph and event contract, guest API, allowed platform tools and an example. Only explicitly enabled pure application computations appear here. Include their exact names in node.tools and check their live input schemas before use. Use onTable.where for filtered business events. onSourceFailure delivers only sourceId, sourceRunId and failureCode for a new collection failure through ctx.input. Read omniweaver-overview references/tasks.md before authoring. Verified negative business outcomes return normal JSON and do not trigger fault retries; ctx.fail declares execution/validation failure. Provide exactly one of code or modelCall per node. modelCall can send explicit input bindings without holding a workflow sandbox. Graph edges are dependsOn. Bind reviewed instance methods via modelCall.skills with id and revision. Explicit useTools and node.tools constrain the assistant. service.starter also registers a native MCP prompt.',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({
      definition: z.toJSONSchema(taskDefinitionSchema, { io: 'input' }),
      declarations: taskDeclarations,
      platformTools: [...taskPlatformTools.filter(name=>toolAvailable(options.applications,name)&&options.applications?.workflowToolAvailable(name)!==false),
        ...(options.applications?.operations?.().workflow??[])],
      documentEventTools:Object.keys(workflowTools).filter(name=>workflowTools[name].documentEvent && options.applications?.workflowToolAvailable(name)!==false),
      dataLimits: taskDataLimits,
      modelStep: {
        id:'summarize',name:'Summarize the supplied input',
        modelCall:{prompt:'Summarize the supplied documents and preserve source URLs.',includeInput:true,modelPurpose:'general',modelUsage:'content_summary'},
      },
      componentDiscovery: 'platform_components',
      tableContract: 'tables_contract',
      bindingSources: ['input', 'event', 'step', 'item'],
      iterationOutput: {
        items: '[{index,status,output,errorCode,errorMessage?}]',
        succeeded: 'number',
        failed: 'number',
      },
      execution:
        'Eligible nodes execute serially in dependency order. when/equals controls routing, join all/any controls branch merges, and bounded forEach records per-item evidence within the same node budget. inputSchema/outputSchema and bindings enforce invocation data contracts. ctx.steps contains only direct dependencies. onCollection opts into new/changed content (enabled controls automatic dispatch); ctx.event contains item IDs and version hashes. New tasks start at the current change position, without historical backfill. Automatic batches are claimed atomically with their durable run snapshot. Failure never pauses automation. Failed automatic attempts use retryMinutes (default [5,25], [] disables automatic recovery), alternating with new inputs. Pending retries survive restart and respect enabled and cancellation. Ordinary manual/debug runs do not retry automatically; an explicit failed retryRunId attempt does. Verified negative business outcomes finish normally without fault retries; guard dependent work using their outputs. ctx.fail declares execution/validation failure. ctx.retryOfRunId identifies any retry so old execution-failure markers cannot silently skip it; validated terminal business outcomes remain reusable. Use task_runs_get for retryAt, retryAttempt and retryOfRunId; enabled is the only automatic-run switch. An explicit manual input bypasses batch consumption for debugging. Data writes are task-owned and durable across runs; read them with task_data_list/get. Only declared conditions route branches. onTable subscribes to committed logical table events. where uses JSON containment before select projects each immutable change into ctx.tableEvent. Changing where starts a new scope at the current position. Read tables_contract and platform_components for reusable resources and task-runtime grants. MCP calls need node.mcp grants; AI can call only node.tools.',
      example: workflowExample(options),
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
    z.object({ taskId: z.uuid().toLowerCase() }).strict(),
    read,
    'read',
    guidance,
    async ({ taskId }) => ({ taskId, ...(await tasks().get(taskId)) }),
  );
  add(
    'tasks_delete',
    'Delete processing task',
    'Delete the reviewed revision of an unused task and its history/results/datasets. On conflict reread and reassess before deleting. Detach page actions, topic, publication, translation and dataset references after migrating retained data. Its own active runs and active dataset consumers must finish or be cancelled first.',
    z.object({ taskId: z.uuid().toLowerCase(), revision: z.number().int().positive() }).strict(),
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async ({ taskId, revision }) => tasks().delete(taskId, revision),
  );
  add(
    'tasks_run',
    'Run processing task',
    'Start a background run for the specified revision. Use a fresh UUID requestId; reuse it for the same submission to avoid duplicate effects. Input defaults to saved input. retryRunId explicitly retries this same task’s failed/cancelled/interrupted run with current code and its saved input; it never moves the automatic cursor and cannot be combined with other input overrides. Table and collection retry snapshots retain their original inputs; current scope and grants are checked again. A prior host-admitted collection cutoff proves only the same or a weaker cutoff after queue cleanup. Failed manual retries may receive the same bounded automatic follow-ups. collectionItemIds selects pending events without moving the automatic cursor. Set replayAcknowledged:true with an explicit selection to rerun retained acknowledged events under the current workflow and subscription scope, including this same task’s verifiable run snapshots after queue cleanup. A snapshot cannot establish a missing commit-time cutoff. The bound article-translation workflow can also accept explicit input:{itemIds:[...]} for eligible committed documents without old queue events; its code must support manual input, and current source, document-kind, activation and batch limits still apply. This is a manual run with no collection event or cursor acknowledgement. Saved data and external effects are not rolled back. Poll task_runs_get. Schedule and task continue independently of chat.',
    taskStartInput.extend({taskId:z.uuid().toLowerCase()}),
    { ...write, openWorldHint: true },
    'write',
    guidance,
    async ({ taskId, ...input }) => tasks().start(taskId, input),
  );
  add(
    'task_runs_get',
    'Read processing run',
    'Read exact definition snapshot, per-node input/output/status/timing, tool trace and committed results. Cancellation/failure does not roll back saved results or external MCP effects.',
    z.object({ runId: z.uuid().toLowerCase() }).strict(),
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
    z.object({ runId: z.uuid().toLowerCase() }).strict(),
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
      .object({ connectionId: z.uuid().toLowerCase().optional(), input: taskMcpInput })
      .strict(),
    { ...write, idempotentHint: false },
    'write',
    guidance,
    async ({ connectionId, input }) => mcp().save(input, connectionId),
  );
  add(
    'task_mcp_tools',
    'Inspect external MCP tools',
    'Connect and inspect external tool schemas before declaring node.mcp grants. Inventory is bounded to 200 tools, 512 KiB and 200 pages; truncated means incomplete. Set toolName to read that exact tool, including one beyond the inventory limit; its resourceUri provides complete versioned reads through platform_resources_read. No remote tool is executed. OAuth/stdio servers are not supported by this connection type.',
    z.object({ connectionId: z.uuid().toLowerCase(), toolName: taskMcpToolName.optional() }).strict(),
    { ...read, openWorldHint: true },
    'read',
    guidance,
    async ({ connectionId, toolName }, ctx) => mcp().tools(connectionId, ctx?.signal, toolName),
  );
  add(
    'task_mcp_delete',
    'Delete task MCP connection',
    'Remove an external MCP connection and encrypted credential. Tasks referring to it will fail on their next call.',
    z.object({ connectionId: z.uuid().toLowerCase() }).strict(),
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async ({ connectionId }) => mcp().delete(connectionId),
  );
}
