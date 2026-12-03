import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { CollectionError } from '@omniweaver/collector-engine';
import type { HttpRequester } from '@omniweaver/collector-sdk/host';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../persistence/database.ts';
import type { SecretBox } from '../persistence/secrets.ts';
import { redact } from '../ai/redaction.ts';
export const taskMcpInput = z
  .object({
    name: z.string().trim().min(1).max(120),
    url: z
      .url()
      .max(2048)
      .refine((value) => {
        const u = new URL(value);
        return (
          ['http:', 'https:'].includes(u.protocol) &&
          !u.username &&
          !u.password &&
          !u.hash &&
          !u.search
        );
      }),
  })
  .strict();
export function createTaskMcpService(options: {
  db: Database;
  box: SecretBox;
  request: HttpRequester;
}) {
  const { db, box } = options;
  const view = (r: Record<string, unknown>) => ({
    id: String(r.id),
    name: String(r.name),
    url: String(r.url),
    hasToken: Boolean(r.token),
  });
  async function get(id: string) {
    const r = (
      await db.query('SELECT * FROM task_mcp_connections WHERE id=$1', [id])
    ).rows[0];
    if (!r) throw new CollectionError('TASK_MCP_NOT_FOUND');
    return r;
  }
  async function connected<T>(
    id: string,
    signal: AbortSignal,
    fn: (c: Client) => Promise<T>,
  ): Promise<T> {
    const row = await get(id);
    const url = new URL(String(row.url));
    const token = row.token ? box.decrypt(String(row.token)) : undefined;
    if (row.token && token === undefined)
      throw new CollectionError('TASK_MCP_CREDENTIAL_UNAVAILABLE');
    const client = new Client({ name: 'OmniWeaver', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(url, {
      // The broker pins DNS and enforces network policy. Redirects are refused;
      // credentials never follow redirects or auth-discovery URLs.
      fetch: async (target, init) => {
        const requestSignal =
          init?.method === 'DELETE' ? AbortSignal.timeout(2000) : signal;
        requestSignal.throwIfAborted();
        if (String(target) !== url.href)
          throw new CollectionError('NETWORK_DENIED');
        if (init?.method === 'GET') return new Response(null, { status: 405 });
        const headers = Object.fromEntries(
          new Headers(init?.headers).entries(),
        );
        if (token) headers.authorization = `Bearer ${token}`;
        const response = await options.request(
          url.href,
          {
            method: init?.method ?? 'POST',
            headers,
            ...(typeof init?.body === 'string' ? { body: init.body } : {}),
            timeoutMs: 60_000,
            maxBytes: 512 * 1024,
          },
          AbortSignal.any([
            requestSignal,
            ...(init?.signal ? [init.signal] : []),
          ]),
        );
        if (response.status === 429)
          throw new CollectionError('HTTP_STATUS_429');
        return new Response(
          [204, 205, 304].includes(response.status)
            ? null
            : new Uint8Array(response.body),
          { status: response.status, headers: response.headers },
        );
      },
    });
    try {
      await client.connect(transport, { signal });
      return redact(await fn(client), token ? [token] : []) as T;
    } catch (e) {
      if (e instanceof CollectionError) throw e;
      throw new CollectionError(
        'TASK_MCP_FAILED',
        '外部 MCP 调用失败，请检查连接和授权',
      );
    } finally {
      await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    }
  }
  return {
    async list() {
      return (
        await db.query('SELECT * FROM task_mcp_connections ORDER BY name,id')
      ).rows.map(view);
    },
    async save(input: unknown, id?: string) {
      const v = taskMcpInput.parse(input);
      return view(
        (
          await db.query(
            `INSERT INTO task_mcp_connections(id,name,url) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,url=EXCLUDED.url,token=CASE WHEN task_mcp_connections.url=EXCLUDED.url THEN task_mcp_connections.token ELSE NULL END RETURNING *`,
            [id ?? randomUUID(), v.name, v.url],
          )
        ).rows[0]!,
      );
    },
    async delete(id: string) {
      await db.query('DELETE FROM task_mcp_connections WHERE id=$1', [id]);
      return { deleted: true };
    },
    async setToken(id: string, token: unknown) {
      const value = z
        .string()
        .max(4096)
        .refine((v) => !/[\r\n]/.test(v))
        .parse(token);
      await get(id);
      await db.query('UPDATE task_mcp_connections SET token=$2 WHERE id=$1', [
        id,
        value ? box.encrypt(value) : null,
      ]);
      return { hasToken: Boolean(value) };
    },
    async tools(id: string, signal = AbortSignal.timeout(60_000)) {
      return connected(id, signal, async (c) => {
        const tools = [];
        let cursor: string | undefined;
        do {
          const page = await c.listTools(cursor ? { cursor } : {});
          tools.push(...page.tools);
          cursor = page.nextCursor;
        } while (cursor && tools.length < 200);
        return { items: redact(tools), truncated: Boolean(cursor) };
      });
    },
    async call(
      id: string,
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
    ) {
      return connected(id, signal, async (c) => {
        const response = await c.callTool(
          { name, arguments: input },
          { signal, timeout: 60_000 },
        );
        if (response.isError) throw new CollectionError('TASK_MCP_TOOL_FAILED');
        return response;
      });
    },
  };
}
export type TaskMcpService = ReturnType<typeof createTaskMcpService>;
