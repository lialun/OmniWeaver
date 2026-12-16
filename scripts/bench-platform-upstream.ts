import { createServer } from 'node:http';
import { benchmarkItem } from './bench-platform-workload.ts';

const counts = new Map<number, number>();
const items = Number(process.env.BENCH_ITEMS ?? 20);
const bodyBytes = Number(process.env.BENCH_BODY_BYTES ?? 4096);
const sources = Number(process.env.BENCH_SOURCES ?? 8);
const server = createServer(async (request, response) => {
  const path = new URL(request.url ?? '/', 'http://fixture').pathname;
  if (request.method === 'GET' && path === '/counts') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ counts: Object.fromEntries(counts) }));
    return;
  }
  const match = /^\/feeds\/(\d+)$/.exec(path);
  if (request.method !== 'GET' || !match || Number(match[1]) >= sources) {
    response.writeHead(404).end();
    return;
  }
  const source = Number(match[1]);
  const round = (counts.get(source) ?? 0) + 1;
  counts.set(source, round);
  await new Promise((resolve) => setTimeout(resolve, 100));
  response.setHeader('content-type', 'application/json');
  response.end(
    JSON.stringify({
      items: Array.from({ length: items }, (_, item) =>
        benchmarkItem(source, item, round, bodyBytes),
      ),
    }),
  );
});
server.listen(3001, '0.0.0.0');
const close = () => {
  server.close();
  server.closeAllConnections();
};
process.once('SIGTERM', close);
process.once('SIGINT', close);
