import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Json, AppContext, WebhookResponse } from '@omniweaver/sdk';
import type { CollectedItemInput, ContentKind, IngestSourceConfig } from '@omniweaver/apps/ingest_sdk';
import { adapterHasExport, invokeAdapter } from './adapters.ts';
import { ensureIngestHostHooks, registerDryRunTrap, runWithActiveIngestSource } from './host_hooks.ts';
import { upsertIngestItems } from './items.ts';

function safeEq(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function pushSecretKey(sourceId: string): string {
  return `ingest_push_${sourceId}`;
}

export async function ensurePushToken(ctx: AppContext, sourceId: string, rotate = false): Promise<{ token: string; created: boolean }> {
  const key = pushSecretKey(sourceId);
  if (!rotate) {
    const existing = await ctx.secrets.get(key);
    if (existing && existing.trim()) {
      return { token: existing.trim(), created: false };
    }
  }
  const fresh = 'owp_' + randomBytes(24).toString('hex');
  await ctx.secrets.set(key, fresh);
  return { token: fresh, created: true };
}

export async function push_token_info(ctx: AppContext, input: { sourceId: string; rotate?: boolean }) {
  const sourceId = String(input.sourceId || '').trim();
  const sRes = await ctx.db.query('SELECT source_id, name, type, config_json FROM ingest_sources WHERE source_id=$1', [sourceId], 1);
  if (!sRes.rows[0]) throw new Error(`数据源不存在: ${sourceId}`);
  const row = sRes.rows[0];
  const ensured = await ensurePushToken(ctx, sourceId, Boolean(input.rotate));
  const tokenPreview = ensured.token.slice(0, 8) + '…' + ensured.token.slice(-4);
  return {
    sourceId,
    name: row.name,
    type: row.type,
    endpointPath: `/hooks/ingest/push?source=${encodeURIComponent(sourceId)}`,
    authHeaderHint: 'Authorization: Bearer <pushToken>（或 X-Push-Token / ?token= / X-Hub-Signature-256 HMAC）',
    tokenPreview,
    ...(input.rotate || ensured.created ? { token: ensured.token } : {}),
  };
}

function normalizeDefaultPushPayload(
  body: unknown,
  rawBody: string,
  query: Record<string, string>,
  defaultKind: ContentKind,
): CollectedItemInput[] {
  const hashOf = (val: string) => createHash('sha256').update(val).digest('hex').slice(0, 32);

  if (typeof body === 'string' || body === null || body === undefined) {
    const text = (typeof body === 'string' ? body : rawBody || '').trim();
    if (!text) return [];
    let title: string | null = query.title ? String(query.title) : null;
    if (!title) {
      const firstLine = text.split(/\r?\n/)[0]?.trim() || '';
      const heading = /^#+\s+(.+)$/.exec(firstLine);
      if (heading) title = heading[1].trim().slice(0, 140);
    }
    return [
      {
        externalId: query.externalId || hashOf(text),
        contentKind: defaultKind,
        title,
        author: query.author || null,
        url: query.url || null,
        summary: null,
        contentText: text,
      },
    ];
  }

  if (Array.isArray(body)) {
    return body.flatMap((entry) => normalizeDefaultPushPayload(entry, JSON.stringify(entry), query, defaultKind));
  }

  if (typeof body === 'object') {
    const obj = body as Record<string, unknown>;
    if (Array.isArray(obj.items)) {
      return obj.items.flatMap((entry) => normalizeDefaultPushPayload(entry, JSON.stringify(entry), query, defaultKind));
    }
    const rawStr = JSON.stringify(obj);
    const pickStr = (...keys: string[]): string | null => {
      for (const k of keys) {
        const v = obj[k];
        if (typeof v === 'string' && v.trim()) return v.trim();
        if (typeof v === 'number' && Number.isFinite(v)) return String(v);
      }
      return null;
    };
    const extId = pickStr('externalId', 'external_id', 'id', 'message_id', 'uuid') || query.externalId || hashOf(rawStr);
    const title = pickStr('title', 'subject', 'name') || (query.title ?? null);
    const contentText = pickStr('contentText', 'content_text', 'content', 'text', 'markdown', 'body', 'message') ?? rawStr;
    const contentHtml = pickStr('contentHtml', 'content_html', 'html');
    const summary = pickStr('summary');
    const author = pickStr('author', 'sender') || (query.author ?? null);
    const url = pickStr('url', 'link') || (query.url ?? null);
    let publishedAt = pickStr('publishedAt', 'published_at', 'timestamp', 'created_at', 'time');
    if (publishedAt && /^\d{10,13}$/.test(publishedAt)) {
      const n = Number(publishedAt);
      publishedAt = new Date(publishedAt.length === 10 ? n * 1000 : n).toISOString();
    }
    const extra: Record<string, Json> =
      obj.extra && typeof obj.extra === 'object' && !Array.isArray(obj.extra)
        ? (obj.extra as Record<string, Json>)
        : (obj as unknown as Record<string, Json>);

    return [
      {
        externalId: extId,
        contentKind: (typeof obj.contentKind === 'string' ? (obj.contentKind as ContentKind) : undefined) ?? defaultKind,
        title,
        author,
        url,
        summary,
        contentText,
        contentHtml,
        publishedAt,
        extra,
      },
    ];
  }

  return [];
}

async function parseIncomingPush(
  ctx: AppContext,
  source: IngestSourceConfig & { code?: string },
  req: { method: string; headers: Record<string, string>; query: Record<string, string>; body: unknown; rawBody: string },
  dryRun: boolean,
): Promise<CollectedItemInput[]> {
  ensureIngestHostHooks(ctx);
  let releaseTrap: (() => void) | null = null;
  const execSource = dryRun
    ? (() => {
        const previewId = `__push_preview__${randomUUID()}`;
        releaseTrap = registerDryRunTrap(previewId, { realSourceId: source.source_id, archivedAssets: [] });
        return { ...source, source_id: previewId };
      })()
    : source;

  try {
    const sourceCode = String(execSource.code || '').trim();
    const payload = {
      phase: 'parsePush',
      source: execSource as unknown as Json,
      method: req.method,
      headers: req.headers,
      query: req.query,
      body: (req.body ?? null) as Json,
      rawBody: req.rawBody,
    };

    if (sourceCode) {
      const exps = await ctx.runtime.exports(sourceCode, { cacheKey: `src_exp_${source.source_id}` }).catch((): string[] => []);
      const exportName = exps.includes('parsePush') ? 'parsePush' : 'default';
      const out = await runWithActiveIngestSource(execSource.source_id, () =>
        ctx.runtime.run<{ items?: CollectedItemInput[] } | CollectedItemInput[]>(
          sourceCode,
          payload,
          {
            cacheKey: `src_push_${source.source_id}`,
            exportName,
            recordId: `ingest:source:${source.source_id}`,
          },
        ),
      );
      return Array.isArray(out) ? out : (out?.items ?? []);
    }

    if (execSource.adapter_id && (await adapterHasExport(ctx, execSource.adapter_id, 'parsePush'))) {
      const out = await runWithActiveIngestSource(execSource.source_id, () =>
        invokeAdapter<{ items?: CollectedItemInput[] } | CollectedItemInput[]>(
          ctx,
          execSource.adapter_id!,
          'parsePush',
          payload,
        ),
      );
      return Array.isArray(out) ? out : (out?.items ?? []);
    }

    return normalizeDefaultPushPayload(req.body, req.rawBody, req.query, execSource.content_kind || 'message');
  } finally {
    if (releaseTrap) (releaseTrap as () => void)();
  }
}

export async function push_test(
  ctx: AppContext,
  input: { sourceId: string; body: unknown; headers?: Record<string, string>; query?: Record<string, string> },
) {
  const sRes = await ctx.db.query('SELECT * FROM ingest_sources WHERE source_id=$1', [input.sourceId], 1);
  if (!sRes.rows[0]) throw new Error(`数据源不存在: ${input.sourceId}`);
  const source = sRes.rows[0] as unknown as IngestSourceConfig & { code?: string };
  const rawBody = typeof input.body === 'string' ? input.body : JSON.stringify(input.body ?? '');
  const items = await parseIncomingPush(
    ctx,
    source,
    {
      method: 'POST',
      headers: input.headers ?? {},
      query: input.query ?? {},
      body: input.body,
      rawBody,
    },
    true,
  );
  return {
    ok: true,
    sourceId: source.source_id,
    parsedCount: items.length,
    sampleItems: items.slice(0, 10),
  };
}

function verifyPushRequestAuth(
  expectedSecret: string | null,
  authPolicy: string,
  headers: Record<string, string>,
  query: Record<string, string>,
  rawBody: string,
): boolean {
  if (authPolicy === 'none') return true;
  if (!expectedSecret) return false;

  const authHeader = headers['authorization'] || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const candidateToken = bearer || headers['x-push-token'] || headers['x-webhook-token'] || query.token || '';
  if (candidateToken && safeEq(candidateToken, expectedSecret)) {
    return true;
  }

  // Also support standard HMAC-SHA256 webhook signatures using the exact same per-source secret
  const sigHeader = (headers['x-hub-signature-256'] || headers['x-signature-256'] || '').trim();
  if (sigHeader) {
    const rawSig = sigHeader.startsWith('sha256=') ? sigHeader.slice(7) : sigHeader;
    const expectedHmac = createHmac('sha256', expectedSecret).update(rawBody).digest('hex');
    if (safeEq(rawSig.toLowerCase(), expectedHmac.toLowerCase())) {
      return true;
    }
  }
  return false;
}

export default async function handlePushWebhook(ctx: AppContext): Promise<WebhookResponse> {
  const req = (ctx.input ?? {}) as {
    method?: string;
    headers?: Record<string, string>;
    query?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
  };
  const headers = req.headers ?? {};
  const query = req.query ?? {};
  const sourceId = (query.source || query.sourceId || headers['x-source-id'] || '').trim();
  if (!sourceId) {
    return { status: 400, body: { error: 'SOURCE_ID_REQUIRED', message: '请在 URL 参数中指定 ?source=<sourceId>' } };
  }

  const sRes = await ctx.db.query('SELECT * FROM ingest_sources WHERE source_id=$1', [sourceId], 1);
  if (!sRes.rows[0]) {
    return { status: 404, body: { error: 'SOURCE_NOT_FOUND' } };
  }
  const source = sRes.rows[0] as unknown as IngestSourceConfig & { enabled?: boolean; code?: string };
  if (source.enabled === false) {
    return { status: 403, body: { error: 'SOURCE_DISABLED', message: '该主动推送源当前处于暂停状态' } };
  }

  const cfgObj = (source.config_json && typeof source.config_json === 'object' ? source.config_json : {}) as Record<string, unknown>;
  const authPolicy = cfgObj.pushAuth === 'none' ? 'none' : 'token';
  const expectedSecret = authPolicy === 'none' ? null : await ctx.secrets.get(pushSecretKey(sourceId));
  const rawBody = typeof req.rawBody === 'string' ? req.rawBody : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? ''));

  if (!verifyPushRequestAuth(expectedSecret, authPolicy, headers, query, rawBody)) {
    return { status: 401, body: { error: 'PUSH_UNAUTHORIZED', message: '推送 Token 或签名校验未通过' } };
  }

  const startedAt = Date.now();
  const runId = randomUUID();
  await ctx.db.exec('INSERT INTO ingest_runs(run_id, source_id, trigger, status) VALUES ($1,$2,$3,$4)', [
    runId,
    sourceId,
    'webhook',
    'running',
  ]);

  try {
    const items = await parseIncomingPush(
      ctx,
      source,
      {
        method: req.method ?? 'POST',
        headers,
        query,
        body: req.body,
        rawBody,
      },
      false,
    );
    const stats = await upsertIngestItems(ctx, sourceId, runId, (source.content_kind as ContentKind) || 'message', items);
    const durationMs = Date.now() - startedAt;
    await ctx.db.exec(
      `UPDATE ingest_runs
       SET status='succeeded', fetched_count=$2, inserted_count=$3, updated_count=$4, duration_ms=$5, finished_at=clock_timestamp()
       WHERE run_id=$1`,
      [runId, stats.fetched, stats.inserted, stats.updated, durationMs],
    );
    await ctx.db.exec(
      `INSERT INTO ingest_source_states(source_id, consecutive_failures, last_run_at, last_status, last_error, updated_at)
       VALUES ($1, 0, clock_timestamp(), 'succeeded', NULL, clock_timestamp())
       ON CONFLICT (source_id) DO UPDATE SET
         consecutive_failures = 0,
         last_run_at = clock_timestamp(),
         last_status = 'succeeded',
         last_error = NULL,
         updated_at = clock_timestamp()`,
      [sourceId],
    );
    return { status: 200, body: { ok: true, runId, ...stats, durationMs } };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const durationMs = Date.now() - startedAt;
    await ctx.db.exec(
      `UPDATE ingest_runs SET status='failed', duration_ms=$2, error_message=$3, finished_at=clock_timestamp() WHERE run_id=$1`,
      [runId, durationMs, errMsg.slice(0, 1000)],
    );
    return { status: 422, body: { error: 'PUSH_PARSE_FAILED', message: errMsg.slice(0, 400), runId } };
  }
}
