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
    try {
      const url = new URL(req.url ?? '');
      if (
        !connect ||
        signal.aborted ||
        bytes >= maxBytes ||
        url.protocol !== 'http:' ||
        url.username ||
        url.password
      )
        throw new Error('NETWORK_DENIED');
      socket = await connect(url.hostname, Number(url.port || 80), signal);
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
      res.writeHead(failureStatus(error));
      res.end();
    }
  });
  server.on('connect', async (req, client, head) => {
    let upstream: import('node:stream').Duplex | undefined;
    // CONNECT detaches this socket from HTTP's error handling. Cover the
    // admission await and refusal response as well as an established tunnel.
    meter(client);
    client.on('error', () => upstream?.destroy());
    client.on('close', () => upstream?.destroy());
    try {
      // CONNECT commonly tunnels TLS but can target any explicit TCP port.
      // Using http: would normalize an explicit :80 away and accidentally select 443.
      const url = new URL('https://' + req.url);
      if (
        !connect ||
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
      if (client.destroyed || signal.aborted) {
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
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxConnections = 32;
  const close = () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close();
  };
  signal.addEventListener('abort', close, { once: true });
  return {
    server,
    close: () => {
      signal.removeEventListener('abort', close);
      close();
    },
  };
}
