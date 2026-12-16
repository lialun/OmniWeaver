import {
  Client,
  StreamableHTTPClientTransport,
  type Tool,
} from '@modelcontextprotocol/client';
import { CollectionError } from '@omniweaver/collector-engine';
import type { HttpRequester } from '@omniweaver/collector-sdk/host';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../persistence/database.ts';
import type { SecretBox } from '../persistence/secrets.ts';
import { redactData } from '../ai/redaction.ts';
import { taskMcpToolName } from './contracts.ts';

export function mcpToolResourceUri(connectionId: string, toolName: string) {
  return `omniweaver://mcp-tools/${connectionId.toLowerCase()}/${Buffer.from(toolName).toString('base64url')}`;
}

export const taskMcpInput = z
  .object({
    name: z.string().trim().min(1).max(120),
    url: z
      .url()
      .max(2048)
      .refine((value) => {
        try {
          const u = new URL(value);
          return (
            ['http:', 'https:'].includes(u.protocol) &&
            !u.username &&
            !u.password &&
            !u.hash &&
            !u.search
          );
        } catch {
          return false;
        }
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
    callerSignal: AbortSignal | undefined,
    fn: (
      c: Client,
      signal: AbortSignal,
      sanitize: (value: unknown) => unknown,
    ) => Promise<T>,
  ): Promise<T> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 60_000);
    timer.unref();
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, deadline.signal])
      : deadline.signal;
    let client: Client | undefined;
    let transport: StreamableHTTPClientTransport | undefined;
    try {
      signal.throwIfAborted();
      const row = await get(id);
      signal.throwIfAborted();
      const url = new URL(String(row.url));
      const token = row.token ? box.decrypt(String(row.token)) : undefined;
      if (row.token && token === undefined)
        throw new CollectionError('TASK_MCP_CREDENTIAL_UNAVAILABLE');
      client = new Client({ name: 'OmniWeaver', version: '0.0.0' });
      transport = new StreamableHTTPClientTransport(url, {
        // The broker pins DNS and enforces network policy. Redirects are refused;
        // credentials never follow redirects or auth-discovery URLs.
        fetch: async (target, init) => {
          const requestSignal =
            init?.method === 'DELETE' ? AbortSignal.timeout(2000) : signal;
          requestSignal.throwIfAborted();
          if (String(target) !== url.href)
            throw new CollectionError('NETWORK_DENIED');
          if (init?.method === 'GET')
            return new Response(null, { status: 405 });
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
      await client.connect(transport, { signal });
      return await fn(client, signal, (value) =>
        redactData(value, token ? [token] : []),
      );
    } catch (e) {
      if (e instanceof CollectionError) throw e;
      throw new CollectionError(
        'TASK_MCP_FAILED',
        '外部 MCP 调用失败，请检查连接和授权',
      );
    } finally {
      clearTimeout(timer);
      await transport?.terminateSession().catch(() => {});
      await client?.close().catch(() => {});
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
    async setToken(id: string, token: unknown, expectedUrl: string) {
      const value = z
        .string()
        .max(4096)
        .refine((v) => !/[\r\n]/.test(v))
        .parse(token);
      const url = taskMcpInput.shape.url.parse(expectedUrl);
      const saved = await db.query(
        'UPDATE task_mcp_connections SET token=$2 WHERE id=$1 AND url=$3 RETURNING id',
        [id, value ? box.encrypt(value) : null, url],
      );
      if (!saved.rows.length) {
        await get(id);
        throw new CollectionError(
          'INPUT_CONFLICT',
          '外部 MCP 地址已改变，请重新读取配置后为当前地址填写凭据。',
        );
      }
      return { hasToken: Boolean(value) };
    },
    async tools(id: string, signal?: AbortSignal, toolName?: string) {
      if (toolName !== undefined)
        toolName = taskMcpToolName.parse(toolName);
      const result = await connected(
        id,
        signal,
        async (c, signal, sanitize) => {
          if (!c.getServerCapabilities()?.tools)
            return { items: [] as Tool[], truncated: false };
          const tools: Tool[] = [];
          let bytes = Buffer.byteLength('{"items":[],"truncated":false}');
          let cursor: string | undefined;
          const seen = new Set<string>();
          let truncated = false;
          do {
            signal.throwIfAborted();
            // listTools() without a cursor auto-aggregates in the SDK. Request
            // one validated protocol page so the host owns this inventory budget.
            const page = await c.request(
              {
                method: 'tools/list',
                params: cursor === undefined ? {} : { cursor },
              },
              { signal },
            );
            let budgetHit = false;
            for (const tool of page.tools) {
              if (toolName !== undefined && tool.name !== toolName) continue;
              const safe = sanitize(tool) as Tool;
              const size =
                Buffer.byteLength(JSON.stringify(safe)) +
                (tools.length ? 1 : 0);
              if (tools.length >= 200 || bytes + size > 512 * 1024) {
                budgetHit = true;
                break;
              }
              tools.push(safe);
              bytes += size;
              if (toolName !== undefined) break;
            }
            cursor = page.nextCursor;
            const found = toolName !== undefined && tools.length > 0;
            truncated = !found && (budgetHit || cursor !== undefined);
            if (
              found ||
              budgetHit ||
              cursor === undefined ||
              tools.length >= 200 ||
              seen.has(cursor)
            )
              break;
            seen.add(cursor);
          } while (seen.size < 200);
          return { items: tools, truncated };
        },
      );
      return {
        ...result,
        ...(toolName !== undefined && {
          resourceUri: mcpToolResourceUri(id, toolName),
        }),
      };
    },
    async call(
      id: string,
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
    ) {
      return connected(id, signal, async (c, signal, sanitize) => {
        const response = await c.callTool(
          { name, arguments: input },
          { signal, timeout: 60_000 },
        );
        if (response.isError) throw new CollectionError('TASK_MCP_TOOL_FAILED');
        return sanitize(response) as typeof response;
      });
    },
  };
}
export type TaskMcpService = ReturnType<typeof createTaskMcpService>;
