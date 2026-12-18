import { z } from 'zod';

export const moduleIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);

export const modulePathSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-zA-Z0-9._/-]+$/)
  .refine((p) => !p.startsWith('/') && !p.includes('..'), 'Invalid file path.');

export const moduleViewSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    slot: z.enum(['sidebar', 'settings']),
    title: z.string().trim().min(1).max(80),
    icon: z.string().trim().min(1).max(32).optional(),
    entry: modulePathSchema,
  })
  .strict();

export const moduleManifestSchema = z
  .object({
    id: moduleIdSchema,
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(1000).default(''),
    entry: modulePathSchema.optional(),
    library: z.boolean().default(false),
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
        http: z.boolean().default(false),
        events: z.boolean().default(false),
        secrets: z.array(moduleIdSchema).max(16).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ModuleManifest = z.output<typeof moduleManifestSchema>;
export type ModuleView = z.output<typeof moduleViewSchema>;

export const MODULE_SDK_NAME = '@omniweaver/sdk';

export const moduleSdkDeclarations = `export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

export interface HttpRequest {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** Optional secret name from manifest.permissions.secrets injected by host into a header. */
  secretHeader?: { secret: string; header: string; prefix?: string };
}

export interface HttpResponse {
  status: number;
  url: string;
  headers: Record<string, string>;
  text: string;
}

export interface ModuleContext {
  moduleId: string;
  input: Json;
  log(message: string): void;
  http: {
    request(options: HttpRequest): Promise<HttpResponse>;
  };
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
}
`;

export const runnableEntryCheck = `import type { ModuleContext, Json } from '${MODULE_SDK_NAME}';
import _entry from './entry.js';
const _check: (ctx: ModuleContext) => Promise<Json> | Json = _entry;
void _check;
`;

export const libraryEntryCheck = `import * as _lib from './entry.js';
void _lib;
`;
