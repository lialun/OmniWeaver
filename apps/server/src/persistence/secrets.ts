import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import type { Database } from './database.ts';
import { CollectionError } from '@omniweaver/collector-engine';

const NAME = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const MAX_VALUE_BYTES = 64 * 1024;
const MAX_VALUES = 50;

export interface SecretStore {
  list(sourceId: string): Promise<string[]>;
  get(
    sourceId: string,
    name: string,
    destination?: string,
  ): Promise<string | undefined>;
  set(sourceId: string, values: Record<string, string>): Promise<string[]>;
  remove(sourceId: string, name: string): Promise<void>;
}

function keyFrom(secretKey: string | undefined, apiToken: string): Buffer {
  if (secretKey) {
    const hex = /^[a-f0-9]{64}$/i.test(secretKey)
      ? Buffer.from(secretKey, 'hex')
      : undefined;
    const base64 = /^[A-Za-z0-9+/]{43}=?$/.test(secretKey)
      ? Buffer.from(secretKey, 'base64')
      : undefined;
    if (hex?.length === 32) return hex;
    if (base64?.length === 32) return base64;
    throw new Error('SECRETS_KEY must be a 32-byte hex or base64 value');
  }
  // API_TOKEN is already required and never empty; deriving avoids another
  // mandatory local setting while SECRETS_KEY remains the production option.
  return createHash('sha256').update(`omniweaver-secrets:${apiToken}`).digest();
}

function encrypt(key: Buffer, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final(),
  ]);
  return [
    'v1',
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    encrypted.toString('base64url'),
  ].join('.');
}

function decrypt(key: Buffer, value: string): string | undefined {
  const [version, iv, tag, encrypted] = value.split('.');
  if (version !== 'v1' || !iv || !tag || encrypted === undefined)
    return undefined;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(iv, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(encrypted, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return undefined;
  }
}

export interface SecretBox {
  encrypt(value: string): string;
  decrypt(value: string): string | undefined;
}

export function createSecretBox(options: {
  apiToken: string;
  secretKey?: string;
}): SecretBox {
  const key = keyFrom(options.secretKey, options.apiToken);
  return {
    encrypt: (value) => encrypt(key, value),
    decrypt: (value) => decrypt(key, value),
  };
}

export function createSecretStore(
  db: Database,
  options: { apiToken: string; secretKey?: string },
): SecretStore {
  const box = createSecretBox(options);
  async function list(sourceId: string): Promise<string[]> {
    return (
      await db.query(
        'SELECT name FROM source_secrets WHERE source_id=$1 ORDER BY name',
        [sourceId],
      )
    ).rows.map((row) => String(row.name));
  }
  return {
    list,
    async get(sourceId, name, destination) {
      const result = await db.query(
        'SELECT value FROM source_secrets WHERE source_id=$1 AND name=$2',
        [sourceId, name],
      );
      if (!result.rows.length) return undefined;
      if (destination) {
        // Matching names and exact permitted destinations diagnose an orphaned
        // local copy; they never select an account or expose its credentials.
        const managed = await db.query(
          `SELECT 1 FROM auth_connections c,
           jsonb_array_elements(c.config->'credentialTargets') target
           WHERE c.credentials_encrypted IS NOT NULL
           AND target->>'secretName'=$1 AND target->'useAt' ? $2 LIMIT 1`,
          [name, new URL(destination).origin],
        );
        if (managed.rows.length)
          throw new CollectionError(
            'AUTH_CONNECTION_REQUIRED',
            '此来源仍在使用独立凭据，请先关联登录账号，再统一使用该账号的最新凭据',
          );
      }
      return box.decrypt(String(result.rows[0].value));
    },
    async set(sourceId, values) {
      const entries = Object.entries(values);
      if (!entries.length || entries.length > MAX_VALUES)
        throw new CollectionError('INVALID_SECRET');
      for (const [name, value] of entries) {
        if (!NAME.test(name)) throw new CollectionError('INVALID_SECRET_NAME');
        if (typeof value !== 'string' || !value)
          throw new CollectionError('INVALID_SECRET_VALUE');
        if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES)
          throw new CollectionError('SECRET_TOO_LARGE');
      }
      await db.transaction(async (tx) => {
        // Serialize with account binding: a source must never acquire a stale
        // shadow of a credential owned by its selected account.
        const source = (
          await tx.query(
            'SELECT auth_connection_id FROM sources WHERE id=$1 FOR UPDATE',
            [sourceId],
          )
        ).rows[0];
        if (!source) throw new CollectionError('SOURCE_NOT_FOUND');
        if (source.auth_connection_id) {
          const connection = (
            await tx.query('SELECT config FROM auth_connections WHERE id=$1', [
              source.auth_connection_id,
            ])
          ).rows[0];
          const targets =
            (
              connection?.config as
                | { credentialTargets?: Array<{ secretName: string }> }
                | undefined
            )?.credentialTargets ?? [];
          if (
            entries.some(([name]) =>
              targets.some((target) => target.secretName === name),
            )
          )
            throw new CollectionError(
              'AUTH_CREDENTIAL_MANAGED',
              '此凭据由关联账号统一管理，请在登录账号中重新登录；所有关联来源会共用新凭据',
            );
        }
        for (const [name, value] of entries) {
          await tx.query(
            `INSERT INTO source_secrets(source_id,name,value,updated_at)
             VALUES ($1,$2,$3,clock_timestamp())
             ON CONFLICT (source_id,name)
             DO UPDATE SET value=EXCLUDED.value,updated_at=EXCLUDED.updated_at`,
            [sourceId, name, box.encrypt(value)],
          );
        }
      });
      return list(sourceId);
    },
    async remove(sourceId, name) {
      await db.query(
        'DELETE FROM source_secrets WHERE source_id=$1 AND name=$2',
        [sourceId, name],
      );
    },
  };
}
