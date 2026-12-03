import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { Database } from './database.ts';

type Row = Record<string, unknown>;
const iso = (value: unknown) => new Date(value as string | Date).toISOString();

export interface McpClient {
  id: string;
  name: string;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}
const client = (row: Row): McpClient => ({
  id: String(row.id),
  name: String(row.name),
  createdAt: iso(row.created_at),
  revokedAt:
    row.revoked_at === null || row.revoked_at === undefined
      ? null
      : iso(row.revoked_at),
  lastUsedAt:
    row.last_used_at === null || row.last_used_at === undefined
      ? null
      : iso(row.last_used_at),
});
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

export function createMcpStore(db: Database) {
  const PAIR_CODE_TTL_MS = 60_000;
  const pairCodes = new Map<string, number>();
  return {
    hash,
    async createPairCode() {
      // Pairing codes live for 60 seconds and are never persisted: a restart
      // simply invalidates outstanding codes.
      const now = Date.now();
      for (const [key, expiresAt] of pairCodes)
        if (expiresAt <= now) pairCodes.delete(key);
      const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
      const expiresAt = now + PAIR_CODE_TTL_MS;
      pairCodes.clear();
      pairCodes.set(hash(code), expiresAt);
      return { code, expiresAt: new Date(expiresAt).toISOString() };
    },
    async redeemPairCode(code: string, name: string) {
      const key = hash(code);
      const expiresAt = pairCodes.get(key);
      if (!expiresAt || expiresAt <= Date.now()) {
        pairCodes.delete(key);
        return undefined;
      }
      pairCodes.delete(key);
      const id = randomUUID();
      const token = randomBytes(32).toString('base64url');
      await db.query(
        `INSERT INTO mcp_clients(id,name,token_hash) VALUES($1,$2,$3)`,
        [id, name, hash(token)],
      );
      return { clientId: id, token };
    },
    async authenticate(token: string) {
      const row = (
        await db.query(
          `SELECT * FROM mcp_clients WHERE token_hash=$1 AND revoked_at IS NULL`,
          [hash(token)],
        )
      ).rows[0];
      if (!row) return undefined;
      await db.query(
        'UPDATE mcp_clients SET last_used_at=clock_timestamp() WHERE id=$1',
        [row.id],
      );
      return client(row);
    },
    async list(limit: number, offset: number) {
      return (
        await db.query(
          `SELECT * FROM mcp_clients ORDER BY created_at DESC,id DESC LIMIT $1 OFFSET $2`,
          [limit, offset],
        )
      ).rows.map(client);
    },
    async revoke(id: string) {
      await db.query(
        'UPDATE mcp_clients SET revoked_at=coalesce(revoked_at,clock_timestamp()) WHERE id=$1',
        [id],
      );
    },
  };
}
export type McpStore = ReturnType<typeof createMcpStore>;
