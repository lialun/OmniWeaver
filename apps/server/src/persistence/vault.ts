import { z } from 'zod';
import type { Database } from './database.ts';
import type { SecretBox } from './secrets.ts';

const secretKey = z.string().regex(/^[a-z][a-z0-9:_-]{1,96}$/);

type CookieMetaEntry = {
  name: string;
  valueLength: number;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  expiresAt?: string | null;
  isExpired?: boolean;
};

type FieldMetaEntry = {
  name: string;
  type: string;
  present: boolean;
  valueLength?: number;
  itemCount?: number;
};

export function inspectSecretPayloadMeta(rawValue: string): {
  format: 'json' | 'string';
  valueLength: number;
  fields: FieldMetaEntry[];
  cookies: CookieMetaEntry[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    return { format: 'string', valueLength: rawValue.length, fields: [], cookies: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { format: 'string', valueLength: rawValue.length, fields: [], cookies: [] };
  }

  const obj = parsed as Record<string, unknown>;
  const fields: FieldMetaEntry[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const type = Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
    const present = v !== null && v !== undefined && v !== '';
    fields.push({
      name: k,
      type,
      present,
      ...(typeof v === 'string' ? { valueLength: v.length } : {}),
      ...(Array.isArray(v) ? { itemCount: v.length } : {}),
    });
  }

  const cookiesByName = new Map<string, CookieMetaEntry>();
  const nowMs = Date.now();
  if (Array.isArray(obj.browser_cookies)) {
    for (const item of obj.browser_cookies) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const c = item as Record<string, unknown>;
      const name = typeof c.name === 'string' ? c.name.trim() : '';
      if (!name) continue;
      const value = typeof c.value === 'string' ? c.value : '';
      const expNum = typeof c.expires === 'number' && Number.isFinite(c.expires) && c.expires > 0 ? c.expires : null;
      const expiresAt = expNum !== null ? new Date(expNum * 1000).toISOString() : null;
      const isExpired = expNum !== null ? expNum * 1000 <= nowMs : undefined;
      cookiesByName.set(name, {
        name,
        valueLength: value.length,
        ...(typeof c.domain === 'string' && c.domain ? { domain: c.domain } : {}),
        ...(typeof c.path === 'string' && c.path ? { path: c.path } : {}),
        ...(typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {}),
        ...(typeof c.secure === 'boolean' ? { secure: c.secure } : {}),
        ...(expiresAt !== null ? { expiresAt } : { expiresAt: null }),
        ...(typeof isExpired === 'boolean' ? { isExpired } : {}),
      });
    }
  }
  if (typeof obj.cookie === 'string' && obj.cookie.trim()) {
    for (const seg of obj.cookie.split(';')) {
      const trimmed = seg.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const name = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (!name) continue;
      if (!cookiesByName.has(name)) {
        cookiesByName.set(name, { name, valueLength: val.length });
      }
    }
  }

  return {
    format: 'json',
    valueLength: rawValue.length,
    fields,
    cookies: [...cookiesByName.values()],
  };
}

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

    async inspectMeta(key: string): Promise<
      | ({
          key: string;
          updatedAt: string;
        } & ReturnType<typeof inspectSecretPayloadMeta>)
      | undefined
    > {
      secretKey.parse(key);
      const { rows } = await db.query(
        'SELECT ciphertext, updated_at FROM platform_secrets WHERE key=$1',
        [key],
      );
      if (!rows[0]) return undefined;
      const plain = box.decrypt(String(rows[0].ciphertext));
      if (plain === undefined) return undefined;
      return {
        key,
        updatedAt: new Date(rows[0].updated_at as string).toISOString(),
        ...inspectSecretPayloadMeta(plain),
      };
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
