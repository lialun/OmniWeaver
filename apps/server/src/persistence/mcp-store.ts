import { createHash } from 'node:crypto';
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
  return {
    hash,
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
  };
}
export type McpStore = ReturnType<typeof createMcpStore>;
