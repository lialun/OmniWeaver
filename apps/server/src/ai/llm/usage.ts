import { textPrefix } from '@omniweaver/runtime';
import { createHash, randomUUID } from 'node:crypto';
import { CollectionError } from '@omniweaver/collector-engine';
import type { AiUsageBinding, UsageTokens, UsageFinish } from '../usage.ts';
import { usageRuntime } from '../usage.ts';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as ObjectValue)
    : {};
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
const hash = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(value) ?? '')
    .digest('hex');
const safeId = (value: unknown) =>
  typeof value === 'string' && /^[\w.:/-]{1,200}$/.test(value)
    ? value
    : undefined;

/** Read the original protocol fields: SDK defaults cannot establish field presence. */
export function usageTokens(value: unknown, protocol: string): UsageTokens {
  const raw = object(value);
  const responses = protocol === 'responses';
  const input = count(raw[responses ? 'input_tokens' : 'prompt_tokens']);
  const output = count(raw[responses ? 'output_tokens' : 'completion_tokens']);
  const i = object(
    raw[responses ? 'input_tokens_details' : 'prompt_tokens_details'],
  );
  const o = object(
    raw[responses ? 'output_tokens_details' : 'completion_tokens_details'],
  );
  const cacheReadValue =
    count(i.cached_tokens) ?? count(raw.prompt_cache_hit_tokens);
  const cacheRead =
    cacheReadValue !== null && input !== null && cacheReadValue > input
      ? null
      : cacheReadValue;
  const cacheWrite = count(i.cache_write_tokens);
  const reasoning = count(o.reasoning_tokens);
  const details: Record<string, number> = {};
  for (const [prefix, record] of [
    ['input', i],
    ['output', o],
    ['cache_write', object(i.cache_write_tokens_details)],
  ] as const)
    for (const [key, number] of Object.entries(record).slice(0, 32))
      if (/^[a-z_]{1,60}$/.test(key) && count(number) !== null)
        details[`${prefix}.${key}`] = number as number;
  // Missing write counts stay unknown; subtraction is valid only with complete buckets.
  const remainder =
    input !== null && cacheRead !== null && cacheWrite !== null
      ? input - cacheRead - cacheWrite
      : null;
  return {
    input,
    output,
    reportedTotal: count(raw.total_tokens),
    cacheRead,
    cacheWrite,
    reasoning,
    uncached:
      count(raw.prompt_cache_miss_tokens) ??
      (remainder !== null && remainder >= 0 ? remainder : null),
    text:
      output !== null && reasoning !== null && output >= reasoning
        ? output - reasoning
        : null,
    details,
  };
}

/** Observe the physical transport once, below all SDK/client recovery loops. */
export function usageFetch(
  fetcher: typeof fetch,
  binding: AiUsageBinding,
  protocol: string,
  maxResponseBytes: number,
): typeof fetch {
  let attempt = 0;
  let previousCallId = '';

  return async (input, init) => {
    // Model catalog reads are not generation requests.
    if (
      (init?.method ?? 'GET').toUpperCase() !== 'POST' ||
      typeof init?.body !== 'string'
    )
      return fetcher(input, init);
    let body: ObjectValue;
    try {
      body = object(JSON.parse(init.body));
    } catch {
      return fetcher(input, init);
    }
    const messages = Array.isArray(body.messages)
      ? body.messages
      : Array.isArray(body.input)
        ? body.input
        : [];
    const started = performance.now();
    const reason = usageRuntime()?.reason ?? binding.context.reason;
    const logicalCallId = binding.context.logicalCallId ?? randomUUID();
    if (logicalCallId !== previousCallId) attempt = 0;
    previousCallId = logicalCallId;
    const currentAttempt = ++attempt;
    const context = {
      ...binding.context,
      reason: reason ?? (currentAttempt > 1 ? 'sdk_retry' : 'initial'),
    };
    const handle = await binding.service.start(context, {
      model: typeof body.model === 'string' ? textPrefix(body.model, 200) : '',
      protocol,
      logicalCallId,
      attempt: currentAttempt,
      diagnostics: {
        bodyBytes: Buffer.byteLength(init.body),
        messageCount: messages.length,
        // No prompt text, credential headers or endpoint URL is stored.
        instructionsHash: hash(
          body.instructions ??
            messages.filter((m) =>
              ['system', 'developer'].includes(String(object(m).role)),
            ),
        ),
        toolsHash: hash(body.tools),
        messages: messages.map((m) => ({
          role: safeId(object(m).role) ?? 'input',
          bytes: Buffer.byteLength(JSON.stringify(m)),
          hash: hash(m),
        })),
        settingsHash: hash([
          body.model,
          body.temperature,
          body.reasoning,
          body.response_format,
          body.text,
          body.tool_choice,
        ]),
        affinityHash: hash([
          body.prompt_cache_key,
          new Headers(init.headers).get('session_id'),
          new Headers(init.headers).get('x-session-affinity'),
        ]),
      },
    });
    let tokens = usageTokens(undefined, protocol);
    let actualModel: string | undefined;
    let finishReason: string | undefined;
    let firstOutputMs: number | undefined;
    let requestId: string | undefined;
    let upstreamFailed = false;
    let sawFinish = false;
    const finish = async (
      status: UsageFinish['status'],
      errorCode?: string,
    ) => {
      try {
        await handle.finish({
          status,
          tokens,
          actualModel,
          finishReason,
          requestId,
          errorCode,
          firstOutputMs,
        });
      } catch {
        throw new CollectionError(
          'AI_USAGE_WRITE_FAILED',
          'AI 用量记录未完成，请检查数据库；本次模型请求不会自动重发。',
        );
      }
    };
    const observe = (value: unknown) => {
      const v = object(value);
      const response = object(v.response);
      if (v.usage || response.usage)
        tokens = usageTokens(v.usage ?? response.usage, protocol);
      if (safeId(v.model ?? response.model))
        actualModel = safeId(v.model ?? response.model);
      const choice = object(
        Array.isArray(v.choices) ? v.choices[0] : undefined,
      );
      const responseStatus =
        protocol === 'responses'
          ? safeId(response.status ?? v.status)
          : undefined;
      const incompleteReason =
        protocol === 'responses'
          ? safeId(
              object(response.incomplete_details ?? v.incomplete_details)
                .reason,
            )
          : undefined;
      const reason =
        safeId(choice.finish_reason) ?? incompleteReason ?? responseStatus;
      if (reason) finishReason = reason;
      if (
        choice.finish_reason != null ||
        [
          'response.completed',
          'response.failed',
          'response.incomplete',
        ].includes(String(v.type))
      )
        sawFinish = true;
      if (
        v.type === 'error' ||
        v.type === 'response.failed' ||
        responseStatus === 'failed'
      )
        upstreamFailed = true;
      const delta = object(choice.delta);
      if (
        firstOutputMs === undefined &&
        (delta.content ||
          delta.reasoning_content ||
          delta.tool_calls ||
          v.type === 'response.output_text.delta' ||
          v.type === 'response.reasoning_text.delta' ||
          v.type === 'response.function_call_arguments.delta')
      )
        firstOutputMs = Math.round(performance.now() - started);
    };
    let response: Response;
    try {
      response = await fetcher(input, init);
    } catch (error) {
      await finish(
        init.signal?.aborted ? 'aborted' : 'failed',
        init.signal?.aborted ? 'REQUEST_ABORTED' : 'NETWORK_FAILED',
      );
      throw error;
    }
    requestId = safeId(
      response.headers.get('x-request-id') ??
        response.headers.get('request-id'),
    );
    if (!response.body) {
      await finish(
        response.ok ? 'succeeded' : 'failed',
        response.ok ? undefined : `HTTP_${response.status}`,
      );
      return response;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const stream =
      body.stream === true &&
      !response.headers.get('content-type')?.includes('application/json');
    let buffer = '';
    let invalid = false;
    let pendingCR = false;
    function consume(text: string, final = false) {
      if (stream) {
        const next = (pendingCR ? '\r' : '') + text;
        pendingCR = !final && next.endsWith('\r');
        buffer += (pendingCR ? next.slice(0, -1) : next).replace(
          /\r\n?/g,
          '\n',
        );
        let index: number;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (frame.length > maxResponseBytes) {
            invalid = true;
            continue;
          }
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (data && data !== '[DONE]')
            try {
              observe(JSON.parse(data));
            } catch {
              invalid = true;
            }
        }
        if (buffer.length > maxResponseBytes) {
          invalid = true;
          buffer = '';
        }
        if (final && buffer.trim()) {
          const tail = buffer;
          buffer = '';
          consume(`${tail}\n\n`);
        }
      } else {
        buffer += text;
        if (buffer.length > maxResponseBytes) {
          invalid = true;
          buffer = '';
        }
        if (final && buffer) {
          try {
            observe(JSON.parse(buffer));
          } catch {
            invalid = true;
          }
          buffer = '';
        }
      }
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              consume(decoder.decode(), true);
              if (stream && !sawFinish) upstreamFailed = true;
              await finish(
                !response.ok || upstreamFailed || invalid
                  ? 'failed'
                  : 'succeeded',
                !response.ok
                  ? `HTTP_${response.status}`
                  : upstreamFailed
                    ? 'UPSTREAM_INCOMPLETE'
                    : invalid
                      ? 'INVALID_RESPONSE'
                      : undefined,
              );
              controller.close();
              reader.releaseLock();
              return;
            }
            consume(decoder.decode(value, { stream: true }));
            controller.enqueue(value);
          } catch (error) {
            let failure = error;
            try {
              await finish(
                !response.ok
                  ? 'failed'
                  : init.signal?.aborted
                    ? 'aborted'
                    : 'failed',
                !response.ok
                  ? `HTTP_${response.status}`
                  : init.signal?.aborted
                    ? 'REQUEST_ABORTED'
                    : 'STREAM_FAILED',
              );
            } catch (accountingError) {
              failure = accountingError;
            }
            reader.releaseLock();
            controller.error(failure);
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            try {
              await finish(
                response.ok ? 'aborted' : 'failed',
                response.ok ? 'STREAM_CANCELLED' : `HTTP_${response.status}`,
              );
            } finally {
              reader.releaseLock();
            }
          }
        },
      }),
      {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      },
    );
  };
}
