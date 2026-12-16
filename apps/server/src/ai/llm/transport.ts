import { CollectionError } from '@omniweaver/collector-engine';
import { parseProxyUrl } from '@omniweaver/collector-sdk/host';
import { ProxyAgent, Socks5ProxyAgent, type Dispatcher } from 'undici';
import type { AiUsageBinding } from '../usage.ts';
import { usageFetch } from './usage.ts';

export interface ModelNetworkSettings {
  modelAdapter?: import('./adapters.ts').BoundModelAdapter;
  adapterKey?: string | null;
  apiKey?: string;
  /** Host-only observation context, never sent to the provider. */
  telemetry?: AiUsageBinding;
  protocol?: string;
  useProxy?: boolean;
  proxyUrl?: string;
}

let activeProxy: { url: string; dispatcher: Dispatcher } | undefined;
const MAX_MODEL_ENVELOPE_BYTES = 16 * 1024 * 1024;

/** Bound a response while receiving, before a protocol adapter buffers JSON.
 * Cancelling a reader also closes the underlying request rather than leaving
 * a provider producing data after its caller has stopped. */
export function limitModelResponse(
  response: {
    body: {
      getReader(): Pick<
        ReadableStreamDefaultReader<Uint8Array>,
        'read' | 'cancel' | 'releaseLock'
      >;
    } | null;
    headers: Iterable<[string, string]>;
    status: number;
    statusText: string;
  },
  maxBytes: number,
  eventStream = false,
): Response {
  // Node fetch and Undici expose the same WHATWG body with different Headers
  // iterator declarations. Copy the header pairs instead of casting responses.
  const metadata = {
    status: response.status,
    statusText: response.statusText,
    headers: Array.from(response.headers),
  };
  if (!response.body) return new Response(null, metadata);
  const reader = response.body.getReader();
  let bytes = 0;
  let ended = false;
  let lineStart = true;
  let afterCR = false;
  let resetAtCR = false;
  const overBudget = (chunk: Uint8Array) => {
    if (!eventStream) {
      bytes += chunk.byteLength;
      return bytes > maxBytes;
    }
    // SSE uses CR, LF or CRLF line endings. Count one event, preserving the
    // delimiter state across arbitrary network chunk boundaries.
    for (let index = 0; index < chunk.byteLength; index++) {
      const byte = chunk[index]!;
      bytes++;
      if (afterCR && byte === 10) {
        afterCR = false;
        if (resetAtCR) bytes = 0;
        resetAtCR = false;
        if (bytes > maxBytes) return true;
        continue;
      }
      afterCR = false;
      resetAtCR = false;
      if (byte === 10 || byte === 13) {
        if (lineStart) bytes = 0;
        afterCR = byte === 13;
        resetAtCR = lineStart && afterCR;
        lineStart = true;
      } else lineStart = false;
      if (bytes > maxBytes) return true;
    }
    return false;
  };
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (ended) return;
        try {
          const result = await reader.read();
          if (ended) return;
          if (result.done) {
            ended = true;
            reader.releaseLock();
            controller.close();
            return;
          }
          if (overBudget(result.value)) {
            const error = new CollectionError('LLM_RESPONSE_TOO_LARGE');
            ended = true;
            try {
              await reader.cancel(error);
            } catch {
              /* preserve the size failure */
            }
            reader.releaseLock();
            controller.error(error);
            return;
          }
          controller.enqueue(result.value);
        } catch (error) {
          if (ended) return;
          ended = true;
          reader.releaseLock();
          controller.error(error);
        }
      },
      async cancel(reason) {
        ended = true;
        try {
          await reader.cancel(reason);
        } finally {
          reader.releaseLock();
        }
      },
    }),
    metadata,
  );
}

function proxyDispatcher(url: string): Dispatcher {
  if (activeProxy?.url === url) return activeProxy.dispatcher;
  const { server, username, password } = parseProxyUrl(url);
  const dispatcher = server.startsWith('socks5:')
    ? new Socks5ProxyAgent(server, { username, password })
    : new ProxyAgent({
        uri: server,
        ...(username !== undefined || password !== undefined
          ? {
              token: `Basic ${Buffer.from(`${username ?? ''}:${password ?? ''}`).toString('base64')}`,
            }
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
  const transport: typeof fetch = !settings.useProxy
    ? fetcher
    : (input, init) => {
        if (!settings.proxyUrl)
          throw new CollectionError(
            'LLM_PROXY_NOT_CONFIGURED',
            '请先在系统设置中配置网络代理。',
          );
        const options = {
          ...init,
          dispatcher: proxyDispatcher(settings.proxyUrl),
        };
        return fetcher(input, options);
      };
  const bounded: typeof fetch = async (input, init) => {
    const response = await transport(input, init);
    const events =
      response.ok &&
      response.headers
        .get('content-type')
        ?.toLowerCase()
        .includes('text/event-stream') === true;
    return limitModelResponse(response, MAX_MODEL_ENVELOPE_BYTES, events);
  };
  const observed = settings.telemetry
    ? usageFetch(
        bounded,
        settings.telemetry,
        settings.protocol ?? 'chat-completions',
        MAX_MODEL_ENVELOPE_BYTES,
      )
    : bounded;
  return async (input, init) => {
    if (settings.adapterKey && !settings.modelAdapter)
      throw new CollectionError('LLM_ADAPTER_NOT_FOUND');
    let send = observed;
    if (settings.modelAdapter) {
      const url = input instanceof Request ? input.url : String(input);
      const protocol = settings.protocol ?? 'chat-completions';
      const { destination, wire, decode } = await settings.modelAdapter.prepare(
        url,
        init ?? {},
        protocol,
        url.replace(/\/(chat\/completions|responses|models|embeddings)$/, ''),
        settings.apiKey,
      );
      const adapted: typeof fetch = async () => {
        const raw = await bounded(destination, wire);
        const decoded = await decode(raw);
        if (raw === decoded) return raw;
        return limitModelResponse(
          decoded,
          MAX_MODEL_ENVELOPE_BYTES,
          decoded.headers.get('content-type') === 'text/event-stream',
        );
      };
      send = settings.telemetry
        ? usageFetch(
            adapted,
            settings.telemetry,
            protocol,
            MAX_MODEL_ENVELOPE_BYTES,
          )
        : adapted;
    }
    const response = await send(input, { ...init, redirect: 'manual' });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      throw new CollectionError(
        'LLM_REDIRECT_DENIED',
        '模型接口发生跳转，请在模型连接设置中填写最终 API 地址。',
      );
    }
    return response;
  };
}
