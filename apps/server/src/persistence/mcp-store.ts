import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Database } from './database.ts';

type Row = Record<string, unknown>;
const iso = (value: unknown) => new Date(value as string | Date).toISOString();

export interface McpClient {
  id: string;
  name: string;
  tokenPrefix: string;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

const toClient = (row: Row): McpClient => ({
  id: String(row.id),
  name: String(row.name),
  tokenPrefix: typeof row.token_prefix === 'string' ? row.token_prefix : '',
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
    async list(): Promise<McpClient[]> {
      const res = await db.query(
        `SELECT * FROM mcp_clients
         WHERE revoked_at IS NULL
         ORDER BY created_at DESC`,
      );
      return res.rows.map(toClient);
    },
    async create(input: {
      name: string;
    }): Promise<{ client: McpClient; token: string }> {
      const name = input.name.trim().slice(0, 80) || 'MCP Client';
      const id = randomUUID();
      const token = `ow_mcp_${randomBytes(24).toString('base64url')}`;
      const tokenPrefix = `${token.slice(0, 12)}…`;
      const res = await db.query(
        `INSERT INTO mcp_clients (id, name, token_prefix, token_hash, created_at)
         VALUES ($1, $2, $3, $4, clock_timestamp())
         RETURNING *`,
        [id, name, tokenPrefix, hash(token)],
      );
      return {
        client: toClient(res.rows[0]!),
        token,
      };
    },
    async revoke(id: string): Promise<boolean> {
      const res = await db.query(
        `UPDATE mcp_clients
         SET revoked_at = clock_timestamp()
         WHERE id = $1 AND revoked_at IS NULL
         RETURNING id`,
        [id.trim()],
      );
      return res.rows.length > 0;
    },
    async authenticate(token: string): Promise<McpClient | undefined> {
      const row = (
        await db.query(
          `SELECT * FROM mcp_clients WHERE token_hash = $1 AND revoked_at IS NULL`,
          [hash(token)],
        )
      ).rows[0];
      if (!row) return undefined;
      await db.query(
        'UPDATE mcp_clients SET last_used_at = clock_timestamp() WHERE id = $1',
        [row.id],
      );
      return toClient(row);
    },
  };
}

export type McpStore = ReturnType<typeof createMcpStore>;
