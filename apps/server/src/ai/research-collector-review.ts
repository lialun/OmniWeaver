import { usageScope } from './usage.ts';
import { z } from 'zod';
import {
  CollectionError,
  sourceInputSchema,
} from '@omniweaver/collector-engine';
import type { LlmClient, LlmChatRequest } from './llm/client.ts';
import { researchUrl, type ResearchRun } from '../research/contracts.ts';

const resultSchema = z.object({
  verdict: z.enum(['pass', 'fail', 'unknown']),
  reason: z.string().min(1).max(2000),
});
export async function reviewCollector(input: {
  definition: z.output<typeof sourceInputSchema>;
  objective: string;
  prompt: string;
  standard: string;
  llm: LlmClient;
  model: Omit<LlmChatRequest, 'messages'>;
  /** Research run instrumentation; repair callers supply their own telemetry and transcript. */
  run?: ResearchRun;
  signal: AbortSignal;
  deadline: number;
  progress: () => Promise<void>;
}) {
  const invalidCode = input.run ? 'RESEARCH_COLLECTOR_REVIEW_INVALID' : 'REPAIR_REVIEW_INVALID';
  const rejectedCode = input.run ? 'RESEARCH_COLLECTOR_UNVERIFIED' : 'REPAIR_REVIEW_REJECTED';
  const step: ResearchRun['details']['steps'][number] = {
    tool: 'research_collector_review',
    target: input.definition.url,
    at: new Date().toISOString(),
  };
  input.run?.details.steps.push(step);
  await input.progress();
  const started = Date.now();
  const until = Math.min(input.deadline, started + (input.model.timeoutMs ?? 90_000));
  let formatFailure: string | undefined;
  try {
    const remaining = input.deadline - Date.now();
    if (remaining < 1000) throw new CollectionError('RESEARCH_TIMEOUT');
    const messages: LlmChatRequest['messages'] = [
      { role: 'system', content: input.prompt + '\n' + input.standard },
      {
        role: 'user',
        content: JSON.stringify({
          objective: input.objective,
          definition: input.definition,
        }),
      },
    ];
    let result: z.output<typeof resultSchema> | undefined;
    for (let attempt = 0; attempt < 2 && Date.now() < until; attempt++) {
      input.signal.throwIfAborted();
      const response = await input.llm.chat({
        ...input.model,
        ...usageScope(input.model, { ...(input.run ? {module: 'research', phase: 'collector_review', operationId: input.run.id, taskId: input.run.taskId, runId: input.run.id, trigger: input.run.trigger} : {}), reason: attempt ? 'output_correction' : 'initial' }),
        sessionId: input.run?.id ?? input.model.sessionId,
        messages,
        tools: [
          {
            type: 'function',
            function: {
              name: 'record_collector_review',
              description: 'Return the independent collector review.',
              parameters: z.toJSONSchema(resultSchema, { target: 'draft-7' }),
            },
          },
        ],
        toolChoice: 'required',
        maxTokens: 16_384,
        temperature: 0,
        timeoutMs: Math.max(1, until - Date.now()),
        signal: input.signal,
        onRetry: async () => {
          if (input.run) input.run.usageEstimated = true;
        },
      });
      const known =
        response.usage?.inputTokens != null &&
        response.usage?.outputTokens != null;
      if (input.run) {
      input.run.usageEstimated ||= !known;
      input.run.tokens += known
        ? response.usage!.inputTokens! + response.usage!.outputTokens!
        : Math.ceil(
            (input.standard.length +
              JSON.stringify(input.definition).length +
              response.content.length) /
              2,
          );
      }
      const raw =
        response.toolCalls?.find(
          (call) => call.function.name === 'record_collector_review',
        )?.function.arguments ?? response.content;
      try {
        result = resultSchema.parse(
          JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')),
        );
        break;
      } catch {
        formatFailure = response.finishReason === 'length' ? 'OUTPUT_LIMIT' : raw.trim() ? 'INVALID_RESPONSE' : 'EMPTY_RESPONSE';
        input.run?.details.steps.push({
          tool: 'collector_review_format_error',
          target: formatFailure,
          at: new Date().toISOString(),
        });
        messages.push({
          role: 'user',
          content:
            'The review result was empty or invalid. Reuse the same code and source standard. Return the structured verdict and a concise reason now: pass when no concrete implementation violation is observed, fail for a concrete violation, unknown for insufficient evidence. Do not modify the collector, relax the standard or request website access. Limit the reason to 2000 characters.',
        });
        await input.progress();
      }
    }
    if (!result) throw new CollectionError(invalidCode);
    const finding = input.run?.details.findings?.find(
      (finding) =>
        researchUrl(finding.url) === researchUrl(input.definition.url),
    );
    if (finding) finding.codeReview = result;
    if (result.verdict !== 'pass') {
      step.errorCode = rejectedCode;
      throw new CollectionError(rejectedCode, result.reason);
    }
    return result;
  } catch (error) {
    if (input.run) input.run.usageEstimated ||= !step.errorCode;
    step.errorCode ??=
      error instanceof Error && 'code' in error
        ? String(error.code)
        : invalidCode;
    if (step.errorCode === rejectedCode) throw error;
    const reason = Date.now() >= until ? 'REVIEW_TIMEOUT' : formatFailure ?? (
      error instanceof Error && 'code' in error && /^[A-Z0-9_]+$/.test(String(error.code)) ? String(error.code) : 'MODEL_CALL_FAILED');
    throw new CollectionError(invalidCode, `Independent review did not finish (${reason}); candidate changes were not saved.`);
  } finally {
    step.durationMs = Date.now() - started;
    await input.progress();
  }
}
