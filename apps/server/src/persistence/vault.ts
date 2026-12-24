import { z } from 'zod';
import type { Database } from './database.ts';
import type { SecretBox } from './secrets.ts';

const secretKey = z.string().regex(/^[a-z][a-z0-9:_-]{1,96}$/);

export function createVault(db: Database, box: SecretBox) {
  return {
    async list(): Promise<Array<{ key: string; updatedAt: string }>> {
      const { rows } = await db.query(
        'SELECT key, updated_at FROM platform_secrets ORDER BY key',
      );
      return rows.map((r) => ({
        key: String(r.key),
        updatedAt: new Date(r.updated_at as string).toISOString(),
      }));
    },

    async getPlaintext(key: string): Promise<string | undefined> {
      secretKey.parse(key);
      const { rows } = await db.query(
        'SELECT ciphertext FROM platform_secrets WHERE key=$1',
        [key],
      );
      if (!rows[0]) return undefined;
      return box.decrypt(String(rows[0].ciphertext));
    },

    async set(key: string, value: string): Promise<{ key: string; updatedAt: string }> {
      secretKey.parse(key);
      z.string().min(1).max(262144).parse(value);
      const ciphertext = box.encrypt(value);
      const { rows } = await db.query(
        `INSERT INTO platform_secrets(key, ciphertext, updated_at)
         VALUES($1, $2, clock_timestamp())
         ON CONFLICT(key) DO UPDATE SET ciphertext=EXCLUDED.ciphertext, updated_at=clock_timestamp()
         RETURNING key, updated_at`,
        [key, ciphertext],
      );
      return {
        key: String(rows[0].key),
        updatedAt: new Date(rows[0].updated_at as string).toISOString(),
      };
    },

    async delete(key: string): Promise<{ deleted: boolean }> {
      secretKey.parse(key);
      const { rows } = await db.query(
        'DELETE FROM platform_secrets WHERE key=$1 RETURNING key',
        [key],
      );
      return { deleted: rows.length > 0 };
    },
  };
}

export type Vault = ReturnType<typeof createVault>;
