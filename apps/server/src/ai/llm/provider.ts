import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { wrapLanguageModel } from 'ai';
import { modelFetch, type ModelNetworkSettings } from './transport.ts';

export const llmProtocols = ['chat-completions', 'responses'] as const;
export type LlmProtocol = (typeof llmProtocols)[number];

interface ModelConnection extends ModelNetworkSettings {
  endpoint: string;
  reasoningEffort?: import('./settings.ts').ReasoningEffort;
  protocol?: LlmProtocol;
  model: string;
  apiKey?: string;
  headers?: string;
}

export function modelEndpointBase(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '').replace(/\/(chat\/completions|responses|models|embeddings)$/, '');
}

/**
 * Universal session metadata sent to every channel.
 *
 * These names are not vendor-specific: `x-client-request-id` is OpenAI's own
 * request correlation header, and the other two are the generic session-affinity
 * headers pi sends (pi-ai `openai-completions.js`). Servers ignore headers they
 * do not use, so one request shape works across channels while relays that do
 * understand them keep a conversation pinned to one backend (prompt cache).
 */
export function sessionHeaders(sessionId: string): Record<string, string> {
  return {
    session_id: sessionId,
    'x-client-request-id': sessionId,
    'x-session-affinity': sessionId,
  };
}

function isHost(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Channel-specific request metadata, keyed by the endpoint host (and, for
 * OpenRouter, the model family). Each rule exists because that relay rejects or
 * degrades requests without it; nothing here is a general vendor registry:
 *
 * - OpenCode (Hermes `agent/opencode_affinity.py`, OpenCode Go docs): the relay
 *   returns 400 MissingSessionID without `x-opencode-session`.
 * - Kimi Coding Plan (`api.kimi.com`, pi issue #3585, Hermes PR #46001): the
 *   endpoint only serves whitelisted coding-agent user agents.
 * - xAI / Grok (Hermes `openrouter/__init__.py`): `x-grok-conv-id` pins the
 *   provider-side prompt cache to one backend.
 * - Azure OpenAI / Foundry key auth uses `api-key` instead of a bearer token.
 */
export function channelHeaders(
  endpoint: string,
  model: string,
  apiKey: string | undefined,
  sessionId: string,
): Record<string, string> {
  const headers = sessionHeaders(sessionId);
  let host: string;
  try {
    host = new URL(endpoint).hostname.toLowerCase();
  } catch {
    return headers;
  }

  if (isHost(host, 'opencode.ai')) headers['x-opencode-session'] = sessionId;
  if (host === 'api.kimi.com') headers['user-agent'] = 'KimiCLI/1.5';
  if (host === 'api.x.ai') headers['x-grok-conv-id'] = sessionId;
  if (isHost(host, 'openrouter.ai')) {
    const normalized = model.trim().toLowerCase();
    if (
      normalized.startsWith('x-ai/grok-') ||
      normalized.startsWith('xai/grok-')
    )
      headers['x-grok-conv-id'] = sessionId;
  }
  if (
    apiKey &&
    (isHost(host, 'openai.azure.com') ||
      isHost(host, 'services.ai.azure.com') ||
      isHost(host, 'cognitiveservices.azure.com'))
  )
    headers['api-key'] = apiKey;

  return headers;
}

/**
 * One shared provider construction used by chat, compaction, repair and the
 * connection test. Channel headers are derived from the endpoint host;
 * `settings.headers` (admin/MCP only, never shown in the UI) remains an
 * escape hatch for a proxy that needs something non-standard.
 */
export function modelRequestHeaders(settings: ModelConnection, sessionId: string) {
  const extra: Record<string, string> = { 'user-agent': 'OmniWeaver/0.1', ...channelHeaders(
    settings.endpoint,
    settings.model,
    settings.apiKey,
    sessionId,
  ) };
  if (settings.headers) {
    try {
      const parsed = JSON.parse(settings.headers) as Record<string, unknown>;
      for (const [name, headerValue] of Object.entries(parsed)) {
        if (typeof headerValue === 'string')
          extra[name] = headerValue.replace(
            /\{conversationId\}/g,
            sessionId,
          );
      }
    } catch {
      // settings.headers is validated at save time; malformed data degrades
      // to the standard headers instead of failing the model call.
    }
  }
  return extra;
}

export function sessionModel(settings: ModelConnection, sessionId: string, fetcher?: typeof fetch) {
  const send = modelFetch(settings, fetcher);
  const connection = {
    baseURL: modelEndpointBase(settings.endpoint),
    headers: modelRequestHeaders(settings, sessionId),
    fetch: ((input, init) => {
      const effort = settings.reasoningEffort;
      if (effort && effort !== 'auto' && typeof init?.body === 'string') {
        const body = JSON.parse(init.body);
        if (settings.protocol === 'responses') body.reasoning = { ...body.reasoning, effort };
        else body.reasoning_effort = effort;
        return send(input, { ...init, body: JSON.stringify(body) });
      }
      return send(input, init);
    }) as typeof fetch,
  };
  if (settings.protocol === 'responses') {
    const provider = createOpenAI({
      ...connection,
      apiKey: settings.apiKey ?? '',
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        if (!settings.apiKey && headers.get('authorization') === 'Bearer')
          headers.delete('authorization');
        return connection.fetch(input, { ...init, headers });
      },
    });
    return wrapLanguageModel({
      model: provider.responses(settings.model),
      middleware: {
        specificationVersion: 'v4',
        transformParams: async ({ params }) => ({
          ...params,
          temperature: undefined,
          providerOptions: {
            ...params.providerOptions,
            openai: { store: false, ...params.providerOptions?.openai },
          },
        }),
      },
    });
  }
  return createOpenAICompatible({
    ...connection,
    name: 'omniweaver',
    ...(settings.apiKey ? { apiKey: settings.apiKey } : {}),
    includeUsage: true,
  }).chatModel(settings.model);
}
