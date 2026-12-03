import type { IncomingMessage, ServerResponse } from 'node:http';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { TopicService } from './service.ts';
import type { TableService } from '../tables/service.ts';
import { topicRss } from './rss.ts';

export async function topicHttp({
  req,
  res,
  url,
  topics,
  tables,
  body,
  send,
}: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  topics?: TopicService;
  tables?: TableService;
  body: (req: IncomingMessage) => Promise<unknown>;
  send: (res: ServerResponse, status: number, value: unknown) => void;
}) {
  const match = /^\/api\/topics(?:\/([^/]+))?$/.exec(url.pathname);
  const feed =
    /^\/api\/topics\/([^/]+)\/views\/([a-zA-Z][a-zA-Z0-9_-]{0,63})\/rss$/.exec(
      url.pathname,
    );
  if (!match && !feed) return false;
  if (!topics) throw new CollectionError('TOPICS_UNAVAILABLE');
  if (feed) {
    if (req.method !== 'GET') send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    else {
      if (!tables) throw new CollectionError('TABLES_UNAVAILABLE');
      const id = z.uuid().safeParse(feed[1]);
      if (!id.success) throw new CollectionError('INVALID_ARGUMENT');
      const endpoint = new URL('/', url);
      const host = req.headers.host;
      if (host && /^[a-zA-Z0-9.:[\]-]+$/.test(host)) endpoint.host = host;
      const content = await topicRss(
        topics,
        tables,
        id.data,
        feed[2],
        endpoint,
      );
      res.writeHead(200, {
        'content-type': 'application/rss+xml; charset=utf-8',
        'cache-control': 'private, no-store',
      });
      res.end(content);
    }
    return true;
  }
  const [, id] = match!;
  if (req.method === 'GET' && id) {
    const parsed = z.uuid().safeParse(id);
    if (!parsed.success) throw new CollectionError('INVALID_ARGUMENT');
    send(res, 200, { topic: await topics.get(parsed.data) });
  } else if (req.method === 'GET') {
    send(res, 200, { items: await topics.list() });
  } else if (req.method === 'DELETE' && id) {
    const parsed = z
      .object({ id: z.uuid(), revision: z.coerce.number().int().positive() })
      .safeParse({ id, revision: url.searchParams.get('revision') });
    if (!parsed.success) throw new CollectionError('INVALID_ARGUMENT');
    send(res, 200, await topics.delete(parsed.data.id, parsed.data.revision));
  } else if (req.method === 'POST' && !id) {
    send(res, 200, { topic: await topics.save(await body(req)) });
  } else send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  return true;
}
