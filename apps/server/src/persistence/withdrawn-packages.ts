import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Database } from './database.ts';
import type { BundleRecord } from '../tasks/bundles.ts';

export const withdrawnQuery = z.strictObject({
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(50).default(20),
});
export const restoration = z.strictObject({
  kind: z.enum(['workflow', 'bundle']),
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
});
export const restoreRequest = restoration.extend({
  review: z.string().regex(/^[a-f0-9]{64}$/),
});
const entries = `SELECT id, CASE WHEN id LIKE 'workflow:%' THEN 'workflow' ELSE 'bundle' END AS kind,
    coalesce(manifest->>'key',manifest->>'name') AS name,
    coalesce(manifest->>'title', modules->'definition'->>'name') AS title,
    manifest->>'version' AS version
  FROM application_packages
  WHERE (id LIKE 'withdrawn:%' OR id LIKE 'workflow:%') AND manifest ? 'withdrawn'`;

export function withdrawnPackages(db: Database) {
  return {
    async withdrawnKeys(keys: string[]) {
      if (!keys.length) return new Set<string>();
      const { rows } = await db.query(
        `SELECT kind || ':' || name AS key FROM (${entries}) AS saved
         WHERE (kind || ':' || name) = ANY($1::text[])`,
        [keys],
      );
      return new Set(rows.map((row) => String(row.key)));
    },
    async listWithdrawn(input: unknown) {
      const { offset, limit } = withdrawnQuery.parse(input);
      const { rows } = await db.query(
        `SELECT kind,name AS id,title,version FROM (${entries}) AS saved ORDER BY kind,name,id OFFSET $1 LIMIT $2`,
        [offset, limit + 1],
      );
      return {
        items: rows.slice(0, limit),
        nextOffset: rows.length > limit ? offset + limit : null,
      };
    },
    async withdrawnOriginal({ kind, id }: z.output<typeof restoration>) {
      // Read the retained original only. The normal package reviewer checks
      // current members, table ownership and all revisions before any write.
      const { rows } = await db.query(
        `SELECT p.manifest,p.modules FROM application_packages p
        JOIN (${entries}) saved ON saved.id=p.id WHERE saved.kind=$1 AND saved.name=$2 LIMIT 2`,
        [kind, id],
      );
      if (rows.length !== 1)
        throw new CollectionError('APPLICATION_BASE_MISSING');
      const modules = rows[0].modules as Record<string, unknown>;
      if (kind === 'workflow')
        return {
          format: 'omniweaver.workflow/1',
          definition: modules.definition,
        };
      const manifest = rows[0].manifest as BundleRecord;
      const keys = Object.values(manifest.members).map(
        (taskId) => 'workflow:' + taskId,
      );
      const originals = await db.query(
        "SELECT id,modules->'definition' AS definition FROM application_packages WHERE id=ANY($1::text[])",
        [keys],
      );
      if (originals.rows.length !== keys.length)
        throw new CollectionError('APPLICATION_BASE_MISSING');
      return {
        format: 'omniweaver.bundle/1',
        key: id,
        title: manifest.title,
        version: manifest.version,
        workflows: keys.map(
          (key) => originals.rows.find((row) => row.id === key)!.definition,
        ),
        tables: Object.values(
          (modules.tables ?? {}) as Record<string, unknown>,
        ),
      };
    },
  };
}
