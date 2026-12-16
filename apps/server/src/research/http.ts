import type { IncomingMessage, ServerResponse } from 'node:http';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { ResearchService } from './host.ts';

const page = z.coerce.number().int().min(0).max(1_000_000);
const id = z.uuid().toLowerCase();

export async function researchHttp(options: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  research?: ResearchService;
  signal?: AbortSignal;
  body: (req: IncomingMessage) => Promise<unknown>;
  send: (res: ServerResponse, status: number, value: unknown) => void;
}) {
  const { req, res, url, research, body, send } = options;
  const task = /^\/api\/research\/tasks(?:\/([^/]+)(\/run)?)?$/.exec(
    url.pathname,
  );
  const run = /^\/api\/research\/runs\/([^/]+)(\/cancel)?$/.exec(url.pathname);
  const guidance = url.pathname === '/api/research/guidance';
  const topicPlan = url.pathname === '/api/research/topic-plan';
  const channelSearch = url.pathname === '/api/research/channels/search';
  const searchProvider = url.pathname === '/api/research/search-provider';
  if (
    !task &&
    !run &&
    !guidance &&
    !topicPlan &&
    !channelSearch &&
    !searchProvider
  )
    return false;
  if (!research) throw new CollectionError('RESEARCH_UNAVAILABLE');
  try {
    if (searchProvider && req.method === 'GET') {
      send(res, 200, { provider: await research.getSearchProvider() });
    } else if (searchProvider && req.method === 'PUT') {
      const input = z
        .object({ binding: z.unknown() })
        .strict()
        .parse(await body(req));
      send(res, 200, {
        provider: await research.configureSearchProvider(
          input.binding,
          options.signal,
        ),
      });
    } else if (channelSearch && req.method === 'POST') {
      send(res, 200, await research.searchChannels(await body(req)));
    } else if (topicPlan && req.method === 'POST') {
      send(
        res,
        200,
        await research.draftTopicPlan(await body(req), options.signal),
      );
    } else if (guidance && req.method === 'POST') {
      send(
        res,
        200,
        await research.draftGuidance(await body(req), options.signal),
      );
    } else if (task && !task[1] && req.method === 'POST') {
      send(res, 201, await research.save(await body(req)));
    } else if (task && !task[1] && req.method === 'GET') {
      const items = await research.list();
      send(res, 200, {
        items: items.map(
          ({
            id: taskId,
            revision,
            name,
            enabled,
            mode,
            intervalSeconds,
            nextRunAt,
            contextTables,
            lastRun,
          }) => ({
            id: taskId,
            revision,
            name,
            enabled,
            mode,
            intervalSeconds,
            nextRunAt,
            contextTables,
            lastRun,
          }),
        ),
      });
    } else if (task?.[1] && !task[2] && req.method === 'GET') {
      const args = [
        id.parse(task[1]),
        z.coerce
          .number()
          .int()
          .min(1)
          .max(100)
          .parse(url.searchParams.get('limit') ?? 20),
        page.parse(url.searchParams.get('offset') ?? 0),
        page.parse(url.searchParams.get('runOffset') ?? 0),
        z
          .string()
          .url()
          .max(2048)
          .optional()
          .parse(url.searchParams.get('candidateUrl') ?? undefined),
      ] as const;
      const history = z
        .enum(['full', 'summary'])
        .parse(url.searchParams.get('history') ?? 'full');
      const result =
        history === 'summary'
          ? await research.getPage(...args)
          : await research.get(...args);
      send(res, 200, {
        ...result,
        candidates: result.candidates.map(
          ({ definition: _definition, ...candidate }) => candidate,
        ),
      });
    } else if (task?.[1] && !task[2] && req.method === 'DELETE') {
      const { revision } = z
        .strictObject({ revision: z.number().int().positive() })
        .parse(await body(req));
      send(res, 200, await research.delete(id.parse(task[1]), revision));
    } else if (task?.[1] && !task[2] && req.method === 'PATCH') {
      const { revision, ...patch } = z
        .looseObject({ revision: z.number().int().positive() })
        .parse(await body(req));
      send(res, 200, await research.update(id.parse(task[1]), patch, revision));
    } else if (task?.[1] && task[2] && req.method === 'POST') {
      send(res, 202, await research.start(id.parse(task[1])));
    } else if (run && !run[2] && req.method === 'GET') {
      send(res, 200, await research.getRun(id.parse(run[1])));
    } else if (run?.[2] && req.method === 'POST') {
      send(res, 200, await research.cancel(id.parse(run[1])));
    } else {
      send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    }
  } catch (error) {
    if (error instanceof z.ZodError)
      throw new CollectionError('INVALID_ARGUMENT');
    throw error;
  }
  return true;
}
