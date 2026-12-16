import { textPrefix } from '@omniweaver/runtime';
import { usageScope } from './usage.ts';
import { z } from 'zod';
import type { CollectedItem } from '@omniweaver/collector-sdk';
import type { LlmClient } from './llm/client.ts';
import type { LlmSettingsPrivate } from './llm/settings.ts';
import type {
  ResearchContentReview,
  ResearchRun,
} from '../research/contracts.ts';
import { researchPageResult } from '../research/contracts.ts';
import { redact } from './redaction.ts';

const review = z
  .object({
    verdict: z.enum(['pass', 'fail', 'unknown']),
    reason: z.string().trim().min(1).max(1200),
  })
  .strict();

/** Bounded authoring-time comparison; ordinary collection remains deterministic. */
export async function reviewResearchContent(input: {
  prompt: string;
  objective: string;
  sample: CollectedItem;
  original: z.output<typeof researchPageResult>;
  settings: LlmSettingsPrivate;
  llm: LlmClient;
  signal: AbortSignal;
  deadline: number;
  run: ResearchRun;
  progress: () => Promise<void>;
}): Promise<ResearchContentReview> {
  let tailOffset = Math.max(18000, (input.sample.content?.length ?? 0) - 6000);
  if ((input.sample.content?.codePointAt(tailOffset - 1) ?? 0) > 0xffff)
    tailOffset++;
  const messages = [
    { role: 'system' as const, content: input.prompt },
    {
      role: 'user' as const,
      content: JSON.stringify({
        objective: input.objective,
        collected: {
          title: input.sample.title,
          url: input.sample.url,
          publishedAt: input.sample.publishedAt,
          author: input.sample.author,
          text:
            input.sample.content == null
              ? undefined
              : textPrefix(input.sample.content, 18000),
          textTruncated: (input.sample.content?.length ?? 0) > 18000,
          ...((input.sample.content?.length ?? 0) > 18000 && {
            textTail: {
              offset: tailOffset,
              text: input.sample.content!.slice(tailOffset),
            },
          }),
          html:
            input.sample.contentHtml == null
              ? undefined
              : textPrefix(input.sample.contentHtml, 6000),
          htmlTruncated: (input.sample.contentHtml?.length ?? 0) > 6000,
          textCharacters: input.sample.content?.length ?? 0,
          managedResourceRefs:
            input.sample.contentHtml?.match(/data-asset-id=/g)?.length ?? 0,
          imageAttachments:
            input.sample.attachments?.filter((a) =>
              a.contentType?.startsWith('image/'),
            ).length ?? 0,
        },
        original: {
          url: input.original.url,
          title: input.original.title,
          text: textPrefix(input.original.text, 10000),
          textMayBeTruncated: input.original.text.length >= 10000,
          html:
            input.original.html == null
              ? undefined
              : textPrefix(input.original.html, 16000),
          htmlTruncated:
            input.original.htmlTruncated ||
            (input.original.html?.length ?? 0) > 16000,
        },
      }),
    },
  ];
  input.signal.throwIfAborted();
  const until = Math.min(
    input.deadline,
    Date.now() + Math.min(90_000, input.settings.timeoutSeconds * 1000),
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    input.signal.throwIfAborted();
    const remaining = until - Date.now();
    if (remaining <= 0)
      return {
        verdict: 'unknown',
        reason: 'RESEARCH_TIMEOUT',
        sampleUrl: input.sample.url!,
      };
    const result = await input.llm.chat({
      ...input.settings,
      ...usageScope(input.settings, {
        module: 'research',
        phase: 'content_review',
        operationId: input.run.id,
        taskId: input.run.taskId,
        runId: input.run.id,
        trigger: input.run.trigger,
        reason: attempt ? 'output_correction' : 'initial',
      }),
      sessionId: input.run.id,
      messages,
      toolChoice: 'none',
      responseFormat: 'json_object',
      maxTokens: attempt ? 8192 : 4096,
      temperature: 0,
      timeoutMs: remaining,
      signal: input.signal,
      onRetry: async (failure) => {
        input.run.usageEstimated = true;
        input.run.details.steps.push({
          tool: 'model_retry',
          target: failure.transportCode,
          errorCode: failure.code,
          at: new Date().toISOString(),
        });
        await input.progress();
      },
    });
    const known =
      result.usage?.inputTokens != null && result.usage.outputTokens != null;
    input.run.usageEstimated ||= !known;
    input.run.tokens += known
      ? result.usage!.inputTokens! + result.usage!.outputTokens!
      : Math.ceil(
          Buffer.byteLength(JSON.stringify(messages) + result.content) / 2,
        );
    try {
      const parsed = review.parse(
        JSON.parse(
          result.content
            .trim()
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/, ''),
        ),
      );
      return {
        ...parsed,
        reason: String(
          redact(
            parsed.reason,
            input.settings.apiKey ? [input.settings.apiKey] : [],
          ),
        ),
        sampleUrl: input.sample.url!,
        originalUrl: input.original.url,
      };
    } catch {
      if (attempt === 0) {
        input.run.details.steps.push({
          tool: 'source_content_review_format_retry',
          target:
            result.finishReason === 'length'
              ? 'OUTPUT_LIMIT'
              : result.content.trim()
                ? 'INVALID_RESPONSE'
                : 'EMPTY_RESPONSE',
          at: new Date().toISOString(),
        });
        messages.push({
          role: 'user',
          content:
            'The previous review response was empty or not valid review JSON. Reuse exactly the evidence above; do not change the collector or relax verification. Return only {"verdict":"pass|fail|unknown","reason":"concise observed comparison"}. A concrete defect requires fail; insufficient evidence requires unknown. No tools, code, Markdown or extra fields.',
        });
        await input.progress();
      }
    }
  }
  return {
    verdict: 'unknown',
    reason: 'RESEARCH_CONTENT_REVIEW_INVALID',
    sampleUrl: input.sample.url!,
    originalUrl: input.original.url,
  };
}
