import { textPrefix } from '@omniweaver/runtime';
import { CollectionError } from '@omniweaver/collector-engine';
import { APICallError } from 'ai';
import { randomUUID } from 'node:crypto';
import { isSerializedToolCall } from './tool-protocol.ts';
import {
  modelFetch,
  limitModelResponse,
  type ModelNetworkSettings,
} from './transport.ts';
import {
  modelRequestHeaders,
  modelEndpointBase,
  type LlmProtocol,
} from './provider.ts';
import { callResponses } from './responses.ts';
import { usageScope } from '../usage.ts';
import { completionReason, type LlmFinishReason } from './completion.ts';
import { redact } from '../redaction.ts';

export interface LlmToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}
export interface LlmToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Host-resolved managed images; never persisted as conversation text. */
  images?: Array<{ data: string; mimeType: string }>;
  tool_call_id?: string;
  name?: string;
  tool_calls?: LlmToolCall[];
  reasoning_content?: string;
  responseReasoning?: ResponseReasoning[];
}

export interface ResponseReasoning {
  id: string;
  encrypted: string;
}

export interface LlmChatRequest extends ModelNetworkSettings {
  endpoint: string;
  model: string;
  apiKey?: string;
  protocol?: LlmProtocol;
  /** Operator-configured channel headers (JSON string from settings). */
  headers?: string;
  sessionId?: string;
  messages: LlmMessage[];
  temperature?: number;
  reasoningEffort?: import('./settings.ts').ReasoningEffort;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  tools?: LlmToolDefinition[];
  toolChoice?: 'auto' | 'none' | 'required';
  responseFormat?: 'json_object';
  /** Host-only retry observation; never serialized to a model provider. */
  onRetry?: (failure: {
    code: string;
    transportCode?: string;
  }) => void | Promise<void>;
}

export interface LlmChatResponse {
  content: string;
  model: string;
  finishReason?: LlmFinishReason;
  toolCalls?: LlmToolCall[];
  /** Provider continuation state, never an operator-visible diagnosis. */
  reasoningContent?: string;
  responseReasoning?: ResponseReasoning[];
  usage?: { inputTokens: number | null; outputTokens: number | null };
}

/** Incremental output emitted while a streamed completion is running. */
export interface LlmStreamEvent {
  content?: string;
  reasoning?: string;
}

export interface LlmClient {
  chat(request: LlmChatRequest): Promise<LlmChatResponse>;
  stream?(
    request: LlmChatRequest,
    onEvent: (event: LlmStreamEvent) => void,
  ): Promise<LlmChatResponse>;
}

export class LlmError extends Error {
  readonly code: string;
  readonly transportCode?: string;
  constructor(code: string, message = code, transportCode?: string) {
    super(message);
    this.code = code;
    this.transportCode = transportCode;
  }
}

export function llmContinuation(
  response: LlmChatResponse,
): Pick<LlmMessage, 'reasoning_content' | 'responseReasoning'> {
  return {
    ...(response.reasoningContent
      ? { reasoning_content: response.reasoningContent }
      : {}),
    ...(response.responseReasoning?.length
      ? { responseReasoning: response.responseReasoning }
      : {}),
  };
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TRANSPORT_CODES = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

function networkFailure(error: unknown): LlmError {
  // The raw exception can echo request credentials. Retain only known codes.
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const code = cause?.code;
  return new LlmError(
    'LLM_NETWORK_FAILED',
    'LLM endpoint is unreachable',
    typeof code === 'string' && TRANSPORT_CODES.has(code) ? code : undefined,
  );
}

/** OpenAI-compatible base endpoints may already include the completions path. */
export function completionsUrl(endpoint: string): string {
  return `${modelEndpointBase(endpoint)}/chat/completions`;
}

function providerMessage(text: string, secrets: string[]): string | undefined {
  if (!text || text.length > 64 * 1024) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const record =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : {};
  const error =
    record.error && typeof record.error === 'object'
      ? (record.error as Record<string, unknown>)
      : record;
  const message =
    typeof error.message === 'string'
      ? error.message
      : typeof record.message === 'string'
        ? record.message
        : undefined;
  if (!message) return undefined;
  return textPrefix(String(redact(message, secrets)), 400);
}

function httpError(
  status: number,
  body: string,
  input: LlmChatRequest,
): LlmError {
  const detail = providerMessage(body, [
    input.apiKey ?? '',
    ...Object.values(requestHeaders(input)),
  ]);
  return new LlmError(
    `LLM_HTTP_${status}`,
    `LLM endpoint returned HTTP ${status}${detail ? `: ${detail}` : ''}`,
  );
}

function requestHeaders(input: LlmChatRequest) {
  return modelRequestHeaders(input, input.sessionId ?? randomUUID());
}

function completionMessages(messages: LlmMessage[]) {
  return messages.map(({ images, ...message }) =>
    images?.length
      ? {
          ...message,
          content: [
            { type: 'text', text: message.content },
            ...images.map((image) => ({
              type: 'image_url',
              image_url: {
                url: `data:${image.mimeType};base64,${image.data}`,
              },
            })),
          ],
        }
      : message,
  );
}

export function createLlmClient(
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): LlmClient {
  const fetcher = options.fetch ?? fetch;
  const boundedFetch: typeof fetch = async (input, init) =>
    limitModelResponse(await fetcher(input, init), MAX_RESPONSE_BYTES);
  const defaultTimeoutMs = options.timeoutMs ?? 90_000;
  const client: LlmClient = {
    async chat(input) {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        input.timeoutMs ?? defaultTimeoutMs,
      );
      timer.unref?.();
      const abort = () => controller.abort();
      if (input.signal?.aborted) controller.abort();
      else input.signal?.addEventListener('abort', abort, { once: true });
      try {
        if (input.protocol === 'responses')
          return await callResponses(input, fetcher, controller.signal);
        const url = completionsUrl(input.endpoint);
        const response = await modelFetch(input, boundedFetch)(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'OmniWeaver/0.1',
            ...requestHeaders(input),
            ...(input.apiKey
              ? { authorization: `Bearer ${input.apiKey}` }
              : {}),
          },
          body: JSON.stringify({
            ...(input.reasoningEffort && input.reasoningEffort !== 'auto'
              ? { reasoning_effort: input.reasoningEffort }
              : {}),
            model: input.model,
            messages: completionMessages(input.messages),
            temperature: input.temperature ?? 0,
            ...(input.maxTokens !== undefined
              ? { max_tokens: input.maxTokens }
              : {}),
            ...(input.responseFormat
              ? { response_format: { type: input.responseFormat } }
              : {}),
            ...(input.tools?.length ? { tools: input.tools } : {}),
            ...(input.tools?.length
              ? { tool_choice: input.toolChoice ?? 'auto' }
              : {}),
          }),
          signal: controller.signal,
        });
        const text = await response.text();
        if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES)
          throw new LlmError('LLM_RESPONSE_TOO_LARGE');
        if (!response.ok) throw httpError(response.status, text, input);
        let value: unknown;
        try {
          value = JSON.parse(text);
        } catch {
          throw new LlmError('LLM_INVALID_RESPONSE');
        }
        const choice = (
          value as {
            choices?: Array<{
              finish_reason?: unknown;
              message?: {
                content?: unknown;
                tool_calls?: unknown;
                reasoning_content?: unknown;
              };
            }>;
            model?: unknown;
          }
        )?.choices?.[0];
        const rawCalls = choice?.message?.tool_calls;
        const toolCalls: LlmToolCall[] = Array.isArray(rawCalls)
          ? rawCalls
              .filter((item): item is Record<string, unknown> =>
                Boolean(item && typeof item === 'object'),
              )
              .map((item) => ({
                id: String(item.id ?? ''),
                type: 'function' as const,
                function: {
                  name: String(
                    (item.function as Record<string, unknown> | undefined)
                      ?.name ?? '',
                  ),
                  arguments: String(
                    (item.function as Record<string, unknown> | undefined)
                      ?.arguments ?? '{}',
                  ),
                },
              }))
              .filter((item) => item.id && item.function.name)
          : [];
        const content = choice?.message?.content;
        const finishReason = completionReason(choice?.finish_reason);
        if (typeof content !== 'string' && toolCalls.length === 0)
          throw new LlmError('LLM_INVALID_RESPONSE');
        const usage = (
          value as {
            usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
          }
        ).usage;
        const tokenCount = (count: unknown): number | null =>
          typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
            ? count
            : null;
        return {
          content: typeof content === 'string' ? content : '',
          ...(finishReason && { finishReason }),
          model:
            typeof (value as { model?: unknown }).model === 'string'
              ? (value as { model: string }).model
              : input.model,
          ...(toolCalls.length ? { toolCalls } : {}),
          ...(typeof choice?.message?.reasoning_content === 'string'
            ? { reasoningContent: choice.message.reasoning_content }
            : {}),
          usage: {
            inputTokens: tokenCount(usage?.prompt_tokens),
            outputTokens: tokenCount(usage?.completion_tokens),
          },
        };
      } catch (error) {
        const cause = APICallError.isInstance(error) ? error.cause : undefined;
        if (cause instanceof LlmError || cause instanceof CollectionError)
          error = cause;
        if (error instanceof LlmError || error instanceof CollectionError)
          throw error;
        if (controller.signal.aborted)
          throw new LlmError('LLM_TIMEOUT', 'LLM request timed out');
        if (APICallError.isInstance(error) && error.statusCode)
          throw httpError(error.statusCode, error.responseBody ?? '', input);
        throw networkFailure(error);
      } finally {
        controller.abort();
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', abort);
      }
    },

    async stream(input, onEvent) {
      input = { ...input, sessionId: input.sessionId ?? randomUUID() };
      const controller = new AbortController();
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const timer = setTimeout(
        () => controller.abort(),
        input.timeoutMs ?? defaultTimeoutMs,
      );
      timer.unref?.();
      const abort = () => controller.abort();
      if (input.signal?.aborted) controller.abort();
      else input.signal?.addEventListener('abort', abort, { once: true });
      try {
        if (input.protocol === 'responses')
          return await callResponses(
            input,
            fetcher,
            controller.signal,
            onEvent,
          );
        const url = completionsUrl(input.endpoint);
        const response = await modelFetch(input, boundedFetch)(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            'user-agent': 'OmniWeaver/0.1',
            ...requestHeaders(input),
            ...(input.apiKey
              ? { authorization: `Bearer ${input.apiKey}` }
              : {}),
          },
          body: JSON.stringify({
            ...(input.reasoningEffort && input.reasoningEffort !== 'auto'
              ? { reasoning_effort: input.reasoningEffort }
              : {}),
            model: input.model,
            messages: completionMessages(input.messages),
            temperature: input.temperature ?? 0,
            ...(input.maxTokens !== undefined
              ? { max_tokens: input.maxTokens }
              : {}),
            stream: true,
            stream_options: { include_usage: true },
            ...(input.tools?.length ? { tools: input.tools } : {}),
            ...(input.tools?.length
              ? { tool_choice: input.toolChoice ?? 'auto' }
              : {}),
          }),
          signal: controller.signal,
        });
        if (!response.ok)
          throw httpError(
            response.status,
            await response.text().catch(() => ''),
            input,
          );
        if (!response.body) throw new LlmError('LLM_INVALID_RESPONSE');
        reader = response.body.getReader();
        const decoder = new TextDecoder();
        const tokenCount = (count: unknown): number | null =>
          typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
            ? count
            : null;
        let buffer = '';
        let content = '';
        let bytes = 0;
        let model = input.model;
        let usage: LlmChatResponse['usage'];
        let finishReason: LlmChatResponse['finishReason'];
        const calls = new Map<
          number,
          { id: string; name: string; arguments: string }
        >();
        const handle = (payload: string) => {
          if (!payload || payload === '[DONE]') return;
          let value: unknown;
          try {
            value = JSON.parse(payload);
          } catch {
            return;
          }
          const record = value as {
            model?: unknown;
            usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
            choices?: Array<{
              finish_reason?: unknown;
              delta?: {
                content?: unknown;
                reasoning?: unknown;
                reasoning_content?: unknown;
                tool_calls?: unknown;
              };
            }>;
          };
          if (typeof record.model === 'string') model = record.model;
          if (record.usage)
            usage = {
              inputTokens: tokenCount(record.usage.prompt_tokens),
              outputTokens: tokenCount(record.usage.completion_tokens),
            };
          const delta = record.choices?.[0]?.delta;
          finishReason =
            completionReason(record.choices?.[0]?.finish_reason) ??
            finishReason;
          if (!delta) return;
          if (typeof delta.content === 'string' && delta.content) {
            content += delta.content;
            onEvent({ content: delta.content });
          }
          const reasoning =
            typeof delta.reasoning_content === 'string'
              ? delta.reasoning_content
              : typeof delta.reasoning === 'string'
                ? delta.reasoning
                : '';
          if (reasoning) onEvent({ reasoning });
          if (Array.isArray(delta.tool_calls)) {
            for (const raw of delta.tool_calls) {
              const item = raw as {
                index?: unknown;
                id?: unknown;
                function?: { name?: unknown; arguments?: unknown };
              };
              const index =
                typeof item.index === 'number' ? item.index : calls.size;
              const current = calls.get(index) ?? {
                id: '',
                name: '',
                arguments: '',
              };
              if (item.id) current.id = String(item.id);
              if (item.function?.name)
                current.name += String(item.function.name);
              if (item.function?.arguments)
                current.arguments += String(item.function.arguments);
              calls.set(index, current);
            }
          }
        };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_RESPONSE_BYTES)
            throw new LlmError('LLM_RESPONSE_TOO_LARGE');
          buffer += decoder.decode(value, { stream: true });
          let lineBreak = buffer.indexOf('\n');
          while (lineBreak >= 0) {
            const line = buffer.slice(0, lineBreak).trim();
            buffer = buffer.slice(lineBreak + 1);
            if (line.startsWith('data:')) handle(line.slice(5).trim());
            lineBreak = buffer.indexOf('\n');
          }
        }
        if (buffer.startsWith('data:')) handle(buffer.slice(5).trim());
        const toolCalls: LlmToolCall[] = [...calls.entries()]
          .sort(([a], [b]) => a - b)
          .map(([index, call]) => ({
            id: call.id || `call_${index}`,
            type: 'function' as const,
            function: {
              name: call.name,
              arguments: call.arguments || '{}',
            },
          }))
          .filter((call) => call.function.name);
        if (!content && toolCalls.length === 0)
          throw new LlmError('LLM_INVALID_RESPONSE');
        return {
          content,
          model,
          ...(finishReason && { finishReason }),
          ...(toolCalls.length ? { toolCalls } : {}),
          usage: usage ?? { inputTokens: null, outputTokens: null },
        };
      } catch (error) {
        const cause = APICallError.isInstance(error) ? error.cause : undefined;
        if (cause instanceof LlmError || cause instanceof CollectionError)
          error = cause;
        if (error instanceof LlmError || error instanceof CollectionError)
          throw error;
        if (controller.signal.aborted)
          throw new LlmError('LLM_TIMEOUT', 'LLM request timed out');
        if (APICallError.isInstance(error) && error.statusCode)
          throw httpError(error.statusCode, error.responseBody ?? '', input);
        throw networkFailure(error);
      } finally {
        controller.abort();
        await reader?.cancel().catch(() => {});
        reader?.releaseLock();
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', abort);
      }
    },
  };
  const once = client.chat;
  // A buffered model response has not executed any tools. Retry only the
  // current generation on a transport failure, sharing its original deadline.
  // Streamed output is intentionally not replayed after it reaches a caller.
  const send = async (input: LlmChatRequest): Promise<LlmChatResponse> => {
    const started = Date.now();
    try {
      return await once(input);
    } catch (error) {
      if (
        !(error instanceof LlmError) ||
        error.code !== 'LLM_NETWORK_FAILED' ||
        error.transportCode === 'CERT_HAS_EXPIRED' ||
        error.transportCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
        input.signal?.aborted
      )
        throw error;
      if ((input.timeoutMs ?? defaultTimeoutMs) - (Date.now() - started) <= 0)
        throw new LlmError('LLM_TIMEOUT');
      await input.onRetry?.({
        code: error.code,
        transportCode: error.transportCode,
      });
      if (input.signal?.aborted) throw error;
      const remaining =
        (input.timeoutMs ?? defaultTimeoutMs) - (Date.now() - started);
      if (remaining <= 0) throw new LlmError('LLM_TIMEOUT');
      return once({
        ...input,
        ...usageScope(input, { reason: 'network_retry' }),
        timeoutMs: remaining,
      });
    }
  };
  client.chat = async (input) => {
    input = { ...input, sessionId: input.sessionId ?? randomUUID() };
    input = { ...input, ...usageScope(input, { logicalCallId: randomUUID() }) };
    const started = Date.now();
    const response = await send(input);
    if (!isSerializedToolCall(response.content)) return response;
    if (
      response.toolCalls?.length ||
      !input.tools?.length ||
      input.toolChoice === 'none'
    )
      throw new LlmError(
        'LLM_TOOL_PROTOCOL_ERROR',
        '模型没有返回可执行的标准工具调用',
      );
    const remaining =
      (input.timeoutMs ?? defaultTimeoutMs) - (Date.now() - started);
    if (remaining <= 0) throw new LlmError('LLM_TIMEOUT');
    const corrected = await send({
      ...input,
      ...usageScope(input, { reason: 'protocol_correction' }),
      timeoutMs: remaining,
      toolChoice: 'required',
      messages: [
        ...input.messages,
        {
          role: 'user',
          content:
            'The previous invocation was returned as plain text and was not executed. Continue with a native tool call using the existing evidence. Do not repeat completed actions or print invocation markup.',
        },
      ],
    });
    if (!corrected.toolCalls?.length || isSerializedToolCall(corrected.content))
      throw new LlmError('LLM_TOOL_PROTOCOL_ERROR', '模型工具调用自动纠正失败');
    const sum = (a: number | null | undefined, b: number | null | undefined) =>
      a == null && b == null ? null : (a ?? 0) + (b ?? 0);
    return {
      ...corrected,
      usage: {
        inputTokens: sum(
          response.usage?.inputTokens,
          corrected.usage?.inputTokens,
        ),
        outputTokens: sum(
          response.usage?.outputTokens,
          corrected.usage?.outputTokens,
        ),
      },
    };
  };
  return client;
}
