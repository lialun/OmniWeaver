import { EventEmitter } from 'node:events';
import type { ClientRequest } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { parseProxyUrl } from './proxy.ts';
import { connect as tcpConnect, isIP } from 'node:net';
import { resolveDestination, type DestinationResolver } from './network.ts';

function httpTunnel(
  proxy: string,
  address: string,
  port: number,
  signal: AbortSignal,
) {
  const url = new URL(proxy);
  const destination = `${isIP(address) === 6 ? '[' + address + ']' : address}:${port}`;
  const headers: Record<string, string> = { Host: destination };
  if (url.username || url.password)
    headers['Proxy-Authorization'] =
      'Basic ' +
      Buffer.from(
        `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
      ).toString('base64');
  return new Promise<import('node:net').Socket>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)({
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port || undefined,
      method: 'CONNECT',
      path: destination,
      headers,
      signal,
      maxHeaderSize: 16384,
    });
    const timer = setTimeout(
      () => request.destroy(new Error('NETWORK_TIMEOUT')),
      10000,
    );
    request.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    request.once('connect', (response, socket, head) => {
      clearTimeout(timer);
      if (response.statusCode !== 200 || signal.aborted) {
        socket.destroy();
        reject(
          new Error(
            !signal.aborted &&
              [408, 429, 500, 502, 503, 504].includes(response.statusCode ?? 0)
              ? 'NETWORK_FAILED'
              : 'NETWORK_DENIED',
          ),
        );
        return;
      }
      if (head.length) socket.unshift(head);
      const abort = () => socket.destroy();
      signal.addEventListener('abort', abort, { once: true });
      socket.once('close', () => signal.removeEventListener('abort', abort));
      resolve(socket);
    });
    request.end();
  });
}
/** Native SDK egress uses the same resolved-IP policy as SDK HTTP; DNS is pinned to the socket. */
export function createTcpConnector(
  options: {
    proxy?: () => Promise<string | undefined>;
    resolve?: DestinationResolver;
    privateNetworkAllowlist?: () => Promise<readonly string[]>;
  } = {},
) {
  return async (hostname: string, port: number, signal: AbortSignal) => {
    if (
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      !hostname ||
      hostname.length > 253 ||
      signal.aborted
    )
      throw new Error('NETWORK_DENIED');
    const rules = (await options.privateNetworkAllowlist?.()) ?? [];
    const proxy = await options.proxy?.();
    if (proxy) parseProxyUrl(proxy);
    signal.throwIfAborted();
    const target = await resolveDestination(
      hostname,
      rules,
      options.resolve,
      proxy,
    );
    signal.throwIfAborted();
    if (proxy) {
      if (!proxy.startsWith('socks5:'))
        return await httpTunnel(proxy, target.address, port, signal);
      const agent = new SocksProxyAgent(proxy, { timeout: 10000 });
      // Public connect API; destination is the validated literal IP, never proxy-side DNS.
      const req = new EventEmitter() as ClientRequest;
      req.getHeader = () => hostname;
      req.path = '/';
      const socket = await agent.connect(req, {
        host: target.address,
        port,
        secureEndpoint: false,
      });
      req.emit('socket', socket);
      if (signal.aborted) {
        socket.destroy();
        throw new Error('NETWORK_DENIED');
      }
      const abort = () => socket.destroy();
      signal.addEventListener('abort', abort, { once: true });
      socket.once('close', () => {
        signal.removeEventListener('abort', abort);
        agent.destroy();
      });
      return socket;
    }
    return await new Promise<import('node:net').Socket>((resolve, reject) => {
      const socket = tcpConnect({
        host: target.address,
        family: target.family,
        port,
        signal,
      });
      const timeout = setTimeout(
        () => socket.destroy(new Error('NETWORK_TIMEOUT')),
        10000,
      );
      socket.once('error', reject);
      socket.once('connect', () => {
        clearTimeout(timeout);
        resolve(socket);
      });
      socket.once('close', () => clearTimeout(timeout));
    });
  };
}
