import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { EventBus } from '../events/bus.ts';
import type { AuditService } from '../kernel/audit.ts';
import type { GraphService } from '../kernel/graph.ts';
import type { RecordService } from '../kernel/records.ts';
import type { TelemetryService } from '../kernel/telemetry.ts';
import {
  appCheckInput,
  appCreateInput,
  appFileDeleteInput,
  appFileReadInput,
  appFileWriteInput,
  appFilesListInput,
  appsListInput,
  type AppService,
} from '../apps/service.ts';
import { appIdSchema } from '../apps/contracts.ts';
import {
  sqlExplainInput,
  sqlQueryInput,
  type DbService,
} from '../db/service.ts';

export type VaultApi = {
  list(): Promise<Array<{ key: string; updatedAt: string }>>;
  set(key: string, value: string): Promise<{ key: string; updatedAt: string }>;
  delete(key: string): Promise<{ deleted: boolean }>;
  inspectMeta?(key: string): Promise<Record<string, unknown> | undefined>;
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

  assertRead(
    sessionKey: string,
    requiredUris: string[],
    targetName: string,
    options?: { readSkillToolName?: string; supportsDbGuide?: boolean },
  ) {
    if (!requiredUris.length) return;
    const now = Date.now();
    const entry = this.sessions.get(sessionKey);
    const readSet = entry && entry.expiresAt > now ? entry.skills : undefined;
    const missing = requiredUris.filter((u) => !readSet?.has(u));
    if (missing.length > 0) {
      const readTool = options?.readSkillToolName ?? 'skills_read';
      const supportsDbGuide = options?.supportsDbGuide ?? readTool === 'skills_read';
      const firstMissing = missing[0]!;
      const [firstApp, firstSkill] = firstMissing.split('/');
      const nextCalls = missing.map((u) => {
        if (supportsDbGuide && u === 'platform/db-guide') return 'db_guide({})';
        const [appId, skillId] = u.split('/');
        return `${readTool}({ appId: "${appId}", skillId: "${skillId}" })`;
      });
      const nextCall =
        supportsDbGuide && firstMissing === 'platform/db-guide'
          ? { tool: 'db_guide', arguments: {} }
          : { tool: readTool, arguments: { appId: firstApp, skillId: firstSkill } };
      throw Object.assign(
        new Error(
          `Before running ${targetName}, you must read required skill(s): ${missing.join(', ')}. Call ${nextCalls.join(' and ')} first, then retry.`,
        ),
        { code: 'SKILL_REQUIRED', nextCall },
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

export type DevMcpDeps = {
  apps: AppService;
  records: RecordService;
  graph: GraphService;
  audit: AuditService;
  dbService: DbService;
  eventBus: EventBus;
  vault: VaultApi;
  telemetry?: TelemetryService;
  skillGate?: SkillGate;
};

const DEV_MCP_INSTRUCTIONS =
  'OmniWeaver Microkernel Dev MCP (Single App Layer). Mandatory workflow: (1) Before creating or editing app code, manifests, or skills, call skills_read({ appId: "platform", skillId: "engineering-principles" }). (2) Before defining or changing manifest.tables, call db_guide({}) and verify indexes with db_explain. (3) Before writing MCP schemas, skills, or LLM prompts, call skills_read({ appId: "platform", skillId: "prompt-and-skill-authoring" }) — ALL MCP schemas, skills, and prompts MUST be written in English. (4) Use virtual imports (@omniweaver/apps/*, @omniweaver/records/*) for direct calls and 8-field Pub/Sub events for async flows. (5) Configuration record creation/updates happen through host app actions (app_action_call), not raw record tools. (6) Always call *_preview to obtain a one-time confirmToken and confirm with the user before uninstalling apps or deleting records.';

function hasManifestTables(rawManifest: unknown): boolean {
  if (typeof rawManifest !== 'string') return false;
  try {
    const parsed = JSON.parse(rawManifest) as { tables?: unknown };
    return Array.isArray(parsed?.tables) && parsed.tables.length > 0;
  } catch {
    return false;
  }
}

type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

function formatError(error: unknown) {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'INTERNAL_ERROR';
  const message = error instanceof Error ? error.message : String(error);
  const details =
    error && typeof error === 'object' && 'details' in error
      ? (error as { details?: unknown }).details
      : undefined;
  const nextCall =
    error && typeof error === 'object' && 'nextCall' in error
      ? (error as { nextCall?: unknown }).nextCall
      : undefined;
  return {
    code,
    message,
    ...(details !== undefined ? { details } : {}),
    ...(nextCall !== undefined ? { nextCall } : {}),
  };
}

export function createDevMcpServer(deps: DevMcpDeps) {
  const server = new McpServer(
    { name: 'omniweaver-dev', version: '1.0.0' },
    { instructions: DEV_MCP_INSTRUCTIONS },
  );
  const gate = deps.skillGate ?? new SkillGate();
  const sessionKey = () => mcpSessionStore.getStore() ?? 'default';

  function addTool<T extends z.ZodType>(
    name: string,
    title: string,
    description: string,
    inputSchema: T,
    annotations: ToolAnnotations,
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
        annotations,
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

  // --- 1. Unified Application Development & Lifecycle Tools ---
  addTool(
    'app_schema',
    'Read application manifest schema and SDK types',
    'Return the manifest.json JSON Schema, @omniweaver/sdk TypeScript declarations, virtual import rules, sidebar groups, and UI Bridge API. Pass section to fetch only what you need and save tokens.',
    z
      .object({
        section: z
          .enum(['all', 'manifest', 'sdk', 'bridge', 'sidebar'])
          .default('all')
          .describe('Optional filter returning only one section to save tokens (default "all").'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async ({ section }) => deps.apps.schema(section),
  );
  addTool(
    'apps_list',
    'List installed applications',
    'List installed applications (user apps, workspace container, and protected builtin system apps) with version, owned tables, skills, and revision.',
    appsListInput,
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    (input) => deps.apps.list(input),
  );
  addTool(
    'app_detail',
    'Inspect an application and all its assets',
    'Return application metadata along with owned/dataset tables, Skills, contained configuration records, and external app dependencies.',
    z.object({ appId: appIdSchema.describe('Target app ID to inspect.') }).strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    ({ appId }) => deps.apps.getDetail(appId),
  );
  addTool(
    'app_create',
    'Create an application (container, Skill pack, library, or full app)',
    'Create an application by supplying either lightweight metadata (id + name + description) or files (manifest.json + optional .ts / ui/* / skills/* / locales/*). Save mode with files requires reading platform/engineering-principles (and db_guide when manifest.tables is declared).',
    appCreateInput,
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async (input) => {
      if (input.mode === 'save' && input.files && Object.keys(input.files).length > 0) {
        const reqSkills = ['platform/engineering-principles'];
        if (hasManifestTables(input.files['manifest.json'])) reqSkills.push('platform/db-guide');
        gate.assertRead(sessionKey(), reqSkills, 'app_create', { readSkillToolName: 'skills_read', supportsDbGuide: true });
      }
      return deps.apps.create(input, 'mcp');
    },
  );
  addTool(
    'app_files_list',
    'List files inside an application',
    'List all files inside an application with byte size, line count, version, and current revision (use this revision as expectedRevision for writes).',
    appFilesListInput,
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    (input) => deps.apps.listFiles(input),
  );
  addTool(
    'app_file_read',
    'Read an application file',
    'Read a UTF-8 file inside an application with line-based pagination (startLine, maxLines up to 2000) and current revision.',
    appFileReadInput,
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    (input) => deps.apps.readFile(input),
  );
  addTool(
    'app_file_write',
    'Write or update one or multiple application files atomically',
    'Update a single file (path + content) or multiple files atomically (files map) using expectedRevision. Supports mode:"preview" or "save". Automatically syncs manifest.tables and recalculates DAG edges. Requires platform/engineering-principles (and db_guide if editing manifest.tables).',
    appFileWriteInput,
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async (input) => {
      if (input.mode === 'save') {
        const reqSkills = ['platform/engineering-principles'];
        const touchedManifest = input.path === 'manifest.json' ? input.content : input.files?.['manifest.json'];
        if (touchedManifest && hasManifestTables(touchedManifest)) {
          reqSkills.push('platform/db-guide');
        }
        gate.assertRead(sessionKey(), reqSkills, 'app_file_write', { readSkillToolName: 'skills_read', supportsDbGuide: true });
      }
      return deps.apps.writeFile(input);
    },
  );
  addTool(
    'app_file_delete',
    'Delete a non-manifest file inside an application',
    'Remove a single file from an application using expectedRevision. To uninstall an entire application, use app_uninstall_preview + app_uninstall.',
    appFileDeleteInput,
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    (input) => deps.apps.deleteFile(input),
  );
  addTool(
    'app_check',
    'Check an application for compilation, security, and quality diagnostics',
    'Compile all TypeScript entrypoints and HTML <script type="module"> blocks, verify virtual imports, action exports, locale JSON, skill structure, and English-only AI/MCP standards without mutating state.',
    appCheckInput,
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    (input) => deps.apps.check(input),
  );
  addTool(
    'app_daemons_list',
    'List active background daemons across applications',
    'Inspect live background daemons declared under triggers.daemons, including running/backoff state, uptime, restart count, and last error.',
    z.object({ appId: z.string().max(64).optional().describe('Optional filter by app ID.') }).strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async (input) => ({ items: deps.apps.listDaemons(input) }),
  );
  addTool(
    'app_actions_list',
    'List registered application actions',
    'List actions declared across applications (public and private) with visibility status and input/output schemas.',
    z
      .object({
        appId: z.string().optional().describe('Optional filter by app ID.'),
        publicOnly: z.boolean().optional().describe('When true, return only public: true actions exposed on /api/mcp.'),
        query: z.string().max(120).optional().describe('Optional keyword search.'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async (input) => ({ items: await deps.apps.listActions(input) }),
  );
  addTool(
    'app_action_call',
    'Invoke an application action directly',
    'Execute any declared application action (format: "<appId>.<actionName>") with JSON Schema validation. Also used to create/update configuration records via their host app actions. Checks requiresSkills when declared.',
    z
      .object({
        actionId: z
          .string()
          .regex(/^[a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_-]{0,63}$/)
          .describe('Target action ID in "<appId>.<actionName>" format.'),
        input: z.json().default({}).describe('JSON input payload matching the action inputSchema.'),
      })
      .strict(),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (input) => {
      const appId = input.actionId.slice(0, input.actionId.indexOf('.'));
      const actions = await deps.apps.listActions({ appId });
      const act = actions.find((a) => a.actionId === input.actionId);
      if (act?.requiresSkills?.length) {
        gate.assertRead(sessionKey(), act.requiresSkills, input.actionId, { readSkillToolName: 'skills_read', supportsDbGuide: true });
      }
      return deps.apps.callAction(input.actionId, input.input);
    },
  );
  addTool(
    'app_attach_record',
    'Attach a configuration record to an application',
    'Link an existing configuration record (app:type:key) into a specific application container.',
    z
      .object({
        appId: appIdSchema.describe('Destination app ID.'),
        recordId: z.string().min(3).max(180).describe('Canonical record ID (format app:type:key).'),
        origin: z.enum(['package', 'local']).default('local').describe('Ownership origin: "local" (default) or "package".'),
      })
      .strict(),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    ({ appId, recordId, origin }) => deps.apps.attachRecord(appId, recordId, origin),
  );
  addTool(
    'app_detach_record',
    'Detach a configuration record from an application back to workspace',
    'Remove an application link to a configuration record; if no other app references it, automatically re-homes it to workspace.',
    z
      .object({
        appId: appIdSchema.describe('App ID to detach from.'),
        recordId: z.string().min(3).max(180).describe('Canonical record ID (format app:type:key).'),
      })
      .strict(),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    ({ appId, recordId }) => deps.apps.detachRecord(appId, recordId),
  );
  addTool(
    'app_uninstall_preview',
    'Preview application uninstall impact and obtain confirmToken',
    'Read-only dry run computing owned tables, file sizes, selectable vs locked records, autoremove candidates, and a one-time confirmToken.',
    z.object({ appId: appIdSchema.describe('App ID to preview uninstalling.') }).strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    ({ appId }) => deps.apps.previewUninstall(appId),
  );
  addTool(
    'app_uninstall',
    'Uninstall an application with confirmation token',
    'Permanently uninstall an application (and its owned tables, hosted records, and isolated file directory) using the one-time confirmToken from app_uninstall_preview.',
    z
      .object({
        appId: appIdSchema.describe('App ID to permanently uninstall.'),
        confirmToken: z.string().min(8).max(128).describe('One-time confirmation token returned by app_uninstall_preview.'),
        deleteRecordIds: z.array(z.string().min(3).max(180)).optional().describe('Optional explicit list of selectable record IDs to remove alongside the app.'),
      })
      .strict(),
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    ({ appId, confirmToken, deleteRecordIds }) =>
      deps.apps.uninstall(appId, { confirmToken, deleteRecordIds }),
  );
  addTool(
    'skills_list',
    'List platform and application skills',
    'Discover built-in platform skills and application-declared Skills (authoring, security review, troubleshooting, and operational guides).',
    z
      .object({
        appId: z.string().max(64).optional().describe('Optional filter by app ID (use "platform" for microkernel skills).'),
        query: z.string().max(120).optional().describe('Optional keyword search.'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async (input) => ({ items: await deps.apps.listSkills(input) }),
  );
  addTool(
    'skills_read',
    'Read one platform or application skill document',
    'Read the full Markdown specification of a Skill (pass appId and skillId separately, e.g. appId: "platform", skillId: "engineering-principles").',
    z
      .object({
        appId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).describe('Owning app ID (or "platform").'),
        skillId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, 'Do not include appId/ prefix in skillId.').describe('Skill ID without slash prefix.'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async (input) => {
      const res = await deps.apps.readSkill(input.appId, input.skillId);
      gate.markRead(sessionKey(), `${input.appId}/${input.skillId}`);
      return res;
    },
  );

  // --- 2. Record Registry, Dependency DAG & Audit Tools ---
  addTool(
    'records_list',
    'List registered configuration records',
    'List configuration records in platform_records. Note: creating or updating records is done via their host app actions (app_action_call), not this tool.',
    z
      .object({
        hostApp: appIdSchema.optional().describe('Optional filter by host app defining the record type (e.g. "ingest", "pipeline", "datasets").'),
        recordType: appIdSchema.optional().describe('Optional filter by record type (e.g. "source", "adapter", "dataset").'),
        appId: appIdSchema.optional().describe('Optional filter by owning container app ID (e.g. "workspace").'),
        query: z.string().max(120).optional().describe('Optional keyword filter matching record key or title.'),
        limit: z.number().int().min(1).max(500).default(100).describe('Maximum records to return (1-500, default 100).'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async (input) => ({ items: await deps.records.list(input) }),
  );
  addTool(
    'record_get',
    'Read a configuration record and its whole-row snapshot',
    'Read pointer metadata and live whole-row (+ child tables) data of a registered configuration record.',
    z.object({ recordId: z.string().min(3).max(180).describe('Canonical record ID in "<hostApp>:<recordType>:<key>" format.') }).strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    ({ recordId }) => deps.records.get(recordId),
  );
  addTool(
    'record_revisions',
    'List revision history of a configuration record',
    'Inspect historical snapshots of a configuration record for diffing or rollback.',
    z.object({ recordId: z.string().min(3).max(180).describe('Canonical record ID (format app:type:key).') }).strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async ({ recordId }) => ({ items: await deps.records.listRevisions(recordId) }),
  );
  addTool(
    'record_rollback',
    'Roll back a configuration record to a previous revision',
    'Atomically restore a configuration record (and its child tables and dependency DAG edges) to targetRevision.',
    z
      .object({
        recordId: z.string().min(3).max(180).describe('Canonical record ID (format app:type:key).'),
        targetRevision: z.number().int().positive().describe('Revision number from record_revisions to restore.'),
      })
      .strict(),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    ({ recordId, targetRevision }) => deps.records.rollback(recordId, targetRevision),
  );
  addTool(
    'record_delete_preview',
    'Preview configuration record deletion and obtain confirmation token',
    'Check reverse dependencies in platform_edges and issue a one-time confirmToken if no other record or app depends on this record.',
    z.object({ recordId: z.string().min(3).max(180).describe('Canonical record ID (format app:type:key).') }).strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    ({ recordId }) => deps.records.previewDelete(recordId),
  );
  addTool(
    'record_delete',
    'Delete a configuration record with confirmation token',
    'Permanently delete an unreferenced configuration record using the one-time confirmToken from record_delete_preview.',
    z
      .object({
        recordId: z.string().min(3).max(180).describe('Canonical record ID (format app:type:key).'),
        confirmToken: z.string().min(8).max(128).describe('One-time confirmation token returned by record_delete_preview.'),
      })
      .strict(),
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    ({ recordId, confirmToken }) => deps.records.delete(recordId, { confirmToken }),
  );
  addTool(
    'graph_inspect',
    'Inspect dependency DAG edges for a node',
    'Query all outgoing (dependsOn) and incoming (dependedBy) edges in platform_edges for an app, record, or table.',
    z
      .object({
        kind: z.enum(['app', 'record', 'table']).describe('Node kind: "app", "record", or "table".'),
        id: z.string().min(1).max(180).describe('Node identifier (e.g. "ingest", "ingest:adapter:rss_articles", "ingest_sources").'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    ({ kind, id }) => deps.graph.inspect(kind, id),
  );
  addTool(
    'audit_list',
    'Inspect platform audit trail',
    'Read audit log entries for application and record mutations and deletions.',
    z
      .object({
        targetKind: z.string().max(32).optional().describe('Optional filter: "app", "record", "table", "file", "secret", or "setting".'),
        targetId: z.string().max(180).optional().describe('Optional filter by target ID.'),
        limit: z.number().int().min(1).max(200).default(50).describe('Maximum entries to return (1-200, default 50).'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async (input) => ({ items: await deps.audit.list(input) }),
  );

  // --- 3. Read-Only Native PostgreSQL Inspection & EXPLAIN Tools ---
  addTool(
    'db_guide',
    'Read database modeling, ownership, and indexing standards',
    'Read mandatory PostgreSQL modeling rules (declarative manifest.tables SSOT, definition vs state table separation, snake_case, comments, primary keys, minimal template, and EXPLAIN governance).',
    z.object({}).strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async () => {
      const res = deps.dbService.guide();
      gate.markRead(sessionKey(), 'platform/db-guide');
      return res;
    },
  );
  addTool(
    'db_tables',
    'Inspect native PostgreSQL tables, owner apps, columns, comments and indexes',
    'List all native PostgreSQL tables in app_data with their ownerApp, business comments, columns, types, defaults, and existing indexes.',
    z.object({ query: z.string().trim().max(120).optional().describe('Optional substring filter on table name or comment.') }).strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async ({ query }) => {
      const { items } = await deps.dbService.listTables(query);
      const enriched = await Promise.all(
        items.map(async (t) => ({
          ...t,
          ownerApp: (await deps.graph.getTableOwner(t.table)) ?? null,
        })),
      );
      return { schema: 'app_data', items: enriched };
    },
  );
  addTool(
    'db_explain',
    'Analyze query execution plan and detect missing indexes',
    'Run EXPLAIN (FORMAT JSON) on a read-only SELECT against app_data and flag Seq Scan warnings.',
    sqlExplainInput,
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    (input) => deps.dbService.explain(input),
  );
  addTool(
    'db_query',
    'Run a parameterized read-only SELECT on app_data',
    'Execute a read-only SELECT / WITH query against app_data native tables using $1, $2 parameters for inspection and debugging.',
    sqlQueryInput,
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    (input) => deps.dbService.query(input),
  );

  // --- 4. Standard 8-Field Event Bus & Vault Tools ---
  addTool(
    'events_publish',
    'Publish a standard 8-field envelope event',
    'Publish an event ("<app>.<event>") with a JSON data object onto the in-memory Pub/Sub event bus.',
    z
      .object({
        type: z.string().regex(/^[a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_.-]{0,96}$/).describe('Event type formatted as "<app>.<event>" (e.g. "ingest.item.ready").'),
        data: z.json().default({}).describe('Event payload JSON object.'),
        record: z.string().max(180).optional().describe('Optional associated record ID (app:type:key).'),
        origin: z.string().max(180).optional().describe('Optional origin record ID for tracing.'),
      })
      .strict(),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ type, data, record, origin }) => {
      const app = type.slice(0, type.indexOf('.'));
      return deps.eventBus.publish(type, data, {
        app,
        record: record ?? null,
        origin: origin ?? record ?? null,
      });
    },
  );
  addTool(
    'events_recent',
    'Inspect recent bus events and subscriber lane stats',
    'Read recent 8-field standard envelope events and live subscriber concurrency/buffer utilization.',
    z
      .object({
        typePrefix: z.string().max(120).optional().describe('Optional filter by event type prefix (e.g. "ingest.").'),
        limit: z.number().int().min(1).max(200).default(30).describe('Maximum events to return (1-200, default 30).'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async ({ typePrefix, limit }) => ({
      items: deps.eventBus.recent(typePrefix, limit),
      subscriptions: deps.eventBus.subscriptions(),
    }),
  );
  addTool(
    'secrets_list',
    'List secret keys in the vault',
    'List stored secret names and timestamps (never returns plaintext values).',
    z.object({}).strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async () => ({ items: await deps.vault.list() }),
  );
  addTool(
    'secrets_set',
    'Store an encrypted secret in the vault',
    'Encrypt and store a secret by key (namespaced as "<appId>:*" or "<appId>_*").',
    z
      .object({
        key: z.string().regex(/^[a-z][a-z0-9:_-]{1,96}$/).describe('Namespaced secret key (e.g. "notify:telegram_bot_token").'),
        value: z.string().min(1).max(262144).describe('Plaintext secret value to encrypt and store.'),
      })
      .strict(),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ key, value }) => deps.vault.set(key, value),
  );
  addTool(
    'secrets_delete',
    'Delete an encrypted secret from the vault',
    'Permanently remove a stored secret by key.',
    z
      .object({
        key: z.string().regex(/^[a-z][a-z0-9:_-]{1,96}$/).describe('Secret key to permanently delete.'),
      })
      .strict(),
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ key }) => deps.vault.delete(key),
  );
  addTool(
    'secret_inspect_meta',
    'Inspect redacted structural metadata of a vault secret',
    'Inspect key names, types, value lengths, and cookie metadata (name/domain/path/httpOnly/expiresAt/isExpired) of a stored secret without ever returning plaintext values.',
    z
      .object({
        key: z.string().regex(/^[a-z][a-z0-9:_-]{1,96}$/).describe('Secret key whose redacted structure to inspect.'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async ({ key }) => {
      if (!deps.vault.inspectMeta) return { found: false, key };
      const meta = await deps.vault.inspectMeta(key);
      if (!meta) return { found: false, key };
      return { found: true, ...meta };
    },
  );
  addTool(
    'runtime_logs',
    'Query redacted runtime execution logs from the in-memory ring buffer',
    'Read recent action, cron, event, webhook, and daemon executions (duration, traceId, status, error, ctx.log lines, and safe output summary). All sensitive values are redacted.',
    z
      .object({
        appId: z.string().max(64).optional().describe('Optional filter by app ID.'),
        kind: z.enum(['action', 'cron', 'event', 'webhook', 'daemon']).optional().describe('Optional execution kind filter.'),
        target: z.string().max(120).optional().describe('Optional substring filter on action/trigger name.'),
        status: z.enum(['ok', 'error']).optional().describe('Optional status filter: "ok" or "error".'),
        traceId: z.string().max(120).optional().describe('Optional filter by event traceId.'),
        sinceMinutes: z.number().positive().max(10080).optional().describe('Optional window in minutes.'),
        limit: z.number().int().min(1).max(200).default(50).describe('Maximum entries to return (1-200, default 50).'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async (input) => deps.telemetry?.query(input) ?? { totalBuffered: 0, items: [] },
  );

  return server;
}
