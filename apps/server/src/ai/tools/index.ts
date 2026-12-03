import { withUsageRuntime } from '../usage.ts';
import { registerFeedbackTools } from './feedback.ts';
import type { FeedbackService } from '../feedback.ts';
import { registerUsageTools } from './usage.ts';
import type { AiUsageService } from '../usage.ts';
import { registerTaskTools } from './tasks.ts';
import { registerTableTools } from './tables.ts';
import { registerTopicTools } from './topics.ts';
import type { TopicService } from '../../topics/service.ts';
import { componentCatalog } from './components.ts';
import { registerNetworkTools } from './network.ts';
import type { TableService } from '../../tables/service.ts';
import type { TaskService } from '../../tasks/service.ts';
import type { TaskMcpService } from '../../tasks/mcp.ts';
import { registerReportTools } from './report.ts';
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
import { publicToolError } from './common.ts';
import type { AuthService } from '../../auth/service.ts';
import { CAPABILITIES } from '../../auth/validation.ts';
import type { PlatformBrowserService } from '../../browser/service.ts';
import type { AuthStore } from '../../persistence/auth-store.ts';
import type { ConversationStore } from '../../persistence/conversation-store.ts';
import type { McpStore } from '../../persistence/mcp-store.ts';
import type { SecretStore } from '../../persistence/secrets.ts';
import type { SettingsStore } from '../../persistence/settings.ts';
import { chatLanguageSection } from '../context.ts';
import { getPlatformLanguage } from '../../persistence/settings.ts';
import type { RepairService } from '../../repair/service.ts';
import type { SourceService } from '../../source/service.ts';
import type { ResearchService } from '../../research/service.ts';
import type { LlmClient } from '../llm/client.ts';
import type { LlmSettings } from '../llm/settings.ts';
import { registerAuthTools } from './auth.ts';
import { readTextResource } from '../resources.ts';
import { registerBrowserTools } from './browser.ts';
import { serviceExposure } from './exposure.ts';
import { registerSettingsTools } from './settings.ts';
import { registerSourcesTools } from './sources.ts';
import { registerResearchTools } from './research.ts';

import {
  operatorContext,
  operatorSkills,
  readOperatorSkill,
} from '../context.ts';
export type ToolContext = {
  aiOperationId?: string;
  authInfo?: { clientId?: string };
  signal?: AbortSignal;
  tableGrants?: Array<{ id: string; access: 'read' | 'write' | 'manage' }>;
  createTables?: boolean;
  httpAuthConnectionIds?: string[];
  taskRun?: import('../../source/translation.ts').TranslationRun;
};
export type ToolAttachment = {
  type: 'image';
  data: string;
  mimeType: string;
  assetId: string;
};
export interface OmniToolRegistry {
  definitions(): Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
  entries(): Array<{
    name: string;
    title: string;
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

export type ToolAdder = <Input extends z.ZodTypeAny>(
  name: string,
  title: string,
  description: string,
  input: Input,
  annotations: Record<string, boolean>,
  effect: 'read' | 'write',
  guidance: { skills?: string[]; reason?: string },
  handler: (input: z.output<Input>, ctx?: ToolContext) => Promise<unknown>,
  output?: z.ZodTypeAny,
) => void;
export function createPlatformTools(
  options: PlatformServices,
): OmniToolRegistry {
  const tools = new Map<
    string,
    {
      title: string;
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

  async function execute(name: string, input: unknown, ctx?: ToolContext) {
    const tool = tools.get(name);
    if (!tool) throw new CollectionError('TOOL_NOT_FOUND', '工具不存在');
    let parsedInput: unknown;
    try {
      parsedInput = tool.inputSchema.parse(input);
    } catch (error) {
      throw new CollectionError(
        'INVALID_ARGUMENT',
        `工具参数不符合输入 schema（${name}）；${publicToolError(error).message}；请用 platform_tool_describe 读取该工具的参数定义后修正`,
      );
    }
    const raw = await withUsageRuntime(
      { parentOperationId: ctx?.aiOperationId ?? ctx?.authInfo?.clientId },
      () => tool.handler(parsedInput, ctx),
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
      when: 'Read or update language, article translation, model, and proxy settings.',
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
  function capabilityGroups() {
    const groups = new Map<string, string[]>();
    for (const name of tools.keys()) {
      const id = name.startsWith('topics_')
        ? 'topics'
        : ['http_request', 'network_diagnose'].includes(name)
          ? 'network'
          : name.startsWith('tables_') || name.startsWith('table_rows_')
            ? 'tables'
            : name.startsWith('tasks_') || name.startsWith('task_')
              ? 'tasks'
              : name.startsWith('research_')
                ? 'research'
                : name.startsWith('report_')
                  ? 'reports'
                  : name.startsWith('mcp_clients_')
                    ? 'clients'
                    : name.startsWith('platform_adapters_')
                      ? 'adapters'
                      : name.startsWith('platform_') ||
                          name.startsWith('skills_') ||
                          name === 'context_bootstrap'
                        ? 'discovery'
                        : name === 'sources_repair' ||
                            name.startsWith('repairs_')
                          ? 'repairs'
                          : name.startsWith('sources_')
                            ? 'sources'
                            : name.startsWith('runs_') ||
                                name.startsWith('items_')
                              ? 'runs-items'
                              : name.startsWith('conversations_')
                                ? 'records'
                                : name.startsWith('auth_') ||
                                    name.startsWith('secrets_')
                                  ? 'auth'
                                  : name.startsWith('settings_') ||
                                      name === 'embeddings_create' ||
                                      name.startsWith('storage_') ||
                                      name.startsWith('ai_usage_')
                                    ? 'settings'
                                    : name.startsWith('browser_')
                                      ? 'browser'
                                      : name.startsWith('assets_')
                                        ? 'assets'
                                        : undefined;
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

  const read = z.object({}).passthrough();
  const noInput = z.object({}).strict();
  const pagination = {
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).max(1_000_000).optional(),
  };
  const uuid = z.string().uuid();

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
      await options.auth.cancelClient(id);
      await options.browser.closeClient(id);
      return { revoked: true };
    },
    z.object({ revoked: z.boolean() }),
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
      const sources = await options.sources.list();
      return {
        version: '0.1.0',
        serverTime: new Date().toISOString(),
        counts: {
          sources: sources.length,
          enabledSources: sources.filter((source) => source.enabled).length,
          items: sources.reduce((sum, source) => sum + source.itemCount, 0),
        },
        capabilities: {
          authDrivers: true,
          oauth2: true,
          deviceCode: true,
          browser: options.browser.available,
          conversations: true,
          research: Boolean(options.research),
          processingTasks: Boolean(options.tasks),
          taskMcp: Boolean(options.taskMcp),
          structuredTables: Boolean(options.tables),
          topics: Boolean(options.topics),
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
    'Return the collector and auth SDK contracts, schemas and limits. Read this before writing code.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read platform guidance, schema or capability discovery; the tool is the navigation entry.',
    },
    async () => ({
      ...collectorContract(),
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
        sessionSeconds: 600,
        maxSessionSeconds: 1800,
      },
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
      const value = tools.get(name);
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
        title: value.title,
        description: value.description,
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
    async () => ({ items: ERROR_CODES }),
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
    async ({ id, path }) => readSkill(id, path ?? 'SKILL.md'),
    z.object({
      id: z.string(),
      path: z.string(),
      content: z.string(),
      contentType: z.string(),
      bytes: z.number(),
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
  registerFeedbackTools(options, add);
  registerTableTools(options, add);
  registerTopicTools(options, add);
  registerNetworkTools(options, add);
  add(
    'platform_resources_read',
    'Read platform resource',
    'Read a platform text resource in bounded character ranges. Supports item bodies, source/adapter/auth-driver code, operator Skills and docs. Follow nextOffset until null; no external URLs, credentials or arbitrary files.',
    z
      .object({
        uri: z.string().max(4096),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(2).max(12000).default(12000),
        version: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Shared bounded access to the same platform resources available through MCP.',
    },
    async ({ uri, offset, limit, version }) => {
      const resource = await readTextResource(options, uri, registry);
      if (version && resource.version !== version)
        throw new CollectionError(
          'RESOURCE_VERSION_CHANGED',
          '资源已更新，请从新版本的开头重新读取。',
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
  registerSourcesTools(options, add);
  registerReportTools(options, add);
  registerResearchTools(options, add);
  registerAuthTools(options, add);
  registerSettingsTools(options, add);
  registerUsageTools(options, add);
  registerBrowserTools(options, add);

  async function docsList(filter?: string) {
    const items: Array<{ id: string; title: string; description: string }> = [];
    for (const name of [
      'capability-spec.md',
      'development.md',
      'dynamic-auth-spec.md',
      'research-discovery.md',
      'tasks.md',
      'workflow-capabilities.md',
    ]) {
      if (
        !(
          await stat(join(options.docsRoot, name)).catch(() => undefined)
        )?.isFile()
      )
        continue;
      if (!name.endsWith('.md')) continue;
      const id = name.slice(0, -3);
      const content = await readFile(
        join(options.docsRoot, name),
        'utf8',
      ).catch(() => '');
      const title = /^#\s+(.+)$/m.exec(content)?.[1] ?? id;
      const description =
        content
          .split('\n')
          .find((line) => line.trim() && !line.startsWith('#'))
          ?.slice(0, 200) ?? '';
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
    if (
      ![
        'capability-spec',
        'development',
        'dynamic-auth-spec',
        'research-discovery',
        'tasks',
        'workflow-capabilities',
      ].includes(id)
    )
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
    return operatorSkills(options.skillsRoot).map(
      ({ id, description, files }) => ({ id, description, files }),
    );
  }
  async function readSkill(id: string, path: string) {
    return readOperatorSkill(options.skillsRoot, id, path);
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
    return {
      ...(await operatorContext(options.skillsRoot)),
      docs: await docsList(),
      language: await bootstrapLanguage(),
    };
  }

  const registry: OmniToolRegistry = {
    entries() {
      return [...tools].map(([name, value]) => ({ name, ...value }));
    },
    call: execute,
    definitions() {
      return [...tools.entries()].map(([name, value]) => {
        const parameters = z.toJSONSchema(value.inputSchema as z.ZodType, {
          io: 'input',
        }) as Record<string, unknown>;
        return {
          name,
          description:
            typeof value.description === 'string'
              ? value.description
              : value.title,
          inputSchema: parameters,
        };
      });
    },
    groups() {
      return capabilityGroups();
    },
    async invoke(name, input, ctx) {
      return (await execute(name, input, ctx)).value;
    },
  };
  for (const methods of Object.values(serviceExposure)) {
    for (const exposure of Object.values(methods)) {
      if ('tools' in exposure)
        for (const name of exposure.tools)
          if (!tools.has(name))
            throw new CollectionError(
              'CAPABILITY_UNCOVERED',
              `Missing tool ${name}`,
            );
    }
  }
  capabilityGroups();
  return registry;
}

const ERROR_CODES = [
  { code: 'RESEARCH_TASK_REFERENCED', message: 'Unlink the discovery task from all topics before deletion.', recoverable: true },
  ...[
    [
      'AUTH_CREDENTIAL_MANAGED',
      'This credential belongs to the linked account. Re-login there to update all linked sources; do not create a source-local copy.',
    ],
    [
      'MEDIA_STORAGE_LOW',
      'Read sources_storage to check the media volume. Free space and retry the write.',
    ],
    [
      'STORAGE_ITEM_PROTECTED',
      'Keep the item while a workflow or topic relies on it.',
    ],
    [
      'STORAGE_PREVIEW_CHANGED',
      'Read items_delete_preview again before asking to confirm the changed deletion.',
    ],
    [
      'STORAGE_RETENTION_PREVIEW_REQUIRED',
      'Use storage_retention_preview followed by storage_retention_apply after the owner confirms permanent expiry.',
    ],
    [
      'TOPIC_NOT_FOUND',
      'Read topics_list and select an existing workbench topic.',
    ],
    [
      'TOPIC_REVISION_CONFLICT',
      'Read topics_get and merge changes against the current revision.',
    ],
    [
      'TOPIC_REFERENCE_INVALID',
      'Check the referenced tables, processing tasks and discovery task.',
    ],
    [
      'TOPIC_TASK_ASSIGNED',
      'A processing task can be associated with one workbench topic.',
    ],
    [
      'TOPIC_WORKFLOW_IN_USE',
      'Unlink the workflow in the topic before deleting it.',
    ],
    [
      'TABLE_UPSTREAM_UNAVAILABLE',
      'Keep an enabled publisher or explicitly pause dependent subscriptions.',
    ],
    [
      'TABLE_PUBLICATION_CYCLE',
      'Break the cycle between published outputs and table subscriptions.',
    ],
    [
      'TABLE_PUBLICATION_SCHEMA_FIXED',
      'Publish a new table ID to change the schema.',
    ],
    [
      'TABLE_PUBLISHER_REQUIRED',
      'A published table only accepts writes from its configured workflow.',
    ],
    [
      'FEEDBACK_NOT_FOUND',
      'Read platform_feedback_list and select an existing record.',
    ],
    [
      'FEEDBACK_REVISION_CONFLICT',
      'Read platform_feedback_get and merge against the current revision.',
    ],
    [
      'FEEDBACK_UNAVAILABLE',
      'This deployment does not provide maintenance feedback storage.',
    ],
    [
      'TASK_WORKFLOW_IN_USE',
      'Migrate retained dataset inputs and update dependent workflows before deleting the producer.',
    ],
    ['TASK_NOT_FOUND', 'Read tasks_list and select an existing task.'],
    ['TASK_RUN_NOT_FOUND', 'Read tasks_get and select an existing run.'],
    [
      'TASK_REVISION_CONFLICT',
      'Read the latest task and merge the requested edit before retrying.',
    ],
    ['TASK_REVISION_REQUIRED', 'Updates require the current task revision.'],
    [
      'TASK_COLLECTION_EVENT_REQUIRED',
      'This task runs when an eligible new item is committed by collection.',
    ],
    ['TASK_BUSY', 'Wait for or cancel the active task run.'],
    ['TASK_CAPACITY', 'Four processing runs are active; wait for capacity.'],
    [
      'TASK_DATA_INVALID',
      'A capability returned no JSON value. Read the failed node and correct its return value.',
    ],
    [
      'TASK_NO_ITEMS',
      'No pending matching content. Supply explicit input for a bounded manual debug run, or wait for new content.',
    ],
    [
      'TASK_DEFINITION_INVALID',
      'Read tasks_contract and correct the definition.',
    ],
    [
      'TASK_GRAPH_INVALID',
      'Use unique node IDs, existing dependencies and an acyclic graph.',
    ],
    [
      'TASK_CODE_INVALID',
      'Call tasks_validate for safe compiler diagnostics and correct the node code.',
    ],
    ['TASK_TOOL_DENIED', 'Declare only the supported read tools on the node.'],
    [
      'TASK_MCP_DENIED',
      'Declare the exact MCP connection and tool on the node.',
    ],
    [
      'TASK_MCP_NOT_FOUND',
      'Read task_mcp_list and select an existing connection.',
    ],
    [
      'TASK_MCP_FAILED',
      'Check remote connectivity and host-managed authorization before retrying.',
    ],
    [
      'TASK_MCP_TOOL_FAILED',
      'Inspect remote effects before intentionally rerunning.',
    ],
    [
      'RESEARCH_SEARCH_TOOL_INVALID',
      'Bind an existing tool explicitly declared read-only and not destructive.',
    ],
    [
      'RESEARCH_SEARCH_ARGUMENT_INVALID',
      'Inspect research_search_provider and correct native tool arguments.',
    ],
    [
      'RESEARCH_SEARCH_CONFIG_INVALID',
      'Select and save a valid search binding.',
    ],
    [
      'RESEARCH_SEARCH_RATE_LIMITED',
      'Wait for the recorded search connection cooldown; independent original-site routes remain available.',
    ],
    [
      'TASK_DATA_LIMIT',
      'Reduce or paginate node inputs, model context and outputs.',
    ],
    ['TASK_AI_LIMIT', 'The AI node exhausted its bounded model rounds.'],
    [
      'TASK_TIMEOUT',
      'The run exceeded its overall deadline; inspect committed results first.',
    ],
    [
      'TASK_STEP_TIMEOUT',
      'The node exceeded its deadline; inspect effects before rerunning.',
    ],
    [
      'TASK_STEP_FAILED',
      'Inspect node input/code/trace and apply a minimal correction.',
    ],
    [
      'TASK_INTERRUPTED',
      'The host restarted. Effects are not replayed; inspect results before rerunning.',
    ],
    [
      'TASK_CANCELLED',
      'Cancellation is final; committed results are retained.',
    ],
  ].map(([code, message]) => ({ code, message, recoverable: true })),
  {
    code: 'INVALID_ARGUMENT',
    message:
      'Arguments do not match the tool schema. Read the current tool description.',
    recoverable: true,
  },
  {
    code: 'TOOL_OUTPUT_INVALID',
    message:
      'The host rejected an invalid tool result; do not treat it as success.',
    recoverable: false,
  },
  {
    code: 'SKILL_FILE_UNAVAILABLE',
    message:
      'Required operator guidance is missing or unreadable; repair the installed files.',
    recoverable: false,
  },
  {
    code: 'SKILL_INVALID',
    message: 'Operator Skill metadata or catalog is invalid.',
    recoverable: false,
  },
  {
    code: 'INVALID_PATH',
    message: 'Read a valid owner Skill ID and safe relative file path.',
    recoverable: true,
  },
  {
    code: 'AGENT_PROMPT_MISSING',
    message: 'A required installed Prompt is unavailable.',
    recoverable: false,
  },
  {
    code: 'REPAIR_OUTPUT_INVALID',
    message: 'The model did not return a valid structured repair candidate.',
    recoverable: true,
  },
  {
    code: 'REPAIR_SCOPE_DENIED',
    message: 'Automatic repair cannot operate on that object.',
    recoverable: false,
  },
  {
    code: 'REPAIR_TOOL_NOT_ALLOWED',
    message: 'Automatic repair is restricted to its research tool set.',
    recoverable: false,
  },
  {
    code: 'CONVERSATION_BUSY',
    message:
      'Another request is active in this conversation; await its result.',
    recoverable: true,
  },

  {
    code: 'SOURCE_NOT_FOUND',
    message: 'Source does not exist; list sources first.',
    recoverable: true,
  },
  {
    code: 'SOURCE_BUSY',
    message: 'Source is running/updating; query status before retrying.',
    recoverable: true,
  },
  {
    code: 'AUTH_NOT_FOUND',
    message: 'Authorization connection does not exist.',
    recoverable: true,
  },
  {
    code: 'AUTH_BUSY',
    message:
      'This authorization connection already has an active login session.',
    recoverable: true,
  },
  {
    code: 'AUTH_DRIVER_OUTPUT_INVALID',
    message:
      'Dynamic driver returned an invalid interaction/output. Fix the DB code.',
    recoverable: true,
  },
  {
    code: 'AUTH_SDK_UNSUPPORTED',
    message: 'A required host capability is unavailable.',
    recoverable: false,
  },
  {
    code: 'LOGIN_SESSION_UNAVAILABLE',
    message:
      'Session was cleaned up or lost after restart; read auth_connections_get.',
    recoverable: true,
  },
  {
    code: 'INTERACTION_STALE',
    message: 'The interaction step was already consumed; use the latest view.',
    recoverable: true,
  },
  {
    code: 'INPUT_CONFLICT',
    message: 'The same submissionId was reused with different values.',
    recoverable: true,
  },
  {
    code: 'REPAIR_RESULT_UNAVAILABLE',
    message: 'A running repair could not be recovered after restart.',
    recoverable: false,
  },
  ...[
    [
      'AUTH_CONNECTION_REQUIRED',
      'Select a login connection before enabling or running this source.',
    ],
    [
      'AUTH_DRIVER_MISMATCH',
      'The selected connection does not match the source login requirement.',
    ],
    [
      'AUTH_CONNECTION_IN_USE',
      'Unbind sources before deleting their login connection.',
    ],
    [
      'AUTH_DRIVER_IN_USE',
      'Delete or replace connections before deleting their driver.',
    ],
    [
      'AUTH_ACCOUNT_MISMATCH',
      'The verified account differs from the existing connection; old credentials were kept.',
    ],
    [
      'AUTH_ACCOUNT_EXISTS',
      'Use the existing connection for this verified account.',
    ],
    [
      'AUTH_IDENTITY_UNVERIFIED',
      'Account deduplication requires verified identity evidence.',
    ],
    [
      'AUTH_IDENTITY_INVALID',
      'The verified response has no usable stable account identifier.',
    ],
    [
      'AUTH_CONFIGURATION_CHANGED',
      'Connection authorization changed; start a new login.',
    ],
  ].map(([code, message]) => ({ code, message, recoverable: true })),
];
