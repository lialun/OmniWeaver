import { randomUUID } from 'node:crypto';
import type { Json, AppContext } from '@omniweaver/sdk';
import { get_connection_summary, get_site } from '@omniweaver/apps/accounts';
import { list_providers as listBrowserProviders } from '@omniweaver/apps/browser';
import {
  isBrowserProvider,
  type CollectedItemInput,
  type ContentKind,
} from '@omniweaver/apps/ingest_sdk';
import {
  adapters_get,
  adapters_list,
  adapters_save as saveAdapterImpl,
  item_detail_html,
  loadAdapterEntry,
  loadSourceDescriptor,
} from './adapters.ts';
import {
  applyDiurnalShaping,
  defaultInitialIntervalSeconds,
  estimateCycleFromTimestamps,
  formatDuration,
  loadSourceHistoryTimestamps,
  resolveEffectiveBounds,
  roundCleanSeconds,
} from './adaptive.ts';
import { enrichSourceRowWithAuth, loadAccountsTopologySnapshot } from './auth.ts';
import { ensureIngestHostHooks } from './host_hooks.ts';
import { preview_candidate } from './preview.ts';
import { ensurePushToken, pushSecretKey, push_test, push_token_info } from './push_webhook.ts';
import { items_list, items_lookup, runs_list } from './reader.ts';
import { retention_preview, retention_run } from './retention.ts';
import { enrich_item, enrich_pending, run_source } from './runner.ts';
import {
  getSchedulerStatus,
  loadSchedulerConfig,
  resetAccountCooldown,
  resetGroupCooldown,
  saveSchedulerConfig,
  type AuthMode,
  type SchedulerConfig,
} from './scheduler.ts';
import {
  adapterSupportsEnrich,
  codeSupportsEnrich,
  getStreamStatus,
  ingestStreamItems,
  isKnownStreamSource,
  isSourceStreamCapable,
  listAllStreamStatuses,
  reconcileStreams,
  restartStreamsByAdapter,
} from './stream.ts';

export { adapters_get, adapters_list, item_detail_html };
export { enrich_item, enrich_pending, run_source };
export { items_list, items_lookup, runs_list };
export { preview_candidate, push_test, push_token_info, retention_preview, retention_run };

export async function run_summary(ctx: AppContext) {
  const sRes = await ctx.db.query(
    `SELECT count(*)::int AS total_sources,
            count(*) FILTER (WHERE s.enabled)::int AS enabled_sources,
            count(*) FILTER (WHERE COALESCE(st.consecutive_failures, 0) > 0)::int AS failing_sources,
            count(*) FILTER (WHERE s.content_kind='document')::int AS doc_sources,
            count(*) FILTER (WHERE s.content_kind='message')::int AS msg_sources,
            count(*) FILTER (WHERE s.content_kind='record')::int AS rec_sources
     FROM ingest_sources s
     LEFT JOIN ingest_source_states st ON st.source_id = s.source_id`,
    [],
    1,
  );
  const iRes = await ctx.db.query(
    `SELECT count(*) FILTER (WHERE enrich_status = 'ready')::int AS total_items,
            count(*) FILTER (WHERE enrich_status = 'listed')::int AS pending_enrich_items,
            count(*) FILTER (WHERE enrich_status = 'failed')::int AS failed_enrich_items
     FROM ingest_items WHERE deleted_at IS NULL`,
    [],
    1,
  );
  const rRes = await ctx.db.query(
    `SELECT count(*)::int AS recent_runs,
            count(*) FILTER (WHERE status='succeeded')::int AS ok_runs,
            count(*) FILTER (WHERE status='failed')::int AS failed_runs
     FROM ingest_runs
     WHERE started_at >= now() - interval '7 days'`,
    [],
    1,
  );
  const [authRows, accSnap] = await Promise.all([
    ctx.db.query(
      `SELECT s.source_id, s.allow_anonymous, s.auth_mode, s.auth_site_key, s.auth_connection_id,
              st.last_run_at, st.last_status, st.last_error, st.last_error_kind
       FROM ingest_sources s
       LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
       WHERE s.allow_anonymous = false OR s.auth_mode <> 'anonymous'`,
      [],
      500,
    ),
    loadAccountsTopologySnapshot(ctx),
  ]);
  const needsAuthCount = authRows.rows.filter((r) => Boolean(enrichSourceRowWithAuth(r, accSnap).needs_auth)).length;
  return {
    ...(sRes.rows[0] ?? {}),
    ...(iRes.rows[0] ?? {}),
    ...(rRes.rows[0] ?? {}),
    needs_auth_sources: needsAuthCount,
  };
}

export async function groups_list(ctx: AppContext) {
  const res = await ctx.db.query(
    `SELECT COALESCE(schedule_group, '(未分组)') AS schedule_group, count(*)::int AS count
     FROM ingest_sources
     GROUP BY 1
     ORDER BY count DESC, schedule_group ASC`,
    [],
    100,
  );
  return { items: res.rows };
}

export async function sources_list(
  ctx: AppContext,
  input: {
    query?: string;
    type?: string;
    contentKind?: string;
    scheduleGroup?: string;
    status?: string;
    offset?: number;
    limit?: number;
  },
) {
  const conds: string[] = [];
  const params: Json[] = [];
  const push = (val: Json) => {
    params.push(val);
    return `$${params.length}`;
  };

  if (input.query?.trim()) {
    const p = push(`%${input.query.trim().toLowerCase()}%`);
    conds.push(`(lower(s.name) LIKE ${p} OR lower(s.url) LIKE ${p} OR lower(coalesce(s.schedule_group,'')) LIKE ${p})`);
  }
  if (input.type) conds.push(`s.type = ${push(input.type)}`);
  if (input.contentKind) conds.push(`s.content_kind = ${push(input.contentKind)}`);
  if (input.scheduleGroup) conds.push(`s.schedule_group = ${push(input.scheduleGroup)}`);
  if (input.status === 'enabled') conds.push('s.enabled = true');
  else if (input.status === 'paused') conds.push('s.enabled = false');
  else if (input.status === 'failing') conds.push('COALESCE(st.consecutive_failures, 0) > 0');

  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const [rawRes, accSnap] = await Promise.all([
    ctx.db.query(
      `SELECT s.source_id, s.name, s.description, s.type, s.content_kind, s.adapter_id,
              s.url, s.enabled, s.interval_seconds, s.adaptive_interval,
              COALESCE(st.empty_streak, 0) AS empty_streak,
              st.adaptive_reason,
              s.schedule_group, s.use_proxy,
              s.browser_provider, s.allow_anonymous, s.auth_mode,
              s.auth_site_key, s.auth_connection_id,
              COALESCE(st.consecutive_failures, 0) AS consecutive_failures,
              st.last_run_at, st.last_status, st.last_error, st.last_error_kind, s.updated_at,
              (SELECT count(*)::int FROM ingest_items i WHERE i.source_id = s.source_id AND i.deleted_at IS NULL AND i.enrich_status = 'ready') AS item_count,
              (SELECT count(*)::int FROM ingest_items i WHERE i.source_id = s.source_id AND i.deleted_at IS NULL AND i.enrich_status = 'listed') AS listed_count,
              (SELECT count(*)::int FROM ingest_items i WHERE i.source_id = s.source_id AND i.deleted_at IS NULL AND i.enrich_status = 'failed') AS failed_count
       FROM ingest_sources s
       LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
       ${where}
       ORDER BY s.enabled DESC, item_count DESC, s.name ASC`,
      params,
      500,
    ),
    loadAccountsTopologySnapshot(ctx),
  ]);

  let allEnriched: Array<Record<string, Json>> = rawRes.rows.map((r) => {
    const withAuth = enrichSourceRowWithAuth(r, accSnap);
    const sidStr = String(r.source_id);
    const streamState = getStreamStatus(sidStr);
    const isStream = Boolean(streamState) || isKnownStreamSource(sidStr);
    return {
      ...withAuth,
      delivery_mode: String(r.type) === 'push' ? 'push' : (isStream ? 'stream' : 'poll'),
      stream_state: (streamState as unknown as Json) ?? null,
    };
  });

  if (input.status === 'needs_auth') {
    allEnriched = allEnriched.filter((item) => Boolean(item.needs_auth));
  }

  const total = allEnriched.length;
  const limit = Math.max(1, Math.min(200, Number(input.limit ?? 50)));
  const offset = Math.max(0, Number(input.offset ?? 0));
  return {
    total,
    offset,
    limit,
    items: allEnriched.slice(offset, offset + limit),
  };
}

export async function sources_get(ctx: AppContext, input: { sourceId: string }) {
  const [res, cnt, accSnap] = await Promise.all([
    ctx.db.query(
      `SELECT s.*,
              COALESCE(st.cursor_json, '{}'::jsonb) AS cursor_json,
              COALESCE(st.next_run_at, now()) AS next_run_at,
              st.last_run_at, st.last_status, st.last_error, st.last_error_kind,
              COALESCE(st.consecutive_failures, 0) AS consecutive_failures,
              COALESCE(st.empty_streak, 0) AS empty_streak,
              st.adaptive_reason
       FROM ingest_sources s
       LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
       WHERE s.source_id=$1`,
      [input.sourceId],
      1,
    ),
    ctx.db.query(
      `SELECT count(*) FILTER (WHERE enrich_status = 'ready')::int AS item_count,
              count(*) FILTER (WHERE enrich_status = 'listed')::int AS listed_count,
              count(*) FILTER (WHERE enrich_status = 'failed')::int AS failed_count
       FROM ingest_items WHERE source_id=$1 AND deleted_at IS NULL`,
      [input.sourceId],
      1,
    ),
    loadAccountsTopologySnapshot(ctx),
  ]);
  if (!res.rows[0]) throw new Error(`数据源不存在: ${input.sourceId}`);
  const row = enrichSourceRowWithAuth(res.rows[0], accSnap);
  const code = String(row.code ?? '');
  const supportsEnrich = code.trim()
    ? codeSupportsEnrich(code)
    : await adapterSupportsEnrich(ctx, typeof row.adapter_id === 'string' ? row.adapter_id : null);
  const [streamCapable, descriptor, browserMeta, schedCfg] = await Promise.all([
    isSourceStreamCapable(ctx, row),
    loadSourceDescriptor(ctx, row),
    listBrowserProviders(ctx).catch(() => ({ providers: [] })),
    loadSchedulerConfig(ctx),
  ]);
  const hasSourceRetention = row.retention_days !== null && row.retention_days !== undefined;
  const effectiveRetentionDays = hasSourceRetention
    ? Math.max(0, Math.trunc(Number(row.retention_days)))
    : schedCfg.defaultRetentionDays;
  const cursorObj = (row.cursor_json && typeof row.cursor_json === 'object' && !Array.isArray(row.cursor_json))
    ? (row.cursor_json as Record<string, Json>)
    : {};
  const hasListCheckpoint = Boolean(
    cursorObj._listCheckpoint &&
    typeof cursorObj._listCheckpoint === 'object' &&
    !Array.isArray(cursorObj._listCheckpoint) &&
    Object.keys(cursorObj._listCheckpoint as Record<string, unknown>).length > 0,
  );
  const siteKeyStr = typeof row.auth_site_key === 'string' ? row.auth_site_key : '';
  const siteConnections = siteKeyStr
    ? [...accSnap.connById.values()]
        .filter((c) => String(c.site_key || '') === siteKeyStr)
        .map((c) => ({
          connection_id: c.connection_id,
          site_key: c.site_key,
          identity_label: c.identity_label ?? null,
          remark: c.remark ?? null,
          status: c.status ?? null,
        }))
    : [];
  return {
    ...row,
    item_count: Number(cnt.rows[0]?.item_count ?? 0),
    listed_count: Number(cnt.rows[0]?.listed_count ?? 0),
    failed_count: Number(cnt.rows[0]?.failed_count ?? 0),
    supportsEnrich,
    effective_retention_days: effectiveRetentionDays,
    retention_scope: hasSourceRetention ? 'source' : 'global',
    has_list_checkpoint: hasListCheckpoint,
    delivery_mode: String(row.type) === 'push' ? 'push' : (streamCapable ? 'stream' : 'poll'),
    stream_state: getStreamStatus(input.sourceId),
    capabilities: {
      browser: descriptor.capabilities?.browser ?? 'none',
      pagination: descriptor.capabilities?.pagination ?? 'none',
      hasEnrich: supportsEnrich,
    } as unknown as Json,
    settingsSchema: (descriptor.settingsSchema ?? []) as unknown as Json,
    site_connections: siteConnections as unknown as Json,
    browser_providers: (browserMeta?.providers ?? []) as unknown as Json,
    browser_settings_link: ((browserMeta as { settingsLink?: Json } | null)?.settingsLink ?? null) as Json,
  };
}

export async function sources_save(
  ctx: AppContext,
  input: {
    sourceId?: string;
    name?: string;
    description?: string;
    type?: string;
    contentKind?: ContentKind;
    adapterId?: string | null;
    url?: string;
    config?: Record<string, Json>;
    settingsPatch?: Record<string, Json>;
    adaptiveMinSeconds?: number | null;
    adaptiveMaxSeconds?: number | null;
    enabled?: boolean;
    intervalSeconds?: number;
    adaptiveInterval?: boolean;
    scheduleGroup?: string | null;
    useProxy?: boolean;
    browserProvider?: string | null;
    allowAnonymous?: boolean;
    authMode?: AuthMode;
    authSiteKey?: string | null;
    authConnectionId?: string | null;
    retentionDays?: number | null;
    code?: string | null;
  },
) {
  if (input.code && input.code.trim()) {
    const checked = await ctx.runtime.check(input.code);
    if (!checked.ok) {
      throw new Error('数据源采集代码类型检查失败:\n' + checked.diagnostics.join('\n'));
    }
  }

  const rawAdapterId = input.adapterId !== undefined ? (input.adapterId?.trim() || null) : undefined;
  if (rawAdapterId) {
    const adpChk = await loadAdapterEntry(ctx, rawAdapterId, true);
    if (!adpChk) {
      throw new Error(`ADAPTER_NOT_FOUND: 绑定的采集协议适配器不存在: ${rawAdapterId}（请先通过 ingest.adapters_save 创建或检查 adapterId）`);
    }
  }
  const rawBrowser = input.browserProvider?.trim() || null;
  if (rawBrowser !== null && !isBrowserProvider(rawBrowser)) {
    throw new Error(`BROWSER_PROVIDER_INVALID: browserProvider 仅允许 "obscura" | "chrome" | "cdp" 或留空（不使用浏览器），收到 "${rawBrowser}"。`);
  }

  let existingRow: Record<string, Json> | null = null;
  if (input.sourceId?.trim()) {
    const ex = await ctx.db.query('SELECT * FROM ingest_sources WHERE source_id=$1', [input.sourceId.trim()], 1);
    existingRow = (ex.rows[0] as Record<string, Json>) ?? null;
  }

  const allowAnonymous = input.allowAnonymous !== undefined
    ? Boolean(input.allowAnonymous)
    : (existingRow ? existingRow.allow_anonymous !== false : true);

  const authMode: AuthMode = input.authMode
    ? input.authMode
    : (existingRow && (existingRow.auth_mode === 'pool' || existingRow.auth_mode === 'pinned' || existingRow.auth_mode === 'anonymous')
        ? (existingRow.auth_mode as AuthMode)
        : 'anonymous');

  if (!['anonymous', 'pool', 'pinned'].includes(authMode)) {
    throw new Error(`SOURCE_AUTH_CONFIG_INVALID: 无效的 authMode "${String(authMode)}"，仅允许 "anonymous" | "pool" | "pinned"。`);
  }
  if (!allowAnonymous && authMode === 'anonymous') {
    throw new Error('SOURCE_AUTH_CONFIG_INVALID: 该数据源不支持匿名采集（allowAnonymous=false），账号绑定策略必须选择「站点账号池 (pool)」或「固定单账号 (pinned)」。');
  }

  let finalAuthSiteKey: string | null = (existingRow?.auth_site_key as string | null) ?? null;
  let finalAuthConnId: string | null = null;

  if (authMode === 'pool') {
    const sk = (input.authSiteKey !== undefined ? input.authSiteKey : (existingRow?.auth_site_key as string | null))?.trim() || '';
    if (!sk) {
      throw new Error('SOURCE_AUTH_CONFIG_INVALID: 站点账号池模式（authMode="pool"）必须指定目标站点（authSiteKey）。');
    }
    const sChk = await get_site(ctx, { siteKey: sk }).catch(() => null);
    if (!sChk) {
      throw new Error(`SOURCE_AUTH_CONFIG_INVALID: 目标站点不存在: ${sk}`);
    }
    finalAuthSiteKey = sk;
    finalAuthConnId = null;
  } else if (authMode === 'pinned') {
    const cid = (input.authConnectionId !== undefined ? input.authConnectionId : (existingRow?.auth_connection_id as string | null))?.trim() || '';
    if (!cid) {
      throw new Error('SOURCE_AUTH_CONFIG_INVALID: 固定单账号模式（authMode="pinned"）必须指定绑定的账号连接（authConnectionId）。');
    }
    const cChk = await get_connection_summary(ctx, { connectionId: cid });
    if (!cChk.item) {
      throw new Error(`SOURCE_AUTH_CONFIG_INVALID: 绑定的账号连接不存在: ${cid}`);
    }
    finalAuthConnId = cid;
    finalAuthSiteKey = String(cChk.item.site_key);
  }

  const schedCfg = await loadSchedulerConfig(ctx);
  const adaptiveVal = input.adaptiveInterval !== undefined
    ? Boolean(input.adaptiveInterval)
    : (existingRow ? existingRow.adaptive_interval !== false : schedCfg.adaptiveDefaultEnabled);
  const sourceId = input.sourceId?.trim() || randomUUID();
  const effectiveAdapterId = rawAdapterId !== undefined ? rawAdapterId : ((existingRow?.adapter_id as string | null) ?? null);
  const effectiveCode = input.code !== undefined ? (input.code ?? '') : String(existingRow?.code ?? '');
  const effectiveBrowser = input.browserProvider !== undefined ? rawBrowser : ((existingRow?.browser_provider as string | null) ?? null);
  if (input.browserProvider !== undefined) {
    const desc = await loadSourceDescriptor(ctx, {
      source_id: sourceId,
      adapter_id: effectiveAdapterId,
      code: effectiveCode,
      browser_provider: (existingRow?.browser_provider as string | null) ?? null,
    });
    const bCap = desc.capabilities?.browser ?? 'none';
    if (bCap === 'none' && effectiveBrowser !== null) {
      throw new Error('BROWSER_CAPABILITY_UNSUPPORTED: 该数据源采集协议仅支持纯 HTTP/API 直采，不允许绑定浏览器引擎。');
    }
    if (bCap === 'required' && effectiveBrowser === null) {
      throw new Error('BROWSER_PROVIDER_REQUIRED: 该数据源采集协议依赖浏览器渲染，必须选择有效的浏览器引擎（chrome / obscura / cdp）。');
    }
  }

  const finalName = input.name !== undefined ? String(input.name).trim() : String(existingRow?.name ?? '').trim();
  if (!finalName) {
    throw new Error('SOURCE_NAME_REQUIRED: 数据源名称不能为空。');
  }

  const nextConfigJson: Record<string, Json> = input.config !== undefined
    ? { ...input.config }
    : { ...((existingRow?.config_json as Record<string, Json>) ?? {}) };

  if (input.adaptiveMinSeconds !== undefined) {
    if (input.adaptiveMinSeconds === null || Number(input.adaptiveMinSeconds) <= 0) {
      delete nextConfigJson.minIntervalSeconds;
    } else {
      nextConfigJson.minIntervalSeconds = Math.max(30, Math.min(86400, Math.round(Number(input.adaptiveMinSeconds))));
    }
  }
  if (input.adaptiveMaxSeconds !== undefined) {
    if (input.adaptiveMaxSeconds === null || Number(input.adaptiveMaxSeconds) <= 0) {
      delete nextConfigJson.maxIntervalSeconds;
    } else {
      nextConfigJson.maxIntervalSeconds = Math.max(300, Math.min(604800, Math.round(Number(input.adaptiveMaxSeconds))));
    }
  }

  if (input.settingsPatch && typeof input.settingsPatch === 'object' && !Array.isArray(input.settingsPatch)) {
    const desc = await loadSourceDescriptor(ctx, {
      source_id: sourceId,
      adapter_id: effectiveAdapterId,
      code: effectiveCode,
      browser_provider: effectiveBrowser,
    });
    const schemaByKey = new Map((desc.settingsSchema ?? []).map((f) => [f.key, f]));
    for (const [k, rawVal] of Object.entries(input.settingsPatch)) {
      const field = schemaByKey.get(k);
      if (!field) {
        throw new Error(`SETTING_KEY_NOT_ALLOWED: 参数 "${k}" 不在协议声明的用户可调设置中，禁止修改。`);
      }
      if (field.kind === 'toggle') {
        nextConfigJson[k] = Boolean(rawVal);
      } else if (field.kind === 'number' || field.kind === 'duration') {
        const n = Number(rawVal);
        if (!Number.isFinite(n)) throw new Error(`SETTING_VALUE_INVALID: 参数 "${k}" 必须为有效数字。`);
        const scale = field.kind === 'number' ? Number(field.scale ?? 1) : 1;
        const minRaw = field.min !== undefined ? field.min * scale : -Infinity;
        const maxRaw = field.max !== undefined ? field.max * scale : Infinity;
        if (n < minRaw || n > maxRaw) {
          throw new Error(`SETTING_OUT_OF_RANGE: 参数 "${k}" 超出允许范围 [${minRaw}, ${maxRaw}]。`);
        }
        nextConfigJson[k] = n;
      } else if (field.kind === 'select' || field.kind === 'segmented') {
        const sVal = String(rawVal ?? '');
        if (!field.options.some((o) => String(o.value) === sVal)) {
          throw new Error(`SETTING_VALUE_INVALID: 参数 "${k}" 的值 "${sVal}" 不在允许选项内。`);
        }
        nextConfigJson[k] = sVal;
      } else if (field.kind === 'text') {
        nextConfigJson[k] = String(rawVal ?? '').trim();
      }
    }
  }

  const saved = await ctx.records.save('source', sourceId, {
    row: {
      source_id: sourceId,
      name: finalName,
      description: input.description !== undefined ? input.description : String(existingRow?.description ?? ''),
      type: input.type ?? String(existingRow?.type ?? 'rss'),
      content_kind: input.contentKind ?? ((existingRow?.content_kind as ContentKind) ?? 'document'),
      adapter_id: rawAdapterId !== undefined ? rawAdapterId : ((existingRow?.adapter_id as string | null) ?? null),
      url: input.url !== undefined ? input.url : String(existingRow?.url ?? ''),
      config_json: nextConfigJson,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : Boolean(existingRow?.enabled ?? false),
      interval_seconds: Math.max(60, Number(input.intervalSeconds ?? existingRow?.interval_seconds ?? 3600)),
      adaptive_interval: adaptiveVal,
      schedule_group: input.scheduleGroup !== undefined ? (input.scheduleGroup?.trim() || null) : ((existingRow?.schedule_group as string | null) ?? null),
      use_proxy: input.useProxy !== undefined ? Boolean(input.useProxy) : Boolean(existingRow?.use_proxy ?? false),
      browser_provider: input.browserProvider !== undefined ? rawBrowser : ((existingRow?.browser_provider as string | null) ?? null),
      allow_anonymous: allowAnonymous,
      auth_mode: authMode,
      auth_site_key: finalAuthSiteKey,
      auth_connection_id: finalAuthConnId,
      retention_days: input.retentionDays !== undefined
        ? (input.retentionDays === null ? null : Math.max(0, Math.min(3650, Math.trunc(Number(input.retentionDays)))))
        : ((existingRow?.retention_days as number | null) ?? null),
      code: input.code !== undefined ? (input.code ?? '') : String(existingRow?.code ?? ''),
    },
    summary: `Save ingest source "${input.name}" (${sourceId})`,
  });

  await ctx.db.exec(
    `INSERT INTO ingest_source_states(source_id, next_run_at, updated_at)
     VALUES ($1, now(), clock_timestamp())
     ON CONFLICT (source_id) DO NOTHING`,
    [sourceId],
  );
  let pushEndpoint: string | undefined;
  let pushToken: string | undefined;
  const savedType = input.type ?? String(existingRow?.type ?? 'rss');
  if (savedType === 'push') {
    const tok = await ensurePushToken(ctx, sourceId, false);
    pushEndpoint = `/hooks/ingest/push?source=${encodeURIComponent(sourceId)}`;
    if (tok.created) pushToken = tok.token;
  }
  await reconcileStreams(ctx).catch(() => {});
  return { ok: true, sourceId, recordId: saved.recordId, revision: saved.revision, ...(pushEndpoint ? { pushEndpoint } : {}), ...(pushToken ? { pushToken } : {}) };
}

export async function sources_toggle(ctx: AppContext, input: { sourceId: string; enabled: boolean }) {
  const en = Boolean(input.enabled);
  await ctx.db.exec('UPDATE ingest_sources SET enabled=$2, updated_at=clock_timestamp() WHERE source_id=$1', [
    input.sourceId,
    en,
  ]);
  if (en) {
    await ctx.db.exec(
      `INSERT INTO ingest_source_states(source_id, next_run_at, updated_at)
       VALUES ($1, now(), clock_timestamp())
       ON CONFLICT (source_id) DO UPDATE SET next_run_at = now(), updated_at = clock_timestamp()`,
      [input.sourceId],
    );
  }
  await reconcileStreams(ctx).catch(() => {});
  return { ok: true, sourceId: input.sourceId, enabled: en };
}

export async function scheduler_config_save(
  ctx: AppContext,
  input: Partial<SchedulerConfig>,
) {
  return saveSchedulerConfig(ctx, input);
}

export async function push_items(
  ctx: AppContext,
  input: {
    sourceId: string;
    items: CollectedItemInput[];
    cursor?: Record<string, Json>;
    alreadyEnriched?: boolean;
  },
) {
  ensureIngestHostHooks(ctx);
  return ingestStreamItems(
    ctx,
    input.sourceId,
    input.items ?? [],
    input.cursor,
    'push',
    { alreadyEnriched: input.alreadyEnriched === true },
  );
}

export async function streams_status(_ctx: AppContext) {
  return { items: listAllStreamStatuses() };
}

export async function scheduler_status(ctx: AppContext) {
  return getSchedulerStatus(ctx);
}

export async function scheduler_group_reset(_ctx: AppContext, input: { group: string }) {
  return resetGroupCooldown(String(input.group || ''));
}

export async function scheduler_account_reset(ctx: AppContext, input: { connectionId: string }) {
  return resetAccountCooldown(ctx, String(input.connectionId || ''));
}

export async function calibrate_intervals(ctx: AppContext) {
  const schedCfg = await loadSchedulerConfig(ctx, true);
  const res = await ctx.db.query(
    `SELECT s.source_id, s.name, s.content_kind, s.adapter_id, s.browser_provider, s.interval_seconds,
            s.adaptive_interval, s.config_json, COALESCE(st.cursor_json, '{}'::jsonb) AS cursor_json, s.code
     FROM ingest_sources s
     LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
     ORDER BY s.name`,
    [],
    500,
  );
  const nowMs = Date.now();
  const changes: Array<{ name: string; oldSec: number; newSec: number; adaptive: boolean; reason: string | null }> = [];
  for (const r of res.rows) {
    const srcId = String(r.source_id);
    const adapter = r.adapter_id ? String(r.adapter_id) : null;
    if (await isSourceStreamCapable(ctx, r)) {
      changes.push({ name: String(r.name), oldSec: Number(r.interval_seconds), newSec: Number(r.interval_seconds), adaptive: false, reason: '实时流长连接模式（无需定时轮询）' });
      continue;
    }
    if (r.adaptive_interval === false) {
      changes.push({ name: String(r.name), oldSec: Number(r.interval_seconds), newSec: Number(r.interval_seconds), adaptive: false, reason: null });
      continue;
    }
    const meta = {
      source_id: srcId,
      content_kind: r.content_kind ? String(r.content_kind) : 'document',
      adapter_id: adapter,
      browser_provider: r.browser_provider ? String(r.browser_provider) : null,
      config_json: (r.config_json && typeof r.config_json === 'object' ? r.config_json : {}) as Record<string, Json>,
      cursor_json: (r.cursor_json && typeof r.cursor_json === 'object' ? r.cursor_json : {}) as Record<string, Json>,
    };
    const { minSec, maxSec } = resolveEffectiveBounds(meta, schedCfg);
    const hist = await loadSourceHistoryTimestamps(ctx, srcId);
    const est = hist.timestampsMs.length >= 3 ? estimateCycleFromTimestamps(hist.timestampsMs, nowMs) : null;
    let nextSec = est
      ? roundCleanSeconds(est.optimalSec, minSec, maxSec)
      : defaultInitialIntervalSeconds(meta, schedCfg);
    const isZh = (ctx.locale || '').toLowerCase().startsWith('zh');
    let reason = est
      ? (isZh
        ? `EWMA 活跃周期约 ${formatDuration(est.cycleSec, true)}（${hist.kind === 'published' ? '按发布时间' : '按发现时间'}），匹配 ${formatDuration(nextSec, true)}间隔`
        : `EWMA cycle ~${formatDuration(est.cycleSec, false)} (${hist.kind === 'published' ? 'published time' : 'discovered time'}); matched ${formatDuration(nextSec, false)}`)
      : (isZh
        ? `按源形态与全局阈值初始匹配 ${formatDuration(nextSec, true)}间隔`
        : `Initial interval set to ${formatDuration(nextSec, false)} from source type & global bounds`);
    if (schedCfg.adaptiveDiurnalEnabled && hist.timestampsMs.length >= 12) {
      const shaped = applyDiurnalShaping(nextSec, hist.timestampsMs, nowMs, minSec, maxSec, isZh);
      if (shaped.note) {
        nextSec = shaped.sec;
        reason = shaped.note;
      }
    }
    await ctx.db.exec('UPDATE ingest_sources SET interval_seconds=$2, updated_at=clock_timestamp() WHERE source_id=$1', [
      srcId,
      nextSec,
    ]);
    await ctx.db.exec(
      `INSERT INTO ingest_source_states(source_id, empty_streak, adaptive_reason, next_run_at, updated_at)
       VALUES ($1, 0, $3, clock_timestamp() + ($2::int || ' seconds')::interval, clock_timestamp())
       ON CONFLICT (source_id) DO UPDATE SET
         empty_streak = 0,
         adaptive_reason = EXCLUDED.adaptive_reason,
         next_run_at = LEAST(ingest_source_states.next_run_at, EXCLUDED.next_run_at),
         updated_at = clock_timestamp()`,
      [srcId, nextSec, reason],
    );
    changes.push({ name: String(r.name), oldSec: Number(r.interval_seconds), newSec: nextSec, adaptive: true, reason });
  }
  return { calibrated: changes.length, sample: changes.slice(0, 20) };
}

export async function adapters_save(
  ctx: AppContext,
  input: { adapterId: string; name: string; description?: string; code: string },
) {
  const res = await saveAdapterImpl(ctx, input);
  await restartStreamsByAdapter(ctx, res.adapterId).catch(() => {});
  return res;
}

export async function grant_attachment(
  ctx: AppContext,
  input: { relPath: string },
) {
  const relPath = typeof input.relPath === 'string' ? input.relPath.trim().replace(/^\/+/, '') : '';
  if (!relPath || !relPath.startsWith('sources/') || relPath.includes('..')) {
    throw new Error('ATTACHMENT_PATH_INVALID: relPath 必须为 sources/<sourceId>/<YYYY-MM-DD>/... 相对路径');
  }
  const exists = await ctx.files.exists(relPath);
  if (!exists) {
    throw new Error(`ATTACHMENT_FILE_MISSING: 采集附件物理文件不存在 (${relPath})`);
  }
  const st = await ctx.files.stat(relPath);
  return {
    relPath,
    url: ctx.files.url(relPath),
    bytes: st.bytes,
    grant: ctx.files.grant(relPath) as unknown as Json,
  };
}

function safeSourceDirName(sourceId: string): string {
  return sourceId.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 80);
}

export async function cleanupSourceArtifacts(ctx: AppContext, sourceId: string) {
  await ctx.db.exec('DELETE FROM ingest_source_states WHERE source_id=$1', [sourceId]);
  await ctx.db.exec('DELETE FROM ingest_runs WHERE source_id=$1', [sourceId]);
  await ctx.db.exec('DELETE FROM ingest_items WHERE source_id=$1', [sourceId]);
  const safeSourceDir = safeSourceDirName(sourceId);
  if (safeSourceDir) {
    await ctx.files.delete(`sources/${safeSourceDir}`).catch(() => {});
  }
  await ctx.secrets.delete(pushSecretKey(sourceId)).catch(() => {});
  await reconcileStreams(ctx).catch(() => {});
}

function fmtBytesForPreview(bytes: number): string {
  const b = Math.max(0, Number(bytes || 0));
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' MB';
  return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

export async function sources_delete_preview(ctx: AppContext, input: { sourceId: string }) {
  const sourceId = String(input.sourceId || '').trim();
  if (!sourceId) throw new Error('SOURCE_ID_REQUIRED');
  const sRes = await ctx.db.query(
    'SELECT source_id, name, type, url, enabled FROM ingest_sources WHERE source_id=$1',
    [sourceId],
    1,
  );
  const row = sRes.rows[0];
  if (!row) throw new Error(`数据源不存在: ${sourceId}`);

  const safeSourceDir = safeSourceDirName(sourceId);
  const [recPreview, itemCntRes, runCntRes, mediaUsage, pushTokenVal] = await Promise.all([
    ctx.records.previewDelete('source', sourceId),
    ctx.db.query('SELECT count(*)::int AS cnt FROM ingest_items WHERE source_id=$1', [sourceId], 1),
    ctx.db.query('SELECT count(*)::int AS cnt FROM ingest_runs WHERE source_id=$1', [sourceId], 1),
    safeSourceDir
      ? ctx.files.usage(`sources/${safeSourceDir}`).catch(() => ({ filesCount: 0, totalBytes: 0 }))
      : Promise.resolve({ filesCount: 0, totalBytes: 0 }),
    String(row.type) === 'push'
      ? ctx.secrets.get(pushSecretKey(sourceId)).catch(() => null)
      : Promise.resolve(null),
  ]);

  const itemCount = Number(itemCntRes.rows[0]?.cnt ?? 0);
  const runCount = Number(runCntRes.rows[0]?.cnt ?? 0);
  const notes: string[] = [];
  if (pushTokenVal) notes.push(ctx.t('ui_99'));
  return {
    canDelete: recPreview.canDelete,
    sourceId,
    name: String(row.name),
    type: String(row.type),
    url: String(row.url || ''),
    subtitle: String(row.url || ''),
    enabled: Boolean(row.enabled),
    itemCount,
    runCount,
    mediaFilesCount: mediaUsage.filesCount,
    mediaTotalBytes: mediaUsage.totalBytes,
    hasPushToken: Boolean(pushTokenVal),
    metrics: [
      { value: String(itemCount), label: ctx.t('del_metric_items') },
      { value: String(runCount), label: ctx.t('del_metric_runs') },
      { value: `${mediaUsage.filesCount} (${fmtBytesForPreview(mediaUsage.totalBytes)})`, label: ctx.t('del_metric_media') },
    ],
    notes,
    containedInApps: recPreview.containedInApps,
    references: recPreview.references,
    blockers: recPreview.blockers,
    warningMessage: recPreview.warningMessage,
    confirmToken: recPreview.confirmToken,
  };
}

export async function sources_delete(ctx: AppContext, input: { sourceId: string; confirmToken: string; detachRecordIds?: string[]; cascadeDeleteRecordIds?: string[] }) {
  const sourceId = String(input.sourceId || '').trim();
  if (!sourceId) throw new Error('SOURCE_ID_REQUIRED');
  const confirmToken = String(input.confirmToken || '').trim();
  if (!confirmToken) {
    throw new Error('CONFIRM_TOKEN_REQUIRED: 删除数据源必须先调用 ingest.sources_delete_preview 获取影响清单与一次性 confirmToken。');
  }
  const sRes = await ctx.db.query('SELECT source_id, name FROM ingest_sources WHERE source_id=$1', [sourceId], 1);
  if (!sRes.rows[0]) throw new Error(`数据源不存在: ${sourceId}`);
  const name = String(sRes.rows[0].name ?? sourceId);

  // Delete config record with kernel one-time confirmToken (enforces reverse-dependency checks!)
  await ctx.records.delete('source', sourceId, { confirmToken, detachRecordIds: input.detachRecordIds, cascadeDeleteRecordIds: input.cascadeDeleteRecordIds });
  await cleanupSourceArtifacts(ctx, sourceId);
  await ctx.events.publish('ingest.source.deleted', { sourceId, name }).catch(() => {});
  return { deleted: true, sourceId, name };
}


function fmtSecShort(sec: number): string {
  const s = Math.round(Number(sec || 0));
  if (s <= 0) return '—';
  if (s < 60) return s + ' 秒';
  if (s < 3600) return Math.round(s / 60) + ' 分钟';
  if (s < 86400) return (Math.round((s / 3600) * 10) / 10) + ' 小时';
  return (Math.round((s / 86400) * 10) / 10) + ' 天';
}

export async function settings_schema(ctx: AppContext) {
  const [status, enrichCntRes] = await Promise.all([
    getSchedulerStatus(ctx),
    ctx.db.query(
      `SELECT count(*) FILTER (WHERE enrich_status = 'listed')::int AS listed_cnt,
              count(*) FILTER (WHERE enrich_status = 'failed')::int AS failed_cnt
       FROM ingest_items WHERE deleted_at IS NULL`,
      [],
      1,
    ),
  ]);
  const pendingEnrichCnt = Number(enrichCntRes.rows[0]?.listed_cnt ?? 0);
  const failedEnrichCnt = Number(enrichCntRes.rows[0]?.failed_cnt ?? 0);
  const c = status.config;
  const pools = status.pools;
  const accounts = (status.accounts || []).slice(0, 40);
  const groups = [...(status.groups || [])]
    .sort((a, b) => {
      const rank = (s: string) => (s === 'cooling' ? 0 : s === 'throttled' ? 1 : 2);
      return rank(a.status) - rank(b.status) || b.sourceCount - a.sourceCount;
    })
    .slice(0, 40);
  const activeIssues = groups.filter((g) => g.status !== 'normal').length + accounts.filter((a) => a.status !== 'normal').length;

  const tables: Array<Record<string, unknown>> = [];
  if (accounts.length > 0) {
    tables.push({
      title: '站点账号调度节奏',
      description: '自动平衡同一账号下各数据源的访问间隔，防止触发站点风控',
      columns: [
        { key: 'site', label: '站点' },
        { key: 'identity', label: '账号' },
        { key: 'sources', label: '关联源数' },
        { key: 'spacing', label: '平均间隔' },
        { key: 'status', label: '状态' },
        { key: 'cooldown', label: '剩余冷却' },
      ],
      rows: accounts.map((a) => ({
        cells: {
          site: a.siteName || a.siteKey,
          identity: a.identity || a.connectionId.slice(0, 8),
          sources: Number(a.pinnedCount || 0) + Number(a.poolSourceCount || 0),
          spacing: fmtSecShort(a.baseSpacingSec),
          status:
            a.status === 'cooling'
              ? { badge: '冷却中', tone: 'danger', title: a.lastErrorMessage || '' }
              : a.status === 'throttled'
                ? { badge: '降速中', tone: 'warn', title: a.lastErrorMessage || '' }
                : { badge: '正常', tone: 'ok' },
          cooldown: fmtSecShort(a.remainingCooldownSec),
        },
        ...(a.status !== 'normal' || a.remainingCooldownSec > 0
          ? { rowAction: { label: '重置', action: 'ingest.scheduler_account_reset', input: { connectionId: a.connectionId } } }
          : {}),
      })),
      emptyText: '暂无绑定站点账号的数据源',
    });
  }

  tables.push({
    title: '目标站点限流状态',
    description: '按站点域名自动控制出口请求节奏，异常限流站点会优先置顶显示',
    columns: [
      { key: 'group', label: '站点分组' },
      { key: 'sources', label: '数据源数' },
      { key: 'spacing', label: '基础间隔' },
      { key: 'pace', label: '当前倍率' },
      { key: 'status', label: '状态' },
      { key: 'cooldown', label: '剩余冷却' },
    ],
    rows: groups.map((g) => ({
      cells: {
        group: g.group,
        sources: g.sourceCount,
        spacing: fmtSecShort(g.baseSpacingSec),
        pace: g.paceMultiplier + '×',
        status:
          g.status === 'cooling'
            ? { badge: '冷却中', tone: 'danger', title: g.lastErrorMessage || '' }
            : g.status === 'throttled'
              ? { badge: '降速中', tone: 'warn', title: g.lastErrorMessage || '' }
              : { badge: '正常', tone: 'ok' },
        cooldown: fmtSecShort(g.remainingCooldownSec),
      },
      ...(g.status !== 'normal' || g.remainingCooldownSec > 0
        ? { rowAction: { label: '重置', action: 'ingest.scheduler_group_reset', input: { group: g.group } } }
        : {}),
    })),
    emptyText: '暂无启用中的数据源分组',
  });

  return {
    sections: [
      {
        id: 'ingest_adaptive_schedule',
        sectionTitle: '智能调频策略',
        sectionDescription: '根据各数据源的历史更新活跃度自动加速或放缓检查频率，省流量且不漏更；单个数据源可在「数据采集 → 设置」中单独覆盖。',
        order: 10,
        saveAction: 'ingest.scheduler_config_save',
        rows: [
          {
            id: 'adaptiveDefaultEnabled',
            kind: 'segmented',
            label: '新建数据源默认调频模式',
            description: '添加新数据源时默认采用的更新策略',
            value: c.adaptiveDefaultEnabled !== false ? 'true' : 'false',
            options: [
              { value: 'true', label: '⚡ 智能调频' },
              { value: 'false', label: '固定间隔' },
            ],
          },
          {
            id: 'adaptiveMinHttpSeconds',
            kind: 'duration',
            label: '普通源最快刷新间隔',
            description: 'RSS、API 与网页直采数据源的全局最快刷新下限',
            value: c.adaptiveMinHttpSeconds,
            min: 30,
            max: 86400,
            units: ['sec', 'min', 'hour'],
          },
          {
            id: 'adaptiveMinBrowserSeconds',
            kind: 'duration',
            label: '浏览器源最快刷新间隔',
            description: '需要启动浏览器渲染页面的重型源最快刷新下限',
            value: c.adaptiveMinBrowserSeconds,
            min: 60,
            max: 86400,
            units: ['min', 'hour'],
          },
          {
            id: 'adaptiveMaxSeconds',
            kind: 'duration',
            label: '慢源最慢保底间隔',
            description: '长期未更新数据源的最慢保底检查周期',
            value: c.adaptiveMaxSeconds,
            min: 1800,
            max: 604800,
            units: ['hour', 'day'],
          },
          {
            id: 'adaptiveDiurnalEnabled',
            kind: 'toggle',
            label: '昼夜作息降频与早高峰预热',
            description: '自动学习各数据源活跃时段，低谷期降频省流量，活跃前提前唤醒',
            value: c.adaptiveDiurnalEnabled !== false,
            advanced: true,
          },
          {
            id: 'adaptiveEmptyStreakThreshold',
            kind: 'number',
            label: '连续无更新后开始放缓',
            description: '连续空采达到该次数后开始平滑拉长检查间隔',
            value: c.adaptiveEmptyStreakThreshold,
            min: 1,
            max: 20,
            unit: '次',
            advanced: true,
          },
          {
            id: 'calibrate_intervals',
            kind: 'action',
            label: '重新校准全部智能调频源',
            description: '立即按上方最新上下限重算所有智能调频数据源的检查节奏',
            buttonLabel: '⚡ 立即校准',
            pendingLabel: '校准中…',
            action: 'ingest.calibrate_intervals',
            reloadSection: true,
            advanced: true,
          },
        ],
      },
      {
        id: 'ingest_concurrency_retention',
        sectionTitle: '数据保留与并发保护',
        sectionDescription: '控制历史内容自动清理周期与本机同时采集的任务上限。',
        order: 20,
        saveAction: 'ingest.scheduler_config_save',
        rows: [
          {
            id: 'defaultRetentionDays',
            kind: 'number',
            label: '全局默认内容保留天数',
            description: '填 0 表示永久保留；超期内容与本地归档媒体会定期清理，单源可单独覆盖',
            value: c.defaultRetentionDays ?? 0,
            min: 0,
            max: 3650,
            unit: '天',
          },
          {
            id: 'retention_cleanup',
            kind: 'action',
            label: '清理超期内容与闲置媒体',
            description: '先扫描预览预计释放的空间与条目数，确认后再执行物理清理',
            buttonLabel: '🧹 预览清理',
            pendingLabel: '扫描中…',
            action: 'ingest.retention_preview',
            confirmAction: 'ingest.retention_run',
            confirmLabel: '确认立即清理',
          },
          {
            id: 'httpConcurrency',
            kind: 'number',
            label: '普通源最大并发数',
            description: '同时进行的 RSS / API / 网页直采任务上限',
            value: c.httpConcurrency,
            min: 1,
            max: 64,
            unit: '路',
            advanced: true,
          },
          {
            id: 'browserConcurrency',
            kind: 'number',
            label: '浏览器源最大并发数',
            description: '同时运行的浏览器采集任务上限，调高会增加本机内存占用',
            value: c.browserConcurrency,
            min: 1,
            max: 16,
            unit: '路',
            advanced: true,
          },
          {
            id: 'antibotCooldownMinutes',
            kind: 'number',
            label: '触发站点限流后的冷却时长',
            description: '遇到目标站点反爬或限流拦截时自动暂停冷却的默认时长',
            value: c.antibotCooldownMinutes,
            min: 1,
            max: 240,
            unit: '分钟',
            advanced: true,
          },
          {
            id: 'autoEnrichEnabled',
            kind: 'toggle',
            label: '低优先级自动补充实',
            description: '当有待充实（listed）条目时，由调度器在空闲槽位按最新优先、共享风控账本自动慢速充实',
            value: c.autoEnrichEnabled !== false,
          },
          {
            id: 'enrichBatchSizeBrowser',
            kind: 'number',
            label: '浏览器源单批充实条数',
            description: '每轮自动充实最多处理的浏览器源条目数（单源可通过 configOverrides 覆盖）',
            value: c.enrichBatchSizeBrowser,
            min: 1,
            unit: '条',
            advanced: true,
          },
          {
            id: 'enrichDelayMsBrowser',
            kind: 'number',
            label: '浏览器源批内条间停顿',
            description: '连续两条 enrich 之间的基础停顿毫秒数（自动叠加 ±30% 抖动与反爬倍率）',
            value: c.enrichDelayMsBrowser,
            min: 0,
            unit: 'ms',
            advanced: true,
          },
          {
            id: 'enrichBatchSizeHttp',
            kind: 'number',
            label: '普通源单批充实条数',
            description: '每轮自动充实最多处理的 HTTP/API 源条目数',
            value: c.enrichBatchSizeHttp,
            min: 1,
            unit: '条',
            advanced: true,
          },
          {
            id: 'enrichDelayMsHttp',
            kind: 'number',
            label: '普通源批内条间停顿',
            description: '连续两条 enrich 之间的基础停顿毫秒数（自动叠加 ±30% 抖动与反爬倍率）',
            value: c.enrichDelayMsHttp,
            min: 0,
            unit: 'ms',
            advanced: true,
          },
          {
            id: 'enrichMaxAttempts',
            kind: 'number',
            label: '单条内容失败转 failed 上限',
            description: '内容本身解析失败或无内容累计达到该次数后标记为 failed（429/风控/鉴权等环境错误不计入）',
            value: c.enrichMaxAttempts,
            min: 1,
            max: 20,
            unit: '次',
            advanced: true,
          },
        ],
      },
      {
        id: 'ingest_live_status',
        sectionTitle: '实时运行与限流状态',
        order: 90,
        refreshable: true,
        rows: [],
        kpis: [
          { label: '普通采集并发', value: pools.httpActive + ' / ' + pools.httpMax },
          { label: '浏览器并发', value: pools.browserActive + ' / ' + pools.browserMax },
          { label: '待充实 / 失败', value: pendingEnrichCnt + ' / ' + failedEnrichCnt, tone: failedEnrichCnt > 0 ? 'warn' : undefined },
          { label: '限流 / 冷却中', value: activeIssues, tone: activeIssues > 0 ? 'warn' : 'ok' },
        ],
        tables,
      },
    ],
  };
}

