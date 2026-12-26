import type { Json, AppContext } from '@omniweaver/sdk';
import type { SchedulerConfig } from './scheduler.ts';

export interface AdaptiveSourceMeta {
  source_id: string;
  content_kind?: string | null;
  adapter_id?: string | null;
  browser_provider?: string | null;
  interval_seconds?: number | null;
  adaptive_interval?: boolean | null;
  empty_streak?: number | null;
  adaptive_reason?: string | null;
  last_status?: string | null;
  config_json?: Record<string, Json> | null;
  cursor_json?: Record<string, Json> | null;
}

export function isHeavyBrowserSource(source: AdaptiveSourceMeta): boolean {
  return Boolean(source.browser_provider && source.browser_provider.trim());
}

export function resolveEffectiveBounds(
  source: AdaptiveSourceMeta,
  globalCfg: SchedulerConfig,
): { minSec: number; maxSec: number; baseMinSec: number; rateLimitFloorSec: number } {
  const cfg = (source.config_json && typeof source.config_json === 'object') ? source.config_json : {};
  const globalMin = isHeavyBrowserSource(source)
    ? globalCfg.adaptiveMinBrowserSeconds
    : globalCfg.adaptiveMinHttpSeconds;
  const srcMin = Number(cfg.minIntervalSeconds ?? 0);
  const srcMax = Number(cfg.maxIntervalSeconds ?? 0);
  const baseMinSec = Math.max(30, srcMin >= 30 ? Math.trunc(srcMin) : globalMin);
  const rawMax = srcMax >= 60 ? Math.trunc(srcMax) : globalCfg.adaptiveMaxSeconds;
  const maxSec = Math.max(baseMinSec, rawMax);
  const rlFloor = Math.max(0, Math.trunc(Number(source.cursor_json?._rateLimitFloorSec ?? 0) || 0));
  const minSec = rlFloor > baseMinSec ? Math.min(maxSec, rlFloor) : baseMinSec;
  return { minSec, maxSec, baseMinSec, rateLimitFloorSec: rlFloor };
}

export function roundCleanSeconds(sec: number, minSec: number, maxSec: number): number {
  const clamped = Math.max(minSec, Math.min(maxSec, Math.round(sec)));
  let rounded = clamped;
  if (clamped < 300) {
    rounded = Math.round(clamped / 30) * 30;
  } else if (clamped < 7200) {
    rounded = Math.round(clamped / 60) * 60;
  } else {
    rounded = Math.round(clamped / 300) * 300;
  }
  return Math.max(minSec, Math.min(maxSec, Math.max(30, rounded)));
}

export function defaultInitialIntervalSeconds(
  source: AdaptiveSourceMeta,
  globalCfg?: SchedulerConfig,
): number {
  const feedTtl = Number(source.cursor_json?.feedTtlSeconds ?? 0);
  let base: number;
  if (feedTtl >= 60 && feedTtl <= 86400) {
    base = feedTtl;
  } else if (isHeavyBrowserSource(source)) {
    base = 3600;
  } else if (source.content_kind === 'message' || source.content_kind === 'record') {
    base = 600;
  } else {
    base = 1800;
  }
  if (!globalCfg) return base;
  const { minSec, maxSec } = resolveEffectiveBounds(source, globalCfg);
  return roundCleanSeconds(base, minSec, maxSec);
}

export function formatDuration(sec: number, isZh = false): string {
  if (sec < 60) return isZh ? `${Math.max(1, Math.round(sec))} 秒` : `${Math.max(1, Math.round(sec))}s`;
  if (sec < 3600) return isZh ? `${Math.max(1, Math.round(sec / 60))} 分钟` : `${Math.max(1, Math.round(sec / 60))} min`;
  if (sec < 86400) {
    const h = sec / 3600;
    const val = Number(h.toFixed(h < 6 && !Number.isInteger(h) ? 1 : 0));
    return isZh ? `${val} 小时` : `${val}h`;
  }
  const d = Number((sec / 86400).toFixed(1));
  return isZh ? `${d} 天` : `${d}d`;
}

/**
 * Cho & Garcia-Molina inspired EWMA + Median hybrid inter-arrival estimator.
 * Combines 60% recent EWMA (alpha=0.35, fast response to regime changes) + 40% rolling median (outlier resistant),
 * plus dormancy floor max(blendedCycle, ageSinceLatest * 0.5).
 */
export function estimateCycleFromTimestamps(
  timestampsMs: number[],
  nowMs: number,
): { cycleSec: number; optimalSec: number } | null {
  const valid = timestampsMs
    .filter((ms) => Number.isFinite(ms) && ms > 946684800_000 && ms <= nowMs + 86400_000)
    .sort((a, b) => a - b);
  if (valid.length < 3) return null;

  // Merge items within 60s into a single publication batch
  const batches: number[] = [valid[0]];
  for (let i = 1; i < valid.length; i += 1) {
    if (valid[i] - batches[batches.length - 1] >= 60_000) {
      batches.push(valid[i]);
    }
  }
  if (batches.length < 3) return null;

  const gapsSec: number[] = [];
  for (let i = 1; i < batches.length; i += 1) {
    gapsSec.push((batches[i] - batches[i - 1]) / 1000);
  }

  // 1. Median gap (long-term outlier-resistant anchor)
  const sorted = [...gapsSec].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianGap = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;

  // 2. EWMA gap (alpha = 0.35, responsive to recent speedup/slowdown)
  const alpha = 0.35;
  let ewmaGap = gapsSec[0];
  for (let i = 1; i < gapsSec.length; i += 1) {
    ewmaGap = alpha * gapsSec[i] + (1 - alpha) * ewmaGap;
  }

  const blendedGap = 0.6 * ewmaGap + 0.4 * medianGap;
  const ageSec = Math.max(0, (nowMs - batches[batches.length - 1]) / 1000);
  const effectiveCycleSec = Math.max(60, Math.round(Math.max(blendedGap, ageSec * 0.5)));
  const optimalSec = Math.max(30, Math.round(effectiveCycleSec * 0.5));
  return { cycleSec: effectiveCycleSec, optimalSec };
}

/**
 * Timezone-agnostic 24-hour UTC diurnal activity histogram with 3-hour smoothing:
 * - Stretches interval by 2.5x during historically dead hours (< 2.5% 3h share);
 * - Automatically pre-warms (truncates sleep) right at the start of the next active window (>= 10% 3h share)
 *   so morning peak updates are never delayed by overnight backoff!
 */
export function applyDiurnalShaping(
  baseSec: number,
  timestampsMs: number[],
  nowMs: number,
  minSec: number,
  maxSec: number,
  isZh = false,
): { sec: number; note: string | null } {
  const valid = timestampsMs.filter((ms) => Number.isFinite(ms) && ms > 946684800_000 && ms <= nowMs + 86400_000);
  if (valid.length < 12) return { sec: baseSec, note: null };
  const spanMs = Math.max(...valid) - Math.min(...valid);
  if (spanMs < 48 * 3600 * 1000) return { sec: baseSec, note: null };

  const buckets = new Array<number>(24).fill(0);
  for (const ms of valid) {
    buckets[new Date(ms).getUTCHours()] += 1;
  }
  const total = valid.length;
  const share3h = (h: number) => (buckets[(h + 23) % 24] + buckets[h] + buckets[(h + 1) % 24]) / total;

  const hasClearPeak = Array.from({ length: 24 }, (_, h) => share3h(h)).some((s) => s >= 0.14);
  if (!hasClearPeak) return { sec: baseSec, note: null };

  const nowDate = new Date(nowMs);
  const curH = nowDate.getUTCHours();
  const curShare = share3h(curH);

  // Currently inside a historical dead zone (< 2.5% of updates in this 3h window)
  if (curShare < 0.025) {
    let stretched = roundCleanSeconds(baseSec * 2.5, minSec, maxSec);
    // Find next active UTC hour within 1..18 hours for automatic pre-warming
    for (let dh = 1; dh <= 18; dh += 1) {
      const candidateH = (curH + dh) % 24;
      if (share3h(candidateH) >= 0.10) {
        const elapsedInCurHourSec = nowDate.getUTCMinutes() * 60 + nowDate.getUTCSeconds();
        const secUntilActiveWindow = dh * 3600 - elapsedInCurHourSec + 60;
        if (secUntilActiveWindow > 0 && stretched > secUntilActiveWindow) {
          stretched = roundCleanSeconds(secUntilActiveWindow, minSec, maxSec);
          const localWakeHour = new Date(nowMs + secUntilActiveWindow * 1000).getHours();
          const hh = String(localWakeHour).padStart(2, '0');
          return {
            sec: stretched,
            note: isZh
              ? `低活跃时段降频休眠，将于 ${hh}:00 活跃期前自动唤醒`
              : `Quiet-hour backoff; wakes automatically before ${hh}:00 active window`,
          };
        }
        break;
      }
    }
    if (stretched > baseSec) {
      return {
        sec: stretched,
        note: isZh ? '历史低活跃时段自动降频省流' : 'Slowed automatically during historically quiet hours',
      };
    }
  }

  return { sec: baseSec, note: null };
}

export async function loadSourceHistoryTimestamps(
  ctx: AppContext,
  sourceId: string,
): Promise<{ timestampsMs: number[]; kind: 'published' | 'discovered' | 'none' }> {
  const pubRes = await ctx.db.query(
    "SELECT published_at FROM ingest_items WHERE source_id=$1 AND deleted_at IS NULL AND enrich_status='ready' AND published_at IS NOT NULL ORDER BY published_at DESC LIMIT 36",
    [sourceId],
    36,
  );
  const pubMs = pubRes.rows
    .map((r) => (r.published_at ? Date.parse(String(r.published_at)) : NaN))
    .filter((n) => Number.isFinite(n));
  if (pubMs.length >= 3) {
    return { timestampsMs: pubMs, kind: 'published' };
  }

  // Fallback for timestamp-less sources (hotlists, directories): distinct cross-run discovery minutes!
  const seenRes = await ctx.db.query(
    `SELECT DISTINCT date_trunc('minute', first_seen_at) AS batch_at
     FROM ingest_items
     WHERE source_id=$1 AND deleted_at IS NULL AND enrich_status='ready' AND first_seen_at IS NOT NULL
     ORDER BY batch_at DESC
     LIMIT 25`,
    [sourceId],
    25,
  );
  const seenMs = seenRes.rows
    .map((r) => (r.batch_at ? Date.parse(String(r.batch_at)) : NaN))
    .filter((n) => Number.isFinite(n));
  if (seenMs.length >= 3) {
    return { timestampsMs: seenMs, kind: 'discovered' };
  }

  return { timestampsMs: [], kind: 'none' };
}

export async function computeAdaptiveUpdate(
  ctx: AppContext,
  source: AdaptiveSourceMeta,
  inserted: number,
  globalCfg: SchedulerConfig,
): Promise<{ intervalSeconds: number; emptyStreak: number; reason: string; nextRateLimitFloorSec: number }> {
  const nowMs = Date.now();
  const { minSec, maxSec, baseMinSec, rateLimitFloorSec } = resolveEffectiveBounds(source, globalCfg);
  const curSec = roundCleanSeconds(Number(source.interval_seconds || defaultInitialIntervalSeconds(source, globalCfg)), minSec, maxSec);
  const hist = await loadSourceHistoryTimestamps(ctx, source.source_id);
  const est = hist.timestampsMs.length >= 3 ? estimateCycleFromTimestamps(hist.timestampsMs, nowMs) : null;
  const isFirstRun = !source.last_status;
  const recoveringFromFailure = source.last_status === 'failed';
  const streakLimit = Math.max(1, globalCfg.adaptiveEmptyStreakThreshold || 3);
  const isZh = (ctx.locale || '').toLowerCase().startsWith('zh');
  const fmt = (sec: number) => formatDuration(sec, isZh);

  let nextSec = curSec;
  let nextStreak = 0;
  let baseReason = '';

  if (isFirstRun) {
    if (est) {
      nextSec = roundCleanSeconds(est.optimalSec, minSec, maxSec);
      baseReason = isZh
        ? `首采定档：EWMA 周期约 ${fmt(est.cycleSec)}，匹配 ${fmt(nextSec)}间隔`
        : `Initial calibration: ~${fmt(est.cycleSec)} EWMA cycle, polling every ${fmt(nextSec)}`;
    } else {
      nextSec = defaultInitialIntervalSeconds(source, globalCfg);
      const ttl = Number(source.cursor_json?.feedTtlSeconds ?? 0);
      if (ttl >= 60) {
        baseReason = isZh
          ? `首采按源站声明 TTL 初始匹配 ${fmt(nextSec)}间隔`
          : `Initial interval set to ${fmt(nextSec)} from feed TTL`;
      } else {
        baseReason = isZh
          ? `首采按源形态初始匹配 ${fmt(nextSec)}间隔`
          : `Initial interval set to ${fmt(nextSec)} by source type`;
      }
    }
  } else if (inserted > 0) {
    nextStreak = 0;
    if (est) {
      const anchorSec = roundCleanSeconds(est.optimalSec, minSec, maxSec);
      if (inserted >= 3 && !recoveringFromFailure) {
        nextSec = roundCleanSeconds(Math.min(curSec, anchorSec) * 0.5, minSec, maxSec);
        baseReason = isZh
          ? `单轮突发新增 ${inserted} 条，提速至 ${fmt(nextSec)}间隔`
          : `Burst of ${inserted} new items; sped up to ${fmt(nextSec)}`;
      } else {
        nextSec = roundCleanSeconds(0.5 * curSec + 0.5 * Math.max(anchorSec, recoveringFromFailure ? curSec : 0), minSec, maxSec);
        baseReason = recoveringFromFailure
          ? (isZh
            ? `故障退避恢复（消化积压 ${inserted} 条），稳态保持 ${fmt(nextSec)}间隔`
            : `Recovered from failure (${inserted} backlogged); holding ${fmt(nextSec)}`)
          : (isZh
            ? `近期活跃周期约 ${fmt(est.cycleSec)}，自动匹配 ${fmt(nextSec)}间隔`
            : `Active cycle ~${fmt(est.cycleSec)}; matched ${fmt(nextSec)}`);
      }
    } else {
      const factor = recoveringFromFailure ? 1.0 : (inserted >= 3 ? 0.55 : 0.8);
      nextSec = roundCleanSeconds(curSec * factor, minSec, maxSec);
      baseReason = recoveringFromFailure
        ? (isZh
          ? `故障退避恢复（消化积压 ${inserted} 条），保持 ${fmt(nextSec)}间隔`
          : `Recovered from failure (${inserted} backlogged); keeping ${fmt(nextSec)}`)
        : (isZh
          ? `本次新增 ${inserted} 条内容，提速至 ${fmt(nextSec)}间隔`
          : `${inserted} new item(s); sped up to ${fmt(nextSec)}`);
    }
  } else {
    nextStreak = Number(source.empty_streak || 0) + 1;
    if (nextStreak >= streakLimit) {
      let backedOff = roundCleanSeconds(curSec * 1.35, minSec, maxSec);
      if (est) {
        const anchorSec = roundCleanSeconds(est.optimalSec, minSec, maxSec);
        if (anchorSec > backedOff) backedOff = roundCleanSeconds(0.5 * backedOff + 0.5 * anchorSec, minSec, maxSec);
      }
      nextSec = backedOff;
      nextStreak = 0;
      baseReason = nextSec > curSec
        ? (isZh
          ? `连续 ${streakLimit} 次无更新，平滑退避至 ${fmt(nextSec)}间隔`
          : `No updates for ${streakLimit} checks; backed off to ${fmt(nextSec)}`)
        : (isZh
          ? `已达最长探活上限 ${fmt(nextSec)}`
          : `At maximum polling interval (${fmt(nextSec)})`);
    } else {
      nextSec = curSec;
      baseReason = source.adaptive_reason || (est
        ? (isZh
          ? `近期活跃周期约 ${fmt(est.cycleSec)}，匹配 ${fmt(nextSec)}间隔`
          : `Active cycle ~${fmt(est.cycleSec)}; polling every ${fmt(nextSec)}`)
        : (isZh
          ? `自动调频运行中（连续 ${nextStreak}/${streakLimit} 次无新增）`
          : `Adaptive polling active (${nextStreak}/${streakLimit} empty checks)`));
    }
  }

  // Apply 24-hour diurnal quiet-hour stretching & morning peak pre-warming when enabled
  if (globalCfg.adaptiveDiurnalEnabled && hist.timestampsMs.length >= 12) {
    const shaped = applyDiurnalShaping(nextSec, hist.timestampsMs, nowMs, minSec, maxSec, isZh);
    if (shaped.note) {
      nextSec = shaped.sec;
      baseReason = shaped.note;
    }
  }

  if (rateLimitFloorSec > baseMinSec && nextSec <= minSec) {
    baseReason = isZh
      ? `${baseReason}（受 429 动态保护下限 ${fmt(minSec)} 约束）`
      : `${baseReason} (429 floor: ${fmt(minSec)})`;
  }
  const decayedFloor = rateLimitFloorSec > baseMinSec ? Math.round(rateLimitFloorSec * 0.88) : 0;
  const nextRateLimitFloorSec = decayedFloor > baseMinSec ? decayedFloor : 0;

  return {
    intervalSeconds: nextSec,
    emptyStreak: nextStreak,
    reason: baseReason,
    nextRateLimitFloorSec,
  };
}

