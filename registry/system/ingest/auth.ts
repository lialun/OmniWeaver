import type { Json, AppContext } from '@omniweaver/sdk';
import {
  acquire_session,
  get_pool_topology,
} from '@omniweaver/apps/accounts';
import { classifyIngestError, type IngestSourceConfig } from '@omniweaver/apps/ingest_sdk';
import type { AuthMode } from './scheduler.ts';

export type AccountsTopologySnapshot = {
  connById: Map<string, Record<string, Json>>;
  siteNameByKey: Map<string, string>;
  poolStatsBySite: Map<string, { total: number; valid: number }>;
};

export async function loadAccountsTopologySnapshot(ctx: AppContext): Promise<AccountsTopologySnapshot> {
  const data = await get_pool_topology(ctx);
  const connById = new Map<string, Record<string, Json>>();
  const siteNameByKey = new Map<string, string>();
  const poolStatsBySite = new Map<string, { total: number; valid: number }>();

  for (const s of data.sites ?? []) {
    siteNameByKey.set(String(s.site_key), String(s.name ?? s.site_key));
  }
  for (const c of data.connections ?? []) {
    const cid = String(c.connection_id);
    const sk = String(c.site_key);
    connById.set(cid, c as Record<string, Json>);
    if (!siteNameByKey.has(sk) && c.site_name) {
      siteNameByKey.set(sk, String(c.site_name));
    }
    const st = poolStatsBySite.get(sk) ?? { total: 0, valid: 0 };
    st.total += 1;
    if (c.status === 'valid') st.valid += 1;
    poolStatsBySite.set(sk, st);
  }
  return { connById, siteNameByKey, poolStatsBySite };
}

export function enrichSourceRowWithAuth(
  row: Record<string, Json>,
  snap: AccountsTopologySnapshot,
): Record<string, Json> {
  const authMode = String(row.auth_mode || 'anonymous');
  const allowAnon = row.allow_anonymous !== false;
  const connId = typeof row.auth_connection_id === 'string' && row.auth_connection_id ? row.auth_connection_id : '';
  const conn = connId ? snap.connById.get(connId) : undefined;
  const rawSiteKey = typeof row.auth_site_key === 'string' && row.auth_site_key ? row.auth_site_key : '';
  const siteKey = rawSiteKey || (conn?.site_key ? String(conn.site_key) : null);
  const pool = siteKey ? (snap.poolStatsBySite.get(siteKey) ?? { total: 0, valid: 0 }) : { total: 0, valid: 0 };

  const errKind = typeof row.last_error_kind === 'string' && row.last_error_kind
    ? row.last_error_kind
    : (row.last_status === 'failed' && row.last_error ? classifyIngestError(String(row.last_error)) : null);

  let needsAuth = false;
  if (authMode === 'pinned') {
    const lastRunMs = row.last_run_at ? Date.parse(String(row.last_run_at)) : NaN;
    const verifiedMs = conn?.last_verified_at ? Date.parse(String(conn.last_verified_at)) : NaN;
    const unrecoveredAuthErr =
      row.last_status === 'failed' &&
      errKind === 'auth' &&
      !(conn?.status === 'valid' && Number.isFinite(verifiedMs) && (!Number.isFinite(lastRunMs) || lastRunMs < verifiedMs));
    needsAuth = !conn || conn.status === 'expired' || conn.status === 'needs_login' || unrecoveredAuthErr;
  } else if (authMode === 'pool') {
    needsAuth = !allowAnon && pool.valid === 0;
  } else {
    needsAuth = !allowAnon;
  }

  return {
    ...row,
    auth_site_key: siteKey,
    auth_site_name: siteKey ? (snap.siteNameByKey.get(siteKey) ?? siteKey) : null,
    auth_status: conn?.status ?? null,
    auth_identity: conn?.identity_label ?? null,
    auth_remark: conn?.remark ?? null,
    auth_last_error: conn?.last_error ?? null,
    pool_valid_count: pool.valid,
    pool_total_count: pool.total,
    needs_auth: needsAuth,
  };
}

export async function resolveSourceExecutionAuth(
  ctx: AppContext,
  source: IngestSourceConfig,
  preferredConnectionId?: string | null,
  allowExpiredRefresh = true,
  options?: {
    excludeConnectionIds?: string[];
    reserve?: boolean;
    spacingFloorMs?: number;
  },
): Promise<{
  connectionId: string | null;
  identity: string | null;
  credentials: Record<string, Json>;
}> {
  const allowAnon = source.allow_anonymous !== false;
  const mode = (source.auth_mode || 'anonymous') as AuthMode;

  const leased = await acquire_session(ctx, {
    siteKey: mode === 'pool' ? (source.auth_site_key?.trim() || '') : (source.auth_site_key?.trim() || null),
    mode,
    connectionId: mode === 'pinned' ? (source.auth_connection_id?.trim() || null) : null,
    preferredConnectionId: preferredConnectionId ?? null,
    excludeConnectionIds: options?.excludeConnectionIds,
    allowAnonymous: allowAnon,
    allowExpiredRefresh,
    respectCooldown: false,
    reserve: options?.reserve ?? !preferredConnectionId,
    spacingFloorMs: options?.spacingFloorMs,
  });

  return {
    connectionId: leased.connectionId,
    identity: leased.identityLabel,
    credentials: leased.credentials,
  };
}
