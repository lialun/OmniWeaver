import { simulateStreamingMiddleware, wrapLanguageModel, type LanguageModelMiddleware } from 'ai';
import { withUsageRuntime } from '../usage.ts';
import { CollectionError } from '@omniweaver/collector-engine';

const roots = [1, 2].flatMap((count) =>
  ['calls', 'tool_calls', 'function_calls'].flatMap((name) =>
    ['', ' '].map(
      (space) =>
        `<${'|'.repeat(count)}DSML${'|'.repeat(count)}${space}${name}>`,
    ),
  ),
);
/** Hold only a possible marker prefix so ordinary answers can keep streaming. */
class ToolTextGuard {
  private pending = '';
  private ticks = '';
  private fence = '';
  private inline = 0;
  private escaped = false;
  found = false;

  push(text: string): string {
    let safe = '';
    const accept = (char: string) => {
      if (this.found) return;
      if (this.pending) {
        this.pending += char;
        const normalized = this.pending.replaceAll('｜', '|');
        if (roots.includes(normalized)) this.found = true;
        else if (!roots.some((root) => root.startsWith(normalized))) {
          const rest = this.pending.slice(1);
          safe += this.pending[0];
          this.pending = '';
          for (const next of rest) accept(next);
        }
        return;
      }
      if (this.escaped) {
        this.escaped = false;
        safe += char;
        return;
      }
      if ((char === '`' || char === '~') &&
          (!this.ticks || this.ticks[0] === char)) {
        this.ticks += char;
        safe += char;
        return;
      }
      if (this.ticks) {
        const ticks = this.ticks;
        this.ticks = '';
        if (this.fence) {
          if (ticks[0] === this.fence[0] && ticks.length >= this.fence.length)
            this.fence = '';
        } else if (this.inline) {
          if (ticks[0] === '`' && ticks.length === this.inline) this.inline = 0;
        } else if (ticks.length >= 3) this.fence = ticks;
        else if (ticks[0] === '`') this.inline = ticks.length;
      }
      if (!this.fence && !this.inline && char === '<') this.pending = char;
      else {
        safe += char;
        if (char === '\\') this.escaped = true;
      }
    };
    for (const char of text) accept(char);
    return safe;
  }

  finish(): string {
    const tail = this.found ? '' : this.pending;
    this.pending = '';
    return tail;
  }
}

/** Recognize leaked protocol after prose too, while preserving quoted examples. */
export function isSerializedToolCall(text: string): boolean {
  const guard = new ToolTextGuard();
  guard.push(text);
  return guard.found;
}

/** Ask for a native call once; never interpret model reply text as an operation. */
export function toolProtocolRecovery(
  onFailure: (error: CollectionError) => void,
): LanguageModelMiddleware {
  let nonStreaming = false;
  const fail = () => {
    const error = new CollectionError(
      'LLM_TOOL_PROTOCOL_ERROR',
      '模型未返回标准工具调用，自动纠正后仍无法继续；请重试或更换支持工具调用的模型渠道',
    );
    onFailure(error);
    return error;
  };
  return {
    wrapStream: async ({ doStream, model, params }) => {
      // Some compatible relays serialize tools incorrectly only on their SSE
      // path. The SDK converts a genuine non-stream response into stream parts;
      // it does not interpret tool-looking assistant text.
      const bufferedModel = wrapLanguageModel({ model, middleware: simulateStreamingMiddleware() });
      const correctionParams = { ...params, maxOutputTokens: Math.min(params.maxOutputTokens ?? 8192, 8192) };
      const result = nonStreaming ? await bufferedModel.doStream(correctionParams) : await doStream();
      type Part =
        typeof result.stream extends ReadableStream<infer T> ? T : never;
      type Finish = Extract<Part, { type: 'finish' }>;
      const sum = (a: number | undefined, b: number | undefined) =>
        a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);

      function guard(
        stream: ReadableStream<Part>,
        correction = false,
        previousUsage?: Finish['usage'],
      ): ReadableStream<Part> {
        const textGuard = new ToolTextGuard();
        let buffered: Part[] = [];
        let bufferedBytes = 0;
        let totalBytes = 0;
        let finish: Finish | undefined;
        let lastText: Extract<Part, { type: 'text-delta' }> | undefined;
        let called = false;
        let upstreamError = false;
        const flushBuffered = (
          controller: TransformStreamDefaultController<Part>,
        ) => {
          for (const part of buffered) controller.enqueue(part);
          buffered = [];
          bufferedBytes = 0;
        };
        const emit = (part: Part, controller: TransformStreamDefaultController<Part>) => {
          if (correction && !called && !upstreamError) {
            buffered.push(part);
            bufferedBytes += JSON.stringify(part).length;
            if (bufferedBytes > 2 * 1024 * 1024) throw fail();
          } else controller.enqueue(part);
        };
        return stream.pipeThrough(
          new TransformStream<Part, Part>({
            transform(part, controller) {
              totalBytes += JSON.stringify(part).length;
              if (totalBytes > 2 * 1024 * 1024) throw fail();
              if (part.type === 'finish') {
                finish = part;
                return;
              }
              if (part.type === 'tool-call') {
                // A response mixing real calls and leaked markup is ambiguous.
                // Never replay it and risk repeating already committed effects.
                if (textGuard.found) throw fail();
                called = true;
                flushBuffered(controller);
              }
              if (part.type === 'error') upstreamError = true;
              if (upstreamError) {
                flushBuffered(controller);
              }
              if (part.type === 'text-delta') {
                lastText = part;
                const delta = textGuard.push(part.delta);
                if (delta) emit({ ...part, delta }, controller);
                return;
              }
              if (part.type === 'text-end' && lastText) {
                const delta = textGuard.finish();
                if (delta) emit({ ...lastText, delta }, controller);
              }
              emit(part, controller);
            },
            async flush(controller) {
              if (textGuard.found) {
                if (
                  correction || called ||
                  params.toolChoice?.type === 'none' ||
                  !params.tools?.length
                ) {
                  controller.enqueue({ type: 'error', error: fail() });
                  return;
                }
                nonStreaming = true;
                const retry = await withUsageRuntime({ reason: 'protocol_correction' }, () => bufferedModel.doStream({
                  ...correctionParams,
                  // This response already attempted an operation. Require a
                  // native call on correction; auto can reproduce the same
                  // markup as text. No arguments are parsed from that text.
                  toolChoice: params.toolChoice?.type === 'tool'
                    ? params.toolChoice : { type: 'required' },
                  prompt: [
                    ...params.prompt,
                    {
                      role: 'user',
                      content: [
                        {
                          type: 'text',
                          text: 'Your last response encoded a tool invocation as reply text. It was not executed. Continue from the existing tool results using the native function-call channel. Do not repeat successful mutations, print tool markup, or claim completion without execution.',
                        },
                      ],
                    },
                  ],
                }));
                for await (const part of guard(
                  retry.stream,
                  true,
                  finish?.usage,
                ))
                  controller.enqueue(part);
                return;
              }
              if (correction && !called && !upstreamError) {
                controller.enqueue({ type: 'error', error: fail() });
                return;
              }
              flushBuffered(controller);
              if (finish) {
                if (previousUsage) {
                  const current = finish.usage;
                  finish = {
                    ...finish,
                    usage: {
                      ...current,
                      inputTokens: {
                        total: sum(
                          previousUsage.inputTokens.total,
                          current.inputTokens.total,
                        ),
                        noCache: sum(
                          previousUsage.inputTokens.noCache,
                          current.inputTokens.noCache,
                        ),
                        cacheRead: sum(
                          previousUsage.inputTokens.cacheRead,
                          current.inputTokens.cacheRead,
                        ),
                        cacheWrite: sum(
                          previousUsage.inputTokens.cacheWrite,
                          current.inputTokens.cacheWrite,
                        ),
                      },
                      outputTokens: {
                        total: sum(
                          previousUsage.outputTokens.total,
                          current.outputTokens.total,
                        ),
                        text: sum(
                          previousUsage.outputTokens.text,
                          current.outputTokens.text,
                        ),
                        reasoning: sum(
                          previousUsage.outputTokens.reasoning,
                          current.outputTokens.reasoning,
                        ),
                      },
                    },
                  };
                }
                controller.enqueue(finish);
              }
            },
          }),
        );
      }
      return { ...result, stream: guard(result.stream) };
    },
  };
}
