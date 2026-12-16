import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Database } from '../persistence/database.ts';
import { redact } from './redaction.ts';

export const feedbackDefinition = z
  .object({
    summary: z.string().trim().min(1).max(160),
    observation: z.string().trim().min(1).max(4000),
    recommendation: z.string().trim().min(1).max(4000),
    evidence: z.array(z.string().trim().min(1).max(500)).max(12).default([]),
    status: z.enum(['open', 'resolved']).default('open'),
    resolution: z
      .object({
        outcome: z.enum(['applied', 'duplicate', 'not_actionable']),
        targets: z.array(z.string().trim().min(1).max(300)).max(12),
        verification: z.string().trim().min(1).max(2000),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((value) => value.status !== 'resolved' || Boolean(value.resolution), {
    message: 'Resolving feedback requires an explicit outcome and verification',
    path: ['resolution'],
  })
  .refine(
    (value) =>
      value.resolution?.outcome !== 'applied' ||
      Boolean(value.resolution.targets.length),
    {
      message:
        'Applied feedback must identify the maintained files or contracts',
      path: ['resolution', 'targets'],
    },
  );
const input = z
  .object({
    id: z.uuid().toLowerCase().optional(),
    revision: z.number().int().positive().optional(),
    definition: feedbackDefinition,
  })
  .strict()
  .refine((value) => Boolean(value.id) === Boolean(value.revision), {
    message: 'Updating feedback requires its ID and revision',
  });
const row = (value: Record<string, unknown>) => ({
  id: String(value.id),
  revision: Number(value.revision),
  definition: value.definition as z.output<typeof feedbackDefinition>,
  createdAt: new Date(value.created_at as Date | string).toISOString(),
  updatedAt: new Date(value.updated_at as Date | string).toISOString(),
});

/** Feedback is evidence for maintenance, never an automatically installed instruction. */
export function createFeedbackService(db: Database) {
  return {
    async list(
      options: {
        status?: 'open' | 'resolved';
        limit?: number;
        offset?: number;
      } = {},
    ) {
      const value = z
        .object({
          status: z.enum(['open', 'resolved']).optional(),
          limit: z.number().int().min(1).max(100).default(20),
          offset: z.number().int().min(0).max(100000).default(0),
        })
        .strict()
        .parse(options);
      const result = await db.query(
        `SELECT id,revision,definition->>'summary' AS summary,definition->>'status' AS status,updated_at
        FROM platform_feedback WHERE ($1::text IS NULL OR definition->>'status'=$1) ORDER BY updated_at DESC,id LIMIT $2 OFFSET $3`,
        [value.status ?? null, value.limit + 1, value.offset],
      );
      return {
        items: result.rows.slice(0, value.limit).map((r) => ({
          id: String(r.id),
          revision: Number(r.revision),
          summary: String(r.summary),
          status: r.status as 'open' | 'resolved',
          updatedAt: new Date(r.updated_at as Date | string).toISOString(),
        })),
        nextOffset:
          result.rows.length > value.limit ? value.offset + value.limit : null,
      };
    },
    async get(id: string) {
      const [found] = (
        await db.query('SELECT * FROM platform_feedback WHERE id=$1', [
          z.uuid().toLowerCase().parse(id),
        ])
      ).rows;
      if (!found)
        throw new CollectionError('FEEDBACK_NOT_FOUND', '经验反馈不存在。');
      return row(found);
    },
    async save(value: unknown) {
      const { id, revision, definition } = input.parse(value);
      const encoded = JSON.stringify({
        ...definition,
        summary: redact(definition.summary),
        observation: redact(definition.observation),
        recommendation: redact(definition.recommendation),
        evidence: definition.evidence.map((text) => redact(text)),
        ...(definition.resolution
          ? {
              resolution: {
                ...definition.resolution,
                verification: redact(definition.resolution.verification),
                targets: definition.resolution.targets.map((text) =>
                  redact(text),
                ),
              },
            }
          : {}),
      });
      const result = id
        ? await db.query(
            'UPDATE platform_feedback SET definition=$2::jsonb,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND revision=$3 RETURNING *',
            [id, encoded, revision],
          )
        : await db.query(
            'INSERT INTO platform_feedback(id,definition) VALUES($1,$2::jsonb) RETURNING *',
            [randomUUID(), encoded],
          );
      if (!result.rows.length)
        throw new CollectionError(
          'FEEDBACK_REVISION_CONFLICT',
          '经验反馈已更新，请重新读取后合并。',
        );
      return row(result.rows[0]);
    },
  };
}
export type FeedbackService = ReturnType<typeof createFeedbackService>;
