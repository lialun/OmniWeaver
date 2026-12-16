import { textPrefix } from '@omniweaver/runtime';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserProvider } from '@omniweaver/collector-sdk/contracts';
import type {
  BrowserRuntime,
  BrowserScope,
} from '@omniweaver/collector-sdk/host';
import type { AssetStore } from '@omniweaver/collector-sdk/host';
import { SdkError } from '@omniweaver/collector-sdk/host';
import { parseProxyUrl } from '@omniweaver/collector-sdk/host';
import type { CollectorEngine } from '@omniweaver/collector-engine';
import type { Applications } from '../applications/catalog.ts';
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
  requiresAccount: boolean;
  navigationOrigin?: string;
  createdAt: number;
  lastUsedAt: number;
  url: string;
  busy: boolean;
  signal: AbortSignal;
  controller: AbortController;
  expiry?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
  operation?: Promise<unknown>;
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
  shutdown(): Promise<void>;
  command(
    sessionId: string,
    clientId: string,
    action: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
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
  applications?: Pick<Applications, 'enabled' | 'onChange'>;
  runtime?: BrowserRuntime;
  assets: AssetStore;
  engine: CollectorEngine;
  secrets: SecretStore;
  proxyProvider?: () => Promise<string | undefined>;
}): PlatformBrowserService {
  const sessions = new Map<string, BrowserSession>();
  const opening = new Set<{
    clientId: string;
    sourceId?: string;
    requiresAccount: boolean;
    accountRevoked: boolean;
    controller: AbortController;
    done: Promise<unknown>;
  }>();
  const closingClients = new Map<string, Promise<void>>();
  let stopped = false;
  let shutdown: Promise<void> | undefined;
  function count(clientId: string) {
    return (
      [...sessions.values()].filter((item) => item.ownerClientId === clientId)
        .length +
      [...opening].filter((item) => item.clientId === clientId).length
    );
  }
  function finish(session: BrowserSession) {
    if (session.closing) return session.closing;
    clearTimeout(session.expiry);
    session.controller.abort(
      new CollectionError('BROWSER_SESSION_UNAVAILABLE'),
    );
    session.closing = Promise.allSettled([
      Promise.resolve().then(() => session.scope.close()),
      ...(session.operation ? [session.operation] : []),
    ]).then(() => {
      sessions.delete(session.id);
    });
    return session.closing;
  }
  // A source-bound context may already contain cookies. Revoke it on
  // deactivation, even when the app is re-enabled before the next command.
  const enabled = (id: 'collection' | 'accounts') =>
    options.applications?.enabled(id) !== false;
  const allowed = (session: BrowserSession) =>
    !session.sourceId ||
    (enabled('collection') && (!session.requiresAccount || enabled('accounts')));
  const unsubscribe = options.applications?.onChange(() => {
    for (const entry of opening) {
      if (!entry.sourceId) continue;
      // The source lookup may still be pending. Remember the withdrawal
      // until we know whether this source actually depends on an account.
      if (!enabled('accounts')) entry.accountRevoked = true;
      if (
        !enabled('collection') ||
        (entry.requiresAccount && entry.accountRevoked)
      )
        entry.controller.abort(new CollectionError('BROWSER_SESSION_UNAVAILABLE'));
    }
    for (const session of sessions.values()) {
      if (!allowed(session)) void finish(session);
    }
  });
  function armExpiry(session: BrowserSession) {
    clearTimeout(session.expiry);
    const remaining =
      Math.min(session.lastUsedAt + IDLE_MS, session.createdAt + ABSOLUTE_MS) -
      Date.now();
    session.expiry = setTimeout(
      () => {
        if (
          Date.now() >=
          Math.min(
            session.lastUsedAt + IDLE_MS,
            session.createdAt + ABSOLUTE_MS,
          )
        )
          void finish(session);
        else armExpiry(session);
      },
      Math.max(1, remaining),
    );
    session.expiry.unref();
  }
  function closeClient(clientId: string): Promise<void> {
    const previous = closingClients.get(clientId);
    if (previous) return previous;
    const closing = Promise.resolve()
      .then(async () => {
        const pending = [...opening].filter(
          (item) => item.clientId === clientId,
        );
        for (const item of pending)
          item.controller.abort(
            new CollectionError('BROWSER_SESSION_UNAVAILABLE'),
          );
        const closed = [...sessions.values()]
          .filter((item) => item.ownerClientId === clientId)
          .map(finish);
        await Promise.allSettled([
          ...pending.map((item) => item.done),
          ...closed,
        ]);
      })
      .finally(() => {
        closingClients.delete(clientId);
      });
    closingClients.set(clientId, closing);
    return closing;
  }
  function prune() {
    const now = Date.now();
    for (const session of sessions.values()) {
      if (
        now - session.lastUsedAt >= IDLE_MS ||
        now - session.createdAt >= ABSOLUTE_MS
      ) {
        void finish(session);
      }
    }
  }
  function get(sessionId: string, clientId: string) {
    if (stopped || closingClients.has(clientId))
      throw new CollectionError('BROWSER_SESSION_UNAVAILABLE');
    sessionId = sessionId.toLowerCase();
    prune();
    const session = sessions.get(sessionId);
    if (!session || session.closing)
      throw new CollectionError('BROWSER_SESSION_UNAVAILABLE');
    if (session.ownerClientId !== clientId)
      throw new CollectionError('BROWSER_SESSION_UNAVAILABLE');
    if (!allowed(session)) {
      void finish(session);
      throw new CollectionError('BROWSER_SESSION_UNAVAILABLE');
    }
    return session;
  }
  return {
    available: Boolean(options.runtime),
    async open(input, clientId, signal) {
      signal?.throwIfAborted();
      if (stopped || closingClients.has(clientId))
        throw new CollectionError('BROWSER_SESSION_UNAVAILABLE');
      if (input.sourceId && !enabled('collection'))
        throw new CollectionError('APPLICATION_DISABLED');
      const runtime = options.runtime;
      if (!runtime) throw new CollectionError('BROWSER_UNAVAILABLE');
      prune();
      if (sessions.size + opening.size >= 6)
        throw new CollectionError('BROWSER_LIMIT');
      if (count(clientId) >= 3) throw new CollectionError('BROWSER_LIMIT');
      const controller = new AbortController();
      const admission = {
        clientId,
        sourceId: input.sourceId,
        requiresAccount: false,
        accountRevoked: false,
        controller,
        done: Promise.resolve() as Promise<unknown>,
      };
      opening.add(admission);
      const requestSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;
      const pending = Promise.resolve()
        .then(async () => {
          requestSignal.throwIfAborted();
          const source = input.sourceId
            ? await options.engine.store.getSource(input.sourceId)
            : undefined;
          requestSignal.throwIfAborted();
          admission.requiresAccount = Boolean(source?.auth);
          if (admission.requiresAccount) {
            if (!enabled('accounts')) throw new CollectionError('APPLICATION_DISABLED');
            if (admission.accountRevoked)
              throw new CollectionError('BROWSER_SESSION_UNAVAILABLE');
          }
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
          const proxyUrl = useProxy
            ? await options.proxyProvider?.()
            : undefined;
          if (useProxy && !proxyUrl)
            throw new CollectionError('PROXY_NOT_CONFIGURED');
          requestSignal.throwIfAborted();
          const scope = runtime.createScope({
            sourceId: source?.id,
            sourceUrl: source?.url ?? url,
            navigationOrigin,
            frameOrigins: input.frameOrigins,
            assets: options.assets,
            proxy: proxyUrl ? parseProxyUrl(proxyUrl) : undefined,
            cookies: source?.id
              ? async () => {
                  controller.signal.throwIfAborted();
                  const raw = await options.secrets.get(
                    source.id!,
                    'browser_cookies',
                  );
                  controller.signal.throwIfAborted();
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
                provider:
                  input.provider ?? source?.browserProvider ?? undefined,
                waitUntil: 'domcontentloaded',
                ...(input.viewport ? { viewport: input.viewport } : {}),
                ...(navigationOrigin
                  ? {}
                  : { capture: { includeBody: true, limit: 20 } }),
              },
              requestSignal,
            )) as { sessionId: string };
            requestSignal.throwIfAborted();
            const info = (await scope.command(
              'evaluate',
              opened.sessionId,
              {
                expression: '({url: location.href, title: document.title})',
              },
              requestSignal,
            )) as { url?: string; title?: string };
            requestSignal.throwIfAborted();
            const id = randomUUID();
            const session: BrowserSession = {
              id,
              scope,
              browserId: opened.sessionId,
              ownerClientId: clientId,
              requiresAccount: admission.requiresAccount,
              sourceId: source?.id,
              navigationOrigin,
              createdAt: Date.now(),
              lastUsedAt: Date.now(),
              url: info.url ?? url,
              busy: false,
              signal: controller.signal,
              controller,
            };
            sessions.set(id, session);
            armExpiry(session);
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
        })
        .finally(() => {
          opening.delete(admission);
        });
      admission.done = pending;
      return pending;
    },
    async close(sessionId, clientId) {
      sessionId = sessionId.toLowerCase();
      const session = get(sessionId, clientId);
      await finish(session);
      return { closed: true };
    },
    closeClient,
    shutdown() {
      if (!stopped) unsubscribe?.();
      stopped = true;
      return (shutdown ??= Promise.all(
        [
          ...new Set([
            ...[...sessions.values()].map((item) => item.ownerClientId),
            ...[...opening].map((item) => item.clientId),
            ...closingClients.keys(),
          ]),
        ].map(closeClient),
      ).then(() => {}));
    },
    async command(sessionId, clientId, action, args, callerSignal) {
      const session = get(sessionId, clientId);
      if (
        session.navigationOrigin &&
        (!scopedActions.has(action) ||
          (action === 'navigate' &&
            new URL(String(args.url)).origin !== session.navigationOrigin))
      )
        throw new CollectionError('TASK_RESOURCE_DENIED');
      session.signal.throwIfAborted();
      const signal = callerSignal
        ? AbortSignal.any([session.signal, callerSignal])
        : session.signal;
      signal.throwIfAborted();
      if (session.busy) throw new CollectionError('BROWSER_SESSION_BUSY');
      session.busy = true;
      const operation = Promise.resolve().then(async () => {
        try {
          signal.throwIfAborted();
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
                await delay(Number(args.timeMs ?? 1000), undefined, { signal });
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
                  const prefix = ${textPrefix.toString()};
                  const root = ${args.selector ? `document.querySelector(${JSON.stringify(args.selector)})` : 'document.body'};
                  const text = root?.innerText ?? '';
                  const offset = ${JSON.stringify(args.offset ?? 0)};
                  const limit = ${JSON.stringify(args.limit ?? 20_000)};
                  if (offset > 0 && (text.codePointAt(offset - 1) ?? 0) > 0xffff) return { invalidTextOffset: true };
                  const content = prefix(text.slice(offset), limit);
                  if (!content && offset < text.length) return { invalidTextOffset: true };
                  return {
                  url: ${args.frameUrlIncludes && session.navigationOrigin ? 'location.origin + location.pathname' : 'location.href'},
                  title: document.title,
                  text: content,
                  found: Boolean(root),
                  offset,
                  totalCharacters: text.length,
                  nextOffset: offset + content.length < text.length ? offset + content.length : null,
                  buttons: Array.from(root?.querySelectorAll?.('button,[role="button"]') ?? []).filter((element) => element.getClientRects().length).slice(0, 30).map((element) => ({
                    label: prefix((element.innerText || element.getAttribute('aria-label') || '').trim(), 120),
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
                        text: prefix((a.textContent || '').trim(), 120),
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
              if (result && typeof result === 'object' && 'invalidTextOffset' in result && result.invalidTextOffset === true)
                throw new CollectionError('INVALID_ARGUMENT', 'offset 必须位于完整 Unicode 字符边界，limit 必须足以容纳一个字符。请使用上一页的 nextOffset。');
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
          signal.throwIfAborted();
          const info = (await session.scope.command(
            'evaluate',
            session.browserId,
            {
              expression: '({url: location.href, title: document.title})',
            },
            signal,
          )) as { url?: string; title?: string };
          signal.throwIfAborted();
          session.url = info.url ?? session.url;
          session.lastUsedAt = Date.now();
          armExpiry(session);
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
          if (callerSignal?.aborted) void finish(session);
          if (error instanceof SdkError) throw toCollectionError(error);
          throw error;
        } finally {
          session.busy = false;
          session.operation = undefined;
        }
      });
      session.operation = operation;
      return operation;
    },
  };
}
