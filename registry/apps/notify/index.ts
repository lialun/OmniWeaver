import { randomUUID } from 'node:crypto';
import type { Json, AppContext, RecordHandle } from '@omniweaver/sdk';
import { buildPresetChannelCode, type ChannelKind } from './presets.ts';

function sanitizeId(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!/^[a-z][a-z0-9_]{1,62}$/.test(s)) {
    throw new Error(`channelId 必须为小写 snake_case 标识符（2~63 字符）: ${s}`);
  }
  return s;
}

function vaultKeyForChannel(channelId: string): string {
  return `notify_ch_${channelId}`;
}

async function readChannelSecrets(ctx: AppContext, channelId: string): Promise<Record<string, Json>> {
  const raw = await ctx.secrets.get(vaultKeyForChannel(channelId));
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, Json>) : {};
  } catch {
    return {};
  }
}

function isRetryableDeliveryError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  if (typeof status === 'number') {
    return status === 429 || status >= 500;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /timeout|timed out|ECONNRESET|ENOTFOUND|EAI_AGAIN|UND_ERR|fetch failed|429|5\d\d/i.test(msg);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function canonicalNotifyConsumerKey(fromKind: 'app' | 'record', fromId: string): string {
  if (fromKind === 'record' && fromId.startsWith('pipeline:pipeline:')) {
    return `pipeline:${fromId.slice('pipeline:pipeline:'.length)}`;
  }
  return fromId;
}

function notifyCallerKey(ctx: AppContext): string {
  if (ctx.caller) {
    if (ctx.caller.kind === 'record' && ctx.caller.recordId) {
      return canonicalNotifyConsumerKey('record', ctx.caller.recordId);
    }
    if (ctx.caller.appId) return ctx.caller.appId;
  }
  return 'notify';
}

export async function channels_list(ctx: AppContext, input: { appId?: string } = {}) {
  const sql = input.appId
    ? 'SELECT * FROM notify_channels WHERE app_id=$1 ORDER BY channel_id ASC'
    : 'SELECT * FROM notify_channels ORDER BY channel_id ASC';
  const [cRes, dRes] = await Promise.all([
    ctx.db.query(sql, input.appId ? [input.appId] : [], 100),
    ctx.db.query(
      `SELECT channel_id,
              count(*) FILTER (WHERE status='succeeded')::int AS ok_count,
              count(*) FILTER (WHERE status='failed')::int AS failed_count,
              max(delivered_at) AS last_delivered_at
       FROM notify_deliveries
       GROUP BY channel_id`,
      [],
      100,
    ),
  ]);
  const statsMap = new Map(dRes.rows.map((r) => [String(r.channel_id), r]));
  const deps = await ctx.graph.dependents({ includeOwnedRecords: true }).catch(() => []);
  const consumersByChannel = new Map<string, Array<{ key: string; fromKind: string; fromId: string; title: string }>>();
  for (const d of deps) {
    if (d.targetKind !== 'record' || !d.targetId.startsWith('notify:channel:')) continue;
    const chId = d.targetId.slice('notify:channel:'.length);
    const key = canonicalNotifyConsumerKey(d.fromKind, d.fromId);
    const list = consumersByChannel.get(chId) ?? [];
    if (!list.some((x) => x.key === key)) {
      list.push({ key, fromKind: d.fromKind, fromId: d.fromId, title: d.title || key });
    }
    consumersByChannel.set(chId, list);
  }
  const items: Array<Record<string, Json>> = [];
  for (const r of cRes.rows) {
    const cid = String(r.channel_id);
    const secrets = await readChannelSecrets(ctx, cid);
    const secretKeys = Object.keys(secrets).filter((k) => Boolean(secrets[k]));
    const st = statsMap.get(cid) ?? { ok_count: 0, failed_count: 0, last_delivered_at: null };
    items.push({
      channel_id: cid,
      name: r.name,
      description: r.description,
      kind: r.kind,
      enabled: r.enabled,
      config_json: r.config_json,
      app_id: r.app_id,
      hasSecrets: secretKeys.length > 0,
      configuredSecretKeys: secretKeys,
      recordId: `notify:channel:${cid}`,
      importPath: `@omniweaver/records/notify/channel/${cid}`,
      stats: st,
      consumers: consumersByChannel.get(cid) ?? [],
      updated_at: r.updated_at,
    });
  }
  return { items };
}

export async function channels_get(ctx: AppContext, input: { channelId: string }) {
  const cid = sanitizeId(input.channelId);
  const res = await ctx.db.query('SELECT * FROM notify_channels WHERE channel_id=$1', [cid], 1);
  if (!res.rows[0]) throw new Error(`推送渠道不存在: ${cid}`);
  const secrets = await readChannelSecrets(ctx, cid);
  const configuredSecretKeys = Object.keys(secrets).filter((k) => Boolean(secrets[k]));
  return {
    channel: res.rows[0],
    configuredSecretKeys,
    hasSecrets: configuredSecretKeys.length > 0,
    recordId: `notify:channel:${cid}`,
    importPath: `@omniweaver/records/notify/channel/${cid}`,
  };
}

export async function channels_save(
  ctx: AppContext,
  input: {
    channelId: string;
    name: string;
    description?: string;
    kind?: ChannelKind;
    enabled?: boolean;
    config?: Record<string, Json>;
    secrets?: Record<string, Json>;
    code?: string;
    appId?: string;
    origin?: 'package' | 'local';
  },
) {
  const cid = sanitizeId(input.channelId);
  const exRes = await ctx.db.query('SELECT * FROM notify_channels WHERE channel_id=$1', [cid], 1);
  const existing = exRes.rows[0] as Record<string, Json> | undefined;

  const kind: ChannelKind =
    input.kind ??
    ((existing?.kind as ChannelKind | undefined) || 'feishu_bot');

  let code = typeof input.code === 'string' && input.code.trim()
    ? input.code.trim() + '\n'
    : existing && (!input.kind || input.kind === existing.kind) && typeof existing.code === 'string' && existing.code.trim()
      ? String(existing.code)
      : buildPresetChannelCode(kind);

  const chk = await ctx.runtime.check(code);
  if (!chk.ok) {
    throw new Error(`推送渠道代码静态检查未通过:\n${chk.diagnostics.join('\n')}`);
  }
  const exps = await ctx.runtime.exports(code, { cacheKey: `nchk_${cid}` });
  if (!exps.includes('send')) {
    throw new Error('推送渠道代码必须具名导出 async function send(ctx, input)');
  }

  if (input.secrets && typeof input.secrets === 'object' && !Array.isArray(input.secrets)) {
    const prevSecrets = await readChannelSecrets(ctx, cid);
    const nextSecrets: Record<string, Json> = { ...prevSecrets };
    for (const [k, v] of Object.entries(input.secrets)) {
      if (v === null || v === '') delete nextSecrets[k];
      else nextSecrets[k] = v;
    }
    await ctx.secrets.set(vaultKeyForChannel(cid), JSON.stringify(nextSecrets));
  }

  const appId = String(input.appId ?? existing?.app_id ?? 'workspace').trim() || 'workspace';
  const name = input.name.trim();
  const description = input.description !== undefined ? input.description.trim() : String(existing?.description ?? '');
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing ? Boolean(existing.enabled) : true;
  const configJson = input.config !== undefined ? input.config : ((existing?.config_json as Record<string, Json>) ?? {});

  const saved = await ctx.records.save('channel', cid, {
    appId,
    origin: input.origin ?? (appId === 'system' ? 'package' : 'local'),
    summary: `Save notify channel "${name}" (${cid})`,
    row: {
      channel_id: cid,
      name,
      description,
      kind,
      enabled,
      config_json: configJson,
      code,
      app_id: appId,
    },
  });

  return {
    ok: true,
    channelId: cid,
    recordId: saved.recordId,
    revision: saved.revision,
    importPath: `@omniweaver/records/notify/channel/${cid}`,
  };
}

export async function channels_delete(ctx: AppContext, input: { channelId: string }) {
  const cid = sanitizeId(input.channelId);
  await ctx.records.delete('channel', cid, { forceInternal: true });
  await ctx.secrets.delete(vaultKeyForChannel(cid)).catch(() => {});
  return { deleted: true, channelId: cid };
}

export async function send(
  ctx: AppContext,
  input: {
    channel?: RecordHandle<'notify', 'channel'>;
    channelId?: string;
    title?: string;
    body: string;
    format?: 'markdown' | 'text' | 'html';
    url?: string;
    idempotencyKey?: string;
    traceId?: string;
    meta?: Record<string, Json>;
    dryRun?: boolean;
  },
) {
  let handle: RecordHandle<'notify', 'channel'>;
  if (input.channel && typeof input.channel === 'object' && input.channel.__omniRecord === true) {
    handle = input.channel;
  } else if (typeof input.channelId === 'string' && input.channelId.trim()) {
    const cid = sanitizeId(input.channelId);
    handle = {
      __omniRecord: true,
      id: `notify:channel:${cid}`,
      app: 'notify',
      type: 'channel',
      key: cid,
    };
  } else {
    throw new Error('NOTIFY_HANDLE_REQUIRED: 请通过虚拟 import 传入 channel 句柄（import ch from "@omniweaver/records/notify/channel/<id>"）。');
  }

  const callerKey = notifyCallerKey(ctx);
  if (callerKey && callerKey !== 'notify') {
    const ov = await ctx.db
      .query('SELECT channel_id FROM notify_routes WHERE consumer_key=$1', [callerKey], 1)
      .catch(() => ({ rows: [] as Record<string, Json>[] }));
    const overrideCid = ov.rows[0]?.channel_id ? String(ov.rows[0].channel_id).trim() : '';
    if (overrideCid && overrideCid !== handle.key) {
      const checkCh = await ctx.db
        .query('SELECT channel_id FROM notify_channels WHERE channel_id=$1 AND enabled=true', [overrideCid], 1)
        .catch(() => ({ rows: [] as Record<string, Json>[] }));
      if (checkCh.rows[0]) {
        handle = {
          __omniRecord: true,
          id: `notify:channel:${overrideCid}`,
          app: 'notify',
          type: 'channel',
          key: overrideCid,
        };
      }
    }
  }
  const resolved = await ctx.records.resolve(handle);
  const row = resolved.row;
  const cid = String(row.channel_id);
  if (!row.enabled) {
    return { ok: false, skipped: true, reason: 'channel_disabled', channelId: cid };
  }

  const idemKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
    ? input.idempotencyKey.trim()
    : null;

  if (idemKey && !input.dryRun) {
    const dup = await ctx.db.query(
      "SELECT delivery_id, delivered_at FROM notify_deliveries WHERE channel_id=$1 AND idempotency_key=$2 AND status='succeeded' LIMIT 1",
      [cid, idemKey],
      1,
    );
    if (dup.rows[0]) {
      return {
        ok: true,
        deduplicated: true,
        channelId: cid,
        existingDeliveryId: String(dup.rows[0].delivery_id),
        deliveredAt: dup.rows[0].delivered_at,
      };
    }
  }

  const secrets = await readChannelSecrets(ctx, cid);
  const config =
    row.config_json && typeof row.config_json === 'object' && !Array.isArray(row.config_json)
      ? (row.config_json as Record<string, Json>)
      : {};

  if (input.dryRun) {
    return {
      ok: true,
      dryRun: true,
      channelId: cid,
      kind: row.kind,
      hasSecrets: Object.keys(secrets).length > 0,
      preview: { title: input.title ?? null, bodyLength: String(input.body ?? '').length },
    };
  }

  const maxRetries = Math.max(1, Math.min(5, Math.round(Number(config.maxRetries ?? 3))));
  const deliveryId = `ndel_${randomUUID().replace(/-/g, '').slice(0, 18)}`;
  let attempts = 0;
  let lastError = '';
  let respStatus: number | null = null;
  let respPreview: string | null = null;

  while (attempts < maxRetries) {
    attempts += 1;
    try {
      const out = await ctx.runtime.run<{ status?: number; response?: string }>(
        String(row.code),
        {
          message: {
            title: input.title,
            body: String(input.body ?? ''),
            format: input.format ?? 'markdown',
            url: input.url,
            meta: input.meta ?? {},
          },
          config,
          secrets,
        },
        {
          cacheKey: `nch_${cid}`,
          exportName: 'send',
          recordId: `notify:channel:${cid}`,
          appId: String(row.app_id || 'workspace'),
        },
      );
      respStatus = typeof out?.status === 'number' ? out.status : 200;
      respPreview = typeof out?.response === 'string' ? out.response.slice(0, 400) : 'OK';

      await ctx.db.exec(
        `INSERT INTO notify_deliveries(
           delivery_id, channel_id, idempotency_key, trace_id, title, body_preview,
           status, attempts, response_status, response_preview, caller_key, delivered_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'succeeded',$7,$8,$9,$10,clock_timestamp())`,
        [
          deliveryId,
          cid,
          idemKey,
          input.traceId ?? null,
          input.title ?? null,
          String(input.body ?? '').slice(0, 500),
          attempts,
          respStatus,
          respPreview,
          callerKey,
        ],
      );

      return {
        ok: true,
        deliveryId,
        channelId: cid,
        attempts,
        responseStatus: respStatus,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (typeof (err as { status?: number })?.status === 'number') {
        respStatus = (err as { status: number }).status;
      }
      if (attempts < maxRetries && isRetryableDeliveryError(err)) {
        const delayMs = Math.min(8000, 500 * Math.pow(2, attempts - 1) + Math.floor(Math.random() * 250));
        await sleep(delayMs);
        continue;
      }
      break;
    }
  }

  await ctx.db.exec(
    `INSERT INTO notify_deliveries(
       delivery_id, channel_id, idempotency_key, trace_id, title, body_preview,
       status, attempts, response_status, error_message, caller_key, delivered_at
     ) VALUES ($1,$2,$3,$4,$5,$6,'failed',$7,$8,$9,$10,clock_timestamp())`,
    [
      deliveryId,
      cid,
      idemKey,
      input.traceId ?? null,
      input.title ?? null,
      String(input.body ?? '').slice(0, 500),
      attempts,
      respStatus,
      lastError.slice(0, 1000),
      callerKey,
    ],
  );
  throw new Error(lastError || ctx.t('errDeliveryFailed'));
}

export async function test_channel(ctx: AppContext, input: { channelId: string }) {
  return send(ctx, {
    channelId: input.channelId,
    title: ctx.t('testMsgTitle'),
    body: ctx.t('testMsgBody', {
      id: input.channelId,
      time: new Date().toLocaleString(ctx.locale || 'en'),
    }),
    format: 'markdown',
  });
}

export async function deliveries_list(
  ctx: AppContext,
  input: { channelId?: string; status?: string; traceId?: string; limit?: number } = {},
) {
  const conds: string[] = [];
  const params: Json[] = [];
  if (input.channelId) {
    params.push(input.channelId);
    conds.push(`channel_id = $${params.length}`);
  }
  if (input.status) {
    params.push(input.status);
    conds.push(`status = $${params.length}`);
  }
  if (input.traceId) {
    params.push(input.traceId);
    conds.push(`trace_id = $${params.length}`);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(100, Math.round(Number(input.limit ?? 30))));
  const res = await ctx.db.query(
    `SELECT * FROM notify_deliveries ${where} ORDER BY created_at DESC`,
    params,
    limit,
  );
  return { items: res.rows };
}

export async function list_routes(ctx: AppContext) {
  const [deps, chRes, routeRes] = await Promise.all([
    ctx.graph.dependents({ includeOwnedRecords: true }).catch(() => []),
    ctx.db.query('SELECT channel_id, name, kind, enabled FROM notify_channels ORDER BY channel_id ASC', [], 200),
    ctx.db.query('SELECT consumer_key, channel_id, updated_at FROM notify_routes', [], 200).catch(() => ({ rows: [] as Record<string, Json>[] })),
  ]);

  const channels = chRes.rows.map((r) => ({
    channelId: String(r.channel_id),
    name: String(r.name || r.channel_id),
    kind: String(r.kind || ''),
    enabled: r.enabled !== false,
  }));
  const enabledChannels = channels.filter((c) => c.enabled);
  const channelById = new Map(channels.map((c) => [c.channelId, c]));
  const overrideByKey = new Map(routeRes.rows.map((r) => [String(r.consumer_key), String(r.channel_id)]));

  const consumers = new Map<string, { key: string; fromKind: string; fromId: string; title: string; defaultChannelId: string | null }>();
  for (const d of deps) {
    const key = canonicalNotifyConsumerKey(d.fromKind, d.fromId);
    if (!key) continue;
    const prev = consumers.get(key) ?? {
      key,
      fromKind: d.fromKind,
      fromId: d.fromId,
      title: d.title || key,
      defaultChannelId: null,
    };
    if (d.targetKind === 'record' && d.targetId.startsWith('notify:channel:') && !prev.defaultChannelId) {
      prev.defaultChannelId = d.targetId.slice('notify:channel:'.length);
    }
    consumers.set(key, prev);
  }

  const items = [...consumers.values()].map((c) => {
    const defCh = c.defaultChannelId ? channelById.get(c.defaultChannelId) : undefined;
    const ovId = overrideByKey.get(c.key) || null;
    const ovCh = ovId ? channelById.get(ovId) : undefined;
    const activeOv = ovCh && ovCh.enabled ? ovCh : null;
    const effectiveCh = activeOv ?? defCh ?? null;
    const unboundLabel = ctx.t('extUnbound');
    const fallbackWarning = ovId && !activeOv ? ctx.t('extFallbackWarn') : null;
    const options = [
      {
        value: 'default',
        label: ctx.t('extFollowDefault', { name: defCh ? defCh.name : c.defaultChannelId || unboundLabel }),
      },
      ...enabledChannels.map((ch) => ({
        value: ch.channelId,
        label: ctx.t('extPinChannel', { name: ch.name, id: ch.channelId }),
      })),
    ];
    return {
      key: c.key,
      fromKind: c.fromKind,
      fromId: c.fromId,
      title: c.title,
      defaultChannelId: c.defaultChannelId,
      defaultChannelName: defCh?.name ?? c.defaultChannelId ?? unboundLabel,
      overrideChannelId: activeOv ? activeOv.channelId : null,
      value: activeOv ? activeOv.channelId : 'default',
      effectiveChannelId: effectiveCh?.channelId ?? '',
      effectiveLabel: effectiveCh ? `🔔 ${effectiveCh.name}` : ctx.t('extUnconfigured'),
      fallbackWarning,
      options,
    };
  });

  return { items, channels: enabledChannels };
}

export async function save_route(ctx: AppContext, input: { consumerKey: string; value: string }) {
  const key = String(input.consumerKey || '').trim();
  const val = String(input.value || '').trim();
  if (!key) throw new Error(ctx.t('errConsumerRequired'));
  if (!val || val === 'default') {
    await ctx.db.exec('DELETE FROM notify_routes WHERE consumer_key=$1', [key]);
  } else {
    const exists = await ctx.db.query('SELECT channel_id FROM notify_channels WHERE channel_id=$1 AND enabled=true', [val], 1);
    if (!exists.rows[0]) throw new Error(ctx.t('errChannelMissing', { id: val }));
    await ctx.db.exec(
      `INSERT INTO notify_routes(consumer_key, channel_id, updated_at)
       VALUES ($1, $2, clock_timestamp())
       ON CONFLICT (consumer_key) DO UPDATE SET channel_id=EXCLUDED.channel_id, updated_at=clock_timestamp()`,
      [key, val],
    );
  }
  const all = await list_routes(ctx);
  const route = all.items.find((x) => x.key === key) ?? null;
  return { ok: true, route };
}

export async function consumer_controls(
  ctx: AppContext,
  input: { consumerKey?: string; capabilities?: string[] } = {},
) {
  const allowNotify =
    !Array.isArray(input.capabilities) || input.capabilities.length === 0 || input.capabilities.includes('notify');
  const key = String(input.consumerKey || '').trim();
  if (!allowNotify || !key) return { controls: [] };
  const all = await list_routes(ctx).catch(() => ({ items: [] as Array<Record<string, Json>> }));
  const found = all.items.find((it) => it.key === key);
  if (!found) return { controls: [] };
  return {
    controls: [
      {
        kind: 'select',
        id: `notify_route_${key}`,
        label: ctx.t('extRouteLabel'),
        badge: found.overrideChannelId ? ctx.t('overridden') : ctx.t('extDefaultBadge'),
        badgeTone: found.overrideChannelId ? 'ok' : 'neutral',
        description: ctx.t('effective', { label: String(found.effectiveLabel ?? '') }),
        value: found.value,
        options: found.options,
        action: `${ctx.appId}.save_route`,
        input: { consumerKey: key },
      },
    ],
  };
}

export async function object_settings(
  ctx: AppContext,
  input: { consumerKey?: string; capabilities?: string[] } = {},
) {
  const allowNotify =
    !Array.isArray(input.capabilities) || input.capabilities.length === 0 || input.capabilities.includes('notify');
  const key = String(input.consumerKey || '').trim();
  if (!allowNotify || !key) return { sections: [] };
  const all = await list_routes(ctx).catch(() => ({ items: [] as Array<Record<string, Json>> }));
  const found = all.items.find((it) => it.key === key);
  if (!found) return { sections: [] };
  return {
    sections: [
      {
        id: `notify_route_sec_${key}`,
        sectionTitle: ctx.t('extRouteLabel'),
        slot: 'automation',
        order: 45,
        rows: [
          {
            id: `notify_route_row_${key}`,
            kind: 'select',
            label: ctx.t('extRouteLabel'),
            description: ctx.t('effective', { label: String(found.effectiveLabel ?? '') }),
            value: found.value,
            options: found.options,
            action: `${ctx.appId}.save_route`,
            input: { consumerKey: key },
          },
        ],
      },
    ],
  };
}
