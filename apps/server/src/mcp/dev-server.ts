import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { EventBus } from '../events/bus.ts';
import type { AuditService } from '../kernel/audit.ts';
import type { GraphService } from '../kernel/graph.ts';
import type { RecordService } from '../kernel/records.ts';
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
        const [appId, skillId] = u.split('/');
        return `skills_read({ appId: "${appId}", skillId: "${skillId}" })`;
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

export type DevMcpDeps = {
  apps: AppService;
  records: RecordService;
  graph: GraphService;
  audit: AuditService;
  dbService: DbService;
  eventBus: EventBus;
  vault: VaultApi;
  skillGate?: SkillGate;
};

const DEV_MCP_INSTRUCTIONS =
  'OmniWeaver 微内核研发 MCP（单一应用层架构）：执行任何写操作前必须先阅读对应规范。创建或修改带代码/Skill 的应用前请先调用 skills_read({ appId: "platform", skillId: "engineering-principles" })；设计应用表结构（manifest.tables）前请调用 db_guide({}) 并用 db_explain 验证索引；所有跨应用/跨配置主动调用统一使用虚拟 import（@omniweaver/apps/* 与 @omniweaver/records/*），异步协作统一走 8 字段标准信封 Pub/Sub；任何卸载或删除必须先调用 *_preview 获取影响清单与 confirmToken 并经用户确认。';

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
  return details !== undefined ? { code, message, details } : { code, message };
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

  // --- 1. Unified Application Development & Lifecycle Tools ---
  addTool(
    'app_schema',
    'Read application manifest schema and SDK types',
    'Return the manifest.json JSON Schema, @omniweaver/sdk TypeScript declarations, virtual import rules (@omniweaver/apps/* and @omniweaver/records/*), semantic sidebar groups, and UI Bridge API.',
    z.object({}).strict(),
    async () => deps.apps.schema(),
  );
  addTool(
    'apps_list',
    'List installed applications',
    'List all installed applications (user apps, custom workspace, and builtin system apps) with version, owned tables, skills, and revision.',
    appsListInput,
    (input) => deps.apps.list(input),
  );
  addTool(
    'app_detail',
    'Inspect an application and all its assets',
    'Return application metadata along with its owned/dataset tables, Skills, contained configuration records, and external app dependencies.',
    z.object({ appId: appIdSchema }).strict(),
    ({ appId }) => deps.apps.getDetail(appId),
  );
  addTool(
    'app_create',
    'Create an application (config container, pure-Skill pack, library, or full code app)',
    'Create an application by supplying either lightweight metadata (id + name + description) or files (manifest.json + optional .ts / ui/* / skills/*). Supplying files in save mode requires reading platform/engineering-principles first.',
    appCreateInput,
    async (input) => {
      if (input.mode === 'save' && input.files && Object.keys(input.files).length > 0) {
        gate.assertRead(sessionKey(), ['platform/engineering-principles'], 'app_create');
      }
      return deps.apps.create(input, 'mcp');
    },
  );
  addTool(
    'app_files_list',
    'List files inside an application',
    'List all files inside an application with byte size, line count, version, and current revision.',
    appFilesListInput,
    (input) => deps.apps.listFiles(input),
  );
  addTool(
    'app_file_read',
    'Read an application file',
    'Read a file inside an application with line-based pagination (startLine, maxLines) and current revision.',
    appFileReadInput,
    (input) => deps.apps.readFile(input),
  );
  addTool(
    'app_file_write',
    'Write or update one or multiple application files atomically',
    'Update a single file (path + content) or multiple files atomically (files: { [path]: content }) using expectedRevision. Supports mode:"preview" or "save". Automatically syncs manifest.tables and recalculates dependency DAG edges.',
    appFileWriteInput,
    async (input) => {
      if (input.mode === 'save') {
        gate.assertRead(sessionKey(), ['platform/engineering-principles'], 'app_file_write');
      }
      return deps.apps.writeFile(input);
    },
  );
  addTool(
    'app_file_delete',
    'Delete a non-manifest file inside an application',
    'Delete a file inside an application (to uninstall an entire application, use app_uninstall_preview + app_uninstall).',
    appFileDeleteInput,
    (input) => deps.apps.deleteFile(input),
  );
  addTool(
    'app_check',
    'Check an application for compilation, security, and manifest diagnostics',
    'Compile all TypeScript entrypoints and HTML <script type="module"> blocks, verify virtual imports and security rules, and return extracted DAG dependencies without mutating state.',
    appCheckInput,
    (input) => deps.apps.check(input),
  );
  addTool(
    'app_daemons_list',
    'List active background daemons across applications',
    'Inspect live background daemons declared under triggers.daemons, including running/backoff state, uptime, restart count, and last error.',
    z.object({ appId: z.string().max(64).optional() }).strict(),
    async (input) => ({ items: deps.apps.listDaemons(input) }),
  );
  addTool(
    'app_actions_list',
    'List registered application actions',
    'List actions declared across applications with their public visibility status and input/output schemas.',
    z
      .object({
        appId: z.string().optional(),
        publicOnly: z.boolean().optional(),
        query: z.string().max(120).optional(),
      })
      .strict(),
    async (input) => ({ items: await deps.apps.listActions(input) }),
  );
  addTool(
    'app_action_call',
    'Invoke an application action directly',
    'Execute a declared application action (format: appId.actionName) with JSON Schema validation. Checks requiresSkills if declared on the action.',
    z
      .object({
        actionId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_-]{0,63}$/),
        input: z.json().default({}),
      })
      .strict(),
    async (input) => {
      const appId = input.actionId.slice(0, input.actionId.indexOf('.'));
      const actions = await deps.apps.listActions({ appId });
      const act = actions.find((a) => a.actionId === input.actionId);
      if (act?.requiresSkills?.length) {
        gate.assertRead(sessionKey(), act.requiresSkills, input.actionId);
      }
      return deps.apps.callAction(input.actionId, input.input);
    },
  );
  addTool(
    'app_attach_record',
    'Attach a configuration record to an application',
    'Link an existing configuration record (e.g. a workflow, dataset, page, or data source) into a specific application.',
    z
      .object({
        appId: appIdSchema,
        recordId: z.string().min(3).max(180),
        origin: z.enum(['package', 'local']).default('local'),
      })
      .strict(),
    ({ appId, recordId, origin }) => deps.apps.attachRecord(appId, recordId, origin),
  );
  addTool(
    'app_detach_record',
    'Detach a configuration record from an application back to workspace',
    'Remove an application link to a configuration record; if no other app uses it, automatically re-homes it to workspace.',
    z.object({ appId: appIdSchema, recordId: z.string().min(3).max(180) }).strict(),
    ({ appId, recordId }) => deps.apps.detachRecord(appId, recordId),
  );
  addTool(
    'app_uninstall_preview',
    'Preview application uninstall impact and record checklist',
    'Compute owned tables, file sizes, selectable vs locked shared records, autoremove candidates, and issue a one-time confirmToken.',
    z.object({ appId: appIdSchema }).strict(),
    ({ appId }) => deps.apps.previewUninstall(appId),
  );
  addTool(
    'app_uninstall',
    'Uninstall an application with confirmation token',
    'Permanently uninstall an application (and its owned tables, hosted records, and isolated file directory) using the one-time confirmToken from app_uninstall_preview.',
    z
      .object({
        appId: appIdSchema,
        confirmToken: z.string().min(8).max(128),
        deleteRecordIds: z.array(z.string().min(3).max(180)).optional(),
      })
      .strict(),
    ({ appId, confirmToken, deleteRecordIds }) =>
      deps.apps.uninstall(appId, { confirmToken, deleteRecordIds }),
  );
  addTool(
    'skills_list',
    'List platform and application skills',
    'Discover authoring, security-review, and operational Skills declared by the microkernel base and installed applications.',
    z
      .object({
        appId: z.string().max(64).optional(),
        query: z.string().max(120).optional(),
      })
      .strict(),
    async (input) => ({ items: await deps.apps.listSkills(input) }),
  );
  addTool(
    'skills_read',
    'Read one platform or application skill document',
    'Read the full content of a platform or application Skill document (e.g. platform/engineering-principles, platform/security-review).',
    z
      .object({
        appId: z.string().min(1).max(64),
        skillId: z.string().min(1).max(64),
      })
      .strict(),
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
    'List configuration records in platform_records filtered by hostApp, recordType, appId, or search query.',
    z
      .object({
        hostApp: appIdSchema.optional(),
        recordType: appIdSchema.optional(),
        appId: appIdSchema.optional(),
        query: z.string().max(120).optional(),
        limit: z.number().int().min(1).max(500).default(100),
      })
      .strict(),
    async (input) => ({ items: await deps.records.list(input) }),
  );
  addTool(
    'record_get',
    'Read a configuration record and its whole-row snapshot',
    'Read pointer metadata and live whole-row (+ child tables) data of a registered configuration record.',
    z.object({ recordId: z.string().min(3).max(180) }).strict(),
    ({ recordId }) => deps.records.get(recordId),
  );
  addTool(
    'record_revisions',
    'List revision history of a configuration record',
    'Inspect historical snapshots of a configuration record for diffing or rollback.',
    z.object({ recordId: z.string().min(3).max(180) }).strict(),
    async ({ recordId }) => ({ items: await deps.records.listRevisions(recordId) }),
  );
  addTool(
    'record_rollback',
    'Roll back a configuration record to a previous revision',
    'Atomically restore a configuration record (and its child tables and dependency DAG edges) to targetRevision.',
    z
      .object({
        recordId: z.string().min(3).max(180),
        targetRevision: z.number().int().positive(),
      })
      .strict(),
    ({ recordId, targetRevision }) => deps.records.rollback(recordId, targetRevision),
  );
  addTool(
    'record_delete_preview',
    'Preview configuration record deletion and obtain confirmation token',
    'Check reverse dependencies in platform_edges and issue a one-time confirmToken if no other record or app depends on this record.',
    z.object({ recordId: z.string().min(3).max(180) }).strict(),
    ({ recordId }) => deps.records.previewDelete(recordId),
  );
  addTool(
    'record_delete',
    'Delete a configuration record with confirmation token',
    'Delete an unreferenced configuration record using the one-time confirmToken from record_delete_preview.',
    z
      .object({
        recordId: z.string().min(3).max(180),
        confirmToken: z.string().min(8).max(128),
      })
      .strict(),
    ({ recordId, confirmToken }) => deps.records.delete(recordId, { confirmToken }),
  );
  addTool(
    'graph_inspect',
    'Inspect dependency DAG edges for a node',
    'Query all outgoing (dependsOn) and incoming (dependedBy) edges in platform_edges for an app, record, or table.',
    z
      .object({
        kind: z.enum(['app', 'record', 'table']),
        id: z.string().min(1).max(180),
      })
      .strict(),
    ({ kind, id }) => deps.graph.inspect(kind, id),
  );
  addTool(
    'audit_list',
    'Inspect platform audit trail',
    'Read audit log entries for application and record mutations and deletions.',
    z
      .object({
        targetKind: z.string().max(32).optional(),
        targetId: z.string().max(180).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      })
      .strict(),
    async (input) => ({ items: await deps.audit.list(input) }),
  );

  // --- 3. Read-Only Native PostgreSQL Inspection & EXPLAIN Tools ---
  addTool(
    'db_guide',
    'Read database modeling, ownership, and indexing standards',
    'Read mandatory PostgreSQL modeling rules (declarative manifest.tables SSOT, definition vs state table separation, snake_case, comments, primary keys, and EXPLAIN index governance).',
    z.object({}).strict(),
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
    z.object({ query: z.string().trim().max(120).optional() }).strict(),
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
    (input) => deps.dbService.explain(input),
  );
  addTool(
    'db_query',
    'Run a parameterized read-only SELECT on app_data',
    'Execute a read-only SELECT / WITH query against app_data native tables using $1, $2 parameters for inspection and debugging.',
    sqlQueryInput,
    (input) => deps.dbService.query(input),
  );

  // --- 4. Standard 8-Field Event Bus & Vault Tools ---
  addTool(
    'events_publish',
    'Publish a standard 8-field envelope event',
    'Publish an event (`<app>.<event>`) with a JSON `data` object onto the in-memory Pub/Sub event bus.',
    z
      .object({
        type: z.string().regex(/^[a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_.-]{0,96}$/),
        data: z.json().default({}),
        record: z.string().max(180).optional(),
        origin: z.string().max(180).optional(),
      })
      .strict(),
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
        typePrefix: z.string().max(120).optional(),
        limit: z.number().int().min(1).max(200).default(30),
      })
      .strict(),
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
    async () => ({ items: await deps.vault.list() }),
  );
  addTool(
    'secrets_set',
    'Store an encrypted secret in the vault',
    'Encrypt and store a secret by key (namespaced as `<appId>:*` or `<appId>_*`).',
    z
      .object({
        key: z.string().regex(/^[a-z][a-z0-9:_-]{1,96}$/),
        value: z.string().min(1).max(262144),
      })
      .strict(),
    async ({ key, value }) => deps.vault.set(key, value),
  );

  return server;
}
