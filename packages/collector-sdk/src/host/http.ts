import { createHash } from 'node:crypto';
import {
  isPublicAddress,
  resolveDestination,
  systemLookup,
  type Address,
  type DestinationResolver,
} from './network.ts';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import type { Agent } from 'node:http';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import {
  brotliDecompress,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createZstdDecompress,
  gunzip,
  inflate,
  zstdDecompress,
} from 'node:zlib';
import iconv from 'iconv-lite';
import { parseProxyUrl } from './proxy.ts';
import { SdkError } from './errors.ts';
import { MAX_MEDIA_ASSET_BYTES, MEDIA_STORAGE_LOW } from './assets.ts';

export type TextRequester = (
  url: string,
  signal: AbortSignal,
) => Promise<string>;

export { isPublicAddress, type Address } from './network.ts';
export interface TransportResponse {
  status: number;
  headers?: Record<string, string | string[] | undefined>;
  setCookies?: string[];
  body: string | Buffer;
}
export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  /** Internal: additional host-injected credential headers to remove across origins. */
  sensitiveHeaders?: readonly string[];
  body?: string | Buffer;
  /** Internal: binary responses use the larger host limit. Not exposed to guest code. */
  binary?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  /** Per-request ceiling, clamped to the host redirect policy. */
  maxRedirects?: number;
  /** Internal: proxy agent for this request. Not exposed to guest code. */
  agent?: Agent;
  /** Internal: derive session headers independently for each validated hop. */
  headersForUrl?: (
    url: URL,
    headers: Record<string, string>,
  ) => Promise<Record<string, string>>;
  /** Internal: observe cookies at their actual response URL, before following a redirect. */
  onSetCookies?: (url: URL, cookies: string[]) => Promise<void>;
  /** Internal: consume a successful response as a stream in the trusted host. */
  consume?: (input: {
    url: URL;
    headers: Record<string, string>;
    body: Readable;
  }) => Promise<void>;
}
export interface HttpResponse {
  status: number;
  /** Lower-cased headers; Set-Cookie is exposed separately and applied by the jar. */
  headers: Record<string, string>;
  setCookies: string[];
  body: Buffer;
  url: string;
}
export type HttpRequester = (
  url: string,
  options: HttpRequestOptions,
  signal: AbortSignal,
) => Promise<HttpResponse>;

export interface HttpPolicy {
  maxTextBytes?: number;
  maxBinaryBytes?: number;
  maxRequestBodyBytes?: number;
  /** Whole logical request, including redirects, retry and retry backoff. */
  timeoutMs?: number;
  maxRedirects?: number;
}
export interface HttpDependencies {
  privateNetworkAllowlist?: () => Promise<readonly string[]>;
  resolve?: DestinationResolver;
  /** Source-level proxy URL, including optional credentials. */
  proxy?: string;
  transport?: (
    url: URL,
    address: Address,
    signal: AbortSignal,
    maxBytes: number,
    options: HttpRequestOptions,
  ) => Promise<TransportResponse>;
}

/** Opt-in host configuration for Fake-IP networks. Guest code cannot select a resolver.
 * The resolver hostname is sent over TLS to a pinned bootstrap IP. Its answers still
 * pass the broker's public-address checks on every request and redirect.
 */
export interface DohOptions {
  /** HTTPS DoH endpoint, e.g. https://dns.alidns.com/resolve */
  url: string;
  /** Public IP of the DoH endpoint, used to avoid a recursive system-DNS lookup. */
  bootstrapAddress: string;
  timeoutMs?: number;
}

export function createDohResolver(
  options: DohOptions,
  send: NonNullable<HttpDependencies['transport']> = transport,
): DestinationResolver {
  const query = createDohQuery(options, send);
  return async (name, proxy) => (await query(name, proxy)).addresses;
}

function createDohQuery(
  options: DohOptions,
  send: NonNullable<HttpDependencies['transport']>,
) {
  const endpoint = new URL(options.url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password)
    throw new Error('INVALID_DOH_CONFIG');
  const family = isIP(options.bootstrapAddress);
  if (!family || !isPublicAddress(options.bootstrapAddress))
    throw new Error('INVALID_DOH_CONFIG');
  return async (hostname: string, proxy?: string) => {
    if (!/^[a-z0-9.-]{1,253}$/i.test(hostname) || isIP(hostname))
      throw new Error('DNS_FAILED');
    const url = new URL(endpoint);
    url.searchParams.set('name', hostname);
    url.searchParams.set('type', 'A');
    const timeout = options.timeoutMs ?? 4000;
    if (proxy) parseProxyUrl(proxy);
    const agent = !proxy
      ? undefined
      : proxy.startsWith('socks5:')
        ? new SocksProxyAgent(proxy, { timeout })
        : new HttpsProxyAgent(proxy, { timeout });
    // Never reuse target cookies, authorization, body or headers for discovery.
    const response = await send(
      url,
      { address: options.bootstrapAddress, family },
      AbortSignal.timeout(timeout),
      16 * 1024,
      { agent, method: 'GET', headers: { accept: 'application/dns-json' } },
    ).finally(() => agent?.destroy());
    const text = Buffer.isBuffer(response.body)
      ? response.body.toString('utf8')
      : response.body;
    if (response.status !== 200 || Buffer.byteLength(text) > 16 * 1024)
      throw new Error('DNS_FAILED');
    const data = JSON.parse(text);
    if (data.Status !== 0 || !Array.isArray(data.Answer))
      throw new Error('DNS_FAILED');
    const addresses: Address[] = data.Answer.filter(
      (item: { type?: number }) => item.type === 1,
    ).map((item: { data?: unknown }) => ({
      address: typeof item.data === 'string' ? item.data : '',
      family: 4,
    }));
    if (
      !addresses.length ||
      addresses.some(
        (item) => isIP(item.address) !== 4 || !isPublicAddress(item.address),
      )
    )
      throw new Error('NETWORK_DENIED');
    // Never extend a DNS record's lifetime, including a zero TTL or a CNAME.
    let ttl = 30;
    for (const record of data.Answer) {
      ttl = Math.min(
        ttl,
        Number.isSafeInteger(record.TTL) ? Math.max(0, record.TTL) : 0,
      );
    }
    return { addresses, ttl };
  };
}

/** Per-platform lookup. Direct traffic never uses a proxy's resolver or its cache. */
export function createProxyResolver(
  providers: readonly DohOptions[],
  send: NonNullable<HttpDependencies['transport']> = transport,
): DestinationResolver {
  if (!providers.length) throw new Error('INVALID_DOH_CONFIG');
  const resolvers = providers.map((provider) => createDohQuery(provider, send));
  // Bound the number of outstanding entries. Coalesce parallel browser
  // subrequests, but never mix the answers of two different proxies.
  type Answer = Awaited<ReturnType<(typeof resolvers)[number]>>;
  const cache = new Map<string, { until: number; lookup: Promise<Answer> }>();
  async function query(name: string, proxy: string) {
    for (const resolve of resolvers) {
      try {
        return await resolve(name, proxy);
      } catch (error) {
        if (error instanceof Error && error.message === 'NETWORK_DENIED')
          throw error;
      }
    }
    throw new Error('DNS_FAILED');
  }
  return async (hostname, proxy) => {
    if (!proxy) return systemLookup(hostname);
    const name = hostname.toLowerCase().replace(/\.$/, '');
    if (
      !name.includes('.') ||
      name.endsWith('.') ||
      /(?:^|\.)(localhost|local|internal|lan|home\.arpa|onion|localdomain)$/.test(
        name,
      )
    )
      throw new Error('NETWORK_DENIED');
    const key = createHash('sha256').update(proxy).digest('hex') + ':' + name;
    const current = cache.get(key);
    if (current && current.until > Date.now())
      return (await current.lookup).addresses;
    if (cache.size >= 512) cache.delete(cache.keys().next().value!);
    const entry = { until: Infinity, lookup: query(name, proxy) };
    cache.set(key, entry);
    try {
      const { addresses, ttl } = await entry.lookup;
      entry.until = Date.now() + ttl * 1000;
      return addresses;
    } catch (error) {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    }
  };
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('HTTP_ABORTED'));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

const blockedHeaders = new Set([
  'connection',
  'content-length',
  'expect',
  'host',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
// OAuth tokens and cookie jars can legitimately exceed 8 KiB. Bound the
// complete normalized header block instead of allowing 50 large fields.
const maxRequestHeaderBytes = 64 * 1024;

export function normalizeRequestHeaders(
  input: Record<string, string> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    accept:
      'text/html,application/rss+xml,application/atom+xml,application/json,text/xml,*/*',
    'accept-encoding': 'identity',
    'user-agent': 'OmniWeaver/0.1',
  };
  if (!input) return headers;
  let count = 0;
  for (const [rawName, rawValue] of Object.entries(input)) {
    if (++count > 50) throw new Error('HTTP_HEADER_LIMIT');
    const name = rawName.toLowerCase();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(name))
      throw new Error('INVALID_HTTP_HEADER');
    if (blockedHeaders.has(name) || name === 'accept-encoding') continue;
    if (typeof rawValue !== 'string' || /[\r\n\0]/.test(rawValue))
      throw new Error('INVALID_HTTP_HEADER');
    if (Buffer.byteLength(rawValue) > maxRequestHeaderBytes)
      throw new Error('HTTP_HEADER_LIMIT');
    headers[name] = rawValue;
  }
  const bytes = Object.entries(headers).reduce(
    (total, [name, value]) =>
      total + Buffer.byteLength(name) + Buffer.byteLength(value) + 4,
    2,
  );
  if (bytes > maxRequestHeaderBytes) throw new Error('HTTP_HEADER_LIMIT');
  return headers;
}

function flatHeaders(
  raw: Record<string, string | string[] | undefined> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw ?? {})) {
    const key = name.toLowerCase();
    if (key === 'set-cookie' || key === 'connection') continue;
    headers[key] = Array.isArray(value) ? value.join(', ') : (value ?? '');
  }
  return headers;
}

// No fetch/global proxy: pin the verified DNS answer to the actual socket lookup.
// TLS still checks the original hostname. Redirects are handled by the broker.
function transport(
  url: URL,
  address: Address,
  signal: AbortSignal,
  maxBytes: number,
  options: HttpRequestOptions,
): Promise<TransportResponse> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const headers = normalizeRequestHeaders(options.headers);
    const body =
      options.body === undefined ? undefined : Buffer.from(options.body);
    if (body && body.length > 1024 * 1024) throw new Error('HTTP_BODY_LIMIT');
    const target = new URL(url);
    if (options.agent) {
      target.hostname =
        address.family === 6 ? `[${address.address}]` : address.address;
      headers.host = url.host;
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const req = request(
      target,
      {
        // SNI carries DNS names only. For IP URLs Node verifies the target
        // against the certificate IP SAN without sending a server name.
        servername: isIP(hostname) ? '' : hostname,
        ...(options.agent && url.protocol === 'http:'
          ? { path: target.href }
          : {}),
        method: options.method ?? 'GET',
        agent: options.agent ?? false,
        family: address.family,
        maxHeaderSize: 32 * 1024,
        headers,
        lookup: (_hostname, _options, callback) =>
          callback(null, address.address, address.family),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const setCookies = Array.isArray(res.headers['set-cookie'])
          ? res.headers['set-cookie']
          : [];
        if (
          (status >= 300 && status < 400) ||
          (options.consume && (status < 200 || status >= 300))
        ) {
          resolve({
            status,
            headers: flatHeaders(res.headers),
            setCookies,
            body: '',
          });
          res.destroy();
          return;
        }
        if (options.consume && status >= 200 && status < 300) {
          const headers = flatHeaders(res.headers);
          const finish = async () => {
            if (Number(headers['content-length']) > maxBytes)
              throw new Error('HTTP_BODY_LIMIT');
            const encodings = (headers['content-encoding'] ?? '')
              .split(',')
              .map((value) => value.trim().toLowerCase())
              .filter((value) => value && value !== 'identity')
              .reverse();
            const decoders = encodings.map((value) => {
              switch (value) {
                case 'gzip':
                case 'x-gzip':
                  return createGunzip();
                case 'br':
                  return createBrotliDecompress();
                case 'deflate':
                  return createInflate();
                case 'zstd':
                  return createZstdDecompress();
                default:
                  throw new Error('HTTP_FAILED');
              }
            });
            const stream = decoders.reduce<Readable>(
              (body, decoder) => body.compose(decoder),
              res,
            );
            try {
              delete headers['content-encoding'];
              delete headers['content-length'];
              await options.consume!({ url, headers, body: stream });
              return { status, headers, setCookies, body: '' };
            } finally {
              stream.destroy();
            }
          };
          void finish()
            .then(resolve, reject)
            .finally(() => res.destroy());
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy(new Error('HTTP_BODY_LIMIT'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () =>
          resolve({
            status,
            headers: flatHeaders(res.headers),
            setCookies,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    // Wire the abort ourselves instead of passing `signal` to the request:
    // Node's addAbortSignal destroys an already-aborted stream synchronously,
    // which can emit `error` before any listener exists and crash the process.
    const abort = () => req.destroy(new Error('HTTP_ABORTED'));
    req.on('error', reject);
    req.on('close', () => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    req.end(body);
  });
}

function charsetFromContentType(value: string | undefined): string | undefined {
  const match = value?.match(/charset\s*=\s*["']?\s*([^;"'\s]+)/i);
  return match?.[1];
}

function charsetFromHtml(body: Buffer): string | undefined {
  const head = body.subarray(0, 8192).toString('latin1');
  const direct = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([^"'\s/>;]+)/i);
  if (direct) return direct[1];
  const httpEquiv = head.match(
    /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([^"'\s;]+)/i,
  );
  return httpEquiv?.[1];
}

function normalizeEncoding(value: string): string {
  const encoding = value.trim().toLowerCase();
  if (['utf8', 'utf-8', 'unicode-1-1-utf-8'].includes(encoding)) return 'utf-8';
  if (['gb2312', 'gbk', 'x-gbk', 'cp936'].includes(encoding)) return 'gbk';
  if (['big5', 'big5-hkscs'].includes(encoding)) return 'big5';
  if (['latin1', 'iso-8859-1', 'iso8859-1'].includes(encoding))
    return 'win1252';
  return encoding;
}

/** Decode HTTP text using an explicit charset, response header, HTML meta, or UTF-8. */
export function decodeText(
  body: Buffer,
  contentType?: string,
  explicit?: string,
): string {
  if (
    body.length >= 3 &&
    body[0] === 0xef &&
    body[1] === 0xbb &&
    body[2] === 0xbf
  )
    return body.subarray(3).toString('utf8');
  if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe)
    return iconv.decode(body.subarray(2), 'utf-16le');
  if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff)
    return iconv.decode(body.subarray(2), 'utf-16be');
  const detected =
    explicit ??
    charsetFromContentType(contentType) ??
    charsetFromHtml(body) ??
    'utf-8';
  const encoding = normalizeEncoding(detected);
  if (!iconv.encodingExists(encoding)) {
    if (explicit) throw new Error('INVALID_ENCODING');
    return body.toString('utf8');
  }
  return iconv.decode(body, encoding);
}

function decompress(
  encoding: string,
  body: Buffer,
  limit: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, output?: Buffer) => {
      if (error) {
        reject(error);
        return;
      }
      if (!output) {
        reject(new Error('HTTP_FAILED'));
        return;
      }
      if (output.length > limit) {
        reject(new Error('HTTP_BODY_LIMIT'));
        return;
      }
      resolve(output);
    };
    const options = { maxOutputLength: limit };
    if (encoding === 'gzip' || encoding === 'x-gzip')
      gunzip(body, options, done);
    else if (encoding === 'deflate') inflate(body, options, done);
    else if (encoding === 'br') brotliDecompress(body, options, done);
    else if (encoding === 'zstd' && typeof zstdDecompress === 'function')
      zstdDecompress(body, options, done);
    else reject(new Error('HTTP_FAILED'));
  });
}

async function decodeContentEncoding(
  body: Buffer,
  encoding: string | undefined,
  limit: number,
): Promise<Buffer> {
  if (!encoding || encoding.trim() === '' || encoding === 'identity')
    return body;
  const layers = encoding
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
    .reverse();
  let current = body;
  for (const layer of layers) current = await decompress(layer, current, limit);
  return current;
}

export function createHttpBroker(
  policy: HttpPolicy,
  dependencies: HttpDependencies = {},
): HttpRequester {
  const send = dependencies.transport ?? transport;
  if (dependencies.proxy) parseProxyUrl(dependencies.proxy);
  const proxyAgents = dependencies.proxy
    ? {
        http: dependencies.proxy.startsWith('socks5:')
          ? new SocksProxyAgent(dependencies.proxy)
          : new HttpProxyAgent(dependencies.proxy),
        https: dependencies.proxy.startsWith('socks5:')
          ? new SocksProxyAgent(dependencies.proxy)
          : new HttpsProxyAgent(dependencies.proxy),
      }
    : undefined;
  const maxTextBytes = policy.maxTextBytes ?? 8 * 1024 * 1024;
  const maxBinaryBytes = policy.maxBinaryBytes ?? MAX_MEDIA_ASSET_BYTES;
  const maxRequestBodyBytes = policy.maxRequestBodyBytes ?? 1024 * 1024;
  const redirects = policy.maxRedirects ?? 5;

  const once: HttpRequester = async (input, options, taskSignal) => {
    if (
      options.maxRedirects !== undefined &&
      (!Number.isSafeInteger(options.maxRedirects) || options.maxRedirects < 0)
    )
      throw new SdkError('INVALID_HTTP_ARGUMENT');
    const requestRedirects = Math.min(
      redirects,
      options.maxRedirects ?? redirects,
    );
    const signal = taskSignal;
    try {
      if (input.length > 4096) throw new Error('URL_LIMIT');
      let url = new URL(input);
      let method = (options.method ?? 'GET').toUpperCase();
      let body = options.body;
      const headers = normalizeRequestHeaders(options.headers);
      if (body !== undefined) {
        if (['GET', 'HEAD'].includes(method))
          throw new Error('INVALID_HTTP_METHOD');
        const length = Buffer.byteLength(body);
        if (length > maxRequestBodyBytes) throw new Error('HTTP_BODY_LIMIT');
      }
      for (let hop = 0; hop <= requestRedirects; hop++) {
        signal.throwIfAborted();
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.hash
        )
          throw new Error('NETWORK_DENIED');
        const hostname = url.hostname.replace(/^\[|\]$/g, '');
        const allowlist =
          (await dependencies.privateNetworkAllowlist?.()) ?? [];
        const address = await withAbort(
          resolveDestination(
            hostname,
            allowlist,
            dependencies.resolve,
            dependencies.proxy,
          ),
          signal,
        );
        const limit = options.maxBytes
          ? Math.min(
              options.maxBytes,
              options.binary ? maxBinaryBytes : maxTextBytes,
            )
          : options.binary
            ? maxBinaryBytes
            : maxTextBytes;
        const requestHeaders = options.headersForUrl
          ? await withAbort(options.headersForUrl(url, headers), signal)
          : headers;
        const response = await withAbort(
          send(url, address, signal, limit, {
            ...options,
            method,
            body,
            headers: requestHeaders,
            ...(proxyAgents
              ? {
                  agent:
                    url.protocol === 'https:'
                      ? proxyAgents.https
                      : proxyAgents.http,
                }
              : {}),
          }),
          signal,
        );
        if (options.onSetCookies && response.setCookies?.length)
          await withAbort(
            options.onSetCookies(new URL(url), response.setCookies),
            signal,
          );
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers?.location;
          const next = Array.isArray(location) ? location[0] : location;
          if (!next || hop === requestRedirects)
            throw new Error('REDIRECT_LIMIT');
          const nextUrl = new URL(next, url);
          if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) &&
              method !== 'GET' &&
              method !== 'HEAD')
          ) {
            method = 'GET';
            body = undefined;
            delete headers['content-type'];
            delete headers['content-length'];
          }
          if (nextUrl.origin !== url.origin) {
            // Never forward credentials or a secret-bearing body to a
            // different origin on a redirect. The caller's policy is checked
            // again at the new destination on the next loop iteration.
            delete headers.authorization;
            delete headers.cookie;
            delete headers['proxy-authorization'];
            for (const name of options.sensitiveHeaders ?? [])
              delete headers[name.toLowerCase()];
            body = undefined;
            delete headers['content-type'];
            delete headers['content-length'];
          }
          url = nextUrl;
          continue;
        }
        const responseBody = Buffer.isBuffer(response.body)
          ? response.body
          : Buffer.from(response.body);
        if (responseBody.length > limit) throw new Error('HTTP_BODY_LIMIT');
        const responseHeaders = flatHeaders(response.headers);
        const decoded = await decodeContentEncoding(
          responseBody,
          responseHeaders['content-encoding'],
          limit,
        );
        delete responseHeaders['content-encoding'];
        delete responseHeaders['content-length'];
        return {
          status: response.status,
          headers: responseHeaders,
          setCookies: response.setCookies ?? [],
          body: decoded,
          url: url.href,
        };
      }
      throw new Error('REDIRECT_LIMIT');
    } catch (error) {
      // Do not return DNS errors, socket addresses, host paths or response bodies to guest code.
      const code = error instanceof Error ? error.message : '';
      const allowed =
        /^(NETWORK_DENIED|URL_LIMIT|HTTP_BODY_LIMIT|REDIRECT_LIMIT|HTTP_HEADER_LIMIT|INVALID_HTTP_HEADER|INVALID_HTTP_METHOD|PROXY_INVALID|HTTP_STATUS_\d{3})$/;
      const knownFailure =
        allowed.test(code) ||
        code === MEDIA_STORAGE_LOW ||
        code === 'ASSET_UNEXPECTED_CONTENT_TYPE';
      throw new SdkError(
        taskSignal.aborted
          ? 'HTTP_ABORTED'
          : signal.aborted && !knownFailure
            ? 'HTTP_TIMEOUT'
            : knownFailure
              ? code
              : 'HTTP_FAILED',
      );
    }
  };
  // A transport failure (reset/TLS/DNS) is often transient. Retry only
  // idempotent reads, once, with a short jittered pause; timeouts already have
  // the route fallback, and POST/PUT/PATCH/DELETE must never be replayed
  // implicitly. The caller's task signal still cancels the pause.
  return async (input, options, taskSignal) => {
    const deadline = AbortSignal.timeout(
      options.timeoutMs ?? policy.timeoutMs ?? 20_000,
    );
    const signal = AbortSignal.any([taskSignal, deadline]);
    const method = (options.method ?? 'GET').toUpperCase();
    const attempts = ['GET', 'HEAD'].includes(method) ? 2 : 1;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await once(input, options, signal);
        } catch (error) {
          const code = error instanceof Error ? error.message : '';
          if (
            attempt + 1 >= attempts ||
            signal.aborted ||
            code !== 'HTTP_FAILED'
          )
            throw error;
          await withAbort(
            new Promise<void>((resolve) =>
              setTimeout(resolve, 300 + Math.floor(Math.random() * 300)),
            ),
            signal,
          );
        }
      }
    } catch (error) {
      if (taskSignal.aborted) throw new SdkError('HTTP_ABORTED');
      if (deadline.aborted) throw new SdkError('HTTP_TIMEOUT');
      throw error;
    }
  };
}
