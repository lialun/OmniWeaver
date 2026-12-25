import { createSecretBox } from './secrets.ts';
import type { Database, SqlSession } from './database.ts';

export interface SettingsStore {
  get(key: string): Promise<string | undefined>;
  /** Pass undefined/null to remove the override. */
  set(key: string, value: string | null | undefined): Promise<void>;
}

export function createSettingsStore(
  db: Database,
  options: { apiToken: string; secretKey?: string },
): SettingsStore {
  const box = createSecretBox(options);
  async function write(session: SqlSession, key: string, value: string | null | undefined) {
    if (!value) {
      await session.query('DELETE FROM app_settings WHERE key=$1', [key]);
      return;
    }
    await session.query(
      `INSERT INTO app_settings(key,value,updated_at)
       VALUES ($1,to_jsonb($2::text),clock_timestamp())
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=EXCLUDED.updated_at`,
      [key, box.encrypt(value)],
    );
  }
  return {
    async get(key) {
      const result = await db.query(
        'SELECT value FROM app_settings WHERE key=$1',
        [key],
      );
      if (!result.rows.length) return undefined;
      const raw = result.rows[0].value;
      const text =
        typeof raw === 'string' && raw.startsWith('"') && raw.endsWith('"')
          ? (() => {
              try {
                return String(JSON.parse(raw));
              } catch {
                return raw;
              }
            })()
          : String(raw);
      return box.decrypt(text);
    },
    set: (key, value) => write(db, key, value),
  };
}

