import { createHash, randomUUID } from 'node:crypto';
import { ProxyAgent } from 'undici';
import type { Json, AppContext } from '@omniweaver/sdk';

export type ChatTier = 'smart' | 'fast';
export type ModelTier = ChatTier | 'embedding';
export type EmbedInputType = 'clustering' | 'query' | 'passage';

type ModelRow = {
  profile_id: string;
  name: string;
  protocol: 'openai' | 'anthropic';
  base_url: string;
  model_id: string;
  secret_name: string | null;
  tier: ModelTier;
  dimensions: number | null;
  context_tokens: number | null;
  max_output_tokens: number | null;
  timeout_seconds: number | null;
  max_concurrency: number | null;
  is_default: boolean;
  use_proxy: boolean;
  enabled: boolean;
  updated_at?: string;
};

type ChatMsg = {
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
  tier: ModelTier;
  contextTokens: number;
  maxOutputTokens: number;
  configuredContextTokens: number;
  configuredMaxOutputTokens: number;
  matchedCatalogId: string | null;
  windowSource: 'manual' | 'endpoint' | 'catalog' | 'default';
  timeoutSeconds: number;
}

function resolveBuiltinEmbeddingUrl(ctx?: AppContext): string {
  return (ctx?.localEmbeddingUrl || 'http://embedding:8080').replace(/\/+$/, '');
}

// Per-endpoint concurrency bulkhead semaphore (prevents 32-way upstream flood on small CPU/API endpoints)
type EndpointSemaphore = { active: number; waiters: Array<() => void> };
const endpointSemaphores = new Map<string, EndpointSemaphore>();

async function withEndpointPermit<T>(key: string, maxConcurrency: number, fn: () => Promise<T>): Promise<T> {
  const cap = Math.max(1, Math.min(256, Math.trunc(maxConcurrency || 32)));
  let sem = endpointSemaphores.get(key);
  if (!sem) {
    sem = { active: 0, waiters: [] };
    endpointSemaphores.set(key, sem);
  }
  if (sem.active >= cap) {
    await new Promise<void>((resolve) => sem!.waiters.push(resolve));
  }
  sem.active += 1;
  try {
    return await fn();
  } finally {
    sem.active = Math.max(0, sem.active - 1);
    const next = sem.waiters.shift();
    if (next) next();
  }
}
const BUILTIN_EMBEDDING_MODEL = 'qwen3-embedding-0.6b-q8-0';
const BUILTIN_EMBEDDING_DIMS = 1024;
const BUILTIN_MAX_TOKENS = 4096;
const BUILTIN_MAX_CHARS = 3600;
const EXTERNAL_MAX_CHARS = 6000;
const QWEN3_CLUSTER_INSTRUCT =
  'Instruct: Given a news report or post, represent the exact specific real-world event and its primary actors for event clustering\nQuery: ';
const QWEN3_QUERY_INSTRUCT =
  'Instruct: Given a search query, retrieve relevant passages that answer the query\nQuery: ';
// Built-in embedding description resolved via ctx.t('emb.builtinHint')
const BUILTIN_EMBEDDING_SPACE = createHash('sha256')
  .update(`builtin:${BUILTIN_EMBEDDING_MODEL}:last:instruct-v1:${BUILTIN_EMBEDDING_DIMS}`)
  .digest('hex')
  .slice(0, 32);

let builtinHealthCache: { checkedAt: number; deployed: boolean; statusCode: 'online' | 'not_ready' | 'missing'; httpStatus?: number } | null = null;

async function probeBuiltinEmbeddingDeployment(ctx: AppContext, force = false): Promise<{ deployed: boolean; statusText: string }> {
  const now = Date.now();
  const formatStatus = (c: NonNullable<typeof builtinHealthCache>) =>
    c.statusCode === 'online'
      ? ctx.t('emb.builtinOnline')
      : c.statusCode === 'not_ready'
        ? ctx.t('emb.builtinNotReady', { status: c.httpStatus ?? 0 })
        : ctx.t('emb.builtinMissing');
  if (!force && builtinHealthCache) {
    const ttl = builtinHealthCache.deployed ? 12_000 : 4_000;
    if (now - builtinHealthCache.checkedAt < ttl) {
      return { deployed: builtinHealthCache.deployed, statusText: formatStatus(builtinHealthCache) };
    }
  }
  try {
    const resp = await fetch(`${resolveBuiltinEmbeddingUrl(ctx)}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(1_800),
    });
    if (resp.ok) {
      builtinHealthCache = { checkedAt: now, deployed: true, statusCode: 'online' };
    } else {
      builtinHealthCache = { checkedAt: now, deployed: false, statusCode: 'not_ready', httpStatus: resp.status };
    }
  } catch {
    builtinHealthCache = { checkedAt: now, deployed: false, statusCode: 'missing' };
  }
  return { deployed: builtinHealthCache.deployed, statusText: formatStatus(builtinHealthCache) };
}

// Single platform fallback constants when neither endpoint, public catalog, nor manual override specifies limits
const DEFAULT_CONTEXT_TOKENS = 128_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
const DEFAULT_TIMEOUT_SECONDS = 180;

// ==================== External Public Catalog & Endpoint Metadata Cache (No hardcoded model list) ====================
const PUBLIC_CATALOG_URL = 'https://openrouter.ai/api/v1/models';
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const CATALOG_FAIL_COOLDOWN_MS = 10 * 60 * 1000;

type CatalogEntry = {
  id: string;
  tail: string;
  created: number;
  contextTokens: number;
  maxOutputTokens: number | null;
};

const publicCatalogCache: {
  entries: CatalogEntry[];
  fetchedAt: number;
  failedAt: number;
  inflight: Promise<void> | null;
} = {
  entries: [],
  fetchedAt: 0,
  failedAt: 0,
  inflight: null,
};

// Metadata reported directly by user's own gateway GET /models
const endpointModelMeta = new Map<string, { contextTokens?: number; maxOutputTokens?: number }>();

function extractPositiveInt(...candidates: unknown[]): number | undefined {
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n >= 256 && n <= 32_000_000) {
      return Math.round(n);
    }
  }
  return undefined;
}

function modelTailSegment(id: string): string {
  const clean = id.trim().toLowerCase().split(':')[0];
  const slash = clean.lastIndexOf('/');
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

async function refreshPublicCatalogIfNeeded(proxyUrl: string | null, force = false): Promise<void> {
  const now = Date.now();
  if (!force) {
    if (publicCatalogCache.fetchedAt > 0 && now - publicCatalogCache.fetchedAt < CATALOG_TTL_MS) return;
    if (publicCatalogCache.failedAt > 0 && now - publicCatalogCache.failedAt < CATALOG_FAIL_COOLDOWN_MS) return;
  }
  if (publicCatalogCache.inflight) return publicCatalogCache.inflight;

  publicCatalogCache.inflight = (async () => {
    const fetchCatalogOnce = async (useProxy: boolean) => {
      const opts = useProxy && proxyUrl ? { dispatcher: new ProxyAgent(proxyUrl) } : {};
      const res = await fetch(PUBLIC_CATALOG_URL, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(8_000),
        ...opts,
      } as RequestInit);
      if (!res.ok) throw new Error(`Catalog HTTP ${res.status}`);
      return (await res.json()) as { data?: Array<Record<string, unknown>> };
    };

    try {
      let body: { data?: Array<Record<string, unknown>> };
      try {
        body = await fetchCatalogOnce(Boolean(proxyUrl));
      } catch (firstErr) {
        if (proxyUrl) {
          body = await fetchCatalogOnce(false);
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
        const maxOut = extractPositiveInt(top.max_completion_tokens, raw.max_completion_tokens, raw.max_output_tokens) ?? null;
        parsed.push({
          id: raw.id,
          tail: modelTailSegment(raw.id),
          created: Number(raw.created ?? 0) || 0,
          contextTokens: ctxTok,
          maxOutputTokens: maxOut,
        });
      }
      if (parsed.length > 0) {
        publicCatalogCache.entries = parsed;
        publicCatalogCache.fetchedAt = Date.now();
        publicCatalogCache.failedAt = 0;
      }
    } catch {
      publicCatalogCache.failedAt = Date.now();
    } finally {
      publicCatalogCache.inflight = null;
    }
  })();

  return publicCatalogCache.inflight;
}

function stripDatedModelSuffix(s: string): string {
  return s
    .replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2}|latest|preview(?:-\d{2}-\d{2})?)$/, '')
    .replace(/(\d)-(\d)(?=-|$)/g, '$1.$2');
}

function matchFromPublicCatalog(modelId: string): CatalogEntry | null {
  const entries = publicCatalogCache.entries;
  if (!entries.length || !modelId.trim()) return null;
  const rawLower = modelId.trim().toLowerCase();
  const tail = modelTailSegment(rawLower);
  const normTail = stripDatedModelSuffix(tail);

  const exact = entries.find((e) => e.id.toLowerCase() === rawLower);
  if (exact) return exact;

  const byTail = entries.filter((e) => e.tail === tail);
  if (byTail.length) {
    return byTail.sort((a, b) => b.created - a.created)[0];
  }

  const byNormTail = entries.filter((e) => stripDatedModelSuffix(e.tail) === normTail);
  if (byNormTail.length) {
    return byNormTail.sort((a, b) => b.created - a.created)[0];
  }

  // Prefix match for dated snapshots or minor revisions
  const prefixMatches = entries.filter(
    (e) =>
      e.tail.startsWith(normTail + '-') ||
      e.tail.startsWith(normTail + '.') ||
      e.tail.startsWith(normTail + '_') ||
      (normTail.startsWith(e.tail + '-') && e.tail.length >= 6),
  );
  if (prefixMatches.length) {
    return prefixMatches.sort((a, b) => b.created - a.created)[0];
  }
  return null;
}

function resolveRowWindowSync(row: ModelRow): ResolvedModelWindow {
  const manualCtx = row.context_tokens && row.context_tokens > 0 ? Number(row.context_tokens) : 0;
  const manualOut = row.max_output_tokens && row.max_output_tokens > 0 ? Number(row.max_output_tokens) : 0;
  const epKey = `${row.base_url.toLowerCase()}::${row.model_id.toLowerCase()}`;
  const epMeta = endpointModelMeta.get(epKey);
  const catHit = matchFromPublicCatalog(row.model_id);

  let windowSource: 'manual' | 'endpoint' | 'catalog' | 'default' = 'default';
  if (manualCtx > 0 || manualOut > 0) windowSource = 'manual';
  else if (epMeta?.contextTokens || epMeta?.maxOutputTokens) windowSource = 'endpoint';
  else if (catHit) windowSource = 'catalog';

  const contextTokens =
    manualCtx ||
    epMeta?.contextTokens ||
    catHit?.contextTokens ||
    DEFAULT_CONTEXT_TOKENS;

  const rawMaxOut =
    manualOut ||
    epMeta?.maxOutputTokens ||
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
    tier: row.tier,
    contextTokens,
    maxOutputTokens,
    configuredContextTokens: manualCtx,
    configuredMaxOutputTokens: manualOut,
    matchedCatalogId: catHit?.id ?? null,
    windowSource,
    timeoutSeconds,
  };
}

// ==================== Embedding Helpers ====================
const embeddingLru = new Map<string, number[]>();
const EMBEDDING_LRU_MAX = 512;
let localEmbedPending = 0;

function sha256Short(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

function safeUnicodeSlice(text: string, maxChars: number): string {
  const normalized = text.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const codepoints = Array.from(normalized);
  if (codepoints.length <= maxChars) return normalized;
  return codepoints.slice(0, maxChars).join('').trim();
}

function lruGet(key: string): number[] | undefined {
  const hit = embeddingLru.get(key);
  if (!hit) return undefined;
  embeddingLru.delete(key);
  embeddingLru.set(key, hit);
  return [...hit];
}

function lruSet(key: string, vec: number[]) {
  if (embeddingLru.has(key)) embeddingLru.delete(key);
  else if (embeddingLru.size >= EMBEDDING_LRU_MAX) {
    const oldest = embeddingLru.keys().next().value;
    if (oldest) embeddingLru.delete(oldest);
  }
  embeddingLru.set(key, [...vec]);
}

function validateAndNormalizeVector(ctx: AppContext, vec: unknown, expectedDims?: number | null): number[] {
  if (!Array.isArray(vec) || vec.length < 8 || vec.length > 8192) {
    throw new Error(ctx.t('emb.badDims'));
  }
  if (expectedDims && expectedDims > 0 && vec.length !== expectedDims) {
    throw new Error(ctx.t('emb.dimsMismatch', { expected: expectedDims, got: vec.length }));
  }
  let normSq = 0;
  const out = new Array<number>(vec.length);
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) throw new Error(ctx.t('emb.nonFinite'));
    out[i] = v;
    normSq += v * v;
  }
  if (normSq === 0) throw new Error(ctx.t('emb.zeroVec'));
  const norm = Math.sqrt(normSq);
  for (let i = 0; i < out.length; i++) {
    out[i] /= norm;
  }
  return out;
}

function formatBuiltinQwenInput(text: string, inputType: EmbedInputType): string {
  if (text.startsWith('Instruct:')) return text;
  if (inputType === 'passage') return text;
  if (inputType === 'query') return QWEN3_QUERY_INSTRUCT + text;
  return QWEN3_CLUSTER_INSTRUCT + text;
}

function externalSpaceFor(row: ModelRow, dims: number): string {
  return sha256Short(
    JSON.stringify(['external-embedding-v1', row.profile_id, row.base_url, row.model_id, dims]),
  );
}

function fetchOptsWithProxy(proxyUrl: string | null, useProxy: boolean): Record<string, unknown> {
  if (useProxy && proxyUrl) {
    return { dispatcher: new ProxyAgent(proxyUrl) };
  }
  return {};
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(30_000, Math.round(sec * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) return Math.min(30_000, diff);
  }
  return null;
}

async function fetchWithTransientRetry(
  url: string,
  init: RequestInit,
  maxRetries = 3,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetch(url, init);
      if ((resp.status === 429 || resp.status === 502 || resp.status === 503 || resp.status === 504) && attempt < maxRetries) {
        const raMs = parseRetryAfterMs(resp.headers.get('retry-after'));
        const jitter = 0.85 + Math.random() * 0.3;
        const expMs = Math.min(15_000, Math.round(900 * Math.pow(2, attempt) * jitter));
        const waitMs = raMs ?? expMs;
        await resp.arrayBuffer().catch(() => {});
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      return resp;
    } catch (err) {
      lastErr = err;
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      const transient = /fetch failed|econnreset|etimedout|socket|und_err/.test(msg);
      if (transient && attempt < maxRetries) {
        const jitter = 0.85 + Math.random() * 0.3;
        await new Promise((r) => setTimeout(r, Math.min(10_000, Math.round(900 * Math.pow(2, attempt) * jitter))));
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

type RouteRow = {
  consumer_key: string;
  route_mode: 'tier' | 'profile';
  tier: string | null;
  profile_id: string | null;
  updated_at?: string;
};

type ConsumerMeta = {
  key: string;
  appId: string;
  title: string;
  description: string;
  defaultTier: ChatTier;
  group: 'system' | 'pipeline' | 'app';
  order: number;
};

function resolveConsumerKey(ctx: AppContext, explicitKey?: string): string {
  const clean = typeof explicitKey === 'string' ? explicitKey.trim() : '';
  if (clean) return clean;
  const callerRec = ctx.caller?.recordId;
  if (callerRec && callerRec.startsWith('pipeline:pipeline:')) {
    return `pipeline:${callerRec.slice('pipeline:pipeline:'.length)}`;
  }
  const callerApp = ctx.caller?.appId;
  if (callerApp && callerApp.trim()) return callerApp.trim();
  return 'agent';
}

async function resolveDefaultChatModelForTier(ctx: AppContext, tier: ChatTier): Promise<ModelRow> {
  const explicitDefault = await ctx.db.query(
    'SELECT * FROM agent_models WHERE enabled=true AND tier=$1 AND is_default=true ORDER BY updated_at DESC',
    [tier],
    1,
  );
  if (explicitDefault.rows[0]) return explicitDefault.rows[0] as unknown as ModelRow;
  if (tier === 'smart') {
    const anySmart = await ctx.db.query(
      "SELECT * FROM agent_models WHERE enabled=true AND tier='smart' ORDER BY updated_at DESC",
      [],
      1,
    );
    if (anySmart.rows[0]) return anySmart.rows[0] as unknown as ModelRow;
  }
  const fallbackChat = await ctx.db.query(
    "SELECT * FROM agent_models WHERE enabled=true AND tier IN ('smart','fast') ORDER BY CASE WHEN tier='smart' AND is_default=true THEN 0 WHEN is_default=true THEN 1 ELSE 2 END, updated_at DESC",
    [],
    1,
  );
  if (fallbackChat.rows[0]) return fallbackChat.rows[0] as unknown as ModelRow;
  throw new Error(ctx.t('err.noChatModel'));
}

async function resolveChatModel(
  ctx: AppContext,
  profileId?: string,
  tier: ChatTier = 'smart',
  options?: { consumerKey?: string; skipRoute?: boolean },
): Promise<ModelRow> {
  if (profileId) {
    const res = await ctx.db.query(
      "SELECT * FROM agent_models WHERE profile_id=$1 AND enabled=true AND tier IN ('smart','fast')",
      [profileId],
      1,
    );
    if (res.rows[0]) return res.rows[0] as unknown as ModelRow;
    throw new Error(ctx.t('err.chatProfileUnavail', { id: profileId }));
  }

  let effectiveTier: ChatTier = tier;
  const consumerKey = options?.consumerKey?.trim();
  if (!options?.skipRoute && consumerKey) {
    const routeRes = await ctx.db
      .query('SELECT consumer_key, route_mode, tier, profile_id FROM agent_routes WHERE consumer_key=$1', [consumerKey], 1)
      .catch(() => ({ rows: [] as Record<string, Json>[] }));
    const route = routeRes.rows[0] as unknown as RouteRow | undefined;
    if (route) {
      if (route.route_mode === 'profile' && route.profile_id) {
        const profRes = await ctx.db.query(
          "SELECT * FROM agent_models WHERE profile_id=$1 AND enabled=true AND tier IN ('smart','fast')",
          [route.profile_id],
          1,
        );
        if (profRes.rows[0]) return profRes.rows[0] as unknown as ModelRow;
        // Configured profile was deleted/disabled: fall back cleanly to module default tier
      } else if (route.route_mode === 'tier' && (route.tier === 'fast' || route.tier === 'smart')) {
        effectiveTier = route.tier;
      }
    }
  }
  return resolveDefaultChatModelForTier(ctx, effectiveTier);
}

function canonicalKeyFromDependent(fromKind: 'app' | 'record', fromId: string): string {
  if (fromKind === 'record' && fromId.startsWith('pipeline:pipeline:')) {
    return `pipeline:${fromId.slice('pipeline:pipeline:'.length)}`;
  }
  return fromId;
}

async function collectAiConsumers(ctx: AppContext): Promise<ConsumerMeta[]> {
  const byKey = new Map<string, ConsumerMeta>();
  byKey.set('agent', {
    key: 'agent',
    appId: 'agent',
    title: ctx.t('route.chatTitle'),
    description: ctx.t('route.chatDesc'),
    defaultTier: 'smart',
    group: 'system',
    order: 10,
  });

  const dependents = await ctx.graph.dependents().catch(() => []);
  let depOrder = 120;
  for (const dep of dependents) {
    const key = canonicalKeyFromDependent(dep.fromKind, dep.fromId);
    if (!key || byKey.has(key)) continue;
    const isPipeline = dep.fromKind === 'record' && dep.recordType === 'pipeline';
    byKey.set(key, {
      key,
      appId: dep.appId,
      title: dep.title || key,
      description:
        dep.description ||
        (isPipeline ? ctx.t('route.pipelineDesc') : ctx.t('route.depDesc', { via: dep.via || 'import' })),
      defaultTier: 'smart',
      group: isPipeline ? 'pipeline' : dep.fromKind === 'app' ? 'system' : 'app',
      order: isPipeline ? 200 + depOrder++ : depOrder++,
    });
  }

  const extBlocks = await ctx.extensions.blocks('agent.ai_consumer', { lang: ctx.language }).catch(() => []);
  for (const item of extBlocks) {
    const block = item.blocks as Record<string, unknown> | null;
    if (!block || typeof block !== 'object') continue;
    const rawList = Array.isArray(block.consumers) ? block.consumers : [block];
    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object') continue;
      const c = raw as Record<string, unknown>;
      const key = String(c.key ?? '').trim();
      if (!key) continue;
      const prev = byKey.get(key);
      const defaultTier: ChatTier = c.defaultTier === 'fast' ? 'fast' : 'smart';
      const group =
        c.group === 'pipeline' || key.startsWith('pipeline:')
          ? 'pipeline'
          : c.group === 'app'
            ? 'app'
            : prev?.group ?? 'system';
      byKey.set(key, {
        key,
        appId: String(c.appId || prev?.appId || item.appId || key),
        title: String(c.title || prev?.title || key),
        description: String(c.description || prev?.description || ''),
        defaultTier,
        group,
        order: typeof c.order === 'number' ? c.order : prev?.order ?? (group === 'pipeline' ? 200 : 100),
      });
    }
  }

  return [...byKey.values()].sort((a, b) => a.order - b.order || a.title.localeCompare(b.title, 'zh-CN'));
}

function tierBadgeLabel(ctx: AppContext, tier: ChatTier): string {
  return tier === 'fast' ? ctx.t('route.tierFastBadge') : ctx.t('route.tierSmartBadge');
}

function buildRouteView(
  ctx: AppContext,
  consumer: ConsumerMeta,
  route: RouteRow | undefined,
  enabledChatModels: ModelRow[],
  globalSmart: ModelRow | null,
  globalFast: ModelRow | null,
) {
  const byProfile = new Map(enabledChatModels.map((m) => [m.profile_id, m]));
  const pickGlobal = (t: ChatTier): ModelRow | null => (t === 'fast' ? globalFast ?? globalSmart : globalSmart ?? globalFast);

  let routeMode: 'default' | 'tier' | 'profile' = 'default';
  let overrideTier: ChatTier | null = null;
  let overrideProfileId: string | null = null;
  let effectiveModel: ModelRow | null = null;
  let effectiveTier: ChatTier = consumer.defaultTier;
  let fallbackWarning: string | null = null;
  let value = 'default';

  if (route?.route_mode === 'profile' && route.profile_id) {
    const hit = byProfile.get(route.profile_id);
    if (hit) {
      routeMode = 'profile';
      overrideProfileId = hit.profile_id;
      effectiveModel = hit;
      effectiveTier = hit.tier === 'fast' ? 'fast' : 'smart';
      value = `profile:${hit.profile_id}`;
    } else {
      fallbackWarning = ctx.t('route.fallbackWarn');
      effectiveModel = pickGlobal(consumer.defaultTier);
    }
  } else if (route?.route_mode === 'tier' && (route.tier === 'fast' || route.tier === 'smart')) {
    routeMode = 'tier';
    overrideTier = route.tier;
    effectiveTier = route.tier;
    effectiveModel = pickGlobal(route.tier);
    value = `tier:${route.tier}`;
  } else {
    effectiveModel = pickGlobal(consumer.defaultTier);
  }

  const defaultGlobal = pickGlobal(consumer.defaultTier);
  const fmtModel = (m: ModelRow | null) => (m ? `${m.name} (${m.model_id})` : ctx.t('route.unconfigured'));
  const options: Array<{ value: string; label: string }> = [
    {
      value: 'default',
      label: ctx.t('route.defaultLabel', { tier: tierBadgeLabel(ctx, consumer.defaultTier), model: defaultGlobal ? defaultGlobal.name : ctx.t('route.unconfigured') }),
    },
    {
      value: 'tier:fast',
      label: ctx.t('route.fastLabel', { model: globalFast ? globalFast.name : globalSmart ? ctx.t('route.followFast', { name: globalSmart.name }) : ctx.t('route.unconfigured') }),
    },
    {
      value: 'tier:smart',
      label: ctx.t('route.smartLabel', { model: globalSmart ? globalSmart.name : ctx.t('route.unconfigured') }),
    },
    ...enabledChatModels.map((m) => ({
      value: `profile:${m.profile_id}`,
      label: ctx.t('route.profileLabel', { name: m.name, modelId: m.model_id }),
    })),
  ];

  const effectiveLabel = effectiveModel
    ? ctx.t(effectiveTier === 'fast' ? 'route.effFast' : 'route.effSmart', { name: effectiveModel.name })
    : ctx.t('route.unconfigured');

  return {
    key: consumer.key,
    appId: consumer.appId,
    title: consumer.title,
    description: consumer.description,
    group: consumer.group,
    defaultTier: consumer.defaultTier,
    routeMode,
    overrideTier,
    overrideProfileId,
    value,
    configured: Boolean(effectiveModel),
    effectiveTier,
    effectiveProfileId: effectiveModel?.profile_id ?? '',
    effectiveModelName: effectiveModel?.name ?? '',
    effectiveModelId: effectiveModel?.model_id ?? '',
    effectiveSummary: fmtModel(effectiveModel),
    effectiveLabel,
    fallbackWarning,
    options,
  };
}

export async function list_routes(ctx: AppContext) {
  const [consumers, routesRes, modelsRes] = await Promise.all([
    collectAiConsumers(ctx),
    ctx.db.query('SELECT consumer_key, route_mode, tier, profile_id, updated_at FROM agent_routes', [], 200),
    ctx.db.query(
      "SELECT * FROM agent_models WHERE enabled=true AND tier IN ('smart','fast') ORDER BY CASE WHEN tier='smart' THEN 0 ELSE 1 END, is_default DESC, updated_at DESC",
      [],
      100,
    ),
  ]);
  const enabledChatModels = modelsRes.rows as unknown as ModelRow[];
  const globalSmart =
    enabledChatModels.find((m) => m.tier === 'smart' && m.is_default) ??
    enabledChatModels.find((m) => m.tier === 'smart') ??
    enabledChatModels[0] ??
    null;
  const globalFast =
    enabledChatModels.find((m) => m.tier === 'fast' && m.is_default) ?? globalSmart;
  const routeMap = new Map(
    (routesRes.rows as unknown as RouteRow[]).map((r) => [r.consumer_key, r]),
  );

  const items = consumers.map((c) => buildRouteView(ctx, c, routeMap.get(c.key), enabledChatModels, globalSmart, globalFast));
  return {
    items,
    models: enabledChatModels.map((m) => ({
      profileId: m.profile_id,
      name: m.name,
      modelId: m.model_id,
      tier: m.tier,
      isDefault: Boolean(m.is_default),
    })),
    defaults: {
      smart: globalSmart
        ? { profileId: globalSmart.profile_id, name: globalSmart.name, modelId: globalSmart.model_id }
        : null,
      fast: globalFast
        ? { profileId: globalFast.profile_id, name: globalFast.name, modelId: globalFast.model_id }
        : null,
    },
  };
}

export async function get_route(
  ctx: AppContext,
  input: { consumerKey: string; defaultTier?: ChatTier },
) {
  const consumerKey = String(input.consumerKey || '').trim();
  if (!consumerKey) throw new Error(ctx.t('route.keyRequired'));
  const all = await list_routes(ctx);
  const existing = all.items.find((it) => it.key === consumerKey);
  if (existing) {
    return { route: existing, models: all.models, defaults: all.defaults };
  }
  const [routeRes, modelsRes] = await Promise.all([
    ctx.db.query('SELECT consumer_key, route_mode, tier, profile_id FROM agent_routes WHERE consumer_key=$1', [consumerKey], 1),
    ctx.db.query(
      "SELECT * FROM agent_models WHERE enabled=true AND tier IN ('smart','fast') ORDER BY CASE WHEN tier='smart' THEN 0 ELSE 1 END, is_default DESC, updated_at DESC",
      [],
      100,
    ),
  ]);
  const enabledChatModels = modelsRes.rows as unknown as ModelRow[];
  const globalSmart =
    enabledChatModels.find((m) => m.tier === 'smart' && m.is_default) ??
    enabledChatModels.find((m) => m.tier === 'smart') ??
    enabledChatModels[0] ??
    null;
  const globalFast =
    enabledChatModels.find((m) => m.tier === 'fast' && m.is_default) ?? globalSmart;
  const fallbackConsumer: ConsumerMeta = {
    key: consumerKey,
    appId: consumerKey.startsWith('pipeline:') ? 'pipeline' : consumerKey,
    title: consumerKey,
    description: '',
    defaultTier: input.defaultTier === 'fast' ? 'fast' : 'smart',
    group: consumerKey.startsWith('pipeline:') ? 'pipeline' : 'app',
    order: 300,
  };
  return {
    route: buildRouteView(
      ctx,
      fallbackConsumer,
      routeRes.rows[0] as unknown as RouteRow | undefined,
      enabledChatModels,
      globalSmart,
      globalFast,
    ),
    models: all.models,
    defaults: all.defaults,
  };
}

export async function save_route(
  ctx: AppContext,
  input: {
    consumerKey: string;
    value?: string;
    mode?: 'default' | 'tier' | 'profile';
    tier?: ChatTier;
    profileId?: string;
    defaultTier?: ChatTier;
  },
) {
  const consumerKey = String(input.consumerKey || '').trim();
  if (!consumerKey) throw new Error(ctx.t('route.keyRequired'));

  let mode: 'default' | 'tier' | 'profile' = input.mode ?? 'default';
  let tier: ChatTier | null = input.tier === 'fast' ? 'fast' : input.tier === 'smart' ? 'smart' : null;
  let profileId: string | null = input.profileId?.trim() || null;

  if (typeof input.value === 'string' && input.value.trim()) {
    const v = input.value.trim();
    if (v === 'default') {
      mode = 'default';
      tier = null;
      profileId = null;
    } else if (v === 'tier:fast' || v === 'tier:smart') {
      mode = 'tier';
      tier = v === 'tier:fast' ? 'fast' : 'smart';
      profileId = null;
    } else if (v.startsWith('profile:')) {
      mode = 'profile';
      profileId = v.slice('profile:'.length).trim();
      tier = null;
    } else {
      throw new Error(ctx.t('route.invalidVal', { val: v }));
    }
  }

  if (mode === 'default') {
    await ctx.db.exec('DELETE FROM agent_routes WHERE consumer_key=$1', [consumerKey]);
  } else if (mode === 'tier') {
    if (tier !== 'fast' && tier !== 'smart') throw new Error(ctx.t('route.invalidTier'));
    await ctx.db.exec(
      `INSERT INTO agent_routes(consumer_key, route_mode, tier, profile_id, updated_at)
       VALUES ($1, 'tier', $2, NULL, clock_timestamp())
       ON CONFLICT (consumer_key) DO UPDATE SET route_mode='tier', tier=EXCLUDED.tier, profile_id=NULL, updated_at=clock_timestamp()`,
      [consumerKey, tier],
    );
  } else if (mode === 'profile') {
    if (!profileId) throw new Error(ctx.t('route.missingProfile'));
    const check = await ctx.db.query(
      "SELECT profile_id FROM agent_models WHERE profile_id=$1 AND enabled=true AND tier IN ('smart','fast')",
      [profileId],
      1,
    );
    if (!check.rows[0]) throw new Error(ctx.t('route.profileDisabled', { id: profileId }));
    await ctx.db.exec(
      `INSERT INTO agent_routes(consumer_key, route_mode, tier, profile_id, updated_at)
       VALUES ($1, 'profile', NULL, $2, clock_timestamp())
       ON CONFLICT (consumer_key) DO UPDATE SET route_mode='profile', tier=NULL, profile_id=EXCLUDED.profile_id, updated_at=clock_timestamp()`,
      [consumerKey, profileId],
    );
  }

  const next = await get_route(ctx, { consumerKey, defaultTier: input.defaultTier });
  return { ok: true, ...next };
}

async function resolveEmbeddingTarget(
  ctx: AppContext,
  profileId?: string,
  forceHealthProbe = false,
): Promise<
  | { mode: 'builtin'; builtinDeployed: true; builtinStatusText: string }
  | { mode: 'external'; row: ModelRow; builtinDeployed: boolean; builtinStatusText: string }
  | { mode: 'none'; builtinDeployed: false; builtinStatusText: string }
> {
  const builtin = await probeBuiltinEmbeddingDeployment(ctx, forceHealthProbe);

  if (profileId === 'builtin') {
    if (!builtin.deployed) {
      throw new Error(ctx.t('emb.builtinNotRunning'));
    }
    return { mode: 'builtin', builtinDeployed: true, builtinStatusText: builtin.statusText };
  }
  if (profileId) {
    const res = await ctx.db.query(
      "SELECT * FROM agent_models WHERE profile_id=$1 AND tier='embedding' AND enabled=true",
      [profileId],
      1,
    );
    if (!res.rows[0]) throw new Error(ctx.t('emb.extNotFound', { id: profileId }));
    return {
      mode: 'external',
      row: res.rows[0] as unknown as ModelRow,
      builtinDeployed: builtin.deployed,
      builtinStatusText: builtin.statusText,
    };
  }
  const assigned = await ctx.db.query(
    "SELECT * FROM agent_models WHERE tier='embedding' AND enabled=true AND is_default=true ORDER BY updated_at DESC",
    [],
    1,
  );
  if (assigned.rows[0]) {
    return {
      mode: 'external',
      row: assigned.rows[0] as unknown as ModelRow,
      builtinDeployed: builtin.deployed,
      builtinStatusText: builtin.statusText,
    };
  }
  if (builtin.deployed) {
    return { mode: 'builtin', builtinDeployed: true, builtinStatusText: builtin.statusText };
  }
  return { mode: 'none', builtinDeployed: false, builtinStatusText: builtin.statusText };
}

const calibrationMemCache = new Map<string, EmbeddingCalibration>();

async function loadSavedCalibration(ctx: AppContext, embeddingSpace: string): Promise<EmbeddingCalibration | null> {
  if (!embeddingSpace) return null;
  const mem = calibrationMemCache.get(embeddingSpace);
  if (mem) return mem;
  try {
    const res = await ctx.db.query(
      'SELECT * FROM embedding_calibrations WHERE embedding_space = $1',
      [embeddingSpace],
      1,
    );
    const r = res.rows[0];
    if (!r) return null;
    const cal: EmbeddingCalibration = {
      embeddingSpace: String(r.embedding_space),
      modelId: String(r.model_id),
      source: r.source === 'external' ? 'external' : 'builtin',
      dimensions: Number(r.dimensions),
      noiseMean: Number(r.noise_mean),
      hardNegMean: Number(r.hard_neg_mean),
      sameEventMean: Number(r.same_event_mean),
      crossLangMean: Number(r.cross_lang_mean),
      highThreshold: Number(r.high_threshold),
      lowThreshold: Number(r.low_threshold),
      crossLangOffset: Number(r.cross_lang_offset),
    };
    calibrationMemCache.set(embeddingSpace, cal);
    return cal;
  } catch {
    return null;
  }
}

export async function embedding_info(
  ctx: AppContext,
  input: { profileId?: string; refreshStatus?: boolean } = {},
): Promise<EmbeddingInfo> {
  const target = await resolveEmbeddingTarget(ctx, input.profileId, Boolean(input.refreshStatus));
  if (target.mode === 'none') {
    return {
      configured: false,
      builtinDeployed: false,
      builtinStatusText: target.builtinStatusText,
      source: 'none',
      profileId: '',
      name: ctx.t('emb.noModel'),
      modelId: '',
      dimensions: 0,
      maxTokens: 0,
      maxInputChars: 0,
      embeddingSpace: '',
      languageHint:
        ctx.t('emb.noModelHint'),
      calibration: null,
    };
  }
  if (target.mode === 'builtin') {
    const calibration = await loadSavedCalibration(ctx, BUILTIN_EMBEDDING_SPACE);
    return {
      configured: true,
      builtinDeployed: true,
      builtinStatusText: target.builtinStatusText,
      source: 'builtin',
      profileId: 'builtin',
      name: ctx.t('emb.builtinName'),
      modelId: BUILTIN_EMBEDDING_MODEL,
      dimensions: BUILTIN_EMBEDDING_DIMS,
      maxTokens: BUILTIN_MAX_TOKENS,
      maxInputChars: BUILTIN_MAX_CHARS,
      embeddingSpace: BUILTIN_EMBEDDING_SPACE,
      languageHint: ctx.t('emb.builtinHint'),
      calibration,
    };
  }
  const row = target.row;
  const dims = Number(row.dimensions ?? 0) || 1024;
  const ctxTok = row.context_tokens && row.context_tokens > 0 ? Number(row.context_tokens) : 8192;
  const space = externalSpaceFor(row, dims);
  const calibration = await loadSavedCalibration(ctx, space);
  return {
    configured: true,
    builtinDeployed: target.builtinDeployed,
    builtinStatusText: target.builtinStatusText,
    source: 'external',
    profileId: row.profile_id,
    name: row.name,
    modelId: row.model_id,
    dimensions: dims,
    maxTokens: ctxTok,
    maxInputChars: EXTERNAL_MAX_CHARS,
    embeddingSpace: space,
    languageHint: ctx.t('emb.extHint', { modelId: row.model_id, dims }),
    calibration,
  };
}

async function runBuiltinBatchEmbed(ctx: AppContext, formattedTexts: string[]): Promise<number[][]> {
  if (localEmbedPending >= 256) {
    throw new Error(ctx.t('emb.busy'));
  }
  localEmbedPending += 1;
  try {
    return await withEndpointPermit('builtin:embedding', 4, async () => {
      const resp = await fetch(`${resolveBuiltinEmbeddingUrl(ctx)}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: BUILTIN_EMBEDDING_MODEL,
        input: formattedTexts.length === 1 ? formattedTexts[0] : formattedTexts,
        encoding_format: 'float',
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      throw new Error(ctx.t('emb.httpErr', { status: resp.status, body: body.slice(0, 200) }));
    }
    const json = (await resp.json()) as {
      data?: Array<{ index?: number; embedding?: unknown }>;
      embedding?: unknown;
    };
    if (Array.isArray(json.data) && json.data.length === formattedTexts.length) {
      const sorted = [...json.data].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
      return sorted.map((item) => validateAndNormalizeVector(ctx, item.embedding, BUILTIN_EMBEDDING_DIMS));
    }
    if (formattedTexts.length === 1 && json.embedding) {
      return [validateAndNormalizeVector(ctx, json.embedding, BUILTIN_EMBEDDING_DIMS)];
    }
      throw new Error(ctx.t('emb.countMismatch'));
    });
  } finally {
    localEmbedPending -= 1;
  }
}

export async function embed(
  ctx: AppContext,
  input: {
    text?: string;
    texts?: string[];
    inputType?: EmbedInputType;
    profileId?: string;
    callerModule?: string;
    traceId?: string;
  },
): Promise<EmbedOutput> {
  const rawList = Array.isArray(input.texts)
    ? input.texts
    : typeof input.text === 'string'
      ? [input.text]
      : [];
  if (!rawList.length || rawList.length > 32) {
    throw new Error(ctx.t('emb.embedInputErr'));
  }

  const inputType: EmbedInputType =
    input.inputType === 'passage' || input.inputType === 'query' ? input.inputType : 'clustering';
  const startedAt = Date.now();
  const target = await resolveEmbeddingTarget(ctx, input.profileId);

  if (target.mode === 'none') {
    throw new Error(
      ctx.t('emb.noModelActive'),
    );
  }

  if (target.mode === 'builtin') {
    const formattedList = rawList.map((t) => {
      const s = safeUnicodeSlice(String(t ?? ''), BUILTIN_MAX_CHARS);
      if (!s) throw new Error(ctx.t('emb.emptyText'));
      return formatBuiltinQwenInput(s, inputType);
    });
    const embeddings: Array<number[] | null> = new Array(formattedList.length).fill(null);
    const missingIdx: number[] = [];
    let cachedCount = 0;
    for (let i = 0; i < formattedList.length; i++) {
      const cacheKey = `${BUILTIN_EMBEDDING_SPACE}:${sha256Short(formattedList[i])}`;
      const cached = lruGet(cacheKey);
      if (cached) {
        cachedCount += 1;
        embeddings[i] = cached;
      } else {
        missingIdx.push(i);
      }
    }
    if (missingIdx.length > 0) {
      const batchVecs = await runBuiltinBatchEmbed(ctx, missingIdx.map((i) => formattedList[i]));
      for (let j = 0; j < missingIdx.length; j++) {
        const idx = missingIdx[j];
        const vec = batchVecs[j];
        lruSet(`${BUILTIN_EMBEDDING_SPACE}:${sha256Short(formattedList[idx])}`, vec);
        embeddings[idx] = vec;
      }
    }
    const finalBuiltin = embeddings.map((v) => v!);
    const calibration = await loadSavedCalibration(ctx, BUILTIN_EMBEDDING_SPACE);
    return {
      configured: true,
      builtinDeployed: true,
      builtinStatusText: target.builtinStatusText,
      source: 'builtin',
      profileId: 'builtin',
      name: ctx.t('emb.builtinName'),
      modelId: BUILTIN_EMBEDDING_MODEL,
      dimensions: BUILTIN_EMBEDDING_DIMS,
      maxTokens: BUILTIN_MAX_TOKENS,
      maxInputChars: BUILTIN_MAX_CHARS,
      embeddingSpace: BUILTIN_EMBEDDING_SPACE,
      languageHint: ctx.t('emb.builtinHint'),
      calibration,
      embeddings: finalBuiltin,
      embedding: finalBuiltin[0],
      cachedCount,
      latencyMs: Date.now() - startedAt,
    };
  }

  // External bound OpenAI-compatible Embedding service
  const row = target.row;
  const cleaned = rawList.map((t) => {
    const s = safeUnicodeSlice(String(t ?? ''), EXTERNAL_MAX_CHARS);
    if (!s) throw new Error(ctx.t('emb.emptyText'));
    return s;
  });
  const knownDims = row.dimensions && row.dimensions > 0 ? Number(row.dimensions) : null;
  const tentativeSpace = knownDims ? externalSpaceFor(row, knownDims) : null;

  const embeddings: Array<number[] | null> = new Array(cleaned.length).fill(null);
  const missingIndices: number[] = [];
  let cachedCount = 0;

  if (tentativeSpace) {
    for (let i = 0; i < cleaned.length; i++) {
      const hit = lruGet(`${tentativeSpace}:${sha256Short(cleaned[i])}`);
      if (hit) {
        embeddings[i] = hit;
        cachedCount += 1;
      } else {
        missingIndices.push(i);
      }
    }
  } else {
    for (let i = 0; i < cleaned.length; i++) missingIndices.push(i);
  }

  let actualDims = knownDims ?? 0;
  if (missingIndices.length > 0) {
    const callId = randomUUID();
    const apiKey = row.secret_name ? await ctx.secrets.get(row.secret_name) : null;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (apiKey) headers['authorization'] = `Bearer ${apiKey}`;
    const proxyOpts = fetchOptsWithProxy(ctx.proxyUrl, Boolean(row.use_proxy));
    const batchInputs = missingIndices.map((idx) => cleaned[idx]);

    const extConcurrency = row.max_concurrency && row.max_concurrency > 0 ? row.max_concurrency : 32;
    try {
      const resp = await withEndpointPermit(`ext:${row.profile_id}`, extConcurrency, () =>
        fetchWithTransientRetry(`${row.base_url}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: row.model_id,
          input: batchInputs.length === 1 ? batchInputs[0] : batchInputs,
          encoding_format: 'float',
          ...(knownDims ? { dimensions: knownDims } : {}),
        }),
          signal: AbortSignal.timeout(25_000),
          ...proxyOpts,
        } as RequestInit),
      );

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(ctx.t('emb.extHttpErr', { status: resp.status, body: errText.slice(0, 300) }));
      }
      const data = (await resp.json()) as {
        data?: Array<{ index?: number; embedding?: unknown }>;
        usage?: { prompt_tokens?: number; total_tokens?: number };
      };
      const arr = Array.isArray(data.data) ? data.data : [];
      if (arr.length !== batchInputs.length) {
        throw new Error(ctx.t('emb.extCountMismatch', { req: batchInputs.length, got: arr.length }));
      }
      const sorted = [...arr].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
      for (let j = 0; j < sorted.length; j++) {
        const vec = validateAndNormalizeVector(ctx, sorted[j].embedding, knownDims);
        actualDims = vec.length;
        embeddings[missingIndices[j]] = vec;
      }

      if (!knownDims && actualDims > 0) {
        await ctx.db.exec('UPDATE agent_models SET dimensions=$1, updated_at=clock_timestamp() WHERE profile_id=$2', [
          actualDims,
          row.profile_id,
        ]);
      }

      const space = externalSpaceFor(row, actualDims);
      for (const idx of missingIndices) {
        lruSet(`${space}:${sha256Short(cleaned[idx])}`, embeddings[idx]!);
      }

      const promptTokens = Number(data.usage?.prompt_tokens ?? data.usage?.total_tokens ?? 0);
      await ctx.db.exec(
        `INSERT INTO agent_usage(call_id, profile_id, tier, caller_module, trace_id, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, latency_ms, status)
         VALUES ($1,$2,'embedding',$3,$4,$5,0,0,0,$6,'ok')`,
        [callId, row.profile_id, input.callerModule ?? ctx.appId, input.traceId ?? null, promptTokens, Date.now() - startedAt],
      );
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      await ctx.db.exec(
        `INSERT INTO agent_usage(call_id, profile_id, tier, caller_module, trace_id, latency_ms, status, error_message)
         VALUES ($1,$2,'embedding',$3,$4,$5,'error',$6)`,
        [callId, row.profile_id, input.callerModule ?? ctx.appId, input.traceId ?? null, Date.now() - startedAt, errMsg.slice(0, 1000)],
      );
      throw error;
    }
  }

  const finalSpace = externalSpaceFor(row, actualDims);
  const finalVecs = embeddings.map((v) => v!);
  const ctxTok = row.context_tokens && row.context_tokens > 0 ? Number(row.context_tokens) : 8192;
  const calibration = await loadSavedCalibration(ctx, finalSpace);
  return {
    configured: true,
    builtinDeployed: target.builtinDeployed,
    builtinStatusText: target.builtinStatusText,
    source: 'external',
    profileId: row.profile_id,
    name: row.name,
    modelId: row.model_id,
    dimensions: actualDims,
    maxTokens: ctxTok,
    maxInputChars: EXTERNAL_MAX_CHARS,
    embeddingSpace: finalSpace,
    languageHint: ctx.t('emb.extHintShort', { modelId: row.model_id, dims: actualDims }),
    calibration,
    embeddings: finalVecs,
    embedding: finalVecs[0],
    cachedCount,
    latencyMs: Date.now() - startedAt,
  };
}

const CALIBRATION_ANCHOR_TEXTS: readonly string[] = [
  '维信诺宣布总投资550亿元的合肥第8.6代ViP AMOLED生产线今日正式点亮投产，面向笔电与车载中尺寸OLED显示市场。',
  '合肥第8.6代ViP AMOLED面板产线今日正式投产，维信诺采用无掩膜光刻像素化技术发力笔记本电脑与汽车显示应用。',
  'Visionox lights up its $7.6 billion Gen-8.6 ViP AMOLED production line in Hefei today, targeting laptop and automotive OLED displays.',
  '京东方发布年度业绩预告称全年归母净利润大幅增长125%，韩国三星显示与LG长期主导全球OLED面板技术周期。',
  'The Bank of Japan voted 8-1 today to keep its benchmark short-term policy interest rate unchanged at 0.25%, Governor Kazuo Ueda announced.',
  'Governor Kazuo Ueda confirmed Japan central bank maintained its 0.25% policy interest rate following an 8-to-1 monetary policy board vote.',
  '日本央行今日以8比1投票结果决定维持0.25%政策利率不变，行长植田和男出席货币政策新闻发布会。',
  'The European Central Bank cut its deposit facility interest rate by 25 basis points to 3.00% in Frankfurt amid cooling eurozone inflation.',
  '将新鲜熟透的番茄切块与土鸡蛋快速翻炒收汁，撒入少许海盐与葱花即可装盘上桌。',
  'NASA James Webb Space Telescope captures mid-infrared atmospheric water vapor spectrum of a rocky exoplanet 120 light-years from Earth.',
];

function dotCosine(a: number[], b: number[]): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
}

/**
 * Automatic Vector Space Calibration Probe:
 * Measures the exact geometry (unrelated noise baseline, same-industry hard negative ceiling,
 * monolingual same-event peak, and cross-lingual alignment offset) of ANY active or specified embedding model,
 * persisting the derived thresholds into app_data.embedding_calibrations so non-technical users never tune numbers.
 */
export async function calibrate_embedding(
  ctx: AppContext,
  input: { profileId?: string; force?: boolean } = {},
): Promise<EmbeddingCalibration> {
  const info = await embedding_info(ctx, { profileId: input.profileId });
  if (!info.configured || info.source === 'none') {
    throw new Error(ctx.t('emb.noAvail'));
  }
  if (!input.force && info.calibration) {
    return info.calibration;
  }

  const embOut = await embed(ctx, {
    profileId: input.profileId,
    texts: [...CALIBRATION_ANCHOR_TEXTS],
    inputType: 'clustering',
    callerModule: 'agent_calibration',
  });
  const v = embOut.embeddings;

  const sameEventMean = (dotCosine(v[0], v[1]) + dotCosine(v[4], v[5])) / 2;
  const crossLangMean = (dotCosine(v[0], v[2]) + dotCosine(v[4], v[6])) / 2;
  const hardNegMean = (dotCosine(v[0], v[3]) + dotCosine(v[4], v[7])) / 2;
  const noiseMean =
    (dotCosine(v[0], v[8]) + dotCosine(v[4], v[9]) + dotCosine(v[2], v[9]) + dotCosine(v[6], v[8])) / 4;

  const span = Math.max(0.055, sameEventMean - hardNegMean);
  const rawHigh = hardNegMean + 0.72 * span;
  const highThreshold = Number(
    Math.min(sameEventMean - 0.012, Math.max(hardNegMean + 0.032, rawHigh)).toFixed(4),
  );
  const rawLow = Math.max(
    noiseMean + 0.4 * Math.max(0.02, hardNegMean - noiseMean),
    hardNegMean - 0.08 * span,
  );
  const lowThreshold = Number(Math.min(highThreshold - 0.045, Math.max(0.15, rawLow)).toFixed(4));
  const crossLangOffset = Number(
    Math.max(0, Math.min(0.22, sameEventMean - crossLangMean)).toFixed(4),
  );

  const cal: EmbeddingCalibration = {
    embeddingSpace: embOut.embeddingSpace,
    modelId: embOut.modelId,
    source: embOut.source === 'external' ? 'external' : 'builtin',
    dimensions: embOut.dimensions,
    noiseMean: Number(noiseMean.toFixed(4)),
    hardNegMean: Number(hardNegMean.toFixed(4)),
    sameEventMean: Number(sameEventMean.toFixed(4)),
    crossLangMean: Number(crossLangMean.toFixed(4)),
    highThreshold,
    lowThreshold,
    crossLangOffset,
  };

  await ctx.db.exec(
    `INSERT INTO embedding_calibrations(
       embedding_space, model_id, source, dimensions,
       noise_mean, hard_neg_mean, same_event_mean, cross_lang_mean,
       high_threshold, low_threshold, cross_lang_offset, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,clock_timestamp())
     ON CONFLICT (embedding_space) DO UPDATE SET
       model_id=EXCLUDED.model_id,
       source=EXCLUDED.source,
       dimensions=EXCLUDED.dimensions,
       noise_mean=EXCLUDED.noise_mean,
       hard_neg_mean=EXCLUDED.hard_neg_mean,
       same_event_mean=EXCLUDED.same_event_mean,
       cross_lang_mean=EXCLUDED.cross_lang_mean,
       high_threshold=EXCLUDED.high_threshold,
       low_threshold=EXCLUDED.low_threshold,
       cross_lang_offset=EXCLUDED.cross_lang_offset,
       updated_at=clock_timestamp()`,
    [
      cal.embeddingSpace,
      cal.modelId,
      cal.source,
      cal.dimensions,
      cal.noiseMean,
      cal.hardNegMean,
      cal.sameEventMean,
      cal.crossLangMean,
      cal.highThreshold,
      cal.lowThreshold,
      cal.crossLangOffset,
    ],
  );

  calibrationMemCache.set(cal.embeddingSpace, cal);
  return cal;
}

async function switchEmbeddingProfile(ctx: AppContext, targetId: string): Promise<EmbeddingInfo> {
  if (targetId === 'builtin') {
    const builtin = await probeBuiltinEmbeddingDeployment(ctx, true);
    if (!builtin.deployed) {
      throw new Error(ctx.t('emb.builtinNotRunning'));
    }
    await ctx.db.exec("UPDATE agent_models SET is_default=false, updated_at=clock_timestamp() WHERE tier='embedding'");
    await calibrate_embedding(ctx, { profileId: 'builtin' }).catch(() => {});
    return embedding_info(ctx, { refreshStatus: true });
  }
  const ex = await ctx.db.query(
    "SELECT profile_id FROM agent_models WHERE profile_id=$1 AND tier='embedding'",
    [targetId],
    1,
  );
  if (!ex.rows[0]) throw new Error(ctx.t('emb.extNotFound', { id: targetId }));
  await ctx.db.exec("UPDATE agent_models SET is_default=false, updated_at=clock_timestamp() WHERE tier='embedding'");
  await ctx.db.exec(
    "UPDATE agent_models SET is_default=true, enabled=true, updated_at=clock_timestamp() WHERE profile_id=$1",
    [targetId],
  );
  await calibrate_embedding(ctx, { profileId: targetId }).catch(() => {});
  return embedding_info(ctx, {});
}

export async function select_slot(
  ctx: AppContext,
  input: { slot: 'smart' | 'fast' | 'embedding'; profileId: string },
) {
  const slot = input.slot;
  const targetId = String(input.profileId || '').trim();
  if (!targetId) throw new Error(ctx.t('route.missingProfile'));

  if (slot === 'embedding') {
    const emb = await switchEmbeddingProfile(ctx, targetId);
    return { ok: true, slot, activeEmbedding: emb };
  }

  if (slot === 'fast' && targetId === '__follow_smart__') {
    await ctx.db.exec("UPDATE agent_models SET is_default=false, updated_at=clock_timestamp() WHERE tier='fast'");
    const info = await model_info(ctx, { tier: 'fast' });
    return { ok: true, slot, followsSmart: true, model: info };
  }

  const res = await ctx.db.query(
    "SELECT * FROM agent_models WHERE profile_id=$1 AND tier IN ('smart','fast')",
    [targetId],
    1,
  );
  const row = res.rows[0] as unknown as ModelRow | undefined;
  if (!row) throw new Error(ctx.t('err.chatProfileUnavail', { id: targetId }));

  if (slot === 'smart') {
    await ctx.db.exec("UPDATE agent_models SET is_default=false, updated_at=clock_timestamp() WHERE tier='smart'");
    await ctx.db.exec(
      "UPDATE agent_models SET tier='smart', is_default=true, enabled=true, updated_at=clock_timestamp() WHERE profile_id=$1",
      [targetId],
    );
    const info = await model_info(ctx, { tier: 'smart' });
    return { ok: true, slot, model: info };
  }

  // slot === 'fast'
  if (row.tier === 'smart' && row.is_default) {
    // Active smart default selected for fast => follow smart cleanly without breaking smart!
    await ctx.db.exec("UPDATE agent_models SET is_default=false, updated_at=clock_timestamp() WHERE tier='fast'");
    const info = await model_info(ctx, { tier: 'fast' });
    return { ok: true, slot, followsSmart: true, model: info };
  }

  await ctx.db.exec("UPDATE agent_models SET is_default=false, updated_at=clock_timestamp() WHERE tier='fast'");
  await ctx.db.exec(
    "UPDATE agent_models SET tier='fast', is_default=true, enabled=true, updated_at=clock_timestamp() WHERE profile_id=$1",
    [targetId],
  );
  const info = await model_info(ctx, { tier: 'fast' });
  return { ok: true, slot, followsSmart: false, model: info };
}

// ==================== Model Capabilities & Endpoint Model Discovery ====================

const probedEndpointsAt = new Map<string, number>();

async function probeEndpointModelsLazily(ctx: AppContext, rows: ModelRow[]): Promise<void> {
  const now = Date.now();
  const seenUrls = new Set<string>();
  for (const row of rows) {
    if (!row.base_url || row.tier === 'embedding') continue;
    const key = row.base_url.toLowerCase();
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);
    const last = probedEndpointsAt.get(key) ?? 0;
    if (now - last < CATALOG_TTL_MS) continue;
    probedEndpointsAt.set(key, now);
    await discover_models(ctx, { reuseProfileId: row.profile_id }).catch(() => {});
  }
}

export async function model_info(
  ctx: AppContext,
  input: { profileId?: string; tier?: ChatTier; callerModule?: string; refreshCatalog?: boolean } = {},
): Promise<ResolvedModelWindow> {
  const tier: ChatTier = input.tier === 'fast' ? 'fast' : 'smart';
  const hasCaller = Boolean(input.callerModule?.trim() || ctx.caller?.appId || ctx.caller?.recordId);
  const consumerKey = hasCaller ? resolveConsumerKey(ctx, input.callerModule) : undefined;
  let row: ModelRow | null = null;
  try {
    row = await resolveChatModel(ctx, input.profileId, tier, { consumerKey, skipRoute: !hasCaller });
  } catch {
    return {
      configured: false,
      profileId: '',
      name: '',
      modelId: '',
      tier,
      contextTokens: DEFAULT_CONTEXT_TOKENS,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      configuredContextTokens: 0,
      configuredMaxOutputTokens: 0,
      matchedCatalogId: null,
      windowSource: 'default',
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    };
  }
  await Promise.all([
    refreshPublicCatalogIfNeeded(ctx.proxyUrl, Boolean(input.refreshCatalog)).catch(() => {}),
    probeEndpointModelsLazily(ctx, [row]).catch(() => {}),
  ]);
  return resolveRowWindowSync(row);
}

export async function discover_models(
  ctx: AppContext,
  input: {
    baseUrl?: string;
    protocol?: 'openai' | 'anthropic';
    apiKey?: string;
    reuseProfileId?: string;
    useProxy?: boolean;
  },
) {
  let baseUrl = String(input.baseUrl ?? '').trim().replace(/\/+$/, '');
  let protocol: 'openai' | 'anthropic' = input.protocol === 'anthropic' ? 'anthropic' : 'openai';
  let useProxy = Boolean(input.useProxy);
  let apiKey: string | null = input.apiKey?.trim() ? input.apiKey.trim() : null;

  if (input.reuseProfileId) {
    const res = await ctx.db.query('SELECT * FROM agent_models WHERE profile_id=$1', [input.reuseProfileId], 1);
    const row = res.rows[0] as unknown as ModelRow | undefined;
    if (row) {
      if (!baseUrl) baseUrl = row.base_url;
      if (!input.protocol) protocol = row.protocol;
      if (input.useProxy === undefined) useProxy = Boolean(row.use_proxy);
      if (!apiKey && row.secret_name) {
        apiKey = await ctx.secrets.get(row.secret_name);
      }
    }
  }
  if (!baseUrl) throw new Error(ctx.t('err.baseUrlRequired'));

  await refreshPublicCatalogIfNeeded(ctx.proxyUrl, false).catch(() => {});

  const headers: Record<string, string> = { accept: 'application/json' };
  if (protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) headers['x-api-key'] = apiKey;
  } else if (apiKey) {
    headers['authorization'] = `Bearer ${apiKey}`;
  }

  const proxyOpts = fetchOptsWithProxy(ctx.proxyUrl, useProxy);
  const resp = await fetch(`${baseUrl}/models`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(10_000),
    ...proxyOpts,
  } as RequestInit);

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(ctx.t('err.fetchModelsFailed', { status: resp.status, body: body.slice(0, 160) }));
  }

  const json = (await resp.json()) as { data?: unknown; models?: unknown };
  const rawArr = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];

  const discovered: Array<{
    id: string;
    contextTokens: number | null;
    maxOutputTokens: number | null;
    source: 'endpoint' | 'catalog' | 'unknown';
  }> = [];

  const seen = new Set<string>();
  for (const item of rawArr) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawId = typeof obj.id === 'string' ? obj.id.trim() : typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);

    const top = (obj.top_provider as Record<string, unknown> | undefined) ?? {};
    const epCtx = extractPositiveInt(
      obj.context_length,
      obj.max_model_len,
      obj.context_window,
      obj.input_token_limit,
      top.context_length,
    );
    const epOut = extractPositiveInt(
      obj.max_completion_tokens,
      obj.max_output_tokens,
      obj.output_token_limit,
      top.max_completion_tokens,
    );

    if (epCtx || epOut) {
      endpointModelMeta.set(`${baseUrl.toLowerCase()}::${rawId.toLowerCase()}`, {
        ...(epCtx ? { contextTokens: epCtx } : {}),
        ...(epOut ? { maxOutputTokens: epOut } : {}),
      });
    }

    const cat = !epCtx ? matchFromPublicCatalog(rawId) : null;
    discovered.push({
      id: rawId,
      contextTokens: epCtx ?? cat?.contextTokens ?? null,
      maxOutputTokens: epOut ?? cat?.maxOutputTokens ?? null,
      source: epCtx ? 'endpoint' : cat ? 'catalog' : 'unknown',
    });
  }

  discovered.sort((a, b) => a.id.localeCompare(b.id));
  return {
    baseUrl,
    count: discovered.length,
    catalogCachedCount: publicCatalogCache.entries.length,
    models: discovered,
  };
}

// ==================== Progressive Action Gateway ====================

export async function discover(ctx: AppContext, input: { appId?: string; query?: string }) {
  const [actions, skills] = await Promise.all([
    ctx.actions.list({ publicOnly: true, appId: input.appId, query: input.query }),
    ctx.skills.list({ appId: input.appId, query: input.query }),
  ]);
  if (!input.appId && !input.query) {
    const byMod = new Map<string, { id: string; name: string; publicActions: number; skills: number }>();
    for (const a of actions) {
      const cur = byMod.get(a.appId) ?? { id: a.appId, name: a.appName, publicActions: 0, skills: 0 };
      cur.publicActions += 1;
      byMod.set(a.appId, cur);
    }
    for (const s of skills) {
      const cur = byMod.get(s.appId) ?? { id: s.appId, name: s.appName, publicActions: 0, skills: 0 };
      cur.skills += 1;
      byMod.set(s.appId, cur);
    }
    return {
      level: 'apps',
      hint: 'Pass appId or query to inspect that app\'s public actions and skill summaries; call read_skill to read a full skill guide.',
      apps: [...byMod.values()],
    };
  }
  return {
    level: 'app_detail',
    actions: actions.map((a) => ({
      actionId: a.actionId,
      title: a.title,
      description: a.description,
      uiHint: a.uiHint ?? null,
      requiresSkills: a.requiresSkills ?? [],
      inputSchema: a.inputSchema,
    })),
    skills: skills.map((s) => ({
      uri: s.uri,
      appId: s.appId,
      skillId: s.skillId,
      title: s.title,
      whenToUse: s.whenToUse,
    })),
  };
}

const SESSION_SKILL_TTL_MS = 30 * 60 * 1000;
const sessionReadSkills = new Map<string, { skills: Set<string>; expiresAt: number }>();

export function markSessionSkillRead(sessionKey: string, uri: string) {
  const now = Date.now();
  let entry = sessionReadSkills.get(sessionKey);
  if (!entry || entry.expiresAt <= now) {
    entry = { skills: new Set(), expiresAt: now + SESSION_SKILL_TTL_MS };
    sessionReadSkills.set(sessionKey, entry);
  } else {
    entry.expiresAt = now + SESSION_SKILL_TTL_MS;
  }
  entry.skills.add(uri);
}

export async function checkSessionSkillGate(ctx: AppContext, sessionKey: string, actionId: string) {
  const actions = await ctx.actions.list({ publicOnly: true });
  const target = actions.find((a) => a.actionId === actionId);
  const req = target?.requiresSkills ?? [];
  if (!req.length) return null;
  const now = Date.now();
  const entry = sessionReadSkills.get(sessionKey);
  const readSet = entry && entry.expiresAt > now ? entry.skills : undefined;
  const missing = req.filter((u) => !readSet?.has(u));
  if (!missing.length) return null;
  const [m, s] = missing[0].split('/');
  return {
    error: 'SKILL_REQUIRED',
    message: `Read the required skill(s) before invoking ${actionId}: ${missing.join(', ')}`,
    requiredSkills: missing,
    requiredAction: { tool: 'read_skill', arguments: { appId: m, skillId: s } },
  };
}

export async function read_skill(ctx: AppContext, input: { appId: string; skillId: string }) {
  const res = await ctx.skills.read(input.appId, input.skillId);
  const callerKey = ctx.caller?.recordId || ctx.caller?.appId || 'internal';
  markSessionSkillRead('invoke:' + callerKey, `${input.appId}/${input.skillId}`);
  return res;
}

export async function invoke(
  ctx: AppContext,
  input: { actionId: string; input?: Json },
  options?: { sessionKey?: string },
) {
  const allowed = await ctx.actions.list({ publicOnly: true });
  const target = allowed.find((a) => a.actionId === input.actionId);
  if (!target) {
    throw new Error(`Public action not found or not exposed (public: true): ${input.actionId}`);
  }
  const callerKey = ctx.caller?.recordId || ctx.caller?.appId || 'internal';
  const gateKey = options?.sessionKey || 'invoke:' + callerKey;
  const blocked = await checkSessionSkillGate(ctx, gateKey, target.actionId);
  if (blocked) {
    throw new Error(blocked.message);
  }
  const result = await ctx.actions.call(input.actionId, (input.input ?? {}) as Json);
  return {
    actionId: target.actionId,
    title: target.title,
    uiHint: target.uiHint ?? null,
    result,
  };
}

// ==================== Model Registry & Usage ====================

export async function list_models(ctx: AppContext, input: { enabledOnly?: boolean } = {}) {
  const sql = input.enabledOnly
    ? 'SELECT * FROM agent_models WHERE enabled=true ORDER BY tier ASC, is_default DESC, updated_at DESC'
    : 'SELECT * FROM agent_models ORDER BY tier ASC, is_default DESC, updated_at DESC';
  const res = await ctx.db.query(sql, [], 100);
  const typedRows = res.rows as unknown as ModelRow[];
  await Promise.all([
    refreshPublicCatalogIfNeeded(ctx.proxyUrl, false).catch(() => {}),
    probeEndpointModelsLazily(ctx, typedRows).catch(() => {}),
  ]);
  const items = res.rows.map((r) => {
    const row = r as unknown as ModelRow;
    if (row.tier === 'embedding') {
      return {
        ...r,
        has_api_key: Boolean(row.secret_name),
        effective_context_tokens: row.context_tokens && row.context_tokens > 0 ? row.context_tokens : null,
        effective_max_output_tokens: null,
        window_source: row.context_tokens && row.context_tokens > 0 ? 'manual' : null,
        matched_catalog_id: null,
      };
    }
    const win = resolveRowWindowSync(row);
    return {
      ...r,
      has_api_key: Boolean(row.secret_name),
      effective_context_tokens: win.contextTokens,
      effective_max_output_tokens: win.maxOutputTokens,
      window_source: win.windowSource,
      matched_catalog_id: win.matchedCatalogId,
    };
  });
  const [activeEmbedding, smartInfo, fastInfo] = await Promise.all([
    embedding_info(ctx, {}),
    model_info(ctx, { tier: 'smart' }),
    model_info(ctx, { tier: 'fast' }),
  ]);
  const hasExplicitFastDefault = typedRows.some((r) => r.enabled && r.tier === 'fast' && r.is_default);
  return {
    items,
    activeEmbedding,
    activeSlots: {
      smart: smartInfo,
      fast: {
        ...fastInfo,
        followsSmart: Boolean(smartInfo.configured && !hasExplicitFastDefault),
      },
      embedding: activeEmbedding,
    },
    catalogStatus: {
      cachedModels: publicCatalogCache.entries.length,
      fetchedAt: publicCatalogCache.fetchedAt || null,
    },
  };
}

function inferProviderShortName(baseUrl: string): string {
  const u = baseUrl.toLowerCase();
  if (u.includes('deepseek')) return 'DeepSeek';
  if (u.includes('siliconflow')) return 'SiliconFlow';
  if (u.includes('openrouter')) return 'OpenRouter';
  if (u.includes('anthropic')) return 'Anthropic';
  if (u.includes('openai.com')) return 'OpenAI';
  if (u.includes('dashscope') || u.includes('aliyuncs')) return 'DashScope';
  if (u.includes('volces.com')) return 'Volcengine Ark';
  if (u.includes('11434') || u.includes('ollama')) return 'Ollama';
  try {
    return new URL(baseUrl).hostname.replace(/^api\./, '');
  } catch {
    return 'AI';
  }
}

export async function save_model(
  ctx: AppContext,
  input: {
    profileId?: string;
    name?: string;
    protocol: 'openai' | 'anthropic';
    baseUrl: string;
    modelId: string;
    apiKey?: string;
    reuseProfileId?: string;
    tier?: ModelTier;
    dimensions?: number;
    contextTokens?: number | null;
    maxOutputTokens?: number | null;
    timeoutSeconds?: number | null;
    maxConcurrency?: number | null;
    isDefault?: boolean;
    useProxy?: boolean;
    enabled?: boolean;
  },
) {
  const tier: ModelTier =
    input.tier === 'embedding' ? 'embedding' : input.tier === 'fast' ? 'fast' : 'smart';
  if (tier === 'embedding' && input.protocol !== 'openai') {
    throw new Error(ctx.t('emb.extOpenAiOnly'));
  }
  const cleanBaseUrl = String(input.baseUrl ?? '').trim().replace(/\/+$/, '');
  const cleanModelId = String(input.modelId ?? '').trim();
  if (!cleanBaseUrl) throw new Error(ctx.t('err.baseUrlRequired'));
  if (!cleanModelId) throw new Error(ctx.t('err.modelIdRequired'));

  const modelTail = cleanModelId.split('/').pop() || cleanModelId;
  const rawSlug = modelTail.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').toLowerCase().slice(0, 26) || 'model';
  const profileId = input.profileId?.trim()
    ? input.profileId.trim().replace(/[^a-z0-9_-]/gi, '_').toLowerCase()
    : `${tier}_${rawSlug}_${randomUUID().replace(/-/g, '').slice(0, 4)}`;
  const displayName = input.name?.trim()
    ? input.name.trim()
    : `${inferProviderShortName(cleanBaseUrl)} · ${modelTail}`;
  const isDefault = input.isDefault ?? true;
  const dims =
    tier === 'embedding' && input.dimensions && Number(input.dimensions) > 0
      ? Math.round(Number(input.dimensions))
      : null;
  const contextTokens =
    input.contextTokens !== undefined && input.contextTokens !== null && Number(input.contextTokens) > 0
      ? Math.max(512, Math.min(32_000_000, Math.round(Number(input.contextTokens))))
      : null;
  const maxOutputTokens =
    tier !== 'embedding' &&
    input.maxOutputTokens !== undefined &&
    input.maxOutputTokens !== null &&
    Number(input.maxOutputTokens) > 0
      ? Math.max(256, Math.min(1_000_000, Math.round(Number(input.maxOutputTokens))))
      : null;
  const timeoutSeconds =
    input.timeoutSeconds !== undefined && input.timeoutSeconds !== null && Number(input.timeoutSeconds) >= 10
      ? Math.min(600, Math.round(Number(input.timeoutSeconds)))
      : null;
  const maxConcurrency =
    input.maxConcurrency !== undefined && input.maxConcurrency !== null && Number(input.maxConcurrency) >= 1
      ? Math.min(256, Math.round(Number(input.maxConcurrency)))
      : null;

  const secretName = `agent_${profileId.replace(/[^a-z0-9_-]/gi, '_').toLowerCase()}`;
  if (input.apiKey && input.apiKey.trim()) {
    await ctx.secrets.set(secretName, input.apiKey.trim());
  } else if (input.reuseProfileId) {
    const srcRes = await ctx.db.query(
      'SELECT secret_name FROM agent_models WHERE profile_id=$1',
      [input.reuseProfileId],
      1,
    );
    const srcSecret = srcRes.rows[0]?.secret_name ? String(srcRes.rows[0].secret_name) : null;
    if (srcSecret) {
      const val = await ctx.secrets.get(srcSecret);
      if (val) await ctx.secrets.set(secretName, val);
    }
  }

  if (isDefault) {
    await ctx.db.exec('UPDATE agent_models SET is_default=false WHERE tier=$1 AND profile_id<>$2', [
      tier,
      profileId,
    ]);
  }
  await ctx.db.exec(
    `INSERT INTO agent_models(
       profile_id, name, protocol, base_url, model_id, secret_name, tier, dimensions,
       context_tokens, max_output_tokens, timeout_seconds, max_concurrency, is_default, use_proxy, enabled, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,clock_timestamp())
     ON CONFLICT (profile_id) DO UPDATE SET
       name=EXCLUDED.name,
       protocol=EXCLUDED.protocol,
       base_url=EXCLUDED.base_url,
       model_id=EXCLUDED.model_id,
       secret_name=EXCLUDED.secret_name,
       tier=EXCLUDED.tier,
       dimensions=COALESCE(EXCLUDED.dimensions, agent_models.dimensions),
       context_tokens=EXCLUDED.context_tokens,
       max_output_tokens=EXCLUDED.max_output_tokens,
       timeout_seconds=EXCLUDED.timeout_seconds,
       max_concurrency=EXCLUDED.max_concurrency,
       is_default=EXCLUDED.is_default,
       use_proxy=EXCLUDED.use_proxy,
       enabled=EXCLUDED.enabled,
       updated_at=clock_timestamp()`,
    [
      profileId,
      displayName,
      input.protocol,
      cleanBaseUrl,
      cleanModelId,
      secretName,
      tier,
      dims,
      contextTokens,
      maxOutputTokens,
      timeoutSeconds,
      maxConcurrency,
      isDefault,
      Boolean(input.useProxy),
      input.enabled ?? true,
    ],
  );
  if (tier === 'embedding' && isDefault) {
    await calibrate_embedding(ctx, { profileId, force: true }).catch(() => {});
  }
  return {
    ok: true,
    profileId,
    name: displayName,
    tier,
    dimensions: dims,
    contextTokens,
    maxOutputTokens,
    isDefault,
    secretName,
  };
}

export async function delete_model(ctx: AppContext, input: { profileId: string }) {
  const existing = await ctx.db.query('SELECT secret_name FROM agent_models WHERE profile_id=$1', [input.profileId], 1);
  const secretName = existing.rows[0]?.secret_name as string | undefined;
  await ctx.db.exec('DELETE FROM agent_models WHERE profile_id=$1', [input.profileId]);
  if (secretName) {
    await ctx.secrets.delete(secretName).catch(() => {});
  }
  return { deleted: true, profileId: input.profileId };
}

export async function complete(
  ctx: AppContext,
  input: {
    profileId?: string;
    tier?: ChatTier;
    skipRoute?: boolean;
    callerModule?: string;
    messages: ChatMsg[];
    tools?: Json[];
    temperature?: number;
    maxTokens?: number;
    streamRunId?: string;
    traceId?: string;
  },
) {
  const tier: ChatTier = input.tier === 'fast' ? 'fast' : 'smart';
  const consumerKey = resolveConsumerKey(ctx, input.callerModule);
  const model = await resolveChatModel(ctx, input.profileId, tier, {
    consumerKey,
    skipRoute: Boolean(input.skipRoute),
  });
  await refreshPublicCatalogIfNeeded(ctx.proxyUrl, false).catch(() => {});
  const win = resolveRowWindowSync(model);
  const effectiveMaxTokens =
    typeof input.maxTokens === 'number' && input.maxTokens > 0
      ? Math.min(input.maxTokens, win.maxOutputTokens)
      : undefined;
  const timeoutMs = win.timeoutSeconds * 1000;

  const apiKey = model.secret_name ? await ctx.secrets.get(model.secret_name) : null;
  const startedAt = Date.now();
  const callId = randomUUID();
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let cacheReadTokens = 0;
  let content = '';
  const toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = [];

  try {
    const proxyOpts = fetchOptsWithProxy(ctx.proxyUrl, Boolean(model.use_proxy));
    if (model.protocol === 'anthropic') {
      const systemParts = input.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
      const anthropicMsgs: Array<{ role: 'user' | 'assistant'; content: string | Array<Record<string, unknown>> }> = [];
      for (const m of input.messages) {
        if (m.role === 'system') continue;
        if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
          const blocks: Array<Record<string, unknown>> = [];
          if (m.content) blocks.push({ type: 'text', text: m.content });
          for (const tc of m.tool_calls) {
            let parsedArgs: unknown = {};
            try { parsedArgs = JSON.parse(tc.function.arguments || '{}'); } catch { parsedArgs = {}; }
            blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: parsedArgs && typeof parsedArgs === 'object' ? parsedArgs : {} });
          }
          anthropicMsgs.push({ role: 'assistant', content: blocks });
        } else if (m.role === 'tool') {
          const block = { type: 'tool_result', tool_use_id: m.tool_call_id || 'unknown', content: m.content };
          const prev = anthropicMsgs[anthropicMsgs.length - 1];
          if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
            prev.content.push(block);
          } else {
            anthropicMsgs.push({ role: 'user', content: [block] });
          }
        } else {
          anthropicMsgs.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
        }
      }
      const anthropicTools = Array.isArray(input.tools) && input.tools.length > 0
        ? input.tools.map((t) => {
            const fn = ((t as Record<string, unknown>)?.function ?? t) as Record<string, unknown>;
            return {
              name: String(fn?.name ?? ''),
              description: String(fn?.description ?? ''),
              input_schema: (fn?.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} }),
            };
          }).filter((t) => t.name)
        : [];
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
      };
      if (apiKey) headers['x-api-key'] = apiKey;
      const wantStream = Boolean(input.streamRunId);
      const modelConc = model.max_concurrency && model.max_concurrency > 0 ? model.max_concurrency : 32;
      const resp = await withEndpointPermit(`ext:${model.profile_id}`, modelConc, () =>
        fetchWithTransientRetry(`${model.base_url}/messages`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: model.model_id,
            max_tokens: effectiveMaxTokens ?? Math.min(8192, win.maxOutputTokens),
            ...(typeof input.temperature === 'number' ? { temperature: input.temperature } : {}),
            ...(systemParts ? { system: systemParts } : {}),
            ...(anthropicTools.length ? { tools: anthropicTools } : {}),
            messages: anthropicMsgs,
            stream: wantStream,
          }),
          signal: AbortSignal.timeout(timeoutMs),
          ...proxyOpts,
        } as RequestInit),
      );
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(`Anthropic HTTP ${resp.status}: ${errText.slice(0, 300)}`);
      }
      if (wantStream && resp.body) {
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const tuMap = new Map<number, { id: string; name: string; args: string }>();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data: ')) continue;
            const payload = line.slice(6).trim();
            if (!payload || payload === '[DONE]') continue;
            let ev: Record<string, unknown>;
            try { ev = JSON.parse(payload); } catch { continue; }
            const evType = String(ev.type || '');
            if (evType === 'message_start') {
              const u = (ev.message as Record<string, unknown> | undefined)?.usage as Record<string, number> | undefined;
              if (u) {
                inputTokens = Number(u.input_tokens ?? inputTokens);
                cacheReadTokens = Number(u.cache_read_input_tokens ?? cacheReadTokens);
              }
            } else if (evType === 'message_delta') {
              const u = ev.usage as Record<string, number> | undefined;
              if (u) outputTokens = Number(u.output_tokens ?? outputTokens);
            } else if (evType === 'content_block_start') {
              const blk = ev.content_block as Record<string, unknown> | undefined;
              const bIdx = Number(ev.index ?? 0);
              if (blk && blk.type === 'tool_use') {
                tuMap.set(bIdx, {
                  id: String(blk.id ?? `toolu_${bIdx}`),
                  name: String(blk.name ?? ''),
                  args: blk.input && typeof blk.input === 'object' && Object.keys(blk.input as object).length ? JSON.stringify(blk.input) : '',
                });
              }
            } else if (evType === 'content_block_delta') {
              const delta = ev.delta as Record<string, unknown> | undefined;
              const bIdx = Number(ev.index ?? 0);
              if (delta && delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
                content += delta.text;
                await ctx.events.publish(`agent.stream.${input.streamRunId}`, { type: 'delta', text: delta.text });
              } else if (delta && delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
                const cur = tuMap.get(bIdx);
                if (cur) cur.args += delta.partial_json;
              }
            }
          }
        }
        for (const [, tu] of [...tuMap.entries()].sort(([a], [b]) => a - b)) {
          toolCalls.push({ id: tu.id, type: 'function', function: { name: tu.name, arguments: tu.args || '{}' } });
        }
      } else {
        const data = (await resp.json()) as Record<string, unknown>;
        const blocks = (data.content as Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>) ?? [];
        content = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
        for (const b of blocks) {
          if (b.type === 'tool_use' && b.name) {
            toolCalls.push({
              id: String(b.id ?? randomUUID()),
              type: 'function',
              function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) },
            });
          }
        }
        const usage = (data.usage as Record<string, number>) ?? {};
        inputTokens = Number(usage.input_tokens ?? 0);
        outputTokens = Number(usage.output_tokens ?? 0);
        cacheReadTokens = Number(usage.cache_read_input_tokens ?? 0);
      }
    } else {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (apiKey) headers['authorization'] = `Bearer ${apiKey}`;
      const wantStream = Boolean(input.streamRunId);
      const modelConc = model.max_concurrency && model.max_concurrency > 0 ? model.max_concurrency : 32;
      const resp = await withEndpointPermit(`ext:${model.profile_id}`, modelConc, () =>
        fetchWithTransientRetry(`${model.base_url}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: model.model_id,
          messages: input.messages,
          ...(typeof input.temperature === 'number' ? { temperature: input.temperature } : {}),
          ...(typeof effectiveMaxTokens === 'number' ? { max_tokens: effectiveMaxTokens } : {}),
          ...(input.tools?.length ? { tools: input.tools } : {}),
          stream: wantStream,
          ...(wantStream ? { stream_options: { include_usage: true } } : {}),
        }),
          signal: AbortSignal.timeout(timeoutMs),
          ...proxyOpts,
        } as RequestInit),
      );
      if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`OpenAI HTTP ${resp.status}: ${errText.slice(0, 300)}`);
      }
      if (wantStream && resp.body) {
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const tcMap = new Map<number, { id: string; name: string; args: string }>();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data: ')) continue;
            const payload = line.slice(6);
            if (payload === '[DONE]') continue;
            let chunk: Record<string, unknown>;
            try {
              chunk = JSON.parse(payload);
            } catch {
              continue;
            }
            const usage = chunk.usage as Record<string, unknown> | undefined;
            if (usage) {
              inputTokens = Number(usage.prompt_tokens ?? inputTokens);
              outputTokens = Number(usage.completion_tokens ?? outputTokens);
              const compDet = (usage.completion_tokens_details as Record<string, number> | undefined) ?? {};
              const promptDet = (usage.prompt_tokens_details as Record<string, number> | undefined) ?? {};
              reasoningTokens = Number(compDet.reasoning_tokens ?? reasoningTokens);
              cacheReadTokens = Number(promptDet.cached_tokens ?? cacheReadTokens);
            }
            const choice = (chunk.choices as Array<{ delta?: Record<string, unknown> }>)?.[0];
            const delta = choice?.delta;
            if (delta && typeof delta.content === 'string' && delta.content) {
              content += delta.content;
              await ctx.events.publish(`agent.stream.${input.streamRunId}`, { type: 'delta', text: delta.content });
            }
            const tcs = delta?.tool_calls as
              | Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>
              | undefined;
            if (Array.isArray(tcs)) {
              for (const tc of tcs) {
                const cur = tcMap.get(tc.index) ?? { id: tc.id ?? `call_${tc.index}`, name: '', args: '' };
                if (tc.id) cur.id = tc.id;
                if (tc.function?.name) cur.name += tc.function.name;
                if (tc.function?.arguments) cur.args += tc.function.arguments;
                tcMap.set(tc.index, cur);
              }
            }
          }
        }
        for (const [, tc] of [...tcMap.entries()].sort(([a], [b]) => a - b)) {
          toolCalls.push({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.args } });
        }
      } else {
        const data = (await resp.json()) as Record<string, unknown>;
        const msg = (data.choices as Array<{ message?: Record<string, unknown> }>)?.[0]?.message ?? {};
        content = String(msg.content ?? '');
        if (Array.isArray(msg.tool_calls)) {
          for (const tc of msg.tool_calls as Array<{ id: string; function: { name: string; arguments: string } }>) {
            toolCalls.push({ id: tc.id, type: 'function', function: tc.function });
          }
        }
        const usage = (data.usage as Record<string, unknown>) ?? {};
        inputTokens = Number(usage.prompt_tokens ?? 0);
        outputTokens = Number(usage.completion_tokens ?? 0);
        const compDet = (usage.completion_tokens_details as Record<string, number> | undefined) ?? {};
        const promptDet = (usage.prompt_tokens_details as Record<string, number> | undefined) ?? {};
        reasoningTokens = Number(compDet.reasoning_tokens ?? 0);
        cacheReadTokens = Number(promptDet.cached_tokens ?? 0);
      }
    }

    const latencyMs = Date.now() - startedAt;
    await ctx.db.exec(
      `INSERT INTO agent_usage(call_id, profile_id, tier, caller_module, trace_id, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, latency_ms, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ok')`,
      [
        callId,
        model.profile_id,
        model.tier,
        consumerKey,
        input.traceId ?? null,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadTokens,
        latencyMs,
      ],
    );
    return {
      callId,
      profileId: model.profile_id,
      modelId: model.model_id,
      tier: model.tier,
      content,
      toolCalls,
      usage: { inputTokens, outputTokens, reasoningTokens, cacheReadTokens },
      window: { contextTokens: win.contextTokens, maxOutputTokens: win.maxOutputTokens },
      latencyMs,
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const errMsg = error instanceof Error ? error.message : String(error);
    await ctx.db.exec(
      `INSERT INTO agent_usage(call_id, profile_id, tier, caller_module, trace_id, latency_ms, status, error_message)
       VALUES ($1,$2,$3,$4,$5,$6,'error',$7)`,
      [callId, model.profile_id, model.tier, consumerKey, input.traceId ?? null, latencyMs, errMsg.slice(0, 1000)],
    );
    throw error;
  }
}

export async function probe_model(ctx: AppContext, input: { profileId: string }) {
  if (input.profileId === 'builtin') {
    const cal = await calibrate_embedding(ctx, { profileId: 'builtin', force: true });
    return {
      ok: true,
      profileId: 'builtin',
      modelId: cal.modelId,
      dimensions: cal.dimensions,
      latencyMs: 0,
      reply: ctx.t('probe.builtinOk', { dims: cal.dimensions, noise: cal.noiseMean, hard: cal.hardNegMean, same: cal.sameEventMean, th: cal.highThreshold }),
    };
  }
  const rowRes = await ctx.db.query('SELECT tier FROM agent_models WHERE profile_id=$1', [input.profileId], 1);
  const tier = String(rowRes.rows[0]?.tier ?? 'smart');
  if (tier === 'embedding') {
    const cal = await calibrate_embedding(ctx, { profileId: input.profileId, force: true });
    return {
      ok: true,
      profileId: input.profileId,
      modelId: cal.modelId,
      dimensions: cal.dimensions,
      latencyMs: 0,
      reply: ctx.t('probe.extOk', { dims: cal.dimensions, noise: cal.noiseMean, hard: cal.hardNegMean, same: cal.sameEventMean, th: cal.highThreshold }),
    };
  }
  const res = await complete(ctx, {
    profileId: input.profileId,
    tier: 'fast',
    callerModule: 'agent',
    maxTokens: 16,
    messages: [{ role: 'user', content: 'Reply with OK only.' }],
  });
  return {
    ok: true,
    profileId: res.profileId,
    modelId: res.modelId,
    latencyMs: res.latencyMs,
    reply: ctx.t('probe.chatOk', { reply: res.content.slice(0, 60), ctx: (res.window.contextTokens / 1000).toFixed(0), out: (res.window.maxOutputTokens / 1000).toFixed(0) }),
  };
}

export async function usage_summary(ctx: AppContext, input: { days?: number; limit?: number } = {}) {
  const days = Math.max(1, Math.min(365, Number(input.days ?? 30)));
  const limit = Math.max(1, Math.min(200, Number(input.limit ?? 30)));
  const [totals, byModel, byModule, recent] = await Promise.all([
    ctx.db.query(
      `SELECT count(*)::int AS calls,
              count(*) FILTER (WHERE status='ok')::int AS ok_calls,
              coalesce(sum(input_tokens),0)::bigint AS input_tokens,
              coalesce(sum(output_tokens),0)::bigint AS output_tokens,
              coalesce(sum(reasoning_tokens),0)::bigint AS reasoning_tokens,
              coalesce(sum(cache_read_tokens),0)::bigint AS cache_read_tokens,
              coalesce(avg(latency_ms),0)::int AS avg_latency_ms
       FROM agent_usage
       WHERE created_at >= now() - ($1::int || ' days')::interval`,
      [days],
      1,
    ),
    ctx.db.query(
      `SELECT profile_id,
              count(*)::int AS calls,
              coalesce(sum(input_tokens),0)::bigint AS input_tokens,
              coalesce(sum(output_tokens),0)::bigint AS output_tokens,
              coalesce(sum(reasoning_tokens),0)::bigint AS reasoning_tokens,
              coalesce(sum(cache_read_tokens),0)::bigint AS cache_read_tokens,
              coalesce(avg(latency_ms),0)::int AS avg_latency_ms
       FROM agent_usage
       WHERE created_at >= now() - ($1::int || ' days')::interval
       GROUP BY profile_id
       ORDER BY (coalesce(sum(input_tokens),0) + coalesce(sum(output_tokens),0)) DESC`,
      [days],
      50,
    ),
    ctx.db.query(
      `SELECT caller_module,
              count(*)::int AS calls,
              count(*) FILTER (WHERE status='ok')::int AS ok_calls,
              coalesce(sum(input_tokens),0)::bigint AS input_tokens,
              coalesce(sum(output_tokens),0)::bigint AS output_tokens,
              coalesce(sum(reasoning_tokens),0)::bigint AS reasoning_tokens,
              coalesce(sum(cache_read_tokens),0)::bigint AS cache_read_tokens,
              coalesce(avg(latency_ms),0)::int AS avg_latency_ms
       FROM agent_usage
       WHERE created_at >= now() - ($1::int || ' days')::interval
       GROUP BY caller_module
       ORDER BY (coalesce(sum(input_tokens),0) + coalesce(sum(output_tokens),0)) DESC`,
      [days],
      50,
    ),
    ctx.db.query(
      `SELECT call_id, profile_id, tier, caller_module, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, latency_ms, status, error_message, created_at
       FROM agent_usage
       ORDER BY created_at DESC`,
      [],
      limit,
    ),
  ]);

  const [allActs, allSkills, consumers] = await Promise.all([
    ctx.actions.list({}).catch(() => []),
    ctx.skills.list({}).catch(() => []),
    collectAiConsumers(ctx).catch(() => [] as ConsumerMeta[]),
  ]);
  const moduleNames: Record<string, string> = {
    agent_calibration: ctx.t('mod.calibration'),
  };
  for (const a of allActs) {
    if (a.appId && a.appName) moduleNames[a.appId] = a.appName;
  }
  for (const s of allSkills) {
    if (s.appId && s.appName) moduleNames[s.appId] = s.appName;
  }
  for (const c of consumers) {
    moduleNames[c.key] = c.title;
  }
  return {
    days,
    totals: totals.rows[0] ?? {},
    byModel: byModel.rows,
    byModule: byModule.rows,
    recent: recent.rows,
    moduleNames,
  };
}

export async function list_conversations(ctx: AppContext, input: { limit?: number; channel?: string } = {}) {
  const ch = input.channel?.trim();
  const limit = Math.max(1, Math.min(200, Number(input.limit ?? 80)));
  if (ch && ch !== 'all') {
    const res = await ctx.db.query(
      "SELECT conversation_id, title, profile_id, pinned, COALESCE(channel, 'chat') AS channel, created_at, updated_at FROM agent_conversations WHERE COALESCE(channel, 'chat') = $1 ORDER BY pinned DESC, updated_at DESC",
      [ch],
      limit,
    );
    return { items: res.rows, activeConversationIds: [...getLiveRunsMap().keys()] };
  }
  const res = await ctx.db.query(
    "SELECT conversation_id, title, profile_id, pinned, COALESCE(channel, 'chat') AS channel, created_at, updated_at FROM agent_conversations ORDER BY pinned DESC, updated_at DESC",
    [],
    limit,
  );
  return { items: res.rows, activeConversationIds: [...getLiveRunsMap().keys()] };
}

export interface AgentChannelDescriptor {
  id: string;
  icon: string;
  order: number;
  title: Record<string, string> | string;
  description?: Record<string, string> | string;
  systemPromptAddon?: string;
  blockedActions?: string[];
  suppressDefaultUiHints?: boolean;
  maxRoundsWrapUpPrompt?: string;
  starterPrompt?: {
    icon?: string;
    title: Record<string, string> | string;
    desc: Record<string, string> | string;
    prompt: Record<string, string> | string;
  };
  count?: number;
}

export async function resolveToolUiCards(
  ctx: AppContext,
  payload: { actionId: string; input?: Json; output: Json },
): Promise<Array<Record<string, Json>>> {
  const blocks = await ctx.extensions
    .blocks('agent.tool_ui', {
      actionId: payload.actionId,
      input: (payload.input ?? {}) as Json,
      output: payload.output,
      lang: ctx.language,
    })
    .catch(() => []);
  const cards: Array<Record<string, Json>> = [];
  for (const b of blocks) {
    if (!b.blocks || typeof b.blocks !== 'object') continue;
    const list = Array.isArray(b.blocks) ? b.blocks : [b.blocks];
    for (const item of list) {
      if (item && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>).title) {
        cards.push({
          kind: 'custom_card',
          actionId: payload.actionId,
          contributorApp: b.appId,
          ...(item as Record<string, Json>),
        });
      }
    }
  }
  return cards;
}

export async function list_channels(ctx: AppContext) {
  const [extList, cntRes] = await Promise.all([
    ctx.extensions.blocks('agent.channel', { lang: ctx.language }).catch(() => []),
    ctx.db.query(
      `SELECT COALESCE(channel, 'chat') AS channel, count(*)::int AS cnt
       FROM agent_conversations
       GROUP BY 1`,
      [],
      50,
    ),
  ]);
  const counts = new Map<string, number>();
  let total = 0;
  for (const r of cntRes.rows) {
    const ch = String(r.channel || 'chat');
    const c = Number(r.cnt || 0);
    counts.set(ch, c);
    total += c;
  }

  const dynamicMap = new Map<string, AgentChannelDescriptor>();
  for (const ext of extList) {
    const raw = ext.blocks;
    const arr = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      if (!id || id === 'all' || id === 'chat') continue;
      dynamicMap.set(id, {
        id,
        icon: typeof obj.icon === 'string' && obj.icon.trim() ? obj.icon.trim() : '⚡',
        order: Number(obj.order ?? 50) || 50,
        title: (obj.title as Record<string, string> | string) ?? id,
        description: obj.description as Record<string, string> | string | undefined,
        ...(typeof obj.systemPromptAddon === 'string' && obj.systemPromptAddon.trim() ? { systemPromptAddon: obj.systemPromptAddon.trim() } : {}),
        ...(Array.isArray(obj.blockedActions) ? { blockedActions: obj.blockedActions.map(String).filter(Boolean) } : {}),
        ...(obj.suppressDefaultUiHints === true ? { suppressDefaultUiHints: true } : {}),
        ...(typeof obj.maxRoundsWrapUpPrompt === 'string' && obj.maxRoundsWrapUpPrompt.trim() ? { maxRoundsWrapUpPrompt: obj.maxRoundsWrapUpPrompt.trim() } : {}),
        ...(obj.starterPrompt && typeof obj.starterPrompt === 'object' ? { starterPrompt: obj.starterPrompt as AgentChannelDescriptor['starterPrompt'] } : {}),
        count: counts.get(id) ?? 0,
      });
    }
  }

  // Also surface any persisted non-chat channels even if a module was later disabled
  for (const [ch, cnt] of counts.entries()) {
    if (ch !== 'chat' && !dynamicMap.has(ch) && cnt > 0) {
      dynamicMap.set(ch, {
        id: ch,
        icon: '📌',
        order: 99,
        title: ch,
        count: cnt,
      });
    }
  }

  const dynamicChannels = [...dynamicMap.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return {
    total,
    locale: ctx.locale,
    language: ctx.language,
    activeConversationIds: [...getLiveRunsMap().keys()],
    channels: [
      { id: 'all', icon: '🗂️', order: 0, title: { en: 'All', 'zh-CN': '全部' }, count: total },
      { id: 'chat', icon: '💬', order: 10, title: { en: 'Chat', 'zh-CN': '对话' }, count: counts.get('chat') ?? 0 },
      ...dynamicChannels,
    ],
  };
}

type LiveRunStep = {
  actionId: string;
  stepId: string;
  title: string;
  status: 'running' | 'ok' | 'skip' | 'warn' | 'error';
  detail: string;
};

type LiveRunState = {
  conversationId: string;
  steps: LiveRunStep[];
  text: string;
  startedAt: string;
};

const LIVE_RUNS_KEY = '__omniweaver_agent_live_runs__';
function getLiveRunsMap(): Map<string, LiveRunState> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[LIVE_RUNS_KEY] instanceof Map)) {
    g[LIVE_RUNS_KEY] = new Map<string, LiveRunState>();
  }
  return g[LIVE_RUNS_KEY] as Map<string, LiveRunState>;
}

export async function open_channel_thread(
  ctx: AppContext,
  input: {
    channel: string;
    title: string;
    triggerSummary?: string;
    systemPrompt?: string;
    conversationId?: string;
    markLive?: boolean;
  },
) {
  const channel = String(input.channel || 'chat').trim() || 'chat';
  const conversationId = input.conversationId?.trim() || randomUUID();
  const title = String(input.title || '').trim().slice(0, 80) || channel;

  const ex = await ctx.db.query(
    'SELECT conversation_id FROM agent_conversations WHERE conversation_id=$1',
    [conversationId],
    1,
  );
  const sysPrompt = typeof input.systemPrompt === 'string' && input.systemPrompt.trim() ? input.systemPrompt.trim() : null;
  if (!ex.rows.length) {
    await ctx.db.exec(
      'INSERT INTO agent_conversations(conversation_id, title, channel, system_prompt, updated_at) VALUES ($1,$2,$3,$4,clock_timestamp())',
      [conversationId, title, channel, sysPrompt],
    );
  } else {
    await ctx.db.exec(
      'UPDATE agent_conversations SET title=$2, channel=$3, system_prompt=COALESCE($4, system_prompt), updated_at=clock_timestamp() WHERE conversation_id=$1',
      [conversationId, title, channel, sysPrompt],
    );
  }

  if (input.triggerSummary?.trim()) {
    await ctx.db.exec(
      'INSERT INTO agent_messages(message_id, conversation_id, role, content_md) VALUES ($1,$2,$3,$4)',
      [randomUUID(), conversationId, 'user', input.triggerSummary.trim()],
    );
  }

  if (input.markLive === true) {
    if (!getLiveRunsMap().has(conversationId)) {
      getLiveRunsMap().set(conversationId, {
        conversationId,
        steps: [],
        text: '',
        startedAt: new Date().toISOString(),
      });
    }
  } else if (input.markLive === false) {
    getLiveRunsMap().delete(conversationId);
  }

  await ctx.events.publish('agent.thread.updated', {
    conversationId,
    channel,
    title,
    phase: input.markLive === false ? 'completed' : 'opened',
  }).catch(() => {});

  return { conversationId, channel };
}

export async function emit_tool_progress(
  ctx: AppContext,
  input: {
    actionId: string;
    stepId: string;
    title: string;
    status: 'running' | 'ok' | 'skip' | 'warn' | 'error';
    detail?: string;
    conversationId?: string;
    runId?: string;
  },
) {
  const payload = {
    type: 'step_progress',
    actionId: input.actionId,
    stepId: input.stepId,
    title: input.title,
    status: input.status,
    detail: input.detail ?? '',
    conversationId: input.conversationId ?? null,
    runId: input.runId ?? null,
    timestamp: new Date().toISOString(),
  };
  await ctx.events.publish('agent.tool.progress', payload as unknown as Json).catch(() => {});
  if (input.runId) {
    await ctx.events.publish(`agent.stream.${input.runId}`, payload as unknown as Json).catch(() => {});
  }
  return { ok: true };
}

export async function append_channel_result(
  ctx: AppContext,
  input: {
    conversationId: string;
    channel?: string;
    title?: string;
    summaryMarkdown: string;
    actionId: string;
    actionInput?: Record<string, Json>;
    actionOutput: Record<string, Json>;
  },
) {
  await ctx.db.exec(
    'UPDATE agent_conversations SET title = COALESCE($2, title), channel = COALESCE($3, channel), updated_at = clock_timestamp() WHERE conversation_id = $1',
    [
      input.conversationId,
      input.title?.trim() ? input.title.trim().slice(0, 80) : null,
      input.channel?.trim() ? input.channel.trim() : null,
    ],
  );

  const customCards = await resolveToolUiCards(ctx, {
    actionId: input.actionId,
    input: (input.actionInput ?? {}) as Json,
    output: input.actionOutput as unknown as Json,
  });
  const toolTrace = [
    {
      name: 'invoke',
      args: { actionId: input.actionId, input: input.actionInput ?? {} },
      result: input.actionOutput as unknown as Json,
    },
  ];
  const messageId = randomUUID();
  await ctx.db.exec(
    'INSERT INTO agent_messages(message_id, conversation_id, role, content_md, tool_calls_json, ui_blocks_json) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)',
    [
      messageId,
      input.conversationId,
      'assistant',
      input.summaryMarkdown,
      JSON.stringify(toolTrace),
      customCards.length ? JSON.stringify(customCards) : null,
    ],
  );
  await ctx.events.publish('agent.thread.updated', {
    conversationId: input.conversationId,
    channel: input.channel ?? null,
    messageId,
    phase: 'completed',
  }).catch(() => {});

  return { ok: true, conversationId: input.conversationId, messageId, uiCardsCount: customCards.length };
}


export async function get_messages(ctx: AppContext, input: { conversationId: string }) {
  const res = await ctx.db.query(
    'SELECT message_id, role, content_md, tool_calls_json, ui_blocks_json, created_at FROM agent_messages WHERE conversation_id=$1 ORDER BY created_at ASC',
    [input.conversationId],
    200,
  );
  const live = getLiveRunsMap().get(input.conversationId) ?? null;
  return {
    conversationId: input.conversationId,
    items: res.rows,
    activeRun: live
      ? {
          conversationId: live.conversationId,
          steps: live.steps,
          text: live.text,
          startedAt: live.startedAt,
        }
      : null,
  };
}

export async function delete_conversation(ctx: AppContext, input: { conversationId: string }) {
  getLiveRunsMap().delete(input.conversationId);
  await ctx.db.exec('DELETE FROM agent_messages WHERE conversation_id=$1', [input.conversationId]);
  await ctx.db.exec('DELETE FROM agent_conversations WHERE conversation_id=$1', [input.conversationId]);
  return { deleted: true, conversationId: input.conversationId };
}

export async function is_run_active(_ctx: AppContext, input: { conversationId: string }) {
  const id = String(input.conversationId || '').trim();
  return { conversationId: id, active: Boolean(id && getLiveRunsMap().has(id)) };
}

const AGENT_TOOLS: Json[] = [
  {
    type: 'function',
    function: {
      name: 'discover',
      description:
        'Progressively discover installed OmniWeaver apps, public business actions (public: true), and Skills. Omit arguments for the app overview; pass appId or query to inspect action descriptions, requiresSkills, and input schemas.',
      parameters: {
        type: 'object',
        properties: {
          appId: { type: 'string', description: 'Optional app ID to inspect in detail.' },
          query: { type: 'string', description: 'Optional keyword filter.' },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_skill',
      description: 'Load the full Markdown specification for a Skill. Pass appId and skillId separately (never put a slash inside skillId). Call this before invoking actions that declare requiresSkills.',
      parameters: {
        type: 'object',
        properties: {
          appId: { type: 'string', description: 'Owning app ID (or "platform" for microkernel skills).' },
          skillId: { type: 'string', description: 'Skill ID without slash prefix.' },
        },
        required: ['appId', 'skillId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'invoke',
      description: 'Execute a public OmniWeaver action formatted as "<appId>.<actionName>". Confirm the actionId and schema via discover first.',
      parameters: {
        type: 'object',
        properties: {
          actionId: { type: 'string', description: 'Public action ID (e.g. "ingest.sources_list").' },
          input: { type: 'object', description: 'JSON input object matching the action inputSchema.' },
        },
        required: ['actionId'],
        additionalProperties: false,
      },
    },
  },
];

function shortUrlLabel(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl.trim());
    const path = u.pathname && u.pathname !== '/' ? u.pathname.slice(0, 28) : '';
    return `${u.hostname}${path}`;
  } catch {
    return rawUrl.trim().slice(0, 36);
  }
}

function describeToolStep(
  ctx: AppContext,
  name: string,
  args: Record<string, Json>,
  attemptCounters?: Map<string, number>,
): string {
  if (name === 'discover') {
    if (typeof args.appId === 'string' && args.appId) return ctx.t('step.discoverApp', { appId: args.appId });
    if (typeof args.query === 'string' && args.query) return ctx.t('step.discoverQuery', { query: args.query.slice(0, 36) });
    return ctx.t('step.discover');
  }
  if (name === 'read_skill') {
    return ctx.t('step.readSkill', { appId: String(args.appId || ''), skillId: String(args.skillId || '') });
  }
  if (name === 'invoke') {
    const act = String(args.actionId || 'invoke');
    const inp = (args.input && typeof args.input === 'object' && !Array.isArray(args.input) ? args.input : {}) as Record<string, Json>;

    if (act === 'ingest.sources_get') return ctx.t('step.sourcesGet');
    if (act === 'ingest.adapters_get') return ctx.t('step.adaptersGet') + (inp.adapterId ? ` (${String(inp.adapterId)})` : '');
    if (act === 'ingest.runs_list') return ctx.t('step.runsList', { limit: Number(inp.limit || 5) });
    if (act === 'ingest.items_list') return ctx.t('step.itemsList');
    if (act === 'repair.tickets_list') return ctx.t('step.ticketsList');
    if (act === 'accounts.list_connections') return ctx.t('step.listConnections') + (inp.siteKey ? ` (${String(inp.siteKey)})` : '');
    if (act === 'accounts.verify') return ctx.t('step.verifyAccount');
    if (act === 'accounts.refresh') return ctx.t('step.refreshAccount');
    if (act === 'ingest.run_source') return ctx.t('step.runSource');

    if (act === 'ingest.preview_candidate') {
      const tags: string[] = [];
      const hasAdapterCode = typeof inp.adapterCodeOverride === 'string' && inp.adapterCodeOverride.trim().length > 0;
      const hasSourceCode = typeof inp.code === 'string' && inp.code.trim().length > 0;
      if (hasAdapterCode) {
        const n = (attemptCounters?.get('preview_adapter_code') ?? 0) + 1;
        attemptCounters?.set('preview_adapter_code', n);
        tags.push(ctx.t('step.previewAdapterCode', { n }));
      } else if (hasSourceCode) {
        const n = (attemptCounters?.get('preview_source_code') ?? 0) + 1;
        attemptCounters?.set('preview_source_code', n);
        tags.push(ctx.t('step.previewSourceCode', { n }));
      }
      if (typeof inp.browserProvider === 'string' && inp.browserProvider.trim()) {
        tags.push(ctx.t('step.previewBrowser', { provider: inp.browserProvider }));
      }
      if (typeof inp.useProxy === 'boolean') {
        tags.push(inp.useProxy ? ctx.t('step.previewProxyOn') : ctx.t('step.previewProxyOff'));
      }
      if (typeof inp.url === 'string' && inp.url.trim()) {
        tags.push(ctx.t('step.previewUrl', { url: shortUrlLabel(inp.url) }));
      }
      return tags.length ? ctx.t('step.previewBase', { tags: tags.join(' · ') }) : ctx.t('step.previewDefault');
    }

    if (act === 'browser.fetch_page') {
      const feats: string[] = [String(inp.provider || 'http')];
      if (typeof inp.useProxy === 'boolean') feats.push(inp.useProxy ? ctx.t('step.previewProxyOn') : ctx.t('step.previewProxyOff'));
      if (inp.captureNetwork) feats.push('XHR');
      if (typeof inp.htmlQuery === 'string' && inp.htmlQuery.trim()) feats.push(`HTML "${inp.htmlQuery.trim().slice(0, 20)}"`);
      else if (inp.includeHtml) feats.push('HTML');
      if (inp.includeLinks) feats.push('RSS/Links');
      const host = shortUrlLabel(inp.url);
      if (host) feats.push(host);
      return ctx.t('step.fetchPage', { feats: feats.join(' · ') });
    }

    if (act === 'browser.test_engines') {
      const feats: string[] = [Array.isArray(inp.providers) && inp.providers.length ? inp.providers.join(' vs ') : 'obscura vs chrome'];
      if (typeof inp.useProxy === 'boolean') feats.push(inp.useProxy ? ctx.t('step.previewProxyOn') : ctx.t('step.previewProxyOff'));
      const host = shortUrlLabel(inp.url);
      if (host) feats.push(host);
      return ctx.t('step.testEngines', { feats: feats.join(' · ') });
    }

    if (act === 'ingest.sources_save') {
      const edits: string[] = [];
      if (typeof inp.code === 'string' && inp.code.trim()) edits.push('code');
      if (typeof inp.browserProvider === 'string') edits.push(inp.browserProvider ? `browser:${inp.browserProvider}` : 'browser:off');
      if (typeof inp.useProxy === 'boolean') edits.push(inp.useProxy ? ctx.t('step.previewProxyOn') : ctx.t('step.previewProxyOff'));
      if (typeof inp.url === 'string' && inp.url.trim()) edits.push('url');
      if (typeof inp.adapterId === 'string') edits.push(inp.adapterId ? `adapter:${inp.adapterId}` : 'inline');
      return edits.length ? ctx.t('step.sourcesSave', { edits: edits.join(' · ') }) : ctx.t('step.sourcesSaveDefault');
    }

    if (act === 'ingest.adapters_save') {
      return ctx.t('step.adaptersSave', { id: String(inp.adapterId || '') });
    }

    if (act === 'platform.package_inspect') return ctx.t('step.pkgInspect', { appId: String(inp.appId || '') });
    if (act === 'platform.package_export') return ctx.t('step.pkgExport', { appId: String(inp.appId || '') });
    if (act === 'platform.package_plan') {
      return ctx.t('step.pkgPlan', { target: String(inp.registryAppId || inp.stagedPackageId || '') });
    }
    if (act === 'platform.package_commit') {
      return ctx.t('step.pkgCommit', { target: String(inp.registryAppId || inp.stagedPackageId || '') });
    }
    if (act === 'platform.package_rollback') return ctx.t('step.pkgRollback', { appId: String(inp.appId || '') });
    if (act === 'platform.registry_list') return ctx.t('step.regList');
    if (act === 'platform.registry_publish') return ctx.t('step.regPublish', { appId: String(inp.appId || '') });

    return ctx.t('step.invoke', { actionId: act });
  }
  return ctx.t('step.invoke', { actionId: name });
}

function summarizeToolOutcome(ctx: AppContext, name: string, args: Record<string, Json>, result: Json): { ok: boolean; detail: string } {
  const obj = result && typeof result === 'object' && !Array.isArray(result) ? (result as Record<string, Json>) : null;
  if (!obj) return { ok: true, detail: ctx.t('sum.done') };
  if (typeof obj.error === 'string' && obj.error) {
    return { ok: false, detail: obj.error.slice(0, 180) };
  }
  const inner = (obj.result && typeof obj.result === 'object' && !Array.isArray(obj.result)
    ? (obj.result as Record<string, Json>)
    : obj) as Record<string, Json>;

  if (name === 'discover') {
    const apps = Array.isArray(inner.apps) ? inner.apps.length : 0;
    const acts = Array.isArray(inner.actions) ? inner.actions.length : 0;
    if (acts > 0) return { ok: true, detail: ctx.t('sum.foundActions', { n: acts }) };
    if (apps > 0) return { ok: true, detail: ctx.t('sum.listedApps', { n: apps }) };
    return { ok: true, detail: ctx.t('sum.done') };
  }

  if (name === 'read_skill') {
    const title = typeof inner.title === 'string' && inner.title ? inner.title : `${String(args.appId || '')}/${String(args.skillId || '')}`;
    return { ok: true, detail: ctx.t('sum.loadedSkill', { title }) };
  }

  if (name === 'invoke') {
    const act = String(args.actionId || '');
    if (act === 'ingest.sources_get') {
      const sName = String(inner.name || '');
      const mode = inner.adapter_id ? ctx.t('sum.modeShared', { id: String(inner.adapter_id) }) : ctx.t('sum.modeSingle');
      const br = inner.browser_provider ? ctx.t('sum.browser', { provider: String(inner.browser_provider) }) : ctx.t('sum.http');
      const px = inner.use_proxy ? ctx.t('sum.proxy') : ctx.t('sum.direct');
      const fails = Number(inner.consecutive_failures ?? 0);
      return {
        ok: true,
        detail: ctx.t('sum.sourceDesc', {
          prefix: sName ? `${sName} · ` : '',
          mode,
          br,
          px,
          fail: fails > 0 ? ctx.t('sum.failCount', { n: fails }) : ctx.t('sum.healthy'),
        }),
      };
    }
    if (act === 'ingest.runs_list') {
      const items = Array.isArray(inner.items) ? (inner.items as Array<Record<string, Json>>) : [];
      if (!items.length) return { ok: true, detail: ctx.t('sum.noRuns') };
      const failCnt = items.filter((r) => String(r.status || '') === 'failed').length;
      const latestErr = String(items.find((r) => r.error_message)?.error_message || '').slice(0, 90);
      return {
        ok: true,
        detail: ctx.t('sum.runsSummary', {
          total: items.length,
          failed: failCnt,
          err: latestErr ? ctx.t('sum.runsErrSuffix', { err: latestErr }) : '',
        }),
      };
    }
    if (act === 'ingest.adapters_get') {
      const srcs = Array.isArray(inner.sources) ? (inner.sources as Array<Record<string, Json>>) : [];
      const abnCnt = srcs.filter((s) => Number(s.consecutive_failures ?? 0) > 0 || String(s.last_status || '') === 'failed').length;
      return {
        ok: true,
        detail: ctx.t('sum.adapterStatus', {
          id: String(inner.adapter_id || inner.name || ''),
          total: srcs.length,
          abn: abnCnt > 0 ? ctx.t('sum.adapterAbn', { n: abnCnt }) : ctx.t('sum.adapterAllOk'),
        }),
      };
    }
    if (act === 'ingest.items_list') {
      const items = Array.isArray(inner.items) ? inner.items.length : 0;
      return { ok: true, detail: items > 0 ? ctx.t('sum.itemsRead', { n: items }) : ctx.t('sum.itemsEmpty') };
    }
    if (act === 'repair.tickets_list') {
      const items = Array.isArray(inner.items) ? inner.items.length : 0;
      return { ok: true, detail: items > 0 ? ctx.t('sum.ticketsFound', { n: items }) : ctx.t('sum.ticketsEmpty') };
    }
    if (act === 'accounts.list_connections') {
      const items = Array.isArray(inner.items) ? (inner.items as Array<Record<string, Json>>) : [];
      const validCnt = items.filter((c) => String(c.status || '') === 'valid').length;
      return { ok: validCnt > 0 || items.length === 0, detail: ctx.t('sum.connsStatus', { total: items.length, valid: validCnt }) };
    }
    if (act === 'accounts.verify') {
      const ok = Boolean(inner.valid);
      return { ok, detail: ok ? ctx.t('sum.verifyOk') : ctx.t('sum.verifyFail', { msg: inner.message ? `: ${String(inner.message).slice(0, 100)}` : '' }) };
    }
    if (act === 'accounts.refresh') {
      const ok = Boolean(inner.refreshed);
      return { ok, detail: ok ? ctx.t('sum.refreshOk') : ctx.t('sum.refreshFail') };
    }
    if (act === 'ingest.preview_candidate') {
      if (inner.ok === false || inner.error) {
        return { ok: false, detail: ctx.t('sum.previewFailed', { err: String(inner.error || '0 valid items').slice(0, 160) }) };
      }
      const fetched = Number(inner.fetchedCount ?? 0);
      const valid = Number(inner.validItemCount ?? 0);
      return {
        ok: valid > 0,
        detail: valid > 0 ? ctx.t('sum.previewOk', { fetched, valid }) : ctx.t('sum.previewZero', { fetched }),
      };
    }
    if (act === 'browser.fetch_page') {
      const netCnt = Array.isArray(inner.networkRequests) ? inner.networkRequests.length : 0;
      const feedCnt = Array.isArray(inner.feeds) ? inner.feeds.length : 0;
      const extras = [
        `HTTP ${String(inner.status ?? '-')}`,
        inner.antiBotSuspected
          ? ctx.t('sum.antiBot', { hint: String(inner.antiBotHint || 'blocked') })
          : ctx.t('sum.bodyLen', { n: String(inner.text ?? '').length }),
        netCnt ? ctx.t('sum.capturedNet', { n: netCnt }) : '',
        feedCnt ? ctx.t('sum.foundFeeds', { n: feedCnt }) : '',
      ].filter(Boolean);
      return { ok: Number(inner.status ?? 0) >= 200 && Number(inner.status ?? 0) < 400 && !inner.antiBotSuspected, detail: extras.join(' · ') };
    }
    if (act === 'browser.test_engines') {
      const results = Array.isArray(inner.results) ? (inner.results as Array<Record<string, Json>>) : [];
      const summary = results
        .map((r) => {
          const p = String(r.provider || '?');
          if (r.error) return ctx.t('sum.engineErr', { p, err: String(r.error).slice(0, 36) });
          const extra = r.antiBotSuspected ? ctx.t('sum.engineAntiBot') : ` (${String(r.textLength ?? 0)})`;
          return ctx.t('sum.engineItem', { p, status: String(r.status ?? '-'), extra });
        })
        .join(' | ');
      const rec = typeof inner.recommendedProvider === 'string' && inner.recommendedProvider ? ctx.t('sum.engineRec', { p: inner.recommendedProvider }) : '';
      return { ok: Boolean(inner.recommendedProvider || results.some((r) => !r.error && !r.antiBotSuspected)), detail: (summary || ctx.t('sum.engineDone')) + rec };
    }
    if (act === 'ingest.run_source') {
      const st = String(inner.status || '');
      if (st === 'failed' || inner.error) {
        return { ok: false, detail: ctx.t('sum.runFailed', { err: String(inner.error || inner.errorMessage || '').slice(0, 160) }) };
      }
      return { ok: true, detail: ctx.t('sum.runOk', { inserted: Number(inner.insertedCount ?? inner.inserted ?? 0), updated: Number(inner.updatedCount ?? inner.updated ?? 0) }) };
    }
    if (act === 'ingest.sources_save' || act === 'ingest.adapters_save') {
      return { ok: true, detail: inner.revision ? ctx.t('sum.saved', { rev: String(inner.revision) }) : ctx.t('sum.savedPlain') };
    }
    if (act === 'platform.package_inspect') {
      const ok = Boolean(inner.ok);
      const bundle = (inner.bundle && typeof inner.bundle === 'object' ? inner.bundle : {}) as Record<string, Json>;
      const filesCnt = bundle.files && typeof bundle.files === 'object' ? Object.keys(bundle.files).length : 0;
      const recsCnt = Array.isArray(bundle.records) ? bundle.records.length : 0;
      const riskList = Array.isArray(inner.riskFindings) ? (inner.riskFindings as Array<Record<string, Json>>) : [];
      const errCnt = riskList.filter((f) => f.severity === 'error').length;
      const unattCnt = Array.isArray(inner.unattachedWorkspaceRecords) ? inner.unattachedWorkspaceRecords.length : 0;
      return {
        ok,
        detail: ok
          ? ctx.t('sum.pkgInspectOk', { files: filesCnt, records: recsCnt })
          : ctx.t('sum.pkgInspectWarn', { errors: errCnt, unattached: unattCnt }),
      };
    }
    if (act === 'platform.package_export') {
      const kb = Math.max(1, Math.round(Number(inner.bytes || 0) / 1024));
      return { ok: true, detail: ctx.t('sum.pkgExportOk', { filename: String(inner.filename || ''), kb }) };
    }
    if (act === 'platform.package_plan') {
      const fast = Boolean(inner.canFastCommit);
      return {
        ok: Array.isArray(inner.hardErrors) ? inner.hardErrors.length === 0 : true,
        detail: fast
          ? ctx.t('sum.pkgPlanFast', { mode: String(inner.mode || 'install'), ver: String(inner.targetVersion || '') })
          : ctx.t('sum.pkgPlanOverlap', {
              files: Array.isArray(inner.overlappingFiles) ? inner.overlappingFiles.length : 0,
              records: Array.isArray(inner.overlappingRecords) ? inner.overlappingRecords.length : 0,
            }),
      };
    }
    if (act === 'platform.package_commit') {
      return {
        ok: true,
        detail: ctx.t('sum.pkgCommitOk', { appId: String(inner.appId || ''), ver: String(inner.version || '') }),
      };
    }
    if (act === 'platform.registry_publish') {
      return { ok: true, detail: ctx.t('sum.regPublishOk', { pr: String(inner.prNumber || '') }) };
    }
  }
  return { ok: true, detail: ctx.t('sum.done') };
}

export async function chat_send(
  ctx: AppContext,
  input: {
    conversationId?: string;
    message: string;
    profileId?: string;
    tier?: ChatTier;
    channel?: string;
    title?: string;
    maxRounds?: number;
    skipUserMessage?: boolean;
    systemInstruction?: string;
  },
) {
  const conversationId = input.conversationId || randomUUID();
  const streamKey = conversationId;
  const requestedChannel = typeof input.channel === 'string' && input.channel.trim() ? input.channel.trim() : null;
  const requestedTitle = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 80) : null;
  const maxRounds = Math.min(20, Math.max(1, Number(input.maxRounds ?? 12)));

  const existingConv = await ctx.db.query(
    'SELECT conversation_id, channel, system_prompt FROM agent_conversations WHERE conversation_id=$1',
    [conversationId],
    1,
  );
  let activeChannel = requestedChannel || 'chat';
  const convSystemPrompt =
    existingConv.rows.length && typeof existingConv.rows[0].system_prompt === 'string'
      ? existingConv.rows[0].system_prompt.trim()
      : '';
  if (!existingConv.rows.length) {
    const title = requestedTitle || input.message.trim().slice(0, 48) || ctx.t('ui.newChat');
    await ctx.db.exec(
      'INSERT INTO agent_conversations(conversation_id, title, profile_id, channel) VALUES ($1,$2,$3,$4)',
      [conversationId, title, input.profileId ?? null, activeChannel],
    );
  } else {
    activeChannel = requestedChannel || String(existingConv.rows[0].channel || 'chat');
    await ctx.db.exec(
      'UPDATE agent_conversations SET title = COALESCE($2, title), channel = COALESCE($3, channel), updated_at=clock_timestamp() WHERE conversation_id=$1',
      [conversationId, requestedTitle, requestedChannel],
    );
  }

  if (!input.skipUserMessage) {
    await ctx.db.exec(
      'INSERT INTO agent_messages(message_id, conversation_id, role, content_md) VALUES ($1,$2,$3,$4)',
      [randomUUID(), conversationId, 'user', input.message],
    );
  }

  const hist = await ctx.db.query(
    'SELECT role, content_md FROM agent_messages WHERE conversation_id=$1 ORDER BY created_at ASC',
    [conversationId],
    30,
  );
  // Resolve channel-level DIP policies dynamically from agent.channel contributors (zero hardcoded app names)
  const channelsMeta = await list_channels(ctx).catch(() => ({ channels: [] as AgentChannelDescriptor[] }));
  const activeChanMeta = (channelsMeta.channels.find((c) => c.id === activeChannel && activeChannel !== 'all' && activeChannel !== 'chat') ?? null) as AgentChannelDescriptor | null;
  const blockedActions = new Set(activeChanMeta?.blockedActions ?? []);
  const suppressDefaultUiHints = Boolean(activeChanMeta?.suppressDefaultUiHints);

  const extraSystemParts = [
    activeChanMeta?.systemPromptAddon ?? '',
    convSystemPrompt,
    typeof input.systemInstruction === 'string' ? input.systemInstruction.trim() : '',
  ].filter(Boolean);

  const baseSystemContent = [
    '<role>',
    'You are the OmniWeaver AI Assistant operating through three tools: discover, read_skill, and invoke.',
    '</role>',
    '<tool_workflow>',
    '- Before executing any create, update, or configuration mutation, call discover to inspect available actions and requiresSkills, then read_skill to load the full specification.',
    '- Always pass appId and skillId separately to read_skill (never include a slash in skillId).',
    '- Never invent action IDs, parameter names, URLs, or record keys.',
    '</tool_workflow>',
    '<grounding_and_safety>',
    '- Base every claim strictly on observed tool outputs. Quote exact numbers and state uncertainty plainly when evidence is incomplete.',
    '- Distinguish transient network/rate-limit errors from genuine authentication expiry. Never attempt to bypass CAPTCHAs, paywalls, or login walls.',
    '- Ask for explicit user confirmation before irreversible deletions or uninstalls.',
    '</grounding_and_safety>',
    '<ui_cards>',
    '- When a tool result includes uiRendered: true, the UI already renders the full interactive card, timeline, diffs, and samples. Keep your text concise and avoid repeating card contents verbatim.',
    '</ui_cards>',
    '<language>',
    `- Respond clearly and concisely in the user's active locale (${ctx.locale}).`,
    '</language>',
  ].join('\n');

  const messages: ChatMsg[] = [
    {
      role: 'system',
      content: extraSystemParts.length
        ? `${baseSystemContent}\n\n---\n${extraSystemParts.join('\n\n')}`
        : baseSystemContent,
    },
    ...hist.rows.map((r) => ({
      role: String(r.role) as 'user' | 'assistant',
      content: String(r.content_md ?? ''),
    })),
  ];

  const stripLargeStrings = (v: unknown, depth = 0): unknown => {
    if (depth > 8 || v === null || v === undefined) return v;
    if (typeof v === 'string' && v.length > 10_000 && /^(data:image\/|iVBORw0KGgo|\/9j\/)/.test(v)) {
      return `[omitted binary payload: ${v.length} chars]`;
    }
    if (Array.isArray(v)) return v.map((x) => stripLargeStrings(x, depth + 1));
    if (typeof v === 'object') {
      const o: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) o[k] = stripLargeStrings(val, depth + 1);
      return o;
    }
    return v;
  };

  const toolTrace: Array<Record<string, Json>> = [];
  const stepAttemptCounters = new Map<string, number>();
  const uiBlocks: Array<Record<string, Json>> = [];
  let finalContent = '';
  let exhaustedWithToolCalls = false;
  const liveRuns = getLiveRunsMap();
  const liveRun: LiveRunState = {
    conversationId,
    steps: [],
    text: '',
    startedAt: new Date().toISOString(),
  };
  liveRuns.set(conversationId, liveRun);

  try {
  for (let round = 0; round < maxRounds; round++) {
    if (round > 0 && liveRun.text) {
      liveRun.text = '';
      await ctx.events.publish(`agent.stream.${streamKey}`, { type: 'round_reset', conversationId }).catch(() => {});
    }
    const channelConsumerKey = activeChannel && activeChannel !== 'chat' ? activeChannel : 'agent';
    const explicitTier: ChatTier | undefined = input.tier === 'fast' || input.tier === 'smart' ? input.tier : undefined;
    const res = await complete(ctx, {
      profileId: input.profileId,
      tier: explicitTier ?? 'smart',
      skipRoute: Boolean(explicitTier),
      callerModule: channelConsumerKey,
      messages,
      tools: AGENT_TOOLS,
      streamRunId: streamKey,
    });
    finalContent = res.content;
    if (res.content) liveRun.text = res.content;
    if (!res.toolCalls.length) {
      exhaustedWithToolCalls = false;
      break;
    }

    exhaustedWithToolCalls = round === maxRounds - 1;
    messages.push({ role: 'assistant', content: res.content || '', tool_calls: res.toolCalls });
    for (const tc of res.toolCalls) {
      let args: Record<string, Json> = {};
      try {
        args = JSON.parse(tc.function.arguments || '{}');
      } catch {
        args = {};
      }
      const stepLabel = describeToolStep(ctx, tc.function.name, args, stepAttemptCounters);
      const targetAct = typeof args.actionId === 'string' && args.actionId ? args.actionId : tc.function.name;
      const stepStartedAt = Date.now();
      liveRun.steps.push({
        actionId: targetAct,
        stepId: tc.id,
        title: stepLabel,
        status: 'running',
        detail: ctx.t('ui.loading'),
      });
      await ctx.events.publish(`agent.stream.${streamKey}`, {
        type: 'tool_start',
        id: tc.id,
        name: tc.function.name,
        args,
        label: stepLabel,
      });
      let toolResult: Json;
      try {
        if (tc.function.name === 'discover') {
          toolResult = (await discover(ctx, args as { appId?: string; query?: string })) as unknown as Json;
        } else if (tc.function.name === 'read_skill') {
          const rs = args as { appId: string; skillId: string };
          toolResult = (await read_skill(ctx, rs)) as unknown as Json;
          markSessionSkillRead('conv:' + conversationId, `${rs.appId}/${rs.skillId}`);
        } else if (tc.function.name === 'invoke') {
          const invArgs = args as { actionId: string; input?: Json };
          if (blockedActions.has(invArgs.actionId)) {
            toolResult = {
              error: `ACTION_BLOCKED_IN_CHANNEL: "${invArgs.actionId}" is blocked inside channel "${activeChannel}" to prevent recursive execution.`,
            };
          } else {
            const blocked = await checkSessionSkillGate(ctx, 'conv:' + conversationId, invArgs.actionId);
            if (blocked) {
              toolResult = blocked as unknown as Json;
            } else {
              const invoked = await invoke(ctx, invArgs, { sessionKey: 'conv:' + conversationId });
              const customCards = await resolveToolUiCards(ctx, {
                actionId: invoked.actionId,
                input: invArgs.input,
                output: invoked.result as Json,
              });
              if (customCards.length > 0) {
                uiBlocks.push(...customCards);
                toolResult = { ...(invoked as Record<string, Json>), uiRendered: true };
              } else {
                toolResult = invoked as unknown as Json;
                if (invoked.uiHint && !suppressDefaultUiHints) {
                  uiBlocks.push({
                    kind: invoked.uiHint,
                    title: invoked.title,
                    actionId: invoked.actionId,
                    data: invoked.result as Json,
                  });
                }
              }
            }
          }
        } else {
          toolResult = { error: `Unknown tool: ${tc.function.name}` };
        }
      } catch (err) {
        toolResult = { error: err instanceof Error ? err.message : String(err) };
      }
      const stepDurationMs = Date.now() - stepStartedAt;
      const outcome = summarizeToolOutcome(ctx, tc.function.name, args, toolResult);
      toolTrace.push({ name: tc.function.name, args, result: stripLargeStrings(toolResult) as Json, label: stepLabel, ok: outcome.ok, summary: outcome.detail, durationMs: stepDurationMs });
      const liveIdx = liveRun.steps.findIndex((s) => s.stepId === tc.id);
      if (liveIdx >= 0) {
        liveRun.steps[liveIdx] = {
          ...liveRun.steps[liveIdx],
          title: stepLabel,
          status: outcome.ok ? 'ok' : 'warn',
          detail: outcome.detail,
        };
      }
      await ctx.events.publish(`agent.stream.${streamKey}`, {
        type: 'tool_end',
        id: tc.id,
        name: tc.function.name,
        label: stepLabel,
        ok: outcome.ok,
        summary: outcome.detail,
        durationMs: stepDurationMs,
      });
      const serialized = JSON.stringify(stripLargeStrings(toolResult));
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: serialized.length > 32000 ? serialized.slice(0, 32000) + '\n...[truncated]' : serialized,
      });
    }
  }

  if (exhaustedWithToolCalls) {
    liveRun.text = '';
    await ctx.events.publish(`agent.stream.${streamKey}`, { type: 'round_reset', conversationId }).catch(() => {});
    const wrapUp = activeChanMeta?.maxRoundsWrapUpPrompt
      || `Tool-call limit reached for this turn. Stop calling tools and give a concise, structured summary based strictly on the verified observations gathered so far, noting any open questions or recommended next steps. Respond in the user's active locale (${ctx.locale}).`;
    messages.push({ role: 'user', content: wrapUp });
    const channelConsumerKey = activeChannel && activeChannel !== 'chat' ? activeChannel : 'agent';
    const explicitTier: ChatTier | undefined = input.tier === 'fast' || input.tier === 'smart' ? input.tier : undefined;
    const wrapRes = await complete(ctx, {
      profileId: input.profileId,
      tier: explicitTier ?? 'smart',
      skipRoute: Boolean(explicitTier),
      callerModule: channelConsumerKey,
      messages,
      streamRunId: streamKey,
    });
    if (wrapRes.content) {
      finalContent = wrapRes.content;
      liveRun.text = wrapRes.content;
    }
  }

  const assistantMsgId = randomUUID();
  await ctx.db.exec(
    'INSERT INTO agent_messages(message_id, conversation_id, role, content_md, tool_calls_json, ui_blocks_json) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)',
    [
      assistantMsgId,
      conversationId,
      'assistant',
      finalContent,
      toolTrace.length ? JSON.stringify(toolTrace) : null,
      uiBlocks.length ? JSON.stringify(uiBlocks) : null,
    ],
  );
  liveRuns.delete(conversationId);
  await ctx.events.publish(`agent.stream.${streamKey}`, { type: 'done', conversationId, messageId: assistantMsgId });
  await ctx.events.publish('agent.thread.updated', {
    conversationId,
    channel: activeChannel,
    messageId: assistantMsgId,
  });
  return {
    conversationId,
    channel: activeChannel,
    messageId: assistantMsgId,
    content: finalContent,
    toolTrace,
    uiBlocks,
  };
  } catch (err) {
    liveRuns.delete(conversationId);
    const errMsg = err instanceof Error ? err.message : String(err);
    const errMd = ctx.t('error.chatFailed', { msg: errMsg });
    await ctx.db.exec(
      'INSERT INTO agent_messages(message_id, conversation_id, role, content_md, tool_calls_json) VALUES ($1,$2,$3,$4,$5::jsonb)',
      [randomUUID(), conversationId, 'assistant', errMd, toolTrace.length ? JSON.stringify(toolTrace) : null],
    ).catch(() => {});
    await ctx.events.publish(`agent.stream.${streamKey}`, { type: 'error', conversationId, error: errMsg }).catch(() => {});
    await ctx.events.publish('agent.thread.updated', { conversationId, channel: activeChannel, phase: 'error' }).catch(() => {});
    throw err;
  } finally {
    liveRuns.delete(conversationId);
  }
}


export async function ingest_source_settings(
  ctx: AppContext,
  input: { sourceId?: string; source?: { name?: string; url?: string } } = {},
) {
  const sourceId = String(input.sourceId || '').trim();
  const srcName = String(input.source?.name || sourceId || 'source').trim();
  const prompt = sourceId
    ? `First read skill ingest/source-authoring and call ingest.sources_get for source "${srcName}" (sourceId=${sourceId}), then help me safely adjust its URL, scope, or parsing rules and verify in sandbox.`
    : 'Help me adjust a data source configuration and parsing rules.';
  return {
    sectionTitle: ctx.t('ext.sourceSettingsTitle'),
    slot: 'assistant',
    order: 80,
    rows: [
      {
        id: 'agent_tune_source',
        kind: 'action',
        label: ctx.t('ext.sourceTuneLabel'),
        description: ctx.t('ext.sourceTuneDesc'),
        buttonLabel: ctx.t('ext.sourceTuneBtn'),
        navigate: { route: 'app:agent:assistant', params: { prompt } },
      },
    ],
  };
}


export async function discover_toolbar_controls(ctx: AppContext) {
  const { route } = await get_route(ctx, { consumerKey: 'discover', defaultTier: 'fast' });
  return {
    controls: [
      {
        kind: 'select',
        id: 'agent_discover_model',
        label: ctx.t('ext.discoverModelLabel'),
        title: ctx.t('ext.activePrefix', { label: route.effectiveLabel }),
        value: route.value,
        options: route.options,
        action: 'agent.save_route',
        input: { consumerKey: 'discover', defaultTier: 'fast' },
      },
    ],
  };
}

export async function pipeline_inspector_actions(
  ctx: AppContext,
  input: { scope?: string; pipelineId?: string; nodeKey?: string; nodeName?: string } = {},
) {
  const pid = String(input.pipelineId || '').trim();
  const routesData = await list_routes(ctx).catch(() => null);
  const buildModelControl = (key: string) => {
    const found = routesData?.items.find((it) => it.key === key);
    if (!found) return null;
    return {
      kind: 'select',
      id: `agent_route_${found.key}`,
      label: ctx.t('ext.modelTierLabel'),
      badge: found.defaultTier === 'fast' ? ctx.t('ext.badgeFast') : ctx.t('ext.badgeSmart'),
      badgeTone: found.defaultTier === 'fast' ? 'warn' : 'accent',
      description: ctx.t('ext.activePrefix', { label: found.effectiveLabel }),
      value: found.value,
      options: found.options,
      action: 'agent.save_route',
      input: { consumerKey: found.key, defaultTier: found.defaultTier },
    };
  };

  if (input.scope === 'node' && pid && input.nodeKey) {
    const nName = String(input.nodeName || input.nodeKey);
    return {
      controls: [
        {
          kind: 'action',
          id: 'agent_edit_node',
          label: ctx.t('ext.nodeEditBtn'),
          tone: 'purple',
          navigate: {
            route: 'app:agent:assistant',
            params: {
              prompt: `First read skill pipeline/pipeline-authoring, inspect pipeline ${pid} node ${input.nodeKey} (${nName}) and downstream dependents, then help me update its code/configSchema and verify with dry_run:`,
            },
          },
        },
      ],
    };
  }

  const controls: Record<string, Json>[] = [];
  const modelCtrl = pid ? buildModelControl(`pipeline:${pid}`) : null;
  if (modelCtrl) controls.push(modelCtrl);
  controls.push({
    kind: 'action',
    id: 'agent_edit_pipeline',
    label: ctx.t('ext.pipelineEditBtn'),
    tone: 'purple',
    fullWidth: true,
    navigate: {
      route: 'app:agent:assistant',
      params: {
        prompt: `First read skill pipeline/pipeline-authoring and inspect pipeline ${pid} (including downstream dependents) via pipeline.get, then help me adjust:`,
      },
    },
  });
  return { controls };
}

export async function packages_channel() {
  return {
    id: 'packages',
    icon: '📦',
    order: 15,
    title: { en: 'Packages', 'zh-CN': '应用管家' },
    description: {
      en: 'AI-driven application install, 3-way upgrade merge, zero-privacy packaging, and GitHub marketplace publishing.',
      'zh-CN': 'AI 驱动的应用安装、三路升级合并、零隐私打包与 GitHub 应用市场发布。',
    },
    suppressDefaultUiHints: true,
    systemPromptAddon:
      'You are operating in the Package Copilot channel ("packages"). Always read "platform/package-review" before calling platform.package_* actions (and "platform/security-review" before platform.registry_publish). Never display raw code diffs to users; explain choices in crisp plain language.',
    starterPrompt: {
      icon: '📦',
      title: { en: 'Browse or Package Apps', 'zh-CN': '浏览应用市场或打包应用' },
      desc: {
        en: 'Check available marketplace packages, audit zero-privacy before .zip export, or publish a PR.',
        'zh-CN': '查询应用市场可用应用与更新，或对本地应用执行零隐私安全体检并打包发布。',
      },
      prompt: {
        en: 'Check the application marketplace via platform.registry_list and summarize installed apps and available updates.',
        'zh-CN': '请查看应用市场目录（platform.registry_list），帮我汇总当前已安装应用与可升级版本。',
      },
    },
  };
}

export async function packages_ai_consumer(ctx: AppContext) {
  return {
    consumers: [
      {
        key: 'packages',
        appId: 'agent',
        title: ctx.t('pkg.consumerTitle'),
        description: ctx.t('pkg.consumerDesc'),
        defaultTier: 'smart',
        group: 'system',
        order: 15,
      },
    ],
  };
}

export async function packages_tool_ui(
  ctx: AppContext,
  input: { actionId?: string; input?: Record<string, unknown>; output?: Record<string, unknown> } = {},
) {
  const act = String(input.actionId || '').trim();
  const out = input.output && typeof input.output === 'object' ? input.output : null;
  if (!out || out.error) return null;

  if (act === 'platform.package_commit') {
    const appId = String(out.appId || '');
    const name = String(out.name || appId);
    const version = String(out.version || '');
    const prevVer = typeof out.previousVersion === 'string' ? out.previousVersion : '';
    const isUpgrade = out.mode === 'upgrade' || Boolean(prevVer);
    const openRoute =
      out.openRoute && typeof out.openRoute === 'object'
        ? (out.openRoute as { route?: string; params?: Record<string, Json> })
        : null;
    const authSites = Array.isArray(out.requiredAuthSites)
      ? (out.requiredAuthSites as Array<{ siteKey?: string; connected?: boolean }>)
      : [];

    const changes: Array<{ field: string; before: string; after: string }> = [];
    if (prevVer) {
      changes.push({ field: ctx.t('pkg.fieldVersion'), before: `v${prevVer}`, after: `v${version}` });
    }
    const actions: Array<Record<string, Json>> = [];
    if (openRoute?.route) {
      actions.push({
        label: ctx.t('pkg.btnOpenApp'),
        tone: 'primary',
        navigate: {
          route: openRoute.route,
          params: (openRoute.params ?? {}) as Json,
        },
      });
    }
    for (const site of authSites) {
      if (site && site.siteKey && !site.connected) {
        actions.push({
          label: ctx.t('pkg.btnConnectSite', { site: site.siteKey }),
          tone: actions.length === 0 ? 'primary' : 'default',
          modal: {
            appId: 'accounts',
            entry: 'ui/connect.html',
            params: { siteKey: site.siteKey },
          },
        });
      }
    }
    if (out.canRollback && prevVer) {
      actions.push({
        label: ctx.t('pkg.btnRollback', { version: prevVer }),
        tone: 'danger',
        pendingLabel: ctx.t('pkg.btnRollingBack'),
        action: 'platform.package_rollback',
        input: { appId },
      });
    }

    return {
      title: isUpgrade
        ? ctx.t('pkg.cardUpgradedTitle', { name })
        : ctx.t('pkg.cardInstalledTitle', { name }),
      subtitle: `${appId}@${version}`,
      status: {
        tone: 'ok',
        label: isUpgrade
          ? ctx.t('pkg.cardUpgradedBadge', { version })
          : ctx.t('pkg.cardInstalledBadge', { version }),
      },
      ...(changes.length > 0 ? { changes } : {}),
      ...(actions.length > 0 ? { actions } : {}),
    };
  }

  if (act === 'platform.package_export') {
    const appId = String(out.appId || '');
    const version = String(out.version || '');
    const filename = String(out.filename || `${appId}-${version}.zip`);
    const kb = Math.max(1, Math.round(Number(out.bytes || 0) / 1024));
    const downloadUrl = String(out.downloadUrl || '');
    const actions: Array<Record<string, Json>> = [];
    if (downloadUrl) {
      actions.push({
        label: ctx.t('pkg.btnDownloadZip', { filename }),
        tone: 'primary',
        download: { url: downloadUrl, filename },
      });
    }
    actions.push({
      label: ctx.t('pkg.btnPublishPr'),
      tone: 'default',
      prompt: ctx.t('pkg.publishPrompt', { appId, version }),
    });
    return {
      title: ctx.t('pkg.cardExportTitle'),
      subtitle: `${appId}@${version}`,
      status: { tone: 'ok', label: ctx.t('pkg.cardExportBadge') },
      summaryMarkdown: ctx.t('pkg.cardExportSummary', {
        filename,
        kb,
        files: Number(out.filesCount || 0),
        records: Number(out.recordsCount || 0),
      }),
      actions,
    };
  }

  if (act === 'platform.registry_publish') {
    const appId = String(out.appId || '');
    const version = String(out.version || '');
    const pr = Number(out.prNumber || 0);
    const prUrl = String(out.prUrl || '');
    return {
      title: ctx.t('pkg.cardPublishTitle'),
      subtitle: `${appId}@${version}`,
      status: { tone: 'ok', label: ctx.t('pkg.cardPublishBadge', { pr }) },
      summaryMarkdown: ctx.t('pkg.cardPublishSummary', {
        appId,
        version,
        fork: String(out.forkRepo || ''),
        branch: String(out.branch || ''),
      }),
      ...(prUrl
        ? {
            actions: [
              {
                label: ctx.t('pkg.btnViewPr', { pr }),
                tone: 'primary',
                externalUrl: prUrl,
              },
            ],
          }
        : {}),
    };
  }

  if (act === 'platform.package_rollback') {
    const appId = String(out.appId || '');
    const prevVer = String(out.previousVersion || '');
    const ver = String(out.version || '');
    return {
      title: ctx.t('pkg.cardRollbackTitle', { appId }),
      subtitle: `${appId}@${ver}`,
      status: { tone: 'ok', label: ctx.t('pkg.cardRollbackBadge', { version: ver }) },
      summaryMarkdown: ctx.t('pkg.cardRollbackSummary', { from: prevVer, to: ver }),
      changes: [{ field: ctx.t('pkg.fieldVersion'), before: `v${prevVer}`, after: `v${ver}` }],
    };
  }

  return null;
}
