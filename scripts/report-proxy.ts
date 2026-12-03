/** Optional LAN ingress for local development; forwards only public report intake. */
import { createServer, request } from 'node:http';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';

const maxBodyBytes = 256 * 1024;
const excludedHeaders = new Set([
  'connection',
  'content-length',
  'cookie',
  'expect',
  'forwarded',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
function reply(res: ServerResponse, status: number, code: string) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    connection: 'close',
  });
  res.end(JSON.stringify({ error: code }));
}
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        chunks.length = 0;
        reject(new Error('BODY_TOO_LARGE'));
      } else chunks.push(chunk);
    });
    req.once('end', () => resolve(Buffer.concat(chunks)));
    req.once('error', reject);
    req.once('aborted', () => reject(new Error('REQUEST_ABORTED')));
  });
}

export function createReportProxy(apiPort: number) {
  if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535)
    throw new Error('INVALID_API_PORT');
  return createServer(
    { requestTimeout: 30000, headersTimeout: 10000 },
    async (req, res) => {
      if (
        !/^\/report\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\?[^#]*)?$/.test(
          req.url ?? '',
        )
      ) {
        reply(res, 404, 'NOT_FOUND');
        return;
      }
      if (Number(req.headers['content-length'] ?? 0) > maxBodyBytes) {
        reply(res, 413, 'BODY_TOO_LARGE');
        return;
      }
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      try {
        const body = await readBody(req);
        const headers: Record<string, string> = {};
        const connectionHeaders = new Set(
          req.headers.connection
            ?.toLowerCase()
            .split(',')
            .map((name) => name.trim()),
        );
        for (const [name, value] of Object.entries(req.headers)) {
          if (
            excludedHeaders.has(name) ||
            connectionHeaders.has(name) ||
            name.startsWith('x-forwarded-') ||
            name.startsWith('x-omniweaver-')
          )
            continue;
          if (value !== undefined)
            headers[name] = Array.isArray(value) ? value.join(', ') : value;
        }
        // The target is fixed loopback, and owner credentials are never injected.
        if (body.length) headers['content-length'] = String(body.length);
        const response = await new Promise<IncomingMessage>(
          (resolve, reject) => {
            const upstream = request(
              {
                hostname: '127.0.0.1',
                port: apiPort,
                path: req.url,
                method: req.method,
                headers,
                signal: AbortSignal.any([
                  controller.signal,
                  AbortSignal.timeout(20000),
                ]),
              },
              resolve,
            );
            upstream.once('error', reject);
            upstream.end(body.length ? body : undefined);
          },
        );
        const responseHeaders = Object.fromEntries(
          Object.entries(response.headers).filter(
            ([name]) => !excludedHeaders.has(name) || name === 'content-length',
          ),
        );
        res.writeHead(response.statusCode ?? 502, responseHeaders);
        await pipeline(response, res);
      } catch (error) {
        if (!res.destroyed && !res.headersSent)
          reply(
            res,
            error instanceof Error && error.message === 'BODY_TOO_LARGE'
              ? 413
              : 502,
            error instanceof Error && error.message === 'BODY_TOO_LARGE'
              ? 'BODY_TOO_LARGE'
              : 'REPORT_BACKEND_UNAVAILABLE',
          );
      }
    },
  );
}

if (import.meta.main) {
  const host = process.env.REPORT_PROXY_HOST ?? '127.0.0.1';
  const port = Number(process.env.REPORT_PROXY_PORT ?? 3001);
  if (!isIP(host) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('INVALID_REPORT_PROXY_ADDRESS');
  const server = createReportProxy(Number(process.env.PORT ?? 3000));
  server.on('request', (req, res) => {
    res.once('finish', () =>
      console.log(`Report ingress: ${req.method} ${res.statusCode}`),
    );
  });
  server.on('error', () => {
    console.error('REPORT_PROXY_LISTEN_FAILED');
    process.exitCode = 1;
  });
  server.listen(port, host, () =>
    console.log(
      `Report ingress listening on http://${isIP(host) === 6 ? '[' + host + ']' : host}:${port}/report/{id}`,
    ),
  );
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => server.close());
}
