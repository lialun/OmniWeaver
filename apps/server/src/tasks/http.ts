import {publishedDetail,readPublishedView} from './published-view.ts';
import {checkedImport} from './releases.ts';
import { stagePackage } from './package-drafts.ts';
import { serviceTarget, publicationChange, businessName } from './services.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { TaskService } from './service.ts';
import type { TaskMcpService } from './mcp.ts';
import { taskMcpInput } from './mcp.ts';
import { dataQuery } from './data.ts';
import type { TableService } from '../tables/service.ts';
import { rowOperations } from '../tables/service.ts';
import { taskStartInput, topicBinding } from './contracts.ts';
const saveInput = z
  .object({
    definition: z.unknown(),
    revision: z.number().int().positive().optional(),
    resumeFromRunId: z.uuid().toLowerCase().optional(),
  })
  .strict();
const runInput = taskStartInput;
export async function taskHttp(options: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  tasks?: TaskService;
  tables?: TableService;
  components?: () => unknown;
  mcp?: TaskMcpService;
  signal?: AbortSignal;
  body: (req: IncomingMessage, limit?: number) => Promise<unknown>;
  send: (res: ServerResponse, status: number, value: unknown) => void;
}) {
  const { req, res, url, tasks, mcp, tables, body, send } = options;
  if (url.pathname === '/api/components' && req.method === 'GET') {
    send(res, 200, { components: options.components?.() ?? [] });
    return true;
  }
  const tableMatch =
    /^\/api\/tables(?:\/([a-z][a-z0-9_-]{0,63})(?:\/(rows|aggregate))?)?$/.exec(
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
  const view=/^\/api\/services\/(biz_[a-z0-9_]+)\/views\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
  const history=/^\/api\/services\/(biz_[a-z0-9_]+)\/history$/.exec(url.pathname);
  const withdrawn=/^\/api\/services\/withdrawn(?:\/(preview|restore))?$/.exec(url.pathname);
  const releases=url.pathname==='/api/services/releases';
  const exporting=url.pathname==='/api/services/export';
  const bundle=/^\/api\/services\/bundles(?:\/(preview|install))?$/.exec(url.pathname);
  const packageAction=/^\/api\/services\/package\/(preview|install|draft)$/.exec(url.pathname);
  const service =
    /^\/api\/services(?:\/(biz_[a-z0-9_]+)(?:\/requests\/([0-9a-f-]{36}))?)?$/.exec(
      url.pathname,
    );
  if (
    !history && !view &&
    !packageAction && !bundle && !exporting && !releases && !withdrawn &&
    !service &&
    !tableMatch &&
    !task &&
    !run &&
    !connection &&
    url.pathname !== '/api/tasks/validate'
  )
    return false;
  try {
    if(withdrawn){
      if(!tasks)throw new CollectionError('TASK_UNAVAILABLE');
      if(!withdrawn[1] && req.method==='GET') send(res,200,await tasks.listWithdrawn({
        offset:Number(url.searchParams.get('offset')??0),limit:Number(url.searchParams.get('limit')??20),
      }));
      else if(withdrawn[1]==='preview' && req.method==='POST') send(res,200,await tasks.reviewRestoration(await body(req)));
      else if(withdrawn[1]==='restore' && req.method==='POST') send(res,200,await tasks.restore(await body(req)));
      else send(res,405,{error:'METHOD_NOT_ALLOWED'});
    } else if(view){
      if(req.method!=='POST')send(res,405,{error:'METHOD_NOT_ALLOWED'});
      else {
        const input=z.record(z.string(),z.unknown()).parse(await body(req));
        if('name' in input || 'viewId' in input) throw new CollectionError('INVALID_ARGUMENT');
        send(res,200,await readPublishedView(tasks,tables,{...input,name:view[1],viewId:view[2]}));
      }
    } else if(releases){
      if(!tasks)throw new CollectionError('TASK_UNAVAILABLE');
      if(req.method!=='GET')send(res,405,{error:'METHOD_NOT_ALLOWED'});
      else if(url.searchParams.has('kind'))send(res,200,await tasks.readRelease(Object.fromEntries(url.searchParams)));
      else send(res,200,await tasks.listReleases({
        offset:Number(url.searchParams.get('offset')??0),limit:Number(url.searchParams.get('limit')??20),
      }));
    }else if(exporting){
      if(!tasks)throw new CollectionError('TASK_UNAVAILABLE');
      if(req.method!=='GET')send(res,405,{error:'METHOD_NOT_ALLOWED'});
      else send(res,200,await tasks.exportPackage(Object.fromEntries(url.searchParams)));
    }else if(bundle){
      if(!tasks) throw new CollectionError('TASK_UNAVAILABLE');
      if(req.method==='GET' && !bundle[1])send(res,200,await tasks.listBundles({
        key:url.searchParams.get('key')??undefined,limit:Number(url.searchParams.get('limit')??20),offset:Number(url.searchParams.get('offset')??0),
      }));
      else if(req.method!=='POST')send(res,405,{error:'METHOD_NOT_ALLOWED'});
      else if(bundle[1]==='preview')send(res,200,await tasks.reviewBundle(await checkedImport(tasks,await body(req))));
      else if(bundle[1]==='install')send(res,201,await tasks.installBundle(await checkedImport(tasks,await body(req))));
      else send(res,200,await tasks.changeBundle(await body(req)));
    } else if(history){
      if(!tasks)throw new CollectionError('TASK_UNAVAILABLE');
      if(req.method!=='GET')send(res,405,{error:'METHOD_NOT_ALLOWED'});
      else send(res,200,await tasks.serviceHistory({
        name:history[1],release:url.searchParams.get('release'),sourceId:url.searchParams.get('sourceId')??undefined,
        offset:Number(url.searchParams.get('offset')??0),limit:Number(url.searchParams.get('limit')??20),
      }));
    } else if (packageAction){
      if(!tasks) throw new CollectionError('TASK_UNAVAILABLE');
      if(req.method!=='POST')send(res,405,{error:'METHOD_NOT_ALLOWED'});
      else if(packageAction[1]==='draft')send(res,200,await stagePackage(tasks,await body(req)));
      else if(packageAction[1]==='preview')send(res,200,await tasks.reviewPackage(await checkedImport(tasks,await body(req))));
      else send(res,201,await tasks.installPackage(await checkedImport(tasks,await body(req))));
    } else if (service) {
      if (!tasks) throw new CollectionError('TASK_UNAVAILABLE');
      const [, name, requestId] = service;
      if (!name && req.method === 'POST') {
        send(res,200,await tasks.changePublication(publicationChange.parse(await body(req))));
      } else if (!name && req.method === 'GET') {
        const starters = url.searchParams.get('starters') === '1';
        const target = serviceTarget.nullable().parse(url.searchParams.get('target'));
        const offset = z.coerce
          .number()
          .int()
          .nonnegative()
          .parse(url.searchParams.get('offset') ?? 0);
        const limit = z.coerce
          .number()
          .int()
          .min(1)
          .max(50)
          .parse(url.searchParams.get('limit') ?? 20);
        const catalog = tasks
          .publications(url.searchParams.get('includePaused')==='1')
          .filter((item) => (!starters || item.starter) && (!target || item.target === target));
        const items = catalog
          .slice(offset, offset + limit)
          .map(({ inputSchema, outputSchema, resultPage, page, ...summary }) => summary);
        send(res, 200, {
          items,
          ...(url.searchParams.get('includePaused')==='1' && items.length ? {
            bundles:(await tasks.listBundles({names:items.map(item=>item.name),limit:50})).items
          }:{}),
          total: catalog.length,
          nextOffset:
            offset + items.length < catalog.length
              ? offset + items.length
              : null,
        });
      } else if (name && requestId && req.method === 'GET')
        send(
          res,
          200,
          await tasks.serviceResult(
            name,
            z.uuid().parse(url.searchParams.get('taskId')),
            requestId,
          ),
        );
      else if (name && !requestId && req.method === 'GET') {
        const item = tasks.publications().find((entry) => entry.name === name);
        if (!item) throw new CollectionError('TASK_SERVICE_NOT_FOUND');
        send(res, 200, await publishedDetail(tasks,item));
      } else if (name && !requestId && req.method === 'POST') {
        const result = await tasks.callService(
          businessName.parse(name),
          await body(req),
          options.signal,
        );
        send(res, result.status === 'running' ? 202 : 200, result);
      } else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    } else if (tableMatch) {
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
      else if (id && !action && req.method === 'DELETE') {
        const { revision } = z
          .object({ revision: z.number().int().positive() })
          .strict()
          .parse(await body(req));
        send(res, 200, await tables.delete(id, revision));
      } else if (id && action === 'aggregate' && req.method === 'POST') {
        const input = z.record(z.string(),z.unknown()).parse(await body(req));
        if (Object.hasOwn(input, 'tableId')) throw new CollectionError('INVALID_ARGUMENT');
        send(res,200,await tables.aggregate({...input,tableId:id}));
      } else if (id && action === 'rows' && req.method === 'GET')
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
        send(
          res,
          200,
          await mcp.tools(
            id,
            options.signal,
            url.searchParams.get('toolName') ?? undefined,
          ),
        );
      else if (id && action === 'token' && req.method === 'PUT') {
        const input = z
          .object({ token: z.string(), url: taskMcpInput.shape.url })
          .strict()
          .parse(await body(req));
        send(res, 200, await mcp.setToken(id, input.token, input.url));
      } else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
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
        const v = saveInput.extend({topic:topicBinding.optional()}).parse(await body(req));
        send(
          res,
          201,
          await tasks.save(
            v.definition,
            undefined,
            undefined,
            v.resumeFromRunId, undefined, v.topic,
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
      } else if (id && !action && req.method === 'DELETE') {
        const { revision } = z.object({ revision: z.number().int().positive() })
          .strict().parse(await body(req));
        send(res, 200, await tasks.delete(id, revision));
      }
      else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    } else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  } catch (e) {
    if (e instanceof z.ZodError) throw new CollectionError('INVALID_ARGUMENT');
    throw e;
  }
  return true;
}
