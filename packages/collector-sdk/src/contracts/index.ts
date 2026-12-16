export type {
  AuthConnectionView,
  AuthSiteView,
  AuthSiteSetupView,
  AuthCredentialPreview,
} from '../auth/definitions.ts';
import { z } from 'zod';
import type { CollectedItem, JsonValue } from './definitions.ts';
export const MAX_EXTERNAL_ID_LENGTH = 1024;
export const browserOriginSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.origin === value;
  }, 'Use an HTTP(S) origin without path, credentials, query or fragment.');
export type {
  HistoryItem,
  HistoryRecentOptions,
  CollectedItem,
  ContentKind,
  ContentAttachment,
  MessageMetadata,
  ReportContext,
  ReportRequest,
  ReportResponse,
  ReportResult,
  CollectorContext,
  Collector,
  JsonValue,
  HttpRequestOptions,
  HttpFetchOptions,
  HttpRequestInput,
  HttpResponse,
  HtmlFieldOptions,
  HtmlField,
  HtmlQueryOptions,
  AssetDownloadOptions,
  AssetPutInput,
  AssetInfo,
  ArticleOptions,
  ArticleResult,
  BrowserProvider,
  BrowserOpenOptions,
  BrowserActionOptions,
  BrowserElementOptions,
  BrowserGotoResult,
  BrowserWaitOptions,
  BrowserScrollOptions,
  BrowserNetworkOptions,
  BrowserNetworkRecord,
  BrowserDownloadOptions,
  BrowserScreenshotOptions,
  BrowserPage,
} from './definitions.ts';

export const jsonSchema = z.json() as z.ZodType<JsonValue>;
export const publicUrlSchema = z
  .url()
  .max(4096)
  .refine((value) => {
    // `z.url()` accepts some values `new URL` rejects (for example emoji
    // hostnames). A refine must return false, never throw, or the host sees an
    // uncategorized execution failure instead of an invalid item.
    try {
      const url = new URL(value);
      return (
        ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password
      );
    } catch {
      return false;
    }
  }, 'Use an HTTP(S) URL without credentials');
export const contentKindSchema = z.enum(['document', 'message', 'record']);
export const browserProviderSchema = z.enum(['obscura', 'chrome', 'chromium']);
const assetIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const attachmentSchema = z
  .object({
    assetId: assetIdSchema,
    name: z.string().max(1024).optional(),
    contentType: z.string().max(200).optional(),
    bytes: z.number().int().nonnegative().optional(),
  })
  .strict();
export const messageMetadataSchema = z
  .object({
    senderId: z.string().max(1024).optional(),
    avatarAssetId: assetIdSchema.optional(),
    conversationId: z.string().max(1024).optional(),
    conversationName: z.string().max(2048).optional(),
    threadId: z.string().max(1024).optional(),
    replyTo: z
      .object({
        externalId: z.string().max(1024).optional(),
        author: z.string().max(2048).optional(),
        content: z.string().max(10000).optional(),
      })
      .strict()
      .optional(),
    deleted: z.boolean().optional(),
  })
  .strict();

function hasUnpersistableText(value: unknown): boolean {
  const pending = [value];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === 'string') {
      // Unicode mode treats a valid surrogate pair as one astral code point.
      if (/[\u0000\uD800-\uDFFF]/u.test(current)) return true;
    } else if (Array.isArray(current)) {
      for (const entry of current) pending.push(entry);
    } else if (current && typeof current === 'object') {
      for (const [key, entry] of Object.entries(current))
        pending.push(key, entry);
    }
  }
  return false;
}

export const itemSchema: z.ZodType<CollectedItem> = z
  .object({
    contentKind: contentKindSchema.optional(),
    message: messageMetadataSchema.optional(),
    attachments: z.array(attachmentSchema).max(100).optional(),
    externalId: z.string().min(1).max(MAX_EXTERNAL_ID_LENGTH),
    title: z.string().max(4096).optional(),
    author: z.string().max(2048).optional(),
    url: publicUrlSchema.optional(),
    summary: z.string().max(100_000).optional(),
    content: z.string().max(500_000).optional(),
    contentHtml: z.string().max(1_000_000).optional(),
    publishedAt: z.iso.datetime({ offset: true }).optional(),
    updatedAt: z.iso.datetime({ offset: true }).optional(),
    extra: z.record(z.string(), jsonSchema).optional(),
  })
  .strict()
  .refine(
    (item) =>
      Boolean(
        item.title?.trim() ||
        item.summary?.trim() ||
        item.content?.trim() ||
        item.contentHtml?.trim() ||
        item.attachments?.length ||
        item.message?.deleted ||
        item.url ||
        (item.extra && Object.keys(item.extra).length),
      ),
    'Item needs content, a URL or structured data',
  )
  .superRefine((item, context) => {
    for (const [field, value] of Object.entries(item)) {
      if (hasUnpersistableText(value))
        context.addIssue({
          code: 'custom',
          path: [field],
          message: 'Text must contain valid Unicode and no NUL characters',
        });
    }
  });
export const itemsSchema = z.array(itemSchema).max(1000);
export const resultSchema: z.ZodType<CollectedItem[]> = itemsSchema;
