import { compile, execute, CapabilityError } from '@omniweaver/runtime';
import { z } from 'zod';
import type {
  JsonValue,
  ExecuteOptions,
  Capability,
} from '@omniweaver/runtime';
import { resultSchema } from '@omniweaver/collector-sdk/contracts';
import type {
  ReportContext,
  ReportResponse,
} from '@omniweaver/collector-sdk/contracts';
import {
  collectorDeclarations,
  SdkError,
} from '@omniweaver/collector-sdk/host';
import { CollectionError } from './contracts.ts';

export const reportParserContract = {
  moduleName: '@omniweaver/report-sdk',
  declarations: collectorDeclarations,
  entryCheck: `import entry from './entry.js'; import type { ReportContext } from '@omniweaver/report-sdk'; const fn: (ctx: ReportContext) => unknown = entry; export { fn };`,
};
export const reportFilterContract = {
  ...reportParserContract,
  entryCheck: `import entry from './entry.js'; const fn: (item: any) => boolean | Promise<boolean> = entry; export { fn };`,
};
const responseSchema = z
  .object({
    status: z.number().int().min(200).max(599).optional(),
    headers: z
      .record(
        z.string().regex(/^[a-zA-Z0-9!#$%&'*+.^_`|~-]{1,64}$/),
        z
          .string()
          .max(1024)
          .regex(/^[\x09\x20-\x7e\x80-\xff]*$/),
      )
      .optional(),
    body: z.string().optional(),
    bodyBase64: z.string().optional(),
  })
  .strict();
const reservedResponseHeaders = new Set([
  'cache-control',
  'clear-site-data',
  'connection',
  'content-length',
  'content-security-policy',
  'keep-alive',
  'proxy-authenticate',
  'referrer-policy',
  'refresh',
  'set-cookie',
  'set-cookie2',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-accel-redirect',
  'x-sendfile',
  'x-content-type-options',
]);
function validateResponse(response: ReportResponse) {
  const headers = Object.entries(response.headers ?? {});
  const status = response.status ?? 200;
  const binary =
    response.bodyBase64 === undefined
      ? undefined
      : Buffer.from(response.bodyBase64, 'base64');
  if (
    headers.length > 16 ||
    headers.some(([name]) => reservedResponseHeaders.has(name.toLowerCase())) ||
    new Set(headers.map(([name]) => name.toLowerCase())).size !==
      headers.length ||
    (response.body !== undefined && response.bodyBase64 !== undefined) ||
    (binary && binary.toString('base64') !== response.bodyBase64) ||
    Buffer.byteLength(response.body ?? '') > 256 * 1024 ||
    (binary && binary.length > 256 * 1024) ||
    ([204, 205, 304].includes(status) && (response.body || response.bodyBase64))
  )
    throw new CollectionError('REPORT_RESPONSE_INVALID');
  return response;
}
const reportResultSchema = z
  .object({
    items: resultSchema.optional(),
    response: responseSchema.optional(),
  })
  .strict();

export async function parseReport(
  code: string,
  input: Pick<ReportContext, 'body' | 'request'>,
  run: (options: ExecuteOptions) => Promise<JsonValue> = execute,
  capabilities: Record<string, Capability> = {},
  timeoutMs = 120000,
  signal?: AbortSignal,
) {
  try {
    const result = await run({
      prepared: await compile(code, reportParserContract, { signal }),
      input: {
        body: input.body,
        request: input.request ? { ...input.request } : null,
      },
      contextFactory: `({ body, request }, call) => Object.freeze({ body,
          ...(request ? { request: Object.freeze({ ...request, headers: Object.freeze(request.headers) }) } : {}),
          assets: Object.freeze({
        download: (url, options) => call('assets.download', options === undefined ? [url] : [url, options]),
        put: input => call('assets.put', [input])
      }) })`,
      capabilities: Object.fromEntries(
        Object.entries(capabilities).map(([name, fn]) => [
          name,
          async (args: JsonValue[], signal: AbortSignal) => {
            try {
              return await fn(args, signal);
            } catch (error) {
              if (error instanceof SdkError)
                throw new CapabilityError(error.message);
              throw error;
            }
          },
        ]),
      ),
      limits: { timeoutMs, maxCalls: 200 },
      signal,
    });
    if (Array.isArray(result)) return { items: resultSchema.parse(result) };
    const parsed = reportResultSchema.parse(result);
    return {
      items: parsed.items ?? [],
      ...(parsed.response
        ? { response: validateResponse(parsed.response) }
        : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    // Never echo arbitrary report content or upstream response text to the owner UI.
    const safe = /^(?:Error:\s*)?([A-Z][A-Z0-9_]{2,})$/.exec(message)?.[1];
    throw new CollectionError(safe ?? 'REPORT_PARSE_FAILED');
  }
}
