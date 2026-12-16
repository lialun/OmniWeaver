import type { Database } from './database.ts';

export type RepairStatus = 'succeeded' | 'no_change' | 'maintenance' | 'needs_user' | 'unfixable' | 'failed';
export type RepairViewStatus = 'running' | RepairStatus;
export interface RepairReport {
  flow?: {
    revision:string;
    checks:string[];
    investigate:boolean;
    decisions:string[];
  };
  summary?: string;
  nextStep?: string;
  /** The attempt had access to the host's shared-adapter repair path. */
  sharedAdapterScope?: true;
  reason?: 'model_interrupted' | 'model_unavailable' | 'interrupted' | 'verification_failed' | 'proxy';
}

export interface RepairRecord {
  id: string;
  sourceId: string;
  status: RepairViewStatus;
  failureCode: string | null;
  failureMessage: string | null;
  diagnosis: string | null;
  report?: RepairReport;
  model: string | null;
  trigger: 'auto' | 'manual';
  startedAt: string;
  finishedAt: string | null;
  committed: boolean;
  sourceUpdatedAt: string | null;
  runId: string | null;
  conversationId: string | null;
  phase?: string | null;
  createdAt: string;
}

export interface RepairLesson {
  failureCode: string | null;
  status: RepairStatus;
  diagnosis: string;
  createdAt: string;
}

export interface RepairStore {
  list(sourceId: string, limit: number, offset?:number): Promise<RepairRecord[]>;
  /** Previous diagnoses for every source on the same site, newest first. */
  lessons(host: string, limit: number): Promise<RepairLesson[]>;
  get(id: string): Promise<RepairRecord | undefined>;
  finish(input: {
    id: string;
    sourceId: string;
    status: RepairStatus;
    failureCode: string | null;
    failureMessage: string | null;
    diagnosis: string | null;
    report?: RepairReport;
    model: string | null;
    committed: boolean;
    sourceUpdatedAt?: string | null;
    runId?: string | null;
    conversationId?: string | null;
    trigger?: 'auto' | 'manual';
  }): Promise<RepairRecord>;
  hasSuccessfulRun(sourceId: string): Promise<boolean>;
}

type Row = Record<string, unknown>;
const iso = (value: unknown) => new Date(value as string | Date).toISOString();
const optional = (value: unknown) =>
  value === null || value === undefined ? null : String(value);
function record(row: Row): RepairRecord {
  return {
    id: String(row.id),
    sourceId: String(row.source_id),
    status: row.status as RepairViewStatus,
    failureCode: optional(row.failure_code),
    failureMessage: optional(row.failure_message),
    diagnosis: optional(row.diagnosis),
    ...(row.report ? { report: row.report as RepairReport } : {}),
    model: optional(row.model),
    trigger: row.trigger === 'auto' ? 'auto' : 'manual',
    startedAt: iso(row.started_at ?? row.created_at),
    finishedAt:
      row.finished_at === null || row.finished_at === undefined
        ? null
        : iso(row.finished_at),
    committed: Boolean(row.committed),
    sourceUpdatedAt:
      row.source_updated_at === null || row.source_updated_at === undefined
        ? null
        : iso(row.source_updated_at),
    runId: optional(row.run_id),
    conversationId: optional(row.conversation_id),
    createdAt: iso(row.created_at),
  };
}

export function createRepairStore(db: Database): RepairStore & {
  pruneAutomatic(days: number): Promise<void>;
} {
  return {
    async pruneAutomatic(days) {
      await db.transaction(async (tx) => {
        // Lock dedicated transcripts before removing repair rows, in the same
        // order as interactive transcript deletion. Shared chat is never owned here.
        const conversations = await tx.query(
          `SELECT c.id FROM agent_conversations c
           WHERE c.kind='auto_repair' AND c.status<>'running'
             AND (c.created_at < now() - $1::int * interval '24 hours'
               OR EXISTS (SELECT 1 FROM source_repairs r WHERE r.conversation_id=c.id))
             AND NOT EXISTS (
               SELECT 1 FROM source_repairs r WHERE r.conversation_id=c.id
                 AND (r.trigger<>'auto' OR coalesce(r.finished_at,r.created_at) >= now() - $1::int * interval '24 hours')
             )
           ORDER BY c.id FOR UPDATE OF c`,
          [days],
        );
        const removed = await tx.query(
          `DELETE FROM source_repairs r
           WHERE r.trigger='auto'
             AND coalesce(r.finished_at,r.created_at) < now() - $1::int * interval '24 hours'
             AND NOT EXISTS (
               SELECT 1 FROM agent_conversations c WHERE c.id=r.conversation_id
                 AND c.kind='auto_repair' AND c.status='running'
             )
           RETURNING r.id`,
          [days],
        );
        const repairIds = removed.rows.map(({ id }) => String(id));
        const conversationIds = conversations.rows.map(({ id }) => String(id));
        if (repairIds.length || conversationIds.length) {
          await tx.query(
            `DELETE FROM ai_model_calls WHERE module='repair'
             AND (operation_id=ANY($1::text[]) OR context->>'conversationId'=ANY($2::text[]))`,
            [repairIds, conversationIds],
          );
        }
        if (conversationIds.length)
          await tx.query('DELETE FROM agent_conversations WHERE id=ANY($1::uuid[])', [conversationIds]);
      });
    },
    async list(sourceId, limit, offset=0) {
      return (
        await db.query(
          `SELECT * FROM source_repairs WHERE source_id=$1
           ORDER BY started_at DESC,id DESC LIMIT $2 OFFSET $3`,
          [sourceId, limit, offset],
        )
      ).rows.map(record);
    },
    async get(id) {
      const row = (
        await db.query('SELECT * FROM source_repairs WHERE id=$1', [id])
      ).rows[0];
      return row ? record(row) : undefined;
    },
    async finish(input) {
      const result = await db.query(
        `INSERT INTO source_repairs
         (id,source_id,status,failure_code,failure_message,diagnosis,model,started_at,finished_at,committed,source_updated_at,run_id,conversation_id,trigger,report)
         VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp(),clock_timestamp(),$8,$9,$10,$11,$12,$13)
         ON CONFLICT(id) DO UPDATE SET status=EXCLUDED.status,
         failure_code=EXCLUDED.failure_code,failure_message=EXCLUDED.failure_message,
         diagnosis=EXCLUDED.diagnosis,model=EXCLUDED.model,committed=EXCLUDED.committed,
         source_updated_at=EXCLUDED.source_updated_at,run_id=EXCLUDED.run_id,
         conversation_id=EXCLUDED.conversation_id,report=EXCLUDED.report,finished_at=clock_timestamp()
         RETURNING *`,
        [
          input.id,
          input.sourceId,
          input.status,
          input.failureCode,
          input.failureMessage,
          input.diagnosis,
          input.model,
          input.committed,
          input.sourceUpdatedAt ?? null,
          input.runId ?? null,
          input.conversationId ?? null,
          input.trigger ?? 'manual',
          input.report ?? null,
        ],
      );
      return record(result.rows[0]);
    },
    async lessons(host, limit) {
      const rows = (
        await db.query(
          `SELECT sr.failure_code, sr.status, sr.diagnosis, sr.created_at
           FROM source_repairs sr
           JOIN sources s ON s.id = sr.source_id
           WHERE sr.diagnosis IS NOT NULL
             AND lower(regexp_replace(
               split_part(split_part(split_part(s.url, '://', 2), '/', 1), ':', 1),
               '^www\.', ''
             )) = $1
           ORDER BY sr.created_at DESC
           LIMIT $2`,
          [host, limit * 3],
        )
      ).rows;
      const seen = new Set<string>();
      const lessons: RepairLesson[] = [];
      for (const row of rows) {
        const code =
          row.failure_code === null ? 'UNKNOWN' : String(row.failure_code);
        if (seen.has(code)) continue;
        seen.add(code);
        lessons.push({
          failureCode:
            row.failure_code === null ? null : String(row.failure_code),
          status: row.status as RepairStatus,
          diagnosis: String(row.diagnosis),
          createdAt: iso(row.created_at),
        });
        if (lessons.length >= limit) break;
      }
      return lessons;
    },
    async hasSuccessfulRun(sourceId) {
      const result = await db.query(
        "SELECT EXISTS(SELECT 1 FROM collection_runs WHERE source_id=$1 AND status='succeeded') AS found",
        [sourceId],
      );
      return Boolean(result.rows[0]?.found);
    },
  };
}
