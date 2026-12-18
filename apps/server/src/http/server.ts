import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { JsonValue } from '../modules/contracts.ts';
import type { EventBus } from '../events/bus.ts';
import type { ModuleService } from '../modules/service.ts';
import type { DbService } from '../db/service.ts';
import type { Vault } from '../persistence/vault.ts';
import type { SettingsStore } from '../persistence/settings.ts';
import type { McpStore } from '../persistence/mcp-store.ts';
import { createBaseMcpServer, mcpSessionStore, SkillGate } from '../mcp/server.ts';

export type ServerDeps = {
  apiToken: string;
  modules: ModuleService;
  dbService: DbService;
  eventBus: EventBus;
  vault: Vault;
  settings: SettingsStore;
  mcpStore: McpStore;
  onError?: (error: unknown) => void;
};

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw Object.assign(new Error('Request body too large'), { status: 413, code: 'BODY_TOO_LARGE' });
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export function createApiServer(deps: ServerDeps) {
  const skillGate = new SkillGate();
  const mcpHandler = toNodeHandler(
    createMcpHandler(() => createBaseMcpServer({
      modules: deps.modules,
      dbService: deps.dbService,
      eventBus: deps.eventBus,
      vault: deps.vault,
      skillGate,
    }), {
      legacy: 'stateless',
      onerror: deps.onError,
      responseMode: 'auto',
      maxRequestBodySize: 4 * 1024 * 1024,
    }),
  );

  async function isAuthorized(req: IncomingMessage): Promise<boolean> {
    const auth = req.headers.authorization;
    if (!auth?.startsWith('Bearer ')) return false;
    const token = auth.slice(7).trim();
    if (!token) return false;
    if (safeEqual(token, deps.apiToken)) return true;
    const client = await deps.mcpStore.authenticate(token).catch(() => undefined);
    return Boolean(client);
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname;
      const method = req.method ?? 'GET';

      if (path === '/api/health' && method === 'GET') {
        sendJson(res, 200, { ok: true });
        return;
      }

      // Inbound module webhooks (/hooks/:moduleId/:hookId)
      const hookMatch = /^\/hooks\/([a-z][a-z0-9_-]{0,63})\/([a-z][a-z0-9_-]{0,63})$/.exec(path);
      if (hookMatch) {
        const [, moduleId, hookId] = hookMatch;
        const mod = await deps.modules.get(moduleId);
        const hook = mod.manifest.triggers?.webhooks?.find((w) => w.id === hookId);
        if (!hook) {
          sendJson(res, 404, { error: 'WEBHOOK_NOT_FOUND' });
          return;
        }
        if (hook.auth !== 'none' && !(await isAuthorized(req))) {
          sendJson(res, 401, { error: 'UNAUTHORIZED' });
          return;
        }
        const body = method === 'GET' || method === 'HEAD' ? null : await readJsonBody(req);
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers[k] = v;
        }
        const result = await deps.modules.handleWebhook(moduleId, hookId, {
          method,
          headers,
          query: Object.fromEntries(url.searchParams.entries()),
          body: (body ?? null) as JsonValue,
        });
        const out = result.output;
        if (
          out &&
          typeof out === 'object' &&
          !Array.isArray(out) &&
          ('status' in out || 'headers' in out || 'body' in out)
        ) {
          const resp = out as {
            status?: number;
            headers?: Record<string, string>;
            body?: unknown;
          };
          const status = typeof resp.status === 'number' ? resp.status : 200;
          const respHeaders: Record<string, string> = {
            'cache-control': 'no-store',
            ...(resp.headers ?? {}),
          };
          if (typeof resp.body === 'string') {
            if (!respHeaders['content-type']) {
              respHeaders['content-type'] = 'text/plain; charset=utf-8';
            }
            res.writeHead(status, respHeaders);
            res.end(resp.body);
          } else if (resp.body instanceof Uint8Array || Buffer.isBuffer(resp.body)) {
            if (!respHeaders['content-type']) {
              respHeaders['content-type'] = 'application/octet-stream';
            }
            if (!respHeaders['content-length']) {
              respHeaders['content-length'] = String(resp.body.byteLength);
            }
            res.writeHead(status, respHeaders);
            res.end(Buffer.from(resp.body));
          } else if (resp.body === undefined || resp.body === null) {
            res.writeHead(status, respHeaders);
            res.end();
          } else {
            const payload = JSON.stringify(resp.body);
            if (!respHeaders['content-type']) {
              respHeaders['content-type'] = 'application/json; charset=utf-8';
            }
            res.writeHead(status, respHeaders);
            res.end(payload);
          }
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // All /mcp and /api/* routes require authentication
      if (!(await isAuthorized(req))) {
        sendJson(res, 401, { error: 'UNAUTHORIZED' });
        return;
      }

      if (path === '/mcp') {
        const sid = typeof req.headers['mcp-session-id'] === 'string' && req.headers['mcp-session-id'].trim()
          ? `sid:${req.headers['mcp-session-id'].trim()}`
          : `tok:${createHash('sha256').update(String(req.headers.authorization ?? '')).digest('hex').slice(0, 16)}`;
        await mcpSessionStore.run(sid, () => mcpHandler(req, res));
        return;
      }

      // --- Modules API ---
      if (path === '/api/modules' && method === 'GET') {
        const enabledOnly = url.searchParams.get('enabledOnly') === 'true';
        const query = url.searchParams.get('query') ?? undefined;
        sendJson(res, 200, await deps.modules.list({ enabledOnly, query, limit: 200 }));
        return;
      }
      if (path === '/api/modules/schema' && method === 'GET') {
        sendJson(res, 200, deps.modules.schema());
        return;
      }
      if (path === '/api/modules' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 201, await deps.modules.create(body));
        return;
      }
      const modMatch = /^\/api\/modules\/([a-z][a-z0-9_-]{0,63})(?:\/(.*))?$/.exec(path);
      if (modMatch) {
        const [, moduleId, rest = ''] = modMatch;
        if (!rest && method === 'GET') {
          const mod = await deps.modules.get(moduleId);
          sendJson(res, 200, {
            id: mod.id,
            name: mod.name,
            description: mod.description,
            enabled: mod.enabled,
            revision: mod.revision,
            manifest: mod.manifest,
            files: Object.keys(mod.files).sort(),
            updatedAt: mod.updatedAt,
          });
          return;
        }
        if (rest === 'toggle' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          sendJson(res, 200, await deps.modules.setEnabled({ ...body, moduleId }));
          return;
        }
        if (rest === 'check' && method === 'POST') {
          sendJson(res, 200, await deps.modules.check({ moduleId }));
          return;
        }
        if (rest === 'run' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          sendJson(res, 200, await deps.modules.run({ ...body, moduleId }));
          return;
        }
        if (rest.startsWith('files/') && method === 'GET') {
          const filePath = decodeURIComponent(rest.slice('files/'.length));
          sendJson(res, 200, await deps.modules.readFile({ moduleId, path: filePath, startLine: 1, maxLines: 500 }));
          return;
        }
        if (rest.startsWith('files/') && method === 'PUT') {
          const filePath = decodeURIComponent(rest.slice('files/'.length));
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          sendJson(res, 200, await deps.modules.writeFile({ ...body, moduleId, path: filePath }));
          return;
        }
        if (rest.startsWith('files/') && method === 'DELETE') {
          const filePath = decodeURIComponent(rest.slice('files/'.length));
          const expectedRevision = Number(url.searchParams.get('revision'));
          sendJson(res, 200, await deps.modules.deleteFile({ moduleId, path: filePath, expectedRevision }));
          return;
        }
        if (rest.startsWith('ui/') && method === 'GET') {
          const mod = await deps.modules.get(moduleId);
          const filePath = decodeURIComponent(rest);
          const content = mod.files[filePath];
          if (typeof content !== 'string') {
            sendJson(res, 404, { error: 'MODULE_FILE_NOT_FOUND' });
            return;
          }
          const mime = filePath.endsWith('.html')
            ? 'text/html; charset=utf-8'
            : filePath.endsWith('.css')
              ? 'text/css; charset=utf-8'
              : filePath.endsWith('.js')
                ? 'application/javascript; charset=utf-8'
                : 'text/plain; charset=utf-8';
          res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-store' });
          res.end(content);
          return;
        }
      }

      // --- Native PostgreSQL DB API (app_data) ---
      if (path === '/api/db/tables' && method === 'GET') {
        const query = url.searchParams.get('query') ?? undefined;
        sendJson(res, 200, await deps.dbService.listTables(query));
        return;
      }
      if (path === '/api/db/query' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await deps.dbService.query(body));
        return;
      }
      if (path === '/api/db/exec' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await deps.dbService.exec(body));
        return;
      }
      if (path === '/api/db/explain' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await deps.dbService.explain(body));
        return;
      }
      if (path === '/api/db/index' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await deps.dbService.createIndex(body));
        return;
      }

      // --- Module Actions API ---
      if (path === '/api/actions' && method === 'GET') {
        const moduleId = url.searchParams.get('moduleId') ?? undefined;
        const publicOnly = url.searchParams.get('publicOnly') === 'true';
        const includeDisabled = url.searchParams.get('includeDisabled') === 'true';
        const query = url.searchParams.get('query') ?? undefined;
        sendJson(res, 200, {
          items: await deps.modules.listActions({ moduleId, publicOnly, includeDisabled, query }),
        });
        return;
      }
      const actionVisMatch = /^\/api\/actions\/([a-z][a-z0-9_-]{0,63})\/([a-z][a-z0-9_-]{0,63})\/visibility$/.exec(path);
      if (actionVisMatch && method === 'PUT') {
        const [, moduleId, actionName] = actionVisMatch;
        const body = (await readJsonBody(req)) as { public?: boolean | null };
        const value = body.public === null ? null : Boolean(body.public);
        sendJson(res, 200, await deps.modules.setActionVisibility(`${moduleId}.${actionName}`, value));
        return;
      }
      const actionCallMatch = /^\/api\/actions\/([a-z][a-z0-9_-]{0,63})\/([a-z][a-z0-9_-]{0,63})$/.exec(path);
      if (actionCallMatch && method === 'POST') {
        const [, moduleId, actionName] = actionCallMatch;
        const body = (await readJsonBody(req)) as { input?: JsonValue; requirePublic?: boolean };
        const payload = body && typeof body === 'object' && 'input' in body ? (body.input ?? {}) : (body ?? {});
        sendJson(
          res,
          200,
          await deps.modules.callAction(`${moduleId}.${actionName}`, payload as JsonValue, {
            requirePublic: Boolean(body?.requirePublic),
          }),
        );
        return;
      }

      // --- Events API ---
      if (path === '/api/events/stream' && method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? '*';
        const pattern = prefix === '*' || prefix.endsWith('*') ? prefix : `${prefix}*`;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        const unsub = deps.eventBus.subscribe(pattern, (ev) => {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        });
        const ping = setInterval(() => {
          res.write(': ping\n\n');
        }, 25_000);
        ping.unref?.();
        req.on('close', () => {
          clearInterval(ping);
          unsub();
        });
        return;
      }
      if (path === '/api/events/recent' && method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? undefined;
        const limit = Number(url.searchParams.get('limit') ?? 30);
        sendJson(res, 200, {
          items: deps.eventBus.recent(prefix, limit),
          patterns: deps.eventBus.patterns(),
        });
        return;
      }
      if (path === '/api/events/publish' && method === 'POST') {
        const body = (await readJsonBody(req)) as { topic: string; payload?: JsonValue };
        sendJson(res, 200, deps.eventBus.publish(String(body.topic), body.payload ?? null, 'api'));
        return;
      }

      // --- Vault Secrets API ---
      if (path === '/api/secrets' && method === 'GET') {
        sendJson(res, 200, { items: await deps.vault.list() });
        return;
      }
      if (path === '/api/secrets' && method === 'POST') {
        const body = (await readJsonBody(req)) as { key: string; value: string };
        sendJson(res, 200, await deps.vault.set(body.key, body.value));
        return;
      }
      if (path.startsWith('/api/secrets/') && method === 'DELETE') {
        const key = decodeURIComponent(path.slice('/api/secrets/'.length));
        sendJson(res, 200, await deps.vault.delete(key));
        return;
      }

      // --- Base Settings API (language, proxy, private-network) ---
      if (path === '/api/settings' && method === 'GET') {
        const language = (await deps.settings.get('platform_language')) ?? 'zh';
        const proxy = (await deps.settings.get('proxy_url')) ?? '';
        const rawAllowlist = await deps.settings.get('private_network_allowlist');
        let allowlist: string[] = [];
        try {
          allowlist = rawAllowlist ? (JSON.parse(rawAllowlist) as string[]) : [];
        } catch {
          allowlist = [];
        }
        sendJson(res, 200, { language, proxy, privateNetworkAllowlist: allowlist });
        return;
      }
      if (path === '/api/settings/language' && method === 'PUT') {
        const body = (await readJsonBody(req)) as { language: string };
        const lang = body.language === 'en' ? 'en' : 'zh';
        await deps.settings.set('platform_language', lang);
        sendJson(res, 200, { language: lang });
        return;
      }
      if (path === '/api/settings/proxy' && method === 'PUT') {
        const body = (await readJsonBody(req)) as { proxyUrl?: string };
        await deps.settings.set('proxy_url', String(body.proxyUrl ?? '').trim());
        sendJson(res, 200, { proxy: String(body.proxyUrl ?? '').trim() });
        return;
      }
      if (path === '/api/settings/private-network-allowlist' && method === 'PUT') {
        const body = (await readJsonBody(req)) as { rules?: string[] };
        const rules = Array.isArray(body.rules) ? body.rules.map(String).filter(Boolean) : [];
        await deps.settings.set('private_network_allowlist', JSON.stringify(rules));
        sendJson(res, 200, { privateNetworkAllowlist: rules });
        return;
      }

      // --- MCP Clients API ---
      if (path === '/api/mcp/clients' && method === 'GET') {
        sendJson(res, 200, { items: await deps.mcpStore.list(100, 0) });
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (error) {
      deps.onError?.(error);
      const status =
        error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
          ? error.status
          : error && typeof error === 'object' && 'code' in error
            ? String(error.code).includes('NOT_FOUND')
              ? 404
              : String(error.code).includes('CONFLICT') || String(error.code).includes('EXISTS')
                ? 409
                : 400
            : 500;
      const code =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'INTERNAL_ERROR';
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, status, { error: code, message });
    }
  });
}
