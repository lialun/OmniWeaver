import { toNodeHandler } from '@modelcontextprotocol/node';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { McpStore } from '../../persistence/mcp-store.ts';
import { createPlatformTools, type OmniToolRegistry } from '../tools/index.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { createOmniMcpServer, type McpServices } from './server.ts';

export function createMcpHttpHandler(options: {
  services: McpServices;
  tools?: OmniToolRegistry;
  mcp: McpStore;
  apiToken: string;
  onError?: (error: unknown) => void;
}) {
  const tools = options.tools ?? createPlatformTools(options.services);
  const active = new Set<Promise<unknown>>();
  let stopped = false;
  let closing: Promise<void> | undefined;
  function track<T>(operation: () => Promise<T>): Promise<T> {
    if (stopped)
      return Promise.reject(new CollectionError('SERVICE_RESTARTED'));
    const pending = Promise.resolve().then(() => {
      if (stopped) throw new CollectionError('SERVICE_RESTARTED');
      return operation();
    });
    active.add(pending);
    pending.then(
      () => active.delete(pending),
      () => active.delete(pending),
    );
    return pending;
  }
  // Keep the common definitions/validation; only transport-owned completion
  // belongs here. Closing an SDK connection does not settle a started write.
  const ownedTools: OmniToolRegistry = {
    ...tools,
    call: (...args) => track(() => tools.call(...args)),
    invoke: (...args) => track(() => tools.invoke(...args)),
  };
  const handler = createMcpHandler(
    ({ requestInfo }) =>
      createOmniMcpServer(
        options.services,
        ownedTools,
        track,
        requestInfo?.signal,
        requestInfo
          ? new URL(requestInfo.url).pathname === '/mcp/compact'
          : false,
      ),
    {
      legacy: 'stateless',
      onerror: options.onError,
      responseMode: 'auto',
      maxRequestBodySize: 4 * 1024 * 1024,
    },
  );
  const nodeHandler = toNodeHandler(handler, {
    onerror: options.onError,
    maxRequestBodySize: 4 * 1024 * 1024,
  });
  return {
    async authenticate(req: IncomingMessage) {
      if (stopped) return false;
      const value = req.headers.authorization ?? '';
      if (!value.startsWith('Bearer ')) return false;
      const token = value.slice(7);
      if (token === options.apiToken) {
        (req as IncomingMessage & { auth?: AuthInfo }).auth = {
          token,
          clientId: 'owner',
          scopes: [],
        };
        return true;
      }
      const client = await options.mcp.authenticate(token);
      if (!client) return false;
      (req as IncomingMessage & { auth?: AuthInfo }).auth = {
        token,
        clientId: client.id,
        scopes: [],
      };
      return true;
    },
    async handle(req: IncomingMessage, res: ServerResponse) {
      await nodeHandler(req, res);
    },
    close() {
      return (closing ??= (async () => {
        stopped = true;
        const outcomes = await Promise.allSettled([
          Promise.resolve().then(() => handler.close()),
          ...active,
        ]);
        if (outcomes[0]?.status === 'rejected') throw outcomes[0].reason;
      })());
    },
  };
}
