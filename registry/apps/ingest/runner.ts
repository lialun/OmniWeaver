import { randomUUID } from 'node:crypto';
import { report_session_outcome } from '@omniweaver/apps/accounts';
import { ensureIngestHostHooks, runWithActiveIngestSource } from './host_hooks.ts';
import type { Json, AppContext } from '@omniweaver/sdk';
import {
  classifyIngestError,
  fetchWithProxy,
  isTransientError,
  parseRssOrAtom,
  type CollectedItemInput,
  type ContentKind,
  type EnrichResult,
  type IngestErrorKind,
  type IngestSourceConfig,
  type ListPageEmit,
  type ListResult,
} from '@omniweaver/apps/ingest_sdk';
import { invokeAdapter } from './adapters.ts';
import { computeAdaptiveUpdate } from './adaptive.ts';
import { completeEnrichedItem, dropEnrichedItem, recordItemEnrichFailure, upsertIngestItems } from './items.ts';
import { enrichSourceRowWithAuth, loadAccountsTopologySnapshot, resolveSourceExecutionAuth } from './auth.ts';
import {
  acquireTrafficGuard,
  computePacedDelayMs,
  loadSchedulerConfig,
  precheckTrafficGuard,
  recordRunOutcome,
  releaseEnrichItem,
  tryClaimEnrichItem,
  wakeScheduler,
} from './scheduler.ts';
import { adapterSupportsEnrich, codeSupportsEnrich, isSourceStreamCapable, restartStreamSource } from './stream.ts';

type SourceRow = IngestSourceConfig & {
  interval_seconds: number;
  adaptive_interval?: boolean;
  empty_streak?: number;
  adaptive_reason?: string | null;
  last_status?: string | null;
  last_error_kind?: string | null;
  consecutive_failures: number;
  schedule_group?: string | null;
  retention_days?: number | null;
  code?: string;
};

function toIsoStringOrNull(v: unknown): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'string' && v.trim()) {
    const d = new Date(v.trim());
    return Number.isNaN(d.getTime()) ? v.trim() : d.toISOString();
  }
  return null;
}

async function loadSourceRow(ctx: AppContext, sourceId: string): Promise<SourceRow> {
  const sRes = await ctx.db.query(
    `SELECT s.*,
            COALESCE(st.cursor_json, '{}'::jsonb) AS cursor_json,
            COALESCE(st.consecutive_failures, 0) AS consecutive_failures,
            COALESCE(st.empty_streak, 0) AS empty_streak,
            st.adaptive_reason,
            st.last_status,
            st.last_error,
            st.last_error_kind,
            st.last_run_at,
            COALESCE(st.next_run_at, now()) AS next_run_at
     FROM ingest_sources s
     LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
     WHERE s.source_id=$1`,
    [sourceId],
    1,
  );
  if (!sRes.rows[0]) throw new Error(`数据源不存在: ${sourceId}`);
  return sRes.rows[0] as unknown as SourceRow;
}

async function sourceSupportsEnrich(ctx: AppContext, source: SourceRow): Promise<boolean> {
  const sourceCode = String(source.code || '').trim();
  return sourceCode ? codeSupportsEnrich(sourceCode) : adapterSupportsEnrich(ctx, source.adapter_id);
}

function isBrowserSource(source: { browser_provider?: string | null }): boolean {
  return Boolean(typeof source.browser_provider === 'string' && source.browser_provider.trim());
}

async function invokeSingleEnrich(
  ctx: AppContext,
  source: IngestSourceConfig & { code?: string },
  item: CollectedItemInput,
  credentials: Record<string, Json>,
  force = false,
): Promise<EnrichResult> {
  const sourceCode = String(source.code || '').trim();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await runWithActiveIngestSource(
        source.source_id,
        async () => {
          if (sourceCode) {
            ensureIngestHostHooks(ctx);
            return await ctx.runtime.run<EnrichResult>(
              sourceCode,
              { phase: 'enrich', source: source as unknown as Json, item: item as unknown as Json, credentials, force },
              { cacheKey: `src_${source.source_id}`, recordId: `ingest:source:${source.source_id}` },
            );
          }
          if (!source.adapter_id) throw new Error('数据源未绑定适配器且无自定义脚本');
          return await invokeAdapter<EnrichResult>(ctx, source.adapter_id, 'enrich', {
            source: source as unknown as Json,
            item: item as unknown as Json,
            credentials,
            force,
          });
        },
        source.auth_connection_id,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const kind = classifyIngestError(msg);
      if (attempt === 0 && kind !== 'rate_limit' && kind !== 'hard_block' && kind !== 'auth' && isTransientError(err)) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      throw err;
    }
  }
  return { item, complete: false, reason: 'ENRICH_FAILED' };
}

function createSessionSelfHealer(
  ctx: AppContext,
  source: SourceRow,
  runId: string | null,
  initial: { connectionId: string | null; identity: string | null; credentials: Record<string, Json> },
) {
  let activeConnectionId = initial.connectionId;
  let activeIdentity = initial.identity;
  let activeCredentials = initial.credentials;
  const excludedConnIds: string[] = [];
  let authOutcomeAlreadyReported = false;

  async function run<T>(
    operation: (effSource: SourceRow, creds: Record<string, Json>) => Promise<T>,
  ): Promise<T> {
    for (let authAttempt = 0; authAttempt < 2; authAttempt++) {
      const effSource: SourceRow = { ...source, auth_connection_id: activeConnectionId };
      try {
        return await operation(effSource, activeCredentials);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (authAttempt === 0 && activeConnectionId && classifyIngestError(msg) === 'auth') {
          authOutcomeAlreadyReported = true;
          const out = await report_session_outcome(ctx, {
            connectionId: activeConnectionId,
            outcome: 'auth_error',
            error: msg,
          }).catch(() => ({ action: 'failover' as const, credentials: undefined, identityLabel: null }));

          if (out.action === 'retry' && out.credentials) {
            activeCredentials = out.credentials;
            if (out.identityLabel) activeIdentity = out.identityLabel;
            authOutcomeAlreadyReported = false;
            continue;
          }

          if (out.action === 'failover' && source.auth_mode === 'pool' && source.auth_site_key) {
            excludedConnIds.push(activeConnectionId);
            const nextAuth = await resolveSourceExecutionAuth(ctx, source, null, true, {
              excludeConnectionIds: excludedConnIds,
              reserve: true,
            }).catch(() => null);
            if (nextAuth) {
              activeConnectionId = nextAuth.connectionId;
              activeIdentity = nextAuth.identity;
              activeCredentials = nextAuth.credentials;
              authOutcomeAlreadyReported = false;
              if (runId) {
                await ctx.db.exec(
                  'UPDATE ingest_runs SET auth_connection_id=$2, auth_identity=$3 WHERE run_id=$1',
                  [runId, activeConnectionId, activeIdentity],
                ).catch(() => {});
              }
              continue;
            }
          }
        }
        throw err;
      }
    }
    throw new Error('AUTH_RECOVERY_EXHAUSTED');
  }

  return {
    run,
    get connectionId() {
      return activeConnectionId;
    },
    get identity() {
      return activeIdentity;
    },
    get authOutcomeAlreadyReported() {
      return authOutcomeAlreadyReported;
    },
  };
}

async function persistCursorCheckpoint(
  ctx: AppContext,
  sourceId: string,
  baseCursor: Record<string, Json>,
  checkpoint: Record<string, Json> | null,
): Promise<void> {
  const nextCursor: Record<string, Json> = { ...baseCursor };
  if (checkpoint && Object.keys(checkpoint).length > 0) {
    nextCursor._listCheckpoint = checkpoint;
  } else {
    delete nextCursor._listCheckpoint;
  }
  await ctx.db.exec(
    `INSERT INTO ingest_source_states(source_id, cursor_json, updated_at)
     VALUES ($1, $2::jsonb, clock_timestamp())
     ON CONFLICT (source_id) DO UPDATE SET
       cursor_json = EXCLUDED.cursor_json,
       updated_at = clock_timestamp()`,
    [sourceId, JSON.stringify(nextCursor)],
  );
}

export async function run_source(
  ctx: AppContext,
  input: {
    sourceId: string;
    trigger?: string;
    connectionId?: string | null;
    configOverrides?: Record<string, Json>;
    cursor?: Record<string, Json>;
    resumeList?: boolean;
    clearListCheckpoint?: boolean;
    confirmRetention?: boolean;
    forceBypassCooldown?: boolean;
  },
) {
  ensureIngestHostHooks(ctx);
  const source = await loadSourceRow(ctx, input.sourceId);
  const trigger = input.trigger || 'manual';
  const schedCfg = await loadSchedulerConfig(ctx);

  const effectiveConfig: Record<string, Json> = {
    ...(source.config_json ?? {}),
    ...(input.configOverrides ?? {}),
  };
  const rawMaxPages = effectiveConfig.maxPages !== undefined ? Math.trunc(Number(effectiveConfig.maxPages)) : 1;
  const maxPages = Number.isFinite(rawMaxPages) ? rawMaxPages : 1;
  const unlimitedPages = maxPages <= 0;
  const fullScan =
    unlimitedPages ||
    effectiveConfig.fullScan === true ||
    (effectiveConfig.recentItems !== undefined && Number(effectiveConfig.recentItems) <= 0);
  const listPageDelayMs = Math.max(0, Number(effectiveConfig.listPageDelayMs ?? 0) || 0);

  // Pure retention pre-check: warn/confirm before running a full scan against an expiring source
  const hasSourceRetention = source.retention_days !== null && source.retention_days !== undefined;
  const effectiveRetentionDays = hasSourceRetention
    ? Math.max(0, Math.trunc(Number(source.retention_days)))
    : schedCfg.defaultRetentionDays;
  if (fullScan && effectiveRetentionDays > 0 && !input.confirmRetention) {
    const scope = hasSourceRetention ? 'source' : 'global';
    return {
      ok: false,
      needsConfirmation: 'retention',
      retentionConflict: {
        sourceId: source.source_id,
        effectiveRetentionDays,
        scope,
        message: `当前数据源生效保留期为 ${effectiveRetentionDays} 天（${scope === 'source' ? '单源覆盖' : '全局默认'}），早于保留期的历史数据会被拦截并在到期后自动清理。`,
        hint: '建议先通过 ingest.sources_save 将该源 retentionDays 临时改为 0（不过期），或确认保留期约束后传入 confirmRetention: true 继续。',
      },
    };
  }

  const rawCursorJson: Record<string, Json> = { ...(source.cursor_json ?? {}) };
  if (input.clearListCheckpoint) {
    delete rawCursorJson._listCheckpoint;
    await persistCursorCheckpoint(ctx, source.source_id, rawCursorJson, null);
  }

  if (await isSourceStreamCapable(ctx, source as unknown as Record<string, unknown>)) {
    const startedAt = Date.now();
    const runId = randomUUID();
    await ctx.db.exec(
      'INSERT INTO ingest_runs(run_id, source_id, trigger, status) VALUES ($1,$2,$3,$4)',
      [runId, source.source_id, trigger, 'running'],
    );
    await ctx.events.publish('ingest.run.started', { sourceId: source.source_id, runId, trigger }).catch(() => {});
    const syncRes = await restartStreamSource(ctx, source.source_id, 3500);
    const durationMs = Date.now() - startedAt;
    if (!syncRes.connected && syncRes.lastError) {
      const streamErrKind = classifyIngestError(syncRes.lastError);
      await ctx.db.exec(
        `UPDATE ingest_runs
         SET status='failed', fetched_count=$2, inserted_count=$3, updated_count=$4,
             duration_ms=$5, error_message=$6, finished_at=clock_timestamp(), updated_at=clock_timestamp()
         WHERE run_id=$1`,
        [runId, syncRes.fetched, syncRes.inserted, syncRes.updated, durationMs, syncRes.lastError],
      );
      await ctx.db.exec(
        `INSERT INTO ingest_source_states(source_id, consecutive_failures, last_run_at, last_status, last_error, last_error_kind, updated_at)
         VALUES ($1, 1, clock_timestamp(), 'failed', $2, $3, clock_timestamp())
         ON CONFLICT (source_id) DO UPDATE SET
           consecutive_failures = ingest_source_states.consecutive_failures + 1,
           last_run_at = clock_timestamp(),
           last_status = 'failed',
           last_error = EXCLUDED.last_error,
           last_error_kind = EXCLUDED.last_error_kind,
           updated_at = clock_timestamp()`,
        [source.source_id, syncRes.lastError.slice(0, 1000), streamErrKind],
      );
      await ctx.events.publish('ingest.run.failed', {
        sourceId: source.source_id,
        runId,
        error: syncRes.lastError,
        errorKind: streamErrKind,
        consecutiveFailures: 1,
      }).catch(() => {});
      throw new Error(syncRes.lastError);
    }
    await ctx.db.exec(
      `UPDATE ingest_runs
       SET status='succeeded', fetched_count=$2, inserted_count=$3, updated_count=$4,
           duration_ms=$5, error_message=NULL, finished_at=clock_timestamp(), updated_at=clock_timestamp()
       WHERE run_id=$1`,
      [runId, syncRes.fetched, syncRes.inserted, syncRes.updated, durationMs],
    );
    await ctx.events.publish('ingest.run.succeeded', {
      sourceId: source.source_id,
      runId,
      mode: 'stream',
      fetched: syncRes.fetched,
      inserted: syncRes.inserted,
      updated: syncRes.updated,
      durationMs,
    }).catch(() => {});
    return {
      ok: true,
      mode: 'stream',
      runId,
      reconnected: syncRes.connected,
      fetched: syncRes.fetched,
      inserted: syncRes.inserted,
      updated: syncRes.updated,
      durationMs,
    };
  }

  // Fix #3: Pre-check source busy & group anti-bot cooldown BEFORE reserving any account lease!
  const pre = precheckTrafficGuard({
    sourceId: source.source_id,
    lane: 'list',
    group: source.schedule_group,
    forceBypassCooldown: input.forceBypassCooldown,
    alreadyReservedByScheduler: trigger === 'cron',
  });
  if (!pre.ok) {
    return {
      ok: false,
      blockedBy: pre.blockedBy,
      scope: pre.scope,
      retryAfterSeconds: pre.retryAfterSeconds,
      message: pre.message,
    };
  }

  const resolvedAuth = await resolveSourceExecutionAuth(ctx, source, input.connectionId, true, {
    reserve: trigger !== 'cron' && !input.connectionId,
  });
  const guard = await acquireTrafficGuard(ctx, {
    sourceId: source.source_id,
    lane: 'list',
    isBrowser: isBrowserSource(source),
    group: source.schedule_group,
    connectionId: resolvedAuth.connectionId,
    forceBypassCooldown: input.forceBypassCooldown,
    alreadyReservedByScheduler: trigger === 'cron',
  });
  if (!guard.ok) {
    return {
      ok: false,
      blockedBy: guard.blockedBy,
      scope: guard.scope,
      retryAfterSeconds: guard.retryAfterSeconds,
      message: guard.message,
    };
  }

  const startedAt = Date.now();
  const runId = randomUUID();
  const healer = createSessionSelfHealer(ctx, source, runId, resolvedAuth);

  await ctx.db.exec(
    'INSERT INTO ingest_runs(run_id, source_id, trigger, status, auth_connection_id, auth_identity) VALUES ($1,$2,$3,$4,$5,$6)',
    [runId, source.source_id, trigger, 'running', healer.connectionId, healer.identity],
  );
  await ctx.events.publish('ingest.run.started', {
    sourceId: source.source_id,
    runId,
    trigger,
  }).catch(() => {});

  const defaultKind: ContentKind = source.content_kind || 'document';
  const hasEnrich = await sourceSupportsEnrich(ctx, source);
  const stage: 'listed' | 'ready' = hasEnrich ? 'listed' : 'ready';
  const sourceCode = String(source.code || '').trim();

  let pagesFetched = 0;
  let totalFetched = 0;
  let totalInserted = 0;
  let totalUpdated = 0;
  let totalSkippedExpired = 0;
  let totalSkippedExisting = 0;
  let hasMore = false;

  const baseCursor: Record<string, Json> = { ...rawCursorJson };
  const watermarkCursor: Record<string, Json> = { ...rawCursorJson };
  delete watermarkCursor._listCheckpoint;
  let activeCursor: Record<string, Json> = input.cursor
    ? { ...input.cursor }
    : (input.resumeList && rawCursorJson._listCheckpoint && typeof rawCursorJson._listCheckpoint === 'object' && !Array.isArray(rawCursorJson._listCheckpoint))
      ? { ...(rawCursorJson._listCheckpoint as Record<string, Json>) }
      : { ...watermarkCursor };
  delete activeCursor._listCheckpoint;

  let prevCursorSig = '';
  let finalCheckpoint: Record<string, Json> | null = null;

  try {
    const pageLimit = unlimitedPages ? Number.POSITIVE_INFINITY : maxPages;
    for (let pageIdx = 0; pageIdx < pageLimit; pageIdx++) {
      let pageInserted = 0;
      let pageUpdated = 0;
      let pageFetched = 0;
      let pageSkippedExpired = 0;

      const emitPage: ListPageEmit = async (pageItems, pageCursor) => {
        if (pageItems && pageItems.length > 0) {
          const stats = await upsertIngestItems(ctx, source.source_id, runId, defaultKind, pageItems, {
            stage,
            needsEnrich: hasEnrich,
          });
          pageFetched += stats.fetched;
          pageInserted += stats.inserted;
          pageUpdated += stats.updated;
          pageSkippedExpired += stats.skippedExpired ?? 0;
          totalFetched += stats.fetched;
          totalInserted += stats.inserted;
          totalUpdated += stats.updated;
          totalSkippedExpired += stats.skippedExpired ?? 0;
        }
        if (pageCursor && Object.keys(pageCursor).length > 0) {
          activeCursor = { ...activeCursor, ...pageCursor };
          await persistCursorCheckpoint(ctx, source.source_id, baseCursor, activeCursor).catch(() => {});
        }
      };

      let listed: ListResult;
      if (sourceCode) {
        listed = await healer.run((effSource, creds) =>
          runWithActiveIngestSource(
            effSource.source_id,
            () =>
              ctx.runtime.run<ListResult>(
                sourceCode,
                {
                  phase: 'list',
                  source: { ...effSource, config_json: effectiveConfig } as unknown as Json,
                  cursor: activeCursor,
                  credentials: creds,
                  emitPage,
                },
                { cacheKey: `src_${effSource.source_id}`, recordId: `ingest:source:${effSource.source_id}` },
              ),
            effSource.auth_connection_id,
          ),
        );
      } else if (source.adapter_id) {
        listed = await healer.run((effSource, creds) =>
          runWithActiveIngestSource(
            effSource.source_id,
            () =>
              invokeAdapter<ListResult>(ctx, effSource.adapter_id!, 'list', {
                source: { ...effSource, config_json: effectiveConfig } as unknown as Json,
                cursor: activeCursor,
                credentials: creds,
                emitPage,
              }),
            effSource.auth_connection_id,
          ),
        );
      } else if (source.type === 'rss' && source.url) {
        const resp = await fetchWithProxy(ctx, source.url, {}, Boolean(source.use_proxy));
        if (!resp.ok) throw new Error(`RSS HTTP ${resp.status}`);
        const maxRssItems = Number(effectiveConfig.maxItems ?? -1);
        listed = { items: parseRssOrAtom(await resp.text(), maxRssItems), hasMore: false };
      } else {
        throw new Error(`数据源 ${source.name} 未绑定适配器模块且未配置采集代码。`);
      }

      pagesFetched += 1;
      const returnedItems = listed.items ?? [];
      if (returnedItems.length > 0) {
        const stats = await upsertIngestItems(ctx, source.source_id, runId, defaultKind, returnedItems, {
          stage,
          needsEnrich: hasEnrich,
        });
        pageFetched += stats.fetched;
        pageInserted += stats.inserted;
        pageUpdated += stats.updated;
        pageSkippedExpired += stats.skippedExpired ?? 0;
        totalFetched += stats.fetched;
        totalInserted += stats.inserted;
        totalUpdated += stats.updated;
        totalSkippedExpired += stats.skippedExpired ?? 0;
      }

      totalSkippedExisting += Math.max(0, pageFetched - pageInserted - pageUpdated - pageSkippedExpired);

      const nextPageCursor = listed.cursor && typeof listed.cursor === 'object' ? listed.cursor : null;
      hasMore = listed.hasMore === true;
      if (nextPageCursor) {
        Object.assign(activeCursor, nextPageCursor);
        if (!hasMore) {
          Object.assign(watermarkCursor, nextPageCursor);
        }
      }

      if (!hasMore) {
        finalCheckpoint = null;
        break;
      }

      const nextSig = JSON.stringify(nextPageCursor ?? activeCursor);
      if (nextSig === prevCursorSig) {
        hasMore = false;
        finalCheckpoint = null;
        break;
      }
      prevCursorSig = nextSig;
      finalCheckpoint = { ...activeCursor };
      await persistCursorCheckpoint(ctx, source.source_id, baseCursor, finalCheckpoint).catch(() => {});

      if (!fullScan && pageFetched > 0 && pageInserted === 0 && pageUpdated === 0) {
        break;
      }

      if (pageIdx + 1 < pageLimit && listPageDelayMs > 0) {
        const pauseMs = computePacedDelayMs(listPageDelayMs, source.schedule_group, guard.paceMultiplier);
        if (pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
      }
    }

    const nextStoredCursor: Record<string, Json> = { ...baseCursor };
    if (!fullScan) {
      for (const [k, v] of Object.entries(watermarkCursor)) {
        if (k !== '_listCheckpoint') nextStoredCursor[k] = v;
      }
    }
    if (finalCheckpoint && hasMore) {
      nextStoredCursor._listCheckpoint = finalCheckpoint;
    } else {
      delete nextStoredCursor._listCheckpoint;
    }

    let nextIntervalSec = Math.max(60, Number(source.interval_seconds || 3600));
    let nextEmptyStreak = Number(source.empty_streak || 0);
    let nextAdaptiveReason: string | null = source.adaptive_reason ?? null;

    if (!fullScan && source.adaptive_interval !== false) {
      const ad = await computeAdaptiveUpdate(ctx, { ...source, cursor_json: nextStoredCursor }, totalInserted, schedCfg);
      nextIntervalSec = ad.intervalSeconds;
      nextEmptyStreak = ad.emptyStreak;
      nextAdaptiveReason = ad.reason;
      if (ad.nextRateLimitFloorSec > 0) {
        nextStoredCursor._rateLimitFloorSec = ad.nextRateLimitFloorSec;
      } else {
        delete nextStoredCursor._rateLimitFloorSec;
      }
    }

    const durationMs = Date.now() - startedAt;
    const jitteredInterval = Math.max(60, Math.round(nextIntervalSec * (0.95 + Math.random() * 0.1)));

    await ctx.db.exec(
      `UPDATE ingest_runs
       SET status='succeeded', fetched_count=$2, inserted_count=$3, updated_count=$4,
           duration_ms=$5, error_message=NULL, auth_connection_id=$6, auth_identity=$7,
           finished_at=clock_timestamp(), updated_at=clock_timestamp()
       WHERE run_id=$1`,
      [runId, totalFetched, totalInserted, totalUpdated, durationMs, healer.connectionId, healer.identity],
    );
    if (!fullScan && nextIntervalSec !== Number(source.interval_seconds || 3600)) {
      await ctx.db.exec('UPDATE ingest_sources SET interval_seconds=$2, updated_at=clock_timestamp() WHERE source_id=$1', [
        source.source_id,
        nextIntervalSec,
      ]);
    }
    await ctx.db.exec(
      `INSERT INTO ingest_source_states(
         source_id, cursor_json, empty_streak, adaptive_reason, consecutive_failures,
         last_run_at, last_status, last_error, last_error_kind, next_run_at, updated_at
       ) VALUES (
         $1, $2::jsonb, $4, $5, 0,
         clock_timestamp(), 'succeeded', NULL, NULL,
         clock_timestamp() + ($3::int || ' seconds')::interval,
         clock_timestamp()
       )
       ON CONFLICT (source_id) DO UPDATE SET
         cursor_json = EXCLUDED.cursor_json,
         empty_streak = EXCLUDED.empty_streak,
         adaptive_reason = EXCLUDED.adaptive_reason,
         consecutive_failures = 0,
         last_run_at = clock_timestamp(),
         last_status = 'succeeded',
         last_error = NULL,
         last_error_kind = NULL,
         next_run_at = CASE WHEN $6 THEN ingest_source_states.next_run_at ELSE EXCLUDED.next_run_at END,
         updated_at = clock_timestamp()`,
      [source.source_id, JSON.stringify(nextStoredCursor), jitteredInterval, nextEmptyStreak, nextAdaptiveReason, fullScan],
    );

    await recordRunOutcome(ctx, {
      group: source.schedule_group,
      connectionId: healer.connectionId,
      ok: true,
      isManual: trigger === 'manual',
    });

    await ctx.events.publish('ingest.run.succeeded', {
      sourceId: source.source_id,
      runId,
      fetched: totalFetched,
      inserted: totalInserted,
      updated: totalUpdated,
      skippedExisting: totalSkippedExisting,
      skippedExpired: totalSkippedExpired,
      hasEnrich,
      pagesFetched,
      hasMore,
      authConnectionId: healer.connectionId,
      authIdentity: healer.identity,
      durationMs,
    }).catch(() => {});

    if (totalInserted > 0) {
      await ctx.events.publish('ingest.items.ingested', {
        sourceId: source.source_id,
        contentKind: defaultKind,
        inserted: totalInserted,
        stage,
      }).catch(() => {});
      if (hasEnrich) {
        wakeScheduler(ctx, 250);
      }
    }

    return {
      ok: true,
      runId,
      sourceId: source.source_id,
      hasEnrich,
      authConnectionId: healer.connectionId,
      authIdentity: healer.identity,
      pagesFetched,
      fetched: totalFetched,
      inserted: totalInserted,
      updated: totalUpdated,
      skippedExisting: totalSkippedExisting,
      skippedExpired: totalSkippedExpired,
      hasMore,
      nextCursor: hasMore ? finalCheckpoint : null,
      durationMs,
    };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const errKind = classifyIngestError(errMsg);
    const isAuthErr = errKind === 'auth';
    const durationMs = Date.now() - startedAt;
    const nextFails = Number(source.consecutive_failures || 0) + 1;

    if (isAuthErr && healer.connectionId && !healer.authOutcomeAlreadyReported) {
      await report_session_outcome(ctx, {
        connectionId: healer.connectionId,
        outcome: 'auth_error',
        error: errMsg,
      }).catch(() => {});
    }

    const baseBackoff = Math.min(86400, Math.max(300, Math.round(Number(source.interval_seconds || 1800) * Math.pow(2, Math.min(nextFails, 5)))));
    const backoffSec = errKind === 'rate_limit' || errKind === 'hard_block'
      ? Math.max(baseBackoff, schedCfg.antibotCooldownMinutes * 60)
      : baseBackoff;

    await ctx.db.exec(
      `UPDATE ingest_runs
       SET status='failed', fetched_count=$2, inserted_count=$3, updated_count=$4,
           duration_ms=$5, error_message=$6, auth_connection_id=$7, auth_identity=$8,
           finished_at=clock_timestamp(), updated_at=clock_timestamp()
       WHERE run_id=$1`,
      [runId, totalFetched, totalInserted, totalUpdated, durationMs, errMsg.slice(0, 2000), healer.connectionId, healer.identity],
    );
    await ctx.db.exec(
      `INSERT INTO ingest_source_states(
         source_id, cursor_json, consecutive_failures, last_run_at, last_status, last_error, last_error_kind, next_run_at, updated_at
       ) VALUES (
         $1, $5::jsonb, $2, clock_timestamp(), 'failed', $3, $6,
         clock_timestamp() + ($4::int || ' seconds')::interval,
         clock_timestamp()
       )
       ON CONFLICT (source_id) DO UPDATE SET
         consecutive_failures = EXCLUDED.consecutive_failures,
         last_run_at = clock_timestamp(),
         last_status = 'failed',
         last_error = EXCLUDED.last_error,
         last_error_kind = EXCLUDED.last_error_kind,
         next_run_at = EXCLUDED.next_run_at,
         updated_at = clock_timestamp()`,
      [source.source_id, nextFails, errMsg.slice(0, 1000), backoffSec, JSON.stringify(baseCursor), errKind],
    );
    await recordRunOutcome(ctx, {
      group: source.schedule_group,
      connectionId: healer.connectionId,
      ok: false,
      errMsg,
      isManual: trigger === 'manual',
      reportAccount: !isAuthErr,
    });

    let needsAuth = false;
    try {
      const snap = await loadAccountsTopologySnapshot(ctx);
      const evaluated = enrichSourceRowWithAuth(
        {
          ...(source as unknown as Record<string, Json>),
          last_status: 'failed',
          last_error: errMsg,
          last_error_kind: errKind,
          last_run_at: new Date().toISOString(),
        },
        snap,
      );
      needsAuth = Boolean(evaluated.needs_auth);
    } catch {
      needsAuth = isAuthErr && source.allow_anonymous === false;
    }

    const sourceRecId = `ingest:source:${source.source_id}`;
    await ctx.events.publish('ingest.run.failed', {
      sourceId: source.source_id,
      runId,
      authConnectionId: healer.connectionId,
      authIdentity: healer.identity,
      error: errMsg.slice(0, 400),
      errorKind: errKind,
      needsAuth,
      consecutiveFailures: nextFails,
    }, { record: sourceRecId, origin: sourceRecId }).catch(() => {});
    await ctx.events.publish('ingest.source.failed', {
      sourceId: source.source_id,
      sourceName: source.name,
      type: source.type,
      adapterId: source.adapter_id ?? null,
      url: source.url ?? '',
      useProxy: Boolean(source.use_proxy),
      browserProvider: source.browser_provider ?? null,
      allowAnonymous: source.allow_anonymous !== false,
      authMode: source.auth_mode ?? 'anonymous',
      authSiteKey: source.auth_site_key ?? null,
      authConnectionId: healer.connectionId,
      isAuthError: isAuthErr,
      needsAuth,
      errorKind: errKind,
      error: errMsg.slice(0, 600),
      consecutiveFailures: nextFails,
      trigger,
    }, { record: sourceRecId, origin: sourceRecId }).catch(() => {});
    throw error;
  } finally {
    guard.release();
  }
}

export async function enrich_pending(
  ctx: AppContext,
  input: {
    sourceId: string;
    limit?: number;
    delayMs?: number;
    includeFailed?: boolean;
    order?: 'newest' | 'oldest';
    trigger?: string;
    connectionId?: string | null;
    forceBypassCooldown?: boolean;
  },
) {
  ensureIngestHostHooks(ctx);
  const source = await loadSourceRow(ctx, input.sourceId);
  const hasEnrich = await sourceSupportsEnrich(ctx, source);
  if (!hasEnrich) {
    throw new Error(`数据源 ${source.name} 为单阶段直出模式，未定义 enrich 接口。`);
  }

  const schedCfg = await loadSchedulerConfig(ctx);
  const isBrowser = isBrowserSource(source);
  const cfgObj = source.config_json ?? {};
  const trigger = input.trigger || 'manual';

  const defaultBatch = isBrowser ? schedCfg.enrichBatchSizeBrowser : schedCfg.enrichBatchSizeHttp;
  const rawLimit = input.limit !== undefined ? Number(input.limit) : Number(cfgObj.enrichBatchSize ?? defaultBatch);
  const limit = Math.max(1, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : defaultBatch);

  const defaultDelay = isBrowser ? schedCfg.enrichDelayMsBrowser : schedCfg.enrichDelayMsHttp;
  const rawDelay = input.delayMs !== undefined ? Number(input.delayMs) : Number(cfgObj.enrichDelayMs ?? defaultDelay);
  const baseDelayMs = Math.max(0, Number.isFinite(rawDelay) ? Math.trunc(rawDelay) : defaultDelay);

  const statuses = input.includeFailed ? ['listed', 'failed'] : ['listed'];
  const orderSql = input.order === 'oldest'
    ? 'COALESCE(published_at, first_seen_at) ASC, first_seen_at ASC'
    : 'COALESCE(published_at, first_seen_at) DESC, first_seen_at DESC';

  const pendingRes = await ctx.db.query(
    `SELECT item_id, external_id, content_kind, title, author, url, summary,
            content_text, content_html, attachments_json, extra_json, published_at, enrich_status
     FROM ingest_items
     WHERE source_id=$1 AND deleted_at IS NULL AND enrich_status = ANY($2::text[])
     ORDER BY ${orderSql}`,
    [source.source_id, statuses],
    limit,
  );

  if (pendingRes.rows.length === 0) {
    const cntRes = await ctx.db.query(
      `SELECT count(*) FILTER (WHERE enrich_status = 'listed')::int AS listed_cnt,
              count(*) FILTER (WHERE enrich_status = 'failed')::int AS failed_cnt
       FROM ingest_items WHERE source_id=$1 AND deleted_at IS NULL`,
      [source.source_id],
      1,
    );
    return {
      ok: true,
      sourceId: source.source_id,
      processed: 0,
      succeeded: 0,
      dropped: 0,
      failed: 0,
      remainingListed: Number(cntRes.rows[0]?.listed_cnt ?? 0),
      remainingFailed: Number(cntRes.rows[0]?.failed_cnt ?? 0),
      stoppedReason: 'empty',
      errors: [],
      durationMs: 0,
    };
  }

  // Fix #3: Pre-check source busy & group anti-bot cooldown BEFORE reserving any account lease!
  const pre = precheckTrafficGuard({
    sourceId: source.source_id,
    lane: 'enrich',
    group: source.schedule_group,
    forceBypassCooldown: input.forceBypassCooldown,
    alreadyReservedByScheduler: trigger === 'cron',
  });
  if (!pre.ok) {
    return {
      ok: false,
      blockedBy: pre.blockedBy,
      scope: pre.scope,
      retryAfterSeconds: pre.retryAfterSeconds,
      message: pre.message,
    };
  }

  const resolvedAuth = await resolveSourceExecutionAuth(ctx, source, input.connectionId, true, {
    reserve: trigger !== 'cron' && !input.connectionId,
  });
  const guard = await acquireTrafficGuard(ctx, {
    sourceId: source.source_id,
    lane: 'enrich',
    isBrowser,
    group: source.schedule_group,
    connectionId: resolvedAuth.connectionId,
    forceBypassCooldown: input.forceBypassCooldown,
    alreadyReservedByScheduler: trigger === 'cron',
  });
  if (!guard.ok) {
    return {
      ok: false,
      blockedBy: guard.blockedBy,
      scope: guard.scope,
      retryAfterSeconds: guard.retryAfterSeconds,
      message: guard.message,
    };
  }

  const startedAt = Date.now();
  const runId = randomUUID();
  const healer = createSessionSelfHealer(ctx, source, null, resolvedAuth);
  const defaultKind: ContentKind = source.content_kind || 'document';

  let processed = 0;
  let succeeded = 0;
  let dropped = 0;
  let failed = 0;
  let stoppedReason: 'batch_complete' | 'rate_limit' | 'hard_block' | 'auth' = 'batch_complete';
  let circuitBreakErr: { kind: IngestErrorKind; message: string } | null = null;
  const errors: Array<{ itemId: string; externalId: string; reason: string }> = [];

  try {
    for (let i = 0; i < pendingRes.rows.length; i++) {
      const row = pendingRes.rows[i] as Record<string, Json>;
      const itemId = String(row.item_id);
      if (!tryClaimEnrichItem(itemId)) continue;

      const currentItem: CollectedItemInput = {
        externalId: String(row.external_id),
        contentKind: (row.content_kind as ContentKind) || defaultKind,
        title: typeof row.title === 'string' ? row.title : null,
        author: typeof row.author === 'string' ? row.author : null,
        url: typeof row.url === 'string' ? row.url : null,
        summary: typeof row.summary === 'string' ? row.summary : null,
        contentText: typeof row.content_text === 'string' ? row.content_text : null,
        contentHtml: typeof row.content_html === 'string' ? row.content_html : null,
        attachments: (row.attachments_json as Array<Record<string, Json>> | null) ?? null,
        extra: (row.extra_json as Record<string, Json> | null) ?? {},
        // Fix #2: Normalize pg Date objects into ISO strings!
        publishedAt: toIsoStringOrNull(row.published_at),
      };

      try {
        processed += 1;
        const enriched = await healer.run((effSource, creds) =>
          invokeSingleEnrich(ctx, effSource, currentItem, creds, input.includeFailed === true && row.enrich_status === 'failed'),
        );
        if (enriched.drop === true) {
          await dropEnrichedItem(ctx, source.source_id, itemId, enriched.reason || 'dropped_by_enrich');
          dropped += 1;
        } else if (enriched.complete === false) {
          const reason = enriched.reason || '未获取到完整内容';
          await recordItemEnrichFailure(ctx, itemId, reason, schedCfg.enrichMaxAttempts);
          failed += 1;
          errors.push({ itemId, externalId: currentItem.externalId, reason });
        } else {
          const merged: CollectedItemInput = {
            ...currentItem,
            ...(enriched.item ?? {}),
            externalId: currentItem.externalId,
            extra: { ...(currentItem.extra ?? {}), ...(enriched.item?.extra ?? {}) },
          };
          await completeEnrichedItem(ctx, source.source_id, runId, defaultKind, itemId, merged);
          succeeded += 1;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const kind = classifyIngestError(msg);
        if (kind === 'rate_limit' || kind === 'hard_block' || kind === 'auth') {
          stoppedReason = kind;
          circuitBreakErr = { kind, message: msg };
          errors.push({ itemId, externalId: currentItem.externalId, reason: msg.slice(0, 240) });
          break;
        }
        if (isTransientError(err)) {
          errors.push({ itemId, externalId: currentItem.externalId, reason: msg.slice(0, 240) });
        } else {
          await recordItemEnrichFailure(ctx, itemId, msg, schedCfg.enrichMaxAttempts);
          failed += 1;
          errors.push({ itemId, externalId: currentItem.externalId, reason: msg.slice(0, 240) });
        }
      } finally {
        releaseEnrichItem(itemId);
      }

      if (i + 1 < pendingRes.rows.length && baseDelayMs > 0) {
        const pauseMs = computePacedDelayMs(baseDelayMs, source.schedule_group, guard.paceMultiplier);
        if (pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
      }
    }

    const durationMs = Date.now() - startedAt;

    // Fix #4: Record enrich_pending execution into ingest_runs for full UI/MCP observability!
    if (processed > 0 || circuitBreakErr) {
      const runTrigger = trigger === 'cron' ? 'enrich_auto' : 'enrich';
      const runStatus = circuitBreakErr ? 'failed' : 'succeeded';
      const errSummary = circuitBreakErr
        ? circuitBreakErr.message.slice(0, 2000)
        : (errors.length ? errors.slice(0, 3).map((e) => `${e.externalId}: ${e.reason}`).join('；').slice(0, 1000) : null);
      await ctx.db.exec(
        `INSERT INTO ingest_runs(
           run_id, source_id, trigger, status, fetched_count, inserted_count, updated_count,
           duration_ms, error_message, auth_connection_id, auth_identity, started_at, finished_at
         ) VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10,to_timestamp($11 / 1000.0),clock_timestamp())`,
        [
          runId,
          source.source_id,
          runTrigger,
          runStatus,
          processed,
          succeeded,
          durationMs,
          errSummary,
          healer.connectionId,
          healer.identity,
          startedAt,
        ],
      ).catch(() => {});
    }

    if (circuitBreakErr) {
      if (circuitBreakErr.kind === 'auth' && healer.connectionId && !healer.authOutcomeAlreadyReported) {
        await report_session_outcome(ctx, {
          connectionId: healer.connectionId,
          outcome: 'auth_error',
          error: circuitBreakErr.message,
        }).catch(() => {});
      }
      await recordRunOutcome(ctx, {
        group: source.schedule_group,
        connectionId: healer.connectionId,
        ok: false,
        errMsg: circuitBreakErr.message,
        isManual: trigger === 'manual',
        reportAccount: circuitBreakErr.kind !== 'auth',
      });
    } else if (succeeded + dropped > 0) {
      await recordRunOutcome(ctx, {
        group: source.schedule_group,
        connectionId: healer.connectionId,
        ok: true,
        isManual: trigger === 'manual',
      });
    }

    const cntRes = await ctx.db.query(
      `SELECT count(*) FILTER (WHERE enrich_status = 'listed')::int AS listed_cnt,
              count(*) FILTER (WHERE enrich_status = 'failed')::int AS failed_cnt
       FROM ingest_items WHERE source_id=$1 AND deleted_at IS NULL`,
      [source.source_id],
      1,
    );
    return {
      ok: !circuitBreakErr,
      runId: processed > 0 || circuitBreakErr ? runId : null,
      sourceId: source.source_id,
      authConnectionId: healer.connectionId,
      authIdentity: healer.identity,
      processed,
      succeeded,
      dropped,
      failed,
      remainingListed: Number(cntRes.rows[0]?.listed_cnt ?? 0),
      remainingFailed: Number(cntRes.rows[0]?.failed_cnt ?? 0),
      stoppedReason,
      errors,
      durationMs,
    };
  } finally {
    guard.release();
  }
}

export async function enrich_item(
  ctx: AppContext,
  input: { itemId: string; force?: boolean; forceBypassCooldown?: boolean },
) {
  const itRes = await ctx.db.query('SELECT * FROM ingest_items WHERE item_id=$1 AND deleted_at IS NULL', [input.itemId], 1);
  if (!itRes.rows[0]) throw new Error(`条目不存在: ${input.itemId}`);
  const row = itRes.rows[0] as Record<string, Json>;
  ensureIngestHostHooks(ctx);
  const source = await loadSourceRow(ctx, String(row.source_id));
  const hasEnrich = await sourceSupportsEnrich(ctx, source);
  if (!hasEnrich) throw new Error(`数据源 ${source.name} 为单阶段直出模式，未定义独立充实（enrich）接口。`);

  if (!tryClaimEnrichItem(input.itemId)) {
    return {
      ok: false,
      itemId: input.itemId,
      blockedBy: 'busy',
      reason: '该条目正在充实中，请勿重复触发。',
      durationMs: 0,
    };
  }

  // Fix #3: Pre-check before reserving account lease!
  const pre = precheckTrafficGuard({
    sourceId: source.source_id,
    lane: 'enrich',
    group: source.schedule_group,
    forceBypassCooldown: input.forceBypassCooldown,
  });
  if (!pre.ok) {
    releaseEnrichItem(input.itemId);
    return {
      ok: false,
      itemId: input.itemId,
      blockedBy: pre.blockedBy,
      scope: pre.scope,
      retryAfterSeconds: pre.retryAfterSeconds,
      reason: pre.message,
      durationMs: 0,
    };
  }

  const resolvedAuth = await resolveSourceExecutionAuth(ctx, source, null, true, { reserve: true });
  const guard = await acquireTrafficGuard(ctx, {
    sourceId: source.source_id,
    lane: 'enrich',
    isBrowser: isBrowserSource(source),
    group: source.schedule_group,
    connectionId: resolvedAuth.connectionId,
    forceBypassCooldown: input.forceBypassCooldown,
  });
  if (!guard.ok) {
    releaseEnrichItem(input.itemId);
    return {
      ok: false,
      itemId: input.itemId,
      blockedBy: guard.blockedBy,
      scope: guard.scope,
      retryAfterSeconds: guard.retryAfterSeconds,
      reason: guard.message,
      durationMs: 0,
    };
  }

  const schedCfg = await loadSchedulerConfig(ctx);
  const healer = createSessionSelfHealer(ctx, source, null, resolvedAuth);
  const defaultKind: ContentKind = source.content_kind || 'document';
  const currentItem: CollectedItemInput = {
    externalId: String(row.external_id),
    contentKind: (row.content_kind as ContentKind) || defaultKind,
    title: typeof row.title === 'string' ? row.title : null,
    author: typeof row.author === 'string' ? row.author : null,
    url: typeof row.url === 'string' ? row.url : null,
    summary: typeof row.summary === 'string' ? row.summary : null,
    contentText: typeof row.content_text === 'string' ? row.content_text : null,
    contentHtml: typeof row.content_html === 'string' ? row.content_html : null,
    attachments: (row.attachments_json as Array<Record<string, Json>> | null) ?? null,
    extra: (row.extra_json as Record<string, Json> | null) ?? {},
    // Fix #2: Normalize pg Date objects into ISO strings!
    publishedAt: toIsoStringOrNull(row.published_at),
  };

  const startedAt = Date.now();
  try {
    const enriched = await healer.run((effSource, creds) =>
      invokeSingleEnrich(ctx, effSource, currentItem, creds, input.force !== false),
    );
    if (enriched.drop === true) {
      await dropEnrichedItem(ctx, source.source_id, input.itemId, enriched.reason || 'dropped_by_enrich');
      await recordRunOutcome(ctx, {
        group: source.schedule_group,
        connectionId: healer.connectionId,
        ok: true,
        isManual: true,
      });
      return {
        ok: true,
        itemId: input.itemId,
        outcome: 'dropped' as const,
        reason: enriched.reason ?? null,
        durationMs: Date.now() - startedAt,
      };
    }
    if (enriched.complete === false) {
      const reason = enriched.reason || '充实未获取到完整内容';
      if (row.enrich_status !== 'ready') {
        await recordItemEnrichFailure(ctx, input.itemId, reason, schedCfg.enrichMaxAttempts);
      }
      return {
        ok: false,
        itemId: input.itemId,
        reason,
        durationMs: Date.now() - startedAt,
      };
    }
    const merged: CollectedItemInput = {
      ...currentItem,
      ...(enriched.item ?? {}),
      externalId: currentItem.externalId,
      extra: { ...(currentItem.extra ?? {}), ...(enriched.item?.extra ?? {}) },
    };
    const runId = randomUUID();
    const outcome = await completeEnrichedItem(ctx, source.source_id, runId, defaultKind, input.itemId, merged);
    await recordRunOutcome(ctx, {
      group: source.schedule_group,
      connectionId: healer.connectionId,
      ok: true,
      isManual: true,
    });
    await ctx.events.publish('ingest.item.enriched', {
      itemId: input.itemId,
      sourceId: source.source_id,
      externalId: currentItem.externalId,
      outcome,
    }).catch(() => {});
    return { ok: true, itemId: input.itemId, outcome, durationMs: Date.now() - startedAt };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const errKind = classifyIngestError(msg);
    if (errKind === 'auth' && healer.connectionId && !healer.authOutcomeAlreadyReported) {
      await report_session_outcome(ctx, {
        connectionId: healer.connectionId,
        outcome: 'auth_error',
        error: msg,
      }).catch(() => {});
    }
    await recordRunOutcome(ctx, {
      group: source.schedule_group,
      connectionId: healer.connectionId,
      ok: false,
      errMsg: msg,
      isManual: true,
      reportAccount: errKind !== 'auth',
    });
    throw err;
  } finally {
    releaseEnrichItem(input.itemId);
    guard.release();
  }
}
