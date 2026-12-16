import { randomUUID } from 'node:crypto';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Database, SqlSession } from './database.ts';
import { lockWorkflowBindings } from '../tables/publications.ts';
import type {
  CandidateInput,
  ResearchCandidate,
  ResearchRun,
  ResearchTask,
  ResearchTaskInput,
  ResearchTaskPatch,
} from '../research/contracts.ts';
import {
  researchTaskInput,
  researchTaskFingerprint,
  researchUrl,
} from '../research/contracts.ts';

type Row = Record<string, unknown>;
const iso = (v: unknown) => new Date(v as string | Date).toISOString();
const task = (r: Row): ResearchTask => ({
  ...(r.definition as ResearchTaskInput),
  // Old definitions may contain cumulative tool/token ceilings from earlier runs.
  budget: researchTaskInput.shape.budget.parse(
    (r.definition as ResearchTaskInput).budget,
  ),
  guidance: (r.definition as ResearchTaskInput).guidance ?? '',
  mode: researchTaskInput.shape.mode.parse(
    (r.definition as ResearchTaskInput).mode,
  ),
  modelProfileId: researchTaskInput.shape.modelProfileId.parse(
    (r.definition as ResearchTaskInput).modelProfileId,
  ),
  contextTables: researchTaskInput.shape.contextTables.parse(
    (r.definition as ResearchTaskInput).contextTables,
  ),
  id: String(r.id),
  revision:Number(r.revision),
  summary: String(r.summary),
  nextActions: r.next_actions as string[],
  nextRunAt: iso(r.next_run_at),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});
const candidate = (r: Row): ResearchCandidate => ({
  ...(r.details as CandidateInput),
  id: String(r.id),
  taskId: String(r.task_id),
  status: r.status as ResearchCandidate['status'],
  sourceId: r.source_id as string | null,
  sourceRunId: r.source_run_id as string | null,
  errorCode: r.error_code as string | null,
  updatedAt: iso(r.updated_at),
});
const runSummary = (r: Row): Omit<ResearchRun, 'details'> => ({
  id: String(r.id),
  taskId: String(r.task_id),
  trigger: r.trigger as ResearchRun['trigger'],
  status: r.status as ResearchRun['status'],
  summary: String(r.summary),
  errorCode: r.error_code as string | null,
  toolCalls: Number(r.tool_calls),
  tokens: Number(r.tokens),
  usageEstimated: Boolean(r.usage_estimated),
  sourceIds: r.source_ids as string[],
  startedAt: iso(r.started_at),
  finishedAt: r.finished_at ? iso(r.finished_at) : null,
});
const run = (r: Row): ResearchRun => ({
  ...runSummary(r),
  details: (r.details as ResearchRun['details']) ?? { steps: [] },
});

async function validateContextTables(tx: SqlSession, ids: string[]) {
  const unique = [...new Set(ids)];
  if (
    unique.length &&
    (
      await tx.query('SELECT id FROM data_tables WHERE id=ANY($1::text[])', [
        unique,
      ])
    ).rows.length !== unique.length
  )
    throw new CollectionError(
      'TABLE_NOT_FOUND',
      '来源发现引用的数据表不存在。',
    );
}

function conflict():never{
  throw new CollectionError('RESEARCH_REVISION_CONFLICT','调研任务已在其他地方修改或删除，请重新读取任务，核对改动后再保存。');
}
export async function saveResearchTask(
  db: SqlSession,
  definition: ResearchTaskInput,
  id?: string,
  revision?:number,
) {
  await lockWorkflowBindings(db);
  await validateContextTables(db, definition.contextTables);
  const result = id ? await db.query(
    `UPDATE research_tasks SET definition=$2::jsonb,revision=revision+1,updated_at=clock_timestamp()
      WHERE id=$1 AND revision=$3 RETURNING *`,
    [id,JSON.stringify(definition),revision],
  ) : await db.query(
    'INSERT INTO research_tasks(id,definition) VALUES($1,$2::jsonb) RETURNING *',
    [randomUUID(),JSON.stringify(definition)],
  );
  if(!result.rows.length)conflict();
  return task(result.rows[0]!);
}

export function createResearchStore(db: Database) {
  return {
    async modelProfileInUse(id: string) {
      return (
        (
          await db.query(
            "SELECT 1 FROM research_tasks WHERE lower(definition->>'modelProfileId')=$1 LIMIT 1",
            [id.toLowerCase()],
          )
        ).rows.length > 0
      );
    },
    async delete(id: string,revision:number) {
      try {
        return await db.transaction(async (tx) => {
          const row = (
            await tx.query(
              'SELECT id,revision FROM research_tasks WHERE id=$1 FOR UPDATE',
              [id],
            )
          ).rows[0];
          if (!row) throw new CollectionError('RESEARCH_TASK_NOT_FOUND');
          if(Number(row.revision)!==revision)conflict();
          if (
            (
              await tx.query(
                "SELECT id FROM research_runs WHERE task_id=$1 AND status='running' LIMIT 1",
                [id],
              )
            ).rows.length
          )
            throw new CollectionError('RESEARCH_BUSY');
          await tx.query('DELETE FROM research_tasks WHERE id=$1', [id]);
          return { deleted: true };
        });
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === '23503'
        )
          throw new CollectionError(
            'RESEARCH_TASK_REFERENCED',
            '请先解除专题关联，再删除来源发现任务。',
          );
        throw error;
      }
    },
    async list() {
      return (
        await db.query(
          `SELECT t.*, r.status AS run_status, r.started_at AS run_started_at,
            r.error_code AS run_error_code, jsonb_array_length(r.source_ids) AS run_saved_sources
          FROM research_tasks t
          LEFT JOIN LATERAL (
            SELECT status, started_at, error_code, source_ids
            FROM research_runs WHERE task_id=t.id ORDER BY started_at DESC,id DESC LIMIT 1
          ) r ON true
          ORDER BY t.created_at DESC,t.id DESC LIMIT 100`,
        )
      ).rows.map((row) => ({
        ...task(row),
        lastRun: row.run_status
          ? {
              status: row.run_status as ResearchRun['status'],
              startedAt: iso(row.run_started_at),
              errorCode: row.run_error_code as string | null,
              savedSources: Number(row.run_saved_sources),
            }
          : null,
      }));
    },
    async nextDue() {
      const row = (
        await db.query(
          `SELECT * FROM research_tasks
          WHERE definition->>'enabled' = 'true' AND next_run_at <= clock_timestamp()
          ORDER BY next_run_at, id LIMIT 1`,
        )
      ).rows[0];
      return row ? task(row) : undefined;
    },
    async get(id: string) {
      const r = (
        await db.query('SELECT * FROM research_tasks WHERE id=$1', [id])
      ).rows[0];
      return r ? task(r) : undefined;
    },
    save(id: string | undefined, definition: ResearchTaskInput,revision?:number) {
      return db.transaction((tx) => saveResearchTask(tx, definition, id,revision));
    },
    async update(id: string, patch: ResearchTaskPatch,revision:number) {
      return db.transaction(async (tx) => {
        await lockWorkflowBindings(tx);
        if (patch.contextTables)
          await validateContextTables(tx, patch.contextTables);
        const row = (
          await tx.query(
            `UPDATE research_tasks SET definition=definition || $2::jsonb,
           revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND revision=$3 RETURNING *`,
            [id, JSON.stringify(patch),revision],
          )
        ).rows[0];
        if(!row)conflict();
        return task(row);
      });
    },
    async memory(id: string, summary: string, nextActions: string[]) {
      await db.query(
        `UPDATE research_tasks SET summary=$2,next_actions=$3::jsonb,
        updated_at=clock_timestamp() WHERE id=$1`,
        [id, summary, JSON.stringify(nextActions)],
      );
    },
    async candidates(
      taskId: string,
      limit = 100,
      offset = 0,
      unresolvedFirst = false,
    ) {
      return (
        await db.query(
          `SELECT * FROM research_candidates WHERE task_id=$1 ORDER BY
           ${unresolvedFirst ? "CASE status WHEN 'ready' THEN 0 WHEN 'pending' THEN 1 WHEN 'failed' THEN 2 WHEN 'needs_user' THEN 3 ELSE 4 END, " : ''}
           updated_at DESC,id LIMIT $2 OFFSET $3`,
          [taskId, limit, offset],
        )
      ).rows.map(candidate);
    },
    async candidate(taskId: string, url: string) {
      const row = (
        await db.query(
          'SELECT * FROM research_candidates WHERE task_id=$1 AND url=$2',
          [taskId, researchUrl(url)],
        )
      ).rows[0];
      return row ? candidate(row) : undefined;
    },
    async searchChannels(query: string, limit: number) {
      // Lexical retrieval of verified public facts, not another task's brief,
      // collector code, subjective preferences or authorization grants.
      const words =
        query
          .normalize('NFKC')
          .toLowerCase()
          .match(/[\p{L}\p{N}]+/gu) ?? [];
      const terms = [
        ...new Set([
          ...words.filter((word) => word.length >= 2),
          ...words
            .filter((word) => /\p{Script=Han}/u.test(word))
            .flatMap((word) =>
              Array.from({ length: word.length - 1 }, (_, i) =>
                word.slice(i, i + 2),
              ),
            ),
        ]),
      ].slice(0, 40);
      if (!terms.length) return [];
      const result = await db.query(
        `WITH channels AS (
          SELECT DISTINCT ON (url) url,details,updated_at
          FROM research_candidates
          WHERE details->'assessment'->'review'->>'verdict'='pass'
          ORDER BY url,updated_at DESC,id DESC
        )
        SELECT url,details FROM channels c
        CROSS JOIN LATERAL (
          SELECT sum(length(term)) AS rank FROM unnest($1::text[]) term
          WHERE CASE WHEN term ~ '[一-鿿]' THEN
            strpos(lower(c.details->>'name' || ' ' ||
              (c.details->'assessment'->'samples')::text || ' ' ||
              (c.details->'assessment'->'review'->'samples')::text),term)>0
          ELSE to_tsvector('simple',c.details->>'name' || ' ' ||
              (c.details->'assessment'->'samples')::text || ' ' ||
              (c.details->'assessment'->'review'->'samples')::text) @@ plainto_tsquery('simple',term) END
        ) score
        WHERE score.rank IS NOT NULL ORDER BY score.rank DESC,updated_at DESC,url LIMIT $2`,
        [terms, limit],
      );
      return result.rows.map((row) => {
        const details = row.details as CandidateInput;
        return {
          url: String(row.url),
          name: details.name,
          checkedAt: details.assessment!.checkedAt,
          samples: details.assessment!.samples,
          evidence: details.assessment!.review!.samples,
        };
      });
    },
    async failedReviews(taskId: string) {
      const { rows } = await db.query(
        `SELECT id,error_code FROM research_candidates
         WHERE task_id=$1 AND status='failed'
         ORDER BY updated_at DESC,id LIMIT 20`,
        [taskId],
      );
      return rows.map((row) => ({
        id: String(row.id),
        errorCode: String(row.error_code ?? 'RESEARCH_FAILED'),
      }));
    },
    async ready(taskId: string, afterId?: string) {
      return (
        await db.query(
          `SELECT * FROM research_candidates WHERE task_id=$1 AND status='ready'
             AND ($2::uuid IS NULL OR (updated_at,id) > (
               SELECT updated_at,id FROM research_candidates WHERE task_id=$1 AND id=$2
             ))
             ORDER BY updated_at,id LIMIT 5`,
          [taskId,afterId??null],
        )
      ).rows.map(candidate);
    },
    async sourceIds(taskId: string): Promise<string[]> {
      return (
        await db.query(
          "SELECT DISTINCT source_id FROM research_candidates WHERE task_id=$1 AND status='integrated' AND source_id IS NOT NULL",
          [taskId],
        )
      ).rows.map((row) => String(row.source_id));
    },
    async recentVerifiedSourceIds(taskId: string): Promise<string[]> {
      return (
        await db.query(
          `SELECT source_id FROM research_candidates
           WHERE task_id=$1 AND status='integrated'
             AND source_id IS NOT NULL AND source_run_id IS NOT NULL
           GROUP BY source_id ORDER BY MAX(updated_at) DESC,source_id LIMIT 2`,
          [taskId],
        )
      ).rows.map((row) => String(row.source_id));
    },
    async reopenReady(taskId: string, fingerprint: string) {
      await db.query(
        "UPDATE research_candidates SET status='pending' WHERE task_id=$1 AND status='ready' AND details->>'taskFingerprint' IS DISTINCT FROM $2",
        [taskId, fingerprint],
      );
    },
    async saveCandidate(
      taskId: string,
      input: CandidateInput,
      sourceId?: string,
      revisableSourceId?: string,
      fingerprint?: string,
    ) {
      const url = researchUrl(input.url);
      const taskFingerprint =
        fingerprint ??
        researchTaskFingerprint(
          (
            await db.query(
              'SELECT definition FROM research_tasks WHERE id=$1',
              [taskId],
            )
          ).rows[0]!.definition as ResearchTaskInput,
        );
      const result = await db.query(
        `INSERT INTO research_candidates(id,task_id,url,details,status,source_id) VALUES($1,$2,$3,$4::jsonb,$5,$6)
        ON CONFLICT(task_id,url) DO UPDATE SET details=CASE WHEN $8::uuid=research_candidates.source_id AND research_candidates.status<>'integrated' THEN research_candidates.details || EXCLUDED.details WHEN $7 THEN research_candidates.details || (EXCLUDED.details - 'definition') WHEN research_candidates.source_id=EXCLUDED.source_id THEN research_candidates.details || (EXCLUDED.details - 'definition') WHEN research_candidates.source_id IS NOT NULL THEN research_candidates.details ELSE research_candidates.details || EXCLUDED.details END,
        status=CASE WHEN $8::uuid=research_candidates.source_id AND research_candidates.status<>'integrated' THEN EXCLUDED.status WHEN $7 THEN 'integrated' WHEN research_candidates.source_id IS NOT NULL THEN research_candidates.status ELSE EXCLUDED.status END,
        source_id=COALESCE(research_candidates.source_id,EXCLUDED.source_id),
        source_run_id=CASE WHEN $7 THEN NULL ELSE research_candidates.source_run_id END,
        error_code=CASE WHEN $8::uuid=research_candidates.source_id AND research_candidates.status<>'integrated' THEN NULL WHEN $7 THEN NULL WHEN research_candidates.source_id IS NOT NULL THEN research_candidates.error_code ELSE NULL END,
        updated_at=clock_timestamp()
        WHERE NOT $7 OR research_candidates.source_id IS NULL OR research_candidates.source_id=EXCLUDED.source_id
        RETURNING *`,
        [
          randomUUID(),
          taskId,
          url,
          JSON.stringify({ ...input, url, taskFingerprint }),
          sourceId ? 'integrated' : input.status,
          sourceId ?? null,
          Boolean(sourceId && input.existingSourceId === sourceId),
          revisableSourceId ?? null,
        ],
      );
      if (!result.rows[0]) throw new CollectionError('INPUT_CONFLICT');
      return candidate(result.rows[0]);
    },
    async markCandidate(
      id: string,
      patch: {
        status: ResearchCandidate['status'];
        sourceId?: string;
        sourceRunId?: string;
        sourceRevision?: string;
        errorCode?: string;
      },
    ) {
      await db.query(
        `UPDATE research_candidates SET status=$2,source_id=COALESCE($3,source_id),
        source_run_id=COALESCE($4,source_run_id),error_code=$5,
        details=details || $6::jsonb,updated_at=clock_timestamp() WHERE id=$1`,
        [
          id,
          patch.status,
          patch.sourceId ?? null,
          patch.sourceRunId ?? null,
          patch.errorCode ?? null,
          JSON.stringify({sourceRevision:patch.sourceRevision}),
        ],
      );
    },
    async start(taskId: string, trigger: ResearchRun['trigger']) {
      return db.transaction(async (tx) => {
        if (trigger === 'scheduled') {
          const due = await tx.query(
            `WITH timing AS (
              SELECT statement_timestamp() AS now
            )
            UPDATE research_tasks t SET next_run_at=t.next_run_at +
              (floor(extract(epoch FROM (timing.now-t.next_run_at)) /
                (t.definition->>'intervalSeconds')::integer) + 1) *
              (t.definition->>'intervalSeconds')::integer * interval '1 second'
            FROM timing
            WHERE id=$1 AND t.definition->>'enabled'='true'
              AND t.next_run_at <= timing.now
            RETURNING id`,
            [taskId],
          );
          if (!due.rows.length) throw new CollectionError('RESEARCH_BUSY');
        }
        const { rows } = await tx.query(
          'INSERT INTO research_runs(id,task_id,trigger) VALUES($1,$2,$3) RETURNING *',
          [randomUUID(), taskId, trigger],
        );
        return run(rows[0]!);
      });
    },
    async getRun(id: string) {
      const r = (
        await db.query('SELECT * FROM research_runs WHERE id=$1', [id])
      ).rows[0];
      return r ? run(r) : undefined;
    },
    async runSummaries(taskId: string, limit = 10, offset = 0) {
      return (
        await db.query(
          `SELECT id, task_id, trigger, status, summary, error_code,
            tool_calls, tokens, usage_estimated, source_ids, started_at, finished_at
           FROM research_runs WHERE task_id=$1
           ORDER BY started_at DESC,id DESC LIMIT $2 OFFSET $3`,
          [taskId, limit, offset],
        )
      ).rows.map(runSummary);
    },
    async runs(taskId: string, limit = 10, offset = 0) {
      return (
        await db.query(
          'SELECT * FROM research_runs WHERE task_id=$1 ORDER BY started_at DESC,id DESC LIMIT $2 OFFSET $3',
          [taskId, limit, offset],
        )
      ).rows.map(run);
    },
    async progress(r: ResearchRun) {
      await db.query(
        `UPDATE research_runs SET status=$2,summary=$3,error_code=$4,tool_calls=$5,tokens=$6,
        usage_estimated=$7,source_ids=$8::jsonb,finished_at=$9,details=$10::jsonb WHERE id=$1`,
        [
          r.id,
          r.status,
          r.summary,
          r.errorCode,
          r.toolCalls,
          r.tokens,
          r.usageEstimated,
          JSON.stringify(r.sourceIds),
          r.finishedAt,
          JSON.stringify(r.details),
        ],
      );
    },
    async recover() {
      await db.query(
        "UPDATE research_runs SET status='interrupted',error_code='RESEARCH_INTERRUPTED',finished_at=clock_timestamp() WHERE status='running'",
      );
    },
  };
}
export type ResearchStore = ReturnType<typeof createResearchStore>;
