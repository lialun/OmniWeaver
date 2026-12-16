import { CollectionError } from '@omniweaver/collector-engine';
import { limitModelResponse } from './transport.ts';

/**
 * In-memory model metadata resolver backed by the OpenRouter model catalog.
 *
 * Weak dependency by design: the platform never requires a match. A resolved
 * model contributes its context window and completion limit so chat budgets
 * and max_tokens can adapt to the configured model; an unmatched or unfetchable
 * model runs with the platform defaults and shows no extra UI data. Everything
 * lives in process memory — a restart simply refetches lazily.
 */

const DEFAULT_CATALOG_URL = 'https://openrouter.ai/api/v1/models';
const FETCH_TIMEOUT_MS = 10_000;
const MAX_CATALOG_BYTES =
  8 *
  1024 *
  1024; /** Fetch at most every 24h; older data is served stale and refreshed. */
const FRESH_TTL_MS = 24 * 60 * 60 * 1000;
/** After a failed fetch, wait 10 minutes before trying again. */
const FAILURE_TTL_MS = 10 * 60 * 1000;

interface OpenRouterPricing {
  prompt?: string;
  completion?: string;
}

interface OpenRouterModel {
  id: string;
  name?: string;
  created?: number;
  context_length?: number;
  pricing?: OpenRouterPricing;
  top_provider?: {
    context_length?: number;
    max_completion_tokens?: number;
  };
}

export interface ModelInfo {
  /** The OpenRouter id the configured model matched. */
  matchedId: string;
  /** Best-known input context window in tokens. */
  contextTokens: number;
  /** Provider output limit in tokens, when published. */
  maxOutputTokens?: number;
}

export interface ModelInfoService {
  /**
   * Resolve a configured model name against the catalog. Uses the cached
   * catalog when fresh; a stale cache is served immediately and refreshed in
   * the background; `force` refetches synchronously.
   */
  resolve(
    model: string,
    options?: { force?: boolean },
  ): Promise<ModelInfo | undefined>;
  /** Cached-only lookup; never touches the network. */
  peek(model: string): ModelInfo | undefined;
  /** Kick off a background refresh when the cache is stale or missing. */
  refreshIfStale(): Promise<void>;
  /** Disclosure for settings pages. */
  status(): { fetchedAt?: number; modelCount?: number };
  /** Host shutdown cancels and drains the current catalog refresh. */
  close(): Promise<void>;
}

export interface ModelInfoOptions {
  /**
   * Optional global proxy URL provider; when it returns a value the catalog
   * fetch routes through it (openrouter.ai may be unreachable directly).
   */
  proxyProvider?: () => Promise<string | undefined>;
  fetchJson?: (url: string, signal?: AbortSignal) => Promise<unknown>;
  now?: () => number;
}

export function createModelInfoService(
  options: ModelInfoOptions = {},
): ModelInfoService {
  const lifetime = new AbortController();
  const fetchJson =
    options.fetchJson ??
    (async (url: string) => {
      const proxyUrl = await options.proxyProvider?.();
      lifetime.signal.throwIfAborted();
      const signal = AbortSignal.any([
        lifetime.signal,
        AbortSignal.timeout(FETCH_TIMEOUT_MS),
      ]);
      const proxy = proxyUrl
        ? await import('undici').then(
            ({ ProxyAgent }) => new ProxyAgent(proxyUrl),
          )
        : undefined;
      try {
        const incoming = proxy
          ? await import('undici').then(({ fetch }) =>
              fetch(url, {
                dispatcher: proxy,
                signal,
                headers: { accept: 'application/json' },
                redirect: 'error',
              }),
            )
          : await fetch(url, {
              signal,
              headers: { accept: 'application/json' },
              redirect: 'error',
            });
        const response = limitModelResponse(incoming, MAX_CATALOG_BYTES);
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new CollectionError(
            'MODEL_INFO_UNAVAILABLE',
            `HTTP ${response.status}`,
          );
        }
        return await response.json();
      } finally {
        await proxy?.close();
      }
    });
  const now = options.now ?? (() => Date.now());

  const cache: {
    catalog?: OpenRouterModel[];
    fetchedAt: number;
    failedAt: number;
    inflight: Promise<void> | undefined;
  } = { fetchedAt: 0, failedAt: 0, inflight: undefined };

  async function fetchCatalog(): Promise<void> {
    const payload = (await fetchJson(DEFAULT_CATALOG_URL, lifetime.signal)) as
      { data?: OpenRouterModel[] } | OpenRouterModel[];
    lifetime.signal.throwIfAborted();
    const data = Array.isArray(payload) ? payload : payload?.data;
    if (!Array.isArray(data))
      throw new CollectionError('MODEL_INFO_UNAVAILABLE', 'Unexpected payload');
    cache.catalog = data.filter((item) => typeof item?.id === 'string');
    cache.fetchedAt = now();
    cache.failedAt = 0;
  }

  async function refreshOnce(force: boolean): Promise<void> {
    if (lifetime.signal.aborted) return;
    const age = now() - cache.fetchedAt;
    const withinTtl =
      cache.fetchedAt > 0 && age < FRESH_TTL_MS && cache.catalog !== undefined;
    const recentFailure = now() - cache.failedAt < FAILURE_TTL_MS;
    if (cache.inflight || (withinTtl && !force) || (recentFailure && !force))
      return cache.inflight ?? Promise.resolve();
    cache.inflight = fetchCatalog()
      .catch(() => {
        cache.failedAt = now();
      })
      .finally(() => {
        cache.inflight = undefined;
      });
    return cache.inflight;
  }

  function segment(modelId: string): string {
    return modelId.split('/').pop() ?? modelId;
  }

  function matchModel(model: string): OpenRouterModel | undefined {
    const configured = model.trim().toLowerCase();
    if (!configured || !cache.catalog) return undefined;
    const exact = cache.catalog.find(
      (entry) => entry.id.toLowerCase() === configured,
    );
    if (exact) return exact;
    const sameSegment = cache.catalog.filter(
      (entry) => segment(entry.id).toLowerCase() === configured,
    );
    if (sameSegment.length) return newest(sameSegment);
    // Family/revision matching: the configured name is a base name and the
    // catalog entry is the same name plus a dated suffix.
    const revisions = cache.catalog.filter(
      (entry) =>
        segment(entry.id).toLowerCase().startsWith(configured) &&
        segment(entry.id).toLowerCase().length > configured.length,
    );
    if (revisions.length) return newest(revisions);
    return undefined;
  }

  function newest(models: OpenRouterModel[]): OpenRouterModel {
    return [...models].sort(
      (a, b) => (b.created ?? 0) - (a.created ?? 0) || a.id.localeCompare(b.id),
    )[0]!;
  }

  function toModelInfo(entry: OpenRouterModel): ModelInfo | undefined {
    const contextTokens =
      entry.top_provider?.context_length ?? entry.context_length;
    if (typeof contextTokens !== 'number' || contextTokens <= 0)
      return undefined;
    const maxOutputTokens = entry.top_provider?.max_completion_tokens;
    return {
      matchedId: entry.id,
      contextTokens,
      ...(typeof maxOutputTokens === 'number' && maxOutputTokens > 0
        ? { maxOutputTokens }
        : {}),
    };
  }

  return {
    async close() {
      lifetime.abort();
      await cache.inflight;
    },
    async resolve(model, options) {
      await refreshOnce(options?.force ?? false).catch(() => {});
      const entry = matchModel(model ?? '');
      return entry ? toModelInfo(entry) : undefined;
    },
    peek(model: string) {
      const entry = matchModel(model ?? '');
      return entry ? toModelInfo(entry) : undefined;
    },
    refreshIfStale() {
      const age = now() - cache.fetchedAt;
      const recentFailure = now() - cache.failedAt < FAILURE_TTL_MS;
      if ((cache.fetchedAt > 0 && age < FRESH_TTL_MS) || recentFailure)
        return Promise.resolve();
      return refreshOnce(false).catch(() => {});
    },
    status() {
      return {
        ...(cache.fetchedAt > 0 ? { fetchedAt: cache.fetchedAt } : {}),
        ...(cache.catalog ? { modelCount: cache.catalog.length } : {}),
      };
    },
  };
}
