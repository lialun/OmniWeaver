import { randomUUID } from 'node:crypto';
import type { Json, AppContext } from '@omniweaver/sdk';
import { list_connections, refresh, verify } from '@omniweaver/apps/accounts';
import {
  append_channel_result,
  chat_send,
  is_run_active,
  open_channel_thread,
} from '@omniweaver/apps/agent';
import {
  adapters_get,
  preview_candidate,
  runs_list,
  run_source,
  sources_get,
  sources_list,
} from '@omniweaver/apps/ingest';

export interface RepairConfig {
  autoEnabled: boolean;
  failureThreshold: number;
  dailyMaxAttempts: number;
  cooldownMinutes: number;
}

const DEFAULT_CONFIG: RepairConfig = {
  autoEnabled: true,
  failureThreshold: 3,
  dailyMaxAttempts: 2,
  cooldownMinutes: 180,
};

const INFLIGHT_KEY = '__omniweaver_repair_inflight_sources__';
function getInFlightMap(): Map<string, string> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[INFLIGHT_KEY] instanceof Map)) {
    g[INFLIGHT_KEY] = new Map<string, string>();
  }
  return g[INFLIGHT_KEY] as Map<string, string>;
}

export function isSourceRepairInFlight(sourceId: string): boolean {
  return getInFlightMap().has(sourceId);
}

export async function loadRepairConfig(ctx: AppContext): Promise<RepairConfig> {
  const res = await ctx.db.query('SELECT * FROM repair_config WHERE config_id = $1', ['default'], 1);
  const r = res.rows[0];
  if (!r) return { ...DEFAULT_CONFIG };
  return {
    autoEnabled: r.auto_enabled !== false,
    failureThreshold: Math.min(20, Math.max(1, Number(r.failure_threshold) || DEFAULT_CONFIG.failureThreshold)),
    dailyMaxAttempts: Math.min(10, Math.max(1, Number(r.daily_max_attempts) || DEFAULT_CONFIG.dailyMaxAttempts)),
    cooldownMinutes: Math.min(1440, Math.max(10, Number(r.cooldown_minutes) || DEFAULT_CONFIG.cooldownMinutes)),
  };
}

export async function config_save(ctx: AppContext, input: Partial<RepairConfig>) {
  const cur = await loadRepairConfig(ctx);
  const next: RepairConfig = {
    autoEnabled: input.autoEnabled !== undefined ? Boolean(input.autoEnabled) : cur.autoEnabled,
    failureThreshold:
      input.failureThreshold !== undefined
        ? Math.min(20, Math.max(1, Math.trunc(Number(input.failureThreshold) || 3)))
        : cur.failureThreshold,
    dailyMaxAttempts:
      input.dailyMaxAttempts !== undefined
        ? Math.min(10, Math.max(1, Math.trunc(Number(input.dailyMaxAttempts) || 2)))
        : cur.dailyMaxAttempts,
    cooldownMinutes:
      input.cooldownMinutes !== undefined
        ? Math.min(1440, Math.max(10, Math.trunc(Number(input.cooldownMinutes) || 180)))
        : cur.cooldownMinutes,
  };
  await ctx.db.exec(
    `INSERT INTO repair_config(config_id, auto_enabled, failure_threshold, daily_max_attempts, cooldown_minutes, updated_at)
     VALUES ('default', $1, $2, $3, $4, clock_timestamp())
     ON CONFLICT (config_id) DO UPDATE SET
       auto_enabled = EXCLUDED.auto_enabled,
       failure_threshold = EXCLUDED.failure_threshold,
       daily_max_attempts = EXCLUDED.daily_max_attempts,
       cooldown_minutes = EXCLUDED.cooldown_minutes,
       updated_at = clock_timestamp()`,
    [next.autoEnabled, next.failureThreshold, next.dailyMaxAttempts, next.cooldownMinutes],
  );
  return next;
}

export async function channel_meta() {
  return {
    id: 'repair',
    icon: '🛠️',
    order: 20,
    title: { en: 'Auto Repair', 'zh-CN': '自动修复' },
    description: {
      en: 'AI-driven data source diagnosis, autonomous repair conversations, and history',
      'zh-CN': '数据源故障诊断、AI 自主排查修复与处理记录',
    },
    blockedActions: ['repair.heal_source', 'repair.scan_and_heal'],
    suppressDefaultUiHints: true,
    systemPromptAddon:
      'You are operating inside the Auto Repair channel. Read skill repair/self-healing-guide before troubleshooting and follow its fast paths, shared-adapter rules, and closing summary format strictly. Never call repair.heal_source or repair.scan_and_heal recursively.',
    maxRoundsWrapUpPrompt:
      'Tool-call budget reached for this repair run. Stop calling tools and produce a crisp closing Repair Summary based strictly on verified evidence gathered so far, covering: (1) Result (Repaired / Needs manual action / Unresolved), (2) Root Cause (or what was ruled out and missing evidence), (3) Changes & Blast Radius, and (4) Concrete Next Steps for the user. Respond in the user\'s active locale.',
    starterPrompt: {
      icon: '🛠️',
      title: { en: 'Inspect & Repair Failing Sources', 'zh-CN': '巡检并自动修复异常数据源' },
      desc: {
        en: 'Zero-Token auth triage, sandbox verification, and structured repair summaries.',
        'zh-CN': '零 Token 鉴权分诊、沙箱验证修复方案并输出清晰修复总结。',
      },
      prompt: {
        en: 'Check whether any enabled data sources are failing or require re-authentication, and run diagnosis and repair on abnormal sources.',
        'zh-CN': '请检查当前平台上是否有采集失败或需要登录的数据源，并对异常源执行自动诊断与修复。',
      },
    },
  };
}

export async function ai_consumer_meta(ctx: AppContext) {
  return {
    key: 'repair',
    appId: 'repair',
    title: ctx.t('consumer.title'),
    description: ctx.t('consumer.desc'),
    defaultTier: 'smart',
    group: 'system',
    order: 40,
  };
}

function summarizeChanges(
  before: Record<string, Json>,
  after: Record<string, Json>,
): Array<{ field: string; before: string; after: string }> {
  const changes: Array<{ field: string; before: string; after: string }> = [];
  const compareScalar = (srcField: string, label: string) => {
    const b = String(before[srcField] ?? '');
    const a = String(after[srcField] ?? '');
    if (b !== a) changes.push({ field: label, before: b || '(empty)', after: a || '(empty)' });
  };
  compareScalar('url', 'url');
  compareScalar('use_proxy', 'useProxy');
  compareScalar('browser_provider', 'browserProvider');
  compareScalar('adapter_id', 'adapterId');
  compareScalar('auth_mode', 'authMode');
  compareScalar('adaptive_interval', 'adaptiveInterval');
  compareScalar('interval_seconds', 'intervalSeconds');
  if (JSON.stringify(before.config_json ?? {}) !== JSON.stringify(after.config_json ?? {})) {
    changes.push({ field: 'config', before: 'previous', after: 'updated' });
  }
  if (String(before.code ?? '') !== String(after.code ?? '')) {
    changes.push({
      field: 'code',
      before: `${String(before.code ?? '').split('\n').length} lines`,
      after: `${String(after.code ?? '').split('\n').length} lines`,
    });
  }
  return changes;
}

function buildRepairContext(
  ctx: AppContext,
  input: {
    sourceId: string;
    sourceName: string;
    errorMessage: string;
    isHealthy: boolean;
    triggerMode: 'auto' | 'manual';
  },
): {
  userMessage: string;
  conversationSystemPrompt: string;
  turnInstruction: string;
} {
  const errShort = input.errorMessage.trim().slice(0, 140);
  const errFull = input.errorMessage.trim().slice(0, 360);

  const headline = input.isHealthy
    ? ctx.t('user.healthCheck', { name: input.sourceName })
    : input.triggerMode === 'auto'
      ? ctx.t('user.auto', { name: input.sourceName })
      : ctx.t('user.manual', { name: input.sourceName });
  const userMessage = !input.isHealthy && errShort
    ? `${headline}\n${ctx.t('user.lastError', { err: errShort })}`
    : headline;

  const conversationSystemPrompt = [
    `Associated data source for this conversation: "${input.sourceName}" (sourceId: ${input.sourceId}).`,
    'For all follow-up turns inspecting, testing, patching, or running this source, always target this sourceId.',
  ].join('\n');

  const turnInstruction = [
    input.isHealthy
      ? `Task: Verify health of source "${input.sourceName}" (sourceId: ${input.sourceId}; currently 0 consecutive failures). Do not rely on old errors; run a read-only sandbox check first.`
      : `Task: Diagnose and repair source "${input.sourceName}" (sourceId: ${input.sourceId}). Latest error: ${errFull}`,
    'First call read_skill({ "appId": "repair", "skillId": "self-healing-guide" }) and follow its fast paths, shared-adapter rules, and closing Repair Summary format strictly.',
    `Write all user-facing prose and the closing Repair Summary in the user's active locale (${ctx.locale}).`,
  ].join('\n');

  return { userMessage, conversationSystemPrompt, turnInstruction };
}

async function resolveAuthFailureState(
  ctx: AppContext,
  src: Record<string, Json>,
  latestErr: string,
): Promise<
  | { outcome: 'not_auth' }
  | { outcome: 'recovered'; fetchedCount: number; sampleItems: Json[] }
  | { outcome: 'expired'; siteKey: string | null; connId: string | null }
> {
  const authMode = String(src.auth_mode ?? 'anonymous');
  const allowAnon = src.allow_anonymous !== false;
  const needsAuth = Boolean(src.needs_auth);
  const authErrMatch = /source_auth_required|401|unauthoriz|未登录|会话.*失效/i.test(latestErr);
  if (authMode === 'anonymous' || (!needsAuth && !authErrMatch)) {
    return { outcome: 'not_auth' };
  }

  const siteKey = typeof src.auth_site_key === 'string' && src.auth_site_key ? src.auth_site_key : null;
  const pinnedConnId = typeof src.auth_connection_id === 'string' && src.auth_connection_id ? src.auth_connection_id : null;

  let candidateConnIds: string[] = [];
  if (pinnedConnId) {
    candidateConnIds = [pinnedConnId];
  } else if (siteKey) {
    const listed = (await list_connections(ctx, { siteKey }).catch(() => ({ items: [] }))) as {
      items?: Array<{ connection_id?: string; status?: string }>;
    };
    candidateConnIds = (listed.items ?? [])
      .map((c) => (typeof c.connection_id === 'string' ? c.connection_id : ''))
      .filter(Boolean);
  }

  let anyValid = false;
  let anyTransient = false;
  for (const cid of candidateConnIds.slice(0, 3)) {
    const ref = await refresh(ctx, { connectionId: cid }).catch(() => ({ refreshed: false, transient: false }));
    const ver = await verify(ctx, { connectionId: cid }).catch(() => ({ valid: false, transient: false }));
    if (ref.refreshed || ver.valid) {
      anyValid = true;
      break;
    }
    if (ver.transient) anyTransient = true;
  }

  if (anyValid) {
    const sourceId = String(src.source_id ?? '');
    const prv = await preview_candidate(ctx, { sourceId, sampleLimit: 3 });
    if (prv.ok && prv.validItemCount > 0) {
      await run_source(ctx, { sourceId, trigger: 'manual' }).catch(() => {});
      return {
        outcome: 'recovered',
        fetchedCount: prv.fetchedCount,
        sampleItems: prv.sampleItems as unknown as Json[],
      };
    }
    // Account is valid yet collector still fails -> let AI diagnose collector code
    return { outcome: 'not_auth' };
  }

  if (!allowAnon && !anyTransient && (candidateConnIds.length === 0 || needsAuth || authErrMatch)) {
    return { outcome: 'expired', siteKey, connId: pinnedConnId ?? candidateConnIds[0] ?? null };
  }
  return { outcome: 'not_auth' };
}

export async function executeHealSource(
  ctx: AppContext,
  input: {
    sourceId: string;
    triggerMode: 'auto' | 'manual';
    async?: boolean;
  },
): Promise<Record<string, Json>> {
  const sourceId = String(input.sourceId || '').trim();
  if (!sourceId) throw new Error('SOURCE_ID_REQUIRED');

  const inFlight = getInFlightMap();
  const runningMemConvId = inFlight.get(sourceId);
  if (runningMemConvId) {
    return {
      status: 'running',
      alreadyRunning: true,
      sourceId,
      conversationId: runningMemConvId,
      diagnosis: ctx.t('alreadyRunning.mem'),
      navigate: {
        route: 'app:agent:assistant',
        params: { channel: 'repair', conversationId: runningMemConvId },
      },
    };
  }

  // Zombie running ticket check: only block if the linked agent run is genuinely alive
  const runningTicket = await ctx.db.query(
    `SELECT ticket_id, conversation_id, source_name FROM repair_tickets
     WHERE source_id = $1 AND status = 'running'
     ORDER BY created_at DESC`,
    [sourceId],
    1,
  );
  if (runningTicket.rows.length > 0) {
    const tkId = String(runningTicket.rows[0].ticket_id);
    const existingConvId = typeof runningTicket.rows[0].conversation_id === 'string'
      ? runningTicket.rows[0].conversation_id
      : null;
    const prevName = String(runningTicket.rows[0].source_name || sourceId);
    let genuinelyAlive = false;
    if (existingConvId) {
      const activeRes = (await is_run_active(ctx, { conversationId: existingConvId }).catch(() => ({ active: false }))) as {
        active?: boolean;
      };
      genuinelyAlive = Boolean(activeRes?.active);
    }
    if (genuinelyAlive && existingConvId) {
      return {
        status: 'running',
        alreadyRunning: true,
        ticketId: tkId,
        sourceId,
        conversationId: existingConvId,
        diagnosis: ctx.t('alreadyRunning.ticket', { ticketId: tkId }),
        navigate: {
          route: 'app:agent:assistant',
          params: { channel: 'repair', conversationId: existingConvId },
        },
      };
    }
    // Recover zombie ticket & stuck title from a previous restart/crash
    await ctx.db.exec(
      `UPDATE repair_tickets SET status='unfixable', diagnosis=$2, updated_at=clock_timestamp() WHERE ticket_id=$1`,
      [tkId, ctx.t('diag.zombieRecovered')],
    ).catch(() => {});
    if (existingConvId) {
      await open_channel_thread(ctx, {
        conversationId: existingConvId,
        channel: 'repair',
        title: ctx.t('title.manual', { name: prevName }),
        markLive: false,
      }).catch(() => {});
    }
  }

  const src = (await sources_get(ctx, { sourceId })) as Record<string, Json>;
  const sourceName = String(src.name ?? sourceId);
  const adapterId = typeof src.adapter_id === 'string' && src.adapter_id ? src.adapter_id : null;
  const consecFail = Number(src.consecutive_failures ?? 0);
  const isHealthy = consecFail === 0 && !src.needs_auth && !src.last_error;

  const recentRuns = isHealthy ? { items: [] } : await runs_list(ctx, { sourceId, limit: 3 });
  const latestErr = isHealthy
    ? ''
    : String(src.last_error ?? '') ||
      String((recentRuns.items?.[0] as Record<string, unknown> | undefined)?.error_message ?? '') ||
      ctx.t('error.default');

  const ticketId = 'rep_' + randomUUID().replace(/-/g, '').slice(0, 14);
  const repairCtx = buildRepairContext(ctx, {
    sourceId,
    sourceName,
    errorMessage: latestErr,
    isHealthy,
    triggerMode: input.triggerMode,
  });

  const opened = await open_channel_thread(ctx, {
    channel: 'repair',
    title: ctx.t('title.running', { name: sourceName }),
    triggerSummary: repairCtx.userMessage,
    systemPrompt: repairCtx.conversationSystemPrompt,
    markLive: true,
  });
  const conversationId = opened.conversationId;
  inFlight.set(sourceId, conversationId);

  await ctx.db.exec(
    `INSERT INTO repair_tickets(
       ticket_id, source_id, source_name, adapter_id, trigger_mode, status, failure_error, conversation_id
     ) VALUES ($1,$2,$3,$4,$5,'running',$6,$7)`,
    [ticketId, sourceId, sourceName, adapterId, input.triggerMode, latestErr.slice(0, 1000), conversationId],
  );

  const runBody = async (): Promise<Record<string, Json>> => {
    try {
      const preAdapterDetail = adapterId
        ? ((await adapters_get(ctx, { adapterId }).catch(() => null)) as Record<string, Json> | null)
        : null;

      // Zero-Token Guard (consistent for both pinned & pool auth modes)
      const authState = await resolveAuthFailureState(ctx, src, latestErr);
      if (authState.outcome === 'recovered') {
        const diag = ctx.t('auth.refreshDiag', { name: sourceName, count: authState.fetchedCount });
        const out: Record<string, Json> = {
          ticketId,
          sourceId,
          sourceName,
          status: 'healed',
          strategyUsed: 'auth_refresh',
          diagnosis: diag,
          steps: [{ stepId: 'auth', title: ctx.t('auth.refreshStep'), status: 'ok', detail: diag }],
          appliedChanges: [],
          sampleItems: authState.sampleItems,
          conversationId,
          nextActions: [],
        };
        await ctx.db.exec(
          `UPDATE repair_tickets
           SET status='healed', strategy_used='auth_refresh', diagnosis=$2,
               steps_json=$3::jsonb, samples_json=$4::jsonb, updated_at=clock_timestamp()
           WHERE ticket_id=$1`,
          [ticketId, diag, JSON.stringify(out.steps), JSON.stringify(out.sampleItems)],
        );
        const healedTitle = ctx.t('title.healed', { name: sourceName });
        await open_channel_thread(ctx, { conversationId, channel: 'repair', title: healedTitle, markLive: false }).catch(() => {});
        await append_channel_result(ctx, {
          conversationId,
          channel: 'repair',
          title: healedTitle,
          summaryMarkdown: ctx.t('auth.refreshSummary', { count: authState.fetchedCount }),
          actionId: 'repair.heal_source',
          actionInput: { sourceId },
          actionOutput: out,
        }).catch(() => {});
        return out;
      }

      if (authState.outcome === 'expired') {
        const diag = ctx.t('auth.expiredDiag', { name: sourceName, site: authState.siteKey || sourceName });
        const out: Record<string, Json> = {
          ticketId,
          sourceId,
          sourceName,
          status: 'needs_reauth',
          strategyUsed: 'none',
          diagnosis: diag,
          steps: [{ stepId: 'auth', title: ctx.t('auth.expiredStep'), status: 'warn', detail: ctx.t('auth.expiredDetail') }],
          appliedChanges: [],
          sampleItems: [],
          conversationId,
          nextActions: [{ actionId: 'accounts.connect_modal', siteKey: authState.siteKey, connectionId: authState.connId }],
        };
        await ctx.db.exec(
          `UPDATE repair_tickets
           SET status='needs_reauth', strategy_used='none', diagnosis=$2,
               steps_json=$3::jsonb, updated_at=clock_timestamp()
           WHERE ticket_id=$1`,
          [ticketId, diag, JSON.stringify(out.steps)],
        );
        const reauthTitle = ctx.t('title.reauth', { name: sourceName });
        await open_channel_thread(ctx, { conversationId, channel: 'repair', title: reauthTitle, markLive: false }).catch(() => {});
        await append_channel_result(ctx, {
          conversationId,
          channel: 'repair',
          title: reauthTitle,
          summaryMarkdown: ctx.t('auth.expiredSummary', { diag }),
          actionId: 'repair.heal_source',
          actionInput: { sourceId },
          actionOutput: out,
        }).catch(() => {});
        return out;
      }

      // Unified multi-round AI agent loop
      const chatRes = await chat_send(ctx, {
        conversationId,
        channel: 'repair',
        message: repairCtx.userMessage,
        systemInstruction: repairCtx.turnInstruction,
        skipUserMessage: true,
        maxRounds: input.triggerMode === 'auto' ? 14 : 16,
      });

      const postSrc = (await sources_get(ctx, { sourceId })) as Record<string, Json>;
      const appliedChanges = summarizeChanges(src, postSrc);
      let strategyUsed = appliedChanges.length > 0 ? 'source_patch' : 'none';
      let postRevision: number | null = appliedChanges.length > 0 ? Number(postSrc.revision ?? 0) || null : null;

      if (adapterId && preAdapterDetail) {
        const postAdapter = (await adapters_get(ctx, { adapterId }).catch(() => null)) as Record<string, Json> | null;
        if (postAdapter && String(postAdapter.code ?? '') !== String(preAdapterDetail.code ?? '')) {
          appliedChanges.push({
            field: `adapter:${adapterId}`,
            before: `${String(preAdapterDetail.code ?? '').split('\n').length} lines`,
            after: `${String(postAdapter.code ?? '').split('\n').length} lines`,
          });
          strategyUsed = 'adapter_patch';
          postRevision = Number(postAdapter.revision ?? 0) || postRevision;
        }
      }

      const postConsecFail = Number(postSrc.consecutive_failures ?? 0);
      const postNeedsAuth = Boolean(postSrc.needs_auth);
      const finalStatus: 'healed' | 'needs_reauth' | 'unfixable' = postNeedsAuth
        ? 'needs_reauth'
        : postConsecFail === 0
          ? 'healed'
          : 'unfixable';

      const diagnosis =
        String(chatRes.content || '').trim().slice(0, 1600) ||
        (finalStatus === 'healed' ? ctx.t('diag.healedFallback') : ctx.t('diag.unfixableFallback'));
      const traceSteps = (Array.isArray(chatRes.toolTrace) ? chatRes.toolTrace : []).map((tr, idx) => ({
        stepId: `tool_${idx + 1}`,
        title: String((tr as Record<string, unknown>).label || (tr as Record<string, unknown>).name || 'tool'),
        status: (tr as Record<string, unknown>).ok === false ? 'warn' : 'ok',
        detail: String((tr as Record<string, unknown>).summary || ''),
      }));

      await ctx.db.exec(
        `UPDATE repair_tickets
         SET status = $2,
             strategy_used = $3,
             diagnosis = $4,
             steps_json = $5::jsonb,
             changes_json = $6::jsonb,
             post_revision = $7,
             updated_at = clock_timestamp()
         WHERE ticket_id = $1`,
        [ticketId, finalStatus, strategyUsed, diagnosis, JSON.stringify(traceSteps), JSON.stringify(appliedChanges), postRevision],
      );

      const finalTitle =
        finalStatus === 'healed'
          ? ctx.t('title.healed', { name: sourceName })
          : finalStatus === 'needs_reauth'
            ? ctx.t('title.reauth', { name: sourceName })
            : ctx.t('title.manual', { name: sourceName });

      const siteKey = typeof postSrc.auth_site_key === 'string' && postSrc.auth_site_key ? postSrc.auth_site_key : null;
      const connId = typeof postSrc.auth_connection_id === 'string' && postSrc.auth_connection_id ? postSrc.auth_connection_id : null;

      const output: Record<string, Json> = {
        ticketId,
        sourceId,
        sourceName,
        status: finalStatus,
        strategyUsed,
        diagnosis,
        steps: traceSteps as unknown as Json[],
        appliedChanges: appliedChanges as unknown as Json[],
        sampleItems: [],
        postRevision,
        conversationId,
        nextActions:
          finalStatus === 'needs_reauth'
            ? [{ actionId: 'accounts.connect_modal', siteKey, connectionId: connId }]
            : [],
      };

      await open_channel_thread(ctx, { conversationId, channel: 'repair', title: finalTitle, markLive: false }).catch(() => {});

      if (finalStatus === 'needs_reauth') {
        await append_channel_result(ctx, {
          conversationId,
          channel: 'repair',
          title: finalTitle,
          summaryMarkdown: ctx.t('reauth.cardSummary', { name: sourceName }),
          actionId: 'repair.heal_source',
          actionInput: { sourceId },
          actionOutput: output,
        }).catch(() => {});
      }

      return output;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.db.exec(
        `UPDATE repair_tickets SET status='unfixable', diagnosis=$2, updated_at=clock_timestamp() WHERE ticket_id=$1`,
        [ticketId, ctx.t('diag.interrupted', { msg: msg.slice(0, 600) })],
      ).catch(() => {});
      await open_channel_thread(ctx, {
        conversationId,
        channel: 'repair',
        title: ctx.t('title.manual', { name: sourceName }),
        markLive: false,
      }).catch(() => {});
      throw err;
    } finally {
      getInFlightMap().delete(sourceId);
    }
  };

  if (input.async) {
    void runBody().catch((err) => {
      console.error(`[repair] async heal_source(${sourceId}) failed:`, err);
    });
    return {
      ticketId,
      sourceId,
      sourceName,
      status: 'running',
      conversationId,
      navigate: {
        route: 'app:agent:assistant',
        params: { channel: 'repair', conversationId },
      },
    };
  }

  return await runBody();
}

export async function heal_source(
  ctx: AppContext,
  input: { sourceId: string; async?: boolean },
) {
  return executeHealSource(ctx, {
    sourceId: input.sourceId,
    triggerMode: 'manual',
    async: Boolean(input.async),
  });
}

export async function scan_and_heal(ctx: AppContext, input: { limit?: number } = {}) {
  const limit = Math.min(20, Math.max(1, Number(input.limit ?? 5)));
  const [failingRes, authRes] = await Promise.all([
    sources_list(ctx, { status: 'failing', limit }),
    sources_list(ctx, { status: 'needs_auth', limit }),
  ]);
  const targetMap = new Map<string, Record<string, Json>>();
  for (const item of [...((failingRes.items ?? []) as Array<Record<string, Json>>), ...((authRes.items ?? []) as Array<Record<string, Json>>)]) {
    if (item.enabled !== false && targetMap.size < limit) {
      targetMap.set(String(item.source_id), item);
    }
  }

  const results: Array<Record<string, Json>> = [];
  for (const [sid] of targetMap.entries()) {
    results.push(await executeHealSource(ctx, { sourceId: sid, triggerMode: 'manual' }));
  }

  return {
    scannedAbnormalCount: targetMap.size,
    healedCount: results.filter((r) => r.status === 'healed').length,
    needsReauthCount: results.filter((r) => r.status === 'needs_reauth').length,
    unfixableCount: results.filter((r) => r.status === 'unfixable').length,
    results,
  };
}

export async function tickets_list(
  ctx: AppContext,
  input: { sourceId?: string; status?: string; limit?: number } = {},
) {
  const conds: string[] = [];
  const params: Json[] = [];
  if (input.sourceId?.trim()) {
    params.push(input.sourceId.trim());
    conds.push(`source_id = $${params.length}`);
  }
  if (input.status?.trim()) {
    params.push(input.status.trim());
    conds.push(`status = $${params.length}`);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const limit = Math.min(100, Math.max(1, Number(input.limit ?? 20)));
  const res = await ctx.db.query(
    `SELECT ticket_id, source_id, source_name, adapter_id, trigger_mode, status, strategy_used,
            diagnosis, post_revision, conversation_id, created_at, updated_at
     FROM repair_tickets
     ${where}
     ORDER BY created_at DESC`,
    params,
    limit,
  );
  return { items: res.rows };
}

export async function ticket_get(ctx: AppContext, input: { ticketId: string }) {
  const res = await ctx.db.query('SELECT * FROM repair_tickets WHERE ticket_id = $1', [input.ticketId], 1);
  if (!res.rows[0]) throw new Error(ctx.t('error.ticketNotFound', { ticketId: input.ticketId }));
  return res.rows[0];
}

function buildSingleTicketCard(ctx: AppContext, out: Record<string, unknown>) {
  const status = String(out.status || '');
  const sourceName = String(out.sourceName || out.source_name || out.sourceId || '');
  const ticketId = String(out.ticketId || out.ticket_id || '');
  const stratKey = String(out.strategyUsed || out.strategy_used || 'none');
  const stratLabel = ctx.t(`strategy.${stratKey}`) !== `strategy.${stratKey}`
    ? ctx.t(`strategy.${stratKey}`)
    : ctx.t('strategy.none');
  const tone = status === 'healed' ? 'ok' : status === 'needs_reauth' ? 'warn' : 'error';
  const label =
    status === 'healed'
      ? ctx.t('card.status.healed', { strategy: stratLabel })
      : status === 'needs_reauth'
        ? ctx.t('card.status.reauth')
        : ctx.t('card.status.manual');

  const rawSamples = (Array.isArray(out.sampleItems) ? out.sampleItems : (Array.isArray(out.samples_json) ? out.samples_json : [])) as Array<Record<string, unknown>>;
  const actions: Array<Record<string, unknown>> = [];
  const changes = Array.isArray(out.appliedChanges) ? out.appliedChanges : (Array.isArray(out.changes_json) ? out.changes_json : []);

  if (status === 'needs_reauth') {
    const nextActs = Array.isArray(out.nextActions) ? (out.nextActions as Array<Record<string, unknown>>) : [];
    const authHint = nextActs[0] || {};
    actions.push({
      tone: 'primary',
      label: ctx.t('auth.reloginBtn'),
      modal: {
        appId: 'accounts',
        entry: 'ui/connect.html',
        params: {
          ...(authHint.siteKey ? { siteKey: authHint.siteKey } : {}),
          ...(authHint.connectionId ? { connectionId: authHint.connectionId } : {}),
        },
      },
    });
    if (out.sourceId) {
      actions.push({
        tone: 'default',
        label: ctx.t('auth.retryBtn'),
        action: 'ingest.run_source',
        input: { sourceId: out.sourceId },
      });
    }
  }

  return {
    title: ctx.t('card.title', { name: sourceName }),
    subtitle: ticketId ? ctx.t('card.subtitle', { ticketId }) : '',
    status: { tone, label },
    summaryMarkdown: String(out.diagnosis || ''),
    steps: Array.isArray(out.steps) ? out.steps : (Array.isArray(out.steps_json) ? out.steps_json : []),
    changes,
    items: rawSamples.slice(0, 4).map((s) => ({
      title: String(s.title || s.externalId || 'item'),
      url: typeof s.url === 'string' ? s.url : null,
      meta: [s.author, s.publishedAt].filter(Boolean).join(' · '),
      excerpt: typeof s.contentExcerpt === 'string' ? s.contentExcerpt : (typeof s.summary === 'string' ? s.summary : ''),
    })),
    actions,
  };
}

export async function render_tool_ui(
  ctx: AppContext,
  input: { actionId: string; input?: Record<string, Json>; output: Record<string, Json> },
) {
  const act = input.actionId;
  const out = input.output as Record<string, unknown>;
  if (!out || typeof out !== 'object') return null;

  if (act === 'repair.heal_source' || act === 'repair.ticket_get') {
    return buildSingleTicketCard(ctx, out);
  }
  if (act === 'repair.scan_and_heal') {
    const results = Array.isArray(out.results) ? (out.results as Array<Record<string, unknown>>) : [];
    if (!results.length) {
      return {
        title: ctx.t('card.scanTitle'),
        status: { tone: 'ok', label: ctx.t('card.scanOk') },
        summaryMarkdown: ctx.t('card.scanEmpty'),
      };
    }
    return results.map((r) => buildSingleTicketCard(ctx, r));
  }
  return null;
}

export async function ingest_source_actions(
  ctx: AppContext,
  input: { sourceId?: string } = {},
) {
  const sourceId = String(input.sourceId || '').trim();
  if (!sourceId) return { actions: [] };
  return {
    actions: [
      {
        id: 'repair_ai_fix',
        label: ctx.t('action.headerLabel'),
        pendingLabel: ctx.t('action.headerPending'),
        tone: 'warn',
        action: 'repair.heal_source',
        input: { sourceId, async: true },
      },
    ],
  };
}

export async function ingest_source_settings(
  ctx: AppContext,
  input: { sourceId?: string } = {},
) {
  const sourceId = String(input.sourceId || '').trim();
  if (!sourceId) return { sectionTitle: ctx.t('settings.sectionTitle'), rows: [] };
  const [cfgRes, tkRes] = await Promise.all([
    ctx.db.query('SELECT auto_enabled, failure_threshold FROM repair_config WHERE config_id=$1', ['default'], 1),
    ctx.db.query(
      'SELECT status, diagnosis, created_at FROM repair_tickets WHERE source_id=$1 ORDER BY created_at DESC',
      [sourceId],
      1,
    ),
  ]);
  const cfg = cfgRes.rows[0] ?? { auto_enabled: true, failure_threshold: 3 };
  const autoEnabled = cfg.auto_enabled !== false;
  const threshold = Number(cfg.failure_threshold ?? 3);
  const latest = tkRes.rows[0] ?? null;
  const statusMap: Record<string, { label: string; tone: 'default' | 'ok' | 'warn' | 'danger' }> = {
    healed: { label: ctx.t('settings.badge.healed'), tone: 'ok' },
    running: { label: ctx.t('settings.badge.running'), tone: 'warn' },
    needs_reauth: { label: ctx.t('settings.badge.reauth'), tone: 'warn' },
    unfixable: { label: ctx.t('settings.badge.unfixable'), tone: 'danger' },
  };
  const stInfo = latest ? (statusMap[String(latest.status)] ?? { label: String(latest.status), tone: 'default' as const }) : null;

  return {
    sectionTitle: ctx.t('settings.sectionTitle'),
    slot: 'reliability',
    order: 20,
    sectionLink: { label: ctx.t('settings.globalLink'), route: 'settings', params: { tab: 'ingest' } },
    rows: [
      {
        id: 'repair_auto_status',
        kind: 'info',
        label: ctx.t('settings.statusLabel'),
        description: autoEnabled
          ? ctx.t('settings.statusDescOn', { threshold })
          : ctx.t('settings.statusDescOff'),
        badge: stInfo ? stInfo.label : (autoEnabled ? ctx.t('settings.badge.enabled') : ctx.t('settings.badge.disabled')),
        tone: stInfo ? stInfo.tone : (autoEnabled ? 'ok' : 'default'),
      },
      {
        id: 'repair_heal_now',
        kind: 'action',
        label: ctx.t('settings.healNowLabel'),
        description: ctx.t('settings.healNowDesc'),
        buttonLabel: ctx.t('settings.healNowBtn'),
        pendingLabel: ctx.t('settings.healNowPending'),
        action: 'repair.heal_source',
        input: { sourceId, async: true },
      },
    ],
  };
}

export async function settings_schema(ctx: AppContext) {
  const c = await loadRepairConfig(ctx);
  return {
    sections: [
      {
        id: 'repair_auto_policy',
        sectionTitle: ctx.t('policy.title'),
        sectionDescription: ctx.t('policy.desc'),
        order: 40,
        saveAction: 'repair.config_save',
        rows: [
          {
            id: 'autoEnabled',
            kind: 'toggle',
            label: ctx.t('policy.autoEnabled'),
            description: ctx.t('policy.autoEnabledDesc'),
            value: c.autoEnabled !== false,
          },
          {
            id: 'failureThreshold',
            kind: 'number',
            label: ctx.t('policy.threshold'),
            description: ctx.t('policy.thresholdDesc'),
            value: c.failureThreshold,
            min: 1,
            max: 20,
            unit: ctx.t('policy.unit.times'),
            visibleWhen: { field: 'autoEnabled', equals: true },
          },
          {
            id: 'dailyMaxAttempts',
            kind: 'number',
            label: ctx.t('policy.dailyMax'),
            description: ctx.t('policy.dailyMaxDesc'),
            value: c.dailyMaxAttempts,
            min: 1,
            max: 10,
            unit: ctx.t('policy.unit.times'),
            advanced: true,
            visibleWhen: { field: 'autoEnabled', equals: true },
          },
          {
            id: 'cooldownMinutes',
            kind: 'number',
            label: ctx.t('policy.cooldown'),
            description: ctx.t('policy.cooldownDesc'),
            value: c.cooldownMinutes,
            min: 10,
            max: 1440,
            unit: ctx.t('policy.unit.minutes'),
            advanced: true,
            visibleWhen: { field: 'autoEnabled', equals: true },
          },
        ],
      },
    ],
  };
}
