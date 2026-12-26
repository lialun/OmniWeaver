import { z } from 'zod';
import { declarativeTableSchema, pgIdentifier } from '../db/service.ts';
import { BCP47_RE, type LocalizedText } from './i18n.ts';

export type { LocalizedText };

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export const appIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);

export const bcp47Schema = z
  .string()
  .trim()
  .regex(BCP47_RE, 'Locale tag must follow BCP-47 format (e.g. en, zh-CN, ja, fr-FR).');

export const PLATFORM_VERSION = '0.1.0';

export const semverSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/, 'Version must follow SemVer (e.g. 1.0.0).');

export const githubLoginSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/, 'Invalid GitHub username.');

export const appPathSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-zA-Z0-9._/-]+$/)
  .refine((p) => !p.startsWith('/') && !p.includes('..'), 'Invalid file path.');

export const localizedTextSchema = z.union([
  z.string().trim().min(1).max(200),
  z
    .record(bcp47Schema, z.string().trim().min(1).max(200))
    .refine((o) => Object.keys(o).length > 0, 'At least one locale entry is required.'),
]);

export const localizedLongTextSchema = z.union([
  z.string().trim().max(1000),
  z
    .record(bcp47Schema, z.string().trim().min(1).max(1000))
    .refine((o) => Object.keys(o).length > 0, 'At least one locale entry is required.'),
]);

export const BUILTIN_SIDEBAR_GROUPS = ['workbench', 'topics', 'content', 'data', 'apps'] as const;
export type BuiltinSidebarGroupId = (typeof BUILTIN_SIDEBAR_GROUPS)[number];

export const sidebarGroupSchema = z.union([
  z.enum(BUILTIN_SIDEBAR_GROUPS),
  z
    .object({
      id: appIdSchema,
      label: localizedTextSchema,
      order: z.number().int().min(1).max(999).default(500),
    })
    .strict(),
]);

export const sidebarContributionSchema = z
  .object({
    id: appIdSchema,
    title: localizedTextSchema,
    icon: z.string().trim().min(1).max(32).optional(),
    group: sidebarGroupSchema.default('workbench'),
    order: z.number().int().min(0).max(9999).default(100),
    entry: appPathSchema.optional(),
    action: appIdSchema.optional(),
  })
  .strict()
  .refine((v) => Boolean(v.entry) !== Boolean(v.action), 'Sidebar contribution must specify either static entry or dynamic action, not both.');

export const settingsContributionSchema =
  z.object({
    id: appIdSchema,
    title: localizedTextSchema,
    group: appIdSchema,
    groupTitle: localizedTextSchema.optional(),
    order: z.number().int().min(0).max(9999).default(100),
    width: z.enum(['half', 'full']).default('full'),
    entry: appPathSchema.optional(),
    action: appIdSchema.optional(),
  })
  .strict()
  .refine((v) => Boolean(v.entry) !== Boolean(v.action), 'Settings contribution must specify either UI entry or declarative action, not both.');

export const extensionContributionSchema = z
  .object({
    id: appIdSchema,
    point: z.string().regex(/^[a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_-]{0,63}$/),
    title: localizedTextSchema.optional(),
    order: z.number().int().min(0).max(9999).default(100),
    width: z.enum(['half', 'full']).default('full'),
    entry: appPathSchema.optional(),
    action: appIdSchema.optional(),
  })
  .strict()
  .refine((v) => Boolean(v.entry) !== Boolean(v.action), 'Extension contribution must specify either UI entry (section) or action (blocks), not both.');

export const extensionPointSchema = z
  .object({
    id: appIdSchema,
    title: localizedTextSchema,
    description: z.string().trim().min(1).max(500),
    kind: z.enum(['section', 'blocks']),
  })
  .strict();

export const recordRefOnDeleteSchema = z.enum(['restrict', 'detach', 'set_null', 'cascade']);
export type RecordRefOnDelete = z.output<typeof recordRefOnDeleteSchema>;

export const recordRefFieldSchema = z
  .object({
    field: z.string().trim().min(1).max(120),
    target: z.string().regex(/^[a-z][a-z0-9_-]{0,63}:[a-z][a-z0-9_-]{0,63}$/, 'target must follow "<appId>:<recordType>" format.'),
    onDelete: recordRefOnDeleteSchema.optional(),
  })
  .strict();

export const recordInspectRouteSchema = z
  .object({
    route: z.string().trim().min(1).max(160),
    keyParam: z.string().trim().min(1).max(64).optional(),
    params: z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean()])).optional(),
    tablePrefix: pgIdentifier.optional(),
    publicUrlTemplate: z.string().trim().min(1).max(160).optional(),
    primaryEntryKind: z.enum(['sidebar', 'page', 'settings']).optional(),
  })
  .strict();

export const recordDynamicTableSchema = z
  .object({
    tablePrefix: pgIdentifier,
    tableNameColumn: pgIdentifier.optional(),
    primaryKeyColumn: pgIdentifier.optional(),
    columnsColumn: pgIdentifier,
    indexesColumn: pgIdentifier.optional(),
    titleColumn: pgIdentifier.optional(),
    commentColumn: pgIdentifier.optional(),
    ensureExtraJsonb: z.boolean().default(true),
  })
  .strict();

export const recordChildTableSchema = z
  .object({
    table: pgIdentifier,
    foreignKey: pgIdentifier,
    orderBy: pgIdentifier.optional(),
    codeColumns: z.array(pgIdentifier).max(8).optional(),
    refFields: z.array(recordRefFieldSchema).max(16).optional(),
  })
  .strict();

export const appRecordTypeSchema = z
  .object({
    type: appIdSchema,
    title: localizedTextSchema,
    table: pgIdentifier,
    keyColumn: pgIdentifier,
    titleColumn: pgIdentifier.optional(),
    codeColumns: z.array(pgIdentifier).max(8).optional(),
    redactColumns: z.array(pgIdentifier).max(16).optional(),
    refFields: z.array(recordRefFieldSchema).max(16).optional(),
    subscriptionColumn: pgIdentifier.optional(),
    inspectRoute: recordInspectRouteSchema.optional(),
    dynamicTable: recordDynamicTableSchema.optional(),
    childTables: z.array(recordChildTableSchema).max(8).optional(),
  })
  .strict();

export type AppRecordType = z.output<typeof appRecordTypeSchema>;

const actionPropertySchema = z
  .object({
    type: z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object']).optional(),
    description: z.string().trim().min(1, 'Every action parameter must have a clear description for AI/MCP.').max(500),
    ref: z.string().regex(/^[a-z][a-z0-9_-]{0,63}:[a-z][a-z0-9_-]{0,63}$/).optional(),
    enum: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1).optional(),
    default: z.json().optional(),
    items: z.record(z.string(), z.json()).optional(),
    properties: z.record(z.string(), z.json()).optional(),
    required: z.array(z.string()).optional(),
  })
  .passthrough();

export const appActionSchema = z
  .object({
    name: appIdSchema,
    title: localizedTextSchema,
    description: z.string().trim().min(1).max(1000),
    entry: appPathSchema.optional(),
    public: z.boolean().default(false),
    uiHint: z.enum(['card', 'table', 'status', 'timeline', 'markdown']).optional(),
    requiresSkills: z
      .array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}\/[a-z][a-z0-9_-]{0,63}$/))
      .max(8)
      .optional(),
    inputSchema: z
      .object({
        type: z.literal('object'),
        properties: z.record(z.string().min(1), actionPropertySchema).default({}),
        required: z.array(z.string()).default([]),
        additionalProperties: z.boolean().optional(),
      })
      .strict()
      .default({ type: 'object', properties: {}, required: [] }),
    outputSchema: z.record(z.string(), z.json()).optional(),
  })
  .strict();

export const appSkillSchema = z
  .object({
    id: appIdSchema,
    title: z.string().trim().min(1).max(100),
    whenToUse: z.string().trim().min(1).max(300),
    file: appPathSchema,
  })
  .strict();

export const eventSubscriptionFilterSchema = z
  .object({
    type: z.union([z.string().trim().min(1).max(120), z.array(z.string().trim().min(1).max(120)).min(1)]).optional(),
    app: z.union([appIdSchema, z.array(appIdSchema).min(1)]).optional(),
    record: z.union([z.string().trim().min(3).max(160), z.array(z.string().trim().min(3).max(160)).min(1)]).optional(),
    origin: z.union([z.string().trim().min(3).max(160), z.array(z.string().trim().min(3).max(160)).min(1)]).optional(),
    data: z.record(z.string().min(1), z.json()).optional(),
  })
  .strict();

export const appManifestSchema = z
  .object({
    id: appIdSchema,
    name: localizedTextSchema,
    version: semverSchema.default('1.0.0'),
    description: localizedLongTextSchema.default(''),
    maintainers: z.array(githubLoginSchema).max(16).optional(),
    minPlatformVersion: semverSchema.optional(),
    defaultLocale: bcp47Schema.optional(),
    locales: z.record(bcp47Schema, appPathSchema).optional(),
    entry: appPathSchema.optional(),
    preinstalled: z.boolean().default(false),
    library: z.boolean().default(false),
    systemDriver: z.boolean().default(false),
    tables: z.array(declarativeTableSchema).max(32).optional(),
    recordTypes: z.array(appRecordTypeSchema).max(16).optional(),
    extensionPoints: z.array(extensionPointSchema).max(16).optional(),
    contributes: z
      .object({
        sidebar: z.array(sidebarContributionSchema).max(16).optional(),
        settings: z.array(settingsContributionSchema).max(16).optional(),
        extensions: z.array(extensionContributionSchema).max(32).optional(),
      })
      .strict()
      .optional(),
    actions: z.array(appActionSchema).max(64).optional(),
    skills: z.array(appSkillSchema).max(32).optional(),
    triggers: z
      .object({
        cron: z
          .array(
            z
              .object({
                id: appIdSchema,
                intervalSeconds: z.number().int().min(10).max(86400 * 30),
                entry: appPathSchema.optional(),
                input: z.json().optional(),
              })
              .strict(),
          )
          .max(16)
          .optional(),
        events: z
          .array(
            z
              .object({
                id: appIdSchema,
                filter: eventSubscriptionFilterSchema,
                entry: appPathSchema.optional(),
                concurrency: z.number().int().min(1).max(512).default(32),
                bufferSize: z.number().int().min(16).max(100_000).default(4096),
              })
              .strict(),
          )
          .max(32)
          .optional(),
        webhooks: z
          .array(
            z
              .object({
                id: appIdSchema,
                entry: appPathSchema.optional(),
                auth: z.enum(['none', 'token']).default('token'),
              })
              .strict(),
          )
          .max(16)
          .optional(),
        daemons: z
          .array(
            z
              .object({
                id: appIdSchema,
                entry: appPathSchema.optional(),
                input: z.json().optional(),
                restartDelaySeconds: z.number().int().min(1).max(3600).default(2),
              })
              .strict(),
          )
          .max(8)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type AppManifest = z.output<typeof appManifestSchema>;
export type AppAction = z.output<typeof appActionSchema>;
export type AppSkill = z.output<typeof appSkillSchema>;

export type SkillDescriptor = {
  uri: string;
  appId: string;
  appName: string;
  skillId: string;
  title: string;
  whenToUse: string;
};

export type ActionDescriptor = {
  actionId: string;
  appId: string;
  appName: string;
  name: string;
  title: string;
  description: string;
  public: boolean;
  defaultPublic: boolean;
  uiHint?: AppAction['uiHint'];
  requiresSkills?: string[];
  inputSchema: AppAction['inputSchema'];
  outputSchema?: AppAction['outputSchema'];
};

export type DaemonStatusDescriptor = {
  daemonKey: string;
  appId: string;
  appName: string;
  revision: number;
  daemonId: string;
  entry: string;
  state: 'running' | 'backoff' | 'stopped';
  startedAt: string | null;
  restarts: number;
  consecutiveFailures: number;
  lastError: string | null;
};

export const APP_SDK_NAME = '@omniweaver/sdk';

export const appSdkDeclarations = `export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

export type RecordHandle<
  TApp extends string = string,
  TType extends string = string,
  TKey extends string = string,
> = Readonly<{
  __omniRecord: true;
  id: string;
  app: TApp;
  type: TType;
  key: TKey;
}>;

export type FileGrant = Readonly<{
  __omniFileGrant: true;
  appId: string;
  relPath: string;
  signature: string;
}>;

export interface EventEnvelope<TData = Json> {
  id: string;
  time: string;
  type: string;
  app: string;
  record: string | null;
  origin: string | null;
  trace: string[];
  data: TData;
}

export interface EventSubscriptionFilter {
  type?: string | string[];
  app?: string | string[];
  record?: string | string[];
  origin?: string | string[];
  data?: Record<string, Json>;
}

export interface DeclarativeColumnDef {
  name: string;
  type: string;
  nullable?: boolean;
  default?: string;
  primaryKey?: boolean;
  unique?: boolean;
  comment: string;
}

export interface DeclarativeIndexDef {
  columns: string[];
  unique?: boolean;
  method?: 'btree' | 'gin' | 'hnsw';
  where?: string;
}

export interface DeclarativeTableDef {
  table: string;
  comment: string;
  columns: DeclarativeColumnDef[];
  primaryKey?: string[];
  indexes?: DeclarativeIndexDef[];
}

export interface ActionDescriptor {
  actionId: string;
  appId: string;
  appName: string;
  name: string;
  title: string;
  description: string;
  public: boolean;
  defaultPublic: boolean;
  uiHint?: 'card' | 'table' | 'status' | 'timeline' | 'markdown';
  requiresSkills?: string[];
  inputSchema: Record<string, Json>;
  outputSchema?: Record<string, Json>;
}

export interface WebhookResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: Json | string | Uint8Array;
}

export interface SkillDescriptor {
  uri: string;
  appId: string;
  appName: string;
  skillId: string;
  title: string;
  whenToUse: string;
}

export interface ScopedFileApi {
  appId: string;
  write(relPath: string, content: string | Uint8Array): Promise<{ path: string; bytes: number; url: string }>;
  read(relPath: string): Promise<Uint8Array>;
  readText(relPath: string): Promise<string>;
  exists(relPath: string): Promise<boolean>;
  stat(relPath: string): Promise<{ bytes: number; updatedAt: string; isDirectory: boolean }>;
  list(relDir?: string): Promise<Array<{ name: string; path: string; isDirectory: boolean; bytes: number; updatedAt: string }>>;
  delete(relPath: string): Promise<{ deleted: boolean }>;
  usage(relSubPath?: string): Promise<{ filesCount: number; totalBytes: number }>;
  grant(relPath: string): FileGrant;
  importFrom(grant: FileGrant, targetRelPath: string): Promise<{ path: string; bytes: number; url: string }>;
  url(relPath: string): string;
  resolveTempDir(subDir?: string): Promise<string>;
}

export interface RecordSaveOptions {
  row: Record<string, Json>;
  children?: Record<string, Array<Record<string, Json>>>;
  appId?: string;
  origin?: 'package' | 'local';
  summary?: string;
}

export interface CallerIdentity {
  kind: 'app' | 'record' | 'page';
  id: string;
  appId: string;
  recordId?: string;
  hostApp?: string;
}

export interface DependentRef {
  fromKind: 'app' | 'record';
  fromId: string;
  appId: string;
  title: string;
  description: string;
  hostApp?: string;
  recordType?: string;
  recordKey?: string;
  targetKind: 'app' | 'record';
  targetId: string;
  via: string;
}

export interface AppContext {
  appId: string;
  ownerAppId: string;
  caller?: CallerIdentity;
  input: Json;
  signal?: AbortSignal;
  log(message: string): void;
  proxyUrl: string | null;
  localEmbeddingUrl: string | null;
  language: string;
  locale: string;
  t(key: string, params?: Record<string, string | number | boolean>): string;
  localize(text: string | Record<string, string> | undefined, fallback?: string): string;
  db: {
    query(sql: string, params?: Json[], limit?: number): Promise<{ rows: Array<Record<string, Json>>; rowCount: number; truncated: boolean }>;
    exec(sql: string, params?: Json[]): Promise<{ ok: boolean; table: string | null; operation: string | null; rows: Array<Record<string, Json>> }>;
    explain(sql: string, params?: Json[]): Promise<{ schema: string; hasSeqScan: boolean; recommendations: Json[]; plan: Json[] }>;
    syncOwnedTable(def: DeclarativeTableDef): Promise<{ created: boolean; table: string; columns: string[]; primaryKey: string[]; indexes: string[] }>;
    dropOwnedTable(table: string): Promise<{ dropped: boolean; table: string }>;
  };
  files: ScopedFileApi;
  records: {
    save(type: string, key: string, options: RecordSaveOptions): Promise<{ recordId: string; revision: number }>;
    sync(type: string, key: string, options?: { appId?: string; origin?: 'package' | 'local'; summary?: string }): Promise<{ recordId: string; revision: number }>;
    previewDelete(type: string, key: string): Promise<{
      canDelete: boolean;
      record: {
        id: string;
        hostApp: string;
        hostAppTitle: string;
        recordType: string;
        recordTypeTitle: string;
        tableName: string;
        recordKey: string;
        title: string;
        revision: number;
        createdAt: string;
        updatedAt: string;
      };
      containedInApps: Array<{ appId: string; title: string }>;
      references: Array<{
        fromKind: 'app' | 'record';
        fromId: string;
        appId: string;
        appTitle: string;
        recordType?: string;
        recordTypeTitle?: string;
        recordKey?: string;
        title: string;
        via: string;
        reasonKind: string;
        resolution: 'detach' | 'set_null' | 'cascade' | 'restrict';
        defaultChecked: boolean;
        totalTargetsCount?: number;
        field?: string;
        lockedDownstreamCount?: number;
        inspectNavigate: { route: string; params: Record<string, Json> } | null;
      }>;
      blockers: Array<{ fromKind: string; fromId: string; toKind: string; toId: string; via: string }>;
      warningMessage: string;
      confirmToken: string | null;
    }>;
    delete(
      type: string,
      key: string,
      options?: {
        confirmToken?: string;
        detachRecordIds?: string[];
        cascadeDeleteRecordIds?: string[];
        forceInternal?: boolean;
      },
    ): Promise<{
      deleted: boolean;
      recordId: string;
      detachedRecordIds: string[];
      cascadedRecordIds: string[];
    }>;
    resolve<TApp extends string = string, TType extends string = string>(
      handle: RecordHandle<TApp, TType>,
    ): Promise<{ recordId: string; key: string; row: Record<string, Json>; children: Record<string, Array<Record<string, Json>>> }>;
  };
  events: {
    publish(
      type: string,
      data: Json,
      options?: { record?: string | null; origin?: string | null; parentEvent?: Pick<EventEnvelope, 'id' | 'record' | 'origin' | 'trace'> | null },
    ): Promise<EventEnvelope>;
    recent(typePrefix?: string, limit?: number): Promise<EventEnvelope[]>;
    subscribe(
      filter: EventSubscriptionFilter | string,
      handler: (event: EventEnvelope) => void | Promise<void>,
      options?: { subscriberId?: string; concurrency?: number; bufferSize?: number },
    ): () => void;
    subscriptions(subscriberIdPrefix?: string): Array<{
      subscriberId: string;
      filter: EventSubscriptionFilter;
      concurrency: number;
      bufferSize: number;
      active: number;
      buffered: number;
      droppedCount: number;
    }>;
  };
  extensions: {
    blocks(
      point: string,
      payload?: Json,
    ): Promise<Array<{ contributorId: string; appId: string; blocks: Json }>>;
  };
  graph: {
    dependents(options?: { includeOwnedRecords?: boolean; includeContainment?: boolean }): Promise<DependentRef[]>;
  };
  secrets: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<{ key: string; updatedAt: string }>;
    delete(key: string): Promise<{ deleted: boolean }>;
  };
  actions: {
    call<T = Json>(actionId: string, input?: Json): Promise<T>;
    list(filter?: { appId?: string; publicOnly?: boolean; query?: string }): Promise<ActionDescriptor[]>;
  };
  skills: {
    list(filter?: { appId?: string; query?: string }): Promise<SkillDescriptor[]>;
    read(appId: string, skillId: string): Promise<{ uri: string; title: string; content: string }>;
  };
  runtime: {
    check(code: string): Promise<{ ok: boolean; diagnostics: string[] }>;
    exports(code: string, options?: { cacheKey?: string }): Promise<string[]>;
    run<T = Json>(
      code: string,
      input?: unknown,
      options?: { cacheKey?: string; signal?: AbortSignal; exportName?: string; recordId?: string; appId?: string },
    ): Promise<T>;
  };
}
`;
