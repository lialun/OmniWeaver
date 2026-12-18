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

export type BaseMcpDeps = {
  modules: ModuleService;
  dbService: DbService;
  eventBus: EventBus;
  vault: VaultApi;
};

function formatError(error: unknown) {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'INTERNAL_ERROR';
  const message = error instanceof Error ? error.message : String(error);
  return { code, message };
}

export function createBaseMcpServer(deps: BaseMcpDeps) {
  const server = new McpServer({ name: 'omniweaver', version: '0.2.0' });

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
    'Create a new module by supplying manifest.json plus any backend .ts and frontend ui/* files. Compiles and validates TS entrypoints before saving.',
    moduleCreateInput,
    (input, signal) => deps.modules.create(input, signal),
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
    'Create or update a file inside a module using expectedRevision. Supports mode:"preview" or "save".',
    moduleFileWriteInput,
    (input, signal) => deps.modules.writeFile(input, signal),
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
    (input, signal) => deps.modules.check(input, signal),
  );
  addTool(
    'module_run',
    'Run a module in the sandbox',
    'Execute a module entrypoint in the isolated sandbox and return output, logs and duration.',
    moduleRunInput,
    (input, signal) => deps.modules.run(input, signal),
  );

  // --- 2. Native PostgreSQL DB Governance & Query tools (8) ---
  addTool(
    'db_guide',
    'Read database modeling, quality and indexing standards',
    'Read mandatory PostgreSQL modeling rules (app_data schema isolation, snake_case naming, required table/column comments, primary key & audit columns, anti-patterns and index governance). Always read before creating tables.',
    z.object({}).strict(),
    async () => deps.dbService.guide(),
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
    'Create a real PostgreSQL table in app_data with strict host-enforced quality rules: snake_case identifiers, mandatory table & column comments, explicit primary key, auto created_at/updated_at, and optional initial indexes. Rejects single-jsonb dump tables.',
    createTableInput,
    (input) => deps.dbService.createTable(input),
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
        value: z.string().min(1).max(8192),
      })
      .strict(),
    async ({ key, value }) => deps.vault.set(key, value),
  );

  return server;
}
