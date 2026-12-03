import { randomUUID } from 'node:crypto';
import type { BrowserProvider } from '@omniweaver/collector-sdk/contracts';
import type {
  BrowserRuntime,
  BrowserScope,
} from '@omniweaver/collector-sdk/host';
import type { AssetStore } from '@omniweaver/collector-sdk/host';
import { SdkError } from '@omniweaver/collector-sdk/host';
import { parseProxyUrl } from '@omniweaver/collector-sdk/host';
import type { CollectorEngine } from '@omniweaver/collector-engine';
import type { SecretStore } from '../persistence/secrets.ts';
import {
  CollectionError,
  toCollectionError,
} from '@omniweaver/collector-engine';

interface BrowserSession {
  id: string;
  scope: BrowserScope;
  browserId: string;
  ownerClientId: string;
  sourceId?: string;
  navigationOrigin?: string;
  createdAt: number;
  lastUsedAt: number;
  url: string;
  busy: boolean;
  signal?: AbortSignal;
}

export interface PlatformBrowserService {
  readonly available: boolean;
  open(
    input: {
      sourceId?: string;
      url?: string;
      useProxy?: boolean;
      provider?: BrowserProvider;
      frameOrigins?: string[];
      viewport?: { width: number; height: number };
    },
    clientId: string,
    signal?: AbortSignal,
  ): Promise<{
    sessionId: string;
    expiresAt: string;
    url: string;
    title: string;
  }>;
  close(sessionId: string, clientId: string): Promise<{ closed: true }>;
  closeClient(clientId: string): Promise<void>;
  command(
    sessionId: string,
    clientId: string,
    action: string,
    args: Record<string, unknown>,
  ): Promise<unknown>;
}

const IDLE_MS = 5 * 60 * 1000;
const ABSOLUTE_MS = 30 * 60 * 1000;
const scopedActions = new Set([
  'navigate',
  'click',
  'type',
  'pressKey',
  'waitFor',
  'snapshot',
]);

export function createPlatformBrowserService(options: {
  runtime?: BrowserRuntime;
  assets: AssetStore;
  engine: CollectorEngine;
  secrets: SecretStore;
  proxyProvider?: () => Promise<string | undefined>;
}): PlatformBrowserService {
  const sessions = new Map<string, BrowserSession>();
  function count(clientId: string) {
    return [...sessions.values()].filter(
      (item) => item.ownerClientId === clientId,
    ).length;
  }
  function prune() {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (
        now - session.lastUsedAt > IDLE_MS ||
        now - session.createdAt > ABSOLUTE_MS
      ) {
        sessions.delete(id);
        void session.scope.close().catch(() => {});
      }
    }
  }
  function get(sessionId: string, clientId: string) {
    prune();
    const session = sessions.get(sessionId);
    if (!session) throw new CollectionError('BROWSER_SESSION_UNAVAILABLE');
    if (session.ownerClientId !== clientId)
      throw new CollectionError('BROWSER_SESSION_UNAVAILABLE');
    if (Date.now() - session.createdAt > ABSOLUTE_MS) {
      sessions.delete(sessionId);
      void session.scope.close().catch(() => {});
      throw new CollectionError('BROWSER_SESSION_UNAVAILABLE');
    }
    return session;
  }
  return {
    available: Boolean(options.runtime),
    async open(input, clientId, signal) {
      signal?.throwIfAborted();
      if (!options.runtime) throw new CollectionError('BROWSER_UNAVAILABLE');
      prune();
      if (sessions.size >= 6) throw new CollectionError('BROWSER_LIMIT');
      if (count(clientId) >= 3) throw new CollectionError('BROWSER_LIMIT');
      const source = input.sourceId
        ? await options.engine.store.getSource(input.sourceId)
        : undefined;
      if (input.sourceId && !source)
        throw new CollectionError('SOURCE_NOT_FOUND');
      const url = input.url ?? source?.url;
      if (!url) throw new CollectionError('INVALID_ARGUMENT');
      const navigationOrigin =
        source && clientId.startsWith('task:')
          ? new URL(source.url).origin
          : undefined;
      if (navigationOrigin && new URL(url).origin !== navigationOrigin)
        throw new CollectionError('TASK_RESOURCE_DENIED');
      const useProxy = source?.useProxy ?? input.useProxy ?? false;
      const proxyUrl = useProxy ? await options.proxyProvider?.() : undefined;
      if (useProxy && !proxyUrl)
        throw new CollectionError('PROXY_NOT_CONFIGURED');
      const scope = options.runtime.createScope({
        sourceId: source?.id,
        sourceUrl: source?.url ?? url,
        navigationOrigin,
        frameOrigins: input.frameOrigins,
        assets: options.assets,
        proxy: proxyUrl ? parseProxyUrl(proxyUrl) : undefined,
        cookies: source?.id
          ? async () => {
              const raw = await options.secrets.get(
                source.id!,
                'browser_cookies',
              );
              if (!raw) return [];
              try {
                return JSON.parse(raw);
              } catch {
                throw new CollectionError('BROWSER_SESSION_INVALID');
              }
            }
          : undefined,
      });
      try {
        const opened = (await scope.command(
          'open',
          null,
          {
            url,
            provider: input.provider ?? source?.browserProvider ?? undefined,
            waitUntil: 'domcontentloaded',
            ...(input.viewport ? { viewport: input.viewport } : {}),
            ...(navigationOrigin
              ? {}
              : { capture: { includeBody: true, limit: 20 } }),
          },
          signal ?? new AbortController().signal,
        )) as { sessionId: string };
        const info = (await scope.command(
          'evaluate',
          opened.sessionId,
          {
            expression: '({url: location.href, title: document.title})',
          },
          signal ?? new AbortController().signal,
        )) as { url?: string; title?: string };
        const id = randomUUID();
        sessions.set(id, {
          id,
          scope,
          browserId: opened.sessionId,
          ownerClientId: clientId,
          sourceId: source?.id,
          navigationOrigin,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          url: info.url ?? url,
          busy: false,
          signal,
        });
        return {
          sessionId: id,
          expiresAt: new Date(Date.now() + ABSOLUTE_MS).toISOString(),
          url: info.url ?? url,
          title: info.title ?? '',
        };
      } catch (error) {
        await scope.close().catch(() => {});
        if (error instanceof SdkError) throw toCollectionError(error);
        throw error;
      }
    },
    async close(sessionId, clientId) {
      const session = get(sessionId, clientId);
      sessions.delete(sessionId);
      await session.scope.close().catch(() => {});
      return { closed: true };
    },
    async closeClient(clientId) {
      for (const [id, session] of sessions) {
        if (session.ownerClientId !== clientId) continue;
        sessions.delete(id);
        await session.scope.close().catch(() => {});
      }
    },
    async command(sessionId, clientId, action, args) {
      const session = get(sessionId, clientId);
      if (
        session.navigationOrigin &&
        (!scopedActions.has(action) ||
          (action === 'navigate' &&
            new URL(String(args.url)).origin !== session.navigationOrigin))
      )
        throw new CollectionError('TASK_RESOURCE_DENIED');
      session.signal?.throwIfAborted();
      const signal = session.signal ?? new AbortController().signal;
      if (session.busy) throw new CollectionError('BROWSER_SESSION_BUSY');
      session.busy = true;
      try {
        let result: unknown;
        switch (action) {
          case 'navigate':
            result = await session.scope.command(
              'goto',
              session.browserId,
              {
                url: args.url,
                waitUntil: args.waitUntil ?? 'domcontentloaded',
                timeoutMs: args.timeoutMs,
              },
              signal,
            );
            break;
          case 'click':
            if (args.method === 'dom') {
              result = await session.scope.command(
                args.frameUrlIncludes ? 'frameEvaluate' : 'evaluate',
                session.browserId,
                {
                  ...(args.frameUrlIncludes
                    ? { urlIncludes: args.frameUrlIncludes }
                    : {}),
                  expression: `(() => {
                  const element = document.querySelector(${JSON.stringify(args.selector)});
                  if (!element) return {clicked:false,reason:'not_found'};
                  if (element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true') return {clicked:false,reason:'disabled'};
                  if (!element.getClientRects().length || element.closest('[hidden],[aria-hidden="true"]') || ['hidden','collapse'].includes(getComputedStyle(element).visibility)) return {clicked:false,reason:'hidden'};
                  if (typeof element.click !== 'function') return {clicked:false,reason:'unsupported'};
                  element.click();
                  return {clicked:true};
                })()`,
                },
                signal,
              );
              break;
            }
            result = await session.scope.command(
              'click',
              session.browserId,
              {
                selector: args.selector,
                ...(args.frameUrlIncludes
                  ? { frameUrlIncludes: args.frameUrlIncludes }
                  : {}),
              },
              signal,
            );
            break;
          case 'type':
            result = await session.scope.command(
              'fill',
              session.browserId,
              {
                selector: args.selector,
                value: args.text,
                ...(args.frameUrlIncludes
                  ? { frameUrlIncludes: args.frameUrlIncludes }
                  : {}),
              },
              signal,
            );
            break;
          case 'pressKey':
            result = await session.scope.command(
              'press',
              session.browserId,
              { key: args.key },
              signal,
            );
            break;
          case 'waitFor':
            if (args.text) {
              result = await session.scope.command(
                'waitFor',
                session.browserId,
                {
                  selector: String(args.text),
                  ...(args.frameUrlIncludes
                    ? { frameUrlIncludes: args.frameUrlIncludes }
                    : {}),
                },
                signal,
              );
            } else {
              await new Promise((resolve) =>
                setTimeout(resolve, Number(args.timeMs ?? 1000)),
              );
              result = null;
            }
            break;
          case 'snapshot':
            result = await session.scope.command(
              args.frameUrlIncludes ? 'frameEvaluate' : 'evaluate',
              session.browserId,
              {
                ...(args.frameUrlIncludes
                  ? { urlIncludes: args.frameUrlIncludes }
                  : {}),
                expression: `(() => {
                  const root = ${args.selector ? `document.querySelector(${JSON.stringify(args.selector)})` : 'document.body'};
                  const text = root?.innerText ?? '';
                  const offset = ${JSON.stringify(args.offset ?? 0)};
                  const limit = ${JSON.stringify(args.limit ?? 20_000)};
                  return {
                  url: ${args.frameUrlIncludes && session.navigationOrigin ? 'location.origin + location.pathname' : 'location.href'},
                  title: document.title,
                  text: text.slice(offset, offset + limit),
                  found: Boolean(root),
                  offset,
                  totalCharacters: text.length,
                  nextOffset: offset + limit < text.length ? offset + limit : null,
                  buttons: Array.from(root?.querySelectorAll?.('button,[role="button"]') ?? []).filter((element) => element.getClientRects().length).slice(0, 30).map((element) => ({
                    label: (element.innerText || element.getAttribute('aria-label') || '').trim().slice(0,120),
                    disabled: element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true'
                  })),
                  links: ${
                    session.navigationOrigin
                      ? '[]'
                      : `Array.from(document.querySelectorAll('a[href]')).flatMap((a) => {
                    const href = a.getAttribute('href');
                    if (!href) return [];
                    try {
                      return [{
                        text: (a.textContent || '').trim().slice(0, 120),
                        href: new URL(href, document.baseURI || location.href).href
                      }];
                    } catch { return []; }
                  }).slice(0, 200)`
                  }
                };
                })()`,
              },
              signal,
            );
            break;
          case 'navigateBack':
            result = await session.scope.command(
              'goBack',
              session.browserId,
              {},
              signal,
            );
            break;
          case 'selectOption':
            result = await session.scope.command(
              'selectOption',
              session.browserId,
              { selector: args.selector, value: args.value },
              signal,
            );
            break;
          case 'tabs':
            result = await session.scope.command(
              'tabs',
              session.browserId,
              {},
              signal,
            );
            break;
          case 'console':
            result = await session.scope.command(
              'console',
              session.browserId,
              {},
              signal,
            );
            break;
          case 'dialog':
            result = await session.scope.command(
              'dialog',
              session.browserId,
              {
                ...(args.dialogId ? { id: args.dialogId } : {}),
                accept: Boolean(args.accept),
                ...(args.promptText ? { promptText: args.promptText } : {}),
              },
              signal,
            );
            break;
          case 'find':
            result = await session.scope.command(
              'evaluate',
              session.browserId,
              {
                expression: `((needle) => {
                  const text = document.body?.innerText || '';
                  const index = text.toLowerCase().indexOf(String(needle).toLowerCase());
                  if (index < 0) return { found: false, matches: [] };
                  return {
                    found: true,
                    matches: [text.slice(Math.max(0, index - 200), index + 800)]
                  };
                })(${JSON.stringify(args.text)})`,
              },
              signal,
            );
            break;
          case 'screenshot':
            result = await session.scope.command(
              'screenshot',
              session.browserId,
              {
                ...(args.selector ? { selector: args.selector } : {}),
                ...(args.fullPage ? { fullPage: true } : {}),
              },
              signal,
            );
            break;
          case 'evaluate':
            result = await session.scope.command(
              args.frameUrlIncludes ? 'frameEvaluate' : 'evaluate',
              session.browserId,
              {
                expression: args.expression,
                ...(args.frameUrlIncludes
                  ? { urlIncludes: args.frameUrlIncludes }
                  : {}),
              },
              signal,
            );
            break;
          case 'network':
            result = await session.scope.command(
              'network',
              session.browserId,
              args,
              signal,
            );
            break;
          default:
            throw new CollectionError('BROWSER_UNSUPPORTED');
        }
        const info = (await session.scope.command(
          'evaluate',
          session.browserId,
          {
            expression: '({url: location.href, title: document.title})',
          },
          signal,
        )) as { url?: string; title?: string };
        session.url = info.url ?? session.url;
        session.lastUsedAt = Date.now();
        if (
          action === 'screenshot' &&
          result &&
          typeof result === 'object' &&
          'assetId' in result
        )
          return {
            ...(result as Record<string, unknown>),
            resourceUri: `omniweaver://assets/temporary/${String((result as { assetId: unknown }).assetId)}`,
          };
        return result;
      } catch (error) {
        if (error instanceof SdkError) throw toCollectionError(error);
        throw error;
      } finally {
        session.busy = false;
      }
    },
  };
}
