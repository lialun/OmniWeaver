import type { Database, SqlSession } from '../persistence/database.ts';
import { DATA_SCHEMA, quoteIdent } from '../db/service.ts';
import {
  extractSubscriptionDependencies,
  type EventBus,
  type EventSubscriptionFilter,
} from '../events/bus.ts';
import type { AppManifest, AppRecordType, JsonValue } from '../apps/contracts.ts';
import { scanHtmlDependencies, scanTypeScriptSource } from '../apps/compiler.ts';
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
  for (const p of parts) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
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

  async function findRecordTypeSpec(hostApp: string, recordType: string): Promise<AppRecordType> {
    const manifest = await deps.getAppManifest(hostApp);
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
        if (!(await deps.appExists(edge.toId))) {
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
      if (opts.appId !== hostApp) {
        await graph.upsertEdge(tx, 'app', opts.appId, {
          toKind: 'record',
          toId: recordId,
          via: 'contains',
          origin: opts.origin ?? 'local',
        });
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

    async previewDelete(recordId: string) {
      const { rows } = await db.query(`SELECT * FROM public.platform_records WHERE id = $1`, [recordId]);
      if (!rows[0]) {
        throw new RecordError('RECORD_NOT_FOUND', `配置记录不存在: ${recordId}`);
      }
      const meta = rowToMeta(rows[0]);
      const blockers = await graph.findExternalBlockers(new Set([`record:${recordId}`]));
      const statePayload = {
        recordId,
        revision: meta.revision,
        blockersCount: blockers.length,
      };
      const canDelete = blockers.length === 0;
      const confirmToken = canDelete ? confirmTokens.issue(`record:${recordId}`, statePayload) : null;
      return {
        canDelete,
        record: meta,
        blockers,
        warningMessage: canDelete
          ? `以下配置记录将被物理删除且不可找回（可通过修订历史审计追溯）：[${meta.id}] ${meta.title}，是否确认？`
          : `无法删除配置 [${meta.id}]：仍有 ${blockers.length} 处上层资源依赖它。`,
        confirmToken,
      };
    },

    async delete(
      recordId: string,
      options?: { confirmToken?: string; forceInternal?: boolean; actor?: string },
    ): Promise<{ deleted: true; recordId: string }> {
      const { rows } = await db.query(`SELECT * FROM public.platform_records WHERE id = $1`, [recordId]);
      if (!rows[0]) {
        throw new RecordError('RECORD_NOT_FOUND', `配置记录不存在: ${recordId}`);
      }
      const meta = rowToMeta(rows[0]);
      const blockers = await graph.findExternalBlockers(new Set([`record:${recordId}`]));
      if (blockers.length > 0) {
        const detail = blockers.map((b) => `${b.fromKind}:${b.fromId} (${b.via})`).join(', ');
        throw new RecordError(
          'DEPENDENCY_IN_USE',
          `无法删除配置 "${recordId}"：仍被以下资源依赖：${detail}`,
          { blockers },
        );
      }
      if (!options?.forceInternal) {
        confirmTokens.consume(options?.confirmToken, `record:${recordId}`, {
          recordId,
          revision: meta.revision,
          blockersCount: 0,
        });
      }

      const spec = await findRecordTypeSpec(meta.hostApp, meta.recordType);
      await db.transaction(async (tx) => {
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
            actor: options?.actor ?? 'mcp',
            action: 'record.delete',
            targetKind: 'record',
            targetId: recordId,
            summary: `Deleted record "${meta.title}" (${recordId})`,
          },
          tx,
        );
      });

      eventBus.publish(
        `${meta.hostApp}.record_deleted`,
        { recordId, recordType: meta.recordType, recordKey: meta.recordKey },
        { app: meta.hostApp },
      );
      return { deleted: true, recordId };
    },
  };
}

export type RecordService = ReturnType<typeof createRecordService>;
