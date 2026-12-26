import type { Database, SqlSession } from '../persistence/database.ts';

export type NodeKind = 'app' | 'record' | 'table';
export type SourceNodeKind = 'app' | 'record';
export type EdgeOrigin = 'computed' | 'package' | 'local';

export type OutgoingEdgeInput = {
  toKind: NodeKind;
  toId: string;
  via: string;
  origin?: EdgeOrigin;
};

export type StoredEdge = {
  fromKind: SourceNodeKind;
  fromId: string;
  toKind: NodeKind;
  toId: string;
  via: string;
  origin: EdgeOrigin;
  updatedAt: string;
};

export type DependentRef = {
  fromKind: SourceNodeKind;
  fromId: string;
  appId: string;
  title: string;
  description: string;
  hostApp?: string;
  recordType?: string;
  recordKey?: string;
  targetKind: 'app' | 'record';
  targetId: string;
  via: string;
};

export class GraphError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function createGraphService(db: Database) {
  let tableOwnersCache: Map<string, string> | null = null;

  async function loadTableOwnersMap(runner: SqlSession = db): Promise<Map<string, string>> {
    if (runner === db && tableOwnersCache) {
      return tableOwnersCache;
    }
    const { rows } = await runner.query(
      `SELECT from_id AS owner_app, to_id AS table_name
       FROM public.platform_edges
       WHERE from_kind = 'app' AND to_kind = 'table'`,
    );
    const map = new Map<string, string>();
    for (const r of rows) {
      map.set(String(r.table_name), String(r.owner_app));
    }
    if (runner === db) {
      tableOwnersCache = map;
    }
    return map;
  }

  function invalidateTableOwnersCache() {
    tableOwnersCache = null;
  }

  /**
   * Detects dependency cycles across `app` and `record` nodes.
   * Containment / membership edges (`via = 'contains'`) are ownership links, not code dependencies,
   * so an app containing a record hosted in its own table never forms a false self-cycle.
   */
  async function assertNoCycle(runner: SqlSession, startKind: SourceNodeKind, startId: string): Promise<void> {
    const { rows } = await runner.query(
      `WITH RECURSIVE reach(kind, id, path, is_cycle) AS (
         SELECT e.to_kind, e.to_id,
                ARRAY[$1 || ':' || $2, e.to_kind || ':' || e.to_id],
                (e.to_kind = $1 AND e.to_id = $2)
         FROM public.platform_edges e
         WHERE e.from_kind = $1 AND e.from_id = $2
           AND e.to_kind IN ('app', 'record')
           AND e.via <> 'contains'
         UNION ALL
         SELECT e.to_kind, e.to_id,
                r.path || (e.to_kind || ':' || e.to_id),
                (e.to_kind || ':' || e.to_id) = ANY(r.path)
         FROM reach r
         JOIN public.platform_edges e
           ON e.from_kind = r.kind AND e.from_id = r.id
         WHERE NOT r.is_cycle
           AND e.to_kind IN ('app', 'record')
           AND e.via <> 'contains'
           AND array_length(r.path, 1) < 32
       )
       SELECT path FROM reach WHERE is_cycle AND kind = $1 AND id = $2 LIMIT 1`,
      [startKind, startId],
    );
    if (rows[0]) {
      const cyclePath = (rows[0].path as string[]).join(' -> ');
      throw new GraphError(
        'DEPENDENCY_CYCLE',
        `检测到循环依赖，有向无环图拒绝保存: ${cyclePath}`,
        { cyclePath },
      );
    }
  }

  function rowToEdge(r: Record<string, unknown>): StoredEdge {
    return {
      fromKind: String(r.from_kind) as SourceNodeKind,
      fromId: String(r.from_id),
      toKind: String(r.to_kind) as NodeKind,
      toId: String(r.to_id),
      via: String(r.via ?? ''),
      origin: (String(r.origin ?? 'computed') as EdgeOrigin),
      updatedAt: new Date(r.updated_at as string).toISOString(),
    };
  }

  return {
    invalidateTableOwnersCache,

    async getTableOwner(tableName: string, runner: SqlSession = db): Promise<string | undefined> {
      const map = await loadTableOwnersMap(runner);
      return map.get(tableName);
    },

    async getOwnedTables(appId: string, runner: SqlSession = db): Promise<Set<string>> {
      const map = await loadTableOwnersMap(runner);
      const out = new Set<string>();
      for (const [tbl, owner] of map.entries()) {
        if (owner === appId) out.add(tbl);
      }
      return out;
    },

    async getAllowedTargets(
      fromKind: SourceNodeKind,
      fromId: string,
      runner: SqlSession = db,
    ): Promise<{ apps: Set<string>; records: Set<string> }> {
      const { rows } = await runner.query(
        `SELECT to_kind, to_id
         FROM public.platform_edges
         WHERE from_kind = $1 AND from_id = $2
           AND to_kind IN ('app', 'record')`,
        [fromKind, fromId],
      );
      const apps = new Set<string>();
      const records = new Set<string>();
      for (const r of rows) {
        if (r.to_kind === 'app') apps.add(String(r.to_id));
        if (r.to_kind === 'record') records.add(String(r.to_id));
      }
      // If a node imports a record, transitively allow invoking that record's host app SDK/Actions
      if (records.size > 0) {
        for (const recId of records) {
          const colon = recId.indexOf(':');
          if (colon > 0) {
            apps.add(recId.slice(0, colon));
          }
        }
      }
      return { apps, records };
    },

    /**
     * Atomically replaces all outgoing edges of `fromKind:fromId` (or only `computed` edges when `onlyOrigin` is set),
     * enforces single-table-owner uniqueness, and checks for dependency cycles in the same SQL transaction.
     */
    async replaceOutgoingEdges(
      tx: SqlSession,
      fromKind: SourceNodeKind,
      fromId: string,
      edges: OutgoingEdgeInput[],
      options?: { onlyOrigin?: EdgeOrigin },
    ): Promise<void> {
      const deduped = new Map<string, OutgoingEdgeInput>();
      let touchesTables = false;
      for (const edge of edges) {
        if (edge.toKind === fromKind && edge.toId === fromId) continue;
        if (edge.toKind === 'table') touchesTables = true;
        const key = `${edge.toKind}:${edge.toId}`;
        if (!deduped.has(key)) {
          deduped.set(key, edge);
        }
      }

      if (touchesTables && fromKind === 'app') {
        for (const edge of deduped.values()) {
          if (edge.toKind !== 'table') continue;
          const existing = await tx.query(
            `SELECT from_id FROM public.platform_edges
             WHERE to_kind = 'table' AND to_id = $1 AND from_id <> $2`,
            [edge.toId, fromId],
          );
          if (existing.rows[0]) {
            throw new GraphError(
              'TABLE_OWNED_BY_OTHER_APP',
              `数据表 "${edge.toId}" 已归属应用 "${String(existing.rows[0].from_id)}"，单一所有者原则禁止其他应用声明同一张表。`,
            );
          }
        }
      }

      if (options?.onlyOrigin) {
        const prevTables = await tx.query(
          `SELECT 1 FROM public.platform_edges
           WHERE from_kind = $1 AND from_id = $2 AND origin = $3 AND to_kind = 'table' LIMIT 1`,
          [fromKind, fromId, options.onlyOrigin],
        );
        if (prevTables.rows.length > 0) touchesTables = true;
        await tx.query(
          `DELETE FROM public.platform_edges
           WHERE from_kind = $1 AND from_id = $2 AND origin = $3`,
          [fromKind, fromId, options.onlyOrigin],
        );
      } else {
        const prevTables = await tx.query(
          `SELECT 1 FROM public.platform_edges
           WHERE from_kind = $1 AND from_id = $2 AND to_kind = 'table' LIMIT 1`,
          [fromKind, fromId],
        );
        if (prevTables.rows.length > 0) touchesTables = true;
        await tx.query(
          `DELETE FROM public.platform_edges WHERE from_kind = $1 AND from_id = $2`,
          [fromKind, fromId],
        );
      }

      for (const edge of deduped.values()) {
        await tx.query(
          `INSERT INTO public.platform_edges (from_kind, from_id, to_kind, to_id, via, origin, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
           ON CONFLICT (from_kind, from_id, to_kind, to_id)
           DO UPDATE SET via = EXCLUDED.via, origin = EXCLUDED.origin, updated_at = clock_timestamp()`,
          [fromKind, fromId, edge.toKind, edge.toId, edge.via, edge.origin ?? 'computed'],
        );
      }

      await assertNoCycle(tx, fromKind, fromId);
      if (touchesTables) {
        invalidateTableOwnersCache();
      }
    },

    async upsertEdge(
      tx: SqlSession,
      fromKind: SourceNodeKind,
      fromId: string,
      edge: OutgoingEdgeInput,
    ): Promise<void> {
      if (edge.toKind === fromKind && edge.toId === fromId) return;
      await tx.query(
        `INSERT INTO public.platform_edges (from_kind, from_id, to_kind, to_id, via, origin, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
         ON CONFLICT (from_kind, from_id, to_kind, to_id)
         DO UPDATE SET via = EXCLUDED.via, origin = EXCLUDED.origin, updated_at = clock_timestamp()`,
        [fromKind, fromId, edge.toKind, edge.toId, edge.via, edge.origin ?? 'computed'],
      );
      await assertNoCycle(tx, fromKind, fromId);
      if (edge.toKind === 'table') invalidateTableOwnersCache();
    },

    async removeEdge(
      tx: SqlSession,
      fromKind: SourceNodeKind,
      fromId: string,
      toKind: NodeKind,
      toId: string,
    ): Promise<void> {
      await tx.query(
        `DELETE FROM public.platform_edges
         WHERE from_kind = $1 AND from_id = $2 AND to_kind = $3 AND to_id = $4`,
        [fromKind, fromId, toKind, toId],
      );
      if (toKind === 'table') invalidateTableOwnersCache();
    },

    async removeNodeEdges(tx: SqlSession, kind: NodeKind, id: string): Promise<void> {
      await tx.query(
        `DELETE FROM public.platform_edges
         WHERE (from_kind = $1 AND from_id = $2) OR (to_kind = $1 AND to_id = $2)`,
        [kind, id],
      );
      if (kind === 'app' || kind === 'table') {
        invalidateTableOwnersCache();
      }
    },

    async inspect(kind: NodeKind, id: string): Promise<{
      node: { kind: NodeKind; id: string };
      dependsOn: StoredEdge[];
      dependedBy: StoredEdge[];
    }> {
      const [outRes, inRes] = await Promise.all([
        db.query(
          `SELECT * FROM public.platform_edges
           WHERE from_kind = $1 AND from_id = $2
           ORDER BY to_kind, to_id`,
          [kind, id],
        ),
        db.query(
          `SELECT * FROM public.platform_edges
           WHERE to_kind = $1 AND to_id = $2
           ORDER BY from_kind, from_id`,
          [kind, id],
        ),
      ]);
      return {
        node: { kind, id },
        dependsOn: outRes.rows.map(rowToEdge),
        dependedBy: inRes.rows.map(rowToEdge),
      };
    },

    async listDependentsForApp(
      appId: string,
      options?: { includeOwnedRecords?: boolean; includeContainment?: boolean },
    ): Promise<DependentRef[]> {
      const includeOwnedRecords = Boolean(options?.includeOwnedRecords);
      const includeContainment = Boolean(options?.includeContainment);
      const { rows } = await db.query(
        `SELECT e.from_kind, e.from_id, e.to_kind, e.to_id, e.via,
                a.id AS app_exists, a.name AS app_name, a.description AS app_desc,
                r.id AS rec_exists, r.host_app, r.record_type, r.record_key, r.title AS rec_title
         FROM public.platform_edges e
         LEFT JOIN public.platform_apps a
           ON e.from_kind = 'app' AND a.id = e.from_id
         LEFT JOIN public.platform_records r
           ON e.from_kind = 'record' AND r.id = e.from_id
         WHERE (
           (e.to_kind = 'app' AND e.to_id = $1)
           OR ($2::boolean AND e.to_kind = 'record' AND e.to_id LIKE $1 || ':%')
         )
           AND e.via <> 'host'
           AND ($3::boolean OR e.via <> 'contains')
           AND NOT (e.from_kind = 'app' AND e.from_id = $1)
           AND (
             (e.from_kind = 'app' AND a.id IS NOT NULL)
             OR (e.from_kind = 'record' AND r.id IS NOT NULL)
           )
         ORDER BY e.from_kind ASC, e.from_id ASC, e.to_id ASC`,
        [appId, includeOwnedRecords, includeContainment],
      );
      return rows.map((row) => {
        const fromKind = String(row.from_kind) as SourceNodeKind;
        const fromId = String(row.from_id);
        const targetKind = String(row.to_kind) as 'app' | 'record';
        const targetId = String(row.to_id);
        const via = String(row.via ?? '');
        if (fromKind === 'app') {
          return {
            fromKind,
            fromId,
            appId: fromId,
            title: String(row.app_name || fromId),
            description: String(row.app_desc || ''),
            targetKind,
            targetId,
            via,
          };
        }
        const hostApp = String(row.host_app || fromId.split(':')[0] || '');
        const recordType = String(row.record_type || '');
        const recordKey = String(row.record_key || '');
        return {
          fromKind,
          fromId,
          appId: hostApp,
          title: String(row.rec_title || recordKey || fromId),
          description: '',
          hostApp,
          recordType,
          recordKey,
          targetKind,
          targetId,
          via,
        };
      });
    },

    /**
     * Finds all external reverse-dependency chains pointing into `targetSet` (excluding `workspace`).
     */
    async findExternalBlockers(
      targetSet: ReadonlySet<string>,
      options?: { ignoreAppIds?: ReadonlySet<string>; ignoreContainment?: boolean; tx?: SqlSession },
    ): Promise<Array<{ fromKind: SourceNodeKind; fromId: string; toKind: NodeKind; toId: string; via: string }>> {
      const runner = options?.tx ?? db;
      const { rows } = await runner.query(`SELECT * FROM public.platform_edges`);
      const ignoredApps = options?.ignoreAppIds ?? new Set<string>(['workspace']);
      const ignoreContainment = Boolean(options?.ignoreContainment);
      const blockers: Array<{ fromKind: SourceNodeKind; fromId: string; toKind: NodeKind; toId: string; via: string }> = [];

      for (const r of rows) {
        const e = rowToEdge(r);
        if (ignoreContainment && e.via === 'contains') continue;
        const fromKey = `${e.fromKind}:${e.fromId}`;
        const toKey = `${e.toKind}:${e.toId}`;
        if (!targetSet.has(toKey)) continue;
        if (targetSet.has(fromKey)) continue;
        if (e.fromKind === 'app' && ignoredApps.has(e.fromId)) continue;

        blockers.push({
          fromKind: e.fromKind,
          fromId: e.fromId,
          toKind: e.toKind,
          toId: e.toId,
          via: e.via,
        });
      }
      return blockers;
    },
  };
}

export type GraphService = ReturnType<typeof createGraphService>;
