import type { Database, SqlSession } from '../persistence/database.ts';
import type { JsonValue } from '../apps/contracts.ts';
import { uuidv7 } from './ids.ts';

export type AuditEntryInput = {
  actor: string;
  action: string;
  targetKind: 'app' | 'module' | 'record' | 'table' | 'file' | 'secret' | 'setting';
  targetId: string;
  summary: string;
  detail?: Record<string, JsonValue>;
};

export type AuditRecord = {
  id: string;
  actor: string;
  action: string;
  targetKind: string;
  targetId: string;
  summary: string;
  detail: Record<string, JsonValue>;
  createdAt: string;
};

export function createAuditService(db: Database) {
  return {
    async log(entry: AuditEntryInput, tx?: SqlSession): Promise<AuditRecord> {
      const id = uuidv7();
      const runner = tx ?? db;
      const detail = entry.detail ?? {};
      const { rows } = await runner.query(
        `INSERT INTO public.platform_audit (id, actor, action, target_kind, target_id, summary, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         RETURNING *`,
        [
          id,
          entry.actor,
          entry.action,
          entry.targetKind,
          entry.targetId,
          entry.summary,
          JSON.stringify(detail),
        ],
      );
      const row = rows[0];
      return {
        id: String(row.id),
        actor: String(row.actor),
        action: String(row.action),
        targetKind: String(row.target_kind),
        targetId: String(row.target_id),
        summary: String(row.summary ?? ''),
        detail: (row.detail ?? {}) as Record<string, JsonValue>,
        createdAt: new Date(row.created_at as string).toISOString(),
      };
    },

    async list(filter?: {
      targetKind?: string;
      targetId?: string;
      actor?: string;
      limit?: number;
    }): Promise<AuditRecord[]> {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.targetKind) {
        params.push(filter.targetKind);
        clauses.push(`target_kind = $${params.length}`);
      }
      if (filter?.targetId) {
        params.push(filter.targetId);
        clauses.push(`target_id = $${params.length}`);
      }
      if (filter?.actor) {
        params.push(filter.actor);
        clauses.push(`actor = $${params.length}`);
      }
      const limit = Math.max(1, Math.min(filter?.limit ?? 50, 200));
      params.push(limit);
      const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const { rows } = await db.query(
        `SELECT * FROM public.platform_audit
         ${whereSql}
         ORDER BY created_at DESC, id DESC
         LIMIT $${params.length}`,
        params,
      );
      return rows.map((row) => ({
        id: String(row.id),
        actor: String(row.actor),
        action: String(row.action),
        targetKind: String(row.target_kind),
        targetId: String(row.target_id),
        summary: String(row.summary ?? ''),
        detail: (row.detail ?? {}) as Record<string, JsonValue>,
        createdAt: new Date(row.created_at as string).toISOString(),
      }));
    },
  };
}

export type AuditService = ReturnType<typeof createAuditService>;
