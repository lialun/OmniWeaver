import type { IncomingMessage, ServerResponse } from 'node:http';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { TaskService } from './service.ts';
import type { TaskMcpService } from './mcp.ts';
import { dataQuery } from './data.ts';
import type { TableService } from '../tables/service.ts';
import { rowOperations } from '../tables/service.ts';
import { collectionSelection } from './contracts.ts';
const saveInput = z
  .object({
    definition: z.unknown(),
    revision: z.number().int().positive().optional(),
    resumeFromRunId: z.uuid().optional(),
  })
  .strict();
const runInput = z
  .object({
    revision: z.number().int().positive(),
    requestId: z.uuid(),
    input: z.json().optional(),
    collectionItemIds: collectionSelection.optional(),
    replayAcknowledged: z.boolean().optional(),
    retryRunId: z.uuid().optional(),
  })
  .strict();
export async function taskHttp(options: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  tasks?: TaskService;
  tables?: TableService;
  components?: () => unknown;
  mcp?: TaskMcpService;
  body: (req: IncomingMessage, limit?: number) => Promise<unknown>;
  send: (res: ServerResponse, status: number, value: unknown) => void;
}) {
  const { req, res, url, tasks, mcp, tables, body, send } = options;
  if (url.pathname === '/api/components' && req.method === 'GET') {
    send(res, 200, { components: options.components?.() ?? [] });
    return true;
  }
  const tableMatch =
    /^\/api\/tables(?:\/([a-z][a-z0-9_-]{0,63})(?:\/(rows))?)?$/.exec(
      url.pathname,
    );
  const task = /^\/api\/tasks(?:\/([0-9a-f-]{36})(?:\/(run|data))?)?$/.exec(
    url.pathname,
  );
  const run = /^\/api\/task-runs\/([0-9a-f-]{36})(?:\/(cancel))?$/.exec(
    url.pathname,
  );
  const connection =
    /^\/api\/task-mcp(?:\/([0-9a-f-]{36})(?:\/(token|tools))?)?$/.exec(
      url.pathname,
    );
  if (
    !tableMatch &&
    !task &&
    !run &&
    !connection &&
    url.pathname !== '/api/tasks/validate'
  )
    return false;
  try {
    if (tableMatch) {
      if (!tables) throw new CollectionError('TABLES_UNAVAILABLE');
      const [, id, action] = tableMatch;
      if (!id && req.method === 'GET')
        send(res, 200, { items: await tables.list() });
      else if (!id && req.method === 'POST') {
        const v = z
          .object({
            definition: z.unknown(),
            revision: z.number().int().positive().optional(),
          })
          .strict()
          .parse(await body(req));
        send(res, 200, { table: await tables.save(v.definition, v.revision) });
      } else if (id && !action && req.method === 'GET')
        send(res, 200, { table: await tables.get(id) });
      else if (id && action === 'rows' && req.method === 'GET')
        send(
          res,
          200,
          await tables.rows(
            {
              tableId: id,
              query: url.searchParams.get('query') ?? '',
              requiredField: url.searchParams.get('requiredField') ?? undefined,
              key: url.searchParams.get('key') ?? undefined,
              since:
                url.searchParams.has('sinceField') ||
                url.searchParams.has('since')
                  ? {
                      field: url.searchParams.get('sinceField'),
                      value: url.searchParams.get('since'),
                    }
                  : undefined,
              includeTotal: url.searchParams.get('includeTotal') === 'true',
              orderBy: url.searchParams.has('sortField')
                ? {
                    field: url.searchParams.get('sortField'),
                    direction:
                      url.searchParams.get('sortDirection') ?? undefined,
                    scope: url.searchParams.get('sortScope') ?? undefined,
                  }
                : undefined,
              where: (() => {
                try {
                  return JSON.parse(url.searchParams.get('where') ?? '{}');
                } catch {
                  throw new CollectionError(
                    'INVALID_ARGUMENT',
                    '筛选条件必须是 JSON 对象。',
                  );
                }
              })(),
              limit: Number(url.searchParams.get('limit') ?? 20),
              offset: Number(url.searchParams.get('offset') ?? 0),
            },
            url.searchParams.get('itemField') ?? undefined,
          ),
        );
      else if (id && action === 'rows' && req.method === 'PUT') {
        const v = z
          .object({ key: z.string(), value: z.json() })
          .strict()
          .parse(await body(req));
        send(res, 200, { row: await tables.putRow(id, v.key, v.value) });
      } else if (id && action === 'rows' && req.method === 'POST') {
        const input = z
          .object({ operations: rowOperations })
          .strict()
          .parse(await body(req, 5 * 1024 * 1024));
        send(res, 200, await tables.applyRows(id, input.operations));
      } else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return true;
    }
    if (connection) {
      if (!mcp) throw new CollectionError('TASK_MCP_UNAVAILABLE');
      const [, id, action] = connection;
      if (!id && req.method === 'GET')
        send(res, 200, { items: await mcp.list() });
      else if (!id && req.method === 'POST')
        send(res, 201, await mcp.save(await body(req)));
      else if (id && !action && req.method === 'PUT')
        send(res, 200, await mcp.save(await body(req), id));
      else if (id && !action && req.method === 'DELETE')
        send(res, 200, await mcp.delete(id));
      else if (id && action === 'tools' && req.method === 'GET')
        send(res, 200, await mcp.tools(id));
      else if (id && action === 'token' && req.method === 'PUT')
        send(
          res,
          200,
          await mcp.setToken(
            id,
            z
              .object({ token: z.string() })
              .strict()
              .parse(await body(req)).token,
          ),
        );
      else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return true;
    }
    if (!tasks) throw new CollectionError('TASK_UNAVAILABLE');
    if (url.pathname === '/api/tasks/validate' && req.method === 'POST')
      send(
        res,
        200,
        await tasks.validate(
          z
            .object({ definition: z.unknown() })
            .strict()
            .parse(await body(req)).definition,
        ),
      );
    else if (run) {
      if (!run[2] && req.method === 'GET')
        send(res, 200, await tasks.getRun(run[1]));
      else if (run[2] && req.method === 'POST')
        send(res, 200, await tasks.cancel(run[1]));
      else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    } else if (task) {
      const [, id, action] = task;
      if (!id && req.method === 'GET')
        send(res, 200, { items: await tasks.list() });
      else if (!id && req.method === 'POST') {
        const v = saveInput.parse(await body(req));
        send(
          res,
          201,
          await tasks.save(
            v.definition,
            undefined,
            undefined,
            v.resumeFromRunId,
          ),
        );
      } else if (id && action === 'data' && req.method === 'GET') {
        const where = url.searchParams.get('where');
        const orderBy = url.searchParams.get('orderBy');
        let filter: unknown = {};
        let order: unknown;
        try {
          filter = where ? JSON.parse(where) : {};
          order = orderBy ? JSON.parse(orderBy) : undefined;
        } catch {
          throw new CollectionError('INVALID_ARGUMENT');
        }
        send(
          res,
          200,
          await tasks.dataList(
            dataQuery.parse({
              taskId: id,
              ...(url.searchParams.has('dataset')
                ? { dataset: url.searchParams.get('dataset') }
                : {}),
              query: url.searchParams.get('query') ?? '',
              where: filter,
              limit: Number(url.searchParams.get('limit') ?? 20),
              offset: Number(url.searchParams.get('offset') ?? 0),
              ...(order === undefined ? {} : { orderBy: order }),
            }),
          ),
        );
      } else if (id && action === 'run' && req.method === 'POST')
        send(res, 202, await tasks.start(id, runInput.parse(await body(req))));
      else if (id && !action && req.method === 'GET')
        send(res, 200, await tasks.get(id));
      else if (id && !action && req.method === 'PUT') {
        const v = saveInput.parse(await body(req));
        send(
          res,
          200,
          await tasks.save(v.definition, id, v.revision, v.resumeFromRunId),
        );
      } else if (id && !action && req.method === 'DELETE')
        send(res, 200, await tasks.delete(id));
      else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    } else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  } catch (e) {
    if (e instanceof z.ZodError) throw new CollectionError('INVALID_ARGUMENT');
    throw e;
  }
  return true;
}
