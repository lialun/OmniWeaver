import { z } from 'zod';

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export const moduleIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);

export const secretPermissionSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,62}\*?$/, 'Secret permission must be a key or prefix ending with *');

export const modulePathSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-zA-Z0-9._/-]+$/)
  .refine((p) => !p.startsWith('/') && !p.includes('..'), 'Invalid file path.');

export const moduleViewSchema = z
  .object({
    id: moduleIdSchema,
    slot: z.enum(['sidebar', 'settings']),
    title: z.string().trim().min(1).max(80),
    icon: z.string().trim().min(1).max(32).optional(),
    entry: modulePathSchema,
  })
  .strict();

const actionPropertySchema = z
  .object({
    type: z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object']).optional(),
    description: z.string().trim().min(1, 'Every action parameter must have a clear description for AI/MCP.').max(500),
    enum: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1).optional(),
    default: z.json().optional(),
    items: z.record(z.string(), z.json()).optional(),
    properties: z.record(z.string(), z.json()).optional(),
    required: z.array(z.string()).optional(),
  })
  .passthrough();

export const moduleActionSchema = z
  .object({
    name: moduleIdSchema,
    title: z.string().trim().min(1).max(100),
    description: z.string().trim().min(1).max(1000),
    entry: modulePathSchema.optional(),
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

export const moduleSkillSchema = z
  .object({
    id: moduleIdSchema,
    title: z.string().trim().min(1).max(100),
    whenToUse: z.string().trim().min(1).max(300),
    file: modulePathSchema,
  })
  .strict();

export const moduleManifestSchema = z
  .object({
    id: moduleIdSchema,
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(1000).default(''),
    entry: modulePathSchema.optional(),
    library: z.boolean().default(false),
    actions: z.array(moduleActionSchema).max(64).optional(),
    skills: z.array(moduleSkillSchema).max(32).optional(),
    triggers: z
      .object({
        cron: z
          .array(
            z
              .object({
                id: moduleIdSchema,
                intervalSeconds: z.number().int().min(10).max(86400 * 30),
                entry: modulePathSchema.optional(),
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
                id: moduleIdSchema,
                topic: z.string().trim().min(1).max(120),
                entry: modulePathSchema.optional(),
              })
              .strict(),
          )
          .max(32)
          .optional(),
        webhooks: z
          .array(
            z
              .object({
                id: moduleIdSchema,
                entry: modulePathSchema.optional(),
                auth: z.enum(['none', 'token']).default('token'),
              })
              .strict(),
          )
          .max(16)
          .optional(),
      })
      .strict()
      .optional(),
    views: z.array(moduleViewSchema).max(16).optional(),
    permissions: z
      .object({
        db: z.enum(['none', 'read', 'write']).default('none'),
        events: z.boolean().default(false),
        secrets: z.array(secretPermissionSchema).max(32).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ModuleManifest = z.output<typeof moduleManifestSchema>;
export type ModuleView = z.output<typeof moduleViewSchema>;
export type ModuleAction = z.output<typeof moduleActionSchema>;
export type ModuleSkill = z.output<typeof moduleSkillSchema>;

export type SkillDescriptor = {
  uri: string;
  moduleId: string;
  moduleName: string;
  skillId: string;
  title: string;
  whenToUse: string;
};

export type ActionDescriptor = {
  actionId: string;
  moduleId: string;
  moduleName: string;
  name: string;
  title: string;
  description: string;
  public: boolean;
  defaultPublic: boolean;
  uiHint?: ModuleAction['uiHint'];
  requiresSkills?: string[];
  inputSchema: ModuleAction['inputSchema'];
  outputSchema?: ModuleAction['outputSchema'];
};

export const MODULE_SDK_NAME = '@omniweaver/sdk';

export const moduleSdkDeclarations = `export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

export interface ActionDescriptor {
  actionId: string;
  moduleId: string;
  moduleName: string;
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
  moduleId: string;
  moduleName: string;
  skillId: string;
  title: string;
  whenToUse: string;
}

export interface ModuleContext {
  moduleId: string;
  input: Json;
  log(message: string): void;
  /** Optional platform PROXY_URL from settings/env. Use with native fetch() / undici ProxyAgent when needed. */
  proxyUrl: string | null;
  db: {
    /** Parameterized read-only SELECT inside app_data schema. Use $1, $2 placeholders. */
    query(sql: string, params?: Json[], limit?: number): Promise<{ rows: Array<Record<string, Json>>; rowCount: number; truncated: boolean }>;
    /** Parameterized INSERT/UPDATE/DELETE inside app_data schema. Use $1, $2 placeholders. */
    exec(sql: string, params?: Json[]): Promise<{ ok: boolean; table: string | null; operation: string | null; rows: Array<Record<string, Json>> }>;
  };
  events: {
    publish(topic: string, payload: Json): Promise<{ id: string; topic: string; timestamp: string }>;
    recent(topicPrefix?: string, limit?: number): Promise<Array<{ id: string; topic: string; payload: Json; timestamp: string }>>;
  };
  secrets: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<{ key: string; updatedAt: string }>;
    delete(key: string): Promise<{ deleted: boolean }>;
  };
  actions: {
    /** Invoke any enabled module action in-process (e.g. 'ingest.sources_list'). */
    call<T = Json>(actionId: string, input?: Json): Promise<T>;
    /** Discover registered module actions across enabled modules. */
    list(filter?: { moduleId?: string; publicOnly?: boolean; query?: string }): Promise<ActionDescriptor[]>;
  };
  skills: {
    /** List skills declared by platform base and enabled modules. */
    list(filter?: { moduleId?: string; query?: string }): Promise<SkillDescriptor[]>;
    /** Read full Markdown content of one skill. */
    read(moduleId: string, skillId: string): Promise<{ uri: string; title: string; content: string }>;
  };
  /** Generic dynamic TypeScript script diagnostics & hot-cached execution (reusing Base compiler). */
  runtime: {
    check(code: string): Promise<{ ok: boolean; diagnostics: string[] }>;
    run<T = Json>(code: string, input?: Json, options?: { cacheKey?: string }): Promise<T>;
  };
}
`;

export function isSecretAllowed(allowedPatterns: string[] | undefined, key: string): boolean {
  if (!allowedPatterns?.length) return false;
  return allowedPatterns.some((pattern) => {
    if (pattern.endsWith('*')) {
      return key.startsWith(pattern.slice(0, -1));
    }
    return pattern === key;
  });
}
