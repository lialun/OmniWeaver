import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CookieJar } from 'tough-cookie';
import { createHttpBroker, decodeText } from './http.ts';
import type {
  HttpRequester,
  HttpRequestOptions,
  HttpResponse,
  TextRequester,
} from './http.ts';
import { parseFeed } from './rss.ts';
import { htmlQuery } from './html.ts';
import { extractArticle } from './article.ts';
import { parseProxyUrl } from './proxy.ts';
import type { BrowserRuntime } from './browser.ts';
import {
  MAX_MEDIA_ASSET_BYTES,
  MAX_ASSET_PUT_BYTES,
  MEDIA_STORAGE_LOW,
  type AssetStore,
  type StoredAsset,
} from './assets.ts';
import { jsonSchema } from '../contracts/index.ts';
import type {
  AssetInfo,
  BrowserProvider,
  JsonValue,
} from '../contracts/index.ts';
import { SdkError } from './errors.ts';

export {
  createHttpBroker,
  createDohResolver,
  createProxyResolver,
  decodeText,
  isPublicAddress,
} from './http.ts';
export type {
  HttpPolicy,
  HttpDependencies,
  HttpRequestOptions,
  HttpResponse,
  HttpRequester,
  TextRequester,
  DohOptions,
} from './http.ts';
export { parseNetworkAllowlist, matchesNetworkAllowlist } from './network.ts';
export { parseFeed } from './rss.ts';
export { extractArticle } from './article.ts';
export { htmlQuery } from './html.ts';
export { parseProxyUrl } from './proxy.ts';
export type { ProxyConfig } from './proxy.ts';
export { createHistoryCapabilities } from './history.ts';
export type { HistoryReader } from './history.ts';
export { createCookieJar } from './cookies.ts';
export {
  createFileAssetStore,
  assetWriteError,
  itemAssetIds,
  MEDIA_STORAGE_LOW,
  MAX_MEDIA_ASSET_BYTES,
  MAX_ASSET_PUT_BYTES,
} from './assets.ts';
export type { AssetStore, AssetWrite, StoredAsset } from './assets.ts';
export { createBrowserRuntime } from './browser.ts';
export type {
  BrowserRuntime,
  BrowserRuntimeOptions,
  BrowserScope,
  BrowserScopeOptions,
} from './browser.ts';
export { SdkError } from './errors.ts';

/** Same declarations supply both the host package's types and the virtual guest compiler. */
export const collectorDeclarations = readFileSync(
  new URL('../contracts/definitions.ts', import.meta.url),
  'utf8',
);
export const collectorEntryCheck = `import entry from './entry.js';
import type { Collector } from '@omniweaver/collector-sdk';
const checked: Collector = entry;
export { checked };`;

export type HostCapability = (
  args: JsonValue[],
  signal: AbortSignal,
) => Promise<JsonValue>;

const MAX_BODY_CHARS = 1024 * 1024;
const urlSchema = z.string().min(1).max(4096);
const secretNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9_.-]*$/);
const headerRecord = z.record(z.string().min(1).max(128), z.string().max(8192));
const fetchOptions = z
  .object({
    headers: headerRecord.optional(),
    encoding: z.string().min(1).max(64).optional(),
    maxBytes: z
      .number()
      .int()
      .min(1)
      .max(64 * 1024 * 1024)
      .optional(),
    timeoutMs: z.number().int().min(1).max(120_000).optional(),
  })
  .strict();
const rssOptions = fetchOptions.extend({
  limit: z.number().int().min(1).max(1000).optional(),
});
const credentialOptions = z
  .object({
    name: secretNameSchema,
    header: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9-]+$/)
      .optional(),
    prefix: z.string().max(64).optional(),
  })
  .strict();
const requestOptions = fetchOptions
  .extend({
    url: urlSchema,
    method: z
      .enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
      .optional(),
    credential: credentialOptions.optional(),
    maxRedirects: z.number().int().min(0).max(10).optional(),
    body: z.string().max(MAX_BODY_CHARS).optional(),
    json: jsonSchema.optional(),
    form: z.record(z.string().max(256), z.string().max(64 * 1024)).optional(),
  })
  .strict();
const assetOptions = z
  .object({
    headers: headerRecord.optional(),
    credential: credentialOptions.optional(),
    maxBytes: z.number().int().min(1).max(MAX_MEDIA_ASSET_BYTES).optional(),
    timeoutMs: z.number().int().min(1).max(300_000).optional(),
  })
  .strict();

type FetchOptions = z.infer<typeof fetchOptions>;
type RequestOptions = z.infer<typeof requestOptions>;
type AssetOptions = z.infer<typeof assetOptions>;

function parse<T>(
  schema: z.ZodType<T>,
  value: unknown,
  code = 'INVALID_ARGUMENT',
): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new SdkError(code);
  return result.data;
}

function assertOk(response: HttpResponse): void {
  if (response.status < 200 || response.status >= 300)
    throw new SdkError(`HTTP_STATUS_${response.status}`);
}

function textFrom(response: HttpResponse, encoding?: string): string {
  return decodeText(response.body, response.headers['content-type'], encoding);
}

export interface CollectorCapabilityOptions {
  /** Present for real runs; used as asset metadata, never sent to guest code. */
  sourceId?: string;
  /** Entry URL for same-origin credential injection. */
  sourceUrl?: string;
  /** Source-level HTTP(S)/SOCKS5 proxy URL, including optional credentials. */
  proxyUrl?: string;
  /** In-memory cookie jar owned by the host; guest code never sees its contents. */
  cookieJar?: CookieJar;
  /** Trusted test seam. */
  request?: HttpRequester;
  /** Trusted test seam for simple GET fixtures. */
  requestText?: TextRequester;
  assets?: AssetStore;
  maxTextBytes?: number;
  maxBinaryBytes?: number;
  /** Total bytes a single run may store through assets.download. */
  maxAssetTotalBytes?: number;
  /** Host run-log sink. Guest code calls ctx.log(...). */
  log?: (message: string) => void;
  /** Shared browser runtime; created once by the server. */
  browserRuntime?: BrowserRuntime;
  /** Browser selected on the source, applied to each collection session. */
  browserProvider?: BrowserProvider;
  /**
   * Host-managed source secrets, readable only by trusted capabilities.
   * Optional lookups may return undefined for an absent managed credential.
   */
  secrets?: (
    name: string,
    destination?: string,
    options?: { optional: boolean; format?: 'cookie_header' },
  ) => Promise<string | undefined>;
  /** Register a per-run cleanup callback (browser sessions). */
  onCleanup?: (cleanup: () => Promise<void>) => void;
  timeoutMs?: number;
}

export function createCollectorCapabilities(
  options: CollectorCapabilityOptions,
): Record<string, HostCapability> {
  const proxy = options.proxyUrl ? parseProxyUrl(options.proxyUrl) : undefined;
  const request: HttpRequester =
    options.request ??
    (options.requestText
      ? async (url, requestOptions, signal) => {
          if ((requestOptions.method ?? 'GET') !== 'GET')
            throw new Error('HTTP_METHOD_UNSUPPORTED');
          const body = await options.requestText!(url, signal);
          return {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
            setCookies: [],
            body: Buffer.from(body),
            url,
          };
        }
      : createHttpBroker({
          maxTextBytes: options.maxTextBytes,
          maxBinaryBytes: options.maxBinaryBytes,
          timeoutMs: options.timeoutMs,
          ...(options.proxyUrl ? { proxy: options.proxyUrl } : {}),
        }));
  const jar = options.cookieJar;
  const sourceId = options.sourceId;
  const browserScope = options.browserRuntime?.createScope({
    sourceId,
    provider: options.browserProvider,
    sourceUrl: options.sourceUrl,
    assets: options.assets,
    defaultTimeoutMs: options.timeoutMs,
    ...(proxy ? { proxy } : {}),
    cookies: options.secrets
      ? async () => {
          const raw = await options.secrets!(
            'browser_cookies',
            options.sourceUrl,
            { optional: true },
          );
          if (!raw) return [];
          try {
            return JSON.parse(raw);
          } catch {
            throw new SdkError('BROWSER_SESSION_INVALID');
          }
        }
      : undefined,
  });
  if (browserScope && options.onCleanup)
    options.onCleanup(() => browserScope.close());
  const maxAssetTotalBytes =
    options.maxAssetTotalBytes ?? MAX_MEDIA_ASSET_BYTES;
  let storedAssetBytes = 0;

  async function headersWithCookies(
    url: string,
    headers: Record<string, string> | undefined,
  ): Promise<Record<string, string> | undefined> {
    if (!jar) return headers;
    // An explicitly selected credential is authoritative; stale response cookies
    // from an earlier run must not duplicate or shadow the account bundle.
    if (
      Object.keys(headers ?? {}).some((name) => name.toLowerCase() === 'cookie')
    )
      return headers;
    const cookie = await jar.getCookieString(url);
    if (!cookie) return headers;
    return {
      ...headers,
      cookie,
    };
  }

  async function collectCookies(url: string, values: string[]): Promise<void> {
    if (!jar) return;
    for (const value of values) {
      try {
        await jar.setCookie(value, url);
      } catch {
        // Malformed Set-Cookie values are ignored; a source must not crash the run.
      }
    }
  }

  async function perform(
    url: string,
    requestOptions: HttpRequestOptions,
    signal: AbortSignal,
  ): Promise<HttpResponse> {
    if (url.length > 4096) throw new SdkError('URL_LIMIT');
    const headers = await headersWithCookies(url, requestOptions.headers);
    const explicitCookie = Object.keys(requestOptions.headers ?? {}).some(
      (name) => name.toLowerCase() === 'cookie',
    );
    let observedCookies = false;
    const response = await request(
      url,
      {
        ...requestOptions,
        timeoutMs: requestOptions.timeoutMs ?? 15_000,
        headers,
        ...(jar && {
          headersForUrl: async (target: URL, base: Record<string, string>) => {
            const scoped = { ...base };
            // A jar-derived header is not an explicit credential: recalculate
            // it for every host/path rather than replaying the initial path.
            if (!explicitCookie) delete scoped.cookie;
            const supplied = requestOptions.headersForUrl
              ? await requestOptions.headersForUrl(target, scoped)
              : scoped;
            return (await headersWithCookies(target.href, supplied)) ?? {};
          },
          onSetCookies: async (target: URL, values: string[]) => {
            observedCookies = true;
            await collectCookies(target.href, values);
            await requestOptions.onSetCookies?.(target, values);
          },
        }),
      },
      signal,
    );
    // Custom requesters can provide a single final response without broker hooks.
    if (!observedCookies) await collectCookies(response.url, response.setCookies);
    return response;
  }

  async function fetchText(
    url: string,
    fetch: FetchOptions,
    signal: AbortSignal,
  ): Promise<string> {
    const response = await perform(
      url,
      {
        method: 'GET',
        headers: fetch.headers,
        maxBytes: fetch.maxBytes,
        timeoutMs: fetch.timeoutMs,
      },
      signal,
    );
    assertOk(response);
    return textFrom(response, fetch.encoding);
  }

  function bodyFrom(input: RequestOptions): {
    body?: string;
    headers: Record<string, string>;
  } {
    const headers = { ...(input.headers ?? {}) };
    const provided = [
      input.body !== undefined,
      input.json !== undefined,
      input.form !== undefined,
    ].filter(Boolean).length;
    if (provided > 1) throw new SdkError('INVALID_HTTP_ARGUMENT');
    if (input.json !== undefined) {
      headers['content-type'] ??= 'application/json';
      return { body: JSON.stringify(input.json), headers };
    }
    if (input.form !== undefined) {
      headers['content-type'] ??= 'application/x-www-form-urlencoded';
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(input.form))
        params.set(key, value);
      return { body: params.toString(), headers };
    }
    return { body: input.body, headers };
  }

  async function withCredential(
    url: string,
    credential: RequestOptions['credential'],
    headers: Record<string, string>,
  ): Promise<Record<string, string>> {
    if (!credential) return headers;
    if (!options.secrets || !options.sourceUrl)
      throw new SdkError('CREDENTIAL_UNAVAILABLE');
    let destination: URL;
    let source: URL;
    try {
      destination = new URL(url);
      source = new URL(options.sourceUrl);
    } catch {
      throw new SdkError('CREDENTIAL_ORIGIN_MISMATCH');
    }
    const sourceHost = source.hostname.replace(/^www\./, '');
    const destinationHost = destination.hostname.replace(/^www\./, '');
    const sameSite =
      destinationHost === sourceHost ||
      destinationHost.endsWith(`.${sourceHost}`) ||
      sourceHost.endsWith(`.${destinationHost}`) ||
      destinationHost.split('.').slice(-2).join('.') ===
        sourceHost.split('.').slice(-2).join('.');
    if (!sameSite) throw new SdkError('CREDENTIAL_UNAUTHORIZED_ORIGIN');
    const header = credential.header ?? 'authorization';
    if (
      [
        'host',
        'content-length',
        'connection',
        'transfer-encoding',
        'accept-encoding',
      ].includes(header) ||
      Object.keys(headers).some((name) => name.toLowerCase() === header)
    )
      throw new SdkError('INVALID_CREDENTIAL_ARGUMENT');
    const secret = await options.secrets(
      credential.name,
      url,
      header.toLowerCase() === 'cookie'
        ? { optional: false, format: 'cookie_header' }
        : undefined,
    );
    if (secret === undefined) throw new SdkError('SECRET_NOT_FOUND');
    return {
      ...headers,
      [header]: `${credential.prefix ?? 'Bearer '}${secret}`,
    };
  }

  const safe =
    (operation: HostCapability): HostCapability =>
    async (args, signal) => {
      try {
        return await operation(args, signal);
      } catch (error) {
        if (error instanceof SdkError) throw error;
        const code =
          error instanceof Error
            ? 'code' in error && typeof error.code === 'string'
              ? error.code
              : error.message
            : '';
        throw new SdkError(
          code === MEDIA_STORAGE_LOW || /^(NETWORK_DENIED|URL_LIMIT|HTTP_BODY_LIMIT|HTTP_TIMEOUT|HTTP_ABORTED|HTTP_FAILED|HTTP_HEADER_LIMIT|HTTP_METHOD_UNSUPPORTED|REDIRECT_LIMIT|INVALID_HTTP_[A-Z_]+|HTTP_STATUS_\d{3}|INVALID_ENCODING|INVALID_JSON|RSS_[A-Z_]+|INVALID_URL_ARGUMENT|INVALID_DIGEST_ARGUMENT|INVALID_HISTORY_ARGUMENT|HISTORY_[A-Z_]+|INVALID_HTML_[A-Z_]+|HTML_[A-Z_]+|INVALID_ASSET_ARGUMENT|ASSET_[A-Z_]+|ARTICLE_[A-Z_]+|INVALID_BROWSER_[A-Z_]+|BROWSER_[A-Z_]+|INVALID_SECRET_[A-Z_]+|SECRET_[A-Z_]+|INVALID_CREDENTIAL_[A-Z_]+|CREDENTIAL_[A-Z_]+|AUTH_[A-Z_]+|INVALID_PLATFORM_[A-Z_]+|PLATFORM_[A-Z_]+)$/.test(
            code,
          )
            ? code
            : 'SDK_OPERATION_FAILED',
        );
      }
    };

  return {
    'crypto.digest': safe(async (args) => {
      if (
        args.length !== 2 ||
        typeof args[0] !== 'string' ||
        !['sha256', 'sha1', 'md5'].includes(args[0]) ||
        typeof args[1] !== 'string' ||
        args[1].length > 64 * 1024
      )
        throw new SdkError('INVALID_DIGEST_ARGUMENT');
      return createHash(args[0]).update(args[1]).digest('hex');
    }),
    'http.request': safe(async (args, signal) => {
      const input = parse(requestOptions, args[0], 'INVALID_HTTP_ARGUMENT');
      const { body, headers: baseHeaders } = bodyFrom(input);
      const headers = await withCredential(
        input.url,
        input.credential,
        baseHeaders,
      );
      const method = input.method ?? (body !== undefined ? 'POST' : 'GET');
      const response = await perform(
        input.url,
        {
          method,
          headers,
          sensitiveHeaders: input.credential ? [input.credential.header ?? 'authorization'] : undefined,
          body,
          maxBytes: input.maxBytes,
          timeoutMs: input.timeoutMs,
          maxRedirects: input.maxRedirects,
        },
        signal,
      );
      return {
        status: response.status,
        headers: response.headers,
        url: response.url,
        text: method === 'HEAD' ? '' : textFrom(response, input.encoding),
      };
    }),
    'rss.read': safe(async (args, signal) => {
      const url = parse(urlSchema, args[0], 'INVALID_URL_ARGUMENT');
      const { limit, ...fetch } =
        args[1] === undefined
          ? {}
          : parse(rssOptions, args[1], 'INVALID_HTTP_ARGUMENT');
      const xml = await fetchText(url, fetch, signal);
      return (await parseFeed(xml, url, limit)) as unknown as JsonValue;
    }),
    'article.read': safe(async (args, signal) => {
      const url = parse(urlSchema, args[0], 'INVALID_URL_ARGUMENT');
      const fetch =
        args[1] === undefined
          ? {}
          : parse(fetchOptions, args[1], 'INVALID_HTTP_ARGUMENT');
      const response = await perform(
        url,
        {
          method: 'GET',
          headers: fetch.headers,
          maxBytes: fetch.maxBytes ?? 4 * 1024 * 1024,
          timeoutMs: fetch.timeoutMs,
        },
        signal,
      );
      assertOk(response);
      const article = extractArticle(
        textFrom(response, fetch.encoding),
        response.url,
      );
      if (!article) throw new SdkError('ARTICLE_NOT_FOUND');
      return article as unknown as JsonValue;
    }),
    'html.query': safe(async (args) => htmlQuery(args[0], args[1])),
    'browser.command': safe(async (args, signal) => {
      if (!browserScope) throw new SdkError('BROWSER_UNAVAILABLE');
      const action = parse(
        z.string().min(1).max(32),
        args[0],
        'INVALID_BROWSER_ARGUMENT',
      );
      const sessionId =
        args[1] === null || args[1] === undefined
          ? null
          : parse(
              z.string().min(1).max(64),
              args[1],
              'INVALID_BROWSER_ARGUMENT',
            );
      const params = args[2] ?? null;
      return browserScope.command(action, sessionId, params, signal);
    }),
    sleep: safe(async (args, signal) => {
      const ms = parse(
        z.number().int().min(0).max(10_000),
        args[0],
        'INVALID_SLEEP_ARGUMENT',
      );
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new SdkError('SLEEP_CANCELLED'));
          return;
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', abort);
          resolve();
        }, ms);
        const abort = () => {
          clearTimeout(timer);
          reject(new SdkError('SLEEP_CANCELLED'));
        };
        signal.addEventListener('abort', abort, { once: true });
      });
      return null;
    }),
    log: safe(async (args) => {
      if (options.log) {
        const message = args
          .map((value) =>
            typeof value === 'string'
              ? value
              : (JSON.stringify(value) ?? String(value)),
          )
          .join(' ')
          .slice(0, 4000);
        options.log(message);
      }
      return null;
    }),
    'assets.download': safe(async (args, signal) => {
      const url = parse(urlSchema, args[0], 'INVALID_URL_ARGUMENT');
      const input: AssetOptions =
        args[1] === undefined
          ? {}
          : parse(assetOptions, args[1], 'INVALID_ASSET_ARGUMENT');
      if (!options.assets) throw new SdkError('ASSETS_UNAVAILABLE');
      const headers = await withCredential(
        url,
        input.credential,
        input.headers ?? {},
      );
      let streamed: StoredAsset | undefined;
      const remaining = maxAssetTotalBytes - storedAssetBytes;
      if (remaining <= 0) throw new SdkError('ASSET_QUOTA_EXCEEDED');
      const maxBytes = Math.min(
        input.maxBytes ?? MAX_MEDIA_ASSET_BYTES,
        remaining,
      );
      const response = await perform(
        url,
        {
          method: 'GET',
          headers,
          sensitiveHeaders: input.credential ? [input.credential.header ?? 'authorization'] : undefined,
          binary: true,
          maxBytes,
          timeoutMs: input.timeoutMs ?? 120_000,
          ...(options.assets.saveStream && {
            consume: async ({
              url: target,
              headers: responseHeaders,
              body,
            }) => {
              let counted = 0;
              async function* bounded() {
                for await (const chunk of body) {
                  const bytes = Buffer.from(chunk);
                  if (storedAssetBytes + bytes.length > maxAssetTotalBytes)
                    throw new SdkError('ASSET_QUOTA_EXCEEDED');
                  storedAssetBytes += bytes.length;
                  counted += bytes.length;
                  yield bytes;
                }
              }
              try {
                streamed = await options.assets!.saveStream!({
                  body: bounded(),
                  maxBytes,
                  contentType:
                    responseHeaders['content-type'] ??
                    'application/octet-stream',
                  sourceId,
                  sourceUrl: target.href,
                });
              } catch (error) {
                storedAssetBytes -= counted;
                throw error;
              }
            },
          }),
        },
        signal,
      );
      assertOk(response);
      if (storedAssetBytes + response.body.length > maxAssetTotalBytes)
        throw new SdkError('ASSET_QUOTA_EXCEEDED');
      const saved =
        streamed ??
        (await options.assets.save({
          bytes: response.body,
          contentType:
            response.headers['content-type'] ?? 'application/octet-stream',
          sourceId,
          sourceUrl: response.url,
        }));
      if (!streamed) storedAssetBytes += saved.bytes;
      const result: AssetInfo = {
        assetId: saved.assetId,
        contentType: saved.contentType,
        bytes: saved.bytes,
        sha256: saved.sha256,
      };
      return result as unknown as JsonValue;
    }),
    'assets.put': safe(async (args, signal) => {
      const input = parse(
        z.object({
          base64: z.string().min(4).max(4 * Math.ceil(MAX_ASSET_PUT_BYTES / 3))
            .regex(/^[A-Za-z0-9+/]+={0,2}$/),
          contentType: z.string().max(128).regex(/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/),
        }).strict(),
        args[0],
        'INVALID_ASSET_ARGUMENT',
      );
      if (!options.assets) throw new SdkError('ASSETS_UNAVAILABLE');
      signal.throwIfAborted();
      const bytes = Buffer.from(input.base64, 'base64');
      if (bytes.length > MAX_ASSET_PUT_BYTES || bytes.toString('base64') !== input.base64)
        throw new SdkError('INVALID_ASSET_ARGUMENT');
      if (storedAssetBytes + bytes.length > maxAssetTotalBytes)
        throw new SdkError('ASSET_QUOTA_EXCEEDED');
      // Reserve before the async write so concurrent calls share the quota.
      storedAssetBytes += bytes.length;
      try {
        const saved = await options.assets.save({
          bytes,
          contentType: input.contentType,
          sourceId,
          sourceUrl: options.sourceUrl ?? '',
        });
        return {
          assetId: saved.assetId,
          contentType: saved.contentType,
          bytes: saved.bytes,
          sha256: saved.sha256,
        };
      } catch (error) {
        storedAssetBytes -= bytes.length;
        throw error;
      }
    }),
  };
}

export { createTcpConnector } from './tcp.ts';
