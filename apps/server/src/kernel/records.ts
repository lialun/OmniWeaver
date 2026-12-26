import type { Database, SqlSession } from '../persistence/database.ts';
import { DATA_SCHEMA, quoteIdent } from '../db/service.ts';
import {
  extractSubscriptionDependencies,
  type EventBus,
  type EventSubscriptionFilter,
} from '../events/bus.ts';
import type { AppManifest, AppRecordType, JsonValue, RecordRefOnDelete } from '../apps/contracts.ts';
import { scanHtmlDependencies, scanTypeScriptSource } from '../apps/compiler.ts';
import { normalizeLocaleTag, resolveLocalizedText } from '../apps/i18n.ts';
import type { AuditService } from './audit.ts';
import type { GraphService, OutgoingEdgeInput } from './graph.ts';
import {
  ConfirmationTokenStore,
  formatRecordId,
  isRecordHandle,
  parseRecordId,
  type RecordHandle,
} from './ids.ts';
import { assertCanUseRecord, type Principal } from './principal.ts';

export type StoredRecordMeta = {
  id: string;
  hostApp: string;
  recordType: string;
  tableName: string;
  recordKey: string;
  title: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type RecordSnapshot = {
  row: Record<string, JsonValue>;
  children: Record<string, Array<Record<string, JsonValue>>>;
};

export type RecordInspectNavigate = {
  route: string;
  params: Record<string, JsonValue>;
};

export type RecordContainedApp = {
  appId: string;
  title: string;
};

export type RecordReferenceResolution = 'detach' | 'set_null' | 'cascade' | 'restrict';

export type RecordReferenceReasonKind =
  | 'subscription_multi'
  | 'subscription_exclusive'
  | 'ref_multi'
  | 'ref_nullable'
  | 'ref_cascade'
  | 'ref_required'
  | 'code_import'
  | 'app_trigger';

export type RecordReferenceItem = {
  fromKind: 'app' | 'record';
  fromId: string;
  appId: string;
  appTitle: string;
  recordType?: string;
  recordTypeTitle?: string;
  recordKey?: string;
  title: string;
  via: string;
  reasonKind: RecordReferenceReasonKind;
  resolution: RecordReferenceResolution;
  defaultChecked: boolean;
  totalTargetsCount?: number;
  field?: string;
  lockedDownstreamCount?: number;
  inspectNavigate: RecordInspectNavigate | null;
};

export class RecordError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function readNestedField(obj: Record<string, unknown>, fieldPath: string): unknown {
  const parts = fieldPath.split('.').filter(Boolean);
  let cur: unknown = obj;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (typeof cur === 'string' && i > 0) {
      try {
        cur = JSON.parse(cur);
      } catch {
        return undefined;
      }
    }
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[p];
    if (typeof cur === 'string' && i < parts.length - 1) {
      try {
        cur = JSON.parse(cur);
      } catch {
        return undefined;
      }
    }
  }
  return cur;
}

function mutateNestedField(
  obj: Record<string, JsonValue>,
  fieldPath: string,
  mutator: (cur: unknown) => { changed: boolean; next: JsonValue },
): boolean {
  const parts = fieldPath.split('.').filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.length === 1) {
    const k = parts[0]!;
    const res = mutator(obj[k]);
    if (res.changed) obj[k] = res.next;
    return res.changed;
  }
  const rootKey = parts[0]!;
  const rootRaw = obj[rootKey];
  const wasString = typeof rootRaw === 'string';
  let rootObj: Record<string, JsonValue> | null = null;
  if (wasString) {
    try {
      const parsed = JSON.parse(rootRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rootObj = parsed as Record<string, JsonValue>;
      }
    } catch {
      return false;
    }
  } else if (rootRaw && typeof rootRaw === 'object' && !Array.isArray(rootRaw)) {
    rootObj = JSON.parse(JSON.stringify(rootRaw)) as Record<string, JsonValue>;
  }
  if (!rootObj) return false;

  let cur: Record<string, JsonValue> = rootObj;
  for (let i = 1; i < parts.length - 1; i++) {
    const p = parts[i]!;
    const child = cur[p];
    if (!child || typeof child !== 'object' || Array.isArray(child)) return false;
    cur = child as Record<string, JsonValue>;
  }
  const leaf = parts[parts.length - 1]!;
  const res = mutator(cur[leaf]);
  if (!res.changed) return false;
  cur[leaf] = res.next;
  obj[rootKey] = wasString ? JSON.stringify(rootObj) : rootObj;
  return true;
}

function matchesRefItem(
  item: unknown,
  targetApp: string,
  targetType: string,
  targetRecordId: string,
): boolean {
  if (typeof item === 'string' && item.trim()) {
    const trimmed = item.trim();
    try {
      const resolved = trimmed.includes(':')
        ? parseRecordId(trimmed).id
        : formatRecordId(targetApp, targetType, trimmed);
      return resolved === targetRecordId;
    } catch {
      return false;
    }
  }
  if (isRecordHandle(item)) {
    return item.id === targetRecordId;
  }
  return false;
}

function buildAppInspectNavigate(appId: string, manifest?: AppManifest): RecordInspectNavigate {
  const sb = manifest?.contributes?.sidebar?.find((s) => Boolean(s.entry));
  if (sb) {
    return { route: `app:${appId}:${sb.id}`, params: {} };
  }
  const st = manifest?.contributes?.settings?.[0];
  if (st) {
    return { route: 'settings', params: { tab: st.group } };
  }
  return { route: 'apps', params: { detail: appId } };
}

function buildRecordInspectNavigate(
  hostApp: string,
  manifest: AppManifest | undefined,
  spec: AppRecordType | undefined,
  recordType: string,
  recordKey: string,
): RecordInspectNavigate {
  if (spec?.inspectRoute) {
    const params: Record<string, JsonValue> = { ...(spec.inspectRoute.params ?? {}) };
    if (spec.inspectRoute.keyParam) {
      params[spec.inspectRoute.keyParam] = recordKey;
    }
    return { route: spec.inspectRoute.route, params };
  }
  const sb = manifest?.contributes?.sidebar?.find((s) => Boolean(s.entry));
  if (sb) {
    return {
      route: `app:${hostApp}:${sb.id}`,
      params: { [spec?.keyColumn ?? 'recordKey']: recordKey, recordType, recordKey },
    };
  }
  const st = manifest?.contributes?.settings?.[0];
  if (st) {
    return {
      route: 'settings',
      params: { tab: st.group, [spec?.keyColumn ?? 'recordKey']: recordKey, recordType, recordKey },
    };
  }
  return { route: 'apps', params: { detail: hostApp } };
}

function parseSubscriptionFilterValue(subRaw: JsonValue | undefined): {
  filter: EventSubscriptionFilter | null;
  wasString: boolean;
} {
  if (typeof subRaw === 'string' && subRaw.trim()) {
    try {
      const parsed = JSON.parse(subRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { filter: parsed as EventSubscriptionFilter, wasString: true };
      }
    } catch {
      return { filter: null, wasString: true };
    }
  }
  if (subRaw && typeof subRaw === 'object' && !Array.isArray(subRaw)) {
    return {
      filter: JSON.parse(JSON.stringify(subRaw)) as EventSubscriptionFilter,
      wasString: false,
    };
  }
  return { filter: null, wasString: false };
}

function analyzeAndDetachSubscriptionFilter(
  filter: EventSubscriptionFilter,
  targetRecordId: string,
): {
  mentioned: boolean;
  exclusive: boolean;
  totalTargetsCount: number;
  nextFilter: EventSubscriptionFilter;
} {
  const nextFilter: EventSubscriptionFilter = JSON.parse(JSON.stringify(filter));
  let mentioned = false;
  let exclusive = false;
  let totalTargetsCount = 0;

  for (const key of ['record', 'origin'] as const) {
    const raw = nextFilter[key];
    if (raw === undefined) continue;
    const list = (Array.isArray(raw) ? raw : [raw]).map((s) => String(s));
    const matches = list.some((s) => s.trim() === targetRecordId);
    if (!matches) continue;
    mentioned = true;
    totalTargetsCount = Math.max(totalTargetsCount, list.length);
    const remaining = list.filter((s) => s.trim() !== targetRecordId);
    if (remaining.length === 0) {
      exclusive = true;
    } else {
      nextFilter[key] = Array.isArray(raw) ? remaining : remaining[0];
    }
  }

  return { mentioned, exclusive, totalTargetsCount, nextFilter };
}

function stripAuditTimestamps(row: Record<string, unknown>): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === 'created_at' || k === 'updated_at') continue;
    out[k] = (v instanceof Date ? v.toISOString() : v) as JsonValue;
  }
  return out;
}

export function createRecordService(deps: {
  db: Database;
  graph: GraphService;
  audit: AuditService;
  eventBus: EventBus;
  confirmTokens: ConfirmationTokenStore;
  getAppManifest: (appId: string) => Promise<AppManifest | undefined>;
  appExists: (appId: string) => Promise<boolean>;
}) {
  const { db, graph, audit, eventBus, confirmTokens } = deps;

  function rowToMeta(r: Record<string, unknown>): StoredRecordMeta {
    return {
      id: String(r.id),
      hostApp: String(r.host_app),
      recordType: String(r.record_type),
      tableName: String(r.table_name),
      recordKey: String(r.record_key),
      title: String(r.title ?? ''),
      revision: Number(r.revision ?? 1),
      createdAt: new Date(r.created_at as string).toISOString(),
      updatedAt: new Date(r.updated_at as string).toISOString(),
    };
  }

  async function findRecordTypeSpec(
    hostApp: string,
    recordType: string,
    runner?: SqlSession,
  ): Promise<AppRecordType> {
    let manifest = await deps.getAppManifest(hostApp);
    if (!manifest && runner) {
      const txRes = await runner.query(`SELECT files FROM public.platform_apps WHERE id = $1`, [hostApp]);
      if (txRes.rows[0]?.files && typeof (txRes.rows[0].files as Record<string, unknown>)['manifest.json'] === 'string') {
        try {
          manifest = JSON.parse((txRes.rows[0].files as Record<string, string>)['manifest.json']!) as AppManifest;
        } catch {
          manifest = undefined;
        }
      }
    }
    if (!manifest) {
      throw new RecordError('APP_NOT_FOUND', `宿主应用不存在: ${hostApp}`);
    }
    const spec = manifest.recordTypes?.find((rt) => rt.type === recordType);
    if (!spec) {
      throw new RecordError(
        'RECORD_TYPE_NOT_DECLARED',
        `应用 "${hostApp}" 未在 manifest.recordTypes 中声明配置类型 "${recordType}"。`,
      );
    }
    return spec;
  }

  async function readHostTableSnapshot(
    runner: SqlSession,
    spec: AppRecordType,
    recordKey: string,
  ): Promise<RecordSnapshot> {
    const fqParent = `${DATA_SCHEMA}.${quoteIdent(spec.table)}`;
    const parentRes = await runner.query(
      `SELECT * FROM ${fqParent} WHERE ${quoteIdent(spec.keyColumn)} = $1`,
      [recordKey],
    );
    if (!parentRes.rows[0]) {
      throw new RecordError(
        'RECORD_ROW_NOT_FOUND',
        `宿主表 ${spec.table} 中不存在主键 ${spec.keyColumn}="${recordKey}" 的记录。`,
      );
    }
    const row = stripAuditTimestamps(parentRes.rows[0]);
    const children: Record<string, Array<Record<string, JsonValue>>> = {};
    for (const child of spec.childTables ?? []) {
      const fqChild = `${DATA_SCHEMA}.${quoteIdent(child.table)}`;
      const orderClause = child.orderBy ? ` ORDER BY ${quoteIdent(child.orderBy)} ASC` : '';
      const childRes = await runner.query(
        `SELECT * FROM ${fqChild} WHERE ${quoteIdent(child.foreignKey)} = $1${orderClause}`,
        [recordKey],
      );
      children[child.table] = childRes.rows.map(stripAuditTimestamps);
    }
    return { row, children };
  }

  async function writeHostTableSnapshot(
    tx: SqlSession,
    spec: AppRecordType,
    recordKey: string,
    snapshot: RecordSnapshot,
  ): Promise<void> {
    const parentRow: Record<string, JsonValue> = {
      ...snapshot.row,
      [spec.keyColumn]: recordKey,
    };
    const cols = Object.keys(parentRow);
    const colIdents = cols.map(quoteIdent);
    const placeholders = cols.map((_, idx) => `$${idx + 1}`);
    const vals = cols.map((c) => {
      const val = parentRow[c];
      return val !== null && typeof val === 'object' ? JSON.stringify(val) : val;
    });
    const updateCols = cols.filter((c) => c !== spec.keyColumn);
    const fqParent = `${DATA_SCHEMA}.${quoteIdent(spec.table)}`;

    if (updateCols.length > 0) {
      const setSql = [
        ...updateCols.map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`),
        `updated_at = clock_timestamp()`,
      ].join(', ');
      await tx.query(
        `INSERT INTO ${fqParent} (${colIdents.join(', ')})
         VALUES (${placeholders.join(', ')})
         ON CONFLICT (${quoteIdent(spec.keyColumn)}) DO UPDATE SET ${setSql}`,
        vals,
      );
    } else {
      await tx.query(
        `INSERT INTO ${fqParent} (${colIdents.join(', ')})
         VALUES (${placeholders.join(', ')})
         ON CONFLICT (${quoteIdent(spec.keyColumn)}) DO NOTHING`,
        vals,
      );
    }

    for (const child of spec.childTables ?? []) {
      if (!(child.table in (snapshot.children ?? {}))) continue;
      const fqChild = `${DATA_SCHEMA}.${quoteIdent(child.table)}`;
      await tx.query(`DELETE FROM ${fqChild} WHERE ${quoteIdent(child.foreignKey)} = $1`, [recordKey]);
      for (const rawChildRow of snapshot.children[child.table] ?? []) {
        const childRow: Record<string, JsonValue> = {
          ...rawChildRow,
          [child.foreignKey]: recordKey,
        };
        const cCols = Object.keys(childRow);
        const cPlaceholders = cCols.map((_, idx) => `$${idx + 1}`);
        const cVals = cCols.map((c) => {
          const val = childRow[c];
          return val !== null && typeof val === 'object' ? JSON.stringify(val) : val;
        });
        await tx.query(
          `INSERT INTO ${fqChild} (${cCols.map(quoteIdent).join(', ')})
           VALUES (${cPlaceholders.join(', ')})`,
          cVals,
        );
      }
    }
  }

  async function extractSnapshotEdges(
    tx: SqlSession,
    hostApp: string,
    recordId: string,
    spec: AppRecordType,
    snapshot: RecordSnapshot,
  ): Promise<OutgoingEdgeInput[]> {
    const edges: OutgoingEdgeInput[] = [{ toKind: 'app', toId: hostApp, via: 'host' }];

    const collectRefField = (
      sourceObj: Record<string, JsonValue>,
      field: string,
      targetTypeSpec: string,
    ) => {
      const val = readNestedField(sourceObj as Record<string, unknown>, field);
      if (val === null || val === undefined || val === '') return;
      const [targetApp, targetType] = targetTypeSpec.split(':');
      const items = Array.isArray(val) ? val : [val];
      for (const item of items) {
        if (typeof item === 'string' && item.trim()) {
          const targetRecId = item.includes(':')
            ? parseRecordId(item.trim()).id
            : formatRecordId(targetApp, targetType, item.trim());
          edges.push({ toKind: 'record', toId: targetRecId, via: `ref:${field}` });
        } else if (isRecordHandle(item)) {
          edges.push({ toKind: 'record', toId: item.id, via: `ref:${field}` });
        }
      }
    };

    const collectCodeColumn = (sourceObj: Record<string, JsonValue>, colName: string) => {
      const raw = sourceObj[colName];
      if (typeof raw !== 'string' || !raw.trim()) return;
      const isHtml = /^\s*</.test(raw) && /<script\b/i.test(raw);
      const scan = isHtml ? scanHtmlDependencies(raw) : scanTypeScriptSource(raw, `${colName}.ts`);
      if (scan.securityViolations.length > 0) {
        throw new RecordError('RECORD_CODE_SECURITY_VIOLATION', scan.securityViolations.join('\n'));
      }
      for (const aId of scan.appDeps) {
        edges.push({ toKind: 'app', toId: aId, via: `import:${colName}` });
      }
      for (const rId of scan.recordDeps) {
        edges.push({ toKind: 'record', toId: rId, via: `import:${colName}` });
      }
    };

    for (const rf of spec.refFields ?? []) {
      collectRefField(snapshot.row, rf.field, rf.target);
    }
    for (const cc of spec.codeColumns ?? []) {
      collectCodeColumn(snapshot.row, cc);
    }

    if (spec.subscriptionColumn) {
      const subRaw = snapshot.row[spec.subscriptionColumn];
      const filterObj: EventSubscriptionFilter | null =
        typeof subRaw === 'string' && subRaw.trim()
          ? (JSON.parse(subRaw) as EventSubscriptionFilter)
          : subRaw && typeof subRaw === 'object' && !Array.isArray(subRaw)
            ? (subRaw as unknown as EventSubscriptionFilter)
            : null;
      if (filterObj) {
        for (const dep of extractSubscriptionDependencies(filterObj)) {
          edges.push({ toKind: dep.toKind, toId: dep.toId, via: dep.via });
        }
      }
    }

    for (const childSpec of spec.childTables ?? []) {
      for (const childRow of snapshot.children[childSpec.table] ?? []) {
        for (const rf of childSpec.refFields ?? []) {
          collectRefField(childRow, rf.field, rf.target);
        }
        for (const cc of childSpec.codeColumns ?? []) {
          collectCodeColumn(childRow, cc);
        }
      }
    }

    for (const edge of edges) {
      if (edge.toKind === 'app') {
        const txAppRes = await tx.query(`SELECT 1 FROM public.platform_apps WHERE id = $1`, [edge.toId]);
        if (!txAppRes.rows[0] && !(await deps.appExists(edge.toId))) {
          throw new RecordError(
            'REFERENCED_APP_NOT_FOUND',
            `配置 ${recordId} 引用的应用 "${edge.toId}" 不存在 (${edge.via})。`,
          );
        }
      } else if (edge.toKind === 'record' && edge.toId !== recordId) {
        const existsRes = await tx.query(`SELECT 1 FROM public.platform_records WHERE id = $1`, [edge.toId]);
        if (!existsRes.rows[0]) {
          throw new RecordError(
            'REFERENCED_RECORD_NOT_FOUND',
            `配置 ${recordId} 引用的目标配置 "${edge.toId}" 不存在 (${edge.via})，请先创建或安装目标配置。`,
          );
        }
      }
    }

    return edges;
  }

  async function commitSnapshotInTx(
    tx: SqlSession,
    hostApp: string,
    spec: AppRecordType,
    recordKey: string,
    snapshot: RecordSnapshot,
    opts?: {
      appId?: string;
      origin?: 'package' | 'local';
      actor?: string;
      summary?: string;
    },
  ): Promise<{ recordId: string; revision: number }> {
    const recordId = formatRecordId(hostApp, spec.type, recordKey);
    const titleVal = spec.titleColumn ? snapshot.row[spec.titleColumn] : undefined;
    const title = typeof titleVal === 'string' && titleVal.trim() ? titleVal.trim() : recordKey;

    const existing = await tx.query(`SELECT revision FROM public.platform_records WHERE id = $1`, [recordId]);
    let revision = 1;
    if (!existing.rows[0]) {
      await tx.query(
        `INSERT INTO public.platform_records (id, host_app, record_type, table_name, record_key, title, revision)
         VALUES ($1, $2, $3, $4, $5, $6, 1)`,
        [recordId, hostApp, spec.type, spec.table, recordKey, title],
      );
    } else {
      revision = Number(existing.rows[0].revision) + 1;
      await tx.query(
        `UPDATE public.platform_records
         SET title = $2, table_name = $3, revision = $4, updated_at = clock_timestamp()
         WHERE id = $1`,
        [recordId, title, spec.table, revision],
      );
    }

    const edges = await extractSnapshotEdges(tx, hostApp, recordId, spec, snapshot);
    await graph.replaceOutgoingEdges(tx, 'record', recordId, edges);

    if (opts?.appId) {
      const appCheck = await tx.query(`SELECT 1 FROM public.platform_apps WHERE id = $1`, [opts.appId]);
      if (!appCheck.rows[0]) {
        throw new RecordError('APP_NOT_FOUND', `归属应用 "${opts.appId}" 不存在。`);
      }
      if (opts.appId !== hostApp || opts.origin === 'package') {
        await graph.upsertEdge(tx, 'app', opts.appId, {
          toKind: 'record',
          toId: recordId,
          via: 'contains',
          origin: opts.origin ?? 'local',
        });
        if (opts.appId !== 'workspace' && opts.origin === 'package') {
          await graph.removeEdge(tx, 'app', 'workspace', 'record', recordId);
        }
      }
    } else {
      const anyApp = await tx.query(
        `SELECT 1 FROM public.platform_edges
         WHERE from_kind = 'app' AND to_kind = 'record' AND to_id = $1 LIMIT 1`,
        [recordId],
      );
      if (!anyApp.rows[0]) {
        await graph.upsertEdge(tx, 'app', 'workspace', {
          toKind: 'record',
          toId: recordId,
          via: 'contains',
          origin: 'local',
        });
      }
    }

    await tx.query(
      `INSERT INTO public.platform_record_revisions (record_id, revision, snapshot, actor, summary)
       VALUES ($1, $2, $3::jsonb, $4, $5)`,
      [
        recordId,
        revision,
        JSON.stringify(snapshot),
        opts?.actor ?? `app:${hostApp}`,
        opts?.summary ?? (revision === 1 ? 'create' : 'update'),
      ],
    );

    await audit.log(
      {
        actor: opts?.actor ?? `app:${hostApp}`,
        action: revision === 1 ? 'record.create' : 'record.update',
        targetKind: 'record',
        targetId: recordId,
        summary: opts?.summary ?? `${spec.title} "${title}" (rev ${revision})`,
        detail: { revision, dependenciesCount: edges.length },
      },
      tx,
    );

    return { recordId, revision };
  }

  return {
    async exists(recordId: string): Promise<boolean> {
      const { rows } = await db.query(`SELECT 1 FROM public.platform_records WHERE id = $1`, [recordId]);
      return Boolean(rows[0]);
    },

    async get(recordId: string): Promise<{ meta: StoredRecordMeta; snapshot: RecordSnapshot }> {
      const { rows } = await db.query(`SELECT * FROM public.platform_records WHERE id = $1`, [recordId]);
      if (!rows[0]) {
        throw new RecordError('RECORD_NOT_FOUND', `配置记录不存在: ${recordId}`);
      }
      const meta = rowToMeta(rows[0]);
      const spec = await findRecordTypeSpec(meta.hostApp, meta.recordType);
      const snapshot = await readHostTableSnapshot(db, spec, meta.recordKey);
      return { meta, snapshot };
    },

    async list(filter?: {
      hostApp?: string;
      recordType?: string;
      appId?: string;
      query?: string;
      limit?: number;
    }): Promise<Array<StoredRecordMeta & { usedByApps: string[] }>> {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.hostApp) {
        params.push(filter.hostApp);
        clauses.push(`r.host_app = $${params.length}`);
      }
      if (filter?.recordType) {
        params.push(filter.recordType);
        clauses.push(`r.record_type = $${params.length}`);
      }
      if (filter?.appId) {
        params.push(filter.appId);
        clauses.push(
          `(r.host_app = $${params.length} OR EXISTS (SELECT 1 FROM public.platform_edges e WHERE e.from_kind = 'app' AND e.from_id = $${params.length} AND e.to_kind = 'record' AND e.to_id = r.id))`,
        );
      }
      if (filter?.query?.trim()) {
        params.push(`%${filter.query.trim().toLowerCase()}%`);
        clauses.push(`(lower(r.id) LIKE $${params.length} OR lower(r.title) LIKE $${params.length})`);
      }
      const limit = Math.max(1, Math.min(filter?.limit ?? 100, 500));
      params.push(limit);
      const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const { rows } = await db.query(
        `SELECT r.*,
                coalesce(
                  ARRAY(
                    SELECT e.from_id FROM public.platform_edges e
                    WHERE e.from_kind = 'app' AND e.to_kind = 'record' AND e.to_id = r.id
                    ORDER BY e.from_id
                  ),
                  ARRAY[]::text[]
                ) AS used_by_apps
         FROM public.platform_records r
         ${whereSql}
         ORDER BY r.host_app, r.record_type, r.record_key
         LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => ({
        ...rowToMeta(r),
        usedByApps: Array.isArray(r.used_by_apps) ? (r.used_by_apps as string[]) : [],
      }));
    },

    async saveInTx(
      tx: SqlSession,
      hostApp: string,
      recordType: string,
      recordKey: string,
      options: {
        row: Record<string, JsonValue>;
        children?: Record<string, Array<Record<string, JsonValue>>>;
        appId?: string;
        origin?: 'package' | 'local';
        actor?: string;
        summary?: string;
      },
    ): Promise<{ recordId: string; revision: number }> {
      const spec = await findRecordTypeSpec(hostApp, recordType, tx);
      const snapshot: RecordSnapshot = {
        row: { ...options.row, [spec.keyColumn]: recordKey },
        children: options.children ?? {},
      };
      await writeHostTableSnapshot(tx, spec, recordKey, snapshot);
      const fullSnapshot = await readHostTableSnapshot(tx, spec, recordKey);
      return commitSnapshotInTx(tx, hostApp, spec, recordKey, fullSnapshot, options);
    },

    async save(
      hostApp: string,
      recordType: string,
      recordKey: string,
      options: {
        row: Record<string, JsonValue>;
        children?: Record<string, Array<Record<string, JsonValue>>>;
        appId?: string;
        origin?: 'package' | 'local';
        actor?: string;
        summary?: string;
      },
    ): Promise<{ recordId: string; revision: number }> {
      const spec = await findRecordTypeSpec(hostApp, recordType);
      const snapshot: RecordSnapshot = {
        row: { ...options.row, [spec.keyColumn]: recordKey },
        children: options.children ?? {},
      };
      const committed = await db.transaction(async (tx) => {
        await writeHostTableSnapshot(tx, spec, recordKey, snapshot);
        const fullSnapshot = await readHostTableSnapshot(tx, spec, recordKey);
        return commitSnapshotInTx(tx, hostApp, spec, recordKey, fullSnapshot, options);
      });
      eventBus.publish(
        `${hostApp}.record_saved`,
        { recordId: committed.recordId, recordType, recordKey, revision: committed.revision },
        { app: hostApp, record: committed.recordId },
      );
      return committed;
    },

    async syncFromHostTable(
      hostApp: string,
      recordType: string,
      recordKey: string,
      options?: {
        appId?: string;
        origin?: 'package' | 'local';
        actor?: string;
        summary?: string;
      },
    ): Promise<{ recordId: string; revision: number }> {
      const spec = await findRecordTypeSpec(hostApp, recordType);
      const committed = await db.transaction(async (tx) => {
        const snapshot = await readHostTableSnapshot(tx, spec, recordKey);
        return commitSnapshotInTx(tx, hostApp, spec, recordKey, snapshot, options);
      });
      eventBus.publish(
        `${hostApp}.record_saved`,
        { recordId: committed.recordId, recordType, recordKey, revision: committed.revision },
        { app: hostApp, record: committed.recordId },
      );
      return committed;
    },

    async resolveHandle(
      callerPrincipal: Principal,
      handle: RecordHandle,
    ): Promise<{
      recordId: string;
      key: string;
      row: Record<string, JsonValue>;
      children: Record<string, Array<Record<string, JsonValue>>>;
    }> {
      if (!isRecordHandle(handle)) {
        throw new RecordError(
          'RECORD_HANDLE_REQUIRED',
          '跨配置读取必须传入通过虚拟 import (@omniweaver/records/...) 获取的受控 RecordHandle，禁止传入裸字符串。',
        );
      }
      assertCanUseRecord(callerPrincipal, handle.id);
      const { meta, snapshot } = await this.get(handle.id);
      return {
        recordId: meta.id,
        key: meta.recordKey,
        row: snapshot.row,
        children: snapshot.children,
      };
    },

    async listRevisions(recordId: string): Promise<Array<{
      revision: number;
      actor: string;
      summary: string;
      createdAt: string;
      snapshot: RecordSnapshot;
    }>> {
      const { rows } = await db.query(
        `SELECT revision, actor, summary, created_at, snapshot
         FROM public.platform_record_revisions
         WHERE record_id = $1
         ORDER BY revision DESC`,
        [recordId],
      );
      return rows.map((r) => ({
        revision: Number(r.revision),
        actor: String(r.actor),
        summary: String(r.summary ?? ''),
        createdAt: new Date(r.created_at as string).toISOString(),
        snapshot: (r.snapshot ?? { row: {}, children: {} }) as RecordSnapshot,
      }));
    },

    async rollback(
      recordId: string,
      targetRevision: number,
      actor = 'mcp',
    ): Promise<{ recordId: string; revision: number; restoredFrom: number }> {
      const parsed = parseRecordId(recordId);
      const spec = await findRecordTypeSpec(parsed.app, parsed.type);
      const revRes = await db.query(
        `SELECT snapshot FROM public.platform_record_revisions
         WHERE record_id = $1 AND revision = $2`,
        [recordId, targetRevision],
      );
      if (!revRes.rows[0]) {
        throw new RecordError('RECORD_REVISION_NOT_FOUND', `配置 ${recordId} 不存在历史版本 #${targetRevision}。`);
      }
      const snapshot = revRes.rows[0].snapshot as RecordSnapshot;
      const committed = await db.transaction(async (tx) => {
        await writeHostTableSnapshot(tx, spec, parsed.key, snapshot);
        const fullSnapshot = await readHostTableSnapshot(tx, spec, parsed.key);
        return commitSnapshotInTx(tx, parsed.app, spec, parsed.key, fullSnapshot, {
          actor,
          summary: `rollback to rev ${targetRevision}`,
        });
      });
      return {
        recordId: committed.recordId,
        revision: committed.revision,
        restoredFrom: targetRevision,
      };
    },

    async previewDelete(recordId: string, options?: { locale?: string }) {
      const locale = normalizeLocaleTag(options?.locale ?? 'zh-CN', 'zh-CN');
      const { rows } = await db.query(`SELECT * FROM public.platform_records WHERE id = $1`, [recordId]);
      if (!rows[0]) {
        throw new RecordError('RECORD_NOT_FOUND', `配置记录不存在: ${recordId}`);
      }
      const meta = rowToMeta(rows[0]);
      const hostManifest = await deps.getAppManifest(meta.hostApp);
      const hostAppRow = await db.query(`SELECT name FROM public.platform_apps WHERE id = $1`, [meta.hostApp]);
      const hostAppTitle = resolveLocalizedText(hostManifest?.name, locale, {
        defaultLocale: hostManifest?.defaultLocale,
        fallback: String(hostAppRow.rows[0]?.name || meta.hostApp),
      });
      const targetSpec = hostManifest?.recordTypes?.find((rt) => rt.type === meta.recordType);
      const targetRecordTypeTitle = targetSpec
        ? resolveLocalizedText(targetSpec.title, locale, {
            defaultLocale: hostManifest?.defaultLocale,
            fallback: meta.recordType,
          })
        : meta.recordType;

      // 1. Collect containment apps (`via = 'contains'`, non-blocking packaging links)
      const containRes = await db.query(
        `SELECT a.id, a.name
         FROM public.platform_edges e
         JOIN public.platform_apps a ON a.id = e.from_id
         WHERE e.from_kind = 'app'
           AND e.to_kind = 'record'
           AND e.to_id = $1
           AND e.via = 'contains'
           AND a.id <> 'workspace'
         ORDER BY a.id ASC`,
        [recordId],
      );
      const containedInApps: RecordContainedApp[] = [];
      for (const row of containRes.rows) {
        const cAppId = String(row.id);
        const cManifest = await deps.getAppManifest(cAppId);
        containedInApps.push({
          appId: cAppId,
          title: resolveLocalizedText(cManifest?.name, locale, {
            defaultLocale: cManifest?.defaultLocale,
            fallback: String(row.name || cAppId),
          }),
        });
      }

      // 2. Collect real external reverse dependencies (ignoring `contains` packaging edges)
      const rawEdges = await graph.findExternalBlockers(new Set([`record:${recordId}`]), {
        ignoreContainment: true,
      });

      const references: RecordReferenceItem[] = [];
      const resPriority: Record<RecordReferenceResolution, number> = {
        set_null: 1,
        detach: 2,
        cascade: 3,
        restrict: 4,
      };

      for (const edge of rawEdges) {
        if (edge.fromKind === 'app') {
          const refAppId = edge.fromId;
          const refManifest = await deps.getAppManifest(refAppId);
          const appRes = await db.query(`SELECT name FROM public.platform_apps WHERE id = $1`, [refAppId]);
          const appTitle = resolveLocalizedText(refManifest?.name, locale, {
            defaultLocale: refManifest?.defaultLocale,
            fallback: String(appRes.rows[0]?.name || refAppId),
          });
          const isTrigger = edge.via.startsWith('pubsub.');
          const field = edge.via.includes(':') ? edge.via.slice(edge.via.indexOf(':') + 1) : edge.via;
          references.push({
            fromKind: 'app',
            fromId: refAppId,
            appId: refAppId,
            appTitle,
            title: appTitle,
            via: edge.via,
            reasonKind: isTrigger ? 'app_trigger' : 'code_import',
            resolution: 'restrict',
            defaultChecked: false,
            field,
            inspectNavigate: buildAppInspectNavigate(refAppId, refManifest),
          });
          continue;
        }

        const recRes = await db.query(`SELECT * FROM public.platform_records WHERE id = $1`, [edge.fromId]);
        if (!recRes.rows[0]) continue;
        const refMeta = rowToMeta(recRes.rows[0]);
        const refManifest = await deps.getAppManifest(refMeta.hostApp);
        const refAppRow = await db.query(`SELECT name FROM public.platform_apps WHERE id = $1`, [refMeta.hostApp]);
        const refAppTitle = resolveLocalizedText(refManifest?.name, locale, {
          defaultLocale: refManifest?.defaultLocale,
          fallback: String(refAppRow.rows[0]?.name || refMeta.hostApp),
        });
        const refSpec = refManifest?.recordTypes?.find((rt) => rt.type === refMeta.recordType);
        const refTypeTitle = refSpec
          ? resolveLocalizedText(refSpec.title, locale, {
              defaultLocale: refManifest?.defaultLocale,
              fallback: refMeta.recordType,
            })
          : refMeta.recordType;
        const inspectNavigate = buildRecordInspectNavigate(
          refMeta.hostApp,
          refManifest,
          refSpec,
          refMeta.recordType,
          refMeta.recordKey,
        );

        let chosenResolution: RecordReferenceResolution = 'restrict';
        let chosenReason: RecordReferenceReasonKind = 'ref_required';
        let chosenField: string | undefined;
        let chosenTotal: number | undefined;
        let chosenLockedDownstream: number | undefined;
        let matchedAny = false;

        const consider = (cand: {
          resolution: RecordReferenceResolution;
          reasonKind: RecordReferenceReasonKind;
          field?: string;
          totalTargetsCount?: number;
          lockedDownstreamCount?: number;
        }) => {
          if (!matchedAny || resPriority[cand.resolution] > resPriority[chosenResolution]) {
            matchedAny = true;
            chosenResolution = cand.resolution;
            chosenReason = cand.reasonKind;
            chosenField = cand.field;
            chosenTotal = cand.totalTargetsCount;
            chosenLockedDownstream = cand.lockedDownstreamCount;
          }
        };

        let snapshot: RecordSnapshot | null = null;
        if (refSpec) {
          try {
            snapshot = await readHostTableSnapshot(db, refSpec, refMeta.recordKey);
          } catch {
            snapshot = null;
          }
        }

        if (refSpec && snapshot) {
          let cachedDownstreamCount: number | undefined;
          const getDownstreamCount = async () => {
            if (cachedDownstreamCount === undefined) {
              const down = await graph.findExternalBlockers(new Set([`record:${refMeta.id}`]), {
                ignoreContainment: true,
              });
              cachedDownstreamCount = down.length;
            }
            return cachedDownstreamCount;
          };

          const checkCode = (sourceObj: Record<string, JsonValue>, colName: string) => {
            const raw = sourceObj[colName];
            if (typeof raw !== 'string' || !raw.trim()) return;
            const isHtml = /^\s*</.test(raw) && /<script\b/i.test(raw);
            const scan = isHtml ? scanHtmlDependencies(raw) : scanTypeScriptSource(raw, `${colName}.ts`);
            if (scan.recordDeps.includes(recordId)) {
              consider({ resolution: 'restrict', reasonKind: 'code_import', field: colName });
            }
          };

          const checkRef = async (
            sourceObj: Record<string, JsonValue>,
            field: string,
            targetSpecStr: string,
            onDelete?: RecordRefOnDelete,
          ) => {
            const val = readNestedField(sourceObj as Record<string, unknown>, field);
            if (val === null || val === undefined || val === '') return;
            const [tApp, tType] = targetSpecStr.split(':');
            if (Array.isArray(val)) {
              const matches = val.some((it) => matchesRefItem(it, tApp!, tType!, recordId));
              if (!matches) return;
              const remaining = val.filter((it) => !matchesRefItem(it, tApp!, tType!, recordId));
              if (onDelete === 'restrict') {
                consider({ resolution: 'restrict', reasonKind: 'ref_required', field });
              } else if (remaining.length >= 1 || onDelete === 'detach' || onDelete === 'set_null') {
                consider({
                  resolution: 'detach',
                  reasonKind: 'ref_multi',
                  field,
                  totalTargetsCount: val.length,
                });
              } else {
                const downCnt = await getDownstreamCount();
                if (downCnt === 0) {
                  consider({ resolution: 'cascade', reasonKind: 'ref_cascade', field, totalTargetsCount: 1 });
                } else {
                  consider({
                    resolution: 'restrict',
                    reasonKind: 'ref_required',
                    field,
                    lockedDownstreamCount: downCnt,
                  });
                }
              }
              return;
            }
            if (!matchesRefItem(val, tApp!, tType!, recordId)) return;
            if (onDelete === 'set_null' || onDelete === 'detach') {
              consider({ resolution: 'set_null', reasonKind: 'ref_nullable', field });
            } else if (onDelete === 'cascade') {
              const downCnt = await getDownstreamCount();
              if (downCnt === 0) {
                consider({ resolution: 'cascade', reasonKind: 'ref_cascade', field });
              } else {
                consider({
                  resolution: 'restrict',
                  reasonKind: 'ref_required',
                  field,
                  lockedDownstreamCount: downCnt,
                });
              }
            } else {
              consider({ resolution: 'restrict', reasonKind: 'ref_required', field });
            }
          };

          for (const cc of refSpec.codeColumns ?? []) checkCode(snapshot.row, cc);
          for (const rf of refSpec.refFields ?? []) {
            await checkRef(snapshot.row, rf.field, rf.target, rf.onDelete);
          }
          for (const childSpec of refSpec.childTables ?? []) {
            for (const childRow of snapshot.children[childSpec.table] ?? []) {
              for (const cc of childSpec.codeColumns ?? []) checkCode(childRow, cc);
              for (const rf of childSpec.refFields ?? []) {
                await checkRef(childRow, rf.field, rf.target, rf.onDelete);
              }
            }
          }

          if (refSpec.subscriptionColumn) {
            const { filter } = parseSubscriptionFilterValue(snapshot.row[refSpec.subscriptionColumn]);
            if (filter) {
              const subAnalysis = analyzeAndDetachSubscriptionFilter(filter, recordId);
              if (subAnalysis.mentioned) {
                if (!subAnalysis.exclusive) {
                  consider({
                    resolution: 'detach',
                    reasonKind: 'subscription_multi',
                    field: refSpec.subscriptionColumn,
                    totalTargetsCount: subAnalysis.totalTargetsCount,
                  });
                } else {
                  const downCnt = await getDownstreamCount();
                  if (downCnt === 0) {
                    consider({
                      resolution: 'cascade',
                      reasonKind: 'subscription_exclusive',
                      field: refSpec.subscriptionColumn,
                      totalTargetsCount: 1,
                    });
                  } else {
                    consider({
                      resolution: 'restrict',
                      reasonKind: 'subscription_exclusive',
                      field: refSpec.subscriptionColumn,
                      totalTargetsCount: 1,
                      lockedDownstreamCount: downCnt,
                    });
                  }
                }
              }
            }
          }
        }

        if (!matchedAny) {
          if (edge.via.startsWith('import:') || edge.via.startsWith('ui-import:')) {
            chosenReason = 'code_import';
            chosenField = edge.via.slice(edge.via.indexOf(':') + 1);
          } else if (edge.via.startsWith('ref:')) {
            chosenReason = 'ref_required';
            chosenField = edge.via.slice(4);
          }
          chosenResolution = 'restrict';
        }

        const finalResolution = chosenResolution as RecordReferenceResolution;
        references.push({
          fromKind: 'record',
          fromId: refMeta.id,
          appId: refMeta.hostApp,
          appTitle: refAppTitle,
          recordType: refMeta.recordType,
          recordTypeTitle: refTypeTitle,
          recordKey: refMeta.recordKey,
          title: refMeta.title || refMeta.recordKey,
          via: edge.via,
          reasonKind: chosenReason,
          resolution: finalResolution,
          defaultChecked: finalResolution === 'detach' || finalResolution === 'set_null',
          ...(chosenTotal !== undefined ? { totalTargetsCount: chosenTotal } : {}),
          ...(chosenField !== undefined ? { field: chosenField } : {}),
          ...(chosenLockedDownstream !== undefined ? { lockedDownstreamCount: chosenLockedDownstream } : {}),
          inspectNavigate,
        });
      }

      const hardBlockers = references
        .filter((r) => r.resolution === 'restrict')
        .map((r) => ({
          fromKind: r.fromKind,
          fromId: r.fromId,
          toKind: 'record' as const,
          toId: recordId,
          via: r.via,
          title: r.title,
          appTitle: r.appTitle,
          recordTypeTitle: r.recordTypeTitle,
        }));

      const resolvablePlans = await Promise.all(
        references
          .filter((r) => r.fromKind === 'record' && r.resolution !== 'restrict')
          .map(async (r) => {
            const revRes = await db.query(`SELECT revision FROM public.platform_records WHERE id = $1`, [r.fromId]);
            return {
              recordId: r.fromId,
              revision: Number(revRes.rows[0]?.revision ?? 1),
              resolution: r.resolution,
            };
          }),
      );
      resolvablePlans.sort((a, b) => a.recordId.localeCompare(b.recordId));

      const canDelete = hardBlockers.length === 0;
      const statePayload = {
        recordId,
        revision: meta.revision,
        hardBlockersCount: hardBlockers.length,
        resolvablePlans,
      };
      const confirmToken = canDelete ? confirmTokens.issue(`record:${recordId}`, statePayload) : null;

      return {
        canDelete,
        record: {
          ...meta,
          hostAppTitle,
          recordTypeTitle: targetRecordTypeTitle,
        },
        containedInApps,
        references,
        blockers: hardBlockers,
        warningMessage: canDelete
          ? references.length > 0
            ? `[${meta.id}] ${meta.title} 存在 ${references.length} 处可一并解绑或清理的关联引用，确认处理后将物理删除。`
            : `以下配置记录将被物理删除且不可找回（可通过修订历史审计追溯）：[${meta.id}] ${meta.title}，是否确认？`
          : `无法直接删除配置 [${meta.id}]：仍有 ${hardBlockers.length} 处硬依赖需先前往修改。`,
        confirmToken,
      };
    },

    async delete(
      recordId: string,
      options?: {
        confirmToken?: string;
        detachRecordIds?: string[];
        cascadeDeleteRecordIds?: string[];
        forceInternal?: boolean;
        actor?: string;
      },
    ): Promise<{
      deleted: true;
      recordId: string;
      detachedRecordIds: string[];
      cascadedRecordIds: string[];
    }> {
      const { rows } = await db.query(`SELECT * FROM public.platform_records WHERE id = $1`, [recordId]);
      if (!rows[0]) {
        throw new RecordError('RECORD_NOT_FOUND', `配置记录不存在: ${recordId}`);
      }
      const meta = rowToMeta(rows[0]);
      const actor = options?.actor ?? 'mcp';
      const requestedDetach = [...new Set((options?.detachRecordIds ?? []).map((s) => s.trim()).filter(Boolean))];
      const requestedCascade = [
        ...new Set((options?.cascadeDeleteRecordIds ?? []).map((s) => s.trim()).filter(Boolean)),
      ];

      // Build live resolution map to verify token integrity and execute atomic mutations
      const previewSnap = !options?.forceInternal ? await this.previewDelete(recordId) : null;
      if (!options?.forceInternal && previewSnap) {
        if (!previewSnap.canDelete) {
          const detail = previewSnap.blockers.map((b) => `${b.title} (${b.fromKind}:${b.fromId})`).join(', ');
          throw new RecordError(
            'DEPENDENCY_IN_USE',
            `无法删除配置 "${recordId}"：仍被以下资源依赖：${detail}`,
            { blockers: previewSnap.blockers, references: previewSnap.references },
          );
        }
        const resolvablePlans = (
          await Promise.all(
            previewSnap.references
              .filter((r) => r.fromKind === 'record' && r.resolution !== 'restrict')
              .map(async (r) => {
                const revRes = await db.query(`SELECT revision FROM public.platform_records WHERE id = $1`, [
                  r.fromId,
                ]);
                return {
                  recordId: r.fromId,
                  revision: Number(revRes.rows[0]?.revision ?? 1),
                  resolution: r.resolution,
                };
              }),
          )
        ).sort((a, b) => a.recordId.localeCompare(b.recordId));

        confirmTokens.consume(options?.confirmToken, `record:${recordId}`, {
          recordId,
          revision: meta.revision,
          hardBlockersCount: 0,
          resolvablePlans,
        });

        const allowedMap = new Map(resolvablePlans.map((p) => [p.recordId, p]));
        for (const dId of requestedDetach) {
          const plan = allowedMap.get(dId);
          if (!plan || (plan.resolution !== 'detach' && plan.resolution !== 'set_null')) {
            throw new RecordError('INVALID_DETACH_TARGET', `配置 "${dId}" 不支持自动摘除引用。`);
          }
        }
        for (const cId of requestedCascade) {
          const plan = allowedMap.get(cId);
          if (!plan || plan.resolution !== 'cascade') {
            throw new RecordError('INVALID_CASCADE_TARGET', `配置 "${cId}" 不支持级联删除。`);
          }
        }
      }

      const spec = await findRecordTypeSpec(meta.hostApp, meta.recordType);
      const detachedEvents: Array<{ hostApp: string; recordId: string; recordType: string; recordKey: string }> = [];
      const cascadedEvents: Array<{ hostApp: string; recordId: string; recordType: string; recordKey: string }> = [];

      await db.transaction(async (tx) => {
        // 1. Apply requested detach / set_null updates (creating proper revision snapshots + edge updates)
        for (const dId of requestedDetach) {
          const dRes = await tx.query(`SELECT * FROM public.platform_records WHERE id = $1`, [dId]);
          if (!dRes.rows[0]) continue;
          const dMeta = rowToMeta(dRes.rows[0]);
          const dSpec = await findRecordTypeSpec(dMeta.hostApp, dMeta.recordType);
          const snap = await readHostTableSnapshot(tx, dSpec, dMeta.recordKey);
          let changed = false;

          const detachRefOnObj = (
            targetObj: Record<string, JsonValue>,
            field: string,
            targetSpecStr: string,
            onDelete?: RecordRefOnDelete,
          ) => {
            const [tApp, tType] = targetSpecStr.split(':');
            const didMutate = mutateNestedField(targetObj, field, (cur) => {
              if (cur === null || cur === undefined || cur === '') return { changed: false, next: null };
              if (Array.isArray(cur)) {
                const nextArr = cur.filter((it) => !matchesRefItem(it, tApp!, tType!, recordId)) as JsonValue[];
                if (nextArr.length === cur.length) return { changed: false, next: cur as JsonValue };
                if (nextArr.length === 0 && onDelete !== 'detach' && onDelete !== 'set_null') {
                  throw new RecordError(
                    'DETACH_WOULD_EMPTY_REQUIRED_LIST',
                    `无法将 "${recordId}" 从 "${dId}" 的字段 "${field}" 中移出：该列表仅剩此唯一项。`,
                  );
                }
                return { changed: true, next: nextArr };
              }
              if (matchesRefItem(cur, tApp!, tType!, recordId)) {
                if (onDelete !== 'set_null' && onDelete !== 'detach') {
                  throw new RecordError(
                    'DETACH_REQUIRED_FIELD_FORBIDDEN',
                    `配置 "${dId}" 的必填字段 "${field}" 强绑定 "${recordId}"，不可自动置空。`,
                  );
                }
                return { changed: true, next: null };
              }
              return { changed: false, next: cur as JsonValue };
            });
            if (didMutate) changed = true;
          };

          for (const rf of dSpec.refFields ?? []) {
            detachRefOnObj(snap.row, rf.field, rf.target, rf.onDelete);
          }
          for (const childSpec of dSpec.childTables ?? []) {
            for (const childRow of snap.children[childSpec.table] ?? []) {
              for (const rf of childSpec.refFields ?? []) {
                detachRefOnObj(childRow, rf.field, rf.target, rf.onDelete);
              }
            }
          }

          if (dSpec.subscriptionColumn) {
            const { filter, wasString } = parseSubscriptionFilterValue(snap.row[dSpec.subscriptionColumn]);
            if (filter) {
              const analysis = analyzeAndDetachSubscriptionFilter(filter, recordId);
              if (analysis.mentioned) {
                if (analysis.exclusive) {
                  throw new RecordError(
                    'SUBSCRIPTION_EXCLUSIVE_GUARD',
                    `配置 "${dId}" 仅订阅了唯一目标 "${recordId}"，禁止清空订阅以免退化为全站通配。`,
                  );
                }
                snap.row[dSpec.subscriptionColumn] = wasString
                  ? JSON.stringify(analysis.nextFilter)
                  : (analysis.nextFilter as unknown as JsonValue);
                changed = true;
              }
            }
          }

          if (changed) {
            await writeHostTableSnapshot(tx, dSpec, dMeta.recordKey, snap);
            const fullSnap = await readHostTableSnapshot(tx, dSpec, dMeta.recordKey);
            await commitSnapshotInTx(tx, dMeta.hostApp, dSpec, dMeta.recordKey, fullSnap, {
              actor,
              summary: `Detached deleted dependency ${recordId}`,
            });
            detachedEvents.push({
              hostApp: dMeta.hostApp,
              recordId: dMeta.id,
              recordType: dMeta.recordType,
              recordKey: dMeta.recordKey,
            });
          }
        }

        // 2. Apply requested cascade deletions on exclusive dependents
        for (const cId of requestedCascade) {
          if (cId === recordId) continue;
          const cRes = await tx.query(`SELECT * FROM public.platform_records WHERE id = $1`, [cId]);
          if (!cRes.rows[0]) continue;
          const cMeta = rowToMeta(cRes.rows[0]);
          const cBlockers = await graph.findExternalBlockers(new Set([`record:${cId}`]), {
            ignoreContainment: true,
            tx,
          });
          if (cBlockers.length > 0) {
            const detail = cBlockers.map((b) => `${b.fromKind}:${b.fromId}`).join(', ');
            throw new RecordError(
              'DEPENDENCY_IN_USE',
              `无法级联删除 "${cId}"：它仍被下游资源依赖（${detail}）。`,
              { blockers: cBlockers },
            );
          }
          const cSpec = await findRecordTypeSpec(cMeta.hostApp, cMeta.recordType);
          for (const child of cSpec.childTables ?? []) {
            const fqChild = `${DATA_SCHEMA}.${quoteIdent(child.table)}`;
            await tx.query(`DELETE FROM ${fqChild} WHERE ${quoteIdent(child.foreignKey)} = $1`, [cMeta.recordKey]);
          }
          const fqParent = `${DATA_SCHEMA}.${quoteIdent(cSpec.table)}`;
          await tx.query(`DELETE FROM ${fqParent} WHERE ${quoteIdent(cSpec.keyColumn)} = $1`, [cMeta.recordKey]);
          await graph.removeNodeEdges(tx, 'record', cId);
          await tx.query(`DELETE FROM public.platform_records WHERE id = $1`, [cId]);
          await audit.log(
            {
              actor,
              action: 'record.delete',
              targetKind: 'record',
              targetId: cId,
              summary: `Cascade-deleted exclusive dependent "${cMeta.title}" (${cId}) alongside ${recordId}`,
            },
            tx,
          );
          cascadedEvents.push({
            hostApp: cMeta.hostApp,
            recordId: cMeta.id,
            recordType: cMeta.recordType,
            recordKey: cMeta.recordKey,
          });
        }

        // 3. Verify zero remaining non-containment reverse dependencies on target record inside tx
        const remainingBlockers = await graph.findExternalBlockers(new Set([`record:${recordId}`]), {
          ignoreContainment: true,
          tx,
        });
        if (remainingBlockers.length > 0) {
          const detail = remainingBlockers.map((b) => `${b.fromKind}:${b.fromId} (${b.via})`).join(', ');
          throw new RecordError(
            'DEPENDENCY_IN_USE',
            `无法删除配置 "${recordId}"：仍被以下资源依赖：${detail}`,
            { blockers: remainingBlockers },
          );
        }

        // 4. Physically delete target record and its containment/outgoing edges
        for (const child of spec.childTables ?? []) {
          const fqChild = `${DATA_SCHEMA}.${quoteIdent(child.table)}`;
          await tx.query(`DELETE FROM ${fqChild} WHERE ${quoteIdent(child.foreignKey)} = $1`, [meta.recordKey]);
        }
        const fqParent = `${DATA_SCHEMA}.${quoteIdent(spec.table)}`;
        await tx.query(`DELETE FROM ${fqParent} WHERE ${quoteIdent(spec.keyColumn)} = $1`, [meta.recordKey]);
        await graph.removeNodeEdges(tx, 'record', recordId);
        await tx.query(`DELETE FROM public.platform_records WHERE id = $1`, [recordId]);
        await audit.log(
          {
            actor,
            action: 'record.delete',
            targetKind: 'record',
            targetId: recordId,
            summary: `Deleted record "${meta.title}" (${recordId})`,
            detail: {
              detachedRecordIds: detachedEvents.map((d) => d.recordId),
              cascadedRecordIds: cascadedEvents.map((c) => c.recordId),
            },
          },
          tx,
        );
      });

      for (const d of detachedEvents) {
        eventBus.publish(
          `${d.hostApp}.record_updated`,
          { recordId: d.recordId, recordType: d.recordType, recordKey: d.recordKey, detachedTargetId: recordId },
          { app: d.hostApp },
        );
      }
      for (const c of cascadedEvents) {
        eventBus.publish(
          `${c.hostApp}.record_deleted`,
          { recordId: c.recordId, recordType: c.recordType, recordKey: c.recordKey },
          { app: c.hostApp },
        );
      }
      eventBus.publish(
        `${meta.hostApp}.record_deleted`,
        { recordId, recordType: meta.recordType, recordKey: meta.recordKey },
        { app: meta.hostApp },
      );
      return {
        deleted: true,
        recordId,
        detachedRecordIds: detachedEvents.map((d) => d.recordId),
        cascadedRecordIds: cascadedEvents.map((c) => c.recordId),
      };
    },
  };
}

export type RecordService = ReturnType<typeof createRecordService>;
