import { ProxyAgent } from 'undici';
import type { AppContext, Json } from '@omniweaver/sdk';

export type ChatTier = 'smart' | 'fast';
export type ModelKind = 'chat' | 'embedding';
export type SlotName = 'smart' | 'fast' | 'embedding';
export type EmbedInputType = 'clustering' | 'query' | 'passage';

export type ModelRow = {
  profile_id: string;
  name: string;
  protocol: 'openai' | 'anthropic';
  base_url: string;
  model_id: string;
  secret_name: string | null;
  kind: ModelKind;
  dimensions: number | null;
  context_tokens: number | null;
  max_output_tokens: number | null;
  endpoint_context_tokens: number | null;
  endpoint_max_output_tokens: number | null;
  timeout_seconds: number | null;
  max_concurrency: number | null;
  use_proxy: boolean;
  enabled: boolean;
  updated_at?: string;
};

export type SlotRow = {
  slot: SlotName;
  target_id: string;
  updated_at?: string;
};

export type RouteRow = {
  consumer_key: string;
  route_mode: 'tier' | 'profile';
  tier: ChatTier | null;
  profile_id: string | null;
  updated_at?: string;
};

export type ConsumerMeta = {
  key: string;
  appId: string;
  title: string;
  description: string;
  defaultTier: ChatTier;
  group: 'system' | 'pipeline' | 'app';
  order: number;
};

export type ChatMsg = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
};

export interface EmbeddingCalibration {
  embeddingSpace: string;
  modelId: string;
  source: 'builtin' | 'external';
  dimensions: number;
  noiseMean: number;
  hardNegMean: number;
  sameEventMean: number;
  crossLangMean: number;
  highThreshold: number;
  lowThreshold: number;
  crossLangOffset: number;
}

export interface EmbeddingInfo {
  configured: boolean;
  builtinDeployed: boolean;
  builtinStatusText: string;
  source: 'builtin' | 'external' | 'none';
  profileId: string;
  name: string;
  modelId: string;
  dimensions: number;
  maxTokens: number;
  maxInputChars: number;
  embeddingSpace: string;
  languageHint: string;
  calibration: EmbeddingCalibration | null;
}

export interface EmbedOutput extends EmbeddingInfo {
  embeddings: number[][];
  embedding: number[];
  cachedCount: number;
  latencyMs: number;
}

export interface ResolvedModelWindow {
  configured: boolean;
  profileId: string;
  name: string;
  modelId: string;
  kind: ModelKind;
  tier: ChatTier;
  contextTokens: number;
  maxOutputTokens: number;
  configuredContextTokens: number;
  configuredMaxOutputTokens: number;
  matchedCatalogId: string | null;
  windowSource: 'manual' | 'endpoint' | 'catalog' | 'default';
  timeoutSeconds: number;
}

export const DEFAULT_CONTEXT_TOKENS = 128_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
export const DEFAULT_TIMEOUT_SECONDS = 180;

const PUBLIC_CATALOG_URL = 'https://openrouter.ai/api/v1/models';
const CATALOG_CACHE_FILE = 'model_catalog.json';
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const CATALOG_FAIL_COOLDOWN_MS = 10 * 60 * 1000;

export type CatalogEntry = {
  id: string;
  tail: string;
  created: number;
  contextTokens: number;
  maxOutputTokens: number | null;
};

const catalogState: {
  entries: CatalogEntry[];
  fetchedAt: number;
  failedAt: number;
  diskLoaded: boolean;
  diskLoadPromise: Promise<void> | null;
  inflightRefresh: Promise<void> | null;
} = {
  entries: [],
  fetchedAt: 0,
  failedAt: 0,
  diskLoaded: false,
  diskLoadPromise: null,
  inflightRefresh: null,
};

// Per-endpoint concurrency bulkhead semaphore
type EndpointSemaphore = { active: number; waiters: Array<() => void> };
const endpointSemaphores = new Map<string, EndpointSemaphore>();

export async function withEndpointPermit<T>(
  key: string,
  maxConcurrency: number,
  fn: () => Promise<T>,
): Promise<T> {
  const limit = Math.max(1, Math.min(256, Math.floor(maxConcurrency || 32)));
  let sem = endpointSemaphores.get(key);
  if (!sem) {
    sem = { active: 0, waiters: [] };
    endpointSemaphores.set(key, sem);
  }
  if (sem.active >= limit) {
    await new Promise<void>((resolve) => sem!.waiters.push(resolve));
  }
  sem.active += 1;
  try {
    return await fn();
  } finally {
    sem.active -= 1;
    const next = sem.waiters.shift();
    if (next) next();
  }
}

export function fetchOptsWithProxy(proxyUrl: string | null, useProxy: boolean): Record<string, unknown> {
  if (useProxy && proxyUrl) {
    return { dispatcher: new ProxyAgent(proxyUrl) };
  }
  return {};
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const secs = Number(headerVal.trim());
  if (Number.isFinite(secs) && secs >= 0) return Math.min(30_000, Math.round(secs * 1000));
  const dt = Date.parse(headerVal);
  if (Number.isFinite(dt)) {
    const diff = dt - Date.now();
    return diff > 0 ? Math.min(30_000, diff) : 0;
  }
  return null;
}

export async function fetchWithTransientRetry(
  url: string,
  init: RequestInit,
  maxAttempts = 3,
): Promise<Response> {
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await fetch(url, init);
      if (resp.status !== 429 && resp.status !== 502 && resp.status !== 503 && resp.status !== 504) {
        return resp;
      }
      if (attempt === maxAttempts) return resp;
      await resp.arrayBuffer().catch(() => {});
      const retryAfter = parseRetryAfterMs(resp.headers.get('retry-after'));
      const expBackoff = Math.min(16_000, 750 * Math.pow(2, attempt - 1));
      const jitter = Math.floor(Math.random() * 400);
      const waitMs = retryAfter !== null ? Math.max(retryAfter, 250) : expBackoff + jitter;
      await new Promise((r) => setTimeout(r, waitMs));
    } catch (err) {
      lastErr = err;
      const name = err instanceof Error ? err.name : '';
      if (name === 'TimeoutError' || name === 'AbortError' || attempt === maxAttempts) {
        throw err;
      }
      const waitMs = Math.min(8_000, 600 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 300);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Upstream request failed after retries');
}

export function extractPositiveInt(...candidates: unknown[]): number | undefined {
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n >= 256 && n <= 32_000_000) {
      return Math.round(n);
    }
  }
  return undefined;
}

function modelTailSegment(id: string): string {
  const clean = id.trim().toLowerCase().split(':')[0]!;
  const slash = clean.lastIndexOf('/');
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

function stripDatedModelSuffix(s: string): string {
  return s
    .replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2}|latest|preview(?:-\d{2}-\d{2})?)$/, '')
    .replace(/(\d)-(\d)(?=-|$)/g, '$1.$2');
}

export async function ensureCatalogLoadedFromDisk(ctx: AppContext): Promise<void> {
  if (catalogState.diskLoaded) return;
  if (catalogState.diskLoadPromise) return catalogState.diskLoadPromise;
  catalogState.diskLoadPromise = (async () => {
    try {
      if (await ctx.files.exists(CATALOG_CACHE_FILE)) {
        const raw = await ctx.files.readText(CATALOG_CACHE_FILE);
        const parsed = JSON.parse(raw) as { fetchedAt?: number; entries?: CatalogEntry[] };
        if (Array.isArray(parsed?.entries) && parsed.entries.length > 0) {
          catalogState.entries = parsed.entries;
          catalogState.fetchedAt = Number(parsed.fetchedAt ?? 0) || 0;
        }
      }
    } catch {
      // ignore corrupted or missing cache file
    } finally {
      catalogState.diskLoaded = true;
      catalogState.diskLoadPromise = null;
    }
  })();
  return catalogState.diskLoadPromise;
}

export async function refreshPublicCatalog(ctx: AppContext, force = false): Promise<void> {
  await ensureCatalogLoadedFromDisk(ctx);
  const now = Date.now();
  if (!force) {
    if (catalogState.fetchedAt > 0 && now - catalogState.fetchedAt < CATALOG_TTL_MS) return;
    if (catalogState.failedAt > 0 && now - catalogState.failedAt < CATALOG_FAIL_COOLDOWN_MS) return;
  }
  if (catalogState.inflightRefresh) return catalogState.inflightRefresh;

  const proxyUrl = ctx.proxyUrl;
  catalogState.inflightRefresh = (async () => {
    const fetchOnce = async (useProxy: boolean) => {
      const opts = useProxy && proxyUrl ? { dispatcher: new ProxyAgent(proxyUrl) } : {};
      const res = await fetch(PUBLIC_CATALOG_URL, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(6_000),
        ...opts,
      } as RequestInit);
      if (!res.ok) throw new Error(`Catalog HTTP ${res.status}`);
      return (await res.json()) as { data?: Array<Record<string, unknown>> };
    };

    try {
      let body: { data?: Array<Record<string, unknown>> };
      try {
        body = await fetchOnce(Boolean(proxyUrl));
      } catch (firstErr) {
        if (proxyUrl) {
          body = await fetchOnce(false);
        } else {
          throw firstErr;
        }
      }
      const list = Array.isArray(body?.data) ? body.data : [];
      const parsed: CatalogEntry[] = [];
      for (const raw of list) {
        if (!raw || typeof raw.id !== 'string') continue;
        const top = (raw.top_provider as Record<string, unknown> | undefined) ?? {};
        const ctxTok = extractPositiveInt(top.context_length, raw.context_length);
        if (!ctxTok) continue;
        const maxOut =
          extractPositiveInt(top.max_completion_tokens, raw.max_completion_tokens, raw.max_output_tokens) ??
          null;
        parsed.push({
          id: raw.id,
          tail: modelTailSegment(raw.id),
          created: Number(raw.created ?? 0) || 0,
          contextTokens: ctxTok,
          maxOutputTokens: maxOut,
        });
      }
      if (parsed.length > 0) {
        catalogState.entries = parsed;
        catalogState.fetchedAt = Date.now();
        catalogState.failedAt = 0;
        await ctx.files
          .write(
            CATALOG_CACHE_FILE,
            JSON.stringify({ fetchedAt: catalogState.fetchedAt, entries: parsed }),
          )
          .catch(() => {});
      }
    } catch {
      catalogState.failedAt = Date.now();
    } finally {
      catalogState.inflightRefresh = null;
    }
  })();

  return catalogState.inflightRefresh;
}

/**
 * Loads local disk cache immediately (<2ms) and schedules a non-blocking background refresh when stale.
 * Never blocks hot read paths on external internet latency.
 */
export async function warmCatalogNonBlocking(ctx: AppContext): Promise<void> {
  await ensureCatalogLoadedFromDisk(ctx);
  const now = Date.now();
  const isStale = catalogState.fetchedAt === 0 || now - catalogState.fetchedAt >= CATALOG_TTL_MS;
  const coolingDown = catalogState.failedAt > 0 && now - catalogState.failedAt < CATALOG_FAIL_COOLDOWN_MS;
  if (isStale && !coolingDown && !catalogState.inflightRefresh) {
    void refreshPublicCatalog(ctx, false).catch(() => {});
  }
}

export function getCatalogStatus(): { cachedModels: number; fetchedAt: number | null } {
  return {
    cachedModels: catalogState.entries.length,
    fetchedAt: catalogState.fetchedAt || null,
  };
}

export function matchFromPublicCatalog(modelId: string): CatalogEntry | null {
  const entries = catalogState.entries;
  if (!entries.length || !modelId.trim()) return null;
  const rawLower = modelId.trim().toLowerCase();
  const tail = modelTailSegment(rawLower);
  const normTail = stripDatedModelSuffix(tail);

  const exact = entries.find((e) => e.id.toLowerCase() === rawLower);
  if (exact) return exact;

  const byTail = entries.filter((e) => e.tail === tail);
  if (byTail.length) {
    return byTail.sort((a, b) => b.created - a.created)[0]!;
  }

  const byNormTail = entries.filter((e) => stripDatedModelSuffix(e.tail) === normTail);
  if (byNormTail.length) {
    return byNormTail.sort((a, b) => b.created - a.created)[0]!;
  }

  const prefixMatches = entries.filter(
    (e) =>
      e.tail.startsWith(normTail + '-') ||
      e.tail.startsWith(normTail + '.') ||
      e.tail.startsWith(normTail + '_') ||
      (normTail.startsWith(e.tail + '-') && e.tail.length >= 6),
  );
  if (prefixMatches.length) {
    return prefixMatches.sort((a, b) => b.created - a.created)[0]!;
  }
  return null;
}

/**
 * 4-Tier Synchronous Window Parameter Resolver:
 * P1: Explicit user override (context_tokens / max_output_tokens)
 * P2: Persisted upstream endpoint metadata or adaptive probe (endpoint_context_tokens / endpoint_max_output_tokens)
 * P3: Disk-cached public model metadata catalog (model_catalog.json)
 * P4: Conservative platform baseline (128K context / 8K output)
 */
export function resolveRowWindowSync(row: ModelRow, tier: ChatTier = 'smart'): ResolvedModelWindow {
  const manualCtx = row.context_tokens && row.context_tokens > 0 ? Number(row.context_tokens) : 0;
  const manualOut = row.max_output_tokens && row.max_output_tokens > 0 ? Number(row.max_output_tokens) : 0;
  const epCtx =
    row.endpoint_context_tokens && row.endpoint_context_tokens > 0
      ? Number(row.endpoint_context_tokens)
      : 0;
  const epOut =
    row.endpoint_max_output_tokens && row.endpoint_max_output_tokens > 0
      ? Number(row.endpoint_max_output_tokens)
      : 0;
  const catHit = matchFromPublicCatalog(row.model_id);

  let windowSource: 'manual' | 'endpoint' | 'catalog' | 'default' = 'default';
  if (manualCtx > 0 || manualOut > 0) windowSource = 'manual';
  else if (epCtx > 0 || epOut > 0) windowSource = 'endpoint';
  else if (catHit) windowSource = 'catalog';

  const contextTokens = manualCtx || epCtx || catHit?.contextTokens || DEFAULT_CONTEXT_TOKENS;
  const rawMaxOut =
    manualOut ||
    epOut ||
    catHit?.maxOutputTokens ||
    Math.min(DEFAULT_MAX_OUTPUT_TOKENS, Math.max(4096, Math.floor(contextTokens / 4)));

  const maxOutputTokens = Math.min(rawMaxOut, contextTokens);
  const timeoutSeconds =
    row.timeout_seconds && row.timeout_seconds >= 10 && row.timeout_seconds <= 600
      ? Number(row.timeout_seconds)
      : DEFAULT_TIMEOUT_SECONDS;

  return {
    configured: true,
    profileId: row.profile_id,
    name: row.name,
    modelId: row.model_id,
    kind: row.kind,
    tier,
    contextTokens,
    maxOutputTokens,
    configuredContextTokens: manualCtx,
    configuredMaxOutputTokens: manualOut,
    matchedCatalogId: catHit?.id ?? null,
    windowSource,
    timeoutSeconds,
  };
}

/**
 * Runtime P4 Self-Adaptation: detects upstream HTTP 400/422 max_tokens range rejections
 * and computes a safe clamped max_tokens ceiling to retry and persist into endpoint_max_output_tokens.
 */
export function parseMaxTokensLimitFromError(
  status: number,
  errBody: string,
  attemptedMaxTokens: number | undefined,
): number | null {
  if ((status !== 400 && status !== 422) || !attemptedMaxTokens || attemptedMaxTokens <= 1024) {
    return null;
  }
  const lower = errBody.toLowerCase();
  if (
    !lower.includes('max_tokens') &&
    !lower.includes('max_completion_tokens') &&
    !lower.includes('max_output_tokens')
  ) {
    return null;
  }
  const patterns = [
    /\[\s*\d+\s*,\s*(\d{3,7})\s*\]/,
    /(?:<=|less than or equal to|maximum(?:\s+allowed|\s+value)?(?:\s+is)?|at most|up to|exceed(?:s)?)\s*(\d{3,7})/i,
  ];
  for (const re of patterns) {
    const m = re.exec(errBody);
    if (m?.[1]) {
      const parsed = Number(m[1]);
      if (Number.isFinite(parsed) && parsed >= 512 && parsed < attemptedMaxTokens) {
        return Math.floor(parsed);
      }
    }
  }
  return Math.max(1024, Math.floor(attemptedMaxTokens / 2));
}

export type { Json };
