import { readFile } from 'node:fs/promises';
import type { Database } from './database.ts';

const SCHEMA_VERSION_KEY = '_schema_version';
const MIGRATION_ADVISORY_LOCK_ID = 79410283;

export interface PlatformMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

const BASE_SCHEMA_URL = new URL('../../schema.sql', import.meta.url);

/**
 * Append-only platform schema migrations for the `public` microkernel registry tables.
 * Never mutate already-released entries; append a new higher `version` entry instead.
 */
async function loadMigrations(): Promise<readonly PlatformMigration[]> {
  const baseSql = await readFile(BASE_SCHEMA_URL, 'utf8');
  return [
    {
      version: 1,
      name: 'base_microkernel_schema',
      sql: baseSql,
    },
    {
      version: 2,
      name: 'mcp_clients_scope_and_token_prefix',
      sql: `
        ALTER TABLE public.mcp_clients
          ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'dev' CHECK (scope IN ('dev', 'app')),
          ADD COLUMN IF NOT EXISTS token_prefix text NOT NULL DEFAULT '';
      `,
    },
    {
      version: 3,
      name: 'platform_app_revisions',
      sql: `
        CREATE TABLE IF NOT EXISTS public.platform_app_revisions (
          app_id text NOT NULL REFERENCES public.platform_apps(id) ON DELETE CASCADE,
          revision integer NOT NULL,
          version text NOT NULL DEFAULT '1.0.0',
          kind text NOT NULL DEFAULT 'snapshot' CHECK (kind IN ('package_base', 'pre_upgrade', 'snapshot')),
          bundle jsonb NOT NULL,
          actor text NOT NULL DEFAULT 'system',
          summary text NOT NULL DEFAULT '',
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          PRIMARY KEY (app_id, revision)
        );
        CREATE INDEX IF NOT EXISTS idx_platform_app_revisions_kind
          ON public.platform_app_revisions (app_id, kind, revision DESC);
      `,
    },
    {
      version: 4,
      name: 'mcp_clients_unify_single_mcp',
      sql: `
        ALTER TABLE public.mcp_clients DROP COLUMN IF EXISTS scope;
        DELETE FROM public.app_settings WHERE key = 'action_visibility_overrides';
      `,
    },
  ];
}

export async function runMigrations(
  db: Database,
  extraMigrations: readonly PlatformMigration[] = [],
): Promise<{ previousVersion: number; currentVersion: number; applied: number[] }> {
  const migrations = [...(await loadMigrations()), ...extraMigrations].sort(
    (a, b) => a.version - b.version,
  );

  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK_ID]);

    const settingsExists = Boolean(
      (await tx.query(`SELECT to_regclass('public.app_settings') AS reg`)).rows[0]?.reg,
    );
    let currentVersion = 0;
    if (settingsExists) {
      const verRes = await tx.query(
        'SELECT value FROM public.app_settings WHERE key = $1',
        [SCHEMA_VERSION_KEY],
      );
      const raw = verRes.rows[0]?.value;
      const parsed = typeof raw === 'number' ? raw : Number(raw);
      if (Number.isInteger(parsed) && parsed > 0) {
        currentVersion = parsed;
      }
    }

    const previousVersion = currentVersion;
    const applied: number[] = [];

    for (const migration of migrations) {
      if (migration.version <= currentVersion) continue;
      await tx.exec(migration.sql);
      currentVersion = migration.version;
      applied.push(migration.version);
      await tx.query(
        `INSERT INTO public.app_settings (key, value, updated_at)
         VALUES ($1, to_jsonb($2::int), clock_timestamp())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [SCHEMA_VERSION_KEY, currentVersion],
      );
    }

    await tx.exec(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
          CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END $$;
    `);

    return { previousVersion, currentVersion, applied };
  });
}
