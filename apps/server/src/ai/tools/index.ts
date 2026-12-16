import {applicationErrors} from '../../applications/bindings/grants.ts';
import {legacyOperations} from '../../applications/bindings/legacy.ts';
import {operationRead,operationTrial,operationChange} from '../../applications/operation-edits.ts';
import {registerBindings} from '../../applications/bindings/index.ts';
import {inputShape,projectionData,runOperation,prepareWrite} from '../../applications/operations.ts';
import {registerMarketplace} from './marketplace.ts';
import {applicationId} from '../../applications/packages.ts';
import {type ApplicationUpdates,updateRequest} from '../../applications/updates.ts';
import { type Applications, applicationChange, guidanceAvailable, guardCatalogRead, toolAvailable } from '../../applications/catalog.ts';
import type {PolicyService} from '../../policies/service.ts';
import { registerPublication, registerServiceTools } from './services.ts';
import type { PublishedService } from '../../tasks/services.ts';
import { searchRank, searchTerms } from './search.ts';
import {scene, methodFiles,methodId,createGuidanceService, guidanceId, guidanceChange, instanceSkills, loadGuidance} from '../guidance.ts';
import { modelAdapterContract } from '../llm/adapters.ts';
import { textPrefix } from '@omniweaver/runtime';
import { withUsageRuntime } from '../usage.ts';
import { registerFeedbackTools } from './feedback.ts';
import type { FeedbackService } from '../feedback.ts';
import { registerUsageTools } from './usage.ts';
import type { AiUsageService } from '../usage.ts';
import { registerTaskTools } from './tasks.ts';
import { registerTableTools } from './tables.ts';
import type { TopicService } from '../../topics/service.ts';
import { componentCatalog } from './components.ts';
import { registerNetworkTools } from './network.ts';
import type { TableService } from '../../tables/service.ts';
import type { TaskService } from '../../tasks/service.ts';
import type { TaskMcpService } from '../../tasks/mcp.ts';
import type { ReportService } from '../../report/service.ts';
import type { CollectorEngine } from '@omniweaver/collector-engine';
import {
  CollectionError,
  collectorContract,
} from '@omniweaver/collector-engine';
import {
  authComputationSchema,
  authDefinitionSchema,
  authEventSchema,
  authInteractionSchema,
  authOutputSchema,
} from '@omniweaver/collector-sdk/auth';
import { authDeclarations } from '@omniweaver/collector-sdk/auth/host';
import type { AssetStore } from '@omniweaver/collector-sdk/host';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { publicToolError, uuid } from './common.ts';
import type { AuthService } from '../../auth/service.ts';
import { CAPABILITIES, authSessionLimits, authEventOutputBytes } from '../../auth/validation.ts';
import type { PlatformBrowserService } from '../../browser/service.ts';
import type { AuthStore } from '../../persistence/auth-store.ts';
import type { ConversationStore } from '../../persistence/conversation-store.ts';
import type { McpStore } from '../../persistence/mcp-store.ts';
import type { SecretStore } from '../../persistence/secrets.ts';
import type { SettingsStore } from '../../persistence/settings.ts';
import { chatLanguageSection } from '../context.ts';
import { getPlatformLanguage } from '../../persistence/settings.ts';
import type { RepairService } from '../../repair/host.ts';
import type { SourceService } from '../../source/service.ts';
import type { AdapterService } from '../../source/adapters.ts';
import type { ResearchService } from '../../research/host.ts';
import type { LlmClient } from '../llm/client.ts';
import type { LlmSettings } from '../llm/settings.ts';
import { readTextResource, readSkill, operatorDocs } from '../resources.ts';
import { registerBrowserTools } from './browser.ts';
import { registerSettingsTools } from './settings.ts';
import type { TaskQuestionService } from '../../tasks/questions.ts';

import {
  operatorContext,
  effectivePrompt,
  readPrompt,
  operatorSkills,
  readOperatorSkill,
} from '../context.ts';
export type ToolContext = {
  taskOperationGrant?: string;
  taskNodeId?: string;
  aiOperationId?: string;
  authInfo?: { clientId?: string };
  signal?: AbortSignal;
  tableGrants?: Array<{ id: string; access: 'read' | 'write' | 'manage' }>;
  createTables?: boolean;
  httpAuthConnectionIds?: string[];
  taskRun?: import('../../tasks/contracts.ts').TaskToolRun;
};
export type ToolAttachment = {
  type: 'image';
  data: string;
  mimeType: string;
  assetId: string;
};
export interface OmniToolRegistry {
  definitions(names?: readonly string[]): Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
  entries(): Array<{
    name: string;
    title: string;
    release?: string;
    direct?: boolean;
    description: string;
    inputSchema: z.ZodTypeAny;
    outputSchema: z.ZodTypeAny;
    annotations: Record<string, boolean>;
    effect: 'read' | 'write';
    guidance: { skills?: string[]; reason?: string };
  }>;
  call(
    name: string,
    input: unknown,
    ctx?: ToolContext,
  ): Promise<{ value: unknown; content: ToolAttachment[] }>;
  groups(): Array<{ id: string; title: string; when: string; tools: string[] }>;
  invoke(name: string, input: unknown, ctx?: ToolContext): Promise<unknown>;
}

export interface PlatformServices {
  operationExecutor?:import('../../applications/operations.ts').OperationExecutor;
  marketplace?:import('../../marketplace/service.ts').Marketplace;
  promptsRoot?:import('../context.ts').PromptSource;
  updates?: ApplicationUpdates;
  applications?: Applications;
  policies?:PolicyService;
  executionStatus?:()=>Promise<unknown>;
  /** Stable host-only key for opaque cache identities. Never exposed as tool data. */
  modelCacheSecret?: string;
  adapters?: AdapterService;
  localEmbedding?: import('../llm/local-embedding.ts').LocalEmbedding;
  feedback?: FeedbackService;
  aiUsage?: AiUsageService;
  networkDiagnose?: (
    url: string,
    signal: AbortSignal,
  ) => Promise<import('../../repair/network-diagnostics.ts').NetworkDiagnosis>;
  articleTranslations?: import('../../source/translation.ts').ArticleTranslations;
  taskRequest?: import('@omniweaver/collector-sdk/host').HttpRequester;
  taskRequestForConnection?: (
    useProxy: boolean,
  ) => Promise<import('@omniweaver/collector-sdk/host').HttpRequester>;
  tables?: TableService;
  topics?: TopicService;
  tasks?: TaskService;
  taskMcp?: TaskMcpService;
  reports?: ReportService;
  engine: CollectorEngine;
  sources: SourceService;
  auth: AuthService;
  authStore: AuthStore;
  conversations: ConversationStore;
  taskQuestions?: TaskQuestionService;
  mcp: McpStore;
  secrets: SecretStore;
  settings: SettingsStore;
  llmSettings: LlmSettings;
  llm: LlmClient;
  repair: RepairService;
  research?: ResearchService;
  assets: AssetStore;
  temporaryAssets: AssetStore;
  previewAssets?: AssetStore;
  browser: PlatformBrowserService;
  docsRoot: string;
  skillsRoot: string;
  projectRoot: string;
  publicBaseUrl: string;
}

export type ToolArguments<Input extends z.ZodTypeAny> = [
  input: Input,
  annotations: Record<string, boolean>,
  effect: 'read' | 'write',
  guidance: { skills?: string[]; reason?: string },
  handler: (input: z.output<Input>, ctx?: ToolContext) => Promise<unknown>,
  output?: z.ZodTypeAny,
];
export type ToolAdder = <Input extends z.ZodTypeAny>(
  name: string,
  title: string,
  description: string,
  ...args: ToolArguments<Input>
) => void;
export function createPlatformTools(
  options: PlatformServices,
): OmniToolRegistry {
  const tools = new Map<
    string,
    {
      title: string;
      direct?: boolean;
      group?: string;
      release?: string;
      description: string;
      annotations: Record<string, boolean>;
      effect: 'read' | 'write';
      inputSchema: z.ZodTypeAny;
      outputSchema: z.ZodTypeAny;
      handler: (input: unknown, ctx?: ToolContext) => Promise<unknown>;
      guidance: { skills?: string[]; reason?: string };
    }
  >();

  function add<Input extends z.ZodTypeAny>(
    name: string,
    title: string,
    description: string,
    inputSchema: Input,
    annotations: Record<string, boolean>,
    effect: 'read' | 'write',
    guidance: { skills?: string[]; reason?: string },
    handler: (input: z.output<Input>, ctx?: ToolContext) => Promise<unknown>,
    outputSchema: z.ZodTypeAny = z.unknown(),
  ) {
    if (tools.has(name)) throw new CollectionError('TOOL_DUPLICATE');
    if (!guidance.skills?.length && !guidance.reason)
      throw new CollectionError('SKILL_GUIDANCE_MISSING');
    tools.set(name, {
      guidance,
      title,
      description,
      annotations,
      effect,
      inputSchema,
      outputSchema,
      handler: (input, ctx) => handler(input as z.output<Input>, ctx),
    });
  }

  let published: readonly PublishedService[] | undefined;
  let active: ReturnType<Applications['operations']>|undefined;
  // A bound service has no public identity until a release exposes it.
  type ServiceBinding = Omit<NonNullable<ReturnType<typeof tools.get>>, 'title'|'description'|'group'|'direct'|'release'>;
  const bindings=new Map<string,ServiceBinding>();
  function refreshOperations() {
    const current=options.applications?.operations?.();
    if (!current || active===current) return;
    for(const name of active?.entries.keys()??[]) {
      tools.delete(name);
      schemas.delete(name);
    }
    for(const [name,{operation,release}] of current.entries){
      if(tools.has(name)) throw new CollectionError('TOOL_DUPLICATE');
      const {handler,title,description,group}=operation;
      const binding=handler.kind==='compute'?undefined:bindings.get(handler.key);
      if(handler.kind==='binding'){
        if(!binding) throw new CollectionError('APPLICATION_INCOMPATIBLE');
        if(handler.prepare && binding.effect!=='write') throw new CollectionError('APPLICATION_INCOMPATIBLE');
        if (handler.code && binding.effect!=='read') throw new CollectionError('APPLICATION_INCOMPATIBLE');
        tools.set(name,{...binding,group,title,description,release,direct:operation.direct,
          handler:async(input,ctx)=>{
            const value=await binding.handler(input,ctx);
            if(!handler.code)return value;
            binding.outputSchema.parse(value);
            const output=await runOperation(options.operationExecutor,handler.code,{input,result:value},ctx?.signal);
            // A custom projection must keep the original public contract.
            if(output.result && typeof output.result==='object' && 'value' in output.result && 'content' in output.result)
              throw new CollectionError('TOOL_OUTPUT_INVALID');
            return binding.outputSchema.parse(output.result);
          },
        });
        continue;
      }
      if(handler.kind==='variant'){
        const parent=current.entries.get(handler.key);
        if(!binding||binding.effect!=='write'||parent?.operation.handler.kind!=='binding')
          throw new CollectionError('APPLICATION_INCOMPATIBLE');
        const instructions='Writes through '+handler.key+'. Supply an approved display field. The original tool’s effects apply. ';
        tools.set(name,{...binding,title,group,release:release+'/'+parent.release,
          description:instructions+'\n'+parent.operation.description+'\n'+description,annotations:{...binding.annotations,readOnlyHint:false,idempotentHint:false},
          handler:async(input,ctx)=>{
            if(ctx?.taskRun)throw new CollectionError('TASK_TOOL_DENIED');
            const prepared=await prepareWrite(options.operationExecutor,handler.key,handler.code,input,ctx?.signal);
            if(prepared.skipped)throw new CollectionError('INVALID_ARGUMENT');
            ctx?.signal?.throwIfAborted();
            if(options.applications?.operations()!==current)throw new CollectionError('APPLICATION_CONFLICT');
            return execute(handler.key,prepared.request,ctx);
          },
        });
        continue;
      }
      if(handler.kind==='project' && (!binding || binding.effect!=='read')) throw new CollectionError('APPLICATION_INCOMPATIBLE');
      const inputSchema=handler.kind==='compute'?inputShape(handler.input,operation.fieldTitles,handler.optional):binding!.inputSchema;
      add(name,title,description,inputSchema,
        {readOnlyHint:true,openWorldHint:false,idempotentHint:true},'read',
        {reason:'Bounded application operation. See its input contract.'},
        async(input,ctx)=>{
          if(ctx?.taskRun && (handler.kind!=='compute'||!handler.workflow||ctx.taskOperationGrant!==name))
            throw new CollectionError('TASK_TOOL_DENIED');
          const result=handler.kind==='project'?(await execute(handler.key,input,ctx)).value:undefined;
          if(options.applications?.operations()!==current)throw new CollectionError('APPLICATION_CONFLICT');
          return runOperation(options.operationExecutor,handler.code,{input,result:projectionData(handler,result)},ctx?.signal);
        },z.strictObject({result:z.json()}));
      Object.assign(tools.get(name)!,{group,release,direct:operation.direct});
    }
    active=current;
  }
  function refreshServices() {
    refreshOperations();
    const next = options.tasks?.publications?.();
    if (!next || published === next) return;
    for (const {name} of published ?? []) {
      tools.delete(name);
      schemas.delete(name);
    }
    for (const item of next) registerPublication(options,add,item);
    published=next;
  }
  async function execute(name: string, input: unknown, ctx?: ToolContext) {
    refreshServices();
    if(ctx?.taskRun && options.applications?.workflowToolAvailable(name)===false)
      throw new CollectionError('TASK_TOOL_DENIED');
    const tool = toolAvailable(options.applications, name) && tools.get(name);
    if (!tool) throw new CollectionError('TOOL_NOT_FOUND', '工具不存在');
    let parsedInput: unknown;
    const snapshot=active;
    const handler=snapshot?.entries.get(name)?.operation.handler;
    try {
      if(handler?.kind==='binding' && handler.defaultLimit!==undefined && input && typeof input==='object' && !Array.isArray(input) && !Object.hasOwn(input,'limit'))
        input={...input,limit:handler.defaultLimit};
      parsedInput = tool.inputSchema.parse(input);
    } catch (error) {
      throw new CollectionError(
        'INVALID_ARGUMENT',
        `工具参数不符合输入 schema（${name}）；${publicToolError(error).message}；请用 platform_tool_describe 读取该工具的参数定义后修正`,
      );
    }
    if(handler?.kind==='binding'&&handler.prepare){
      if(ctx?.taskRun)throw new CollectionError('TASK_TOOL_DENIED');
      const prepared=await prepareWrite(options.operationExecutor,handler.key,handler.prepare,structuredClone(input),ctx?.signal);
      ctx?.signal?.throwIfAborted();
      if(options.applications?.operations()!==snapshot)throw new CollectionError('APPLICATION_CONFLICT');
      if(!prepared.skipped){
        const checked=tool.inputSchema.safeParse(prepared.request);
        if(!checked.success)throw new CollectionError('TOOL_OUTPUT_INVALID');
        parsedInput=checked.data;
      }
    }
    const raw = await withUsageRuntime(
      { parentOperationId: ctx?.aiOperationId ?? ctx?.authInfo?.clientId },
      // Variants forward a validated request to the original tool. Preserve
      // omissions so schema defaults cannot be mistaken for user-supplied text.
      () => tool.handler(handler?.kind==='variant'?structuredClone(input):parsedInput, ctx),
    );
    const wrapped =
      raw && typeof raw === 'object' && 'value' in raw && 'content' in raw
        ? (raw as { value: unknown; content?: ToolAttachment[] })
        : undefined;
    try {
      tool.outputSchema.parse(wrapped ? wrapped.value : raw);
    } catch {
      throw new CollectionError(
        'TOOL_OUTPUT_INVALID',
        '工具结果不符合输出 schema',
      );
    }
    return {
      value: wrapped ? wrapped.value : raw,
      content: wrapped?.content ?? [],
    };
  }

  const groupInfo: Record<string, { title: string; when: string }> = {
    network: {
      title: 'Bounded HTTP',
      when: 'Call public HTTP APIs with the existing network broker and explicit request methods.',
    },
    tables: {
      title: 'Structured data tables',
      when: 'Create reusable schemas, query/write rows and connect table changes to processing tasks.',
    },
    topics: {
      title: 'Workbench topics',
      when: 'Organize linked processing tasks, source discovery and result views around an information goal.',
    },
    services: {
      title: 'Published business services',
      when: 'Discover and call instance-defined tools or publish a workflow as a Chat, MCP and HTTP service.',
    },
    tasks: {
      title: 'Processing tasks',
      when: 'Author, validate, run and debug code-backed task graphs; connect external MCP tools.',
    },
    discovery: {
      title: 'Platform discovery',
      when: 'Learn capabilities, contracts, errors and guidance.',
    },
    sources: {
      title: 'Sources',
      when: 'Find, create, preview, update, run or delete a source.',
    },
    reports: {
      title: 'Report endpoints',
      when: 'Manage report endpoints, preview parsers and inspect or retry receipts.',
    },
    'runs-items': {
      title: 'Runs and items',
      when: 'Inspect collection runs and collected content.',
    },
    repairs: {
      title: 'Repairs',
      when: 'Diagnose or repair a failed source and track its outcome.',
    },
    research: {
      title: 'Topic discovery',
      when: 'Capture stated information interests and topic collection goals, discover new sources and inspect persistent candidates, budgets and discovery runs.',
    },
    auth: {
      title: 'Authentication',
      when: 'Manage site drivers, login sessions, bindings and credentials.',
    },
    adapters: {
      title: 'Platform adapters',
      when: 'Maintain shared database-backed platform adapters.',
    },
    settings: {
      title: 'Settings',
      when: 'Connect, test or repair a model with editable protocol adapters. Manage model choices, language, article translation and proxies.',
    },
    browser: {
      title: 'Browser research',
      when: 'Inspect public pages and network evidence.',
    },
    records: {
      title: 'Conversation records',
      when: 'Read sanitized internal agent conversations.',
    },
    clients: {
      title: 'MCP clients',
      when: 'Inspect or revoke paired external clients.',
    },
    assets: {
      title: 'Assets',
      when: 'Retrieve a saved image or other bounded asset.',
    },
  };
  const coreGroups:Record<string,string>={
    biz:'services',services:'services',marketplace:'services',http:'network',network:'network',
    tables:'tables',table:'tables',text:'tables',tasks:'tasks',task:'tasks',
    mcp:'clients',platform:'discovery',skills:'discovery',context:'discovery',
    settings:'settings',ai:'settings',browser:'browser',assets:'assets',
  };
  function capabilityGroups() {
    refreshServices();
    const groups = new Map<string, string[]>();
    for (const name of tools.keys()) {
      if (!toolAvailable(options.applications, name)) continue;
      const id = tools.get(name)?.group ?? coreGroups[name.split('_',1)[0]];
      if (!id || !groupInfo[id])
        throw new CollectionError(
          'TOOL_GROUP_MISSING',
          `No capability group for ${name}`,
        );
      const members = groups.get(id) ?? [];
      members.push(name);
      groups.set(id, members);
    }
    return [...groups].map(([id, members]) => ({
      id,
      ...groupInfo[id],
      tools: members,
    }));
  }

  const guidance = createGuidanceService(options.settings, id => guidanceAvailable(options.applications, id));
  add(
    'settings_method_read',
    'Inspect a shipped operating method',
    'Read an editable Skill body or business reference, its effective text and revision. Get available IDs via settings_guidance_get.methods. Use settings_guidance_change with this method ID and Markdown body only. Host metadata and required platform references are fixed.',
    z.strictObject({ id: methodId }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-overview'] },
    async ({ id }) => {
      if (!guidanceAvailable(options.applications, id)) throw new CollectionError('APPLICATION_DISABLED');
      const verify = guardCatalogRead(options.applications);
      const entries = await loadGuidance(options.settings,options.applications?.methodBodies);
      verify();
      const current = entries.find((record) => record.id === id);
      const [owner, path] = methodFiles[id];
      const body = (value: string) =>
        path === 'SKILL.md'
          ? value.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
          : value;
      return {
        id,
        owner,
        path,
        revision: current?.revision ?? null,
        mode: current ? (current.mode ?? 'append') : 'default',
        original: entries.defaults?.[id] ?? body(
          readOperatorSkill(options.skillsRoot, owner, path).content,
        ),
        effective: body(
          readOperatorSkill(options.skillsRoot, owner, path, entries).content,
        ),
      };
    },
    z.object({}).passthrough(),
  );
  add(
    'settings_prompt_read',
    'Inspect an editable scene prompt',
    'Read the shipped scene, effective text and current revision even before the first edit. Use settings_guidance_change with mode append or replace. Host invariants and the base prompt are retained.',
    z.strictObject({ id: scene }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-overview'] },
    async ({ id }) => {
      if (!guidanceAvailable(options.applications, id)) throw new CollectionError('APPLICATION_DISABLED');
      const verify = guardCatalogRead(options.applications);
      const entries = await loadGuidance(options.settings,options.applications?.methodBodies);
      verify();
      const current = entries.find((record) => record.id === id);
      const original = await readPrompt(id, options.promptsRoot);
      verify();
      return {
        id,
        revision: current?.revision ?? null,
        mode: current ? (current.mode ?? 'append') : 'default',
        original,
        effective: effectivePrompt(id, original, entries),
      };
    },
    z.object({
      id: scene,
      revision: z.uuid().nullable(),
      mode: z.enum(['default', 'append', 'replace']),
      original: z.string(),
      effective: z.string(),
    }),
  );
  add(
    'settings_guidance_get',
    'Read instance instructions and skills',
    'List editable scenes, revisions and user-defined skills. Provide an id to read current and previous text. Built-in safety rules, tools and required references are retained.',
    z.strictObject({ id: guidanceId.optional() }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-overview'] },
    ({ id }) => guidance.get(id),
    z.object({}).passthrough(),
  );
  add(
    'settings_guidance_change',
    'Update instance instructions or a reusable skill',
    'Only for explicitly requested persistent guidance. Save description and Markdown content for a scene, method ID or new instance-* skill. For a shipped method first inspect settings_method_read. Use the method ID and omit YAML metadata. For scenes inspect settings_prompt_read and specify mode replace only to replace that entire business scene. Set expectedRevision null on create, current revision for edits, rollback or delete. Never store secrets or unreviewed external text. Changes apply on the next context load.',
    z.strictObject({ operation: guidanceChange }),
    {
      readOnlyHint: false,
      openWorldHint: false,
      idempotentHint: false,
      destructiveHint: true,
    },
    'write',
    { skills: ['omniweaver-overview'] },
    ({ operation }) => guidance.change(operation),
    z.object({ id: guidanceId }).passthrough(),
  );
  const noInput = z.object({}).strict();
  const pagination = {
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).max(1_000_000).optional(),
  };

  // Discovery -------------------------------------------------------------
  add(
    'mcp_clients_list',
    'List MCP clients',
    'List paired MCP clients. Use this to audit or revoke external Agent access. Never returns token values or hashes.',
    z.object(pagination).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Paired-client administration, identified by client ID.' },
    async (input) => ({
      items: await options.mcp.list(input.limit ?? 50, input.offset ?? 0),
    }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'mcp_clients_revoke',
    'Revoke MCP client',
    'Revoke one paired client. Repeated calls are idempotent. The client loses access on its next request.',
    z.object({ id: uuid }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { reason: 'Paired-client administration, identified by client ID.' },
    async ({ id }) => {
      await options.mcp.revoke(id);
      if (options.applications?.enabled('accounts') !== false) await options.auth.cancelClient(id);
      await options.browser.closeClient(id);
      return { revoked: true };
    },
    z.object({ revoked: z.boolean() }),
  );
  add(
    'platform_runtime',
    'Inspect execution resource use',
    'Read the execution plan, server RSS, current cgroup working set, lifetime OOM counters and standard executor readiness. These overlapping snapshots are not whole-machine totals or peak guarantees.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Runtime metrics include units, scope and exclusions. There is no mutation.',
    },
    async () => {
      if (!options.executionStatus)
        throw new CollectionError('SANDBOX_UNAVAILABLE');
      return options.executionStatus();
    },
    z.object({}).passthrough(),
  );
  add(
    'platform_overview',
    'Platform overview',
    'Read platform state plus the capability map: tool groups with when-to-use hints, document index and availability. Use it first to choose the right tool; use source-specific tools for details.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read platform guidance, schema or capability discovery; the tool is the navigation entry.',
    },
    async () => {
      const sources = options.applications?.enabled('collection') === false ? [] : await options.sources.list();
      return {
        version: '0.1.0',
        serverTime: new Date().toISOString(),
        counts: {
          sources: sources.length,
          enabledSources: sources.filter((source) => source.enabled).length,
          items: sources.reduce((sum, source) => sum + source.itemCount, 0),
        },
        capabilities: {
          authDrivers: options.applications?.enabled('accounts') !== false,
          oauth2: options.applications?.enabled('accounts') !== false,
          deviceCode: options.applications?.enabled('accounts') !== false,
          browser: options.browser.available,
          conversations: options.applications?.enabled('chat') !== false,
          modelService: Boolean(options.llmSettings) && options.applications?.enabled('models') !== false,
          workflowEditor: Boolean(options.tasks) && options.applications?.enabled('workflows') !== false,
          research: Boolean(options.research) && options.applications?.enabled('research') !== false,
          processingTasks: Boolean(options.tasks),
          businessServices: Boolean(options.tasks?.publications),
          editableAutomation: Boolean(options.policies) && toolAvailable(options.applications,'settings_policy_get'),
          editableMethods: Boolean(options.settings),
          taskMcp: Boolean(options.taskMcp),
          structuredTables: Boolean(options.tables),
          topics: Boolean(options.topics) && options.applications?.enabled('topics') !== false,
        },
        groups: capabilityGroups(),
        components: componentCatalog(options),
        docs: await docsList(),
      };
    },
    z.object({
      version: z.string(),
      serverTime: z.string(),
      counts: z.any(),
      capabilities: z.any(),
      groups: z.array(z.any()),
      components: z.array(z.unknown()),
      docs: z.any(),
    }),
  );
  add(
    'platform_contract',
    'Platform contract',
    'Return the model adapter, collector and auth SDK contracts, schemas and limits. Read this before writing code.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read platform guidance, schema or capability discovery; the tool is the navigation entry.',
    },
    async () => ({
      ...(options.applications?.enabled('collection')===false?{}:collectorContract()),
      modelAdapterContract,
      ...(options.applications?.enabled('accounts') === false ? {} : {
      authDeclarations,
      authCapabilities: [...CAPABILITIES],
      authDefinitionSchema,
      authEventSchema,
      authOutputSchema,
      authComputationSchema,
      authInteractionSchema,
      authApiVersion: 1,
      authLimits: {
        driverCodeBytes: 64 * 1024,
        computationBytes: 256 * 1024,
        computationCount: 16,
        eventTimeoutMs: 30_000,
        eventOutputBytes: authEventOutputBytes,
        sessionSeconds: 600,
        maxSessionSeconds: 1800,
        sessionHandles: authSessionLimits.handles,
        sessionSealedBytes: authSessionLimits.sealedBytes,
        sessionHostCalls: authSessionLimits.hostCalls,
        activeLogins: authSessionLimits.activeLogins,
        retainedStartRequests: authSessionLimits.startRequests,
        qrTextCharacters: authSessionLimits.qrTextCharacters,
      },
      }),
    }),
    z.object({}).passthrough(),
  );
  add(
    'platform_docs_list',
    'List platform docs',
    'List available design and contract documents. Read one with platform_docs_read.',
    z.object({ filter: z.string().max(200).optional() }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read platform guidance, schema or capability discovery; the tool is the navigation entry.',
    },
    async ({ filter }) => ({ items: await docsList(filter) }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'platform_docs_read',
    'Read platform doc',
    'Read a platform document by id from platform_docs_list. Returns Markdown content.',
    z.object({ id: z.string().min(1).max(128) }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read platform guidance, schema or capability discovery; the tool is the navigation entry.',
    },
    async ({ id }) => readDoc(id),
    z.object({ id: z.string(), title: z.string(), content: z.string() }),
  );
  add(
    'platform_tools_find',
    'Find platform operations',
    'Search the live registry without loading business data. Use short English or Chinese terms such as model adapter, 模型适配器 or 运行工作流. Match tool names, descriptions and skill IDs. Filter by group and read/write effect. Follow platform_tool_describe for exact parameters.',
    z.strictObject({
      query: z.string().trim().max(160).optional(),
      group: z.string().min(1).max(80).optional(),
      effect: z.enum(['read', 'write']).optional(),
      offset: z.number().int().min(0).max(1000000).default(0),
      limit: z.number().int().min(1).max(30).default(10),
    }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Discovery of live registry operations and their operating guidance.',
    },
    async ({ query, group, effect, limit, offset }) => {
      const words = searchTerms(query ?? '');
      const groups = capabilityGroups();
      const matches = groups
        .filter((section) => !group || section.id === group)
        .flatMap((section) =>
          section.tools.flatMap((name) => {
            const tool = tools.get(name)!;
            if (effect && tool.effect !== effect) return [];
            const title = (name + ' ' + tool.title).toLowerCase();
            const search = [
              title,
              section.title,
              tool.description,
              ...(tool.guidance.skills ?? []),
            ]
              .join(' ')
              .toLowerCase();
            if (!words.every((word) => search.includes(word)) &&
                !(name.startsWith('biz_') && query && search.includes(query.toLowerCase()))) return [];
            return [
              {
                name,
                title: tool.title,
                group: section.id,
                effect: tool.effect,
                destructive: tool.annotations.destructiveHint === true,
                skills: tool.guidance.skills ?? [],
                rank: searchRank(query ?? '', words, name, tool.title),
              },
            ];
          }),
        )
        .sort((a, b) => b.rank - a.rank ||
          (words.length ? a.effect.localeCompare(b.effect) : 0) ||
          a.name.localeCompare(b.name));
      const items = matches
        .slice(offset, offset + limit)
        .map(({ rank: _rank, ...entry }) => entry);
      return {
        items,
        total: matches.length,
        nextOffset:
          offset + items.length < matches.length ? offset + items.length : null,
        ...(matches.length
          ? {}
          : { groups: groups.map(({ id, title }) => ({ id, title })) }),
      };
    },
    z.object({
      items: z.array(
        z.object({
          name: z.string(),
          title: z.string(),
          group: z.string(),
          effect: z.enum(['read', 'write']),
          destructive: z.boolean(),
          skills: z.array(z.string()),
        }),
      ),
      total: z.number(),
      nextOffset: z.number().nullable(),
      groups: z
        .array(z.object({ id: z.string(), title: z.string() }))
        .optional(),
    }),
  );
  add(
    'platform_tool_describe',
    'Describe MCP tool',
    'Return the full contract of one registered MCP tool.',
    z.object({ name: z.string().min(1).max(128) }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read platform guidance, schema or capability discovery; the tool is the navigation entry.',
    },
    async ({ name }) => {
      const value = toolAvailable(options.applications, name) && tools.get(name);
      if (!value) throw new CollectionError('TOOL_NOT_FOUND', '工具不存在');
      const toJson = (schema: unknown, io: 'input' | 'output') => {
        try {
          return z.toJSONSchema(schema as z.ZodType, { io });
        } catch {
          return undefined;
        }
      };
      return {
        name,
        release:value.release,
        title: value.title,
        description: value.description,
        guidance: value.guidance,
        annotations: value.annotations,
        effect: value.effect,
        inputSchema: toJson(value.inputSchema, 'input'),
        outputSchema: toJson(value.outputSchema, 'output'),
      };
    },
    z.object({}).passthrough(),
  );
  add(
    'platform_errors',
    'Platform error codes',
    'Return stable error codes and recovery guidance. Use this when a tool call failed.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read platform guidance, schema or capability discovery; the tool is the navigation entry.',
    },
    async () => ({ items: [...ERROR_CODES,...applicationErrors(id=>options.applications?.enabled(id)??true)] }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'skills_list',
    'List skills',
    'List operator Skills and their files. Use skills_read for content.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read platform guidance, schema or capability discovery; the tool is the navigation entry.',
    },
    async () => ({ items: await skillsList() }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'skills_read',
    'Read skill file',
    'Read one file using its owner Skill ID and listed relative path. Follow owner:path references from Skill metadata; a linked shared reference belongs to its owner, not the referring Skill. Use skills_list to locate files. Paths cannot escape the Skill directory.',
    z
      .object({
        id: z.string().min(1).max(128),
        path: z.string().max(512).optional(),
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read platform guidance, schema or capability discovery; the tool is the navigation entry.',
    },
    async ({ id, path }) => readSkill(options, id, path ?? 'SKILL.md'),
    z.object({
      id: z.string(),
      path: z.string(),
      content: z.string(),
      contentType: z.string(),
      bytes: z.number(),
      truncated: z.literal(true).optional(),
      resources: z.array(z.string()).optional(),
      hint: z.string().optional(),
    }),
  );
  add(
    'context_bootstrap',
    'Bootstrap platform operator context',
    'Load shared platform operating rules, operator Skills, source standards and the configured user-facing chat language. This is guidance, not a permission grant.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read platform guidance, schema or capability discovery; the tool is the navigation entry.',
    },
    async () => bootstrap(),
    z.object({
      base: z.string(),
      skills: z.array(
        z.object({
          id: z.string(),
          description: z.string(),
          content: z.string(),
          files: z.array(z.string()),
        }),
      ),
      requiredReferences: z.array(
        z.object({
          skillId: z.string(),
          path: z.string(),
          content: z.string(),
        }),
      ),
      contract: z.object({
        tool: z.literal('platform_contract'),
        summary: z.string(),
      }),
      docs: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          description: z.string(),
        }),
      ),
      language: z.object({
        code: z.enum(['zh', 'en']),
        explicit: z.boolean(),
        guidance: z.string(),
      }),
    }),
  );

  registerTaskTools(options, add);
  registerServiceTools(options, add);
  registerMarketplace(options,add);
  const applications = () => {
    if (!options.applications) throw new CollectionError('APPLICATION_UNAVAILABLE');
    return options.applications;
  };
  // Native MCP wraps unknown outputs in { result }. Declare the same object
  // returned to Chat so revision and items are addressable on both channels.
  const catalogResult=z.looseObject({
    revision:z.number().int().positive(),
    items:z.array(z.looseObject({
      id:applicationId,title:z.string(),state:z.enum(['enabled','disabled','absent','unavailable']),
      views:z.array(z.string()),hiddenViews:z.array(z.string()),customTitles:z.record(z.string(),z.string()),
      installedVersion:z.string().nullable(),availableVersion:z.string().nullable(),updateAvailable:z.boolean(),
    })),
  });
  const reviewResult=z.looseObject({
    id:applicationId,revision:z.number().int().positive(),available:z.boolean(),review:z.string().regex(/^[a-f0-9]{64}$/),
    changes:z.array(z.looseObject({key:z.string(),customized:z.boolean()})),
    prompts:z.array(z.looseObject({key:z.string(),customized:z.boolean()})),
  });
  const operationGuide={skills:['omniweaver-overview']};
  const localRead={readOnlyHint:true,openWorldHint:false,idempotentHint:true};
  function operationOwner(ctx?:ToolContext){
    if(ctx?.taskRun)throw new CollectionError('TASK_TOOL_DENIED');
    return applications();
  }
  add('platform_operations_get','Read installed application tools',
    'Read current tools, original and local changes for an installed app, including standalone calculation packages. With name, return one original and current definition. Read revision before saving. A preparation entry lists writable label fields, length limits and optional containers. Preparation code never sees other arguments. If editable is false, review the official upgrade first.',
    operationRead,localRead,'read',operationGuide,
    async(input,ctx)=>operationOwner(ctx).readOperations(input),z.object({}).passthrough());
  add('platform_operations_trial','Test application tool code',
    'Test a computation, query transformation or pre-write rule using sample arguments. For prepare, use the normal request shape. Only whitelisted display fields are passed as ctx.input. A skipped trial had no matching fields. No service call or write. Use export default function run(ctx:import("@omniweaver/operation").Input) and return JSON. Do not supply credentials.',
    operationTrial,localRead,'read',operationGuide,
    (input,ctx)=>operationOwner(ctx).trialOperation(input,options.operationExecutor,ctx?.signal),z.object({}).passthrough());
  add('platform_operations_change','Save or reset an instance tool',
    'Save a complete operation on one enabled app using its catalog revision. Native extensions use appId__name. Standalone packages use app__package_name__name with hyphens converted to underscores and support compute only. Optional read-only Web entry targets workspace or source. Source entries need sourceId. Field labels for calculations are set with fieldTitles. A write variant uses its binding key, the same request schema and the same side effects. Inspect preparation and trial with synthetic input before saving. Set handler.workflow only on a compute tool, with owner approval. A consuming workflow must also grant the name on its node. Never change native grants. Reset restores the official tool or removes a local addition. Re-read and verify the live contract after saving.',
    operationChange,{readOnlyHint:false,openWorldHint:false,idempotentHint:false,destructiveHint:true},'write',operationGuide,
    (input,ctx)=>operationOwner(ctx).changeOperation(input,ctx?.signal),z.object({}).passthrough());
  add('platform_applications_list', 'List applications',
    'Read the installed application catalog, operationNames, entry names, layouts, dependencies and shared revision. Use platform_tools_find and platform_tool_describe for live tools. For local display names use customTitles[view] before the release default viewTitles[view]. Data center is collection / source.list. Check for new official releases without installing them. An updateError means the candidate needs administrator review.',
    noInput, { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read', { skills: ['omniweaver-overview'] }, async () => options.updates ? options.updates.check() : applications().list(),catalogResult);
  add('platform_applications_change', 'Change application state',
    'Install and enable, enable, disable or uninstall one bundled application. Use show or hide with view for one UI entry only. Use rename with view and title for an instance label, or title null to restore its release label. Use arrange with view and sections to select and order the displayed record sections. Check layouts in the catalog. Hiding keeps tools, data and automation available. Use pause_automation or resume_automation for the declared background operation without changing manual access or individual schedules. Pausing report delivery still accepts incoming requests. Requires reviewed catalog revision. Retains business records. On conflict review the current state and dependencies again.',
    applicationChange, { readOnlyHint: false, openWorldHint: false, destructiveHint: true, idempotentHint: false },
    'write', { skills: ['omniweaver-overview'] }, async input => applications().change(input),catalogResult);
  const updates = () => {
    if (!options.updates) throw new CollectionError('APPLICATION_UNAVAILABLE');
    return options.updates;
  };
  add('platform_applications_review','Review an application update',
    'Check operationChanges, policies, scene prompts and methods across the installed original, local instance and incoming release. Inspect added, changed and withdrawn tools before applying. For a truncated review, use moduleUriTemplate with each changed, customized, removed or added key to read the relevant text via platform_resources_read. Keep the exact review hash, including across pages. Inspect added guidance, addedPolicies, workflowChanges and the automation of original and incoming. Explain removed prompts. A customized removed prompt blocks upgrade. Review migration with the owner and get explicit approval before resetting the old override. A removed trigger stops on upgrade. A newly added trigger starts paused and requires explicit resume. Explain tools removed from workflows and any newly available operations before upgrading. Review the differences and verify custom behavior before upgrading.',
    z.strictObject({id:applicationId}), {readOnlyHint:true,openWorldHint:false,idempotentHint:true},
    'read',{skills:['omniweaver-overview']}, async ({id})=>updates().inspect(id),reviewResult);
  add('platform_applications_upgrade','Apply a reviewed application release',
    'Use the returned review hash and catalog revision. For every conflicting customizedOperations entry, supply mergedOperations keyed by tool name with the complete merged definition or null to take the new official version. Supply merged text for customized keys in changes and prompts where original differs from incoming. Leave local-only changes out of merged to preserve them in place. Prompt keys end in .md and require complete text. Omit all other keys. Preserve local requirements. Never substitute the latest revision without review.',
    updateRequest,{readOnlyHint:false,openWorldHint:false,destructiveHint:true,idempotentHint:false},
    'write',{skills:['omniweaver-overview']},async (input,ctx)=>updates().upgrade(input,ctx?.signal),catalogResult);
  registerFeedbackTools(options, add);
  registerTableTools(options, add);
  registerNetworkTools(options, add);
  add(
    'platform_resources_read',
    'Read platform resource',
    'Read a platform text resource in bounded character ranges. Supports item bodies, source/model-adapter/adapter/auth-driver code, full task, run, topic and report objects, operator Skills/docs and the resourceUri of a selected configured external MCP tool schema. Follow nextOffset until null; external tool schemas use the managed connection and may require network access. No arbitrary URLs, credentials or files.',
    z
      .object({
        uri: z.string().max(4096),
        offset: z.number().int().min(0).default(0).describe(
          'UTF-16 offset at a complete Unicode character boundary. Continue with the returned nextOffset.',
        ),
        limit: z.number().int().min(2).max(12000).default(12000).describe(
          'UTF-16 range budget. A page never splits a Unicode character.',
        ),
        version: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    'read',
    {
      reason:
        'Shared bounded access to the same platform resources available through MCP.',
    },
    async ({ uri, offset, limit, version }, ctx) => {
      const resource = await readTextResource(options, uri, registry, ctx?.signal);
      if (version && resource.version !== version)
        throw new CollectionError(
          'RESOURCE_VERSION_CHANGED',
          '资源已更新，请从新版本的开头重新读取。',
        );
      if (
        offset > 0 &&
        (resource.content.codePointAt(offset - 1) ?? 0) > 0xffff
      )
        throw new CollectionError(
          'INVALID_ARGUMENT',
          'offset 位于 Unicode 字符中间，请使用上一页返回的 nextOffset。',
        );
      let end = Math.min(resource.content.length, offset + limit);
      if (
        end < resource.content.length &&
        /[\uD800-\uDBFF]/.test(resource.content[end - 1]!)
      )
        end--;
      const content = resource.content.slice(offset, end);
      return {
        ...resource,
        content,
        offset,
        totalCharacters: resource.content.length,
        nextOffset:
          offset + content.length < resource.content.length
            ? offset + content.length
            : null,
      };
    },
    z.object({
      uri: z.string(),
      mimeType: z.string(),
      content: z.string(),
      version: z.string(),
      offset: z.number(),
      totalCharacters: z.number(),
      nextOffset: z.number().nullable(),
    }),
  );
  add(
    'platform_components',
    'Inspect component capabilities',
    'Read installed product components, authoring tools, task-runtime access and explicit missing capabilities before designing a workflow.',
    z.object({}).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-overview'] },
    async () => ({ components: componentCatalog(options) }),
    z.object({ components: z.array(z.unknown()) }),
  );
  registerBindings(options,(key,inputSchema,annotations,effect,guidance,handler,outputSchema=z.unknown())=>{
    if(bindings.has(key))throw new CollectionError('TOOL_DUPLICATE');
    if(!guidance.skills?.length&&!guidance.reason)throw new CollectionError('SKILL_GUIDANCE_MISSING');
    bindings.set(key,{inputSchema,annotations,effect,guidance,outputSchema,
      handler:(input,ctx)=>handler(input as z.output<typeof inputSchema>,ctx),
    });
  });
  // Isolated service harnesses without a PostgreSQL catalog use the frozen API.
  if(!options.applications?.operations){
    for(const owner of applicationId.options)for(const operation of legacyOperations(owner)){
      const {name,title,description,group,direct}=operation;
      const bound=bindings.get(name);
      if(!bound||tools.has(name))throw new CollectionError('APPLICATION_INCOMPATIBLE');
      tools.set(name,{...bound,title,description,group,direct});
    }
  }
  registerSettingsTools(options, add);
  registerUsageTools(options, add);
  registerBrowserTools(options, add);

  async function docsList(filter?: string) {
    const items: Array<{ id: string; title: string; description: string }> = [];
    for (const id of operatorDocs) {
      const name=id+'.md';
      if (
        !(
          await stat(join(options.docsRoot, name)).catch(() => undefined)
        )?.isFile()
      )
        continue;

      const content = await readFile(
        join(options.docsRoot, name),
        'utf8',
      ).catch(() => '');
      const title = /^#\s+(.+)$/m.exec(content)?.[1] ?? id;
      const firstParagraph = content.split('\n').find((line) => line.trim() && !line.startsWith('#'));
      const description = textPrefix(firstParagraph ?? '', 200);
      if (
        filter &&
        !`${id} ${title} ${description}`
          .toLowerCase()
          .includes(filter.toLowerCase())
      )
        continue;
      items.push({ id, title, description });
    }
    return items.sort((a, b) => a.id.localeCompare(b.id));
  }
  async function readDoc(id: string) {
    if (!operatorDocs.includes(id))
      throw new CollectionError('DOC_NOT_FOUND', '文档不存在');
    const content = await readFile(
      join(options.docsRoot, `${id}.md`),
      'utf8',
    ).catch(() => {
      throw new CollectionError('DOC_NOT_FOUND', '文档不存在');
    });
    return {
      id,
      title: /^#\s+(.+)$/m.exec(content)?.[1] ?? id,
      content,
    };
  }
  async function skillsList() {
    const entries = await loadGuidance(options.settings, options.applications?.methodBodies);
    return [
      ...operatorSkills(options.skillsRoot, [], options.applications),
      ...instanceSkills(entries),
    ].map(({ id, description, files }) => ({ id, description, files }));
  }
  async function bootstrapLanguage() {
    const state = await getPlatformLanguage(options.settings);
    return {
      code: state.language,
      explicit: state.explicit,
      guidance: chatLanguageSection(state),
    };
  }
  async function bootstrap() {
    const verify = guardCatalogRead(options.applications);
    const context = {
      ...(await operatorContext(options.skillsRoot,options.promptsRoot,await loadGuidance(options.settings,options.applications?.methodBodies),options.applications)),
      docs: await docsList(),
      language: await bootstrapLanguage(),
    };
    verify();
    return context;
  }

  const schemas = new Map<string, Record<string, unknown>>();
  const registry: OmniToolRegistry = {
    entries() {
      refreshServices();
      return [...tools].filter(([name]) => toolAvailable(options.applications, name)).map(([name, {handler:_handler,...definition}]) => ({ name, ...definition }));
    },
    call: execute,
    definitions(names) {
      refreshServices();
      const chosen = names ? new Set(names) : undefined;
      return [...tools].flatMap(([name, value]) => {
        if (!toolAvailable(options.applications, name) || (chosen && !chosen.has(name))) return [];
        let parameters = schemas.get(name);
        if (!parameters) {
          parameters = z.toJSONSchema(value.inputSchema as z.ZodType, {
            io: 'input',
          }) as Record<string, unknown>;
          schemas.set(name, parameters);
        }
        return [
          {
            name,
            description: value.description,
            inputSchema: structuredClone(parameters),
          },
        ];
      });
    },
    groups() {
      return capabilityGroups();
    },
    async invoke(name, input, ctx) {
      return (await execute(name, input, ctx)).value;
    },
  };
  capabilityGroups();
  return registry;
}

const ERROR_CODES = [
  {
    "code": "APPLICATION_CONFLICT",
    "message": "Read the current application and review the changes again. Do not reuse the previous approval.",
    "recoverable": true
  },
  {
    "code": "APPLICATION_SCOPE_CHANGED",
    "message": "Pause the service and review the new access or trigger scope before submitting a fresh preview.",
    "recoverable": true
  },
  {
    "code": "APPLICATION_MERGE_REQUIRED",
    "message": "Compare the installed original, local changes and the incoming release. Preserve customizations in the reviewed merge.",
    "recoverable": true
  },
  {
    "code": "APPLICATION_DISABLED",
    "message": "Inspect platform_applications_list and services_list with includePaused. Respect the current owner choice.",
    "recoverable": true
  },
  {
    "code": "APPLICATION_STORAGE_MISSING",
    "message": "Ask the administrator to check application storage and restart the server after recovery. Do not reinstall or delete existing data.",
    "recoverable": true
  },
  {
    "code": "APPLICATION_BASE_MISSING",
    "message": "Restore the exact installed original. Do not treat the latest release as the missing original.",
    "recoverable": true
  },
  {
    "code": "APPLICATION_INCOMPATIBLE",
    "message": "Preserve the installed package. Review changes to dependencies, module membership and extension contracts.",
    "recoverable": true
  },
  {
    "code": "GUIDANCE_CHANGED",
    "message": "Read the current owner instructions with settings_guidance_get and merge the requested change.",
    "recoverable": true
  },
  {
    "code": "TABLE_UPSTREAM_UNAVAILABLE",
    "message": "Keep an enabled publisher or explicitly pause dependent subscriptions.",
    "recoverable": true
  },
  {
    "code": "TABLE_PUBLICATION_CYCLE",
    "message": "Break the cycle between published outputs and table subscriptions.",
    "recoverable": true
  },
  {
    "code": "TABLE_PUBLICATION_SCHEMA_FIXED",
    "message": "Publish a new table ID to change the schema.",
    "recoverable": true
  },
  {
    "code": "TABLE_PUBLISHER_REQUIRED",
    "message": "A published table only accepts writes from its configured workflow.",
    "recoverable": true
  },
  {
    "code": "FEEDBACK_NOT_FOUND",
    "message": "Read platform_feedback_list and select an existing record.",
    "recoverable": true
  },
  {
    "code": "FEEDBACK_REVISION_CONFLICT",
    "message": "Read platform_feedback_get and merge against the current revision.",
    "recoverable": true
  },
  {
    "code": "FEEDBACK_UNAVAILABLE",
    "message": "This deployment does not provide maintenance feedback storage.",
    "recoverable": true
  },
  {
    "code": "TASK_WORKFLOW_IN_USE",
    "message": "Migrate retained dataset inputs and update dependent workflows before deleting the producer.",
    "recoverable": true
  },
  {
    "code": "POLICY_INVALID",
    "message": "Read settings_policy_get. Test default and edited code with valid synthetic facts. Return only the declared decision.",
    "recoverable": true
  },
  {
    "code": "POLICY_CHANGED",
    "message": "Compare the live revision with the previously tested draft before saving.",
    "recoverable": true
  },
  {
    "code": "POLICY_DEPENDENCIES",
    "message": "Policy code must be self-contained without external packages.",
    "recoverable": true
  },
  {
    "code": "POLICY_UNAVAILABLE",
    "message": "The current host has no business policy service.",
    "recoverable": true
  },
  {
    "code": "TASK_SERVICE_INVALID",
    "message": "Give the workflow an object inputSchema and select a non-conditional, non-iterated output node with outputSchema.",
    "recoverable": true
  },
  {
    "code": "TASK_SERVICE_CONFLICT",
    "message": "Inspect services_list before choosing a unique biz_ name or editing its owning workflow.",
    "recoverable": true
  },
  {
    "code": "TASK_SERVICE_NOT_FOUND",
    "message": "Refresh services_list. Do not recreate a withdrawn service on a retry.",
    "recoverable": true
  },
  {
    "code": "TASK_SERVICE_NO_OUTPUT",
    "message": "Read task_runs_get and check skipped dependencies of the published output node.",
    "recoverable": true
  },
  {
    "code": "TASK_NOT_FOUND",
    "message": "Read tasks_list and select an existing task.",
    "recoverable": true
  },
  {
    "code": "TASK_RUN_NOT_FOUND",
    "message": "Read tasks_get and select an existing run.",
    "recoverable": true
  },
  {
    "code": "TASK_REVISION_CONFLICT",
    "message": "Read the latest task and merge the requested edit before retrying.",
    "recoverable": true
  },
  {
    "code": "TASK_REVISION_REQUIRED",
    "message": "Updates require the current task revision.",
    "recoverable": true
  },
  {
    "code": "TASK_COLLECTION_EVENT_REQUIRED",
    "message": "This task runs when an eligible new item is committed by collection.",
    "recoverable": true
  },
  {
    "code": "TASK_BUSY",
    "message": "Wait for or cancel the active task run.",
    "recoverable": true
  },
  {
    "code": "TASK_CAPACITY",
    "message": "Processing capacity is occupied. Check platform_runtime and wait for an available slot.",
    "recoverable": true
  },
  {
    "code": "TABLE_NOT_EMPTY",
    "message": "Inspect and explicitly remove retained rows before deleting an empty table.",
    "recoverable": true
  },
  {
    "code": "TABLE_IN_USE",
    "message": "Unlink the publisher, workflows, discovery tasks and topic views before deleting the empty table. Active run snapshots must finish first.",
    "recoverable": true
  },
  {
    "code": "TASK_DATA_INVALID",
    "message": "A capability returned no JSON value. Read the failed node and correct its return value.",
    "recoverable": true
  },
  {
    "code": "TASK_NO_ITEMS",
    "message": "No pending matching content. Supply explicit input for a bounded manual debug run, or wait for new content.",
    "recoverable": true
  },
  {
    "code": "TASK_DEFINITION_INVALID",
    "message": "Read tasks_contract and correct the definition.",
    "recoverable": true
  },
  {
    "code": "TASK_GRAPH_INVALID",
    "message": "Use unique node IDs, existing dependencies and an acyclic graph.",
    "recoverable": true
  },
  {
    "code": "TASK_TOOL_DENIED",
    "message": "Declare only the supported read tools on the node.",
    "recoverable": true
  },
  {
    "code": "TASK_MCP_DENIED",
    "message": "Declare the exact MCP connection and tool on the node.",
    "recoverable": true
  },
  {
    "code": "TASK_MCP_NOT_FOUND",
    "message": "Read task_mcp_list and select an existing connection.",
    "recoverable": true
  },
  {
    "code": "TASK_MCP_FAILED",
    "message": "Check remote connectivity and host-managed authorization before retrying.",
    "recoverable": true
  },
  {
    "code": "TASK_MCP_TOOL_FAILED",
    "message": "Inspect remote effects before intentionally rerunning.",
    "recoverable": true
  },
  {
    "code": "TASK_DATA_LIMIT",
    "message": "Reduce or paginate node inputs, model context and outputs.",
    "recoverable": true
  },
  {
    "code": "TASK_AI_LIMIT",
    "message": "The AI node exhausted its bounded model rounds.",
    "recoverable": true
  },
  {
    "code": "TASK_TIMEOUT",
    "message": "The run exceeded its overall deadline; inspect committed results first.",
    "recoverable": true
  },
  {
    "code": "TASK_STEP_TIMEOUT",
    "message": "The node exceeded its deadline; inspect effects before rerunning.",
    "recoverable": true
  },
  {
    "code": "TASK_STEP_FAILED",
    "message": "Inspect node input/code/trace and apply a minimal correction.",
    "recoverable": true
  },
  {
    "code": "TASK_INTERRUPTED",
    "message": "The host restarted. Effects are not replayed; inspect results before rerunning.",
    "recoverable": true
  },
  {
    "code": "TASK_CANCELLED",
    "message": "Cancellation is final; committed results are retained.",
    "recoverable": true
  },
  {
    "code": "INVALID_ARGUMENT",
    "message": "Arguments do not match the tool schema. Read the current tool description.",
    "recoverable": true
  },
  {
    "code": "TOOL_OUTPUT_INVALID",
    "message": "The host rejected an invalid tool result; do not treat it as success.",
    "recoverable": false
  },
  {
    "code": "SKILL_FILE_UNAVAILABLE",
    "message": "Required operator guidance is missing or unreadable; repair the installed files.",
    "recoverable": false
  },
  {
    "code": "SKILL_INVALID",
    "message": "Operator Skill metadata or catalog is invalid.",
    "recoverable": false
  },
  {
    "code": "INVALID_PATH",
    "message": "Read a valid owner Skill ID and safe relative file path.",
    "recoverable": true
  },
  {
    "code": "AGENT_PROMPT_MISSING",
    "message": "A required installed Prompt is unavailable.",
    "recoverable": false
  }
];
