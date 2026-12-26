import { createHash, randomUUID } from 'node:crypto';
import type { AppContext } from '@omniweaver/sdk';
import {
  fetchOptsWithProxy,
  fetchWithTransientRetry,
  withEndpointPermit,
  type EmbedInputType,
  type EmbedOutput,
  type EmbeddingCalibration,
  type EmbeddingInfo,
  type ModelRow,
} from './catalog.ts';

const BUILTIN_EMBEDDING_MODEL = 'qwen3-embedding-0.6b-q8-0';
const BUILTIN_EMBEDDING_DIMS = 1024;
const BUILTIN_MAX_TOKENS = 4096;
const BUILTIN_MAX_CHARS = 3600;
const EXTERNAL_MAX_CHARS = 6000;
const QWEN3_CLUSTER_INSTRUCT =
  'Instruct: Represent this news report or event summary for cross-lingual event clustering and semantic deduplication\nQuery: ';
const QWEN3_QUERY_INSTRUCT =
  'Instruct: Given a search query, retrieve relevant multilingual news articles and intelligence passages\nQuery: ';

const BUILTIN_EMBEDDING_SPACE = createHash('sha256')
  .update(`builtin:${BUILTIN_EMBEDDING_MODEL}:${BUILTIN_EMBEDDING_DIMS}:qwen3-instruct-v1`)
  .digest('hex')
  .slice(0, 16);

function resolveBuiltinEmbeddingUrl(ctx?: AppContext): string {
  return (ctx?.localEmbeddingUrl || 'http://embedding:8080').replace(/\/+$/, '');
}

let builtinHealthCache: { deployed: boolean; checkedAt: number; statusText: string } = {
  deployed: false,
  checkedAt: 0,
  statusText: 'unchecked',
};

export async function probeBuiltinEmbeddingDeployment(
  ctx: AppContext,
  force = false,
): Promise<{ deployed: boolean; statusText: string }> {
  const now = Date.now();
  if (!force && builtinHealthCache.checkedAt > 0 && now - builtinHealthCache.checkedAt < 15_000) {
    return { deployed: builtinHealthCache.deployed, statusText: builtinHealthCache.statusText };
  }
  try {
    const resp = await fetch(`${resolveBuiltinEmbeddingUrl(ctx)}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(1800),
    });
    const deployed = resp.ok;
    const statusText = deployed
      ? ctx.t('emb.builtinOnline')
      : ctx.t('emb.builtinNotReady', { status: resp.status });
    builtinHealthCache = { deployed, checkedAt: now, statusText };
    return { deployed, statusText };
  } catch {
    const statusText = ctx.t('emb.builtinMissing');
    builtinHealthCache = { deployed: false, checkedAt: now, statusText };
    return { deployed: false, statusText };
  }
}

const embeddingLru = new Map<string, number[]>();
const EMBEDDING_LRU_MAX = 512;
let localEmbedPending = 0;

function sha256Short(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

function safeUnicodeSlice(text: string, maxChars: number): string {
  const trimmed = text.replace(/\0/g, '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  return Array.from(trimmed).slice(0, maxChars).join('');
}

function lruGet(key: string): number[] | undefined {
  const hit = embeddingLru.get(key);
  if (!hit) return undefined;
  embeddingLru.delete(key);
  embeddingLru.set(key, hit);
  return hit;
}

function lruSet(key: string, vec: number[]) {
  if (embeddingLru.has(key)) embeddingLru.delete(key);
  else if (embeddingLru.size >= EMBEDDING_LRU_MAX) {
    const oldest = embeddingLru.keys().next().value;
    if (oldest) embeddingLru.delete(oldest);
  }
  embeddingLru.set(key, vec);
}

function validateAndNormalizeVector(
  ctx: AppContext,
  vec: unknown,
  expectedDims?: number | null,
): number[] {
  if (!Array.isArray(vec) || vec.length < 32 || vec.length > 8192) {
    throw new Error(ctx.t('emb.badDims'));
  }
  if (expectedDims && expectedDims > 0 && vec.length !== expectedDims) {
    throw new Error(ctx.t('emb.dimsMismatch', { expected: expectedDims, got: vec.length }));
  }
  const nums = new Array<number>(vec.length);
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const n = Number(vec[i]);
    if (!Number.isFinite(n)) throw new Error(ctx.t('emb.nonFinite'));
    nums[i] = n;
    normSq += n * n;
  }
  const norm = Math.sqrt(normSq);
  if (norm < 1e-8) throw new Error(ctx.t('emb.zeroVec'));
  for (let i = 0; i < nums.length; i++) nums[i]! /= norm;
  return nums;
}

function formatBuiltinQwenInput(text: string, inputType: EmbedInputType): string {
  if (inputType === 'passage') return text;
  if (inputType === 'query') return `${QWEN3_QUERY_INSTRUCT}${text}`;
  return `${QWEN3_CLUSTER_INSTRUCT}${text}`;
}

function externalSpaceFor(row: ModelRow, dims: number): string {
  return createHash('sha256')
    .update(`external:${row.base_url}:${row.model_id}:${dims}`)
    .digest('hex')
    .slice(0, 16);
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
      "SELECT * FROM agent_models WHERE profile_id=$1 AND kind='embedding' AND enabled=true",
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

  const [slotRes, extRes] = await Promise.all([
    ctx.db.query("SELECT target_id FROM agent_slots WHERE slot='embedding'", [], 1),
    ctx.db.query(
      "SELECT * FROM agent_models WHERE kind='embedding' AND enabled=true ORDER BY updated_at DESC",
      [],
      50,
    ),
  ]);
  const slotTarget = slotRes.rows[0]?.target_id ? String(slotRes.rows[0].target_id) : '';
  const extModels = extRes.rows as unknown as ModelRow[];

  if (slotTarget && slotTarget !== 'builtin') {
    const matched = extModels.find((m) => m.profile_id === slotTarget);
    if (matched) {
      return {
        mode: 'external',
        row: matched,
        builtinDeployed: builtin.deployed,
        builtinStatusText: builtin.statusText,
      };
    }
  }

  if (builtin.deployed) {
    return { mode: 'builtin', builtinDeployed: true, builtinStatusText: builtin.statusText };
  }

  if (extModels[0]) {
    return {
      mode: 'external',
      row: extModels[0],
      builtinDeployed: false,
      builtinStatusText: builtin.statusText,
    };
  }

  return { mode: 'none', builtinDeployed: false, builtinStatusText: builtin.statusText };
}

const calibrationMemCache = new Map<string, EmbeddingCalibration>();

async function loadSavedCalibration(
  ctx: AppContext,
  embeddingSpace: string,
): Promise<EmbeddingCalibration | null> {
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
      languageHint: ctx.t('emb.noModelHint'),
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
  const ctxTok =
    row.context_tokens && row.context_tokens > 0
      ? Number(row.context_tokens)
      : row.endpoint_context_tokens && row.endpoint_context_tokens > 0
        ? Number(row.endpoint_context_tokens)
        : 8192;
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
        return sorted.map((item) =>
          validateAndNormalizeVector(ctx, item.embedding, BUILTIN_EMBEDDING_DIMS),
        );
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
    throw new Error(ctx.t('emb.noModelActive'));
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
      const cacheKey = `${BUILTIN_EMBEDDING_SPACE}:${sha256Short(formattedList[i]!)}`;
      const cached = lruGet(cacheKey);
      if (cached) {
        cachedCount += 1;
        embeddings[i] = cached;
      } else {
        missingIdx.push(i);
      }
    }
    if (missingIdx.length > 0) {
      const batchVecs = await runBuiltinBatchEmbed(
        ctx,
        missingIdx.map((i) => formattedList[i]!),
      );
      for (let j = 0; j < missingIdx.length; j++) {
        const idx = missingIdx[j]!;
        const vec = batchVecs[j]!;
        lruSet(`${BUILTIN_EMBEDDING_SPACE}:${sha256Short(formattedList[idx]!)}`, vec);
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
      embedding: finalBuiltin[0]!,
      cachedCount,
      latencyMs: Date.now() - startedAt,
    };
  }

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
      const hit = lruGet(`${tentativeSpace}:${sha256Short(cleaned[i]!)}`);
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
  const callerKey = input.callerModule?.trim() || ctx.caller?.appId || ctx.appId;
  if (missingIndices.length > 0) {
    const callId = randomUUID();
    const apiKey = row.secret_name ? await ctx.secrets.get(row.secret_name) : null;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (apiKey) headers['authorization'] = `Bearer ${apiKey}`;
    const proxyOpts = fetchOptsWithProxy(ctx.proxyUrl, Boolean(row.use_proxy));
    const batchInputs = missingIndices.map((idx) => cleaned[idx]!);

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
        const vec = validateAndNormalizeVector(ctx, sorted[j]!.embedding, knownDims);
        actualDims = vec.length;
        embeddings[missingIndices[j]!] = vec;
      }

      if (!knownDims && actualDims > 0) {
        await ctx.db.exec(
          'UPDATE agent_models SET dimensions=$1, updated_at=clock_timestamp() WHERE profile_id=$2',
          [actualDims, row.profile_id],
        );
      }

      const space = externalSpaceFor(row, actualDims);
      for (const idx of missingIndices) {
        lruSet(`${space}:${sha256Short(cleaned[idx]!)}`, embeddings[idx]!);
      }

      const promptTokens = Number(data.usage?.prompt_tokens ?? data.usage?.total_tokens ?? 0);
      await ctx.db.exec(
        `INSERT INTO agent_usage(call_id, profile_id, tier, caller_module, trace_id, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, latency_ms, status)
         VALUES ($1,$2,'embedding',$3,$4,$5,0,0,0,$6,'ok')`,
        [callId, row.profile_id, callerKey, input.traceId ?? null, promptTokens, Date.now() - startedAt],
      );
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      await ctx.db.exec(
        `INSERT INTO agent_usage(call_id, profile_id, tier, caller_module, trace_id, latency_ms, status, error_message)
         VALUES ($1,$2,'embedding',$3,$4,$5,'error',$6)`,
        [callId, row.profile_id, callerKey, input.traceId ?? null, Date.now() - startedAt, errMsg.slice(0, 1000)],
      );
      throw error;
    }
  }

  const finalSpace = externalSpaceFor(row, actualDims);
  const finalVecs = embeddings.map((v) => v!);
  const ctxTok =
    row.context_tokens && row.context_tokens > 0
      ? Number(row.context_tokens)
      : row.endpoint_context_tokens && row.endpoint_context_tokens > 0
        ? Number(row.endpoint_context_tokens)
        : 8192;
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
    embedding: finalVecs[0]!,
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
  for (let i = 0; i < a.length; i++) d += a[i]! * b[i]!;
  return d;
}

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

  const sameEventMean = (dotCosine(v[0]!, v[1]!) + dotCosine(v[4]!, v[5]!)) / 2;
  const crossLangMean = (dotCosine(v[0]!, v[2]!) + dotCosine(v[4]!, v[6]!)) / 2;
  const hardNegMean = (dotCosine(v[0]!, v[3]!) + dotCosine(v[4]!, v[7]!)) / 2;
  const noiseMean =
    (dotCosine(v[0]!, v[8]!) +
      dotCosine(v[4]!, v[9]!) +
      dotCosine(v[2]!, v[9]!) +
      dotCosine(v[6]!, v[8]!)) /
    4;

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

export async function switchEmbeddingSlot(ctx: AppContext, targetId: string): Promise<EmbeddingInfo> {
  if (targetId === 'builtin') {
    const builtin = await probeBuiltinEmbeddingDeployment(ctx, true);
    if (!builtin.deployed) {
      throw new Error(ctx.t('emb.builtinNotRunning'));
    }
    await ctx.db.exec(
      `INSERT INTO agent_slots(slot, target_id, updated_at)
       VALUES ('embedding', 'builtin', clock_timestamp())
       ON CONFLICT (slot) DO UPDATE SET target_id='builtin', updated_at=clock_timestamp()`,
      [],
    );
    await calibrate_embedding(ctx, { profileId: 'builtin' }).catch(() => {});
    return embedding_info(ctx, { refreshStatus: true });
  }
  const ex = await ctx.db.query(
    "SELECT profile_id FROM agent_models WHERE profile_id=$1 AND kind='embedding'",
    [targetId],
    1,
  );
  if (!ex.rows[0]) throw new Error(ctx.t('emb.extNotFound', { id: targetId }));
  await ctx.db.exec(
    'UPDATE agent_models SET enabled=true, updated_at=clock_timestamp() WHERE profile_id=$1',
    [targetId],
  );
  await ctx.db.exec(
    `INSERT INTO agent_slots(slot, target_id, updated_at)
     VALUES ('embedding', $1, clock_timestamp())
     ON CONFLICT (slot) DO UPDATE SET target_id=EXCLUDED.target_id, updated_at=clock_timestamp()`,
    [targetId],
  );
  await calibrate_embedding(ctx, { profileId: targetId }).catch(() => {});
  return embedding_info(ctx, {});
}
