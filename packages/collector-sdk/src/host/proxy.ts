import { SdkError } from './errors.ts';
export interface ProxyConfig {
  /** Proxy origin without userinfo, e.g. http://127.0.0.1:7890. */
  server: string;
  username?: string;
  password?: string;
}

/** Rebuild the host-only proxy URL for shared browser and asset routing. */
export function proxyUrlFor(config?: ProxyConfig): string | undefined {
  if (!config) return undefined;
  const url = new URL(config.server);
  url.username = config.username ?? '';
  url.password = config.password ?? '';
  return url.href;
}

const PROTOCOLS = new Set(['http:', 'https:', 'socks5:']);

/**
 * Validate an operator-provided source proxy URL. Credentials stay inside the
 * host and are never exposed to collector code.
 */
export function parseProxyUrl(value: string): ProxyConfig {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SdkError('PROXY_INVALID');
  }
  if (
    !PROTOCOLS.has(url.protocol) ||
    !url.hostname ||
    (url.pathname !== '' && url.pathname !== '/') ||
    url.search ||
    url.hash
  )
    throw new SdkError('PROXY_INVALID');
  let username: string | undefined;
  let password: string | undefined;
  try {
    username = url.username ? decodeURIComponent(url.username) : undefined;
    password = url.password ? decodeURIComponent(url.password) : undefined;
  } catch {
    throw new SdkError('PROXY_INVALID');
  }
  const host = url.hostname.includes(':')
    ? `[${url.hostname.replace(/^\[|\]$/g, '')}]`
    : url.hostname;
  return {
    server: `${url.protocol}//${host}${url.port ? `:${url.port}` : ''}`,
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
  };
}
