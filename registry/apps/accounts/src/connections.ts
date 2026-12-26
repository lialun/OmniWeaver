import { randomUUID } from 'node:crypto';
import type { Json, AppContext, RecordHandle } from '@omniweaver/sdk';
import {
  buildCanonicalCookiePayload,
  cookieMatchesTargetDomains,
  extractCookieHeader,
  isTransientError,
  mergeCookieCredentials,
  parseCookieMap,
  type DriverRefreshResult,
  type DriverVerifyResult,
} from '../cookies.ts';
import { cancelQrLoginJob, runDeclarativeQrLogin, type QrLoginSpec } from '../qr_login.ts';
import { dispatchWebLoginInteract, runInteractiveWebLogin, type WebLoginInteractInput, type WebLoginSpec } from '../web_login.ts';
import {
  clearAuthBlockOnLease,
  getLeasePoolMap,
  getRefreshState,
  invokeSiteDriver,
  loadConnAndSite,
  loadRawCredentials,
  RECENT_DEDUP_MS,
  secretKeyFor,
  siteDriverExports,
  type ConnRow,
  type RefreshOutcome,
  type SiteRow,
} from './helpers.ts';

export async function list_sites(ctx: AppContext) {
  const [res, deps] = await Promise.all([
    ctx.db.query(
      'SELECT site_key, name, description, login_methods, site_config, length(driver_code)::int AS driver_code_chars, updated_at FROM account_sites ORDER BY site_key',
      [],
      200,
    ),
    ctx.graph.dependents({ includeOwnedRecords: true }).catch(() => []),
  ]);
  const consumersBySite = new Map<string, Array<{ fromKind: string; fromId: string; recordType: string | null; title: string }>>();
  for (const d of deps) {
    if (d.targetKind !== 'record' || !d.targetId.startsWith('accounts:site:')) continue;
    const sk = d.targetId.slice('accounts:site:'.length);
    const list = consumersBySite.get(sk) ?? [];
    if (!list.some((x) => x.fromId === d.fromId)) {
      list.push({
        fromKind: d.fromKind,
        fromId: d.fromId,
        recordType: d.recordType ?? null,
        title: d.title || d.fromId,
      });
    }
    consumersBySite.set(sk, list);
  }
  const items = res.rows.map((r) => {
    const sk = String(r.site_key || '');
    const consumers = consumersBySite.get(sk) ?? [];
    return { ...r, consumers, consumerCount: consumers.length };
  });
  return { items };
}

export async function get_site(ctx: AppContext, input: { siteKey: string }) {
  const res = await ctx.db.query(
    'SELECT site_key, name, description, driver_code, login_methods, site_config, updated_at FROM account_sites WHERE site_key=$1',
    [input.siteKey],
    1,
  );
  if (!res.rows[0]) throw new Error(`站点未注册: ${input.siteKey}`);
  const site = res.rows[0] as unknown as SiteRow & { updated_at: string };
  const exports = await siteDriverExports(ctx, site).catch((): string[] => []);
  return { ...site, exports };
}

export async function register_site(
  ctx: AppContext,
  input: {
    siteKey: string;
    name: string;
    description?: string;
    driverCode?: string;
    loginMethods?: string[];
    siteConfig?: Record<string, Json>;
  },
) {
  const exRes = await ctx.db.query('SELECT driver_code, login_methods FROM account_sites WHERE site_key=$1', [input.siteKey], 1);
  const finalCode = input.driverCode !== undefined
    ? input.driverCode.trim()
    : String(exRes.rows[0]?.driver_code ?? '').trim();
  if (!finalCode) {
    throw new Error('SITE_DRIVER_REQUIRED: 注册新站点必须提供 driverCode（导出 verify、可选 refresh / qr_login 的 TypeScript 驱动代码）');
  }
  const checked = await ctx.runtime.check(finalCode);
  if (!checked.ok) {
    throw new Error('站点登录驱动代码类型检查失败:\n' + checked.diagnostics.join('\n'));
  }
  const exps = await ctx.runtime.exports(finalCode, { cacheKey: `check_${input.siteKey}` });
  if (!exps.includes('verify')) {
    throw new Error('SITE_DRIVER_INVALID: driverCode 必须导出 export async function verify(ctx, input)');
  }
  const existingMethods = Array.isArray(exRes.rows[0]?.login_methods) ? (exRes.rows[0].login_methods as string[]) : [];
  const methods = Array.isArray(input.loginMethods) && input.loginMethods.length
    ? input.loginMethods
    : (existingMethods.length ? existingMethods : ['token']);
  const savedRec = await ctx.records.save('site', input.siteKey, {
    row: {
      site_key: input.siteKey,
      name: input.name,
      description: input.description ?? '',
      driver_code: finalCode,
      login_methods: methods,
      site_config: input.siteConfig ?? {},
    },
    summary: `Register/update account site "${input.name}" (${input.siteKey})`,
  });
  return { ok: true, siteKey: input.siteKey, recordId: savedRec.recordId, revision: savedRec.revision, exports: exps };
}

export async function list_connections(ctx: AppContext, input: { siteKey?: string }) {
  const sql = input.siteKey
    ? `SELECT c.connection_id, c.site_key, s.name AS site_name, s.description AS site_description, s.login_methods, s.site_config,
              c.remark, c.identity_label, c.method, c.status, c.last_verified_at, c.last_error, c.updated_at
       FROM account_connections c LEFT JOIN account_sites s ON s.site_key = c.site_key
       WHERE c.site_key=$1 ORDER BY c.updated_at DESC`
    : `SELECT c.connection_id, c.site_key, s.name AS site_name, s.description AS site_description, s.login_methods, s.site_config,
              c.remark, c.identity_label, c.method, c.status, c.last_verified_at, c.last_error, c.updated_at
       FROM account_connections c LEFT JOIN account_sites s ON s.site_key = c.site_key
       ORDER BY c.site_key, c.updated_at DESC`;
  const res = await ctx.db.query(sql, input.siteKey ? [input.siteKey] : [], 200);
  return { items: res.rows };
}

export async function save_connection(
  ctx: AppContext,
  input: {
    connectionId?: string;
    siteKey: string;
    remark: string;
    method?: string;
    credentials?: Record<string, Json>;
    config?: Record<string, Json>;
    identityLabel?: string;
    status?: string;
    interactiveLogin?: boolean;
  },
) {
  const connectionId = input.connectionId?.trim() || randomUUID();
  const prevRes = input.connectionId
    ? await ctx.db.query('SELECT status, remark, identity_label FROM account_connections WHERE connection_id=$1', [connectionId], 1)
    : { rows: [] as Array<Record<string, unknown>> };
  const prevRow = prevRes.rows[0];
  const prevStatus = prevRow ? String(prevRow.status || '') : null;

  const secretName = secretKeyFor(connectionId);
  const hasCreds = Boolean(input.credentials && Object.keys(input.credentials).length > 0);
  if (hasCreds) {
    const prevCreds = input.connectionId ? await loadRawCredentials(ctx, secretName) : {};
    const incoming = input.credentials!;
    const nextCreds = ('cookie' in incoming || 'browser_cookies' in incoming)
      ? incoming
      : { ...prevCreds, ...incoming };
    await ctx.secrets.set(secretName, JSON.stringify(nextCreds));
  }
  const updateStatus = hasCreds || Boolean(input.status);
  const status = input.status || (hasCreds ? 'valid' : (prevStatus || 'needs_login'));

  await ctx.db.exec(
    `INSERT INTO account_connections(connection_id, site_key, remark, identity_label, method, secret_name, config_json, status, last_verified_at, last_error, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,CASE WHEN $8='valid' THEN clock_timestamp() ELSE NULL END,NULL,clock_timestamp())
     ON CONFLICT (connection_id) DO UPDATE SET
       remark=EXCLUDED.remark,
       identity_label=COALESCE(EXCLUDED.identity_label, account_connections.identity_label),
       method=COALESCE(EXCLUDED.method, account_connections.method),
       config_json=CASE WHEN $9 THEN EXCLUDED.config_json ELSE account_connections.config_json END,
       status=CASE WHEN $10 THEN EXCLUDED.status ELSE account_connections.status END,
       last_verified_at=CASE WHEN $10 AND EXCLUDED.status='valid' THEN clock_timestamp() ELSE account_connections.last_verified_at END,
       last_error=CASE WHEN $10 AND EXCLUDED.status='valid' THEN NULL ELSE account_connections.last_error END,
       updated_at=clock_timestamp()`,
    [
      connectionId,
      input.siteKey,
      input.remark,
      input.identityLabel ?? null,
      input.method ?? null,
      secretName,
      JSON.stringify(input.config ?? {}),
      status,
      input.config !== undefined,
      updateStatus,
    ],
  );

  if (status === 'valid' && updateStatus) {
    clearAuthBlockOnLease(connectionId);
    if (prevStatus !== 'valid' || input.interactiveLogin) {
      await ctx.events.publish('accounts.connection.available', {
        connectionId,
        siteKey: input.siteKey,
        previousStatus: prevStatus,
        status: 'valid',
        identityLabel: input.identityLabel ?? (prevRow?.identity_label ? String(prevRow.identity_label) : null),
      });
    } else {
      await ctx.events.publish('accounts.connection.profile_updated', {
        connectionId,
        siteKey: input.siteKey,
        status: 'valid',
        remark: input.remark,
        identityLabel: input.identityLabel ?? (prevRow?.identity_label ? String(prevRow.identity_label) : null),
      });
    }
  } else if (prevRow) {
    await ctx.events.publish('accounts.connection.profile_updated', {
      connectionId,
      siteKey: input.siteKey,
      status,
      remark: input.remark,
      identityLabel: input.identityLabel ?? (prevRow?.identity_label ? String(prevRow.identity_label) : null),
    });
  }

  return { ok: true, connectionId, siteKey: input.siteKey, status };
}

export async function delete_connection(ctx: AppContext, input: { connectionId: string }) {
  const res = await ctx.db.query('SELECT site_key, secret_name FROM account_connections WHERE connection_id=$1', [input.connectionId], 1);
  const siteKey = res.rows[0]?.site_key ? String(res.rows[0].site_key) : null;
  if (res.rows[0]?.secret_name) {
    await ctx.secrets.delete(String(res.rows[0].secret_name));
  }
  getLeasePoolMap().delete(input.connectionId);
  getRefreshState().recentOkAt.delete(input.connectionId);
  await ctx.db.exec('DELETE FROM account_connections WHERE connection_id=$1', [input.connectionId]);
  if (siteKey) {
    await ctx.events.publish('accounts.connection.deleted', {
      connectionId: input.connectionId,
      siteKey,
    });
  }
  return { deleted: true, connectionId: input.connectionId };
}

export async function get_credentials(ctx: AppContext, input: { connectionId: string }) {
  const { conn } = await loadConnAndSite(ctx, input.connectionId);
  const credentials = await loadRawCredentials(ctx, conn.secret_name);
  return {
    connectionId: conn.connection_id,
    siteKey: conn.site_key,
    status: conn.status,
    credentials,
    config: conn.config_json ?? {},
  };
}

export async function absorb_cookies(
  ctx: AppContext,
  input: { connectionId: string; setCookies: string[] },
) {
  if (!Array.isArray(input.setCookies) || input.setCookies.length === 0) {
    return { absorbed: false, updatedKeys: [] };
  }
  const { conn } = await loadConnAndSite(ctx, input.connectionId);
  const credentials = await loadRawCredentials(ctx, conn.secret_name);
  const merged = mergeCookieCredentials(credentials, input.setCookies);
  if (!merged.changed) {
    return { absorbed: false, updatedKeys: [] };
  }
  await ctx.secrets.set(conn.secret_name, JSON.stringify(merged.credentials));
  await ctx.db.exec('UPDATE account_connections SET updated_at=clock_timestamp() WHERE connection_id=$1', [conn.connection_id]);
  return { absorbed: true, updatedKeys: merged.updatedKeys };
}

export async function verify(ctx: AppContext, input: { connectionId: string }) {
  const { conn, site } = await loadConnAndSite(ctx, input.connectionId);
  const prevStatus = conn.status;
  const credentials = await loadRawCredentials(ctx, conn.secret_name);
  let result: DriverVerifyResult;
  try {
    result = await invokeSiteDriver<DriverVerifyResult>(ctx, site, 'verify', {
      credentials,
      siteConfig: site.site_config ?? {},
      connectionConfig: conn.config_json ?? {},
    });
  } catch (err) {
    if (isTransientError(err)) {
      return {
        connectionId: conn.connection_id,
        siteKey: conn.site_key,
        valid: conn.status === 'valid',
        transient: true,
        status: conn.status,
        identityLabel: conn.identity_label,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  }

  if (!result.valid && result.transient) {
    return {
      connectionId: conn.connection_id,
      siteKey: conn.site_key,
      valid: conn.status === 'valid',
      transient: true,
      status: conn.status,
      identityLabel: conn.identity_label,
      error: result.error ?? '上游临时不可用',
    };
  }

  if (result.valid && result.credentials && Object.keys(result.credentials).length > 0) {
    await ctx.secrets.set(conn.secret_name, JSON.stringify(result.credentials));
  }
  const isPendingInteractive = !result.valid && Boolean(result.pendingInteractiveAuth);
  const nextStatus = result.valid ? 'valid' : (isPendingInteractive ? 'needs_login' : 'expired');
  const dbErrorMsg = result.valid
    ? null
    : (result.error ?? (isPendingInteractive ? '前置密钥已配置，请继续完成交互式授权' : '校验未通过'));
  const nextIdent = result.identityLabel ?? conn.identity_label ?? null;

  await ctx.db.exec(
    `UPDATE account_connections
     SET status=$2,
         identity_label=COALESCE($3, identity_label),
         last_verified_at=CASE WHEN $2='valid' THEN clock_timestamp() ELSE last_verified_at END,
         last_error=$4,
         updated_at=clock_timestamp()
     WHERE connection_id=$1`,
    [conn.connection_id, nextStatus, result.identityLabel ?? null, dbErrorMsg],
  );

  // Strict Edge-Triggered Events: routine verification of an already-valid connection does NOT wake consumers!
  if (result.valid) {
    clearAuthBlockOnLease(conn.connection_id);
    if (prevStatus !== 'valid') {
      await ctx.events.publish('accounts.connection.available', {
        connectionId: conn.connection_id,
        siteKey: conn.site_key,
        previousStatus: prevStatus,
        status: 'valid',
        identityLabel: nextIdent,
      });
    } else if (result.identityLabel && result.identityLabel !== conn.identity_label) {
      await ctx.events.publish('accounts.connection.profile_updated', {
        connectionId: conn.connection_id,
        siteKey: conn.site_key,
        status: 'valid',
        identityLabel: nextIdent,
      });
    }
  } else if (nextStatus === 'expired' && prevStatus !== 'expired') {
    getRefreshState().recentOkAt.delete(conn.connection_id);
    await ctx.events.publish('accounts.connection.expired', {
      connectionId: conn.connection_id,
      siteKey: conn.site_key,
      error: dbErrorMsg,
    });
  }

  return {
    connectionId: conn.connection_id,
    siteKey: conn.site_key,
    valid: Boolean(result.valid),
    ...(isPendingInteractive ? { pendingInteractiveAuth: true } : {}),
    status: nextStatus,
    identityLabel: nextIdent,
    error: result.error ?? null,
  };
}

export async function refresh(
  ctx: AppContext,
  input: { connectionId: string; force?: boolean },
): Promise<RefreshOutcome> {
  const connectionId = String(input.connectionId || '').trim();
  if (!connectionId) throw new Error('缺少 connectionId');

  const state = getRefreshState();

  if (!input.force) {
    const recent = state.recentOkAt.get(connectionId);
    if (recent && Date.now() - recent.at < RECENT_DEDUP_MS) {
      const { conn } = await loadConnAndSite(ctx, connectionId);
      return {
        connectionId,
        siteKey: conn.site_key,
        refreshed: true,
        supported: true,
        cached: true,
        identityLabel: recent.identityLabel ?? conn.identity_label,
        error: null,
      };
    }
  }

  const existing = state.inFlight.get(connectionId);
  if (existing) {
    return existing;
  }

  const task = (async (): Promise<RefreshOutcome> => {
    const { conn, site } = await loadConnAndSite(ctx, connectionId);
    const prevStatus = conn.status;
    const credentials = await loadRawCredentials(ctx, conn.secret_name);
    if (!Object.keys(credentials).length) {
      return { connectionId, siteKey: conn.site_key, refreshed: false, supported: true, error: '尚未保存任何凭据' };
    }

    const exps = await siteDriverExports(ctx, site).catch((): string[] => []);
    if (!exps.includes('refresh')) {
      return { connectionId, siteKey: conn.site_key, refreshed: false, supported: false, error: null };
    }
    let result: DriverRefreshResult;
    try {
      result = await invokeSiteDriver<DriverRefreshResult>(ctx, site, 'refresh', {
        credentials,
        siteConfig: site.site_config ?? {},
        connectionConfig: conn.config_json ?? {},
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isTransientError(err)) {
        return { connectionId, siteKey: conn.site_key, refreshed: false, supported: true, transient: true, error: msg };
      }
      return { connectionId, siteKey: conn.site_key, refreshed: false, supported: true, error: msg };
    }

    if (result.refreshed) {
      if (result.credentials && Object.keys(result.credentials).length > 0) {
        await ctx.secrets.set(conn.secret_name, JSON.stringify(result.credentials));
      }
      const ident = result.identityLabel ?? conn.identity_label ?? null;
      await ctx.db.exec(
        `UPDATE account_connections
         SET status='valid',
             identity_label=COALESCE($2, identity_label),
             last_verified_at=clock_timestamp(),
             last_error=NULL,
             updated_at=clock_timestamp()
         WHERE connection_id=$1`,
        [conn.connection_id, ident],
      );
      state.recentOkAt.set(connectionId, { at: Date.now(), identityLabel: ident });
      clearAuthBlockOnLease(connectionId);

      // Routine silent keepalive on an already-valid session MUST NOT broadcast availability events!
      const recovered = prevStatus !== 'valid';
      if (recovered) {
        await ctx.events.publish('accounts.connection.available', {
          connectionId: conn.connection_id,
          siteKey: conn.site_key,
          previousStatus: prevStatus,
          status: 'valid',
          identityLabel: ident,
        });
      }
      return {
        connectionId: conn.connection_id,
        siteKey: conn.site_key,
        refreshed: true,
        supported: true,
        recoveredFromNonValid: recovered,
        identityLabel: ident,
        error: null,
      };
    }

    if (result.transient) {
      return {
        connectionId: conn.connection_id,
        siteKey: conn.site_key,
        refreshed: false,
        supported: true,
        transient: true,
        error: result.error ?? '续签遇到临时网络异常',
      };
    }

    if (result.invalid) {
      const errMsg = (result.error || '刷新凭据已失效，请重新登录').slice(0, 300);
      await ctx.db.exec(
        `UPDATE account_connections SET status='expired', last_error=$2, updated_at=clock_timestamp() WHERE connection_id=$1`,
        [conn.connection_id, errMsg],
      );
      state.recentOkAt.delete(conn.connection_id);
      if (prevStatus !== 'expired') {
        await ctx.events.publish('accounts.connection.expired', {
          connectionId: conn.connection_id,
          siteKey: conn.site_key,
          error: errMsg,
        });
      }
    }

    return {
      connectionId: conn.connection_id,
      siteKey: conn.site_key,
      refreshed: false,
      supported: true,
      error: result.error ?? null,
    };
  })();

  state.inFlight.set(connectionId, task);
  try {
    return await task;
  } finally {
    state.inFlight.delete(connectionId);
  }
}

export async function start_qr_login(ctx: AppContext, input: { connectionId: string; jobId: string }) {
  const { conn, site } = await loadConnAndSite(ctx, input.connectionId);
  const prevStatus = conn.status;
  const rawQrSpec = site.site_config && typeof site.site_config === 'object'
    ? (site.site_config as Record<string, unknown>).qrLogin
    : null;

  let result: { ok: boolean; cancelled?: boolean; credentials?: Record<string, Json>; identityLabel?: string; error?: string };
  if (rawQrSpec && typeof rawQrSpec === 'object') {
    result = await runDeclarativeQrLogin(ctx, {
      jobId: input.jobId,
      siteName: site.name,
      spec: rawQrSpec as unknown as QrLoginSpec,
      verifyCandidate: async (candidateCreds) => {
        try {
          const v = await invokeSiteDriver<DriverVerifyResult>(ctx, site, 'verify', {
            credentials: candidateCreds,
            siteConfig: site.site_config ?? {},
            connectionConfig: conn.config_json ?? {},
          });
          return { valid: Boolean(v.valid), identityLabel: v.identityLabel, credentials: v.credentials, error: v.error };
        } catch (err) {
          return { valid: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    });
  } else {
    const existingCreds = await loadRawCredentials(ctx, conn.secret_name);
    result = await invokeSiteDriver<{ ok: boolean; cancelled?: boolean; credentials?: Record<string, Json>; identityLabel?: string; error?: string }>(
      ctx,
      site,
      'qr_login',
      {
        jobId: input.jobId,
        credentials: existingCreds,
        siteConfig: site.site_config ?? {},
        connectionConfig: conn.config_json ?? {},
      },
    );
    if (result.ok && result.credentials) {
      result.credentials = { ...existingCreds, ...result.credentials };
    }
  }

  if (result.cancelled) {
    return { ok: false, cancelled: true };
  }

  if (result.ok && result.credentials) {
    await ctx.secrets.set(conn.secret_name, JSON.stringify(result.credentials));
    await ctx.db.exec(
      `UPDATE account_connections SET status='valid', method='qr', identity_label=COALESCE($2, identity_label), last_verified_at=clock_timestamp(), last_error=NULL, updated_at=clock_timestamp() WHERE connection_id=$1`,
      [conn.connection_id, result.identityLabel ?? null],
    );
    clearAuthBlockOnLease(conn.connection_id);
    await ctx.events.publish(`accounts.qr.${input.jobId}`, { type: 'done', ok: true, identityLabel: result.identityLabel ?? null });
    await ctx.events.publish('accounts.connection.available', {
      connectionId: conn.connection_id,
      siteKey: conn.site_key,
      previousStatus: prevStatus,
      status: 'valid',
      identityLabel: result.identityLabel ?? conn.identity_label ?? null,
    });
  } else {
    await ctx.events.publish(`accounts.qr.${input.jobId}`, { type: 'done', ok: false, error: result.error ?? '扫码未完成' });
  }
  return result;
}

export async function login_interact(
  ctx: AppContext,
  input: { jobId: string; command: string },
) {
  const jobId = String(input.jobId || '').trim();
  const command = String(input.command || '').trim();
  if (!jobId || !command) throw new Error('缺少 jobId 或 command');
  if (command === 'cancel') {
    cancelQrLoginJob(jobId);
  }
  await ctx.events.publish(`accounts.qr.cmd.${jobId}`, { command });
  return { ok: true, jobId, command };
}

export async function run_keepalive(ctx: AppContext, input?: { force?: boolean }) {
  const force = Boolean(input?.force);
  const res = await ctx.db.query(
    'SELECT c.connection_id, c.site_key, c.status, c.last_verified_at, s.site_config FROM account_connections c JOIN account_sites s ON s.site_key = c.site_key WHERE c.status IN ($1, $2) ORDER BY c.updated_at ASC',
    ['valid', 'expired'],
    200,
  );
  const now = Date.now();
  const checked: Array<{ connectionId: string; siteKey: string; refreshed: boolean; recovered?: boolean; transient?: boolean; error: string | null }> = [];
  for (const raw of res.rows) {
    const row = raw as unknown as { connection_id: string; site_key: string; status: string; last_verified_at: string | null; site_config: Record<string, Json> | null };
    const cfg = (row.site_config && typeof row.site_config === 'object') ? row.site_config : {};
    const intervalMin = Number(cfg.keepaliveIntervalMinutes ?? 0);
    const sessionKind = String(cfg.sessionKind ?? '');
    if (!intervalMin || intervalMin <= 0) continue;
    if (row.status === 'expired') {
      if (sessionKind !== 'refresh_token' || !row.last_verified_at) continue;
    }
    if (!force && row.status === 'valid' && row.last_verified_at) {
      const ageMin = (now - new Date(row.last_verified_at).getTime()) / 60_000;
      if (ageMin < intervalMin) continue;
    }
    const out = await refresh(ctx, { connectionId: row.connection_id, force });
    if (!out.supported) continue;
    checked.push({
      connectionId: row.connection_id,
      siteKey: row.site_key,
      refreshed: out.refreshed,
      ...(out.recoveredFromNonValid ? { recovered: true } : {}),
      ...(out.transient ? { transient: true } : {}),
      error: out.error,
    });
  }
  return { ok: true, checkedCount: checked.length, items: checked };
}

export async function start_web_login(ctx: AppContext, input: { connectionId: string; jobId: string }) {
  const { conn, site } = await loadConnAndSite(ctx, input.connectionId);
  const prevStatus = conn.status;
  const rawWeb = site.site_config && typeof site.site_config === 'object' ? (site.site_config as Record<string, unknown>).webLogin : null;
  if (!rawWeb || typeof rawWeb !== 'object') {
    const msg = `站点「${site.name}」未配置在线网页登录参数 (siteConfig.webLogin)`;
    await ctx.events.publish(`accounts.web.${input.jobId}`, { type: 'done', ok: false, error: msg });
    return { ok: false, error: msg };
  }
  const spec = rawWeb as unknown as WebLoginSpec;
  const result = await runInteractiveWebLogin(ctx, {
    jobId: input.jobId,
    siteName: site.name,
    spec,
    verifyCandidate: async (candidateCreds) => {
      try {
        const v = await invokeSiteDriver<DriverVerifyResult>(ctx, site, 'verify', {
          credentials: candidateCreds,
          siteConfig: site.site_config ?? {},
          connectionConfig: conn.config_json ?? {},
        });
        return { valid: Boolean(v.valid), identityLabel: v.identityLabel, credentials: v.credentials, error: v.error };
      } catch (err) {
        return { valid: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });

  if (result.ok && result.credentials) {
    await ctx.secrets.set(conn.secret_name, JSON.stringify(result.credentials));
    await ctx.db.exec(
      `UPDATE account_connections
       SET status='valid', method='web', identity_label=COALESCE($2, identity_label),
           last_verified_at=clock_timestamp(), last_error=NULL, updated_at=clock_timestamp()
       WHERE connection_id=$1`,
      [conn.connection_id, result.identityLabel ?? null],
    );
    clearAuthBlockOnLease(conn.connection_id);
    await ctx.events.publish(`accounts.web.${input.jobId}`, {
      type: 'done',
      ok: true,
      identityLabel: result.identityLabel ?? null,
    });
    await ctx.events.publish('accounts.connection.available', {
      connectionId: conn.connection_id,
      siteKey: conn.site_key,
      previousStatus: prevStatus,
      status: 'valid',
      identityLabel: result.identityLabel ?? conn.identity_label ?? null,
    });
  } else {
    await ctx.events.publish(`accounts.web.${input.jobId}`, {
      type: 'done',
      ok: false,
      error: result.error ?? '在线网页登录未完成',
    });
  }
  return result;
}

export async function web_login_interact(_ctx: AppContext, input: WebLoginInteractInput) {
  return dispatchWebLoginInteract(input);
}

export async function sync_browser_cookies(
  ctx: AppContext,
  input: {
    connectionId?: string;
    siteKey: string;
    remark?: string;
    cookieHeader: string;
    browserCookies?: Array<Record<string, Json>>;
    browserUserAgent?: string;
  },
) {
  const siteKey = String(input.siteKey || '').trim();
  const sRes = await ctx.db.query('SELECT site_key, name, description, driver_code, login_methods, site_config FROM account_sites WHERE site_key=$1', [siteKey], 1);
  if (!sRes.rows[0]) throw new Error(`站点未注册: ${siteKey}`);
  const site = sRes.rows[0] as unknown as SiteRow;

  const rawHeader = String(input.cookieHeader || '').trim();
  const rawBrowserCookies = Array.isArray(input.browserCookies) ? input.browserCookies : [];
  if (!rawHeader && !rawBrowserCookies.length) {
    return { ok: false, valid: false, siteKey, error: '当前浏览器尚未登录该网站' };
  }

  const scfg = site.site_config as Record<string, unknown> | undefined;
  const webDomains = (scfg?.webLogin as { cookieDomains?: string[] } | undefined)?.cookieDomains;
  const qrDomains = (scfg?.qrLogin as { cookieDomains?: string[] } | undefined)?.cookieDomains;
  const preferredDomains = Array.isArray(webDomains) ? webDomains : (Array.isArray(qrDomains) ? qrDomains : []);
  const { cookieHeader, sortedBrowserCookies } = buildCanonicalCookiePayload(rawHeader, rawBrowserCookies, preferredDomains);

  const candidateCreds: Record<string, Json> = {
    cookie: cookieHeader,
    ...(sortedBrowserCookies.length ? { browser_cookies: sortedBrowserCookies } : {}),
  };

  const diagCookieNames = [...parseCookieMap(cookieHeader).keys()];
  const diagDomains = [...new Set(sortedBrowserCookies.map((c) => String(c.domain || '')).filter(Boolean))];
  const connCfg: Record<string, Json> = {};
  if (typeof input.browserUserAgent === 'string' && input.browserUserAgent.trim()) {
    connCfg.userAgent = input.browserUserAgent.trim();
  }

  let vRes: DriverVerifyResult;
  try {
    vRes = await invokeSiteDriver<DriverVerifyResult>(ctx, site, 'verify', {
      credentials: candidateCreds,
      siteConfig: site.site_config ?? {},
      connectionConfig: connCfg,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await ctx.events.publish('accounts.sync.diagnostic', {
      siteKey,
      valid: false,
      cookieCount: diagCookieNames.length,
      cookieNames: diagCookieNames,
      cookieDomains: diagDomains,
      error: errMsg,
    }).catch(() => {});
    return {
      ok: false,
      valid: false,
      transient: isTransientError(err),
      siteKey,
      error: errMsg,
    };
  }

  if (!vRes.valid) {
    const failErr = vRes.error || '当前浏览器中的登录态未生效或已过期';
    await ctx.events.publish('accounts.sync.diagnostic', {
      siteKey,
      valid: false,
      transient: Boolean(vRes.transient),
      cookieCount: diagCookieNames.length,
      cookieNames: diagCookieNames,
      cookieDomains: diagDomains,
      error: failErr,
    }).catch(() => {});
    if (input.connectionId?.trim() && !vRes.transient) {
      await ctx.db.exec(
        'UPDATE account_connections SET last_error=$2, updated_at=clock_timestamp() WHERE connection_id=$1',
        [input.connectionId.trim(), failErr],
      ).catch(() => {});
    }
    return {
      ok: false,
      valid: false,
      transient: Boolean(vRes.transient),
      siteKey,
      error: failErr,
    };
  }

  let targetConnId = input.connectionId?.trim() || '';
  let targetRemark = input.remark?.trim() || '';
  if (!targetConnId) {
    const existing = await ctx.db.query(
      "SELECT connection_id, remark, status FROM account_connections WHERE site_key=$1 ORDER BY CASE WHEN status <> 'valid' THEN 0 ELSE 1 END ASC, updated_at DESC",
      [siteKey],
      5,
    );
    if (existing.rows[0]) {
      targetConnId = String(existing.rows[0].connection_id);
      targetRemark = targetRemark || String(existing.rows[0].remark || site.name);
    }
  }
  if (!targetRemark) targetRemark = vRes.identityLabel ? `${site.name} (${vRes.identityLabel})` : site.name;

  const finalCreds = (vRes.credentials && typeof vRes.credentials === 'object') ? vRes.credentials : candidateCreds;

  const saved = await save_connection(ctx, {
    connectionId: targetConnId || undefined,
    siteKey,
    remark: targetRemark,
    method: 'extension',
    credentials: finalCreds,
    identityLabel: vRes.identityLabel,
    status: 'valid',
    interactiveLogin: true,
  });

  return {
    ok: true,
    valid: true,
    connectionId: saved.connectionId,
    siteKey,
    identityLabel: vRes.identityLabel ?? null,
  };
}
