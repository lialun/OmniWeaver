import { Agent, createServer, request } from 'node:http';
import type { ExecuteOptions } from './contracts.ts';
function failureStatus(error: unknown) {
  return error instanceof Error &&
    (error.message === 'NETWORK_DENIED' ||
      ('code' in error && error.code === 'ERR_INVALID_URL'))
    ? 403
    : 502;
}
/** Host-side proxy. The guest can use any Node client but cannot create direct external sockets. */
export function createEgress(
  connect: ExecuteOptions['connect'],
  signal: AbortSignal,
  maxBytes: number,
) {
  let bytes = 0;
  let closed = false;
  let closing: Promise<void> | undefined;
  const sockets = new Set<import('node:stream').Duplex>();
  const meter = (stream: import('node:stream').Duplex) => {
    if (sockets.has(stream)) return;
    sockets.add(stream);
    stream.on('close', () => sockets.delete(stream));
    stream.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) for (const socket of sockets) socket.destroy();
    });
  };
  const server = createServer(async (req, res) => {
    let socket: import('node:stream').Duplex | undefined;
    res.once('close', () => socket?.destroy());
    try {
      const url = new URL(req.url ?? '');
      if (
        !connect ||
        closed ||
        signal.aborted ||
        bytes >= maxBytes ||
        url.protocol !== 'http:' ||
        url.username ||
        url.password
      )
        throw new Error('NETWORK_DENIED');
      socket = await connect(
        url.hostname.replace(/^\[|\]$/g, ''),
        Number(url.port || 80),
        signal,
      );
      if (
        closed ||
        signal.aborted ||
        req.socket.destroyed ||
        res.destroyed ||
        bytes > maxBytes
      ) {
        socket.destroy();
        return;
      }
      meter(socket);
      meter(req.socket);
      const headers: Record<string, string | string[] | undefined> = {
        ...req.headers,
        host: url.host,
      };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const agent = new Agent({ keepAlive: false });
      agent.createConnection = () => socket!;
      const upstream = request(
        {
          hostname: url.hostname,
          port: url.port || 80,
          path: url.pathname + url.search,
          method: req.method,
          headers,
          agent,
        },
        (incoming) => {
          res.writeHead(incoming.statusCode ?? 502, incoming.headers);
          incoming.pipe(res);
        },
      );
      upstream.on('close', () => agent.destroy());
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    } catch (error) {
      socket?.destroy();
      if (res.destroyed) return;
      res.writeHead(failureStatus(error));
      res.end();
    }
  });
  // Attach before the first data event: HTTP headers/bodies and CONNECT's head
  // can share the packet that causes request admission, before its await ends.
  server.on('connection', meter);
  server.on('connect', async (req, client, head) => {
    let upstream: import('node:stream').Duplex | undefined;
    // CONNECT detaches this socket from HTTP's error handling. Cover the
    // admission await and refusal response as well as an established tunnel.
    meter(client);
    client.on('error', () => upstream?.destroy());
    client.on('close', () => upstream?.destroy());
    client.once('end', () => {
      if (!upstream) client.destroy();
    });
    try {
      // CONNECT commonly tunnels TLS but can target any explicit TCP port.
      // Using http: would normalize an explicit :80 away and accidentally select 443.
      const url = new URL('https://' + req.url);
      if (
        !connect ||
        closed ||
        signal.aborted ||
        bytes >= maxBytes ||
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash
      )
        throw new Error('NETWORK_DENIED');
      upstream = await connect(
        url.hostname.replace(/^\[|\]$/g, ''),
        Number(url.port || 443),
        signal,
      );
      meter(upstream);
      if (closed || client.destroyed || signal.aborted || bytes > maxBytes) {
        upstream.destroy();
        return;
      }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
      upstream.on('error', () => client.destroy());
    } catch (error) {
      upstream?.destroy();
      const status = failureStatus(error);
      if (!client.destroyed)
        client.end(
          `HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Bad Gateway'}\r\nConnection: close\r\n\r\n`,
        );
    }
  });
  server.on('upgrade', async (req, client, head) => {
    let upstream: import('node:stream').Duplex | undefined;
    client.on('error', () => upstream?.destroy());
    client.on('close', () => upstream?.destroy());
    client.once('end', () => {
      if (!upstream) client.destroy();
    });
    try {
      const url = new URL(req.url ?? '');
      if (
        !connect ||
        closed ||
        signal.aborted ||
        bytes >= maxBytes ||
        !['http:', 'ws:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.hash
      )
        throw new Error('NETWORK_DENIED');
      upstream = await connect(
        url.hostname.replace(/^\[|\]$/g, ''),
        Number(url.port || 80),
        signal,
      );
      if (closed || signal.aborted || client.destroyed || bytes > maxBytes) {
        upstream.destroy();
        return;
      }
      meter(upstream);
      const headers: Record<string, string | string[] | undefined> = {
        ...req.headers,
        host: url.host,
      };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const lines = Object.entries(headers).flatMap(([name, value]) =>
        value === undefined
          ? []
          : (Array.isArray(value) ? value : [value]).map(
              (item) => `${name}: ${item}`,
            ),
      );
      upstream.write(
        `${req.method} ${url.pathname + url.search} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`,
      );
      if (head.length) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
      upstream.on('error', () => client.destroy());
    } catch (error) {
      upstream?.destroy();
      const status = failureStatus(error);
      if (!client.destroyed)
        client.end(
          `HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Bad Gateway'}\r\nConnection: close\r\n\r\n`,
        );
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxConnections = 32;
  const close = () => {
    if (closing) return closing;
    closed = true;
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    closing = new Promise<void>((resolve) => server.close(() => resolve()));
    return closing;
  };
  if (signal.aborted) void close();
  else signal.addEventListener('abort', close, { once: true });
  return {
    server,
    close: () => {
      signal.removeEventListener('abort', close);
      return close();
    },
  };
}
