import { toNodeHandler } from '@modelcontextprotocol/node';
import type { AuthInfo } from '@modelcontextprotocol/server';
import {
  createMcpHandler,
  type McpRequestContext,
} from '@modelcontextprotocol/server';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { McpStore } from '../../persistence/mcp-store.ts';
import type { OmniToolRegistry } from '../tools/index.ts';
import { createOmniMcpServer, type McpServices } from './server.ts';

export function createMcpHttpHandler(options: {
  services: McpServices;
  tools?: OmniToolRegistry;
  mcp: McpStore;
  apiToken: string;
  onError?: (error: unknown) => void;
}) {
  const handler = createMcpHandler(
    (context: McpRequestContext) =>
      createOmniMcpServer(
        {
          ...options.services,
          projectRoot: options.services.projectRoot,
        },
        options.tools,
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
    close: () => handler.close(),
  };
}
