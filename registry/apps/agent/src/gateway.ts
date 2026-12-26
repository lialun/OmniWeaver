import { randomUUID } from 'node:crypto';
import type { AppContext, Json } from '@omniweaver/sdk';
import {
  DEFAULT_CONTEXT_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_TIMEOUT_SECONDS,
  extractPositiveInt,
  fetchOptsWithProxy,
  fetchWithTransientRetry,
  getCatalogStatus,
  matchFromPublicCatalog,
  parseMaxTokensLimitFromError,
  refreshPublicCatalog,
  resolveRowWindowSync,
  warmCatalogNonBlocking,
  withEndpointPermit,
  type ChatMsg,
  type ChatTier,
  type ConsumerMeta,
  type ModelKind,
  type ModelRow,
  type ResolvedModelWindow,
  type RouteRow,
  type SlotName,
  type SlotRow,
} from './catalog.ts';
import { calibrate_embedding, embedding_info, switchEmbeddingSlot } from './embedding.ts';

export function resolveConsumerKey(ctx: AppContext, explicitKey?: string): string {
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

async function loadSlotMap(ctx: AppContext): Promise<Map<SlotName, string>> {
  const res = await ctx.db
    .query('SELECT slot, target_id FROM agent_slots', [], 10)
    .catch(() => ({ rows: [] as Record<string, Json>[] }));
  const map = new Map<SlotName, string>();
  for (const r of res.rows as unknown as SlotRow[]) {
    if (r.slot === 'smart' || r.slot === 'fast' || r.slot === 'embedding') {
      map.set(r.slot, String(r.target_id || '').trim());
    }
  }
  return map;
}

async function upsertSlotTarget(ctx: AppContext, slot: SlotName, targetId: string): Promise<void> {
  await ctx.db.exec(
    `INSERT INTO agent_slots(slot, target_id, updated_at)
     VALUES ($1, $2, clock_timestamp())
     ON CONFLICT (slot) DO UPDATE SET target_id=EXCLUDED.target_id, updated_at=clock_timestamp()`,
    [slot, targetId],
  );
}

function resolveActiveChatSlotModels(
  enabledChatModels: ModelRow[],
  slotMap: Map<SlotName, string>,
): {
  smart: ModelRow | null;
  fast: ModelRow | null;
  followsSmart: boolean;
} {
  if (!enabledChatModels.length) {
    return { smart: null, fast: null, followsSmart: true };
  }
  const byId = new Map(enabledChatModels.map((m) => [m.profile_id, m]));
  const smartTarget = slotMap.get('smart') || '';
  const smart = (smartTarget ? byId.get(smartTarget) : undefined) ?? enabledChatModels[0] ?? null;

  const fastTarget = slotMap.get('fast') || '__follow_smart__';
  if (fastTarget === '__follow_smart__') {
    return { smart, fast: smart, followsSmart: true };
  }
  const dedicatedFast = byId.get(fastTarget);
  if (dedicatedFast) {
    return { smart, fast: dedicatedFast, followsSmart: false };
  }
  return { smart, fast: smart, followsSmart: true };
}

async function resolveChatModel(
  ctx: AppContext,
  profileId?: string,
  tier: ChatTier = 'smart',
  options?: { consumerKey?: string; skipRoute?: boolean },
): Promise<{ row: ModelRow; effectiveTier: ChatTier }> {
  if (profileId) {
    const res = await ctx.db.query(
      "SELECT * FROM agent_models WHERE profile_id=$1 AND enabled=true AND kind='chat'",
      [profileId],
      1,
    );
    if (res.rows[0]) return { row: res.rows[0] as unknown as ModelRow, effectiveTier: tier };
    throw new Error(ctx.t('err.chatProfileUnavail', { id: profileId }));
  }

  const [modelsRes, slotMap] = await Promise.all([
    ctx.db.query(
      "SELECT * FROM agent_models WHERE enabled=true AND kind='chat' ORDER BY updated_at DESC",
      [],
      100,
    ),
    loadSlotMap(ctx),
  ]);
  const enabledChatModels = modelsRes.rows as unknown as ModelRow[];
  if (!enabledChatModels.length) {
    throw new Error(ctx.t('err.noChatModel'));
  }

  let effectiveTier: ChatTier = tier;
  const consumerKey = options?.consumerKey?.trim();
  if (!options?.skipRoute && consumerKey) {
    const routeRes = await ctx.db
      .query(
        'SELECT consumer_key, route_mode, tier, profile_id FROM agent_routes WHERE consumer_key=$1',
        [consumerKey],
        1,
      )
      .catch(() => ({ rows: [] as Record<string, Json>[] }));
    const route = routeRes.rows[0] as unknown as RouteRow | undefined;
    if (route) {
      if (route.route_mode === 'profile' && route.profile_id) {
        const pinned = enabledChatModels.find((m) => m.profile_id === route.profile_id);
        if (pinned) return { row: pinned, effectiveTier };
      } else if (route.route_mode === 'tier' && (route.tier === 'fast' || route.tier === 'smart')) {
        effectiveTier = route.tier;
      }
    }
  }

  const slots = resolveActiveChatSlotModels(enabledChatModels, slotMap);
  const chosen = effectiveTier === 'fast' ? slots.fast ?? slots.smart : slots.smart ?? slots.fast;
  if (!chosen) throw new Error(ctx.t('err.noChatModel'));
  return { row: chosen, effectiveTier };
}

function canonicalKeyFromDependent(fromKind: 'app' | 'record', fromId: string): string {
  if (fromKind === 'record' && fromId.startsWith('pipeline:pipeline:')) {
    return `pipeline:${fromId.slice('pipeline:pipeline:'.length)}`;
  }
  return fromId;
}

export async function collectAiConsumers(ctx: AppContext): Promise<ConsumerMeta[]> {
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
        order:
          typeof c.order === 'number'
            ? c.order
            : prev?.order ?? (group === 'pipeline' ? 200 : 100),
      });
    }
  }

  return [...byKey.values()].sort(
    (a, b) => a.order - b.order || a.title.localeCompare(b.title, ctx.locale),
  );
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
  followsSmart: boolean,
) {
  const byProfile = new Map(enabledChatModels.map((m) => [m.profile_id, m]));
  const pickGlobal = (t: ChatTier): ModelRow | null =>
    t === 'fast' ? globalFast ?? globalSmart : globalSmart ?? globalFast;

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
      effectiveTier = consumer.defaultTier;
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
  const fmtModel = (m: ModelRow | null) =>
    m ? `${m.name} (${m.model_id})` : ctx.t('route.unconfigured');
  const fastModelDesc =
    !followsSmart && globalFast
      ? globalFast.name
      : globalSmart
        ? ctx.t('route.followFast', { name: globalSmart.name })
        : ctx.t('route.unconfigured');

  const options: Array<{ value: string; label: string }> = [
    {
      value: 'default',
      label: ctx.t('route.defaultLabel', {
        tier: tierBadgeLabel(ctx, consumer.defaultTier),
        model: defaultGlobal ? defaultGlobal.name : ctx.t('route.unconfigured'),
      }),
    },
    {
      value: 'tier:fast',
      label: ctx.t('route.fastLabel', { model: fastModelDesc }),
    },
    {
      value: 'tier:smart',
      label: ctx.t('route.smartLabel', {
        model: globalSmart ? globalSmart.name : ctx.t('route.unconfigured'),
      }),
    },
    ...enabledChatModels.map((m) => ({
      value: `profile:${m.profile_id}`,
      label: ctx.t('route.profileLabel', { name: m.name, modelId: m.model_id }),
    })),
  ];

  const effectiveLabel = effectiveModel
    ? routeMode === 'profile'
      ? effectiveModel.name
      : ctx.t(effectiveTier === 'fast' ? 'route.effFast' : 'route.effSmart', {
          name: effectiveModel.name,
        })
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
  const [consumers, routesRes, modelsRes, slotMap] = await Promise.all([
    collectAiConsumers(ctx),
    ctx.db.query(
      'SELECT consumer_key, route_mode, tier, profile_id, updated_at FROM agent_routes',
      [],
      200,
    ),
    ctx.db.query(
      "SELECT * FROM agent_models WHERE enabled=true AND kind='chat' ORDER BY updated_at DESC",
      [],
      100,
    ),
    loadSlotMap(ctx),
  ]);
  const enabledChatModels = modelsRes.rows as unknown as ModelRow[];
  const { smart: globalSmart, fast: globalFast, followsSmart } = resolveActiveChatSlotModels(
    enabledChatModels,
    slotMap,
  );
  const routeMap = new Map((routesRes.rows as unknown as RouteRow[]).map((r) => [r.consumer_key, r]));

  const items = consumers.map((c) =>
    buildRouteView(
      ctx,
      c,
      routeMap.get(c.key),
      enabledChatModels,
      globalSmart,
      globalFast,
      followsSmart,
    ),
  );
  const customCount = items.filter((it) => it.routeMode !== 'default').length;
  return {
    items,
    customCount,
    models: enabledChatModels.map((m) => ({
      profileId: m.profile_id,
      name: m.name,
      modelId: m.model_id,
      kind: m.kind,
    })),
    defaults: {
      smart: globalSmart
        ? { profileId: globalSmart.profile_id, name: globalSmart.name, modelId: globalSmart.model_id }
        : null,
      fast: globalFast
        ? {
            profileId: globalFast.profile_id,
            name: globalFast.name,
            modelId: globalFast.model_id,
            followsSmart,
          }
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
  const [routeRes, modelsRes, slotMap] = await Promise.all([
    ctx.db.query(
      'SELECT consumer_key, route_mode, tier, profile_id FROM agent_routes WHERE consumer_key=$1',
      [consumerKey],
      1,
    ),
    ctx.db.query(
      "SELECT * FROM agent_models WHERE enabled=true AND kind='chat' ORDER BY updated_at DESC",
      [],
      100,
    ),
    loadSlotMap(ctx),
  ]);
  const enabledChatModels = modelsRes.rows as unknown as ModelRow[];
  const { smart: globalSmart, fast: globalFast, followsSmart } = resolveActiveChatSlotModels(
    enabledChatModels,
    slotMap,
  );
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
      followsSmart,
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
  let tier: ChatTier | null =
    input.tier === 'fast' ? 'fast' : input.tier === 'smart' ? 'smart' : null;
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
      "SELECT profile_id FROM agent_models WHERE profile_id=$1 AND enabled=true AND kind='chat'",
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

export async function reset_routes(ctx: AppContext) {
  await ctx.db.exec('DELETE FROM agent_routes', []);
  const all = await list_routes(ctx);
  return { ok: true, ...all };
}

export async function select_slot(
  ctx: AppContext,
  input: { slot: SlotName; profileId: string },
) {
  const slot = input.slot;
  const targetId = String(input.profileId || '').trim();
  if (!targetId) throw new Error(ctx.t('route.missingProfile'));

  if (slot === 'embedding') {
    const emb = await switchEmbeddingSlot(ctx, targetId);
    return { ok: true, slot, activeEmbedding: emb };
  }

  if (slot === 'fast' && targetId === '__follow_smart__') {
    await upsertSlotTarget(ctx, 'fast', '__follow_smart__');
    const info = await model_info(ctx, { tier: 'fast' });
    return { ok: true, slot, followsSmart: true, model: info };
  }

  const res = await ctx.db.query(
    "SELECT profile_id FROM agent_models WHERE profile_id=$1 AND kind='chat'",
    [targetId],
    1,
  );
  if (!res.rows[0]) throw new Error(ctx.t('err.chatProfileUnavail', { id: targetId }));

  await ctx.db.exec(
    'UPDATE agent_models SET enabled=true, updated_at=clock_timestamp() WHERE profile_id=$1',
    [targetId],
  );
  await upsertSlotTarget(ctx, slot, targetId);
  const info = await model_info(ctx, { tier: slot });
  return { ok: true, slot, followsSmart: false, model: info };
}

export async function model_info(
  ctx: AppContext,
  input: { profileId?: string; tier?: ChatTier; callerModule?: string; refreshCatalog?: boolean } = {},
): Promise<ResolvedModelWindow> {
  const tier: ChatTier = input.tier === 'fast' ? 'fast' : 'smart';
  if (input.refreshCatalog) {
    await refreshPublicCatalog(ctx, true).catch(() => {});
  } else {
    await warmCatalogNonBlocking(ctx);
  }
  const hasCaller = Boolean(input.callerModule?.trim() || ctx.caller?.appId || ctx.caller?.recordId);
  const consumerKey = hasCaller ? resolveConsumerKey(ctx, input.callerModule) : undefined;
  try {
    const { row, effectiveTier } = await resolveChatModel(ctx, input.profileId, tier, {
      consumerKey,
      skipRoute: !hasCaller,
    });
    return resolveRowWindowSync(row, effectiveTier);
  } catch {
    return {
      configured: false,
      profileId: '',
      name: '',
      modelId: '',
      kind: 'chat',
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
    const res = await ctx.db.query(
      'SELECT * FROM agent_models WHERE profile_id=$1',
      [input.reuseProfileId],
      1,
    );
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

  await warmCatalogNonBlocking(ctx);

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
  const rawArr = Array.isArray(json.data)
    ? json.data
    : Array.isArray(json.models)
      ? json.models
      : [];

  const discovered: Array<{
    id: string;
    contextTokens: number | null;
    maxOutputTokens: number | null;
    source: 'endpoint' | 'catalog' | 'unknown';
  }> = [];

  const endpointMetaUpdates: Array<{ modelId: string; ctxTok: number | null; outTok: number | null }> = [];
  const seen = new Set<string>();
  for (const item of rawArr) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawId =
      typeof obj.id === 'string'
        ? obj.id.trim()
        : typeof obj.name === 'string'
          ? obj.name.trim()
          : '';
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
      endpointMetaUpdates.push({
        modelId: rawId,
        ctxTok: epCtx ?? null,
        outTok: epOut ?? null,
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

  // Persist any endpoint-reported limits onto matching saved profiles for instant P2 resolution
  if (endpointMetaUpdates.length > 0) {
    const savedRes = await ctx.db
      .query(
        'SELECT profile_id, model_id FROM agent_models WHERE lower(base_url) = lower($1)',
        [baseUrl],
        100,
      )
      .catch(() => ({ rows: [] as Record<string, Json>[] }));
    const metaByModel = new Map(
      endpointMetaUpdates.map((u) => [u.modelId.toLowerCase(), u]),
    );
    for (const r of savedRes.rows) {
      const hit = metaByModel.get(String(r.model_id ?? '').toLowerCase());
      if (hit) {
        await ctx.db
          .exec(
            `UPDATE agent_models
             SET endpoint_context_tokens = COALESCE($2, endpoint_context_tokens),
                 endpoint_max_output_tokens = COALESCE($3, endpoint_max_output_tokens)
             WHERE profile_id = $1`,
            [String(r.profile_id), hit.ctxTok, hit.outTok],
          )
          .catch(() => {});
      }
    }
  }

  discovered.sort((a, b) => a.id.localeCompare(b.id));
  return {
    baseUrl,
    count: discovered.length,
    catalogCachedCount: getCatalogStatus().cachedModels,
    models: discovered,
  };
}

export async function list_models(ctx: AppContext, input: { enabledOnly?: boolean; refreshCatalog?: boolean } = {}) {
  if (input.refreshCatalog) {
    await refreshPublicCatalog(ctx, true).catch(() => {});
  } else {
    await warmCatalogNonBlocking(ctx);
  }
  const sql = input.enabledOnly
    ? 'SELECT * FROM agent_models WHERE enabled=true ORDER BY kind ASC, updated_at DESC'
    : 'SELECT * FROM agent_models ORDER BY kind ASC, updated_at DESC';
  const [res, slotMap, activeEmbedding] = await Promise.all([
    ctx.db.query(sql, [], 100),
    loadSlotMap(ctx),
    embedding_info(ctx, { refreshStatus: Boolean(input.refreshCatalog) }),
  ]);

  const typedRows = res.rows as unknown as ModelRow[];
  const enabledChat = typedRows.filter((r) => r.kind === 'chat' && r.enabled);
  const { smart: smartModel, fast: fastModel, followsSmart } = resolveActiveChatSlotModels(
    enabledChat,
    slotMap,
  );

  const items = typedRows.map((row) => {
    if (row.kind === 'embedding') {
      const ctxVal =
        row.context_tokens && row.context_tokens > 0
          ? row.context_tokens
          : row.endpoint_context_tokens && row.endpoint_context_tokens > 0
            ? row.endpoint_context_tokens
            : null;
      return {
        ...row,
        has_api_key: Boolean(row.secret_name),
        effective_context_tokens: ctxVal,
        effective_max_output_tokens: null,
        window_source: row.context_tokens && row.context_tokens > 0 ? 'manual' : ctxVal ? 'endpoint' : null,
        matched_catalog_id: null,
      };
    }
    const win = resolveRowWindowSync(row);
    return {
      ...row,
      has_api_key: Boolean(row.secret_name),
      effective_context_tokens: win.contextTokens,
      effective_max_output_tokens: win.maxOutputTokens,
      window_source: win.windowSource,
      matched_catalog_id: win.matchedCatalogId,
    };
  });

  const emptyChatSlot = (tier: ChatTier): ResolvedModelWindow => ({
    configured: false,
    profileId: '',
    name: '',
    modelId: '',
    kind: 'chat',
    tier,
    contextTokens: DEFAULT_CONTEXT_TOKENS,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    configuredContextTokens: 0,
    configuredMaxOutputTokens: 0,
    matchedCatalogId: null,
    windowSource: 'default',
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  });

  const smartInfo = smartModel ? resolveRowWindowSync(smartModel, 'smart') : emptyChatSlot('smart');
  const fastInfo = fastModel ? resolveRowWindowSync(fastModel, 'fast') : emptyChatSlot('fast');

  return {
    items,
    activeEmbedding,
    activeSlots: {
      smart: smartInfo,
      fast: {
        ...fastInfo,
        followsSmart: Boolean(smartInfo.configured && followsSmart),
      },
      embedding: activeEmbedding,
    },
    catalogStatus: getCatalogStatus(),
  };
}

function inferProviderShortName(baseUrl: string): string {
  const u = baseUrl.toLowerCase();
  if (u.includes('deepseek')) return 'DeepSeek';
  if (u.includes('siliconflow')) return 'SiliconFlow';
  if (u.includes('openrouter')) return 'OpenRouter';
  if (u.includes('anthropic')) return 'Claude';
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
    kind?: ModelKind;
    assignSlot?: 'smart' | 'fast' | 'embedding' | 'none';
    dimensions?: number;
    contextTokens?: number | null;
    maxOutputTokens?: number | null;
    endpointContextTokens?: number | null;
    endpointMaxOutputTokens?: number | null;
    timeoutSeconds?: number | null;
    maxConcurrency?: number | null;
    useProxy?: boolean;
    enabled?: boolean;
  },
) {
  const kind: ModelKind = input.kind === 'embedding' ? 'embedding' : 'chat';
  if (kind === 'embedding' && input.protocol !== 'openai') {
    throw new Error(ctx.t('emb.extOpenAiOnly'));
  }
  const cleanBaseUrl = String(input.baseUrl ?? '').trim().replace(/\/+$/, '');
  const cleanModelId = String(input.modelId ?? '').trim();
  if (!cleanBaseUrl) throw new Error(ctx.t('err.baseUrlRequired'));
  if (!cleanModelId) throw new Error(ctx.t('err.modelIdRequired'));

  const isUpdate = Boolean(input.profileId?.trim());
  const modelTail = cleanModelId.split('/').pop() || cleanModelId;
  const rawSlug =
    modelTail
      .replace(/[^a-z0-9]+/gi, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase()
      .slice(0, 26) || 'model';
  const profileId = isUpdate
    ? input.profileId!.trim().replace(/[^a-z0-9_-]/gi, '_').toLowerCase()
    : `${kind}_${rawSlug}_${randomUUID().replace(/-/g, '').slice(0, 4)}`;
  const displayName = input.name?.trim()
    ? input.name.trim()
    : `${inferProviderShortName(cleanBaseUrl)} · ${modelTail}`;

  const dims =
    kind === 'embedding' && input.dimensions && Number(input.dimensions) > 0
      ? Math.round(Number(input.dimensions))
      : null;
  const contextTokens =
    input.contextTokens !== undefined && input.contextTokens !== null && Number(input.contextTokens) > 0
      ? Math.max(512, Math.min(32_000_000, Math.round(Number(input.contextTokens))))
      : null;
  const maxOutputTokens =
    kind === 'chat' &&
    input.maxOutputTokens !== undefined &&
    input.maxOutputTokens !== null &&
    Number(input.maxOutputTokens) > 0
      ? Math.max(256, Math.min(1_000_000, Math.round(Number(input.maxOutputTokens))))
      : null;
  const epCtx =
    input.endpointContextTokens !== undefined &&
    input.endpointContextTokens !== null &&
    Number(input.endpointContextTokens) > 0
      ? Math.round(Number(input.endpointContextTokens))
      : null;
  const epOut =
    kind === 'chat' &&
    input.endpointMaxOutputTokens !== undefined &&
    input.endpointMaxOutputTokens !== null &&
    Number(input.endpointMaxOutputTokens) > 0
      ? Math.round(Number(input.endpointMaxOutputTokens))
      : null;
  const timeoutSeconds =
    input.timeoutSeconds !== undefined && input.timeoutSeconds !== null && Number(input.timeoutSeconds) >= 10
      ? Math.min(600, Math.round(Number(input.timeoutSeconds)))
      : null;
  const maxConcurrency =
    input.maxConcurrency !== undefined && input.maxConcurrency !== null && Number(input.maxConcurrency) >= 1
      ? Math.min(256, Math.round(Number(input.maxConcurrency)))
      : null;

  const candidateSecretName = `agent_${profileId.replace(/[^a-z0-9_-]/gi, '_').toLowerCase()}`;
  let finalSecretName: string | null = null;
  if (input.apiKey && input.apiKey.trim()) {
    await ctx.secrets.set(candidateSecretName, input.apiKey.trim());
    finalSecretName = candidateSecretName;
  } else if (input.reuseProfileId) {
    const srcRes = await ctx.db.query(
      'SELECT secret_name FROM agent_models WHERE profile_id=$1',
      [input.reuseProfileId],
      1,
    );
    const srcSecret = srcRes.rows[0]?.secret_name ? String(srcRes.rows[0].secret_name) : null;
    if (srcSecret) {
      if (srcSecret === candidateSecretName) {
        finalSecretName = candidateSecretName;
      } else {
        const val = await ctx.secrets.get(srcSecret);
        if (val) {
          await ctx.secrets.set(candidateSecretName, val);
          finalSecretName = candidateSecretName;
        }
      }
    }
  } else if (isUpdate) {
    const existingRes = await ctx.db.query(
      'SELECT secret_name FROM agent_models WHERE profile_id=$1',
      [profileId],
      1,
    );
    finalSecretName = existingRes.rows[0]?.secret_name
      ? String(existingRes.rows[0].secret_name)
      : null;
  }

  await ctx.db.exec(
    `INSERT INTO agent_models(
       profile_id, name, protocol, base_url, model_id, secret_name, kind, dimensions,
       context_tokens, max_output_tokens, endpoint_context_tokens, endpoint_max_output_tokens,
       timeout_seconds, max_concurrency, use_proxy, enabled, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,clock_timestamp())
     ON CONFLICT (profile_id) DO UPDATE SET
       name=EXCLUDED.name,
       protocol=EXCLUDED.protocol,
       base_url=EXCLUDED.base_url,
       model_id=EXCLUDED.model_id,
       secret_name=EXCLUDED.secret_name,
       kind=EXCLUDED.kind,
       dimensions=COALESCE(EXCLUDED.dimensions, agent_models.dimensions),
       context_tokens=EXCLUDED.context_tokens,
       max_output_tokens=EXCLUDED.max_output_tokens,
       endpoint_context_tokens=COALESCE(EXCLUDED.endpoint_context_tokens, agent_models.endpoint_context_tokens),
       endpoint_max_output_tokens=COALESCE(EXCLUDED.endpoint_max_output_tokens, agent_models.endpoint_max_output_tokens),
       timeout_seconds=EXCLUDED.timeout_seconds,
       max_concurrency=EXCLUDED.max_concurrency,
       use_proxy=EXCLUDED.use_proxy,
       enabled=EXCLUDED.enabled,
       updated_at=clock_timestamp()`,
    [
      profileId,
      displayName,
      input.protocol,
      cleanBaseUrl,
      cleanModelId,
      finalSecretName,
      kind,
      dims,
      contextTokens,
      maxOutputTokens,
      epCtx,
      epOut,
      timeoutSeconds,
      maxConcurrency,
      Boolean(input.useProxy),
      input.enabled ?? true,
    ],
  );

  // Determine slot assignment without mutating other models' physical kind
  let assignedSlot: SlotName | null = null;
  if (kind === 'embedding') {
    if (input.assignSlot === 'embedding' || (!isUpdate && input.assignSlot !== 'none')) {
      await upsertSlotTarget(ctx, 'embedding', profileId);
      assignedSlot = 'embedding';
      await calibrate_embedding(ctx, { profileId, force: true }).catch(() => {});
    }
  } else {
    const slotMap = await loadSlotMap(ctx);
    if (input.assignSlot === 'smart' || input.assignSlot === 'fast') {
      await upsertSlotTarget(ctx, input.assignSlot, profileId);
      assignedSlot = input.assignSlot;
    } else if (!isUpdate && input.assignSlot !== 'none' && !slotMap.get('smart')) {
      await upsertSlotTarget(ctx, 'smart', profileId);
      assignedSlot = 'smart';
    }
  }

  void warmCatalogNonBlocking(ctx);

  return {
    ok: true,
    profileId,
    name: displayName,
    kind,
    assignedSlot,
    dimensions: dims,
    contextTokens,
    maxOutputTokens,
    secretName: finalSecretName,
  };
}

export async function delete_model(ctx: AppContext, input: { profileId: string }) {
  const existing = await ctx.db.query(
    'SELECT secret_name FROM agent_models WHERE profile_id=$1',
    [input.profileId],
    1,
  );
  const secretName = existing.rows[0]?.secret_name as string | undefined;
  await ctx.db.exec('DELETE FROM agent_models WHERE profile_id=$1', [input.profileId]);
  await ctx.db.exec("DELETE FROM agent_slots WHERE slot='smart' AND target_id=$1", [input.profileId]);
  await ctx.db.exec(
    "UPDATE agent_slots SET target_id='__follow_smart__', updated_at=clock_timestamp() WHERE slot='fast' AND target_id=$1",
    [input.profileId],
  );
  await ctx.db.exec("DELETE FROM agent_slots WHERE slot='embedding' AND target_id=$1", [
    input.profileId,
  ]);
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
  const requestedTier: ChatTier = input.tier === 'fast' ? 'fast' : 'smart';
  const consumerKey = resolveConsumerKey(ctx, input.callerModule);
  await warmCatalogNonBlocking(ctx);
  const { row: model, effectiveTier } = await resolveChatModel(ctx, input.profileId, requestedTier, {
    consumerKey,
    skipRoute: Boolean(input.skipRoute),
  });
  const win = resolveRowWindowSync(model, effectiveTier);
  let effectiveMaxTokens =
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
  const toolCalls: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }> = [];

  try {
    const proxyOpts = fetchOptsWithProxy(ctx.proxyUrl, Boolean(model.use_proxy));
    const modelConc = model.max_concurrency && model.max_concurrency > 0 ? model.max_concurrency : 32;
    const wantStream = Boolean(input.streamRunId);

    if (model.protocol === 'anthropic') {
      const systemParts = input.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n\n');
      const anthropicMsgs: Array<{
        role: 'user' | 'assistant';
        content: string | Array<Record<string, unknown>>;
      }> = [];
      for (const m of input.messages) {
        if (m.role === 'system') continue;
        if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
          const blocks: Array<Record<string, unknown>> = [];
          if (m.content) blocks.push({ type: 'text', text: m.content });
          for (const tc of m.tool_calls) {
            let parsedArgs: unknown = {};
            try {
              parsedArgs = JSON.parse(tc.function.arguments || '{}');
            } catch {
              parsedArgs = {};
            }
            blocks.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.function.name,
              input: parsedArgs && typeof parsedArgs === 'object' ? parsedArgs : {},
            });
          }
          anthropicMsgs.push({ role: 'assistant', content: blocks });
        } else if (m.role === 'tool') {
          const block = {
            type: 'tool_result',
            tool_use_id: m.tool_call_id || 'unknown',
            content: m.content,
          };
          const prev = anthropicMsgs[anthropicMsgs.length - 1];
          if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
            prev.content.push(block);
          } else {
            anthropicMsgs.push({ role: 'user', content: [block] });
          }
        } else {
          anthropicMsgs.push({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: m.content,
          });
        }
      }
      const anthropicTools =
        Array.isArray(input.tools) && input.tools.length > 0
          ? input.tools
              .map((t) => {
                const fn = ((t as Record<string, unknown>)?.function ?? t) as Record<
                  string,
                  unknown
                >;
                return {
                  name: String(fn?.name ?? ''),
                  description: String(fn?.description ?? ''),
                  input_schema:
                    fn?.parameters && typeof fn.parameters === 'object'
                      ? fn.parameters
                      : { type: 'object', properties: {} },
                };
              })
              .filter((t) => t.name)
          : [];
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
      };
      if (apiKey) headers['x-api-key'] = apiKey;

      let anthropicMaxTokens = effectiveMaxTokens ?? Math.min(8192, win.maxOutputTokens);
      const sendAnthropic = (maxTok: number) =>
        withEndpointPermit(`ext:${model.profile_id}`, modelConc, () =>
          fetchWithTransientRetry(`${model.base_url}/messages`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: model.model_id,
              max_tokens: maxTok,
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

      let resp = await sendAnthropic(anthropicMaxTokens);
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        const clamped = parseMaxTokensLimitFromError(resp.status, errText, anthropicMaxTokens);
        if (clamped) {
          anthropicMaxTokens = clamped;
          await ctx.db
            .exec(
              'UPDATE agent_models SET endpoint_max_output_tokens=$2 WHERE profile_id=$1',
              [model.profile_id, clamped],
            )
            .catch(() => {});
          resp = await sendAnthropic(anthropicMaxTokens);
          if (!resp.ok) {
            const retryErr = await resp.text().catch(() => '');
            throw new Error(`Anthropic HTTP ${resp.status}: ${retryErr.slice(0, 300)}`);
          }
        } else {
          throw new Error(`Anthropic HTTP ${resp.status}: ${errText.slice(0, 300)}`);
        }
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
            try {
              ev = JSON.parse(payload);
            } catch {
              continue;
            }
            const evType = String(ev.type || '');
            if (evType === 'message_start') {
              const u = (ev.message as Record<string, unknown> | undefined)?.usage as
                | Record<string, number>
                | undefined;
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
                  args:
                    blk.input &&
                    typeof blk.input === 'object' &&
                    Object.keys(blk.input as object).length
                      ? JSON.stringify(blk.input)
                      : '',
                });
              }
            } else if (evType === 'content_block_delta') {
              const delta = ev.delta as Record<string, unknown> | undefined;
              const bIdx = Number(ev.index ?? 0);
              if (
                delta &&
                delta.type === 'text_delta' &&
                typeof delta.text === 'string' &&
                delta.text
              ) {
                content += delta.text;
                await ctx.events.publish(`agent.stream.${input.streamRunId}`, {
                  type: 'delta',
                  text: delta.text,
                });
              } else if (
                delta &&
                delta.type === 'input_json_delta' &&
                typeof delta.partial_json === 'string'
              ) {
                const cur = tuMap.get(bIdx);
                if (cur) cur.args += delta.partial_json;
              }
            }
          }
        }
        for (const [, tu] of [...tuMap.entries()].sort(([a], [b]) => a - b)) {
          toolCalls.push({
            id: tu.id,
            type: 'function',
            function: { name: tu.name, arguments: tu.args || '{}' },
          });
        }
      } else {
        const data = (await resp.json()) as Record<string, unknown>;
        const blocks =
          (data.content as Array<{
            type: string;
            text?: string;
            id?: string;
            name?: string;
            input?: unknown;
          }>) ?? [];
        content = blocks
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('');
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
      const sendOpenAi = (maxTok: number | undefined) =>
        withEndpointPermit(`ext:${model.profile_id}`, modelConc, () =>
          fetchWithTransientRetry(`${model.base_url}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: model.model_id,
              messages: input.messages,
              ...(typeof input.temperature === 'number' ? { temperature: input.temperature } : {}),
              ...(typeof maxTok === 'number' ? { max_tokens: maxTok } : {}),
              ...(input.tools?.length ? { tools: input.tools } : {}),
              stream: wantStream,
              ...(wantStream ? { stream_options: { include_usage: true } } : {}),
            }),
            signal: AbortSignal.timeout(timeoutMs),
            ...proxyOpts,
          } as RequestInit),
        );

      let resp = await sendOpenAi(effectiveMaxTokens);
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        const clamped = parseMaxTokensLimitFromError(resp.status, errText, effectiveMaxTokens);
        if (clamped) {
          effectiveMaxTokens = clamped;
          await ctx.db
            .exec(
              'UPDATE agent_models SET endpoint_max_output_tokens=$2 WHERE profile_id=$1',
              [model.profile_id, clamped],
            )
            .catch(() => {});
          resp = await sendOpenAi(effectiveMaxTokens);
          if (!resp.ok) {
            const retryErr = await resp.text().catch(() => '');
            throw new Error(`OpenAI HTTP ${resp.status}: ${retryErr.slice(0, 300)}`);
          }
        } else {
          throw new Error(`OpenAI HTTP ${resp.status}: ${errText.slice(0, 300)}`);
        }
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
              const compDet =
                (usage.completion_tokens_details as Record<string, number> | undefined) ?? {};
              const promptDet =
                (usage.prompt_tokens_details as Record<string, number> | undefined) ?? {};
              reasoningTokens = Number(compDet.reasoning_tokens ?? reasoningTokens);
              cacheReadTokens = Number(promptDet.cached_tokens ?? cacheReadTokens);
            }
            const choice = (chunk.choices as Array<{ delta?: Record<string, unknown> }>)?.[0];
            const delta = choice?.delta;
            if (delta && typeof delta.content === 'string' && delta.content) {
              content += delta.content;
              await ctx.events.publish(`agent.stream.${input.streamRunId}`, {
                type: 'delta',
                text: delta.content,
              });
            }
            const tcs = delta?.tool_calls as
              | Array<{
                  index: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>
              | undefined;
            if (Array.isArray(tcs)) {
              for (const tc of tcs) {
                const cur = tcMap.get(tc.index) ?? {
                  id: tc.id ?? `call_${tc.index}`,
                  name: '',
                  args: '',
                };
                if (tc.id) cur.id = tc.id;
                if (tc.function?.name) cur.name += tc.function.name;
                if (tc.function?.arguments) cur.args += tc.function.arguments;
                tcMap.set(tc.index, cur);
              }
            }
          }
        }
        for (const [, tc] of [...tcMap.entries()].sort(([a], [b]) => a - b)) {
          toolCalls.push({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.args },
          });
        }
      } else {
        const data = (await resp.json()) as Record<string, unknown>;
        const msg =
          (data.choices as Array<{ message?: Record<string, unknown> }>)?.[0]?.message ?? {};
        content = String(msg.content ?? '');
        if (Array.isArray(msg.tool_calls)) {
          for (const tc of msg.tool_calls as Array<{
            id: string;
            function: { name: string; arguments: string };
          }>) {
            toolCalls.push({ id: tc.id, type: 'function', function: tc.function });
          }
        }
        const usage = (data.usage as Record<string, unknown>) ?? {};
        inputTokens = Number(usage.prompt_tokens ?? 0);
        outputTokens = Number(usage.completion_tokens ?? 0);
        const compDet =
          (usage.completion_tokens_details as Record<string, number> | undefined) ?? {};
        const promptDet =
          (usage.prompt_tokens_details as Record<string, number> | undefined) ?? {};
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
        effectiveTier,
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
      tier: effectiveTier,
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
      [
        callId,
        model.profile_id,
        effectiveTier,
        consumerKey,
        input.traceId ?? null,
        latencyMs,
        errMsg.slice(0, 1000),
      ],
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
      reply: ctx.t('probe.builtinOk', {
        dims: cal.dimensions,
        noise: cal.noiseMean,
        hard: cal.hardNegMean,
        same: cal.sameEventMean,
        th: cal.highThreshold,
      }),
    };
  }
  const rowRes = await ctx.db.query(
    'SELECT kind FROM agent_models WHERE profile_id=$1',
    [input.profileId],
    1,
  );
  const kind = String(rowRes.rows[0]?.kind ?? 'chat');
  if (kind === 'embedding') {
    const cal = await calibrate_embedding(ctx, { profileId: input.profileId, force: true });
    return {
      ok: true,
      profileId: input.profileId,
      modelId: cal.modelId,
      dimensions: cal.dimensions,
      latencyMs: 0,
      reply: ctx.t('probe.extOk', {
        dims: cal.dimensions,
        noise: cal.noiseMean,
        hard: cal.hardNegMean,
        same: cal.sameEventMean,
        th: cal.highThreshold,
      }),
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
    reply: ctx.t('probe.chatOk', {
      reply: res.content.slice(0, 60),
      ctx: (res.window.contextTokens / 1000).toFixed(0),
      out: (res.window.maxOutputTokens / 1000).toFixed(0),
    }),
  };
}

export async function usage_summary(
  ctx: AppContext,
  input: { days?: number; limit?: number } = {},
) {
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
