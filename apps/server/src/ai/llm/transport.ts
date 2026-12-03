import { CollectionError } from '@omniweaver/collector-engine';
import { parseProxyUrl } from '@omniweaver/collector-sdk/host';
import { ProxyAgent, Socks5ProxyAgent, type Dispatcher } from 'undici';
import type { AiUsageBinding } from '../usage.ts';
import { usageFetch } from './usage.ts';

export interface ModelNetworkSettings {
  /** Host-only observation context, never sent to the provider. */
  telemetry?: AiUsageBinding;
  protocol?: string;
  useProxy?: boolean;
  proxyUrl?: string;
}

let activeProxy: { url: string; dispatcher: Dispatcher } | undefined;

function proxyDispatcher(url: string): Dispatcher {
  if (activeProxy?.url === url) return activeProxy.dispatcher;
  const { server, username, password } = parseProxyUrl(url);
  const dispatcher = server.startsWith('socks5:')
    ? new Socks5ProxyAgent(server, { username, password })
    : new ProxyAgent({
        uri: server,
        ...(username !== undefined || password !== undefined
          ? { token: `Basic ${Buffer.from(`${username ?? ''}:${password ?? ''}`).toString('base64')}` }
          : {}),
      });
  // Existing requests retain their dispatcher until their responses finish.
  if (activeProxy) void activeProxy.dispatcher.close().catch(() => {});
  activeProxy = { url, dispatcher };
  return dispatcher;
}

export function modelFetch(
  settings: ModelNetworkSettings,
  fetcher: typeof fetch = fetch,
): typeof fetch {
  const transport: typeof fetch = !settings.useProxy ? fetcher : (input, init) => {
    if (!settings.proxyUrl)
      throw new CollectionError('LLM_PROXY_NOT_CONFIGURED', '请先在系统设置中配置网络代理。');
    const options = { ...init, dispatcher: proxyDispatcher(settings.proxyUrl) };
    return fetcher(input, options);
  };
  return settings.telemetry ? usageFetch(transport, settings.telemetry, settings.protocol ?? 'chat-completions') : transport;
}
