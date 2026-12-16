import { z } from 'zod';
import type { Database } from '../persistence/database.ts';

export const workspace = z.enum(['sources', 'tasks', 'research']);
export const directoryInput = z.strictObject({
  section: workspace,
  query: z.string().trim().max(300).default(''),
  offset: z.number().int().min(0).max(1000000).default(0),
  limit: z.number().int().min(1).max(50).default(20),
});
const owners = {
  sources: ['sources', 'collection_runs', 'source_id'],
  tasks: ['processing_tasks', 'processing_runs', 'task_id'],
  research: ['research_tasks', 'research_runs', 'task_id'],
} as const;

// Select only operator-facing inventory fields. Never hand arbitrary tool
// output, settings, URLs or workflow code to instance-authored markup.
export async function directory(db: Database, input: unknown) {
  const { section, query, offset, limit } = directoryInput.parse(input);
  const [table, runs, owner] = owners[section];
  const name = section === 'sources' ? 't.name' : "(t.definition->>'name')";
  const enabled =
    section === 'sources' ? 't.enabled' : "(t.definition->>'enabled')::boolean";
  const { rows } = await db.query(
    `SELECT t.id,${name} AS name,${enabled} AS enabled,
    t.updated_at,latest.status,latest.started_at
    FROM ${table} t LEFT JOIN LATERAL (
      SELECT status,started_at FROM ${runs} WHERE ${owner}=t.id
      ORDER BY started_at DESC,id DESC LIMIT 1
    ) latest ON true
    WHERE strpos(lower(${name}),lower($1))>0
    ORDER BY t.updated_at DESC,t.id LIMIT $2 OFFSET $3`,
    [query, limit + 1, offset],
  );
  return {
    items: rows.slice(0, limit).map((row) => ({
      value: {
        id: String(row.id),
        name: String(row.name),
        enabled: row.enabled === true,
        status: row.status ?? null,
        startedAt: row.started_at
          ? new Date(row.started_at as string).toISOString()
          : null,
        updatedAt: new Date(row.updated_at as string).toISOString(),
      },
    })),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}
export const templateInput = z.strictObject({
  section: workspace,
  language: z.enum(['zh', 'en']).default('zh'),
});
export { pageTemplate } from './page-template.ts';
