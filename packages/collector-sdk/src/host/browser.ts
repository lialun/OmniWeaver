import { textPrefix } from '@omniweaver/runtime';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { CookieJar } from 'tough-cookie';
import type {
  Browser,
  BrowserContext,
  Page,
  Frame,
  Response as PlaywrightResponse,
  Dialog,
} from 'playwright';
import { resolveDestination, systemLookup, type Address, type DestinationResolver } from './network.ts';
import { createHttpBroker } from './http.ts';
import { htmlQuery } from './html.ts';
import {
  MAX_MEDIA_ASSET_BYTES,
  MEDIA_STORAGE_LOW,
  type AssetStore,
  type StoredAsset,
} from './assets.ts';
import { browserProviderSchema } from '../contracts/index.ts';
import type {
  AssetInfo,
  BrowserNetworkRecord,
  BrowserProvider,
  JsonValue,
} from '../contracts/definitions.ts';
import { SdkError } from './errors.ts';
import { proxyUrlFor, type ProxyConfig } from './proxy.ts';
import {
  createBrowserEgress,
  type BrowserEgressLease,
} from './browser-egress.ts';

const ISOLATED_NETWORK_ARGS = [
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-quic',
];

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MAX_NETWORK_RECORDS = 100;
const MAX_NETWORK_BODY = 256 * 1024;
const MAX_NETWORK_TOTAL = 2 * 1024 * 1024;
const MAX_EVALUATE_CHARS = 1024 * 1024;
const MAX_SELECTOR = 1024;
const BUFFERED_DOWNLOAD_BYTES = 64 * 1024 * 1024;

const urlSchema = z.string().min(1).max(4096);
const selectorSchema = z.string().min(1).max(MAX_SELECTOR);
const timeoutSchema = z.number().int().min(1).max(60_000).optional();
const actionOptions = z.object({ timeoutMs: timeoutSchema }).strict();
const frameOptions = z
  .object({ frameUrlIncludes: z.string().min(1).max(4096).optional() })
  .strict();
const elementOptions = actionOptions.extend(frameOptions.shape);
const openOptions = z
  .object({
    provider: browserProviderSchema.optional(),
    url: urlSchema.optional(),
    waitUntil: z
      .enum(['commit', 'load', 'domcontentloaded', 'networkidle'])
      .optional(),
    timeoutMs: timeoutSchema,
    viewport: z
      .object({
        width: z.number().int().min(1).max(10_000),
        height: z.number().int().min(1).max(10_000),
      })
      .strict()
      .optional(),
    userAgent: z.string().min(1).max(1024).optional(),
    locale: z.string().min(1).max(32).optional(),
    session: z.boolean().optional(),
    capture: z
      .object({
        urlIncludes: z.string().max(4096).optional(),
        includeBody: z.boolean().optional(),
        maxBodyChars: z
          .number()
          .int()
          .min(1024)
          .max(MAX_NETWORK_TOTAL)
          .optional(),
        limit: z.number().int().min(1).max(20).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const waitOptions = z
  .object({
    selector: selectorSchema.optional(),
    urlIncludes: z.string().min(1).max(4096).optional(),
    loadState: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(),
    timeoutMs: timeoutSchema,
    ...frameOptions.shape,
  })
  .strict();
const scrollOptions = z
  .object({
    x: z.number().int().min(-100_000).max(100_000).optional(),
    y: z.number().int().min(-100_000).max(100_000).optional(),
    times: z.number().int().min(1).max(100).optional(),
    delayMs: z.number().int().min(0).max(5000).optional(),
  })
  .strict();
const networkOptions = z
  .object({
    urlIncludes: z.string().max(4096).optional(),
    method: z.string().max(16).optional(),
    status: z.number().int().min(100).max(599).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
const downloadOptions = z
  .object({
    url: urlSchema.optional(),
    selector: selectorSchema.optional(),
    headers: z
      .record(z.string().min(1).max(128), z.string().max(8192))
      .optional(),
    maxBytes: z.number().int().min(1).max(MAX_MEDIA_ASSET_BYTES).optional(),
    timeoutMs: timeoutSchema,
  })
  .strict();
const screenshotOptions = z
  .object({
    fullPage: z.boolean().optional(),
    selector: selectorSchema.optional(),
    clip: z
      .object({
        x: z.number().min(0).max(100_000),
        y: z.number().min(0).max(100_000),
        width: z.number().min(1).max(10_000),
        height: z.number().min(1).max(10_000),
      })
      .strict()
      .optional(),
  })
  .strict();

const cookieSchema = z
  .object({
    name: z.string().max(256),
    value: z.string().max(16 * 1024),
    domain: z.string().min(1).max(512).optional(),
    path: z.string().min(1).max(1024).optional(),
    url: z.string().min(1).max(4096).optional(),
    expires: z.number().finite().optional(),
    httpOnly: z.boolean().optional(),
    secure: z.boolean().optional(),
    sameSite: z
      .enum(['Strict', 'Lax', 'None', 'strict', 'lax', 'none'])
      .optional(),
  })
  .strict()
  .refine((cookie) => Boolean(cookie.name || cookie.value), {
    message: 'cookie needs a name or value',
  })
  .refine((cookie) => Boolean(cookie.url || cookie.domain), {
    message: 'cookie needs url or domain',
  });

type BrowserCookie = Parameters<BrowserContext['addCookies']>[0][number];

function cookieList(value: unknown): BrowserCookie[] {
  const result = z.array(cookieSchema).max(200).safeParse(value);
  if (!result.success) throw new SdkError('BROWSER_SESSION_INVALID');
  return result.data.map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    ...(cookie.domain ? { domain: cookie.domain } : {}),
    ...(cookie.path ? { path: cookie.path } : {}),
    ...(cookie.url ? { url: cookie.url } : {}),
    ...(cookie.expires === undefined ? {} : { expires: cookie.expires }),
    ...(cookie.httpOnly === undefined ? {} : { httpOnly: cookie.httpOnly }),
    ...(cookie.secure === undefined ? {} : { secure: cookie.secure }),
    ...(cookie.sameSite
      ? {
          sameSite: (cookie.sameSite[0].toUpperCase() +
            cookie.sameSite.slice(1).toLowerCase()) as
            'Strict' | 'Lax' | 'None',
        }
      : {}),
  }));
}

/** Only inject cookies that belong to the source entry host (or its parent domain). */
function cookiesForSource(
  cookies: BrowserCookie[],
  sourceUrl: string | undefined,
): BrowserCookie[] {
  if (!sourceUrl) return cookies;
  let host: string;
  try {
    host = new URL(sourceUrl).hostname.toLowerCase();
  } catch {
    throw new SdkError('BROWSER_SESSION_INVALID');
  }
  return cookies.filter((cookie) => {
    let target: string;
    try {
      target = (
        cookie.domain?.replace(/^\./, '') ?? new URL(cookie.url!).hostname
      ).toLowerCase();
    } catch {
      return false;
    }
    return target === host || host.endsWith(`.${target}`);
  });
}

export interface BrowserRuntimeOptions {
  /** Browser-reachable URL of this host's authenticated egress bridge. Required for remote CDP. */
  egressUrl?: string;
  privateNetworkAllowlist?: () => Promise<readonly string[]>;
  /** Connect to an existing CDP endpoint (Obscura, Chrome, etc.). */
  cdpUrl?: string;
  /** Headers for the CDP handshake, e.g. Authorization for Obscura. */
  cdpHeaders?: Record<string, string>;
  /** Default local provider when no external CDP endpoint is configured. */
  provider?: BrowserProvider;
  /** Obscura executable or command name on PATH. */
  executable?: string;
  /** Parent directory for temporary, isolated Obscura profiles. */
  storageDir?: string;
  /** Pass --stealth to Obscura. Requires a stealth build. */
  stealth?: boolean;
  /** Stop an owned browser after this idle time. 0 stops immediately. */
  idleMs?: number;
  /** Print Obscura stdout/stderr for debugging. */
  debug?: boolean;
  headless?: boolean;
  defaultTimeoutMs?: number;
  /** Host resolver used for SSRF checks; defaults to system DNS. */
  resolve?: DestinationResolver;
}
export interface BrowserScopeOptions {
  sourceId?: string;
  /** A source's selected engine takes precedence over guest session options. */
  provider?: BrowserProvider;
  /** Source entry URL; host-managed cookies outside its domain are ignored. */
  sourceUrl?: string;
  /** Require top-level navigation to stay on this origin in a host-authorized task session. */
  navigationOrigin?: string;
  /** Additional origins permitted only for embedded frames in a source-bound task. */
  frameOrigins?: string[];
  assets?: AssetStore;
  defaultTimeoutMs?: number;
  /** Source-level proxy applied to the new browser context. */
  proxy?: ProxyConfig;
  /** Lazily load host-managed cookies for a new browser context. */
  cookies?: () => Promise<unknown>;
}
export interface BrowserScope {
  command(
    action: string,
    sessionId: string | null,
    params: unknown,
    signal: AbortSignal,
  ): Promise<JsonValue>;
  /** Reject new commands and drain admitted preparation and host persistence. */
  close(): Promise<void>;
}
export interface BrowserRuntime {
  createScope(options: BrowserScopeOptions): BrowserScope;
  /** Close every owned scope before disposing shared browser and network state. */
  close(): Promise<void>;
}

interface Session {
  id: string;
  abort: AbortController;
  page: Page;
  context: BrowserContext;
  userAgent: string;
  network: BrowserNetworkRecord[];
  networkBytes: number;
  capturedBodies: number;
  console: Array<{ type: string; text: string; at: number }>;
  dialogs: Map<number, Dialog>;
  dialogCounter: number;
  capture?: {
    urlIncludes?: string;
    includeBody?: boolean;
    maxBodyChars?: number;
    limit?: number;
  };
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new SdkError('INVALID_BROWSER_ARGUMENT');
  return result.data;
}

function genericBrowserError(error: unknown): SdkError {
  if (error instanceof SdkError) return error;
  if (error instanceof Error && error.message === MEDIA_STORAGE_LOW)
    return new SdkError(MEDIA_STORAGE_LOW);
  if (error instanceof Error && error.name === 'TimeoutError')
    return new SdkError('BROWSER_TIMEOUT');
  return new SdkError('BROWSER_OPERATION_FAILED');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createBrowserRuntime(
  options: BrowserRuntimeOptions = {},
): BrowserRuntime {
  const defaultProvider = options.cdpUrl
    ? 'external'
    : (options.provider ?? (options.executable ? 'obscura' : 'chromium'));
  const backends = new Map<
    BrowserProvider | 'external',
    ReturnType<typeof createBrowserBackend>
  >();
  const dedicatedBackends = new Set<ReturnType<typeof createBrowserBackend>>();
  const ownedScopes = new Set<BrowserScope>();
  const egress = createBrowserEgress(options);
  let closed = false;
  let shutdown: Promise<void> | undefined;

  return {
    createScope(scopeOptions) {
      if (closed) throw new SdkError('BROWSER_UNAVAILABLE');
      const scopes = new Map<BrowserProvider | 'external', BrowserScope>();
      const sessions = new Map<string, BrowserScope>();
      const commands = new Set<Promise<JsonValue>>();
      let dedicated: ReturnType<typeof createBrowserBackend> | undefined;
      let closing = false;
      let shutdown: Promise<void> | undefined;
      let network: Promise<BrowserEgressLease> | undefined;
      const connection = () => (network ??= egress.open(scopeOptions.proxy));
      const runCommand: BrowserScope['command'] = async (
        action,
        sessionId,
        params,
        signal,
      ) => {
        if (closing || closed) throw new SdkError('BROWSER_UNAVAILABLE');
        if (signal.aborted) throw new SdkError('BROWSER_CANCELLED');
        if (action !== 'open') {
          if (!sessionId) throw new SdkError('BROWSER_SESSION_NOT_FOUND');
          const scope = sessions.get(sessionId);
          if (!scope) throw new SdkError('BROWSER_SESSION_NOT_FOUND');
          const result = await scope.command(action, sessionId, params, signal);
          if (action === 'close') sessions.delete(sessionId);
          return result;
        }
        const input = parse(openOptions, params);
        const provider =
          scopeOptions.provider ?? input.provider ?? defaultProvider;
        if (provider === 'external' && !options.egressUrl) {
          const host = new URL(options.cdpUrl!).hostname;
          if (
            host !== 'localhost' &&
            host !== '[::1]' &&
            !(isIP(host) === 4 && host.startsWith('127.'))
          )
            throw new SdkError('BROWSER_EGRESS_NOT_CONFIGURED');
        }
        let scope = scopes.get(provider);
        if (!scope) {
          let backend;
          // Obscura 0.2.5 ignores Target.createBrowserContext proxy options.
          // Its process-wide proxy must belong to exactly one source scope.
          if (provider === 'obscura') {
            dedicated = createBrowserBackend(options, provider, connection);
            dedicatedBackends.add(dedicated);
            backend = dedicated;
          } else {
            backend = backends.get(provider);
            if (!backend) {
              backend = createBrowserBackend(options, provider);
              backends.set(provider, backend);
            }
          }
          scope = backend.createScope(scopeOptions, connection);
          scopes.set(provider, scope);
        }
        const result = (await scope.command('open', null, input, signal)) as {
          sessionId: string;
        };
        if (closing || closed || signal.aborted) {
          await scope
            .command(
              'close',
              result.sessionId,
              {},
              new AbortController().signal,
            )
            .catch(() => {});
          throw new SdkError('BROWSER_CANCELLED');
        }
        sessions.set(result.sessionId, scope);
        return result;
      };
      const scope: BrowserScope = {
        command(...args) {
          const pending = runCommand(...args);
          commands.add(pending);
          void pending.then(
            () => commands.delete(pending),
            () => commands.delete(pending),
          );
          return pending;
        },
        close() {
          if (shutdown) return shutdown;
          closing = true;
          shutdown = (async () => {
            await Promise.allSettled(
              [...scopes.values()].map((scope) => scope.close()),
            );
            // Closing contexts cannot settle an already admitted host asset
            // write or cookie read. Drain those commands before their owners.
            await Promise.allSettled([...commands]);
            scopes.clear();
            sessions.clear();
            if (dedicated) {
              await dedicated.close();
              dedicatedBackends.delete(dedicated);
            }
            if (network)
              await network.then(
                (lease) => lease.close(),
                () => {},
              );
            ownedScopes.delete(scope);
          })();
          return shutdown;
        },
      };
      ownedScopes.add(scope);
      return scope;
    },
    close() {
      if (shutdown) return shutdown;
      closed = true;
      shutdown = (async () => {
        await Promise.allSettled(
          [...ownedScopes].map((scope) => scope.close()),
        );
        await Promise.allSettled(
          [...backends.values(), ...dedicatedBackends]
            .map((backend) => backend.close())
            .concat(egress.close()),
        );
        backends.clear();
        dedicatedBackends.clear();
      })();
      return shutdown;
    },
  };
}

function createBrowserBackend(
  options: BrowserRuntimeOptions,
  provider: BrowserProvider | 'external',
  connection?: () => Promise<BrowserEgressLease>,
) {
  const idleMs = options.idleMs ?? 30_000;
  let browserPromise: Promise<Browser> | undefined;
  let stopping: Promise<void> | undefined;
  let owned = false;
  let managed: ChildProcess | undefined;
  let managedStorage: string | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let activeScopes = 0;
  let shuttingDown = false;
  const scopes = new Set<BrowserScope>();

  function clearIdle(): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined;
  }

  function stopOwned(): Promise<void> {
    if (stopping) return stopping;
    const pending = releaseBrowser();
    stopping = pending;
    pending.then(
      () => {
        if (stopping === pending) stopping = undefined;
      },
      () => {
        if (stopping === pending) stopping = undefined;
      },
    );
    return pending;
  }

  async function releaseBrowser(): Promise<void> {
    clearIdle();
    const pending = browserPromise;
    const child = managed;
    const storage = managedStorage;
    browserPromise = undefined;
    owned = false;
    managed = undefined;
    managedStorage = undefined;
    const browser = await pending?.catch(() => undefined);
    if (browser) await browser.close().catch(() => {});
    if (child) {
      child.kill('SIGTERM');
      const exited = new Promise<void>((resolve) =>
        child.once('exit', () => resolve()),
      );
      await Promise.race([exited, sleep(5000)]);
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      await Promise.race([exited, sleep(1000)]);
    }
    if (storage) {
      await rm(storage, { recursive: true, force: true }).catch(() => {});
    }
  }

  function scheduleIdleStop(): void {
    if (shuttingDown || provider === 'external' || !owned) return;
    clearIdle();
    if (activeScopes > 0) return;
    if (idleMs <= 0) {
      void stopOwned();
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      void stopOwned();
    }, idleMs);
    idleTimer.unref();
  }

  function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer();
      server.unref();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        server.close(() => {
          if (port) resolve(port);
          else reject(new SdkError('BROWSER_UNAVAILABLE'));
        });
      });
    });
  }

  async function startObscura(): Promise<Browser> {
    if (!connection) throw new SdkError('BROWSER_UNAVAILABLE');
    const lease = await connection();
    if (shuttingDown) throw new SdkError('BROWSER_CANCELLED');
    const proxy = new URL(lease.server);
    proxy.hostname = '127.0.0.1';
    proxy.username = lease.username;
    proxy.password = lease.password;
    const controlToken = randomUUID();
    const port = await freePort();
    if (options.storageDir)
      await mkdir(options.storageDir, { recursive: true });
    const storageDir = await mkdtemp(
      join(options.storageDir ?? tmpdir(), 'omniweaver-obscura-'),
    );
    managedStorage = storageDir;
    if (shuttingDown) {
      managedStorage = undefined;
      await rm(storageDir, { recursive: true, force: true });
      throw new SdkError('BROWSER_CANCELLED');
    }
    const args = [
      'serve',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--storage-dir',
      storageDir,
    ];
    if (options.stealth) args.push('--stealth');
    const child = spawn(options.executable ?? 'obscura', args, {
      stdio: options.debug
        ? ['ignore', 'inherit', 'inherit']
        : ['ignore', 'ignore', 'ignore'],
      env: {
        ...process.env,
        OBSCURA_PROXY: proxy.href,
        OBSCURA_CDP_TOKEN: controlToken,
        // All transport is chained through the host's checked connector.
        // Let its allowlist decide private destinations, rather than a second
        // incompatible all-or-nothing rule inside Obscura.
        OBSCURA_ALLOW_PRIVATE_NETWORK: '1',
      },
    });
    managed = child;
    child.once('error', () => {
      if (managed === child) managed = undefined;
    });
    child.once('exit', () => {
      if (managed === child) {
        managed = undefined;
        browserPromise = undefined;
        owned = false;
        if (managedStorage) {
          const path = managedStorage;
          managedStorage = undefined;
          void rm(path, { recursive: true, force: true }).catch(() => {});
        }
      }
    });
    try {
      const { chromium } = await import('playwright');
      const endpoint = `ws://127.0.0.1:${port}`;
      const deadline = Date.now() + 15_000;
      let lastError: unknown;
      while (Date.now() < deadline) {
        if (managed !== child) break;
        try {
          return await chromium.connectOverCDP(endpoint, {
            timeout: 1000,
            headers: { authorization: `Bearer ${controlToken}` },
          });
        } catch (error) {
          lastError = error;
          await sleep(150);
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new SdkError('BROWSER_UNAVAILABLE');
    } catch {
      if (managed === child) {
        managed = undefined;
        child.kill('SIGTERM');
      }
      throw new SdkError('BROWSER_UNAVAILABLE');
    }
  }

  async function getBrowser(): Promise<Browser> {
    if (stopping) await stopping;
    if (shuttingDown) throw new SdkError('BROWSER_CANCELLED');
    clearIdle();
    if (browserPromise) return browserPromise;
    browserPromise = (async () => {
      try {
        const { chromium } = await import('playwright');
        if (provider === 'external') {
          owned = false;
          const browser = await chromium.connectOverCDP(options.cdpUrl!, {
            headers: options.cdpHeaders,
          });
          try {
            const control = await browser.newBrowserCDPSession();
            try {
              const { arguments: args } = await control.send(
                'Browser.getBrowserCommandLine',
              );
              const rtc = args.filter((arg) =>
                arg.startsWith('--force-webrtc-ip-handling-policy='),
              );
              if (
                rtc.at(-1) !== ISOLATED_NETWORK_ARGS[0] ||
                !args.includes('--disable-quic') ||
                args.includes('--enable-quic')
              )
                throw new SdkError('BROWSER_EGRESS_UNSUPPORTED');
            } finally {
              await control.detach().catch(() => {});
            }
          } catch {
            await browser.close().catch(() => {});
            throw new SdkError('BROWSER_EGRESS_UNSUPPORTED');
          }
          return browser;
        }
        owned = true;
        if (provider === 'obscura') return await startObscura();
        return await chromium.launch({
          ...(provider === 'chrome' ? { channel: 'chrome' } : {}),
          headless: options.headless ?? true,
          args: [
            '--disable-blink-features=AutomationControlled',
            ...ISOLATED_NETWORK_ARGS,
          ],
        });
      } catch (error) {
        browserPromise = undefined;
        if (error instanceof SdkError) throw error;
        throw new SdkError('BROWSER_UNAVAILABLE');
      }
    })();
    const pending = browserPromise;
    const browser = await pending;
    browser.once('disconnected', () => {
      if (browserPromise === pending) void stopOwned().catch(() => {});
    });
    if (!browser.isConnected()) {
      if (browserPromise === pending) await stopOwned();
      throw new SdkError('BROWSER_UNAVAILABLE');
    }
    return browser;
  }

  async function downloadAsset(
    current: Session,
    target: string,
    headers: Record<string, string> | undefined,
    maxBytes: number | undefined,
    timeoutMs: number,
    scopeOptions: BrowserScopeOptions,
    signal: AbortSignal,
  ): Promise<AssetInfo> {
    const store = scopeOptions.assets;
    if (!store) throw new SdkError('ASSETS_UNAVAILABLE');
    const limit = maxBytes ?? BUFFERED_DOWNLOAD_BYTES;
    const streaming = limit > BUFFERED_DOWNLOAD_BYTES;
    if (streaming && !store.saveStream)
      throw new SdkError('ASSETS_UNAVAILABLE');
    const proxy = proxyUrlFor(scopeOptions.proxy);
    const request = createHttpBroker(
      { maxBinaryBytes: MAX_MEDIA_ASSET_BYTES },
      {
        privateNetworkAllowlist: options.privateNetworkAllowlist,
        resolve: options.resolve,
        proxy,
      },
    );
    let stored: StoredAsset | undefined;
    try {
      const response = await request(
        target.split('#', 1)[0],
        {
          binary: true,
          maxBytes: limit,
          timeoutMs,
          headers: { 'user-agent': current.userAgent, ...headers },
          async headersForUrl(destination, requestHeaders) {
            if (requestHeaders.cookie) return requestHeaders;
            const cookies = await current.context.cookies(destination.href);
            return cookies.length
              ? {
                  ...requestHeaders,
                  cookie: cookies
                    .map(({ name, value }) => name + '=' + value)
                    .join('; '),
                }
              : requestHeaders;
          },
          async onSetCookies(url, values) {
            // RFC domain/default-path/expiry handling belongs to the cookie parser.
            // Apply at each actual response URL before the next hop reads the context.
            const jar = new CookieJar();
            for (const value of values) {
              const cookie = await jar.setCookie(value, url.href, {
                ignoreError: true,
              });
              if (!cookie) continue;
              const expires = cookie.expiryTime();
              const sameSite =
                cookie.sameSite === 'strict'
                  ? 'Strict'
                  : cookie.sameSite === 'none'
                    ? 'None'
                    : 'Lax';
              await current.context.addCookies([
                {
                  name: cookie.key,
                  value: cookie.value,
                  domain: cookie.hostOnly ? url.hostname : '.' + cookie.domain,
                  path: cookie.path ?? '/',
                  expires:
                    expires !== undefined && Number.isFinite(expires)
                      ? Math.max(0, expires / 1000)
                      : -1,
                  httpOnly: cookie.httpOnly,
                  secure: cookie.secure,
                  sameSite,
                },
              ]);
            }
          },
          ...(streaming
            ? {
                async consume({ url, headers: responseHeaders, body }) {
                  try {
                    stored = await store.saveStream!({
                      body,
                      maxBytes: limit,
                      sourceId: scopeOptions.sourceId,
                      sourceUrl: url.href,
                      contentType:
                        responseHeaders['content-type'] ??
                        'application/octet-stream',
                    });
                  } catch (error) {
                    if (
                      error instanceof Error &&
                      error.message === 'ASSET_TOO_LARGE'
                    )
                      throw new Error('HTTP_BODY_LIMIT');
                    throw error;
                  }
                },
              }
            : {}),
        },
        signal,
      );
      if (response.status < 200 || response.status >= 300)
        throw new SdkError('BROWSER_OPERATION_FAILED');
      if (!streaming) {
        stored = await store.save({
          bytes: response.body,
          sourceId: scopeOptions.sourceId,
          sourceUrl: response.url,
          contentType:
            response.headers['content-type'] ?? 'application/octet-stream',
        });
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code === 'HTTP_BODY_LIMIT')
        throw new SdkError('BROWSER_RESULT_TOO_LARGE');
      if (code === 'NETWORK_DENIED') throw new SdkError(code);
      if (code === 'HTTP_TIMEOUT') throw new SdkError('BROWSER_TIMEOUT');
      if (code === 'HTTP_ABORTED') throw new SdkError('BROWSER_CANCELLED');
      throw genericBrowserError(error);
    }
    if (!stored) throw new SdkError('BROWSER_OPERATION_FAILED');
    const { assetId, contentType, bytes, sha256 } = stored;
    return { assetId, contentType, bytes, sha256 };
  }

  return {
    createScope(
      scopeOptions: BrowserScopeOptions,
      connection: () => Promise<BrowserEgressLease>,
    ) {
      // A direct session and a proxied session must never share DNS answers.
      const proxyUrl = proxyUrlFor(scopeOptions.proxy);
      const resolveCache = new Map<string, { at: number; addresses: Address[] }>();
      async function resolvePublic(hostname: string): Promise<void> {
        const allowlist = (await options.privateNetworkAllowlist?.()) ?? [];
        const cached = resolveCache.get(hostname);
        try {
          let fresh: Address[] | undefined;
          await resolveDestination(hostname, allowlist, async (name) => {
            if (cached && Date.now() - cached.at < 60_000) return cached.addresses;
            fresh = await (options.resolve ?? systemLookup)(name, proxyUrl);
            return fresh;
          });
          if (fresh) resolveCache.set(hostname, { at: Date.now(), addresses: fresh });
        } catch {
          throw new SdkError('NETWORK_DENIED');
        }
      }

      async function assertAllowed(raw: string): Promise<URL> {
        let url: URL;
        try {
          url = new URL(raw);
        } catch {
          throw new SdkError('INVALID_BROWSER_ARGUMENT');
        }
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password
        )
          throw new SdkError('NETWORK_DENIED');
        await resolvePublic(url.hostname.replace(/^\[|\]$/g, ''));
        return url;
      }

      const sessions = new Map<string, Session>();
      const openingContexts = new Set<BrowserContext>();
      const defaultTimeout =
        scopeOptions.defaultTimeoutMs ?? options.defaultTimeoutMs ?? 15_000;
      let closing = false;
      activeScopes++;

      function session(id: string | null): Session {
        const found = id ? sessions.get(id) : undefined;
        if (!found) throw new SdkError('BROWSER_SESSION_NOT_FOUND');
        return found;
      }

      async function open(
        params: unknown,
        signal: AbortSignal,
        createdContext: (context: BrowserContext) => void,
      ): Promise<JsonValue> {
        if (signal.aborted) throw new SdkError('BROWSER_CANCELLED');
        const input = parse(openOptions, params);
        if (input.url) await assertAllowed(input.url);
        const cookies =
          input.session === false || !scopeOptions.cookies
            ? undefined
            : cookiesForSource(
                cookieList(await scopeOptions.cookies()),
                scopeOptions.sourceUrl,
              );
        if (closing || signal.aborted) throw new SdkError('BROWSER_CANCELLED');
        const browser = await getBrowser();
        if (closing || signal.aborted) throw new SdkError('BROWSER_CANCELLED');
        let context: BrowserContext;
        try {
          const proxy = await connection();
          if (closing || signal.aborted)
            throw new SdkError('BROWSER_CANCELLED');
          const created = await browser.newContext({
            viewport: input.viewport ?? { width: 1280, height: 800 },
            serviceWorkers: 'block',
            // Playwright's default UA advertises HeadlessChrome, which many
            // sites block outright. Use a normal desktop Chrome UA unless the
            // caller asked for a specific one.
            userAgent: input.userAgent ?? DEFAULT_USER_AGENT,
            locale: input.locale,
            proxy: {
              server: proxy.server,
              username: proxy.username,
              password: proxy.password,
            },
          });
          createdContext(created);
          openingContexts.add(created);
          created.once('close', () => openingContexts.delete(created));
          try {
            if (closing || signal.aborted)
              throw new SdkError('BROWSER_CANCELLED');
            // Chromium cannot answer a proxy-auth challenge on its first
            // WebSocket. Authenticate this context with an empty host-only
            // response, then discard the temporary page and its history.
            const probe = await created.newPage();
            try {
              const response = await probe.goto(proxy.probeUrl, {
                // The host-only empty document must finish loading before its
                // target is closed. Chromium can acknowledge closing a merely
                // committed target yet retain it until context cancellation.
                waitUntil: 'load',
                timeout: defaultTimeout,
              });
              if (
                !response ||
                response.status() !== 200 ||
                (await response.headerValue('x-omniweaver-egress')) !==
                  proxy.username
              )
                throw new SdkError('BROWSER_EGRESS_UNSUPPORTED');
            } finally {
              await probe.close().catch(() => {});
            }
            context = created;
          } catch (error) {
            await created.close().catch(() => {});
            throw error;
          }
        } catch {
          throw new SdkError(
            closing ? 'BROWSER_CANCELLED' : 'BROWSER_UNAVAILABLE',
          );
        }
        if (cookies?.length) {
          try {
            await context.addCookies(cookies);
          } catch {
            await context.close().catch(() => {});
            throw new SdkError('BROWSER_SESSION_INVALID');
          }
        }
        const page = await context.newPage().catch(async (error) => {
          await context.close().catch(() => {});
          if (!browser.isConnected())
            throw new SdkError('BROWSER_SESSION_LOST');
          throw genericBrowserError(error);
        });
        if (closing) {
          await context.close().catch(() => {});
          throw new SdkError('BROWSER_CANCELLED');
        }
        page.setDefaultTimeout(input.timeoutMs ?? defaultTimeout);
        const id = randomUUID();
        const current: Session = {
          id,
          abort: new AbortController(),
          page,
          context,
          userAgent: input.userAgent ?? DEFAULT_USER_AGENT,
          network: [],
          networkBytes: 0,
          capturedBodies: 0,
          console: [],
          dialogs: new Map(),
          dialogCounter: 0,
          capture: input.capture,
        };
        const routePageRequest = async (route: import('playwright').Route) => {
          const requestUrl = route.request().url();
          try {
            const parsed = new URL(requestUrl);
            if (
              scopeOptions.navigationOrigin &&
              route.request().isNavigationRequest() &&
              parsed.origin !== scopeOptions.navigationOrigin &&
              (route.request().frame() === page.mainFrame() ||
                !scopeOptions.frameOrigins?.includes(parsed.origin))
            )
              throw new SdkError('NETWORK_DENIED');
            if (['data:', 'blob:', 'about:'].includes(parsed.protocol)) {
              await route.continue();
              return;
            }
            await assertAllowed(requestUrl);
            await route.continue();
          } catch {
            await route.abort('blockedbyclient').catch(() => {});
          }
        };
        // Apply policy at the context: a popup's initial request and worker
        // requests do not pass through the original page's route handler.
        await context.route('**/*', routePageRequest);
        await context.routeWebSocket('**/*', async (route) => {
          try {
            const url = new URL(route.url());
            if (!['ws:', 'wss:'].includes(url.protocol))
              throw new SdkError('NETWORK_DENIED');
            url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
            await assertAllowed(url.href);
            if (closing || current.abort.signal.aborted)
              throw new SdkError('BROWSER_CANCELLED');
            route.connectToServer();
          } catch {
            await route.close().catch(() => {});
          }
        });
        if (scopeOptions.navigationOrigin) {
          page.on('framenavigated', (frame) => {
            if (
              frame === page.mainFrame() &&
              new URL(frame.url()).origin !== scopeOptions.navigationOrigin
            )
              void closeSession(current).catch(() => {});
          });
          context.on('page', (popup) => {
            if (popup !== page) void popup.close().catch(() => {});
          });
        }
        page.on('response', (response) => {
          void captureResponse(current, response);
        });
        page.on('console', (message) => {
          if (current.console.length >= 200) return;
          current.console.push({
            type: message.type(),
            text: textPrefix(message.text(), 2000),
            at: Date.now(),
          });
        });
        page.on('pageerror', (error) => {
          if (current.console.length >= 200) return;
          current.console.push({
            type: 'pageerror',
            text: textPrefix(String(error.message), 2000),
            at: Date.now(),
          });
        });
        page.on('dialog', (dialog) => {
          const id = ++current.dialogCounter;
          current.dialogs.set(id, dialog);
        });
        sessions.set(id, current);
        openingContexts.delete(context);
        if (input.url) {
          try {
            await page.goto(input.url, {
              waitUntil: input.waitUntil ?? 'domcontentloaded',
              timeout: input.timeoutMs ?? defaultTimeout,
            });
          } catch (error) {
            await closeSession(current);
            throw genericBrowserError(error);
          }
        }
        return { sessionId: id };
      }

      async function captureResponse(
        current: Session,
        response: PlaywrightResponse,
      ): Promise<void> {
        const url = response.url();
        const captureUrl = current.capture?.includeBody
          ? current.capture.urlIncludes
          : undefined;
        const selected = Boolean(captureUrl && url.includes(captureUrl));
        if (current.network.length >= MAX_NETWORK_RECORDS && !selected) return;
        const headers = (await response
          .allHeaders()
          .catch(() => ({}))) as Record<string, string>;
        const contentType = headers['content-type'] ?? '';
        const record: BrowserNetworkRecord = {
          url,
          method: response.request().method(),
          status: response.status(),
          contentType,
          at: Date.now(),
        };
        if (
          record.status < 300 &&
          current.capture?.includeBody &&
          (!current.capture.urlIncludes ||
            record.url.includes(current.capture.urlIncludes)) &&
          current.capturedBodies < (current.capture.limit ?? 20) &&
          /(?:json|text|xml|javascript)/i.test(contentType)
        ) {
          try {
            const body = await response.text();
            if (
              body.length <=
                (captureUrl
                  ? (current.capture.maxBodyChars ?? MAX_NETWORK_BODY)
                  : MAX_NETWORK_BODY) &&
              current.networkBytes + body.length <= MAX_NETWORK_TOTAL &&
              current.capturedBodies < (current.capture.limit ?? 20)
            ) {
              record.body = body;
              current.networkBytes += body.length;
              current.capturedBodies++;
            }
          } catch {
            // Response body may be unavailable after redirects or disposal.
          }
        }
        if (current.network.length >= MAX_NETWORK_RECORDS) {
          if (!captureUrl || !selected) return;
          const otherResponse = current.network.findIndex(
            (entry) => !entry.url.includes(captureUrl),
          );
          if (otherResponse < 0) return;
          current.network.splice(otherResponse, 1);
        }
        current.network.push(record);
      }

      async function closeSession(current: Session): Promise<void> {
        sessions.delete(current.id);
        current.abort.abort();
        await current.context.close().catch(() => {});
      }

      function sessionLost(current: Session): boolean {
        return (
          current.page.isClosed() ||
          current.context.browser()?.isConnected() === false
        );
      }

      async function goto(
        current: Session,
        params: unknown,
      ): Promise<JsonValue> {
        const input = parse(
          actionOptions.extend({
            url: urlSchema,
            waitUntil: z
              .enum(['commit', 'load', 'domcontentloaded', 'networkidle'])
              .optional(),
          }),
          params,
        );
        await assertAllowed(input.url);
        const response = await current.page.goto(input.url, {
          waitUntil: input.waitUntil ?? 'domcontentloaded',
          timeout: input.timeoutMs ?? defaultTimeout,
        });
        return {
          url: current.page.url(),
          status: response?.status() ?? null,
        };
      }

      async function extract(
        current: Session,
        params: unknown,
      ): Promise<JsonValue> {
        const html = await current.page.content();
        if (Buffer.byteLength(html) > 8 * 1024 * 1024)
          throw new SdkError('BROWSER_RESULT_TOO_LARGE');
        const options = parse(
          z
            .object({
              selector: selectorSchema.optional(),
              limit: z.number().int().min(1).max(1000).optional(),
              fields: z.record(z.string(), z.unknown()),
              baseUrl: urlSchema.optional(),
            })
            .strict(),
          params,
        );
        const rows = htmlQuery(html, {
          ...options,
          baseUrl: options.baseUrl ?? current.page.url(),
        } as Parameters<typeof htmlQuery>[1]);
        return rows as unknown as JsonValue;
      }

      const scope: BrowserScope = {
        async command(action, sessionId, params, signal) {
          if (closing) throw new SdkError('BROWSER_UNAVAILABLE');
          if (signal.aborted) throw new SdkError('BROWSER_CANCELLED');
          let active: Session | undefined;
          let opening: BrowserContext | undefined;
          let cancelling: Promise<void> | undefined;
          let timedOut = false;
          const caller = signal;
          const controller = new AbortController();
          const duration =
            params && typeof params === 'object' && 'timeoutMs' in params
              ? (parse(timeoutSchema, params.timeoutMs) ?? defaultTimeout)
              : defaultTimeout;
          const stop = () => {
            controller.abort();
            cancelling ??= active
              ? closeSession(active)
              : opening
                ? opening.close().catch(() => {})
                : Promise.resolve();
          };
          caller.addEventListener('abort', stop, { once: true });
          const timer = setTimeout(() => {
            timedOut = true;
            stop();
          }, duration);
          timer.unref();
          signal = controller.signal;
          if (caller.aborted) stop();
          try {
            const value = await (async () => {
              if (action === 'open')
                return await open(params, signal, (context) => {
                  opening = context;
                });
              if (action === 'close' && sessionId && !sessions.has(sessionId))
                return null;
              const current = (active = session(sessionId));
              async function frameTarget(
                urlIncludes?: string,
                timeoutMs = 0,
              ): Promise<Page | Frame> {
                if (!urlIncludes) return current.page;
                let frames = current.page
                  .frames()
                  .filter(
                    (frame) =>
                      frame !== current.page.mainFrame() &&
                      frame.url().includes(urlIncludes),
                  );
                if (!frames.length && timeoutMs > 0) {
                  await current.page.waitForEvent('framenavigated', {
                    predicate: (frame) =>
                      frame !== current.page.mainFrame() &&
                      frame.url().includes(urlIncludes),
                    timeout: timeoutMs,
                  });
                  frames = current.page
                    .frames()
                    .filter(
                      (frame) =>
                        frame !== current.page.mainFrame() &&
                        frame.url().includes(urlIncludes),
                    );
                }
                if (!frames.length)
                  throw new SdkError('BROWSER_FRAME_NOT_FOUND');
                if (frames.length !== 1)
                  throw new SdkError('INVALID_BROWSER_ARGUMENT');
                const frame = frames[0];
                if (
                  scopeOptions.navigationOrigin &&
                  new URL(frame.url()).origin !==
                    scopeOptions.navigationOrigin &&
                  !scopeOptions.frameOrigins?.includes(
                    new URL(frame.url()).origin,
                  )
                )
                  throw new SdkError('NETWORK_DENIED');
                return frame;
              }
              switch (action) {
                case 'goto':
                  return await goto(current, params);
                case 'click': {
                  const input = parse(
                    elementOptions.extend({ selector: selectorSchema }),
                    params,
                  );
                  await (
                    await frameTarget(input.frameUrlIncludes)
                  ).click(input.selector, {
                    timeout: input.timeoutMs ?? defaultTimeout,
                  });
                  return null;
                }
                case 'fill': {
                  const input = parse(
                    elementOptions.extend({
                      selector: selectorSchema,
                      value: z.string().max(64 * 1024),
                    }),
                    params,
                  );
                  await (
                    await frameTarget(input.frameUrlIncludes)
                  ).fill(input.selector, input.value, {
                    timeout: input.timeoutMs ?? defaultTimeout,
                  });
                  return null;
                }
                case 'press': {
                  const input = parse(
                    z.object({ key: z.string().max(64) }),
                    params,
                  );
                  await current.page.keyboard.press(input.key);
                  return null;
                }
                case 'scroll': {
                  const input = parse(scrollOptions, params ?? {});
                  const times = input.times ?? 1;
                  for (let i = 0; i < times; i++) {
                    await current.page.evaluate(
                      `window.scrollBy(${input.x ?? 0}, ${input.y ?? 800})`,
                    );
                    if (i + 1 < times) await sleep(input.delayMs ?? 150);
                  }
                  return null;
                }
                case 'waitFor': {
                  const input = parse(waitOptions, params);
                  const timeout = input.timeoutMs ?? defaultTimeout;
                  const checks = [
                    input.selector,
                    input.urlIncludes,
                    input.loadState,
                  ].filter(Boolean).length;
                  if (checks !== 1)
                    throw new SdkError('INVALID_BROWSER_ARGUMENT');
                  const target = await frameTarget(
                    input.frameUrlIncludes,
                    timeout,
                  );
                  if (input.selector)
                    await target.waitForSelector(input.selector, {
                      timeout,
                    });
                  if (input.urlIncludes)
                    await target.waitForURL(
                      (url) => url.href.includes(input.urlIncludes!),
                      { timeout },
                    );
                  if (input.loadState)
                    await target.waitForLoadState(input.loadState, {
                      timeout,
                    });
                  return null;
                }
                case 'extract':
                  return await extract(current, params);
                case 'evaluate': {
                  const input = parse(
                    z.object({
                      expression: z
                        .string()
                        .min(1)
                        .max(64 * 1024),
                    }),
                    params,
                  );
                  const result = await current.page.evaluate(input.expression);
                  const json = JSON.stringify(result);
                  if (json === undefined)
                    throw new SdkError('BROWSER_RESULT_TOO_LARGE');
                  if (json.length > MAX_EVALUATE_CHARS)
                    throw new SdkError('BROWSER_RESULT_TOO_LARGE');
                  return JSON.parse(json) as JsonValue;
                }
                case 'evaluateWithInput': {
                  const input = parse(
                    z
                      .object({
                        expression: z
                          .string()
                          .min(1)
                          .max(64 * 1024),
                        input: z.unknown(),
                      })
                      .strict(),
                    params,
                  );
                  // Playwright does not invoke function source supplied as a string.
                  // Evaluate the call in the page, preserving input as JSON data.
                  const argument = JSON.stringify(input.input);
                  const result = await current.page.evaluate(
                    `(\n${input.expression}\n)(${argument === undefined ? 'undefined' : `JSON.parse(${JSON.stringify(argument)})`})`,
                  );
                  const json = JSON.stringify(result);
                  if (json === undefined)
                    throw new SdkError('BROWSER_RESULT_TOO_LARGE');
                  if (json.length > MAX_EVALUATE_CHARS)
                    throw new SdkError('BROWSER_RESULT_TOO_LARGE');
                  return JSON.parse(json) as JsonValue;
                }
                case 'cookies': {
                  return (await current.context.cookies()) as unknown as JsonValue;
                }
                case 'network': {
                  const input = parse(networkOptions, params ?? {});
                  const limit = input.limit ?? 50;
                  return current.network
                    .filter(
                      (record) =>
                        (!input.urlIncludes ||
                          record.url.includes(input.urlIncludes)) &&
                        (!input.method || record.method === input.method) &&
                        (input.status === undefined ||
                          record.status === input.status),
                    )
                    .slice(-limit)
                    .map((record) => ({ ...record })) as unknown as JsonValue;
                }
                case 'download': {
                  const input = parse(downloadOptions, params);
                  if (Boolean(input.url) === Boolean(input.selector))
                    throw new SdkError('INVALID_BROWSER_ARGUMENT');
                  if (!scopeOptions.assets)
                    throw new SdkError('ASSETS_UNAVAILABLE');
                  let target = input.url;
                  if (input.selector) {
                    const href = await current.page
                      .locator(input.selector)
                      .first()
                      .getAttribute('href');
                    if (!href) throw new SdkError('BROWSER_OPERATION_FAILED');
                    target = new URL(href, current.page.url()).href;
                  }
                  const asset = await downloadAsset(
                    current,
                    target!,
                    input.headers,
                    input.maxBytes,
                    input.timeoutMs ?? defaultTimeout,
                    scopeOptions,
                    AbortSignal.any([signal, current.abort.signal]),
                  );
                  return asset as unknown as JsonValue;
                }
                case 'goBack': {
                  await current.page.goBack({
                    waitUntil: 'domcontentloaded',
                    timeout: defaultTimeout,
                  });
                  return null;
                }
                case 'selectOption': {
                  const input = parse(
                    z
                      .object({
                        selector: selectorSchema,
                        value: z.string().max(64 * 1024),
                      })
                      .strict(),
                    params,
                  );
                  await current.page.selectOption(input.selector, input.value, {
                    timeout: defaultTimeout,
                  });
                  return null;
                }
                case 'frameEvaluate': {
                  const input = parse(
                    z
                      .object({
                        urlIncludes: z.string().min(1).max(4096),
                        expression: z
                          .string()
                          .min(1)
                          .max(64 * 1024),
                        input: z.unknown().optional(),
                      })
                      .strict(),
                    params,
                  );
                  const frame = await frameTarget(input.urlIncludes);
                  const result = await frame.evaluate(
                    input.expression,
                    input.input ?? null,
                  );
                  const json = JSON.stringify(result);
                  if (json === undefined || json.length > MAX_EVALUATE_CHARS)
                    throw new SdkError('BROWSER_RESULT_TOO_LARGE');
                  return JSON.parse(json) as JsonValue;
                }
                case 'console': {
                  return current.console.slice(-100) as unknown as JsonValue;
                }
                case 'dialog': {
                  const input = parse(
                    z
                      .object({
                        id: z.number().int().min(1).optional(),
                        accept: z.boolean(),
                        promptText: z
                          .string()
                          .max(64 * 1024)
                          .optional(),
                      })
                      .strict(),
                    params,
                  );
                  const id = input.id ?? [...current.dialogs.keys()].at(-1);
                  if (id === undefined)
                    throw new SdkError('BROWSER_DIALOG_NOT_FOUND');
                  const dialog = current.dialogs.get(id);
                  if (!dialog) throw new SdkError('BROWSER_DIALOG_NOT_FOUND');
                  if (input.accept) await dialog.accept(input.promptText);
                  else await dialog.dismiss();
                  current.dialogs.delete(id);
                  return null;
                }
                case 'tabs': {
                  return [
                    {
                      url: current.page.url(),
                      title: await current.page.title(),
                    },
                  ] as unknown as JsonValue;
                }
                case 'screenshot': {
                  const input = parse(screenshotOptions, params ?? {});
                  if (!scopeOptions.assets)
                    throw new SdkError('ASSETS_UNAVAILABLE');
                  const bytes = input.selector
                    ? await current.page
                        .locator(input.selector)
                        .first()
                        .screenshot()
                    : await current.page.screenshot({
                        fullPage: input.fullPage ?? false,
                        ...(input.clip ? { clip: input.clip } : {}),
                      });
                  const saved = await scopeOptions.assets.save({
                    bytes,
                    contentType: 'image/png',
                    sourceId: scopeOptions.sourceId,
                    sourceUrl: current.page.url(),
                  });
                  return {
                    assetId: saved.assetId,
                    contentType: saved.contentType,
                    bytes: saved.bytes,
                    sha256: saved.sha256,
                  } as unknown as JsonValue;
                }
                case 'close':
                  await closeSession(current);
                  return null;
                default:
                  throw new SdkError('INVALID_BROWSER_ARGUMENT');
              }
            })();
            if (timedOut) throw new SdkError('BROWSER_TIMEOUT');
            if (signal.aborted || closing)
              throw new SdkError('BROWSER_CANCELLED');
            return value;
          } catch (error) {
            if (timedOut) throw new SdkError('BROWSER_TIMEOUT');
            if (signal.aborted || closing)
              throw new SdkError('BROWSER_CANCELLED');
            if (!(error instanceof SdkError) && active && sessionLost(active)) {
              await closeSession(active);
              throw new SdkError('BROWSER_SESSION_LOST');
            }
            throw genericBrowserError(error);
          } finally {
            clearTimeout(timer);
            caller.removeEventListener('abort', stop);
            await cancelling;
          }
        },
        async close() {
          if (closing) return;
          closing = true;
          await Promise.allSettled(
            [...sessions.values()]
              .map((current) => closeSession(current))
              .concat([...openingContexts].map((context) => context.close())),
          );
          scopes.delete(scope);
          activeScopes = Math.max(0, activeScopes - 1);
          scheduleIdleStop();
        },
      };
      scopes.add(scope);
      return scope;
    },
    async close() {
      shuttingDown = true;
      clearIdle();
      await Promise.allSettled([...scopes].map((scope) => scope.close()));
      scopes.clear();
      activeScopes = 0;
      await stopOwned();
    },
  };
}
