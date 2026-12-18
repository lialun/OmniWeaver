import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { EventBus } from '../events/bus.ts';
import {
  moduleCheckInput,
  moduleCreateInput,
  moduleFileDeleteInput,
  moduleFileReadInput,
  moduleFileWriteInput,
  moduleFilesListInput,
  moduleRunInput,
  moduleToggleInput,
  modulesListInput,
  type ModuleService,
} from '../modules/service.ts';
import {
  alterTableInput,
  createIndexInput,
  createTableInput,
  sqlExecInput,
  sqlExplainInput,
  sqlQueryInput,
  type DbService,
} from '../db/service.ts';

export type VaultApi = {
  list(): Promise<Array<{ key: string; updatedAt: string }>>;
  set(key: string, value: string): Promise<{ key: string; updatedAt: string }>;
  delete(key: string): Promise<{ deleted: boolean }>;
};

export const mcpSessionStore = new AsyncLocalStorage<string>();

const SKILL_TTL_MS = 30 * 60 * 1000;

export class SkillGate {
  private readonly sessions = new Map<string, { skills: Set<string>; expiresAt: number }>();

  markRead(sessionKey: string, uri: string) {
    const now = Date.now();
    this.prune(now);
    let entry = this.sessions.get(sessionKey);
    if (!entry || entry.expiresAt <= now) {
      entry = { skills: new Set(), expiresAt: now + SKILL_TTL_MS };
      this.sessions.set(sessionKey, entry);
    } else {
      entry.expiresAt = now + SKILL_TTL_MS;
    }
    entry.skills.add(uri);
  }

  assertRead(sessionKey: string, requiredUris: string[], targetName: string) {
    if (!requiredUris.length) return;
    const now = Date.now();
    const entry = this.sessions.get(sessionKey);
    const readSet = entry && entry.expiresAt > now ? entry.skills : undefined;
    const missing = requiredUris.filter((u) => !readSet?.has(u));
    if (missing.length > 0) {
      const nextCalls = missing.map((u) => {
        if (u === 'platform/db-guide') return 'db_guide({})';
        const [moduleId, skillId] = u.split('/');
        return `skills_read({ moduleId: "${moduleId}", skillId: "${skillId}" })`;
      });
      throw Object.assign(
        new Error(
          `执行 ${targetName} 前，必须先阅读前置规范：${missing.join(', ')}。请先调用 ${nextCalls.join('、')} 后再重试。`,
        ),
        { code: 'SKILL_REQUIRED' },
      );
    }
  }

  private prune(now: number) {
    if (this.sessions.size < 64) return;
    for (const [k, v] of this.sessions) {
      if (v.expiresAt <= now) this.sessions.delete(k);
    }
  }
}

export type BaseMcpDeps = {
  modules: ModuleService;
  dbService: DbService;
  eventBus: EventBus;
  vault: VaultApi;
  skillGate?: SkillGate;
};

const BASE_MCP_INSTRUCTIONS =
  'OmniWeaver 平台底座 MCP：执行任何写操作前必须先阅读对应规范。创建或修改模块代码前请先调用 skills_read({ moduleId: "platform", skillId: "engineering-principles" })；建表前请先调用 db_guide({})；调用带 requiresSkills 的模块写方法前请先阅读对应模块的 Skill。';

function formatError(error: unknown) {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'INTERNAL_ERROR';
  const message = error instanceof Error ? error.message : String(error);
  return { code, message };
}

export function createBaseMcpServer(deps: BaseMcpDeps) {
  const server = new McpServer(
    { name: 'omniweaver', version: '0.2.0' },
    { instructions: BASE_MCP_INSTRUCTIONS },
  );
  const gate = deps.skillGate ?? new SkillGate();
  const sessionKey = () => mcpSessionStore.getStore() ?? 'default';

  function addTool<T extends z.ZodType>(
    name: string,
    title: string,
    description: string,
    inputSchema: T,
    handler: (input: z.output<T>, signal?: AbortSignal) => Promise<unknown>,
  ) {
    (
      server.registerTool as (
        name: string,
        config: Record<string, unknown>,
        cb: (input: unknown, ctx: { mcpReq: { signal?: AbortSignal } }) => Promise<unknown>,
      ) => unknown
    )(
      name,
      {
        title,
        description,
        inputSchema,
        outputSchema: z.looseObject({}),
      },
      async (input, ctx) => {
        try {
          const parsed = inputSchema.parse(input);
          const value = await handler(parsed, ctx.mcpReq.signal);
          const obj =
            value && typeof value === 'object' && !Array.isArray(value)
              ? (value as Record<string, unknown>)
              : { result: value };
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(obj) }],
            structuredContent: obj,
          };
        } catch (error) {
          const err = formatError(error);
          return {
            isError: true,
            content: [{ type: 'text' as const, text: JSON.stringify(err) }],
            structuredContent: err,
          };
        }
      },
    );
  }

  // --- 1. Module IDE tools (10) ---
  addTool(
    'module_schema',
    'Read module manifest schema and SDK types',
    'Return the manifest.json JSON Schema, @omniweaver/sdk TypeScript declarations, cross-module import rules, UI iframe Bridge API and starter examples. Always call this before authoring a new module.',
    z.object({}).strict(),
    async () => deps.modules.schema(),
  );
  addTool(
    'modules_list',
    'List platform modules',
    'List installed platform modules with pagination, views, enabled status, revision and file paths.',
    modulesListInput,
    (input) => deps.modules.list(input),
  );
  addTool(
    'module_create',
    'Create a module from files',
    'Create a new module by supplying manifest.json plus any backend .ts and frontend ui/* files. Compiles and validates TS entrypoints before saving. Requires reading platform/engineering-principles first.',
    moduleCreateInput,
    (input) => {
      if (input.mode === 'save') {
        gate.assertRead(sessionKey(), ['platform/engineering-principles'], 'module_create');
      }
      return deps.modules.create(input);
    },
  );
  addTool(
    'module_files_list',
    'List files in a module',
    'List all files inside a module with byte size, line count and current revision.',
    moduleFilesListInput,
    (input) => deps.modules.listFiles(input),
  );
  addTool(
    'module_file_read',
    'Read a module file',
    'Read a module file with line-based pagination (startLine, maxLines) and current revision.',
    moduleFileReadInput,
    (input) => deps.modules.readFile(input),
  );
  addTool(
    'module_file_write',
    'Write or update a module file',
    'Create or update a file inside a module using expectedRevision. Supports mode:"preview" or "save". Saving requires reading platform/engineering-principles first.',
    moduleFileWriteInput,
    (input) => {
      if (input.mode === 'save') {
        gate.assertRead(sessionKey(), ['platform/engineering-principles'], 'module_file_write');
      }
      return deps.modules.writeFile(input);
    },
  );
  addTool(
    'module_file_delete',
    'Delete a module file or module',
    'Delete a file inside a module, or delete the entire module by targeting manifest.json.',
    moduleFileDeleteInput,
    (input) => deps.modules.deleteFile(input),
  );
  addTool(
    'module_toggle',
    'Enable or disable a module',
    'Enable or disable a module, activating or stopping its cron/event triggers and sidebar/settings UI views.',
    moduleToggleInput,
    (input) => deps.modules.setEnabled(input),
  );
  addTool(
    'module_check',
    'Check a module for compilation and manifest diagnostics',
    'Compile all TypeScript entrypoints (including cross-module imports) and validate manifest.json without mutating state.',
    moduleCheckInput,
    (input) => deps.modules.check(input),
  );
  addTool(
    'module_run',
    'Run a module entrypoint',
    'Execute a module entrypoint in-process and return output, logs and duration.',
    moduleRunInput,
    (input) => deps.modules.run(input),
  );
  addTool(
    'module_actions_list',
    'List registered module actions',
    'List actions declared across platform modules with their public visibility status and input schemas.',
    z
      .object({
        moduleId: z.string().optional(),
        publicOnly: z.boolean().optional(),
        includeDisabled: z.boolean().optional(),
        query: z.string().max(120).optional(),
      })
      .strict(),
    async (input) => ({ items: await deps.modules.listActions(input) }),
  );
  addTool(
    'module_action_call',
    'Invoke a module action directly',
    'Execute a declared module action (format: moduleId.actionName) with JSON Schema validation. Checks requiresSkills if declared on the action.',
    z
      .object({
        actionId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_-]{0,63}$/),
        input: z.json().default({}),
      })
      .strict(),
    async (input) => {
      const moduleId = input.actionId.slice(0, input.actionId.indexOf('.'));
      const actions = await deps.modules.listActions({ moduleId, includeDisabled: true });
      const act = actions.find((a) => a.actionId === input.actionId);
      if (act?.requiresSkills?.length) {
        gate.assertRead(sessionKey(), act.requiresSkills, input.actionId);
      }
      return deps.modules.callAction(input.actionId, input.input);
    },
  );
  addTool(
    'skills_list',
    'List platform and module skills',
    'Discover authoring and operational Skills declared by the platform base and enabled modules (progressive disclosure: titles and whenToUse only).',
    z
      .object({
        moduleId: z.string().max(64).optional(),
        query: z.string().max(120).optional(),
      })
      .strict(),
    async (input) => ({ items: await deps.modules.listSkills(input) }),
  );
  addTool(
    'skills_read',
    'Read one skill document',
    'Load the full Markdown instructions for a specific platform or module Skill (e.g. moduleId:"ingest", skillId:"source-authoring").',
    z
      .object({
        moduleId: z.string().min(1).max(64),
        skillId: z.string().min(1).max(64),
      })
      .strict(),
    async (input) => {
      const res = await deps.modules.readSkill(input.moduleId, input.skillId);
      gate.markRead(sessionKey(), `${input.moduleId}/${input.skillId}`);
      return res;
    },
  );

  // --- 2. Native PostgreSQL DB Governance & Query tools (8) ---
  addTool(
    'db_guide',
    'Read database modeling, quality and indexing standards',
    'Read mandatory PostgreSQL modeling rules (app_data schema isolation, snake_case naming, required table/column comments, primary key & audit columns, anti-patterns and index governance). Always read before creating tables.',
    z.object({}).strict(),
    async () => {
      const res = await deps.dbService.guide();
      gate.markRead(sessionKey(), 'platform/db-guide');
      return res;
    },
  );
  addTool(
    'db_tables',
    'Inspect native PostgreSQL tables, columns, comments and indexes',
    'List all native PostgreSQL tables in app_data with their business comments, columns, types, defaults, column comments and existing indexes. Always inspect existing tables before creating a new one.',
    z.object({ query: z.string().trim().max(120).optional() }).strict(),
    ({ query }) => deps.dbService.listTables(query),
  );
  addTool(
    'db_table_create',
    'Create a governed native PostgreSQL table in app_data',
    'Create a real PostgreSQL table in app_data with strict host-enforced quality rules: snake_case identifiers, mandatory table & column comments, explicit primary key, auto created_at/updated_at, and optional initial indexes. Rejects single-jsonb dump tables. Requires calling db_guide first.',
    createTableInput,
    (input) => {
      gate.assertRead(sessionKey(), ['platform/db-guide'], 'db_table_create');
      return deps.dbService.createTable(input);
    },
  );
  addTool(
    'db_table_alter',
    'Safely evolve an existing app_data table',
    'Add commented columns or update table/column comments on an existing app_data table without destructive drops.',
    alterTableInput,
    (input) => deps.dbService.alterTable(input),
  );
  addTool(
    'db_index_create',
    'Create a standardized index on an app_data table',
    'Create a B-Tree, Unique or GIN index (named idx_<table>_<cols> or uq_<table>_<cols>) on an existing app_data table to eliminate sequential scans.',
    createIndexInput,
    (input) => deps.dbService.createIndex(input),
  );
  addTool(
    'db_explain',
    'Analyze query execution plan and detect missing indexes',
    'Run EXPLAIN (FORMAT JSON) on a read-only SELECT against app_data and flag Seq Scan warnings with index recommendations.',
    sqlExplainInput,
    (input) => deps.dbService.explain(input),
  );
  addTool(
    'db_query',
    'Run a parameterized read-only SELECT on app_data',
    'Execute a read-only SELECT / WITH query against app_data native tables using $1, $2 parameters. Supports full PostgreSQL JOIN, aggregation, window functions and indexes.',
    sqlQueryInput,
    (input) => deps.dbService.query(input),
  );
  addTool(
    'db_exec',
    'Run a parameterized INSERT / UPDATE / DELETE on app_data',
    'Execute a parameterized write statement against app_data native tables and publish a db:<table> event to the in-memory bus.',
    sqlExecInput,
    (input) => deps.dbService.exec(input),
  );

  // --- 3. Event Bus & Vault tools (4) ---
  addTool(
    'events_publish',
    'Publish an in-memory event',
    'Publish a JSON payload to the in-memory Pub/Sub event bus, triggering subscribed enabled modules.',
    z
      .object({
        topic: z.string().trim().min(1).max(120),
        payload: z.json().default(null),
      })
      .strict(),
    async ({ topic, payload }) => deps.eventBus.publish(topic, payload, 'mcp'),
  );
  addTool(
    'events_recent',
    'Inspect recent bus events',
    'Read recent in-memory Pub/Sub events for debugging.',
    z
      .object({
        topicPrefix: z.string().max(120).optional(),
        limit: z.number().int().min(1).max(200).default(30),
      })
      .strict(),
    async ({ topicPrefix, limit }) => ({
      items: deps.eventBus.recent(topicPrefix, limit),
      patterns: deps.eventBus.patterns(),
    }),
  );
  addTool(
    'secrets_list',
    'List secret keys in the vault',
    'List stored secret names and timestamps (never returns plaintext values).',
    z.object({}).strict(),
    async () => ({ items: await deps.vault.list() }),
  );
  addTool(
    'secrets_set',
    'Store an encrypted secret in the vault',
    'Encrypt and store a secret by key for host-side header injection in module HTTP requests.',
    z
      .object({
        key: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
        value: z.string().min(1).max(262144),
      })
      .strict(),
    async ({ key, value }) => deps.vault.set(key, value),
  );

  return server;
}
