import { randomUUID } from 'node:crypto';
import type { Json, AppContext } from '@omniweaver/sdk';
import {
  getSourceCredentials,
  type CollectedItemInput,
  type ContentKind,
  type IngestSourceConfig,
  type StreamContextInput,
  type StreamEmitResult,
} from '@omniweaver/apps/ingest_sdk';
import { adapterHasExport, invalidateAdapterCache, invokeAdapter } from './adapters.ts';
import { ensureIngestHostHooks, runWithActiveIngestSource } from './host_hooks.ts';
import { upsertIngestItems } from './items.ts';
import { wakeScheduler } from './scheduler.ts';

export interface ActiveStreamStatus {
  sourceId: string;
  sourceName: string;
  adapterId: string | null;
  connected: boolean;
  detail: string | null;
  startedAt: string;
  lastMessageAt: string | null;
  lastEmitAt: string | null;
  receivedItems: number;
  insertedItems: number;
  updatedItems: number;
  reconnects: number;
  lastError: string | null;
  extra: Record<string, Json>;
}

type ActiveStreamWorker = {
  signature: string;
  adapterId: string | null;
  authConnectionId: string | null;
  controller: AbortController;
  status: ActiveStreamStatus;
};

type ManualSyncCapture = {
  fetched: number;
  inserted: number;
  updated: number;
  emitted: boolean;
};

type StreamRegistry = {
  workers: Map<string, ActiveStreamWorker>;
  capableSourceIds: Set<string>;
  manualCaptures: Map<string, ManualSyncCapture>;
  reconciling: boolean;
  pendingReconcile: boolean;
  supervisorCtx: AppContext | null;
};

const STREAM_STATE_KEY = '__omniweaver_ingest_streams_v1__';

function getRegistry(): StreamRegistry {
  const g = globalThis as Record<string, unknown>;
  if (!g[STREAM_STATE_KEY]) {
    g[STREAM_STATE_KEY] = {
      workers: new Map<string, ActiveStreamWorker>(),
      capableSourceIds: new Set<string>(),
      manualCaptures: new Map<string, ManualSyncCapture>(),
      reconciling: false,
      pendingReconcile: false,
      supervisorCtx: null,
    } satisfies StreamRegistry;
  }
  return g[STREAM_STATE_KEY] as StreamRegistry;
}

export function codeSupportsStream(sourceCode: string): boolean {
  return /\bexport\s+(?:async\s+)?function\s+stream\b|\bphase\s*===\s*['"]stream['"]/.test(sourceCode);
}

export function codeSupportsEnrich(sourceCode: string): boolean {
  return /\bphase\s*===\s*['"]enrich['"]|\bexport\s+(?:async\s+)?function\s+enrich\b/.test(sourceCode);
}

export async function adapterSupportsEnrich(ctx: AppContext, adapterId: string | null | undefined): Promise<boolean> {
  return adapterHasExport(ctx, adapterId, 'enrich');
}

export async function adapterSupportsStream(
  ctx: AppContext,
  adapterId: string | null | undefined,
  force = false,
): Promise<boolean> {
  return adapterHasExport(ctx, adapterId, 'stream', force);
}

export async function isSourceStreamCapable(
  ctx: AppContext,
  row: Record<string, unknown>,
): Promise<boolean> {
  const code = String(row.code ?? '').trim();
  if (code) return codeSupportsStream(code);
  const adapterId = typeof row.adapter_id === 'string' ? row.adapter_id : null;
  if (adapterId) return adapterSupportsStream(ctx, adapterId);
  return false;
}

export function isKnownStreamSource(sourceId: string): boolean {
  const reg = getRegistry();
  return reg.capableSourceIds.has(sourceId) || reg.workers.has(sourceId);
}

export function getStreamStatus(sourceId: string): ActiveStreamStatus | null {
  const w = getRegistry().workers.get(sourceId);
  if (!w) return null;
  return { ...w.status, extra: { ...w.status.extra } };
}

export function listAllStreamStatuses(): ActiveStreamStatus[] {
  const out: ActiveStreamStatus[] = [];
  for (const w of getRegistry().workers.values()) {
    out.push({ ...w.status, extra: { ...w.status.extra } });
  }
  return out.sort((a, b) => a.sourceName.localeCompare(b.sourceName));
}

export function invalidateAdapterStreamCache(adapterId?: string): void {
  invalidateAdapterCache(adapterId);
}

export async function ingestStreamItems(
  ctx: AppContext,
  sourceId: string,
  items: CollectedItemInput[],
  nextCursor?: Record<string, Json>,
  triggerLabel = 'stream',
  options: { alreadyEnriched?: boolean } = {},
): Promise<StreamEmitResult> {
  const startedAt = Date.now();
  ensureIngestHostHooks(ctx);
  const sRes = await ctx.db.query(
    `SELECT s.*, COALESCE(st.cursor_json, '{}'::jsonb) AS cursor_json
     FROM ingest_sources s
     LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
     WHERE s.source_id=$1`,
    [sourceId],
    1,
  );
  if (!sRes.rows[0]) throw new Error(`数据源不存在: ${sourceId}`);
  const source = sRes.rows[0] as unknown as IngestSourceConfig & { enabled?: boolean; code?: string };

  const validItems = (items ?? []).filter((it) => it && typeof it.externalId === 'string' && it.externalId.trim().length > 0);
  const mergedCursor = nextCursor && Object.keys(nextCursor).length > 0
    ? { ...(source.cursor_json ?? {}), ...nextCursor }
    : null;

  if (validItems.length === 0) {
    if (mergedCursor) {
      await ctx.db.exec(
        `INSERT INTO ingest_source_states(source_id, cursor_json, updated_at)
         VALUES ($1, $2::jsonb, clock_timestamp())
         ON CONFLICT (source_id) DO UPDATE SET cursor_json = EXCLUDED.cursor_json, updated_at = clock_timestamp()`,
        [sourceId, JSON.stringify(mergedCursor)],
      );
    }
    return { fetched: 0, inserted: 0, updated: 0 };
  }

  const runId = randomUUID();
  const defaultKind: ContentKind = source.content_kind || 'document';
  const sourceCode = String(source.code || '').trim();
  const hasEnrich = sourceCode
    ? codeSupportsEnrich(sourceCode)
    : await adapterSupportsEnrich(ctx, source.adapter_id);
  const needsEnrich = hasEnrich && options.alreadyEnriched !== true;
  const stage: 'listed' | 'ready' = needsEnrich ? 'listed' : 'ready';

  const stats = await upsertIngestItems(ctx, sourceId, runId, defaultKind, validItems, {
    stage,
    needsEnrich,
  });
  const inserted = stats.inserted;
  const updated = stats.updated;
  if (needsEnrich && inserted > 0) {
    wakeScheduler(ctx, 250);
  }

  const durationMs = Date.now() - startedAt;
  await ctx.db.exec(
    `INSERT INTO ingest_source_states(
       source_id, cursor_json, consecutive_failures, last_run_at, last_status, last_error, last_error_kind, adaptive_reason, updated_at
     ) VALUES (
       $1, COALESCE($2::jsonb, '{}'::jsonb), 0, clock_timestamp(), 'succeeded', NULL, NULL,
       '实时流长连接在线（事件驱动实时入库）', clock_timestamp()
     )
     ON CONFLICT (source_id) DO UPDATE SET
       cursor_json = COALESCE($2::jsonb, ingest_source_states.cursor_json),
       consecutive_failures = 0,
       last_run_at = clock_timestamp(),
       last_status = 'succeeded',
       last_error = NULL,
       last_error_kind = NULL,
       adaptive_reason = EXCLUDED.adaptive_reason,
       updated_at = clock_timestamp()`,
    [sourceId, mergedCursor ? JSON.stringify(mergedCursor) : null],
  );

  const manualCap = getRegistry().manualCaptures?.get(sourceId);
  if (manualCap) {
    manualCap.fetched += validItems.length;
    manualCap.inserted += inserted;
    manualCap.updated += updated;
    manualCap.emitted = true;
  } else if (inserted > 0 || updated > 0) {
    await ctx.db.exec(
      `INSERT INTO ingest_runs(
         run_id, source_id, trigger, status, fetched_count, inserted_count, updated_count, duration_ms, started_at, finished_at
       ) VALUES ($1,$2,$3,'succeeded',$4,$5,$6,$7,clock_timestamp(),clock_timestamp())`,
      [runId, sourceId, triggerLabel, validItems.length, inserted, updated, durationMs],
    );
    await ctx.events.publish('ingest.run.succeeded', {
      sourceId,
      runId,
      mode: 'stream',
      fetched: validItems.length,
      inserted,
      updated,
      durationMs,
    }).catch(() => {});
  }

  const worker = getRegistry().workers.get(sourceId);
  if (worker) {
    worker.status.receivedItems += validItems.length;
    worker.status.insertedItems += inserted;
    worker.status.updatedItems += updated;
    worker.status.lastEmitAt = new Date().toISOString();
  }

  return { fetched: validItems.length, inserted, updated };
}

function buildWorkerSignature(row: Record<string, Json>): string {
  return JSON.stringify([
    row.adapter_id ?? null,
    row.url ?? '',
    Boolean(row.use_proxy),
    row.auth_connection_id ?? null,
    row.config_json ?? {},
    row.code ?? '',
  ]);
}

function launchStreamWorker(ctx: AppContext, row: Record<string, Json>, signature: string): ActiveStreamWorker {
  const sourceId = String(row.source_id);
  const sourceName = String(row.name ?? sourceId);
  const adapterId = typeof row.adapter_id === 'string' && row.adapter_id.trim()
    ? row.adapter_id.trim()
    : null;
  const authConnId = typeof row.auth_connection_id === 'string' && row.auth_connection_id.trim()
    ? row.auth_connection_id.trim()
    : null;
  const controller = new AbortController();
  const status: ActiveStreamStatus = {
    sourceId,
    sourceName,
    adapterId: adapterId,
    connected: false,
    detail: '正在初始化实时流连接…',
    startedAt: new Date().toISOString(),
    lastMessageAt: null,
    lastEmitAt: null,
    receivedItems: 0,
    insertedItems: 0,
    updatedItems: 0,
    reconnects: 0,
    lastError: null,
    extra: {},
  };

  const worker: ActiveStreamWorker = {
    signature,
    adapterId: adapterId,
    authConnectionId: authConnId,
    controller,
    status,
  };

  void (async () => {
    while (!controller.signal.aborted) {
      try {
        ensureIngestHostHooks(ctx);
        const latestRes = await ctx.db.query(
          `SELECT s.*, COALESCE(st.cursor_json, '{}'::jsonb) AS cursor_json
           FROM ingest_sources s
           LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
           WHERE s.source_id=$1`,
          [sourceId],
          1,
        );
        const latestRow = latestRes.rows[0];
        if (!latestRow || !latestRow.enabled || controller.signal.aborted) break;

        const source = latestRow as unknown as IngestSourceConfig & { code?: string };
        const credentials = await getSourceCredentials(ctx, source.auth_connection_id);
        const cursor = ((source.cursor_json && typeof source.cursor_json === 'object' && !Array.isArray(source.cursor_json))
          ? source.cursor_json
          : {}) as Record<string, Json>;
        const config = ((source.config_json && typeof source.config_json === 'object' && !Array.isArray(source.config_json))
          ? source.config_json
          : {}) as Record<string, Json>;

        let prevConnected = status.connected;
        let prevError = status.lastError;

        const streamInput: StreamContextInput = {
          source,
          config,
          credentials,
          cursor,
          signal: controller.signal,
          emit: (items, nextCursor) => ingestStreamItems(ctx, sourceId, items, nextCursor, 'stream'),
          updateStatus: (patch) => {
            if (patch.connected !== undefined) status.connected = patch.connected;
            if (patch.detail !== undefined) status.detail = patch.detail;
            if (patch.lastMessageAt !== undefined) status.lastMessageAt = patch.lastMessageAt;
            if (patch.lastError !== undefined) status.lastError = patch.lastError;
            if (patch.reconnects !== undefined) status.reconnects = patch.reconnects;
            if (patch.extra) status.extra = { ...status.extra, ...patch.extra };

            if (status.connected !== prevConnected || status.lastError !== prevError) {
              prevConnected = status.connected;
              prevError = status.lastError;
              void ctx.events.publish('ingest.stream.status', {
                sourceId,
                connected: status.connected,
                detail: status.detail,
                lastError: status.lastError,
                reconnects: status.reconnects,
              }).catch(() => {});
              if (status.connected) {
                void ctx.db.exec(
                  `INSERT INTO ingest_source_states(source_id, last_status, last_error, consecutive_failures, adaptive_reason, updated_at)
                   VALUES ($1, 'succeeded', NULL, 0, '实时流长连接在线（事件驱动实时入库）', clock_timestamp())
                   ON CONFLICT (source_id) DO UPDATE SET
                     last_status = 'succeeded',
                     last_error = NULL,
                     consecutive_failures = 0,
                     adaptive_reason = EXCLUDED.adaptive_reason,
                     updated_at = clock_timestamp()`,
                  [sourceId],
                ).catch(() => {});
              }
            }
          },
        };

        const sourceCode = String(source.code ?? '').trim();
        if (sourceCode) {
          await runWithActiveIngestSource(sourceId, () =>
            ctx.runtime.run(
              sourceCode,
              { phase: 'stream', ...streamInput },
              { cacheKey: `src_stream_${sourceId}`, signal: controller.signal, recordId: `ingest:source:${sourceId}` },
            ),
          );
        } else if (adapterId) {
          await runWithActiveIngestSource(sourceId, () =>
            invokeAdapter(ctx, adapterId, 'stream', streamInput, controller.signal),
          );
        } else {
          break;
        }
      } catch (err) {
        if (controller.signal.aborted) break;
        const errMsg = err instanceof Error ? err.message : String(err);
        status.connected = false;
        status.reconnects += 1;
        status.lastError = errMsg.slice(0, 500);
        status.detail = `实时流异常，即将重连：${status.lastError}`;
        ctx.log(`[stream:${sourceName}] error: ${errMsg}`);
        await ctx.db.exec(
          `INSERT INTO ingest_source_states(source_id, consecutive_failures, last_status, last_error, updated_at)
           VALUES ($1, 1, 'failed', $2, clock_timestamp())
           ON CONFLICT (source_id) DO UPDATE SET
             consecutive_failures = ingest_source_states.consecutive_failures + 1,
             last_status = 'failed',
             last_error = EXCLUDED.last_error,
             updated_at = clock_timestamp()`,
          [sourceId, errMsg.slice(0, 1000)],
        ).catch(() => {});
        await ctx.events.publish('ingest.stream.status', {
          sourceId,
          connected: false,
          detail: status.detail,
          lastError: status.lastError,
          reconnects: status.reconnects,
        }).catch(() => {});
      }

      if (controller.signal.aborted) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2500);
        controller.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
    }
    status.connected = false;
    status.detail = '实时流已停止';
  })();

  return worker;
}

export async function reconcileStreams(ctx?: AppContext): Promise<{ active: number; capable: number }> {
  const reg = getRegistry();
  const useCtx = ctx ?? reg.supervisorCtx;
  if (!useCtx) return { active: reg.workers.size, capable: reg.capableSourceIds.size };
  if (reg.reconciling) {
    reg.pendingReconcile = true;
    return { active: reg.workers.size, capable: reg.capableSourceIds.size };
  }
  reg.reconciling = true;
  try {
    do {
      reg.pendingReconcile = false;
      ensureIngestHostHooks(useCtx);
      const res = await useCtx.db.query(
        `SELECT s.source_id, s.name, s.type, s.content_kind, s.adapter_id, s.url, s.config_json,
                s.enabled, s.use_proxy, s.browser_provider, s.auth_connection_id,
                COALESCE(st.cursor_json, '{}'::jsonb) AS cursor_json, s.code
         FROM ingest_sources s
         LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
         WHERE s.type <> 'push'`,
        [],
        500,
      );

      const nextCapable = new Set<string>();
      const desiredEnabled = new Map<string, { row: Record<string, Json>; sig: string }>();

      for (const row of res.rows) {
        const srcId = String(row.source_id);
        const capable = await isSourceStreamCapable(useCtx, row);
        if (!capable) continue;
        nextCapable.add(srcId);
        if (row.enabled) {
          desiredEnabled.set(srcId, { row, sig: buildWorkerSignature(row) });
        }
      }
      reg.capableSourceIds = nextCapable;

      for (const [srcId, existing] of reg.workers.entries()) {
        const target = desiredEnabled.get(srcId);
        if (!target || target.sig !== existing.signature) {
          existing.controller.abort();
          reg.workers.delete(srcId);
        }
      }
      for (const [srcId, target] of desiredEnabled.entries()) {
        if (!reg.workers.has(srcId)) {
          reg.workers.set(srcId, launchStreamWorker(useCtx, target.row, target.sig));
        }
      }
    } while (reg.pendingReconcile);

    return { active: reg.workers.size, capable: reg.capableSourceIds.size };
  } finally {
    reg.reconciling = false;
  }
}

export async function restartStreamSource(
  ctx: AppContext,
  sourceId: string,
  waitSyncMs = 3200,
): Promise<{ connected: boolean; fetched: number; inserted: number; updated: number; lastError: string | null }> {
  const reg = getRegistry();
  if (!reg.manualCaptures) reg.manualCaptures = new Map<string, ManualSyncCapture>();
  const cap: ManualSyncCapture = { fetched: 0, inserted: 0, updated: 0, emitted: false };
  reg.manualCaptures.set(sourceId, cap);

  try {
    const existing = reg.workers.get(sourceId);
    if (existing) {
      existing.controller.abort();
      reg.workers.delete(sourceId);
    }
    await reconcileStreams(ctx);
    const worker = reg.workers.get(sourceId);
    if (!worker) {
      // Source might be disabled; check row state
      const r = await ctx.db.query('SELECT enabled FROM ingest_sources WHERE source_id=$1', [sourceId], 1);
      if (r.rows[0] && !r.rows[0].enabled) {
        return { connected: false, fetched: 0, inserted: 0, updated: 0, lastError: '数据源当前处于暂停状态，请先启用实时流' };
      }
      return { connected: false, fetched: 0, inserted: 0, updated: 0, lastError: '未能启动实时流连接' };
    }

    const deadline = Date.now() + Math.max(400, waitSyncMs);
    while (Date.now() < deadline) {
      if (cap.emitted) break;
      if (worker.status.lastError) break;
      if (worker.status.connected && worker.status.lastMessageAt) {
        // Give initial 1200 lastList packet ~350ms after handshake to finish parsing & emitting
        await new Promise((r) => setTimeout(r, 350));
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }

    const receivedFromExtra = Number(worker.status.extra?.acceptedCount ?? 0);
    return {
      connected: worker.status.connected,
      fetched: cap.fetched || receivedFromExtra,
      inserted: cap.inserted,
      updated: cap.updated,
      lastError: worker.status.lastError,
    };
  } finally {
    reg.manualCaptures.delete(sourceId);
  }
}

export async function restartStreamsByAdapter(ctx: AppContext, adapterId?: string): Promise<number> {
  invalidateAdapterStreamCache(adapterId);
  const reg = getRegistry();
  let stopped = 0;
  for (const [srcId, w] of reg.workers.entries()) {
    if (!adapterId || w.adapterId === adapterId) {
      w.controller.abort();
      reg.workers.delete(srcId);
      stopped += 1;
    }
  }
  await reconcileStreams(ctx);
  return stopped;
}

export async function restartDisconnectedStreamsByAuth(
  ctx: AppContext,
  connectionId: string,
  siteKey?: string,
): Promise<number> {
  const reg = getRegistry();
  let stopped = 0;
  for (const [srcId, w] of reg.workers.entries()) {
    if (w.authConnectionId === connectionId && !w.status.connected) {
      w.controller.abort();
      reg.workers.delete(srcId);
      stopped += 1;
    }
  }
  await reconcileStreams(ctx);
  void siteKey;
  return stopped;
}

export async function runStreamSupervisor(ctx: AppContext): Promise<void> {
  const reg = getRegistry();
  reg.supervisorCtx = ctx;
  await reconcileStreams(ctx);

  while (!ctx.signal?.aborted) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 15_000);
      ctx.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });
    if (ctx.signal?.aborted) break;
    await reconcileStreams(ctx).catch((err) => {
      ctx.log(`[stream_supervisor] reconcile error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  for (const w of reg.workers.values()) {
    w.controller.abort();
  }
  reg.workers.clear();
  if (reg.supervisorCtx === ctx) reg.supervisorCtx = null;
}

