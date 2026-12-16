import { z } from 'zod';
import {
  browserProviderSchema,
  jsonSchema,
  contentKindSchema,
  publicUrlSchema,
} from '@omniweaver/collector-sdk/contracts';
import type { CollectedItem } from '@omniweaver/collector-sdk/contracts';

export const sourceInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: z.string().max(4000).default(''),
    contentKind: contentKindSchema.optional(),
    dependencies: z
      .record(
        z.string().regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/),
        z.string().min(1).max(200),
      )
      .default({}),
    report: z
      .object({
        endpointId: z.string().uuid(),
        filterCode: z
          .string()
          .max(64 * 1024)
          .default(''),
      })
      .strict()
      .nullable()
      .default(null),
    url: z.union([publicUrlSchema, z.literal('')]).default(''),
    type: z.enum(['rss', 'web', 'api', 'custom', 'report']),
    code: z
      .string()
      .max(64 * 1024)
      .default(''),
    config: z.record(z.string(), jsonSchema).default({}),
    /** Login requirement and explicitly selected authorization connection. */
    auth: z
      .object({
        driverKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
        connectionId: z
          .string()
          .regex(/^[a-z0-9][a-z0-9_-]{0,127}$/)
          .nullable()
          .optional(),
      })
      .strict()
      .nullable()
      .optional(),
    /** Use the server-level PROXY_URL for this source's HTTP and browser traffic. */
    useProxy: z.boolean().default(false),
    browserProvider: browserProviderSchema
      .exclude(['chromium'])
      .nullable()
      .optional()
      .describe(
        'Browser for this polling source. Select obscura or chrome to pin browser sessions, or use null to clear the selection.',
      ),
    enabled: z.boolean().default(false),
    scheduleGroup: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .nullable()
      .optional()
      .describe(
        'Polling sources always use a stagger group. On creation, omit to assign a group by website hostname. Set a name to share an upstream request budget explicitly, or null to return to automatic assignment.',
      ),
    retentionDays: z
      .number()
      .int()
      .min(0)
      .max(36500)
      .nullable()
      .optional()
      .describe(
        'null or omitted inherits system retention. 0 keeps all data. A positive number explicitly enables permanent deletion after this many days from first collection.',
      ),
    intervalSeconds: z
      .number()
      .int()
      .min(0)
      .max(31_536_000)
      .default(600)
      .describe(
        'Polling sources require at least 30 seconds, including disabled drafts. Disable scheduling with enabled=false. Report sources use 0.',
      ),
  })
  .strict()
  .superRefine((source, ctx) => {
    if (source.type === 'report') {
      if (!source.report)
        ctx.addIssue({
          code: 'custom',
          path: ['report'],
          message: 'REPORT_ENDPOINT_REQUIRED',
        });
    } else {
      for (const field of ['url', 'code'] as const)
        if (!source[field])
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: 'COLLECTION_SOURCE_INVALID',
          });
      if (source.intervalSeconds < 30)
        ctx.addIssue({
          code: 'too_small',
          origin: 'number',
          minimum: 30,
          inclusive: true,
          path: ['intervalSeconds'],
          message: 'COLLECTION_SOURCE_INVALID: 轮询采集间隔至少为 30 秒',
        });
      if (source.report)
        ctx.addIssue({
          code: 'custom',
          path: ['report'],
          message: 'COLLECTION_SOURCE_INVALID',
        });
    }
  })
  .transform((source) =>
    source.type === 'report'
      ? {
          ...source,
          url: '',
          code: '',
          intervalSeconds: 0,
          browserProvider: null,
          scheduleGroup: null,
        }
      : source,
  );
export type SourceInput = z.infer<typeof sourceInputSchema>;
export interface Source extends SourceInput {
  id: string;
  codeHash: string;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string;
  /** Failed runs since the last success; interrupted runs do not count. */
  consecutiveFailures: number;
  /** Start of the current failure streak. */
  failingSince: string | null;
}
export interface CollectionRun {
  id: string;
  sourceId: string;
  codeHash: string;
  status: 'running' | 'succeeded' | 'failed' | 'interrupted';
  startedAt: string;
  finishedAt: string | null;
  itemCount: number;
  error: string | null;
  /** Newline-separated run log: start/end plus guest ctx.log lines. */
  logs: string;
}
export interface ItemTranslation {
  language: 'zh' | 'en';
  title?: string;
  summary?: string;
  /** Plain text reading copy, including for an HTML source body. */
  content?: string;
  /** Explicit coverage for a translated excerpt; the collected original is unchanged. */
  truncation?: { sourceCharacters: number; includedCharacters: number };
}
export interface StoredItem extends CollectedItem {
  id: string;
  sourceId: string;
  runId: string;
  firstSeenAt: string;
  lastSeenAt: string;
  contentHash: string;
  /** Derived reading copy. The collected fields remain the source text. */
  translation?: ItemTranslation;
}
export interface SourceStorageUsage {
  dataBytes: number;
  mediaBytes: number;
  measuredAt: string;
}

export interface StorageOverview {
  volume: {
    totalBytes: number;
    availableBytes: number;
    minimumFreeBytes: number;
    blocked: boolean;
    blockedReason: 'bytes' | 'inodes' | null;
  } | null;
  sources: {
    id: string;
    name: string;
    itemCount: number;
    storage: SourceStorageUsage | null;
    retentionDays?: number | null;
  }[];
}

export interface RetentionSettings {
  days: number | null;
  effectiveDays: number;
  defaultDays: number;
  revision: number;
  lastRunAt: string | null;
  lastDeleted: number;
  pendingMediaCount: number;
}
export interface RetentionPreview {
  token: string;
  /** Effective expiry period captured for this confirmation token. Zero keeps all data. */
  effectiveDays: number;
  sourceCount: number;
  itemCount: number;
  protectedCount: number;
  mediaBytes: number | null;
}

export interface SourceStorageDetail {
  storage: SourceStorageUsage | null;
  files: {
    assetId: string;
    bytes: number;
    itemId: string | null;
    title: string | null;
  }[];
}

export interface ItemDeletionPreview {
  contentHash: string;
  mediaBytes: number;
  protected: boolean;
}

export type SourceCatalogEntry = Omit<
  SourceSummary,
  'itemCount' | 'recentItemCount'
>;
export interface SourceMetrics {
  id: string;
  itemCount: number;
  recentItemCount: number;
}

export interface SourceSummary extends Omit<Source, 'code' | 'codeHash'> {
  storage?: SourceStorageUsage | null;
  itemCount: number;
  recentItemCount: number;
  lastSuccessAt: string | null;
  lastRun: Omit<CollectionRun, 'logs'> | null;
  running: boolean;
  /** Latest run failed, with at least 2 failures spanning 4 hours. */
  persistentFailure: boolean;
}
export class CollectionError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.code = code;
  }
}
