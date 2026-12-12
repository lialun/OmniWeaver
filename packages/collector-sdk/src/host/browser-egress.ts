import { randomBytes } from 'node:crypto';
import { createServer, connect, type Socket } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEgress } from '@omniweaver/runtime';
import { createTcpConnector } from './tcp.ts';
import { MAX_MEDIA_ASSET_BYTES } from './assets.ts';
import { SdkError } from './errors.ts';
import type { BrowserRuntimeOptions } from './browser.ts';
import { proxyUrlFor, type ProxyConfig } from './proxy.ts';
const probeUrl = 'http://omniweaver-egress.invalid/';

/** One authenticated TCP entry point routes each browser scope to its existing
 * generic egress proxy. The latter alone forwards HTTP/CONNECT/Upgrade traffic;
 * the SDK connector pins every destination, including an upstream source proxy. */
export function createBrowserEgress(
  options: Pick<
    BrowserRuntimeOptions,
    'egressUrl' | 'resolve' | 'privateNetworkAllowlist'
  >,
) {
  let endpoint: URL | undefined;
  if (options.egressUrl) {
    try {
      endpoint = new URL(options.egressUrl);
      if (
        endpoint.protocol !== 'http:' ||
        !endpoint.hostname ||
        !endpoint.port ||
        endpoint.username ||
        endpoint.password ||
        endpoint.pathname !== '/' ||
        endpoint.search ||
        endpoint.hash
      )
        throw Error();
    } catch {
      throw new SdkError('BROWSER_EGRESS_CONFIG_INVALID');
    }
  }
  const stopped = new AbortController();
  const peers = new Set<Socket>();
  const leases = new Map<
    string,
    { path: string; probeUrl: string; username: string; close(): Promise<void> }
  >();
  const creating = new Set<Promise<BrowserEgressLease>>();
  let ready: Promise<string> | undefined;
  let closing: Promise<void> | undefined;
  const server = createServer((client) => {
    peers.add(client);
    client.once('close', () => peers.delete(client));
    client.setTimeout(10_000, () => client.destroy());
    let upstream: Socket | undefined;
    client.on('error', () => upstream?.destroy());
    client.once('close', () => upstream?.destroy());
    let head = Buffer.alloc(0);
    const inspect = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if ((end < 0 && head.length > 16384) || end > 16384) {
        client.destroy();
        return;
      }
      if (end < 0) return;
      client.pause();
      client.removeListener('data', inspect);
      const headers = head
        .subarray(0, end)
        .toString('latin1')
        .split('\r\n')
        .slice(1);
      const auth = headers.filter((line) =>
        /^proxy-authorization:/i.test(line),
      );
      const lease =
        auth.length === 1
          ? leases.get(auth[0]!.slice(auth[0]!.indexOf(':') + 1).trim())
          : undefined;
      if (!lease || stopped.signal.aborted) {
        client.end(
          'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="OmniWeaver"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
        );
        return;
      }
      if (
        head.subarray(0, head.indexOf('\r\n')).toString('latin1') ===
        `GET ${lease.probeUrl} HTTP/1.1`
      ) {
        client.end(
          `HTTP/1.1 200 OK\r\nContent-Length: 0\r\nX-OmniWeaver-Egress: ${lease.username}\r\nContent-Type: text/plain\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n`,
        );
        return;
      }
      client.setTimeout(0);
      upstream = connect(lease.path, () => {
        if (client.destroyed || stopped.signal.aborted) {
          upstream!.destroy();
          return;
        }
        upstream!.write(head);
        client.pipe(upstream!);
        upstream!.pipe(client);
      });
      upstream.on('error', () => client.destroy());
      upstream.once('close', () => client.destroy());
    };
    client.on('data', inspect);
  });
  server.on('error', () => {
    stopped.abort();
    for (const peer of peers) peer.destroy();
  });
  server.maxConnections = 96;
  server.unref();
  function listen(): Promise<string> {
    return (ready ??= new Promise((resolve, reject) => {
      const fail = () => reject(new SdkError('BROWSER_UNAVAILABLE'));
      server.once('error', fail);
      server.once('close', fail);
      server.listen(
        Number(endpoint?.port ?? 0),
        endpoint ? '0.0.0.0' : '127.0.0.1',
        () => {
          server.removeListener('error', fail);
          server.removeListener('close', fail);
          if (stopped.signal.aborted) {
            reject(new SdkError('BROWSER_CANCELLED'));
            return;
          }
          const address = server.address();
          if (!address || typeof address === 'string') {
            fail();
            return;
          }
          resolve(endpoint?.origin ?? `http://127.0.0.1:${address.port}`);
        },
      );
    }));
  }
  async function build(proxy?: ProxyConfig): Promise<BrowserEgressLease> {
    if (stopped.signal.aborted) throw new SdkError('BROWSER_CANCELLED');
    const url = await listen();
    const proxyUrl = proxyUrlFor(proxy);
    const directory = await mkdtemp(join(tmpdir(), 'ow-be-'));
    const abort = new AbortController();
    const signal = AbortSignal.any([stopped.signal, abort.signal]);
    const egress = createEgress(
      createTcpConnector({
        privateNetworkAllowlist: options.privateNetworkAllowlist,
        resolve: options.resolve,
        proxy: async () => proxyUrl,
      }),
      signal,
      MAX_MEDIA_ASSET_BYTES,
    );
    const username = randomBytes(16).toString('hex');
    const password = randomBytes(24).toString('hex');
    const authorization =
      'Basic ' + Buffer.from(username + ':' + password).toString('base64');
    let cleanup: Promise<void> | undefined;
    const close = () =>
      (cleanup ??= (async () => {
        leases.delete(authorization);
        abort.abort();
        await egress.close();
        await rm(directory, { recursive: true, force: true });
      })());
    try {
      if (signal.aborted) throw new SdkError('BROWSER_CANCELLED');
      const path = join(directory, 'p');
      await new Promise<void>((resolve, reject) => {
        const fail = () =>
          reject(
            new SdkError(
              signal.aborted ? 'BROWSER_CANCELLED' : 'BROWSER_UNAVAILABLE',
            ),
          );
        egress.server.once('error', fail);
        egress.server.once('close', fail);
        egress.server.listen(path, () => {
          egress.server.removeListener('error', fail);
          egress.server.removeListener('close', fail);
          resolve();
        });
      });
      if (signal.aborted) throw new SdkError('BROWSER_CANCELLED');
      const scopedProbe = new URL(username, probeUrl).href;
      leases.set(authorization, {
        path,
        probeUrl: scopedProbe,
        username,
        close,
      });
      return { server: url, username, password, probeUrl: scopedProbe, close };
    } catch (error) {
      await close();
      throw error;
    }
  }
  return {
    open(proxy?: ProxyConfig) {
      const pending = build(proxy).catch((error) => {
        if (error instanceof SdkError) throw error;
        throw new SdkError('BROWSER_UNAVAILABLE');
      });
      creating.add(pending);
      pending.then(
        () => creating.delete(pending),
        () => creating.delete(pending),
      );
      return pending;
    },
    close() {
      return (closing ??= (async () => {
        stopped.abort();
        for (const peer of peers) peer.destroy();
        await Promise.allSettled([...creating]);
        await Promise.allSettled(
          [...leases.values()].map((lease) => lease.close()),
        );
        if (ready) await ready.catch(() => undefined);
        await new Promise<void>((resolve) => server.close(() => resolve()));
      })());
    },
  };
}

export interface BrowserEgressLease {
  server: string;
  username: string;
  password: string;
  probeUrl: string;
  close(): Promise<void>;
}
