import { createSecretBox } from './secrets.ts';
import type { Database, SqlSession } from './database.ts';

export interface SettingsStore {
  writeInTransaction?(session: SqlSession,key:string,value:string):Promise<void>;
  get(key: string): Promise<string | undefined>;
  /** Pass undefined/null to remove the override. */
  set(key: string, value: string | null | undefined): Promise<void>;
  getMany?(keys: string[]): Promise<Record<string, string | undefined>>;
  setMany?(values: Record<string, string | null>): Promise<void>;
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
    writeInTransaction: write,
    async get(key) {
      const result = await db.query(
        'SELECT value FROM app_settings WHERE key=$1',
        [key],
      );
      if (!result.rows.length) return undefined;
      return box.decrypt(String(result.rows[0].value));
    },
    set: (key, value) => write(db, key, value),
    async getMany(keys) {
      const result = await db.query(
        'SELECT key,value FROM app_settings WHERE key=ANY($1::text[])',
        [keys],
      );
      return Object.fromEntries(result.rows.map(row => [String(row.key), box.decrypt(String(row.value))]));
    },
    async setMany(values) {
      await db.transaction(async (session) => {
        for (const [key, value] of Object.entries(values)) await write(session, key, value);
      });
    },
  };
}

export const platformLanguages = ['zh', 'en'] as const;
export type PlatformLanguage = (typeof platformLanguages)[number];
/** Key stored in app_settings; absence means the user never chose explicitly. */
export const platformLanguageKey = 'ui_language';
export const defaultPlatformLanguage: PlatformLanguage = 'zh';

export interface PlatformLanguageState {
  language: PlatformLanguage;
  /**
   * True once the operator picked a language on the frontend or confirmed one
   * in chat. When false, agents mirror the user's language instead of asking.
   */
  explicit: boolean;
}

export async function getPlatformLanguage(
  store: SettingsStore,
): Promise<PlatformLanguageState> {
  const stored = await store.get(platformLanguageKey);
  return platformLanguages.includes(stored as PlatformLanguage)
    ? { language: stored as PlatformLanguage, explicit: true }
    : { language: defaultPlatformLanguage, explicit: false };
}

